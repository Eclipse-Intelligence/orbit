import { z } from "zod";
import { listActivities } from "@/lib/crm/activities";
import { listMembers } from "@/lib/crm/companies";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import type { LastActivity, StageTotal } from "@/lib/crm/board-format";
import { opportunityFilterSql, readOpportunityInDb, updateOpportunity } from "@/lib/crm/opportunities";
import { assertScope } from "@/lib/crm/scopes";
import { directTaskSql } from "@/lib/crm/task-access";
import { stageHistory, type StageStay } from "@/lib/crm/pipeline-history";
import { listTasks, mineFilter } from "@/lib/crm/tasks";
import type { Activity, Actor, ActivityType, Opportunity, OpportunityListQuery, OpportunityWrite, PipelineStage, Task, UserActor } from "@/lib/crm/types";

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

export type BoardCard = { opportunity: Opportunity; stages: PipelineStage[]; boardName: string | null };

export async function loadBoardCard(actor: Actor, id: string): Promise<BoardCard | null> {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) return null;
  return withActor(actor, async (db) => {
    const opportunity = await readOpportunityInDb(db, id);
    if (!opportunity || opportunity.workspaceId !== actor.workspaceId) return null;
    if (!opportunity.pipelineId) return { opportunity, stages: [], boardName: opportunity.pipelineName };
    const stages = await db.query<{ id: string; pipeline_id: string; name: string; position: number; probability: number; is_won: boolean; is_lost: boolean }>(
      `select s.id, s.pipeline_id, s.name, s.position, s.probability, s.is_won, s.is_lost
       from crm.pipeline_stages s
       join crm.pipelines p on p.id = s.pipeline_id
       where s.pipeline_id = $1 and s.workspace_id = $2 and p.archived_at is null
       order by s.position asc`,
      [opportunity.pipelineId, actor.workspaceId],
    );
    return {
      opportunity,
      boardName: opportunity.pipelineName,
      stages: stages.rows.map((row) => ({
        id: row.id,
        pipelineId: row.pipeline_id,
        name: row.name,
        position: row.position,
        probability: row.probability,
        isWon: row.is_won,
        isLost: row.is_lost,
      })),
    };
  });
}

export async function boardChangeMarker(actor: Actor, pipelineId: string) {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(pipelineId)) throw notFound("board");
  return withActor(actor, async (db) => {
    const result = await db.query<{ marker: string | null }>(
      `with board as (
         select p.id, p.is_default, p.updated_at from crm.pipelines p
         where p.id = $2 and p.workspace_id = $1
       ),
       cards as (
         select o.updated_at, o.company_id from crm.opportunities o, board b
         where o.workspace_id = $1 and (o.pipeline_id = b.id or (o.pipeline_id is null and b.is_default))
       )
       select concat_ws('|',
         (select b.updated_at::text from board b),
         (select count(*)::text from cards),
         (select max(c.updated_at)::text from cards c),
         (select max(co.updated_at)::text from crm.companies co where co.id in (select c.company_id from cards c)),
         (select count(*)::text || ':' || coalesce(max(s.updated_at)::text, '') from crm.pipeline_stages s where s.pipeline_id = $2 and s.workspace_id = $1)
       ) as marker
       where exists (select 1 from board)`,
      [actor.workspaceId, pipelineId],
    );
    const marker = result.rows[0]?.marker;
    if (!marker) throw notFound("board");
    return marker;
  });
}

export type CardContext = {
  card: BoardCard | null;
  activities: Activity[];
  tasks: Task[];
  stays: StageStay[];
  members: { id: string; name: string }[];
};

export const EMPTY_CARD_CONTEXT: CardContext = { card: null, activities: [], tasks: [], stays: [], members: [] };

export const CARD_TASK_LIMIT = 20;

export async function boardCardContext(actor: UserActor, opportunityId: string): Promise<CardContext> {
  const card = await loadBoardCard(actor, opportunityId);
  if (!card) return EMPTY_CARD_CONTEXT;
  const companyId = card.opportunity.companyId;
  const [activities, tasks, history, members] = await Promise.all([
    listActivities(actor, { companyId, limit: 5 }),
    listTasks(actor, { companyId, mine: true, limit: CARD_TASK_LIMIT }),
    stageHistory(actor, opportunityId),
    listMembers(actor),
  ]);
  return {
    card,
    activities: activities.data,
    tasks: tasks.data,
    stays: history.stays,
    members: members.map((member) => ({ id: member.id, name: member.name })),
  };
}

const cardPatchSchema = z
  .object({
    companyId: z.uuid().optional(),
    primaryContactId: z.uuid().nullable().optional(),
    stageId: z.uuid().optional(),
    name: z.string().max(10_000).optional(),
    value: z.union([z.string().max(40), z.number()]).nullable().optional(),
    currency: z.string().max(10).optional(),
    expectedCloseDate: z.string().max(40).nullable().optional(),
    ownerId: z.uuid().nullable().optional(),
    description: z.string().max(20_000).nullable().optional(),
  })
  .strip();

export type CardPatch = z.infer<typeof cardPatchSchema>;

export function cardPatch(input: unknown): OpportunityWrite {
  const parsed = cardPatchSchema.safeParse(input);
  if (!parsed.success) throw new CrmError("invalid_input", "Couldn't save. Try again.", 400);
  const write: OpportunityWrite = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) Object.assign(write, { [key]: value });
  }
  if (Object.keys(write).length === 0) throw new CrmError("invalid_input", "Couldn't save. Try again.", 400);
  return write;
}

export async function saveBoardCard(actor: UserActor, id: string, input: unknown): Promise<Opportunity> {
  const write = cardPatch(input);
  const card = await loadBoardCard(actor, id);
  if (!card) throw notFound("opportunity");
  if (write.stageId && !card.stages.some((stage) => stage.id === write.stageId)) throw notFound("stage");
  const result = await updateOpportunity(actor, id, write, { provenance: { operation: "update_opportunity", source: "web" } });
  return result.body.opportunity;
}
