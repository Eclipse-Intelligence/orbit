import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PATCH as restPatchTask } from "@/app/api/v1/tasks/[id]/route";
import { POST as restCreateTask } from "@/app/api/v1/tasks/route";
import { GET as restListChecklist, POST as restAddItem } from "@/app/api/v1/tasks/[id]/checklist/route";
import { DELETE as restRemoveItem, PATCH as restPatchItem } from "@/app/api/v1/tasks/[id]/checklist/[itemId]/route";
import { describeAction, recordNames, runTool } from "@/lib/assistant/tools";
import { createCompany } from "@/lib/crm/companies";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { moveRecordsToWorkspace } from "@/lib/crm/move-workspace";
import { scopesForRole, SCOPES } from "@/lib/crm/scopes";
import { taskActivity } from "@/lib/crm/task-activity";
import { taskBoard } from "@/lib/crm/task-board";
import { changeTaskChecklist, readTaskChecklist } from "@/lib/crm/task-checklist";
import { taskDetail } from "@/lib/crm/task-detail";
import { taskLayout, setTaskLayout } from "@/lib/crm/task-layout";
import { createRepeatingTask, updateTaskFromApi } from "@/lib/crm/task-series";
import { createWebhook } from "@/lib/crm/webhooks";
import { addTaskParticipantsInDb, completeTask, createTask, getTask, listTasks, reopenTask, updateTask } from "@/lib/crm/tasks";
import { removeMember } from "@/lib/crm/team";
import { describeUndo, listRecentChanges, undoAuditEvent } from "@/lib/crm/undo";
import { createWorkspace } from "@/lib/crm/workspaces";
import type { AgentActor, Task, UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createCrmMcpServer } from "@/server/mcp/server";
import { createAgent, createUser, queryAsUser, resetDatabase, useServerlessPool } from "@/tests/helpers";

let mark: UserActor;
let ridgeon: UserActor;
let priya: UserActor;
let sam: UserActor;
let agent: AgentActor;
let agentToken: string;
let otherAgent: AgentActor;

const admin = () => getAdminPool();
const PROVENANCE = { operation: "test", source: "web" } as const;

const forbidden = (error: unknown) => error instanceof CrmError && error.status === 403;
const hidden = (error: unknown) => error instanceof CrmError && error.status === 404;

async function tagged(task: Task, userId: string) {
  await withActor(mark, (db) => addTaskParticipantsInDb(db, mark, task.id, [userId]));
}

async function events(taskId: string) {
  const result = await admin().query<{ event_type: string; entity_type: string; changes: Record<string, unknown> }>(
    "select event_type, entity_type, changes from crm.audit_events where entity_id = $1 order by created_at, id",
    [taskId],
  );
  return result.rows;
}

async function mcpCall(actor: UserActor | AgentActor, name: string, args: Record<string, unknown>) {
  const server = createCrmMcpServer(actor);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "task-board", version: "1.0.0" });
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

before(async () => {
  await resetDatabase();
  mark = { ...(await createUser("mark@board.test", "Mark Ridgeon")), workspaceName: "Eclipse" };
  const second = await createWorkspace(mark, { name: "Mark Ridgeon" });
  ridgeon = { ...mark, workspaceId: second.id, workspaceName: "Mark Ridgeon" };
  const person = await createUser("priya@board.test", "Priya Shah");
  await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [mark.workspaceId, person.userId]);
  priya = { ...person, workspaceId: mark.workspaceId, workspaceName: "Eclipse", role: "admin", scopes: scopesForRole("admin") };
  const other = await createUser("sam@board.test", "Sam Adams");
  await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, other.userId]);
  sam = { ...other, workspaceId: mark.workspaceId, workspaceName: "Eclipse", role: "member", scopes: scopesForRole("member") };
  const made = await createAgent(mark.workspaceId, [...SCOPES].filter((scope) => scope !== "admin"), "Board agent");
  agent = made.actor;
  agentToken = made.token;
  otherAgent = (await createAgent(mark.workspaceId, [...SCOPES].filter((scope) => scope !== "admin"), "Other agent")).actor;
});

after(async () => {
  await getPool().end();
  await getAdminPool().end();
});

