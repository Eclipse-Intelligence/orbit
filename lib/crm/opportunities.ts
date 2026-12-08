import type { Db } from "@/lib/db/pool";
import { aiFilterSql, aiSortSql } from "@/lib/ai-fields/query";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { requireCompany } from "@/lib/crm/links";
import {
  actorIds,
  assertOwner,
  assignColumns,
  changedFields,
  constraintError,
  iso,
  isUuid,
  lockNamespace,
  pageWindow,
  recordAudit,
  replayOrRun,
  requestHash,
  type MutationOptions,
  type MutationOutcome,
} from "@/lib/crm/mutate";
import { cleanText, likePattern } from "@/lib/crm/normalize";
import { todayValue } from "@/lib/date-input";
import { OPPORTUNITY_CLOSING_DAYS } from "@/lib/crm/board-format";
import { assertScope } from "@/lib/crm/scopes";
import { defaultOpportunityOrder } from "@/lib/sorting";
import type {
  Actor,
  BoardKind,
  Opportunity,
  OpportunityListQuery,
  OpportunitySort,
  OpportunityStatus,
  OpportunityWrite,
  AccountHealth,
  PipelineStage,
  Provenance,
} from "@/lib/crm/types";

export const OPPORTUNITY_DESCRIPTION_MAX = 10000;

const OPPORTUNITY_SQL = `
  select
    o.id,
    o.workspace_id,
    o.company_id,
    co.name as company_name,
    co.health as company_health,
    co.tags as company_tags,
    o.primary_contact_id,
    coalesce(
      nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), ''),
      ct.email,
      ct.phone
    ) as primary_contact_name,
    o.pipeline_id,
    pl.name as pipeline_name,
    pl.kind as pipeline_kind,
    o.stage_id,
    s.name as stage_name,
    o.name,
    o.description,
    o.value::text as value,
    o.currency,
    o.probability,
    o.expected_close_date::text as expected_close_date,
    o.owner_id,
    p.full_name as owner_name,
    o.status,
    o.source,
    o.created_by_user_id,
    o.created_by_agent_id,
    o.archived_at,
    o.created_at,
    o.updated_at
  from crm.opportunities o
  join crm.companies co on co.id = o.company_id
  left join crm.contacts ct on ct.id = o.primary_contact_id
  left join crm.pipeline_stages s on s.id = o.stage_id
  left join crm.pipelines pl on pl.id = o.pipeline_id
  left join crm.profiles p on p.id = o.owner_id
`;

type OpportunityRow = {
  id: string;
  workspace_id: string;
  company_id: string;
  company_name: string | null;
  company_health: AccountHealth | null;
  company_tags: string[] | null;
  primary_contact_id: string | null;
  primary_contact_name: string | null;
  pipeline_id: string | null;
  pipeline_name: string | null;
  pipeline_kind: BoardKind | null;
  stage_id: string | null;
  stage_name: string | null;
  name: string;
  description: string | null;
  value: string | null;
  currency: string;
  probability: number | null;
  expected_close_date: string | null;
  owner_id: string | null;
  owner_name: string | null;
  status: OpportunityStatus;
  source: string | null;
  created_by_user_id: string | null;
  created_by_agent_id: string | null;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type StageRow = {
  id: string;
  pipeline_id: string;
  name: string;
  position: number;
  probability: number;
  is_won: boolean;
  is_lost: boolean;
  kind: BoardKind;
};

type PreparedOpportunity = {
  companyId?: string;
  pipelineId?: string | null;
  primaryContactId?: string | null;
  stageId?: string | null;
  name?: string;
  description?: string | null;
  value?: string | null;
  currency?: string;
  probability?: number | null;
  expectedCloseDate?: string | null;
  ownerId?: string | null;
  status?: OpportunityStatus;
  source?: string | null;
};

function mapStage(row: StageRow): PipelineStage {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    name: row.name,
    position: row.position,
    probability: row.probability,
    isWon: row.is_won,
    isLost: row.is_lost,
  };
}

