import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { runTool } from "@/lib/assistant/tools";
import { TASK_RUN_NO_HAND, refusedInTaskRun } from "@/lib/assistant/task-run-guard";
import {
  NO_RUN_SUMMARY,
  ONLY_OWNER_RUN,
  SUMMARY_IN_DISCUSSION,
  TASK_RUN_CLOSED,
  answerTaskRunCard,
  closeTaskFromAgentOffer,
  handOccurrenceToAgent,
  handTaskToAgent,
  postTaskRunSummary,
  seriesHandsToAgent,
  setSeriesHandsToAgent,
  stopTaskRun,
  taskRunContext,
  taskRunHistory,
  taskRunView,
} from "@/lib/assistant/task-run";
import { rowHandable } from "@/lib/assistant/task-run-labels";
import { readTaskDiscussion } from "@/lib/chat/task-discussion";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { CrmError } from "@/lib/crm/errors";
import { countTaskViews, getDueActions } from "@/lib/crm/relationships";
import { scopesForRole } from "@/lib/crm/scopes";
import { createRepeatingTask, deleteSeries, skipOccurrence } from "@/lib/crm/task-series";
import { taskActivity } from "@/lib/crm/task-activity";
import { addTaskParticipants, archiveTask, createTask, getTask, updateTask } from "@/lib/crm/tasks";
import type { Task, UserActor, WorkspaceRole } from "@/lib/crm/types";
import { applyMigrationSql } from "@/lib/db/migration-sql";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, queryAsUser, resetDatabase, useServerlessPool } from "./helpers";
import { claimJob, pairMac } from "./agent-helpers";

const PROVENANCE = { operation: "test", source: "web" } as const;
const MIGRATION = "supabase/migrations/20270330100000_task_agent_getting_around.sql";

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

async function runJobs(taskId: string) {
  return sql<{ id: string; status: string; started_via: string | null }>(
    `select j.id, j.status, h.started_via from crm.ai_companion_jobs j
     join crm.assistant_conversations c on c.id = j.conversation_id
     left join crm.task_run_history h on h.job_id = j.id
     where c.task_id = $1 and j.task_run order by j.created_at`,
    [taskId],
  );
}

async function settle(check: () => Promise<boolean>, ms = 8_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

function refusal(code: string, message?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof CrmError, String(error));
    assert.equal(error.code, code);
    if (message) assert.equal(error.message, message);
    return true;
  };
}

function listed(tasks: Task[], id: string) {
  return tasks.some((item) => item.id === id);
}

async function runActivity(viewer: UserActor, taskId: string) {
  const items = await taskActivity(viewer, taskId);
  const runEvents = new Set((await sql<{ id: string }>("select id::text from crm.audit_events where entity_id = $1 and event_type = 'task.orbit_agent'", [taskId])).map((row) => row.id));
  return items
    .filter((item) => runEvents.has(item.id))
    .reverse()
    .map((item) => ({ who: item.who, askedBy: item.askedBy, text: item.text }));
}

before(async () => {
  await resetDatabase();
});

