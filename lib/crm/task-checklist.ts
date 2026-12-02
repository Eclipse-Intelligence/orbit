import { actorWriter, ORBIT_AGENT_NAME } from "@/lib/authorship";
import type { Db } from "@/lib/db/pool";
import { isAssistantSource } from "@/lib/assistant/source";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { iso, isUuid, recordAudit, replayOrRun, requestHash, type MutationOptions, type MutationOutcome } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import { canChangeTask } from "@/lib/crm/task-rights";
import { readTaskInDb } from "@/lib/crm/tasks";
import type { Actor, Provenance, Task, TaskChecklistItem } from "@/lib/crm/types";

export const CHECKLIST_ACTIONS = ["add", "edit", "tick", "untick", "remove"] as const;
export type ChecklistAction = (typeof CHECKLIST_ACTIONS)[number];

export type ChecklistChange =
  | { action: "add"; body: string }
  | { action: "edit"; itemId: string; body: string }
  | { action: "tick" | "untick" | "remove"; itemId: string };

export const MAX_CHECKLIST_ITEMS = 100;
export const MAX_CHECKLIST_BODY = 500;
export const ONLY_OWNERS_CHECKLIST = "Only the assignee or the task's creator can change its checklist.";

type ItemRow = {
  id: string;
  task_id: string;
  body: string;
  done_at: Date | string | null;
  done_by_user_id: string | null;
  done_by_name: string | null;
  done_by_agent: boolean;
  done_by_agent_kind: string | null;
  done_by_agent_name: string | null;
  position: number;
  created_at: Date | string;
};

const ITEM_SQL = `
  select i.id, i.task_id, i.body, i.done_at, i.done_by_user_id,
    coalesce(nullif(p.full_name, ''), p.email) as done_by_name,
    i.done_by_agent, i.done_by_agent_kind, i.done_by_agent_name, i.position, i.created_at
  from crm.task_checklist_items i
  left join crm.profiles p on p.id = i.done_by_user_id
`;

function doneByWriter(row: ItemRow): TaskChecklistItem["doneByWriter"] {
  if (!row.done_at || !row.done_by_agent) return null;
  const kind = row.done_by_agent_kind ?? (row.done_by_user_id ? "assistant" : "agent");
  if (kind === "token") return { kind, name: row.done_by_agent_name?.trim() || "Personal token" };
  if (kind === "agent") return { kind, name: row.done_by_agent_name?.trim() || "An agent" };
  return { kind: "assistant", name: ORBIT_AGENT_NAME };
}

function mapItem(row: ItemRow): TaskChecklistItem {
  return {
    id: row.id,
    taskId: row.task_id,
    body: row.body,
    doneAt: iso(row.done_at),
    doneByUserId: row.done_by_user_id,
    doneByName: row.done_by_name,
    doneByAgent: row.done_by_agent,
    doneByWriter: doneByWriter(row),
    position: row.position,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  };
}

export async function listChecklistInDb(db: Db, taskId: string): Promise<TaskChecklistItem[]> {
  const result = await db.query<ItemRow>(`${ITEM_SQL} where i.task_id = $1 order by i.position, i.created_at, i.id`, [taskId]);
  return result.rows.map(mapItem);
}

export function readChecklistChange(input: unknown): ChecklistChange {
  const value = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const action = value.action;
  if (typeof action !== "string" || !(CHECKLIST_ACTIONS as readonly string[]).includes(action)) {
    throw new CrmError("invalid_input", "action is add, edit, tick, untick or remove.", 400, { field: "action" });
  }
  if (action === "add") return { action, body: readBody(value.body) };
  const itemId = typeof value.itemId === "string" ? value.itemId.trim() : "";
  if (!itemId) throw new CrmError("invalid_input", "Send the checklist item's itemId.", 400, { field: "itemId" });
  if (!isUuid(itemId)) throw notFound("checklist item");
  if (action === "edit") return { action, itemId, body: readBody(value.body) };
  return { action: action as "tick" | "untick" | "remove", itemId };
}

function readBody(value: unknown) {
  const body = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!body) throw new CrmError("invalid_input", "Enter the item.", 400, { field: "body" });
  if (body.length > MAX_CHECKLIST_BODY) throw new CrmError("invalid_input", `Keep an item to ${MAX_CHECKLIST_BODY} characters.`, 400, { field: "body" });
  return body;
}

function doneBy(actor: Actor, provenance: Provenance): { kind: "assistant" | "token" | "agent"; name: string | null } | null {
  if (actor.type === "agent") return { kind: "agent", name: actor.agentName?.trim().slice(0, 120) || null };
  if (isAssistantSource(provenance.source)) return { kind: "assistant", name: null };
  const token = actorWriter(actor);
  return token ? { kind: "token", name: token.name } : null;
}

async function readItem(db: Db, taskId: string, itemId: string) {
  const result = await db.query<ItemRow>(`${ITEM_SQL} where i.id = $1 and i.task_id = $2 for update of i`, [itemId, taskId]);
  if (!result.rows[0]) throw notFound("checklist item");
  return mapItem(result.rows[0]);
}

