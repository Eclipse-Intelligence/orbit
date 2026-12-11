import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import type { ClickUpTask } from "@/lib/clickup";
import {
  createContactFromMeeting,
  getCalendarStatus,
  getMeetings,
  hideAttendee,
  listPeopleMet,
  resetCalendarSync,
  syncCalendar,
} from "@/lib/crm/calendar";
import { captureStatus } from "@/lib/crm/capture";
import { findClickUpLink } from "@/lib/crm/clickup";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { withActor } from "@/lib/crm/context";
import { createContactFromAttendee, ensureIntegration } from "@/lib/crm/conversations";
import { saveMailbox, syncMailbox } from "@/lib/crm/inbox";
import { listCalendarItems } from "@/lib/crm/calendars";
import { saveMeetingLink } from "@/lib/crm/invites";
import { saveOtherEmails } from "@/lib/crm/profile";
import { DEFAULT_STEPS } from "@/lib/crm/scheduler";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import {
  calendarViewUrl,
  fetchCalendarView,
  graphInstant,
  toCalendarEvent,
  type GraphEvent,
} from "@/lib/microsoft/calendar";
import { NOTES_MAX } from "@/lib/meeting-links";
import { grantsCalendar, MICROSOFT_SCOPES } from "@/lib/microsoft/oauth";
import { createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase } from "./helpers";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type Call = { url: string; init?: RequestInit };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function utc(at: number) {
  return { dateTime: new Date(at).toISOString().replace("Z", "0000"), timeZone: "UTC" };
}

function graphEvent(
  id: string,
  startsAt: number,
  extra: Partial<GraphEvent> & { people?: { name?: string; email: string; type?: string }[] } = {},
): GraphEvent {
  const { people, ...rest } = extra;
  return {
    id,
    iCalUId: `ical-${id}`,
    subject: `Meeting ${id}`,
    start: utc(startsAt),
    end: utc(startsAt + HOUR),
    isAllDay: false,
    isCancelled: false,
    location: { displayName: "Room 1" },
    webLink: `https://outlook.office365.com/owa/?itemid=${id}`,
    onlineMeeting: { joinUrl: `https://teams.microsoft.com/l/meetup-join/${id}` },
    organizer: { emailAddress: { name: "Founder", address: "founder@orbit-calendar.test" } },
    attendees: (people ?? []).map((person) => ({
      type: person.type ?? "required",
      status: { response: "accepted" },
      emailAddress: { name: person.name ?? person.email, address: person.email },
    })),
    ...rest,
  };
}

export const MAIN_CALENDARS = [
  { id: "cal-main", name: "Calendar", isDefaultCalendar: true, hexColor: "", color: "auto", canEdit: true },
];

function isCalendarList(url: string) {
  return new URL(url).pathname.endsWith("/me/calendars");
}

function graphStub(
  pages: () => GraphEvent[][],
  calls: Call[],
  options: { status?: number; code?: string; calendars?: unknown[] } = {},
) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (options.status) return json({ error: { code: options.code, message: "Access is denied." } }, options.status);
    const parsed = new URL(url);
    if (isCalendarList(url)) return json({ value: options.calendars ?? MAIN_CALENDARS });
    const list = pages();
    const page = Number(parsed.searchParams.get("page") ?? "0");
    const next = page + 1 < list.length ? `${parsed.origin}${parsed.pathname}?page=${page + 1}` : undefined;
    return json({ value: list[page] ?? [], ...(next ? { "@odata.nextLink": next } : {}) });
  }) as typeof fetch;
}

async function connect(actor: UserActor, email: string, expiresAt = new Date(Date.now() + HOUR).toISOString()) {
  await saveMailbox(actor, {
    email,
    refreshToken: "refresh-token",
    accessToken: "access-token",
    expiresAt,
  });
}

async function eventRows(userId: string) {
  const result = await getAdminPool().query<{
    provider_event_id: string;
    subject: string | null;
    starts_at: Date;
    is_cancelled: boolean;
    contact_ids: string[];
    company_ids: string[];
    attendees: { name: string | null; email: string; response: string | null }[];
  }>(
    `select provider_event_id, subject, starts_at, is_cancelled, contact_ids, company_ids, attendees
     from crm.calendar_events where user_id = $1 order by provider_event_id`,
    [userId],
  );
  return new Map(result.rows.map((row) => [row.provider_event_id, row]));
}

before(async () => {
  await resetDatabase();
  process.env.MICROSOFT_CLIENT_ID = "test-client";
  process.env.MICROSOFT_CLIENT_SECRET = "test-secret";
});

after(async () => {
  await getPool().end();
});

