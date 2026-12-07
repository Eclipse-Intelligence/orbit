import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { iso, isUuid } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { workspaceActors } from "@/lib/crm/workspaces";
import type { Db } from "@/lib/db/pool";
import { CALENDAR_SUBJECT } from "@/lib/mail/patterns";
import type { FollowUpEmail } from "@/lib/meeting-brief";

export type FollowUpSource = "teams" | "granola";

export type Recipient = FollowUpEmail["to"][number];

export type FollowUpSuggestion = FollowUpEmail & { source: FollowUpSource; title: string; callAt: string; createdAt: string };

export const CALL_END = "greatest(least(coalesce(imp.ended_at, a.occurred_at + interval '1 hour'), imp.created_at), a.occurred_at)";

const notAnInvite = (subject: string, since: string) => `(coalesce(${subject}, '') !~* '${CALENDAR_SUBJECT}' and not exists (
  select 1 from crm.calendar_events ev where ev.user_id = $1 and ev.created_at >= ${since} and lower(trim(ev.subject)) = lower(trim(${subject}))))`;

export const emailedSince = (addresses: string, since: string) => `(
  exists (
    select 1 from crm.mail_messages m
    where m.user_id = $1 and not m.is_draft and coalesce(m.sent_at, m.received_at, m.created_at) > ${since}
      and lower(coalesce(m.from_email, '')) in (
        select lower(s.email) from crm.mail_sources s where s.user_id = $1
        union select lower(i.email) from crm.send_identities i where i.user_id = $1
        union select lower($2::text)
      )
      and exists (
        select 1 from jsonb_array_elements(coalesce(m.to_recipients, '[]'::jsonb) || coalesce(m.cc_recipients, '[]'::jsonb) || coalesce(m.bcc_recipients, '[]'::jsonb)) r
        where jsonb_typeof(r) = 'object' and lower(r ->> 'address') = any(${addresses})
      )
      and ${notAnInvite("m.subject", since)}
  )
  or exists (
    select 1 from crm.contacts c
    join crm.activity_contacts l on l.contact_id = c.id
    join crm.activities e on e.id = l.activity_id
    where c.normalized_email = any(${addresses}) and e.archived_at is null and e.type = 'email' and e.actor_user_id = $1
      and e.metadata->>'direction' = 'outbound' and e.occurred_at > ${since} and ${notAnInvite("e.title", since)}
  )
)`;

export function callTitle(label: string | null, type: string, company: string | null) {
  return `${label?.trim() || (type === "call" ? "Call" : "Meeting")} with ${company ?? "them"}`;
}

export async function settleFollowUps(actor: UserActor) {
  return withActor(actor, async (db) => {
    const result = await db.query(
      `update crm.follow_up_suggestions set state = 'done', updated_at = now()
       where state = 'ready' and id in (
         select f.id from crm.follow_up_suggestions f
         join crm.activities a on a.id = f.activity_id
         left join crm.companies co on co.id = f.company_id
         left join lateral (
           select ${CALL_END} as at from crm.conversation_imports imp where imp.activity_id = a.id and imp.user_id = $1 limit 1
         ) ended on true
         cross join lateral (
           select array(select lower(r ->> 'address') from jsonb_array_elements(coalesce(f.recipients, jsonb_build_array(jsonb_build_object('address', f.person_email)))) r) as addresses
         ) t
         where f.user_id = $1 and f.workspace_id = $3 and f.state = 'ready'
           and (a.archived_at is not null or co.archived_at is not null or ${emailedSince("t.addresses", "coalesce(ended.at, a.occurred_at)")})
       )`,
      [actor.userId, actor.email, actor.workspaceId],
    );
    return result.rowCount ?? 0;
  });
}

export async function settleFollowUpsAcross(actor: UserActor) {
  for (const target of await workspaceActors(actor)) await settleFollowUps(target);
}

type SuggestionRow = {
  id: string;
  source: FollowUpSource;
  label: string | null;
  type: string;
  company_name: string | null;
  call_at: Date | string;
  person_name: string | null;
  person_email: string;
  recipients: Recipient[] | null;
  subject: string | null;
  body: string;
  created_at: Date | string;
};

export const CALL_FOLLOW_UP_LIMIT = 50;

async function readyInDb(db: Db, actor: UserActor, activityId: string | null, limit: number): Promise<FollowUpSuggestion[]> {
  const result = await db.query<SuggestionRow>(
    `select s.id, s.source, s.label, a.type, co.name as company_name, s.call_at, s.person_name, s.person_email, s.recipients, s.subject, s.body, s.created_at
     from crm.follow_up_suggestions s
     join crm.activities a on a.id = s.activity_id
     left join crm.companies co on co.id = s.company_id
     where s.user_id = $1 and s.workspace_id = $2 and s.state = 'ready' and s.body is not null and s.person_email is not null
       and ($3::uuid is null or s.activity_id = $3)
     order by s.created_at desc
     limit $4`,
    [actor.userId, actor.workspaceId, activityId, limit],
  );
  return result.rows.map((row) => ({
    id: row.id,
    source: row.source,
    title: callTitle(row.label, row.type, row.company_name),
    to: row.recipients ?? [{ name: row.person_name, address: row.person_email }],
    subject: row.subject ?? "Following up",
    body: row.body,
    callAt: iso(row.call_at) ?? new Date(0).toISOString(),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  }));
}

export async function listFollowUps(actor: UserActor, limit = CALL_FOLLOW_UP_LIMIT): Promise<FollowUpSuggestion[]> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, (db) => readyInDb(db, actor, null, limit));
}

export async function followUpForCallInDb(db: Db, actor: UserActor, activityId: string): Promise<FollowUpEmail | null> {
  const found = (await readyInDb(db, actor, activityId, 1))[0];
  return found ? { id: found.id, to: found.to, subject: found.subject, body: found.body } : null;
}

async function changeState(actor: UserActor, id: string, from: "ready" | "dismissed", to: "ready" | "used" | "dismissed") {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) throw new CrmError("not_found", "That follow-up has gone.", 404);
  await withActor(actor, (db) =>
    db.query("update crm.follow_up_suggestions set state = $4, updated_at = now() where id = $1 and user_id = $2 and state = $3", [id, actor.userId, from, to]),
  );
}

export function closeFollowUp(actor: UserActor, id: string, state: "used" | "dismissed") {
  return changeState(actor, id, "ready", state);
}

export function reopenFollowUp(actor: UserActor, id: string) {
  return changeState(actor, id, "dismissed", "ready");
}
