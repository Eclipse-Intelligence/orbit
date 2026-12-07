import { withActor } from "@/lib/crm/context";
import type { Actor } from "@/lib/crm/types";
import { answerFor, answerSql, type AnswerRow } from "@/lib/ai-fields/cells";
import { readFields, type StoredField } from "@/lib/ai-fields/fields";
import { displayAiValue, type AiAnswer } from "@/lib/ai-fields/types";

export async function opportunityAnswers(actor: Actor, opportunityIds: string[]) {
  const answers = new Map<string, AiAnswer[]>();
  return withActor(actor, async (db) => {
    const fields = await readFields(db, actor.workspaceId, "opportunity");
    if (fields.length === 0 || opportunityIds.length === 0) return { fields, answers };
    const rows = await db.query<AnswerRow>(`${answerSql("opportunity")} where a.workspace_id = $1 and a.opportunity_id = any($2::uuid[])`, [actor.workspaceId, opportunityIds]);
    const byKey = new Map(rows.rows.map((row) => [`${row.field_id}:${row.record_id}`, row]));
    for (const id of opportunityIds) answers.set(id, fields.map((field) => answerFor(field, id, byKey.get(`${field.id}:${id}`), true)));
    return { fields, answers };
  });
}

export function describeField(field: StoredField) {
  return { id: field.id, name: field.label, question: field.question, type: field.kind, ...(field.kind === "pick" ? { options: field.options, multiple: field.multiple } : {}) };
}

export type DescribedAnswer = { answer: string; setByHand: boolean; quote: string | null; from: string | null; saidAt: string | null };

function describeAnswers(fields: StoredField[], answers: AiAnswer[] = []) {
  const described: Record<string, DescribedAnswer> = {};
  for (const field of fields) {
    const answer = answers.find((item) => item.fieldId === field.id);
    if (!answer || (answer.state !== "answered" && answer.state !== "unknown")) continue;
    described[field.label] = {
      answer: answer.state === "unknown" ? "Unknown" : displayAiValue(field, answer.value),
      setByHand: answer.manual,
      quote: answer.reason,
      from: answer.conversation?.label ?? null,
      saidAt: answer.conversation?.at ?? null,
    };
  }
  return described;
}

export async function withOpportunityAnswers<T extends { id: string }>(actor: Actor, opportunities: T[]) {
  const { fields, answers } = await opportunityAnswers(actor, opportunities.map((item) => item.id));
  return { aiFields: fields.map(describeField), data: opportunities.map((item) => ({ ...item, aiFields: describeAnswers(fields, answers.get(item.id)) })) };
}

function workflowValue(field: StoredField, answer: AiAnswer | undefined) {
  if (answer?.state !== "answered") return null;
  if (field.kind === "yes_no" || (field.kind === "pick" && !field.multiple)) return displayAiValue(field, answer.value);
  return answer.value;
}

export async function opportunityAnswerVars(actor: Actor, opportunityId: string) {
  const { fields, answers } = await opportunityAnswers(actor, [opportunityId]);
  const found = answers.get(opportunityId) ?? [];
  return Object.fromEntries(fields.map((field) => [field.id.replaceAll("-", ""), workflowValue(field, found.find((item) => item.fieldId === field.id))]));
}
