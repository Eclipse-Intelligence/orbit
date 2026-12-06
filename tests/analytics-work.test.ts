import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { getWorkAnalytics } from "@/lib/analytics/work";
import { recordBookingPageView } from "@/lib/booking/pages";
import { createActivity } from "@/lib/crm/activities";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { countOpenTasks, createTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const MINUTE = 60_000;
const DAY = 86_400_000;

describe("analytics my work", () => {
  const now = new Date("2026-12-06T15:00:00.000Z");
  const at = (time: string) => new Date(`2026-12-03T${time}:00.000Z`);
  let owner: UserActor;
  let connectionId: string;
  let calendarId: string;
  let hiddenId: string;
  let companyId: string;
  let contactId: string;
  let otherContactId: string;

  const guest = [{ email: "guest@client.test" }];

  async function addEvent(
    start: Date,
    options: { minutes?: number; calendar?: string; attendees?: unknown; contacts?: string[]; cancelled?: boolean; orbit?: boolean; organizer?: string } = {},
  ) {
    const result = await getAdminPool().query<{ id: string }>(
      `insert into crm.calendar_events (
         workspace_id, connection_id, calendar_id, user_id, provider_event_id, subject, starts_at, ends_at,
         is_all_day, is_cancelled, attendees, contact_ids, created_by_orbit, organizer
       ) values ($1, $2, $3, $4, $5, 'Event', $6, $7, false, $8, $9::jsonb, $10::uuid[], $11, $12::jsonb) returning id`,
      [
        owner.workspaceId,
        connectionId,
        options.calendar ?? calendarId,
        owner.userId,
        randomUUID(),
        start.toISOString(),
        new Date(start.getTime() + (options.minutes ?? 30) * MINUTE).toISOString(),
        options.cancelled ?? false,
        JSON.stringify(options.attendees ?? guest),
        options.contacts ?? [],
        options.orbit ?? false,
        options.organizer ? JSON.stringify({ email: options.organizer }) : null,
      ],
    );
    return result.rows[0].id;
  }

  async function logMeeting(when: Date, contact: string, metadata: Record<string, unknown> = {}, actor = owner) {
    const created = await createActivity(
      actor,
      { type: "meeting", title: "Met", contactId: contact, metadata: { source: "pad", ...metadata } },
      { provenance: { operation: "analytics_test", source: "web" } },
    );
    await getAdminPool().query("update crm.activities set occurred_at = $2, created_at = $2 where id = $1", [
      created.body.activity.id,
      when.toISOString(),
    ]);
  }

  const work = async (range = "30d") => (await getWorkAnalytics(owner, { range, now })).data;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mark@work.test", "Mark Ridgeon");
    const admin = getAdminPool();
    connectionId = (
      await admin.query<{ id: string }>(
        `insert into crm.mailbox_connections (workspace_id, user_id, provider, email, status, refresh_token)
         values ($1, $2, 'microsoft', 'mark@work.test', 'connected', 'enc-ref') returning id`,
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;
    const calendar = async (name: string, visible: boolean) =>
      (
        await admin.query<{ id: string }>(
          `insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, is_visible)
           values ($1, $2, $3, $4, $4, '#4124fb', $5) returning id`,
          [owner.workspaceId, owner.userId, connectionId, name, visible],
        )
      ).rows[0].id;
    calendarId = await calendar("Calendar", true);
    hiddenId = await calendar("Family", false);
    companyId = (await createCompany(owner, { name: "Client", domain: "client.test" })).body.company.id;
    const otherCompany = (await createCompany(owner, { name: "Other", domain: "other.test" })).body.company.id;
    contactId = (await createContact(owner, { firstName: "Jane", lastName: "Doe", companyId })).body.contact.id;
    otherContactId = (await createContact(owner, { firstName: "Amir", lastName: "Khan", companyId: otherCompany })).body.contact.id;
  });

  beforeEach(async () => {
    const admin = getAdminPool();
    await admin.query("delete from crm.calendar_events where user_id = $1", [owner.userId]);
    await admin.query("update crm.activities set archived_at = now() where workspace_id = $1", [owner.workspaceId]);
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("leaves out hidden calendars and time blocked for yourself", async () => {
    await addEvent(at("08:00"), { calendar: hiddenId });
    await addEvent(at("09:00"), { minutes: 480, attendees: [] });
    await addEvent(at("10:00"), { attendees: [{ email: "MARK@work.test" }] });
    await addEvent(at("10:30"), { attendees: [], organizer: "feed@group.calendar.test" });
    await addEvent(at("11:00"));
    const { meetings } = await work();
    assert.equal(meetings.count, 1);
    assert.equal(meetings.totalHours, 0.5);
  });

  it("drops an invite or booking that was cancelled, deleted or moved to a later date", async () => {
    const cancelled = await addEvent(at("10:00"), { cancelled: true, orbit: true });
    const moved = await addEvent(new Date(now.getTime() + 5 * DAY), { orbit: true });
    for (const eventId of [cancelled, moved, randomUUID()]) {
      await logMeeting(at("10:00"), contactId, { source: "booking", kind: "booking", eventId, startsAt: at("10:00").toISOString() });
    }
    assert.equal((await work()).meetings.count, 0);
  });

  it("keeps a booking made weeks before as one booking page meeting", async () => {
    const eventId = await addEvent(at("10:00"), { orbit: true });
    await logMeeting(new Date(now.getTime() - 45 * DAY), contactId, { source: "booking", kind: "booking", eventId });
    const { meetings } = await work("7d");
    assert.deepEqual(meetings.sources.map((row) => [row.source, row.count]), [["booking", 1]]);
  });

  it("counts a meeting once when it is logged after it ends, from the pad or from Granola", async () => {
    await addEvent(at("10:00"), { contacts: [contactId] });
    await logMeeting(at("10:40"), contactId);
    await logMeeting(at("09:40"), contactId, { source: "granola" });
    assert.equal((await work()).meetings.count, 1);
  });

  it("counts a meeting once when its note is filed on someone else, or in another workspace", async () => {
    await addEvent(at("10:00"), { contacts: [contactId] });
    await logMeeting(at("10:00"), otherContactId, { source: "granola" });
    assert.equal((await work()).meetings.count, 1);

    const elsewhere = await createUser("second@elsewhere.test", "Second");
    assert.notEqual(elsewhere.workspaceId, owner.workspaceId);
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [
      elsewhere.workspaceId,
      owner.userId,
    ]);
    const there: UserActor = { ...owner, workspaceId: elsewhere.workspaceId, role: "member" };
    const thereWork = async () => (await getWorkAnalytics(there, { now })).data.meetings;
    assert.deepEqual([(await thereWork()).count, (await thereWork()).crmLinkedCount], [1, 0]);
    const contact = (await createContact(there, { firstName: "Noor", lastName: "Ali" })).body.contact.id;
    await logMeeting(at("10:10"), contact, { source: "granola" }, there);
    assert.deepEqual([(await thereWork()).count, (await thereWork()).crmLinkedCount], [1, 1]);
  });

  it("counts a meeting once when it has several notes", async () => {
    await addEvent(at("10:00"), { contacts: [contactId] });
    await logMeeting(at("10:00"), contactId, { source: "teams" });
    await logMeeting(at("10:35"), contactId);
    await logMeeting(at("10:40"), contactId);
    assert.equal((await work()).meetings.count, 1);
  });

  it("keeps different meetings apart when they are close together", async () => {
    await addEvent(at("10:00"), { contacts: [contactId] });
    await logMeeting(at("10:10"), otherContactId, { source: "granola" });
    assert.equal((await work()).meetings.count, 2);

    await addEvent(at("14:00"));
    await logMeeting(at("14:00"), contactId, { source: "granola" });
    await logMeeting(at("14:12"), otherContactId, { source: "granola" });
    assert.equal((await work()).meetings.count, 4);
  });

  it("limits meetings to the 30 days the calendar keeps, and compares only when both periods are covered", async () => {
    await addEvent(at("10:00"));
    await addEvent(new Date(now.getTime() - 10 * DAY));
    await logMeeting(new Date(now.getTime() - 50 * DAY), contactId);

    const week = (await work("7d")).meetings;
    assert.deepEqual([week.count, week.previousCount, week.lastThirtyDaysOnly], [1, 1, false]);
    const month = (await work("30d")).meetings;
    assert.deepEqual([month.count, month.previousCount, month.lastThirtyDaysOnly], [2, null, false]);
    for (const range of ["90d", "quarter", "ytd"]) {
      const data = await work(range);
      assert.deepEqual([data.meetings.count, data.meetings.previousCount, data.meetings.lastThirtyDaysOnly], [2, null, true]);
      assert.equal(data.trend.reduce((sum, point) => sum + point.meetings, 0), 2);
    }
  });

  it("agrees with Tasks on what is open and overdue", async () => {
    await createTask(owner, { title: "Mine", ownerId: owner.userId, dueAt: "2026-12-06T09:00:00.000Z" });
    await createTask(owner, { title: "Yesterday", ownerId: owner.userId, dueAt: "2026-12-05T09:00:00.000Z" });
    const unassigned = (await createTask(owner, { title: "Unassigned" })).body.task.id;
    await getAdminPool().query("update crm.tasks set owner_id = null where id = $1", [unassigned]);
    const { tasks } = await work();
    assert.equal(tasks.openCount, 3);
    assert.equal(tasks.openCount, await countOpenTasks(owner, { mine: true }));
    assert.equal(tasks.overdueCount, 1);
  });

  it("works out conversion only from when views were first recorded, and keeps views when the page moves workspace", async () => {
    const admin = getAdminPool();
    const pageId = (
      await admin.query<{ id: string }>(
        `insert into crm.booking_pages (workspace_id, user_id, slug, enabled, title, duration_minutes)
         values ($1, $2, 'mark', true, '30 min', 30) returning id`,
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;
    const book = (daysAgo: number, embedded?: true) =>
      logMeeting(new Date(now.getTime() - daysAgo * DAY), contactId, { source: "booking", kind: "booking", eventId: randomUUID(), embedded });
    await book(20);
    await book(15);
    assert.equal((await work()).booking.conversionRate, null);

    await recordBookingPageView(pageId, "visitor-a");
    await recordBookingPageView(pageId, "visitor-b");
    await admin.query("update crm.booking_page_views set viewed_at = $2 where booking_page_id = $1", [
      pageId,
      new Date(now.getTime() - 3 * DAY).toISOString(),
    ]);
    await book(1);
    await book(1, true);
    const { booking } = await work();
    assert.equal(booking.bookings, 4);
    assert.equal(booking.uniqueVisitors, 2);
    assert.equal(booking.conversionRate, 0.5);
    assert.equal(booking.viewsSince, new Date(now.getTime() - 3 * DAY).toISOString());

    const elsewhere = await createUser("other@another.test", "Other");
    assert.notEqual(elsewhere.workspaceId, owner.workspaceId);
    await admin.query("update crm.booking_page_views set workspace_id = $2 where booking_page_id = $1", [pageId, elsewhere.workspaceId]);
    assert.equal((await work()).booking.views, 2);
    assert.equal((await getWorkAnalytics(elsewhere, { now })).data.booking.views, 0);
  });
});
