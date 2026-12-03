import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { CHECK_IN_STOP, CHECK_IN_TOOL, STOPPED_ON_MAC } from "@/companion/src/protocol";
import { answerCard, sourcesOf } from "@/lib/assistant/chat";
import { CHECK_IN_AFTER_MS, CHECK_IN_TITLE, RUN_RESUMED } from "@/lib/assistant/task-run-resume";
import { answerTaskRunCard, handTaskToAgent, stopTaskRun, talkToTaskAgent, taskRunView } from "@/lib/assistant/task-run";
import { inLine, taskRunLabel } from "@/lib/assistant/task-run-labels";
import { modelUnavailable, readTaskRunSettings, removeTaskRunRule, saveAgentYolo, saveTaskRunModel } from "@/lib/assistant/task-run-settings";
import { checkCompanionJob, companionForJob, enqueueCompanionJob, expireStaleJobs, failCompanionJob, nextCompanionJob, startCompanion } from "@/lib/companion/jobs";
import { RULES_FULL } from "@/lib/assistant/task-run-settings";
import { createWorkspace } from "@/lib/crm/workspaces";
import { scopesForRole as rolesScopes } from "@/lib/crm/scopes";
import { listCompanions, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import { CrmError } from "@/lib/crm/errors";
import { scopesForRole } from "@/lib/crm/scopes";
import { taskActivity } from "@/lib/crm/task-activity";
import { createTask } from "@/lib/crm/tasks";
import type { UserActor, WorkspaceRole } from "@/lib/crm/types";
import { getAdminPool, getPool, query } from "@/lib/db/pool";
import { savePushSubscription } from "@/lib/push";
import { createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "./helpers";
import { agentJob, claimJob, pairMac } from "./agent-helpers";

const PROVENANCE = { operation: "test", source: "web" } as const;
const CHAT_REQUEST = { model: "claude-opus-5-5", effort: "medium" as const, webSearch: false, system: "", tools: [] };

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function join(user: UserActor, workspace: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [workspace.workspaceId, user.userId, role]);
  return { ...user, workspaceId: workspace.workspaceId, workspaceName: workspace.workspaceName, role, scopes: scopesForRole(role) };
}

async function task(actor: UserActor, title: string) {
  return (await createTask(actor, { title }, { provenance: PROVENANCE })).body.task;
}

async function jobOf(taskId: string) {
  const rows = await sql<{ id: string; status: string; end_reason: string | null; conversation_id: string; request: Record<string, unknown>; post_seq: number }>(
    `select j.id, j.status, j.end_reason, j.conversation_id, j.request, j.post_seq from crm.ai_companion_jobs j
     join crm.assistant_conversations c on c.id = j.conversation_id
     where c.task_id = $1 order by j.created_at desc limit 1`,
    [taskId],
  );
  assert.ok(rows[0], "the task should have a job");
  return rows[0];
}

async function goSilent(jobId: string) {
  await sql("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
  await sql("update crm.ai_companion_jobs set updated_at = now() - interval '4 minutes' where id = $1", [jobId]);
  await sql("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
}

async function waitedADay(jobId: string) {
  await sql("update crm.ai_companion_jobs set queued_at = now() - interval '25 hours' where id = $1 and status = 'queued'", [jobId]);
}

async function bells(userId: string) {
  return sql<{ title: string; body: string | null }>("select title, body from crm.notifications where user_id = $1 and title like 'Orbit Agent%' order by created_at", [userId]);
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function activity(actor: UserActor, taskId: string) {
  return (await taskActivity(actor, taskId)).filter((item) => !item.text.startsWith("Moved it to")).map((item) => `${item.who} ${item.text.charAt(0).toLowerCase()}${item.text.slice(1)}`);
}

async function placed(taskId: string) {
  return (await sql<{ state: string; placed: string | null }>("select state, placed from crm.task_agent_runs where task_id = $1", [taskId]))[0] ?? null;
}

function refusal(message: string | RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof CrmError, String(error));
    if (typeof message === "string") assert.equal(error.message, message);
    else assert.match(error.message, message);
    return true;
  };
}

async function chat(actor: UserActor, title: string) {
  const rows = await sql<{ id: string }>(
    "insert into crm.assistant_conversations (workspace_id, user_id, title, model) values ($1, $2, $3, 'claude/claude-opus-5-5') returning id",
    [actor.workspaceId, actor.userId, title],
  );
  return rows[0].id;
}

before(async () => {
  await resetDatabase();
});

beforeEach(async () => {
  await sql("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
  await sql("delete from crm.notifications");
});

after(async () => {
  await getPool().end();
});

describe("a task run while the Mac sleeps", () => {
  let mark: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("sleep-mark@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(mark)).auth;
    await savePushSubscription(mark, { endpoint: "https://web.push.apple.com/sleep-mark", keys: { p256dh: "BKey", auth: "auth" } }, "iPhone");
  });

  useServerlessPool();

  async function working(title: string) {
    const created = await task(mark, title);
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    const input = await work.open();
    await work.post({ kind: "session", sessionId: `session-${created.id}`, through: input.through }, { kind: "step", key: `first-${created.id}`, text: "Looking at the task." });
    return { created, work };
  }

  it("puts a silent run back in the queue with the same session, and carries on from where it stopped on the next claim", async () => {
    const { created, work } = await working("Draft the Corvid brief");
    await goSilent(work.job.id);
    const view = await taskRunView(mark, created.id);
    assert.equal(view?.state, "queued");
    assert.equal(view?.macRunning, true);
    const queued = await jobOf(created.id);
    assert.deepEqual([queued.id, queued.status, queued.end_reason, queued.post_seq], [work.job.id, "queued", null, 0]);
    assert.equal((await placed(created.id))?.state, "queued");
    const notices = await sql("select 1 from crm.assistant_messages where conversation_id = $1 and model = 'orbit-notice'", [queued.conversation_id]);
    assert.equal(notices.length, 0, "going back in the queue writes no failure notice");

    const again = await claimJob(auth);
    assert.equal(again.job.id, work.job.id, "the same job carries on");
    assert.equal(again.job.sessionId, `session-${created.id}`, "with the same session");
    const input = await again.open(true);
    const resume = input.messages.map((message) => message.text).join("\n");
    assert.ok(resume.includes(RUN_RESUMED), "it is told to carry on from where it stopped");
    assert.ok(!resume.includes("Work on the task below"), "it isn't sent the request again");
    await again.post({ kind: "step", key: "after-wake", text: "Carrying on." });
    assert.equal((await sql("select 1 from crm.assistant_messages where agent_key = 'msg:after-wake'")).length, 1, "posts from the new session are saved");
    assert.equal((await taskRunView(mark, created.id))?.state, "working");
    await stopTaskRun(mark, created.id);
  });

  it("lets the same Orbit Agent pick a run back up mid-step when its Mac wakes, and delivers a card answered while it slept", async () => {
    const { created, work } = await working("Book the Halcyon review");
    const { decision } = await work.ask({ toolUseId: "sleep-card", toolName: "Bash", input: { command: "npm test" } });
    assert.equal(decision, null);
    await goSilent(work.job.id);
    await expireStaleJobs(mark);
    assert.equal((await taskRunView(mark, created.id))?.state, "needs_you", "a card still waiting keeps the run with the owner");
    await answerTaskRunCard(mark, created.id, "sleep-card", { approve: true });
    await goSilent(work.job.id);
    const asleep = await taskRunView(mark, created.id);
    assert.equal(asleep?.state, "queued", "answering from the phone while the Mac sleeps never shows Mac offline");
    assert.equal((await jobOf(created.id)).status, "queued");

    const woken = agentJob(await companionForJob(auth, work.job.id), work.job);
    assert.equal((await jobOf(created.id)).status, "running", "the Mac's first request takes the run back");
    const waited = await woken.wait("sleep-card");
    assert.equal(waited.decision?.behavior, "allow", "the answer reaches the Mac when it wakes");
    await checkCompanionJob(auth, work.job.id);
    await woken.post({ kind: "step", key: "woke", text: "Tests pass." });
    await woken.complete();
    assert.equal((await taskRunView(mark, created.id))?.state, "done");
  });

  it("tells a fresh session what was answered while the Mac was away", async () => {
    const { created, work } = await working("Pick the venue");
    await work.ask({
      toolUseId: "venue-question",
      toolName: "AskUserQuestion",
      input: { questions: [{ question: "Which venue?", header: "Venue", multiSelect: false, options: [{ label: "Leeds", description: "" }, { label: "York", description: "" }] }] },
    });
    await answerTaskRunCard(mark, created.id, "venue-question", { approve: true, answers: { "Which venue?": "York" } });
    await startCompanion(auth);
    assert.equal((await jobOf(created.id)).status, "queued", "a restarted agent puts the run back in the queue");
    const again = await claimJob(auth);
    const input = await again.open(true);
    const note = input.messages.map((message) => message.text).join("\n");
    assert.match(note, /Venue: answered: Which venue\? York/);
    await stopTaskRun(mark, created.id);
  });

  it("puts a run stopped on the Mac back in the queue instead of failing it, and a late heartbeat from that Mac can't take it back", async () => {
    const { created, work } = await working("Quit mid-run");
    assert.equal(await failCompanionJob(auth, work.job.id, STOPPED_ON_MAC), null);
    assert.deepEqual([(await jobOf(created.id)).status, (await taskRunView(mark, created.id))?.state], ["queued", "queued"]);
    await assert.rejects(companionForJob(auth, work.job.id).then((late) => checkCompanionJob(late, work.job.id)));
    assert.equal((await jobOf(created.id)).status, "queued");
    await stopTaskRun(mark, created.id);
  });

  it("gives a run put back after its session post, before any step, something to carry on with", async () => {
    const created = await task(mark, "Asleep before the first step");
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    const input = await work.open();
    await work.post({ kind: "session", sessionId: `session-${created.id}`, through: input.through });
    await goSilent(work.job.id);
    await expireStaleJobs(mark);
    assert.equal((await jobOf(created.id)).status, "queued");
    const again = await claimJob(auth);
    const resumed = await again.open(true);
    assert.ok(resumed.messages.length > 0, "a resumed run always has input");
    assert.ok(resumed.messages.map((message) => message.text).join("\n").includes(RUN_RESUMED));

    await again.post({ kind: "session", sessionId: `session-${created.id}`, through: resumed.through });
    const empty = await again.open(true);
    assert.ok(empty.messages.length > 0, "even an /open with nothing new after the watermark gets the note");
    await stopTaskRun(mark, created.id);
  });

  it("ends a run held by an Orbit Agent too old to take it back when that agent restarts", async () => {
    const { created } = await working("Old agent restarts");
    await startCompanion({ ...auth, version: "2.3.0" });
    assert.deepEqual([(await jobOf(created.id)).status, (await jobOf(created.id)).end_reason], ["cancelled", "lost"]);
    assert.equal((await taskRunView(mark, created.id))?.state, "offline");
  });

  it("allows a Claude Code tool approved before a restart once more without a card, for exactly that call", async () => {
    const { created, work } = await working("Approve once");
    await work.ask({ toolUseId: "approved-before", toolName: "Bash", input: { command: "npm test" } });
    await answerTaskRunCard(mark, created.id, "approved-before", { approve: true });
    await startCompanion(auth);
    const again = await claimJob(auth);
    const input = await again.open(true);
    assert.match(input.messages.map((message) => message.text).join("\n"), /allowed/);
    assert.deepEqual((await again.ask({ toolUseId: "other-call", toolName: "Bash", input: { command: "rm -rf /" } })).decision, null, "a different call still asks");
    await answerTaskRunCard(mark, created.id, "other-call", { approve: false });
    assert.deepEqual((await again.ask({ toolUseId: "same-call", toolName: "Bash", input: { command: "npm test" } })).decision, { behavior: "allow" });
    assert.equal((await again.ask({ toolUseId: "same-call-again", toolName: "Bash", input: { command: "npm test" } })).decision, null, "only once");
    await stopTaskRun(mark, created.id);
  });

  it("never reuses an approval for a Codex run, a call with no input or a later run of the same task", async () => {
    const { created, work } = await working("Reuse limits");
    await work.ask({ toolUseId: "limits-tool", toolName: "Bash", input: { command: "npm test" } });
    await answerTaskRunCard(mark, created.id, "limits-tool", { approve: true });
    await work.ask({ toolUseId: "limits-empty", toolName: "mcp_confirm", input: {} });
    await answerTaskRunCard(mark, created.id, "limits-empty", { approve: true });
    await startCompanion(auth);
    const again = await claimJob(auth);
    await again.open(true);
    assert.equal((await again.ask({ toolUseId: "limits-empty-2", toolName: "mcp_confirm", input: {} })).decision, null, "a call with no input always asks");
    await stopTaskRun(mark, created.id);
    await handTaskToAgent(mark, created.id);
    const later = await claimJob(auth);
    await later.open(true);
    assert.equal((await later.ask({ toolUseId: "limits-later", toolName: "Bash", input: { command: "npm test" } })).decision, null, "a later run asks again");
    await stopTaskRun(mark, created.id);

    const codex = await working("Codex reuse");
    await sql("update crm.ai_companion_jobs set request = request || '{\"provider\": \"codex\"}'::jsonb where id = $1", [codex.work.job.id]);
    await codex.work.ask({ toolUseId: "codex-tool", toolName: "exec_command", input: { command: "npm test" } });
    await answerTaskRunCard(mark, codex.created.id, "codex-tool", { approve: true });
    await startCompanion(auth);
    const codexAgain = await claimJob(auth);
    await codexAgain.open(true);
    assert.equal((await codexAgain.ask({ toolUseId: "codex-tool-2", toolName: "exec_command", input: { command: "npm test" } })).decision, null, "a Codex card is never reused");
    await stopTaskRun(mark, codex.created.id);
  });

  it("lets only one of two Macs carry on a run when one wakes as the other claims it", async () => {
    const other = (await pairMac(mark, "Mark's laptop")).auth;
    for (let round = 0; round < 8; round += 1) {
      const { created, work } = await working(`Wake race ${round}`);
      await goSilent(work.job.id);
      await expireStaleJobs(mark);
      const results = await Promise.allSettled([companionForJob(auth, work.job.id).then((woken) => checkCompanionJob(woken, work.job.id)), nextCompanionJob(other, 0)]);
      for (const result of results) if (result.status === "rejected") assert.doesNotMatch(String(result.reason), /deadlock/i);
      const owner = await sql<{ status: string; companion_id: string }>("select status, companion_id from crm.ai_companion_jobs where id = $1", [work.job.id]);
      assert.equal(owner[0].status, "running", `round ${round}`);
      const loser = owner[0].companion_id === auth.companionId ? other : auth;
      await assert.rejects(agentJob(loser, work.job).post({ kind: "step", key: `late-${round}`, text: "Late" }), `round ${round}: the other Mac can't post`);
      await stopTaskRun(mark, created.id);
    }
  });

  it("refuses a stale Mac's posts to a run another Mac claimed", async () => {
    const other = (await pairMac(mark, "Mark's iMac")).auth;
    const { created, work } = await working("Claimed elsewhere");
    await goSilent(work.job.id);
    await expireStaleJobs(mark);
    const taken = await nextCompanionJob(other, 0);
    assert.equal(taken?.id, work.job.id);
    const stale = agentJob(await companionForJob(auth, work.job.id), work.job);
    await assert.rejects(stale.post({ kind: "step", key: "stale", text: "Still here" }));
    await assert.rejects(checkCompanionJob(auth, work.job.id));
    const row = await sql<{ status: string; companion_id: string }>("select status, companion_id from crm.ai_companion_jobs where id = $1", [work.job.id]);
    assert.deepEqual(row[0], { status: "running", companion_id: other.companionId });
    await stopTaskRun(mark, created.id);
  });

  it("stays quiet while it waits for the Mac, then says once, after a day, that it couldn't finish", async () => {
    const { created, work } = await working("Wait for the Mac");
    await goSilent(work.job.id);
    await expireStaleJobs(mark);
    await query("select private.expire_stale_task_runs()");
    await settle();
    assert.deepEqual(await bells(mark.userId), []);
    assert.ok(!(await activity(mark, created.id)).some((line) => line.includes("Mac offline")));
    await waitedADay(work.job.id);
    await expireStaleJobs(mark);
    await expireStaleJobs(mark);
    await query("select private.expire_stale_task_runs()");
    await settle();
    assert.deepEqual((await bells(mark.userId)).map((bell) => [bell.title, bell.body]), [["Orbit Agent couldn't finish", "Wait for the Mac"]]);
    const view = await taskRunView(mark, created.id);
    assert.equal(view?.state, "offline");
    assert.equal(view?.reason, "Orbit Agent on your Mac stopped answering.");
    assert.equal((await activity(mark, created.id)).filter((line) => line.includes("Mac offline")).length, 1);
  });
});

describe("Always allow for task runs", () => {
  let mark: UserActor;
  let sam: UserActor;
  let auth: AuthenticatedCompanion;
  let samAuth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("rules-mark@orbit.test", "Mark Ridgeon");
    sam = await join(await createUser("rules-sam@orbit.test", "Sam Taylor"), mark, "member");
    auth = (await pairMac(mark)).auth;
    samAuth = (await pairMac(sam, "Sam's Mac")).auth;
  });

  useServerlessPool();

  const ALWAYS = [{ type: "addRules" as const, rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow" as const }];

  it("refuses Always allow when the list is full and keeps the card waiting", async () => {
    const full = Array.from({ length: 200 }, (_, index) => ({ type: "addRules", rules: [{ toolName: "Bash", ruleContent: `cmd-${index}:*` }], behavior: "allow" }));
    await sql("insert into crm.task_run_settings (user_id, rules) values ($1, $2::jsonb) on conflict (user_id) do update set rules = excluded.rules", [mark.userId, JSON.stringify(full)]);
    const created = await task(mark, "Full list");
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    await work.open();
    await work.ask({ toolUseId: "full-card", toolName: "Bash", input: { command: "ls" }, granted: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls:*" }], behavior: "allow" }] });
    await assert.rejects(answerTaskRunCard(mark, created.id, "full-card", { approve: true, always: true }), refusal(RULES_FULL));
    assert.equal((await taskRunView(mark, created.id))?.cards.find((card) => card.id === "full-card")?.status, "pending");
    const allowed = await answerTaskRunCard(mark, created.id, "full-card", { approve: true });
    assert.equal(allowed.find((card) => card.id === "full-card")?.status, "done");
    assert.equal((await readTaskRunSettings(mark)).rules.length, 200);
    await sql("delete from crm.task_run_settings where user_id = $1", [mark.userId]);
    await stopTaskRun(mark, created.id);
  });

  it("copies rules saved on task-run conversations before this into each person's list, once", async () => {
    const created = await task(mark, "Old rules");
    await handTaskToAgent(mark, created.id);
    await stopTaskRun(mark, created.id);
    const conversation = (await jobOf(created.id)).conversation_id;
    const old = [
      { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "make:*" }, { toolName: "Read" }], behavior: "allow" },
      { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "make:*" }], behavior: "allow" },
      { type: "addDirectories", directories: ["/Users/mark/notes"] },
      { type: "setMode", mode: "acceptEdits" },
    ];
    await sql("update crm.assistant_conversations set agent_rules = $2::jsonb where id = $1", [conversation, JSON.stringify(old)]);
    const chatId = await chat(mark, "Chat rules stay");
    await sql("update crm.assistant_conversations set agent_rules = $2::jsonb where id = $1", [chatId, JSON.stringify([{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "chat:*" }], behavior: "allow" }])]);
    await sql("delete from crm.task_run_settings where user_id = $1", [mark.userId]);
    await reapplyMigrationsFrom("20270329100000_task_run_reliability.sql");
    await reapplyMigrationsFrom("20270329100000_task_run_reliability.sql");
    assert.deepEqual((await readTaskRunSettings(mark)).rules.map((rule) => rule.label).sort(), ["Bash(make:*)", "Edit files without asking", "Read", "Work in /Users/mark/notes"]);
    await sql("delete from crm.task_run_settings where user_id = $1", [mark.userId]);
    await sql("update crm.assistant_conversations set agent_rules = '[]'::jsonb where id = any($1::uuid[])", [[conversation, chatId]]);
  });

  it("saves a rule once for all of the person's task runs, never for their chats or anyone else", async () => {
    const first = await task(mark, "Run the tests");
    await handTaskToAgent(mark, first.id);
    const work = await claimJob(auth);
    await work.open();
    await work.ask({ toolUseId: "always-1", toolName: "Bash", input: { command: "npm test" }, granted: ALWAYS });
    await answerTaskRunCard(mark, first.id, "always-1", { approve: true, always: true });
    const conversation = (await jobOf(first.id)).conversation_id;
    assert.deepEqual((await sql<{ agent_rules: unknown }>("select agent_rules from crm.assistant_conversations where id = $1", [conversation]))[0].agent_rules, []);
    const settings = await readTaskRunSettings(mark);
    assert.deepEqual(settings.rules.map((rule) => rule.label), ["Bash(npm test:*)"]);
    await work.complete();

    const second = await task(mark, "Run the tests again");
    await handTaskToAgent(mark, second.id);
    const next = await claimJob(auth);
    assert.deepEqual(next.job.request.granted, ALWAYS, "another task's run gets the rule");
    await stopTaskRun(mark, second.id);

    const chatId = await chat(mark, "A chat");
    await enqueueCompanionJob(mark, chatId, CHAT_REQUEST);
    const chatJob = await nextCompanionJob(auth, 0);
    assert.equal(chatJob?.conversationId, chatId);
    assert.deepEqual(chatJob?.request.granted, [], "chats keep their own rules");
    const chatWork = agentJob(auth, chatJob!);
    await chatWork.ask({ toolUseId: "chat-always", toolName: "Bash", input: { command: "ls" }, granted: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls:*" }], behavior: "allow" }] });
    await answerCard(mark, { conversationId: chatId, id: "chat-always", approve: true, always: true });
    assert.deepEqual((await readTaskRunSettings(mark)).rules.map((rule) => rule.label), ["Bash(npm test:*)"], "a chat's rule stays on the chat");

    const samTask = await task(sam, "Sam's own task");
    await handTaskToAgent(sam, samTask.id);
    const samJob = await claimJob(samAuth);
    assert.deepEqual(samJob.job.request.granted, [], "another person's rules never apply");
    assert.equal((await queryAsUser(sam.userId, "select user_id from crm.task_run_settings")).length, 0, "nobody else can read the list");
    await stopTaskRun(sam, samTask.id);

    const removed = await removeTaskRunRule(mark, settings.rules[0].rule);
    assert.deepEqual(removed.rules, []);
    assert.deepEqual((await removeTaskRunRule(mark, settings.rules[0].rule)).rules, [], "removing a rule already gone just returns the list");
    const third = await task(mark, "After removing");
    await handTaskToAgent(mark, third.id);
    assert.deepEqual((await claimJob(auth)).job.request.granted, []);
    await stopTaskRun(mark, third.id);
  });
});

