import { query, type Db } from "@/lib/db/pool";
import {
  claimAccount,
  finishAccount,
  readAccounts,
  storeAccountToken,
  storeFeedState,
  type CalendarProvider,
  type StoredFeed,
} from "@/lib/crm/calendar-accounts";
import { isFreeMailDomain } from "@/lib/crm/communications";
import { withActor } from "@/lib/crm/context";
import {
  claimIntegration,
  createContactFromAttendee,
  ensureIntegration,
  finishIntegration,
  internalAddresses,
  type IntegrationKey,
} from "@/lib/crm/conversations";
import { CrmError } from "@/lib/crm/errors";
import { currentToken, readStored, storeToken, type StoredTokens } from "@/lib/crm/inbox";
import { isUuid } from "@/lib/crm/mutate";
import { canonicalDomain, canonicalEmail } from "@/lib/crm/normalize";
import { assertScope } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { decryptSecret } from "@/lib/crypto/secret";
import { keepCalendarSubscriptions, releaseGoneCalendars, type CalendarSourceRef } from "@/lib/crm/calendar-subscriptions";
import { isMeetingNoise } from "@/lib/mail/senders";
import type { BriefRef } from "@/lib/meeting-brief";
import { readFeed } from "@/lib/ical/events";
import { FeedError, feedErrorSummary, fetchFeed, type Lookup } from "@/lib/ical/fetch";
import { IcsParseError } from "@/lib/ical/parse";
import {
  CalendarScopeError,
  fetchCalendars,
  fetchCalendarView,
  graphEventGone,
  paletteColor,
  type CalendarEvent,
  type CalendarFetch,
  type CalendarInfo,
  type CalendarListFetch,
  type CalendarPerson,
} from "@/lib/microsoft/calendar";
import {
  grantsCalendar,
  microsoftConfigured,
  microsoftErrorText,
  type MicrosoftToken,
} from "@/lib/microsoft/oauth";

const DAY_MS = 86_400_000;
export const CALENDAR_BACK_MS = 30 * DAY_MS;
const CALENDAR_AHEAD_MS = 60 * DAY_MS;
const SYNC_GAP_MS = 5 * 60 * 1000;
export const BLOCK_WRITE_MARGIN_MS = 2 * 60 * 1000;
const SYNC_BUDGET_MS = 45_000;
const CALENDAR_RESERVE_MS = 5_000;
const FEED_REFRESH_MS = 6 * 60 * 60 * 1000;
export const FEED_CALENDAR_ID = "feed";
const SAVE_BATCH = 200;
const MEETINGS_SHOWN = 5;
const PEOPLE_SHOWN = 25;
export const DEFAULT_CALENDAR_PLACEHOLDER = "__default__";
const CALENDAR_NO_ACCESS = "Microsoft blocked this calendar.";
const NOT_CONNECTED = "Connect Microsoft or add a calendar link to sync your calendar.";
const FEED_FAILED = "Couldn't sync this calendar link. Orbit will retry.";
const SYNC_FAILED = "Couldn't sync the calendar. Try again.";
const REJECTED = /rejected the mailbox connection|could not read the saved Microsoft connection/i;

type CalendarSyncResult = {
  ran: boolean;
  saved: number;
  removed: number;
  linked: number;
  complete: boolean;
  scopeMissing: boolean;
  calendars?: number;
  error?: string;
};

export type CalendarStatus = {
  connected: boolean;
  scopeMissing: boolean;
  lastSyncedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
};

export type Meeting = {
  id: string;
  subject: string | null;
  startsAt: string;
  endsAt: string;
  isAllDay: boolean;
  location: string | null;
  webLink: string | null;
  joinUrl: string | null;
  organizer: CalendarPerson | null;
  attendeeCount: number;
  granolaActivityId: string | null;
  brief?: BriefRef | null;
};

export type MeetingsSummary = {
  scopeMissing: boolean;
  upcoming: Meeting[];
  recent: Meeting[];
  nextBrief?: BriefRef | null;
};

type MeetingRef = { subject: string | null; startsAt: string };

export type MetPerson = {
  email: string;
  name: string | null;
  meetings: number;
  lastMeeting: MeetingRef | null;
  nextMeeting: MeetingRef | null;
  firstSeenAt: string | null;
};

type EventRow = {
  id: string;
  subject: string | null;
  starts_at: Date | string;
  ends_at: Date | string;
  is_all_day: boolean;
  location: string | null;
  web_link: string | null;
  online_meeting_url: string | null;
  organizer: unknown;
  attendee_count: number;
  granola_activity_id: string | null;
};

type SyncSource = {
  kind: "connection" | "account";
  provider: CalendarProvider;
  id: string;
  email: string | null;
  label: string | null;
  tokens: StoredTokens;
  feed: StoredFeed | null;
  lastAttemptAt: string | null;
  colorOffset: number;
};

type SyncContext = {
  fetchImpl: typeof fetch;
  calendarIds?: string[];
  ownLink: string | null;
  feedFetch?: typeof fetch;
  lookup?: Lookup;
  deadline: number;
  now: number;
};

type SyncTarget = { id: string; providerCalendarId: string };

type SourceOutcome = {
  saved: number;
  removed: number;
  calendars: number;
  complete: boolean;
  scopeMissing: boolean;
  error?: string;
};

function iso(value: Date | string | null) {
  if (!value) return null;
  return new Date(value).toISOString();
}

function calendarWindow(now = Date.now()) {
  return { start: new Date(now - CALENDAR_BACK_MS), end: new Date(now + CALENDAR_AHEAD_MS) };
}

function calendarKey(actor: UserActor, connectionId: string): IntegrationKey {
  return {
    workspaceId: actor.workspaceId,
    source: "calendar",
    connectionId,
    userId: actor.userId,
  };
}

export function readPerson(value: unknown): CalendarPerson | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const email = typeof item.email === "string" ? canonicalEmail(item.email) : null;
  if (!email) return null;
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : null;
  return { name: name && !canonicalEmail(name) ? name : null, email };
}

export function readPeople(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.map(readPerson).filter((person): person is CalendarPerson => person !== null);
}

export type PersonalEventRow = {
  task_id: string | null;
  created_by_orbit: boolean;
  invite_identity_id: string | null;
  invite_uid: string | null;
  contact_ids: string[] | null;
  attendees: unknown;
};

export function isPersonalEvent(row: PersonalEventRow, own: Set<string>) {
  return (
    !row.task_id &&
    row.created_by_orbit &&
    !row.invite_identity_id &&
    !row.invite_uid &&
    (row.contact_ids ?? []).length === 0 &&
    !readPeople(row.attendees).some((person) => !own.has(person.email))
  );
}