describe("graph calendar view", () => {
  it("asks for the default scopes including the calendar", () => {
    assert.equal(MICROSOFT_SCOPES, "offline_access Mail.ReadWrite Mail.Send User.Read Calendars.ReadWrite");
    assert.equal(grantsCalendar("openid https://graph.microsoft.com/Calendars.Read Mail.Read"), true);
    assert.equal(grantsCalendar("https%3A%2F%2Fgraph.microsoft.com%2Fcalendars.readwrite"), true);
    assert.equal(grantsCalendar("Mail.Read Mail.Send User.Read"), false);
    assert.equal(grantsCalendar(null), null);
    assert.equal(grantsCalendar(""), null);
  });

  it("reads UTC and zoned graph times", () => {
    assert.equal(
      graphInstant({ dateTime: "2026-10-16T13:00:00.0000000", timeZone: "UTC" }),
      "2026-10-16T13:00:00.000Z",
    );
    assert.equal(
      graphInstant({ dateTime: "2026-10-16T14:00:00.0000000", timeZone: "Europe/London" }),
      "2026-10-16T13:00:00.000Z",
    );
    assert.equal(graphInstant({ dateTime: "2026-10-16T13:00:00", timeZone: null }), "2026-10-16T13:00:00.000Z");
    assert.equal(graphInstant({ dateTime: "not a date", timeZone: "UTC" }), null);
    assert.equal(graphInstant(null), null);
  });

  it("drops rooms, cleans attendees and prefers the join url", () => {
    const event = toCalendarEvent({
      ...graphEvent("e1", Date.UTC(2026, 9, 16, 13)),
      attendees: [
        { type: "required", status: { response: "accepted" }, emailAddress: { name: "Jane", address: "JANE@Acme.com" } },
        { type: "resource", emailAddress: { name: "Room", address: "room@acme.com" } },
        { type: "optional", status: { response: "none" }, emailAddress: { name: "jane@acme.com", address: "jane@acme.com" } },
        { type: "optional", emailAddress: { name: "bob@acme.com", address: "bob@acme.com" } },
        { type: "optional", emailAddress: { name: "No address" } },
      ],
      onlineMeetingUrl: "https://example.com/legacy",
      webLink: "javascript:alert(1)",
    })!;
    assert.deepEqual(event.attendees, [
      { name: "Jane", email: "jane@acme.com", response: "accepted" },
      { name: null, email: "bob@acme.com", response: null },
    ]);
    assert.equal(event.onlineMeetingUrl, "https://teams.microsoft.com/l/meetup-join/e1");
    assert.equal(event.webLink, null);
    assert.equal(event.startsAt, "2026-10-16T13:00:00.000Z");
    assert.equal(toCalendarEvent({ id: "", start: utc(0), end: utc(0) }), null);
  });

  it("pages with nextLink, asks for UTC and stops at the page cap", async () => {
    const start = new Date("2026-09-14T12:00:00.000Z");
    const end = new Date("2026-12-13T12:00:00.000Z");
    const first = new URL(calendarViewUrl(start, end));
    assert.equal(first.pathname, "/v1.0/me/calendarView");
    assert.equal(first.searchParams.get("startDateTime"), "2026-09-14T12:00:00.000Z");
    assert.equal(first.searchParams.get("endDateTime"), "2026-12-13T12:00:00.000Z");
    assert.equal(first.searchParams.get("$top"), "100");
    assert.match(first.searchParams.get("$select") ?? "", /attendees/);
    assert.match(first.searchParams.get("$select") ?? "", /onlineMeeting,/);
    assert.match(first.searchParams.get("$select") ?? "", /,body$/);
    assert.doesNotMatch(new URL(calendarViewUrl(start, end, null, { body: false })).searchParams.get("$select") ?? "", /body/);

    const at = Date.UTC(2026, 9, 16, 13);
    const pages = [[graphEvent("a", at), graphEvent("b", at)], [graphEvent("b", at), graphEvent("c", at)], [graphEvent("d", at)]];
    const calls: Call[] = [];
    const fetched = await fetchCalendarView("token", { start, end }, { fetchImpl: graphStub(() => pages, calls) });
    assert.equal(fetched.complete, true);
    assert.deepEqual(
      fetched.events.map((event) => event.providerEventId),
      ["a", "b", "c", "d"],
    );
    assert.equal(calls.length, 3);
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.equal(headers.prefer, 'outlook.timezone="UTC", outlook.body-content-type="text"');
    assert.equal(headers.authorization, "Bearer token");

    const capped: Call[] = [];
    const partial = await fetchCalendarView(
      "token",
      { start, end },
      { fetchImpl: graphStub(() => pages, capped), pageLimit: 2 },
    );
    assert.equal(partial.complete, false);
    assert.equal(capped.length, 2);

    const outOfTime = await fetchCalendarView(
      "token",
      { start, end },
      { fetchImpl: graphStub(() => pages, []), deadline: Date.now() + 1000 },
    );
    assert.equal(outOfTime.complete, false);
    assert.equal(outOfTime.events.length, 0);

    const foreign = (async () =>
      json({ value: [graphEvent("x", at)], "@odata.nextLink": "https://evil.example/next" })) as typeof fetch;
    const stopped = await fetchCalendarView("token", { start, end }, { fetchImpl: foreign });
    assert.equal(stopped.complete, false);
    assert.equal(stopped.events.length, 1);
  });
});

