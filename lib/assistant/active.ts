import { expireStaleJobs, STALE_JOB } from "@/lib/companion/jobs";
import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import { workspaceActors } from "@/lib/crm/workspaces";

export type ActiveState = "working" | "needs" | "done";

export type ActiveChat = {
  id: string;
  title: string;
  state: ActiveState;
  steps: number;
  since: string;
  workspaceId: string;
  workspaceName: string | null;
  email?: boolean;
};

const DONE_WITHIN = "1 day";
const CANDIDATE_WITHIN = "2 days";
const LIMIT = 20;

const ACTIVE_SQL = `with chats as (
         select c.id, c.title, c.workspace_id, c.seen_at, c.updated_at,
           exists (
             select 1 from crm.ai_companion_jobs j
             where j.conversation_id = c.id and j.status in ('queued', 'running') and j.finished_at is null
               and (c.stopped_at is null or c.stopped_at < j.created_at)
               and not ${STALE_JOB}
           ) or coalesce(c.turn_until > now(), false) as working,
           exists (
             select 1 from crm.ai_companion_jobs j
             join crm.assistant_messages m on m.companion_job_id = j.id
             cross join lateral jsonb_array_elements(m.actions) card
             where j.conversation_id = c.id and j.status in ('queued', 'running') and j.finished_at is null
               and m.actions is not null and card ->> 'status' = 'pending' and card -> 'agent' ->> 'jobId' = j.id::text
           ) as needs,
           exists (select 1 from crm.agent_mail_threads t where t.conversation_id = c.id) as email,
           (
             select m.created_at from crm.assistant_messages m
             where m.conversation_id = c.id and m.role = 'assistant'
             order by m.seq desc limit 1
           ) as answered_at,
           (
             select count(distinct event ->> 'id') from crm.ai_companion_jobs j, jsonb_array_elements(j.events) event
             where j.conversation_id = c.id and j.status in ('queued', 'running') and j.finished_at is null and event ->> 'status' = 'done'
           )::int as steps
         from crm.assistant_conversations c
         where c.user_id = $1 and c.archived_at is null and c.task_id is null
           and (
             c.updated_at > now() - interval '${CANDIDATE_WITHIN}'
             or coalesce(c.turn_until > now(), false)
             or exists (select 1 from crm.ai_companion_jobs j where j.conversation_id = c.id and j.status in ('queued', 'running'))
           )
       )
       select id, title, workspace_id, working, needs, email, steps, coalesce(answered_at, updated_at) as since
       from chats
       where working or needs or (answered_at > seen_at and answered_at > now() - interval '${DONE_WITHIN}')
       order by coalesce(answered_at, updated_at) desc
       limit ${LIMIT}`;

type ActiveRow = {
  id: string;
  title: string;
  workspace_id: string;
  working: boolean;
  needs: boolean;
  email: boolean;
  steps: number;
  since: Date | string;
};

async function settleStaleJobs(actor: UserActor) {
  const stale = await withActor(actor, async (db) => {
    const result = await db.query<{ stale: boolean }>(
      `select exists (
         select 1 from crm.ai_companion_jobs j
         where j.user_id = $1 and j.status in ('queued', 'running') and j.finished_at is null and ${STALE_JOB}
       ) as stale`,
      [actor.userId],
    );
    return result.rows[0]?.stale === true;
  });
  if (stale) await expireStaleJobs(actor);
}

export async function listActiveChats(actor: UserActor): Promise<ActiveChat[]> {
  await settleStaleJobs(actor).catch((error) => console.error("Settling stalled Orbit Agent jobs failed", error instanceof Error ? error.message : error));
  const rows = await withActor(actor, async (db) => {
    await db.query("set local jit = off");
    const result = await db.query<ActiveRow>(
      ACTIVE_SQL,
      [actor.userId],
    );
    return result.rows;
  });
  if (rows.length === 0) return [];
  const names = rows.some((row) => row.workspace_id !== actor.workspaceId)
    ? new Map((await workspaceActors(actor).catch(() => [actor])).map((member) => [member.workspaceId, member.workspaceName]))
    : new Map<string, string>();
  return rows
    .filter((row) => row.workspace_id === actor.workspaceId || names.has(row.workspace_id))
    .map((row) => ({
      id: row.id,
      title: row.title,
      state: row.needs ? "needs" : row.working ? "working" : "done",
      steps: row.steps,
      since: new Date(row.since).toISOString(),
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_id === actor.workspaceId ? null : (names.get(row.workspace_id) ?? null),
      ...(row.email ? { email: true } : {}),
    }));
}

export async function markChatSeen(actor: UserActor, id: string) {
  if (!isUuid(id)) return;
  await withActor(actor, (db) =>
    db.query("update crm.assistant_conversations set seen_at = now() where id = $1 and user_id = $2 and workspace_id = $3", [id, actor.userId, actor.workspaceId]),
  );
}