async function setScopeMissing(db: Db, key: IntegrationKey, missing: boolean) {
  await db.query(
    `update crm.integration_state set scope_missing = $3
     where connection_id = $1 and source = $2`,
    [key.connectionId, key.source, missing],
  );
}

function sourceColumn(source: Pick<SyncSource, "kind">) {
  return source.kind === "connection" ? "connection_id" : "account_id";
}

async function saveEvents(
  db: Db,
  actor: UserActor,
  source: SyncSource,
  calendarId: string,
  events: CalendarEvent[],
  fetchStartedAt: number,
) {
  let saved = 0;
  for (let index = 0; index < events.length; index += SAVE_BATCH) {
    const batch = events.slice(index, index + SAVE_BATCH).map((event) => ({
      provider_event_id: event.providerEventId,
      ical_uid: event.icalUid,
      subject: event.subject,
      starts_at: event.startsAt,
      ends_at: event.endsAt,
      is_all_day: event.isAllDay,
      is_cancelled: event.isCancelled,
      location: event.location,
      web_link: event.webLink,
      online_meeting_url: event.onlineMeetingUrl,
      organizer: event.organizer,
      attendees: event.attendees,
      show_as: event.showAs,
      response_status: event.responseStatus,
    }));
    const result = await db.query(
      `insert into crm.calendar_events (
         workspace_id, calendar_id, connection_id, account_id, user_id, provider_event_id, ical_uid,
         subject, starts_at, ends_at, is_all_day, is_cancelled, location, web_link,
         online_meeting_url, organizer, attendees, show_as, response_status
       )
       select $1, $2, $3::uuid, $4::uuid, $5, e.provider_event_id, e.ical_uid,
              e.subject, e.starts_at, e.ends_at, e.is_all_day, e.is_cancelled, e.location, e.web_link,
              e.online_meeting_url, e.organizer, coalesce(e.attendees, '[]'::jsonb), e.show_as, e.response_status
       from jsonb_to_recordset($6::jsonb) as e(
         provider_event_id text, ical_uid text, subject text, starts_at timestamptz,
         ends_at timestamptz, is_all_day boolean, is_cancelled boolean, location text,
         web_link text, online_meeting_url text, organizer jsonb, attendees jsonb, show_as text,
         response_status text
       )
       on conflict (calendar_id, provider_event_id) do update set
         ical_uid = excluded.ical_uid,
         subject = case when crm.calendar_events.block_written_at >= $7 then crm.calendar_events.subject else excluded.subject end,
         starts_at = case when crm.calendar_events.block_written_at >= $7 then crm.calendar_events.starts_at else excluded.starts_at end,
         ends_at = case when crm.calendar_events.block_written_at >= $7 then crm.calendar_events.ends_at else excluded.ends_at end,
         is_all_day = excluded.is_all_day,
         is_cancelled = excluded.is_cancelled,
         location = excluded.location,
         web_link = excluded.web_link,
         online_meeting_url = excluded.online_meeting_url,
         organizer = case when crm.calendar_events.invite_identity_id is null then excluded.organizer else crm.calendar_events.organizer end,
         attendees = case when crm.calendar_events.invite_identity_id is null then excluded.attendees else crm.calendar_events.attendees end,
         show_as = excluded.show_as,
         response_status = case when crm.calendar_events.invite_identity_id is null then excluded.response_status else crm.calendar_events.response_status end,
         invite_hold_missing = false`,
      [
        actor.workspaceId,
        calendarId,
        source.kind === "connection" ? source.id : null,
        source.kind === "account" ? source.id : null,
        actor.userId,
        JSON.stringify(batch),
        new Date(fetchStartedAt - BLOCK_WRITE_MARGIN_MS).toISOString(),
      ],
    );
    saved += result.rowCount ?? 0;
    await saveEventExtras(db, calendarId, events.slice(index, index + SAVE_BATCH));
  }
  if (events.length > 0) await linkTaskBlocks(db, actor, calendarId, events.map((event) => event.providerEventId));
  return saved;
}

async function linkTaskBlocks(db: Db, actor: UserActor, calendarId: string, providerEventIds: string[]) {
  await db.query(
    `update crm.calendar_events e
     set task_id = t.id, block_written_at = coalesce(e.block_written_at, clock_timestamp())
     from crm.tasks t
     where e.calendar_id = $1 and e.user_id = $2 and e.task_id is null and e.reminder_id is null
       and e.provider_event_id = any($3::text[])
       and t.calendar_event_ref = e.provider_event_id and t.owner_id = $2
       and not exists (select 1 from crm.calendar_events x where x.task_id = t.id)`,
    [calendarId, actor.userId, providerEventIds],
  );
}

export async function saveEventExtras(
  db: Db,
  calendarId: string,
  events: Pick<CalendarEvent, "providerEventId" | "notes" | "privateJoinUrl">[],
) {
  if (events.length === 0) return;
  const rows = JSON.stringify(
    events.map((event) => ({ provider_event_id: event.providerEventId, notes: event.notes, join_url: event.privateJoinUrl })),
  );
  await db.query(
    `with x as (
       select * from jsonb_to_recordset($2::jsonb) as x(provider_event_id text, notes text, join_url text)
     ), e as (
       select e.id, e.user_id, e.workspace_id, x.notes, x.join_url
       from crm.calendar_events e join x on x.provider_event_id = e.provider_event_id
       where e.calendar_id = $1
     ), dropped_notes as (
       delete from crm.calendar_event_notes n using e where n.event_id = e.id and e.notes is null
     ), dropped_links as (
       delete from crm.calendar_event_links l using e where l.event_id = e.id and e.join_url is null
     ), saved_links as (
       insert into crm.calendar_event_links (event_id, user_id, workspace_id, join_url)
       select id, user_id, workspace_id, join_url from e where join_url is not null
       on conflict (event_id) do update set join_url = excluded.join_url, updated_at = now()
       where crm.calendar_event_links.join_url is distinct from excluded.join_url
     )
     insert into crm.calendar_event_notes (event_id, user_id, workspace_id, notes)
     select id, user_id, workspace_id, notes from e where notes is not null
     on conflict (event_id) do update set notes = excluded.notes, updated_at = now()
     where crm.calendar_event_notes.notes is distinct from excluded.notes`,
    [calendarId, rows],
  );
}

