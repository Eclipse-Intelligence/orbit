import type { Db } from "@/lib/db/pool";
import { query } from "@/lib/db/pool";
import { readCompanyInDb } from "@/lib/crm/companies";
import { readContactInDb } from "@/lib/crm/contacts";
import { withActor, withActorAfterAppStep } from "@/lib/crm/context";
import { CrmError, isPgError, pgFailure, tooMany } from "@/lib/crm/errors";
import { fillCompanyGaps, fillContactGaps, type GapFill } from "@/lib/crm/merge";
import { clickupUnlinkedLine, docsUnlinkedLine } from "@/lib/crm/move-lines";
import { isUuid, lockNamespace, recordAudit } from "@/lib/crm/mutate";
import { readOpportunityInDb } from "@/lib/crm/opportunities";
import { assertScope, type Scope } from "@/lib/crm/scopes";
import type { Actor, Provenance, UserActor } from "@/lib/crm/types";
import { workspaceActors, type WorkspaceRef } from "@/lib/crm/workspaces";

export const MOVE_LIMIT = 100;

export const MOVE_TOO_LONG = "Timed out. Move fewer records.";

const MOVE_TIMEOUT = "60s";

const MOVE_SCOPES: Scope[] = ["companies:write", "contacts:write", "opportunities:write", "activities:write", "tasks:write"];

type PlanDeal = { id: string; targetId: string; name: string; stage: string | null };

type PlanRecord = {
  id: string;
  name: string;
  targetId: string | null;
  merged: boolean;
  targetName: string | null;
  selected?: boolean;
  archived?: boolean;
  deals?: PlanDeal[];
  boardCards?: number;
  companyId?: string | null;
};

type PlanCompanyChoice = { id: string; name: string; others: number };

type PlanLeftBehind = { id: string; name: string; companyId: string | null; archived: boolean };

type PlanTaskChange = { id: string; before: Record<string, unknown>; after: Record<string, unknown> };

type Plan = {
  source: WorkspaceRef;
  target: WorkspaceRef;
  copy: boolean;
  companies: PlanRecord[];
  links: PlanRecord[];
  contacts: PlanRecord[];
  deals: number;
  dealsAvailable: number;
  dealStages: string[];
  boardCards: number;
  boards: string[];
  activities: number;
  tasks: number;
  documents: number;
  knowledge: number;
  pipelineId: string | null;
  pipelineName: string | null;
  pipelineKind: string | null;
  stageName: string | null;
  boardConflict: string | null;
  proposalConflict?: string | null;
  campaignConflict?: string | null;
  canMove: boolean;
  contactCompanies?: PlanCompanyChoice[];
  companyContacts?: number;
  leftBehind?: PlanLeftBehind[];
  notCopied?: string[];
  proposalContacts?: string[];
  dealsLosingContact?: number;
  clickupTasks?: number;
  taskMoves?: PlanTaskChange[];
  tasksLeft?: PlanTaskChange[];
};

export type MoveRequest = {
  companyIds?: unknown;
  contactIds?: unknown;
  workspaceId?: unknown;
  copy?: unknown;
  copyDeals?: unknown;
  includeCompany?: unknown;
  includeContacts?: unknown;
  pipelineId?: unknown;
  stageId?: unknown;
};

type MoveInput = {
  companyIds: string[];
  contactIds: string[];
  copy: boolean;
  copyDeals: boolean;
  includeCompany: boolean;
  includeContacts: boolean;
  pipelineId: string | null;
  stageId: string | null;
};

export type MovePipeline = { id: string; name: string; kind: string; isDefault: boolean; stages: { id: string; name: string }[] };

