import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { companionSteers, resumeConversation, sendMessage, stopConversation, sweepWaitingSteers, type AssistantEvent } from "@/lib/assistant/chat";
import { POST as postMessages } from "@/app/api/companion/jobs/[id]/messages/route";
import { POST as postComplete } from "@/app/api/companion/jobs/[id]/complete/route";
import { POST as postFail } from "@/app/api/companion/jobs/[id]/fail/route";
import { POST as postOpen } from "@/app/api/companion/jobs/[id]/open/route";
import { POST as postSteps } from "@/app/api/companion/jobs/[id]/steps/route";
import { authenticateCompanion, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { AGENT_VERSION_HEADER, type CompanionJob, type CompanionPost } from "@/companion/src/protocol";
import { AGENT_VERSION } from "@/companion/src/release";
import { runSession, type Sdk } from "@/companion/src/turn";
import { createUser, resetDatabase } from "./helpers";
import { answerWith, bearer, chatTurn, claimJob, pairMac, runningJob } from "./agent-helpers";

const deadline = () => Date.now() + 120_000;

async function rowsOf(conversationId: string) {
  const result = await getAdminPool().query<{ id: string; role: string; content: string; steering: string | null; turn_context: string | null; tool_call_id: string | null }>(
    "select id, role, content, steering, turn_context, tool_call_id from crm.assistant_messages where conversation_id = $1 order by seq",
    [conversationId],
  );
  return result.rows;
}

async function jobsOf(conversationId: string, status: string) {
  return (await getAdminPool().query<{ id: string }>("select id from crm.ai_companion_jobs where conversation_id = $1 and status = $2", [conversationId, status])).rows;
}

async function steer(actor: UserActor, conversationId: string, message: string, events: AssistantEvent[] = []) {
  await sendMessage(actor, { conversationId, message, model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false, steer: true }, (event) => events.push(event), {
    deadline: deadline(),
    detach: true,
  });
  return events;
}

before(async () => {
  await resetDatabase();
});

after(async () => {
  await getPool().end();
});

describe("steering between turns", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("steering@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Steering turns Mac")).auth;
  });

  async function finished(message: string) {
    return (await chatTurn(owner, auth, { message, model: "claude/claude-sonnet-5-5", reasoning: "low" }, [{ text: "First answer." }])).conversationId;
  }

  it("never picks a message up twice when two runs race for the conversation", async () => {
    const conversationId = await finished("Hello");
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering)
       values ($1, $2, $3, 'user', 'One more thing', 'waiting'), ($1, $2, $3, 'user', 'And another', 'waiting')`,
      [conversationId, owner.workspaceId, owner.userId],
    );
    const runs = await Promise.all(
      [0, 1, 2].map(async () => {
        const seen: AssistantEvent[] = [];
        await resumeConversation(owner, conversationId, (event) => seen.push(event), { deadline: deadline(), detach: true });
        return seen;
      }),
    );
    assert.equal(runs.flat().filter((event) => event.type === "steered").length, 1);
    assert.equal((await jobsOf(conversationId, "queued")).length, 1);
    const { input } = await answerWith(auth, "Both covered.");
    assert.deepEqual(input.messages.filter((message) => !message.composed).map((message) => message.text), ["One more thing", "And another"]);
    const rows = await rowsOf(conversationId);
    assert.deepEqual(rows.map((row) => row.content), ["Hello", "First answer.", "One more thing", "And another", "Both covered."]);
    assert.ok(rows.every((row) => row.steering === null));
  });

  it("answers messages that arrive after the turn ends from the request that saved them", async () => {
    const conversationId = await finished("Hello again");
    const late = await steer(owner, conversationId, "Thanks, and the totals?");
    assert.ok(late.some((event) => event.type === "steered"));
    assert.equal((await jobsOf(conversationId, "queued")).length, 1);
    const { input } = await answerWith(auth, "Second answer.");
    assert.equal(input.messages.at(-1)!.text, "Thanks, and the totals?");
    assert.equal((await rowsOf(conversationId)).at(-1)!.content, "Second answer.");
  });

  it("stops everything on Stop and keeps the unanswered message as an ordinary one", async () => {
    const turn = sendMessage(owner, { message: "Search everything", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: deadline() });
    const work = await claimJob(auth);
    await work.open(false);
    const conversationId = work.job.conversationId;
    await steer(owner, conversationId, "Never mind the rest");
    assert.equal((await rowsOf(conversationId)).at(-1)!.steering, "waiting");
    await stopConversation(owner, conversationId);
    await turn;
    const rows = await rowsOf(conversationId);
    assert.ok(rows.every((row) => row.steering === null));
    assert.ok(rows.some((row) => row.content === "Never mind the rest"));
    assert.deepEqual(await jobsOf(conversationId, "queued"), []);
    assert.deepEqual(await jobsOf(conversationId, "running"), []);
  });

  it("refuses to steer someone else's conversation", async () => {
    const stranger = await createUser("steering-stranger@orbit.test", "Someone Else");
    const conversationId = await finished("Private");
    await assert.rejects(steer(stranger, conversationId, "Let me in"), /Conversation not found/);
  });
});

describe("steering Orbit Agent", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("steering-mac@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Steering Mac")).auth;
  });

  it("hands mid-turn messages to the agent and places them where the agent read them", async () => {
    const events: AssistantEvent[] = [];
    let conversationId = "";
    const turn = sendMessage(owner, { message: "Find the Acme offices", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, (event) => {
      events.push(event);
      if (event.type === "conversation") conversationId = event.conversation.id;
    }, { deadline: deadline() });
    const work = await claimJob(auth);
    const input = await work.open(false);
    await work.post({ kind: "session", sessionId: "sess-steer", through: input.through });
    await work.post({ kind: "step", key: "m1", text: "Looking.", calls: [{ id: "toolu_a", name: "mcp__orbit__search_records", input: { query: "Acme" } }] });
    await work.post({ kind: "result", key: "toolu_a", name: "mcp__orbit__search_records", content: '{"companies":[]}' });
    const saved = await steer(owner, conversationId, "Only the London ones");
    const steerId = (saved.find((event) => event.type === "user") as Extract<AssistantEvent, { type: "user" }>).message.id;
    const fetched = await companionSteers(auth, work.job.id);
    assert.deepEqual(fetched.map((entry) => entry.id), [steerId]);
    assert.match(fetched[0].text, /^Only the London ones/);
    assert.deepEqual(fetched[0].images, []);
    assert.deepEqual((await companionSteers(auth, work.job.id)).map((entry) => entry.id), [steerId]);
    await work.post({ kind: "steered", id: steerId }, { kind: "step", key: "m2", text: "Two London offices." });
    assert.deepEqual(await companionSteers(auth, work.job.id), []);
    await work.complete();
    await turn;
    const rows = await rowsOf(conversationId);
    assert.deepEqual(
      rows.map((row) => [row.role, row.content, row.steering]),
      [
        ["user", "Find the Acme offices", null],
        ["assistant", "Looking.", null],
        ["tool", '{"companies":[]}', null],
        ["user", "Only the London ones", "folded"],
        ["assistant", "Two London offices.", null],
      ],
    );
    const jobs = await getAdminPool().query("select count(*)::int as count from crm.ai_companion_jobs where conversation_id = $1", [conversationId]);
    assert.equal(jobs.rows[0].count, 1);
    const order = events.filter((event) => event.type === "message" || event.type === "steered").map((event) => (event.type === "steered" ? `steered` : event.message.content));
    assert.deepEqual(order.slice(-3), ["Looking.", "steered", "Two London offices."]);
  });

  it("answers in a follow-on job when Claude Code never reads the message", async () => {
    let conversationId = "";
    const turn = sendMessage(owner, { message: "List the offices", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, (event) => {
      if (event.type === "conversation") conversationId = event.conversation.id;
    }, { deadline: deadline() });
    const work = await claimJob(auth);
    const input = await work.open(false);
    await work.post({ kind: "session", sessionId: "sess-follow", through: input.through }, { kind: "step", key: "f1", text: "All five offices." });
    await steer(owner, conversationId, "Only London, please");
    await work.complete();
    const followUp = await claimJob(auth);
    assert.equal(followUp.job.sessionId, "sess-follow");
    const next = await followUp.open(true);
    assert.deepEqual(next.messages.map((message) => [message.text.split("\n")[0], message.composed, message.query]), [
      ["<orbit_context>", true, false],
      ["Only London, please", false, undefined],
    ]);
    await followUp.post({ kind: "step", key: "f2", text: "Two in London." });
    await followUp.complete();
    await turn;
    const rows = await rowsOf(conversationId);
    assert.deepEqual(rows.map((row) => row.content), ["List the offices", "All five offices.", "Only London, please", "Two in London."]);
  });
});

describe("steering safeguards", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    owner = await createUser("steering-guards@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(owner, "Guard Mac")).auth;
  });

  async function finished(message: string) {
    return (await chatTurn(owner, auth, { message, model: "claude/claude-sonnet-5-5", reasoning: "low" }, [{ text: "First." }])).conversationId;
  }

  it("catches a new session up with each tool result next to its call, whatever order the rows were saved in", async () => {
    const conversationId = await finished("Search");
    const admin = getAdminPool();
    const insert = (role: string, content: string, extra: { tool_calls?: unknown; tool_call_id?: string } = {}) =>
      admin.query("insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_calls, tool_call_id) values ($1, $2, $3, $4, $5, $6::jsonb, $7)", [
        conversationId,
        owner.workspaceId,
        owner.userId,
        role,
        content,
        extra.tool_calls ? JSON.stringify(extra.tool_calls) : null,
        extra.tool_call_id ?? null,
      ]);
    const call = (id: string, name: string) => ({ id, type: "function", function: { name, arguments: "{}" } });
    await insert("assistant", "", { tool_calls: [call("c1", "search_records"), call("c2", "list_tasks")] });
    await insert("tool", "two", { tool_call_id: "c2" });
    await insert("user", "Stop that");
    await insert("tool", "one", { tool_call_id: "c1" });
    await insert("user", "And now?");
    const work = await runningJob(auth, conversationId);
    const input = await work.open(false);
    const text = input.messages.at(-1)!.text;
    const order = ['<tool_call id="c1"', '<tool_call id="c2"', '<tool_result id="c1" name="search_records">\none', '<tool_result id="c2" name="list_tasks">\ntwo', "<user>\nStop that"].map((marker) => text.indexOf(marker));
    assert.ok(order.every((at) => at >= 0), text);
    assert.deepEqual([...order].sort((a, b) => a - b), order, text);
    assert.match(text, /The user's latest message:\nAnd now\?/);
    await admin.query("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where id = $1", [work.job.id]);
  });

  it("saves a message sent after Stop as an ordinary one and doesn't answer it", async () => {
    const conversationId = await finished("Start something");
    await stopConversation(owner, conversationId);
    const events = await steer(owner, conversationId, "And another thing");
    const user = events.find((event) => event.type === "user") as Extract<AssistantEvent, { type: "user" }>;
    assert.equal(user.message.waiting, undefined);
    assert.equal((await rowsOf(conversationId)).at(-1)!.steering, null);
    assert.deepEqual(await jobsOf(conversationId, "queued"), []);
  });

  it("leaves messages waiting while an Orbit Agent job is queued or running", async () => {
    const conversationId = await finished("Hello Mac");
    const job = await getAdminPool().query<{ id: string }>(
      `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, status) values ($1, $2, $3, '{}'::jsonb, 'running') returning id`,
      [owner.workspaceId, owner.userId, conversationId],
    );
    await steer(owner, conversationId, "Only London");
    await resumeConversation(owner, conversationId, () => undefined, { deadline: deadline(), detach: true });
    assert.deepEqual(await jobsOf(conversationId, "queued"), []);
    const status = await getAdminPool().query("select status from crm.ai_companion_jobs where id = $1", [job.rows[0].id]);
    assert.equal(status.rows[0].status, "running");
    assert.equal((await rowsOf(conversationId)).at(-1)!.steering, "waiting");
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled' where id = $1", [job.rows[0].id]);
    await getAdminPool().query("update crm.assistant_messages set steering = null where conversation_id = $1", [conversationId]);
  });

  it("takes over an expired lease to answer a message", async () => {
    const conversationId = await finished("Hello lease");
    await getAdminPool().query("update crm.assistant_conversations set turn_runner = gen_random_uuid(), turn_until = now() - interval '1 minute' where id = $1", [conversationId]);
    await steer(owner, conversationId, "Still there?");
    assert.equal((await jobsOf(conversationId, "queued")).length, 1);
    await answerWith(auth, "Answered.");
    assert.equal((await rowsOf(conversationId)).at(-1)!.content, "Answered.");
  });

  it("never picks a message up for a run that doesn't hold the lease, and answers it once the lease is free", async () => {
    const conversationId = await finished("Hello lease holder");
    await getAdminPool().query("update crm.assistant_conversations set turn_runner = gen_random_uuid(), turn_until = now() + interval '5 minutes' where id = $1", [conversationId]);
    await steer(owner, conversationId, "Only the London ones");
    await resumeConversation(owner, conversationId, () => undefined, { deadline: deadline(), detach: true });
    assert.equal((await rowsOf(conversationId)).find((row) => row.content === "Only the London ones")!.steering, "waiting");
    assert.deepEqual(await jobsOf(conversationId, "queued"), []);
    await getAdminPool().query("update crm.assistant_conversations set turn_until = now() - interval '1 minute' where id = $1", [conversationId]);
    await resumeConversation(owner, conversationId, () => undefined, { deadline: deadline(), detach: true });
    assert.equal((await jobsOf(conversationId, "queued")).length, 1);
    const { input } = await answerWith(auth, "Two in London.");
    assert.deepEqual(input.messages.filter((message) => !message.composed).map((message) => message.text), ["Only the London ones"]);
    assert.equal((await rowsOf(conversationId)).find((row) => row.content === "Only the London ones")!.steering, null);
  });

  it("leaves a message for the dock to resume when the turn is nearly out of time", async () => {
    const turn = sendMessage(owner, { message: "Quick one", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: Date.now() + 45_000 });
    const work = await claimJob(auth);
    const opened = await work.open(false);
    await work.post({ kind: "session", sessionId: `sess-${work.job.conversationId}`, through: opened.through }, { kind: "step", key: "quick", text: "Quick answer." });
    await steer(owner, work.job.conversationId, "Only London");
    await work.complete();
    await turn;
    assert.equal((await rowsOf(work.job.conversationId)).find((row) => row.content === "Only London")!.steering, "waiting");
    assert.deepEqual(await jobsOf(work.job.conversationId, "queued"), []);
    await resumeConversation(owner, work.job.conversationId, () => undefined, { deadline: deadline(), detach: true });
    const { input } = await answerWith(auth, "Now the London ones.");
    assert.equal(input.messages.at(-1)!.text, "Only London");
    assert.equal((await rowsOf(work.job.conversationId)).at(-1)!.content, "Now the London ones.");
  });

  it("answers messages nothing else is answering from the cron sweep", async () => {
    const conversationId = await finished("Hello sweep");
    await getAdminPool().query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering, created_at)
       values ($1, $2, $3, 'user', 'Left behind', 'waiting', now() - interval '2 minutes')`,
      [conversationId, owner.workspaceId, owner.userId],
    );
    const answered = await sweepWaitingSteers(Date.now() + 200_000);
    assert.ok(answered >= 1);
    assert.equal((await jobsOf(conversationId, "queued")).length, 1);
    await answerWith(auth, "Swept.");
    assert.deepEqual(
      (await rowsOf(conversationId)).slice(-2).map((row) => [row.content, row.steering]),
      [
        ["Left behind", null],
        ["Swept.", null],
      ],
    );
  });

  it("doesn't move the chat up the list when only the lease changes", async () => {
    const conversationId = await finished("Hello order");
    const read = async () => (await getAdminPool().query("select updated_at from crm.assistant_conversations where id = $1", [conversationId])).rows[0].updated_at;
    const before = await read();
    await resumeConversation(owner, conversationId, () => undefined, { deadline: deadline() });
    assert.equal(new Date(await read()).getTime(), new Date(before).getTime());
  });

  it("keeps the page and file notes of each message sent while Orbit works", async () => {
    const file = await getAdminPool().query<{ id: string }>(
      "insert into crm.chat_files (workspace_id, user_id, name, content_type, size) values ($1, $2, 'Offices.pdf', 'application/pdf', 2048) returning id",
      [owner.workspaceId, owner.userId],
    );
    const turn = sendMessage(owner, { message: "Find the offices", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: deadline() });
    const work = await claimJob(auth);
    await work.open(false);
    await sendMessage(
      owner,
      { conversationId: work.job.conversationId, message: "Use this list", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false, steer: true, files: [file.rows[0].id], page: { path: "/tasks" } },
      () => undefined,
      { deadline: deadline() },
    );
    const [steered] = await companionSteers(auth, work.job.id);
    assert.match(steered.text, /^Use this list\n\n\[Orbit note: the user attached this file[\s\S]*Offices\.pdf[\s\S]*<page_context>/);
    await work.complete();
    const followUp = await claimJob(auth);
    await followUp.complete();
    await turn;
  });
});

