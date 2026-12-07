import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

export const AROUND_MS = 15 * 60_000;
const AROUND = `interval '${AROUND_MS} milliseconds'`;

const REAL_MEETING = (event: string) => `(not ${event}.is_cancelled and not ${event}.is_all_day and ${event}.task_id is null and ${event}.reminder_id is null)`;

const FITS = (call: string, event: string) => `(
  ${call}.workspace_id = ${event}.workspace_id
  and ${call}.occurred_at between ${event}.starts_at - ${AROUND} and ${event}.ends_at + ${AROUND}
  and (${call}.company_id = any(${event}.company_ids)
    or exists (select 1 from crm.activity_contacts l where l.activity_id = ${call}.id and l.contact_id = any(${event}.contact_ids))))`;

const APART = (call: string, event: string) => `abs(extract(epoch from ${call}.occurred_at - ${event}.starts_at))`;

export async function callsOfMeetingsInDb(db: Db, actor: UserActor, eventIds: string[], now = new Date()) {
  if (eventIds.length === 0) return new Map<string, string>();
  const result = await db.query<{ event_id: string; activity_id: string }>(
    `select distinct on (e.id) e.id as event_id, a.id as activity_id
     from crm.calendar_events e
     join crm.activities a on a.type in ('call', 'meeting') and a.archived_at is null and ${FITS("a", "e")}
     join crm.call_insights ci on ci.activity_id = a.id and ci.status = 'ready'
     left join crm.follow_up_suggestions s on s.activity_id = a.id and s.user_id = $1 and s.state <> 'failed'
     where e.id = any($2::uuid[]) and e.user_id = $1 and e.starts_at <= $3
       and not exists (
         select 1 from crm.calendar_events other
         where other.user_id = $1 and other.id <> e.id and ${REAL_MEETING("other")} and ${FITS("a", "other")} and ${APART("a", "other")} < ${APART("a", "e")}
       )
     order by e.id, (s.id is not null) desc,
       exists (select 1 from crm.call_changes c join crm.call_change_checks k on k.id = c.check_id where k.activity_id = a.id and k.user_id = $1) desc,
       exists (select 1 from crm.conversation_imports own where own.activity_id = a.id and own.user_id = $1) desc, ${APART("a", "e")}, a.id`,
    [actor.userId, eventIds, now.toISOString()],
  );
  return new Map(result.rows.map((row) => [row.event_id, row.activity_id]));
}

export async function meetingsOfCallInDb(db: Db, actor: UserActor, activityId: string, now = new Date()) {
  const result = await db.query<{ id: string }>(
    `select e.id from crm.activities a join crm.calendar_events e on e.user_id = $1 and ${REAL_MEETING("e")} and ${FITS("a", "e")}
     where a.id = $2 and e.starts_at <= $3 and ${APART("a", "e")} = (
       select min(${APART("a", "other")}) from crm.calendar_events other where other.user_id = $1 and ${REAL_MEETING("other")} and ${FITS("a", "other")}
     )
     order by e.id`,
    [actor.userId, activityId, now.toISOString()],
  );
  return result.rows.map((row) => row.id);
}