export type MovePreview = {
  source: WorkspaceRef;
  target: WorkspaceRef;
  copy: boolean;
  names: string[];
  contacts: number;
  deals: number;
  dealsAvailable: number;
  activities: number;
  tasks: number;
  files: number;
  companiesAlong: string[];
  merges: { name: string; into: string }[];
  links: { name: string; into: string; matched: boolean }[];
  boards: string[];
  aiFields: string[];
  dealStages: string[];
  pipelines: MovePipeline[];
  pipelineId: string | null;
  pipelineName: string | null;
  pipelineKind: string | null;
  stageName: string | null;
  boardConflict: string | null;
  proposalConflict: string | null;
  campaignConflict: string | null;
  canMove: boolean;
  contactCompanies: { name: string; others: number }[];
  companyContacts: number;
  leftBehind: string[];
  notCopied: string[];
  proposalContacts: string[];
  dealsLosingContact: number;
  clickupUnlinked: number;
};


export type MovedRecord = { id: string; name: string; targetId: string; merged: boolean };

export type MoveResult = {
  copy: boolean;
  source: WorkspaceRef;
  target: WorkspaceRef;
  companies: MovedRecord[];
  contacts: MovedRecord[];
  deals: number;
  activities: number;
  tasks: number;
  leftBehind: { id: string; name: string }[];
  clickupUnlinked: number;
  docsUnlinked: number;
  message: string;
};

function idList(value: unknown, label: string) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new CrmError("invalid_input", `${label} must be a list of ids.`, 400);
  const ids = [...new Set(value.map((item) => (typeof item === "string" ? item.trim() : "")))];
  if (ids.some((id) => !isUuid(id))) throw new CrmError("not_found", `Some of these ${label.toLowerCase()} weren't found.`, 404);
  return ids;
}

function optionalId(value: unknown, field: string) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !isUuid(value.trim())) throw new CrmError("invalid_input", "Choose a board and stage.", 400, { field });
  return value.trim();
}

function moveInput(request: MoveRequest): MoveInput {
  const companyIds = idList(request.companyIds, "Companies");
  const contactIds = idList(request.contactIds, "Contacts");
  if (companyIds.length + contactIds.length === 0) throw new CrmError("invalid_input", "Choose a company or contact.", 400);
  if (companyIds.length + contactIds.length > MOVE_LIMIT) throw new CrmError("invalid_input", tooMany(MOVE_LIMIT, "records at a time"), 400);
  return {
    companyIds,
    contactIds,
    copy: request.copy === true,
    copyDeals: request.copyDeals === true,
    includeCompany: request.includeCompany !== false,
    includeContacts: request.includeContacts !== false,
    pipelineId: optionalId(request.pipelineId, "pipelineId"),
    stageId: optionalId(request.stageId, "stageId"),
  };
}

function findWorkspace(actors: UserActor[], wanted: string) {
  const plain = wanted.trim().toLowerCase();
  const exact = actors.find((item) => item.workspaceId === wanted.trim() || item.workspaceName.trim().toLowerCase() === plain);
  if (exact) return exact;
  const partial = actors.filter((item) => item.workspaceName.toLowerCase().includes(plain));
  return partial.length === 1 ? partial[0] : null;
}

export async function moveTargetNamed(actor: Actor, value: string): Promise<WorkspaceRef | null> {
  if (actor.type !== "user" || !value.trim()) return null;
  const others = (await workspaceActors(actor)).filter((item) => item.workspaceId !== actor.workspaceId);
  const found = findWorkspace(others, value);
  return found ? { id: found.workspaceId, name: found.workspaceName } : null;
}

export async function moveTargets(actor: Actor): Promise<WorkspaceRef[]> {
  if (actor.type !== "user") return [];
  const actors = await workspaceActors(actor);
  if (actors.length < 2) return [];
  return actors.filter((item) => item.workspaceId !== actor.workspaceId).map((item) => ({ id: item.workspaceId, name: item.workspaceName }));
}

function canMoveOut(actor: UserActor) {
  return actor.role === "owner" || actor.role === "admin";
}

export function moveNeedsAdmin(workspaceName: string) {
  return `Only owners and admins can move records out of ${workspaceName}. Copy them instead.`;
}