function mapOpportunity(row: OpportunityRow): Opportunity {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    companyId: row.company_id,
    companyName: row.company_name,
    companyHealth: row.company_health,
    companyTags: row.company_tags ?? [],
    primaryContactId: row.primary_contact_id,
    primaryContactName: row.primary_contact_name,
    pipelineId: row.pipeline_id,
    pipelineName: row.pipeline_name,
    pipelineKind: row.pipeline_kind,
    stageId: row.stage_id,
    stageName: row.stage_name,
    name: row.name,
    description: row.description,
    value: row.value,
    currency: row.currency,
    probability: row.probability,
    expectedCloseDate: row.expected_close_date,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    status: row.status,
    source: row.source,
    createdByUserId: row.created_by_user_id,
    createdByAgentId: row.created_by_agent_id,
    archivedAt: iso(row.archived_at),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function money(value: string | number | null | undefined, field = "value") {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const text = typeof value === "number" ? value.toFixed(2) : value.trim();
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) {
    throw new CrmError("invalid_input", "Enter an amount with up to two decimal places.", 400, {
      field,
    });
  }
  const [whole, fraction = ""] = text.split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}

function prepareOpportunity(
  input: OpportunityWrite,
  mode: "create" | "patch",
): PreparedOpportunity {
  const next: PreparedOpportunity = {};
  if (input.companyId !== undefined) {
    if (!input.companyId) {
      throw new CrmError("invalid_input", "Choose a company.", 400, { field: "companyId" });
    }
    next.companyId = input.companyId;
  } else if (mode === "create") {
    throw new CrmError("invalid_input", "Choose a company.", 400, { field: "companyId" });
  }
  if (input.name !== undefined && (mode === "patch" || input.name)) {
    const name = cleanText(input.name, 200, "name");
    if (!name) throw new CrmError("invalid_input", "Enter an opportunity name.", 400, { field: "name" });
    next.name = name;
  }
  if (input.description !== undefined) next.description = cleanText(input.description, OPPORTUNITY_DESCRIPTION_MAX, "description");
  if (input.pipelineId !== undefined) next.pipelineId = input.pipelineId || null;
  if (input.primaryContactId !== undefined) next.primaryContactId = input.primaryContactId || null;
  if (input.stageId !== undefined) {
    if (!input.stageId) {
      throw new CrmError("invalid_input", "Choose a stage.", 400, { field: "stageId" });
    }
    next.stageId = input.stageId;
  }
  if (input.value !== undefined) next.value = money(input.value);
  if (input.currency !== undefined) {
    if (!input.currency || !/^[A-Za-z]{3}$/.test(input.currency.trim())) {
      throw new CrmError("invalid_input", "Enter a three-letter currency code.", 400, {
        field: "currency",
      });
    }
    next.currency = input.currency.trim().toUpperCase();
  }
  if (input.probability !== undefined) {
    if (input.probability === null) next.probability = null;
    else if (!Number.isInteger(input.probability) || input.probability < 0 || input.probability > 100) {
      throw new CrmError("invalid_input", "Enter a probability from 0 to 100.", 400, {
        field: "probability",
      });
    } else next.probability = input.probability;
  }
  if (input.expectedCloseDate !== undefined) {
    if (input.expectedCloseDate === null || input.expectedCloseDate.trim() === "") {
      next.expectedCloseDate = null;
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(input.expectedCloseDate.trim())) {
      throw new CrmError("invalid_input", "Enter a close date, such as 2026-11-03.", 400, {
        field: "expectedCloseDate",
      });
    } else next.expectedCloseDate = input.expectedCloseDate.trim();
  }
  if (input.ownerId !== undefined) next.ownerId = input.ownerId || null;
  if (input.status !== undefined) next.status = input.status;
  if (input.source !== undefined) next.source = cleanText(input.source, 120, "source");
  return next;
}

async function readOpportunity(db: Db, id: string) {
  const result = await db.query<OpportunityRow>(`${OPPORTUNITY_SQL} where o.id = $1`, [id]);
  return result.rows[0] ?? null;
}

async function loadStages(db: Db, workspaceId: string, pipelineId: string | null = null) {
  if (pipelineId && !isUuid(pipelineId)) throw notFound("board");
  const result = await db.query<StageRow>(
    `select s.id, s.pipeline_id, s.name, s.position, s.probability, s.is_won, s.is_lost, p.kind
     from crm.pipeline_stages s
     join crm.pipelines p on p.id = s.pipeline_id
     where s.workspace_id = $1 and p.archived_at is null
       and (case when $2::uuid is null then p.is_default else p.id = $2::uuid end)
     order by s.position asc`,
    [workspaceId, pipelineId],
  );
  if (result.rows.length === 0) {
    if (pipelineId) throw notFound("board");
    throw new CrmError("invalid_input", "This workspace has no pipeline.", 400);
  }
  return result.rows;
}

