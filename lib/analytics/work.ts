import {
  bucketKeyFor,
  buildTimeBuckets,
  dayKey,
  ratioOf,
  resolveAnalyticsScope,
} from "@/lib/analytics/scope";
import type {
  AnalyticsMemberOption,
  WorkAnalytics,
  WorkMeetingSourceRow,
  WorkTaskPriorityRow,
} from "@/lib/analytics/types";
import { CALENDAR_BACK_MS, myAddresses, readPeople, readPerson } from "@/lib/crm/calendar";
import { withActor } from "@/lib/crm/context";
import { mineFilter } from "@/lib/crm/tasks";
import type { Actor } from "@/lib/crm/types";
import { appTimeZone } from "@/lib/time";

type TaskRow = {
  id: string;
  priority: string | null;
  due_at: Date | string | null;
  due_has_time: boolean;
  completed_at: Date | string | null;
  created_at: Date | string;
};

type CalendarEventRow = {
  id: string;
  ical_uid: string | null;
  provider_event_id: string | null;
  starts_at: Date | string;
  ends_at: Date | string;
  contact_ids: string[] | null;
  company_ids: string[] | null;
  created_by_orbit: boolean | null;
  organizer: unknown;
  attendees: unknown;
  has_join_link: boolean;
  in_workspace: boolean;
};

type MeetingActivityRow = {
  id: string;
  occurred_at: Date | string;
  created_at: Date | string;
  contact_id: string | null;
  company_id: string | null;
  metadata: Record<string, unknown> | null;
};

type BookingPageRow = {
  id: string;
  slug: string;
  title: string | null;
  enabled: boolean;
};

type BookingViewRow = {
  visitor_hash: string | null;
  viewed_at: Date | string;
};

type CanonicalMeeting = {
  key: string;
  startsMs: number;
  durationMinutes: number;
  source: WorkMeetingSourceRow["source"];
  crmLinked: boolean;
};

const SOURCE_LABELS: Record<WorkMeetingSourceRow["source"], string> = {
  calendar: "Calendar",
  booking: "Booking page",
  orbit: "Orbit invite",
  granola: "Granola",
  logged: "Logged",
};

const PRIORITY_LABELS: Record<WorkTaskPriorityRow["priority"], string> = {
  high: "High",
  normal: "Normal",
  low: "Low",
};