async function moveActors(actor: Actor, workspace: unknown, options: { moving: boolean }) {
  if (actor.type !== "user") throw new CrmError("forbidden", "Only a person can move records between workspaces.", 403);
  const actors = await workspaceActors(actor);
  if (actors.length < 2) throw new CrmError("forbidden", "You're only in one workspace.", 403);
  const wanted = typeof workspace === "string" ? workspace.trim() : "";
  if (!wanted) throw new CrmError("invalid_input", "Choose a workspace.", 400, { field: "workspaceId" });
  const target = findWorkspace(actors, wanted);
  if (!target) {
    throw new CrmError(
      "forbidden",
      `No workspace called ${wanted.slice(0, 80)}. Yours: ${actors.map((item) => item.workspaceName).join(", ")}.`,
      403,
      { field: "workspaceId" },
    );
  }
  if (target.workspaceId === actor.workspaceId) throw new CrmError("invalid_input", "Choose another workspace.", 400, { field: "workspaceId" });
  for (const scope of MOVE_SCOPES) {
    assertScope(actor.scopes, scope);
    assertScope(target.scopes, scope);
  }
  const current = actors.find((item) => item.workspaceId === actor.workspaceId) ?? actor;
  if (options.moving && !canMoveOut(current)) throw new CrmError("forbidden", moveNeedsAdmin(actor.workspaceName), 403);
  return { source: actor, target };
}

export function moveFailure(error: unknown, targetName: string): never {
  if (error instanceof CrmError) throw error;
  if (isPgError(error)) {
    if (error.code === "57014" || error.code === "40P01") throw new CrmError("timeout", MOVE_TOO_LONG, 503);
    if (error.code === "23505") {
      console.error("Move clashed with an existing record", error.message);
      throw new CrmError("conflict", `${targetName} already has a matching record. Merge or archive it there first.`, 409);
    }
  }
  throw pgFailure(error, { P0002: "Record not found." }) ?? error;
}

async function runPlan(db: Db | null, source: UserActor, target: UserActor, input: MoveInput, dryRun: boolean) {
  const text = "select private.move_records_to_workspace($1, $2, $3, $4::jsonb, $5) as plan";
  const values = [source.userId, source.workspaceId, target.workspaceId, JSON.stringify(input), dryRun];
  try {
    const result = db ? await db.query<{ plan: Plan }>(text, values) : await query<{ plan: Plan }>(text, values);
    return result.rows[0].plan;
  } catch (error) {
    moveFailure(error, target.workspaceName);
  }
}

async function aiFieldsLeftBehind(source: UserActor, target: UserActor, companyIds: string[]) {
  if (companyIds.length === 0) return [];
  return withActor(source, async (db) => {
    const result = await db.query<{ label: string }>(
      `select distinct f.label from crm.ai_fields f
       where f.workspace_id = $1 and (
           exists (select 1 from crm.ai_field_answers a where a.field_id = f.id and a.company_id = any($2::uuid[]))
           or exists (select 1 from crm.ai_field_opportunity_answers a join crm.opportunities o on o.id = a.opportunity_id where a.field_id = f.id and o.company_id = any($2::uuid[]))
         )
         and not exists (select 1 from crm.ai_fields t where t.workspace_id = $3 and lower(btrim(t.label)) = lower(btrim(f.label)))
       order by f.label`,
      [source.workspaceId, companyIds, target.workspaceId],
    );
    return result.rows.map((row) => row.label);
  });
}

async function targetPipelines(target: UserActor): Promise<MovePipeline[]> {
  return withActor(target, async (db) => {
    const result = await db.query<{ id: string; name: string; kind: string; is_default: boolean; stages: { id: string; name: string }[] }>(
      `select p.id, p.name, p.kind, p.is_default,
         coalesce((select json_agg(json_build_object('id', s.id, 'name', s.name) order by s.position)
                   from crm.pipeline_stages s where s.pipeline_id = p.id), '[]'::json) as stages
       from crm.pipelines p
       where p.workspace_id = $1 and p.archived_at is null
       order by p.is_default desc, (p.kind = 'sales') desc, p.position, p.created_at`,
      [target.workspaceId],
    );
    return result.rows
      .filter((row) => row.stages.length > 0)
      .map((row) => ({ id: row.id, name: row.name, kind: row.kind, isDefault: row.is_default, stages: row.stages }));
  });
}

