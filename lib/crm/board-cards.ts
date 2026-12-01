import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import type { LastActivity, StageTotal } from "@/lib/crm/board-format";
import { opportunityFilterSql } from "@/lib/crm/opportunities";
import { assertScope } from "@/lib/crm/scopes";
import { directTaskSql } from "@/lib/crm/task-access";
import { mineFilter } from "@/lib/crm/tasks";
import type { Actor, ActivityType, OpportunityListQuery, UserActor } from "@/lib/crm/types";

function companyIdList(ids: (string | null | undefined)[]) {
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && isUuid(id)))];
}

export async function opportunityStageTotals(
  actor: Actor,
  query: OpportunityListQuery,
): Promise<StageTotal[]> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const { values, whereSql } = opportunityFilterSql(actor, { ...query, limit: undefined, offset: undefined });
    const result = await db.query<{ stage_id: string | null; currency: string; count: number; amount: string | null }>(
      `select o.stage_id, o.currency, count(*)::int as count, sum(o.value)::text as amount
       from crm.opportunities o
       join crm.companies co on co.id = o.company_id
       left join crm.pipeline_stages s on s.id = o.stage_id
       where ${whereSql}
       group by o.stage_id, o.currency
       order by o.stage_id, o.currency`,
      values,
    );
    const byStage = new Map<string | null, StageTotal>();
    for (const row of result.rows) {
      const total = byStage.get(row.stage_id) ?? { stageId: row.stage_id, count: 0, amounts: [] };
      total.count += row.count;
      const amount = row.amount === null ? 0 : Number(row.amount);
      if (Number.isFinite(amount) && amount > 0) total.amounts.push({ currency: row.currency, amount });
      byStage.set(row.stage_id, total);
    }
    for (const total of byStage.values()) total.amounts.sort((a, b) => b.amount - a.amount);
    return [...byStage.values()];
  });
}

export async function myOpenTaskCounts(actor: UserActor, companyIds: (string | null | undefined)[]) {
  assertScope(actor.scopes, "crm:read");
  const ids = companyIdList(companyIds);
  if (ids.length === 0) return {};
  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId, ids];
    const mine = mineFilter(actor, values);
    if (!mine) return {};
    const result = await db.query<{ company_id: string; open: number }>(
      `select t.company_id, count(*)::int as open
       from crm.tasks t
       where t.workspace_id = $1 and t.company_id = any($2::uuid[])
         and t.archived_at is null and t.completed_at is null
         and ${directTaskSql("t")} and ${mine}
       group by t.company_id`,
      values,
    );
    const counts: Record<string, number> = {};
    for (const row of result.rows) counts[row.company_id] = row.open;
    return counts;
  });
}

export async function lastCompanyActivities(actor: Actor, companyIds: (string | null | undefined)[], now = new Date()) {
  assertScope(actor.scopes, "crm:read");
  const ids = companyIdList(companyIds);
  if (ids.length === 0) return {};
  return withActor(actor, async (db) => {
    const result = await db.query<{ company_id: string; type: ActivityType; occurred_at: Date | string }>(
      `select distinct on (a.company_id) a.company_id, a.type, a.occurred_at
       from crm.activities a
       where a.workspace_id = $1 and a.company_id = any($2::uuid[])
         and a.archived_at is null and a.occurred_at <= $3::timestamptz
       order by a.company_id, a.occurred_at desc, a.id desc`,
      [actor.workspaceId, ids, now.toISOString()],
    );
    const latest: Record<string, LastActivity> = {};
    for (const row of result.rows) {
      latest[row.company_id] = { type: row.type, occurredAt: new Date(row.occurred_at).toISOString() };
    }
    return latest;
  });
}
