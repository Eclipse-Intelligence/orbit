import { CrmError } from "@/lib/crm/errors";
import { parseDateValue } from "@/lib/date-input";
import type { AiFilter } from "@/lib/ai-fields/params";
import type { AiField } from "@/lib/ai-fields/types";

type Named = Pick<AiField, "id" | "label">;

export function findAiField<T extends Named>(fields: T[], name: unknown) {
  const wanted = typeof name === "string" ? name.trim().toLowerCase() : "";
  if (!wanted) return null;
  return fields.find((field) => field.id === wanted || field.label.toLowerCase() === wanted) ?? null;
}

export function requireAiField<T extends Named>(fields: T[], name: unknown) {
  const field = findAiField(fields, name);
  if (!field) throw new CrmError("invalid_input", `There's no AI field called ${String(name ?? "")}.`, 400);
  return field;
}

function day(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && parseDateValue(value)) return value;
  throw new CrmError("invalid_input", "Give dates as YYYY-MM-DD.", 400);
}

export function aiFiltersFrom(fields: Named[], value: unknown) {
  const filters: AiFilter[] = [];
  for (const raw of Array.isArray(value) ? value.slice(0, 10) : []) {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const fieldId = requireAiField(fields, item.field).id;
    const unknown = item.includeUnknown === true;
    const from = day(item.from);
    const to = day(item.to);
    if (item.is === "yes" || item.is === "no" || item.is === "unknown") filters.push({ fieldId, op: "is", value: item.is });
    else if (typeof item.contains === "string" && item.contains.trim()) filters.push({ fieldId, op: "has", text: item.contains.trim().slice(0, 100) });
    else if (Array.isArray(item.anyOf)) filters.push({ fieldId, op: "any", options: item.anyOf.filter((option): option is string => typeof option === "string").slice(0, 30), unknown });
    else if (from || to) filters.push({ fieldId, op: "dates", from, to, unknown });
    else if (typeof item.min === "number" || typeof item.max === "number") {
      filters.push({ fieldId, op: "range", min: typeof item.min === "number" ? item.min : null, max: typeof item.max === "number" ? item.max : null, unknown });
    }
  }
  return filters;
}
