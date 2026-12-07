import { isDeepStrictEqual } from "node:util";
import { getCompanyAnswers } from "@/lib/ai-fields/answers";
import { opportunityAnswers } from "@/lib/ai-fields/opportunities";
import { myAddresses, readPeople, readPerson, type MeetingsSummary } from "@/lib/crm/calendar";
import type { CalendarItem } from "@/lib/crm/calendars";
import { isFreeMailDomain } from "@/lib/crm/communications";
import { withActor } from "@/lib/crm/context";
import { internalAddresses, ownCallAddresses } from "@/lib/crm/conversations";
import { isPgError } from "@/lib/crm/errors";
import { resolveScopeInDb, type ContextScope } from "@/lib/crm/full-context";
import { callsOfMeetingsInDb } from "@/lib/crm/meeting-calls";
import { isUuid } from "@/lib/crm/mutate";
import { canonicalDomain } from "@/lib/crm/normalize";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { isMeetingGuest, isMeetingNoise } from "@/lib/mail/senders";
import type { BriefContent, BriefRef } from "@/lib/meeting-brief";

const EMAIL_CHECK_MS = 2_000;

export type Guest = { name: string | null; email: string; declined: boolean };

export type StoredBrief = { content: BriefContent | null; basis: StoredBasis | null; preparedAt: Date | null; tried: boolean };

export type BriefableMeeting = {
  id: string;
  briefId: string;
  watchedSince: Date;
  ready: boolean;
  workspaceId: string;
  key: string;
  subject: string | null;
  startsAt: Date;
  endsAt: Date;
  joinUrl: string | null;
  notes: string | null;
  linked: boolean;
  guests: Guest[];
  stored: StoredBrief | null;
};

type MeetingRow = {
  id: string;
  workspace_id: string;
  ical_uid: string | null;
  subject: string | null;
  starts_at: Date;
  ends_at: Date;
  organizer: unknown;
  attendees: unknown;
  join_url: string | null;
  notes: string | null;
  linked: boolean;
  watched_since: Date;
  ready: boolean;
  brief_id: string | null;
  content: BriefContent | null;
  basis: StoredBasis | null;
  prepared_at: Date | null;
  tried: boolean;
};

const ready = (alias: string) => `(${alias}.content is not null
  and not exists (select 1 from jsonb_array_elements_text(${alias}.basis -> 'contacts') r(id)
    where not exists (select 1 from crm.contacts x where x.id = r.id::uuid and x.workspace_id = ${alias}.workspace_id))
  and not exists (select 1 from jsonb_array_elements_text(${alias}.basis -> 'companies') r(id)
    where not exists (select 1 from crm.companies x where x.id = r.id::uuid and x.workspace_id = ${alias}.workspace_id)))`;

export const READY_BRIEF_JOIN = `left join lateral (
  select b.event_id, b.content, b.basis, b.prepared_at, b.checked_at, ${ready("b")} as ready
  from crm.calendar_events t join crm.meeting_briefs b on b.event_id = t.id
  where t.user_id = e.user_id and t.starts_at = e.starts_at and t.workspace_id = e.workspace_id and (t.id = e.id or t.ical_uid = e.ical_uid)
  order by ready desc, b.created_at, b.event_id
  limit 1
) brief on true`;

export async function ownInDb(db: Db, actor: UserActor) {
  return new Set([...(await myAddresses(db, actor)), ...(await ownCallAddresses(db, actor))]);
}

const ATTENDING = `(e.response_status is distinct from 'declined' and not (e.response_status is null and exists (
  select 1 from crm.calendar_events d
  where d.user_id = e.user_id and d.starts_at = e.starts_at and d.ical_uid = e.ical_uid and (d.is_cancelled or d.response_status = 'declined'))))`;

