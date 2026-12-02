import type { Db } from "@/lib/db/pool";
import { noteRunsMovedByColumnRemoval } from "@/lib/assistant/task-run-notes";
import { query } from "@/lib/db/pool";
import { withActor } from "@/lib/crm/context";
import { CrmError, isPgError, notFound } from "@/lib/crm/errors";
import { isUuid, lockNamespace, recordAudit } from "@/lib/crm/mutate";
import { cleanText } from "@/lib/crm/normalize";
import { assertScope } from "@/lib/crm/scopes";
import { isTaskStatus } from "@/lib/crm/task-status";
import type { Actor, Provenance, TaskBoardColumn, TaskColumnKind, TaskStatus, UserActor } from "@/lib/crm/types";

export const TASK_COLUMN_LIMIT = 20;
export const TASK_COLUMN_NAME_MAX = 60;
export const DONE_COLUMN_NAME = "Done";
export const COLUMN_GONE = "That column was just removed. Try another column.";
export const DONE_IS_NOT_A_COLUMN = "Done isn't a column. Send completed true to mark the task done.";

const COLUMNS_SQL = `
  select id, name, kind, position
  from crm.task_columns
  where workspace_id = $1
  order by case when kind = 'todo' then 0 else 1 end, position, created_at, id`;

type ColumnRow = { id: string; name: string; kind: TaskColumnKind; position: number };

function mapColumn(row: ColumnRow): TaskBoardColumn {
  return { id: row.id, name: row.name, kind: row.kind, position: row.position };
}

export async function listTaskColumnsInDb(db: Db, workspaceId: string): Promise<TaskBoardColumn[]> {
  const result = await db.query<ColumnRow>(COLUMNS_SQL, [workspaceId]);
  return result.rows.map(mapColumn);
}

export async function listTaskColumns(actor: Actor): Promise<TaskBoardColumn[]> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, (db) => listTaskColumnsInDb(db, actor.workspaceId));
}

export function columnNames(columns: TaskBoardColumn[]) {
  return [...columns.map((column) => column.name), DONE_COLUMN_NAME].join(", ");
}