function selectedNames(plan: Plan) {
  return [...plan.companies.filter((item) => item.selected), ...plan.contacts.filter((item) => item.selected)].map((item) => item.name);
}

export async function previewMoveToWorkspace(actor: Actor, request: MoveRequest): Promise<MovePreview> {
  const { source, target } = await moveActors(actor, request.workspaceId, { moving: false });
  const input = moveInput(request);
  const plan = await runPlan(null, source, target, input, true);
  const companyIds = plan.companies.map((item) => item.id);
  const [aiFields, pipelines] = await Promise.all([aiFieldsLeftBehind(source, target, companyIds), targetPipelines(target)]);
  return {
    source: plan.source,
    target: plan.target,
    copy: plan.copy,
    names: selectedNames(plan),
    contacts: plan.contacts.filter((item) => !item.selected).length,
    deals: plan.deals,
    dealsAvailable: plan.dealsAvailable,
    activities: plan.activities,
    tasks: plan.tasks,
    files: plan.documents + plan.knowledge,
    companiesAlong: plan.companies.filter((item) => !item.selected).map((item) => item.name),
    merges: [...plan.companies, ...plan.contacts]
      .filter((item) => item.merged && !item.archived)
      .map((item) => ({ name: item.name, into: item.targetName ?? item.name })),
    links: plan.links.map((item) => ({ name: item.name, into: item.targetName ?? item.name, matched: item.merged })),
    boards: plan.copy ? [] : plan.boards,
    aiFields,
    dealStages: plan.dealStages,
    pipelines,
    pipelineId: plan.pipelineId,
    pipelineName: plan.pipelineName,
    pipelineKind: plan.pipelineKind,
    stageName: plan.stageName,
    boardConflict: plan.boardConflict,
    proposalConflict: plan.proposalConflict ?? null,
    campaignConflict: plan.campaignConflict ?? null,
    canMove: plan.canMove,
    contactCompanies: (plan.contactCompanies ?? []).map((item) => ({ name: item.name, others: item.others })),
    companyContacts: plan.companyContacts ?? 0,
    leftBehind: (plan.leftBehind ?? []).map((item) => item.name),
    notCopied: plan.notCopied ?? [],
    proposalContacts: plan.proposalContacts ?? [],
    dealsLosingContact: plan.dealsLosingContact ?? 0,
    clickupUnlinked: plan.copy ? 0 : (plan.clickupTasks ?? 0),
  };
}

function lockKeys(...workspaceIds: string[]) {
  return workspaceIds.flatMap((id) => [`${id}:companies`, `${id}:contacts`]).sort();
}

function counted(value: number, one: string, many: string) {
  return `${value} ${value === 1 ? one : many}`;
}

function alongPhrase(plan: Plan) {
  const along = plan.companies.filter((item) => !item.selected);
  if (along.length === 0) return "";
  const ids = new Set(along.map((item) => item.id));
  const others = plan.contacts.filter((item) => !item.selected && item.companyId && ids.has(item.companyId)).length;
  const one = along.length === 1;
  const what = one ? along[0].name : `${along.length} companies`;
  const people = others > 0 ? ` and ${one ? "its" : "their"} ${counted(others, "other contact", "other contacts")}` : "";
  return `, with ${what}${people},`;
}

function resultMessage(plan: Plan, docsUnlinked = 0) {
  const names = selectedNames(plan);
  const what = names.length === 1 ? names[0] : counted(names.length, "record", "records");
  const moved = `${plan.copy ? "Copied" : "Moved"} ${what}${alongPhrase(plan)} to ${plan.target.name}.`;
  const unlinked = plan.copy ? "" : clickupUnlinkedLine(plan.clickupTasks ?? 0);
  return [moved, unlinked, docsUnlinkedLine(docsUnlinked, plan.source.name)].filter(Boolean).join(" ");
}

type DocLinks = Map<string, string[]>;

