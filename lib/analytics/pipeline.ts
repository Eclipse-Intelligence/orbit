import {
  averageOf,
  bucketKeyFor,
  buildTimeBuckets,
  medianOf,
  ratioOf,
  resolveAnalyticsScope,
} from "@/lib/analytics/scope";
import type {
  AnalyticsMemberOption,
  AnalyticsPipelineOption,
  MoneyTotal,
  PipelineAnalytics,
  PipelineSourceRow,
  PipelineStageAnalytics,
  PipelineTrendPoint,
  ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import { pipelineReportInDb, STALLED_DAYS, stalledDealsInDb } from "@/lib/crm/pipeline-history";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor, BoardKind, OpportunityStatus } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

const DAY_MS = 86_400_000;
const STALLED_LIST_LIMIT = 50;

function addMoney(map: Map<string, number>, currency: string | null | undefined, raw: number) {
  if (!Number.isFinite(raw) || raw <= 0) return;
  const code = (currency || "GBP").toUpperCase();
  map.set(code, (map.get(code) ?? 0) + raw);
}

function toMoneyTotals(map: Map<string, number>): MoneyTotal[] {
  return [...map.entries()]
    .map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100 }))
    .filter((item) => item.amount > 0)
    .sort((a, b) => {
      if (a.currency === "GBP" && b.currency !== "GBP") return -1;
      if (b.currency === "GBP" && a.currency !== "GBP") return 1;
      return b.amount - a.amount;
    });
}

export async function listAnalyticsMembersInDb(db: Db, workspaceId: string): Promise<AnalyticsMemberOption[]> {
  const result = await db.query<{ id: string; name: string; email: string }>(
    `select p.id, coalesce(nullif(btrim(p.full_name), ''), p.email) as name, p.email
     from crm.workspace_members m
     join crm.profiles p on p.id = m.user_id
     where m.workspace_id = $1
     order by lower(coalesce(nullif(btrim(p.full_name), ''), p.email)), p.id`,
    [workspaceId],
  );
  return result.rows;
}

export async function resolveAnalyticsMember(actor: Actor, member: unknown) {
  if (!member) return "me";
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    return resolveAnalyticsScope(actor, { member }, members).memberFilter;
  });
}

type PipelineRow = {
  id: string;
  name: string;
  kind: BoardKind;
  is_default: boolean;
};

type OpenStageMoneyRow = {
  stage_id: string | null;
  currency: string;
  open_count: number;
  open_value: string | null;
  weighted_value: string | null;
};

type OpportunityFactRow = {
  id: string;
  status: OpportunityStatus;
  value: string | null;
  currency: string;
  source: string | null;
  created_at: Date;
  closed_at: Date | null;
  stage_is_won: boolean;
  stage_is_lost: boolean;
};

type PreviousOutcomeRow = {
  opportunity_id: string;
  value: string | null;
  currency: string;
  status: OpportunityStatus;
  since: Date | null;
};