async function removeEvents(db: Db, calendarId: string, keep: string[] | null, window: { start: Date; end: Date }) {
  if (keep) {
    await db.query(
      `update crm.calendar_events set invite_hold_missing = true
       where calendar_id = $1 and provider_event_id <> all($2::text[]) and task_id is null and reminder_id is null
         and (invite_identity_id is not null or invite_uid is not null)
         and not invite_hold_missing and not (created_by_orbit and starts_at >= $3)`,
      [calendarId, keep, window.end.toISOString()],
    );
  }
  const result = keep
    ? await db.query(
        `delete from crm.calendar_events
         where calendar_id = $1 and provider_event_id <> all($2::text[]) and task_id is null and reminder_id is null
           and invite_identity_id is null and invite_uid is null
           and not (created_by_orbit and starts_at >= $3)`,
        [calendarId, keep, window.end.toISOString()],
      )
    : await db.query("delete from crm.calendar_events where calendar_id = $1 and ends_at <= $2 and task_id is null and reminder_id is null", [
        calendarId,
        window.start.toISOString(),
      ]);
  return result.rowCount ?? 0;
}

async function saveCalendarList(
  db: Db,
  actor: UserActor,
  source: SyncSource,
  listed: CalendarListFetch,
): Promise<SyncTarget[]> {
  const column = sourceColumn(source);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`calendars:${source.id}`]);
  const primaryDefault = listed.calendars.find((calendar) => calendar.isDefault);
  if (source.kind === "connection" && primaryDefault) {
    const existing = await db.query<{ id: string; provider_calendar_id: string }>(
      `select id, provider_calendar_id from crm.calendars
       where connection_id = $1 and provider_calendar_id = any($2::text[])`,
      [source.id, [DEFAULT_CALENDAR_PLACEHOLDER, primaryDefault.providerCalendarId]],
    );
    const placeholder = existing.rows.find((row) => row.provider_calendar_id === DEFAULT_CALENDAR_PLACEHOLDER);
    if (placeholder) {
      const taken = existing.rows.some((row) => row.provider_calendar_id === primaryDefault.providerCalendarId);
      if (taken) await db.query("delete from crm.calendars where id = $1", [placeholder.id]);
      else
        await db.query("update crm.calendars set provider_calendar_id = $2 where id = $1", [
          placeholder.id,
          primaryDefault.providerCalendarId,
        ]);
    }
  }
  if (listed.calendars.length > 0) {
    const rows = JSON.stringify(
      listed.calendars.map((calendar: CalendarInfo) => ({
        provider_calendar_id: calendar.providerCalendarId,
        name: calendar.name,
        color: calendar.color,
        color_explicit: calendar.colorExplicit,
        owner_email: calendar.ownerEmail,
        is_default: calendar.isDefault,
        can_edit: calendar.canEdit,
      })),
    );
    await db.query(
      `insert into crm.calendars (
         workspace_id, user_id, ${column}, provider_calendar_id, name, color, owner_email,
         is_default, can_edit, use_for_crm
       )
       select $1, $2, $3, c.provider_calendar_id, c.name, c.color, c.owner_email,
              c.is_default, c.can_edit, $4::boolean and c.is_default
       from jsonb_to_recordset($5::jsonb) as c(
         provider_calendar_id text, name text, color text, owner_email text,
         is_default boolean, can_edit boolean
       )
       on conflict (user_id, coalesce(account_id, connection_id), provider_calendar_id) do update set
         name = excluded.name,
         owner_email = excluded.owner_email,
         is_default = excluded.is_default,
         can_edit = excluded.can_edit,
         removed_at = null`,
      [actor.workspaceId, actor.userId, source.id, source.kind === "connection", rows],
    );
    await db.query(
      `update crm.calendars c
       set color = x.color
       from jsonb_to_recordset($2::jsonb) as x(provider_calendar_id text, color text, color_explicit boolean)
       where c.${column} = $1 and c.provider_calendar_id = x.provider_calendar_id
         and x.color_explicit and c.color <> x.color`,
      [source.id, rows],
    );
  }
  if (listed.complete) {
    const listedIds = listed.calendars.map((calendar) => calendar.providerCalendarId);
    await db.query(
      `delete from crm.calendars
       where ${column} = $1 and provider_calendar_id <> all($2::text[]) and graph_subscription_id is null`,
      [source.id, listedIds],
    );
    const removed = await db.query<{ id: string }>(
      `update crm.calendars set is_visible = false, use_for_crm = false, removed_at = coalesce(removed_at, now())
       where ${column} = $1 and provider_calendar_id <> all($2::text[]) and provider_calendar_id <> $3
       returning id`,
      [source.id, listedIds, DEFAULT_CALENDAR_PLACEHOLDER],
    );
    if (removed.rows.length > 0) {
      await db.query("delete from crm.calendar_events where calendar_id = any($1::uuid[])", [removed.rows.map((row) => row.id)]);
    }
  }
  const targets = await db.query<{ id: string; provider_calendar_id: string }>(
    `select id, provider_calendar_id from crm.calendars
     where ${column} = $1 and (is_visible or use_for_crm)
       and provider_calendar_id <> $2
       and (not $3::boolean or provider_calendar_id = any($4::text[]))
     order by last_attempt_at asc nulls first, is_default desc, name`,
    [source.id, DEFAULT_CALENDAR_PLACEHOLDER, listed.complete, listed.calendars.map((calendar) => calendar.providerCalendarId)],
  );
  return targets.rows.map((row) => ({ id: row.id, providerCalendarId: row.provider_calendar_id }));
}

async function saveCalendarEvents(
  db: Db,
  actor: UserActor,
  source: SyncSource,
  calendar: SyncTarget,
  fetched: CalendarFetch,
  window: { start: Date; end: Date },
  now: number,
  fetchStartedAt: number,
) {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`calendar:${calendar.id}`]);
  const saved = await saveEvents(db, actor, source, calendar.id, fetched.events, fetchStartedAt);
  const removed = await removeEvents(
    db,
    calendar.id,
    fetched.complete ? fetched.events.map((event) => event.providerEventId) : null,
    window,
  );
  await db.query(
    `update crm.calendars
     set last_attempt_at = now(),
         last_synced_at = coalesce($2::timestamptz, last_synced_at),
         last_error = null
     where id = $1`,
    [calendar.id, fetched.complete ? new Date(now).toISOString() : null],
  );
  return { saved, removed };
}

async function markCalendarError(db: Db, calendarId: string, error: string) {
  await db.query(
    "update crm.calendars set last_attempt_at = now(), last_error = $2 where id = $1",
    [calendarId, error.slice(0, 500)],
  );
}

function sameIds(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((id) => set.has(id));
}

export async function storeGrantedScopes(db: Db, actor: UserActor, connectionId: string, scope: string) {
  const key = calendarKey(actor, connectionId);
  await ensureIntegration(db, key);
  await db.query(
    `update crm.integration_state set granted_scopes = $3
     where connection_id = $1 and source = $2`,
    [connectionId, key.source, scope.replace(/\s+/g, " ").trim().slice(0, 2000)],
  );
}