function toMs(value: Date | string | null | undefined) {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function readString(meta: Record<string, unknown> | null, key: string) {
  if (!meta) return null;
  const value = meta[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalisePriority(value: string | null): WorkTaskPriorityRow["priority"] {
  if (value === "high" || value === "low") return value;
  return "normal";
}

function isTaskOnTime(completedMs: number, dueMs: number, dueHasTime: boolean, timeZone: string) {
  if (dueHasTime) return completedMs <= dueMs;
  return dayKey(new Date(completedMs), timeZone) <= dayKey(new Date(dueMs), timeZone);
}

const MINUTE_MS = 60_000;
const NOTE_START_TOLERANCE_MS = 15 * MINUTE_MS;
const NOTE_SAME_START_MS = 5 * MINUTE_MS;
const NOTE_BEFORE_MS = 30 * MINUTE_MS;
const NOTE_AFTER_MS = 120 * MINUTE_MS;

type CalendarMeeting = CanonicalMeeting & {
  endsMs: number;
  withOthers: boolean;
  records: Set<string>;
  notes: Set<string>;
};

function hasOtherPeople(row: CalendarEventRow, own: Set<string>) {
  const attendees = readPeople(row.attendees);
  return attendees.length > 0 && [readPerson(row.organizer), ...attendees].some((person) => person && !own.has(person.email));
}

function noteMatch(meeting: CalendarMeeting, atMs: number, records: string[]) {
  const shared = records.some((id) => meeting.records.has(id));
  const distance = Math.abs(meeting.startsMs - atMs);
  if (shared) {
    return atMs >= meeting.startsMs - NOTE_BEFORE_MS && atMs <= meeting.endsMs + NOTE_AFTER_MS ? { shared, distance } : null;
  }
  const differentRecords = records.length > 0 && meeting.records.size > 0;
  return distance <= (differentRecords ? NOTE_SAME_START_MS : NOTE_START_TOLERANCE_MS) ? { shared, distance } : null;
}

export function deduplicateMeetings(
  calendarRows: CalendarEventRow[],
  activityRows: MeetingActivityRow[],
  own: Set<string> = new Set(),
): CanonicalMeeting[] {
  const byKey = new Map<string, CalendarMeeting>();
  const byEventId = new Map<string, CalendarMeeting>();
  const byProviderId = new Map<string, CalendarMeeting>();

  for (const row of calendarRows) {
    const startsMs = toMs(row.starts_at);
    if (startsMs === null) continue;
    const endsMs = Math.max(toMs(row.ends_at) ?? startsMs, startsMs);
    const icalUid = row.ical_uid?.trim();
    const key = icalUid ? `uid:${icalUid}|${Math.floor(startsMs / MINUTE_MS)}` : `cal:${row.id}`;
    const records = [...(row.contact_ids ?? []), ...(row.company_ids ?? [])];
    const meeting = byKey.get(key) ?? {
      key,
      startsMs,
      endsMs,
      durationMinutes: Math.min(Math.max(endsMs > startsMs ? (endsMs - startsMs) / MINUTE_MS : 30, 5), 480),
      source: "calendar" as const,
      crmLinked: false,
      withOthers: false,
      records: new Set<string>(),
      notes: new Set<string>(),
    };
    byKey.set(key, meeting);
    if (row.created_by_orbit) meeting.source = "orbit";
    if (row.in_workspace) for (const id of records) meeting.records.add(id);
    meeting.crmLinked = meeting.records.size > 0;
    meeting.withOthers = meeting.withOthers || records.length > 0 || row.has_join_link || hasOtherPeople(row, own);
    byEventId.set(row.id, meeting);
    const providerId = row.provider_event_id?.trim();
    if (providerId) byProviderId.set(providerId, meeting);
  }

  const notes: { row: MeetingActivityRow; origin: string; atMs: number; records: string[] }[] = [];
  for (const row of activityRows) {
    const kind = readString(row.metadata, "kind");
    const rawSource = readString(row.metadata, "source");
    const fromOrbit = rawSource === "booking" || rawSource === "orbit";
    if (fromOrbit && (kind === "cancel" || kind === "response")) continue;

    const eventId = readString(row.metadata, "eventId");
    const providerEventId = readString(row.metadata, "providerEventId");
    const meeting =
      (eventId ? byEventId.get(eventId) : undefined) ?? (providerEventId ? byProviderId.get(providerEventId) : undefined);
    const records = [row.contact_id, row.company_id].filter((id): id is string => Boolean(id));
    if (meeting) {
      meeting.crmLinked = meeting.crmLinked || records.length > 0;
      meeting.withOthers = true;
      if (rawSource === "booking") meeting.source = "booking";
      else if (fromOrbit && meeting.source === "calendar") meeting.source = "orbit";
      else if (!fromOrbit) meeting.notes.add(rawSource ?? "logged");
      continue;
    }
    if (fromOrbit) continue;
    const atMs = toMs(row.occurred_at);
    if (atMs !== null) notes.push({ row, origin: rawSource ?? "logged", atMs, records });
  }

  const meetings = [...byKey.values()].filter((meeting) => meeting.withOthers);
  const matches = notes
    .flatMap((note) =>
      meetings.flatMap((meeting) => {
        const match = noteMatch(meeting, note.atMs, note.records);
        return match ? [{ note, meeting, ...match }] : [];
      }),
    )
    .sort((a, b) => a.distance - b.distance);
  const placed = new Set<string>();
  for (const { note, meeting, shared } of matches) {
    if (placed.has(note.row.id) || (!shared && meeting.notes.has(note.origin))) continue;
    placed.add(note.row.id);
    meeting.notes.add(note.origin);
    meeting.crmLinked = meeting.crmLinked || note.records.length > 0;
  }

  return [
    ...meetings,
    ...notes
      .filter((note) => !placed.has(note.row.id))
      .map((note) => ({
        key: `act:${note.row.id}`,
        startsMs: note.atMs,
        durationMinutes: 30,
        source: note.origin === "granola" ? ("granola" as const) : ("logged" as const),
        crmLinked: note.records.length > 0,
      })),
  ];
}

function bookingsMade(activityRows: MeetingActivityRow[]) {
  const byKey = new Map<string, { createdMs: number; onPage: boolean }>();
  for (const row of activityRows) {
    const source = readString(row.metadata, "source");
    const kind = readString(row.metadata, "kind");
    if (source !== "booking" || (kind && kind !== "booking")) continue;
    const createdMs = toMs(row.created_at);
    if (createdMs === null) continue;
    const eventId = readString(row.metadata, "eventId");
    const providerEventId = readString(row.metadata, "providerEventId");
    const startsAt = readString(row.metadata, "startsAt");
    const key = eventId
      ? `evt:${eventId}`
      : providerEventId
        ? `prv:${providerEventId}`
        : startsAt
          ? `start:${startsAt}`
          : `row:${row.id}`;
    const existing = byKey.get(key);
    if (existing === undefined || createdMs < existing.createdMs) {
      byKey.set(key, { createdMs, onPage: row.metadata?.embedded !== true });
    }
  }
  return [...byKey.values()];
}

export async function getWorkAnalytics(
  actor: Actor,
  options: { range?: unknown; now?: Date } = {},
): Promise<{ data: WorkAnalytics; members: AnalyticsMemberOption[] }> {
  const now = options.now ?? new Date();
  const baseScope = resolveAnalyticsScope(actor, { range: options.range, member: "me", now }, []);
  const scope = {
    ...baseScope,
    ownerId: actor.type === "user" ? actor.userId : null,
    memberFilter: "me" as const,
    canFilterMembers: false,
  };

  if (actor.type !== "user") {
    const emptyBuckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
    return {
      members: [],
      data: {
        scope,
        tasks: {
          completedInPeriod: 0,
          previousCompleted: 0,
          createdInPeriod: 0,
          openCount: 0,
          overdueCount: 0,
          onTimeCount: 0,
          dueTrackedCompleted: 0,
          onTimeRate: null,
          priorities: [],
        },
        meetings: {
          count: 0,
          previousCount: null,
          lastThirtyDaysOnly: false,
          totalHours: 0,
          crmLinkedCount: 0,
          sources: [],
        },
        booking: {
          exists: false,
          slug: null,
          title: null,
          enabled: false,
          views: 0,
          previousViews: 0,
          uniqueVisitors: 0,
          bookings: 0,
          previousBookings: 0,
          conversionRate: null,
          viewsSince: null,
        },
        trend: emptyBuckets.map((bucket) => ({
          key: bucket.key,
          label: bucket.label,
          tasksCompleted: 0,
          meetings: 0,
        })),
      },
    };
  }

  const timeZone = appTimeZone();
  const sinceMs = Date.parse(scope.since);
  const untilMs = Date.parse(scope.until);
  const previousSinceMs = Date.parse(scope.previousSince);
  const previousUntilMs = Date.parse(scope.previousUntil);
  const nowMs = now.getTime();
  const todayKey = dayKey(now, timeZone);
  const calendarSinceMs = nowMs - CALENDAR_BACK_MS;
  const meetingsSinceMs = Math.max(sinceMs, calendarSinceMs);
  const comparesMeetings = previousSinceMs >= calendarSinceMs;
  const meetingsFrom = new Date(comparesMeetings ? previousSinceMs : meetingsSinceMs).toISOString();

  return withActor(actor, async (db) => {
    const taskValues: unknown[] = [actor.workspaceId, scope.previousSince, scope.until, scope.since];
    const mine = mineFilter(actor, taskValues);
    const taskRows = (
      await db.query<TaskRow>(
        `select t.id, t.priority, t.due_at, t.due_has_time, t.completed_at, t.created_at
         from crm.tasks t
         where t.workspace_id = $1
           and ${mine}
           and t.archived_at is null
           and (
             t.completed_at is null
             or (t.completed_at >= $2::timestamptz and t.completed_at <= $3::timestamptz)
             or (t.created_at >= $4::timestamptz and t.created_at <= $3::timestamptz)
           )`,
        taskValues,
      )
    ).rows;

    const calendarRows = (
      await db.query<CalendarEventRow>(
        `select e.id, e.ical_uid, e.provider_event_id, e.starts_at, e.ends_at, e.contact_ids, e.company_ids,
                e.created_by_orbit, e.organizer, e.attendees,
                (e.online_meeting_url is not null or l.join_url is not null) as has_join_link,
                e.workspace_id = $4 as in_workspace
         from crm.calendar_events e
         join crm.calendars c on c.id = e.calendar_id and c.is_visible
         left join crm.calendar_event_links l on l.event_id = e.id and l.user_id = e.user_id
         where e.user_id = $1
           and not e.is_cancelled
           and not e.is_all_day
           and e.task_id is null
           and e.reminder_id is null
           and coalesce(e.response_status, '') <> 'declined'
           and e.starts_at >= $2::timestamptz
           and e.starts_at <= $3::timestamptz`,
        [actor.userId, meetingsFrom, scope.until, actor.workspaceId],
      )
    ).rows;

    const meetingActivityRows = (
      await db.query<MeetingActivityRow>(
        `select id, occurred_at, created_at, contact_id, company_id, metadata
         from crm.activities
         where workspace_id = $1
           and actor_user_id = $2
           and archived_at is null
           and type = 'meeting'
           and (
             (occurred_at >= $5::timestamptz and occurred_at <= $4::timestamptz)
             or (metadata->>'source' = 'booking' and created_at >= $3::timestamptz and created_at <= $4::timestamptz)
             or metadata->>'eventId' = any($6::text[])
           )`,
        [
          actor.workspaceId,
          actor.userId,
          scope.previousSince,
          scope.until,
          meetingsFrom,
          calendarRows.map((row) => row.id),
        ],
      )
    ).rows;

    const pageRow =
      (
        await db.query<BookingPageRow>(
          `select id, slug, title, enabled
           from crm.booking_pages
           where workspace_id = $1
             and user_id = $2
           limit 1`,
          [actor.workspaceId, actor.userId],
        )
      ).rows[0] ?? null;

    const viewRows = pageRow
      ? (
          await db.query<BookingViewRow>(
            `select visitor_hash, viewed_at
             from crm.booking_page_views
             where user_id = $1
               and booking_page_id = $2
               and viewed_at >= $3::timestamptz
               and viewed_at <= $4::timestamptz`,
            [actor.userId, pageRow.id, scope.previousSince, scope.until],
          )
        ).rows
      : [];
    const firstView = pageRow
      ? (
          await db.query<{ first_view: Date | null }>(
            "select min(viewed_at) as first_view from crm.booking_page_views where user_id = $1 and booking_page_id = $2",
            [actor.userId, pageRow.id],
          )
        ).rows[0].first_view
      : null;
    const viewsSinceMs = Math.max(sinceMs, toMs(firstView) ?? Number.POSITIVE_INFINITY);

    const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
    const trendByBucket = new Map(
      buckets.map((bucket) => [
        bucket.key,
        { key: bucket.key, label: bucket.label, tasksCompleted: 0, meetings: 0 },
      ]),
    );

    const priorityMap = new Map<WorkTaskPriorityRow["priority"], WorkTaskPriorityRow>([
      ["high", { priority: "high", label: PRIORITY_LABELS.high, open: 0, overdue: 0, completedInPeriod: 0 }],
      ["normal", { priority: "normal", label: PRIORITY_LABELS.normal, open: 0, overdue: 0, completedInPeriod: 0 }],
      ["low", { priority: "low", label: PRIORITY_LABELS.low, open: 0, overdue: 0, completedInPeriod: 0 }],
    ]);

    let completedInPeriod = 0;
    let previousCompleted = 0;
    let createdInPeriod = 0;
    let openCount = 0;
    let overdueCount = 0;
    let onTimeCount = 0;
    let dueTrackedCompleted = 0;

    for (const row of taskRows) {
      const priority = normalisePriority(row.priority);
      const priorityRow = priorityMap.get(priority)!;
      const createdMs = toMs(row.created_at);
      const completedMs = toMs(row.completed_at);
      const dueMs = toMs(row.due_at);

      if (createdMs !== null && createdMs >= sinceMs && createdMs <= untilMs) {
        createdInPeriod += 1;
      }

      if (completedMs === null) {
        openCount += 1;
        priorityRow.open += 1;
        if (dueMs !== null) {
          const overdue = dayKey(new Date(dueMs), timeZone) < todayKey;
          if (overdue) {
            overdueCount += 1;
            priorityRow.overdue += 1;
          }
        }
      } else if (completedMs >= sinceMs && completedMs <= untilMs) {
        completedInPeriod += 1;
        priorityRow.completedInPeriod += 1;
        if (dueMs !== null) {
          dueTrackedCompleted += 1;
          if (isTaskOnTime(completedMs, dueMs, row.due_has_time, timeZone)) {
            onTimeCount += 1;
          }
        }
        const bucket = trendByBucket.get(bucketKeyFor(new Date(completedMs), scope.bucket, timeZone));
        if (bucket) bucket.tasksCompleted += 1;
      } else if (completedMs >= previousSinceMs && completedMs < previousUntilMs) {
        previousCompleted += 1;
      }
    }

    const meetings = deduplicateMeetings(calendarRows, meetingActivityRows, await myAddresses(db, actor));
    let meetingCount = 0;
    let previousMeetingCount = 0;
    let totalMinutes = 0;
    let crmLinkedCount = 0;
    const sourceCounts = new Map<WorkMeetingSourceRow["source"], number>();

    for (const meeting of meetings) {
      if (meeting.startsMs >= meetingsSinceMs && meeting.startsMs <= untilMs) {
        meetingCount += 1;
        totalMinutes += meeting.durationMinutes;
        if (meeting.crmLinked) crmLinkedCount += 1;
        sourceCounts.set(meeting.source, (sourceCounts.get(meeting.source) ?? 0) + 1);
        const bucket = trendByBucket.get(bucketKeyFor(new Date(meeting.startsMs), scope.bucket, timeZone));
        if (bucket) bucket.meetings += 1;
      } else if (meeting.startsMs >= previousSinceMs && meeting.startsMs < previousUntilMs) {
        previousMeetingCount += 1;
      }
    }

    const sources: WorkMeetingSourceRow[] = (
      ["calendar", "booking", "orbit", "granola", "logged"] as const
    )
      .map((source) => ({
        source,
        label: SOURCE_LABELS[source],
        count: sourceCounts.get(source) ?? 0,
      }))
      .filter((row) => row.count > 0)
      .sort((a, b) => b.count - a.count);

    let views = 0;
    let previousViews = 0;
    const uniqueHashes = new Set<string>();
    let anonViews = 0;

    for (const row of viewRows) {
      const viewedMs = toMs(row.viewed_at);
      if (viewedMs === null) continue;
      if (viewedMs >= sinceMs && viewedMs <= untilMs) {
        views += 1;
        if (row.visitor_hash) uniqueHashes.add(row.visitor_hash);
        else anonViews += 1;
      } else if (viewedMs >= previousSinceMs && viewedMs < previousUntilMs) {
        previousViews += 1;
      }
    }
    const uniqueVisitors = uniqueHashes.size + anonViews;

    let bookings = 0;
    let previousBookings = 0;
    let pageBookingsSinceViews = 0;
    for (const { createdMs, onPage } of bookingsMade(meetingActivityRows)) {
      if (onPage && createdMs >= viewsSinceMs && createdMs <= untilMs) pageBookingsSinceViews += 1;
      if (createdMs >= sinceMs && createdMs <= untilMs) bookings += 1;
      else if (createdMs >= previousSinceMs && createdMs < previousUntilMs) previousBookings += 1;
    }

    return {
      members: [],
      data: {
        scope,
        tasks: {
          completedInPeriod,
          previousCompleted,
          createdInPeriod,
          openCount,
          overdueCount,
          onTimeCount,
          dueTrackedCompleted,
          onTimeRate: ratioOf(onTimeCount, dueTrackedCompleted),
          priorities: [...priorityMap.values()].filter(
            (row) => row.open > 0 || row.completedInPeriod > 0 || row.overdue > 0,
          ),
        },
        meetings: {
          count: meetingCount,
          previousCount: comparesMeetings ? previousMeetingCount : null,
          lastThirtyDaysOnly: sinceMs < calendarSinceMs,
          totalHours: Math.round((totalMinutes / 60) * 10) / 10,
          crmLinkedCount,
          sources,
        },
        booking: {
          exists: Boolean(pageRow),
          slug: pageRow?.slug ?? null,
          title: pageRow?.title ?? null,
          enabled: pageRow?.enabled ?? false,
          views,
          previousViews,
          uniqueVisitors,
          bookings,
          previousBookings,
          conversionRate: pageBookingsSinceViews > uniqueVisitors ? null : ratioOf(pageBookingsSinceViews, uniqueVisitors),
          viewsSince: viewsSinceMs > sinceMs && firstView ? new Date(viewsSinceMs).toISOString() : null,
        },
        trend: [...trendByBucket.values()],
      },
    };
  });
}