export async function meetingsInDb(db: Db, actor: UserActor, where: { ids: string[] } | { from: Date; to: Date }, contents = true): Promise<BriefableMeeting[]> {
  const own = await ownInDb(db, actor);
  const byId = "ids" in where;
  const result = await db.query<MeetingRow>(
    `select e.id, e.workspace_id, e.ical_uid, e.subject, e.starts_at, e.ends_at, e.organizer, e.attendees,
       coalesce(e.online_meeting_url, l.join_url) as join_url, n.notes,
       cardinality(e.contact_ids) + cardinality(e.company_ids) > 0 as linked,
       c.created_at as watched_since, brief.event_id as brief_id, coalesce(brief.ready, false) as ready,
       ${contents ? "case when brief.ready then brief.content end as content, brief.basis," : "null as content, null as basis,"} brief.prepared_at,
       coalesce(isfinite(brief.checked_at), false) as tried
     from crm.calendar_events e
     join crm.calendars c on c.id = e.calendar_id
     left join crm.calendar_event_links l on l.event_id = e.id and l.user_id = e.user_id
     left join crm.calendar_event_notes n on n.event_id = e.id and n.user_id = e.user_id
     ${READY_BRIEF_JOIN}
     where e.user_id = $1 and not e.is_cancelled and not e.is_all_day and e.task_id is null and e.reminder_id is null
       and ${ATTENDING} and c.removed_at is null
       and (c.is_default or c.owner_email is null or lower(c.owner_email) = any($2::text[])
         or lower(c.owner_email) in (select lower(d.owner_email) from crm.calendars d where d.user_id = $1 and d.is_default))
       and ${byId ? "e.id = any($3::uuid[])" : "e.starts_at >= $3 and e.starts_at < $4"}
     order by e.starts_at, e.id`,
    [actor.userId, [...own], ...(byId ? [where.ids] : [where.from.toISOString(), where.to.toISOString()])],
  );
  const internals = new Map<string, Awaited<ReturnType<typeof internalAddresses>>>();
  for (const id of new Set(result.rows.map((row) => row.workspace_id))) internals.set(id, await internalAddresses(db, id, [...own], actor.userId));
  return result.rows.flatMap((row) => {
    const guests = outsideGuests(row, internals.get(row.workspace_id)!);
    if (guests.length === 0) return [];
    return [
      {
        id: row.id,
        briefId: row.brief_id ?? row.id,
        watchedSince: row.watched_since,
        ready: row.ready,
        workspaceId: row.workspace_id,
        key: row.ical_uid ? `${row.ical_uid}|${row.starts_at.toISOString()}` : row.id,
        subject: row.subject,
        startsAt: row.starts_at,
        endsAt: row.ends_at,
        joinUrl: row.join_url,
        notes: row.notes,
        linked: row.linked,
        guests,
        stored: row.brief_id
          ? { content: row.content, basis: row.basis, preparedAt: row.prepared_at, tried: row.tried }
          : null,
      },
    ];
  });
}

function outsideGuests(row: Pick<MeetingRow, "organizer" | "attendees" | "linked">, internal: { isInternal: (email: string) => boolean }) {
  const declined = new Set(
    (Array.isArray(row.attendees) ? row.attendees : []).flatMap((person: { email?: unknown; response?: unknown } | null) =>
      person?.response === "declined" && typeof person.email === "string" ? [person.email.toLowerCase()] : [],
    ),
  );
  const guests = new Map<string, Guest>();
  for (const person of [readPerson(row.organizer), ...readPeople(row.attendees)]) {
    if (!person || internal.isInternal(person.email) || !(row.linked ? isMeetingGuest(person.email) : !isMeetingNoise(person.email))) continue;
    const known = guests.get(person.email);
    guests.set(person.email, { name: known?.name ?? person.name, email: person.email, declined: declined.has(person.email) });
  }
  return [...guests.values()];
}

export async function briefableMeeting(actor: UserActor, eventId: string) {
  if (!isUuid(eventId)) return null;
  return (await withActor(actor, (db) => meetingsInDb(db, actor, { ids: [eventId] })))[0] ?? null;
}