describe("task status", () => {
  useServerlessPool();

  it("starts as todo and moves between columns for the assignee and the creator", async () => {
    const task = (await createTask(mark, { title: "Write the Q1 report", ownerId: priya.userId })).body.task;
    assert.equal(task.status, "todo");
    assert.deepEqual(task.checklist, { done: 0, total: 0 });
    const byAssignee = (await updateTask(priya, task.id, { status: "doing" })).body.task;
    assert.equal(byAssignee.status, "doing");
    const byCreator = (await updateTask(mark, task.id, { status: "waiting" })).body.task;
    assert.equal(byCreator.status, "waiting");
  });

  it("refuses status and checklist changes from a tagged person, admins included", async () => {
    const task = (await createTask(mark, { title: "Book the venue" })).body.task;
    await tagged(task, priya.userId);
    await assert.rejects(updateTask(priya, task.id, { status: "doing" }), forbidden);
    await assert.rejects(changeTaskChecklist(priya, task.id, { action: "add", body: "Call the hotel" }), forbidden);
    const item = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Call the hotel" })).body.item!;
    await assert.rejects(changeTaskChecklist(priya, task.id, { action: "tick", itemId: item.id }), forbidden);
    await assert.rejects(changeTaskChecklist(priya, task.id, { action: "remove", itemId: item.id }), forbidden);
    assert.equal((await getTask(mark, task.id)).status, "todo");
    assert.equal((await readTaskChecklist(priya, task.id)).length, 1);
    const direct = await queryAsUser<{ id: string }>(priya.userId, "update crm.task_checklist_items set done_at = now() where task_id = $1 returning id", [task.id]);
    assert.equal(direct.length, 0);
    await assert.rejects(
      queryAsUser(priya.userId, "insert into crm.task_checklist_items (task_id, body) values ($1, 'Sneaky')", [task.id]),
      (error: unknown) => (error as { code?: string }).code === "42501",
    );
  });

  it("resets status to todo when a task is reopened, and keeps it when completing", async () => {
    const task = (await createTask(mark, { title: "Send the proposal", status: "doing" })).body.task;
    assert.equal(task.status, "doing");
    const done = (await completeTask(mark, task.id)).body.task;
    assert.equal(done.status, "doing");
    const reopened = (await reopenTask(mark, task.id)).body.task;
    assert.equal(reopened.status, "todo");
    assert.equal(reopened.completedAt, null);
    await completeTask(mark, task.id);
    const viaPatch = (await updateTask(mark, task.id, { completed: false })).body.task;
    assert.equal(viaPatch.status, "todo");
  });

  it("refuses a status alone on a done task, on every route, and reopens into a status sent with completed false", async () => {
    const task = (await createTask(mark, { title: "Chase the contract" })).body.task;
    await completeTask(mark, task.id);
    const refusedLib = (error: unknown) => error instanceof CrmError && error.status === 400 && error.message === "This task is done. Reopen it first.";
    await assert.rejects(updateTask(mark, task.id, { status: "waiting" }), refusedLib);
    await assert.rejects(updateTaskFromApi(mark, { taskId: task.id }, { status: "waiting" }), refusedLib);
    const viaMcp = await mcpCall(mark, "update_next_action", { id: task.id, status: "waiting" });
    assert.match(viaMcp.text, /This task is done. Reopen it first./);
    const viaAssistant = (await runTool(mark, "update_task", { taskId: task.id, status: "waiting" })) as { error?: string };
    assert.match(String(viaAssistant.error), /This task is done. Reopen it first./);
    assert.ok((await getTask(mark, task.id)).completedAt);
    const sameStatus = (await updateTask(mark, task.id, { status: "todo" })).body.task;
    assert.ok(sameStatus.completedAt);
    const moved = (await updateTask(mark, task.id, { completed: false, status: "waiting" })).body.task;
    assert.equal(moved.completedAt, null);
    assert.equal(moved.status, "waiting");
    const reopenedEvent = (await events(task.id)).at(-1)!;
    assert.equal(reopenedEvent.event_type, "task.reopened");
    const doneWithStatus = (await updateTask(mark, task.id, { completed: true, status: "doing" })).body.task;
    assert.ok(doneWithStatus.completedAt);
    assert.equal(doneWithStatus.status, "doing");
  });

  it("keeps status off upcoming dates of a repeating task", async () => {
    const task = (await createRepeatingTask(mark, { title: "Weekly status call", dueAt: "2027-05-04T10:00" }, { every: "week" })).body.task;
    const invalid = (error: unknown) => error instanceof CrmError && error.status === 400;
    await assert.rejects(updateTaskFromApi(mark, { taskId: task.id, occursOn: "2027-05-18" }, { status: "doing", repeatScope: "this" }), invalid);
    await assert.rejects(updateTaskFromApi(mark, { taskId: task.id, occursOn: "2027-05-18" }, { status: "doing", title: "Weekly status call, later", repeatScope: "following" }), invalid);
    const moved = (await updateTaskFromApi(mark, { taskId: task.id }, { status: "doing" })).body.task;
    assert.equal(moved.status, "doing");
  });

  it("refuses status from a series owner who is only tagged on the open date", async () => {
    const task = (await createRepeatingTask(mark, { title: "Monthly invoice run", dueAt: "2027-06-01T09:00" }, { every: "month" })).body.task;
    await admin().query("update crm.tasks set owner_id = $2, created_by_user_id = $2 where id = $1", [task.id, sam.userId]);
    await admin().query("insert into crm.task_participants (task_id, user_id, added_by) values ($1, $2, $3) on conflict do nothing", [task.id, mark.userId, sam.userId]);
    await assert.rejects(updateTask(mark, task.id, { status: "doing" }), forbidden);
    await assert.rejects(updateTaskFromApi(mark, { taskId: task.id }, { status: "doing" }), forbidden);
    assert.equal((await getTask(sam, task.id)).status, "todo");
    const sql = await queryAsUser<{ id: string }>(mark.userId, "update crm.tasks set status = 'doing' where id = $1 returning id", [task.id]);
    assert.equal(sql.length, 1, "tasks_update_series_member lets the series owner update the row in SQL; the app refuses status");
    await admin().query("update crm.tasks set status = 'todo' where id = $1", [task.id]);
  });

  it("never loses status on other edits", async () => {
    const task = (await createTask(mark, { title: "Plan the offsite", status: "waiting" })).body.task;
    const renamed = (await updateTask(mark, task.id, { title: "Plan the spring offsite", dueDate: "2027-04-01" })).body.task;
    assert.equal(renamed.status, "waiting");
  });

  it("writes status changes as task.updated audit rows and undoes them", async () => {
    const task = (await createTask(mark, { title: "Draft the brief" })).body.task;
    await updateTask(mark, task.id, { status: "doing" }, { provenance: { operation: "move_task", source: "web" } });
    const row = (await events(task.id)).at(-1)!;
    assert.equal(row.entity_type, "task");
    assert.equal(row.event_type, "task.updated");
    assert.deepEqual(row.changes.fields, ["status", "columnId"]);
    assert.equal((row.changes.after as Record<string, unknown>).columnName, "Doing");
    assert.equal((row.changes.before as Record<string, unknown>).columnName, "To do");
    const change = (await listRecentChanges(mark, { entityType: "task" })).find((item) => item.entityId === task.id && item.type === "task.updated")!;
    assert.match(change.summary, /Column from To do to Doing/);
    assert.equal((await describeUndo(mark, change.id)).canUndo, true);
    await undoAuditEvent(mark, change.id, { operation: "undo_change" });
    assert.equal((await getTask(mark, task.id)).status, "todo");
  });

  it("puts the status back when a reopen is undone", async () => {
    const task = (await createTask(mark, { title: "Pay the invoice", status: "waiting" })).body.task;
    await completeTask(mark, task.id);
    await reopenTask(mark, task.id);
    const change = (await listRecentChanges(mark, { entityType: "task" })).find((item) => item.entityId === task.id && item.type === "task.reopened")!;
    assert.match(change.summary, /Reopened task/);
    await undoAuditEvent(mark, change.id, { operation: "undo_change" });
    const back = await getTask(mark, task.id);
    assert.ok(back.completedAt);
    assert.equal(back.status, "waiting");
  });

  it("lets a workspace agent change status only on tasks it created", async () => {
    const own = (await createTask(agent, { title: "Agent follow up", status: "doing" })).body.task;
    assert.equal(own.status, "doing");
    assert.equal((await updateTask(agent, own.id, { status: "waiting" })).body.task.status, "waiting");
    const marks = (await createTask(mark, { title: "Mark's own" })).body.task;
    await assert.rejects(updateTask(agent, marks.id, { status: "doing" }), hidden);
    await assert.rejects(updateTask(otherAgent, own.id, { status: "todo" }), hidden);
  });

  it("refuses an unknown status", async () => {
    const task = (await createTask(mark, { title: "Odd status" })).body.task;
    await assert.rejects(updateTask(mark, task.id, { status: "blocked" as never }), (error: unknown) => error instanceof CrmError && error.status === 400);
  });

  it("lists open tasks by status", async () => {
    const task = (await createTask(mark, { title: "Status filter one", status: "waiting" })).body.task;
    const listed = await listTasks(mark, { status: "waiting", query: "Status filter" });
    assert.deepEqual(listed.data.map((item) => item.id), [task.id]);
  });
});

