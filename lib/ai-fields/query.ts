import type { AiFilter } from "@/lib/ai-fields/params";
import type { AiFieldObject } from "@/lib/ai-fields/types";
import { likePattern } from "@/lib/crm/normalize";

const TARGETS: Record<AiFieldObject, { table: string; record: string; row: string }> = {
  company: { table: "crm.ai_field_answers", record: "company_id", row: "c" },
  opportunity: { table: "crm.ai_field_opportunity_answers", record: "opportunity_id", row: "o" },
};

function answered(object: AiFieldObject, field: string, condition: string) {
  const { table, record, row } = TARGETS[object];
  return `exists (select 1 from ${table} aa where aa.${record} = ${row}.id and aa.field_id = ${field} and aa.state = 'answered' and ${condition})`;
}

function unanswered(object: AiFieldObject, field: string) {
  const { table, record, row } = TARGETS[object];
  return `not exists (select 1 from ${table} aa where aa.${record} = ${row}.id and aa.field_id = ${field} and aa.state = 'answered')`;
}

export function aiFilterSql(filter: AiFilter, values: unknown[], object: AiFieldObject) {
  values.push(filter.fieldId);
  const field = `$${values.length}::uuid`;
  return `(not exists (select 1 from crm.ai_fields af where af.id = ${field} and af.workspace_id = ${TARGETS[object].row}.workspace_id and af.object = '${object}') or ${aiConditionSql(filter, field, values, object)})`;
}

function aiConditionSql(filter: AiFilter, field: string, values: unknown[], object: AiFieldObject) {
  if (filter.op === "is") {
    if (filter.value === "unknown") return unanswered(object, field);
    return answered(object, field, `aa.value_bool = ${filter.value === "yes" ? "true" : "false"}`);
  }
  if (filter.op === "has") {
    values.push(likePattern(filter.text));
    const pattern = `$${values.length}`;
    return answered(object, field, `(coalesce(aa.value_text, '') ilike ${pattern} escape '\\' or array_to_string(coalesce(aa.value_options, '{}'), ' ') ilike ${pattern} escape '\\')`);
  }
  if (filter.op === "range") {
    const parts = ["aa.value_number is not null"];
    if (filter.min !== null) {
      values.push(filter.min);
      parts.push(`aa.value_number >= $${values.length}::numeric`);
    }
    if (filter.max !== null) {
      values.push(filter.max);
      parts.push(`aa.value_number <= $${values.length}::numeric`);
    }
    const matched = filter.min === null && filter.max === null ? "false" : answered(object, field, parts.join(" and "));
    return filter.unknown ? `(${matched} or ${unanswered(object, field)})` : matched;
  }
  if (filter.op === "dates") {
    const parts = ["aa.value_date is not null"];
    if (filter.from) {
      values.push(filter.from);
      parts.push(`aa.value_date >= $${values.length}::date`);
    }
    if (filter.to) {
      values.push(filter.to);
      parts.push(`aa.value_date <= $${values.length}::date`);
    }
    const matched = filter.from || filter.to ? answered(object, field, parts.join(" and ")) : "false";
    return filter.unknown ? `(${matched} or ${unanswered(object, field)})` : matched;
  }
  const lowered = filter.options.map((option) => option.toLowerCase());
  let matched = "false";
  if (lowered.length > 0) {
    values.push(lowered);
    matched = answered(object, field, `exists (select 1 from unnest(aa.value_options) o where lower(o) = any($${values.length}::text[]))`);
  }
  return filter.unknown ? `(${matched} or ${unanswered(object, field)})` : matched;
}

export function aiSortSql(fieldId: string, direction: "asc" | "desc", values: unknown[], object: AiFieldObject) {
  const { table, record, row } = TARGETS[object];
  values.push(fieldId);
  const field = `$${values.length}::uuid`;
  const pick = (column: string) =>
    `(select ${column} from ${table} sa where sa.${record} = ${row}.id and sa.field_id = ${field} and sa.state = 'answered') ${direction} nulls last`;
  return [pick("sa.value_number"), pick("sa.value_date"), pick("sa.value_bool"), pick("lower(sa.value_text)"), pick("lower(array_to_string(sa.value_options, ', '))")].join(", ");
}
