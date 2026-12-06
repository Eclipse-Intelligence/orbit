import { spendThisMonth } from "@/lib/ai-fields/fields";
import { listAnalyticsMembersInDb } from "@/lib/analytics/pipeline";
import {
  bucketKeyFor,
  buildTimeBuckets,
  medianOf,
  ratioOf,
  resolveAnalyticsScope,
} from "@/lib/analytics/scope";
import type {
  AnalyticsMemberOption,
  SystemsAnalytics,
  SystemsEnrichmentFieldRow,
  SystemsEnrichmentProviderRow,
  SystemsUsageProviderRow,
  SystemsWorkflowRow,
} from "@/lib/analytics/types";
import { withActor } from "@/lib/crm/context";
import type { Actor } from "@/lib/crm/types";
import { appTimeZone } from "@/lib/time";

type WorkflowRow = {
  id: string;
  name: string;
  status: string;
  trigger_type: string;
  is_template: boolean;
  archived: boolean;
  last_run_at: Date | string | null;
};

type WorkflowRunRow = {
  id: string;
  workflow_id: string;
  status: string;
  skipped: boolean;
  created_at: Date | string;
};

type RunWorkRow = {
  run_id: string;
  seconds: string | number;
};

type DataUsageRow = {
  provider: string;
  agent: string;
  rows: number;
  cost_usd: string | number;
  created_at: Date | string;
};

type EnrichmentLookupRow = {
  field: string;
  status: string;
  provider: string | null;
  attempts: { provider: string; outcome: string }[];
  created_at: Date | string;
};

const HIT_OUTCOMES = new Set(["found", "valid", "invalid"]);

const FIELD_LABELS: Record<string, string> = {
  company: "Company profile",
  email: "Work email",
  linkedin: "LinkedIn profile",
  phone: "Phone number",
  email_check: "Email verification",
};

