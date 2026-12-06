import { listAnalyticsMembersInDb } from "@/lib/analytics/pipeline";
import { bucketKeyFor, buildTimeBuckets, ratioOf, resolveAnalyticsScope } from "@/lib/analytics/scope";
import type {
  GrowthActivityTypeRow,
  GrowthAnalytics,
  GrowthLifecycleRow,
  GrowthSourceRow,
  ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { lifecycleLabel } from "@/lib/companies";
import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import { LIFECYCLES, type Actor, type Lifecycle } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

type CompanyRow = {
  id: string;
  lifecycle: Lifecycle;
  source: string | null;
  enrichable: boolean;
  enriched: boolean;
  health: string | null;
  created_at: Date;
  open_opportunities: number;
};

type ContactRow = {
  created_at: Date;
};

type ActivityRow = {
  type: GrowthActivityTypeRow["type"];
  occurred_at: Date;
};

type MeetingRow = {
  occurred_at: Date;
  archived: boolean;
  actor_id: string | null;
  contact_id: string | null;
  company_id: string | null;
  source: string | null;
  kind: string | null;
  event_id: string | null;
  starts_at: string | null;
};

type EventRow = {
  id: string;
  starts_at: Date;
  is_cancelled: boolean;
};

type Meeting = {
  at: Date;
  eventId: string | null;
  loggedBy: string;
  recordIds: Set<string>;
};

const SAME_MEETING_MS = 15 * 60_000;
const SOURCES_SHOWN = 10;

const ACTIVITY_TYPES: { type: GrowthActivityTypeRow["type"]; label: string }[] = [
  { type: "meeting", label: "Meetings" },
  { type: "note", label: "Notes" },
  { type: "research", label: "Research" },
  { type: "call", label: "Calls" },
  { type: "linkedin", label: "LinkedIn" },
  { type: "agent_update", label: "Agent updates" },
  { type: "other", label: "Other" },
];

function sameMeeting(a: Meeting, b: Meeting) {
  if (a.eventId && b.eventId) return a.eventId === b.eventId;
  return (
    a.loggedBy !== b.loggedBy &&
    Math.abs(a.at.getTime() - b.at.getTime()) <= SAME_MEETING_MS &&
    [...a.recordIds].some((id) => b.recordIds.has(id))
  );
}

function meetingTimes(rows: MeetingRow[], events: EventRow[]) {
  const eventById = new Map(events.map((event) => [event.id, event]));
  const cancelled = new Set(events.filter((event) => event.is_cancelled).map((event) => event.id));
  const movedTo = new Map<string, Date>();
  const logged: Meeting[] = [];
  const invited = new Map<string, Meeting>();

  for (const row of rows) {
    const loggedBy = `${row.actor_id}:${row.source}`;
    const recordIds = [row.contact_id, row.company_id].filter((id): id is string => id !== null);
    const startsAt = row.starts_at && Number.isFinite(Date.parse(row.starts_at)) ? new Date(row.starts_at) : null;
    if (row.kind === "cancel") {
      if (row.event_id) cancelled.add(row.event_id);
    } else if (row.kind === "move") {
      if (row.event_id && startsAt) movedTo.set(row.event_id, startsAt);
    } else if (row.archived || row.kind === "response") {
      continue;
    } else if (row.event_id && (row.kind === "invite" || row.kind === "booking")) {
      const meeting = invited.get(row.event_id);
      if (meeting) recordIds.forEach((id) => meeting.recordIds.add(id));
      else {
        invited.set(row.event_id, {
          at: startsAt ?? row.occurred_at,
          eventId: row.event_id,
          loggedBy,
          recordIds: new Set(recordIds),
        });
      }
    } else {
      logged.push({ at: row.occurred_at, eventId: row.event_id, loggedBy, recordIds: new Set(recordIds) });
    }
  }

  const held = [...invited.entries()]
    .filter(([eventId]) => !cancelled.has(eventId))
    .map(([eventId, meeting]) => ({
      ...meeting,
      at: eventById.get(eventId)?.starts_at ?? movedTo.get(eventId) ?? meeting.at,
    }));
  const meetings: Meeting[] = [];
  for (const meeting of [...logged, ...held]) {
    if (!meetings.some((item) => sameMeeting(item, meeting))) meetings.push(meeting);
  }
  return meetings.map((meeting) => meeting.at);
}

export async function getGrowthAnalyticsInDb(
  db: Db,
  actor: Actor,
  scope: ResolvedAnalyticsScope,
): Promise<GrowthAnalytics> {
  const since = new Date(scope.since);
  const until = new Date(scope.until);
  const previousSince = new Date(scope.previousSince);
  const previousUntil = new Date(scope.previousUntil);

  const companiesRes = await db.query<CompanyRow>(
    `select c.id,
            c.lifecycle,
            c.source,
            (nullif(trim(c.domain), '') is not null or nullif(trim(c.website), '') is not null) as enrichable,
            (
              c.brand is not null
              or exists (
                select 1 from crm.enrichment_lookups l
                where l.workspace_id = c.workspace_id
                  and l.record_type = 'company'
                  and l.record_id = c.id
                  and l.field = 'company'
                  and l.status = 'found'
              )
            ) as enriched,
            c.health,
            c.created_at,
            (
              select count(*)::int
              from crm.opportunities o
              where o.workspace_id = c.workspace_id
                and o.company_id = c.id
                and o.archived_at is null
                and o.status = 'open'
                and exists (select 1 from crm.pipelines p where p.id = o.pipeline_id and p.kind = 'sales')
                and ($2::uuid is null or coalesce(o.owner_id, o.created_by_user_id) = $2::uuid)
            ) as open_opportunities
     from crm.companies c
     where c.workspace_id = $1
       and c.archived_at is null
       and ($2::uuid is null or coalesce(c.owner_id, c.created_by_user_id) = $2::uuid)`,
    [actor.workspaceId, scope.ownerId],
  );

  const contactsRes = await db.query<ContactRow>(
    `select c.created_at
     from crm.contacts c
     where c.workspace_id = $1
       and c.archived_at is null
       and ($2::uuid is null or coalesce(c.owner_id, c.created_by_user_id) = $2::uuid)`,
    [actor.workspaceId, scope.ownerId],
  );

  const activitiesRes = await db.query<ActivityRow>(
    `select a.type, a.occurred_at
     from crm.activities a
     where a.workspace_id = $1
       and a.archived_at is null
       and a.type not in ('email', 'meeting')
       and not (a.metadata ?| array['campaignAddedProspectId', 'campaignMessageId'])
       and coalesce(a.metadata->>'source', '') not in ('meta_lead_ad', 'workflow')
       and a.occurred_at >= $2
       and a.occurred_at <= $3
       and ($4::uuid is null or a.actor_user_id = $4::uuid)`,
    [actor.workspaceId, scope.previousSince, scope.until, scope.ownerId],
  );

  const meetingsRes = await db.query<MeetingRow>(
    `select a.occurred_at,
            a.archived_at is not null as archived,
            coalesce(a.actor_user_id, a.actor_agent_id) as actor_id,
            a.contact_id,
            a.company_id,
            a.metadata->>'source' as source,
            a.metadata->>'kind' as kind,
            a.metadata->>'eventId' as event_id,
            a.metadata->>'startsAt' as starts_at
     from crm.activities a
     where a.workspace_id = $1
       and a.type = 'meeting'
       and (a.archived_at is null or a.metadata->>'kind' in ('cancel', 'move'))
       and (a.metadata->>'eventId' is not null or a.occurred_at >= $2)
       and a.occurred_at <= $3
       and ($4::uuid is null or a.actor_user_id = $4::uuid)
     order by a.created_at, a.id`,
    [actor.workspaceId, scope.previousSince, scope.until, scope.ownerId],
  );
  const eventIds = [...new Set(meetingsRes.rows.map((row) => row.event_id))].filter((id) => id !== null && isUuid(id));
  const eventsRes = await db.query<EventRow>(
    "select id, starts_at, is_cancelled from crm.calendar_events where id = any($1::uuid[])",
    [eventIds],
  );
  const touches: ActivityRow[] = [
    ...activitiesRes.rows,
    ...meetingTimes(meetingsRes.rows, eventsRes.rows).map((at) => ({ type: "meeting" as const, occurred_at: at })),
  ];

  const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
  const trendMap = new Map(
    buckets.map((b) => [b.key, { key: b.key, label: b.label, companies: 0, contacts: 0 }]),
  );

  let companiesAdded = 0;
  let previousCompaniesAdded = 0;
  let enrichableCompanies = 0;
  let enrichedCompanies = 0;

  const lifecycleMap = new Map<Lifecycle, { count: number; addedInPeriod: number }>(
    LIFECYCLES.map((lifecycle) => [lifecycle, { count: 0, addedInPeriod: 0 }]),
  );

  const health = { healthy: 0, watch: 0, atRisk: 0, unset: 0 };

  type SourceAcc = {
    source: string;
    addedInPeriod: number;
    total: number;
    prospectsAndCustomers: number;
    enrichableCount: number;
    enrichedCount: number;
    openOpportunities: number;
  };
  const sourceMap = new Map<string, SourceAcc>();

  for (const company of companiesRes.rows) {
    const inPeriod = company.created_at >= since && company.created_at <= until;
    const inPrevious = company.created_at >= previousSince && company.created_at < previousUntil;

    if (inPeriod) {
      companiesAdded += 1;
      const point = trendMap.get(bucketKeyFor(company.created_at, scope.bucket));
      if (point) point.companies += 1;
    } else if (inPrevious) {
      previousCompaniesAdded += 1;
    }

    const enriched = company.enrichable && company.enriched;
    if (company.enrichable) enrichableCompanies += 1;
    if (enriched) enrichedCompanies += 1;

    const lc = lifecycleMap.get(company.lifecycle) ?? { count: 0, addedInPeriod: 0 };
    lc.count += 1;
    if (inPeriod) lc.addedInPeriod += 1;
    lifecycleMap.set(company.lifecycle, lc);

    const normalizedHealth = (company.health ?? "").trim().toLowerCase();
    if (normalizedHealth === "healthy") health.healthy += 1;
    else if (normalizedHealth === "watch") health.watch += 1;
    else if (normalizedHealth === "at_risk") health.atRisk += 1;
    else health.unset += 1;

    const sourceLabel = company.source?.trim() || "Unspecified";
    const src = sourceMap.get(sourceLabel) ?? {
      source: sourceLabel,
      addedInPeriod: 0,
      total: 0,
      prospectsAndCustomers: 0,
      enrichableCount: 0,
      enrichedCount: 0,
      openOpportunities: 0,
    };
    src.total += 1;
    if (inPeriod) src.addedInPeriod += 1;
    if (company.lifecycle === "prospect" || company.lifecycle === "customer") src.prospectsAndCustomers += 1;
    if (company.enrichable) src.enrichableCount += 1;
    if (enriched) src.enrichedCount += 1;
    src.openOpportunities += company.open_opportunities;
    sourceMap.set(sourceLabel, src);
  }

  let contactsAdded = 0;
  let previousContactsAdded = 0;
  for (const contact of contactsRes.rows) {
    if (contact.created_at >= since && contact.created_at <= until) {
      contactsAdded += 1;
      const point = trendMap.get(bucketKeyFor(contact.created_at, scope.bucket));
      if (point) point.contacts += 1;
    } else if (contact.created_at >= previousSince && contact.created_at < previousUntil) {
      previousContactsAdded += 1;
    }
  }

  let activityCount = 0;
  let previousActivityCount = 0;
  const activityCounts = new Map<GrowthActivityTypeRow["type"], { count: number; previousCount: number }>(
    ACTIVITY_TYPES.map((item) => [item.type, { count: 0, previousCount: 0 }]),
  );

  for (const activity of touches) {
    const bucket = activityCounts.get(activity.type) ?? activityCounts.get("other")!;
    if (activity.occurred_at >= since && activity.occurred_at <= until) {
      activityCount += 1;
      bucket.count += 1;
    } else if (activity.occurred_at >= previousSince && activity.occurred_at < previousUntil) {
      previousActivityCount += 1;
      bucket.previousCount += 1;
    }
  }

  const lifecycles: GrowthLifecycleRow[] = [...lifecycleMap.entries()].map(([lifecycle, entry]) => ({
    lifecycle,
    label: lifecycleLabel(lifecycle),
    count: entry.count,
    addedInPeriod: entry.addedInPeriod,
  }));

  const sortedSources = [...sourceMap.values()].sort(
    (a, b) => b.addedInPeriod - a.addedInPeriod || b.total - a.total || a.source.localeCompare(b.source),
  );
  const restOfSources = sortedSources.slice(SOURCES_SHOWN);
  const addUp = (key: Exclude<keyof SourceAcc, "source">) => restOfSources.reduce((sum, item) => sum + item[key], 0);
  const shownSources = sortedSources.slice(0, SOURCES_SHOWN);
  if (restOfSources.length > 0) {
    shownSources.push({
      source: `${restOfSources.length} other ${restOfSources.length === 1 ? "source" : "sources"}`,
      addedInPeriod: addUp("addedInPeriod"),
      total: addUp("total"),
      prospectsAndCustomers: addUp("prospectsAndCustomers"),
      enrichableCount: addUp("enrichableCount"),
      enrichedCount: addUp("enrichedCount"),
      openOpportunities: addUp("openOpportunities"),
    });
  }
  const sources: GrowthSourceRow[] = shownSources.map(({ enrichableCount, ...item }) => ({
    ...item,
    enrichedRate: ratioOf(item.enrichedCount, enrichableCount),
  }));

  const activities: GrowthActivityTypeRow[] = ACTIVITY_TYPES.map((item) => {
    const entry = activityCounts.get(item.type)!;
    return {
      type: item.type,
      label: item.label,
      count: entry.count,
      previousCount: entry.previousCount,
    };
  })
    .filter((item) => item.count > 0 || item.previousCount > 0)
    .sort((a, b) => b.count - a.count || b.previousCount - a.previousCount);

  return {
    scope,
    companiesAdded,
    previousCompaniesAdded,
    totalCompanies: companiesRes.rows.length,
    contactsAdded,
    previousContactsAdded,
    totalContacts: contactsRes.rows.length,
    enrichableCompanies,
    enrichedCompanies,
    enrichedRate: ratioOf(enrichedCompanies, enrichableCompanies),
    activityCount,
    previousActivityCount,
    trend: buckets.map((b) => trendMap.get(b.key)!),
    lifecycles,
    health,
    sources,
    activities,
  };
}

export async function getGrowthAnalytics(
  actor: Actor,
  options: { range?: unknown; member?: unknown; now?: Date } = {},
) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    const scope = resolveAnalyticsScope(actor, options, members);
    const data = await getGrowthAnalyticsInDb(db, actor, scope);
    return { data, members };
  });
}