describe("calendar notes and join links", () => {
  it("stores the description and finds the join link in the location or the body", async () => {
    const owner = await createUser("mark@orbit-notes.test", "Mark");
    await connect(owner, "mark@orbit-notes.test");
    await saveMeetingLink(owner, "https://rooms.orbit-notes.test/mark");
    const client = (await createContact(owner, { firstName: "Cara", lastName: "Client", email: "cara@client-notes.test" })).body.contact.id;
    const guest = await createUser("guest@orbit-notes.test", "Guest");
    const bystander = await createUser("bystander@orbit-notes.test", "Bystander");
    for (const member of [guest, bystander]) {
      await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [
        owner.workspaceId,
        member.userId,
      ]);
    }
    const now = Date.now();
    const zoom = "https://us02web.zoom.us/j/81234567890?pwd=abc";
    const meet = "https://meet.google.com/abc-defg-hij";
    const safe = `https://eur02.safelinks.protection.outlook.com/?url=${encodeURIComponent(meet)}&data=05%7C02&reserved=0`;
    const text = (content: string) => ({ contentType: "text", content });
    const people = [{ email: "cara@client-notes.test" }, { email: "guest@orbit-notes.test" }];
    const pages = [
      [
        graphEvent("teams", now + DAY, {
          body: text("Agenda\r\n________________\r\nJoin the meeting now<https://teams.microsoft.com/l/meetup-join/other>"),
        }),
        graphEvent("zoom", now + DAY, {
          onlineMeeting: null,
          location: { displayName: zoom },
          body: text(`Hi all\r\nAlso on ${meet}`),
        }),
        graphEvent("meet", now + DAY, {
          onlineMeeting: null,
          location: { displayName: "Office" },
          body: text(`Agenda: pricing\r\nQuestions to jane@acme.com\r\nJoin<${safe}>`),
          people,
        }),
        graphEvent("own", now + DAY, {
          onlineMeeting: null,
          location: { displayName: "" },
          body: { contentType: "html", content: '<p>Call on <a href="https://rooms.orbit-notes.test/mark">my room</a></p>' },
        }),
        graphEvent("plain", now + DAY, {
          onlineMeeting: null,
          location: { displayName: "Room 1" },
          body: text(`${"Long agenda line\n".repeat(1000)}End`),
        }),
        graphEvent("bare", now + DAY, { onlineMeeting: null, body: null }),
        graphEvent("orphan", now + DAY, { onlineMeeting: null, organizer: null, body: text("Feed text with no organiser") }),
        graphEvent("legacy", now + DAY, {
          onlineMeeting: null,
          organizer: { emailAddress: { name: "Old Exchange", address: "/O=EXCHANGELABS/OU=EXCHANGE ADMINISTRATIVE GROUP/CN=RECIPIENTS/CN=X" } },
          body: text("Legacy organiser text"),
        }),
        graphEvent("team", now + DAY, {
          onlineMeeting: null,
          location: { displayName: "Office" },
          body: text("Team room https://whereby.com/orbit-notes-team"),
          people: [{ email: "cara@client-notes.test" }, { email: "rooms@orbit-notes.test" }],
        }),
        graphEvent("internal", now + DAY, {
          onlineMeeting: null,
          organizer: { emailAddress: { name: "Guest", address: "guest@orbit-notes.test" } },
          body: text("Team stand-up notes"),
        }),
      ],
    ];
    const calls: Call[] = [];
    const result = await syncCalendar(owner, { fetchImpl: graphStub(() => pages, calls), now });
    assert.equal(result.error, undefined);
    assert.equal(result.saved, 10);
    const view = calls.find((call) => !isCalendarList(call.url))!;
    assert.match(new URL(view.url).searchParams.get("$select") ?? "", /\bbody\b/);
    assert.match((view.init?.headers as Record<string, string>).prefer, /outlook\.body-content-type="text"/);

    const stored = async () => {
      const rows = await getAdminPool().query<{ provider_event_id: string; online_meeting_url: string | null; join_url: string | null; notes: string | null }>(
        `select e.provider_event_id, e.online_meeting_url, l.join_url, n.notes
         from crm.calendar_events e
         left join crm.calendar_event_links l on l.event_id = e.id
         left join crm.calendar_event_notes n on n.event_id = e.id
         where e.user_id = $1`,
        [owner.userId],
      );
      return new Map(rows.rows.map((row) => [row.provider_event_id, row]));
    };
    const byId = await stored();
    assert.equal(byId.get("teams")!.online_meeting_url, "https://teams.microsoft.com/l/meetup-join/teams");
    assert.equal(byId.get("teams")!.join_url, null);
    assert.equal(byId.get("teams")!.notes, "Agenda\n________________\nJoin the meeting now<https://teams.microsoft.com/l/meetup-join/other>");
    assert.equal(byId.get("zoom")!.online_meeting_url, zoom);
    assert.equal(byId.get("zoom")!.join_url, null);
    assert.equal(byId.get("meet")!.online_meeting_url, null);
    assert.equal(byId.get("meet")!.join_url, meet);
    assert.equal(byId.get("meet")!.notes, `Agenda: pricing\nQuestions to jane@acme.com\nJoin<${meet}>`);
    assert.equal(byId.get("own")!.online_meeting_url, null);
    assert.equal(byId.get("own")!.join_url, "https://rooms.orbit-notes.test/mark");
    assert.equal(byId.get("own")!.notes, "Call on my room <https://rooms.orbit-notes.test/mark>");
    assert.equal(byId.get("plain")!.join_url, null);
    assert.equal(byId.get("plain")!.notes!.length, NOTES_MAX);
    assert.ok(byId.get("plain")!.notes!.endsWith("…"));
    assert.equal(byId.get("bare")!.online_meeting_url, null);
    assert.equal(byId.get("bare")!.notes, null);

    const items = await listCalendarItems(owner, { start: new Date(now), end: new Date(now + 2 * DAY) });
    const meetItem = items.find((item) => item.subject === "Meeting meet")!;
    assert.equal(meetItem.joinUrl, meet);
    assert.match(meetItem.notes ?? "", /jane@acme\.com/);
    assert.equal(meetItem.descriptionFromOutside, true);
    assert.equal(meetItem.joinFromDescription, true);
    const internalItem = items.find((item) => item.subject === "Meeting internal")!;
    assert.equal(internalItem.notes, "Team stand-up notes");
    assert.equal(internalItem.descriptionFromOutside, false);
    assert.equal(items.find((item) => item.subject === "Meeting bare")!.descriptionFromOutside, false);
    assert.equal(items.find((item) => item.subject === "Meeting orphan")!.descriptionFromOutside, true);
    assert.equal(items.find((item) => item.subject === "Meeting legacy")!.descriptionFromOutside, true);

    for (const member of [guest, bystander]) {
      const notes = await queryAsUser<{ count: number }>(member.userId, "select count(*)::int as count from crm.calendar_event_notes");
      assert.equal(notes[0].count, 0);
      const visible = await queryAsUser<{ count: number }>(member.userId, "select count(*)::int as count from crm.calendar_events where provider_event_id = 'meet'");
      assert.equal(visible[0].count, 1);
    }
    await assert.rejects(
      queryAsUser(guest.userId, "insert into crm.calendar_event_notes (event_id, user_id, workspace_id, notes) select id, user_id, workspace_id, 'x' from crm.calendar_events where provider_event_id = 'meet'"),
      /row-level security/,
    );
    const guestLinks = await queryAsUser<{ join_url: string }>(guest.userId, "select join_url from crm.calendar_event_links");
    assert.deepEqual(guestLinks.map((row) => row.join_url), [meet]);
    const bystanderLinks = await queryAsUser<{ count: number }>(bystander.userId, "select count(*)::int as count from crm.calendar_event_links");
    assert.equal(bystanderLinks[0].count, 0);
    await saveOtherEmails(bystander, ["cara@client-notes.test", "guest@orbit-notes.test"]);
    const claimed = await queryAsUser<{ count: number }>(bystander.userId, "select count(*)::int as count from crm.calendar_event_links");
    assert.equal(claimed[0].count, 0);
    const connectAccount = (email: string) =>
      getAdminPool().query(
        "insert into crm.calendar_accounts (workspace_id, user_id, provider, email, status, refresh_token) values ($1, $2, 'microsoft', $3, 'connected', 'token')",
        [owner.workspaceId, bystander.userId, email],
      );
    await connectAccount("cara@client-notes.test");
    const spoofed = await queryAsUser<{ join_url: string }>(bystander.userId, "select join_url from crm.calendar_event_links");
    assert.deepEqual(spoofed, []);
    await connectAccount("rooms@orbit-notes.test");
    const sameDomain = await queryAsUser<{ join_url: string }>(bystander.userId, "select join_url from crm.calendar_event_links");
    assert.deepEqual(sameDomain.map((row) => row.join_url), ["https://whereby.com/orbit-notes-team"]);
    await getAdminPool().query("delete from crm.calendar_accounts where user_id = $1", [bystander.userId]);
    const changed = await queryAsUser(guest.userId, "update crm.calendar_event_links set join_url = 'https://evil.example/x' returning event_id");
    assert.deepEqual(changed, []);
    const removed = await queryAsUser(guest.userId, "delete from crm.calendar_event_links returning event_id");
    assert.deepEqual(removed, []);

    assert.equal((await getMeetings(owner, { contactId: client }, now)).upcoming[0].joinUrl, meet);
    const asMember = (member: UserActor): UserActor => ({ ...member, workspaceId: owner.workspaceId, role: "member", scopes: scopesForRole("member") });
    assert.equal((await getMeetings(asMember(guest), { contactId: client }, now)).upcoming[0].joinUrl, meet);
    const forBystander = await getMeetings(asMember(bystander), { contactId: client }, now);
    assert.equal(forBystander.upcoming[0].subject, "Meeting meet");
    assert.equal(forBystander.upcoming[0].joinUrl, null);
    assert.equal(JSON.stringify(forBystander).includes("pricing"), false);

    pages[0][2] = graphEvent("meet", now + DAY, { onlineMeeting: null, location: { displayName: "Office" }, body: text("Moved to the office"), people });
    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    await syncCalendar(owner, { fetchImpl: graphStub(() => pages, []), now });
    const updated = (await stored()).get("meet")!;
    assert.deepEqual({ ...updated }, { provider_event_id: "meet", online_meeting_url: null, join_url: null, notes: "Moved to the office" });

    await getAdminPool().query("delete from crm.calendar_events where user_id = $1 and provider_event_id = 'own'", [owner.userId]);
    const orphans = await getAdminPool().query<{ count: number }>(
      `select (select count(*) from crm.calendar_event_notes n where not exists (select 1 from crm.calendar_events e where e.id = n.event_id))
            + (select count(*) from crm.calendar_event_links l where not exists (select 1 from crm.calendar_events e where e.id = l.event_id)) as count`,
    );
    assert.equal(Number(orphans.rows[0].count), 0);
  });

  it("keeps descriptions and description links with their owner when they move workspace", async () => {
    const owner = await createUser("mover@orbit-notes.test", "Mover");
    await connect(owner, "mover@orbit-notes.test");
    const other = await createUser("host@orbit-notes.test", "Host");
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [other.workspaceId, owner.userId]);
    const now = Date.now();
    const meet = "https://meet.google.com/abc-defg-hij";
    const event = (body: string) =>
      graphEvent("moving", now + DAY, { onlineMeeting: null, location: { displayName: "Office" }, body: { contentType: "text", content: body } });
    let pages = [[event(`Agenda\r\nJoin ${meet}`)]];
    await syncCalendar(owner, { fetchImpl: graphStub(() => pages, []), now });
    await getAdminPool().query("select private.move_personal_rows($1, $2, $3)", [owner.userId, owner.workspaceId, other.workspaceId]);
    const moved: UserActor = { ...owner, workspaceId: other.workspaceId, role: "member", scopes: scopesForRole("member") };
    const rows = await getAdminPool().query<{ notes: number; links: number }>(
      `select (select count(*)::int from crm.calendar_event_notes where user_id = $1 and workspace_id = $2) as notes,
              (select count(*)::int from crm.calendar_event_links where user_id = $1 and workspace_id = $2) as links`,
      [owner.userId, other.workspaceId],
    );
    assert.deepEqual(rows.rows[0], { notes: 1, links: 1 });
    const items = await listCalendarItems(moved, { start: new Date(now), end: new Date(now + 2 * DAY) });
    assert.equal(items[0].notes, `Agenda\nJoin ${meet}`);
    assert.equal(items[0].joinUrl, meet);
    pages = [[event("No link any more")]];
    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    const again = await syncCalendar(moved, { fetchImpl: graphStub(() => pages, []), now });
    assert.equal(again.error, undefined);
    const after = await listCalendarItems(moved, { start: new Date(now), end: new Date(now + 2 * DAY) });
    assert.equal(after[0].notes, "No link any more");
    assert.equal(after[0].joinUrl, null);
  });

  it("re-applies the notes migration", async () => {
    const sql = readFileSync("supabase/migrations/20270113000000_calendar_notes.sql", "utf8");
    await getAdminPool().query("alter table crm.calendar_events add column if not exists notes text");
    await getAdminPool().query(
      "alter table crm.calendar_events add constraint calendar_events_notes_length check (notes is null or char_length(notes) <= 8000)",
    );
    await getAdminPool().query(sql);
    await getAdminPool().query(sql);
    const column = await getAdminPool().query("select 1 from information_schema.columns where table_schema = 'crm' and table_name = 'calendar_events' and column_name = 'notes'");
    assert.equal(column.rowCount, 0);
    const tables = await getAdminPool().query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('calendar_event_notes', 'calendar_event_links') order by relname",
    );
    assert.deepEqual(tables.rows, [
      { relname: "calendar_event_links", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "calendar_event_notes", relrowsecurity: true, relforcerowsecurity: true },
    ]);
    await assert.rejects(
      getAdminPool().query("update crm.calendar_event_notes set notes = repeat('x', 8001)"),
      /calendar_event_notes_length/,
    );
  });
});