export async function readGrantedScopes(db: Db, connectionId: string) {
  const result = await db.query<{ granted_scopes: string | null }>(
    "select granted_scopes from crm.integration_state where connection_id = $1 and source = 'calendar'",
    [connectionId],
  );
  return result.rows[0]?.granted_scopes ?? null;
}

export async function myAddresses(db: Db, actor: UserActor) {
  const profile = await db.query<{ email: string | null; other_emails: string[] | null }>(
    "select email, other_emails from crm.profiles where id = $1",
    [actor.userId],
  );
  const row = profile.rows[0];
  const emails = new Set<string>();
  for (const value of [...(await ownAddresses(db, actor)), row?.email, ...(row?.other_emails ?? [])]) {
    const email = value ? canonicalEmail(value) : null;
    if (email) emails.add(email);
  }
  return emails;
}

export async function ownAddresses(db: Db, actor: UserActor) {
  const stored = await readStored(db, actor);
  const accounts = await db.query<{ email: string | null }>(
    "select email from crm.calendar_accounts where user_id = $1",
    [actor.userId],
  );
  return [actor.email, stored?.email, ...accounts.rows.map((row) => row.email)];
}

export async function linkEvents(db: Db, actor: UserActor, only?: string[]) {
  const filter = only ? "and e.id = any($2::uuid[])" : "";
  const values = only ? [actor.userId, only] : [actor.userId];
  await db.query(
    `update crm.calendar_events e
     set contact_ids = '{}', company_ids = '{}'
     from crm.calendars c
     where c.id = e.calendar_id and not c.use_for_crm and not (e.created_by_orbit and e.connection_id is null)
       and e.user_id = $1 and e.task_id is null and e.reminder_id is null ${filter}
       and (cardinality(e.contact_ids) > 0 or cardinality(e.company_ids) > 0)`,
    values,
  );
  const events = await db.query<{
    id: string;
    workspace_id: string;
    organizer: unknown;
    attendees: unknown;
    contact_ids: string[];
    company_ids: string[];
  }>(
    `select e.id, e.workspace_id, e.organizer, e.attendees, e.contact_ids, e.company_ids
     from crm.calendar_events e
     join crm.calendars c on c.id = e.calendar_id and (c.use_for_crm or (e.created_by_orbit and e.connection_id is null))
     where e.user_id = $1 and e.task_id is null and e.reminder_id is null ${filter}`,
    values,
  );
  if (events.rows.length === 0) return 0;
  const own = await ownAddresses(db, actor);
  const workspaceIds = [...new Set(events.rows.map((row) => row.workspace_id))];
  const internals = new Map<string, Awaited<ReturnType<typeof internalAddresses>>>();
  for (const workspaceId of workspaceIds) internals.set(workspaceId, await internalAddresses(db, workspaceId, own, actor.userId));
  const perEvent = events.rows.map((row) => {
    const internal = internals.get(row.workspace_id)!;
    const emails = new Set<string>();
    for (const person of [readPerson(row.organizer), ...readPeople(row.attendees)]) {
      if (person && !internal.isInternal(person.email)) emails.add(person.email);
    }
    return [...emails];
  });
  const allEmails = [...new Set(perEvent.flat())];
  const domains = new Set<string>();
  for (const email of allEmails) {
    const domain = canonicalDomain(email.split("@")[1] ?? "");
    if (domain && !isFreeMailDomain(domain)) domains.add(domain);
  }
  const contacts = new Map<string, { id: string; companyId: string | null }[]>();
  if (allEmails.length > 0) {
    const found = await db.query<{ id: string; workspace_id: string; normalized_email: string; company_id: string | null }>(
      `select id, workspace_id, normalized_email, company_id from crm.contacts
       where workspace_id = any($1::uuid[]) and archived_at is null and normalized_email = any($2::text[])`,
      [workspaceIds, allEmails],
    );
    for (const row of found.rows) {
      const key = `${row.workspace_id}|${row.normalized_email}`;
      const list = contacts.get(key) ?? [];
      list.push({ id: row.id, companyId: row.company_id });
      contacts.set(key, list);
    }
  }
  const companies = new Map<string, string[]>();
  if (domains.size > 0) {
    const found = await db.query<{ id: string; workspace_id: string; domain: string }>(
      `select id, workspace_id, domain from crm.companies
       where workspace_id = any($1::uuid[]) and archived_at is null and domain = any($2::text[])`,
      [workspaceIds, [...domains]],
    );
    for (const row of found.rows) {
      const key = `${row.workspace_id}|${row.domain}`;
      const list = companies.get(key) ?? [];
      list.push(row.id);
      companies.set(key, list);
    }
  }
  let linked = 0;
  for (const [index, row] of events.rows.entries()) {
    const contactIds = new Set<string>();
    const companyIds = new Set<string>();
    for (const email of perEvent[index]) {
      for (const contact of contacts.get(`${row.workspace_id}|${email}`) ?? []) {
        contactIds.add(contact.id);
        if (contact.companyId) companyIds.add(contact.companyId);
      }
      const domain = canonicalDomain(email.split("@")[1] ?? "");
      if (domain && !isFreeMailDomain(domain)) {
        for (const id of companies.get(`${row.workspace_id}|${domain}`) ?? []) companyIds.add(id);
      }
    }
    const nextContacts = [...contactIds].sort();
    const nextCompanies = [...companyIds].sort();
    if (sameIds(row.contact_ids ?? [], nextContacts) && sameIds(row.company_ids ?? [], nextCompanies)) continue;
    await db.query(
      "update crm.calendar_events set contact_ids = $2::uuid[], company_ids = $3::uuid[] where id = $1",
      [row.id, nextContacts, nextCompanies],
    );
    linked += 1;
  }
  return linked;
}

export async function relinkCalendar(actor: UserActor) {
  return withActor(actor, (db) => linkEvents(db, actor));
}