export async function unbriefedBetween(actor: UserActor, from: Date, to: Date) {
  const found = await withActor(actor, (db) => meetingsInDb(db, actor, { from, to }));
  const done = new Set(found.filter((meeting) => meeting.stored?.content || meeting.stored?.tried).map((meeting) => meeting.key));
  const chosen = new Map<string, BriefableMeeting>();
  const rank = (meeting: BriefableMeeting) => (meeting.stored ? 2 : 0) + (meeting.linked ? 1 : 0);
  for (const meeting of found.filter((item) => !done.has(item.key))) {
    const known = chosen.get(meeting.key);
    if (!known || rank(meeting) > rank(known)) chosen.set(meeting.key, meeting);
  }
  return [...chosen.values()];
}

export async function readyBriefsInDb(db: Db, actor: UserActor, ids: string[]) {
  if (ids.length === 0) return new Set<string>();
  return new Set((await meetingsInDb(db, actor, { ids }, false)).filter((meeting) => meeting.ready).map((meeting) => meeting.id));
}

async function briefRefs(actor: UserActor, ids: string[], now: number) {
  const refs = new Map<string, BriefRef>();
  if (ids.length === 0) return refs;
  const { meetings, calls } = await withActor(actor, async (db) => {
    const found = await meetingsInDb(db, actor, { ids }, false);
    return { meetings: found, calls: await callsOfMeetingsInDb(db, actor, found.map((meeting) => meeting.id), new Date(now)) };
  });
  for (const meeting of meetings) {
    const after = calls.has(meeting.id);
    if (meeting.ready || after || meeting.endsAt.getTime() > now) refs.set(meeting.id, { id: meeting.id, ready: meeting.ready, after });
  }
  return refs;
}

function unavailable(error: unknown) {
  console.error("Reading meeting briefs failed", error instanceof Error ? error.message : error);
  return new Map<string, BriefRef>();
}

export async function withBriefs(actor: UserActor, items: CalendarItem[], now: number): Promise<CalendarItem[]> {
  const refs = await briefRefs(actor, items.map((item) => item.id), now).catch(unavailable);
  return items.map((item) => ({ ...item, brief: refs.get(item.id) ?? null }));
}

export async function withMeetingBriefs(actor: UserActor, meetings: MeetingsSummary): Promise<MeetingsSummary> {
  const next = meetings.upcoming[0];
  const refs = await briefRefs(actor, [...(next ? [next] : []), ...meetings.recent].map((meeting) => meeting.id), Date.now()).catch(unavailable);
  return {
    ...meetings,
    recent: meetings.recent.map((meeting) => ({ ...meeting, brief: refs.get(meeting.id)?.after ? refs.get(meeting.id) : null })),
    ...(next ? { nextBrief: refs.get(next.id) ?? null } : {}),
  };
}

export async function readyBriefInDb(db: Db, actor: UserActor, eventId: string) {
  const result = await db.query<{ content: BriefContent; prepared_at: Date }>(
    `select brief.content, brief.prepared_at from crm.calendar_events e ${READY_BRIEF_JOIN}
     where e.id = $1 and e.user_id = $2 and e.workspace_id = $3 and brief.ready`,
    [eventId, actor.userId, actor.workspaceId],
  );
  return result.rows[0] ?? null;
}

export type Gap = { label: string; about: string };

export type GuestRecord = { id: string; email: string; name: string; jobTitle: string | null; linkedinUrl: string | null; main: boolean };

type Facts = Record<string, unknown>;

export type StoredBasis = { contacts: string[]; companies: string[]; emailAt: string | null; facts: Facts };

export type CurrentBasis = { basis: StoredBasis; scope: ContextScope; gaps: Gap[]; records: GuestRecord[]; knownNames: string[]; companyNames: string[]; isInternal: (email: string) => boolean };

type OpportunityRow = {
  id: string;
  name: string;
  status: string;
  sales: boolean;
  stage: string | null;
  value: string | null;
  probability: number | null;
  close: string | null;
  contact: string | null;
  description: string | null;
};