async function stagePipeline(db: Db, workspaceId: string, stageId: string) {
  if (!isUuid(stageId)) throw notFound("stage");
  const result = await db.query<{ pipeline_id: string }>(
    "select pipeline_id from crm.pipeline_stages where id = $1 and workspace_id = $2",
    [stageId, workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw notFound("stage");
  return row.pipeline_id;
}

async function assertBoardFree(db: Db, pipelineId: string, companyId: string, exceptId: string | null) {
  const existing = await db.query<{ board: string; company: string }>(
    `select p.name as board, co.name as company
     from crm.opportunities o
     join crm.pipelines p on p.id = o.pipeline_id
     join crm.companies co on co.id = o.company_id
     where o.pipeline_id = $1 and o.company_id = $2 and o.archived_at is null and p.kind = 'board'
       and ($3::uuid is null or o.id <> $3::uuid)
     limit 1`,
    [pipelineId, companyId, exceptId],
  );
  const row = existing.rows[0];
  if (row) throw new CrmError("conflict", `${row.company} is already on ${row.board}.`, 409, { field: "companyId" });
}

async function afterWon(db: Db, actor: Actor, opportunity: Opportunity, provenance: Provenance | undefined) {
  const company = await db.query<{ lifecycle: string }>(
    "select lifecycle from crm.companies where id = $1 and workspace_id = $2",
    [opportunity.companyId, actor.workspaceId],
  );
  const lifecycle = company.rows[0]?.lifecycle;
  if (lifecycle && lifecycle !== "customer") {
    await db.query("update crm.companies set lifecycle = 'customer' where id = $1", [opportunity.companyId]);
    await recordAudit(db, actor, "company.updated", "company", opportunity.companyId, provenance, {
      fields: ["lifecycle"],
      before: { lifecycle },
      after: { lifecycle: "customer" },
    });
  }
  const boards = await db.query<{ id: string }>(
    `select p.id
     from crm.pipelines p
     where p.workspace_id = $1 and p.kind = 'board' and p.add_on_won and p.archived_at is null
       and exists (select 1 from crm.pipeline_stages s where s.pipeline_id = p.id)
       and not exists (
         select 1 from crm.opportunities o
         where o.pipeline_id = p.id and o.company_id = $2 and o.archived_at is null
       )
     order by p.position asc, p.created_at asc`,
    [actor.workspaceId, opportunity.companyId],
  );
  const contact = opportunity.primaryContactId
    ? await db.query("select 1 from crm.contacts where id = $1 and company_id = $2 and archived_at is null", [
        opportunity.primaryContactId,
        opportunity.companyId,
      ])
    : null;
  const primaryContactId = contact?.rowCount ? opportunity.primaryContactId : null;
  for (const board of boards.rows) {
    await insertOpportunity(
      db,
      actor,
      { companyId: opportunity.companyId, pipelineId: board.id, primaryContactId, ownerId: opportunity.ownerId },
      { ...provenance, operation: "add_won_to_board" },
    );
  }
}

function statusFor(stage: StageRow): OpportunityStatus {
  if (stage.is_won) return "won";
  if (stage.is_lost) return "lost";
  return "open";
}

async function assertContactCompany(
  db: Db,
  workspaceId: string,
  contactId: string | null | undefined,
  companyId: string,
) {
  if (!contactId) return;
  const result = await db.query<{ company_id: string | null; name: string | null; company_name: string | null }>(
    `select ct.company_id, nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), '') as name,
       (select co.name from crm.companies co where co.id = $3) as company_name
     from crm.contacts ct
     where ct.id = $1 and ct.workspace_id = $2 and ct.archived_at is null`,
    [contactId, workspaceId, companyId],
  );
  const row = result.rows[0];
  if (!row) throw notFound("contact");
  if (row.company_id !== companyId) {
    throw new CrmError(
      "invalid_input",
      `${row.name ?? "That contact"} isn't at ${row.company_name ?? "this company"}.`,
      400,
      { field: "primaryContactId" },
    );
  }
}

function pickStage(stages: StageRow[], status: OpportunityStatus | undefined, stageId?: string | null) {
  if (stageId) {
    const stage = stages.find((item) => item.id === stageId);
    if (!stage) throw notFound("stage");
    if (status && statusFor(stage) !== status) {
      throw new CrmError("invalid_input", "Status doesn't match that stage.", 400, {
        field: "status",
      });
    }
    return stage;
  }
  if (status === "won") {
    const stage = stages.find((item) => item.is_won);
    if (!stage) throw new CrmError("invalid_input", "This pipeline has no won stage.", 400);
    return stage;
  }
  if (status === "lost") {
    const stage = stages.find((item) => item.is_lost);
    if (!stage) throw new CrmError("invalid_input", "This pipeline has no lost stage.", 400);
    return stage;
  }
  return stages.find((item) => !item.is_won && !item.is_lost) ?? stages[0];
}

async function insertOpportunity(
  db: Db,
  actor: Actor,
  write: PreparedOpportunity,
  provenance: Provenance | undefined,
  fallbackName?: string,
) {
  if (!write.companyId) {
    throw new CrmError("invalid_input", "Choose a company.", 400, { field: "companyId" });
  }
  const company = await requireCompany(db, actor.workspaceId, write.companyId);
  await assertOwner(db, actor.workspaceId, write.ownerId);
  await assertContactCompany(db, actor.workspaceId, write.primaryContactId, write.companyId);
  const pipelineId = write.pipelineId ?? (write.stageId ? await stagePipeline(db, actor.workspaceId, write.stageId) : null);
  const stages = await loadStages(db, actor.workspaceId, pipelineId);
  const stage = pickStage(stages, write.status, write.stageId);
  const board = stage.kind === "board";
  const name = write.name ?? cleanText(fallbackName, 200, "name") ?? (board ? company.name : null);
  if (!name) throw new CrmError("invalid_input", "Enter an opportunity name.", 400, { field: "name" });
  if (board) await assertBoardFree(db, stage.pipeline_id, write.companyId, null);
  const status = write.status ?? statusFor(stage);
  const actorRef = actorIds(actor);
  try {
    const inserted = await db.query<{ id: string }>(
      `insert into crm.opportunities (
        workspace_id, company_id, primary_contact_id, pipeline_id, stage_id, name,
        value, currency, probability, expected_close_date, owner_id, status, source,
        created_by_user_id, created_by_agent_id, description
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
      ) returning id`,
      [
        actor.workspaceId,
        write.companyId,
        write.primaryContactId ?? null,
        stage.pipeline_id,
        stage.id,
        name,
        write.value ?? null,
        write.currency ?? "GBP",
        write.probability === undefined ? stage.probability : write.probability,
        write.expectedCloseDate ?? null,
        write.ownerId ?? null,
        status,
        write.source ?? null,
        actorRef.userId,
        actorRef.agentId,
        write.description ?? null,
      ],
    );
    const saved = await readOpportunity(db, inserted.rows[0].id);
    if (!saved) throw new CrmError("internal_error", "Couldn't save. Try again.", 500);
    const opportunity = mapOpportunity(saved);
    await recordAudit(
      db,
      actor,
      "opportunity.created",
      "opportunity",
      opportunity.id,
      provenance,
      { after: opportunity },
    );
    if (opportunity.status === "won" && stage.kind === "sales") await afterWon(db, actor, opportunity, provenance);
    return opportunity;
  } catch (error) {
    constraintError(error, "duplicate_opportunity", "A matching opportunity already exists.");
  }
}

async function applyOpportunity(
  db: Db,
  actor: Actor,
  current: OpportunityRow,
  write: PreparedOpportunity,
  provenance: Provenance | undefined,
  options: { wonEffects?: boolean } = {},
) {
  const companyId = write.companyId ?? current.company_id;
  await requireCompany(db, actor.workspaceId, companyId);
  await assertOwner(db, actor.workspaceId, write.ownerId);
  const contactId =
    write.primaryContactId === undefined ? current.primary_contact_id : write.primaryContactId;
  if (companyId !== current.company_id || contactId !== current.primary_contact_id) {
    await assertContactCompany(db, actor.workspaceId, contactId, companyId);
  }
  if (companyId !== current.company_id && current.pipeline_kind === "board" && current.pipeline_id && !current.archived_at) {
    await assertBoardFree(db, current.pipeline_id, companyId, current.id);
  }

  let stage: StageRow | null = null;
  if (write.stageId || write.status === "won" || write.status === "lost" || (write.status === "open" && current.status !== "open")) {
    const stages = await loadStages(db, actor.workspaceId, current.pipeline_id);
    stage = pickStage(stages, write.status, write.stageId);
  }
  const nextStatus = stage ? (write.status ?? statusFor(stage)) : (write.status ?? current.status);
  const stageMoved = Boolean(stage && stage.id !== current.stage_id);
  const statusMoved = nextStatus !== current.status;

  const change = assignColumns([
    [write.companyId !== undefined, "company_id", "companyId", companyId],
    [write.primaryContactId !== undefined, "primary_contact_id", "primaryContactId", contactId],
    [stageMoved, "pipeline_id", "pipelineId", stage?.pipeline_id ?? null],
    [stageMoved, "stage_id", "stageId", stage?.id ?? null],
    [stageMoved || statusMoved, "status", "status", nextStatus],
    [stageMoved && write.probability === undefined, "probability", "probability", stage?.probability ?? null],
    [write.name !== undefined, "name", "name", write.name ?? null],
    [write.description !== undefined, "description", "description", write.description ?? null],
    [write.value !== undefined, "value", "value", write.value ?? null],
    [write.currency !== undefined, "currency", "currency", write.currency ?? null],
    [write.probability !== undefined, "probability", "probability", write.probability ?? null],
    [
      write.expectedCloseDate !== undefined,
      "expected_close_date",
      "expectedCloseDate",
      write.expectedCloseDate ?? null,
    ],
    [write.ownerId !== undefined, "owner_id", "ownerId", write.ownerId ?? null],
    [write.source !== undefined, "source", "source", write.source ?? null],
  ]);
  const before = mapOpportunity(current);
  if (change.sets.length === 0) return { opportunity: before, changed: false };
  change.values.push(current.id);
  try {
    await db.query(
      `update crm.opportunities set ${change.sets.join(", ")} where id = $${change.values.length}`,
      change.values,
    );
  } catch (error) {
    constraintError(error, "duplicate_opportunity", "A matching opportunity already exists.");
  }
  const saved = await readOpportunity(db, current.id);
  if (!saved) throw notFound("opportunity");
  const opportunity = mapOpportunity(saved);
  const diff = changedFields(
    before as unknown as Record<string, unknown>,
    opportunity as unknown as Record<string, unknown>,
    change.fields,
  );
  const stageChanged = before.stageId !== opportunity.stageId || before.status !== opportunity.status;
  if (stageChanged) {
    await recordAudit(
      db,
      actor,
      "opportunity.stage_changed",
      "opportunity",
      opportunity.id,
      provenance,
      {
        before: { stageId: before.stageId, stageName: before.stageName, status: before.status },
        after: {
          stageId: opportunity.stageId,
          stageName: opportunity.stageName,
          status: opportunity.status,
        },
      },
    );
  }
  const otherFields = diff.fields.filter(
    (field) => !["stageId", "pipelineId", "status", "probability"].includes(field),
  );
  if (!stageChanged || otherFields.length > 0) {
    await recordAudit(
      db,
      actor,
      "opportunity.updated",
      "opportunity",
      opportunity.id,
      provenance,
      stageChanged ? { ...diff, fields: otherFields } : diff,
    );
  }
  if (options.wonEffects !== false && statusMoved && opportunity.status === "won" && opportunity.pipelineKind !== "board") {
    await afterWon(db, actor, opportunity, provenance);
  }
  return { opportunity, changed: true };
}

export async function createOpportunityInDb(
  db: Db,
  actor: Actor,
  input: OpportunityWrite,
  provenance?: Provenance,
  fallbackName?: string,
) {
  const write = prepareOpportunity(
    fallbackName && input.name === undefined ? { ...input, name: fallbackName } : input,
    "create",
  );
  await lockNamespace(db, actor.workspaceId, "opportunities");
  return insertOpportunity(db, actor, write, provenance, fallbackName);
}

export async function listPipeline(actor: Actor, pipelineId: string | null = null) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const stages = await loadStages(db, actor.workspaceId, pipelineId);
    return {
      id: stages[0].pipeline_id,
      name: "Default",
      kind: stages[0].kind,
      stages: stages.map(mapStage),
    };
  });
}

