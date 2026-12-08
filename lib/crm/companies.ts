import { relationshipsInDb } from "@/lib/crm/relationship-signals";
import { after } from "next/server";

import type { Db } from "@/lib/db/pool";
import { withActor } from "@/lib/crm/context";
import { CrmError, isPgError, itemFailure, notFound, tooMany } from "@/lib/crm/errors";
import {
  assertOwner,
  iso,
  isUuid,
  lockNamespace,
  recordAudit,
  replayOrRun,
  requestHash,
  type MutationOptions,
  type MutationOutcome,
} from "@/lib/crm/mutate";
import {
  normalizeCompanyName,
  normalizeCompanyWrite,
  sameTags,
} from "@/lib/crm/normalize";
import { assertScope } from "@/lib/crm/scopes";
import { aiSortSql } from "@/lib/ai-fields/query";
import { companyWhere, CURRENT_FIT } from "@/lib/crm/company-query";
import { readAiCells } from "@/lib/ai-fields/cells";
import { defaultCompanyOrder } from "@/lib/sorting";
import { LIFECYCLES } from "@/lib/crm/types";
import type {
  Actor,
  BulkItemResult,
  Company,
  CompanyListQuery,
  AccountHealth,
  CompanyBrand,
  CompanySort,
  CompanyWrite,
  Lifecycle,
  Member,
  Provenance,
  UpsertResult,
  WorkspaceRole,
} from "@/lib/crm/types";
import { directTaskSql } from "@/lib/crm/task-access";


const COMPANY_SQL = `
  select
    c.id,
    c.workspace_id,
    c.name,
    c.normalized_name,
    c.domain,
    c.website,
    c.description,
    c.industry,
    c.size_category,
    c.linkedin_url,
    c.phone,
    c.address,
    c.logo_url,
    c.enriched_at,
    c.brand,
    c.lifecycle,
    c.health,
    c.health_reason,
    c.health_at,
    c.health_activity_id,
    c.clickup_folder_id,
    c.clickup_folder_name,
    c.owner_id,
    p.full_name as owner_name,
    p.email as owner_email,
    c.source,
    c.source_reference,
    c.tags,
    c.created_by_user_id,
    c.created_by_agent_id,
    c.archived_at,
    c.created_at,
    c.updated_at,
    (
      select max(a.occurred_at)
      from crm.activities a
      where a.company_id = c.id and a.archived_at is null
    ) as last_interaction_at,
    (
      select count(*)::int
      from crm.tasks t
      where t.company_id = c.id
        and t.archived_at is null
        and t.completed_at is null
        and ${directTaskSql("t")}
    ) as open_task_count,
    ${CURRENT_FIT} as icp_score
  from crm.companies c
  left join crm.profiles p on p.id = c.owner_id
  left join crm.company_web_state ws on ws.company_id = c.id
  left join crm.enrichment_settings es on es.workspace_id = c.workspace_id
`;

type CompanyRow = {
  id: string;
  workspace_id: string;
  name: string;
  normalized_name: string;
  domain: string | null;
  website: string | null;
  description: string | null;
  industry: string | null;
  size_category: string | null;
  linkedin_url: string | null;
  phone: string | null;
  address: string | null;
  logo_url: string | null;
  enriched_at: Date | string | null;
  brand: CompanyBrand | null;
  lifecycle: Lifecycle;
  health: AccountHealth | null;
  health_reason: string | null;
  health_at: Date | string | null;
  health_activity_id: string | null;
  clickup_folder_id: string | null;
  clickup_folder_name: string | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  source: string | null;
  source_reference: string | null;
  tags: string[] | null;
  created_by_user_id: string | null;
  created_by_agent_id: string | null;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  last_interaction_at: Date | string | null;
  open_task_count: number;
  icp_score: number | null;
};

const SORT_COLUMNS: Record<CompanySort, string> = {
  name: "lower(c.name)",
  domain: "c.domain",
  updated: "c.updated_at",
  created: "c.created_at",
  interaction: "last_interaction_at",
  strength: "last_interaction_at",
  owner: "lower(coalesce(nullif(p.full_name, ''), p.email))",
  fit: CURRENT_FIT,
};

const NULLS_LAST = new Set<CompanySort>(["domain", "interaction", "strength", "owner", "fit"]);


