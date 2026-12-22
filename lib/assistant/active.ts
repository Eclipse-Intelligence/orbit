import { STALE_JOB } from "@/lib/companion/jobs";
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
};

const DONE_WITHIN = "1 day";
const CANDIDATE_WITHIN = "2 days";
const LIMIT = 20;

type ActiveRow = {
  id: string;
  title: string;
  workspace_id: string;
  working: boolean;
  needs: boolean;
  steps: number;
  since: Date | string;
};

export async function listActiveChats(actor: UserActor): Promise<ActiveChat[]> {
  const rows = await withActor(actor, async (db) => {
    const result = await db.query<ActiveRow>(
      `with chats as (
         select c.id, c.title, c.workspace_id, c.seen_at, c.updated_at,
           exists (
             select 1 from crm.ai_companion_jobs j
             where j.conversation_id = c.id and j.status in ('queued', 'running') and j.finished_at is null
               and (c.stopped_at is null or c.stopped_at < j.created_at)
               and not ${STALE_JOB}
           ) or coalesce(c.turn_until > now(), false) as working,
           exists (
             select 1 from crm.assistant_messages m, jsonb_array_elements(m.actions) card, crm.ai_companion_jobs j
             where m.conversation_id = c.id and m.actions is not null
               and card ->> 'status' = 'pending' and card -> 'agent' ->> 'jobId' = j.id::text
               and j.conversation_id = c.id and j.status in ('queued', 'running') and j.finished_at is null
           ) as needs,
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
       select id, title, workspace_id, working, needs, steps, coalesce(answered_at, updated_at) as since
       from chats
       where working or needs or (answered_at > seen_at and answered_at > now() - interval '${DONE_WITHIN}')
       order by coalesce(answered_at, updated_at) desc
       limit ${LIMIT}`,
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
    }));
}

export async function markChatSeen(actor: UserActor, id: string) {
  if (!isUuid(id)) return;
  await withActor(actor, (db) =>
    db.query("update crm.assistant_conversations set seen_at = now() where id = $1 and user_id = $2 and workspace_id = $3", [id, actor.userId, actor.workspaceId]),
  );
}