export function opportunityFilterSql(actor: Actor, query: OpportunityListQuery, today = todayValue()) {
  const values: unknown[] = [actor.workspaceId];
  const where = ["o.workspace_id = $1"];
  if (!query.includeArchived) where.push("o.archived_at is null");
  if (query.companyId) {
    values.push(query.companyId);
    where.push(`o.company_id = $${values.length}`);
  }
  if (query.pipelineId) {
    values.push(query.pipelineId);
    const ref = `$${values.length}`;
    where.push(`(o.pipeline_id = ${ref}::uuid or (o.pipeline_id is null and exists (
      select 1 from crm.pipelines d where d.id = ${ref}::uuid and d.is_default
    )))`);
  }
  if (query.status) {
    values.push(query.status);
    where.push(`o.status = $${values.length}`);
  }
  if (query.mine) {
    if (actor.type === "user") {
      values.push(actor.userId);
      where.push(`o.owner_id = $${values.length}`);
    } else where.push("false");
  } else if (query.ownerId === "unassigned") where.push("o.owner_id is null");
  else if (query.ownerId) {
    values.push(query.ownerId);
    where.push(`o.owner_id = $${values.length}::uuid`);
  }
  if (query.tag) {
    values.push(query.tag);
    where.push(`co.tags @> array[$${values.length}::text]`);
  }
  if (query.closing) {
    values.push(today, OPPORTUNITY_CLOSING_DAYS);
    where.push(`(o.status = 'open' and o.expected_close_date is not null
      and o.expected_close_date <= $${values.length - 1}::date + $${values.length}::int)`);
  }
  if (query.needsDetails) {
    values.push(today);
    where.push(`(o.status = 'open'
      and (o.value is null or o.expected_close_date is null or o.expected_close_date < $${values.length}::date)
      and not exists (select 1 from crm.pipelines b where b.id = o.pipeline_id and b.kind = 'board'))`);
  }
  const text = query.query?.trim();
  if (text) {
    values.push(likePattern(text.slice(0, 200)));
    const ref = `$${values.length}`;
    where.push(`(
      o.name ilike ${ref} escape '\\'
      or coalesce(co.name, '') ilike ${ref} escape '\\'
      or coalesce(s.name, '') ilike ${ref} escape '\\'
    )`);
  }
  for (const filter of query.ai ?? []) where.push(aiFilterSql(filter, values, "opportunity"));
  return { values, whereSql: where.join(" and ") };
}

