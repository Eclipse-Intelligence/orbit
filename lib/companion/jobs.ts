import { EXPIRED, STOPPED_ON_MAC, TASK_RUN_AGENT_VERSION, failureReply, type AgentProvider, type BackgroundWork, type CompanionEnding, type CompanionJob, type CompanionRequest, type CompanionSource, type CompanionToolResult, type GrantedPermission } from "@/companion/src/protocol";
import { findTool, isWriteCall, runTool, toolJson } from "@/lib/assistant/tools";
import { untrustedToken } from "@/lib/assistant/untrusted";
import { notifyTaskRunEndedLater, refusedInTaskRun } from "@/lib/assistant/task-run-guard";
import { agentDid, recordRunsEnded, recordTaskRunInDb, type EndedRun, type TaskRunChange } from "@/lib/assistant/task-run-events";
import { after } from "next/server";
import { versionBefore } from "@/companion/src/release";
import { actorFor, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

const POLL_MS = 1_500;
const QUEUE_EXPIRY = "20 minutes";
export const EMAIL_QUEUE_EXPIRY = "24 hours";
export const TASK_QUEUE_EXPIRY = "24 hours";
const SILENT_LIMIT = "3 minutes";
const UNOPENED_AFTER = "30 seconds";
const WIND_DOWN = "45 seconds";
const KEEP_FINISHED = "1 day";
export const CUT_OFF_REPLY = "The answer was cut off. Ask me to continue.";
export const ORBIT_NOTICE_MODEL = "orbit-notice";

export { failureReply };

export const EXPIRED_MESSAGE = "Orbit Agent on your Mac didn't respond. Say \"try again\".";
export const LOST_MESSAGE = "Orbit Agent on your Mac stopped. Check it's running, then say \"try again\".";
export const NEEDS_APPROVAL = "Changes need the user's approval in Orbit.";

type ToolEvent = { type: "tool"; id: string; name: string; label: string; status: "running" | "done" };

type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

type JobState = {
  status: JobStatus;
  events: ToolEvent[];
  result: { messageIds: string[] } | null;
  error: string | null;
  draft: string | null;
  background: BackgroundWork | null;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const QUEUE_LIMIT = `(case when j.task_run then interval '${TASK_QUEUE_EXPIRY}' when j.agent_mail_id is null then interval '${QUEUE_EXPIRY}' else interval '${EMAIL_QUEUE_EXPIRY}' end)`;

export type EndReason = "stopped" | "expired" | "lost";

export const WAITING_ON_CARD = `exists (
  select 1 from crm.assistant_messages wm, jsonb_array_elements(wm.actions) wcard
  where wm.companion_job_id = j.id and wm.actions is not null
    and wcard -> 'agent' ->> 'jobId' = j.id::text
    and wcard ->> 'status' <> 'expired'
    and coalesce(wcard -> 'agent' ->> 'delivered', 'false') <> 'true'
    and (not j.task_run or wcard ->> 'status' = 'pending')
)`;

async function closeJobs(db: Db, actor: UserActor, conversationIds: string[], message: string) {
  for (const conversationId of new Set(conversationIds)) {
    await db.query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, model)
       select c.id, c.workspace_id, $2, 'assistant', $3, $4 from crm.assistant_conversations c where c.id = $1`,
      [conversationId, actor.userId, message, ORBIT_NOTICE_MODEL],
    );
    await db.query("update crm.assistant_conversations set updated_at = now() where id = $1", [conversationId]);
  }
}

export async function expireAgentCards(db: Db, scope: { jobIds?: string[]; conversationId?: string }) {
  const jobIds = scope.jobIds ?? null;
  if (jobIds && jobIds.length === 0) return;
  await db.query(
    `update crm.assistant_messages m set actions = (
       select jsonb_agg(
         case when card ? 'agent' and card ->> 'status' = 'pending' and ($1::text[] is null or card -> 'agent' ->> 'jobId' = any($1::text[]))
           then card || jsonb_build_object('status', 'expired', 'result', $3::text)
           else card end
         order by position)
       from jsonb_array_elements(m.actions) with ordinality as entry(card, position)
     )
     where m.actions @> '[{"status":"pending"}]'::jsonb
       and ($1::text[] is null or m.companion_job_id = any($1::uuid[]))
       and ($2::uuid is null or m.conversation_id = $2)`,
    [jobIds, scope.conversationId ?? null, EXPIRED],
  );
}

type Expired = { conversationId: string; workspaceId: string; jobId: string; taskRun: boolean };

type EndedRow = { id: string; conversation_id: string; workspace_id: string; task_run: boolean; end_reason?: string | null };

export const TASK_RUNS_AT_ONCE = 3;

export const REQUEUE = "status = 'queued', requeued_at = now(), queued_at = now(), post_seq = 0, draft = null, background = null, interrupt_at = null";

const REQUEUE_ELSEWHERE = `${REQUEUE}, companion_id = null`;

const QUEUED_SINCE = "coalesce(j.queued_at, j.created_at)";

export const STALE_JOB = `(
  (j.status = 'queued' and ${QUEUED_SINCE} < now() - ${QUEUE_LIMIT})
  or (j.status = 'running' and j.updated_at < now() - interval '${SILENT_LIMIT}' and not ${WAITING_ON_CARD})
)`;

const WAITING_FOR_SLOT = `w.user_id = $1 and w.task_run and w.status = 'queued'
  and coalesce(w.queued_at, w.created_at) < now() - interval '1 hour'
  and (select count(*) from crm.ai_companion_jobs r where r.user_id = w.user_id and r.task_run and r.status = 'running' and r.finished_at is null) >= ${TASK_RUNS_AT_ONCE}`;
const QUEUED_STALE = `j.user_id = $1 and j.status = 'queued' and ${QUEUED_SINCE} < now() - ${QUEUE_LIMIT}`;
const RUNNING_STALE = `j.user_id = $1 and j.status = 'running' and j.finished_at is null and j.updated_at < now() - interval '${SILENT_LIMIT}'`;
const QUEUED_END_REASON = "case when j.task_run and j.claimed_at is not null then 'lost' else 'expired' end";

function endedOf(rows: EndedRow[]): Expired[] {
  return rows.map((row) => ({ conversationId: row.conversation_id, workspaceId: row.workspace_id, jobId: row.id, taskRun: row.task_run }));
}

async function expireStale(db: Db, actor: UserActor, except: string | null = null): Promise<Expired[]> {
  await lockConversationsOf(db, `((${QUEUED_STALE}) or (${RUNNING_STALE})) and j.conversation_id is distinct from $2::uuid`, [actor.userId, except]);
  await db.query(
    `update crm.ai_companion_jobs j set queued_at = now()
     where j.id in (select w.id from crm.ai_companion_jobs w where ${WAITING_FOR_SLOT} order by w.id for update skip locked)`,
    [actor.userId],
  );
  const expired = await db.query<EndedRow>(
    `update crm.ai_companion_jobs j set status = 'cancelled', finished_at = now(), end_reason = ${QUEUED_END_REASON}
     where ${QUEUED_STALE}
       and j.conversation_id is distinct from $2::uuid
     returning j.id, j.conversation_id, j.workspace_id, j.task_run, j.end_reason`,
    [actor.userId, except],
  );
  await closeJobs(db, actor, expired.rows.filter((row) => row.end_reason === "expired").map((row) => row.conversation_id), EXPIRED_MESSAGE);
  await closeJobs(db, actor, expired.rows.filter((row) => row.end_reason === "lost").map((row) => row.conversation_id), LOST_MESSAGE);
  await db.query(
    `update crm.ai_companion_jobs j set ${REQUEUE}
     where ${RUNNING_STALE} and j.task_run
       and not ${WAITING_ON_CARD}
       and j.conversation_id is distinct from $2::uuid`,
    [actor.userId, except],
  );
  const lost = await db.query<EndedRow>(
    `update crm.ai_companion_jobs j set status = 'cancelled', finished_at = now(), end_reason = 'lost'
     where ${RUNNING_STALE} and not j.task_run
       and not ${WAITING_ON_CARD}
       and j.conversation_id is distinct from $2::uuid
     returning j.id, j.conversation_id, j.workspace_id, j.task_run`,
    [actor.userId, except],
  );
  await expireAgentCards(db, { jobIds: lost.rows.map((row) => row.id) });
  await closeJobs(db, actor, lost.rows.map((row) => row.conversation_id), LOST_MESSAGE);
  return endedOf([...expired.rows, ...lost.rows]);
}

function recordRunsEndedLater(runs: EndedRun[], actor: UserActor) {
  const work = () => recordRunsEnded(runs, { action: "offline" }, actor).catch(() => undefined);
  try {
    after(work);
  } catch {
    void work();
  }
}

function answerLater(actor: UserActor, expired: Expired[]) {
  if (expired.length === 0) return;
  notifyTaskRunEndedLater(actor, expired.map((row) => row.conversationId));
  const runs = expired.filter((row) => row.taskRun).map((row) => ({ userId: actor.userId, workspaceId: row.workspaceId, conversationId: row.conversationId }));
  if (runs.length > 0) recordRunsEndedLater(runs, actor);
  void import("@/lib/assistant/chat")
    .then(async ({ continueSteersLater }) => {
      const seen = new Set<string>();
      for (const { conversationId, workspaceId } of expired) {
        if (seen.has(conversationId)) continue;
        seen.add(conversationId);
        const owner = workspaceId === actor.workspaceId ? actor : await actorFor(actor.userId, workspaceId).catch(() => null);
        if (owner) continueSteersLater(owner, conversationId);
      }
    })
    .catch(() => undefined);
}

async function pruneFinished(actor: UserActor) {
  await withActor(actor, (db) =>
    db.query(
      `delete from crm.ai_companion_jobs
       where user_id = $1 and status in ('done', 'failed', 'cancelled') and coalesce(finished_at, updated_at) < now() - interval '${KEEP_FINISHED}'`,
      [actor.userId],
    ),
  ).catch(() => undefined);
}

export async function expireStaleJobs(actor: UserActor, except: string | null = null) {
  answerLater(actor, await withActor(actor, (db) => expireStale(db, actor, except)));
}

export async function expireStaleConversationJobs(actor: UserActor, conversationId: string) {
  const stale = await withActor(actor, async (db) => {
    const result = await db.query<{ stale: boolean }>(
      `select exists (
         select 1 from crm.ai_companion_jobs j
         where j.user_id = $1 and j.conversation_id = $2 and j.finished_at is null
           and ${STALE_JOB}
       ) as stale`,
      [actor.userId, conversationId],
    );
    return result.rows[0]?.stale === true;
  });
  if (stale) await expireStaleJobs(actor);
}

export type JobSwitches = { multiWorkspace?: boolean; eclipse?: boolean; linear?: boolean; clickup?: boolean; mcp?: boolean };

const NO_SWITCHES: JobSwitches = { multiWorkspace: false, eclipse: false, linear: false, clickup: false, mcp: false };

export async function cancelConversationJobs(db: Db, conversationId: string) {
  await lockConversation(db, conversationId);
  const cancelled = await db.query<{ id: string; task_run: boolean }>(
    `update crm.ai_companion_jobs set status = 'cancelled', finished_at = now(), end_reason = 'stopped'
     where conversation_id = $1 and status in ('queued', 'running') and finished_at is null returning id, task_run`,
    [conversationId],
  );
  await expireAgentCards(db, { jobIds: cancelled.rows.map((row) => row.id) });
  return cancelled.rows;
}

export class StoppedConversation extends Error {
  constructor() {
    super("This chat was stopped after its last message.");
  }
}

export const STOPPED_SINCE_MESSAGE = `coalesce(c.stopped_at >= (
  select max(sm.created_at) from crm.assistant_messages sm where sm.conversation_id = c.id and sm.role = 'user' and sm.steering is null
), false)`;

export async function enqueueCompanionJob(
  actor: UserActor,
  conversationId: string,
  request: Omit<CompanionRequest, "granted">,
  options: JobOptions = {},
) {
  await pruneFinished(actor);
  const expired = await withActor(actor, (db) => expireStale(db, actor, conversationId));
  answerLater(actor, expired);
  const { id } = await withActor(actor, async (db) => {
    const stopped = await db.query<{ stopped: boolean }>(`select ${STOPPED_SINCE_MESSAGE} as stopped from crm.assistant_conversations c where c.id = $1 for update`, [conversationId]);
    if (stopped.rows[0]?.stopped) throw new StoppedConversation();
    return insertCompanionJob(db, actor, conversationId, request, options);
  });
  return id;
}

export type JobOptions = { agentMailId?: string | null; switches?: JobSwitches; taskRun?: boolean };

export async function insertCompanionJob(db: Db, actor: UserActor, conversationId: string, request: Omit<CompanionRequest, "granted">, options: JobOptions = {}) {
  await cancelConversationJobs(db, conversationId);
  const result = await db.query<{ id: string }>(
    `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, agent_mail_id, task_run)
     values ($1, $2, $3, $4::jsonb || jsonb_build_object('switches', $6::jsonb), $5, $7) returning id`,
    [actor.workspaceId, actor.userId, conversationId, JSON.stringify(request), options.agentMailId ?? null, JSON.stringify(options.switches ?? NO_SWITCHES), options.taskRun === true],
  );
  return { id: result.rows[0].id };
}

export async function readCompanionJob(actor: UserActor, jobId: string): Promise<JobState> {
  return withActor(actor, async (db) => {
    const result = await db.query<JobState>(
      "select status, events, result, error, draft, case when status = 'running' then background end as background from crm.ai_companion_jobs where id = $1 and user_id = $2",
      [jobId, actor.userId],
    );
    if (!result.rows[0]) throw notFound("request");
    return result.rows[0];
  });
}

export async function companionBusy(actor: UserActor, exceptJobId: string) {
  const { busy, expired } = await withActor(actor, async (db) => {
    const expired = await expireStale(db, actor);
    const result = await db.query<{ busy: boolean }>(
      `select exists (
         select 1 from crm.ai_companion_jobs j
         join crm.ai_companions c on c.id = j.companion_id and c.revoked_at is null
         where j.user_id = $1 and j.id <> $2
           and (
             (j.status = 'running' and j.finished_at is null and j.updated_at > now() - interval '${SILENT_LIMIT}')
             or (j.status = 'cancelled' and j.finished_at > now() - interval '${WIND_DOWN}' and c.last_seen_at > now() - interval '${SILENT_LIMIT}')
           )
       ) as busy`,
      [actor.userId, exceptJobId],
    );
    return { busy: result.rows[0]?.busy === true, expired };
  });
  answerLater(actor, expired);
  return busy;
}

export async function companionWorking(actor: UserActor) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ working: boolean }>(
      `select exists (
         select 1 from crm.ai_companion_jobs j
         join crm.ai_companions c on c.id = j.companion_id and c.revoked_at is null
         where j.user_id = $1 and j.status = 'running' and j.finished_at is null
           and (j.updated_at > now() - interval '${SILENT_LIMIT}' or ${WAITING_ON_CARD})
       ) as working`,
      [actor.userId],
    );
    return result.rows[0]?.working === true;
  });
}

export async function cancelCompanionJob(actor: UserActor, jobId: string, reason: EndReason = "stopped") {
  await withActor(actor, async (db) => {
    await lockJobConversation(db, jobId, actor.userId);
    const cancelled = await db.query<{ id: string }>(
      "update crm.ai_companion_jobs set status = 'cancelled', finished_at = now(), end_reason = $2 where id = $1 and status in ('queued', 'running') and finished_at is null returning id",
      [jobId, reason],
    );
    await expireAgentCards(db, { jobIds: cancelled.rows.map((row) => row.id) });
  });
}

function grantedFrom(value: unknown): GrantedPermission[] {
  return Array.isArray(value) ? (value as GrantedPermission[]) : [];
}

export async function lockConversation(db: Db, conversationId: string) {
  await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [conversationId]);
}

export async function lockJobConversation(db: Db, jobId: string, userId: string) {
  const found = await db.query<{ conversation_id: string }>("select conversation_id from crm.ai_companion_jobs where id = $1 and user_id = $2", [jobId, userId]);
  if (found.rows[0]) await lockConversation(db, found.rows[0].conversation_id);
}

async function lockConversationsOf(db: Db, jobFilter: string, values: unknown[]) {
  await db.query(
    `select 1 from crm.assistant_conversations c
     where c.id in (select j.conversation_id from crm.ai_companion_jobs j where ${jobFilter})
     order by c.id for update`,
    values,
  );
}

export function runsTasks(version: string | null) {
  return !versionBefore(version, TASK_RUN_AGENT_VERSION);
}

const REHANDED = `j.user_id = $1 and j.companion_id = $2 and j.status = 'running' and j.finished_at is null and j.post_seq = 0
  and j.updated_at = j.claimed_at and j.claimed_at < now() - interval '${UNOPENED_AFTER}'`;
const CLAIMABLE = `j.user_id = $1 and j.status = 'queued' and not j.task_run`;
const RUNNING_TASK_RUNS = `(select count(*) from crm.ai_companion_jobs r where r.user_id = $1 and r.task_run and r.status = 'running' and r.finished_at is null)`;
const TASK_CLAIMABLE = `j.user_id = $1 and j.status = 'queued' and j.task_run and $3
  and ${RUNNING_TASK_RUNS} < ${TASK_RUNS_AT_ONCE}
  and not exists (
    select 1 from crm.ai_companion_jobs e
    where e.user_id = $1 and e.task_run and e.status = 'queued' and (e.created_at, e.id) < (j.created_at, j.id)
  )`;

export async function lockTaskRunClaims(db: Db, userId: string) {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`task-run-claim|${userId}`]);
}

async function claim(auth: AuthenticatedCompanion): Promise<CompanionJob | null> {
  const expired = await withActor(auth.actor, (db) => expireStale(db, auth.actor));
  const { job } = await withActor(auth.actor, async (db) => {
    const values = [auth.actor.userId, auth.companionId, runsTasks(auth.version)];
    const candidate = await db.query<{ id: string; conversation_id: string; task_run: boolean }>(
      `select id, conversation_id, task_run from (
         (select j.id, j.conversation_id, j.task_run, 0 as rank, j.claimed_at as at from crm.ai_companion_jobs j where ${REHANDED} order by j.claimed_at limit 1)
         union all
         (select j.id, j.conversation_id, j.task_run, 1 as rank, j.created_at as at from crm.ai_companion_jobs j where ${CLAIMABLE} order by j.created_at limit 1)
         union all
         (select j.id, j.conversation_id, j.task_run, 1 as rank, j.created_at as at from crm.ai_companion_jobs j where ${TASK_CLAIMABLE} order by j.created_at, j.id limit 1)
       ) picked order by rank, at limit 1`,
      values,
    );
    const pick = candidate.rows[0];
    if (!pick) return { job: null };
    if (pick.task_run) await lockTaskRunClaims(db, auth.actor.userId);
    await lockConversation(db, pick.conversation_id);
    const result = await db.query<{ id: string; conversation_id: string; request: Omit<CompanionRequest, "granted">; session_id: string | null; session_pending: boolean; granted: unknown; clears: boolean; task_run: boolean }>(
      `with claimed as (
         update crm.ai_companion_jobs j set status = 'running', companion_id = $2, claimed_at = now(), background = null, interrupt_at = null
         where j.id = $4 and ((${REHANDED}) or (${CLAIMABLE}) or (${TASK_CLAIMABLE}))
         returning j.id, j.conversation_id, j.request - 'switches' as request, j.agent_mail_id, j.task_run
       )
       select claimed.id, claimed.conversation_id, claimed.request, claimed.task_run, c.agent_session_id as session_id, c.agent_session_pending as session_pending,
         case when claimed.task_run then coalesce((select s.rules from crm.task_run_settings s where s.user_id = $1), '[]'::jsonb) else c.agent_rules end as granted,
         (claimed.agent_mail_id is null and claimed.request ->> 'provider' = 'codex' and exists (
           select 1 from crm.assistant_messages last
           where last.id = (
             select m.id from crm.assistant_messages m
             where m.conversation_id = claimed.conversation_id and m.role = 'user' and m.steering is distinct from 'waiting'
             order by m.seq desc limit 1
           )
             and coalesce(jsonb_array_length(last.files), 0) = 0
             and lower(btrim(last.content)) in ('/clear', '/new')
         )) as clears
       from claimed join crm.assistant_conversations c on c.id = claimed.conversation_id`,
      [...values, pick.id],
    );
    const row = result.rows[0];
    return {
      job: row
        ? {
            id: row.id,
            conversationId: row.conversation_id,
            sessionId: row.session_id,
            ...(row.session_pending ? { sessionPending: true } : {}),
            ...(row.clears ? { clearsThread: true } : {}),
            ...(row.task_run ? { taskRun: true as const } : {}),
            request: { ...row.request, granted: grantedFrom(row.granted) },
          }
        : null,
    };
  });
  answerLater(auth.actor, expired);
  return job;
}

const REATTACHABLE = "status = 'queued' and task_run and requeued_at is not null and finished_at is null and companion_id = $3";

async function reattach(auth: AuthenticatedCompanion, jobId: string) {
  await withActor(auth.actor, async (db) => {
    await lockJobConversation(db, jobId, auth.actor.userId);
    await db.query(`update crm.ai_companion_jobs set status = 'running' where id = $1 and user_id = $2 and ${REATTACHABLE}`, [jobId, auth.actor.userId, auth.companionId]);
  });
}

export async function taskRunLine(db: Db, userId: string, jobId: string) {
  const found = await db.query<{ running: number; ahead: number }>(
    `select ${RUNNING_TASK_RUNS.replaceAll("$1", "$2")}::int as running,
       (select count(*)::int from crm.ai_companion_jobs e
        where e.user_id = $2 and e.task_run and e.status = 'queued' and (e.created_at, e.id) < (j.created_at, j.id)) as ahead
     from crm.ai_companion_jobs j where j.id = $1 and j.status = 'queued'`,
    [jobId, userId],
  );
  const row = found.rows[0];
  if (!row) return null;
  return row.running >= TASK_RUNS_AT_ONCE || row.ahead > 0 ? row.ahead + 1 : null;
}

export async function companionForJob(auth: AuthenticatedCompanion, jobId: string): Promise<AuthenticatedCompanion> {
  if (!isUuid(jobId)) throw notFound("request");
  const found = await withActor(auth.actor, async (db) => {
    const result = await db.query<{ workspace_id: string; requeued: boolean }>(
      `select workspace_id, (${REATTACHABLE}) as requeued from crm.ai_companion_jobs where id = $1 and user_id = $2`,
      [jobId, auth.actor.userId, auth.companionId],
    );
    return result.rows[0] ?? null;
  });
  if (!found) throw notFound("request");
  if (found.requeued) await reattach(auth, jobId);
  const workspaceId = found.workspace_id;
  if (workspaceId === auth.actor.workspaceId) return auth;
  const actor = await actorFor(auth.actor.userId, workspaceId);
  if (!actor) throw notFound("request");
  return { ...auth, actor };
}

export const IDLE_RETRY_MS = 10_000;
const BUSY_WINDOW = "3 minutes";

export async function companionExpectingWork(auth: AuthenticatedCompanion) {
  return withActor(auth.actor, async (db) => {
    const result = await db.query<{ busy: boolean }>(
      `select exists (
         select 1 from crm.ai_companion_jobs
         where user_id = $1 and greatest(created_at, coalesce(claimed_at, created_at), coalesce(finished_at, created_at)) > now() - interval '${BUSY_WINDOW}'
       ) or exists (
         select 1 from crm.assistant_messages
         where user_id = $1 and role = 'user' and created_at > now() - interval '${BUSY_WINDOW}'
       ) as busy`,
      [auth.actor.userId],
    );
    return result.rows[0]?.busy ?? false;
  });
}

export async function nextCompanionJob(auth: AuthenticatedCompanion, waitMs: number) {
  const until = Date.now() + waitMs;
  for (;;) {
    const job = await claim(auth);
    if (job || Date.now() + POLL_MS > until) return job;
    await sleep(POLL_MS);
  }
}

export type RunningJob = {
  status: JobStatus;
  companion_id: string | null;
  conversation_id: string;
  switches: JobSwitches | null;
  agent_mail_id: string | null;
  finished: boolean;
  provider: AgentProvider;
  system: string | null;
  steady: boolean;
  task_run: boolean;
  requeued_at: Date | null;
};

const JOB_COLUMNS =
  "status, companion_id, conversation_id, request -> 'switches' as switches, agent_mail_id, finished_at is not null as finished, coalesce(request ->> 'provider', 'claude') as provider, request ->> 'system' as system, coalesce((request ->> 'steady')::boolean, true) as steady, task_run, requeued_at";

function checkRunning(auth: AuthenticatedCompanion, job: RunningJob | undefined) {
  if (!job || job.companion_id !== auth.companionId) throw notFound("request");
  if (job.status !== "running" || job.finished) throw new CrmError("conflict", "That request was cancelled.", 409);
  return job;
}

export async function runningJob(auth: AuthenticatedCompanion, jobId: string) {
  if (!isUuid(jobId)) throw notFound("request");
  const job = await withActor(auth.actor, async (db) => {
    const result = await db.query<RunningJob>(`select ${JOB_COLUMNS} from crm.ai_companion_jobs where id = $1 and user_id = $2`, [jobId, auth.actor.userId]);
    return result.rows[0];
  });
  return checkRunning(auth, job);
}

export async function companionJob(auth: AuthenticatedCompanion, jobId: string) {
  if (!isUuid(jobId)) throw notFound("request");
  const job = await withActor(auth.actor, async (db) => {
    const result = await db.query<RunningJob>(`select ${JOB_COLUMNS} from crm.ai_companion_jobs where id = $1 and user_id = $2`, [jobId, auth.actor.userId]);
    return result.rows[0];
  });
  if (!job || job.companion_id !== auth.companionId) throw notFound("request");
  return job;
}

export async function lockRunningJob(db: Db, auth: AuthenticatedCompanion, jobId: string) {
  if (!isUuid(jobId)) throw notFound("request");
  const result = await db.query<RunningJob & { post_seq: number }>(
    `select ${JOB_COLUMNS}, post_seq from crm.ai_companion_jobs where id = $1 and user_id = $2 for update`,
    [jobId, auth.actor.userId],
  );
  return checkRunning(auth, result.rows[0]) as RunningJob & { post_seq: number };
}

export async function companionJobConversation(auth: AuthenticatedCompanion, jobId: string) {
  const job = await runningJob(auth, jobId);
  return { conversationId: job.conversation_id, email: Boolean(job.agent_mail_id) };
}

export async function addEvents(db: Db, jobId: string, events: ToolEvent[]) {
  if (events.length === 0) return;
  await db.query("update crm.ai_companion_jobs set events = events || $2::jsonb where id = $1", [jobId, JSON.stringify(events)]);
}

function parseArgs(raw: string) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function decidedWrite(auth: AuthenticatedCompanion, jobId: string, conversationId: string, toolUseId: string, toolName: string): Promise<CompanionToolResult | null> {
  return withActor(auth.actor, async (db) => {
    const found = await db.query<{ status: string; behavior: string | null; called: string | null; content: string | null; position: string | null }>(
      `select card ->> 'status' as status, card -> 'agent' -> 'decision' ->> 'behavior' as behavior, card -> 'agent' -> 'call' ->> 'name' as called, r.content, r.seq::text as position
       from crm.assistant_messages m
       cross join lateral jsonb_array_elements(m.actions) card
       left join crm.assistant_messages r on r.conversation_id = m.conversation_id and r.agent_key = 'result:' || $3
       where m.conversation_id = $1 and m.actions is not null and card ->> 'id' = $3 and card -> 'agent' ->> 'jobId' = $2
       limit 1`,
      [conversationId, jobId, toolUseId],
    );
    const row = found.rows[0];
    if (!row || row.behavior !== "allow" || (row.status !== "done" && row.status !== "failed") || row.content === null) return null;
    if (!row.called || findTool(row.called)?.name !== findTool(toolName)?.name) return null;
    await db.query("update crm.assistant_conversations set agent_watermark = greatest(agent_watermark, $2::bigint) where id = $1", [conversationId, row.position]);
    return { content: row.content, isError: row.status === "failed" };
  });
}

export async function runCompanionTool(auth: AuthenticatedCompanion, jobId: string, call: { id: string; name: string; arguments: string }): Promise<CompanionToolResult> {
  const job = await runningJob(auth, jobId);
  const tool = findTool(call.name);
  if (!tool) return { content: toolJson({ error: `There is no tool called ${call.name}.` }), isError: true };
  const args = parseArgs(call.arguments);
  const refusedInRun = job.task_run ? refusedInTaskRun(call.name, args) : null;
  if (refusedInRun) return { content: toolJson({ error: refusedInRun }), isError: true };
  if (isWriteCall(call.name, args)) {
    const stored = call.id ? await decidedWrite(auth, jobId, job.conversation_id, call.id.slice(0, 200), call.name) : null;
    return stored ?? { content: toolJson({ error: NEEDS_APPROVAL }), isError: true };
  }
  const switches = { ...NO_SWITCHES, ...(job.switches ?? {}) };
  const output = (await runTool(auth.actor, call.name, args, {
    fence: untrustedToken(),
    multiWorkspace: switches.multiWorkspace === true,
    eclipse: switches.eclipse === true,
    linear: switches.linear === true,
    clickup: switches.clickup === true,
    mcp: switches.mcp === true,
  })) as Record<string, unknown> | null;
  return { content: toolJson(output), isError: Boolean(output && typeof output === "object" && "error" in output) };
}

export const DRAFT_MAX = 200_000;

export async function saveCompanionDraft(auth: AuthenticatedCompanion, jobId: string, text: unknown) {
  await runningJob(auth, jobId);
  const draft = typeof text === "string" ? text.slice(0, DRAFT_MAX) : "";
  await withActor(auth.actor, (db) =>
    db.query("update crm.ai_companion_jobs set draft = $2, updated_at = now() where id = $1 and status = 'running'", [jobId, draft || null]),
  );
}

export async function companionInterruptAt(auth: AuthenticatedCompanion, jobId: string) {
  await runningJob(auth, jobId);
  const found = await withActor(auth.actor, (db) =>
    db.query<{ interrupt_at: Date | null }>(
      "select interrupt_at from crm.ai_companion_jobs where id = $1 and user_id = $2 and interrupt_at > coalesce(claimed_at, '-infinity'::timestamptz)",
      [jobId, auth.actor.userId],
    ),
  );
  const at = found.rows[0]?.interrupt_at;
  return at ? new Date(at).toISOString() : null;
}

export async function checkCompanionJob(auth: AuthenticatedCompanion, jobId: string) {
  await runningJob(auth, jobId);
  await withActor(auth.actor, (db) =>
    db.query("update crm.ai_companion_jobs set updated_at = now() where id = $1 and status = 'running' and finished_at is null", [jobId]),
  );
}

async function recordRunEnd(db: Db, actor: UserActor, conversationId: string, change: TaskRunChange) {
  const found = await db.query<{ task_id: string | null }>("select task_id from crm.assistant_conversations where id = $1", [conversationId]);
  const taskId = found.rows[0]?.task_id;
  if (taskId) await recordTaskRunInDb(db, actor, taskId, change, agentDid(`task_agent_${change.action}`));
}

export async function finishCompanionJob(auth: AuthenticatedCompanion, jobId: string, ending: CompanionEnding & { reply?: string | null }) {
  return withActor(auth.actor, async (db) => {
    await lockJobConversation(db, jobId, auth.actor.userId);
    const job = await lockRunningJob(db, auth, jobId);
    const conversationId = job.conversation_id;
    const reply = ending.reply?.trim() ? ending.reply.trim() : null;
    if (reply) {
      const saved = await db.query<{ position: string }>(
        `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, companion_job_id)
         select c.id, c.workspace_id, $2, 'assistant', $3, $4 from crm.assistant_conversations c where c.id = $1
         returning seq::text as position`,
        [conversationId, auth.actor.userId, reply.slice(0, 4_000_000), jobId],
      );
      await db.query("update crm.assistant_conversations set agent_watermark = greatest(agent_watermark, $2::bigint) where id = $1", [conversationId, saved.rows[0].position]);
    }
    if (ending.cutOff) {
      await db.query(
        `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, model, companion_job_id)
         select c.id, c.workspace_id, $2, 'assistant', $3, $4, $5 from crm.assistant_conversations c where c.id = $1`,
        [conversationId, auth.actor.userId, CUT_OFF_REPLY, ORBIT_NOTICE_MODEL, jobId],
      );
    }
    await db.query(
      `update crm.assistant_messages set sources = $3::jsonb, model = $4, usage = $5::jsonb
       where id = (
         select id from crm.assistant_messages
         where conversation_id = $1 and companion_job_id = $2 and role = 'assistant' and model is distinct from 'orbit-notice'
         order by seq desc limit 1
       )`,
      [conversationId, jobId, ending.sources.length > 0 ? JSON.stringify(ending.sources) : null, ending.model, ending.usage ? JSON.stringify(ending.usage) : null],
    );
    const ids = await db.query<{ id: string }>(
      "select id from crm.assistant_messages where conversation_id = $1 and companion_job_id = $2 and role = 'assistant' order by seq",
      [conversationId, jobId],
    );
    await db.query("update crm.assistant_conversations set updated_at = now() where id = $1", [conversationId]);
    await expireAgentCards(db, { jobIds: [jobId] });
    await db.query("update crm.ai_companion_jobs set status = 'done', result = $2::jsonb, finished_at = now(), draft = null where id = $1", [
      jobId,
      JSON.stringify({ messageIds: ids.rows.map((row) => row.id) }),
    ]);
    if (job.task_run) await recordRunEnd(db, auth.actor, conversationId, { action: "finished" });
    return conversationId;
  });
}

async function requeueStoppedRun(auth: AuthenticatedCompanion, jobId: string) {
  return withActor(auth.actor, async (db) => {
    await lockJobConversation(db, jobId, auth.actor.userId);
    const requeued = await db.query<{ id: string }>(`update crm.ai_companion_jobs set ${REQUEUE_ELSEWHERE} where id = $1 and status = 'running' and finished_at is null and task_run returning id`, [jobId]);
    await expireAgentCards(db, { jobIds: requeued.rows.map((row) => row.id) });
    return requeued.rows.length > 0;
  });
}

export async function failCompanionJob(auth: AuthenticatedCompanion, jobId: string, error: unknown) {
  await runningJob(auth, jobId);
  const message = typeof error === "string" && error.trim() ? error.trim().slice(0, 1_000) : "Orbit Agent couldn't answer.";
  if (message === STOPPED_ON_MAC && runsTasks(auth.version) && (await requeueStoppedRun(auth, jobId))) return null;
  return withActor(auth.actor, async (db) => {
    await lockJobConversation(db, jobId, auth.actor.userId);
    const failed = await db.query<{ conversation_id: string; task_run: boolean }>(
      "update crm.ai_companion_jobs set status = 'failed', error = $2, finished_at = now() where id = $1 and status = 'running' and finished_at is null returning conversation_id, task_run",
      [jobId, message],
    );
    await expireAgentCards(db, { jobIds: failed.rows.length > 0 ? [jobId] : [] });
    await closeJobs(db, auth.actor, failed.rows.map((row) => row.conversation_id), failureReply(message));
    if (failed.rows[0]?.task_run) await recordRunEnd(db, auth.actor, failed.rows[0].conversation_id, { action: "failed" });
    return failed.rows[0]?.conversation_id ?? null;
  });
}

const AGENT_GONE =
  "j.user_id = $1 and j.status = 'running' and j.finished_at is null and (j.companion_id = $2 or j.companion_id in (select c.id from crm.ai_companions c where c.user_id = $1 and c.revoked_at is not null))";

export async function closeAgentJobs(actor: UserActor, companionId: string | null, options: { requeueTaskRuns?: boolean } = {}) {
  const requeue = options.requeueTaskRuns !== false;
  const expired = await withActor(actor, async (db) => {
    await lockConversationsOf(db, AGENT_GONE, [actor.userId, companionId]);
    const requeued = requeue
      ? await db.query<{ id: string }>(`update crm.ai_companion_jobs j set ${REQUEUE_ELSEWHERE} where ${AGENT_GONE} and j.task_run returning j.id`, [actor.userId, companionId])
      : { rows: [] };
    await expireAgentCards(db, { jobIds: requeued.rows.map((row) => row.id) });
    const lost = await db.query<{ id: string; conversation_id: string; workspace_id: string; task_run: boolean }>(
      `update crm.ai_companion_jobs j set status = 'cancelled', finished_at = now(), end_reason = 'lost'
       where ${AGENT_GONE} and (not j.task_run or not $3)
       returning j.id, j.conversation_id, j.workspace_id, j.task_run`,
      [actor.userId, companionId, requeue],
    );
    await expireAgentCards(db, { jobIds: lost.rows.map((row) => row.id) });
    await closeJobs(db, actor, lost.rows.map((row) => row.conversation_id), LOST_MESSAGE);
    return lost.rows.map((row) => ({ conversationId: row.conversation_id, workspaceId: row.workspace_id, jobId: row.id, taskRun: row.task_run }));
  });
  answerLater(actor, expired);
  return expired.length;
}

export async function startCompanion(auth: AuthenticatedCompanion) {
  return closeAgentJobs(auth.actor, auth.companionId, { requeueTaskRuns: runsTasks(auth.version) });
}

function cleanSources(value: unknown): CompanionSource[] {
  return (Array.isArray(value) ? value : []).slice(0, 30).flatMap((raw) => {
    const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return typeof source.url === "string" && /^https?:\/\//.test(source.url) ? [{ url: source.url, title: typeof source.title === "string" ? source.title : null }] : [];
  });
}

export function readCompanionEnding(body: Record<string, unknown>): CompanionEnding & { reply: string | null } {
  return {
    model: typeof body.model === "string" ? body.model.slice(0, 120) : null,
    usage: body.usage && typeof body.usage === "object" && !Array.isArray(body.usage) ? (body.usage as Record<string, unknown>) : null,
    sources: cleanSources(body.sources),
    cutOff: body.cutOff === true,
    reply: typeof body.reply === "string" ? body.reply.slice(0, 200_000) : null,
  };
}