function mapCompany(row: CompanyRow): Company {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    normalizedName: row.normalized_name,
    domain: row.domain,
    website: row.website,
    description: row.description,
    industry: row.industry,
    sizeCategory: row.size_category,
    linkedinUrl: row.linkedin_url,
    phone: row.phone,
    address: row.address,
    logoUrl: row.logo_url,
    enrichedAt: iso(row.enriched_at),
    brand: row.brand ?? null,
    lifecycle: row.lifecycle,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    ownerEmail: row.owner_email,
    source: row.source,
    sourceReference: row.source_reference,
    createdByUserId: row.created_by_user_id,
    createdByAgentId: row.created_by_agent_id,
    archivedAt: iso(row.archived_at),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
    lastInteractionAt: iso(row.last_interaction_at),
    openTaskCount: row.open_task_count ?? 0,
    icpFit: row.icp_score === null || row.icp_score === undefined ? null : Math.round(Number(row.icp_score) * 10) / 10,
    tags: row.tags ?? [],
    health: row.health,
    healthReason: row.health_reason,
    healthAt: iso(row.health_at),
    healthActivityId: row.health_activity_id,
    clickupFolderId: row.clickup_folder_id,
    clickupFolderName: row.clickup_folder_name,
  };
}

export async function readCompanyInDb(db: Db, id: string, workspaceId?: string) {
  const result = workspaceId
    ? await db.query<CompanyRow>(`${COMPANY_SQL} where c.id = $1 and c.workspace_id = $2`, [
        id,
        workspaceId,
      ])
    : await db.query<CompanyRow>(`${COMPANY_SQL} where c.id = $1`, [id]);
  return result.rows[0] ? mapCompany(result.rows[0]) : null;
}

