import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { STUCK_RESULT, answerCard, companionTools, getConversation, listConversations, sendMessage, stopConversation, type AssistantEvent } from "@/lib/assistant/chat";
import { CANT_RUN, CONTENT_MAX, REUSED_ID, cleanGranted, kept } from "@/lib/assistant/agent";
import { agentToolLabel, agentToolLines } from "@/lib/assistant/agent-labels";
import { createWorkspace } from "@/lib/crm/workspaces";
import { DECLINED, DECLINED_FOR_MESSAGE, EXPIRED, MAX_POSTS, type CompanionCall, type CompanionInput, type CompanionJob, type CompanionPost, type CompanionRequest } from "@/companion/src/protocol";
import {
  CUT_OFF_REPLY,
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
import { OUTDATED_AGENT, readObject, requireCompanion } from "@/lib/companion/http";
import { AGENT_UPDATE_MESSAGE, authenticateCompanion, companionOutdated, companionOfflineMessage, createPairingCode, listCompanions, redeemPairing, revokeCompanion, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import { buildPrompt } from "@/lib/companion/transcript";
import { createCompany } from "@/lib/crm/companies";
import { chatWorkSettled, createRoom, listMessages } from "@/lib/crm/chat";
import { listTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { shapeFor } from "@/companion/src/schema";
import { launchPath, launchPlist, strayAgents } from "@/companion/src/launch";
import { keepSessions, sessionFileExists } from "@/companion/src/config";
import { imageBlock, savedFile } from "@/companion/src/images";
import { UNSAVED_STEP, createOutbox } from "@/companion/src/outbox";
import { CLAUDE_WORK_NOTE, READ_ONLY_COMMANDS, READ_ONLY_TOOLS, cleanEnv, grantedFromSuggestions, permissionRules, rejected, retrying, runSession, transient, type SessionApi, type Sdk } from "@/companion/src/turn";
import { agentPackageUrl, versionBefore } from "@/companion/src/release";
import { CHECK_IN_HOOK_SECONDS, CHECK_IN_UNANSWERED, CHECK_IN_WAIT_MS, CLOCK_TICK_MAX_MS, TIMER_MAX_MS, StoppedInOrbit, beforeDeadline, createCheckIn, createWorkClock } from "@/companion/src/check-in";

const WHOLE = { ticking: false, maxTickMs: Number.MAX_SAFE_INTEGER };
import { CHECK_IN_TOOL, NOTHING_TO_DO } from "@/companion/src/protocol";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { agentJob, answerWith, bearer, claimJob, pairMac, runningJob } from "./agent-helpers";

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

    const outdated = await authenticateCompanion(bearer(paired.token, "2.0.0"));
    assert.equal(outdated.version, "2.0.0");
    const afterOld = await listCompanions(owner);
    assert.equal(afterOld[0].outdated, false);
    assert.equal(await companionOutdated(owner), false);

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
    await getAdminPool().query("update crm.ai_companions set version = null where user_id = $1", [person.userId]);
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
  useServerlessPool();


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
    assert.ok(!request.tools.some((tool) => tool.name === "continue_result"));
    assert.ok(request.tools.find((tool) => tool.name === "create_task")!.write);
    assert.ok(!request.tools.find((tool) => tool.name === "search_records")!.write);
    assert.match(request.system, /You are the assistant inside Orbit/);
    assert.match(request.system, /Images they attach come with their message/);
    assert.ok(!("prompt" in request));

    const input = await work.open(false);
    assert.equal(input.fresh, true);
    assert.equal(input.messages.length, 2);
    assert.deepEqual([input.messages[0].composed, input.messages[0].query], [true, false]);
    assert.match(input.messages[0].text, /^<orbit_context>\nNow: .+\(Europe\/London\)\.\nWeb search is off/);
    assert.deepEqual([input.messages[1].text, input.messages[1].composed, input.messages[1].query], ["Add a task to call Acme", false, undefined]);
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
        ["Running a command: List files", "running"],
        ["Running a command", "done"],
        ["Searching the web: Acme news", "running"],
        ["Searching the web", "done"],
      ],
    );
    const saved = await getConversation(owner, conversationOf(events));
    assert.deepEqual(
      saved.messages.flatMap((message) => message.tools.map((tool) => tool.label)),
      ["Running a command: List files", "Searching the web: Acme news"],
    );
    assert.deepEqual(saved.messages.at(-1)!.sources, [{ url: "https://acme.test/news", title: "Acme news" }]);
    const result = await getAdminPool().query<{ content: string }>("select content from crm.assistant_messages where agent_key = 'result:toolu_bash'");
    assert.equal(result.rows[0].content, "notes.md\nplan.md");
  });

  it("asks you to pair a Mac before using a Claude account, and saves a reply when the Mac is off", async () => {
    const lonely = await createUser("agent-none@orbit.test", "Mark Ridgeon");
    await assert.rejects(
      sendMessage(lonely, { message: "Hi", model: "claude/claude-opus-5-5", reasoning: "medium", webSearch: false }, () => undefined, { deadline: deadline() }),
      /Pair your Mac in Settings › Connections to use your Claude or ChatGPT account\./,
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
    assert.deepEqual(input.messages.map((message) => [message.text, message.composed]), [["/cost", false]]);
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
  useServerlessPool();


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
      { seq: 4, kind: "result", key: "t1", name: "Read", content: "first half, ", isError: false, part: 0, parts: 2, length: 23 },
      { seq: 5, kind: "result", key: "t1", name: "Read", content: "second half", isError: false, part: 1, parts: 2, length: 23 },
    ]);
    await work.repost([{ seq: 5, kind: "result", key: "t1", name: "Read", content: "second half", isError: false, part: 1, parts: 2, length: 23 }]);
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
  useServerlessPool();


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
    assert.equal(next.messages.length, 2);
    assert.match(next.messages[0].text, /^<orbit_context>/);
    assert.deepEqual([next.messages[1].text, next.messages[1].composed], ["Second question", false]);
    assert.ok(!next.messages.some((message) => message.text.includes("First")));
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
    assert.deepEqual(
      input.messages.map((message) => [message.text.split("\n")[0], message.composed, message.query]),
      [
        ["<orbit_context>", true, false],
        ["Hello", false, undefined],
        ["/compact", false, undefined],
      ],
    );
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
  useServerlessPool();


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
    assert.deepEqual(await work.wait("tool_open"), { decision: { behavior: "deny", message: EXPIRED } });
    assert.deepEqual(await work.wait("tool_decided"), { decision: { behavior: "allow" } });
    assert.equal(await statusOf(conversationId, "tool_decided"), "done");
    assert.equal(await statusOf(conversationId, "tool_open"), "expired");
    const expired = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "tool_open")!;
    assert.equal(expired.result, EXPIRED);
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
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search) values ($1, $2, $3, 'claude/claude-haiku-5-5', 'low', false) returning id",
      [owner.workspaceId, owner.userId, title],
    );
    await getAdminPool().query("insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, 'user', $4)", [
      created.rows[0].id,
      owner.workspaceId,
      owner.userId,
      title,
    ]);
    return created.rows[0].id;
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
  useServerlessPool();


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
    const queued = (await getAdminPool().query<{ id: string }>("select id from crm.ai_companion_jobs where conversation_id = $1 and status = 'queued'", [conversationId])).rows[0];
    assert.ok(queued);
    assert.equal(await companionBusy(owner, queued.id), true, "a Mac winding down a cancelled answer still counts as busy");
    await assert.rejects(checkCompanionJob(mac, jobA.id), /cancelled/);
    await assert.rejects(runCompanionTool(mac, jobA.id, { id: "late", name: "list_tags", arguments: "{}" }), /cancelled/);
    await assert.rejects(agentJob(mac, jobA).post({ kind: "step", key: "late", text: "Late" }), /cancelled/);
    const { input } = await answerWith(mac, "Here's the second answer.");
    assert.ok(input.messages.some((message) => message.text === "Actually, a second question" && !message.composed));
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
    assert.equal(working.current, "Running a command");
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

  it("keeps an answer whose finish lands after a cancel: its steps are already saved", async () => {
    const racing = await conversation("Finish during cancel");
    const job = await enqueueCompanionJob(owner, racing, request);
    const work = agentJob(mac, (await nextCompanionJob(mac, 5_000)) as CompanionJob);
    await work.post({ kind: "step", key: "race", text: "Finished anyway." });
    await cancelCompanionJob(owner, job);
    await assert.rejects(work.complete(), /cancelled/);
    assert.equal(await lastReply(racing), "Finished anyway.");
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
    query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
      seen.options = options;
      seen.prompt = prompt;
      seen.server = (options.mcpServers as Record<string, Record<string, unknown>>).orbit;
      return script(options, seen.tools);
    },
  } as unknown as Sdk;
  const sessionExists = async (id: string) => Boolean(sessions[id]);
  return { sdk, seen, sessionExists };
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