describe("task checklists", () => {
  useServerlessPool();

  it("adds, ticks, renames, unticks and removes items, with audit rows on the task", async () => {
    const task = (await createTask(mark, { title: "Launch week", ownerId: priya.userId })).body.task;
    const first = (await changeTaskChecklist(priya, task.id, { action: "add", body: "  Write the   post " })).body;
    assert.equal(first.item?.body, "Write the post");
    const second = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Book the ads" })).body.item!;
    const ticked = (await changeTaskChecklist(priya, task.id, { action: "tick", itemId: first.item!.id })).body.item!;
    assert.ok(ticked.doneAt);
    assert.equal(ticked.doneByUserId, priya.userId);
    assert.equal(ticked.doneByAgent, false);
    assert.equal(ticked.doneByName, "Priya Shah");
    assert.deepEqual((await getTask(priya, task.id)).checklist, { done: 1, total: 2 });
    await changeTaskChecklist(mark, task.id, { action: "edit", itemId: second.id, body: "Book the paid ads" });
    await changeTaskChecklist(mark, task.id, { action: "untick", itemId: first.item!.id });
    await changeTaskChecklist(mark, task.id, { action: "remove", itemId: second.id });
    const items = await readTaskChecklist(mark, task.id);
    assert.deepEqual(items.map((item) => [item.body, item.doneAt]), [["Write the post", null]]);
    const rows = (await events(task.id)).filter((row) => row.event_type === "task.checklist_changed");
    assert.equal(rows.length, 6);
    assert.ok(rows.every((row) => row.entity_type === "task"));
    assert.deepEqual(rows.map((row) => (row.changes.checklist as { action: string }).action), ["add", "add", "tick", "edit", "untick", "remove"]);
    assert.equal((rows[3].changes.checklist as { previousBody: string }).previousBody, "Book the ads");
    const changes = await listRecentChanges(mark, { entityType: "task" });
    assert.ok(!changes.some((change) => change.type === "task.checklist_changed"));
  });

  it("never shows checklist items of a task someone can't see, across workspaces too", async () => {
    const task = (await createTask(mark, { title: "Private salary review" })).body.task;
    await changeTaskChecklist(mark, task.id, { action: "add", body: "Compare the bands" });
    const seen = await queryAsUser(priya.userId, "select body from crm.task_checklist_items where task_id = $1", [task.id]);
    assert.equal(seen.length, 0);
    await assert.rejects(readTaskChecklist(priya, task.id), hidden);
    await assert.rejects(taskActivity(priya, task.id), hidden);
    const audit = await queryAsUser(priya.userId, "select 1 from crm.audit_events where entity_id = $1 and event_type = 'task.checklist_changed'", [task.id]);
    assert.equal(audit.length, 0);
    const elsewhere = (await createTask(ridgeon, { title: "Ridgeon only" })).body.task;
    await changeTaskChecklist(ridgeon, elsewhere.id, { action: "add", body: "Ridgeon item" });
    await assert.rejects(readTaskChecklist(mark, elsewhere.id), hidden);
    await assert.rejects(changeTaskChecklist(mark, elsewhere.id, { action: "add", body: "Wrong workspace" }), hidden);
    const all = await queryAsUser<{ body: string }>(sam.userId, "select body from crm.task_checklist_items", []);
    assert.ok(!all.some((row) => /Compare the bands|Ridgeon item/.test(row.body)));
    await tagged(task, sam.userId);
    assert.deepEqual((await readTaskChecklist(sam, task.id)).map((item) => item.body), ["Compare the bands"]);
  });

  it("follows the agent rule: an agent token reads and changes only checklists of tasks it created", async () => {
    const own = (await createTask(agent, { title: "Agent checklist" })).body.task;
    const item = (await changeTaskChecklist(agent, own.id, { action: "add", body: "Gather notes" })).body.item!;
    const ticked = (await changeTaskChecklist(agent, own.id, { action: "tick", itemId: item.id })).body.item!;
    assert.equal(ticked.doneByAgent, true);
    assert.equal(ticked.doneByUserId, null);
    const marks = (await createTask(mark, { title: "Mark checklist" })).body.task;
    await changeTaskChecklist(mark, marks.id, { action: "add", body: "Mark item" });
    await assert.rejects(readTaskChecklist(agent, marks.id), hidden);
    await assert.rejects(changeTaskChecklist(agent, marks.id, { action: "add", body: "Agent item" }), hidden);
    await assert.rejects(readTaskChecklist(otherAgent, own.id), hidden);
    const leaked = await withActor(otherAgent, (db) => db.query("select 1 from crm.task_checklist_items where task_id = any($1::uuid[])", [[own.id, marks.id]]));
    assert.equal(leaked.rowCount, 0);
  });

  it("lets anyone who may change the task rename or remove any item, whoever ticked it", async () => {
    const task = (await createTask(mark, { title: "Shared checklist", ownerId: priya.userId })).body.task;
    const first = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Ticked by Priya" })).body.item!;
    const second = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Ticked by Priya too" })).body.item!;
    await changeTaskChecklist(priya, task.id, { action: "tick", itemId: first.id });
    await changeTaskChecklist(priya, task.id, { action: "tick", itemId: second.id });
    const renamed = (await changeTaskChecklist(mark, task.id, { action: "edit", itemId: first.id, body: "Renamed by Mark" })).body.item!;
    assert.equal(renamed.body, "Renamed by Mark");
    assert.equal(renamed.doneByUserId, priya.userId);
    await changeTaskChecklist(mark, task.id, { action: "remove", itemId: second.id });
    await changeTaskChecklist(mark, task.id, { action: "untick", itemId: first.id });
    assert.equal((await readTaskChecklist(mark, task.id))[0].doneByUserId, null);

    const robots = (await createTask(agent, { title: "Agent and Mark checklist", ownerId: mark.userId })).body.task;
    const byAgent = (await changeTaskChecklist(agent, robots.id, { action: "add", body: "Agent ticks" })).body.item!;
    const byMark = (await changeTaskChecklist(mark, robots.id, { action: "add", body: "Mark ticks" })).body.item!;
    await changeTaskChecklist(agent, robots.id, { action: "tick", itemId: byAgent.id });
    await changeTaskChecklist(mark, robots.id, { action: "tick", itemId: byMark.id });
    assert.equal((await changeTaskChecklist(mark, robots.id, { action: "edit", itemId: byAgent.id, body: "Agent ticked, Mark renamed" })).body.item!.doneByAgent, true);
    assert.equal((await changeTaskChecklist(agent, robots.id, { action: "edit", itemId: byMark.id, body: "Mark ticked, agent renamed" })).body.item!.doneByUserId, mark.userId);
    await changeTaskChecklist(agent, robots.id, { action: "remove", itemId: byMark.id });
    await changeTaskChecklist(mark, robots.id, { action: "remove", itemId: byAgent.id });
    assert.equal((await readTaskChecklist(mark, robots.id)).length, 0);
  });

  it("records only the person themselves as ticking an item, and never a person for an agent token", async () => {
    const task = (await createTask(mark, { title: "Who ticked it", ownerId: priya.userId })).body.task;
    const item = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Guarded" })).body.item!;
    const refused = (error: unknown) => (error as { code?: string }).code === "42501";
    await assert.rejects(queryAsUser(mark.userId, "update crm.task_checklist_items set done_at = now(), done_by_user_id = $2 where id = $1", [item.id, priya.userId]), refused);
    await assert.rejects(queryAsUser(mark.userId, "insert into crm.task_checklist_items (task_id, body, done_at, done_by_user_id) values ($1, 'Forged', now(), $2)", [task.id, priya.userId]), refused);
    const own = await queryAsUser(mark.userId, "update crm.task_checklist_items set done_at = now(), done_by_user_id = $2 where id = $1 returning id", [item.id, mark.userId]);
    assert.equal(own.length, 1);
    const robots = (await createTask(agent, { title: "Agent guard" })).body.task;
    await assert.rejects(
      withActor(agent, (db) => db.query("insert into crm.task_checklist_items (task_id, body, done_at, done_by_user_id) values ($1, 'Forged', now(), $2)", [robots.id, mark.userId])),
      refused,
    );
  });

  it("refuses a tagged person's direct delete of an item", async () => {
    const task = (await createTask(mark, { title: "Tagged delete" })).body.task;
    await changeTaskChecklist(mark, task.id, { action: "add", body: "Keep me" });
    await tagged(task, sam.userId);
    const deleted = await queryAsUser(sam.userId, "delete from crm.task_checklist_items where task_id = $1 returning id", [task.id]);
    assert.equal(deleted.length, 0);
    assert.equal((await readTaskChecklist(mark, task.id)).length, 1);
  });

  it("delivers checklist events only to webhooks whose creator can see the task", async () => {
    const network = { lookup: async () => ["93.184.216.34"] };
    const marks = (await createWebhook(mark, { url: "https://hooks.example.com/board-mark", events: ["task.checklist_changed"] }, network)).endpoint;
    const priyas = (await createWebhook(priya, { url: "https://hooks.example.com/board-priya", events: ["*"] }, network)).endpoint;
    const agents = (await createWebhook({ ...agent, scopes: [...SCOPES] }, { url: "https://hooks.example.com/board-agent", events: ["task.checklist_changed"] }, network)).endpoint;
    const private_ = (await createTask(mark, { title: "Hooked private checklist" })).body.task;
    await changeTaskChecklist(mark, private_.id, { action: "add", body: "Private item" });
    const robots = (await createTask(agent, { title: "Hooked agent checklist" })).body.task;
    await changeTaskChecklist(agent, robots.id, { action: "add", body: "Agent item" });
    const deliveries = await admin().query<{ endpoint_id: string; entity: string; event_type: string }>(
      "select endpoint_id, payload -> 'entity' ->> 'id' as entity, event_type from crm.webhook_deliveries where endpoint_id = any($1::uuid[]) and event_type = 'task.checklist_changed'",
      [[marks.id, priyas.id, agents.id]],
    );
    const to = (endpoint: string) => deliveries.rows.filter((row) => row.endpoint_id === endpoint).map((row) => row.entity).sort();
    assert.deepEqual(to(marks.id), [private_.id, robots.id].sort());
    assert.deepEqual(to(priyas.id), []);
    assert.deepEqual(to(agents.id), [robots.id]);
  });

  it("never shows an agent token the activity of a task it didn't create", async () => {
    const marks = (await createTask(mark, { title: "Activity hidden from agents" })).body.task;
    await assert.rejects(taskActivity(agent, marks.id), hidden);
    const own = (await createTask(agent, { title: "Agent activity" })).body.task;
    assert.ok((await taskActivity(agent, own.id)).length >= 1);
    await assert.rejects(taskActivity(otherAgent, own.id), hidden);
  });

  it("refuses an unknown status in the assistant before the card, and shows a reopen with status as Reopen task", async () => {
    const task = (await createTask(mark, { title: "Assistant status rules" })).body.task;
    const made = (await runTool(mark, "create_task", { title: "Blocked status", status: "blocked", sendToClickUp: false })) as { error?: string };
    assert.equal(made.error, "Status is todo, doing or waiting. Send completed true to mark it done.");
    const updated = (await runTool(mark, "update_task", { taskId: task.id, status: "done" })) as { error?: string };
    assert.equal(updated.error, "Status is todo, doing or waiting. Send completed true to mark it done.");
    const args = { taskId: task.id, completed: false, status: "doing" };
    const card = describeAction("update_task", args, await recordNames(mark, [args], ["update_task"]));
    assert.equal(card.title, "Reopen task: Assistant status rules");
    assert.ok(card.lines.includes("Column: Doing"));
    const listed = (await runTool(mark, "list_tasks", { status: "doing", query: "Board" })) as { data: Task[] };
    assert.ok(listed.data.every((item) => item.status === "doing"));
  });

  it("marks items the assistant ticks as done by Orbit Agent", async () => {
    const task = (await createTask(mark, { title: "Assistant checklist" })).body.task;
    const item = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Draft the agenda" })).body.item!;
    const out = (await runTool(mark, "update_task_checklist", { taskId: task.id, action: "tick", itemId: item.id })) as { item?: { doneByAgent: boolean; doneByUserId: string }; error?: string };
    assert.equal(out.error, undefined);
    assert.equal(out.item?.doneByAgent, true);
    assert.equal(out.item?.doneByUserId, mark.userId);
    const refused = (await runTool(priya, "update_task_checklist", { taskId: task.id, action: "add", body: "Nope" })) as { error?: string };
    assert.ok(refused.error);
  });

  it("caps items and refuses empty text", async () => {
    const task = (await createTask(mark, { title: "Too many items" })).body.task;
    await assert.rejects(changeTaskChecklist(mark, task.id, { action: "add", body: "   " }), (error: unknown) => error instanceof CrmError && error.status === 400);
    await assert.rejects(changeTaskChecklist(mark, task.id, { action: "add", body: "x".repeat(501) }), (error: unknown) => error instanceof CrmError && error.status === 400);
    await admin().query("insert into crm.task_checklist_items (task_id, body, position) select $1, 'Item ' || n, n from generate_series(1, 100) n", [task.id]);
    await assert.rejects(changeTaskChecklist(mark, task.id, { action: "add", body: "One more" }), /up to 100 items/);
  });

  it("shows the task's own activity to people who can see it", async () => {
    const task = (await createTask(mark, { title: "Activity task", ownerId: priya.userId })).body.task;
    await updateTask(priya, task.id, { status: "doing" });
    await changeTaskChecklist(priya, task.id, { action: "add", body: "First step" });
    const activity = await taskActivity(mark, task.id);
    const texts = activity.map((item) => `${item.who}: ${item.text}`);
    assert.ok(texts.includes("Priya Shah: Added “First step” to the checklist"));
    assert.ok(texts.includes("Priya Shah: Moved it to Doing"));
    assert.ok(texts.includes("Mark Ridgeon: Created the task"));
  });
});

