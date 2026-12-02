import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { POST as completeRoute } from "@/app/api/companion/jobs/[id]/complete/route";
import { POST as failRoute } from "@/app/api/companion/jobs/[id]/fail/route";
import { notifyNeedsYou, notifyTaskRunEnded } from "@/lib/assistant/task-run-guard";
import { handleCronRequest } from "@/lib/crm/scheduler";
import { handTaskToAgent, stopTaskRun, taskAgentStates } from "@/lib/assistant/task-run";
import { cancelCompanionJob, expireStaleJobs, failCompanionJob } from "@/lib/companion/jobs";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { scopesForRole } from "@/lib/crm/scopes";
import { addTaskParticipants, createTask, updateTask } from "@/lib/crm/tasks";
import type { UserActor, WorkspaceRole } from "@/lib/crm/types";
import { getAdminPool, getPool, query } from "@/lib/db/pool";
import { savePushSubscription } from "@/lib/push";
import { activeAgentKey, agentStatesChanged } from "@/lib/crm/task-agent-watch";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { bearer, claimJob, pairMac } from "./agent-helpers";

const PROVENANCE = { operation: "test", source: "web" } as const;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function join(user: UserActor, workspace: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [workspace.workspaceId, user.userId, role]);
  return { ...user, workspaceId: workspace.workspaceId, workspaceName: workspace.workspaceName, role, scopes: scopesForRole(role) };
}

async function task(actor: UserActor, title: string, extra: Record<string, unknown> = {}) {
  return (await createTask(actor, { title, ...extra }, { provenance: PROVENANCE })).body.task;
}

type Bell = { user_id: string; workspace_id: string; title: string; body: string | null; href: string | null; source: string | null };

async function bells(userId: string) {
  return sql<Bell>(
    "select user_id, workspace_id, title, body, href, source from crm.notifications where user_id = $1 and title like 'Orbit Agent%' order by created_at",
    [userId],
  );
}