async function readSources(actor: UserActor, accountId?: string, only?: CalendarSourceRef) {
  return withActor(actor, async (db) => {
    const sources: SyncSource[] = [];
    const microsoft = microsoftConfigured();
    if (!accountId && only?.kind !== "account" && microsoft) {
      const stored = await readStored(db, actor);
      if (stored && stored.status === "connected" && stored.refreshTokenCipher && (!only || only.id === stored.id)) {
        const state = await db.query<{ last_attempt_at: Date | string | null }>(
          "select last_attempt_at from crm.integration_state where connection_id = $1 and source = 'calendar'",
          [stored.id],
        );
        sources.push({
          kind: "connection",
          provider: "microsoft",
          id: stored.id,
          email: stored.email,
          label: null,
          tokens: stored,
          feed: null,
          lastAttemptAt: iso(state.rows[0]?.last_attempt_at ?? null),
          colorOffset: 0,
        });
      }
    }
    const accounts = await readAccounts(db, actor);
    for (const [index, account] of accounts.entries()) {
      if (accountId && account.id !== accountId) continue;
      if (only && (only.kind !== "account" || only.id !== account.id)) continue;
      if (account.status !== "connected") continue;
      if (account.provider === "ics" ? !account.feed : !account.refreshTokenCipher || !microsoft) continue;
      sources.push({
        kind: "account",
        provider: account.provider,
        id: account.id,
        email: account.email,
        label: account.displayName,
        tokens: account,
        feed: account.feed,
        lastAttemptAt: account.lastAttemptAt,
        colorOffset: (index + 1) * 3,
      });
    }
    sources.sort((left, right) => (left.lastAttemptAt ?? "").localeCompare(right.lastAttemptAt ?? ""));
    const profile = await db.query<{ meeting_link: string | null }>("select meeting_link from crm.profiles where id = $1", [actor.userId]);
    return { sources, ownLink: profile.rows[0]?.meeting_link ?? null };
  });
}

async function claimSource(actor: UserActor, source: SyncSource, force: boolean) {
  return withActor(actor, async (db) => {
    if (source.kind === "account") return claimAccount(db, source.id, force, SYNC_GAP_MS);
    return Boolean(await claimIntegration(db, calendarKey(actor, source.id), force, SYNC_GAP_MS));
  });
}

async function finishSource(
  actor: UserActor,
  source: SyncSource,
  values: { syncedAt?: string | null; error: string | null; scopeMissing: boolean },
) {
  await withActor(actor, async (db) => {
    if (source.kind === "account") {
      await finishAccount(db, source.id, values);
      return;
    }
    const key = calendarKey(actor, source.id);
    await finishIntegration(db, key, { syncedAt: values.syncedAt, error: values.error });
    await setScopeMissing(db, key, values.scopeMissing);
  });
}

async function saveSourceToken(actor: UserActor, source: SyncSource, token: MicrosoftToken) {
  await withActor(actor, async (db) => {
    if (source.kind === "account") {
      await storeAccountToken(db, source.id, token);
      return;
    }
    await storeToken(db, source.id, token);
    if (token.scope) await storeGrantedScopes(db, actor, source.id, token.scope);
  });
}

async function syncGraphSource(actor: UserActor, source: SyncSource, context: SyncContext): Promise<SourceOutcome> {
  const outcome: SourceOutcome = { saved: 0, removed: 0, calendars: 0, complete: true, scopeMissing: false };
  const window = calendarWindow(context.now);
  const missing = async () => {
    await finishSource(actor, source, { error: null, scopeMissing: true });
    return { ...outcome, complete: false, scopeMissing: true };
  };
  try {
    const token = await currentToken(source.tokens, context.fetchImpl);
    if (token.expiresAt !== source.tokens.accessTokenExpiresAt) await saveSourceToken(actor, source, token);
    if (grantsCalendar(token.scope) === false) return await missing();
    const listed = await fetchCalendars(token.accessToken, {
      fetchImpl: context.fetchImpl,
      deadline: context.deadline,
      colorOffset: source.colorOffset,
    });
    if (!listed.complete) outcome.complete = false;
    if (listed.complete) {
      await releaseGoneCalendars(actor, { kind: source.kind, id: source.id }, listed.calendars.map((calendar) => calendar.providerCalendarId), token.accessToken, {
        fetchImpl: context.fetchImpl,
        deadline: context.deadline,
      }).catch((error) => console.error("Removing calendar subscriptions failed", error instanceof Error ? error.message : error));
    }
    const listedTargets = await withActor(actor, (db) => saveCalendarList(db, actor, source, listed));
    const only = context.calendarIds;
    const targets = only ? listedTargets.filter((calendar) => only.includes(calendar.id)) : listedTargets;
    if (only) outcome.complete = false;
    if (source.kind === "connection") await flushBlocks(actor, source.id, token.scope ?? null, context);
    const seriesEvents = await ownSeriesEvents(actor.userId);
    for (const calendar of targets) {
      if (context.deadline - Date.now() < CALENDAR_RESERVE_MS) {
        outcome.complete = false;
        break;
      }
      try {
        const fetchStartedAt = await databaseNow();
        const fetched = withoutSeriesEvents(
          await fetchCalendarView(token.accessToken, window, {
            fetchImpl: context.fetchImpl,
            deadline: context.deadline,
            calendarId: calendar.providerCalendarId,
            ownLink: context.ownLink,
          }),
          seriesEvents,
        );
        const saved = await withActor(actor, (db) =>
          saveCalendarEvents(db, actor, source, calendar, fetched, window, context.now, fetchStartedAt),
        );
        outcome.saved += saved.saved;
        outcome.removed += saved.removed;
        outcome.calendars += 1;
        if (!fetched.complete) outcome.complete = false;
        if (source.kind === "connection") await readBackBlocks(actor, calendar.id, fetched, window, fetchStartedAt, token.accessToken, context);
      } catch (error) {
        if (error instanceof CalendarScopeError) {
          await withActor(actor, (db) => markCalendarError(db, calendar.id, CALENDAR_NO_ACCESS));
          continue;
        }
        const message = microsoftErrorText(error, SYNC_FAILED);
        await withActor(actor, (db) => markCalendarError(db, calendar.id, message));
        outcome.complete = false;
        outcome.error ??= message;
        if (REJECTED.test(message)) break;
      }
    }
    if (!outcome.error || !REJECTED.test(outcome.error)) {
      await keepCalendarSubscriptions(actor, { kind: source.kind, id: source.id }, token.accessToken, {
        fetchImpl: context.fetchImpl,
        deadline: context.deadline,
        only,
        placeholder: DEFAULT_CALENDAR_PLACEHOLDER,
        listed: listed.complete ? listed.calendars.map((calendar) => calendar.providerCalendarId) : undefined,
      }).catch((error) => console.error("Calendar subscriptions failed", error instanceof Error ? error.message : error));
    }
    if (!only) {
      await finishSource(actor, source, {
        syncedAt: outcome.complete ? new Date(context.now).toISOString() : null,
        error: outcome.error ?? null,
        scopeMissing: false,
      });
    }
    return outcome;
  } catch (error) {
    if (error instanceof CalendarScopeError) return missing();
    const message = microsoftErrorText(error, SYNC_FAILED);
    if (!context.calendarIds) await finishSource(actor, source, { error: message, scopeMissing: false });
    return { ...outcome, complete: false, error: message };
  }
}