async function recordsInDb(db: Db, actor: UserActor, meeting: BriefableMeeting) {
  const emails = meeting.guests.map((guest) => guest.email);
  const domains = [...new Set(emails.map((email) => canonicalDomain(email.split("@")[1] ?? "")).filter((domain): domain is string => Boolean(domain) && !isFreeMailDomain(domain as string)))];
  const contacts = await db.query<{ id: string }>(
    "select id from crm.contacts where workspace_id = $1 and archived_at is null and normalized_email = any($2::text[]) order by id",
    [actor.workspaceId, emails],
  );
  const companies = await db.query<{ id: string }>("select id from crm.companies where workspace_id = $1 and archived_at is null and domain = any($2::text[]) order by id", [actor.workspaceId, domains]);
  const scope: ContextScope = { contactIds: contacts.rows.map((row) => row.id), companyIds: companies.rows.map((row) => row.id), opportunityIds: [], extraAddresses: emails };
  const resolved = await resolveScopeInDb(db, actor, scope);
  const ids = [resolved.contactIds, resolved.companyIds, resolved.opportunityIds];
  const opportunities = await db.query<OpportunityRow>(
    `select o.id, o.name, o.status, coalesce(p.kind, 'sales') = 'sales' as sales, s.name as stage, o.value::text as value, o.probability,
       o.expected_close_date::text as close, o.primary_contact_id as contact, o.description
     from crm.opportunities o left join crm.pipeline_stages s on s.id = o.stage_id left join crm.pipelines p on p.id = o.pipeline_id
     where o.id = any($1::uuid[]) order by o.id`,
    [resolved.opportunityIds],
  );
  const about = await db.query<{ id: string; name: string; description: string | null }>("select id, name, description from crm.companies where id = any($1::uuid[]) order by id", [resolved.companyIds]);
  const history = await db.query<{ activities: number; latest: Date | null; calls: number }>(
    `select count(*)::int as activities, max(a.occurred_at) as latest, count(ci.id)::int as calls
     from crm.activities a left join crm.call_insights ci on ci.activity_id = a.id and ci.status = 'ready'
     where a.workspace_id = $1 and a.archived_at is null and a.occurred_at <= now()
       and (a.company_id = any($3::uuid[]) or a.opportunity_id = any($4::uuid[]) or a.id in (select l.activity_id from crm.activity_contacts l where l.contact_id = any($2::uuid[])))`,
    [actor.workspaceId, ...ids],
  );
  const work = await db.query<{ tasks: string[] | null; proposals: string[] | null; replies: number }>(
    `select (select array_agg(t.id::text order by t.id) from crm.tasks t where t.workspace_id = $1 and t.archived_at is null and t.completed_at is null
         and (t.contact_id = any($2::uuid[]) or t.company_id = any($3::uuid[]) or t.opportunity_id = any($4::uuid[]))) as tasks,
       (select array_agg(d.id::text || ' ' || d.status order by d.id) from crm.documents d where d.workspace_id = $1 and d.archived_at is null
         and (d.contact_id = any($2::uuid[]) or d.company_id = any($3::uuid[]) or d.opportunity_id = any($4::uuid[]))) as proposals,
       (select count(*)::int from crm.campaign_messages m join crm.campaign_prospects p on p.id = m.prospect_id
         where m.workspace_id = $1 and (p.contact_id = any($2::uuid[]) or p.company_id = any($3::uuid[]))) as replies`,
    [actor.workspaceId, ...ids],
  );
  const internal = await internalAddresses(db, actor.workspaceId, [...(await ownInDb(db, actor))], actor.userId);
  return { internal, scope, resolved, opportunities: opportunities.rows, companies: about.rows, history: history.rows[0], work: work.rows[0] };
}

async function gapsFor(actor: UserActor, opportunities: OpportunityRow[], companies: { id: string; name: string }[]): Promise<Gap[]> {
  const open = opportunities.filter((row) => row.status === "open" && row.sales);
  const gaps: Gap[] = [];
  const add = (field: string, state: "blank" | "unknown", about: string, several: boolean) => gaps.push({ label: `${field}${several ? ` on ${about}` : ""} is ${state}`, about });
  const { fields, answers } = await opportunityAnswers(actor, open.map((row) => row.id));
  for (const row of open) {
    if (!row.close) add("Close date", "blank", row.name, open.length > 1);
    if (!row.value) add("Value", "blank", row.name, open.length > 1);
    if (!row.contact) add("Contact", "blank", row.name, open.length > 1);
    for (const answer of answers.get(row.id) ?? []) {
      const field = fields.find((item) => item.id === answer.fieldId);
      if (field && answer.state === "unknown") add(field.label, "unknown", row.name, open.length > 1);
    }
  }
  for (const company of companies) {
    const found = await getCompanyAnswers(actor, company.id);
    for (const answer of found.answers) {
      const field = found.fields.find((item) => item.id === answer.fieldId);
      if (field && answer.state === "unknown") add(field.label, "unknown", company.name, companies.length > 1);
    }
  }
  return gaps;
}