export async function readCompaniesInDb(db: Db, workspaceId: string, ids: string[]) {
  if (ids.length === 0) return [];
  const result = await db.query<CompanyRow>(`${COMPANY_SQL} where c.workspace_id = $1 and c.id = any($2::uuid[])`, [workspaceId, ids]);
  const byId = new Map(result.rows.map((row) => [row.id, mapCompany(row)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

async function readCompany(db: Db, workspaceId: string, id: string) {
  return readCompanyInDb(db, id, workspaceId);
}

function lockCompanies(db: Db, workspaceId: string) {
  return lockNamespace(db, workspaceId, "companies");
}

async function findMatch(
  db: Db,
  workspaceId: string,
  domain: string | null,
  normalizedName: string | null,
  nameWithDomain = false,
) {
  const name = domain && !nameWithDomain ? null : normalizedName;
  if (!domain && !name) return null;
  const result = await db.query<CompanyRow>(
    `${COMPANY_SQL}
     where c.workspace_id = $1
       and c.archived_at is null
       and (
         ($2::text is not null and c.domain = $2)
         or ($3::text is not null and c.normalized_name = $3 and c.domain is null)
       )
     order by case when $2::text is not null and c.domain = $2 then 0 else 1 end,
              c.updated_at desc
     limit 1`,
    [workspaceId, domain, name],
  );
  const row = result.rows[0];
  if (!row) return null;
  const matchedOn = domain && row.domain === domain ? "domain" : "name";
  return { company: mapCompany(row), matchedOn } as const;
}

export async function findByLinkedin(db: Db, workspaceId: string, linkedinUrl: string) {
  const result = await db.query<CompanyRow>(
    `${COMPANY_SQL}
     where c.workspace_id = $1
       and c.archived_at is null
       and c.linkedin_url = $2
     order by c.updated_at desc
     limit 1`,
    [workspaceId, linkedinUrl],
  );
  const row = result.rows[0];
  return row ? ({ company: mapCompany(row), matchedOn: "linkedin" } as const) : null;
}

async function matchLifecycle(db: Db, workspaceId: string, value: string | undefined) {
  if (!value || (LIFECYCLES as readonly string[]).includes(value)) return value;
  const found = await db.query<{ lifecycle: string }>(
    `select lifecycle from crm.companies
     where workspace_id = $1 and lower(lifecycle) = lower($2) and archived_at is null
     limit 1`,
    [workspaceId, value],
  );
  return found.rows[0]?.lifecycle ?? value;
}

async function insertCompany(
  db: Db,
  actor: Actor,
  input: CompanyWrite & { normalizedName?: string },
  provenance?: Provenance,
) {
  const write = { ...input, lifecycle: await matchLifecycle(db, actor.workspaceId, input.lifecycle) };
  await assertOwner(db, actor.workspaceId, write.ownerId);
  if (!write.name || !write.normalizedName) {
    throw new CrmError("invalid_input", "Enter a company name.", 400, {
      field: "name",
    });
  }
  try {
    const inserted = await db.query<{ id: string }>(
      `insert into crm.companies (
        workspace_id, name, normalized_name, domain, website, description,
        industry, size_category, lifecycle, owner_id, source, source_reference,
        tags, created_by_user_id, created_by_agent_id, linkedin_url, phone, address, logo_url
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19
      ) returning id`,
      [
        actor.workspaceId,
        write.name,
        write.normalizedName,
        write.domain ?? null,
        write.website ?? null,
        write.description ?? null,
        write.industry ?? null,
        write.sizeCategory ?? null,
        write.lifecycle ?? "lead",
        write.ownerId ?? null,
        write.source ?? null,
        write.sourceReference ?? null,
        write.tags ?? [],
        actor.type === "user" ? actor.userId : null,
        actor.type === "agent" ? actor.agentId : null,
        write.linkedinUrl ?? null,
        write.phone ?? null,
        write.address ?? null,
        write.logoUrl ?? null,
      ],
    );
    const company = await readCompany(db, actor.workspaceId, inserted.rows[0].id);
    if (!company) throw new CrmError("internal_error", "Couldn't save. Try again.", 500);
    await recordAudit(db, actor, "company.created", "company", company.id, provenance, {
      after: company,
    });
    return company;
  } catch (error) {
    if (error instanceof CrmError) throw error;
    if (isPgError(error) && error.code === "23505") {
      throw new CrmError("duplicate_company", "A matching company already exists.", 409);
    }
    throw error;
  }
}

function assignments(write: CompanyWrite & { normalizedName?: string }, current: Company) {
  const sets: string[] = [];
  const values: unknown[] = [];
  const fields: string[] = [];

  function add(column: string, field: keyof Company, value: unknown) {
    if (current[field] === value) return;
    values.push(value);
    sets.push(`${column} = $${values.length}`);
    fields.push(field);
  }

  if (
    write.name !== undefined &&
    write.normalizedName &&
    (write.name !== current.name || write.normalizedName !== current.normalizedName)
  ) {
    values.push(write.name);
    sets.push(`name = $${values.length}`);
    fields.push("name");
    values.push(write.normalizedName);
    sets.push(`normalized_name = $${values.length}`);
  }
  if (write.domain !== undefined) add("domain", "domain", write.domain);
  if (write.website !== undefined) add("website", "website", write.website);
  if (write.description !== undefined) add("description", "description", write.description);
  if (write.industry !== undefined) add("industry", "industry", write.industry);
  if (write.sizeCategory !== undefined) {
    add("size_category", "sizeCategory", write.sizeCategory);
  }
  if (write.linkedinUrl !== undefined) add("linkedin_url", "linkedinUrl", write.linkedinUrl);
  if (write.phone !== undefined) add("phone", "phone", write.phone);
  if (write.address !== undefined) add("address", "address", write.address);
  if (write.logoUrl !== undefined) add("logo_url", "logoUrl", write.logoUrl);
  if (write.lifecycle !== undefined) add("lifecycle", "lifecycle", write.lifecycle);
  if (write.health !== undefined && write.health !== current.health) {
    add("health", "health", write.health);
    values.push(write.health ? (write.healthReason ?? null) : null);
    sets.push(`health_reason = $${values.length}`);
    sets.push(write.health ? "health_at = now()" : "health_at = null");
    sets.push("health_activity_id = null");
  } else if (write.healthReason !== undefined && current.health) {
    add("health_reason", "healthReason", write.healthReason);
  }
  if (write.ownerId !== undefined) add("owner_id", "ownerId", write.ownerId);
  if (write.source !== undefined) add("source", "source", write.source);
  if (write.sourceReference !== undefined) {
    add("source_reference", "sourceReference", write.sourceReference);
  }
  if (write.tags !== undefined && !sameTags(write.tags ?? [], current.tags)) {
    values.push(write.tags ?? []);
    sets.push(`tags = $${values.length}`);
    fields.push("tags");
  }

  return { sets, values, fields };
}

async function applyUpdate(
  db: Db,
  actor: Actor,
  current: Company,
  write: CompanyWrite & { normalizedName?: string },
  provenance: Provenance | undefined,
  eventType: string,
) {
  await assertOwner(db, actor.workspaceId, write.ownerId);
  const nextName = write.normalizedName ?? current.normalizedName;
  const nextDomain = write.domain === undefined ? current.domain : write.domain;
  const conflict = await findMatch(db, actor.workspaceId, nextDomain, nextName);
  if (conflict && conflict.company.id !== current.id) {
    throw new CrmError("duplicate_company", "A matching company already exists.", 409, {
      existingId: conflict.company.id,
      matchedOn: conflict.matchedOn,
    });
  }
  if (write.linkedinUrl && write.linkedinUrl !== current.linkedinUrl) {
    const taken = await findByLinkedin(db, actor.workspaceId, write.linkedinUrl);
    if (taken && taken.company.id !== current.id) {
      throw new CrmError("duplicate_company", `${taken.company.name} already has that LinkedIn page.`, 409, {
        existingId: taken.company.id,
        matchedOn: "linkedin",
      });
    }
  }
  return writeChanges(db, actor, current, write, provenance, eventType);
}

async function writeChanges(
  db: Db,
  actor: Actor,
  current: Company,
  input: CompanyWrite & { normalizedName?: string },
  provenance: Provenance | undefined,
  eventType: string,
  exactLifecycle = false,
) {
  const write =
    input.lifecycle === undefined || exactLifecycle ? input : { ...input, lifecycle: await matchLifecycle(db, actor.workspaceId, input.lifecycle) };
  const change = assignments(write, current);
  if (change.sets.length === 0) return { company: current, changed: false };

  try {
    change.values.push(current.id);
    await db.query(
      `update crm.companies set ${change.sets.join(", ")} where id = $${change.values.length}`,
      change.values,
    );
  } catch (error) {
    if (isPgError(error) && error.code === "23505") {
      throw new CrmError("duplicate_company", "A matching company already exists.", 409);
    }
    throw error;
  }

  const company = await readCompany(db, actor.workspaceId, current.id);
  if (!company) throw notFound("company");
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const field of change.fields) {
    before[field] = current[field as keyof Company];
    after[field] = company[field as keyof Company];
  }
  await recordAudit(db, actor, eventType, "company", company.id, provenance, {
    fields: change.fields,
    before,
    after,
  });
  return { company, changed: true };
}

async function createInTransaction(
  db: Db,
  actor: Actor,
  write: CompanyWrite & { normalizedName?: string },
  provenance?: Provenance,
) {
  await lockCompanies(db, actor.workspaceId);
  const match = await findMatch(
    db,
    actor.workspaceId,
    write.domain ?? null,
    write.normalizedName ?? null,
  );
  if (match) {
    throw new CrmError("duplicate_company", "A matching company already exists.", 409, {
      existingId: match.company.id,
      matchedOn: match.matchedOn,
    });
  }
  const linked = write.linkedinUrl ? await findByLinkedin(db, actor.workspaceId, write.linkedinUrl) : null;
  if (linked) {
    throw new CrmError("duplicate_company", `${linked.company.name} already has that LinkedIn page.`, 409, {
      existingId: linked.company.id,
      matchedOn: "linkedin",
    });
  }
  return insertCompany(db, actor, write, provenance);
}

async function upsertInTransaction(
  db: Db,
  actor: Actor,
  input: CompanyWrite & { normalizedName?: string },
  provenance?: Provenance,
): Promise<UpsertResult & { changed: boolean }> {
  let write = input;
  await lockCompanies(db, actor.workspaceId);
  const byDomain = write.domain ? await findMatch(db, actor.workspaceId, write.domain, null) : null;
  const byLinkedin = write.linkedinUrl ? await findByLinkedin(db, actor.workspaceId, write.linkedinUrl) : null;
  const match =
    byDomain ??
    byLinkedin ??
    (await findMatch(
      db,
      actor.workspaceId,
      write.domain ?? null,
      write.normalizedName ?? null,
      true,
    ));
  if (byDomain && byLinkedin && byDomain.company.id !== byLinkedin.company.id) {
    write = { ...write, linkedinUrl: undefined };
  }
  if (!byDomain && byLinkedin?.company.domain && write.domain && write.domain !== byLinkedin.company.domain) {
    write = { ...write, domain: undefined, website: undefined };
  }
  if (!match) {
    const toInsert =
      write.name && write.normalizedName
        ? write
        : {
            ...write,
            name: write.domain ?? write.website ?? "Company",
            normalizedName: normalizeCompanyName(write.domain ?? write.name ?? "company"),
          };
    const company = await insertCompany(db, actor, toInsert, provenance);
    return { company, created: true, matchedOn: null, changed: true };
  }
  const updated = await applyUpdate(
    db,
    actor,
    match.company,
    write,
    provenance,
    "company.updated",
  );
  return {
    company: updated.company,
    created: false,
    matchedOn: match.matchedOn,
    changed: updated.changed,
  };
}

export async function createCompanyInDb(db: Db, actor: Actor, input: CompanyWrite, provenance?: Provenance) {
  return createInTransaction(db, actor, normalizeCompanyWrite(input, "create"), provenance);
}

export async function upsertCompanyInDb(
  db: Db,
  actor: Actor,
  input: CompanyWrite,
  provenance?: Provenance,
) {
  const write = normalizeCompanyWrite(input, "upsert");
  return upsertInTransaction(db, actor, write, provenance);
}

export async function listCompanies(actor: Actor, query: CompanyListQuery = {}) {
  assertScope(actor.scopes, "crm:read");
  const limit = Math.min(100, Math.max(1, query.limit ?? 50));
  const offset = Math.min(10_000, Math.max(0, query.offset ?? 0));
  const sort = query.sort ?? "name";
  const order = query.order ?? defaultCompanyOrder(sort);
  const direction = order === "asc" ? "asc" : "desc";
  const nulls = sort === "strength" && direction === "asc" ? " nulls first" : NULLS_LAST.has(sort) ? " nulls last" : "";

  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId];
    const whereSql = companyWhere(query, values);
    const count = await db.query<{ total: number }>(
      `select count(*)::int as total from crm.companies c where ${whereSql}`,
      values,
    );
    const listed = [...values];
    const ordering = query.aiSort
      ? aiSortSql(query.aiSort, query.order === "asc" ? "asc" : "desc", listed, "company")
      : `${SORT_COLUMNS[sort]} ${direction}${nulls}`;
    listed.push(limit, offset);
    const rows = await db.query<CompanyRow>(
      `${COMPANY_SQL}
       where ${whereSql}
       order by ${ordering}, lower(c.name) asc, c.id asc
       limit $${listed.length - 1} offset $${listed.length}`,
      listed,
    );
    const ids = rows.rows.map((row) => row.id);
    const relationships = query.relationships ? await relationshipsInDb(db, actor.workspaceId, "company", ids) : {};
    const cells = query.aiFields ? await readAiCells(db, actor.workspaceId, ids) : {};
    return {
      data: rows.rows.map((row) => ({
        ...mapCompany(row),
        ...(relationships[row.id] ? { relationship: relationships[row.id] } : {}),
        ...(query.aiFields ? { aiFields: cells[row.id] ?? {} } : {}),
      })),
      total: count.rows[0]?.total ?? 0,
      limit,
      offset,
    };
  });
}