const SORT_SQL: Record<OpportunitySort, string> = {
  name: "lower(o.name)",
  stage: "s.position",
  company: "lower(co.name)",
  value: "o.value",
  close: "o.expected_close_date",
  owner: "lower(p.full_name)",
};

function orderSql(query: OpportunityListQuery, values: unknown[]) {
  const usual = query.order === "board" ? "s.position asc nulls last, o.created_at desc, o.id asc" : "o.updated_at desc, o.id asc";
  if (query.aiSort) return `${aiSortSql(query.aiSort, query.direction ?? "desc", values, "opportunity")}, ${usual}`;
  if (query.sort) return `${SORT_SQL[query.sort]} ${query.direction ?? defaultOpportunityOrder(query.sort)} nulls last, ${usual}`;
  return usual;
}

export async function listOpportunities(actor: Actor, query: OpportunityListQuery = {}) {
  assertScope(actor.scopes, "crm:read");
  const page = pageWindow(query.limit, query.offset);
  return withActor(actor, async (db) => {
    const { values, whereSql } = opportunityFilterSql(actor, query);
    const count = await db.query<{ total: number }>(
      `select count(*)::int as total
       from crm.opportunities o
       join crm.companies co on co.id = o.company_id
       left join crm.pipeline_stages s on s.id = o.stage_id
       where ${whereSql}`,
      values,
    );
    const listed = [...values];
    const order = orderSql(query, listed);
    listed.push(page.limit, page.offset);
    const rows = await db.query<OpportunityRow>(
      `${OPPORTUNITY_SQL}
       where ${whereSql}
       order by ${order}
       limit $${listed.length - 1} offset $${listed.length}`,
      listed,
    );
    return {
      data: rows.rows.map(mapOpportunity),
      total: count.rows[0]?.total ?? 0,
      limit: page.limit,
      offset: page.offset,
    };
  });
}