async function emailSince(actor: UserActor, addresses: string[], since: Date) {
  if (addresses.length === 0) return null;
  return withActor(actor, async (db) => {
    await db.query("select set_config('statement_timeout', $1, true)", [String(EMAIL_CHECK_MS)]);
    const result = await db.query<{ at: Date | null }>(
      `select max(m.received_at) as at from crm.mail_messages m join crm.mail_folders f on f.id = m.folder_id
       where m.user_id = $1 and m.received_at > $3 and not m.is_draft and f.role not in ('trash', 'junk', 'outbox', 'drafts')
         and (lower(m.from_email) = any($2::text[]) or exists (
           select 1 from jsonb_array_elements(coalesce(m.to_recipients, '[]'::jsonb) || coalesce(m.cc_recipients, '[]'::jsonb)) r
           where jsonb_typeof(r) = 'object' and lower(r ->> 'address') = any($2::text[])))`,
      [actor.userId, addresses, since.toISOString()],
    );
    return result.rows[0]?.at ?? null;
  }).catch((error) => {
    if (isPgError(error) && error.code === "57014") return null;
    throw error;
  });
}

const RECENT_MAIL_MS = 60 * 86_400_000;

export async function currentBasis(actor: UserActor, meeting: BriefableMeeting): Promise<CurrentBasis> {
  const read = await withActor(actor, (db) => recordsInDb(db, actor, meeting));
  const gaps = await gapsFor(actor, read.opportunities, read.companies);
  const main = new Set(read.opportunities.filter((row) => row.status === "open").map((row) => row.contact));
  const named = new Set(read.scope.contactIds);
  const people = read.resolved.people.filter((person) => named.has(person.id)).sort((a, b) => a.id.localeCompare(b.id));
  const latest = await emailSince(actor, read.resolved.addresses, new Date(Date.now() - RECENT_MAIL_MS));
  const facts = {
    subject: meeting.subject,
    notes: meeting.notes,
    guests: meeting.guests.map((guest) => `${guest.email}${guest.declined ? " declined" : ""}`).sort(),
    people: people.map((person) => [person.id, person.name, person.job_title, person.linkedin_url, person.notes]),
    companies: read.companies,
    opportunities: read.opportunities,
    gaps: gaps.map((gap) => gap.label),
    history: read.history,
    work: read.work,
  };
  return {
    isInternal: read.internal.isInternal,
    companyNames: read.companies.map((company) => company.name),
    scope: read.scope,
    gaps,
    records: people.map((person) => ({ id: person.id, email: person.email?.trim().toLowerCase() ?? "", name: person.name, jobTitle: person.job_title?.trim() || null, linkedinUrl: person.linkedin_url, main: main.has(person.id) })),
    knownNames: read.resolved.people.filter((person) => !person.email || !read.internal.isInternal(person.email)).map((person) => person.name),
    basis: { contacts: read.scope.contactIds, companies: read.resolved.companyIds, emailAt: latest?.toISOString() ?? null, facts: JSON.parse(JSON.stringify(facts)) as Facts },
  };
}

export function isStale(stored: StoredBrief, current: CurrentBasis) {
  if (!stored.basis || !stored.preparedAt || !isDeepStrictEqual(stored.basis.facts, current.basis.facts)) return true;
  const since = stored.basis.emailAt ? new Date(stored.basis.emailAt) : stored.preparedAt;
  return current.basis.emailAt !== null && new Date(current.basis.emailAt) > since;
}
