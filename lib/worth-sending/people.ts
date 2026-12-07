import { createHash } from "node:crypto";
import { withActor } from "@/lib/crm/context";
import type { UserActor } from "@/lib/crm/types";
import { workspaceActors } from "@/lib/crm/workspaces";
import type { Db } from "@/lib/db/pool";
import { stripQuoted } from "@/lib/mail/format";
import { noSensitivePeopleSql, notSensitiveThreadSql, sensitiveAddress } from "@/lib/mail/relevance";
import { ownAddresses, peopleWaitingInDb } from "@/lib/mail/waiting";

const LOOKBACK_DAYS = 90;
const EMAILED_DAYS = 3;
const SUGGESTED_DAYS = 7;
const SHORTEST_EMAIL = 40;

export type Person = { contactId: string; name: string; email: string; jobTitle: string | null; companyId: string; companyName: string; opportunityId: string; opportunityName: string; stageName: string };

export type Conversation = {
  id: string;
  kind: "call" | "email";
  direction: "in" | "out" | "both";
  at: Date;
  title: string | null;
  text: string;
  people: Person[];
};

export type Audience = { us: string[]; people: Map<string, Person>; resting: Set<string>; conversations: Conversation[] };

export function hashOf(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 40);
}

type PersonRow = { contact_id: string; name: string | null; email: string; job_title: string | null; company_id: string; company_name: string; opportunity_id: string; opportunity_name: string; stage_name: string };

async function peopleInDb(db: Db, actor: UserActor) {
  const result = await db.query<PersonRow>(
    `select distinct on (c.id) c.id as contact_id, nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '') as name, c.normalized_email as email, c.job_title,
       co.id as company_id, co.name as company_name, o.id as opportunity_id, o.name as opportunity_name, s.name as stage_name
     from crm.opportunities o
     join crm.pipelines p on p.id = o.pipeline_id and p.kind = 'sales' and p.archived_at is null
     join crm.pipeline_stages s on s.id = o.stage_id and not s.is_won and not s.is_lost
     join crm.companies co on co.id = o.company_id and co.archived_at is null
     join crm.contacts c on c.workspace_id = o.workspace_id and c.archived_at is null and (c.id = o.primary_contact_id or c.company_id = o.company_id)
     where o.workspace_id = $1 and o.status = 'open' and o.archived_at is null and (o.owner_id = $2 or o.owner_id is null)
       and c.normalized_email is not null
       and not exists (
         select 1 from crm.suppressions x
         where x.workspace_id = o.workspace_id
           and (x.contact_id = c.id or (x.kind = 'email' and x.value = c.normalized_email) or (x.kind = 'linkedin' and x.value = c.normalized_linkedin))
       )
     order by c.id, (c.id = o.primary_contact_id) desc nulls last, o.updated_at desc, o.id`,
    [actor.workspaceId, actor.userId],
  );
  return result.rows
    .filter((row) => !sensitiveAddress(row.email))
    .map((row): Person => ({
      contactId: row.contact_id,
      name: row.name ?? row.email,
      email: row.email,
      jobTitle: row.job_title,
      companyId: row.company_id,
      companyName: row.company_name,
      opportunityId: row.opportunity_id,
      opportunityName: row.opportunity_name,
      stageName: row.stage_name,
    }));
}

async function callsInDb(db: Db, actor: UserActor, people: Person[], since: Date, now: Date) {
  const result = await db.query<{ id: string; title: string | null; at: Date; transcript: string; contact_ids: string[] }>(
    `select a.id, a.title, a.occurred_at as at, i.transcript,
       array(
         select c.id from crm.contacts c
         where c.id = any($2::uuid[])
           and (c.id = a.contact_id or c.id = i.contact_id or exists (select 1 from crm.activity_contacts l where l.activity_id = a.id and l.contact_id = c.id))
       ) as contact_ids
     from crm.call_insights i
     join crm.activities a on a.id = i.activity_id and a.archived_at is null
     where i.workspace_id = $1 and a.occurred_at >= $3 and a.occurred_at <= $4
       and (a.contact_id = any($2::uuid[]) or i.contact_id = any($2::uuid[])
         or exists (select 1 from crm.activity_contacts l where l.activity_id = a.id and l.contact_id = any($2::uuid[])))
     order by a.occurred_at desc, a.id`,
    [actor.workspaceId, people.map((person) => person.contactId), since, now],
  );
  const byId = new Map(people.map((person) => [person.contactId, person]));
  return result.rows.map((row): Conversation => ({
    id: row.id,
    kind: "call",
    direction: "both",
    at: row.at,
    title: row.title,
    text: row.transcript.trim(),
    people: row.contact_ids.flatMap((id) => byId.get(id) ?? []),
  }));
}