export async function countCompanies(actor: Actor) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const result = await db.query<{ total: number }>(
      `select count(*)::int as total
       from crm.companies
       where workspace_id = $1 and archived_at is null`,
      [actor.workspaceId],
    );
    return result.rows[0]?.total ?? 0;
  });
}

export async function listMembers(actor: Actor): Promise<Member[]> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const result = await db.query<{
      id: string;
      full_name: string | null;
      email: string | null;
      role: WorkspaceRole;
    }>(
      `select p.id, p.full_name, p.email, m.role
       from crm.workspace_members m
       join crm.profiles p on p.id = m.user_id
       where m.workspace_id = $1
       order by coalesce(nullif(p.full_name, ''), p.email)`,
      [actor.workspaceId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      name: row.full_name || row.email || "Member",
      email: row.email,
      role: row.role,
    }));
  });
}

export async function getCompany(actor: Actor, id: string) {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) throw notFound("company");
  return withActor(actor, async (db) => {
    const company = await readCompany(db, actor.workspaceId, id);
    if (!company) throw notFound("company");
    return company;
  });
}

export function scheduleEnrichment(actor: Actor, companyId: string) {
  const run = () => {
    void import("@/lib/enrichment/companies")
      .then((module) => module.autoEnrichCompany(actor, companyId))
      .then(() => import("@/lib/enrichment/web-checks"))
      .then((module) => module.autoCheckCompany(actor, companyId))
      .then(() => import("@/lib/ai-fields/runner"))
      .then((module) => module.autoAiFields(actor, companyId))
      .catch(() => undefined);
  };
  try {
    after(run);
  } catch {
    run();
  }
}