describe("the model and web search for task runs", () => {
  let mark: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("model-mark@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(mark)).auth;
  });

  useServerlessPool();

  async function connected() {
    return sourcesOf(await listCompanions(mark));
  }

  it("uses Opus 5.5 at medium by default, whatever the last chat used, with web search on, and shows the model while working", async () => {
    const chatId = await chat(mark, "Sonnet chat");
    await sql("update crm.assistant_conversations set model = 'claude/claude-sonnet-5-5', reasoning = 'high' where id = $1", [chatId]);
    await sql("insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content) values ($1, $2, $3, 'user', 'Hello')", [chatId, mark.workspaceId, mark.userId]);
    const created = await task(mark, "Default model");
    await handTaskToAgent(mark, created.id);
    const job = await jobOf(created.id);
    assert.equal(job.request.model, "claude-opus-5-5");
    assert.equal(job.request.effort, "medium");
    assert.equal(job.request.webSearch, true);
    assert.equal(job.request.checkInAfterMs, CHECK_IN_AFTER_MS);
    assert.equal((await sql<{ web_search: boolean }>("select web_search from crm.assistant_conversations where id = $1", [job.conversation_id]))[0].web_search, true);
    const work = await claimJob(auth);
    assert.equal(work.job.request.webSearch, true);
    await work.open();
    const view = await taskRunView(mark, created.id);
    assert.deepEqual([view?.state, view?.model], ["working", "Opus 5.5"]);
    await stopTaskRun(mark, created.id);
    assert.equal(job.request.yolo, undefined);
    await saveAgentYolo(mark, true);
    const yolo = await task(mark, "YOLO run");
    await handTaskToAgent(mark, yolo.id);
    assert.equal((await jobOf(yolo.id)).request.yolo, true);
    await stopTaskRun(mark, yolo.id);
    await saveAgentYolo(mark, false);
  });

  it("uses the person's chosen model and reasoning everywhere, and refuses clearly when that model isn't available", async () => {
    await assert.rejects(saveTaskRunModel(mark, { model: "chatgpt/gpt-6.1-sol", reasoning: "high" }, await connected()), refusal(modelUnavailable("chatgpt/gpt-6.1-sol")));
    await assert.rejects(saveTaskRunModel(mark, { model: "claude/made-up", reasoning: "high" }, await connected()), refusal("Choose a model for task runs."));
    await sql("update crm.ai_companions set accounts = accounts || '{\"codex\": true}'::jsonb where id = $1", [auth.companionId]);
    const saved = await saveTaskRunModel(mark, { model: "chatgpt/gpt-6.1-sol", reasoning: "max" }, await connected());
    assert.deepEqual([saved.model, saved.reasoning, saved.chosen], ["chatgpt/gpt-6.1-sol", "xhigh", true]);
    const created = await task(mark, "Codex run");
    await handTaskToAgent(mark, created.id);
    const job = await jobOf(created.id);
    assert.deepEqual([job.request.provider, job.request.model, job.request.effort], ["codex", "gpt-6.1-sol", "xhigh"]);
    await stopTaskRun(mark, created.id);
    await sql("update crm.ai_companions set accounts = accounts || '{\"codex\": false}'::jsonb where id = $1", [auth.companionId]);
    const later = await task(mark, "No ChatGPT any more");
    await assert.rejects(handTaskToAgent(mark, later.id), refusal(modelUnavailable("chatgpt/gpt-6.1-sol")));
    assert.match(modelUnavailable("chatgpt/gpt-6.1-sol"), /^Task runs use GPT-6\.1 Sol, which needs ChatGPT signed in on Orbit Agent\./);
    await saveTaskRunModel(mark, { model: "claude/claude-opus-5-5", reasoning: "medium" }, await connected());
  });
});