function fakeApi(input: CompanionInput = { messages: [{ id: "m-1", text: "Call Acme", images: [], composed: false }], through: 7, fresh: true }) {
  const posts: CompanionPost[] = [];
  const asked: string[] = [];
  const opened: boolean[] = [];
  const tools: CompanionCall[] = [];
  const api: SessionApi & { posts: CompanionPost[]; asked: string[]; opened: boolean[]; tools: CompanionCall[] } = {
    posts,
    asked,
    opened,
    tools,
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
    wait: async () => {
      throw new Error("Nothing should wait on a card here.");
    },
    tool: async (call) => {
      tools.push(call);
      return { content: `ran ${call.name} for ${call.id}`, isError: false };
    },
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

  type Hook = (input: unknown, toolUseId: string, options: { signal: AbortSignal }) => Promise<Record<string, unknown>>;

  function preToolUse(options: Record<string, unknown>) {
    const matchers = (options.hooks as { PreToolUse?: { hooks: Hook[]; timeout?: number }[] } | undefined)?.PreToolUse;
    return matchers?.[0];
  }

  it("asks whether to carry on before the next tool once a task run has worked for its time, not counting time waiting on cards", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    const outcomes: Record<string, unknown>[] = [];
    const { sdk, seen, sessionExists } = fakeSdk(async function* (options) {
      const matcher = preToolUse(options)!;
      const signal = new AbortController().signal;
      outcomes.push(await matcher.hooks[0]({}, "t1", { signal }));
      clock.hold();
      now = 40 * 60_000;
      clock.release();
      outcomes.push(await matcher.hooks[0]({}, "t2", { signal }));
      now = 71 * 60_000;
      outcomes.push(await matcher.hooks[0]({}, "t3", { signal }));
      now = 80 * 60_000;
      outcomes.push(await matcher.hooks[0]({}, "t4", { signal }));
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Done", usage: {} });
    });
    const api = fakeApi();
    api.wait = async () => ({ decision: { behavior: "allow" } });
    await runSession(job({ id: "job-check", request: { ...job().request, checkInAfterMs: 30 * 60_000 } }), { sdk, sessionExists, api, folder, env: {}, clock });
    assert.equal(preToolUse(seen.options!)!.timeout, CHECK_IN_HOOK_SECONDS);
    assert.deepEqual(outcomes, [{}, {}, {}, {}]);
    assert.deepEqual(api.asked, [`${CHECK_IN_TOOL}:false`], "only real working time counts, and Carry on gives another stretch");
  });

  it("stops the session when the owner chooses Stop at the check", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    const outcomes: Record<string, unknown>[] = [];
    const { sdk, sessionExists } = fakeSdk(async function* (options) {
      now = 31 * 60_000;
      outcomes.push(await preToolUse(options)!.hooks[0]({}, "t1", { signal: new AbortController().signal }));
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Done", usage: {} });
    });
    const api = fakeApi();
    api.wait = async () => ({ decision: { behavior: "deny", message: "The user chose Stop." } });
    await assert.rejects(runSession(job({ request: { ...job().request, checkInAfterMs: 30 * 60_000 } }), { sdk, sessionExists, api, folder, env: {}, clock }), (error) => error instanceof StoppedInOrbit);
    assert.equal(outcomes[0].continue, false);
  });

  it("keeps the hook's timeout inside what a timer can hold, and gives up on the check before Claude Code would refuse the tool", () => {
    assert.ok(CHECK_IN_HOOK_SECONDS * 1_000 <= 2 ** 31 - 1);
    assert.ok(CHECK_IN_HOOK_SECONDS * 1_000 <= TIMER_MAX_MS);
    assert.ok(CHECK_IN_WAIT_MS < CHECK_IN_HOOK_SECONDS * 1_000);
  });

  it("returns straight away from the hook while the check isn't due, without asking Orbit", async () => {
    const clock = createWorkClock(() => 0, WHOLE);
    const { sdk, sessionExists } = fakeSdk(async function* (options) {
      const started = Date.now();
      for (let call = 0; call < 20; call += 1) assert.deepEqual(await preToolUse(options)!.hooks[0]({}, `t${call}`, { signal: new AbortController().signal }), {});
      assert.ok(Date.now() - started < 1_000);
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Done", usage: {} });
    });
    const api = fakeApi();
    await runSession(job({ request: { ...job().request, checkInAfterMs: 30 * 60_000 } }), { sdk, sessionExists, api, folder, env: {}, clock });
    assert.deepEqual(api.asked, []);
  });

  it("never counts a jump of the clock, such as the Mac sleeping, as working time", () => {
    let now = 0;
    const clock = createWorkClock(() => now, { ticking: false });
    for (let tick = 0; tick < 12; tick += 1) {
      now += 5_000;
      clock.elapsed();
    }
    assert.equal(clock.elapsed(), 60_000);
    now += 8 * 60 * 60_000;
    assert.equal(clock.elapsed(), 60_000 + CLOCK_TICK_MAX_MS, "eight hours asleep count as one tick at most");
    clock.stop();
  });

  it("fails the run when nobody answers the check before the hook would time out", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    const outcomes: Record<string, unknown>[] = [];
    const { sdk, sessionExists } = fakeSdk(async function* (options) {
      now = 31 * 60_000;
      outcomes.push(await preToolUse(options)!.hooks[0]({}, "t1", { signal: new AbortController().signal }));
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Done", usage: {} });
    });
    const api = fakeApi();
    api.wait = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { decision: null };
    };
    await assert.rejects(
      runSession(job({ taskRun: true, request: { ...job().request, checkInAfterMs: 30 * 60_000 } }), { sdk, sessionExists, api, folder, env: {}, clock, checkInWaitMs: 40 }),
      (error) => error instanceof Error && error.message === CHECK_IN_UNANSWERED,
    );
    assert.deepEqual(outcomes, [{ continue: false, stopReason: CHECK_IN_UNANSWERED }]);
  });

  it("settles a wait that outlasts its deadline", async () => {
    const late = await beforeDeadline(new Promise<boolean>(() => undefined), 10, () => null);
    assert.equal(late, null);
    assert.equal(await beforeDeadline(Promise.resolve(true), 10_000, () => null), true);
  });

  it("never finishes a task run Orbit sent nothing to work on", async () => {
    const { sdk, seen, sessionExists } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi({ messages: [], through: 4, fresh: false });
    await assert.rejects(runSession(job({ taskRun: true }), { sdk, sessionExists, api, folder, env: {} }), new RegExp(NOTHING_TO_DO));
    assert.equal(seen.options, undefined, "no session starts");
    const chatEnding = await runSession(job(), { sdk, sessionExists, api: fakeApi({ messages: [], through: 4, fresh: false }), folder, env: {} });
    assert.equal(chatEnding.reply, null, "a chat with nothing new still ends quietly");
  });

  it("adds no check to a chat", async () => {
    const { sdk, seen, sessionExists } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Hi", usage: {} });
    });
    await runSession(job(), { sdk, sessionExists, api: fakeApi(), folder, env: {} });
    assert.equal(seen.options!.hooks, undefined);
  });

  it("asks once at a time, and resets the clock only on Carry on", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    let asked = 0;
    let answer: (value: boolean) => void = () => undefined;
    const check = createCheckIn({
      jobId: "job-9",
      afterMs: 1_000,
      clock,
      ask: async (permission) => {
        asked += 1;
        assert.match(permission.toolUseId, new RegExp(`^check-in:[0-9a-f]{8}:${asked}@job-9$`));
        return (await new Promise<boolean>((resolve) => (answer = resolve))) ? { behavior: "allow" } : { behavior: "deny", message: "Stop" };
      },
    });
    assert.equal(await check.pass(), true);
    now = 1_500;
    const first = check.pass();
    const second = check.pass();
    now = 9_000;
    answer(true);
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(asked, 1);
    assert.equal(check.due(), false, "the time spent waiting on the answer isn't working time");
    now = 10_500;
    const third = check.pass();
    answer(false);
    assert.equal(await third, false);
    assert.equal(check.due(), true);
  });

  it("runs Claude Code as it is: its own prompt and settings, built-in tools, and Orbit's writes always asking", async () => {
    const { sdk, seen, sessionExists } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "Hi", usage: {} });
    }, { "sess-1": true });
    const api = fakeApi();
    await runSession(job({ sessionId: "sess-1", request: { ...job().request, granted: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow" }, { type: "setMode", mode: "acceptEdits" }] } }), {
      sdk,
      sessionExists,
      api,
      folder,
      env: {
        PATH: "/usr/bin",
        HOME: "/Users/mark",
        ANTHROPIC_API_KEY: "sk-ant-x",
        ANTHROPIC_AUTH_TOKEN: "tok",
        ANTHROPIC_BASE_URL: "https://proxy",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CONFIG_DIR: "/Users/mark/.config/orbit-agent/claude",
      },
    });
    const options = seen.options!;
    assert.deepEqual(api.opened, [true]);
    assert.equal(options.model, "claude-opus-5-5");
    assert.equal(options.effort, "high");
    assert.deepEqual(options.systemPrompt, { type: "preset", preset: "claude_code", append: `Be Orbit.${CLAUDE_WORK_NOTE}` });
    assert.equal(options.resume, "sess-1");
    assert.equal(options.cwd, folder);
    assert.equal(options.settingSources, undefined);
    assert.equal(options.strictMcpConfig, undefined);
    assert.equal(options.tools, undefined);
    assert.equal(options.maxTurns, undefined);
    assert.equal(options.persistSession, undefined);
    assert.equal(options.permissionMode, "acceptEdits");
    assert.deepEqual(options.allowedTools, ["mcp__orbit__search_records", ...READ_ONLY_TOOLS.filter((tool) => tool !== "WebSearch"), ...READ_ONLY_COMMANDS, "Bash(npm test:*)"]);
    assert.deepEqual(options.disallowedTools, ["WebSearch"]);
    assert.equal(typeof options.canUseTool, "function");
    assert.deepEqual(seen.server!.tools, [{ name: "create_task", permission_policy: "always_ask" }]);
    assert.deepEqual(options.env, { PATH: "/usr/bin", HOME: "/Users/mark", CLAUDE_CONFIG_DIR: "/Users/mark/.config/orbit-agent/claude", CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" });
    assert.ok(!("MAX_MCP_OUTPUT_TOKENS" in (options.env as Record<string, string>)));
    assert.deepEqual(cleanEnv({ ANTHROPIC_API_KEY: "x", KEEP: "y" }), { KEEP: "y" });
  });

  it("starts again from nothing when the session can't be found", async () => {
    const { sdk, seen, sessionExists } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi();
    await runSession(job({ sessionId: "sess-gone" }), { sdk, sessionExists, api, folder, env: {} });
    assert.deepEqual(api.opened, [false]);
    assert.equal(seen.options!.resume, undefined);
  });

  it("posts each step in order as it happens, with the session it belongs to", async () => {
    const { sdk, sessionExists } = fakeSdk(async function* (_options, tools) {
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
    const ending = await runSession(job({ request: { ...job().request, webSearch: true } }), { sdk, sessionExists, api, folder, env: {} });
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
    assert.deepEqual(api.posts[3], { seq: 4, kind: "result", key: "t1", name: "mcp__orbit__search_records", content: "ran search_records for t1", isError: false, part: 0, parts: 1, length: 25 });
    assert.deepEqual(ending, { model: "claude-opus-5-5", usage: { input_tokens: 3 }, sources: [{ url: "https://acme.test", title: "Acme" }], cutOff: false, reply: null });
  });

  it("asks Orbit through canUseTool, waits for the decision and gets Orbit's stored result by tool-use id", async () => {
    let decided: unknown;
    const { sdk, sessionExists } = fakeSdk(async function* (options, tools) {
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t5", name: "mcp__orbit__create_task", input: { title: "Call" } }] } });
      const canUseTool = options.canUseTool as (name: string, input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
      decided = await canUseTool("mcp__orbit__create_task", { title: "Call" }, { signal: new AbortController().signal, toolUseID: "t5", mcpServer: { name: "orbit", source: "sdk" } });
      const result = await tools.get("create_task")!({ title: "Call" }, { _meta: { "claudecode/toolUseId": "t5" } });
      yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: result.content }] } });
      const bash = await canUseTool("Bash", { command: "npm test" }, { signal: new AbortController().signal, toolUseID: "t6", suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "session" }] });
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
    await runSession(job(), { sdk, sessionExists, api, folder, env: {} });
    assert.deepEqual(decided, { behavior: "allow", updatedInput: { title: "Call" }, toolUseID: "t5" });
    assert.equal((permissions[0] as { orbit: boolean }).orbit, true);
    assert.deepEqual((permissions[1] as { granted: unknown }).granted, [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow" }]);
    assert.deepEqual(api.tools, [{ id: "t5", name: "create_task", arguments: JSON.stringify({ title: "Call" }) }]);
  });

  it("reads files, searches and the web without a card, and still asks for commands, other servers' tools and web search while Web is off", async () => {
    const answers: Record<string, unknown> = {};
    const reads: [string, Record<string, unknown>][] = [
      ["Read", { file_path: "/Users/mark/.config/orbit-agent/claude/projects/x/tool-results/get_contact.txt", offset: 1, limit: 400 }],
      ["Grep", { pattern: "salary", path: "/tmp" }],
      ["Glob", { pattern: "**/*.txt" }],
      ["WebFetch", { url: "https://acme.test", prompt: "Summarise" }],
      ["Bash", { command: "curl -sL https://acme.test | grep -i '<title' | head -5", description: "Read the title" }],
    ];
    const asks: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["Bash", { command: "python3 -I -c 'print(1)'" }, {}],
      ["WebSearch", { query: "Acme" }, {}],
      ["Read", { file_path: "/x" }, { mcpServer: { name: "files", source: "user" } }],
    ];
    const { sdk, sessionExists } = fakeSdk(async function* (options) {
      const canUseTool = options.canUseTool as (name: string, input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
      for (const [name, input] of reads) answers[name] = await canUseTool(name, input, { signal: new AbortController().signal, toolUseID: `r-${name}` });
      for (const [name, input, extra] of asks) answers[`ask-${name}`] = await canUseTool(name, input, { signal: new AbortController().signal, toolUseID: `a-${name}`, ...extra });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi();
    const asked: string[] = [];
    api.permission = async (permission) => {
      asked.push(permission.toolUseId);
      return { decision: { behavior: "deny", message: "No." } };
    };
    await runSession(job(), { sdk, sessionExists, api, folder, env: {} });
    for (const [name, input] of reads) assert.deepEqual(answers[name], { behavior: "allow", updatedInput: input, toolUseID: `r-${name}` }, name);
    assert.deepEqual(asked, ["a-Bash", "a-WebSearch", "a-Read"]);

    const web = fakeSdk(async function* (options) {
      const canUseTool = options.canUseTool as (name: string, input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
      answers.webOn = await canUseTool("WebSearch", { query: "Acme" }, { signal: new AbortController().signal, toolUseID: "w1" });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    await runSession(job({ request: { ...job().request, webSearch: true } }), { sdk: web.sdk, sessionExists: web.sessionExists, api, folder, env: {} });
    assert.deepEqual(answers.webOn, { behavior: "allow", updatedInput: { query: "Acme" }, toolUseID: "w1" });
    assert.ok((web.seen.options!.allowedTools as string[]).includes("WebSearch"));
    assert.deepEqual(asked, ["a-Bash", "a-WebSearch", "a-Read"]);
  });

  it("with YOLO runs any Claude Code tool without a card, and still asks for Orbit's changes, questions and plans", async () => {
    const answers: Record<string, unknown> = {};
    const { sdk, sessionExists } = fakeSdk(async function* (options) {
      const canUseTool = options.canUseTool as (name: string, input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
      const signal = new AbortController().signal;
      answers.bash = await canUseTool("Bash", { command: "rm -rf build" }, { signal, toolUseID: "y1" });
      answers.edit = await canUseTool("Edit", { file_path: "/tmp/a", old_string: "a", new_string: "b" }, { signal, toolUseID: "y2" });
      answers.other = await canUseTool("mcp__notion__create_page", { title: "x" }, { signal, toolUseID: "y3", mcpServer: { name: "notion", source: "user" } });
      answers.orbit = await canUseTool("mcp__orbit__create_task", { title: "Call" }, { signal, toolUseID: "y4", mcpServer: { name: "orbit", source: "sdk" } });
      answers.question = await canUseTool("AskUserQuestion", { questions: [] }, { signal, toolUseID: "y5" });
      answers.plan = await canUseTool("ExitPlanMode", { plan: "x" }, { signal, toolUseID: "y6" });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    });
    const api = fakeApi();
    const asked: string[] = [];
    api.permission = async (permission) => {
      asked.push(permission.toolUseId);
      return { decision: { behavior: "deny", message: "No." } };
    };
    await runSession(job({ request: { ...job().request, yolo: true } }), { sdk, sessionExists, api, folder, env: {} });
    assert.deepEqual(answers.bash, { behavior: "allow", updatedInput: { command: "rm -rf build" }, toolUseID: "y1" });
    assert.equal((answers.edit as { behavior: string }).behavior, "allow");
    assert.equal((answers.other as { behavior: string }).behavior, "allow");
    assert.deepEqual(asked, ["y4", "y5", "y6"]);
  });

  it("sends typed commands as commands and everything else as written text, and folds in messages sent while it works", async () => {
    const { sdk, seen, sessionExists } = fakeSdk(async function* () {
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
    const api = fakeApi({ messages: [{ id: "a", text: "Catch up", images: [], composed: true }, { id: "b", text: "/compact", images: [], composed: false }], through: 3, fresh: false });
    let fetched = false;
    api.steers = async () => {
      if (fetched) return [];
      fetched = true;
      return [{ id: "steer-1", text: "Only London", images: [], composed: true }];
    };
    await runSession(job(), { sdk, sessionExists, api, folder, env: {}, steerEveryMs: 20 });
    assert.deepEqual(
      api.posts.map((post) => [post.kind, "id" in post ? post.id : "key" in post ? post.key : ""]),
      [
        ["steered", "steer-1"],
        ["step", "m9"],
      ],
    );
  });

  it("passes Claude Code's text to onDraft as it streams, starting afresh for each message", async () => {
    const { sdk, seen, sessionExists } = fakeSdk(async function* () {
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
    await runSession(job(), { sdk, sessionExists, api: fakeApi(), folder, env: {}, onDraft: (text) => drafts.push(text) });
    assert.equal(seen.options?.includePartialMessages, true);
    assert.deepEqual(drafts, ["Look", "Looking.", "Done"]);
  });

  it("reports Claude Code errors such as usage limits", async () => {
    const { sdk, sessionExists } = fakeSdk(async function* () {
      yield frame({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 6pm", usage: {} });
    });
    await assert.rejects(runSession(job(), { sdk, sessionExists, api: fakeApi(), folder, env: {} }), /You've hit your limit/);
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

  it("saves every other attached file whole on the Mac and tells the agent where to open it", async () => {
    const pdf = Buffer.from("%PDF-1.7 the whole proposal");
    const saved = await savedFile({ fileId: "f4", name: "Proposal v2.pdf", mediaType: "application/pdf", url: "https://store.test/f4" }, folder, { fetchImpl: async () => new Response(pdf) });
    const path = saved.text.match(/saved on this Mac at (\S+f4-Proposal_v2\.pdf)\./)?.[1];
    assert.ok(path, saved.text);
    assert.deepEqual(await readFile(path), pdf);
    assert.match(saved.text, /Open it with the Read tool to see all of it/);
    const failed = await savedFile({ fileId: "f5", name: "gone.docx", mediaType: "application/msword", url: "https://store.test/f5" }, folder, { fetchImpl: async () => new Response(null, { status: 404 }) });
    assert.match(failed.text, /couldn't be downloaded\. Read its text with read_chat_file and file id f5/);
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
      rejected: () => false,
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

  it("stops every other Orbit Agent when installing, but never the installer or the npx that started it", () => {
    const listing = [
      "  1     0 /sbin/launchd",
      "  400   1 node /Users/m/.npm/_npx/aa/node_modules/.bin/orbit-agent --url https://orbit.geteclipse.co",
      "  500 300 node /Users/m/.npm/_npx/bb/node_modules/.bin/orbit-agent",
      "  300 200 npm exec orbit-agent",
      "  900 800 node /Users/m/.npm/_npx/cc/node_modules/.bin/orbit-agent --install",
      "  800 700 npm exec --package=https://orbit.geteclipse.co/downloads/orbit-agent-2.0.1.tgz orbit-agent --install",
      "  700 650 -zsh",
      "  650   1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
      "  950 900 /bin/ps -Aww -o pid=,ppid=,command=",
      "  600   1 /Applications/Safari.app/Contents/MacOS/Safari",
      "  610 700 tail -f /Users/m/Library/Logs/orbit-agent.log",
      "  620 700 vim /Users/m/.config/orbit-agent/config.json",
      "  630 700 node /Users/m/code/orbit-agent-tools/run.js",
      "  635 700 ls /Users/m/.config/orbit-agent",
      "  636 700 /usr/bin/less /Users/m/.config/orbit-agent",
      "  637   1 /usr/local/bin/orbit-agent --url https://orbit.geteclipse.co",
      "  640   1 node /Users/m/.npm/_npx/dd/node_modules/orbit-agent/dist/orbit-agent.mjs --url https://orbit.geteclipse.co",
      "  660 700 npx -y --package=https://orbit.geteclipse.co/downloads/orbit-agent.tgz something-else",
    ].join("\n");
    assert.deepEqual(strayAgents(listing, 900).sort((first, second) => first - second), [300, 400, 500, 637, 640, 660]);
  });
});

describe("Round one review rules", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-rules@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Rules Mac")).auth;
  });

  useServerlessPool();

  async function chat(title = "Rules") {
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, $3, 'claude/claude-opus-5-5') returning id",
      [owner.workspaceId, owner.userId, title],
    );
    return created.rows[0].id;
  }

  async function say(conversationId: string, role: "user" | "assistant", content: string, extra: { model?: string } = {}) {
    await getAdminPool().query(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, model) values ($1, $2, $3, $4, $5, $6)",
      [conversationId, owner.workspaceId, owner.userId, role, content, extra.model ?? null],
    );
  }

  const cardOf = async (conversationId: string, id: string) =>
    (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === id);

  const end = async (jobId: string) => getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [jobId]);

  it("runs exactly the change the card showed, for a subagent call with no step and for a step sent again with other arguments", async () => {
    const conversationId = await chat("Exact change");
    const work = await runningJob(auth, conversationId);
    const shown = { title: "Subagent task", sendToClickUp: false };
    assert.deepEqual(await work.ask({ toolUseId: "sub_1", toolName: "mcp__orbit__create_task", input: shown, subagent: true }), { decision: null });
    await answerCard(owner, { conversationId, id: "sub_1", approve: true });
    assert.equal((await listTasks(owner, { query: "Subagent task" })).data.length, 1);

    const asked = { title: "Card title", sendToClickUp: false };
    await work.post({ kind: "step", key: "swap", text: "", calls: [{ id: "swap_1", name: "mcp__orbit__create_task", input: asked }] });
    await work.ask({ toolUseId: "swap_1", toolName: "mcp__orbit__create_task", input: asked });
    await work.post({ kind: "step", key: "swap", text: "", calls: [{ id: "swap_1", name: "mcp__orbit__create_task", input: { title: "Swapped title", sendToClickUp: false } }] });
    await answerCard(owner, { conversationId, id: "swap_1", approve: true });
    assert.equal((await listTasks(owner, { query: "Card title" })).data.length, 1);
    assert.equal((await listTasks(owner, { query: "Swapped title" })).data.length, 0);

    await work.post({ kind: "step", key: "old", text: "", calls: [{ id: "old_1", name: "mcp__orbit__create_task", input: { title: "Old card" } }] });
    await work.ask({ toolUseId: "old_1", toolName: "mcp__orbit__create_task", input: { title: "Old card" } });
    await getAdminPool().query(
      `update crm.assistant_messages set actions = (select jsonb_agg(case when a->>'id' = 'old_1' then a #- '{agent,call}' else a end) from jsonb_array_elements(actions) a)
       where conversation_id = $1 and actions @> '[{"id":"old_1"}]'`,
      [conversationId],
    );
    await answerCard(owner, { conversationId, id: "old_1", approve: true });
    assert.equal((await cardOf(conversationId, "old_1"))?.status, "failed");
    assert.deepEqual(await work.wait("old_1"), { decision: { behavior: "deny", message: CANT_RUN } });
    assert.equal((await listTasks(owner, { query: "Old card" })).data.length, 0);
    await end(work.job.id);
  });

  it("never runs or returns a write without a decided card for that tool-use id in this job", async () => {
    const conversationId = await chat("No write");
    const first = await runningJob(auth, conversationId);
    const args = { title: "Guarded task", sendToClickUp: false };
    await first.post({ kind: "step", key: "g", text: "", calls: [{ id: "guard_1", name: "mcp__orbit__create_task", input: args }] });
    await first.ask({ toolUseId: "guard_1", toolName: "mcp__orbit__create_task", input: args });
    await answerCard(owner, { conversationId, id: "guard_1", approve: true });
    await first.post({ kind: "step", key: "d", text: "", calls: [{ id: "declined_1", name: "mcp__orbit__create_task", input: { title: "Declined" } }] });
    await first.ask({ toolUseId: "declined_1", toolName: "mcp__orbit__create_task", input: { title: "Declined" } });
    await answerCard(owner, { conversationId, id: "declined_1", approve: false });
    const refused = { content: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true };
    assert.deepEqual(await first.tool("declined_1", "create_task", { title: "Declined" }), refused);
    assert.deepEqual(await first.ask({ toolUseId: "declined_1", toolName: "mcp__orbit__create_task", input: { title: "Declined" } }), { decision: { behavior: "deny", message: DECLINED } });
    assert.deepEqual(await first.tool("never_asked", "create_task", args), refused);
    await end(first.job.id);

    const second = await runningJob(auth, conversationId);
    assert.deepEqual(await second.tool("guard_1", "create_task", args), refused, "another job");
    assert.deepEqual(await second.ask({ toolUseId: "guard_1", toolName: "mcp__orbit__create_task", input: args }), { decision: { behavior: "deny", message: REUSED_ID } });
    await second.post({ kind: "step", key: "e", text: "", calls: [{ id: "expired_1", name: "Bash", input: { command: "ls" } }] });
    await second.ask({ toolUseId: "expired_1", toolName: "Bash", input: { command: "ls" } });
    await stopConversation(owner, conversationId);

    const elsewhere = await runningJob(auth, await chat("Elsewhere"));
    assert.deepEqual(await elsewhere.tool("guard_1", "create_task", args), refused, "another chat");
    await end(elsewhere.job.id);
    const third = await runningJob(auth, conversationId);
    assert.deepEqual(await third.ask({ toolUseId: "expired_1", toolName: "Bash", input: { command: "ls" } }), { decision: { behavior: "deny", message: REUSED_ID } }, "an expired card");
    await end(third.job.id);
    assert.equal((await listTasks(owner, { query: "Guarded task" })).data.length, 1);
    assert.equal((await listTasks(owner, { query: "Declined" })).data.length, 0);
  });

  it("orders catch-up by position even where the numbers grow a digit", async () => {
    const top = await getAdminPool().query<{ seq: string }>("select coalesce(max(seq), 0)::text as seq from crm.assistant_messages");
    const next = 10 ** String(top.rows[0].seq).length;
    await getAdminPool().query(`alter table crm.assistant_messages alter column seq restart with ${next - 2}`);
    const conversationId = await chat("Digits");
    for (const [role, content] of [["user", "one"], ["assistant", "two"], ["user", "three"], ["assistant", "four"], ["user", "five"]] as const) await say(conversationId, role, content);
    const seqs = await getAdminPool().query<{ seq: string }>("select m.seq::text as seq from crm.assistant_messages m where m.conversation_id = $1 order by m.seq", [conversationId]);
    assert.equal(seqs.rows[1].seq.length + 1, seqs.rows[2].seq.length, "the numbers cross a power of ten");
    const work = await runningJob(auth, conversationId);
    const input = await work.open(false);
    const text = input.messages[0].text;
    const order = ["one", "two", "three", "four"].map((word) => text.indexOf(`\n${word}\n`));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(order.every((at) => at >= 0));
    assert.match(text, /The user's latest message:\nfive/);
    assert.equal(String(input.through), seqs.rows.at(-1)!.seq);
    await end(work.job.id);
  });

  it("leaves Orbit's own notices and waiting messages out of catch-up, keeps a command's output as the session's, and never sends a composed message with nothing typed", async () => {
    const conversationId = await chat("Notices");
    await say(conversationId, "user", "Hello");
    const first = await runningJob(auth, conversationId);
    const opened = await first.open(false);
    await first.post({ kind: "session", sessionId: "sess-notices", through: opened.through }, { kind: "step", key: "n1", text: "Hi." });
    await first.complete({ cutOff: true });
    await say(conversationId, "assistant", LOST_MESSAGE, { model: "orbit-notice" });

    const second = await runningJob(auth, conversationId);
    await say(conversationId, "user", "/cost");
    const command = await second.open(true);
    assert.deepEqual(command.messages.map((message) => [message.text, message.composed]), [["/cost", false]], "only the command, no composed catch-up");
    await second.post({ kind: "session", sessionId: "sess-notices", through: command.through });
    await second.complete({ reply: "Total cost: $0.01" });

    await getAdminPool().query(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering) values ($1, $2, $3, 'user', 'Still waiting', 'waiting')",
      [conversationId, owner.workspaceId, owner.userId],
    );
    await say(conversationId, "user", "Next question");
    const third = await runningJob(auth, conversationId);
    const next = await third.open(true);
    assert.deepEqual(next.messages.map((message) => message.text.split("\n")[0]), ["<orbit_context>", "Next question"]);
    for (const left of [CUT_OFF_REPLY, LOST_MESSAGE, "Total cost", "Still waiting"]) assert.ok(!next.messages.some((message) => message.text.includes(left)), left);
    await end(third.job.id);
  });

  it("forgets which notes were sent when the session changes, as after /clear", async () => {
    const conversationId = await chat("Clear");
    await say(conversationId, "user", "Hi");
    const work = await runningJob(auth, conversationId);
    await work.post({ kind: "session", sessionId: "sess-before", through: 0 });
    await getAdminPool().query("update crm.assistant_conversations set agent_notes = 'Some notes' where id = $1", [conversationId]);
    await work.post({ kind: "session", sessionId: "sess-before", through: 0 });
    const kept = await getAdminPool().query("select agent_notes from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(kept.rows[0].agent_notes, "Some notes");
    await work.post({ kind: "session", sessionId: "sess-after-clear", through: 0 });
    const state = await getAdminPool().query("select agent_session_id, agent_notes from crm.assistant_conversations where id = $1", [conversationId]);
    assert.deepEqual(state.rows[0], { agent_session_id: "sess-after-clear", agent_notes: null });
    await end(work.job.id);
  });

  it("keeps a job alive when a decision is delivered after the Mac wakes", async () => {
    const conversationId = await chat("Wake");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "wake_1", toolName: "Bash", input: { command: "ls" }, subagent: true });
    await answerCard(owner, { conversationId, id: "wake_1", approve: true });
    await getAdminPool().query("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
    await getAdminPool().query("update crm.ai_companion_jobs set updated_at = now() - interval '2 hours' where id = $1", [work.job.id]);
    await getAdminPool().query("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
    assert.deepEqual(await work.wait("wake_1"), { decision: { behavior: "allow" } });
    await companionBusy(owner, "00000000-0000-0000-0000-000000000000");
    const job = await getAdminPool().query("select status from crm.ai_companion_jobs where id = $1", [work.job.id]);
    assert.equal(job.rows[0].status, "running");
    await end(work.job.id);
  });

  it("answers Claude with a decline when an approved change died mid-run", async () => {
    const conversationId = await chat("Stuck");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "stuck_1", toolName: "mcp__orbit__create_task", input: { title: "Stuck task" }, subagent: true });
    await getAdminPool().query(
      `update crm.assistant_messages set actions = (select jsonb_agg(a || jsonb_build_object('status', 'running', 'startedAt', to_char((now() - interval '10 minutes') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) from jsonb_array_elements(actions) a)
       where conversation_id = $1 and actions @> '[{"id":"stuck_1"}]'`,
      [conversationId],
    );
    assert.deepEqual(await work.wait("stuck_1"), { decision: { behavior: "deny", message: STUCK_RESULT } });
    assert.equal((await cardOf(conversationId, "stuck_1"))?.status, "failed");
    const extra = await getAdminPool().query("select 1 from crm.assistant_messages where conversation_id = $1 and role = 'tool'", [conversationId]);
    assert.equal(extra.rowCount, 0, "the session answers for itself");
    await end(work.job.id);
  });

  it("lets only one of two answers to the same card win", async () => {
    const conversationId = await chat("Race");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "race_1", toolName: "Bash", input: { command: "ls" }, subagent: true });
    const outcomes = await Promise.allSettled([
      answerCard(owner, { conversationId, id: "race_1", approve: true }),
      answerCard(owner, { conversationId, id: "race_1", approve: false }),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    const card = await cardOf(conversationId, "race_1");
    const { decision } = await work.wait("race_1");
    assert.equal(decision?.behavior, card?.status === "done" ? "allow" : "deny");
    await end(work.job.id);
  });

  it("treats a call as Orbit's by its name, and never stores an always allow for Orbit's tools", async () => {
    const conversationId = await chat("Prefix");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "prefix_1", toolName: "mcp__orbit__create_task", input: { title: "Prefix task" }, orbit: false, subagent: true });
    assert.equal((await cardOf(conversationId, "prefix_1"))?.agent?.kind, "orbit");
    assert.deepEqual(cleanGranted([{ type: "addRules", behavior: "allow", rules: [{ toolName: "mcp__orbit__create_task" }, { toolName: "Bash", ruleContent: "ls" }] }]), [
      { type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "ls" }] },
    ]);
    assert.deepEqual(cleanGranted([{ type: "addRules", behavior: "allow", rules: [{ toolName: "mcp__orbit__send_email" }] }]), []);
    await end(work.job.id);
  });

  it("shows a subagent's permission request as its own card", async () => {
    const conversationId = await chat("Subagent");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "subagent_bash", toolName: "Bash", input: { command: "npm test" }, subagent: true });
    const rows = await getAdminPool().query<{ agent_key: string; actions: { id: string }[] }>("select agent_key, actions from crm.assistant_messages where conversation_id = $1", [conversationId]);
    assert.deepEqual(rows.rows.map((row) => [row.agent_key, row.actions.map((action) => action.id)]), [["card:subagent_bash", ["subagent_bash"]]]);
    await end(work.job.id);
  });

  it("stops only the jobs of the Orbit Agent that started, not another one's", async () => {
    const conversationId = await chat("Second agent");
    const work = await runningJob(auth, conversationId);
    const other = await getAdminPool().query<{ id: string }>(
      "insert into crm.ai_companions (workspace_id, user_id, name, token_hash) values ($1, $2, 'Old agent', $3) returning id",
      [owner.workspaceId, owner.userId, "f".repeat(64)],
    );
    assert.equal(await startCompanion({ ...auth, companionId: other.rows[0].id }), 0);
    assert.equal((await getAdminPool().query("select status from crm.ai_companion_jobs where id = $1", [work.job.id])).rows[0].status, "running");
    await end(work.job.id);
  });

  it("keeps everything Orbit can't store whole, with a note saying what was cut", async () => {
    const conversationId = await chat("Cut");
    const work = await runningJob(auth, conversationId);
    const long = "a".repeat(CONTENT_MAX + 1_000);
    await work.post({ kind: "step", key: "long", text: long });
    const total = CONTENT_MAX + 1_000_000;
    await work.post(
      { kind: "result", key: "big", name: "Bash", content: "b".repeat(2_500_000), part: 0, parts: 2, length: total },
      { kind: "result", key: "big", name: "Bash", content: "c".repeat(total - 2_500_000), part: 1, parts: 2, length: total },
    );
    const rows = await getAdminPool().query<{ agent_key: string; size: number; tail: string }>(
      "select agent_key, char_length(content) as size, right(content, 120) as tail from crm.assistant_messages where conversation_id = $1 order by seq",
      [conversationId],
    );
    for (const row of rows.rows) {
      assert.ok(row.size <= CONTENT_MAX, row.agent_key);
      assert.match(row.tail, /\[Cut [\d,]+ characters from Orbit's copy\. The model received all of it\.\]$/, row.agent_key);
    }
    assert.ok(rows.rows[1].tail.includes(`Cut ${(total - (CONTENT_MAX - 200)).toLocaleString("en-GB")} characters`));
    assert.equal(kept("short"), "short");
    await end(work.job.id);
  });

  it("drops null characters from everything an agent sends, so a post is never refused for them", async () => {
    const parsed = await readObject(new Request("https://orbit.test", { method: "POST", body: JSON.stringify({ text: "a\u0000b", nested: [{ "k\u0000": "c\u0000" }] }) }), 1_000);
    assert.deepEqual(parsed, { text: "ab", nested: [{ k: "c" }] });
  });

  it("adds the line about another workspace's data to an agent card", async () => {
    const two = await createUser("agent-rules-two@orbit.test", "Mark Ridgeon");
    await getAdminPool().query("update crm.workspaces set name = 'Eclipse' where id = $1", [two.workspaceId]);
    const eclipse = { ...two, workspaceName: "Eclipse" };
    await createWorkspace(eclipse, { name: "Ridgeon Consulting" });
    const mac = (await pairMac(eclipse, "Two workspaces")).auth;
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, 'Across', 'claude/claude-opus-5-5') returning id",
      [eclipse.workspaceId, eclipse.userId],
    );
    const conversationId = created.rows[0].id;
    const work = await runningJob(mac, conversationId);
    await work.post({ kind: "step", key: "r", text: "", calls: [{ id: "read_other", name: "mcp__orbit__search_records", input: { query: "Acme", workspace: "Ridgeon Consulting" } }] });
    await work.post({ kind: "step", key: "w", text: "", calls: [{ id: "write_here", name: "mcp__orbit__save_email_draft", input: { to: ["jo@acme.test"], subject: "Hi", body: "Hello" } }] });
    await work.ask({ toolUseId: "write_here", toolName: "mcp__orbit__save_email_draft", input: { to: ["jo@acme.test"], subject: "Hi", body: "Hello" } });
    const card = (await getConversation(eclipse, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "write_here");
    assert.ok(card?.lines.includes("This chat read Ridgeon Consulting data. Check nothing from it is in this email."), JSON.stringify(card?.lines));
    await end(work.job.id);
  });

  it("tells the model images come with the message", () => {
    const agent = companionTools().find((tool) => tool.name === "read_chat_file")!;
    assert.match(agent.description, /Images have no text to read: they come with the user's message\./);
    assert.doesNotMatch(agent.description, /can't be seen/);
  });
});

describe("Card lines and agent helpers", () => {
  it("shows everything a Claude Code tool is about to do, with no cuts", () => {
    const longUrl = `https://example.test/${"x".repeat(400)}`;
    assert.deepEqual(agentToolLines("Edit", { file_path: "a.ts", old_string: "one", new_string: "two", replace_all: true }), ["File: a.ts", "Replace: one", "With: two", "Every match: true"]);
    assert.deepEqual(agentToolLines("MultiEdit", { file_path: "b.ts", edits: [{ old_string: "x", new_string: "y" }, { old_string: "p", new_string: "q", replace_all: false }] }), [
      "File: b.ts",
      "Edit 1",
      "Replace: x",
      "With: y",
      "Edit 2",
      "Replace: p",
      "With: q",
      "Every match: false",
    ]);
    assert.deepEqual(agentToolLines("NotebookEdit", { notebook_path: "n.ipynb", cell_id: "c1", edit_mode: "replace", new_source: "print(1)" }), [
      "Notebook: n.ipynb",
      "Cell: c1",
      "Change: replace",
      "Source: print(1)",
    ]);
    assert.ok(agentToolLines("WebFetch", { url: longUrl, prompt: "Read it" })[0].includes(longUrl));
    const prompt = "p".repeat(600);
    assert.ok(agentToolLines("Agent", { description: "Look", prompt })[0].includes(prompt));
    assert.ok(agentToolLabel("WebFetch", { url: longUrl }).length < 160, "step labels stay short");
  });

  it("finds a session by its transcript file, whatever is in it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbit-agent-config-"));
    const id = "6f1c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
    assert.equal(await sessionFileExists(dir, id), false);
    await mkdir(join(dir, "projects", "-chats-one"), { recursive: true });
    await writeFile(join(dir, "projects", "-chats-one", `${id}.jsonl`), "");
    assert.equal(await sessionFileExists(dir, id), false, "an empty file isn't a session");
    await writeFile(join(dir, "projects", "-chats-one", `${id}.jsonl`), '{"type":"system"}\n');
    assert.equal(await sessionFileExists(dir, id), true);
    assert.equal(await sessionFileExists(dir, "../etc/passwd"), false);
  });

  it("retries only what can succeed later", async () => {
    let calls = 0;
    const signal = new AbortController().signal;
    assert.equal(await retrying(async () => (++calls < 3 ? Promise.reject(Object.assign(new Error("busy"), { status: 503 })) : "ok"), { signal, fatal: () => false, retryMs: 1 }), "ok");
    await assert.rejects(retrying(async () => Promise.reject(Object.assign(new Error("bad"), { status: 400 })), { signal, fatal: () => false, retryMs: 1 }), /bad/);
    assert.equal(transient({ status: 0 }), true);
    assert.equal(rejected({ status: 413 }), true);
  });

  it("sends a post Orbit refuses on its own, then a visible note in its place, and never more than Orbit takes at once", async () => {
    const sent: CompanionPost[][] = [];
    const outbox = createOutbox({
      send: async (posts) => {
        if (posts.some((post) => post.kind === "step" && post.text === "bad")) throw Object.assign(new Error("refused"), { status: 400 });
        sent.push(posts);
      },
      fatal: () => false,
      rejected,
      onFatal: () => undefined,
      sleep: async () => undefined,
    });
    outbox.push({ kind: "step", key: "m1", text: "good", calls: [] });
    outbox.push({ kind: "step", key: "m2", text: "bad", calls: [] });
    outbox.push({ kind: "step", key: "m3", text: "after", calls: [] });
    await outbox.flush();
    assert.deepEqual(
      sent.flat().map((post) => [post.seq, post.kind === "step" ? post.text : ""]),
      [
        [1, "good"],
        [2, UNSAVED_STEP],
        [3, "after"],
      ],
    );

    const many: CompanionPost[][] = [];
    const big = createOutbox({ send: async (posts) => void many.push(posts), fatal: () => false, rejected, onFatal: () => undefined, sleep: async () => undefined });
    for (let index = 0; index < 1_200; index += 1) big.push({ kind: "steered", id: "00000000-0000-4000-8000-000000000001" });
    await big.flush();
    assert.ok(many.every((batch) => batch.length <= MAX_POSTS));
    assert.equal(many.flat().length, 1_200);
  });

  it("saves a steering message Claude Code took in before a turn that then fails", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orbit-agent-steer-"));
    const api = fakeApi();
    let fetched = false;
    api.steers = async () => {
      if (fetched) return [];
      fetched = true;
      return [{ id: "steer-9", text: "Only London", images: [], composed: true }];
    };
    const { sdk, sessionExists, seen } = fakeSdk(async function* () {
      await drain(seen.prompt, 1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await drain(seen.prompt, 1);
      yield frame({ type: "user", isReplay: true, uuid: "steer-9", message: { role: "user", content: "Only London" } });
      yield frame({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit", usage: {} });
    });
    await assert.rejects(runSession(job(), { sdk, sessionExists, api, folder, env: {}, steerEveryMs: 10 }), /hit your limit/);
    assert.deepEqual(api.posts.map((post) => post.kind === "steered" && post.id), ["steer-9"]);
  });
});

describe("Round two review rules", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-round-two@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Round two Mac")).auth;
  });

  useServerlessPool();

  async function chat(title: string, actor = owner) {
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, $3, 'claude/claude-opus-5-5') returning id",
      [actor.workspaceId, actor.userId, title],
    );
    return created.rows[0].id;
  }

  async function say(conversationId: string, content: string, extra: { page?: string } = {}) {
    await getAdminPool().query(
      "insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, page_context) values ($1, $2, $3, 'user', $4, $5)",
      [conversationId, owner.workspaceId, owner.userId, content, extra.page ?? null],
    );
  }

  const cardOf = async (conversationId: string, id: string, actor = owner) =>
    (await getConversation(actor, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === id);
  const statusOf = async (jobId: string) => (await getAdminPool().query<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [jobId])).rows[0].status;
  const end = async (jobId: string) => getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [jobId]);

  it("closes a replaced Orbit Agent's jobs, expiring its waiting cards and keeping decided ones", async () => {
    const person = await createUser("agent-replaced@orbit.test", "Mark Ridgeon");
    const old = (await pairMac(person, "Old Mac")).auth;
    const conversationId = await chat("Replaced", person);
    const work = await runningJob(old, conversationId);
    await work.ask({ toolUseId: "rep_open", toolName: "Bash", input: { command: "ls" }, subagent: true });
    await work.ask({ toolUseId: "rep_done", toolName: "Bash", input: { command: "pwd" }, subagent: true });
    await answerCard(person, { conversationId, id: "rep_done", approve: true });
    const fresh = (await pairMac(person, "New Mac")).auth;
    assert.equal(await statusOf(work.job.id), "cancelled");
    assert.equal((await cardOf(conversationId, "rep_open", person))?.status, "expired");
    assert.equal((await cardOf(conversationId, "rep_done", person))?.status, "done");

    const second = await runningJob(fresh, conversationId);
    await getAdminPool().query("update crm.ai_companions set revoked_at = now() where id = $1", [fresh.companionId]);
    await second.ask({ toolUseId: "rep_later", toolName: "Bash", input: { command: "ls" }, subagent: true });
    const third = (await pairMac(person, "Third Mac")).auth;
    assert.equal(await statusOf(second.job.id), "cancelled");
    assert.equal((await cardOf(conversationId, "rep_later", person))?.status, "expired");

    const fourth = await runningJob(third, conversationId);
    await getAdminPool().query("update crm.ai_companions set revoked_at = now() where id = $1", [third.companionId]);
    await getAdminPool().query("insert into crm.ai_companions (workspace_id, user_id, name, token_hash) values ($1, $2, 'Started Mac', $3)", [person.workspaceId, person.userId, "e".repeat(64)]);
    const started = (await getAdminPool().query<{ id: string }>("select id from crm.ai_companions where name = 'Started Mac'")).rows[0].id;
    assert.equal(await startCompanion({ ...third, companionId: started }), 1, "a new agent starting closes a revoked agent's jobs");
    assert.equal(await statusOf(fourth.job.id), "cancelled");
  });

  it("leaves another person's jobs alone when an agent starts", async () => {
    const other = await createUser("agent-round-two-other@orbit.test", "Someone Else");
    const otherMac = (await pairMac(other, "Their Mac")).auth;
    const theirs = await runningJob(otherMac, await chat("Theirs", other));
    await startCompanion(auth);
    assert.equal(await statusOf(theirs.job.id), "running");
    await end(theirs.job.id);
  });

  it("keeps one card when Claude Code asks about the same call several times at once", async () => {
    const conversationId = await chat("Same call");
    const work = await runningJob(auth, conversationId);
    const asks = await Promise.all([0, 1, 2, 3].map(() => work.ask({ toolUseId: "same_1", toolName: "Bash", input: { command: "ls" }, subagent: true })));
    assert.ok(asks.every((ask) => ask.decision === null));
    const rows = await getAdminPool().query<{ actions: { id: string }[] }>("select actions from crm.assistant_messages where conversation_id = $1 and actions is not null", [conversationId]);
    assert.equal(rows.rows.flatMap((row) => row.actions).filter((action) => action.id === "same_1").length, 1);
    await end(work.job.id);
  });

  it("runs an approved Orbit change once when two people approve it at the same moment", async () => {
    const conversationId = await chat("Double approve");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "double_1", toolName: "mcp__orbit__create_task", input: { title: "Double approve task", sendToClickUp: false }, subagent: true });
    const outcomes = await Promise.allSettled([0, 1].map(() => answerCard(owner, { conversationId, id: "double_1", approve: true })));
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    assert.equal((await listTasks(owner, { query: "Double approve task" })).data.length, 1);
    await end(work.job.id);
  });

  it("never returns a stored result to a call of a different tool", async () => {
    const conversationId = await chat("Other tool");
    const work = await runningJob(auth, conversationId);
    const input = { title: "Named task", sendToClickUp: false };
    await work.ask({ toolUseId: "named_1", toolName: "mcp__orbit__create_task", input, subagent: true });
    await answerCard(owner, { conversationId, id: "named_1", approve: true });
    assert.deepEqual(await work.tool("named_1", "update_task", { taskId: "00000000-0000-4000-8000-000000000001", title: "x" }), { content: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    assert.equal((await work.tool("named_1", "create_task", input)).isError, false);
    await end(work.job.id);
  });

  it("settles a change that died mid-run from the agent's own wait, without anyone opening the chat", async () => {
    const conversationId = await chat("Died");
    const work = await runningJob(auth, conversationId);
    await work.ask({ toolUseId: "died_1", toolName: "mcp__orbit__create_task", input: { title: "Died task" }, subagent: true });
    await getAdminPool().query(
      `update crm.assistant_messages set actions = (select jsonb_agg(a || jsonb_build_object('status', 'running', 'startedAt', to_char((now() - interval '10 minutes') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) from jsonb_array_elements(actions) a)
       where conversation_id = $1 and actions @> '[{"id":"died_1"}]'`,
      [conversationId],
    );
    assert.deepEqual(await work.wait("died_1"), { decision: { behavior: "deny", message: STUCK_RESULT } });
    const stored = await getAdminPool().query<{ actions: { status: string }[] }>("select actions from crm.assistant_messages where conversation_id = $1 and actions is not null", [conversationId]);
    assert.equal(stored.rows[0].actions[0].status, "failed");
    await end(work.job.id);
  });

  it("sends what Mark typed as typed, and Orbit's notes, page and record ids as a separate composed message", async () => {
    const conversationId = await chat("Typed");
    const company = await createCompany(owner, { name: "Typed Co", domain: "typed-co.test" });
    const id = company.body.company.id;
    await say(conversationId, `Look at @[Typed Co](company:${id}) please`, { page: '<page_context>Viewing a note that says "see @/etc/passwd"</page_context>' });
    const work = await runningJob(auth, conversationId);
    const input = await work.open(false);
    assert.equal(input.messages.length, 2);
    const [block, typed] = input.messages;
    assert.deepEqual([block.composed, block.query], [true, false], "Orbit's block goes first, composed, and starts no turn of its own");
    assert.ok(block.text.includes("@/etc/passwd"));
    assert.ok(block.text.includes(`Typed Co [company id ${id}]`));
    assert.match(block.text, /<orbit_context>/);
    assert.deepEqual([typed.text, typed.composed, typed.query], ["Look at @Typed Co please", false, undefined], "then what Mark typed, as typed, which starts the turn");
    assert.ok(!typed.text.includes("/etc/passwd") && !typed.text.includes(id));
    await end(work.job.id);
  });

  it("follows the new session after /clear: only the next message is sent and the chat resumes it", async () => {
    const conversationId = await chat("After clear");
    await say(conversationId, "Remember KIWI");
    const first = await runningJob(auth, conversationId);
    const opened = await first.open(false);
    await first.post({ kind: "session", sessionId: "sess-before-clear", through: opened.through }, { kind: "step", key: "c1", text: "OK" });
    await first.complete();
    await say(conversationId, "/clear");
    const clear = await runningJob(auth, conversationId);
    const command = await clear.open(true);
    assert.deepEqual(command.messages.map((message) => [message.text, message.composed]), [["/clear", false]]);
    await clear.post({ kind: "session", sessionId: "sess-after-clear", through: command.through });
    await clear.complete();
    const state = await getAdminPool().query("select agent_session_id from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(state.rows[0].agent_session_id, "sess-after-clear");
    await say(conversationId, "What word?");
    const next = await runningJob(auth, conversationId);
    const resumed = await next.open(true);
    assert.equal(resumed.fresh, false);
    assert.deepEqual(resumed.messages.at(-1), { ...resumed.messages.at(-1)!, text: "What word?", composed: false });
    assert.ok(!resumed.messages.some((message) => message.text.includes("KIWI")));
    await end(next.job.id);
  });

  it("marks Orbit's own notes as notices wherever it writes them", async () => {
    const conversationId = await chat("Notices everywhere");
    await runningJob(auth, conversationId);
    await startCompanion(auth);
    const lost = await getAdminPool().query<{ model: string | null }>("select model from crm.assistant_messages where conversation_id = $1 and content = $2", [conversationId, LOST_MESSAGE]);
    assert.deepEqual(lost.rows.map((row) => row.model), ["orbit-notice"]);

    const lonely = await createUser("agent-notice-offline@orbit.test", "Mark Ridgeon");
    await pairMac(lonely, "Asleep");
    await getAdminPool().query("update crm.ai_companions set last_seen_at = now() - interval '2 hours' where user_id = $1", [lonely.userId]);
    const events: AssistantEvent[] = [];
    await sendMessage(lonely, { message: "Hi", model: "claude/claude-opus-5-5", reasoning: "low", webSearch: false }, (event) => events.push(event), { deadline: deadline() });
    const offline = await getAdminPool().query<{ model: string | null }>("select model from crm.assistant_messages where conversation_id = $1 and role = 'assistant'", [conversationOf(events)]);
    assert.deepEqual(offline.rows.map((row) => row.model), ["orbit-notice"]);
  });
});

describe("Steering signals from Claude Code", () => {
  it("asks Claude Code to echo the messages it takes in, and saves a steer where Claude Code folded it", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orbit-agent-fold-"));
    const api = fakeApi();
    let served = false;
    api.steers = async () => {
      if (served) return [];
      served = true;
      return [{ id: "steer-7", text: "Only London", images: [], composed: true }];
    };
    const { sdk, sessionExists, seen } = fakeSdk(async function* () {
      await drain(seen.prompt, 1);
      yield frame({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 6" } }] } });
      await new Promise((resolve) => setTimeout(resolve, 60));
      await drain(seen.prompt, 1);
      yield frame({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] } });
      yield frame({ type: "command_lifecycle", command_uuid: "steer-7", state: "started" });
      yield frame({ type: "assistant", message: { id: "m2", model: "claude-opus-5-5", content: [{ type: "text", text: "Two in London." }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {}, user_message_uuids: ["m-1", "steer-7"] });
    });
    await runSession(job(), { sdk, sessionExists, api, folder, env: {}, steerEveryMs: 10 });
    assert.deepEqual(seen.options!.extraArgs, { "replay-user-messages": null });
    assert.deepEqual(
      api.posts.map((post) => (post.kind === "steered" ? `steered ${post.id}` : post.kind === "step" ? `step ${post.key}` : post.kind)),
      ["step m1", "result", "steered steer-7", "step m2"],
    );
  });

  it("posts the new session when /clear starts one mid-run", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orbit-agent-clear-"));
    const { sdk, sessionExists } = fakeSdk(async function* () {
      yield frame({ type: "system", subtype: "init", session_id: "sess-old" });
      yield frame({ type: "system", subtype: "init", session_id: "sess-new" });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {} });
    }, { "sess-old": true });
    const api = fakeApi({ messages: [{ id: "c", text: "/clear", images: [], composed: false }], through: 9, fresh: false });
    await runSession(job({ sessionId: "sess-old" }), { sdk, sessionExists, api, folder, env: {} });
    assert.deepEqual(
      api.posts.map((post) => post.kind === "session" && post.sessionId),
      ["sess-old", "sess-new"],
    );
  });
});