export async function createCompany(
  actor: Actor,
  input: CompanyWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ company: Company }>> {
  assertScope(actor.scopes, "companies:write");
  const write = normalizeCompanyWrite(input, "create");
  const provenance = options.provenance ?? { operation: "create_company" };
  const hash = requestHash("create_company", { write, provenance });
  const outcome = await withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 201, async () => ({
      company: await createInTransaction(db, actor, write, provenance),
    })),
  );
  if (outcome.status === 201 && !outcome.replayed) scheduleEnrichment(actor, outcome.body.company.id);
  return outcome;
}

export async function upsertCompany(
  actor: Actor,
  input: CompanyWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<UpsertResult>> {
  assertScope(actor.scopes, "companies:write");
  const write = normalizeCompanyWrite(input, "upsert");
  const provenance = options.provenance ?? { operation: "upsert_company" };
  const hash = requestHash("upsert_company", { write, provenance });
  const outcome = await withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      const result = await upsertInTransaction(db, actor, write, provenance);
      return {
        company: result.company,
        created: result.created,
        matchedOn: result.matchedOn,
      };
    }),
  );
  if (outcome.body.created && !outcome.replayed) scheduleEnrichment(actor, outcome.body.company.id);
  return outcome;
}

export async function updateCompany(
  actor: Actor,
  id: string,
  input: CompanyWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ company: Company }>> {
  assertScope(actor.scopes, "companies:write");
  if (!isUuid(id)) throw notFound("company");
  const write = normalizeCompanyWrite(input, "patch");
  const provenance = options.provenance ?? { operation: "update_company" };
  const hash = requestHash("update_company", { id, write, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      await lockCompanies(db, actor.workspaceId);
      const current = await readCompany(db, actor.workspaceId, id);
      if (!current) throw notFound("company");
      const updated = await applyUpdate(
        db,
        actor,
        current,
        write,
        provenance,
        "company.updated",
      );
      return { company: updated.company, gainedDomain: !current.domain && Boolean(updated.company.domain) };
    }),
  ).then((outcome) => {
    if (outcome.body.gainedDomain && !outcome.replayed) scheduleEnrichment(actor, outcome.body.company.id);
    return { ...outcome, body: { company: outcome.body.company } };
  });
}

