import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PATCH as restPatchTask } from "@/app/api/v1/tasks/[id]/route";
import { GET as restListTasks, POST as restCreateTask } from "@/app/api/v1/tasks/route";
import { GET as restListColumns } from "@/app/api/v1/task-columns/route";
import { describeAction, recordNames, runTool } from "@/lib/assistant/tools";
import { TASK_RUN_OFFERED } from "@/lib/assistant/task-run-guard";
import { answerTaskRunCard, closeTaskFromAgentOffer, handTaskToAgent, stopTaskRun } from "@/lib/assistant/task-run";
import { cancelCompanionJob } from "@/lib/companion/jobs";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { createCompany } from "@/lib/crm/companies";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { moveRecordsToWorkspace } from "@/lib/crm/move-workspace";
import { scopesForRole, SCOPES } from "@/lib/crm/scopes";
import { taskActivity } from "@/lib/crm/task-activity";
import { taskBoard } from "@/lib/crm/task-board";
import { changeTaskChecklist } from "@/lib/crm/task-checklist";
import { addTaskColumn, COLUMN_GONE, listTaskColumns, moveTaskColumn, removeTaskColumn, renameTaskColumn, TASK_COLUMN_LIMIT } from "@/lib/crm/task-columns";
import { exportTasksCsv } from "@/lib/crm/spreadsheet";
import { removeMember } from "@/lib/crm/team";
import { COLUMN_REMOVED } from "@/lib/crm/undo";
import { createWebhook } from "@/lib/crm/webhooks";
import { addTaskParticipantsInDb, archiveTask, completeTask, createTask, getTask, listTasks, reopenTask, updateTask } from "@/lib/crm/tasks";
import { describeUndo, listRecentChanges, undoAuditEvent } from "@/lib/crm/undo";
import { createWorkspace } from "@/lib/crm/workspaces";
import type { AgentActor, Task, TaskBoardColumn, UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool, query } from "@/lib/db/pool";
import { createCrmMcpServer } from "@/server/mcp/server";
import { createAgent, createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "@/tests/helpers";
import { claimJob, pairMac } from "@/tests/agent-helpers";

const PROVENANCE = { operation: "test", source: "web" } as const;
const MIGRATION = "20270327100000_task_columns.sql";

let mark: UserActor;
let ridgeon: UserActor;
let priya: UserActor;
let sam: UserActor;
let outsider: UserActor;
let agent: AgentActor;
let agentToken: string;

const admin = () => getAdminPool();
const forbidden = (error: unknown) => error instanceof CrmError && error.status === 403;
const hidden = (error: unknown) => error instanceof CrmError && error.status === 404;
const gone = (error: unknown) => error instanceof CrmError && error.status === 409 && error.message === COLUMN_GONE;
const invalid = (pattern?: RegExp) => (error: unknown) => error instanceof CrmError && error.status === 400 && (!pattern || pattern.test(error.message));

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await admin().query<T>(text, values)).rows;
}

async function make(actor: UserActor | AgentActor, title: string, extra: Record<string, unknown> = {}) {
  return (await createTask(actor, { title, ...extra }, { provenance: PROVENANCE })).body.task;
}

async function columnsOf(actor: UserActor | AgentActor) {
  return listTaskColumns(actor);
}

function named(columns: TaskBoardColumn[], name: string) {
  const found = columns.find((column) => column.name === name);
  assert.ok(found, `expected a column called ${name}`);
  return found;
}

async function freshColumn(actor: UserActor, name: string, index?: number) {
  return named(await addTaskColumn(actor, { name, index }), name);
}

async function mcpCall(actor: UserActor | AgentActor, name: string, args: Record<string, unknown>) {
  const server = createCrmMcpServer(actor);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "task-columns", version: "1.0.0" });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content.map((part) => part.text).join("\n");
    return { text, isError: Boolean(result.isError), json: () => JSON.parse(text) };
  } finally {
    await client.close();
    await server.close();
  }
}

function bearer(url: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json", ...(init.headers ?? {}) } });
}

async function member(email: string, name: string, workspace: UserActor, role: "admin" | "member") {
  const person = await createUser(email, name);
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [workspace.workspaceId, person.userId, role]);
  return { ...person, workspaceId: workspace.workspaceId, workspaceName: workspace.workspaceName, role, scopes: scopesForRole(role) } as UserActor;
}

async function events(taskId: string) {
  return sql<{ event_type: string; actor_type: string; actor_user_id: string | null; source: string | null; operation: string; changes: Record<string, unknown> }>(
    "select event_type, actor_type, actor_user_id, source, operation, changes from crm.audit_events where entity_id = $1 order by created_at, id",
    [taskId],
  );
}

before(async () => {
  await resetDatabase();
  mark = { ...(await createUser("mark@columns.test", "Mark Ridgeon")), workspaceName: "Eclipse" };
  const second = await createWorkspace(mark, { name: "Mark Ridgeon" });
  ridgeon = { ...mark, workspaceId: second.id, workspaceName: "Mark Ridgeon" };
  priya = await member("priya@columns.test", "Priya Shah", mark, "admin");
  sam = await member("sam@columns.test", "Sam Adams", mark, "member");
  outsider = await createUser("olive@columns.test", "Olive Other");
  const made = await createAgent(mark.workspaceId, [...SCOPES].filter((scope) => scope !== "admin"), "Columns agent");
  agent = made.actor;
  agentToken = made.token;
});

after(async () => {
  await getPool().end();
  await getAdminPool().end();
});