describe("calendar sync", () => {
  let owner: UserActor;
  let acmeId: string;
  let janeId: string;
  let gmailCompanyId: string;
  let pages: GraphEvent[][];
  const now = Date.now();

  before(async () => {
    owner = await createUser("founder@orbit-calendar.test", "Founder");
    await saveOtherEmails(owner, ["founder@ridgeon.me"]);
    await connect(owner, "founder@orbit-calendar.test");
    acmeId = (await createCompany(owner, { name: "Acme", domain: "acme.com" })).body.company.id;
    gmailCompanyId = (await createCompany(owner, { name: "Gmail people", domain: "gmail.com" })).body.company.id;
    await createCompany(owner, { name: "Ridgeon", domain: "ridgeon.me" });
    janeId = (
      await createContact(owner, { firstName: "Jane", lastName: "Doe", email: "jane@acme.com", companyId: acmeId })
    ).body.contact.id;
  });

  beforeEach(async () => {
    await getAdminPool().query(
      "update crm.integration_state set last_attempt_at = null where source = 'calendar'",
    );
  });

  it("stores the window, links contacts and companies, and skips internal and free-mail domains", async () => {
    pages = [
      [
        graphEvent("past", now - 2 * DAY, {
          subject: "Renewal kickoff",
          people: [
            { name: "Jane Doe", email: "jane@acme.com" },
            { name: "Partner", email: "partner@ridgeon.me" },
            { name: "Me", email: "founder@ridgeon.me" },
          ],
        }),
        graphEvent("next", now + 2 * DAY, {
          subject: "Renewal review",
          people: [{ name: "Raj", email: "raj@acme.com" }],
        }),
      ],
      [
        graphEvent("gmail", now + 3 * DAY, {
          people: [{ name: "Pat", email: "pat@gmail.com" }],
        }),
        graphEvent("cancelled", now + 4 * DAY, { isCancelled: true, people: [{ email: "jane@acme.com" }] }),
      ],
    ];
    const calls: Call[] = [];
    const result = await syncCalendar(owner, { fetchImpl: graphStub(() => pages, calls), now });
    assert.equal(result.ran, true, result.error);
    assert.equal(result.error, undefined);
    assert.equal(result.complete, true);
    assert.equal(result.saved, 4);
    assert.ok(isCalendarList(calls[0].url));
    const url = new URL(calls[1].url);
    assert.equal(url.pathname, "/v1.0/me/calendars/cal-main/calendarView");
    assert.equal(url.searchParams.get("startDateTime"), new Date(now - 30 * DAY).toISOString());
    assert.equal(url.searchParams.get("endDateTime"), new Date(now + 60 * DAY).toISOString());

    const rows = await eventRows(owner.userId);
    assert.deepEqual(rows.get("past")!.contact_ids, [janeId]);
    assert.deepEqual(rows.get("past")!.company_ids, [acmeId]);
    assert.deepEqual(rows.get("next")!.contact_ids, []);
    assert.deepEqual(rows.get("next")!.company_ids, [acmeId]);
    assert.deepEqual(rows.get("gmail")!.company_ids, []);
    assert.equal(rows.get("cancelled")!.is_cancelled, true);
    assert.ok(!rows.get("gmail")!.company_ids.includes(gmailCompanyId));

    const again = await syncCalendar(owner, { fetchImpl: graphStub(() => pages, []), now });
    assert.equal(again.ran, false);

    const status = await getCalendarStatus(owner);
    assert.equal(status?.scopeMissing, false);
    assert.equal(status?.lastSyncedAt, new Date(now).toISOString());
  });

  it("updates changed events and removes vanished ones only after a complete fetch", async () => {
    pages = [
      [
        graphEvent("past", now - 2 * DAY, {
          subject: "Renewal kickoff (moved)",
          people: [{ name: "Jane Doe", email: "jane@acme.com" }],
        }),
        graphEvent("next", now + 2 * DAY, {
          subject: "Renewal review",
          people: [{ name: "Raj", email: "raj@acme.com" }],
        }),
      ],
      [graphEvent("gmail", now + 3 * DAY, { people: [{ name: "Pat", email: "pat@gmail.com" }] })],
    ];
    const failing = await syncCalendar(owner, {
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (isCalendarList(String(input))) return json({ value: MAIN_CALENDARS });
        if (new URL(String(input)).searchParams.get("page")) return json({ error: { message: "Page two failed" } }, 503);
        return json({ value: pages[0], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendarView?page=1" });
      }) as typeof fetch,
      now,
    });
    assert.equal(failing.error, "Couldn't read the calendar. Try again.");
    assert.doesNotMatch(failing.error ?? "", /Page two failed/);
    assert.equal((await eventRows(owner.userId)).size, 4);

    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    const capped = await syncCalendar(owner, {
      fetchImpl: graphStub(() => [pages[0], ...Array<GraphEvent[]>(20).fill([])], []),
      now,
    });
    assert.equal(capped.complete, false);
    assert.equal((await eventRows(owner.userId)).size, 4);

    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    const full = await syncCalendar(owner, { fetchImpl: graphStub(() => pages, []), now });
    assert.equal(full.complete, true);
    assert.equal(full.removed, 1);
    const rows = await eventRows(owner.userId);
    assert.deepEqual([...rows.keys()], ["gmail", "next", "past"]);
    assert.equal(rows.get("past")!.subject, "Renewal kickoff (moved)");
  });

  it("shows upcoming and recent meetings with Granola notes nearby", async () => {
    const granola = await getAdminPool().query<{ id: string }>(
      `insert into crm.activities (workspace_id, type, title, occurred_at, contact_id, company_id, metadata)
       values ($1, 'meeting', 'Renewal kickoff', $2, $3, $4, '{"source":"granola"}'::jsonb)
       returning id`,
      [owner.workspaceId, new Date(now - 2 * DAY + 30 * 60 * 1000).toISOString(), janeId, acmeId],
    );
    await getAdminPool().query(
      `insert into crm.activities (workspace_id, type, title, occurred_at, contact_id, metadata)
       values ($1, 'meeting', 'Far away', $2, $3, '{"source":"granola"}'::jsonb)`,
      [owner.workspaceId, new Date(now + 2 * DAY - 3 * HOUR).toISOString(), janeId],
    );
    const forJane = await getMeetings(owner, { contactId: janeId }, now);
    assert.equal(forJane.scopeMissing, false);
    assert.deepEqual(forJane.upcoming, []);
    assert.equal(forJane.recent.length, 1);
    assert.equal(forJane.recent[0].subject, "Renewal kickoff (moved)");
    assert.equal(forJane.recent[0].granolaActivityId, granola.rows[0].id);
    assert.equal(forJane.recent[0].organizer?.email, "founder@orbit-calendar.test");
    assert.equal(forJane.recent[0].attendeeCount, 1);

    const forAcme = await getMeetings(owner, { companyId: acmeId }, now);
    assert.deepEqual(
      forAcme.upcoming.map((meeting) => [meeting.subject, meeting.granolaActivityId]),
      [["Renewal review", null]],
    );
    assert.equal(forAcme.upcoming[0].joinUrl, "https://teams.microsoft.com/l/meetup-join/next");
    assert.equal(forAcme.recent[0].granolaActivityId, granola.rows[0].id);
    assert.deepEqual(await getMeetings(owner, { contactId: "not-a-uuid" }, now), {
      scopeMissing: false,
      upcoming: [],
      recent: [],
    });
  });

  it("keeps events private to the owner, apart from CRM meetings", async () => {
    const teammate = await createUser("teammate@orbit-calendar.test", "Teammate");
    await getAdminPool().query(
      "insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')",
      [owner.workspaceId, teammate.userId],
    );
    const theirs = await queryAsUser<{ total: number; unlinked: number }>(
      teammate.userId,
      `select count(*)::int as total,
         count(*) filter (where cardinality(contact_ids) = 0 and cardinality(company_ids) = 0)::int as unlinked
       from crm.calendar_events`,
    );
    const shared = await getAdminPool().query<{ total: number }>(
      `select count(*)::int as total from crm.calendar_events e
       join crm.calendars c on c.id = e.calendar_id
       where e.workspace_id = $1 and c.use_for_crm and (cardinality(e.contact_ids) > 0 or cardinality(e.company_ids) > 0)`,
      [owner.workspaceId],
    );
    assert.equal(theirs[0].unlinked, 0);
    assert.equal(theirs[0].total, shared.rows[0].total);
    const mine = await queryAsUser<{ total: number }>(
      owner.userId,
      "select count(*)::int as total from crm.calendar_events",
    );
    assert.equal(mine[0].total, 3);
    const connection = await getAdminPool().query<{ id: string; calendar_id: string }>(
      `select m.id, c.id as calendar_id from crm.mailbox_connections m
       join crm.calendars c on c.connection_id = m.id
       where m.user_id = $1`,
      [owner.userId],
    );
    for (const userId of [teammate.userId, owner.userId]) {
      await assert.rejects(
        queryAsUser(
          teammate.userId,
          `insert into crm.calendar_events (workspace_id, calendar_id, connection_id, user_id, provider_event_id, starts_at, ends_at)
           values ($1, $2, $3, $4, 'sneaky', now(), now())`,
          [owner.workspaceId, connection.rows[0].calendar_id, connection.rows[0].id, userId],
        ),
        /row-level security/,
      );
    }
    const removed = await queryAsUser<{ id: string }>(
      teammate.userId,
      "delete from crm.calendar_events returning id",
    );
    assert.equal(removed.length, 0);
    const teammateState = await queryAsUser<{ total: number }>(
      teammate.userId,
      "select count(*)::int as total from crm.integration_state where source = 'calendar'",
    );
    assert.equal(teammateState[0].total, 0);
    await getAdminPool().query("delete from crm.workspace_members where workspace_id = $1 and user_id = $2", [
      owner.workspaceId,
      teammate.userId,
    ]);
  });

  it("lists people met who aren't contacts, hides people, and creates contacts from attendees", async () => {
    pages = [
      [
        graphEvent("p1", now - 5 * DAY, {
          subject: "Intro",
          people: [
            { name: "Isabelle Pitman", email: "isabelle@jumpstart-uk.com" },
            { name: "Jane Doe", email: "jane@acme.com" },
            { name: "Partner", email: "partner@ridgeon.me" },
            { name: "Teammate", email: "someone@orbit-calendar.test" },
          ],
        }),
        graphEvent("p2", now - 1 * DAY, {
          subject: "Follow-up",
          people: [
            { name: "isabelle@jumpstart-uk.com", email: "Isabelle@Jumpstart-UK.com" },
            { name: "Pat", email: "pat@gmail.com" },
          ],
        }),
        graphEvent("p3", now + 3 * DAY, {
          subject: "Workshop",
          people: [
            { name: "Isabelle Pitman", email: "isabelle@jumpstart-uk.com" },
            { name: "Future Only", email: "future@later.io" },
            { name: "Spam", email: "spam@noise.io" },
          ],
        }),
        graphEvent("p4", now + 5 * DAY, {
          subject: "Called off",
          isCancelled: true,
          people: [{ name: "Ghost", email: "ghost@cancelled.io" }],
        }),
      ],
    ];
    const synced = await syncCalendar(owner, { fetchImpl: graphStub(() => pages, []), now });
    assert.equal(synced.error, undefined);
    await hideAttendee(owner, "Spam@Noise.io");
    await hideAttendee(owner, "spam@noise.io");
    await assert.rejects(hideAttendee(owner, "nope"), /valid email/);

    const people = await listPeopleMet(owner, now);
    assert.deepEqual(
      people.map((person) => [person.email, person.name, person.meetings, person.lastMeeting?.subject ?? null, person.nextMeeting?.subject ?? null]),
      [
        ["isabelle@jumpstart-uk.com", "Isabelle Pitman", 3, "Follow-up", "Workshop"],
        ["pat@gmail.com", "Pat", 1, "Follow-up", null],
        ["future@later.io", "Future Only", 1, null, "Workshop"],
      ],
    );

    await assert.rejects(createContactFromMeeting(owner, "stranger@nowhere.io"), /isn't in your calendar/);
    await assert.rejects(createContactFromMeeting(owner, "partner@ridgeon.me"), /your own or a colleague.s address/);
    const created = await createContactFromMeeting(owner, "ISABELLE@jumpstart-uk.com");
    assert.equal(created.created, true);
    assert.equal(created.contactName, "Isabelle Pitman");
    const company = await getAdminPool().query<{ id: string; name: string; source: string }>(
      "select id, name, source from crm.companies where workspace_id = $1 and domain = 'jumpstart-uk.com'",
      [owner.workspaceId],
    );
    assert.equal(company.rows[0].name, "Jumpstart UK");
    const rows = await eventRows(owner.userId);
    assert.deepEqual(rows.get("p1")!.contact_ids.sort(), [created.contactId, janeId].sort());
    assert.ok(rows.get("p3")!.company_ids.includes(company.rows[0].id));
    assert.deepEqual(
      (await listPeopleMet(owner, now)).map((person) => person.email),
      ["pat@gmail.com", "future@later.io"],
    );

    const toFileBefore = (await captureStatus(owner, now)).sections.toFile;
    const elsewhere = await createUser("host@orbit-people-met.test", "Host");
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [
      elsewhere.workspaceId,
      owner.userId,
    ]);
    await createContact(elsewhere, { firstName: "Future", lastName: "Only", email: "future@later.io" });
    const outsider = await createUser("outsider@orbit-people-met.test", "Outsider");
    await createContact(outsider, { firstName: "Pat", email: "pat@gmail.com" });
    assert.deepEqual(
      (await listPeopleMet(owner, now)).map((person) => person.email),
      ["pat@gmail.com"],
    );
    assert.equal((await captureStatus(owner, now)).sections.toFile, toFileBefore - 1);
    await getAdminPool().query("delete from crm.workspace_members where workspace_id = $1 and user_id = $2", [
      elsewhere.workspaceId,
      owner.userId,
    ]);

    const freeMail = await createContactFromAttendee(owner, { name: "Pat", email: "pat@gmail.com" });
    assert.equal(freeMail.created, true);
    const pat = await getAdminPool().query<{ company_id: string | null; first_name: string }>(
      "select company_id, first_name from crm.contacts where id = $1",
      [freeMail.contactId],
    );
    assert.equal(pat.rows[0].company_id, null);
    assert.equal(pat.rows[0].first_name, "Pat");
    const repeat = await createContactFromAttendee(owner, { name: "Pat Again", email: "PAT@gmail.com" });
    assert.equal(repeat.created, false);
    assert.equal(repeat.contactId, freeMail.contactId);
  });

  it("asks to reconnect when the token lacks the calendar scope, without breaking mail", async () => {
    const legacy = await createUser("legacy@orbit-legacy.test", "Legacy");
    await connect(legacy, "legacy@orbit-legacy.test", new Date(Date.now() - 60_000).toISOString());
    const calls: Call[] = [];
    const refresh = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("login.microsoftonline.com")) {
        return json({
          access_token: "legacy-access",
          refresh_token: "legacy-refresh",
          expires_in: 3600,
          scope: "https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read",
        });
      }
      if (url.includes("/messages")) return json({ value: [] });
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const result = await syncCalendar(legacy, { fetchImpl: refresh });
    assert.equal(result.scopeMissing, true);
    assert.equal(result.error, undefined);
    assert.equal(calls.length, 1);
    const body = new URLSearchParams(String(calls[0].init?.body));
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.has("scope"), false);
    assert.equal((await getCalendarStatus(legacy))?.scopeMissing, true);

    const mail = await syncMailbox(legacy, refresh);
    assert.equal(mail.error, undefined);

    const contact = (await createContact(legacy, { firstName: "Old", email: "old@legacy-client.io" })).body.contact.id;
    assert.deepEqual(await getMeetings(legacy, { contactId: contact }), {
      scopeMissing: true,
      upcoming: [],
      recent: [],
    });

    await resetCalendarSync(legacy);
    assert.equal((await getCalendarStatus(legacy))?.scopeMissing, false);

    const denied: Call[] = [];
    const forbidden = graphStub(() => [], denied, { status: 403, code: "ErrorAccessDenied" });
    const second = await syncCalendar(legacy, { fetchImpl: forbidden });
    assert.equal(second.scopeMissing, true);
    assert.equal(denied.length, 1);
    assert.equal((await getCalendarStatus(legacy))?.scopeMissing, true);

    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    const broken = await syncCalendar(legacy, {
      fetchImpl: graphStub(() => [], [], { status: 500, code: "ErrorInternalServerError" }),
    });
    assert.equal(broken.scopeMissing, false);
    assert.equal(broken.error, "Couldn't read your calendars. Try again.");
    const status = await getCalendarStatus(legacy);
    assert.equal(status?.lastError, "Couldn't read your calendars. Try again.");

    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    const realConsoleError = console.error;
    console.error = () => {};
    try {
      const crashed = await syncCalendar(legacy, {
        fetchImpl: (async () => {
          throw new TypeError("Cannot read properties of undefined (reading 'value')");
        }) as typeof fetch,
      });
      assert.equal(crashed.error, "Couldn't sync the calendar. Try again.");
      assert.equal((await getCalendarStatus(legacy))?.lastError, "Couldn't sync the calendar. Try again.");
    } finally {
      console.error = realConsoleError;
    }

    await getAdminPool().query("update crm.integration_state set last_attempt_at = null where source = 'calendar'");
    const fixed = await syncCalendar(legacy, { fetchImpl: graphStub(() => [[]], []) });
    assert.equal(fixed.error, undefined);
    const healthy = await getCalendarStatus(legacy);
    assert.equal(healthy?.scopeMissing, false);
    assert.equal(healthy?.lastError, null);
  });

  it("re-applies the migration and keeps transcript and calendar state side by side", async () => {
    const before = await eventRows(owner.userId);
    await reapplyMigrationsFrom("20261020100000_calendar.sql");
    await reapplyMigrationsFrom("20261022100000_multi_calendar.sql");
    assert.deepEqual([...(await eventRows(owner.userId)).keys()], [...before.keys()]);
    const connection = await getAdminPool().query<{ id: string }>(
      "select id from crm.mailbox_connections where user_id = $1",
      [owner.userId],
    );
    await withActor(owner, async (db) => {
      await ensureIntegration(db, {
        workspaceId: owner.workspaceId,
        source: "teams_transcripts",
        connectionId: connection.rows[0].id,
        userId: owner.userId,
      });
    });
    const states = await getAdminPool().query<{ source: string }>(
      "select source from crm.integration_state where connection_id = $1 order by source",
      [connection.rows[0].id],
    );
    assert.deepEqual(
      states.rows.map((row) => row.source),
      ["calendar", "teams_transcripts"],
    );
    const step = DEFAULT_STEPS.find((item) => item.name === "calendar");
    assert.ok(step);
    assert.equal(step.applies({ actor: owner, mailbox: true, members: [owner], granola: null }), true);
    assert.equal(step.applies({ actor: owner, mailbox: false, members: [owner], granola: null }), false);
  });

  it("does not run without a connected mailbox", async () => {
    const nobody = await createUser("nobody@orbit-none.test", "Nobody");
    const result = await syncCalendar(nobody, { fetchImpl: graphStub(() => [], []) });
    assert.equal(result.ran, false);
    assert.match(result.error ?? "", /Connect Microsoft/);
    assert.equal(await getCalendarStatus(nobody), null);
    assert.deepEqual(await listPeopleMet(nobody), []);
  });
});

describe("clickup linking ignores your own addresses", () => {
  it("skips aliases mentioned in a task description", async () => {
    const owner = await createUser("lead@orbit-clickup-alias.test", "Lead");
    await saveOtherEmails(owner, ["lead@sideproject.io"]);
    await createContact(owner, { firstName: "Me", email: "lead@sideproject.io" });
    const client = (await createContact(owner, { firstName: "Client", email: "client@customer.io" })).body.contact.id;
    const task = {
      id: "abc123",
      name: "Follow up",
      description: "From lead@sideproject.io about client@customer.io",
      status: null,
      date_updated: null,
      due_date: null,
      url: "https://app.clickup.com/t/abc123",
      list: null,
    } satisfies ClickUpTask;
    const link = await withActor(owner, (db) => findClickUpLink(db, owner.workspaceId, task));
    assert.equal(link?.contactId, client);
  });
});