export async function setCompanyLifecycleInDb(db: Db, actor: Actor, id: string, lifecycle: string, provenance: Provenance, exact = false) {
  const current = await readCompany(db, actor.workspaceId, id);
  if (!current) throw notFound("company");
  return writeChanges(db, actor, current, normalizeCompanyWrite({ lifecycle }, "patch"), provenance, "company.updated", exact);
}

export async function editCompanyTagsInDb(
  db: Db,
  actor: Actor,
  id: string,
  edit: (tags: string[]) => string[],
  provenance: Provenance,
) {
  const current = await readCompany(db, actor.workspaceId, id);
  if (!current) throw notFound("company");
  const write = normalizeCompanyWrite({ tags: edit(current.tags) }, "patch");
  return writeChanges(db, actor, current, write, provenance, "company.updated");
}

export async function editCompanyTags(
  actor: Actor,
  id: string,
  edit: (tags: string[]) => string[],
  provenance: Provenance,
) {
  assertScope(actor.scopes, "companies:write");
  if (!isUuid(id)) throw notFound("company");
  return withActor(actor, async (db) => {
    await lockCompanies(db, actor.workspaceId);
    const updated = await editCompanyTagsInDb(db, actor, id, edit, provenance);
    return updated.company;
  });
}

export async function archiveCompany(
  actor: Actor,
  id: string,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ company: Company }>> {
  assertScope(actor.scopes, "companies:write");
  if (!isUuid(id)) throw notFound("company");
  const provenance = options.provenance ?? { operation: "archive_company" };
  const hash = requestHash("archive_company", { id, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, () => archiveCompanyInDb(db, actor, id, provenance)),
  );
}

export async function archiveCompanyInDb(db: Db, actor: Actor, id: string, provenance: Provenance) {
  await lockCompanies(db, actor.workspaceId);
  const current = await readCompany(db, actor.workspaceId, id);
  if (!current) throw notFound("company");
  if (current.archivedAt) return { company: current };
  await db.query(
    "update crm.companies set archived_at = now() where id = $1 and workspace_id = $2",
    [id, actor.workspaceId],
  );
  const company = await readCompany(db, actor.workspaceId, id);
  if (!company) throw notFound("company");
  await recordAudit(db, actor, "company.archived", "company", company.id, provenance, {
    before: { archivedAt: null },
    after: { archivedAt: company.archivedAt },
  });
  return { company };
}

