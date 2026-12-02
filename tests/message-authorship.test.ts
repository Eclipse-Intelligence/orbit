import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { POST as mcpRoute } from "@/app/api/mcp/route";
import { createPersonalToken } from "@/lib/auth/personal";
import { runTool } from "@/lib/assistant/tools";
import { alertTitle, ASSISTANT_WRITER, byline, bylineText, ORBIT_AGENT_NAME, writerOf } from "@/lib/authorship";
import { startsGroup } from "@/lib/chat/timeline";
import type { ChatMessage } from "@/lib/chat/types";
import { activityDay } from "@/lib/companies";
import { auditWho } from "@/lib/crm/audit-actor";
import { chatWorkSettled, createRoom, editMessage, getDiscussion, openDiscussion, postFromWeb, postMessage } from "@/lib/crm/chat";
import { CrmError } from "@/lib/crm/errors";
import { remindAboutMessage } from "@/lib/crm/chat-saved";
import { taskActivity } from "@/lib/crm/task-activity";
import { changeTaskChecklist, readTaskChecklist } from "@/lib/crm/task-checklist";
import { createTask, updateTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { setLiveTesting } from "@/lib/docs/live/broadcast";
import { scopesForRole } from "@/lib/crm/scopes";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

let mark: UserActor;
let sam: UserActor;
let roomId: string;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function stored(id: string) {
  return (await sql<{ via_agent: string | null; via_agent_name: string | null; author_user_id: string }>("select via_agent, via_agent_name, author_user_id from crm.chat_messages where id = $1", [id]))[0];
}

async function alertTitles(user: UserActor, like: string) {
  await chatWorkSettled();
  for (let tries = 0; tries < 300; tries += 1) {
    const rows = await sql<{ title: string }>("select title from crm.notifications where user_id = $1 and title like $2 order by created_at, id", [user.userId, like]);
    if (rows.length > 0) return rows.map((row) => row.title);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return [];
}

function assistantKey(callId: string) {
  const hex = createHash("sha256").update(`orbit-assistant:${callId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const response = await mcpRoute(
    new Request("http://crm.test/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await response.json()) as { result?: { content: { text: string }[]; isError?: boolean } };
  assert.ok(body.result && !body.result.isError, JSON.stringify(body));
  return JSON.parse(body.result.content[0].text) as Record<string, unknown>;
}

function backfillSql() {
  const migration = readFileSync("supabase/migrations/20270324100000_message_authorship.sql", "utf8");
  const start = migration.indexOf("with calls as (");
  const end = migration.indexOf(";", migration.indexOf("update crm.chat_messages m", start));
  assert.ok(start > 0 && end > start);
  return migration.slice(start, end);
}

describe("who really wrote it", () => {
  before(async () => {
    await resetDatabase();
    mark = await createUser("mark@authorship.test", "Mark Ridgeon");
    const samUser = await createUser("sam@authorship.test", "Sam Okafor");
    await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, samUser.userId]);
    sam = { ...samUser, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role: "member", scopes: scopesForRole("member") };
    roomId = (await createRoom(mark, { name: "sales", memberIds: [sam.userId] })).id;
  });

  beforeEach(async () => {
    await chatWorkSettled();
    setLiveTesting({ batch: async () => undefined });
    await sql("truncate crm.push_log, crm.notifications");
  });

  afterEach(async () => {
    await chatWorkSettled();
    setLiveTesting(null);
  });

  after(async () => {
    await chatWorkSettled();
    await getPool().end();
  });

  useServerlessPool();

  it("never stores a writer for a post from the app, whatever the browser sends", async () => {
    const forged = { conversationId: roomId, body: "Typed by me", clientKey: randomUUID(), via_agent: "assistant", via: "assistant", agent: { kind: "token", name: "Fake" }, writer: { kind: "assistant" } };
    const posted = await postFromWeb(mark, forged as Parameters<typeof postFromWeb>[1]);
    assert.equal(posted.message.agent, null);
    assert.deepEqual(await stored(posted.message.id), { via_agent: null, via_agent_name: null, author_user_id: mark.userId });
    const carrying = await postFromWeb({ ...mark, token: { id: randomUUID(), name: "Claude Code" } }, { conversationId: roomId, body: "Still typed", clientKey: randomUUID() });
    assert.equal((await stored(carrying.message.id)).via_agent, null);
  });

  it("marks the assistant's team_chat and post_task_discussion posts as Orbit Agent's", async () => {
    const chat = (await runTool(mark, "team_chat", { action: "post", conversationId: roomId, text: `Pricing sent @[Sam Okafor](member:${sam.userId})` }, { callId: "call-chat-1" })) as { message: { id: string; writtenBy?: unknown } };
    assert.deepEqual(chat.message.writtenBy, { kind: "assistant", name: ORBIT_AGENT_NAME });
    assert.deepEqual(await stored(chat.message.id), { via_agent: "assistant", via_agent_name: null, author_user_id: mark.userId });
    const again = (await runTool(mark, "team_chat", { action: "post", conversationId: roomId, text: `Pricing sent @[Sam Okafor](member:${sam.userId})` }, { callId: "call-chat-1" })) as { duplicate: boolean; message: { id: string } };
    assert.equal(again.duplicate, true);
    assert.equal(again.message.id, chat.message.id);
    await chatWorkSettled();
    const alerts = await sql<{ title: string }>("select title from crm.notifications where user_id = $1", [sam.userId]);
    assert.deepEqual(alerts.map((row) => row.title), ["Orbit Agent (asked by Mark) mentioned you in #sales"]);

    const task = (await createTask(mark, { title: "Send the proposal", ownerId: sam.userId })).body.task;
    const posted = (await runTool(mark, "post_task_discussion", { taskId: task.id, text: "Draft is in Docs" }, { callId: "call-task-1" })) as { message: { id: string } };
    assert.deepEqual(await stored(posted.message.id), { via_agent: "assistant", via_agent_name: null, author_user_id: mark.userId });
    const discussion = await getDiscussion(sam, { kind: "task", id: task.id });
    const seen = discussion.page?.messages.find((message) => message.id === posted.message.id);
    assert.deepEqual(seen?.agent, { kind: "assistant", name: ORBIT_AGENT_NAME });
    assert.equal(seen?.author.name, "Mark Ridgeon");
    await remindAboutMessage(sam, posted.message.id, "hour");
    const reminder = await sql<{ title: string }>("select title from crm.reminders where user_id = $1 order by created_at desc limit 1", [sam.userId]);
    assert.equal(reminder[0]?.title, "Chat message from Orbit Agent (asked by Mark)");
    await assert.rejects(editMessage(mark, posted.message.id, "Changed"), (error: unknown) => error instanceof CrmError && /written by Orbit Agent can't be edited/.test(error.message));
  });

  it("marks a personal token's posts with the token's name", async () => {
    const { token } = await createPersonalToken(mark, "Claude Code");
    const chat = await mcpCall(token, "chat_post", { conversation_id: roomId, text: "From my terminal" });
    const message = chat.message as { id: string; writtenBy?: unknown; author: { id: string } };
    assert.deepEqual(message.writtenBy, { kind: "token", name: "Claude Code" });
    assert.equal(message.author.id, mark.userId);
    assert.deepEqual(await stored(message.id), { via_agent: "token", via_agent_name: "Claude Code", author_user_id: mark.userId });

    const task = (await createTask(mark, { title: "Chase the invoice", ownerId: mark.userId })).body.task;
    const posted = await mcpCall(token, "post_next_action_discussion", { id: task.id, text: "Chased" });
    assert.equal((await stored((posted.message as { id: string }).id)).via_agent_name, "Claude Code");
    await mcpCall(token, "update_next_action", { id: task.id, priority: "high" });
    await updateTask(mark, task.id, { title: "Chase the invoice today" }, { provenance: { operation: "update_task", source: "web" } });
    const audited = await sql<{ operation: string; source: string | null; actor_token_name: string | null; changes: { fields?: string[] } }>(
      "select operation, source, actor_token_name, changes from crm.audit_events where entity_type = 'task' and entity_id = $1 and event_type = 'task.updated' order by created_at, id",
      [task.id],
    );
    assert.deepEqual(audited.map((row) => [row.changes.fields?.[0], row.actor_token_name]), [["priority", "Claude Code"], ["title", null]]);
    const activity = await taskActivity(mark, task.id);
    const changed = activity.find((item) => item.text.startsWith("Changed the priority"));
    assert.deepEqual(changed && { who: changed.who, kind: changed.kind, askedBy: changed.askedBy }, { who: "Claude Code", kind: "token", askedBy: "Mark Ridgeon" });
    const typed = activity.find((item) => item.text.startsWith("Changed the title"));
    assert.deepEqual(typed && { who: typed.who, kind: typed.kind, askedBy: typed.askedBy }, { who: "Mark Ridgeon", kind: "person", askedBy: null });

    const added = await changeTaskChecklist(mark, task.id, { action: "add", body: "Send the reminder" });
    const itemId = added.body.item!.id;
    await mcpCall(token, "update_next_action_checklist", { id: task.id, action: "tick", itemId });
    const ticked = (await readTaskChecklist(mark, task.id)).find((item) => item.id === itemId);
    assert.equal(ticked?.doneByAgent, true);
    assert.deepEqual(ticked?.doneByWriter, { kind: "token", name: "Claude Code" });
    await changeTaskChecklist(mark, task.id, { action: "untick", itemId });
    await changeTaskChecklist(mark, task.id, { action: "tick", itemId });
    const byHand = (await readTaskChecklist(mark, task.id)).find((item) => item.id === itemId);
    assert.equal(byHand?.doneByAgent, false);
    assert.equal(byHand?.doneByWriter, null);

    await mcpCall(token, "update_next_action", { id: task.id, ownerId: sam.userId });
    const assigned = await alertTitles(sam, "%assigned you%");
    assert.deepEqual(assigned, ["Claude Code (asked by Mark Ridgeon) assigned you a task"]);
  });

  it("shows Orbit Agent in task activity for the assistant and the person for the web", async () => {
    const mine = (await createTask(mark, { title: "Typed task" }, { provenance: { operation: "create_task", source: "web" } })).body.task;
    const created = (await taskActivity(mark, mine.id)).find((item) => item.text === "Created the task");
    assert.deepEqual(created && { who: created.who, kind: created.kind, askedBy: created.askedBy }, { who: "Mark Ridgeon", kind: "person", askedBy: null });

    const made = (await runTool(mark, "create_task", { title: "Agent task", ownerId: sam.userId }, { callId: "call-create-1" })) as { task?: { id: string } };
    assert.ok(made.task?.id);
    const byAgent = (await taskActivity(mark, made.task.id)).find((item) => item.text === "Created the task");
    assert.deepEqual(byAgent && { who: byAgent.who, kind: byAgent.kind, askedBy: byAgent.askedBy }, { who: "Orbit Agent", kind: "assistant", askedBy: "Mark Ridgeon" });
    assert.deepEqual(await alertTitles(sam, "%assigned you%"), ["Orbit Agent (asked by Mark Ridgeon) assigned you a task"]);
  });

  it("records every change an agent's post makes to a task as the agent, asked by the person, and a person's post as the person", async () => {
    const asked = `@[Sam Okafor](member:${sam.userId}) can you check?`;
    const discussionOf = async (taskId: string) => (await openDiscussion(mark, { kind: "task", id: taskId })).conversationId;
    const cases: { label: string; post: (taskId: string) => Promise<unknown>; want: { who: string; kind: string; askedBy: string | null } }[] = [
      {
        label: "the assistant's tool",
        post: (taskId) => runTool(mark, "post_task_discussion", { taskId, text: asked }, { callId: `call-tag-${taskId}` }),
        want: { who: ORBIT_AGENT_NAME, kind: "assistant", askedBy: "Mark Ridgeon" },
      },
      {
        label: "a post written by Orbit Agent",
        post: async (taskId) => postMessage(mark, { conversationId: await discussionOf(taskId), body: asked }, { writer: ASSISTANT_WRITER }),
        want: { who: ORBIT_AGENT_NAME, kind: "assistant", askedBy: "Mark Ridgeon" },
      },
      {
        label: "a personal token",
        post: async (taskId) => postMessage({ ...mark, token: { id: randomUUID(), name: "Claude Code" } }, { conversationId: await discussionOf(taskId), body: asked }),
        want: { who: "Claude Code", kind: "token", askedBy: "Mark Ridgeon" },
      },
      {
        label: "a post naming a token as its writer",
        post: async (taskId) => postMessage(mark, { conversationId: await discussionOf(taskId), body: asked }, { writer: { kind: "token", name: "Cursor" } }),
        want: { who: "Cursor", kind: "token", askedBy: "Mark Ridgeon" },
      },
      {
        label: "the person in the app",
        post: async (taskId) => postFromWeb(mark, { conversationId: await discussionOf(taskId), body: asked, clientKey: randomUUID() }),
        want: { who: "Mark Ridgeon", kind: "person", askedBy: null },
      },
    ];
    for (const { label, post, want } of cases) {
      const task = (await createTask(mark, { title: `Tagged by ${label}`, ownerId: mark.userId }, { provenance: { operation: "create_task", source: "web" } })).body.task;
      const before = new Set((await sql<{ id: string }>("select id from crm.audit_events where entity_id = $1", [task.id])).map((row) => row.id));
      await post(task.id);
      const written = (
        await sql<{ id: string; actor_type: string; source: string | null; actor_token_name: string | null; user_name: string | null }>(
          `select e.id, e.actor_type, e.source, e.actor_token_name, p.full_name as user_name
           from crm.audit_events e left join crm.profiles p on p.id = e.actor_user_id where e.entity_id = $1`,
          [task.id],
        )
      ).filter((row) => !before.has(row.id));
      assert.ok(written.length > 0, `${label}: tagging Sam writes an audit row`);
      for (const row of written) {
        const who = auditWho({ ...row, agent_name: null });
        assert.deepEqual({ who: who.who, kind: who.kind, askedBy: who.askedBy }, want, `${label}: audit row ${row.id}`);
      }
      const activity = (await taskActivity(mark, task.id)).filter((item) => written.some((row) => row.id === item.id));
      assert.ok(activity.length > 0, `${label}: the tag shows in task activity`);
      for (const item of activity) assert.deepEqual({ who: item.who, kind: item.kind, askedBy: item.askedBy }, want, `${label}: ${item.text}`);
    }
  });

  it("names the writer and keeps agent posts out of the person's group", () => {
    assert.deepEqual(writerOf("assistant", null), { kind: "assistant", name: "Orbit Agent" });
    assert.deepEqual(writerOf("token", " Claude Code "), { kind: "token", name: "Claude Code" });
    assert.equal(writerOf("token", ""), null);
    assert.equal(writerOf(null, null), null);
    assert.deepEqual(byline("Mark Ridgeon", { kind: "assistant", name: "Orbit Agent" }), { name: "Orbit Agent", askedBy: "Mark Ridgeon" });
    assert.deepEqual(byline("Mark Ridgeon", null), { name: "Mark Ridgeon", askedBy: null });
    assert.equal(bylineText("Mark", { kind: "token", name: "Claude Code" }), "Claude Code (asked by Mark)");
    const long = { kind: "token" as const, name: "A".repeat(80) };
    const room = ` posted in #${"r".repeat(60)}`;
    const fitted = alertTitle("Mark", long, room);
    assert.equal(fitted.length, 120);
    assert.ok(fitted.startsWith("AAAA"));
    assert.ok(fitted.endsWith(`… (asked by Mark)${room}`));
    assert.equal(alertTitle("Mark", null, " posted in #sales"), "Mark posted in #sales");
    assert.equal(alertTitle("Mark", { kind: "assistant", name: "Orbit Agent" }, " posted in #sales"), "Orbit Agent (asked by Mark) posted in #sales");
    assert.deepEqual(auditWho({ actor_type: "user", source: "assistant", user_name: "Mark Ridgeon", agent_name: null }), { kind: "assistant", who: "Orbit Agent", askedBy: "Mark Ridgeon" });
    assert.deepEqual(auditWho({ actor_type: "user", source: "email", user_name: "Mark Ridgeon", agent_name: null }), { kind: "assistant", who: "Orbit Agent", askedBy: "Mark Ridgeon" });
    assert.deepEqual(auditWho({ actor_type: "user", source: "web", user_name: "Mark Ridgeon", agent_name: null }), { kind: "person", who: "Mark Ridgeon", askedBy: null });
    assert.deepEqual(auditWho({ actor_type: "user", source: null, actor_token_name: "Cursor", user_name: "Mark Ridgeon", agent_name: null }), { kind: "token", who: "Cursor", askedBy: "Mark Ridgeon" });
    assert.deepEqual(auditWho({ actor_type: "agent", source: null, user_name: null, agent_name: "Zapier" }), { kind: "agent", who: "Zapier", askedBy: null });

    const base = { conversationId: "c", parentId: null, kind: "message", author: { id: "u", name: "Mark Ridgeon" }, via: null, agent: null, clientKey: null, body: "x", format: "plain", mentions: [], replyCount: 0, lastReplyAt: null, replyAuthors: [], editedAt: null, deletedAt: null, hook: null, attachments: [], previews: [], reactions: [], quotedId: null } satisfies Omit<ChatMessage, "id" | "createdAt">;
    const typed: ChatMessage = { ...base, id: "1", createdAt: "2026-12-02T09:00:00.000Z" };
    const agent: ChatMessage = { ...base, id: "2", createdAt: "2026-12-02T09:00:30.000Z", agent: { kind: "assistant", name: "Orbit Agent" } };
    const token: ChatMessage = { ...base, id: "3", createdAt: "2026-12-02T09:00:40.000Z", agent: { kind: "token", name: "Claude Code" } };
    const typedAgain: ChatMessage = { ...base, id: "4", createdAt: "2026-12-02T09:00:50.000Z" };
    assert.equal(startsGroup(typed, agent, true), true);
    assert.equal(startsGroup(agent, token, true), true);
    assert.equal(startsGroup(token, typedAgain, true), true);
    assert.equal(startsGroup(typed, { ...typedAgain }, true), false);
    assert.equal(startsGroup(agent, { ...agent, id: "5", createdAt: "2026-12-02T09:01:00.000Z" }, true), false);
  });

  it("shows the time today, then Yesterday and the date, by calendar day in London", () => {
    const now = Date.parse("2026-12-02T07:57:00Z");
    assert.equal(activityDay("2026-12-01T10:17:00Z", now), "Yesterday");
    assert.equal(activityDay("2026-12-02T00:30:00Z", now), "00:30");
    assert.equal(activityDay("2026-11-30T10:00:00Z", now), "30 Nov");
    assert.equal(activityDay("2025-11-30T10:00:00Z", now), "30 Nov 2025");
    assert.equal(activityDay("2026-12-01T23:50:00Z", Date.parse("2026-12-02T00:10:00Z")), "Yesterday");
    assert.equal(activityDay("2026-07-01T22:59:00Z", Date.parse("2026-07-01T23:30:00Z")), "Yesterday");
    assert.equal(activityDay("2026-07-01T23:01:00Z", Date.parse("2026-07-01T23:30:00Z")), "00:01");
    assert.equal(activityDay("2026-12-02T00:10:00Z", Date.parse("2026-12-01T23:50:00Z")), "00:10");
    assert.equal(activityDay("2026-12-02T14:05:00Z", now), "14:05");
  });

  it("backfills only the posts it can match to an assistant call", async () => {
    const conversation = (await sql<{ id: string }>("insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, 'Chat', 'claude-sonnet-5-5') returning id", [mark.workspaceId, mark.userId]))[0].id;
    const tool = (userId: string, callId: string, name: string, content: string) =>
      sql("insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_call_id, tool_name) values ($1, $2, $3, 'tool', $4, $5, $6)", [conversation, mark.workspaceId, userId, content, callId, name]);
    const keyed = await postMessage(mark, { conversationId: roomId, body: "Keyed legacy post", clientKey: assistantKey("call-legacy-1") }, { writer: null });
    await tool(mark.userId, "call-legacy-1", "mcp__orbit__post_task_discussion", "Request failed");
    const reported = await postMessage(mark, { conversationId: roomId, body: "Unkeyed legacy post", clientKey: randomUUID() }, { writer: null });
    await tool(mark.userId, "call-legacy-2", "team_chat", JSON.stringify({ approved: "Approved", posted: true, duplicate: false, conversationId: roomId, message: { id: reported.message.id, text: "Unkeyed legacy post" } }));
    const read = await postMessage(mark, { conversationId: roomId, body: "Typed and later read", clientKey: randomUUID() }, { writer: null });
    await tool(mark.userId, "call-legacy-3", "team_chat", JSON.stringify({ conversation: { id: roomId }, messages: [{ id: read.message.id, text: "Typed and later read" }] }));
    const otherTool = await postMessage(mark, { conversationId: roomId, body: "Key from another tool", clientKey: assistantKey("call-legacy-4") }, { writer: null });
    await tool(mark.userId, "call-legacy-4", "create_task", "{}");
    const someoneElse = await postMessage(sam, { conversationId: roomId, body: "Sam's own post", clientKey: assistantKey("call-legacy-5") }, { writer: null });
    await tool(mark.userId, "call-legacy-5", "post_task_discussion", "{}");
    const quoted = await postMessage(mark, { conversationId: roomId, body: "Mentions an id in text", clientKey: randomUUID() }, { writer: null });
    await tool(mark.userId, "call-legacy-6", "team_chat", JSON.stringify({ posted: true, message: { id: randomUUID(), text: `"message":{"id":"${quoted.message.id}"` } }));
    for (const id of [keyed, reported, read, otherTool, someoneElse, quoted].map((post) => post.message.id)) assert.equal((await stored(id)).via_agent, null);

    await sql(backfillSql());
    await sql(backfillSql());

    assert.equal((await stored(keyed.message.id)).via_agent, "assistant");
    assert.equal((await stored(reported.message.id)).via_agent, "assistant");
    for (const id of [read, otherTool, someoneElse, quoted].map((post) => post.message.id)) assert.equal((await stored(id)).via_agent, null);
  });
});