async function docLinksIn(db: Db, workspaceId: string): Promise<DocLinks> {
  const result = await db.query<{ task_id: string; page_ids: string[] }>("select task_id, page_ids::text[] as page_ids from private.task_doc_links_in($1)", [workspaceId]);
  return new Map(result.rows.map((row) => [row.task_id, row.page_ids]));
}

export async function droppedDocLinks(db: Db, before: DocLinks, after: DocLinks, targetId: string) {
  const gone = [...before].filter(([taskId]) => !after.has(taskId));
  if (gone.length === 0) return [];
  const moved = await db.query<{ id: string }>("select id from private.tasks_now_in($1::uuid[], $2) as id", [gone.map(([taskId]) => taskId), targetId]);
  const ids = new Set(moved.rows.map((row) => row.id));
  return gone.filter(([taskId]) => ids.has(taskId)).map(([taskId, docIds]) => ({ taskId, docIds }));
}

async function auditDroppedDocs(db: Db, target: UserActor, plan: Plan, dropped: { taskId: string; docIds: string[] }[], provenance: Provenance) {
  for (const item of dropped) {
    await recordAudit(db, target, "task.updated", "task", item.taskId, provenance, {
      fields: ["docIds"],
      before: { docIds: item.docIds },
      after: { docIds: [] },
      movedFrom: plan.source,
    });
  }
  return dropped.length;
}

type CopiedFrom = { workspaceId: string; workspaceName: string; id: string };

function copiedFrom(plan: Plan, id: string): CopiedFrom {
  return { workspaceId: plan.source.id, workspaceName: plan.source.name, id };
}

async function auditCreated(db: Db, target: UserActor, entity: "company" | "contact", id: string, from: CopiedFrom, provenance: Provenance) {
  const created = entity === "company" ? await readCompanyInDb(db, id, target.workspaceId) : await readContactInDb(db, id, target.workspaceId);
  await recordAudit(db, target, `${entity}.created`, entity, id, provenance, { after: created, copiedFrom: from });
}

async function auditFilled(db: Db, target: UserActor, entity: "company" | "contact", id: string, fill: GapFill | undefined, from: CopiedFrom, provenance: Provenance) {
  if (!fill || (fill.filled.length === 0 && fill.tagsAdded.length === 0)) return;
  await recordAudit(db, target, `${entity}.updated`, entity, id, provenance, {
    fields: [...fill.filled, ...(fill.tagsAdded.length > 0 ? ["tags"] : [])],
    before: fill.before,
    after: fill.after,
    copiedFrom: from,
  });
}

async function auditLinks(db: Db, source: UserActor, target: UserActor, plan: Plan, fills: Map<string, GapFill>, provenance: Provenance) {
  for (const link of plan.links) {
    if (!link.targetId) continue;
    const from = copiedFrom(plan, link.id);
    if (link.merged) {
      await auditFilled(db, target, "company", link.targetId, fills.get(link.id), from, provenance);
      continue;
    }
    await auditCreated(db, target, "company", link.targetId, from, provenance);
    await recordAudit(db, source, "company.copied", "company", link.id, provenance, {
      name: link.name,
      toWorkspace: plan.target,
      targetId: link.targetId,
      merged: false,
    });
  }
}

function dealDetails(record: PlanRecord) {
  return record.deals ?? [];
}

const TASK_MOVE_FIELDS = ["ownerId", "dueAt", "dueHasTime", "scheduledBy", "remindMinutes", "companyId", "opportunityId", "clickupTaskId", "clickupListId", "clickupUrl"];

async function auditTaskChanges(db: Db, actor: UserActor, changes: PlanTaskChange[], provenance: Provenance, context: Record<string, unknown>) {
  for (const change of changes) {
    const fields = TASK_MOVE_FIELDS.filter((field) => field in change.after).filter((field) => JSON.stringify(change.before[field] ?? null) !== JSON.stringify(change.after[field] ?? null));
    if (fields.length === 0) continue;
    await recordAudit(db, actor, "task.updated", "task", change.id, provenance, {
      fields,
      before: Object.fromEntries(fields.map((field) => [field, change.before[field] ?? null])),
      after: Object.fromEntries(fields.map((field) => [field, change.after[field] ?? null])),
      ...context,
    });
  }
}