beforeEach(async () => {
  await sql("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
});

after(async () => {
  await getPool().end();
});

describe("Orbit Agent getting around", () => {
  let mark: UserActor;
  let sam: UserActor;
  let priya: UserActor;
  let ada: UserActor;
  let outsider: UserActor;
  let auth: AuthenticatedCompanion;
  let priyaAuth: AuthenticatedCompanion;

  before(async () => {
    mark = await createUser("around-mark@orbit.test", "Mark Ridgeon");
    sam = await join(await createUser("around-sam@orbit.test", "Sam Taylor"), mark, "member");
    priya = await join(await createUser("around-priya@orbit.test", "Priya Shah"), mark, "member");
    ada = await join(await createUser("around-ada@orbit.test", "Ada Admin"), mark, "admin");
    outsider = await createUser("around-out@orbit.test", "Olga Outside");
    auth = (await pairMac(mark)).auth;
    await pairMac(sam, "Sam's Mac");
    priyaAuth = (await pairMac(priya, "Priya's Mac")).auth;
    await pairMac(ada, "Ada's Mac");
    await pairMac(outsider, "Olga's Mac");
  });

  useServerlessPool();

  it("runs its migration twice", async () => {
    await applyMigrationSql(getAdminPool(), readFileSync(MIGRATION, "utf8"));
    await applyMigrationSql(getAdminPool(), readFileSync(MIGRATION, "utf8"));
    const forced = await sql<{ relname: string; relforcerowsecurity: boolean }>(
      "select relname, relforcerowsecurity from pg_class where relname in ('task_run_history', 'task_series_agent') order by relname",
    );
    assert.deepEqual(forced, [
      { relname: "task_run_history", relforcerowsecurity: true },
      { relname: "task_series_agent", relforcerowsecurity: true },
    ]);
  });

  it("lists and counts only what the viewer can see, and shows cards only to the run's owner", async () => {
    const shared = await task(priya, "Draft the Atlas renewal note", { ownerId: mark.userId });
    await addTaskParticipants(mark, shared.id, [sam.userId]);
    const hidden = await task(priya, "Priya's private follow-up");
    await handTaskToAgent(mark, shared.id);
    const work = await claimJob(auth);
    await work.open();
    assert.equal((await work.ask({ toolUseId: "around-card", toolName: "mcp__orbit__create_task", input: { title: "Book the call" } })).decision, null);
    await handTaskToAgent(priya, hidden.id);

    assert.equal((await countTaskViews(mark, { mine: true })).agent, 1, "a card waiting on Mark counts for him");
    assert.ok(listed((await getDueActions(mark, "agent", { mine: true })).tasks, shared.id));
    assert.ok(!listed((await getDueActions(mark, "agent", { mine: true })).tasks, hidden.id), "a colleague's private run never lists");
    assert.ok(!listed((await getDueActions(mark, "agent", { tagged: true })).tasks, hidden.id));

    const samSees = (await getDueActions(sam, "agent", { tagged: true })).tasks;
    assert.ok(listed(samSees, shared.id), "a tagged colleague sees the task is with Orbit Agent");
    assert.equal(samSees.find((item) => item.id === shared.id)?.withAgent?.state, "needs_you");
    assert.equal((await countTaskViews(sam, { tagged: true })).agent, 0, "only the run's owner is counted as waited on");
    assert.equal(await taskRunView(sam, shared.id), null, "colleagues never get the cards");
    await assert.rejects(answerTaskRunCard(sam, shared.id, "around-card", { approve: true }), refusal("forbidden"));

    for (const person of [ada, outsider]) {
      for (const scope of [{ mine: true }, { tagged: true }, {}]) {
        const tasks = (await getDueActions(person, "agent", scope)).tasks;
        assert.ok(!listed(tasks, shared.id) && !listed(tasks, hidden.id), "nobody outside the task sees it in the view");
        assert.equal((await countTaskViews(person, scope)).agent, 0);
      }
    }

    const answered = await answerTaskRunCard(mark, shared.id, "around-card", { approve: false });
    assert.equal(answered.find((card) => card.id === "around-card")?.status, "declined");
    await work.complete();
    await stopTaskRun(priya, hidden.id);
  });

  it("answers Looks done from the view only as the owner", async () => {
    const created = await task(mark, "Prep the Lumen pricing options");
    await addTaskParticipants(mark, created.id, [sam.userId]);
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    await work.open();
    await work.ask({ toolUseId: "done-ask", toolName: "mcp__orbit__update_task", input: { taskId: created.id, completed: true } });
    await work.complete();
    assert.equal((await getTask(mark, created.id)).withAgent?.state, "looks_done");
    assert.equal((await countTaskViews(mark, { mine: true })).agent, 1);
    await assert.rejects(closeTaskFromAgentOffer(sam, created.id), refusal("forbidden"));
    const closed = await closeTaskFromAgentOffer(mark, created.id);
    assert.ok(closed.completedAt);
    assert.equal((await countTaskViews(mark, { mine: true })).agent, 0);
    assert.ok(!listed((await getDueActions(mark, "agent", { mine: true })).tasks, created.id), "a closed task leaves the view");
  });

  it("hands over from the row menu only for the owner of an open task without a live run", async () => {
    const created = await task(priya, "Chase the Corvid invoice", { ownerId: mark.userId });
    await addTaskParticipants(mark, created.id, [sam.userId]);
    const current = await getTask(mark, created.id);
    assert.equal(rowHandable(current, mark.userId, false), true);
    for (const person of [sam, priya, ada]) assert.equal(rowHandable(current, person.userId, false), false);
    for (const person of [sam, priya]) await assert.rejects(handTaskToAgent(person, created.id), refusal("forbidden", ONLY_OWNER_RUN));
    await assert.rejects(handTaskToAgent(outsider, created.id), refusal("not_found"));
    await handTaskToAgent(mark, created.id);
    assert.equal(rowHandable(await getTask(mark, created.id), mark.userId, false), false, "a queued run hides Hand to Orbit Agent");
    assert.equal((await runJobs(created.id))[0].started_via, "panel");
    await stopTaskRun(mark, created.id);
    const done = await task(mark, "Already sorted");
    await updateTask(mark, done.id, { completed: true }, { provenance: PROVENANCE });
    assert.equal(rowHandable(await getTask(mark, done.id), mark.userId, false), false);
  });

  it("lets the assistant hand over only the owner's open tasks, and refuses it inside a task run", async () => {
    const created = await task(priya, "Write up the Halcyon call", { ownerId: mark.userId });
    assert.equal(((await runTool(priya, "hand_task_to_orbit_agent", { taskId: created.id })) as { error?: string }).error, ONLY_OWNER_RUN);
    assert.ok(((await runTool(sam, "hand_task_to_orbit_agent", { taskId: created.id })) as { error?: string }).error, "someone who can't see the task gets nothing");
    const strangers = (await runTool(outsider, "hand_task_to_orbit_agent", { taskId: created.id })) as { error?: string };
    assert.ok(strangers.error, "another workspace gets nothing");
    assert.equal((await runJobs(created.id)).length, 0);
    const handed = (await runTool(mark, "hand_task_to_orbit_agent", { taskId: created.id })) as { handed?: boolean; alreadyWithAgent?: boolean; state?: string };
    assert.deepEqual([handed.handed, handed.alreadyWithAgent, handed.state], [true, undefined, "queued"]);
    assert.equal((await runJobs(created.id))[0].started_via, "assistant");
    const event = await sql<{ source: string | null }>("select source from crm.audit_events where entity_id = $1 and event_type = 'task.orbit_agent' order by created_at desc limit 1", [created.id]);
    assert.equal(event[0]?.source, "assistant", "the activity shows the assistant did it");
    assert.deepEqual(await runActivity(sam, created.id).catch(() => null), null, "Sam can't see the task, so gets no activity");
    assert.deepEqual(await runActivity(priya, created.id), [{ who: "Orbit Agent", askedBy: "Mark Ridgeon", text: "Took this on" }], "never 'Orbit Agent handed this to Orbit Agent'");

    const again = (await runTool(mark, "hand_task_to_orbit_agent", { taskId: created.id })) as { handed?: boolean; alreadyWithAgent?: boolean; state?: string };
    assert.deepEqual([again.handed, again.alreadyWithAgent, again.state], [false, true, "queued"], "a live run is not handed over again");
    assert.equal((await runJobs(created.id)).length, 1);
    assert.equal((await runActivity(mark, created.id)).length, 1);
    await stopTaskRun(mark, created.id);
    assert.deepEqual((await runActivity(mark, created.id)).at(-1), { who: "Mark Ridgeon", askedBy: null, text: "Stopped Orbit Agent" });
    await handTaskToAgent(mark, created.id);
    assert.deepEqual((await runActivity(mark, created.id)).at(-1), { who: "Mark Ridgeon", askedBy: null, text: "Handed this to Orbit Agent" }, "from the panel it is the person who hands it over");

    const closed = await task(mark, "Closed already");
    await updateTask(mark, closed.id, { completed: true }, { provenance: PROVENANCE });
    assert.equal(((await runTool(mark, "hand_task_to_orbit_agent", { taskId: closed.id })) as { error?: string }).error, TASK_RUN_CLOSED);

    assert.equal(refusedInTaskRun("hand_task_to_orbit_agent", { taskId: created.id }), TASK_RUN_NO_HAND);
    const other = await task(mark, "Something to hand over");
    const work = await claimJob(auth);
    await work.open();
    const asked = await work.ask({ toolUseId: "hand-in-run", toolName: "mcp__orbit__hand_task_to_orbit_agent", input: { taskId: other.id } });
    assert.deepEqual(asked.decision, { behavior: "deny", message: JSON.stringify({ error: TASK_RUN_NO_HAND }) });
    const direct = await work.tool("hand-direct", "hand_task_to_orbit_agent", { taskId: other.id });
    assert.equal(direct.isError, true);
    assert.equal((await runJobs(other.id)).length, 0);
    await work.complete();
  });

  it("keeps each run's history for its owner only, after the job is pruned, and posts a summary once", async () => {
    const created = await task(priya, "Summarise the Northwind pilot", { ownerId: mark.userId });
    await addTaskParticipants(mark, created.id, [sam.userId]);
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    await work.open();
    await work.post({ kind: "step", key: "around-summary", text: "Pilot went well. Pricing is open." });
    assert.equal((await work.ask({ toolUseId: "history-card", toolName: "mcp__orbit__create_task", input: { title: "Send pricing" } })).decision, null);
    assert.equal(await taskRunView(priya, created.id), null, "the creator who isn't the run's owner gets no cards");
    await assert.rejects(answerTaskRunCard(priya, created.id, "history-card", { approve: true }), refusal("forbidden"));
    await answerTaskRunCard(mark, created.id, "history-card", { approve: false });
    await work.post({ kind: "step", key: "around-summary-2", text: "Pilot went well. Pricing is open." });
    await work.complete();
    await sql("delete from crm.ai_companion_jobs where id = $1", [work.job.id]);

    const runs = await taskRunHistory(mark, created.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].outcome, "done");
    assert.equal(runs[0].via, "panel");
    assert.equal(runs[0].summary?.text, "Pilot went well. Pricing is open.");
    assert.equal(runs[0].posted, false);
    assert.equal(runs[0].model, "Opus 5.6");
    await sql("update crm.task_run_history set model = 'claude/claude-opus-5-5' where job_id = $1", [work.job.id]);
    assert.equal((await taskRunHistory(mark, created.id))[0].model, "Opus 5.5", "a past run keeps the model it ran on");
    for (const person of [priya, sam, ada, outsider]) {
      assert.deepEqual(await taskRunHistory(person, created.id).catch(() => []), []);
      assert.equal((await queryAsUser(person.userId, "select job_id from crm.task_run_history where task_id = $1", [created.id])).length, 0);
      assert.equal(await taskRunView(person, created.id).catch(() => null), null);
    }
    for (const person of [priya, sam]) await assert.rejects(postTaskRunSummary(person, created.id, work.job.id), refusal("forbidden"));
    await postTaskRunSummary(mark, created.id, work.job.id);
    assert.equal((await taskRunHistory(mark, created.id))[0].posted, true);
    await assert.rejects(postTaskRunSummary(mark, created.id, work.job.id), refusal("conflict", SUMMARY_IN_DISCUSSION));
    const discussion = await readTaskDiscussion(sam, { taskId: created.id });
    assert.equal(discussion.messages?.length, 1);
    await assert.rejects(postTaskRunSummary(mark, created.id, "00000000-0000-4000-8000-000000000000"), refusal("not_found", NO_RUN_SUMMARY));
    const webhookRows = await sql<{ payload: string }>("select payload::text from crm.webhook_deliveries where payload::text like $1", ["%Pilot went well%"]);
    assert.equal(webhookRows.length, 0, "no summary text reaches webhooks");
  });

  it("hands each new repeat to Orbit Agent once, only for the owner, never for skipped or removed ones", async () => {
    const day = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    const first = (await createRepeatingTask(mark, { title: "Weekly pipeline review", dueAt: day }, { every: "day" })).body.task;
    await addTaskParticipants(mark, first.id, [sam.userId]);
    assert.equal(await seriesHandsToAgent(mark, first.id), false, "off by default");
    assert.equal(await seriesHandsToAgent(sam, first.id), null, "only the owner sees the option");
    await assert.rejects(setSeriesHandsToAgent(sam, first.id, true), refusal("forbidden"));
    await assert.rejects(setSeriesHandsToAgent(outsider, first.id, true), refusal("not_found"));
    assert.equal(await setSeriesHandsToAgent(mark, first.id, true), true);
    assert.equal((await runJobs(first.id)).length, 0, "turning it on hands over nothing already made");

    await updateTask(mark, first.id, { completed: true }, { provenance: PROVENANCE });
    const second = await sql<{ id: string }>("select id from crm.tasks where series_id = $1 and completed_at is null", [first.seriesId]);
    assert.equal(second.length, 1);
    const next = second[0].id;
    assert.ok(await settle(async () => (await runJobs(next)).length > 0), "the next one goes to Orbit Agent");
    assert.equal(await handOccurrenceToAgent(next), "skipped", "a second hand-over while queued makes nothing");
    const jobs = await runJobs(next);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].started_via, "repeats");
    assert.equal((await taskRunView(mark, next))?.state, "queued");
    assert.equal(await taskRunView(sam, next), null);
    assert.deepEqual(await runActivity(sam, next), [{ who: "Orbit Agent", askedBy: "Mark Ridgeon", text: "Took this on" }], "the activity says what happened, not the series setting");
    await stopTaskRun(mark, next);

    const seriesTasks = async () => (await sql("select id from crm.tasks where series_id = $1", [first.seriesId])).length;
    const madeBefore = await seriesTasks();
    const skipped = (await skipOccurrence(mark, { taskId: next })).body.task;
    assert.equal(skipped?.id ?? next, next);
    assert.equal(await seriesTasks(), madeBefore, "skipping makes no new one, and only a new one is handed over");
    assert.equal((await runJobs(next)).length, 1, "skipping moves the same one and starts nothing");

    await archiveTask(mark, next);
    assert.equal(await seriesTasks(), madeBefore, "removing this one moves the same one on and makes no new one");
    assert.equal((await runJobs(next)).length, 1, "removing this one moves it on and starts nothing");
    await deleteSeries(mark, next);
    assert.ok((await sql<{ archived_at: Date | null }>("select archived_at from crm.tasks where id = $1", [next]))[0].archived_at);
    assert.equal(await handOccurrenceToAgent(next), "skipped", "a deleted one is never handed over");

    const sams = (await createRepeatingTask(sam, { title: "Sam's standup notes", dueAt: day }, { every: "day" })).body.task;
    await addTaskParticipants(sam, sams.id, [mark.userId]);
    await assert.rejects(setSeriesHandsToAgent(mark, sams.id, true), refusal("forbidden"));
    await updateTask(sam, sams.id, { completed: true }, { provenance: PROVENANCE });
    const samNext = (await sql<{ id: string }>("select id from crm.tasks where series_id = $1 and completed_at is null", [sams.seriesId]))[0].id;
    assert.equal(await handOccurrenceToAgent(samNext), "skipped", "without the owner's option nothing is handed over");
    assert.equal((await runJobs(samNext)).length, 0);

    const reassign = (await createRepeatingTask(mark, { title: "Monthly numbers", dueAt: day }, { every: "day" })).body.task;
    await setSeriesHandsToAgent(mark, reassign.id, true);
    await updateTask(mark, reassign.id, { ownerId: priya.userId }, { provenance: PROVENANCE });
    await updateTask(priya, reassign.id, { completed: true }, { provenance: PROVENANCE });
    const markNext = (await sql<{ id: string }>("select id from crm.tasks where series_id = $1 and completed_at is null", [reassign.seriesId]))[0].id;
    assert.ok(await settle(async () => (await runJobs(markNext)).length > 0), "the next one is Mark's again, so it goes to his Orbit Agent");
    assert.deepEqual(
      (await sql<{ user_id: string }>("select distinct user_id from crm.assistant_conversations where task_id = $1", [markNext])).map((row) => row.user_id),
      [mark.userId],
    );
    await stopTaskRun(mark, markNext);
    await updateTask(mark, markNext, { ownerId: priya.userId }, { provenance: PROVENANCE });
    assert.equal(await handOccurrenceToAgent(markNext), "skipped", "once Priya owns it, Mark's option hands nothing over");
    assert.equal(await seriesHandsToAgent(priya, markNext), null, "the assignee of one handed-on repeat doesn't get the series option");
    await assert.rejects(setSeriesHandsToAgent(priya, markNext, true), refusal("forbidden"));
    assert.equal((await sql("select 1 from crm.assistant_conversations where task_id = $1 and user_id = $2", [markNext, priya.userId])).length, 0);
    void priyaAuth;
  });

  it("turning it off removes it from the whole chain", async () => {
    const day = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const first = (await createRepeatingTask(mark, { title: "Inbox zero", dueAt: day }, { every: "day" })).body.task;
    await setSeriesHandsToAgent(mark, first.id, true);
    const split = await sql<{ id: string }>(
      `insert into crm.task_series (workspace_id, title, starts_on, rule, ends, created_by_user_id, owner_id, split_from_id)
       select workspace_id, title, starts_on + 30, rule, ends, created_by_user_id, owner_id, id from crm.task_series where id = $1 returning id`,
      [first.seriesId],
    );
    await sql("insert into crm.task_series_agent (series_id, user_id) values ($1, $2)", [split[0].id, mark.userId]);
    assert.equal(await seriesHandsToAgent(mark, first.id), true);
    assert.equal(await setSeriesHandsToAgent(mark, first.id, false), false);
    assert.equal((await sql("select 1 from crm.task_series_agent where user_id = $1 and series_id in (select series_id from private.series_agent_chain($2))", [mark.userId, first.seriesId])).length, 0);
  });

  it("records a refused repeat for any failure, in plain words that don't reveal the series setting", async () => {
    const day = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString();
    const lena = await join(await createUser("around-lena@orbit.test", "Lena Park"), mark, "member");
    const hers = (await createRepeatingTask(lena, { title: "Lena's weekly report", dueAt: day }, { every: "day" })).body.task;
    await addTaskParticipants(lena, hers.id, [sam.userId]);
    assert.equal(await setSeriesHandsToAgent(lena, hers.id, true), true);
    await updateTask(lena, hers.id, { completed: true }, { provenance: PROVENANCE });
    const lenaNext = (await sql<{ id: string }>("select id from crm.tasks where series_id = $1 and completed_at is null", [hers.seriesId]))[0].id;
    const refusedLine = { who: "Orbit Agent", askedBy: "Lena Park", text: "Couldn't take this on" };
    assert.ok(await settle(async () => (await runActivity(sam, lenaNext)).length > 0), "a repeat whose owner has no Mac is recorded as refused");
    assert.deepEqual(await runActivity(sam, lenaNext), [refusedLine]);
    assert.equal(await handOccurrenceToAgent(lenaNext), "refused");
    assert.equal((await runJobs(lenaNext)).length, 0);

    const mine = (await createRepeatingTask(mark, { title: "Daily inbox sweep", dueAt: day }, { every: "day" })).body.task;
    await setSeriesHandsToAgent(mark, mine.id, true);
    await sql("create or replace function public.around_fail_task_runs() returns trigger language plpgsql as $$ begin raise exception 'Mac exploded'; end $$");
    await sql("drop trigger if exists around_fail_task_runs on crm.ai_companion_jobs");
    await sql("create trigger around_fail_task_runs before insert on crm.ai_companion_jobs for each row when (new.task_run) execute function public.around_fail_task_runs()");
    try {
      await updateTask(mark, mine.id, { completed: true }, { provenance: PROVENANCE });
      const markNext = (await sql<{ id: string }>("select id from crm.tasks where series_id = $1 and completed_at is null", [mine.seriesId]))[0].id;
      assert.ok(await settle(async () => (await runActivity(mark, markNext)).length > 0), "an unexpected error is recorded as refused too");
      assert.deepEqual(await runActivity(mark, markNext), [{ ...refusedLine, askedBy: "Mark Ridgeon" }]);
      assert.equal(await handOccurrenceToAgent(markNext), "refused");
      assert.equal((await runJobs(markNext)).length, 0);
    } finally {
      await sql("drop trigger if exists around_fail_task_runs on crm.ai_companion_jobs");
      await sql("drop function if exists public.around_fail_task_runs()");
    }
  });

  it("gives a repeat the previous one's summary only when the same person owns it", async () => {
    const day = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    const first = (await createRepeatingTask(mark, { title: "Daily lead triage", dueAt: day }, { every: "day" })).body.task;
    await handTaskToAgent(mark, first.id);
    const work = await claimJob(auth);
    await work.open();
    await work.post({ kind: "step", key: "triage-summary", text: "Triaged four leads; two need calls." });
    await work.complete();
    await updateTask(mark, first.id, { completed: true }, { provenance: PROVENANCE });
    const next = (await sql<{ id: string }>("select id from crm.tasks where series_id = $1 and completed_at is null", [first.seriesId]))[0].id;
    assert.match(await taskRunContext(mark, next, "around-fence"), /Triaged four leads; two need calls\./, "the same owner gets the previous summary");
    await updateTask(mark, next, { ownerId: priya.userId }, { provenance: PROVENANCE });
    assert.doesNotMatch(await taskRunContext(priya, next, "around-fence"), /Triaged four leads/, "a new owner never gets someone else's summary");
  });

  it("lists Needs you first and keeps ended and finished runs for 14 days, finished ones for the owner only", async () => {
    const finished = await task(mark, "Finished pricing note");
    await addTaskParticipants(mark, finished.id, [sam.userId]);
    await handTaskToAgent(mark, finished.id);
    const done = await claimJob(auth);
    await done.open();
    await done.post({ kind: "step", key: "finished-summary", text: "Drafted the pricing note." });
    await done.complete();

    const oldStop = await task(mark, "Stopped long ago");
    await handTaskToAgent(mark, oldStop.id);
    await stopTaskRun(mark, oldStop.id);
    const newStop = await task(mark, "Stopped just now");
    await handTaskToAgent(mark, newStop.id);
    await stopTaskRun(mark, newStop.id);
    await sql("update crm.task_agent_runs set changed_at = now() - interval '15 days' where task_id = $1", [oldStop.id]);

    const waiting = await task(mark, "Waiting on Mark");
    await handTaskToAgent(mark, waiting.id);
    const asking = await claimJob(auth);
    await asking.open();
    await asking.ask({ toolUseId: "view-card", toolName: "mcp__orbit__create_task", input: { title: "Call Lumen" } });
    const queued = await task(mark, "Queued behind");
    await handTaskToAgent(mark, queued.id);

    const view = (await getDueActions(mark, "agent", { mine: true })).tasks;
    const at = (id: string) => view.findIndex((item) => item.id === id);
    assert.equal(view[0]?.id, waiting.id, "Needs you sorts first");
    assert.ok(at(queued.id) > at(waiting.id));
    assert.ok(at(newStop.id) >= 0, "a recent ended run stays");
    assert.equal(at(oldStop.id), -1, "an ended run older than 14 days leaves the view");
    assert.ok(at(finished.id) > at(queued.id), "a finished run stays, after the live ones");
    assert.equal(view[at(finished.id)].withAgent?.state, "done");
    assert.equal((await getTask(mark, finished.id)).withAgent ?? null, null, "Finished shows only in this view");

    for (const scope of [{ tagged: true }, {}]) assert.ok(!listed((await getDueActions(sam, "agent", scope)).tasks, finished.id), "colleagues get nothing from history");

    await updateTask(mark, finished.id, { ownerId: priya.userId }, { provenance: PROVENANCE });
    assert.ok(!listed((await getDueActions(mark, "agent")).tasks, finished.id), "the old owner's history doesn't keep a reassigned task");
    assert.ok(!listed((await getDueActions(priya, "agent")).tasks, finished.id), "nor does it show to the new owner");
    await updateTask(priya, finished.id, { ownerId: mark.userId }, { provenance: PROVENANCE });
    assert.ok(listed((await getDueActions(mark, "agent")).tasks, finished.id));
    await sql("update crm.task_run_history set ended_at = now() - interval '15 days' where task_id = $1", [finished.id]);
    assert.ok(!listed((await getDueActions(mark, "agent")).tasks, finished.id), "a finished run older than 14 days leaves the view");

    await answerTaskRunCard(mark, waiting.id, "view-card", { approve: false });
    await asking.complete();
    await stopTaskRun(mark, queued.id);
  });

  it("keeps other workspaces out of the view", async () => {
    const theirs = await task(outsider, "Olga's task");
    await handTaskToAgent(outsider, theirs.id);
    assert.ok(!listed((await getDueActions(mark, "agent")).tasks, theirs.id));
    assert.equal((await countTaskViews(mark)).agent, 0);
    await stopTaskRun(outsider, theirs.id);
  });
});