export async function unarchiveCompany(
  actor: Actor,
  id: string,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ company: Company }>> {
  assertScope(actor.scopes, "companies:write");
  if (!isUuid(id)) throw notFound("company");
  const provenance = options.provenance ?? { operation: "unarchive_company" };
  const hash = requestHash("unarchive_company", { id, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, () => unarchiveCompanyInDb(db, actor, id, provenance)),
  );
}

export async function unarchiveCompanyInDb(db: Db, actor: Actor, id: string, provenance: Provenance) {
  await lockCompanies(db, actor.workspaceId);
  const current = await readCompany(db, actor.workspaceId, id);
  if (!current) throw notFound("company");
  if (!current.archivedAt) return { company: current };
  try {
    await db.query(
      "update crm.companies set archived_at = null where id = $1 and workspace_id = $2",
      [id, actor.workspaceId],
    );
  } catch (error) {
    if (isPgError(error) && error.code === "23505") {
      throw new CrmError(
        "duplicate_company",
        "Another company already uses this domain, name or LinkedIn page.",
        409,
      );
    }
    throw error;
  }
  const company = await readCompany(db, actor.workspaceId, id);
  if (!company) throw notFound("company");
  await recordAudit(db, actor, "company.updated", "company", company.id, provenance, {
    fields: ["archivedAt"],
    before: { archivedAt: current.archivedAt },
    after: { archivedAt: null },
  });
  return { company };
}

export async function updateCompanyInDb(db: Db, actor: Actor, id: string, input: CompanyWrite, provenance: Provenance) {
  await lockCompanies(db, actor.workspaceId);
  const current = await readCompany(db, actor.workspaceId, id);
  if (!current) throw notFound("company");
  return applyUpdate(db, actor, current, normalizeCompanyWrite(input, "patch"), provenance, "company.updated");
}

export async function getCompaniesByIds(actor: Actor, ids: string[], options: { aiFields?: boolean } = {}) {
  assertScope(actor.scopes, "crm:read");
  const wanted = [...new Set(ids.filter(isUuid))].slice(0, 100);
  if (wanted.length === 0) return [];
  return withActor(actor, async (db) => {
    const rows = await db.query<CompanyRow>(
      `${COMPANY_SQL} where c.workspace_id = $1 and c.id = any($2::uuid[])`,
      [actor.workspaceId, wanted],
    );
    const cells = options.aiFields ? await readAiCells(db, actor.workspaceId, wanted) : {};
    const byId = new Map(rows.rows.map((row) => [row.id, options.aiFields ? { ...mapCompany(row), aiFields: cells[row.id] ?? {} } : mapCompany(row)]));
    return wanted.flatMap((id) => byId.get(id) ?? []);
  });
}

export async function bulkUpsertCompanies(
  actor: Actor,
  items: CompanyWrite[],
  options: MutationOptions = {},
): Promise<MutationOutcome<{ results: BulkItemResult[] }>> {
  assertScope(actor.scopes, "companies:write");
  if (!Array.isArray(items) || items.length === 0) {
    throw new CrmError("invalid_input", "Enter at least one company.", 400);
  }
  if (items.length > 50) {
    throw new CrmError("invalid_input", tooMany(50, "companies at a time"), 400);
  }
  const provenance = options.provenance ?? { operation: "bulk_upsert_companies" };
  const hash = requestHash("bulk_upsert_companies", { items, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      const results: BulkItemResult[] = [];
      for (let index = 0; index < items.length; index += 1) {
        await db.query("savepoint bulk_item");
        try {
          const write = normalizeCompanyWrite(items[index], "upsert");
          const result = await upsertInTransaction(db, actor, write, provenance);
          await db.query("release savepoint bulk_item");
          results.push({
            index,
            status: result.created ? "created" : result.changed ? "updated" : "matched",
            company: result.company,
            matchedOn: result.matchedOn,
          });
        } catch (error) {
          await db.query("rollback to savepoint bulk_item");
          await db.query("release savepoint bulk_item");
          const failure = itemFailure(error);
          if (!failure) throw error;
          results.push({ index, status: "error", error: failure });
        }
      }
      return { results };
    }),
  );
}