async function ownSeriesEvents(userId: string) {
  const { seriesOutlookEvents } = await import("@/lib/crm/series-outlook");
  return seriesOutlookEvents(userId);
}

export function withoutSeriesEvents(fetched: CalendarFetch, seriesEvents: Set<string>): CalendarFetch {
  if (seriesEvents.size === 0) return fetched;
  return {
    ...fetched,
    events: fetched.events.filter((event) => !seriesEvents.has(event.providerEventId) && !(event.seriesMasterId && seriesEvents.has(event.seriesMasterId))),
  };
}

async function databaseNow() {
  const result = await query<{ now: Date }>("select clock_timestamp() as now");
  return new Date(result.rows[0].now).getTime();
}

async function flushBlocks(actor: UserActor, connectionId: string, scope: string | null, context: SyncContext) {
  let fresh = false;
  try {
    const { flushTaskBlocks } = await import("@/lib/crm/task-outlook");
    const granted = scope ?? (await withActor(actor, (db) => readGrantedScopes(db, connectionId)));
    await flushTaskBlocks(actor, connectionId, granted, {
      fetchImpl: context.fetchImpl,
      deadline: context.deadline - CALENDAR_RESERVE_MS,
      noted: (noted) => {
        fresh = noted;
      },
    });
  } catch (error) {
    console.error("Outlook task blocks failed", error);
  }
  try {
    const { flushReminderBlocks } = await import("@/lib/crm/reminder-outlook");
    const granted = scope ?? (await withActor(actor, (db) => readGrantedScopes(db, connectionId)));
    await flushReminderBlocks(actor, granted, { fetchImpl: context.fetchImpl, deadline: context.deadline - CALENDAR_RESERVE_MS, fresh });
  } catch (error) {
    console.error("Outlook reminder blocks failed", error);
  }
}

async function readBackBlocks(
  actor: UserActor,
  calendarId: string,
  fetched: CalendarFetch,
  window: { start: Date; end: Date },
  fetchStartedAt: number,
  accessToken: string,
  context: SyncContext,
) {
  try {
    const { readBackTaskBlocks } = await import("@/lib/crm/task-outlook");
    const { pushClickUpTask } = await import("@/lib/crm/clickup");
    await readBackTaskBlocks(actor, {
      calendarId,
      events: fetched.events,
      complete: fetched.complete,
      window,
      fetchStartedAt,
      fetchImpl: context.fetchImpl,
      isGone: (providerEventId) => graphEventGone(accessToken, providerEventId, context.fetchImpl).catch(() => false),
      pushClickUp: (owner, taskId) => pushClickUpTask(owner, taskId),
    });
  } catch (error) {
    console.error("Reading task blocks back from Outlook failed", error);
  }
  try {
    const { readBackReminderBlocks } = await import("@/lib/crm/reminder-outlook");
    await readBackReminderBlocks(actor, {
      calendarId,
      events: fetched.events,
      complete: fetched.complete,
      window,
      fetchStartedAt,
      isGone: (providerEventId) => graphEventGone(accessToken, providerEventId, context.fetchImpl).catch(() => false),
    });
  } catch (error) {
    console.error("Reading reminder blocks back from Outlook failed", error);
  }
}

async function feedWanted(actor: UserActor, source: SyncSource) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ wanted: boolean }>(
      "select (is_visible or use_for_crm) as wanted from crm.calendars where account_id = $1",
      [source.id],
    );
    return result.rows.length === 0 || result.rows.some((row) => row.wanted);
  });
}

async function syncFeedSource(actor: UserActor, source: SyncSource, context: SyncContext): Promise<SourceOutcome> {
  const outcome: SourceOutcome = { saved: 0, removed: 0, calendars: 0, complete: true, scopeMissing: false };
  const feed = source.feed;
  const nowIso = new Date(context.now).toISOString();
  try {
    if (!feed) throw new FeedError(FEED_FAILED);
    if (!(await feedWanted(actor, source))) {
      await finishSource(actor, source, { error: null, scopeMissing: false });
      return outcome;
    }
    let url: URL;
    try {
      url = new URL(decryptSecret(feed.urlCipher));
    } catch {
      throw new FeedError("Calendar link unreadable. Remove it and add it again.");
    }
    const recent = feed.fetchedAt !== null && context.now - new Date(feed.fetchedAt).getTime() < FEED_REFRESH_MS;
    const fetched = await fetchFeed(url, {
      etag: recent ? feed.etag : null,
      lastModified: recent ? feed.lastModified : null,
      fetchImpl: context.feedFetch,
      lookup: context.lookup,
      timeoutMs: context.deadline - Date.now() - CALENDAR_RESERVE_MS,
    });
    if (fetched.status === "not_modified") {
      await withActor(actor, (db) =>
        db.query(
          `update crm.calendars
           set last_attempt_at = now(), last_synced_at = $2, last_error = null
           where account_id = $1`,
          [source.id, nowIso],
        ),
      );
      outcome.calendars = 1;
      await finishSource(actor, source, { syncedAt: nowIso, error: null, scopeMissing: false });
      return outcome;
    }
    const window = calendarWindow(context.now);
    const parsed = readFeed(fetched.text, window, { ownLink: context.ownLink });
    const listed: CalendarListFetch = {
      calendars: [
        {
          providerCalendarId: FEED_CALENDAR_ID,
          name: source.label ?? parsed.name ?? feed.host ?? "Calendar",
          color: parsed.color ?? paletteColor(source.colorOffset),
          colorExplicit: parsed.color !== null,
          isDefault: false,
          canEdit: false,
          ownerEmail: null,
        },
      ],
      complete: true,
    };
    const targets = await withActor(actor, (db) => saveCalendarList(db, actor, source, listed));
    for (const calendar of targets) {
      const saved = await withActor(actor, (db) =>
        saveCalendarEvents(
          db,
          actor,
          source,
          calendar,
          { events: parsed.events, complete: parsed.complete, pages: 1 },
          window,
          context.now,
          Date.now(),
        ),
      );
      outcome.saved += saved.saved;
      outcome.removed += saved.removed;
      outcome.calendars += 1;
    }
    if (targets.length > 0) {
      await withActor(actor, (db) =>
        storeFeedState(db, source.id, { etag: fetched.etag, lastModified: fetched.lastModified, fetchedAt: nowIso }),
      );
    }
    outcome.complete = parsed.complete;
    await finishSource(actor, source, {
      syncedAt: parsed.complete ? nowIso : null,
      error: null,
      scopeMissing: false,
    });
    return outcome;
  } catch (error) {
    const message =
      error instanceof FeedError || error instanceof IcsParseError ? error.message : FEED_FAILED;
    if (!(error instanceof FeedError || error instanceof IcsParseError)) {
      console.error("Calendar link sync failed", feedErrorSummary(error));
    }
    await withActor(actor, (db) =>
      db.query("update crm.calendars set last_attempt_at = now(), last_error = $2 where account_id = $1", [
        source.id,
        message.slice(0, 500),
      ]),
    );
    await finishSource(actor, source, { error: message, scopeMissing: false });
    return { ...outcome, complete: false, error: message };
  }
}