describe("three task runs at once", () => {
  let mark: UserActor;
  let auth: AuthenticatedCompanion;
  let second: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("cap-mark@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(mark)).auth;
    second = (await pairMac(mark, "Mark's laptop")).auth;
  });

  useServerlessPool();

  async function handOver(count: number, prefix: string) {
    const tasks = [];
    for (let index = 0; index < count; index += 1) {
      const created = await task(mark, `${prefix} ${index + 1}`);
      await handTaskToAgent(mark, created.id);
      tasks.push(created);
    }
    return tasks;
  }

  it("starts three in hand-over order, keeps the rest in line, and still hands out chats and emailed jobs", async () => {
    const tasks = await handOver(5, "Line");
    const claimed = [];
    for (let index = 0; index < 3; index += 1) claimed.push(await nextCompanionJob(auth, 0));
    assert.deepEqual(
      claimed.map((job) => job?.conversationId),
      await Promise.all(tasks.slice(0, 3).map(async (created) => (await jobOf(created.id)).conversation_id)),
    );
    assert.equal(await nextCompanionJob(auth, 0), null, "a fourth waits");
    const fourth = await taskRunView(mark, tasks[3].id);
    const fifth = await taskRunView(mark, tasks[4].id);
    assert.deepEqual([fourth?.state, fourth?.line, fifth?.line], ["queued", 1, 2]);
    assert.equal(taskRunLabel(fourth!), "Queued · next in line");
    assert.equal(taskRunLabel(fifth!), "Queued · 2nd in line");

    const chatId = await chat(mark, "Quick question");
    await enqueueCompanionJob(mark, chatId, CHAT_REQUEST);
    assert.equal((await nextCompanionJob(auth, 0))?.conversationId, chatId, "a chat never waits behind task runs");
    const mailbox = await sql<{ id: string }>("insert into crm.agent_mailboxes (workspace_id, address) values ($1, 'orbit-cap@orbit.test') returning id", [mark.workspaceId]);
    const mail = await sql<{ id: string }>(
      "insert into crm.agent_mail_messages (workspace_id, mailbox_id, inbox_id, message_id, direction, from_address, subject) values ($1, $2, 'orbit-cap@orbit.test', 'cap-1', 'inbound', 'mark@orbit.test', 'Hi') returning id",
      [mark.workspaceId, mailbox[0].id],
    );
    const emailChat = await chat(mark, "Email: Hi");
    await enqueueCompanionJob(mark, emailChat, CHAT_REQUEST, { agentMailId: mail[0].id });
    assert.equal((await nextCompanionJob(auth, 0))?.conversationId, emailChat, "nor does an emailed job");

    await agentJob(auth, claimed[1]!).post({ kind: "step", key: "line-done", text: "Done." });
    await agentJob(auth, claimed[1]!).complete();
    const next = await nextCompanionJob(auth, 0);
    assert.equal(next?.conversationId, (await jobOf(tasks[3].id)).conversation_id, "the next in line starts when a slot frees");
    assert.equal((await taskRunView(mark, tasks[4].id))?.line, 1);
    for (const created of tasks) await stopTaskRun(mark, created.id).catch(() => undefined);
  });

  it("never runs more than three when two Macs claim at the same time", async () => {
    for (let round = 0; round < 6; round += 1) {
      await sql("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
      const tasks = await handOver(5, `Race ${round}`);
      for (let burst = 0; burst < 4; burst += 1) {
        const results = await Promise.allSettled([auth, second, auth, second, auth, second].map((mac) => nextCompanionJob(mac, 0)));
        for (const result of results) assert.equal(result.status, "fulfilled", result.status === "rejected" ? String(result.reason) : "");
      }
      const running = await sql<{ count: number }>(
        "select count(*)::int as count from crm.ai_companion_jobs where user_id = $1 and task_run and status = 'running' and finished_at is null",
        [mark.userId],
      );
      assert.equal(running[0].count, 3, `round ${round}`);
      const order = await sql<{ status: string }>(
        `select j.status from crm.ai_companion_jobs j join crm.assistant_conversations c on c.id = j.conversation_id
         where c.task_id = any($1::uuid[]) order by j.created_at`,
        [tasks.map((created) => created.id)],
      );
      assert.deepEqual(order.map((row) => row.status), ["running", "running", "running", "queued", "queued"], `round ${round}: in hand-over order`);
    }
  });

  it("never ends a run on the 24-hour clock while it only waits for a slot", async () => {
    const tasks = await handOver(4, "Slot wait");
    const claimed = [];
    for (let index = 0; index < 3; index += 1) claimed.push(agentJob(auth, (await nextCompanionJob(auth, 0))!));
    for (const [index, work] of claimed.entries()) await work.ask({ toolUseId: `slot-card-${index}`, toolName: "Bash", input: { command: "ls" } });
    const waiting = await jobOf(tasks[3].id);
    await sql("update crm.ai_companion_jobs set created_at = now() - interval '30 hours' where id = $1", [waiting.id]);
    await expireStaleJobs(mark);
    await query("select private.expire_stale_task_runs()");
    assert.equal((await jobOf(tasks[3].id)).status, "queued");
    await sql("update crm.ai_companion_jobs set queued_at = now() - interval '30 hours' where id = $1", [waiting.id]);
    await query("select private.expire_stale_task_runs()");
    await expireStaleJobs(mark);
    assert.equal((await jobOf(tasks[3].id)).status, "queued", "the clock starts again while three are running");
    await stopTaskRun(mark, tasks[0].id);
    assert.equal((await nextCompanionJob(auth, 0))?.id, waiting.id, "it starts when a slot frees");
    for (const created of tasks) await stopTaskRun(mark, created.id).catch(() => undefined);
  });

  it("counts the three across every workspace the person is in", async () => {
    const other = await createWorkspace(mark, { name: "Ridgeon Consulting" });
    const there: UserActor = { ...mark, workspaceId: other.id, workspaceName: other.name, role: "owner", scopes: rolesScopes("owner") };
    const here = await handOver(2, "Here");
    const away = [];
    for (let index = 0; index < 2; index += 1) {
      const created = await task(there, `There ${index + 1}`);
      await handTaskToAgent(there, created.id);
      away.push(created);
    }
    for (let index = 0; index < 4; index += 1) await nextCompanionJob(index % 2 === 0 ? auth : second, 0);
    const running = await sql<{ count: number }>("select count(*)::int as count from crm.ai_companion_jobs where user_id = $1 and task_run and status = 'running'", [mark.userId]);
    assert.equal(running[0].count, 3);
    assert.equal((await taskRunView(there, away[1].id))?.line, 1);
    for (const created of here) await stopTaskRun(mark, created.id).catch(() => undefined);
    for (const created of away) await stopTaskRun(there, created.id).catch(() => undefined);
  });

  it("says where a run is in line", () => {
    assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22].map(inLine), ["next in line", "2nd in line", "3rd in line", "4th in line", "11th in line", "12th in line", "13th in line", "21st in line", "22nd in line"]);
  });
});