type MailRow = { id: string; subject: string | null; at: Date; from_email: string; body: string | null; sent_to: string[] };

async function emailsInDb(db: Db, actor: UserActor, people: Person[], own: Set<string>, since: Date, now: Date) {
  const result = await db.query<MailRow>(
    `select distinct on (coalesce(m.internet_message_id, m.id::text)) m.id, m.subject, coalesce(m.sent_at, m.received_at, m.created_at) as at, lower(m.from_email) as from_email,
       coalesce(m.body_text, m.snippet) as body, r.sent_to
     from crm.mail_messages m
     join crm.mail_folders f on f.id = m.folder_id and f.role not in ('trash', 'junk', 'outbox', 'drafts')
     cross join lateral (
       select coalesce(array_agg(lower(x->>'address')) filter (where x->>'address' is not null), '{}'::text[]) as sent_to
       from jsonb_array_elements(coalesce(m.to_recipients, '[]'::jsonb) || coalesce(m.cc_recipients, '[]'::jsonb)) x
       where jsonb_typeof(x) = 'object'
     ) r
     where m.user_id = $1 and not m.is_draft and coalesce(m.sent_at, m.received_at, m.created_at) between $4 and $5
       and (lower(m.from_email) = any($3::text[]) or (lower(m.from_email) = any($6::text[]) and r.sent_to && $3::text[]))
       and ${notSensitiveThreadSql("$1", "$2", "m.source_id", "m.thread_key")}
       and ${noSensitivePeopleSql("$1", "$2", "array[lower(m.from_email)] || r.sent_to")}
     order by coalesce(m.internet_message_id, m.id::text), m.created_at, m.id`,
    [actor.userId, actor.workspaceId, people.map((person) => person.email), since, now, [...own]],
  );
  return result.rows.flatMap((row): Conversation[] => {
    const text = stripQuoted(row.body ?? "").trim();
    const out = own.has(row.from_email);
    const involved = people.filter((person) => (out ? row.sent_to.includes(person.email) : person.email === row.from_email));
    return (text || out) && involved.length ? [{ id: row.id, kind: "email", direction: out ? "out" : "in", at: row.at, title: row.subject, text, people: involved }] : [];
  });
}

export async function readAudience(actor: UserActor, now: Date): Promise<Audience> {
  const actors = await workspaceActors(actor);
  return withActor(actor, async (db) => {
    const people = await peopleInDb(db, actor);
    const empty: Audience = { us: [], people: new Map(), resting: new Set(), conversations: [] };
    if (!people.length) return empty;
    const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
    const own = await ownAddresses(db, actor);
    const calls = await callsInDb(db, actor, people, since, now);
    const emails = await emailsInDb(db, actor, people, own, since, now);
    const waiting = await peopleWaitingInDb(db, actor, actors, now);
    const suggested = await db.query<{ contact_id: string }>("select distinct contact_id from crm.worth_sending where user_id = $1 and created_at > $2", [
      actor.userId,
      new Date(now.getTime() - SUGGESTED_DAYS * 86_400_000),
    ]);
    const members = await db.query<{ name: string }>(
      "select coalesce(nullif(p.full_name, ''), p.email) as name from crm.workspace_members m join crm.profiles p on p.id = m.user_id where m.workspace_id = $1 order by 1",
      [actor.workspaceId],
    );
    const resting = new Set(suggested.rows.map((row) => row.contact_id));
    for (const person of people) if (waiting.has(person.email)) resting.add(person.contactId);
    const lately = now.getTime() - EMAILED_DAYS * 86_400_000;
    for (const email of emails) if (email.direction === "out" && email.at.getTime() > lately) for (const person of email.people) resting.add(person.contactId);
    return {
      us: members.rows.map((row) => row.name),
      people: new Map(people.map((person) => [person.contactId, person])),
      resting,
      conversations: [...calls, ...emails].sort((a, b) => b.at.getTime() - a.at.getTime()),
    };
  });
}

export function worthReading(conversation: Conversation) {
  return conversation.direction !== "out" && conversation.people.length > 0 && (conversation.kind === "call" || conversation.text.length >= SHORTEST_EMAIL);
}