async function auditMove(db: Db, source: UserActor, target: UserActor, plan: Plan, fills: Map<string, GapFill>, provenance: Provenance) {
  for (const [entity, records] of [
    ["company", plan.companies],
    ["contact", plan.contacts],
  ] as const) {
    for (const record of records) {
      if (!record.targetId) continue;
      const fill = fills.get(record.id);
      const deals = entity === "company" ? { deals: dealDetails(record), boardCardsRemoved: record.boardCards ?? 0 } : {};
      await recordAudit(db, source, `${entity}.moved_out`, entity, record.id, provenance, {
        name: record.name,
        toWorkspace: plan.target,
        targetId: record.targetId,
        mergedInto: record.merged ? record.targetId : null,
        ...deals,
      });
      await recordAudit(db, target, `${entity}.moved_in`, entity, record.targetId, provenance, {
        name: record.merged ? (record.targetName ?? record.name) : record.name,
        fromWorkspace: plan.source,
        fromId: record.id,
        merged: record.merged,
        ...deals,
        ...(fill ? { filled: fill.filled, tagsAdded: fill.tagsAdded, before: fill.before, after: fill.after } : {}),
      });
    }
  }
  await auditLinks(db, source, target, plan, fills, provenance);
  await auditTaskChanges(db, target, plan.taskMoves ?? [], provenance, { movedFrom: plan.source });
  await auditTaskChanges(db, source, plan.tasksLeft ?? [], provenance, { companyMovedTo: plan.target });
  for (const contact of plan.leftBehind ?? []) {
    await recordAudit(db, source, "contact.updated", "contact", contact.id, provenance, {
      fields: ["companyId"],
      before: { companyId: contact.companyId },
      after: { companyId: null },
      companyMovedTo: plan.target,
    });
  }
}

async function auditCopy(db: Db, source: UserActor, target: UserActor, plan: Plan, fills: Map<string, GapFill>, provenance: Provenance) {
  for (const [entity, records] of [
    ["company", plan.companies],
    ["contact", plan.contacts],
  ] as const) {
    for (const record of records) {
      if (!record.targetId) continue;
      const from = copiedFrom(plan, record.id);
      if (record.merged) await auditFilled(db, target, entity, record.targetId, fills.get(record.id), from, provenance);
      else await auditCreated(db, target, entity, record.targetId, from, provenance);
      await recordAudit(db, source, `${entity}.copied`, entity, record.id, provenance, {
        name: record.name,
        toWorkspace: plan.target,
        targetId: record.targetId,
        merged: record.merged,
        ...(entity === "company" ? { deals: dealDetails(record) } : {}),
      });
    }
  }
  await auditLinks(db, source, target, plan, fills, provenance);
  for (const company of plan.companies) {
    for (const deal of dealDetails(company)) {
      const opportunity = await readOpportunityInDb(db, deal.targetId);
      if (!opportunity) continue;
      await recordAudit(db, target, "opportunity.created", "opportunity", deal.targetId, provenance, {
        after: opportunity,
        copiedFrom: copiedFrom(plan, deal.id),
      });
    }
  }
}

type SeriesMove = { series_id: string; task_id: string | null; workspace_id: string; before: Record<string, unknown>; after: Record<string, unknown> };

const SERIES_MOVE_FIELDS = ["workspaceId", "ownerId", "companyId", "contactId", "opportunityId", "at", "remindMinutes"];

async function auditSeriesMoves(db: Db, source: UserActor, target: UserActor, plan: Plan, moves: SeriesMove[], provenance: Provenance) {
  for (const move of moves) {
    if (!move.task_id) continue;
    const fields = SERIES_MOVE_FIELDS.filter((field) => JSON.stringify(move.before[field] ?? null) !== JSON.stringify(move.after[field] ?? null));
    if (fields.length === 0) continue;
    const there = move.workspace_id === target.workspaceId;
    await recordAudit(db, there ? target : source, "task_series.updated", "task", move.task_id, provenance, {
      series: { id: move.series_id },
      fields,
      before: Object.fromEntries(fields.map((field) => [field, move.before[field] ?? null])),
      after: Object.fromEntries(fields.map((field) => [field, move.after[field] ?? null])),
      ...(there ? { movedFrom: plan.source } : { companyMovedTo: plan.target }),
    });
  }
}