async function applyChange(db: Db, actor: Actor, task: Task, change: ChecklistChange, provenance: Provenance) {
  if (change.action === "add") {
    const count = await db.query<{ total: number; next: number }>(
      "select count(*)::int as total, coalesce(max(position) + 1, 0)::int as next from crm.task_checklist_items where task_id = $1",
      [task.id],
    );
    const { total, next } = count.rows[0] ?? { total: 0, next: 0 };
    if (total >= MAX_CHECKLIST_ITEMS) throw new CrmError("invalid_input", `A checklist holds up to ${MAX_CHECKLIST_ITEMS} items.`, 400, { field: "body" });
    const inserted = await db.query<{ id: string }>("insert into crm.task_checklist_items (task_id, body, position) values ($1, $2, $3) returning id", [task.id, change.body, next]);
    const item = (await listChecklistInDb(db, task.id)).find((entry) => entry.id === inserted.rows[0].id) ?? null;
    return { item, before: null, changed: true };
  }
  const before = await readItem(db, task.id, change.itemId);
  if (change.action === "remove") {
    await db.query("delete from crm.task_checklist_items where id = $1 and task_id = $2", [before.id, task.id]);
    return { item: null, before, changed: true };
  }
  if (change.action === "edit") {
    if (before.body === change.body) return { item: before, before, changed: false };
    await db.query("update crm.task_checklist_items set body = $3 where id = $1 and task_id = $2", [before.id, task.id, change.body]);
  } else if (change.action === "tick") {
    if (before.doneAt) return { item: before, before, changed: false };
    const agentDone = doneBy(actor, provenance);
    await db.query(
      "update crm.task_checklist_items set done_at = now(), done_by_user_id = $3, done_by_agent = $4, done_by_agent_kind = $5, done_by_agent_name = $6 where id = $1 and task_id = $2",
      [before.id, task.id, actor.type === "user" ? actor.userId : null, Boolean(agentDone), agentDone?.kind ?? null, agentDone?.name ?? null],
    );
  } else {
    if (!before.doneAt) return { item: before, before, changed: false };
    await db.query(
      "update crm.task_checklist_items set done_at = null, done_by_user_id = null, done_by_agent = false, done_by_agent_kind = null, done_by_agent_name = null where id = $1 and task_id = $2",
      [before.id, task.id],
    );
  }
  return { item: await readItem(db, task.id, before.id), before, changed: true };
}

export async function changeTaskChecklistInDb(
  db: Db,
  actor: Actor,
  task: Task,
  change: ChecklistChange,
  provenance: Provenance,
): Promise<{ item: TaskChecklistItem | null; checklist: TaskChecklistItem[] }> {
  if (task.archivedAt || task.workspaceId !== actor.workspaceId) throw notFound("task");
  if (!canChangeTask(actor, task)) throw new CrmError("forbidden", ONLY_OWNERS_CHECKLIST, 403, { field: "checklist" });
  await db.query("select 1 from crm.tasks where id = $1 for no key update", [task.id]);
  const { item, before, changed } = await applyChange(db, actor, task, change, provenance);
  const checklist = await listChecklistInDb(db, task.id);
  if (changed) {
    const shown = item ?? before;
    await recordAudit(db, actor, "task.checklist_changed", "task", task.id, provenance, {
      after: { title: task.title },
      checklist: {
        action: change.action,
        item: shown ? { id: shown.id, body: shown.body, done: Boolean(shown.doneAt), byAgent: shown.doneByAgent } : null,
        ...(change.action === "edit" && before ? { previousBody: before.body } : {}),
        done: checklist.filter((entry) => entry.doneAt).length,
        total: checklist.length,
      },
    });
  }
  return { item, checklist };
}

export async function changeTaskChecklist(
  actor: Actor,
  taskId: string,
  input: ChecklistChange,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ item: TaskChecklistItem | null; checklist: TaskChecklistItem[] }>> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(taskId)) throw notFound("task");
  const change = readChecklistChange(input);
  const provenance = options.provenance ?? { operation: "change_task_checklist" };
  const hash = requestHash("change_task_checklist", { taskId, change, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, change.action === "add" ? 201 : 200, async () => {
      const task = await readTaskInDb(db, actor, taskId);
      if (!task) throw notFound("task");
      return changeTaskChecklistInDb(db, actor, task, change, provenance);
    }),
  );
}

export async function readTaskChecklist(actor: Actor, taskId: string): Promise<TaskChecklistItem[]> {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(taskId)) throw notFound("task");
  return withActor(actor, async (db) => {
    const found = await db.query("select 1 from crm.tasks where id = $1 and workspace_id = $2", [taskId, actor.workspaceId]);
    if ((found.rowCount ?? 0) === 0) throw notFound("task");
    return listChecklistInDb(db, taskId);
  });
}
