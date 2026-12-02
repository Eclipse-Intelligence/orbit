import type { ClaudeGrant } from "@/companion/src/protocol";
import { DEFAULT_MODEL, DEFAULT_REASONING, assistantModel, settingsFor, type ModelSource, type ReasoningLevel } from "@/lib/assistant/models";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

export const TASK_RUN_RULES_MAX = 200;

export type TaskRunRule = { rule: ClaudeGrant; label: string };

export type TaskRunSettings = { model: string; reasoning: ReasoningLevel; chosen: boolean; rules: TaskRunRule[] };

export const PICK_A_MODEL = "Pick a model for task runs.";

export const RULE_GONE = "That rule was already removed.";

const SOURCE_NAMES: Record<ModelSource, string> = { claude: "Claude", chatgpt: "ChatGPT" };

export function modelUnavailable(model: string) {
  const known = assistantModel(model);
  const label = known?.label ?? "That model";
  const source = SOURCE_NAMES[known?.source ?? "claude"];
  return `Task runs use ${label}, which needs ${source} signed in on Orbit Agent. Sign in on your Mac, or pick another model in Settings › Connections.`;
}

function text(value: unknown, max: number) {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function ruleUnit(value: unknown): ClaudeGrant | null {
  const entry = record(value);
  if (!entry) return null;
  if (entry.type === "addRules" && entry.behavior === "allow" && Array.isArray(entry.rules) && entry.rules.length === 1) {
    const rule = record(entry.rules[0]);
    const toolName = text(rule?.toolName, 200);
    if (!rule || !toolName) return null;
    const ruleContent = rule.ruleContent === undefined ? undefined : text(rule.ruleContent, 2_000);
    if (rule.ruleContent !== undefined && !ruleContent) return null;
    return { type: "addRules", rules: [ruleContent ? { toolName, ruleContent } : { toolName }], behavior: "allow" };
  }
  if (entry.type === "addDirectories" && Array.isArray(entry.directories) && entry.directories.length === 1) {
    const directory = text(entry.directories[0], 1_000);
    return directory ? { type: "addDirectories", directories: [directory] } : null;
  }
  if (entry.type === "setMode" && entry.mode === "acceptEdits") return { type: "setMode", mode: "acceptEdits" };
  return null;
}

export function ruleUnits(grants: ClaudeGrant[]): ClaudeGrant[] {
  return grants.flatMap((grant): ClaudeGrant[] => {
    if (grant.type === "addRules") return grant.rules.map((rule) => ({ type: "addRules", rules: [rule.ruleContent ? { toolName: rule.toolName, ruleContent: rule.ruleContent } : { toolName: rule.toolName }], behavior: "allow" }));
    if (grant.type === "addDirectories") return grant.directories.map((directory) => ({ type: "addDirectories", directories: [directory] }));
    return [{ type: "setMode", mode: "acceptEdits" }];
  });
}

export function ruleLabel(rule: ClaudeGrant) {
  if (rule.type === "addRules") return rule.rules.map((entry) => (entry.ruleContent ? `${entry.toolName}(${entry.ruleContent})` : entry.toolName)).join(", ");
  if (rule.type === "addDirectories") return `Work in ${rule.directories.join(", ")}`;
  return "Edit files without asking";
}

type Row = { model: string | null; reasoning: string | null; rules: unknown };

function settingsOf(row: Row | null): TaskRunSettings {
  const chosen = Boolean(row?.model && assistantModel(row.model));
  const settings = settingsFor(chosen ? row!.model : DEFAULT_MODEL, row?.reasoning ?? DEFAULT_REASONING);
  const rules = (Array.isArray(row?.rules) ? row.rules : []).flatMap((value) => {
    const rule = ruleUnit(value);
    return rule ? [{ rule, label: ruleLabel(rule) }] : [];
  });
  return { model: settings.model, reasoning: settings.reasoning, chosen, rules };
}

export async function readTaskRunSettings(actor: UserActor): Promise<TaskRunSettings> {
  return withActor(actor, async (db) => {
    const found = await db.query<Row>("select model, reasoning, rules from crm.task_run_settings where user_id = $1", [actor.userId]);
    return settingsOf(found.rows[0] ?? null);
  });
}

export function taskRunModelFor(settings: Pick<TaskRunSettings, "model" | "reasoning">, connected: readonly ModelSource[]) {
  const known = assistantModel(settings.model);
  if (!known || !connected.includes(known.source)) throw new CrmError("invalid_input", modelUnavailable(settings.model), 400);
  return settingsFor(known.id, settings.reasoning);
}

export async function saveTaskRunModel(actor: UserActor, input: { model?: unknown; reasoning?: unknown }, connected: readonly ModelSource[]) {
  const known = assistantModel(input.model);
  if (!known) throw new CrmError("invalid_input", PICK_A_MODEL, 400, { field: "model" });
  if (!connected.includes(known.source)) throw new CrmError("invalid_input", modelUnavailable(known.id), 400, { field: "model" });
  const settings = settingsFor(known.id, input.reasoning);
  await withActor(actor, (db) =>
    db.query(
      `insert into crm.task_run_settings (user_id, model, reasoning) values ($1, $2, $3)
       on conflict (user_id) do update set model = excluded.model, reasoning = excluded.reasoning, updated_at = now()`,
      [actor.userId, settings.model, settings.reasoning],
    ),
  );
  return readTaskRunSettings(actor);
}

export async function addTaskRunRulesInDb(db: Db, userId: string, grants: ClaudeGrant[]) {
  const units = ruleUnits(grants);
  if (units.length === 0) return;
  await db.query("insert into crm.task_run_settings (user_id) values ($1) on conflict (user_id) do nothing", [userId]);
  await db.query(
    `update crm.task_run_settings s
     set rules = s.rules || coalesce((
         select jsonb_agg(wanted.value order by wanted.position)
         from (
           select distinct on (unit.value) unit.value, unit.position
           from jsonb_array_elements($2::jsonb) with ordinality as unit(value, position)
           order by unit.value, unit.position
         ) wanted
         where not exists (select 1 from jsonb_array_elements(s.rules) kept where kept.value = wanted.value)
       ), '[]'::jsonb),
       updated_at = now()
     where s.user_id = $1 and jsonb_array_length(s.rules) < ${TASK_RUN_RULES_MAX}`,
    [userId, JSON.stringify(units)],
  );
}

export async function removeTaskRunRule(actor: UserActor, value: unknown) {
  const rule = ruleUnit(value);
  if (!rule) throw new CrmError("not_found", RULE_GONE, 404);
  await withActor(actor, async (db) => {
    const removed = await db.query(
      `update crm.task_run_settings s
       set rules = coalesce((
           select jsonb_agg(kept.value order by kept.position)
           from jsonb_array_elements(s.rules) with ordinality as kept(value, position)
           where kept.value <> $2::jsonb
         ), '[]'::jsonb),
         updated_at = now()
       where s.user_id = $1 and exists (select 1 from jsonb_array_elements(s.rules) found where found.value = $2::jsonb)`,
      [actor.userId, JSON.stringify(rule)],
    );
    if ((removed.rowCount ?? 0) === 0) throw new CrmError("not_found", RULE_GONE, 404);
  });
  return readTaskRunSettings(actor);
}
