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
import { withActor } from "@/lib/crm/context";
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

export function deduplicateMeetings(
  calendarRows: CalendarEventRow[],
  activityRows: MeetingActivityRow[],
): CanonicalMeeting[] {
  const byKey = new Map<string, CanonicalMeeting>();
  const eventIdToKey = new Map<string, string>();
  const providerIdToKey = new Map<string, string>();
  const calendarKeys: string[] = [];

  for (const row of calendarRows) {
    const startsMs = toMs(row.starts_at);
    const endsMs = toMs(row.ends_at);
    if (startsMs === null) continue;
    const minuteBucket = Math.floor(startsMs / 60_000);
    const icalUid = row.ical_uid?.trim();
    const key = icalUid ? `uid:${icalUid}|${minuteBucket}` : `cal:${row.id}`;
    const rawDuration = endsMs !== null && endsMs > startsMs ? (endsMs - startsMs) / 60_000 : 30;
    const durationMinutes = Math.min(Math.max(rawDuration, 5), 480);
    const linked = (row.contact_ids?.length ?? 0) > 0 || (row.company_ids?.length ?? 0) > 0;

    const existing = byKey.get(key);
    if (existing) {
      existing.crmLinked = existing.crmLinked || linked;
      if (row.created_by_orbit && existing.source === "calendar") {
        existing.source = "orbit";
      }
    } else {
      byKey.set(key, {
        key,
        startsMs,
        durationMinutes,
        source: row.created_by_orbit ? "orbit" : "calendar",
        crmLinked: linked,
      });
      calendarKeys.push(key);
    }
    eventIdToKey.set(row.id, key);
    if (row.provider_event_id?.trim()) {
      providerIdToKey.set(row.provider_event_id.trim(), key);
    }
  }

  for (const row of activityRows) {
    const kind = readString(row.metadata, "kind");
    if (kind === "cancel" || kind === "response") continue;

    const rawSource = readString(row.metadata, "source");
    const eventId = readString(row.metadata, "eventId");
    const providerEventId = readString(row.metadata, "providerEventId");
    const metaStartsMs = toMs(readString(row.metadata, "startsAt"));
    const occurredMs = metaStartsMs ?? toMs(row.occurred_at);
    if (occurredMs === null) continue;

    const linked = Boolean(row.contact_id || row.company_id);

    let matchedKey: string | undefined;
    if (eventId) matchedKey = eventIdToKey.get(eventId);
    if (!matchedKey && providerEventId) matchedKey = providerIdToKey.get(providerEventId);

    if (!matchedKey) {
      const toleranceMs = rawSource === "booking" || rawSource === "orbit" ? 5 * 60_000 : 15 * 60_000;
      for (const candidateKey of calendarKeys) {
        const candidate = byKey.get(candidateKey);
        if (candidate && Math.abs(candidate.startsMs - occurredMs) <= toleranceMs) {
          matchedKey = candidateKey;
          break;
        }
      }
    }

    if (matchedKey) {
      const target = byKey.get(matchedKey);
      if (target) {
        target.crmLinked = target.crmLinked || linked;
        if (rawSource === "booking") {
          target.source = "booking";
        } else if (rawSource === "orbit" && target.source === "calendar") {
          target.source = "orbit";
        }
      }
      continue;
    }

    const mappedSource: WorkMeetingSourceRow["source"] =
      rawSource === "booking"
        ? "booking"
        : rawSource === "orbit"
          ? "orbit"
          : rawSource === "granola"
            ? "granola"
            : "logged";

    const dedupeKey =
      rawSource === "booking" || rawSource === "orbit"
        ? eventId
          ? `act-evt:${eventId}`
          : providerEventId
            ? `act-prv:${providerEventId}`
            : `act-${rawSource}:${Math.floor(occurredMs / 60_000)}`
        : `act:${row.id}`;

    const existing = byKey.get(dedupeKey);
    if (existing) {
      existing.crmLinked = existing.crmLinked || linked;
    } else {
      byKey.set(dedupeKey, {
        key: dedupeKey,
        startsMs: occurredMs,
        durationMinutes: 30,
        source: mappedSource,
        crmLinked: linked,
      });
    }
  }

  return [...byKey.values()];
}

function deduplicateBookingCreatedMs(activityRows: MeetingActivityRow[]) {
  const byKey = new Map<string, number>();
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
    if (existing === undefined || createdMs < existing) {
      byKey.set(key, createdMs);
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
          previousCount: 0,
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

  return withActor(actor, async (db) => {
    const taskRows = (
      await db.query<TaskRow>(
        `select id, priority, due_at, due_has_time, completed_at, created_at
         from crm.tasks
         where workspace_id = $1
           and owner_id = $2
           and archived_at is null
           and (
             completed_at is null
             or (completed_at >= $3::timestamptz and completed_at <= $4::timestamptz)
             or (created_at >= $5::timestamptz and created_at <= $4::timestamptz)
           )`,
        [actor.workspaceId, actor.userId, scope.previousSince, scope.until, scope.since],
      )
    ).rows;

    const calendarRows = (
      await db.query<CalendarEventRow>(
        `select id, ical_uid, provider_event_id, starts_at, ends_at, contact_ids, company_ids, created_by_orbit
         from crm.calendar_events
         where user_id = $1
           and not is_cancelled
           and not is_all_day
           and task_id is null
           and reminder_id is null
           and coalesce(response_status, '') <> 'declined'
           and starts_at >= $2::timestamptz
           and starts_at <= $3::timestamptz`,
        [actor.userId, scope.previousSince, scope.until],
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
             (occurred_at >= $3::timestamptz and occurred_at <= $4::timestamptz)
             or (metadata->>'source' = 'booking' and created_at >= $3::timestamptz and created_at <= $4::timestamptz)
           )`,
        [actor.workspaceId, actor.userId, scope.previousSince, scope.until],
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
             where workspace_id = $1
               and user_id = $2
               and booking_page_id = $3
               and viewed_at >= $4::timestamptz
               and viewed_at <= $5::timestamptz`,
            [actor.workspaceId, actor.userId, pageRow.id, scope.previousSince, scope.until],
          )
        ).rows
      : [];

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
          const overdue = row.due_has_time ? dueMs < nowMs : dayKey(new Date(dueMs), timeZone) < todayKey;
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

    const meetings = deduplicateMeetings(calendarRows, meetingActivityRows);
    let meetingCount = 0;
    let previousMeetingCount = 0;
    let totalMinutes = 0;
    let crmLinkedCount = 0;
    const sourceCounts = new Map<WorkMeetingSourceRow["source"], number>();

    for (const meeting of meetings) {
      if (meeting.startsMs >= sinceMs && meeting.startsMs <= untilMs) {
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

    const bookingCreatedMs = deduplicateBookingCreatedMs(meetingActivityRows);
    let bookings = 0;
    let previousBookings = 0;
    for (const createdMs of bookingCreatedMs) {
      if (createdMs >= sinceMs && createdMs <= untilMs) bookings += 1;
      else if (createdMs >= previousSinceMs && createdMs < previousUntilMs) previousBookings += 1;
    }

    const conversionDenominator = uniqueVisitors > 0 ? uniqueVisitors : views;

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
          previousCount: previousMeetingCount,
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
          conversionRate: conversionDenominator > 0 ? Math.min(1, ratioOf(bookings, conversionDenominator) ?? 0) : null,
        },
        trend: [...trendByBucket.values()],
      },
    };
  });
}
