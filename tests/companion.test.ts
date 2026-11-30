import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { answerCard, getConversation, listConversations, sendMessage, stopConversation, type AssistantEvent } from "@/lib/assistant/chat";
import { DECLINED, DECLINED_FOR_MESSAGE, EXPIRED, type CompanionJob, type CompanionPost, type CompanionRequest } from "@/companion/src/protocol";
import {
  LOST_MESSAGE,
  NEEDS_APPROVAL,
  cancelCompanionJob,
  checkCompanionJob,
  companionBusy,
  companionExpectingWork,
  companionWorking,
  enqueueCompanionJob,
  failCompanionJob,
  failureReply,
  nextCompanionJob,
  saveCompanionDraft,
  runCompanionTool,
  startCompanion,
} from "@/lib/companion/jobs";
import { OUTDATED_AGENT, requireCompanion } from "@/lib/companion/http";
import { AGENT_UPDATE_MESSAGE, authenticateCompanion, companionOfflineMessage, createPairingCode, listCompanions, redeemPairing, revokeCompanion, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import { buildPrompt } from "@/lib/companion/transcript";
import { createCompany } from "@/lib/crm/companies";
import { chatWorkSettled, createRoom, listMessages } from "@/lib/crm/chat";
import { listTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { shapeFor } from "@/companion/src/schema";
import { launchPath, launchPlist } from "@/companion/src/launch";
import { keepSessions } from "@/companion/src/config";
import { imageBlock } from "@/companion/src/images";
import { createOutbox } from "@/companion/src/outbox";
import { cleanEnv, grantedFromSuggestions, permissionRules, runSession, type SessionApi, type Sdk } from "@/companion/src/turn";
import { agentPackageUrl, versionBefore } from "@/companion/src/release";
import { createUser, resetDatabase } from "./helpers";
import { agentJob, answerWith, bearer, claimJob, pairMac } from "./agent-helpers";

const deadline = () => Date.now() + 60_000;

function conversationOf(events: AssistantEvent[]) {
  return (events.find((event) => event.type === "conversation") as Extract<AssistantEvent, { type: "conversation" }>).conversation.id;
}

async function until(check: () => Promise<boolean> | boolean, what: string) {
  for (let tries = 0; tries < 100; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`Timed out waiting for ${what}`);
}

before(async () => {
  await resetDatabase();
});

beforeEach(() => {
  process.env.LLM_API_KEY = "test-key";
});

after(async () => {
  await getPool().end();
});

describe("Orbit Agent pairing", () => {
  let owner: UserActor;

  before(async () => {
    owner = await createUser("agent-pair@orbit.test", "Mark Ridgeon");
  });

  it("pairs a Mac once with a short-lived code and authenticates its token", async () => {
    const { code } = await createPairingCode(owner);
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const paired = await redeemPairing(code, "Studio");
    assert.match(paired.token, /^oa_/);
    assert.equal(paired.email, "agent-pair@orbit.test");
    await assert.rejects(redeemPairing(code, "Again"), /Code expired or used/);

    const auth = await authenticateCompanion(bearer(paired.token));
    assert.equal(auth.actor.userId, owner.userId);
    assert.equal(auth.name, "Studio");
    const listed = await listCompanions(owner);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].online, true);
    assert.equal(listed[0].outdated, false);

    await revokeCompanion(owner, listed[0].id);
    await assert.rejects(authenticateCompanion(bearer(paired.token)), /removed from Orbit/);
    await assert.rejects(authenticateCompanion(bearer("oa_made-up")), /removed from Orbit/);
    assert.equal((await listCompanions(owner)).length, 0);
  });

  it("stores only a hash of the companion token", async () => {
    const { token } = await pairMac(owner, "Hash check");
    const admin = await getAdminPool().query<{ token_hash: string }>("select token_hash from crm.ai_companions where name = 'Hash check'");
    assert.notEqual(admin.rows[0].token_hash, token);
    assert.equal(admin.rows[0].token_hash.length, 64);
  });

  it("keeps one Orbit Agent per person: pairing a new one unpairs the old one and clears their sessions", async () => {
    const person = await createUser("agent-one@orbit.test", "Mark Ridgeon");
    const first = await pairMac(person, "Old Mac");
    const chat = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model, agent_session_id, agent_watermark) values ($1, $2, 'Old', 'claude/claude-opus-5-5', 'sess-old', 42) returning id",
      [person.workspaceId, person.userId],
    );
    await pairMac(person, "New Mac");
    await assert.rejects(authenticateCompanion(bearer(first.token)), /removed from Orbit/);
    assert.deepEqual((await listCompanions(person)).map((companion) => companion.name), ["New Mac"]);
    const cleared = await getAdminPool().query("select agent_session_id, agent_watermark::int as watermark from crm.assistant_conversations where id = $1", [chat.rows[0].id]);
    assert.deepEqual(cleared.rows[0], { agent_session_id: null, watermark: 0 });
  });

  it("tells an older Orbit Agent to update instead of handing it work", async () => {
    const person = await createUser("agent-old@orbit.test", "Mark Ridgeon");
    const { token } = await pairMac(person, "Old version");
    await assert.rejects(requireCompanion(bearer(token, null)), (error: Error) => error.message === OUTDATED_AGENT);
    await assert.rejects(requireCompanion(bearer(token, "1.7.0")), (error: Error) => error.message === OUTDATED_AGENT);
    assert.equal((await listCompanions(person))[0].outdated, true);
    const events: AssistantEvent[] = [];
    await sendMessage(person, { message: "Hi", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline() });
    assert.ok(events.some((event) => event.type === "message" && event.message.content === failureReply(AGENT_UPDATE_MESSAGE)));
    assert.equal((await getAdminPool().query("select count(*)::int as count from crm.ai_companion_jobs where user_id = $1", [person.userId])).rows[0].count, 0);
    const fresh = await requireCompanion(bearer(token));
    assert.equal(fresh.actor.userId, person.userId);
    assert.equal((await listCompanions(person))[0].outdated, false);
    assert.equal(versionBefore("1.7.0", "2.0.0"), true);
    assert.equal(versionBefore("2.0.0", "2.0.0"), false);
    assert.equal(versionBefore("10.1.0", "2.0.0"), false);
  });
});