function pushes() {
  const sent: { title: string; body: string; url: string; tag: string }[] = [];
  return {
    sent,
    send: async (_subscription: unknown, payload: string) => {
      sent.push(JSON.parse(payload));
    },
  };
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

describe("Orbit Agent alerts on a task run", () => {
  let mark: UserActor;
  let sam: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("alerts-mark@orbit.test", "Mark Ridgeon");
    sam = await join(await createUser("alerts-sam@orbit.test", "Sam Taylor"), mark, "member");
    auth = (await pairMac(mark)).auth;
    await pairMac(sam, "Sam's Mac");
    await savePushSubscription(mark, { endpoint: "https://web.push.apple.com/mark-phone", keys: { p256dh: "BKey", auth: "auth" } }, "iPhone");
  });

  useServerlessPool();

  it("rings the bell and sends the push for each card the run waits on, once per card, and only for the owner", async () => {
    const created = await task(mark, "Reply to Corvid");
    await addTaskParticipants(mark, created.id, [sam.userId]);
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    const { sent, send } = pushes();
    assert.equal(await notifyNeedsYou(mark, work.job.conversationId, work.job.id, "card-1", { send }), true);
    assert.equal(await notifyNeedsYou(mark, work.job.conversationId, work.job.id, "card-1", { send }), false, "the same card never asks twice");
    assert.equal(await notifyNeedsYou(sam, work.job.conversationId, work.job.id, "card-1", { send }), false);
    assert.equal(await notifyNeedsYou(sam, work.job.conversationId, work.job.id, "card-9", { send }), false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, "Orbit Agent needs you");
    assert.equal(sent[0].body, "Reply to Corvid");
    assert.equal(sent[0].tag, `task-run:${created.id}`);
    assert.match(sent[0].url, new RegExp(`task=${created.id}`));
    const rung = await bells(mark.userId);
    assert.equal(rung.length, 1);
    assert.deepEqual(
      { title: rung[0].title, body: rung[0].body, source: rung[0].source, workspace: rung[0].workspace_id },
      { title: "Orbit Agent needs you", body: "Reply to Corvid", source: "task", workspace: mark.workspaceId },
    );
    assert.match(rung[0].href ?? "", new RegExp(`task=${created.id}`));
    assert.deepEqual(await bells(sam.userId), [], "a tagged colleague gets no bell");

    assert.equal(await notifyNeedsYou(mark, work.job.conversationId, work.job.id, "card-2", { send }), true, "a second card in the same job asks again");
    assert.equal(await notifyNeedsYou(mark, work.job.conversationId, work.job.id, "card-2", { send }), false);
    assert.equal(sent.length, 2);
    assert.equal((await bells(mark.userId)).length, 2);

    await stopTaskRun(mark, created.id);
    await handTaskToAgent(mark, created.id);
    const next = await claimJob(auth);
    assert.equal(await notifyNeedsYou(mark, work.job.conversationId, work.job.id, "card-3", { send }), false, "an old job's card stays quiet");
    assert.equal(await notifyNeedsYou(mark, next.job.conversationId, next.job.id, "card-1", { send }), true, "a new job asks again");
    assert.equal(sent.length, 3);
    assert.equal((await bells(mark.userId)).length, 3);
    await stopTaskRun(mark, created.id);
  });

  it("says once when a run finishes or can't finish, and stays quiet when it was stopped", async () => {
    const { sent, send } = pushes();
    const finished = await task(mark, "Draft the Atlas proposal");
    await handTaskToAgent(mark, finished.id);
    const work = await claimJob(auth);
    await work.open();
    await query("select private.offer_task_done_by_agent($1, $2)", [finished.id, mark.userId]);
    await work.complete({ reply: "Drafted it." });
    assert.equal(await notifyTaskRunEnded(mark, work.job.conversationId, { send }), true);
    assert.equal(await notifyTaskRunEnded(mark, work.job.conversationId, { send }), false);
    assert.equal(await notifyTaskRunEnded(sam, work.job.conversationId, { send }), false);
    assert.deepEqual(sent.map((item) => [item.title, item.body]), [["Orbit Agent finished", "Draft the Atlas proposal"]]);

    const failing = await task(mark, "Chase the Corvid invoice");
    await handTaskToAgent(mark, failing.id);
    const failed = await claimJob(auth);
    await failed.open();
    await failCompanionJob(auth, failed.job.id, "Claude Code crashed");
    assert.equal(await notifyTaskRunEnded(mark, failed.job.conversationId, { send }), true);
    assert.equal(await notifyTaskRunEnded(mark, failed.job.conversationId, { send }), false);

    const offline = await task(mark, "Book the Leeds visit");
    await handTaskToAgent(mark, offline.id);
    const lost = await claimJob(auth);
    await cancelCompanionJob(mark, lost.job.id, "lost");
    assert.equal(await notifyTaskRunEnded(mark, lost.job.conversationId, { send }), true);

    const stopped = await task(mark, "Stopped one");
    await handTaskToAgent(mark, stopped.id);
    const halted = await claimJob(auth);
    await stopTaskRun(mark, stopped.id);
    assert.equal(await notifyTaskRunEnded(mark, halted.job.conversationId, { send }), false);

    assert.deepEqual(
      (await bells(mark.userId)).map((bell) => [bell.title, bell.body]),
      [
        ["Orbit Agent finished", "Draft the Atlas proposal"],
        ["Orbit Agent couldn't finish", "Chase the Corvid invoice"],
        ["Orbit Agent couldn't finish", "Book the Leeds visit"],
      ],
    );
    assert.equal(sent.length, 3);
    assert.deepEqual(await bells(sam.userId), []);
  });

  it("stays quiet about a run that ended on a task already closed", async () => {
    const created = await task(mark, "Closed before the end");
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    await work.open();
    await failCompanionJob(auth, work.job.id, "Claude Code crashed");
    await updateTask(mark, created.id, { completed: true }, { provenance: PROVENANCE });
    assert.equal(await notifyTaskRunEnded(mark, work.job.conversationId, { send: pushes().send }), false);
    assert.deepEqual(await bells(mark.userId), []);
  });
});

async function bellsSoon(userId: string, count: number) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const found = await bells(userId);
    if (found.length >= count) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return bells(userId);
}

