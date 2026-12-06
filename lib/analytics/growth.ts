import { listAnalyticsMembersInDb } from "@/lib/analytics/pipeline";
import { bucketKeyFor, buildTimeBuckets, ratioOf, resolveAnalyticsScope } from "@/lib/analytics/scope";
import type {
  GrowthActivityTypeRow,
  GrowthAnalytics,
  GrowthLifecycleRow,
  GrowthSourceRow,
  ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { withActor } from "@/lib/crm/context";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor, Lifecycle } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

type CompanyRow = {
  id: string;
  lifecycle: Lifecycle;
  source: string | null;
  enriched_at: Date | null;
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

const BUILTIN_LIFECYCLES: { lifecycle: Lifecycle; label: string }[] = [
  { lifecycle: "lead", label: "Lead" },
  { lifecycle: "prospect", label: "Prospect" },
  { lifecycle: "customer", label: "Customer" },
  { lifecycle: "churned", label: "Churned" },
];

function lifecycleLabel(value: string) {
  const builtin = BUILTIN_LIFECYCLES.find((item) => item.lifecycle === value);
  if (builtin) return builtin.label;
  return value
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase()) || "Other";
}

const ACTIVITY_TYPES: { type: GrowthActivityTypeRow["type"]; label: string }[] = [
  { type: "meeting", label: "Meetings" },
  { type: "note", label: "Notes" },
  { type: "research", label: "Research" },
  { type: "call", label: "Calls" },
  { type: "linkedin", label: "LinkedIn" },
  { type: "agent_update", label: "Agent updates" },
  { type: "other", label: "Other" },
];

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
            c.enriched_at,
            c.health,
            c.created_at,
            (
              select count(*)::int
              from crm.opportunities o
              where o.workspace_id = c.workspace_id
                and o.company_id = c.id
                and o.archived_at is null
                and o.status = 'open'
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
       and a.type <> 'email'
       and a.occurred_at >= $2
       and a.occurred_at <= $3
       and ($4::uuid is null or a.actor_user_id = $4::uuid)`,
    [actor.workspaceId, scope.previousSince, scope.until, scope.ownerId],
  );

  const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
  const trendMap = new Map(
    buckets.map((b) => [b.key, { key: b.key, label: b.label, companies: 0, contacts: 0 }]),
  );

  let companiesAdded = 0;
  let previousCompaniesAdded = 0;
  let enrichedCompanies = 0;

  const lifecycleMap = new Map<Lifecycle, { count: number; addedInPeriod: number }>(
    BUILTIN_LIFECYCLES.map((item) => [item.lifecycle, { count: 0, addedInPeriod: 0 }]),
  );

  const health = { healthy: 0, watch: 0, atRisk: 0, unset: 0 };

  type SourceAcc = {
    source: string;
    addedInPeriod: number;
    total: number;
    prospectsAndCustomers: number;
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

    if (company.enriched_at) enrichedCompanies += 1;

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
      enrichedCount: 0,
      openOpportunities: 0,
    };
    src.total += 1;
    if (inPeriod) src.addedInPeriod += 1;
    if (company.lifecycle === "prospect" || company.lifecycle === "customer") src.prospectsAndCustomers += 1;
    if (company.enriched_at) src.enrichedCount += 1;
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

  for (const activity of activitiesRes.rows) {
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

  const sources: GrowthSourceRow[] = [...sourceMap.values()]
    .map((item) => ({
      ...item,
      enrichedRate: ratioOf(item.enrichedCount, item.total),
    }))
    .sort((a, b) => b.addedInPeriod - a.addedInPeriod || b.total - a.total || a.source.localeCompare(b.source))
    .slice(0, 10);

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
    enrichedCompanies,
    enrichedRate: ratioOf(enrichedCompanies, companiesRes.rows.length),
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