describe("Orbit Agent steering routes", () => {
  let owner: UserActor;
  let token = "";

  before(async () => {
    owner = await createUser("steering-routes@orbit.test", "Mark Ridgeon");
    token = (await pairMac(owner, "Route Mac")).token;
  });

  const call = (handler: typeof postMessages, jobId: string, body: unknown, key = token) =>
    handler(
      new Request(`https://orbit.test/api/companion/jobs/${jobId}/x`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", [AGENT_VERSION_HEADER]: AGENT_VERSION },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: jobId }) },
    );

  const mac = () => authenticateCompanion(bearer(token));

  it("serves waiting messages to the job's own Mac, places what it read as the steps arrive and answers the rest after /fail", async () => {
    let conversationId = "";
    const turn = sendMessage(owner, { message: "Count the offices", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, (event) => {
      if (event.type === "conversation") conversationId = event.conversation.id;
    }, { deadline: deadline() });
    const job = (await claimJob(await mac())).job;
    const opened = (await (await call(postOpen, job.id, { sessionFound: false })).json()) as { through: number };
    const saved = await steer(owner, conversationId, "Only London");
    const steerId = (saved.find((event) => event.type === "user") as Extract<AssistantEvent, { type: "user" }>).message.id;

    const stranger = await createUser("steering-routes-stranger@orbit.test", "Someone Else");
    const strangerToken = (await pairMac(stranger, "Other Mac")).token;
    assert.equal((await call(postMessages, job.id, {}, strangerToken)).status, 404);

    const served = (await (await call(postMessages, job.id, {})).json()) as { messages: { id: string; text: string }[] };
    assert.deepEqual(served.messages.map((message) => message.id), [steerId]);
    const posted = await call(postSteps, job.id, {
      posts: [
        { seq: 1, kind: "session", sessionId: "sess-route", through: opened.through },
        { seq: 2, kind: "step", key: "m1", text: "Looking.", calls: [] },
        { seq: 3, kind: "steered", id: steerId },
        { seq: 4, kind: "step", key: "m2", text: "Two in London.", calls: [] },
      ],
    });
    assert.deepEqual(await posted.json(), { seq: 4 });
    assert.equal((await call(postComplete, job.id, { model: "claude-sonnet-5-5" })).status, 200);
    await turn;
    assert.deepEqual(
      (await rowsOf(conversationId)).map((row) => [row.content, row.steering]),
      [
        ["Count the offices", null],
        ["Looking.", null],
        ["Only London", "folded"],
        ["Two in London.", null],
      ],
    );

    const second = sendMessage(owner, { conversationId, message: "And Paris?", model: "claude/claude-sonnet-5-5", reasoning: "low", webSearch: false }, () => undefined, { deadline: deadline() });
    const failing = await claimJob(await mac());
    await steer(owner, conversationId, "Skip Paris, do Berlin");
    assert.equal((await call(postFail, failing.job.id, { error: "Claude Code crashed." })).status, 200);
    const followUp = await claimJob(await mac());
    const input = await followUp.open(true);
    assert.ok(input.messages.some((message) => message.text === "Skip Paris, do Berlin" && !message.composed));
    await followUp.post({ kind: "step", key: "b1", text: "Berlin has one." });
    await followUp.complete();
    await second;
  });

  it("gives email jobs no messages from the dock", async () => {
    const conversationId = (
      await getAdminPool().query<{ id: string }>(
        "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search) values ($1, $2, 'Email chat', 'claude/claude-sonnet-5-5', 'low', false) returning id",
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;
    await getAdminPool().query(`insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, steering) values ($1, $2, $3, 'user', 'From the dock', 'waiting')`, [
      conversationId,
      owner.workspaceId,
      owner.userId,
    ]);
    const auth = await mac();
    const job = await getAdminPool().query<{ id: string }>(
      `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, status, companion_id, claimed_at) values ($1, $2, $3, '{}'::jsonb, 'running', $4, now()) returning id`,
      [owner.workspaceId, owner.userId, conversationId, auth.companionId],
    );
    const jobId = job.rows[0].id;
    assert.equal((await companionSteers(auth, jobId)).length, 1);
    await getAdminPool().query(`begin; set local session_replication_role = replica; update crm.ai_companion_jobs set agent_mail_id = gen_random_uuid() where id = '${jobId}'; commit;`);
    assert.deepEqual(await companionSteers(auth, jobId), []);
    await getAdminPool().query("update crm.ai_companion_jobs set status = 'cancelled' where id = $1", [jobId]);
  });
});

describe("Orbit Agent turn endings", () => {
  function sdkWith(frames: (firstId: string) => SDKMessage[]) {
    return {
      tool: () => ({}),
      createSdkMcpServer: () => ({}),
      query: ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
        async function* stream(): AsyncGenerator<SDKMessage> {
          const input = prompt[Symbol.asyncIterator]();
          const first = await input.next();
          await new Promise((resolve) => setTimeout(resolve, 30));
          for (const frame of frames((first.value as SDKUserMessage).uuid ?? "")) yield frame;
        }
        return stream();
      },
    } as unknown as Sdk;
  }

  const job: CompanionJob = {
    id: "job-endings",
    conversationId: "00000000-0000-4000-8000-000000000002",
    sessionId: null,
    request: { model: "claude-sonnet-5-5", effort: "low", webSearch: false, system: "", tools: [], granted: [] },
  };

  async function run(sdk: Sdk, steerId: string) {
    const posts: CompanionPost[] = [];
    const folder = await mkdtemp(join(tmpdir(), "orbit-agent-endings-"));
    const ending = await runSession(job, {
      sdk,
      folder,
      sessionExists: async () => false,
      env: {},
      steerEveryMs: 5,
      api: {
        open: async () => ({ messages: [{ id: "first", text: "Hi", images: [], composed: true }], through: 1, fresh: true }),
        steps: async (batch) => posts.push(...batch),
        permission: async () => ({ decision: null }),
        wait: async () => ({ decision: { behavior: "allow" } }),
        tool: async () => ({ content: "", isError: false }),
        steers: async () => [{ id: steerId, text: "Also this", images: [], composed: true }],
      },
    });
    return { ending, posts };
  }

  it("never counts a message as read when Claude Code doesn't confirm it", async () => {
    const steerId = "8f1c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
    const sdk = sdkWith(
      () =>
        [
          { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } },
          { type: "assistant", parent_tool_use_id: null, uuid: "a1", session_id: "s", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Done." }] } },
          { type: "result", subtype: "success", is_error: false, result: "", usage: {}, uuid: "r", session_id: "s" },
        ] as unknown as SDKMessage[],
    );
    const { posts } = await run(sdk, steerId);
    assert.ok(!posts.some((post) => post.kind === "steered"));
  });

  it("places a message where an assistant frame says it was read, and ends the job from its last turn", async () => {
    const steerId = "9f1c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f";
    const sdk = sdkWith(
      (firstId) =>
        [
          { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } },
          { type: "assistant", parent_tool_use_id: null, uuid: "a1", session_id: "s", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Working." }] } },
          { type: "result", subtype: "success", is_error: false, result: "", usage: {}, uuid: "r1", session_id: "s", user_message_uuids: [firstId], queued_turn_count: 1 },
          { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } },
          { type: "assistant", parent_tool_use_id: null, uuid: "a2", session_id: "s", user_message_uuids: [steerId], message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Also done." }] } },
          { type: "result", subtype: "success", is_error: false, result: "", usage: { output_tokens: 4 }, uuid: "r2", session_id: "s", user_message_uuids: [steerId], queued_turn_count: 0 },
        ] as unknown as SDKMessage[],
    );
    const { posts, ending } = await run(sdk, steerId);
    assert.deepEqual(
      posts.map((post) => (post.kind === "steered" ? `steered ${post.id}` : post.kind === "step" ? post.text : post.kind)),
      ["Working.", `steered ${steerId}`, "Also done."],
    );
    assert.deepEqual(ending.usage, { output_tokens: 4 });
  });
});
