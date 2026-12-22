import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { listActiveChats, markChatSeen } from "@/lib/assistant/active";
import { LOST_MESSAGE } from "@/lib/companion/jobs";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { createWorkspace } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createTask } from "@/lib/crm/tasks";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

function inWorkspace(actor: UserActor, id: string, name: string): UserActor {
  return { ...actor, workspaceId: id, workspaceName: name, role: "owner", scopes: scopesForRole("owner") };
}

async function chat(actor: UserActor, title: string, taskId: string | null = null) {
  const result = await getAdminPool().query<{ id: string }>(
    `insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search, task_id)
     values ($1, $2, $3, 'claude/claude-sonnet-5-5', 'low', false, $4) returning id`,
    [actor.workspaceId, actor.userId, title, taskId],
  );
  return result.rows[0].id;
}

async function job(actor: UserActor, conversationId: string, status: string, options: { updatedAgo?: string; events?: unknown[] } = {}) {
  const result = await getAdminPool().query<{ id: string }>(
    `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, status, events, updated_at)
     values ($1, $2, $3, '{}'::jsonb, $4, $5::jsonb, now() - $6::interval) returning id`,
    [actor.workspaceId, actor.userId, conversationId, status, JSON.stringify(options.events ?? []), options.updatedAgo ?? "0 seconds"],
  );
  return result.rows[0].id;
}

async function message(actor: UserActor, conversationId: string, role: "user" | "assistant", options: { ago?: string; actions?: unknown[]; jobId?: string } = {}) {
  await getAdminPool().query(
    `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, actions, created_at, companion_job_id)
     values ($1, $2, $3, $4, 'Text', $5::jsonb, now() - $6::interval, $7)`,
    [conversationId, actor.workspaceId, actor.userId, role, options.actions ? JSON.stringify(options.actions) : null, options.ago ?? "0 seconds", options.jobId ?? null],
  );
}

async function seenAgo(conversationId: string, ago: string) {
  await getAdminPool().query("update crm.assistant_conversations set seen_at = now() - $2::interval where id = $1", [conversationId, ago]);
}