describe("other writers keep status and checklists right", () => {
  useServerlessPool();

  it("starts the next date of a repeating task at todo with no checklist", async () => {
    const task = (await createRepeatingTask(mark, { title: "Weekly report", dueAt: "2027-03-02T14:00" }, { every: "week" })).body.task;
    await updateTask(mark, task.id, { status: "doing" });
    await changeTaskChecklist(mark, task.id, { action: "add", body: "Pull the numbers" });
    await completeTask(mark, task.id);
    const next = await admin().query<{ id: string; status: string }>("select id, status from crm.tasks where series_id = $1 and completed_at is null", [task.seriesId]);
    assert.equal(next.rows.length, 1);
    assert.notEqual(next.rows[0].id, task.id);
    assert.equal(next.rows[0].status, "todo");
    assert.equal((await readTaskChecklist(mark, next.rows[0].id)).length, 0);
    assert.equal((await readTaskChecklist(mark, task.id)).length, 1);
  });

  it("keeps status and checklist when the task moves to another workspace", async () => {
    const company = (await createCompany(mark, { name: "Northwind Board" })).body.company;
    const task = (await createTask(mark, { title: "Northwind follow up", companyId: company.id, status: "waiting" })).body.task;
    const item = (await changeTaskChecklist(mark, task.id, { action: "add", body: "Send the deck" })).body.item!;
    await changeTaskChecklist(mark, task.id, { action: "tick", itemId: item.id });
    await moveRecordsToWorkspace(mark, { companyIds: [company.id], workspaceId: ridgeon.workspaceId }, PROVENANCE);
    const moved = await getTask(ridgeon, task.id);
    assert.equal(moved.workspaceId, ridgeon.workspaceId);
    assert.equal(moved.status, "waiting");
    assert.deepEqual(moved.checklist, { done: 1, total: 1 });
    assert.equal((await readTaskChecklist(ridgeon, task.id))[0].body, "Send the deck");
    await assert.rejects(readTaskChecklist(mark, task.id), hidden);
  });

  it("keeps status and checklist when a team member is removed and their tasks are handed on", async () => {
    const leaver = await createUser("leaver@board.test", "Lee Vers");
    await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, leaver.userId]);
    const lee: UserActor = { ...leaver, workspaceId: mark.workspaceId, workspaceName: "Eclipse", role: "member", scopes: scopesForRole("member") };
    const task = (await createTask(lee, { title: "Lee's task", status: "doing" })).body.task;
    await changeTaskChecklist(lee, task.id, { action: "add", body: "Lee's item" });
    await removeMember(mark, lee.userId);
    const handed = await getTask(mark, task.id);
    assert.equal(handed.ownerId, mark.userId);
    assert.equal(handed.status, "doing");
    assert.deepEqual(handed.checklist, { done: 0, total: 1 });
    await changeTaskChecklist(mark, task.id, { action: "add", body: "Mark's item now" });
  });

  it("accepts status over REST, and manages the checklist over REST", async () => {
    const created = await restCreateTask(bearer("http://crm.test/api/v1/tasks", { method: "POST", body: JSON.stringify({ title: "REST board task", status: "doing" }) }));
    assert.equal(created.status, 201);
    const task = ((await created.json()) as { task: Task }).task;
    assert.equal(task.status, "doing");
    const patched = await restPatchTask(bearer(`http://crm.test/api/v1/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ status: "waiting" }) }), { params: Promise.resolve({ id: task.id }) });
    assert.equal(((await patched.json()) as { task: Task }).task.status, "waiting");
    const bad = await restPatchTask(bearer(`http://crm.test/api/v1/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ status: "blocked" }) }), { params: Promise.resolve({ id: task.id }) });
    assert.equal(bad.status, 400);
    const added = await restAddItem(bearer(`http://crm.test/api/v1/tasks/${task.id}/checklist`, { method: "POST", body: JSON.stringify({ body: "REST item" }) }), { params: Promise.resolve({ id: task.id }) });
    assert.equal(added.status, 201);
    const itemId = ((await added.json()) as { item: { id: string } }).item.id;
    const ticked = await restPatchItem(bearer(`http://crm.test/api/v1/tasks/${task.id}/checklist/${itemId}`, { method: "PATCH", body: JSON.stringify({ done: true }) }), { params: Promise.resolve({ id: task.id, itemId }) });
    assert.equal(((await ticked.json()) as { item: { doneByAgent: boolean } }).item.doneByAgent, true);
    const both = await restPatchItem(bearer(`http://crm.test/api/v1/tasks/${task.id}/checklist/${itemId}`, { method: "PATCH", body: JSON.stringify({ done: true, body: "x" }) }), { params: Promise.resolve({ id: task.id, itemId }) });
    assert.equal(both.status, 400);
    const listed = await restListChecklist(bearer(`http://crm.test/api/v1/tasks/${task.id}/checklist`), { params: Promise.resolve({ id: task.id }) });
    assert.equal(((await listed.json()) as { data: unknown[] }).data.length, 1);
    const removed = await restRemoveItem(bearer(`http://crm.test/api/v1/tasks/${task.id}/checklist/${itemId}`, { method: "DELETE" }), { params: Promise.resolve({ id: task.id, itemId }) });
    assert.equal(((await removed.json()) as { checklist: unknown[] }).checklist.length, 0);
    const marks = (await createTask(mark, { title: "Not the agent's" })).body.task;
    const refused = await restAddItem(bearer(`http://crm.test/api/v1/tasks/${marks.id}/checklist`, { method: "POST", body: JSON.stringify({ body: "Nope" }) }), { params: Promise.resolve({ id: marks.id }) });
    assert.equal(refused.status, 404);
  });

  it("accepts status and checklist changes over MCP", async () => {
    const created = (await mcpCall(mark, "create_next_action", { title: "MCP board task", status: "waiting" })).json() as { task: Task };
    assert.equal(created.task.status, "waiting");
    const updated = (await mcpCall(mark, "update_next_action", { id: created.task.id, status: "doing" })).json() as { task: Task };
    assert.equal(updated.task.status, "doing");
    const added = (await mcpCall(mark, "update_next_action_checklist", { id: created.task.id, action: "add", body: "MCP item" })).json() as { item: { id: string } };
    await mcpCall(mark, "update_next_action_checklist", { id: created.task.id, action: "tick", itemId: added.item.id });
    const detail = (await mcpCall(mark, "get_next_action", { id: created.task.id })).json() as { checklist: { body: string; doneAt: string | null }[] };
    assert.equal(detail.checklist[0].body, "MCP item");
    assert.ok(detail.checklist[0].doneAt);
    await tagged(created.task, priya.userId);
    const refused = await mcpCall(priya, "update_next_action", { id: created.task.id, status: "todo" });
    assert.ok(refused.isError || /forbidden|Only the assignee/.test(refused.text));
  });

  it("accepts status from the assistant's create_task and update_task, with approval lines", async () => {
    const made = (await runTool(mark, "create_task", { title: "Assistant board task", status: "doing", sendToClickUp: false })) as { task: Task };
    assert.equal(made.task.status, "doing");
    const moved = (await runTool(mark, "update_task", { taskId: made.task.id, status: "waiting" })) as { task: Task };
    assert.equal(moved.task.status, "waiting");
    const detail = await taskDetail(mark, made.task.id);
    assert.deepEqual(detail.checklist, []);
    const createArgs = { title: "Carded task", status: "doing" };
    assert.ok(describeAction("create_task", createArgs, await recordNames(mark, [createArgs], ["create_task"])).lines.includes("Column: Doing"));
    const updateArgs = { taskId: made.task.id, status: "waiting" };
    const updateCard = describeAction("update_task", updateArgs, await recordNames(mark, [updateArgs], ["update_task"]));
    assert.ok(updateCard.lines.includes("Column: Waiting"));
    const item = (await changeTaskChecklist(mark, made.task.id, { action: "add", body: "Ring the venue" })).body.item!;
    const tickArgs = { taskId: made.task.id, action: "tick", itemId: item.id };
    const tickCard = describeAction("update_task_checklist", tickArgs, await recordNames(mark, [tickArgs], ["update_task_checklist"]));
    assert.equal(tickCard.title, "Tick: Assistant board task");
    assert.deepEqual(tickCard.lines, ["Item: Ring the venue"]);
  });

  it("builds the board from open tasks and the last 14 days of done ones, sorted by due date", async () => {
    const company = (await createCompany(mark, { name: "Board Tags Ltd", tags: ["retainer"] })).body.company;
    const later = (await createTask(sam, { title: "Board later", dueDate: "2027-06-01", companyId: company.id })).body.task;
    const sooner = (await createTask(sam, { title: "Board sooner", dueDate: "2027-05-01", status: "doing" })).body.task;
    const undated = (await createTask(sam, { title: "Board undated" })).body.task;
    const done = (await createTask(sam, { title: "Board done" })).body.task;
    await completeTask(sam, done.id);
    const old = (await createTask(sam, { title: "Board old done" })).body.task;
    await completeTask(sam, old.id);
    await admin().query("update crm.tasks set completed_at = now() - interval '20 days' where id = $1", [old.id]);
    const board = await taskBoard(sam, { mine: true });
    const ids = board.tasks.map((task) => task.id);
    assert.ok(ids.indexOf(sooner.id) < ids.indexOf(later.id));
    assert.ok(ids.indexOf(later.id) < ids.indexOf(undated.id));
    assert.ok(ids.includes(done.id));
    assert.ok(!ids.includes(old.id));
    assert.deepEqual(board.companyTags[company.id], ["retainer"]);
  });

  it("remembers each person's list or board choice", async () => {
    assert.equal(await taskLayout(sam), "list");
    await setTaskLayout(sam, "board");
    assert.equal(await taskLayout(sam), "board");
    assert.equal(await taskLayout(priya), "list");
    await assert.rejects(setTaskLayout(sam, "grid"), (error: unknown) => error instanceof CrmError && error.status === 400);
  });
});