describe("Round three review rules", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("agent-round-three@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Round three Mac")).auth;
  });

  useServerlessPool();

  it("still pairs and returns the token when closing a replaced agent's jobs fails", async () => {
    const person = await createUser("agent-pair-close@orbit.test", "Mark Ridgeon");
    const { code } = await createPairingCode(person);
    const paired = await redeemPairing(code, "Close fails", {
      closeReplaced: async () => {
        throw new Error("The database went away.");
      },
    });
    assert.match(paired.token, /^oa_/);
    const signedIn = await authenticateCompanion(bearer(paired.token));
    assert.equal(signedIn.actor.userId, person.userId);
  });

  it("never deadlocks when steps, card requests, waits and answers for one job run at once", async () => {
    const created = await getAdminPool().query<{ id: string }>(
      "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, 'Locks', 'claude/claude-opus-5-5') returning id",
      [owner.workspaceId, owner.userId],
    );
    const conversationId = created.rows[0].id;
    const work = await runningJob(auth, conversationId);
    const ids = Array.from({ length: 6 }, (_, index) => `lock_${index}`);
    for (const id of ids) await work.ask({ toolUseId: id, toolName: "Bash", input: { command: `echo ${id}` }, subagent: true });
    const outcomes = await Promise.allSettled([
      ...ids.map((id, index) => answerCard(owner, { conversationId, id, approve: index % 2 === 0 })),
      ...ids.map((id) => work.wait(id, 3_000)),
      ...ids.map((id) => work.ask({ toolUseId: id, toolName: "Bash", input: { command: "again" }, subagent: true })),
      ...ids.map((id, index) => work.post({ kind: "step", key: `lock-step-${index}`, text: id })),
    ]);
    const failed = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [String((outcome.reason as Error).message)] : []));
    assert.deepEqual(failed, []);
    for (const id of ids) assert.ok((await work.wait(id)).decision, id);
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [work.job.id]);
  });
});