function toMs(value: Date | string | null | undefined) {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toIso(value: Date | string | null | undefined) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function toNumber(value: string | number | null | undefined) {
  const num = Number(value ?? 0);
  return Number.isFinite(num) ? num : 0;
}

function normaliseWorkflowStatus(value: string): SystemsWorkflowRow["status"] {
  if (value === "active" || value === "paused") return value;
  return "draft";
}

function formatProviderName(value: string) {
  const cleaned = value.trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function providerOutcomes(row: EnrichmentLookupRow) {
  if (row.attempts.length > 0) return row.attempts;
  return row.provider ? [{ provider: row.provider, outcome: row.status }] : [];
}

function formatFieldLabel(field: string) {
  return FIELD_LABELS[field] ?? field.replace(/_/g, " ");
}

export async function getSystemsAnalytics(
  actor: Actor,
  options: { range?: unknown; member?: unknown; now?: Date } = {},
): Promise<{ data: SystemsAnalytics; members: AnalyticsMemberOption[] }> {
  const timeZone = appTimeZone();
  const aiFieldSpend = await spendThisMonth(actor);
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    const scope = resolveAnalyticsScope(actor, options, members);
    const viewerId = actor.type === "user" ? actor.userId : null;

    const sinceMs = Date.parse(scope.since);
    const untilMs = Date.parse(scope.until);
    const previousSinceMs = Date.parse(scope.previousSince);
    const previousUntilMs = Date.parse(scope.previousUntil);

    const runRows = viewerId
      ? (
          await db.query<WorkflowRunRow>(
            `select id, workflow_id, status, created_at,
                    (status = 'succeeded' and skip_reason is not null and children_total = 0) as skipped
             from crm.workflow_runs
             where workspace_id = $1
               and owner_id = $2
               and not test
               and parent_run_id is null
               and created_at >= $3::timestamptz
               and created_at <= $4::timestamptz`,
            [actor.workspaceId, viewerId, scope.previousSince, scope.until],
          )
        ).rows
      : [];

    const runWorkflowIds = [...new Set(runRows.map((run) => run.workflow_id))];
    const workflowRows = viewerId
      ? (
          await db.query<WorkflowRow>(
            `select id, name, status, trigger_type, is_template, archived_at is not null as archived, last_run_at
             from crm.workflows
             where workspace_id = $1
               and ((owner_id = $2 and archived_at is null and not is_template) or id = any($3::uuid[]))
             order by updated_at desc`,
            [actor.workspaceId, viewerId, runWorkflowIds],
          )
        ).rows
      : [];

    const runWorkRows = viewerId
      ? (
          await db.query<RunWorkRow>(
            `select coalesce(r.parent_run_id, r.id) as run_id,
                    sum(greatest(extract(epoch from s.finished_at - s.started_at), 0)) as seconds
             from crm.workflow_runs r
             join crm.workflow_run_steps s on s.run_id = r.id
             where r.workspace_id = $1
               and r.owner_id = $2
               and not r.test
               and r.created_at >= $3::timestamptz
               and s.finished_at is not null
             group by 1`,
            [actor.workspaceId, viewerId, scope.since],
          )
        ).rows
      : [];
    const workSeconds = new Map(runWorkRows.map((row) => [row.run_id, toNumber(row.seconds)]));

    const usageParams: unknown[] = [actor.workspaceId, scope.previousSince, scope.until];
    const usageOwnerClause = scope.ownerId ? `and user_id = $${usageParams.push(scope.ownerId)}` : "";
    const usageRows = (
      await db.query<DataUsageRow>(
        `select provider, agent, rows, cost_usd, created_at
         from crm.data_usage
         where workspace_id = $1
           and created_at >= $2::timestamptz
           and created_at <= $3::timestamptz
           ${usageOwnerClause}`,
        usageParams,
      )
    ).rows;

    const lookupParams: unknown[] = [actor.workspaceId, scope.previousSince, scope.until];
    const lookupOwnerClause = scope.ownerId
      ? `and l.created_by_user_id = $${lookupParams.push(scope.ownerId)}`
      : "";
    const lookupRows = (
      await db.query<EnrichmentLookupRow>(
        `select l.field, l.status, l.provider, l.attempts, l.created_at
         from crm.enrichment_lookups l
         where l.workspace_id = $1
           and l.created_at >= $2::timestamptz
           and l.created_at <= $3::timestamptz
           and not (l.field = 'email_check' and coalesce(l.provider, '') in ('smartlead', 'heyreach'))
           and not (l.field = 'linkedin' and l.status = 'found' and jsonb_array_length(l.attempts) = 0)
           and not (
             l.field = 'email' and l.status = 'found' and jsonb_array_length(l.attempts) = 1
             and exists (
               select 1 from crm.enrichment_lookups searched
               where searched.workspace_id = l.workspace_id
                 and searched.record_type = l.record_type
                 and searched.record_id = l.record_id
                 and searched.field in ('linkedin', 'phone')
                 and searched.attempts @> jsonb_build_array(jsonb_build_object('provider', l.provider))
                 and searched.created_at > l.created_at
                 and searched.created_at <= l.created_at + interval '2 seconds'
             )
           )
           ${lookupOwnerClause}`,
        lookupParams,
      )
    ).rows;

    const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
    const workflowTrendMap = new Map(
      buckets.map((bucket) => [
        bucket.key,
        { key: bucket.key, label: bucket.label, succeeded: 0, failed: 0 },
      ]),
    );
    const spendTrendMap = new Map(
      buckets.map((bucket) => [
        bucket.key,
        { key: bucket.key, label: bucket.label, spendUsd: 0, lookups: 0 },
      ]),
    );

    let activeCount = 0;
    let pausedCount = 0;
    let draftCount = 0;
    const unlistedIds = new Set<string>();
    const workflowStats = new Map<string, SystemsWorkflowRow>();

    for (const row of workflowRows) {
      const status = row.archived ? "deleted" : normaliseWorkflowStatus(row.status);
      const listed = !row.archived && !row.is_template;
      if (listed && status === "active") activeCount += 1;
      else if (listed && status === "paused") pausedCount += 1;
      else if (listed) draftCount += 1;
      else unlistedIds.add(row.id);

      workflowStats.set(row.id, {
        id: row.id,
        name: row.name,
        href: row.archived ? null : `/workflows/${row.id}`,
        status,
        triggerType: row.trigger_type,
        runs: 0,
        succeeded: 0,
        failed: 0,
        waiting: 0,
        successRate: null,
        lastRunAt: toIso(row.last_run_at),
      });
    }

    let runsInPeriod = 0;
    let previousRuns = 0;
    let succeededCount = 0;
    let failedCount = 0;
    let waitingCount = 0;
    let skippedCount = 0;
    let cancelledCount = 0;
    let previousSucceeded = 0;
    let previousFailed = 0;
    const durations: number[] = [];

    for (const run of runRows) {
      const createdMs = toMs(run.created_at);
      if (createdMs === null) continue;
      if (createdMs >= sinceMs && createdMs <= untilMs) {
        runsInPeriod += 1;
        const wf = workflowStats.get(run.workflow_id);
        if (wf) wf.runs += 1;

        if (run.skipped) {
          skippedCount += 1;
        } else if (run.status === "succeeded") {
          succeededCount += 1;
          if (wf) wf.succeeded += 1;
          const bucket = workflowTrendMap.get(bucketKeyFor(new Date(createdMs), scope.bucket, timeZone));
          if (bucket) bucket.succeeded += 1;
        } else if (run.status === "failed") {
          failedCount += 1;
          if (wf) wf.failed += 1;
          const bucket = workflowTrendMap.get(bucketKeyFor(new Date(createdMs), scope.bucket, timeZone));
          if (bucket) bucket.failed += 1;
        } else if (run.status === "waiting") {
          waitingCount += 1;
          if (wf) wf.waiting += 1;
        } else if (run.status === "cancelled") {
          cancelledCount += 1;
        }

        const seconds = workSeconds.get(run.id);
        if (seconds !== undefined && !run.skipped && (run.status === "succeeded" || run.status === "failed")) {
          durations.push(seconds);
        }
      } else if (createdMs >= previousSinceMs && createdMs < previousUntilMs) {
        previousRuns += 1;
        if (run.skipped) continue;
        if (run.status === "succeeded") previousSucceeded += 1;
        else if (run.status === "failed") previousFailed += 1;
      }
    }

    const workflowTableRows = [...workflowStats.values()]
      .filter((row) => row.runs > 0 || !unlistedIds.has(row.id))
      .map((row) => ({
        ...row,
        successRate: ratioOf(row.succeeded, row.succeeded + row.failed),
      }))
      .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));

    let totalSpendUsd = 0;
    let previousSpendUsd = 0;
    let totalCalls = 0;
    let totalRows = 0;
    const usageByKey = new Map<string, SystemsUsageProviderRow>();

    for (const row of usageRows) {
      const createdMs = toMs(row.created_at);
      if (createdMs === null) continue;
      const cost = toNumber(row.cost_usd);
      const rows = toNumber(row.rows);
      if (createdMs >= sinceMs && createdMs <= untilMs) {
        totalSpendUsd += cost;
        totalCalls += 1;
        totalRows += rows;
        const key = `${row.provider}|${row.agent}`;
        const existing = usageByKey.get(key);
        if (existing) {
          existing.calls += 1;
          existing.rows += rows;
          existing.spendUsd += cost;
        } else {
          usageByKey.set(key, {
            provider: formatProviderName(row.provider),
            agent: row.agent,
            calls: 1,
            rows,
            spendUsd: cost,
          });
        }
        const bucket = spendTrendMap.get(bucketKeyFor(new Date(createdMs), scope.bucket, timeZone));
        if (bucket) bucket.spendUsd += cost;
      } else if (createdMs >= previousSinceMs && createdMs < previousUntilMs) {
        previousSpendUsd += cost;
      }
    }

    let totalLookups = 0;
    let previousLookups = 0;
    let foundCount = 0;
    let enrichmentFailedCount = 0;
    let previousFound = 0;
    const fieldMap = new Map<string, { field: string; label: string; lookups: number; found: number }>();
    const providerMap = new Map<string, { provider: string; lookups: number; found: number; failed: number }>();

    for (const row of lookupRows) {
      const createdMs = toMs(row.created_at);
      if (createdMs === null) continue;
      const isFound = HIT_OUTCOMES.has(row.status);
      const isFailed = row.status === "failed";

      if (createdMs >= sinceMs && createdMs <= untilMs) {
        totalLookups += 1;
        if (isFound) foundCount += 1;
        if (isFailed) enrichmentFailedCount += 1;

        const fieldEntry = fieldMap.get(row.field) ?? {
          field: row.field,
          label: formatFieldLabel(row.field),
          lookups: 0,
          found: 0,
        };
        fieldEntry.lookups += 1;
        if (isFound) fieldEntry.found += 1;
        fieldMap.set(row.field, fieldEntry);

        for (const attempt of providerOutcomes(row)) {
          const providerLabel = formatProviderName(attempt.provider);
          const providerEntry = providerMap.get(providerLabel) ?? {
            provider: providerLabel,
            lookups: 0,
            found: 0,
            failed: 0,
          };
          providerEntry.lookups += 1;
          if (HIT_OUTCOMES.has(attempt.outcome)) providerEntry.found += 1;
          if (attempt.outcome === "failed") providerEntry.failed += 1;
          providerMap.set(providerLabel, providerEntry);
        }

        const bucket = spendTrendMap.get(bucketKeyFor(new Date(createdMs), scope.bucket, timeZone));
        if (bucket) bucket.lookups += 1;
      } else if (createdMs >= previousSinceMs && createdMs < previousUntilMs) {
        previousLookups += 1;
        if (isFound) previousFound += 1;
      }
    }

    const fields: SystemsEnrichmentFieldRow[] = [...fieldMap.values()]
      .map((entry) => ({
        ...entry,
        hitRate: ratioOf(entry.found, entry.lookups),
      }))
      .sort((a, b) => b.lookups - a.lookups);

    const providers: SystemsEnrichmentProviderRow[] = [...providerMap.values()]
      .map((entry) => ({
        ...entry,
        hitRate: ratioOf(entry.found, entry.lookups),
      }))
      .sort((a, b) => b.lookups - a.lookups);

    const usageProviders = [...usageByKey.values()]
      .map((entry) => ({
        ...entry,
        spendUsd: Math.round(entry.spendUsd * 100_000) / 100_000,
      }))
      .sort((a, b) => b.spendUsd - a.spendUsd || b.calls - a.calls);

    const spendTrend = [...spendTrendMap.values()].map((point) => ({
      ...point,
      spendUsd: Math.round(point.spendUsd * 100_000) / 100_000,
    }));

    return {
      members,
      data: {
        scope,
        workflows: {
          scopedToViewerOnly: scope.memberFilter !== "me",
          activeCount,
          pausedCount,
          draftCount,
          runsInPeriod,
          previousRuns,
          succeededCount,
          failedCount,
          waitingCount,
          skippedCount,
          cancelledCount,
          successRate: ratioOf(succeededCount, succeededCount + failedCount),
          previousSuccessRate: ratioOf(previousSucceeded, previousSucceeded + previousFailed),
          medianDurationSeconds: medianOf(durations),
          trend: [...workflowTrendMap.values()],
          rows: workflowTableRows,
        },
        usage: {
          totalSpendUsd: Math.round(totalSpendUsd * 100_000) / 100_000,
          previousSpendUsd: Math.round(previousSpendUsd * 100_000) / 100_000,
          totalCalls,
          totalRows,
          providers: usageProviders,
        },
        enrichment: {
          totalLookups,
          previousLookups,
          foundCount,
          failedCount: enrichmentFailedCount,
          hitRate: ratioOf(foundCount, totalLookups),
          previousHitRate: ratioOf(previousFound, previousLookups),
          fields,
          providers,
        },
        aiFields: {
          decisions: aiFieldSpend.decisions,
          tasks: aiFieldSpend.tasks,
        },
        spendTrend,
      },
    };
  });
}