function moved(records: PlanRecord[]): MovedRecord[] {
  return records
    .filter((item): item is PlanRecord & { targetId: string } => Boolean(item.targetId))
    .map((item) => ({ id: item.id, name: item.name, targetId: item.targetId, merged: item.merged }));
}

export async function moveRecordsToWorkspace(actor: Actor, request: MoveRequest, provenance: Provenance): Promise<MoveResult> {
  const { source, target } = await moveActors(actor, request.workspaceId, { moving: request.copy !== true });
  const input = moveInput(request);
  let plan: Plan | null = null;
  let dropped: { taskId: string; docIds: string[] }[] = [];
  let seriesMoves: SeriesMove[] = [];
  return withActorAfterAppStep(
    source,
    async (db) => {
      await db.query(`set local statement_timeout = '${MOVE_TIMEOUT}'`);
      for (const key of lockKeys(source.workspaceId, target.workspaceId)) {
        const [workspaceId, name] = key.split(":");
        await lockNamespace(db, workspaceId, name);
      }
      const linksBefore = await docLinksIn(db, source.workspaceId);
      plan = await runPlan(db, source, target, input, false);
      if (input.copy !== true) seriesMoves = (await db.query<SeriesMove>("select * from private.series_follow_move($1, $2)", [source.workspaceId, target.workspaceId])).rows;
      dropped = linksBefore.size > 0 ? await droppedDocLinks(db, linksBefore, await docLinksIn(db, source.workspaceId), target.workspaceId) : [];
    },
    async (db) => {
      const done = plan as Plan | null;
      if (!done) throw new CrmError("internal_error", "Couldn't move the records. Try again.", 500);
      const fills = new Map<string, GapFill>();
      const fromSource = done.copy ? { fromWorkspaceId: source.workspaceId } : {};
      for (const company of done.companies) {
        if (!company.merged || !company.targetId) continue;
        fills.set(company.id, await fillCompanyGaps(db, target.workspaceId, company.targetId, company.id, { ...fromSource, skip: done.copy ? ["health", "clickupFolderId"] : [] }));
      }
      for (const link of done.links) {
        if (!link.merged || !link.targetId) continue;
        fills.set(link.id, await fillCompanyGaps(db, target.workspaceId, link.targetId, link.id, { fromWorkspaceId: source.workspaceId, skip: ["health", "clickupFolderId"] }));
      }
      for (const contact of done.contacts) {
        if (!contact.merged || !contact.targetId) continue;
        fills.set(contact.id, await fillContactGaps(db, target.workspaceId, contact.targetId, contact.id, { ...fromSource, skip: done.copy ? ["companyId"] : [] }));
      }
      if (done.copy) await auditCopy(db, source, target, done, fills, provenance);
      else await auditMove(db, source, target, done, fills, provenance);
      if (!done.copy) await auditSeriesMoves(db, source, target, done, seriesMoves, provenance);
      const docsUnlinked = done.copy ? 0 : await auditDroppedDocs(db, target, done, dropped, provenance);
      return {
        copy: done.copy,
        source: done.source,
        target: done.target,
        companies: moved(done.companies),
        contacts: moved(done.contacts),
        deals: done.deals,
        activities: done.activities,
        tasks: done.tasks,
        leftBehind: (done.leftBehind ?? []).map((item) => ({ id: item.id, name: item.name })),
        clickupUnlinked: done.copy ? 0 : (done.clickupTasks ?? 0),
        docsUnlinked,
        message: resultMessage(done, docsUnlinked),
      };
    },
  ).catch((error: unknown) => moveFailure(error, target.workspaceName));
}