const PROVIDERS: Record<
  CalendarProvider,
  (actor: UserActor, source: SyncSource, context: SyncContext) => Promise<SourceOutcome>
> = {
  microsoft: syncGraphSource,
  ics: syncFeedSource,
};

function syncSource(actor: UserActor, source: SyncSource, context: SyncContext) {
  return PROVIDERS[source.provider](actor, source, context);
}

export async function syncCalendar(
  actor: UserActor,
  options: {
    fetchImpl?: typeof fetch;
    feedFetch?: typeof fetch;
    lookup?: Lookup;
    deadline?: number;
    force?: boolean;
    now?: number;
    accountId?: string;
    source?: CalendarSourceRef;
    calendarIds?: string[];
  } = {},
): Promise<CalendarSyncResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = options.deadline ?? Date.now() + SYNC_BUDGET_MS;
  const result: CalendarSyncResult = {
    ran: false,
    saved: 0,
    removed: 0,
    linked: 0,
    complete: false,
    scopeMissing: false,
    calendars: 0,
  };
  const { sources, ownLink } = await readSources(actor, options.accountId, options.source);
  if (sources.length === 0) return { ...result, error: NOT_CONNECTED };
  const now = options.now ?? Date.now();
  let complete = true;
  let firstError: string | undefined;
  for (const source of sources) {
    if (deadline - Date.now() < CALENDAR_RESERVE_MS) {
      complete = false;
      break;
    }
    const claimed = options.calendarIds ? true : await claimSource(actor, source, Boolean(options.force));
    if (!claimed) continue;
    result.ran = true;
    const outcome = await syncSource(actor, source, {
      fetchImpl,
      calendarIds: options.calendarIds,
      ownLink,
      feedFetch: options.feedFetch,
      lookup: options.lookup,
      deadline,
      now,
    });
    result.saved += outcome.saved;
    result.removed += outcome.removed;
    result.calendars = (result.calendars ?? 0) + outcome.calendars;
    if (!outcome.complete) complete = false;
    if (source.kind === "connection" && outcome.scopeMissing) result.scopeMissing = true;
    if (outcome.error && (!firstError || source.kind === "connection")) firstError = outcome.error;
  }
  if (!result.ran) return { ...result, complete: false };
  try {
    result.linked = await relinkCalendar(actor);
  } catch (error) {
    console.error("Could not relink calendar events", error);
  }
  result.complete = complete && !result.scopeMissing;
  if (firstError) result.error = firstError;
  return result;
}

export async function resetCalendarSync(actor: UserActor, scope?: string | null) {
  await withActor(actor, async (db) => {
    const stored = await readStored(db, actor);
    if (!stored) return;
    await db.query(
      `update crm.integration_state
       set scope_missing = false, last_attempt_at = null, last_error = null
       where connection_id = $1 and source = 'calendar'`,
      [stored.id],
    );
    if (scope) await storeGrantedScopes(db, actor, stored.id, scope);
  });
}

async function readStatus(db: Db, actor: UserActor) {
  const stored = await readStored(db, actor);
  if (!stored) return null;
  const result = await db.query<{
    scope_missing: boolean;
    last_synced_at: Date | string | null;
    last_attempt_at: Date | string | null;
    last_error: string | null;
  }>(
    `select scope_missing, last_synced_at, last_attempt_at, last_error
     from crm.integration_state
     where connection_id = $1 and source = 'calendar'`,
    [stored.id],
  );
  const row = result.rows[0];
  return {
    stored,
    status: {
      connected: stored.status === "connected" && Boolean(stored.refreshTokenCipher),
      scopeMissing: Boolean(row?.scope_missing),
      lastSyncedAt: iso(row?.last_synced_at ?? null),
      lastAttemptAt: iso(row?.last_attempt_at ?? null),
      lastError: row?.last_error ?? null,
    } satisfies CalendarStatus,
  };
}

export async function getCalendarStatus(actor: UserActor): Promise<CalendarStatus | null> {
  return withActor(actor, async (db) => (await readStatus(db, actor))?.status ?? null);
}

function mapMeeting(row: EventRow): Meeting {
  return {
    id: row.id,
    subject: row.subject,
    startsAt: iso(row.starts_at)!,
    endsAt: iso(row.ends_at)!,
    isAllDay: row.is_all_day,
    location: row.location,
    webLink: row.web_link,
    joinUrl: row.online_meeting_url,
    organizer: readPerson(row.organizer),
    attendeeCount: row.attendee_count,
    granolaActivityId: row.granola_activity_id,
  };
}

export async function getMeetings(
  actor: UserActor,
  target: { contactId: string } | { companyId: string },
  now = Date.now(),
): Promise<MeetingsSummary> {
  assertScope(actor.scopes, "crm:read");
  const byContact = "contactId" in target;
  const id = byContact ? target.contactId : target.companyId;
  if (!isUuid(id)) return { scopeMissing: false, upcoming: [], recent: [] };
  return withActor(actor, async (db) => {
    const status = (await readStatus(db, actor))?.status;
    const column = byContact ? "contact_ids" : "company_ids";
    const notes = byContact
      ? "exists (select 1 from crm.activity_contacts l where l.activity_id = a.id and l.contact_id = $3)"
      : "(a.company_id = $3 or exists (select 1 from crm.activity_contacts l where l.activity_id = a.id and l.contact_id = any(m.contact_ids)))";
    const select = (upcoming: boolean) =>
      db.query<EventRow>(
        `select m.id, m.subject, m.starts_at, m.ends_at, m.is_all_day, m.location, m.web_link,
                coalesce(m.online_meeting_url, l.join_url) as online_meeting_url, m.organizer,
                jsonb_array_length(m.attendees)::int as attendee_count,
                g.id as granola_activity_id
         from (
           select distinct on (coalesce(e.ical_uid, e.id::text)) e.*
           from crm.calendar_events e
           left join crm.calendars c on c.id = e.calendar_id
           where e.workspace_id = $2
             and (e.user_id <> $1 or c.use_for_crm)
             and e.${column} @> array[$3]::uuid[]
             and not e.is_cancelled
             and ${upcoming ? "e.ends_at > $4" : "e.ends_at <= $4"}
           order by coalesce(e.ical_uid, e.id::text), (e.user_id = $1) desc, (e.connection_id is not null) desc,
             c.is_default desc nulls last, e.id
         ) m
         left join crm.calendar_event_links l on l.event_id = m.id
         left join lateral (
           select a.id from crm.activities a
           where a.workspace_id = m.workspace_id
             and a.archived_at is null
             and a.type = 'meeting'
             and a.metadata->>'source' = 'granola'
             and a.occurred_at between m.starts_at - interval '2 hours' and m.starts_at + interval '2 hours'
             and ${notes}
           order by abs(extract(epoch from a.occurred_at - m.starts_at))
           limit 1
         ) g on true
         order by m.starts_at ${upcoming ? "asc" : "desc"}
         limit ${MEETINGS_SHOWN}`,
        [actor.userId, actor.workspaceId, id, new Date(now).toISOString()],
      );
    const upcoming = await select(true);
    const recent = await select(false);
    return {
      scopeMissing: Boolean(status?.scopeMissing),
      upcoming: upcoming.rows.map(mapMeeting),
      recent: recent.rows.map(mapMeeting),
    };
  });
}