export async function getPipelineAnalyticsInDb(
  db: Db,
  actor: Actor,
  scope: ResolvedAnalyticsScope,
  options: { pipelineId?: string | null; stalledDays?: number } = {},
): Promise<PipelineAnalytics> {
  const stalledDays = Math.min(3650, Math.max(1, Math.trunc(options.stalledDays ?? STALLED_DAYS)));
  const pipelineRows = (
    await db.query<PipelineRow>(
      `select id, name, kind, is_default
       from crm.pipelines
       where workspace_id = $1 and archived_at is null
       order by is_default desc, kind desc, position asc, created_at asc`,
      [actor.workspaceId],
    )
  ).rows;

  const pipelines: AnalyticsPipelineOption[] = pipelineRows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    isDefault: row.is_default,
  }));

  const requestedId = options.pipelineId && isUuid(options.pipelineId) ? options.pipelineId : null;
  const selectedPipeline =
    (requestedId ? pipelines.find((item) => item.id === requestedId) : null) ??
    pipelines.find((item) => item.isDefault) ??
    pipelines[0] ??
    null;

  const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);

  if (!selectedPipeline) {
    return {
      scope,
      pipelines,
      selectedPipeline: null,
      stalledDays,
      openCount: 0,
      openValue: [],
      weightedValue: [],
      wonCount: 0,
      lostCount: 0,
      winRate: null,
      previousWonCount: 0,
      previousLostCount: 0,
      previousWinRate: null,
      wonValue: [],
      previousWonValue: [],
      medianCycleDays: null,
      averageCycleDays: null,
      stages: [],
      trend: buckets.map((b) => ({ key: b.key, label: b.label, wonCount: 0, lostCount: 0, wonValue: [] })),
      sources: [],
      stalled: [],
      stalledCount: 0,
    };
  }

  const now = new Date(scope.until);
  const since = new Date(scope.since);
  const previousSince = new Date(scope.previousSince);
  const previousUntil = new Date(scope.previousUntil);

  const report = await pipelineReportInDb(db, actor, {
    pipelineId: selectedPipeline.id,
    since,
    now,
    stalledDays,
    ownerId: scope.ownerId,
  });

  const finalStageId =
    selectedPipeline.kind === "board" && report.stages.length > 1 ? report.stages[report.stages.length - 1].stageId : null;
  const quietDeals = await stalledDealsInDb(db, actor, {
    pipelineId: selectedPipeline.id,
    days: stalledDays,
    ownerId: scope.ownerId,
    now,
    ignoreTasks: scope.memberFilter !== "me",
    limit: null,
  });
  const stalledDeals = quietDeals.filter((deal) => deal.stageId !== finalStageId);
  const stalledByStage = new Map<string, number>();
  for (const deal of stalledDeals) stalledByStage.set(deal.stageId, (stalledByStage.get(deal.stageId) ?? 0) + 1);

  const stageMoneyRows = (
    await db.query<OpenStageMoneyRow>(
      `select o.stage_id,
         o.currency,
         count(*)::int as open_count,
         coalesce(sum(o.value), 0)::text as open_value,
         coalesce(sum(coalesce(o.value, 0) * coalesce(o.probability, s.probability, 0) / 100.0), 0)::text as weighted_value
       from crm.opportunities o
       left join crm.pipeline_stages s on s.id = o.stage_id
       where o.workspace_id = $1
         and o.pipeline_id = $2
         and o.archived_at is null
         and o.status = 'open'
         and not coalesce(s.is_won, false)
         and not coalesce(s.is_lost, false)
         and ($3::uuid is null or coalesce(o.owner_id, o.created_by_user_id) = $3::uuid)
       group by o.stage_id, o.currency`,
      [actor.workspaceId, selectedPipeline.id, scope.ownerId],
    )
  ).rows;

  const openTotalMap = new Map<string, number>();
  const weightedTotalMap = new Map<string, number>();
  const stageOpenMaps = new Map<string, Map<string, number>>();
  const stageWeightedMaps = new Map<string, Map<string, number>>();
  let openCount = 0;

  for (const row of stageMoneyRows) {
    openCount += row.open_count;
    const openAmt = Number(row.open_value ?? 0);
    const weightedAmt = Number(row.weighted_value ?? 0);
    addMoney(openTotalMap, row.currency, openAmt);
    addMoney(weightedTotalMap, row.currency, weightedAmt);
    if (row.stage_id) {
      const stageOpen = stageOpenMaps.get(row.stage_id) ?? new Map<string, number>();
      addMoney(stageOpen, row.currency, openAmt);
      stageOpenMaps.set(row.stage_id, stageOpen);

      const stageWeighted = stageWeightedMaps.get(row.stage_id) ?? new Map<string, number>();
      addMoney(stageWeighted, row.currency, weightedAmt);
      stageWeightedMaps.set(row.stage_id, stageWeighted);
    }
  }

  const facts = (
    await db.query<OpportunityFactRow>(
      `select o.id,
         o.status,
         o.value::text as value,
         o.currency,
         o.source,
         o.created_at,
         coalesce(s.is_won, false) as stage_is_won,
         coalesce(s.is_lost, false) as stage_is_lost,
         case
           when o.status in ('won', 'lost') or coalesce(s.is_won, false) or coalesce(s.is_lost, false) then
             coalesce(
               (
                 select run.at
                 from (
                   select moves.*, first_value(moves.after_status) over (order by moves.at desc, moves.id desc) as latest_status
                   from (
                     select a.id,
                       case when a.event_type = 'opportunity.created' then o.created_at else a.created_at end as at,
                       a.changes->'before'->>'status' as before_status,
                       a.changes->'after'->>'status' as after_status
                     from crm.audit_events a
                     where a.workspace_id = any(array(select w.id from crm.workspaces w))
                       and a.entity_type = 'opportunity' and a.entity_id = o.id
                       and a.event_type in ('opportunity.created', 'opportunity.stage_changed')
                   ) moves
                 ) run
                 where run.latest_status = outcome.status
                   and run.after_status = outcome.status
                   and run.before_status is distinct from outcome.status
                 order by run.at desc, run.id desc
                 limit 1
               ),
               (
                 select e.entered_at from crm.opportunity_stage_entries e
                 where e.opportunity_id = o.id and e.stage_id = o.stage_id
                 order by e.entered_at desc, e.id desc
                 limit 1
               ),
               (
                 select a.created_at from crm.audit_events a
                 where a.workspace_id = o.workspace_id and a.entity_type = 'opportunity'
                   and a.event_type = 'opportunity.stage_changed'
                   and a.entity_id = o.id and a.changes->'after'->>'stageId' = o.stage_id::text
                 order by a.created_at desc, a.id desc
                 limit 1
               ),
               o.updated_at
             )
           else null
         end as closed_at
       from crm.opportunities o
       left join crm.pipeline_stages s on s.id = o.stage_id
       cross join lateral (
         select case when o.status = 'won' or coalesce(s.is_won, false) then 'won' else 'lost' end as status
       ) outcome
       where o.workspace_id = $1
         and o.pipeline_id = $2
         and o.archived_at is null
         and ($3::uuid is null or coalesce(o.owner_id, o.created_by_user_id) = $3::uuid)`,
      [actor.workspaceId, selectedPipeline.id, scope.ownerId],
    )
  ).rows;

  const previousOutcomes = new Map(
    (
      await db.query<PreviousOutcomeRow>(
        `with moves as (
           select o.id as opportunity_id, o.value::text as value, o.currency, a.id,
             case when a.event_type = 'opportunity.created' then o.created_at else a.created_at end as at,
             a.changes->'before'->>'status' as before_status,
             a.changes->'after'->>'status' as after_status
           from crm.opportunities o
           join crm.audit_events a on a.entity_id = o.id and a.entity_type = 'opportunity'
             and a.workspace_id = any(array(select w.id from crm.workspaces w))
             and a.event_type in ('opportunity.created', 'opportunity.stage_changed')
           where o.workspace_id = $1
             and o.pipeline_id = $2
             and (o.archived_at is null or o.archived_at >= $4::timestamptz)
             and ($3::uuid is null or coalesce(o.owner_id, o.created_by_user_id) = $3::uuid)
         ),
         latest as (
           select distinct on (opportunity_id) opportunity_id, value, currency, after_status as status
           from moves
           where after_status is not null and at < $4::timestamptz
           order by opportunity_id, at desc, id desc
         )
         select l.opportunity_id, l.value, l.currency, l.status,
           (
             select max(m.at) from moves m
             where m.opportunity_id = l.opportunity_id and m.at < $4::timestamptz
               and m.after_status = l.status and m.before_status is distinct from l.status
           ) as since
         from latest l`,
        [actor.workspaceId, selectedPipeline.id, scope.ownerId, previousUntil],
      )
    ).rows.map((row) => [row.opportunity_id, row]),
  );

  let wonCount = 0;
  let lostCount = 0;
  let previousWonCount = 0;
  let previousLostCount = 0;
  const wonMoney = new Map<string, number>();
  const previousWonMoney = new Map<string, number>();
  const cycleDays: number[] = [];

  const trendMap = new Map(
    buckets.map((b) => [
      b.key,
      { key: b.key, label: b.label, wonCount: 0, lostCount: 0, wonMoney: new Map<string, number>() },
    ]),
  );

  type SourceAcc = {
    created: number;
    open: number;
    won: number;
    lost: number;
    openMoney: Map<string, number>;
    wonMoney: Map<string, number>;
  };
  const sourceMap = new Map<string, SourceAcc>();
  const sourceOf = (raw: string | null) => {
    const clean = raw?.trim();
    return clean ? clean : "Direct";
  };
  const ensureSource = (name: string): SourceAcc => {
    let acc = sourceMap.get(name);
    if (!acc) {
      acc = { created: 0, open: 0, won: 0, lost: 0, openMoney: new Map(), wonMoney: new Map() };
      sourceMap.set(name, acc);
    }
    return acc;
  };

  for (const row of facts) {
    const amount = Number(row.value ?? 0);
    const isWon = row.status === "won" || row.stage_is_won;
    const isLost = !isWon && (row.status === "lost" || row.stage_is_lost);
    const isOpen = !isWon && !isLost && row.status === "open";
    const srcName = sourceOf(row.source);

    if (row.created_at >= since && row.created_at <= now) {
      ensureSource(srcName).created += 1;
    }
    if (isOpen) {
      const acc = ensureSource(srcName);
      acc.open += 1;
      addMoney(acc.openMoney, row.currency, amount);
    }

    if ((isWon || isLost) && row.closed_at) {
      if (row.closed_at >= since && row.closed_at <= now) {
        const key = bucketKeyFor(row.closed_at, scope.bucket);
        const point = trendMap.get(key);
        const acc = ensureSource(srcName);
        if (isWon) {
          wonCount += 1;
          addMoney(wonMoney, row.currency, amount);
          const spanDays = Math.max(0, (row.closed_at.getTime() - row.created_at.getTime()) / DAY_MS);
          cycleDays.push(Math.round(spanDays * 10) / 10);
          if (point) {
            point.wonCount += 1;
            addMoney(point.wonMoney, row.currency, amount);
          }
          acc.won += 1;
          addMoney(acc.wonMoney, row.currency, amount);
        } else {
          lostCount += 1;
          if (point) point.lostCount += 1;
          acc.lost += 1;
        }
      } else if (!previousOutcomes.has(row.id) && row.closed_at >= previousSince && row.closed_at < previousUntil) {
        if (isWon) {
          previousWonCount += 1;
          addMoney(previousWonMoney, row.currency, amount);
        } else {
          previousLostCount += 1;
        }
      }
    }
  }

  for (const row of previousOutcomes.values()) {
    if (!row.since || row.since < previousSince) continue;
    if (row.status === "won") {
      previousWonCount += 1;
      addMoney(previousWonMoney, row.currency, Number(row.value ?? 0));
    } else if (row.status === "lost") {
      previousLostCount += 1;
    }
  }

  const stages: PipelineStageAnalytics[] = report.stages.map((stage) => ({
    ...stage,
    outcomes: { ...stage.outcomes, stalled: stalledByStage.get(stage.stageId) ?? 0 },
    conversionToWon: stage.conversionToWon === null ? null : ratioOf(stage.reachedWon, stage.dealsEntered),
    openValue: toMoneyTotals(stageOpenMaps.get(stage.stageId) ?? new Map()),
    weightedValue: toMoneyTotals(stageWeightedMaps.get(stage.stageId) ?? new Map()),
  }));

  const trend: PipelineTrendPoint[] = buckets.map((b) => {
    const item = trendMap.get(b.key)!;
    return {
      key: item.key,
      label: item.label,
      wonCount: item.wonCount,
      lostCount: item.lostCount,
      wonValue: toMoneyTotals(item.wonMoney),
    };
  });

  const sources: PipelineSourceRow[] = [...sourceMap.entries()]
    .map(([source, acc]) => ({
      source,
      created: acc.created,
      open: acc.open,
      won: acc.won,
      lost: acc.lost,
      openValue: toMoneyTotals(acc.openMoney),
      wonValue: toMoneyTotals(acc.wonMoney),
    }))
    .filter((item) => item.created > 0 || item.open > 0 || item.won > 0 || item.lost > 0)
    .sort((a, b) => b.won - a.won || b.open - a.open || b.created - a.created || a.source.localeCompare(b.source));

  return {
    scope,
    pipelines,
    selectedPipeline,
    stalledDays,
    openCount,
    openValue: toMoneyTotals(openTotalMap),
    weightedValue: toMoneyTotals(weightedTotalMap),
    wonCount,
    lostCount,
    winRate: ratioOf(wonCount, wonCount + lostCount),
    previousWonCount,
    previousLostCount,
    previousWinRate: ratioOf(previousWonCount, previousWonCount + previousLostCount),
    wonValue: toMoneyTotals(wonMoney),
    previousWonValue: toMoneyTotals(previousWonMoney),
    medianCycleDays: medianOf(cycleDays),
    averageCycleDays: averageOf(cycleDays),
    stages,
    trend,
    sources,
    stalled: stalledDeals.slice(0, STALLED_LIST_LIMIT),
    stalledCount: stalledDeals.length,
  };
}

export async function getPipelineAnalytics(
  actor: Actor,
  options: { range?: unknown; member?: unknown; pipelineId?: string | null; stalledDays?: number; now?: Date } = {},
) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    const scope = resolveAnalyticsScope(actor, options, members);
    const data = await getPipelineAnalyticsInDb(db, actor, scope, {
      pipelineId: options.pipelineId,
      stalledDays: options.stalledDays,
    });
    return { data, members };
  });
}
