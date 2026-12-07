import { aiFilterSql } from "@/lib/ai-fields/query";
import { likePattern, normalizeTag } from "@/lib/crm/normalize";
import { QUIET_DAYS, type CompanyListQuery, type CompanyPresence } from "@/lib/crm/types";

export const CURRENT_FIT = "(case when es.web_icp and ws.icp_hash = es.icp_hash then ws.icp_score end)";

export const FIT_JOINS = `
  left join crm.company_web_state ws on ws.company_id = c.id
  left join crm.enrichment_settings es on es.workspace_id = c.workspace_id`;

export const GOOD_FIT_MIN = 2.5;

const PRESENCE_SQL: Record<CompanyPresence, string> = {
  domain: "c.domain is not null",
  contacts: "exists (select 1 from crm.contacts ct where ct.company_id = c.id and ct.archived_at is null)",
  interactions: "exists (select 1 from crm.activities a where a.company_id = c.id and a.archived_at is null)",
};

export function companyWhere(query: CompanyListQuery, values: unknown[], workspaceParam = "$1") {
  const where = [`c.workspace_id = ${workspaceParam}`];
  if (!query.includeArchived) where.push("c.archived_at is null");
  if (query.health === "none") where.push("c.health is null");
  else if (query.health) {
    values.push(query.health);
    where.push(`c.health = $${values.length}`);
  }
  if (query.lifecycle) {
    values.push(query.lifecycle);
    where.push(`lower(c.lifecycle) = lower($${values.length})`);
  }
  if (query.ownerId === "unassigned") where.push("c.owner_id is null");
  else if (query.ownerId) {
    values.push(query.ownerId);
    where.push(`c.owner_id = $${values.length}`);
  }
  const tag = query.tag ? normalizeTag(query.tag) : "";
  if (tag) {
    values.push([tag]);
    where.push(`c.tags @> $${values.length}::text[]`);
  }
  const text = query.query?.trim();
  if (text) {
    values.push(likePattern(text.slice(0, 200)));
    const ref = `$${values.length}`;
    where.push(`(
      c.name ilike ${ref} escape '\\'
      or coalesce(c.domain, '') ilike ${ref} escape '\\'
      or coalesce(c.industry, '') ilike ${ref} escape '\\'
      or c.normalized_name ilike ${ref} escape '\\'
    )`);
  }
  for (const field of query.has ?? []) where.push(PRESENCE_SQL[field]);
  for (const field of query.missing ?? []) where.push(`not (${PRESENCE_SQL[field]})`);
  if (query.quiet) {
    values.push(QUIET_DAYS);
    where.push(`not exists (
      select 1 from crm.activities qa
      where qa.workspace_id = c.workspace_id
        and qa.archived_at is null
        and qa.occurred_at >= now() - make_interval(days => $${values.length}::int)
        and (
          qa.company_id = c.id
          or exists (
            select 1 from crm.activity_contacts ql
            join crm.contacts qc on qc.id = ql.contact_id
            where ql.activity_id = qa.id and qc.company_id = c.id and qc.workspace_id = c.workspace_id and qc.archived_at is null
          )
        )
    )`);
  }
  for (const filter of query.ai ?? []) where.push(aiFilterSql(filter, values, "company"));
  return where.join(" and ");
}