async function goSilent(jobId: string) {
  await sql("alter table crm.ai_companion_jobs disable trigger ai_companion_jobs_set_updated_at");
  await sql("update crm.ai_companion_jobs set updated_at = now() - interval '4 minutes' where id = $1", [jobId]);
  await sql("alter table crm.ai_companion_jobs enable trigger ai_companion_jobs_set_updated_at");
}

async function waitedADay(jobId: string) {
  await sql("update crm.ai_companion_jobs set requeued_at = now() - interval '25 hours' where id = $1 and status = 'queued'", [jobId]);
}

async function sweep() {
  process.env.CRON_SECRET = "cron-secret-value";
  try {
    const response = await handleCronRequest(
      new Request("https://orbit.test/api/cron/sync", { headers: { authorization: "Bearer cron-secret-value" } }),
      async () => ({ startedAt: "", durationMs: 0, errors: 0, workspaces: [] }),
    );
    assert.equal(response.status, 200);
  } finally {
    delete process.env.CRON_SECRET;
  }
}

describe("Orbit Agent alerts from the real routes", () => {
  let grace: UserActor;
  let tess: UserActor;
  let elsewhere: UserActor;
  let auth: AuthenticatedCompanion;
  let token: string;

  before(async () => {
    grace = await createUser("wired-grace@orbit.test", "Grace Hall");
    tess = await join(await createUser("wired-tess@orbit.test", "Tess Lane"), grace, "member");
    elsewhere = await join(grace, await createUser("wired-other@orbit.test", "Owen Other"), "member");
    const paired = await pairMac(grace);
    auth = paired.auth;
    token = paired.token;
  });

  useServerlessPool();

  it("rings the bell for each card a run asks for, once per card", async () => {
    const created = await task(grace, "Call the Leeds office");
    await handTaskToAgent(grace, created.id);
    const work = await claimJob(auth);
    await work.open();
    assert.equal((await work.ask({ toolUseId: "wired-card-1", toolName: "mcp__orbit__create_task", input: { title: "Follow up" } })).decision, null);
    assert.deepEqual((await bellsSoon(grace.userId, 1)).map((bell) => [bell.title, bell.body]), [["Orbit Agent needs you", "Call the Leeds office"]]);
    await work.ask({ toolUseId: "wired-card-1", toolName: "mcp__orbit__create_task", input: { title: "Follow up" } });
    await work.ask({ toolUseId: "wired-card-2", toolName: "mcp__orbit__create_task", input: { title: "Book the room" } });
    const rung = await bellsSoon(grace.userId, 2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await bells(grace.userId)).length, 2, "the repeated card rang nothing");
    assert.match(rung[1].href ?? "", new RegExp(created.id));
    await stopTaskRun(grace, created.id);
  });

  it("rings the bell for a card that isn't an Orbit tool", async () => {
    const created = await task(grace, "Tidy the shared folder");
    await handTaskToAgent(grace, created.id);
    const work = await claimJob(auth);
    await work.open();
    const asked = await work.ask({ toolUseId: "wired-bash-1", toolName: "Bash", input: { command: "rm -rf ~/Shared/old", description: "Delete old files" } });
    assert.equal(asked.decision, null);
    assert.deepEqual((await bellsSoon(grace.userId, 1)).map((bell) => [bell.title, bell.body]), [["Orbit Agent needs you", "Tidy the shared folder"]]);
    await stopTaskRun(grace, created.id);
  });

  it("stays quiet while a silent Mac's run waits in the queue, and says it couldn't finish once, after a day, from the cron and from a check", async () => {
    const swept = await task(grace, "Swept by the cron");
    await handTaskToAgent(grace, swept.id);
    const sweptWork = await claimJob(auth);
    await sweptWork.open();
    await goSilent(sweptWork.job.id);
    await sweep();
    assert.equal((await sql<{ status: string }>("select status from crm.ai_companion_jobs where id = $1", [sweptWork.job.id]))[0].status, "queued");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(await bells(grace.userId), [], "a run waiting for the Mac to wake doesn't alert");
    await waitedADay(sweptWork.job.id);
    await sweep();
    assert.deepEqual((await bellsSoon(grace.userId, 1)).map((bell) => [bell.title, bell.body]), [["Orbit Agent couldn't finish", "Swept by the cron"]]);

    const checked = await task(grace, "Found by a check");
    await handTaskToAgent(grace, checked.id);
    const checkedWork = await claimJob(auth);
    await checkedWork.open();
    await goSilent(checkedWork.job.id);
    await expireStaleJobs(grace);
    await waitedADay(checkedWork.job.id);
    await expireStaleJobs(grace);
    await sweep();
    await expireStaleJobs(grace);
    assert.deepEqual((await bellsSoon(grace.userId, 2)).map((bell) => bell.body), ["Swept by the cron", "Found by a check"]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await bells(grace.userId)).length, 2, "each run alerts once");
  });

  it("says a run finished or couldn't finish when the Mac reports it", async () => {
    const post = (path: string, body: Record<string, unknown>) =>
      new Request(`https://orbit.test/api/companion/jobs/${path}`, {
        method: "POST",
        headers: { ...Object.fromEntries(bearer(token).headers), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const done = await task(grace, "Finished on the Mac");
    await handTaskToAgent(grace, done.id);
    const doneWork = await claimJob(auth);
    await doneWork.open();
    const completed = await completeRoute(post(`${doneWork.job.id}/complete`, { reply: "All done." }), { params: Promise.resolve({ id: doneWork.job.id }) });
    assert.equal(completed.status, 200);
    assert.deepEqual((await bellsSoon(grace.userId, 1)).map((bell) => [bell.title, bell.body]), [["Orbit Agent finished", "Finished on the Mac"]]);

    const broken = await task(grace, "Crashed on the Mac");
    await handTaskToAgent(grace, broken.id);
    const brokenWork = await claimJob(auth);
    await brokenWork.open();
    const failedResponse = await failRoute(post(`${brokenWork.job.id}/fail`, { error: "Claude Code crashed" }), { params: Promise.resolve({ id: brokenWork.job.id }) });
    assert.equal(failedResponse.status, 200);
    assert.deepEqual((await bellsSoon(grace.userId, 2)).map((bell) => [bell.title, bell.body]), [
      ["Orbit Agent finished", "Finished on the Mac"],
      ["Orbit Agent couldn't finish", "Crashed on the Mac"],
    ]);
  });

  it("sends nothing for needs you once the task has another owner or sits in another workspace", async () => {
    const { sent, send } = pushes();
    const created = await task(grace, "Shifting task");
    await handTaskToAgent(grace, created.id);
    const work = await claimJob(auth);
    await work.open();
    const ask = (card: string) => notifyNeedsYou(grace, work.job.conversationId, work.job.id, card, { send });
    const behindTriggers = (change: string) => getAdminPool().query(`begin; set local session_replication_role = replica; ${change}; commit;`);
    assert.equal(await ask("shift-1"), true);
    await behindTriggers(`update crm.tasks set owner_id = '${tess.userId}' where id = '${created.id}'`);
    assert.equal(await ask("shift-2"), false, "the owner changed");
    await behindTriggers(`update crm.tasks set owner_id = '${grace.userId}', workspace_id = '${elsewhere.workspaceId}' where id = '${created.id}'`);
    assert.equal(await ask("shift-3"), false, "the task left the run's workspace");
    await behindTriggers(`update crm.tasks set workspace_id = '${grace.workspaceId}' where id = '${created.id}'`);
    assert.equal(await ask("shift-4"), true, "back as it was, it asks again");
    assert.equal(sent.length, 0, "no phone to push to");
    assert.equal((await bells(grace.userId)).length, 2);
    await stopTaskRun(grace, created.id);
  });

  it("sends nothing for needs you on a closed task or a stopped run", async () => {
    const { sent, send } = pushes();
    const closed = await task(grace, "Closed under the agent");
    await handTaskToAgent(grace, closed.id);
    const closedWork = await claimJob(auth);
    await closedWork.open();
    await updateTask(grace, closed.id, { completed: true }, { provenance: PROVENANCE });
    assert.equal(await notifyNeedsYou(grace, closedWork.job.conversationId, closedWork.job.id, "late-card", { send }), false);

    const stopped = await task(grace, "Stopped under the agent");
    await handTaskToAgent(grace, stopped.id);
    const stoppedWork = await claimJob(auth);
    await stoppedWork.open();
    await stopTaskRun(grace, stopped.id);
    assert.equal(await notifyNeedsYou(grace, stoppedWork.job.conversationId, stoppedWork.job.id, "late-card", { send }), false);
    assert.equal(sent.length, 0);
    assert.deepEqual(await bells(grace.userId), []);
  });
});

describe("looking up Orbit Agent states for a list", () => {
  let mark: UserActor;
  let sam: UserActor;
  let priya: UserActor;
  let ada: UserActor;
  let outsider: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("states-mark@orbit.test", "Mark Ridgeon");
    sam = await join(await createUser("states-sam@orbit.test", "Sam Taylor"), mark, "member");
    priya = await join(await createUser("states-priya@orbit.test", "Priya Shah"), mark, "member");
    ada = await join(await createUser("states-ada@orbit.test", "Ada Admin"), mark, "admin");
    outsider = await createUser("states-outsider@orbit.test", "Olu Outsider");
    auth = (await pairMac(mark)).auth;
  });

  useServerlessPool();

  it("returns states only for tasks the viewer can see, so a person outside the task gets nothing", async () => {
    const created = await task(mark, "Send the Q1 numbers");
    await addTaskParticipants(mark, created.id, [sam.userId]);
    const quiet = await task(mark, "No agent here");
    await handTaskToAgent(mark, created.id);
    const ids = [created.id, quiet.id, "not-a-task"];
    assert.deepEqual(await taskAgentStates(mark, ids), { [created.id]: "queued" });
    assert.deepEqual(await taskAgentStates(sam, ids), { [created.id]: "queued" }, "a tagged colleague sees it is with Orbit Agent");
    for (const person of [priya, ada, outsider]) assert.deepEqual(await taskAgentStates(person, ids), {});

    const work = await claimJob(auth);
    await work.open();
    assert.deepEqual(await taskAgentStates(sam, [created.id]), { [created.id]: "working" });
    await work.ask({ toolUseId: "card-1", toolName: "mcp__orbit__create_task", input: { title: "Follow up" } });
    assert.deepEqual(await taskAgentStates(sam, [created.id]), { [created.id]: "needs_you" });
    await failCompanionJob(auth, work.job.id, "Claude Code crashed");
    assert.deepEqual(await taskAgentStates(mark, [created.id]), { [created.id]: "failed" });
    await updateTask(mark, created.id, { completed: true }, { provenance: PROVENANCE });
    assert.deepEqual(await taskAgentStates(mark, [created.id]), {});
  });

  it("watches only active states and spots any change", () => {
    const working = { id: "b", completedAt: null, withAgent: { state: "working" as const, since: null, forUserId: null, forName: null } };
    const waiting = { id: "a", completedAt: null, withAgent: { state: "needs_you" as const, since: null, forUserId: null, forName: null } };
    const failed = { id: "c", completedAt: null, withAgent: { state: "failed" as const, since: null, forUserId: null, forName: null } };
    const closed = { id: "d", completedAt: "2026-12-01T00:00:00.000Z", withAgent: { state: "working" as const, since: null, forUserId: null, forName: null } };
    const key = activeAgentKey([working, waiting, failed, closed, null, { id: "e", completedAt: null, withAgent: null }]);
    assert.equal(key, "a:needs_you|b:working");
    assert.equal(activeAgentKey([failed, closed]), "");
    assert.equal(agentStatesChanged(key, { a: "needs_you", b: "working" }), false);
    assert.equal(agentStatesChanged(key, { a: "needs_you", b: "needs_you" }), true);
    assert.equal(agentStatesChanged(key, { a: "needs_you" }), true);
    assert.equal(agentStatesChanged(key, { a: "looks_done", b: "working" }), true);
  });
});