describe("Orbit Agent turns", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-turns@orbit.test", "Mark Ridgeon");
    await createCompany(owner, { name: "Acme Agent", domain: "acme-agent.test" });
    auth = (await pairMac(owner)).auth;
  });

  it("shows steps as they land, runs reads through Orbit and holds a write until its card is decided", async () => {
    const events: AssistantEvent[] = [];
    const turn = sendMessage(owner, { message: "Add a task to call Acme", model: "claude/claude-sonnet-5-5", reasoning: "high", webSearch: false }, (event) => events.push(event), {
      deadline: deadline(),
    });
    const work = await claimJob(auth);
    const request = work.job.request as CompanionRequest;
    assert.equal(request.model, "claude-sonnet-5-5");
    assert.equal(request.effort, "high");
    assert.equal(work.job.sessionId, null);
    assert.deepEqual(request.granted, []);
    assert.ok(request.tools.some((tool) => tool.name === "send_proposal"));
    assert.ok(!request.tools.some((tool) => tool.name === "find_tools" || tool.name === "continue_result"));
    assert.ok(request.tools.find((tool) => tool.name === "create_task")!.write);
    assert.ok(!request.tools.find((tool) => tool.name === "search_records")!.write);
    assert.match(request.system, /You are the assistant inside Orbit/);
    assert.match(request.system, /Images they attach come with their message/);
    assert.ok(!("prompt" in request));

    const input = await work.open(false);
    assert.equal(input.fresh, true);
    assert.equal(input.messages.length, 1);
    assert.equal(input.messages[0].command, false);
    assert.match(input.messages[0].text, /^Add a task to call Acme\n\n<orbit_context>\nNow: .+\(Europe\/London\)\.\nWeb search is off/);
    await work.post({ kind: "session", sessionId: "sess-acme", through: input.through });
    await work.post({ kind: "step", key: "m1", text: "Looking up Acme.", calls: [{ id: "toolu_read", name: "mcp__orbit__search_records", input: { query: "Acme" } }] });
    await until(() => events.some((event) => event.type === "message" && event.message.content === "Looking up Acme."), "the first step to show");
    const read = await work.tool("toolu_read", "search_records", { query: "Acme" });
    assert.equal(read.isError, false);
    assert.match(read.content, /Acme Agent/);
    await work.post({ kind: "result", key: "toolu_read", name: "mcp__orbit__search_records", content: read.content });

    const args = { title: "Call Acme", sendToClickUp: false };
    await work.post({ kind: "step", key: "m2", text: "I'll add a follow-up task.", calls: [{ id: "toolu_write", name: "mcp__orbit__create_task", input: args }] });
    assert.deepEqual(await work.tool("toolu_write", "create_task", args), { content: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    assert.deepEqual(await work.ask({ toolUseId: "toolu_write", toolName: "mcp__orbit__create_task", input: args }), { decision: null });
    assert.deepEqual(await work.wait("toolu_write"), { decision: null });
    assert.deepEqual(await work.tool("toolu_write", "create_task", args), { content: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    await until(() => events.some((event) => event.type === "actions" && event.actions.some((action) => action.id === "toolu_write" && action.status === "pending")), "the card to show");
    assert.equal((await listTasks(owner, { query: "Call Acme" })).data.length, 0);

    const conversationId = conversationOf(events);
    const answered = await answerCard(owner, { conversationId, id: "toolu_write", approve: true });
    assert.equal(answered.actions.find((action) => action.id === "toolu_write")!.status, "done");
    assert.equal((await listTasks(owner, { query: "Call Acme" })).data.length, 1);
    await assert.rejects(answerCard(owner, { conversationId, id: "toolu_write", approve: true }), /already been answered/);
    assert.deepEqual(await work.wait("toolu_write"), { decision: { behavior: "allow" } });
    const stored = await work.tool("toolu_write", "create_task", args);
    assert.equal(stored.isError, false);
    assert.match(stored.content, /"approved":"Approved at /);
    await work.post({ kind: "result", key: "toolu_write", name: "mcp__orbit__create_task", content: stored.content });
    await work.post({ kind: "step", key: "m3", text: "Done. The task is in Orbit." });
    await work.complete({ model: "claude-sonnet-5-5", usage: { input_tokens: 10 } });
    await turn;
    assert.equal((await listTasks(owner, { query: "Call Acme" })).data.length, 1);
    assert.deepEqual(
      events.filter((event) => event.type === "tool").map((event) => [(event as { name: string }).name, (event as { status: string }).status]),
      [
        ["search_records", "running"],
        ["search_records", "done"],
        ["create_task", "running"],
        ["create_task", "done"],
      ],
    );

    const saved = await getConversation(owner, conversationId);
    assert.deepEqual(
      saved.messages.map((message) => [message.role, message.content]),
      [
        ["user", "Add a task to call Acme"],
        ["assistant", "Looking up Acme."],
        ["assistant", "I'll add a follow-up task."],
        ["assistant", "Done. The task is in Orbit."],
      ],
    );
    assert.deepEqual(saved.messages[1].tools.map((tool) => tool.name), ["search_records"]);
    assert.equal(saved.messages[2].actions[0].status, "done");
    const results = await getAdminPool().query("select count(*)::int as count from crm.assistant_messages where conversation_id = $1 and role = 'tool' and tool_call_id = 'toolu_write'", [conversationId]);
    assert.equal(results.rows[0].count, 1);
    const state = await getAdminPool().query("select agent_session_id from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(state.rows[0].agent_session_id, "sess-acme");
  });

  it("turns a team_chat post into a card that posts once on approval and nothing on decline", async () => {
    const room = (await createRoom(owner, { name: "agent-room" })).id;
    const count = async () => (await listMessages(owner, room, { limit: 100 })).messages.length;
    const propose = async (text: string, approve: boolean) => {
      const events: AssistantEvent[] = [];
      const turn = sendMessage(owner, { message: `Tell agent-room: ${text}`, model: "claude/claude-sonnet-5-5", reasoning: "high", webSearch: false }, (event) => events.push(event), {
        deadline: deadline(),
      });
      const work = await claimJob(auth);
      await work.open(false);
      const readArgs = { action: "read", conversationId: room };
      const postArgs = { action: "post", conversationId: room, text };
      const read = await work.tool("toolu_chat_read", "team_chat", readArgs);
      assert.equal(read.isError, false);
      await work.post({ kind: "step", key: "c1", text: "Posting it.", calls: [{ id: "toolu_chat_post", name: "mcp__orbit__team_chat", input: postArgs }] });
      assert.deepEqual(await work.ask({ toolUseId: "toolu_chat_post", toolName: "mcp__orbit__team_chat", input: postArgs }), { decision: null });
      const conversationId = conversationOf(events);
      const card = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "toolu_chat_post")!;
      assert.deepEqual([card.name, card.title, card.lines, card.status], ["team_chat", "Post in #agent-room", [text], "pending"]);
      assert.equal(await count(), approve ? 0 : 1);
      await answerCard(owner, { conversationId, id: "toolu_chat_post", approve });
      const { decision } = await work.wait("toolu_chat_post");
      assert.deepEqual(decision, approve ? { behavior: "allow" } : { behavior: "deny", message: DECLINED });
      await work.complete();
      await turn;
    };
    await propose("Pilot signed", true);
    assert.deepEqual((await listMessages(owner, room, { limit: 100 })).messages.map((message) => message.body), ["Pilot signed"]);
    await propose("Do not post this", false);
    assert.equal(await count(), 1);
    await chatWorkSettled();
  });

  it("shows Claude Code's own tools as steps with what they ran, and saves their results", async () => {
    const events: AssistantEvent[] = [];
    const turn = sendMessage(owner, { message: "What's in this folder?", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: true }, (event) => events.push(event), {
      deadline: deadline(),
    });
    const work = await claimJob(auth);
    await work.open(false);
    await work.post({ kind: "step", key: "b1", text: "", calls: [{ id: "toolu_bash", name: "Bash", input: { command: "ls -la", description: "List files" } }] });
    await work.post({ kind: "result", key: "toolu_bash", name: "Bash", content: "notes.md\nplan.md" });
    await work.post({ kind: "step", key: "b2", text: "", calls: [{ id: "toolu_web", name: "WebSearch", input: { query: "Acme news" } }] });
    await work.post({ kind: "result", key: "toolu_web", name: "WebSearch", content: "found" });
    await work.post({ kind: "step", key: "b3", text: "Two notes." });
    await work.complete({ sources: [{ url: "https://acme.test/news", title: "Acme news" }] });
    await turn;
    const steps = events.filter((event) => event.type === "tool") as Extract<AssistantEvent, { type: "tool" }>[];
    assert.deepEqual(
      steps.map((event) => [event.label, event.status]),
      [
        ["Running a command: ls -la", "running"],
        ["Running a command", "done"],
        ["Searching the web: Acme news", "running"],
        ["Searching the web", "done"],
      ],
    );
    const saved = await getConversation(owner, conversationOf(events));
    assert.deepEqual(
      saved.messages.flatMap((message) => message.tools.map((tool) => tool.label)),
      ["Running a command: ls -la", "Searching the web: Acme news"],
    );
    assert.deepEqual(saved.messages.at(-1)!.sources, [{ url: "https://acme.test/news", title: "Acme news" }]);
    const result = await getAdminPool().query<{ content: string }>("select content from crm.assistant_messages where agent_key = 'result:toolu_bash'");
    assert.equal(result.rows[0].content, "notes.md\nplan.md");
  });

  it("asks you to pair a Mac before using a Claude account, and saves a reply when the Mac is off", async () => {
    const lonely = await createUser("agent-none@orbit.test", "Mark Ridgeon");
    await assert.rejects(
      sendMessage(lonely, { message: "Hi", model: "claude/claude-opus-5-5", reasoning: "medium", webSearch: false }, () => undefined, { deadline: deadline() }),
      /To use your Claude account, pair your Mac in Settings › Connections/,
    );
    assert.equal((await listConversations(lonely)).length, 0);

    await pairMac(lonely, "Sleeping Mac");
    await getAdminPool().query("update crm.ai_companions set last_seen_at = now() - interval '2 hours' where name = 'Sleeping Mac'");
    const events: AssistantEvent[] = [];
    await sendMessage(lonely, { message: "Hi", model: "claude/claude-opus-5-5", reasoning: "medium", webSearch: false }, (event) => events.push(event), {
      deadline: deadline(),
    });
    const reply = events.find((event) => event.type === "message" && event.message.role === "assistant") as Extract<AssistantEvent, { type: "message" }>;
    assert.match(reply.message.content, /^Couldn't finish: .*isn't running on your Mac/);
  });

  it("explains how to start Orbit Agent and when it was last seen", async () => {
    const message = await companionOfflineMessage(owner, Date.now() + 21 * 3_600_000);
    assert.match(message, /isn't running on your Mac\. .+ was last seen 21 hours ago\./);
    assert.ok(message.endsWith("orbit-agent --install"));
  });

  it("streams the reply text from the Mac while it is being written", async () => {
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { message: "Stream please", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), {
      deadline: deadline(),
    });
    const work = await claimJob(auth);
    await work.open(false);
    await saveCompanionDraft(auth, work.job.id, "Here is the start");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await saveCompanionDraft(auth, work.job.id, "Here is the start of it");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await work.post({ kind: "step", key: "s1", text: "Here is the start of it." });
    await work.complete();
    await run;
    const drafts = events.filter((event) => event.type === "draft").map((event) => (event as { text: string }).text);
    assert.deepEqual(drafts, ["Here is the start", "Here is the start of it"]);
    assert.ok(events.some((event) => event.type === "message" && event.message.content === "Here is the start of it."));
  });

  it("saves the output of a command that writes no text, such as /cost", async () => {
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { message: "/cost", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline() });
    const work = await claimJob(auth);
    const input = await work.open(false);
    assert.deepEqual(input.messages.map((message) => [message.text, message.command]), [["/cost", true]]);
    await work.complete({ reply: "Total cost: $0.00" });
    await run;
    assert.ok(events.some((event) => event.type === "message" && event.message.content === "Total cost: $0.00"));
  });

  it("tells an idle Mac to check back later and keeps a busy one waiting", async () => {
    const quiet = await createUser("agent-quiet@orbit.test", "Quiet Person");
    const quietMac = (await pairMac(quiet, "Quiet Mac")).auth;
    assert.equal(await companionExpectingWork(quietMac), false);
    const started = Date.now();
    assert.equal(await nextCompanionJob(quietMac, 0), null);
    assert.ok(Date.now() - started < 1_500, "an idle check returns straight away");
    const run = sendMessage(quiet, { message: "Hello", model: "claude/claude-haiku-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: deadline() });
    await answerWith(quietMac, "Hi.");
    await run;
    assert.equal(await companionExpectingWork(quietMac), true);
  });

  it("only gives a job to the Mac that claimed it", async () => {
    const other = await createUser("agent-other@orbit.test", "Someone Else");
    const stranger = (await pairMac(other, "Other Mac")).auth;
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { message: "Hello", model: "claude/claude-haiku-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), {
      deadline: deadline(),
    });
    assert.equal(await nextCompanionJob(stranger, 2_000), null);
    const { work } = await answerWith(auth, "Hi Mark.");
    await run;
    await assert.rejects(runCompanionTool(stranger, work.job.id, { id: "x", name: "list_tags", arguments: "{}" }), /Request not found/);
    assert.ok(events.some((event) => event.type === "message" && event.message.content === "Hi Mark."));
  });
});

describe("Saving steps as they happen", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-steps@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Steps Mac")).auth;
  });

  async function started(message: string) {
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { message, model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline() });
    const work = await claimJob(auth);
    const input = await work.open(false);
    return { events, run, work, input };
  }

  it("keeps one row per step and per result, ignores a sequence number it already has and joins results sent in parts", async () => {
    const { run, work, input, events } = await started("Steps please");
    const posts: CompanionPost[] = [
      { seq: 1, kind: "session", sessionId: "sess-steps", through: input.through },
      { seq: 2, kind: "step", key: "m1", text: "Reading", calls: [] },
      { seq: 3, kind: "step", key: "m1", text: "Reading the file.", calls: [{ id: "t1", name: "Read", input: { file_path: "notes.md" } }] },
    ];
    assert.equal(await work.repost(posts), 3);
    assert.equal(await work.repost(posts), 3);
    assert.equal(await work.repost([{ seq: 2, kind: "step", key: "m1", text: "A stale piece", calls: [] }]), 3);
    await work.repost([
      { seq: 4, kind: "result", key: "t1", name: "Read", content: "first half, ", isError: false, part: 0, parts: 2 },
      { seq: 5, kind: "result", key: "t1", name: "Read", content: "second half", isError: false, part: 1, parts: 2 },
    ]);
    await work.repost([{ seq: 5, kind: "result", key: "t1", name: "Read", content: "second half", isError: false, part: 1, parts: 2 }]);
    await work.complete();
    await run;
    const conversationId = conversationOf(events);
    const rows = await getAdminPool().query<{ role: string; content: string; agent_key: string }>(
      "select role, content, agent_key from crm.assistant_messages where conversation_id = $1 and agent_key is not null order by seq",
      [conversationId],
    );
    assert.deepEqual(rows.rows, [
      { role: "assistant", content: "Reading the file.", agent_key: "msg:m1" },
      { role: "tool", content: "first half, second half", agent_key: "result:t1" },
    ]);
    const state = await getAdminPool().query<{ watermark: string; latest: string }>(
      "select c.agent_watermark::text as watermark, (select max(seq)::text from crm.assistant_messages where conversation_id = c.id and agent_key is not null) as latest from crm.assistant_conversations c where c.id = $1",
      [conversationId],
    );
    assert.equal(state.rows[0].watermark, state.rows[0].latest);
    await assert.rejects(work.repost([{ seq: 6, kind: "step", key: "late", text: "Too late", calls: [] }]), /cancelled/);
  });

  it("places a steering message before the step that read it, and only once", async () => {
    const { run, work, events } = await started("Count the deals");
    const conversationId = conversationOf(events);
    await work.post({ kind: "step", key: "s1", text: "Counting." });
    const steer: AssistantEvent[] = [];
    await sendMessage(owner, { conversationId, message: "Only London, please", model: "x", reasoning: "low", webSearch: false, steer: true }, (event) => steer.push(event), {
      deadline: deadline(),
    });
    const user = (steer.find((event) => event.type === "user") as Extract<AssistantEvent, { type: "user" }>).message;
    assert.equal(user.waiting, true);
    await work.post({ kind: "steered", id: user.id }, { kind: "step", key: "s2", text: "Only London: two." });
    await work.post({ kind: "steered", id: user.id });
    await work.complete();
    await run;
    const saved = await getConversation(owner, conversationId);
    assert.deepEqual(
      saved.messages.map((message) => [message.role, message.content, Boolean(message.waiting)]),
      [
        ["user", "Count the deals", false],
        ["assistant", "Counting.", false],
        ["user", "Only London, please", false],
        ["assistant", "Only London: two.", false],
      ],
    );
    assert.ok(events.some((event) => event.type === "steered" && event.ids.includes(user.id)));
  });
});