describe("task columns", () => {
  useServerlessPool();

  it("gives every workspace To do, Doing and Waiting, and a new workspace too", async () => {
    for (const actor of [mark, ridgeon, outsider]) {
      const columns = await columnsOf(actor);
      assert.deepEqual(columns.map((column) => [column.name, column.kind]), [["To do", "todo"], ["Doing", "doing"], ["Waiting", "waiting"]]);
    }
    const eclipse = (await columnsOf(mark)).map((column) => column.id);
    const own = (await columnsOf(ridgeon)).map((column) => column.id);
    assert.equal(eclipse.filter((id) => own.includes(id)).length, 0);
  });

  it("adds, renames and reorders columns, keeps To do first, and refuses Done or a repeated name", async () => {
    const review = await freshColumn(mark, "Review");
    assert.deepEqual((await columnsOf(mark)).map((column) => column.name), ["To do", "Doing", "Waiting", "Review"]);
    await moveTaskColumn(mark, review.id, 1);
    assert.deepEqual((await columnsOf(sam)).map((column) => column.name), ["To do", "Review", "Doing", "Waiting"]);
    await moveTaskColumn(mark, review.id, 0);
    assert.deepEqual((await columnsOf(mark)).map((column) => column.name), ["To do", "Review", "Doing", "Waiting"]);
    const todo = named(await columnsOf(mark), "To do");
    await assert.rejects(moveTaskColumn(mark, todo.id, 2), invalid(/To do stays first/));
    const doing = named(await columnsOf(mark), "Doing");
    await renameTaskColumn(sam, doing.id, "In progress");
    await moveTaskColumn(sam, doing.id, 3);
    assert.deepEqual((await columnsOf(priya)).map((column) => column.name), ["To do", "Review", "Waiting", "In progress"]);
    await assert.rejects(addTaskColumn(mark, { name: "done" }), invalid(/Done/));
    await assert.rejects(addTaskColumn(mark, { name: " review " }), invalid(/different name/));
    await assert.rejects(renameTaskColumn(mark, review.id, "Waiting"), invalid(/different name/));
    await assert.rejects(addTaskColumn(mark, { name: "   " }), invalid(/Enter a name/));
    await renameTaskColumn(mark, doing.id, "Doing");
    await moveTaskColumn(mark, doing.id, 2);
    const audit = await sql<{ event_type: string }>("select event_type from crm.audit_events where entity_id = $1 order by created_at", [review.id]);
    assert.deepEqual(audit.map((row) => row.event_type), ["task_column.created", "task_column.updated"]);
  });

  it("adds a column at the place asked for, never before To do, and at the end when the place is past it or not whole", async () => {
    const names = async () => (await columnsOf(ridgeon)).map((column) => column.name);
    const start = await names();
    assert.deepEqual(start, ["To do", "Doing", "Waiting"]);
    const added = [await freshColumn(ridgeon, "Triage", 1)];
    assert.deepEqual(await names(), ["To do", "Triage", "Doing", "Waiting"]);
    added.push(await freshColumn(ridgeon, "Before", 0));
    assert.deepEqual(await names(), ["To do", "Before", "Triage", "Doing", "Waiting"]);
    added.push(await freshColumn(ridgeon, "Check", 4));
    assert.deepEqual(await names(), ["To do", "Before", "Triage", "Doing", "Check", "Waiting"]);
    added.push(await freshColumn(ridgeon, "Last", 99));
    added.push(await freshColumn(ridgeon, "Half", 1.5));
    assert.deepEqual(await names(), ["To do", "Before", "Triage", "Doing", "Check", "Waiting", "Last", "Half"]);
    assert.deepEqual((await columnsOf(ridgeon)).map((column) => column.position), [0, 1, 2, 3, 4, 5, 6, 7]);
    const audit = await sql<{ changes: { after: { position: number } } }>("select changes from crm.audit_events where entity_id = $1", [added[2].id]);
    assert.equal(audit[0]?.changes.after.position, 4);
    for (const column of added) await removeTaskColumn(ridgeon, column.id);
    assert.deepEqual(await names(), start);
  });

  it("keeps columns to their workspace: nobody reads, changes or uses another workspace's columns", async () => {
    const own = await freshColumn(ridgeon, "Mark only");
    assert.ok(!(await columnsOf(mark)).some((column) => column.id === own.id));
    assert.ok(!(await columnsOf(agent)).some((column) => column.id === own.id));
    const seen = await queryAsUser(sam.userId, "select id from crm.task_columns where id = $1", [own.id]);
    assert.equal(seen.length, 0);
    await assert.rejects(renameTaskColumn(mark, own.id, "Taken"), hidden);
    await assert.rejects(moveTaskColumn(mark, own.id, 1), hidden);
    await assert.rejects(removeTaskColumn(mark, own.id), hidden);
    await assert.rejects(removeTaskColumn(outsider, own.id), hidden);
    await assert.rejects(
      queryAsUser(sam.userId, "insert into crm.task_columns (workspace_id, kind, name, position) values ($1, 'custom', 'Sneaky', 9)", [ridgeon.workspaceId]),
      /row-level security/,
    );
    await assert.rejects(
      queryAsUser(sam.userId, "insert into crm.task_columns (workspace_id, kind, name, position) values ($1, 'doing', 'Second doing', 9)", [mark.workspaceId]),
      /row-level security/,
    );
    await assert.rejects(queryAsUser(sam.userId, "delete from crm.task_columns where id = $1", [own.id]), /permission denied/);
    const task = await make(mark, "Not in Mark's column");
    await assert.rejects(updateTask(mark, task.id, { column: own.id }), gone);
    await assert.rejects(updateTask(mark, task.id, { column: "Mark only" }), invalid(/no column called/));
    await assert.rejects(queryAsUser(mark.userId, "update crm.tasks set column_id = $2 where id = $1", [task.id, own.id]), /column/);
    assert.equal((await getTask(mark, task.id)).columnName, "To do");
  });

  it("moves a task to any column by id or name, and names the column in status, activity, export and undo", async () => {
    const review = named(await columnsOf(mark), "Review");
    const task = await make(mark, "Read the contract", { column: "review" });
    assert.deepEqual([task.status, task.columnId, task.columnName], ["custom", review.id, "Review"]);
    const moved = (await updateTask(mark, task.id, { status: "waiting" }, { provenance: PROVENANCE })).body.task;
    assert.deepEqual([moved.status, moved.columnName], ["waiting", "Waiting"]);
    const back = (await updateTask(mark, task.id, { column: review.id }, { provenance: PROVENANCE })).body.task;
    assert.equal(back.columnName, "Review");
    const last = (await events(task.id)).at(-1)!;
    assert.deepEqual(last.changes.fields, ["status", "columnId"]);
    assert.deepEqual(last.changes.after, { status: "custom", columnId: review.id, columnName: "Review" });
    const activity = await taskActivity(mark, task.id);
    assert.equal(activity[0].text, "Moved it to Review");
    assert.equal(activity[1].text, "Moved it to Waiting");
    const change = (await listRecentChanges(mark, { entityType: "task" })).find((item) => item.entityId === task.id && item.type === "task.updated")!;
    assert.match(change.summary, /Column from Waiting to Review/);
    assert.equal((await describeUndo(mark, change.id)).canUndo, true);
    await undoAuditEvent(mark, change.id, { operation: "undo_change" });
    assert.equal((await getTask(mark, task.id)).columnName, "Waiting");
    await assert.rejects(updateTask(mark, task.id, { column: "Done" }), invalid(/completed true/));
    await assert.rejects(updateTask(mark, task.id, { column: "Nowhere" }), invalid(/Columns: To do, Review, Doing, Waiting, Done/));
    await assert.rejects(updateTask(mark, task.id, { column: "Review", status: "doing" }), invalid(/not both/));
    const listed = await listTasks(mark, { column: "waiting", query: "Read the contract" });
    assert.deepEqual(listed.data.map((item) => item.id), [task.id]);
    await updateTask(mark, task.id, { column: "Review" }, { provenance: PROVENANCE });
    const sheet = await exportTasksCsv(mark);
    const header = sheet.rows[0] as string[];
    const row = sheet.rows.find((cells) => cells[0] === "Read the contract") as string[];
    assert.equal(row[header.indexOf("Status")], "Review");
    await assert.rejects(listTasks(mark, { column: "Nowhere" }), invalid(/no column called “Nowhere”. Columns: To do, Review, Doing, Waiting, Done/));
    await assert.rejects(listTasks(mark, { column: review.id.replace(/^.{8}/, "00000000") }), gone);
  });

  it("never offers to undo into a removed column, and names columns from the change itself", async () => {
    const draft = await freshColumn(mark, "Drafting");
    const task = await make(mark, "Draft the letter", { column: draft.id });
    await updateTask(mark, task.id, { status: "waiting" }, { provenance: PROVENANCE });
    const change = (await listRecentChanges(mark, { entityType: "task" })).find((item) => item.entityId === task.id && item.type === "task.updated")!;
    assert.match(change.summary, /Column from Drafting to Waiting/);
    assert.equal(change.canUndo, true);
    await removeTaskColumn(mark, draft.id);
    const after = (await listRecentChanges(mark, { entityType: "task" })).find((item) => item.id === change.id)!;
    assert.equal(after.canUndo, false);
    assert.equal(after.reason, COLUMN_REMOVED);
    assert.match(after.summary, /Column from Drafting to Waiting/);
    assert.equal((await describeUndo(mark, change.id)).canUndo, false);
    await assert.rejects(undoAuditEvent(mark, change.id, { operation: "undo_change" }));
    assert.equal((await getTask(mark, task.id)).columnName, "Waiting");
  });

  it("says the column changed since, not the status, when a move to a custom column is undone late", async () => {
    const task = await make(mark, "Late undo");
    await updateTask(mark, task.id, { column: "Review" }, { provenance: PROVENANCE });
    const change = (await listRecentChanges(mark, { entityType: "task" })).find((item) => item.entityId === task.id && item.type === "task.updated")!;
    await updateTask(mark, task.id, { status: "todo" }, { provenance: PROVENANCE });
    const late = await describeUndo(mark, change.id);
    assert.equal(late.canUndo, false);
    assert.equal(late.reason, "Can't undo: Column has changed since (now To do).");
  });

  it("falls back to the system column for todo, doing or waiting when no column has that name", async () => {
    const doing = named(await columnsOf(mark), "Doing");
    await renameTaskColumn(mark, doing.id, "In progress");
    try {
      const task = await make(mark, "Kind fallback", { column: "doing" });
      assert.equal(task.columnId, doing.id);
      const byKind = { taskId: task.id, column: "doing" };
      assert.ok(describeAction("update_task", byKind, await recordNames(mark, [byKind], ["update_task"])).lines.includes("Column: In progress"));
      const byId = { title: "Card by id", column: doing.id, sendToClickUp: false };
      assert.ok(describeAction("create_task", byId, await recordNames(mark, [byId], ["create_task"])).lines.includes("Column: In progress"));
      assert.equal((await updateTask(mark, task.id, { column: "WAITING" })).body.task.status, "waiting");
      assert.deepEqual((await listTasks(mark, { column: "waiting", query: "Kind fallback" })).data.map((item) => item.id), [task.id]);
    } finally {
      await renameTaskColumn(mark, doing.id, "Doing");
    }
  });

  it("refuses another workspace's column from every route, by id or name", async () => {
    const own = named(await columnsOf(ridgeon), "Mark only");
    const target = await make(mark, "Cross workspace target");
    const before = await sql<{ n: number }>("select count(*)::int as n from crm.tasks");
    const refusals: { route: string; attempt: () => Promise<unknown> }[] = [];
    for (const column of [own.id, own.name]) {
      refusals.push(
        { route: `create ${column}`, attempt: () => createTask(mark, { title: "Cross create", column }, { provenance: PROVENANCE }) },
        { route: `update ${column}`, attempt: () => updateTask(mark, target.id, { column }, { provenance: PROVENANCE }) },
        { route: `agent create ${column}`, attempt: () => createTask(agent, { title: "Cross agent", column }, { provenance: PROVENANCE }) },
        {
          route: `REST create ${column}`,
          attempt: async () => {
            const response = await restCreateTask(bearer("http://crm.test/api/v1/tasks", { method: "POST", body: JSON.stringify({ title: "Cross REST", column }) }));
            if (response.status < 400) throw new Error(`REST create answered ${response.status}`);
            throw new CrmError("refused", "refused", response.status);
          },
        },
        {
          route: `MCP create ${column}`,
          attempt: async () => {
            const result = await mcpCall(mark, "create_next_action", { title: "Cross MCP", column });
            if (!result.isError) throw new Error("MCP created it");
            throw new CrmError("refused", result.text, 400);
          },
        },
        {
          route: `MCP update ${column}`,
          attempt: async () => {
            const result = await mcpCall(mark, "update_next_action", { id: target.id, column });
            if (!result.isError) throw new Error("MCP moved it");
            throw new CrmError("refused", result.text, 400);
          },
        },
        {
          route: `assistant create ${column}`,
          attempt: async () => {
            const result = (await runTool(mark, "create_task", { title: "Cross assistant", column, sendToClickUp: false })) as { error?: string };
            if (!result.error) throw new Error("the assistant created it");
            throw new CrmError("refused", result.error, 400);
          },
        },
        {
          route: `assistant update ${column}`,
          attempt: async () => {
            const result = (await runTool(mark, "update_task", { taskId: target.id, column })) as { error?: string };
            if (!result.error) throw new Error("the assistant moved it");
            throw new CrmError("refused", result.error, 400);
          },
        },
      );
    }
    for (const { route, attempt } of refusals) {
      await assert.rejects(attempt(), (error: unknown) => error instanceof CrmError && error.status >= 400 && error.status < 500, route);
    }
    const patched = await restPatchTask(bearer(`http://crm.test/api/v1/tasks/${target.id}`, { method: "PATCH", body: JSON.stringify({ column: own.id }) }), { params: Promise.resolve({ id: target.id }) });
    assert.ok(patched.status === 404 || patched.status === 409, String(patched.status));
    assert.deepEqual(await sql<{ n: number }>("select count(*)::int as n from crm.tasks"), before);
    assert.equal((await getTask(mark, target.id)).columnName, "To do");
  });

  it("lets a move and a removal of the same column race without a deadlock or a task left in a missing column", async () => {
    for (let round = 0; round < 8; round += 1) {
      const column = await freshColumn(mark, `Racing ${round}`);
      const task = await make(mark, `Race task ${round}`);
      const results = await Promise.allSettled([updateTask(mark, task.id, { column: column.id }, { provenance: PROVENANCE }), removeTaskColumn(priya, column.id)]);
      for (const result of results) {
        if (result.status === "rejected") {
          assert.doesNotMatch(String(result.reason), /deadlock/i);
          assert.ok(gone(result.reason), String(result.reason));
        }
      }
      assert.equal((await getTask(mark, task.id)).columnName, "To do");
    }
  });

  it("keeps a task's column when its assignee is removed from the workspace", async () => {
    const lee = await member("lee@columns.test", "Lee Leaver", mark, "member");
    const column = await freshColumn(mark, "Lee's column");
    const task = await make(lee, "Lee's task", { column: column.id });
    await removeMember(mark, lee.userId);
    const handed = await getTask(mark, task.id);
    assert.deepEqual([handed.ownerId, handed.columnId, handed.workspaceId], [mark.userId, column.id, mark.workspaceId]);
    await removeTaskColumn(mark, column.id);
  });

  it("never lets an agent token write columns", async () => {
    const doing = named(await columnsOf(mark), "Doing");
    await assert.rejects(withActor(agent, (db) => db.query("insert into crm.task_columns (workspace_id, kind, name, position) values ($1, 'custom', 'Agent column', 9)", [mark.workspaceId])), /permission denied/);
    await assert.rejects(withActor(agent, (db) => db.query("update crm.task_columns set name = 'Agent name' where id = $1", [doing.id])), /permission denied/);
    await assert.rejects(withActor(agent, (db) => db.query("delete from crm.task_columns where id = $1", [doing.id])), /permission denied/);
    const listed = await mcpCall(agent, "list_task_columns", {});
    assert.ok((listed.json() as { columns: TaskBoardColumn[] }).columns.some((column) => column.id === doing.id));
  });

  it("stops at the column limit", async () => {
    const start = (await columnsOf(ridgeon)).length;
    const added: string[] = [];
    for (let count = start; count < TASK_COLUMN_LIMIT; count += 1) added.push(named(await addTaskColumn(ridgeon, { name: `Limit ${count}` }), `Limit ${count}`).id);
    assert.equal((await columnsOf(ridgeon)).length, TASK_COLUMN_LIMIT);
    await assert.rejects(addTaskColumn(ridgeon, { name: "One too many" }), invalid(/up to 20 columns/));
    for (const id of added) await removeTaskColumn(ridgeon, id);
  });

  it("completes into Done and reopens into To do or the column asked for", async () => {
    const review = named(await columnsOf(mark), "Review");
    const task = await make(mark, "Close the loop", { column: review.id });
    await completeTask(mark, task.id);
    await assert.rejects(updateTask(mark, task.id, { column: "Doing" }), invalid(/Reopen it first/));
    assert.equal((await reopenTask(mark, task.id)).body.task.columnName, "To do");
    await completeTask(mark, task.id);
    const reopened = (await updateTask(mark, task.id, { completed: false, column: "Review" })).body.task;
    assert.deepEqual([reopened.completedAt, reopened.columnName], [null, "Review"]);
  });

  it("lets only the assignee and the creator move a task, whichever column, and hides it from everyone else", async () => {
    const review = named(await columnsOf(mark), "Review");
    const task = await make(mark, "Mark's private task", { ownerId: mark.userId });
    await withActor(mark, (db) => addTaskParticipantsInDb(db, mark, task.id, [sam.userId]));
    await assert.rejects(updateTask(sam, task.id, { column: review.id }), forbidden);
    await assert.rejects(updateTask(sam, task.id, { status: "doing" }), forbidden);
    await assert.rejects(updateTask(priya, task.id, { column: review.id }), hidden);
    await assert.rejects(updateTask(outsider, task.id, { column: review.id }), hidden);
    const priyas = await make(priya, "Priya's task");
    await assert.rejects(updateTask(mark, priyas.id, { column: "Review" }), hidden);
    assert.equal((await getTask(priya, priyas.id)).columnName, "To do");
  });

  it("removes only custom columns and moves their tasks to To do for everyone, without showing the remover anyone else's task", async () => {
    const parked = await freshColumn(mark, "Parked");
    const mine = await make(mark, "Mark's parked task", { column: parked.id });
    const hers = await make(priya, "Priya's parked task", { column: "Parked" });
    const hook = (await createWebhook(priya, { url: "https://hooks.example.com/columns", events: ["task.updated", "task_column.removed"] }, { lookup: async () => ["93.184.216.34"] })).endpoint;
    for (const column of (await columnsOf(mark)).filter((item) => item.kind !== "custom")) {
      await assert.rejects(removeTaskColumn(mark, column.id), invalid(/can't be removed/));
    }
    const finished = await make(mark, "Mark's finished parked task", { column: parked.id });
    await completeTask(mark, finished.id);
    const finishedEvents = (await events(finished.id)).length;
    const left = await removeTaskColumn(mark, parked.id);
    assert.equal((await events(finished.id)).length, finishedEvents, "a done task moves without an event");
    assert.equal((await getTask(mark, finished.id)).columnName, "To do");
    assert.ok(!left.some((column) => column.id === parked.id));
    assert.equal((await getTask(mark, mine.id)).columnName, "To do");
    const herTask = await getTask(priya, hers.id);
    assert.deepEqual([herTask.status, herTask.columnName], ["todo", "To do"]);
    assert.equal((await taskActivity(priya, hers.id))[0].text, "Moved it to To do when Parked was removed");
    const marksView = await queryAsUser(mark.userId, "select 1 from crm.audit_events where entity_id = $1", [hers.id]);
    assert.equal(marksView.length, 0);
    const delivered = await sql<{ entity: string; event_type: string }>(
      "select payload -> 'entity' ->> 'id' as entity, event_type from crm.webhook_deliveries where endpoint_id = $1 order by created_at",
      [hook.id],
    );
    assert.ok(delivered.some((row) => row.entity === hers.id && row.event_type === "task.updated"));
    assert.ok(!delivered.some((row) => row.entity === mine.id), "Priya's webhook never hears about Mark's task");
    assert.ok(delivered.some((row) => row.event_type === "task_column.removed"));
    assert.deepEqual((await columnsOf(mark)).map((column) => column.position), [0, 1, 2, 3]);
  });

  it("maps a task's column when it moves workspace: same kind, or To do for a custom one", async () => {
    const company = (await createCompany(mark, { name: "Northwind", domain: "northwind-columns.test" })).body.company;
    const extra = await freshColumn(mark, "Quoting");
    const waiting = await make(mark, "Waiting on Northwind", { companyId: company.id, status: "waiting" });
    const quoting = await make(mark, "Quote Northwind", { companyId: company.id, column: extra.id });
    await moveRecordsToWorkspace(mark, { companyIds: [company.id], workspaceId: ridgeon.workspaceId }, PROVENANCE);
    const target = await columnsOf(ridgeon);
    const movedWaiting = await getTask(ridgeon, waiting.id);
    const movedQuoting = await getTask(ridgeon, quoting.id);
    assert.deepEqual([movedWaiting.columnId, movedWaiting.columnName], [named(target, "Waiting").id, "Waiting"]);
    assert.deepEqual([movedQuoting.columnId, movedQuoting.status], [named(target, "To do").id, "todo"]);
    const stray = await sql<{ id: string }>(
      "select t.id from crm.tasks t join crm.task_columns c on c.id = t.column_id where c.workspace_id <> t.workspace_id",
    );
    assert.deepEqual(stray, []);
  });

  it("lets every route set every kind of column: REST, MCP and the assistant", async () => {
    const review = await freshColumn(mark, "Reviewing");
    const created = await restCreateTask(bearer("http://crm.test/api/v1/tasks", { method: "POST", body: JSON.stringify({ title: "REST column task", column: "Reviewing" }) }));
    assert.equal(created.status, 201);
    const task = ((await created.json()) as { task: Task }).task;
    assert.equal(task.columnId, review.id);
    for (const body of [{ status: "doing" }, { status: "waiting" }, { status: "todo" }, { column: review.id }, { column: "Doing" }]) {
      const patched = await restPatchTask(bearer(`http://crm.test/api/v1/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: task.id }) });
      assert.equal(patched.status, 200, JSON.stringify(body));
    }
    const listed = await restListTasks(bearer("http://crm.test/api/v1/tasks?column=doing&q=REST%20column"));
    assert.deepEqual(((await listed.json()) as { data: Task[] }).data.map((item) => item.id), [task.id]);
    const columns = await restListColumns(bearer("http://crm.test/api/v1/task-columns"));
    assert.deepEqual(((await columns.json()) as { columns: TaskBoardColumn[] }).columns.map((column) => column.name), (await columnsOf(mark)).map((column) => column.name));

    const viaMcp = await mcpCall(mark, "create_next_action", { title: "MCP column task", column: "Reviewing" });
    const mcpTask = (viaMcp.json() as { task: Task }).task;
    assert.equal(mcpTask.columnName, "Reviewing");
    for (const args of [{ status: "doing" }, { status: "waiting" }, { status: "todo" }, { column: "reviewing" }]) {
      const result = await mcpCall(mark, "update_next_action", { id: mcpTask.id, ...args });
      assert.equal(result.isError, false, result.text);
    }
    assert.equal((await getTask(mark, mcpTask.id)).columnName, "Reviewing");
    const listedColumns = await mcpCall(agent, "list_task_columns", {});
    assert.ok((listedColumns.json() as { columns: TaskBoardColumn[] }).columns.some((column) => column.name === "Reviewing"));

    const made = (await runTool(mark, "create_task", { title: "Assistant column task", column: "Reviewing", sendToClickUp: false })) as { task?: Task; error?: string };
    assert.equal(made.error, undefined);
    assert.equal(made.task?.columnName, "Reviewing");
    for (const args of [{ status: "doing" }, { status: "waiting" }, { status: "todo" }, { column: "Reviewing" }]) {
      const result = (await runTool(mark, "update_task", { taskId: made.task!.id, ...args })) as { task?: Task; error?: string };
      assert.equal(result.error, undefined, JSON.stringify(args));
    }
    const inColumn = (await runTool(mark, "list_tasks", { column: "Reviewing", query: "Assistant column" })) as { data: Task[] };
    assert.deepEqual(inColumn.data.map((item) => item.id), [made.task!.id]);
    const both = (await runTool(mark, "update_task", { taskId: made.task!.id, status: "doing", column: "Reviewing" })) as { error?: string };
    assert.match(both.error ?? "", /not both/);
  });

  it("puts the board's columns and every open task in them, in order", async () => {
    const board = await taskBoard(mark, { mine: true });
    assert.deepEqual(board.columns.map((column) => column.id), (await columnsOf(mark)).map((column) => column.id));
    const ids = new Set(board.columns.map((column) => column.id));
    assert.ok(board.tasks.filter((task) => !task.completedAt).every((task) => ids.has(task.columnId)));
  });

  it("backfills existing tasks from their status and runs twice", async () => {
    const doing = await make(sam, "Backfill doing", { status: "doing" });
    const waiting = await make(sam, "Backfill waiting", { status: "waiting" });
    const plain = await make(sam, "Backfill todo");
    await sql("alter table crm.tasks alter column column_id drop not null");
    await sql("alter table crm.tasks disable trigger tasks_column_place");
    await sql("update crm.tasks set column_id = null where id = any($1::uuid[])", [[doing.id, waiting.id, plain.id]]);
    await sql("alter table crm.tasks enable trigger tasks_column_place");
    const before = await sql<{ updated_at: Date }>("select updated_at from crm.tasks where id = $1", [doing.id]);
    await reapplyMigrationsFrom(MIGRATION);
    await reapplyMigrationsFrom(MIGRATION);
    assert.equal((await getTask(sam, doing.id)).columnName, "Doing");
    assert.equal((await getTask(sam, waiting.id)).columnName, "Waiting");
    assert.equal((await getTask(sam, plain.id)).columnName, "To do");
    const afterwards = await sql<{ updated_at: Date }>("select updated_at from crm.tasks where id = $1", [doing.id]);
    assert.equal(afterwards[0].updated_at.getTime(), before[0].updated_at.getTime());
    const nullable = await sql<{ is_nullable: string }>("select is_nullable from information_schema.columns where table_schema = 'crm' and table_name = 'tasks' and column_name = 'column_id'");
    assert.equal(nullable[0].is_nullable, "NO");
  });
});

describe("Orbit Agent moves the task between columns", () => {
  let auth: AuthenticatedCompanion;
  let owner: UserActor;
  let colleague: UserActor;

  before(async () => {
    owner = { ...(await createUser("runner@columns.test", "Rae Runner")), workspaceName: "Runner" };
    colleague = await member("colleague@columns.test", "Cole League", owner, "admin");
    auth = (await pairMac(owner)).auth;
  });

  beforeEach(async () => {
    await sql("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
  });

  useServerlessPool();

  async function handed(title: string, extra: Record<string, unknown> = {}) {
    const created = await make(owner, title, extra);
    await handTaskToAgent(owner, created.id);
    return created;
  }

  async function column(taskId: string) {
    return (await getTask(owner, taskId)).columnName;
  }

  async function agentMoves(taskId: string) {
    return (await events(taskId)).filter((row) => row.operation === "agent_move_task");
  }

  it("puts a handed-over task in Doing, Waiting while it needs you, and Doing again once answered, as Orbit Agent asked by the owner", async () => {
    const created = await handed("Refresh Halden contacts");
    assert.equal(await column(created.id), "Doing");
    const work = await claimJob(auth);
    await work.open();
    assert.equal(await column(created.id), "Doing");
    await work.ask({ toolUseId: "halden-card", toolName: "mcp__orbit__create_task", input: { title: "Call Halden" } });
    assert.equal(await column(created.id), "Waiting");
    await answerTaskRunCard(owner, created.id, "halden-card", { approve: false });
    assert.equal(await column(created.id), "Doing");
    const moves = await agentMoves(created.id);
    assert.deepEqual(moves.map((row) => (row.changes.after as { columnName: string }).columnName), ["Doing", "Waiting", "Doing"]);
    assert.ok(moves.every((row) => row.actor_type === "user" && row.actor_user_id === owner.userId && row.source === "assistant"));
    const activity = await taskActivity(owner, created.id);
    const moved = activity.find((item) => item.text === "Moved it to Waiting")!;
    assert.deepEqual([moved.who, moved.kind, moved.askedBy], ["Orbit Agent", "assistant", "Rae Runner"]);
    assert.equal((await getTask(owner, created.id)).completedAt, null);
  });

  it("feeds webhooks for an agent's move the same way as a person's, only to endpoints whose creator sees the task", async () => {
    const lookup = async () => ["93.184.216.34"];
    const mine = (await createWebhook(owner, { url: "https://hooks.example.com/runner", events: ["task.updated"] }, { lookup })).endpoint;
    const theirs = (await createWebhook(colleague, { url: "https://hooks.example.com/colleague", events: ["task.updated"] }, { lookup })).endpoint;
    const created = await handed("Webhook run");
    const rows = await sql<{ endpoint_id: string; source: string; user_id: string; column: string }>(
      `select endpoint_id, payload ->> 'source' as source, payload -> 'actor' ->> 'userId' as user_id, payload -> 'data' -> 'after' ->> 'columnName' as column
       from crm.webhook_deliveries where payload -> 'entity' ->> 'id' = $1`,
      [created.id],
    );
    assert.deepEqual(rows.map((row) => [row.endpoint_id, row.source, row.user_id, row.column]), [[mine.id, "assistant", owner.userId, "Doing"]]);
    assert.ok(!rows.some((row) => row.endpoint_id === theirs.id));
    await sql("update crm.webhook_endpoints set enabled = false where id = any($1::uuid[])", [[mine.id, theirs.id]]);
  });

  it("puts a finished run with Looks done, a failed run and an offline Mac in Waiting, and leaves a stopped one where it is", async () => {
    const offered = await handed("Draft the Q1 plan");
    let work = await claimJob(auth);
    await work.open();
    const asked = await work.ask({ toolUseId: "done-1", toolName: "mcp__orbit__update_task", input: { taskId: offered.id, completed: true } });
    assert.deepEqual(asked.decision, { behavior: "deny", message: JSON.stringify({ error: TASK_RUN_OFFERED }) });
    await work.complete();
    assert.equal(await column(offered.id), "Waiting");
    const closed = await closeTaskFromAgentOffer(owner, offered.id);
    assert.ok(closed.completedAt);

    const failing = await handed("Summarise Vela call");
    work = await claimJob(auth);
    await work.open();
    const { failCompanionJob } = await import("@/lib/companion/jobs");
    await failCompanionJob(auth, work.job.id, "Claude Code crashed");
    assert.equal(await column(failing.id), "Waiting");

    const offline = await handed("Not picked up");
    const job = await sql<{ id: string }>("select j.id from crm.ai_companion_jobs j join crm.assistant_conversations c on c.id = j.conversation_id where c.task_id = $1 order by j.created_at desc limit 1", [offline.id]);
    await cancelCompanionJob(owner, job[0].id, "expired");
    assert.equal(await column(offline.id), "Waiting");

    const stopped = await handed("Stop me");
    await updateTask(owner, stopped.id, { status: "todo" }, { provenance: PROVENANCE });
    await stopTaskRun(owner, stopped.id);
    assert.equal(await column(stopped.id), "To do");

    const quiet = await handed("Finish quietly");
    work = await claimJob(auth);
    await work.open();
    await updateTask(owner, quiet.id, { status: "waiting" }, { provenance: PROVENANCE });
    await work.complete();
    assert.equal(await column(quiet.id), "Waiting", "a run that ends with nothing to decide leaves the task where it is");
  });

  it("keeps a person's drag while the agent works, and the agent carries on", async () => {
    const review = named(await addTaskColumn(owner, { name: "Review" }), "Review");
    const created = await handed("Prepare for Acme pricing call");
    const work = await claimJob(auth);
    await work.open();
    await updateTask(owner, created.id, { column: review.id }, { provenance: PROVENANCE });
    await work.post({ kind: "step", key: "acme-step", text: "Reading the last call" });
    assert.equal(await column(created.id), "Review");
    const run = await sql<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [work.job.id]);
    assert.equal(run[0].status, "running");
    await work.ask({ toolUseId: "acme-card", toolName: "mcp__orbit__create_task", input: { title: "Send pricing" } });
    assert.equal(await column(created.id), "Waiting");
  });

  it("never touches a done or archived task and never marks one done", async () => {
    const created = await handed("Close before the agent");
    const work = await claimJob(auth);
    await work.open();
    await completeTask(owner, created.id);
    await work.ask({ toolUseId: "late-card", toolName: "mcp__orbit__create_task", input: { title: "x" } }).catch(() => null);
    await work.complete().catch(() => null);
    const done = await getTask(owner, created.id);
    assert.ok(done.completedAt);
    assert.equal(done.columnName, "Doing");
    assert.equal((await agentMoves(created.id)).length, 1);
    const archived = await handed("Archive before the agent");
    await updateTask(owner, archived.id, { status: "todo" }, { provenance: PROVENANCE });
    await archiveTask(owner, archived.id, { provenance: PROVENANCE });
    await query("select private.place_task_agent_runs()");
    assert.equal((await sql<{ name: string }>("select c.name from crm.tasks t join crm.task_columns c on c.id = t.column_id where t.id = $1", [archived.id]))[0].name, "To do");
    assert.equal((await agentMoves(archived.id)).length, 1);
    const completedByAgent = await sql<{ id: string }>("select id from crm.audit_events where source = 'assistant' and event_type = 'task.completed' and actor_user_id = $1", [owner.userId]);
    assert.deepEqual(completedByAgent, []);
  });

  it("moves the task later from the cron when a person held it at that moment", async () => {
    const created = await handed("Held while it needs you");
    const work = await claimJob(auth);
    await work.open();
    const holder = await getAdminPool().connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from crm.tasks where id = $1 for no key update", [created.id]);
      await work.ask({ toolUseId: "held-card", toolName: "mcp__orbit__create_task", input: { title: "Call them" } });
      await holder.query("commit");
    } finally {
      holder.release();
    }
    assert.equal((await getTask(owner, created.id)).withAgent?.state, "needs_you");
    assert.equal(await column(created.id), "Doing");
    await query("select private.place_task_agent_runs()");
    assert.equal(await column(created.id), "Waiting");
    assert.equal((await agentMoves(created.id)).length, 2);
    await query("select private.place_task_agent_runs()");
    assert.equal((await agentMoves(created.id)).length, 2);
  });

  it("leaves a task where a person dragged it after a move the cron would have caught up on", async () => {
    const elsewhere = named(await addTaskColumn(owner, { name: "Parked by hand" }), "Parked by hand");
    const created = await handed("Held, then dragged");
    const work = await claimJob(auth);
    await work.open();
    const holder = await getAdminPool().connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from crm.tasks where id = $1 for no key update", [created.id]);
      await work.ask({ toolUseId: "dragged-card", toolName: "mcp__orbit__create_task", input: { title: "Call them" } });
      await holder.query("commit");
    } finally {
      holder.release();
    }
    assert.equal(await column(created.id), "Doing");
    await updateTask(owner, created.id, { column: elsewhere.id }, { provenance: PROVENANCE });
    await query("select private.place_task_agent_runs()");
    assert.equal(await column(created.id), "Parked by hand");
    assert.equal((await agentMoves(created.id)).length, 1);
    const run = await sql<{ placed: string | null; skipped_column: string | null }>("select placed, skipped_column from crm.task_agent_runs where task_id = $1", [created.id]);
    assert.deepEqual(run, [{ placed: "waiting", skipped_column: null }]);
    await query("select private.place_task_agent_runs()");
    assert.equal(await column(created.id), "Parked by hand");
  });

  it("keeps a person's drag after a move skipped at queued, when the run then starts working", async () => {
    const elsewhere = named(await addTaskColumn(owner, { name: "Parked at queued" }), "Parked at queued");
    const created = await handed("Skipped at queued");
    const conversation = await sql<{ id: string }>("select id from crm.assistant_conversations where task_id = $1", [created.id]);
    await sql("update crm.task_agent_runs set placed = null where task_id = $1", [created.id]);
    const holder = await getAdminPool().connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from crm.tasks where id = $1 for no key update", [created.id]);
      await sql("select private.sync_task_agent_run($1)", [conversation[0].id]);
      await holder.query("commit");
    } finally {
      holder.release();
    }
    const skipped = await sql<{ placed: string | null; skipped: boolean }>("select placed, skipped_column is not null as skipped from crm.task_agent_runs where task_id = $1", [created.id]);
    assert.deepEqual(skipped, [{ placed: "doing", skipped: true }]);
    await updateTask(owner, created.id, { column: elsewhere.id }, { provenance: PROVENANCE });
    const work = await claimJob(auth);
    await work.open();
    assert.equal((await getTask(owner, created.id)).withAgent?.state, "working");
    assert.equal(await column(created.id), "Parked at queued");
    await query("select private.place_task_agent_runs()");
    assert.equal(await column(created.id), "Parked at queued");
    assert.equal((await agentMoves(created.id)).length, 1);
  });

  it("still makes a skipped move when the task only left its column because the column was removed", async () => {
    const doomed = named(await addTaskColumn(owner, { name: "Soon removed" }), "Soon removed");
    const created = await handed("Column removed under a skip");
    const work = await claimJob(auth);
    await work.open();
    await updateTask(owner, created.id, { column: doomed.id }, { provenance: PROVENANCE });
    const holder = await getAdminPool().connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from crm.tasks where id = $1 for no key update", [created.id]);
      await work.ask({ toolUseId: "removed-card", toolName: "mcp__orbit__create_task", input: { title: "Call them" } });
      await holder.query("commit");
    } finally {
      holder.release();
    }
    assert.equal(await column(created.id), "Soon removed");
    await removeTaskColumn(owner, doomed.id);
    assert.equal(await column(created.id), "To do");
    await query("select private.place_task_agent_runs()");
    assert.equal(await column(created.id), "Waiting");
  });

  it("keeps a person's drag to To do out of a column that is then removed, even with a skipped move pending", async () => {
    const left = named(await addTaskColumn(owner, { name: "Left behind" }), "Left behind");
    const created = await handed("Dragged out before a removal");
    const work = await claimJob(auth);
    await work.open();
    await updateTask(owner, created.id, { column: left.id }, { provenance: PROVENANCE });
    const holder = await getAdminPool().connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from crm.tasks where id = $1 for no key update", [created.id]);
      await work.ask({ toolUseId: "dragged-out-card", toolName: "mcp__orbit__create_task", input: { title: "Call them" } });
      await holder.query("commit");
    } finally {
      holder.release();
    }
    await updateTask(owner, created.id, { status: "todo" }, { provenance: PROVENANCE });
    await removeTaskColumn(owner, left.id);
    const todo = (await columnsOf(owner)).find((item) => item.kind === "todo")!;
    const run = await sql<{ skipped: string | null }>("select skipped_column::text as skipped from crm.task_agent_runs where task_id = $1", [created.id]);
    assert.notEqual(run[0].skipped, todo.id);
    await query("select private.place_task_agent_runs()");
    assert.equal(await column(created.id), "To do");
  });

  it("shows an agent's move in recent changes as Orbit Agent, asked by the owner, and the owner can still undo it", async () => {
    const created = await handed("Recent change by the agent");
    const moves = await sql<{ id: string }>("select id from crm.audit_events where entity_id = $1 and operation = 'agent_move_task'", [created.id]);
    const change = (await listRecentChanges(owner, { entityType: "task" })).find((item) => item.id === moves[0].id)!;
    assert.deepEqual(change.by, { kind: "assistant", who: "Orbit Agent", askedBy: "Rae Runner" });
    assert.equal(change.canUndo, true);
    const own = await make(owner, "Recent change by a person");
    await updateTask(owner, own.id, { status: "waiting" }, { provenance: PROVENANCE });
    const mine = (await listRecentChanges(owner, { entityType: "task" })).find((item) => item.entityId === own.id && item.type === "task.updated")!;
    assert.deepEqual(mine.by, { kind: "person", who: "Rae Runner", askedBy: null });
    assert.deepEqual((await describeUndo(owner, change.id)).by, change.by);
  });

  it("never deadlocks a run's state change against a person's edits of the same task", async () => {
    for (let round = 0; round < 12; round += 1) {
      const created = await handed(`Column race ${round}`);
      const work = await claimJob(auth);
      await work.open();
      const edits = [
        () => updateTask(owner, created.id, { status: round % 2 === 0 ? "todo" : "waiting" }, { provenance: PROVENANCE }),
        () => updateTask(owner, created.id, { title: `Column race ${round} renamed` }, { provenance: PROVENANCE }),
        () => completeTask(owner, created.id),
      ];
      const results = await Promise.allSettled([
        work.ask({ toolUseId: `race-${round}`, toolName: "mcp__orbit__create_task", input: { title: "x" } }),
        edits[round % edits.length](),
        work.post({ kind: "step", key: `race-step-${round}`, text: "Working" }),
        work.complete(),
      ]);
      for (const result of results) {
        if (result.status === "rejected") assert.doesNotMatch(String(result.reason), /deadlock/i);
      }
      const after = await getTask(owner, created.id);
      if (after.completedAt) assert.equal(after.withAgent ?? null, null);
    }
  });
});

describe("Looks done with an open checklist", () => {
  let auth: AuthenticatedCompanion;
  let owner: UserActor;

  before(async () => {
    owner = { ...(await createUser("checker@columns.test", "Chris Checker")), workspaceName: "Checks" };
    auth = (await pairMac(owner)).auth;
  });

  beforeEach(async () => {
    await sql("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
  });

  useServerlessPool();

  it("refuses to offer Looks done while items are unticked and tells the agent which", async () => {
    const created = await make(owner, "Send the renewal pack");
    const first = (await changeTaskChecklist(owner, created.id, { action: "add", body: "Attach the contract" })).body.item!;
    const second = (await changeTaskChecklist(owner, created.id, { action: "add", body: "Copy in finance" })).body.item!;
    await changeTaskChecklist(owner, created.id, { action: "tick", itemId: first.id });
    await handTaskToAgent(owner, created.id);
    const work = await claimJob(auth);
    await work.open();
    const refused = await work.ask({ toolUseId: "renewal-done", toolName: "mcp__orbit__update_task", input: { taskId: created.id, completed: true } });
    assert.equal(refused.decision?.behavior, "deny");
    const message = JSON.parse((refused.decision as { message: string }).message).error as string;
    assert.match(message, /1 checklist item is still open/);
    assert.ok(message.includes("Copy in finance") && message.includes(second.id));
    assert.ok(!message.includes("Attach the contract"));
    assert.deepEqual(await sql("select 1 from crm.task_done_offers where task_id = $1", [created.id]), []);
    const direct = await query<{ offered: boolean }>("select private.offer_task_done_by_agent($1, $2) as offered", [created.id, owner.userId]);
    assert.equal(direct.rows[0].offered, false);
    await changeTaskChecklist(owner, created.id, { action: "tick", itemId: second.id });
    const offered = await work.ask({ toolUseId: "renewal-done-2", toolName: "mcp__orbit__update_task", input: { taskId: created.id, completed: true } });
    assert.deepEqual(offered.decision, { behavior: "deny", message: JSON.stringify({ error: TASK_RUN_OFFERED }) });
    await work.complete();
    assert.equal((await getTask(owner, created.id)).withAgent?.state, "looks_done");
  });
});