describe("active assistant chats", () => {
  let eclipse: UserActor;
  let ridgeon: UserActor;
  let priya: UserActor;

  before(async () => {
    await resetDatabase();
    const admin = getAdminPool();
    const mark = await createUser("mark@active-chats.test", "Mark Ridgeon");
    await admin.query("update crm.workspaces set name = 'Eclipse' where id = $1", [mark.workspaceId]);
    eclipse = { ...mark, workspaceName: "Eclipse" };
    const created = await createWorkspace(eclipse, { name: "Mark Ridgeon" });
    ridgeon = inWorkspace(eclipse, created.id, "Mark Ridgeon");
    priya = await createUser("priya@active-chats.test", "Priya Shah");
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [eclipse.workspaceId, priya.userId]);
  });

  useServerlessPool();

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  it("lists working, needs you and finished chats, settles a stalled one as finished, and leaves out idle and stopped chats", async () => {
    const working = await chat(eclipse, "Q1 pipeline summary");
    await message(eclipse, working, "user");
    await job(eclipse, working, "running", { events: [{ id: "a", label: "Read", status: "running" }, { id: "a", label: "Read", status: "done" }, { id: "b", label: "List", status: "done" }] });

    const inOrbit = await chat(eclipse, "Turn in Orbit");
    await getAdminPool().query("update crm.assistant_conversations set turn_until = now() + interval '1 minute' where id = $1", [inOrbit]);

    const needs = await chat(eclipse, "Reply to Richard");
    const needsJob = await job(eclipse, needs, "running", { updatedAgo: "10 minutes" });
    await message(eclipse, needs, "assistant", { jobId: needsJob, actions: [{ id: "card-1", status: "pending", agent: { jobId: needsJob } }] });

    const done = await chat(eclipse, "Tidy stale opportunities");
    await seenAgo(done, "10 minutes");
    await message(eclipse, done, "assistant", { ago: "3 minutes" });

    const idle = await chat(eclipse, "Read before answer");
    await message(eclipse, idle, "assistant", { ago: "3 minutes" });

    const stale = await chat(eclipse, "Agent went quiet");
    await job(eclipse, stale, "running", { updatedAgo: "10 minutes" });

    const stopped = await chat(eclipse, "Stopped");
    await job(eclipse, stopped, "running");
    await getAdminPool().query("update crm.assistant_conversations set stopped_at = now() + interval '1 second' where id = $1", [stopped]);

    const old = await chat(eclipse, "Answered yesterday");
    await seenAgo(old, "3 days");
    await message(eclipse, old, "assistant", { ago: "2 days" });

    const task = await createTask(eclipse, { title: "Prepare the board pack" });
    const taskChat = await chat(eclipse, "Task run", task.body.task.id);
    await job(eclipse, taskChat, "running");

    const list = await listActiveChats(eclipse);
    const states = Object.fromEntries(list.map((item) => [item.title, item.state]));
    assert.deepEqual(states, {
      "Q1 pipeline summary": "working",
      "Turn in Orbit": "working",
      "Reply to Richard": "needs",
      "Tidy stale opportunities": "done",
      "Agent went quiet": "done",
    });
    const notice = await getAdminPool().query<{ content: string }>("select content from crm.assistant_messages where conversation_id = $1 and role = 'assistant'", [stale]);
    assert.deepEqual(notice.rows.map((row) => row.content), [LOST_MESSAGE]);
    assert.equal(list.find((item) => item.id === working)?.steps, 2);
    assert.ok(list.every((item) => item.workspaceName === null));
  });

  it("clears a finished chat once it is opened, without moving it in Past chats", async () => {
    const id = (await listActiveChats(eclipse)).find((item) => item.title === "Tidy stale opportunities")!.id;
    const before = (await getAdminPool().query<{ updated_at: Date }>("select updated_at from crm.assistant_conversations where id = $1", [id])).rows[0].updated_at;
    await markChatSeen(eclipse, id);
    assert.ok(!(await listActiveChats(eclipse)).some((item) => item.id === id));
    const later = (await getAdminPool().query<{ updated_at: Date }>("select updated_at from crm.assistant_conversations where id = $1", [id])).rows[0].updated_at;
    assert.equal(later.getTime(), before.getTime());
  });

  it("shows chats from the person's other workspace with its name, and never anyone else's", async () => {
    const elsewhere = await chat(ridgeon, "Ridgeon invoices");
    await job(ridgeon, elsewhere, "queued");
    const theirs = await chat(priya, "Priya's chat");
    await job(priya, theirs, "running");

    const fromEclipse = await listActiveChats(eclipse);
    const shown = fromEclipse.find((item) => item.id === elsewhere);
    assert.equal(shown?.workspaceName, "Mark Ridgeon");
    assert.equal(shown?.workspaceId, ridgeon.workspaceId);
    assert.ok(!fromEclipse.some((item) => item.id === theirs));
    assert.equal((await listActiveChats(ridgeon)).find((item) => item.id === elsewhere)?.workspaceName, null);
    assert.deepEqual((await listActiveChats(priya)).map((item) => item.id), [theirs]);

    const fresh = async () =>
      (await getAdminPool().query<{ fresh: boolean }>("select seen_at > now() - interval '1 minute' as fresh from crm.assistant_conversations where id = $1", [elsewhere])).rows[0].fresh;
    await seenAgo(elsewhere, "1 hour");
    await markChatSeen(priya, elsewhere);
    await markChatSeen(eclipse, elsewhere);
    assert.equal(await fresh(), false);
    await markChatSeen(ridgeon, elsewhere);
    assert.equal(await fresh(), true);
  });

  it("drops a workspace the person has left", async () => {
    await getAdminPool().query("delete from crm.workspace_members where workspace_id = $1 and user_id = $2", [ridgeon.workspaceId, eclipse.userId]);
    assert.ok(!(await listActiveChats(eclipse)).some((item) => item.title === "Ridgeon invoices"));
  });
});