describe("What Orbit sends: everything after the watermark", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-watermark@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Watermark Mac")).auth;
  });

  async function ask(conversationId: string | null, message: string) {
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { conversationId, message, model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), {
      deadline: deadline(),
    });
    const work = await claimJob(auth);
    return { events, run, work };
  }

  it("sends only the new message once the session has the rest", async () => {
    const first = await ask(null, "First question");
    const conversationId = conversationOf(first.events);
    const input = await first.work.open(false);
    await first.work.post({ kind: "session", sessionId: "sess-water", through: input.through });
    await first.work.post({ kind: "step", key: "w1", text: "First answer." });
    await first.work.complete();
    await first.run;

    const second = await ask(conversationId, "Second question");
    assert.equal(second.work.job.sessionId, "sess-water");
    const next = await second.work.open(true);
    assert.equal(next.fresh, false);
    assert.equal(next.messages.length, 1);
    assert.match(next.messages[0].text, /^Second question\n\n<orbit_context>/);
    assert.ok(!next.messages[0].text.includes("First"));
    await second.work.post({ kind: "session", sessionId: "sess-water", through: next.through });
    await second.work.complete();
    await second.run;
  });

  it("catches a chat with no session up on everything, once and whole, with no cuts", async () => {
    const brief = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, 'Brief', 'claude/claude-opus-5-5') returning id",
      [owner.workspaceId, owner.userId],
    );
    const conversationId = brief.rows[0].id;
    const big = `START ${"x".repeat(500_000)} FINISH`;
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, model) values ($1, $2, $3, 'assistant', 'Good morning. Here is your brief.', 'orbit-brief')`,
      [conversationId, owner.workspaceId, owner.userId],
    );
    await getAdminPool().query(`insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, 'user', 'Read the long doc')`, [
      conversationId,
      owner.workspaceId,
      owner.userId,
    ]);
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_calls) values ($1, $2, $3, 'assistant', 'Reading.', '[{"id":"k1","type":"function","function":{"name":"read_knowledge","arguments":"{}"}}]'::jsonb)`,
      [conversationId, owner.workspaceId, owner.userId],
    );
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_call_id, tool_name) values ($1, $2, $3, 'tool', $4, 'k1', 'read_knowledge')`,
      [conversationId, owner.workspaceId, owner.userId, big],
    );
    const { work, run } = await ask(conversationId, "Now summarise it");
    const input = await work.open(false);
    assert.equal(input.messages.length, 1);
    const text = input.messages[0].text;
    assert.match(text, /^\(Orbit wrote the user's morning brief overnight/);
    assert.match(text, /Earlier in this conversation:\n<conversation>/);
    assert.ok(text.includes("Good morning. Here is your brief."));
    assert.ok(text.includes(big), "the whole tool result is sent");
    assert.match(text, /The user's latest message:\nNow summarise it\n\n<orbit_context>/);
    const latest = await getAdminPool().query<{ seq: string }>("select max(seq)::text as seq from crm.assistant_messages where conversation_id = $1", [conversationId]);
    assert.equal(String(input.through), latest.rows[0].seq);
    await work.post({ kind: "session", sessionId: "sess-catch", through: input.through });
    await work.complete();
    await run;

    const again = await ask(conversationId, "And the next bit?");
    const lost = await again.work.open(false);
    assert.ok(lost.messages[0].text.includes(big), "a lost session is caught up on everything again");
    await again.work.complete();
    await again.run;
  });

  it("sends a command typed on its own as a command, after anything the session hasn't had", async () => {
    const first = await ask(null, "Hello");
    const conversationId = conversationOf(first.events);
    await first.work.complete();
    await first.run;
    const command = await ask(conversationId, "/compact");
    const input = await command.work.open(false);
    assert.equal(input.messages.length, 2);
    assert.equal(input.messages[0].command, false);
    assert.match(input.messages[0].text, /Hello/);
    assert.deepEqual([input.messages[1].text, input.messages[1].command], ["/compact", true]);
    await command.work.complete();
    await command.run;
  });

  it("delivers an approved change the session never received with the next message, and never asks again", async () => {
    const first = await ask(null, "Add a task called Watermark check");
    const conversationId = conversationOf(first.events);
    const input = await first.work.open(false);
    await first.work.post({ kind: "session", sessionId: "sess-lost", through: input.through });
    const args = { title: "Watermark check" };
    await first.work.post({ kind: "step", key: "a1", text: "Adding it.", calls: [{ id: "toolu_lost", name: "mcp__orbit__create_task", input: args }] });
    await first.work.ask({ toolUseId: "toolu_lost", toolName: "mcp__orbit__create_task", input: args });
    await answerCard(owner, { conversationId, id: "toolu_lost", approve: true });
    await startCompanion(auth);
    await first.run;
    const saved = await getConversation(owner, conversationId);
    assert.equal(saved.messages.flatMap((message) => message.actions).find((action) => action.id === "toolu_lost")!.status, "done");
    assert.equal(saved.messages.at(-1)!.content, LOST_MESSAGE);

    const next = await ask(conversationId, "Did it work?");
    const caught = await next.work.open(true);
    const text = caught.messages[0].text;
    assert.match(text, /<tool_result id="toolu_lost" name="create_task">/);
    assert.match(text, /"approved":"Approved at /);
    assert.ok(!text.includes("<tool_call"), "the call the session made isn't sent back");
    assert.match(text, /The user's latest message:\nDid it work\?/);
    assert.equal((await listTasks(owner, { query: "Watermark check" })).data.length, 1);
    await next.work.complete();
    await next.run;
  });
});

describe("Approval cards on Orbit Agent", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-cards@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Cards Mac")).auth;
  });

  async function waitingOn(cards: { toolUseId: string; toolName: string; input?: Record<string, unknown>; granted?: { type: "addRules"; rules: { toolName: string; ruleContent?: string }[]; behavior: "allow" }[] }[], message = "Do it") {
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { message, model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline() });
    const work = await claimJob(auth);
    await work.open(false);
    for (const card of cards) {
      await work.post({ kind: "step", key: `step-${card.toolUseId}`, text: "", calls: [{ id: card.toolUseId, name: card.toolName, input: card.input ?? {} }] });
      assert.deepEqual(await work.ask({ ...card, input: card.input ?? {}, granted: card.granted ?? [] }), { decision: null });
    }
    return { events, run, work, conversationId: conversationOf(events) };
  }

  const statusOf = async (conversationId: string, id: string) =>
    (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === id)?.status;

  it("closes undecided cards as expired when Orbit Agent starts, and keeps a decided one", async () => {
    const { run, work, conversationId } = await waitingOn([
      { toolUseId: "tool_decided", toolName: "Bash", input: { command: "ls" } },
      { toolUseId: "tool_open", toolName: "Bash", input: { command: "rm notes.md" } },
    ]);
    await answerCard(owner, { conversationId, id: "tool_decided", approve: true });
    assert.equal(await startCompanion(auth), 1);
    await run;
    assert.equal(await statusOf(conversationId, "tool_decided"), "done");
    assert.equal(await statusOf(conversationId, "tool_open"), "expired");
    const expired = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "tool_open")!;
    assert.equal(expired.result, EXPIRED);
    await assert.rejects(work.wait("tool_open"), /cancelled/);
    await assert.rejects(answerCard(owner, { conversationId, id: "tool_open", approve: true }), /expired/);
  });

  it("closes undecided cards as expired when you press Stop", async () => {
    const { run, conversationId } = await waitingOn([{ toolUseId: "tool_stop", toolName: "Write", input: { file_path: "a.md", content: "x" } }]);
    await stopConversation(owner, conversationId);
    await run;
    assert.equal(await statusOf(conversationId, "tool_stop"), "expired");
  });

  it("keeps a job that is waiting on a card while the Mac sleeps", async () => {
    const { run, work, conversationId } = await waitingOn([{ toolUseId: "tool_sleep", toolName: "Bash", input: { command: "ls" } }]);
    await getAdminPool().query("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
    await getAdminPool().query("update crm.ai_companion_jobs set updated_at = now() - interval '2 hours' where id = $1", [work.job.id]);
    await getAdminPool().query("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
    await companionBusy(owner, "00000000-0000-0000-0000-000000000000");
    assert.equal(await companionWorking(owner), true);
    await answerCard(owner, { conversationId, id: "tool_sleep", approve: true });
    assert.deepEqual(await work.wait("tool_sleep"), { decision: { behavior: "allow" } });
    await work.complete();
    await run;
  });

  it("declines a waiting card when you send a message, and leaves the message for the session", async () => {
    const { run, work, conversationId } = await waitingOn([{ toolUseId: "tool_steer", toolName: "Bash", input: { command: "make deploy" } }]);
    const events: AssistantEvent[] = [];
    await sendMessage(owner, { conversationId, message: "Don't deploy yet", model: "x", reasoning: "low", webSearch: false, steer: true }, (event) => events.push(event), { deadline: deadline() });
    assert.deepEqual(await work.wait("tool_steer"), { decision: { behavior: "deny", message: DECLINED_FOR_MESSAGE } });
    assert.equal(await statusOf(conversationId, "tool_steer"), "declined");
    const waiting = await getAdminPool().query("select steering from crm.assistant_messages where conversation_id = $1 and content = 'Don''t deploy yet'", [conversationId]);
    assert.equal(waiting.rows[0].steering, "waiting");
    await work.complete();
    await run;
  });

  it("stores an always allow on the chat and passes it to every later turn there", async () => {
    const rule = { type: "addRules" as const, rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow" as const };
    const { run, work, conversationId } = await waitingOn([{ toolUseId: "tool_always", toolName: "Bash", input: { command: "npm test" }, granted: [rule] }]);
    const card = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "tool_always")!;
    assert.deepEqual(card.agent?.granted, [rule]);
    await answerCard(owner, { conversationId, id: "tool_always", approve: true, always: true });
    assert.deepEqual(await work.wait("tool_always"), { decision: { behavior: "allow", granted: [rule] } });
    await work.complete();
    await run;
    const next = sendMessage(owner, { conversationId, message: "Again", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: deadline() });
    const again = await claimJob(auth);
    assert.deepEqual(again.job.request.granted, [rule]);
    await again.complete();
    await next;
    const other = sendMessage(owner, { message: "Elsewhere", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: deadline() });
    const elsewhere = await claimJob(auth);
    assert.deepEqual(elsewhere.job.request.granted, []);
    await elsewhere.complete();
    await other;
  });

  it("shows a question with its options and sends the answers back to Claude", async () => {
    const questions = [{ question: "Which list?", header: "List", multiSelect: false, options: [{ label: "London", description: "" }, { label: "Paris", description: "" }] }];
    const { run, work, conversationId } = await waitingOn([{ toolUseId: "tool_q", toolName: "AskUserQuestion", input: { questions } }]);
    const card = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "tool_q")!;
    assert.equal(card.agent?.kind, "question");
    assert.deepEqual(card.agent?.questions, questions);
    await assert.rejects(answerCard(owner, { conversationId, id: "tool_q", approve: true, answers: {} }), /Answer every question/);
    await answerCard(owner, { conversationId, id: "tool_q", approve: true, answers: { "Which list?": "London" } });
    assert.deepEqual(await work.wait("tool_q"), { decision: { behavior: "allow", updatedInput: { questions, answers: { "Which list?": "London" } } } });
    await work.complete();
    await run;
  });

  it("shows a plan and lets you approve it or keep planning", async () => {
    const { run, work, conversationId } = await waitingOn([{ toolUseId: "tool_plan", toolName: "ExitPlanMode", input: { plan: "1. Read\n2. Write" } }]);
    const card = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "tool_plan")!;
    assert.deepEqual([card.title, card.agent?.kind, card.agent?.plan], ["Plan", "plan", "1. Read\n2. Write"]);
    await answerCard(owner, { conversationId, id: "tool_plan", approve: false });
    assert.deepEqual(await work.wait("tool_plan"), { decision: { behavior: "deny", message: DECLINED } });
    await work.complete();
    await run;
  });

  it("hands a refused Orbit change straight back to Claude without a card", async () => {
    const events: AssistantEvent[] = [];
    const run = sendMessage(owner, { message: "Rename it", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline() });
    const work = await claimJob(auth);
    await work.open(false);
    const args = { server: "Notion", tool: "create_pages", argumentsJson: "{}", summary: "Make a page." };
    await work.post({ kind: "step", key: "r1", text: "", calls: [{ id: "toolu_mcp", name: "mcp__orbit__mcp_action", input: args }] });
    const { decision } = await work.ask({ toolUseId: "toolu_mcp", toolName: "mcp__orbit__mcp_action", input: args });
    assert.equal(decision?.behavior, "deny");
    assert.match(decision?.behavior === "deny" ? decision.message : "", /haven't added any MCP servers/);
    assert.ok(!(await getConversation(owner, conversationOf(events))).messages.some((message) => message.actions.length > 0));
    await work.complete();
    await run;
  });
});

describe("Orbit Agent job lifecycle", () => {
  let owner: UserActor;
  let mac: AuthenticatedCompanion;
  const request = { model: "claude-haiku-5-5", effort: "low", webSearch: false, system: "", tools: [] } as unknown as Omit<CompanionRequest, "granted">;

  async function conversation(title: string) {
    const fetchImpl: typeof fetch = async () =>
      Response.json({ model: "claude-sonnet-5-5", choices: [{ message: { role: "assistant", content: "Hello." } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const events: AssistantEvent[] = [];
    await sendMessage(owner, { message: title, model: "claude-sonnet-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline(), fetchImpl });
    return conversationOf(events);
  }

  async function status(jobId: string) {
    return (await getAdminPool().query<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [jobId])).rows[0]?.status;
  }

  async function lastReply(conversationId: string) {
    return (await getConversation(owner, conversationId)).messages.at(-1)!.content;
  }

  before(async () => {
    owner = await createUser("agent-life@orbit.test", "Mark Ridgeon");
    mac = (await pairMac(owner, "Life Mac")).auth;
  });

  it("cancels the old answer when you follow up, tells the Mac, and answers the follow-up", async () => {
    const firstEvents: AssistantEvent[] = [];
    const first = sendMessage(owner, { message: "First question", model: "claude/claude-haiku-5-5", reasoning: "low", webSearch: false }, (event) => firstEvents.push(event), {
      deadline: deadline(),
    });
    const jobA = await nextCompanionJob(mac, 15_000);
    assert.ok(jobA);
    const conversationId = conversationOf(firstEvents);
    const second = sendMessage(owner, { conversationId, message: "Actually, a second question", model: "claude/claude-haiku-5-5", reasoning: "low", webSearch: false }, () => undefined, {
      deadline: deadline(),
    });
    await until(async () => (await status(jobA.id)) === "cancelled", "the first job to be cancelled");
    await assert.rejects(checkCompanionJob(mac, jobA.id), /cancelled/);
    await assert.rejects(runCompanionTool(mac, jobA.id, { id: "late", name: "list_tags", arguments: "{}" }), /cancelled/);
    await assert.rejects(agentJob(mac, jobA).post({ kind: "step", key: "late", text: "Late" }), /cancelled/);
    const { input } = await answerWith(mac, "Here's the second answer.");
    assert.match(input.messages[0].text, /Actually, a second question/);
    await Promise.all([first, second]);
    const saved = await getConversation(owner, conversationId);
    assert.ok(!saved.messages.some((message) => message.content === "Late"));
    assert.equal(saved.messages.at(-1)!.content, "Here's the second answer.");
  });

  it("gives a reply when an answer goes quiet, but not when a second copy of Orbit Agent asks for work", async () => {
    const shared = await conversation("Two copies");
    const sharedJob = await enqueueCompanionJob(owner, shared, request);
    assert.equal((await nextCompanionJob(mac, 5_000))?.id, sharedJob);
    assert.equal(await nextCompanionJob(mac, 1_000), null);
    assert.equal(await status(sharedJob), "running");
    await checkCompanionJob(mac, sharedJob);
    await cancelCompanionJob(owner, sharedJob);

    const quiet = await conversation("Quiet Mac");
    const quietJob = await enqueueCompanionJob(owner, quiet, request);
    assert.equal((await nextCompanionJob(mac, 5_000))?.id, quietJob);
    await getAdminPool().query("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
    await getAdminPool().query("update crm.ai_companion_jobs set updated_at = now() - interval '4 minutes' where id = $1", [quietJob]);
    await getAdminPool().query("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
    assert.equal(await companionWorking(owner), false);
    await companionBusy(owner, "00000000-0000-0000-0000-000000000000");
    assert.equal(await status(quietJob), "cancelled");
    assert.equal(await lastReply(quiet), LOST_MESSAGE);
  });

  it("has no running time limit for a job that keeps checking in", async () => {
    const long = await conversation("Long job");
    const job = await enqueueCompanionJob(owner, long, request);
    await nextCompanionJob(mac, 5_000);
    await getAdminPool().query("update crm.ai_companion_jobs set claimed_at = now() - interval '3 hours' where id = $1", [job]);
    await companionBusy(owner, "00000000-0000-0000-0000-000000000000");
    assert.equal(await status(job), "running");
    await cancelCompanionJob(owner, job);
  });

  it("reports what the Mac is doing so a reopened chat shows progress", async () => {
    const progress = await conversation("Progress check");
    const job = await enqueueCompanionJob(owner, progress, request);
    assert.deepEqual((await getConversation(owner, progress)).working?.where, "mac");
    const claimed = await nextCompanionJob(mac, 5_000);
    const work = agentJob(mac, claimed as CompanionJob);
    await work.post({ kind: "step", key: "p1", text: "", calls: [{ id: "p1", name: "mcp__orbit__list_tags", input: {} }] });
    await work.post({ kind: "result", key: "p1", name: "mcp__orbit__list_tags", content: "{}" });
    await work.post({ kind: "step", key: "p2", text: "", calls: [{ id: "p2", name: "Bash", input: { command: "ls" } }] });
    const working = (await getConversation(owner, progress)).working!;
    assert.equal(working.steps, 1);
    assert.equal(working.current, "Running a command: ls");
    await work.post({ kind: "result", key: "p2", name: "Bash", content: "a.md" }, { kind: "step", key: "p3", text: "All done." });
    await work.complete();
    const finished = await getConversation(owner, progress);
    assert.equal(finished.working, null);
    assert.equal(finished.messages.at(-1)!.content, "All done.");
    assert.equal(await status(job), "done");
  });

  it("counts a Mac that is busy answering as available even when it hasn't polled lately", async () => {
    const busy = await conversation("Busy Mac");
    const job = await enqueueCompanionJob(owner, busy, request);
    await nextCompanionJob(mac, 5_000);
    await getAdminPool().query("update crm.ai_companions set last_seen_at = now() - interval '2 minutes' where id = $1", [mac.companionId]);
    assert.equal((await listCompanions(owner)).some((companion) => companion.online), false);
    assert.equal(await companionWorking(owner), true);
    await cancelCompanionJob(owner, job);
  });

  it("refuses a finish after a cancel and saves a failure as a reply", async () => {
    const racing = await conversation("Racing cancel");
    const job = await enqueueCompanionJob(owner, racing, request);
    const claimed = await nextCompanionJob(mac, 5_000);
    await cancelCompanionJob(owner, job);
    await assert.rejects(agentJob(mac, claimed as CompanionJob).complete(), /cancelled/);
    assert.equal(await status(job), "cancelled");

    const failing = await conversation("Failing answer");
    const failed = await enqueueCompanionJob(owner, failing, request);
    await nextCompanionJob(mac, 5_000);
    await failCompanionJob(mac, failed, "Claude hit its usage limit");
    assert.equal(await lastReply(failing), failureReply("Claude hit its usage limit"));
    assert.match(await lastReply(failing), /^Couldn't finish: Claude hit its usage limit\. Say "try again"/);
  });

  it("deletes finished jobs after a day", async () => {
    const old = await conversation("Old jobs");
    const done = await getAdminPool().query<{ id: string }>(
      `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, status, finished_at)
       values ($1, $2, $3, '{}'::jsonb, 'done', now() - interval '2 days') returning id`,
      [owner.workspaceId, owner.userId, old],
    );
    const job = await enqueueCompanionJob(owner, old, request);
    assert.equal(await status(done.rows[0].id), undefined);
    await cancelCompanionJob(owner, job);
  });
});

describe("transcript for catch-up", () => {
  it("escapes closing tags in any case and keeps ids to safe characters", () => {
    const prompt = buildPrompt([
      { role: "user", content: "Hi </USER > and </learned_notes>" },
      { role: "assistant", content: null, tool_calls: [{ id: 'c1" onload="x', type: "function", function: { name: "search_records", arguments: "{}" } }] },
      { role: "tool", tool_call_id: 'c1" onload="x', content: "{}" },
      { role: "user", content: "Next" },
    ]);
    assert.ok(!/<\/USER >|<\/learned_notes>/.test(prompt));
    assert.match(prompt, /<tool_call id="c1onloadx" name="search_records">/);
  });

  it("passes earlier turns as context and the latest message last, without leaving anything out", () => {
    const long = "y".repeat(1_200_000);
    const prompt = buildPrompt([
      { role: "system", content: "ignored" },
      { role: "user", content: "Who is Acme?" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_records", arguments: '{"query":"Acme"}' } }] },
      { role: "tool", tool_call_id: "c1", content: long },
      { role: "assistant", content: "No match. </assistant> trick" },
      { role: "user", content: "Try Initech" },
    ]);
    assert.match(prompt, /^Earlier in this conversation:\n<conversation>\n<user>\nWho is Acme\?\n<\/user>/);
    assert.ok(prompt.includes(long));
    assert.match(prompt, /<\\\/assistant> trick/);
    assert.ok(prompt.endsWith("The user's latest message:\nTry Initech"));
    assert.equal(buildPrompt([{ role: "user", content: "Just this" }]), "Just this");
  });
});

type Handler = (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function fakeSdk(script: (options: Record<string, unknown>, tools: Map<string, Handler>) => AsyncGenerator<SDKMessage>, sessions: Record<string, boolean> = {}) {
  const seen: { options?: Record<string, unknown>; prompt?: AsyncIterable<unknown>; tools: Map<string, Handler>; server?: Record<string, unknown> } = { tools: new Map() };
  const sdk = {
    tool: (name: string, _description: string, _schema: unknown, handler: Handler) => {
      seen.tools.set(name, handler);
      return { name };
    },
    createSdkMcpServer: (options: unknown) => ({ type: "sdk", name: "orbit", instance: options }),
    getSessionInfo: async (id: string) => (sessions[id] ? { sessionId: id } : undefined),
    query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
      seen.options = options;
      seen.prompt = prompt;
      seen.server = (options.mcpServers as Record<string, Record<string, unknown>>).orbit;
      return script(options, seen.tools);
    },
  } as unknown as Sdk;
  return { sdk, seen };
}

const job = (overrides: Partial<CompanionJob> = {}): CompanionJob => ({
  id: "job-1",
  conversationId: "00000000-0000-4000-8000-000000000001",
  sessionId: null,
  request: {
    model: "claude-opus-5-5",
    effort: "high",
    webSearch: false,
    system: "Be Orbit.",
    granted: [],
    tools: [
      { name: "search_records", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, write: false },
      { name: "create_task", description: "Create", parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] }, write: true },
    ],
  },
  ...overrides,
});

function fakeApi(input = { messages: [{ id: "m-1", text: "Call Acme", images: [], command: false }], through: 7, fresh: true }) {
  const posts: CompanionPost[] = [];
  const asked: string[] = [];
  const opened: boolean[] = [];
  const api: SessionApi & { posts: CompanionPost[]; asked: string[]; opened: boolean[] } = {
    posts,
    asked,
    opened,
    open: async (found) => {
      opened.push(found);
      return input;
    },
    steps: async (batch) => {
      posts.push(...batch);
      return { seq: batch.at(-1)?.seq };
    },
    permission: async (permission) => {
      asked.push(`${permission.toolName}:${permission.orbit}`);
      return { decision: null };
    },
    wait: async () => ({ decision: { behavior: "allow" } }),
    tool: async (call) => ({ content: `ran ${call.name} for ${call.id}`, isError: false }),
  };
  return api;
}

const frame = (value: Record<string, unknown>) => ({ parent_tool_use_id: null, session_id: "s", uuid: "u", ...value }) as unknown as SDKMessage;

async function drain(prompt: AsyncIterable<unknown> | undefined, count: number) {
  const out: Record<string, unknown>[] = [];
  const iterator = prompt![Symbol.asyncIterator]();
  for (let index = 0; index < count; index += 1) out.push((await iterator.next()).value as Record<string, unknown>);
  return out;
}

describe("Orbit Agent session runner", () => {
  let folder: string;

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "orbit-agent-chat-"));
  });

  it("runs Claude Code as it is: its own prompt and settings, built-in tools, and Orbit's writes always asking", async () => {
    const { sdk, seen } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Hi", usage: {} });
    }, { "sess-1": true });
    const api = fakeApi();
    await runSession(job({ sessionId: "sess-1", request: { ...job().request, granted: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow" }, { type: "setMode", mode: "acceptEdits" }] } }), {
      sdk,
      api,
      folder,
      env: { PATH: "/usr/bin", HOME: "/Users/mark", ANTHROPIC_API_KEY: "sk-ant-x", CLAUDE_CONFIG_DIR: "/Users/mark/.config/orbit-agent/claude" },
    });
    const options = seen.options!;
    assert.deepEqual(api.opened, [true]);
    assert.equal(options.model, "claude-opus-5-5");
    assert.equal(options.effort, "high");
    assert.deepEqual(options.systemPrompt, { type: "preset", preset: "claude_code", append: "Be Orbit." });
    assert.equal(options.resume, "sess-1");
    assert.equal(options.cwd, folder);
    assert.equal(options.settingSources, undefined);
    assert.equal(options.strictMcpConfig, undefined);
    assert.equal(options.tools, undefined);
    assert.equal(options.maxTurns, undefined);
    assert.equal(options.persistSession, undefined);
    assert.equal(options.permissionMode, "acceptEdits");
    assert.deepEqual(options.allowedTools, ["mcp__orbit__search_records", "Bash(npm test:*)"]);
    assert.deepEqual(options.disallowedTools, ["WebSearch"]);
    assert.equal(typeof options.canUseTool, "function");
    assert.deepEqual(seen.server!.tools, [{ name: "create_task", permission_policy: "always_ask" }]);
    assert.deepEqual(options.env, { PATH: "/usr/bin", HOME: "/Users/mark", CLAUDE_CONFIG_DIR: "/Users/mark/.config/orbit-agent/claude" });
    assert.ok(!("MAX_MCP_OUTPUT_TOKENS" in (options.env as Record<string, string>)));
    assert.deepEqual(cleanEnv({ ANTHROPIC_API_KEY: "x", KEEP: "y" }), { KEEP: "y" });
  });

  it("starts again from nothing when the session can't be found", async () => {
    const { sdk, seen } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi();
    await runSession(job({ sessionId: "sess-gone" }), { sdk, api, folder, env: {} });
    assert.deepEqual(api.opened, [false]);
    assert.equal(seen.options!.resume, undefined);
  });

  it("posts each step in order as it happens, with the session it belongs to", async () => {
    const { sdk } = fakeSdk(async function* (_options, tools) {
      yield frame({ type: "system", subtype: "init", session_id: "sess-new" });
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "Checking." }] } });
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t1", name: "mcp__orbit__search_records", input: { query: "Acme" } }] } });
      const read = await tools.get("search_records")!({ query: "Acme" }, { _meta: { "claudecode/toolUseId": "t1" } });
      yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: read.content }] } });
      yield frame({ type: "assistant", parent_tool_use_id: "t9", message: { id: "sub", content: [{ type: "text", text: "subagent" }] } });
      yield frame({ type: "assistant", message: { id: "m2", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t2", name: "WebSearch", input: { query: "Acme" } }] } });
      yield frame({ type: "user", tool_use_result: { results: [{ title: "Acme", url: "https://acme.test" }] }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "found" }] } });
      yield frame({ type: "assistant", message: { id: "m3", model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Done.", usage: { input_tokens: 3 } });
    });
    const api = fakeApi();
    const ending = await runSession(job({ request: { ...job().request, webSearch: true } }), { sdk, api, folder, env: {} });
    assert.deepEqual(
      api.posts.map((post) => [post.seq, post.kind, "key" in post ? post.key : ""]),
      [
        [1, "session", ""],
        [2, "step", "m1"],
        [3, "step", "m1"],
        [4, "result", "t1"],
        [5, "step", "m2"],
        [6, "result", "t2"],
        [7, "step", "m3"],
      ],
    );
    assert.deepEqual(api.posts[0], { seq: 1, kind: "session", sessionId: "sess-new", through: 7 });
    assert.deepEqual(api.posts[2], { seq: 3, kind: "step", key: "m1", text: "Checking.", calls: [{ id: "t1", name: "mcp__orbit__search_records", input: { query: "Acme" } }] });
    assert.deepEqual(api.posts[3], { seq: 4, kind: "result", key: "t1", name: "mcp__orbit__search_records", content: "ran search_records for t1", isError: false, part: 0, parts: 1 });
    assert.deepEqual(ending, { model: "claude-opus-5-5", usage: { input_tokens: 3 }, sources: [{ url: "https://acme.test", title: "Acme" }], cutOff: false, reply: null });
  });

  it("asks Orbit through canUseTool, waits for the decision and gets Orbit's stored result by tool-use id", async () => {
    let decided: unknown;
    const { sdk } = fakeSdk(async function* (options, tools) {
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t5", name: "mcp__orbit__create_task", input: { title: "Call" } }] } });
      const canUseTool = options.canUseTool as (name: string, input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
      decided = await canUseTool("mcp__orbit__create_task", { title: "Call" }, { signal: new AbortController().signal, toolUseID: "t5", mcpServer: { name: "orbit", source: "sdk" } });
      const result = await tools.get("create_task")!({ title: "Call" }, { _meta: { "claudecode/toolUseId": "t5" } });
      yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: result.content }] } });
      const bash = await canUseTool("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t6", suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }] });
      assert.deepEqual(bash, { behavior: "deny", message: "No.", toolUseID: "t6" });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi();
    const permissions: unknown[] = [];
    api.permission = async (permission) => {
      permissions.push(permission);
      assert.ok(api.posts.some((post) => post.kind === "step" && post.calls.some((call) => call.id === permission.toolUseId)) || permission.toolUseId === "t6", "the step is saved before the card");
      return { decision: null };
    };
    let waits = 0;
    api.wait = async (id) => {
      waits += 1;
      if (id === "t6") return { decision: { behavior: "deny", message: "No." } };
      return waits < 3 ? { decision: null } : { decision: { behavior: "allow" } };
    };
    await runSession(job(), { sdk, api, folder, env: {} });
    assert.deepEqual(decided, { behavior: "allow", updatedInput: { title: "Call" }, toolUseID: "t5" });
    assert.equal((permissions[0] as { orbit: boolean }).orbit, true);
    assert.deepEqual((permissions[1] as { granted: unknown }).granted, [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow" }]);
    assert.ok(api.posts.some((post) => post.kind === "result" && post.content === "ran create_task for t5"));
  });

  it("sends typed commands as commands and everything else as written text, and folds in messages sent while it works", async () => {
    const { sdk, seen } = fakeSdk(async function* () {
      const [first, second] = await drain(seen.prompt, 2);
      assert.equal(first.client_composed, true);
      assert.equal(second.client_composed, undefined);
      assert.equal((second.message as { content: string }).content, "/compact");
      await new Promise((resolve) => setTimeout(resolve, 80));
      const [steer] = await drain(seen.prompt, 1);
      assert.equal(steer.uuid, "steer-1");
      assert.equal(steer.client_composed, true);
      yield frame({ type: "assistant", user_message_uuids: ["steer-1"], message: { id: "m9", model: "claude-opus-5-5", content: [{ type: "text", text: "Noted." }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi({ messages: [{ id: "a", text: "Catch up", images: [], command: false }, { id: "b", text: "/compact", images: [], command: true }], through: 3, fresh: false });
    let fetched = false;
    api.steers = async () => {
      if (fetched) return [];
      fetched = true;
      return [{ id: "steer-1", text: "Only London", images: [], command: false }];
    };
    await runSession(job(), { sdk, api, folder, env: {}, steerEveryMs: 20 });
    assert.deepEqual(
      api.posts.map((post) => [post.kind, "id" in post ? post.id : "key" in post ? post.key : ""]),
      [
        ["steered", "steer-1"],
        ["step", "m9"],
      ],
    );
  });

  it("passes Claude Code's text to onDraft as it streams, starting afresh for each message", async () => {
    const { sdk, seen } = fakeSdk(async function* () {
      const delta = (text: string, parent: string | null = null) => frame({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
      yield frame({ type: "stream_event", event: { type: "message_start", message: {} } });
      yield delta("Look");
      yield delta("ing.");
      yield delta("ignored", "sub");
      yield frame({ type: "stream_event", event: { type: "message_start", message: {} } });
      yield delta("Done");
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "Done" }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const drafts: string[] = [];
    await runSession(job(), { sdk, api: fakeApi(), folder, env: {}, onDraft: (text) => drafts.push(text) });
    assert.equal(seen.options?.includePartialMessages, true);
    assert.deepEqual(drafts, ["Look", "Looking.", "Done"]);
  });

  it("reports Claude Code errors such as usage limits", async () => {
    const { sdk } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 6pm", usage: {} });
    });
    await assert.rejects(runSession(job(), { sdk, api: fakeApi(), folder, env: {} }), /You've hit your limit/);
  });

  it("sends images as images, converting the ones Claude can't read", async () => {
    const png = Buffer.from("png-bytes");
    const fetchImpl: typeof fetch = async () => new Response(png);
    const block = await imageBlock({ fileId: "f1", name: "screen.png", mediaType: "image/png", url: "https://store.test/f1" }, folder, { fetchImpl, convert: null });
    assert.deepEqual(block, { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } });
    const converted = await imageBlock({ fileId: "f2", name: "photo.HEIC", mediaType: "image/heic", url: "https://store.test/f2" }, folder, {
      fetchImpl,
      convert: async (_input, output) => writeFile(output, Buffer.from("jpeg-bytes")),
    });
    assert.deepEqual(converted, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from("jpeg-bytes").toString("base64") } });
    const kept = await imageBlock({ fileId: "f3", name: "photo.heic", mediaType: "image/heic", url: "https://store.test/f3" }, folder, { fetchImpl, convert: null });
    assert.equal(kept.type, "text");
    assert.match((kept as { text: string }).text, /saved at .*f3-photo\.heic\. Open it with the Read tool/);
  });

  it("keeps failed posts and sends them again in order, splitting a result too big for one request", async () => {
    const sent: CompanionPost[][] = [];
    let failures = 2;
    const outbox = createOutbox({
      send: async (posts) => {
        if (failures-- > 0) throw new Error("offline");
        sent.push(posts);
      },
      fatal: () => false,
      onFatal: () => undefined,
      sleep: async () => undefined,
      partChars: 10,
      batchBytes: 200,
    });
    outbox.push({ kind: "step", key: "m1", text: "Hello", calls: [] });
    outbox.push({ kind: "result", key: "t1", name: "Bash", content: "0123456789abcdefghij", isError: false });
    outbox.push({ kind: "step", key: "m2", text: "Bye", calls: [] });
    await outbox.flush();
    const all = sent.flat();
    assert.deepEqual(all.map((post) => post.seq), [1, 2, 3, 4]);
    assert.deepEqual(all.filter((post) => post.kind === "result").map((post) => post.kind === "result" && [post.part, post.parts, post.content]), [
      [0, 2, "0123456789"],
      [1, 2, "abcdefghij"],
    ]);
    assert.ok(sent.length > 1, "posts over the request size go in more than one request");
  });

  it("keeps sessions indefinitely in Orbit Agent's own Claude settings, and turns always allow rules into Claude Code rules", async () => {
    const file = join(folder, "settings.json");
    await writeFile(file, JSON.stringify({ model: "opus" }));
    assert.equal(await keepSessions(file), true);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { model: "opus", cleanupPeriodDays: 36_500 });
    assert.equal(await keepSessions(file), false);
    assert.deepEqual(
      grantedFromSuggestions([
        { type: "addRules", rules: [{ toolName: "Edit" }], behavior: "allow", destination: "session" },
        { type: "setMode", mode: "bypassPermissions", destination: "session" },
        { type: "setMode", mode: "acceptEdits", destination: "session" },
      ]),
      [
        { type: "addRules", rules: [{ toolName: "Edit" }], behavior: "allow" },
        { type: "setMode", mode: "acceptEdits" },
      ],
    );
    assert.deepEqual(permissionRules([{ type: "addRules", rules: [{ toolName: "Edit" }, { toolName: "Bash", ruleContent: "git status" }], behavior: "allow" }]), ["Edit", "Bash(git status)"]);
  });

  it("converts Orbit's tool schemas for the SDK", () => {
    const shape = shapeFor({
      type: "object",
      properties: {
        title: { type: "string" },
        remindMinutes: { type: "integer", enum: [0, 5, 60] },
        dueAt: { type: "string", description: "When it's due, or null to clear it." },
        priority: { type: "string", enum: ["low", "normal", "high"] },
        ids: { type: "array", items: { type: "string" } },
        attendees: { type: "array", items: { type: "object", properties: { email: { type: "string" } }, required: ["email"] } },
      },
      required: ["title"],
    });
    assert.equal(shape.title.safeParse("Call").success, true);
    assert.equal(shape.title.safeParse(undefined).success, false);
    assert.equal(shape.remindMinutes.safeParse(60).success, true);
    assert.equal(shape.remindMinutes.safeParse(7).success, false);
    assert.equal(shape.remindMinutes.safeParse(undefined).success, true);
    assert.equal(shape.remindMinutes.safeParse(null).success, false);
    assert.equal(shape.dueAt.safeParse(null).success, true);
    assert.equal(shape.priority.safeParse("urgent").success, false);
    assert.equal(shape.attendees.safeParse([{ email: "a@b.c" }]).success, true);
    assert.equal(shape.attendees.safeParse([{ name: "x" }]).success, false);
  });

  it("writes a Mac launch file that starts at login and restarts", () => {
    const plist = launchPlist({ npx: "/opt/homebrew/bin/npx", url: "https://orbit.geteclipse.co", path: "/opt/homebrew/bin:/usr/bin", log: "/Users/m/Library/Logs/orbit-agent.log" });
    assert.ok(plist.includes("<string>co.geteclipse.orbit-agent</string>"));
    assert.ok(plist.includes(`<string>--package=${agentPackageUrl("https://orbit.geteclipse.co")}</string>`));
    assert.ok(plist.includes("<key>RunAtLoad</key>\n  <true/>"));
    assert.ok(plist.includes("<key>KeepAlive</key>\n  <true/>"));
    assert.ok(!plist.includes("--pair"));
    assert.ok(launchPath("/opt/homebrew/bin/npx").split(":").includes("/opt/homebrew/bin"));
  });
});