export async function getOpportunity(actor: Actor, id: string) {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) throw notFound("opportunity");
  return withActor(actor, async (db) => {
    const row = await readOpportunity(db, id);
    if (!row) throw notFound("opportunity");
    return mapOpportunity(row);
  });
}

export async function createOpportunity(
  actor: Actor,
  input: OpportunityWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ opportunity: Opportunity }>> {
  assertScope(actor.scopes, "opportunities:write");
  const provenance = options.provenance ?? { operation: "create_opportunity" };
  const hash = requestHash("create_opportunity", { input, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 201, async () => ({
      opportunity: await createOpportunityInDb(db, actor, input, provenance),
    })),
  );
}

export async function updateOpportunity(
  actor: Actor,
  id: string,
  input: OpportunityWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ opportunity: Opportunity }>> {
  assertScope(actor.scopes, "opportunities:write");
  if (!isUuid(id)) throw notFound("opportunity");
  const provenance = options.provenance ?? { operation: "update_opportunity" };
  const hash = requestHash("update_opportunity", { id, input, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      await lockNamespace(db, actor.workspaceId, "opportunities");
      const current = await readOpportunity(db, id);
      if (!current) throw notFound("opportunity");
      const write = prepareOpportunity(input, "patch");
      const updated = await applyOpportunity(db, actor, current, write, provenance);
      return { opportunity: updated.opportunity };
    }),
  );
}