export async function listPeopleMet(actor: UserActor, now = Date.now()): Promise<MetPerson[]> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const events = await db.query<{
      ical_uid: string | null;
      subject: string | null;
      starts_at: Date | string;
      organizer: unknown;
      attendees: unknown;
    }>(
      `select e.ical_uid, e.subject, e.starts_at, e.organizer, e.attendees
       from crm.calendar_events e
       join crm.calendars c on c.id = e.calendar_id and c.use_for_crm
       where e.user_id = $1 and not e.is_cancelled and e.task_id is null and e.reminder_id is null
       order by e.starts_at desc`,
      [actor.userId],
    );
    if (events.rows.length === 0) return [];
    const internal = await internalAddresses(db, actor.workspaceId, await ownAddresses(db, actor), actor.userId);
    const people = new Map<string, MetPerson>();
    const meetings = new Set<string>();
    for (const row of events.rows) {
      const startsAt = iso(row.starts_at)!;
      if (row.ical_uid) {
        const key = `${row.ical_uid}|${startsAt}`;
        if (meetings.has(key)) continue;
        meetings.add(key);
      }
      const ref = { subject: row.subject, startsAt };
      const past = new Date(startsAt).getTime() <= now;
      const seen = new Set<string>();
      for (const person of [readPerson(row.organizer), ...readPeople(row.attendees)]) {
        if (!person || seen.has(person.email) || internal.isInternal(person.email) || isMeetingNoise(person.email)) continue;
        seen.add(person.email);
        const entry = people.get(person.email) ?? {
          email: person.email,
          name: null,
          meetings: 0,
          lastMeeting: null,
          nextMeeting: null,
          firstSeenAt: null,
        };
        entry.name ??= person.name;
        if (!entry.firstSeenAt || startsAt < entry.firstSeenAt) entry.firstSeenAt = startsAt;
        entry.meetings += 1;
        if (past && (!entry.lastMeeting || entry.lastMeeting.startsAt < startsAt)) entry.lastMeeting = ref;
        if (!past && (!entry.nextMeeting || entry.nextMeeting.startsAt > startsAt)) entry.nextMeeting = ref;
        people.set(person.email, entry);
      }
    }
    const emails = [...people.keys()];
    if (emails.length === 0) return [];
    const known = await db.query<{ email: string }>(
      `select normalized_email as email from crm.contacts
       where workspace_id in (select workspace_id from crm.workspace_members where user_id = $2)
         and archived_at is null and normalized_email = any($1::text[])
       union
       select email from crm.hidden_attendees
       where user_id = $2 and email = any($1::text[])`,
      [emails, actor.userId],
    );
    for (const row of known.rows) people.delete(row.email);
    return [...people.values()]
      .sort((left, right) => {
        if (left.lastMeeting && right.lastMeeting) {
          return right.lastMeeting.startsAt.localeCompare(left.lastMeeting.startsAt);
        }
        if (left.lastMeeting || right.lastMeeting) return left.lastMeeting ? -1 : 1;
        return (left.nextMeeting?.startsAt ?? "").localeCompare(right.nextMeeting?.startsAt ?? "");
      })
      .slice(0, PEOPLE_SHOWN);
  });
}

export function wantedEmail(email: unknown) {
  const wanted = typeof email === "string" ? canonicalEmail(email) : null;
  if (!wanted) {
    throw new CrmError("invalid_input", "Enter a valid email address.", 400, { field: "email" });
  }
  return wanted;
}

export async function hideAttendee(actor: UserActor, email: string) {
  assertScope(actor.scopes, "crm:read");
  const wanted = wantedEmail(email);
  await withActor(actor, async (db) => {
    await db.query(
      `insert into crm.hidden_attendees (user_id, workspace_id, email)
       values ($1, $2, $3)
       on conflict do nothing`,
      [actor.userId, actor.workspaceId, wanted],
    );
  });
}

export async function createContactFromPerson(
  actor: UserActor,
  person: { name: string | null; email: string },
  own: (string | null | undefined)[],
) {
  const created = await createContactFromAttendee(actor, person, own);
  try {
    await relinkCalendar(actor);
  } catch (error) {
    console.error("Could not relink calendar events", error);
  }
  return created;
}

export async function createContactFromMeeting(actor: UserActor, email: string) {
  const wanted = wantedEmail(email);
  const found = await withActor(actor, async (db) => {
    const result = await db.query<{ organizer: unknown; attendees: unknown }>(
      `select organizer, attendees from crm.calendar_events
       where user_id = $1
         and (attendees @> $2::jsonb or organizer->>'email' = $3)
       order by starts_at desc
       limit 20`,
      [actor.userId, JSON.stringify([{ email: wanted }]), wanted],
    );
    let name: string | null = null;
    let present = false;
    for (const row of result.rows) {
      for (const person of [readPerson(row.organizer), ...readPeople(row.attendees)]) {
        if (person?.email !== wanted) continue;
        present = true;
        name ??= person.name;
      }
    }
    return { present, name, own: await ownAddresses(db, actor) };
  });
  if (!found.present) {
    throw new CrmError("invalid_input", "That person isn't in your calendar.", 400, { field: "email" });
  }
  return createContactFromPerson(actor, { name: found.name, email: wanted }, found.own);
}