describe("the 30-minute check", () => {
  let mark: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("check-mark@orbit.test", "Mark Ridgeon");
    auth = (await pairMac(mark)).auth;
    await savePushSubscription(mark, { endpoint: "https://web.push.apple.com/check-mark", keys: { p256dh: "BKey", auth: "auth" } }, "iPhone");
  });

  useServerlessPool();

  async function working(title: string) {
    const created = await task(mark, title);
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    await work.open();
    return { created, work };
  }

  it("asks whether to carry on, moves the task to Waiting, alerts once, and Carry on lets it continue", async () => {
    const { created, work } = await working("Long research");
    const id = `check-in:1@${work.job.id}`;
    const asked = await work.ask({ toolUseId: id, toolName: CHECK_IN_TOOL });
    assert.equal(asked.decision, null);
    const view = await taskRunView(mark, created.id);
    assert.equal(view?.state, "needs_you");
    assert.deepEqual(view?.cards.map((card) => [card.title, card.agent?.kind, card.status]), [[CHECK_IN_TITLE, "check", "pending"]]);
    assert.deepEqual(await placed(created.id), { state: "needs_you", placed: "waiting" });
    await work.ask({ toolUseId: id, toolName: CHECK_IN_TOOL });
    await settle();
    assert.deepEqual((await bells(mark.userId)).map((bell) => bell.title), ["Orbit Agent needs you"]);
    await answerTaskRunCard(mark, created.id, id, { approve: true });
    assert.equal((await work.wait(id)).decision?.behavior, "allow");
    assert.equal((await taskRunView(mark, created.id))?.state, "working");
    assert.deepEqual(await placed(created.id), { state: "working", placed: "doing" });
    const lines = await activity(mark, created.id);
    assert.ok(lines.includes("Orbit Agent asked whether to carry on"), lines.join("\n"));
    assert.ok(lines.includes("Mark Ridgeon chose Carry on"), lines.join("\n"));
    await stopTaskRun(mark, created.id);
  });

  it("Stop ends the run as stopped and tells the Mac", async () => {
    const { created, work } = await working("Too long");
    const id = `check-in:1@${work.job.id}`;
    await work.ask({ toolUseId: id, toolName: CHECK_IN_TOOL });
    const cards = await answerTaskRunCard(mark, created.id, id, { approve: false });
    assert.equal(cards.find((card) => card.id === id)?.status, "declined");
    assert.deepEqual([(await jobOf(created.id)).status, (await jobOf(created.id)).end_reason], ["cancelled", "stopped"]);
    assert.equal((await taskRunView(mark, created.id))?.state, "stopped");
    assert.deepEqual((await work.wait(id)).decision, { behavior: "deny", message: CHECK_IN_STOP });
    assert.ok((await activity(mark, created.id)).includes("Mark Ridgeon stopped Orbit Agent"));
  });

  it("carries on when the owner mentions Orbit Agent while the check waits", async () => {
    const { created, work } = await working("Mention carries on");
    const id = `check-in:1@${work.job.id}`;
    await work.ask({ toolUseId: id, toolName: CHECK_IN_TOOL });
    assert.equal(await talkToTaskAgent(mark, created.id, { text: "Keep going, focus on Leeds.", threadId: null }), "steered");
    assert.equal((await work.wait(id)).decision?.behavior, "allow");
    const steering = await sql<{ steering: string | null }>("select steering from crm.assistant_messages where conversation_id = $1 and content like '%focus on Leeds%'", [(await jobOf(created.id)).conversation_id]);
    assert.deepEqual(steering, [{ steering: "waiting" }]);
    await stopTaskRun(mark, created.id);
  });

  it("never asks a chat whether to carry on", async () => {
    const chatId = await chat(mark, "No check here");
    await enqueueCompanionJob(mark, chatId, CHAT_REQUEST);
    const job = await nextCompanionJob(auth, 0);
    assert.equal(job?.request.checkInAfterMs, undefined);
    const { decision } = await agentJob(auth, job!).ask({ toolUseId: `check-in:1@${job!.id}`, toolName: CHECK_IN_TOOL });
    assert.deepEqual(decision, { behavior: "allow" });
  });
});