export async function archiveOpportunity(
  actor: Actor,
  id: string,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ opportunity: Opportunity }>> {
  assertScope(actor.scopes, "opportunities:write");
  if (!isUuid(id)) throw notFound("opportunity");
  const provenance = options.provenance ?? { operation: "archive_opportunity" };
  const hash = requestHash("archive_opportunity", { id, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, () => archiveOpportunityInDb(db, actor, id, provenance)),
  );
}

export async function archiveOpportunityInDb(db: Db, actor: Actor, id: string, provenance: Provenance) {
  const current = await readOpportunity(db, id);
  if (!current) throw notFound("opportunity");
  if (current.archived_at) return { opportunity: mapOpportunity(current) };
  await db.query("update crm.opportunities set archived_at = now() where id = $1", [id]);
  const saved = await readOpportunity(db, id);
  if (!saved) throw notFound("opportunity");
  const opportunity = mapOpportunity(saved);
  await recordAudit(
    db,
    actor,
    "opportunity.archived",
    "opportunity",
    opportunity.id,
    provenance,
    { before: { archivedAt: null }, after: { archivedAt: opportunity.archivedAt } },
  );
  return { opportunity };
}

export async function unarchiveOpportunityInDb(db: Db, actor: Actor, id: string, provenance: Provenance) {
  await lockNamespace(db, actor.workspaceId, "opportunities");
  const current = await readOpportunity(db, id);
  if (!current) throw notFound("opportunity");
  if (!current.archived_at) return { opportunity: mapOpportunity(current) };
  if (current.pipeline_kind === "board" && current.pipeline_id) {
    await assertBoardFree(db, current.pipeline_id, current.company_id, current.id);
  }
  try {
    await db.query("update crm.opportunities set archived_at = null where id = $1", [id]);
  } catch (error) {
    constraintError(error, "duplicate_opportunity", "A matching opportunity already exists.");
  }
  const saved = await readOpportunity(db, id);
  if (!saved) throw notFound("opportunity");
  const opportunity = mapOpportunity(saved);
  await recordAudit(db, actor, "opportunity.updated", "opportunity", opportunity.id, provenance, {
    fields: ["archivedAt"],
    before: { archivedAt: iso(current.archived_at) },
    after: { archivedAt: null },
  });
  return { opportunity };
}

export async function readOpportunityInDb(db: Db, id: string) {
  const row = await readOpportunity(db, id);
  return row ? mapOpportunity(row) : null;
}