function sameName(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function findColumn(columns: TaskBoardColumn[], reference: string): TaskBoardColumn | null {
  const wanted = reference.trim();
  if (!wanted) return null;
  if (isUuid(wanted)) return columns.find((column) => column.id.toLowerCase() === wanted.toLowerCase()) ?? null;
  return columns.find((column) => sameName(column.name, wanted)) ?? null;
}

export async function resolveColumnInDb(db: Db, workspaceId: string, reference: string): Promise<TaskBoardColumn> {
  if (typeof reference !== "string" || !reference.trim()) {
    throw new CrmError("invalid_input", "Name a column.", 400, { field: "column" });
  }
  const columns = await listTaskColumnsInDb(db, workspaceId);
  const found = findColumn(columns, reference);
  if (found) return found;
  const wanted = reference.trim().toLowerCase();
  if (isUuid(wanted)) throw new CrmError("conflict", COLUMN_GONE, 409, { field: "column" });
  const ofKind = isTaskStatus(wanted) ? columns.find((column) => column.kind === wanted) : undefined;
  if (ofKind) return ofKind;
  if (sameName(reference, DONE_COLUMN_NAME)) throw new CrmError("invalid_input", DONE_IS_NOT_A_COLUMN, 400, { field: "column" });
  const shown = reference.trim().length > 60 ? `${reference.trim().slice(0, 59)}…` : reference.trim();
  throw new CrmError("invalid_input", `There's no column called “${shown}”. Columns: ${columnNames(columns)}.`, 400, { field: "column" });
}

export async function columnOfKindInDb(db: Db, workspaceId: string, kind: TaskStatus): Promise<TaskBoardColumn> {
  const columns = await listTaskColumnsInDb(db, workspaceId);
  const found = columns.find((column) => column.kind === kind);
  if (!found) throw new CrmError("internal_error", "Couldn't find the board's columns. Try again.", 500);
  return found;
}

function cleanColumnName(value: unknown) {
  const name = typeof value === "string" ? cleanText(value.replace(/\s+/g, " "), TASK_COLUMN_NAME_MAX, "name") : null;
  if (!name) throw new CrmError("invalid_input", "Enter a name for the column.", 400, { field: "name" });
  if (sameName(name, DONE_COLUMN_NAME)) throw new CrmError("invalid_input", "Done is already the last column. Use another name.", 400, { field: "name" });
  return name;
}

function assertUnique(columns: TaskBoardColumn[], name: string, except?: string) {
  if (columns.some((column) => column.id !== except && sameName(column.name, name))) {
    throw new CrmError("invalid_input", "Use a different name for each column.", 400, { field: "name" });
  }
}

function nameClash(error: unknown): never {
  if (isPgError(error) && error.code === "23505") {
    throw new CrmError("invalid_input", "Use a different name for each column.", 400, { field: "name" });
  }
  throw error;
}

async function renumber(db: Db, ordered: TaskBoardColumn[]) {
  const changed = ordered.flatMap((column, position) => (column.position === position ? [] : [{ id: column.id, position }]));
  if (changed.length === 0) return;
  await db.query(
    `update crm.task_columns c set position = moved.position
     from unnest($1::uuid[], $2::int[]) as moved (id, position)
     where c.id = moved.id`,
    [changed.map((column) => column.id), changed.map((column) => column.position)],
  );
}

async function lockedColumns(db: Db, actor: Actor) {
  await lockNamespace(db, actor.workspaceId, "task_columns");
  return listTaskColumnsInDb(db, actor.workspaceId);
}

function placeAt(columns: TaskBoardColumn[], index: number | undefined) {
  const last = columns.length;
  if (index === undefined || !Number.isInteger(index)) return last;
  return Math.min(Math.max(index, 1), last);
}

const WEB: Provenance = { operation: "task_columns", source: "web" };

export async function addTaskColumn(actor: UserActor, input: { name: unknown; index?: number }, provenance: Provenance = WEB): Promise<TaskBoardColumn[]> {
  assertScope(actor.scopes, "tasks:write");
  const name = cleanColumnName(input.name);
  return withActor(actor, async (db) => {
    const columns = await lockedColumns(db, actor);
    if (columns.length >= TASK_COLUMN_LIMIT) {
      throw new CrmError("invalid_input", `A board can have up to ${TASK_COLUMN_LIMIT} columns besides Done.`, 400);
    }
    assertUnique(columns, name);
    const index = placeAt(columns, input.index);
    let id: string;
    try {
      const inserted = await db.query<{ id: string }>(
        "insert into crm.task_columns (workspace_id, kind, name, position) values ($1, 'custom', $2, $3) returning id",
        [actor.workspaceId, name, index],
      );
      id = inserted.rows[0].id;
    } catch (error) {
      nameClash(error);
    }
    const added: TaskBoardColumn = { id, name, kind: "custom", position: index };
    const ordered = [...columns.slice(0, index), added, ...columns.slice(index)];
    await renumber(db, ordered);
    await recordAudit(db, actor, "task_column.created", "task_column", id, { ...provenance, operation: "add_task_column" }, {
      after: { name, kind: "custom", position: index },
    });
    return listTaskColumnsInDb(db, actor.workspaceId);
  });
}

function columnOrMissing(columns: TaskBoardColumn[], id: string) {
  const column = isUuid(id) ? columns.find((item) => item.id === id) : undefined;
  if (!column) throw notFound("column");
  return column;
}

export async function renameTaskColumn(actor: UserActor, id: string, value: unknown, provenance: Provenance = WEB): Promise<TaskBoardColumn[]> {
  assertScope(actor.scopes, "tasks:write");
  const name = cleanColumnName(value);
  return withActor(actor, async (db) => {
    const columns = await lockedColumns(db, actor);
    const column = columnOrMissing(columns, id);
    if (column.name === name) return columns;
    assertUnique(columns, name, column.id);
    try {
      await db.query("update crm.task_columns set name = $2 where id = $1", [column.id, name]);
    } catch (error) {
      nameClash(error);
    }
    await recordAudit(db, actor, "task_column.updated", "task_column", column.id, { ...provenance, operation: "rename_task_column" }, {
      fields: ["name"],
      before: { name: column.name },
      after: { name },
    });
    return listTaskColumnsInDb(db, actor.workspaceId);
  });
}

export function staysFirst(columns: { kind: string; name: string }[]) {
  return `${columns.find((column) => column.kind === "todo")?.name ?? "To do"} stays first.`;
}

export async function moveTaskColumn(actor: UserActor, id: string, index: number, provenance: Provenance = WEB): Promise<TaskBoardColumn[]> {
  assertScope(actor.scopes, "tasks:write");
  if (!Number.isInteger(index)) throw new CrmError("invalid_input", "Couldn't move the column. Try again.", 400, { field: "index" });
  return withActor(actor, async (db) => {
    const columns = await lockedColumns(db, actor);
    const column = columnOrMissing(columns, id);
    if (column.kind === "todo") throw new CrmError("invalid_input", staysFirst(columns), 400, { field: "index" });
    const from = columns.indexOf(column);
    const rest = columns.filter((item) => item.id !== column.id);
    const to = Math.min(Math.max(index, 1), rest.length);
    if (to === from) return columns;
    const ordered = [...rest.slice(0, to), column, ...rest.slice(to)];
    await renumber(db, ordered);
    await recordAudit(db, actor, "task_column.updated", "task_column", column.id, { ...provenance, operation: "move_task_column" }, {
      fields: ["position"],
      before: { name: column.name, position: from },
      after: { name: column.name, position: to },
    });
    return listTaskColumnsInDb(db, actor.workspaceId);
  });
}

export async function removeTaskColumn(actor: UserActor, id: string): Promise<TaskBoardColumn[]> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id)) throw notFound("column");
  try {
    await query("select private.remove_task_column($1, $2, $3)", [actor.userId, actor.workspaceId, id]);
  } catch (error) {
    if (isPgError(error) && error.code === "P0002") throw notFound("column");
    if (isPgError(error) && error.code === "22023") throw new CrmError("invalid_input", error.message, 400);
    throw error;
  }
  await noteRunsMovedByColumnRemoval(actor.workspaceId, id).catch((error) => console.error("Couldn't tell Orbit Agent about the removed column", error instanceof Error ? error.message : error));
  return listTaskColumns(actor);
}