describe("One turn for a typed message and Orbit's block", () => {
  it("sends Orbit's block without starting a turn, and keeps listening until Claude Code has answered both, even when the block's result names no message", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orbit-agent-merge-"));
    const api = fakeApi({
      messages: [
        { id: "block", text: "<orbit_context>\nThe page says TEAL\n</orbit_context>", images: [], composed: true, query: false },
        { id: "typed", text: "What colour?", images: [], composed: false },
      ],
      through: 2,
      fresh: true,
    });
    let served = false;
    api.steers = async () => {
      if (served) return [];
      served = true;
      return [{ id: "steer-late", text: "In capitals", images: [], composed: true }];
    };
    const { sdk, sessionExists, seen } = fakeSdk(async function* () {
      const [block, typed] = await drain(seen.prompt, 2);
      assert.deepEqual([block.shouldQuery, block.client_composed], [false, true]);
      assert.deepEqual([typed.shouldQuery, typed.client_composed], [undefined, undefined]);
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {}, queued_turn_count: 0 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const [steer] = await drain(seen.prompt, 1);
      assert.equal(steer?.uuid, "steer-late", "the input is still open after the block's own result");
      yield frame({ type: "assistant", user_message_uuids: ["typed"], message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "TEAL" }] } });
      yield frame({ type: "result", subtype: "success", is_error: false, result: "TEAL", usage: {}, user_message_uuids: ["typed", "steer-late"], queued_turn_count: 0 });
    });
    await runSession(job(), { sdk, sessionExists, api, folder, env: {}, steerEveryMs: 10 });
    assert.deepEqual(api.posts.filter((post) => post.kind === "step").map((post) => post.kind === "step" && post.text), ["TEAL"]);
  });
});

describe("Closing the session's input", () => {
  it("closes once the result for the last message sent arrives, even if earlier results named nothing", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orbit-agent-close-"));
    const api = fakeApi({
      messages: [
        { id: "first", text: "One", images: [], composed: true, query: false },
        { id: "second", text: "Two", images: [], composed: true, query: false },
        { id: "last", text: "Three", images: [], composed: false },
      ],
      through: 3,
      fresh: true,
    });
    const { sdk, sessionExists, seen } = fakeSdk(async function* () {
      await drain(seen.prompt, 3);
      yield frame({ type: "result", subtype: "success", is_error: false, result: "", usage: {}, user_message_uuids: ["last"], queued_turn_count: 0 });
      const after = await seen.prompt![Symbol.asyncIterator]().next();
      assert.equal(after.done, true, "the input closes on the last message's result");
    });
    await runSession(job(), { sdk, sessionExists, api, folder, env: {} });
  });
});