export async function updateOpportunityInDb(
  db: Db,
  actor: Actor,
  id: string,
  input: OpportunityWrite,
  provenance: Provenance,
  options: { wonEffects?: boolean } = {},
) {
  await lockNamespace(db, actor.workspaceId, "opportunities");
  const current = await readOpportunity(db, id);
  if (!current) throw notFound("opportunity");
  return applyOpportunity(db, actor, current, prepareOpportunity(input, "patch"), provenance, options);
}

export const STAGE_STATUS_CHANGE_LIMIT = 250;

export async function applyStageStatusesInDb(db: Db, actor: Actor, pipelineId: string, provenance: Provenance) {
  const pending = await db.query<{ id: string }>(
    `select o.id
     from crm.opportunities o
     join crm.pipeline_stages s on s.id = o.stage_id
     where s.pipeline_id = $1
       and o.status <> case when s.is_won then 'won' when s.is_lost then 'lost' else 'open' end
     order by o.created_at asc, o.id asc
     limit $2`,
    [pipelineId, STAGE_STATUS_CHANGE_LIMIT + 1],
  );
  if (pending.rows.length > STAGE_STATUS_CHANGE_LIMIT) {
    throw new CrmError(
      "invalid_input",
      `More than ${STAGE_STATUS_CHANGE_LIMIT} opportunities would change status. Move some to another stage first.`,
      400,
    );
  }
  if (pending.rows.length === 0) return 0;
  await lockNamespace(db, actor.workspaceId, "opportunities");
  let changed = 0;
  for (const row of pending.rows) {
    const current = await readOpportunity(db, row.id);
    if (!current?.stage_id) continue;
    const result = await applyOpportunity(
      db,
      actor,
      current,
      prepareOpportunity({ stageId: current.stage_id }, "patch"),
      provenance,
      { wonEffects: !current.archived_at },
    );
    if (result.changed) changed += 1;
  }
  return changed;
}

export async function moveToProposalStageInDb(
  db: Db,
  actor: Actor,
  input: { companyId: string; contactId: string | null; companyName: string; opportunityId: string | null; value: number; currency: string; ownerId: string | null },
  provenance?: Provenance,
) {
  const stage = (
    await db.query<{ id: string; pipeline_id: string; position: number }>(
      `select s.id, s.pipeline_id, s.position
       from crm.pipeline_stages s join crm.pipelines p on p.id = s.pipeline_id
       where p.workspace_id = $1 and p.kind = 'sales' and p.archived_at is null
         and not s.is_won and not s.is_lost and lower(s.name) like 'proposal%'
       order by p.created_at, s.position limit 1`,
      [actor.workspaceId],
    )
  ).rows[0];
  if (!stage) return { opportunityId: input.opportunityId, moved: false, created: false };
  if (input.opportunityId) {
    const current = await readOpportunity(db, input.opportunityId);
    if (!current || current.pipeline_id !== stage.pipeline_id || current.stage_id === stage.id) {
      return { opportunityId: input.opportunityId, moved: false, created: false };
    }
    const position = current.stage_id
      ? (await db.query<{ position: number }>("select position from crm.pipeline_stages where id = $1", [current.stage_id])).rows[0]?.position ?? 0
      : 0;
    if (position > stage.position) return { opportunityId: input.opportunityId, moved: false, created: false };
    await applyOpportunity(db, actor, current, prepareOpportunity({ stageId: stage.id }, "patch"), provenance);
    return { opportunityId: input.opportunityId, moved: true, created: false };
  }
  const open = await db.query<{ id: string }>(
    `select o.id from crm.opportunities o join crm.pipelines p on p.id = o.pipeline_id
     where o.workspace_id = $1 and o.company_id = $2 and o.status = 'open' and o.archived_at is null and p.kind = 'sales' limit 1`,
    [actor.workspaceId, input.companyId],
  );
  if (open.rows[0]) return { opportunityId: null, moved: false, created: false };
  await lockNamespace(db, actor.workspaceId, "opportunities");
  const created = await insertOpportunity(
    db,
    actor,
    prepareOpportunity(
      {
        companyId: input.companyId,
        primaryContactId: input.contactId,
        stageId: stage.id,
        name: input.companyName,
        value: input.value > 0 ? input.value : null,
        currency: input.currency,
        ownerId: input.ownerId,
      },
      "create",
    ),
    provenance,
  );
  return { opportunityId: created?.id ?? null, moved: false, created: Boolean(created) };
}
