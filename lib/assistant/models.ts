export const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export type ModelSource = "claude" | "chatgpt";

type AssistantModel = {
  id: string;
  apiModel: string;
  label: string;
  source: ModelSource;
  reasoning: readonly ReasoningLevel[];
};

const CODEX_LEVELS: readonly ReasoningLevel[] = ["low", "medium", "high", "xhigh"];

export const MODEL_SOURCES: { id: ModelSource; label: string }[] = [
  { id: "claude", label: "Claude account" },
  { id: "chatgpt", label: "ChatGPT account" },
];

function account(source: ModelSource, apiModel: string, label: string, reasoning: readonly ReasoningLevel[]): AssistantModel {
  return { id: `${source}/${apiModel}`, apiModel, label, source, reasoning };
}

export const ASSISTANT_MODELS: AssistantModel[] = [
  account("claude", "claude-fable-5-2", "Fable 5.2", REASONING_LEVELS),
  account("claude", "claude-fable-5-1", "Fable 5.1", REASONING_LEVELS),
  account("claude", "claude-opus-5-6", "Opus 5.6", REASONING_LEVELS),
  account("claude", "claude-sonnet-5-6", "Sonnet 5.6", REASONING_LEVELS),
  account("claude", "claude-sonnet-5-5", "Sonnet 5.5", REASONING_LEVELS),
  account("claude", "claude-haiku-5-5", "Haiku 5.5", REASONING_LEVELS),
  account("chatgpt", "gpt-6.3-astra", "GPT-6.3 Astra", CODEX_LEVELS),
  account("chatgpt", "gpt-6.1-sol", "GPT-6.1 Sol", CODEX_LEVELS),
  account("chatgpt", "gpt-6.1-terra", "GPT-6.1 Terra", CODEX_LEVELS),
  account("chatgpt", "gpt-6-astra", "GPT-6 Astra", CODEX_LEVELS),
  account("chatgpt", "gpt-6-luna", "GPT-6 Luna", CODEX_LEVELS),
];

const REPLACED_MODELS: readonly { id: string; label: string; by: string }[] = [{ id: "claude/claude-opus-5-5", label: "Opus 5.5", by: "claude/claude-opus-5-6" }];

export const DEFAULT_MODEL = "claude/claude-opus-5-6";
export const DEFAULT_REASONING: ReasoningLevel = "medium";

export const PAIR_FIRST = "Pair your Mac in Settings › Connections to use your Claude or ChatGPT account.";

export const REASONING_LABELS: Record<ReasoningLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function assistantModel(id: unknown) {
  const current = REPLACED_MODELS.find((model) => model.id === id)?.by ?? id;
  return ASSISTANT_MODELS.find((model) => model.id === current) ?? null;
}

export function ranOnLabel(id: unknown) {
  return REPLACED_MODELS.find((model) => model.id === id)?.label ?? assistantModel(id)?.label ?? null;
}

export type AgentProvider = "claude" | "codex";

export function agentProvider(model: unknown): AgentProvider | null {
  return providerOf(assistantModel(model)?.source);
}

export function providerOf(source: ModelSource | null | undefined): AgentProvider | null {
  return source === "claude" ? "claude" : source === "chatgpt" ? "codex" : null;
}

export function sourceOf(provider: AgentProvider | null | undefined): ModelSource | null {
  return provider === "claude" ? "claude" : provider === "codex" ? "chatgpt" : null;
}

export function signInLine(source: ModelSource) {
  return source === "claude"
    ? "To use your Claude account, sign in to Claude on Orbit Agent. See Settings › Connections."
    : "To use your ChatGPT account, sign in to ChatGPT on Orbit Agent. See Settings › Connections.";
}

export function availableModels(connected: readonly ModelSource[]) {
  return ASSISTANT_MODELS.filter((model) => connected.includes(model.source));
}

export function modelUsable(model: unknown, connected?: readonly ModelSource[]) {
  const known = assistantModel(model);
  return Boolean(known && (!connected || connected.includes(known.source)));
}

function fallbackModel(connected?: readonly ModelSource[], within?: ModelSource | null) {
  const pool = ASSISTANT_MODELS.filter((model) => !within || model.source === within);
  const preferred = pool.find((model) => model.id === DEFAULT_MODEL) ?? pool[0];
  if (!connected || connected.includes(preferred.source)) return preferred;
  return pool.find((model) => connected.includes(model.source)) ?? preferred;
}

export function settingsFor(model: unknown, reasoning: unknown, connected?: readonly ModelSource[], within?: ModelSource | null) {
  const usable = modelUsable(model, connected) && (!within || assistantModel(model)!.source === within);
  const chosen = usable ? assistantModel(model)! : fallbackModel(connected, within);
  const wanted = REASONING_LEVELS.indexOf(reasoning as ReasoningLevel);
  if (wanted < 0) {
    const level = chosen.reasoning.includes(DEFAULT_REASONING) ? DEFAULT_REASONING : chosen.reasoning[0];
    return { model: chosen.id, reasoning: level };
  }
  const level =
    [...chosen.reasoning].reverse().find((option) => REASONING_LEVELS.indexOf(option) <= wanted) ?? chosen.reasoning[0];
  return { model: chosen.id, reasoning: level };
}

export type ChatSettingsChoice = { model?: unknown; reasoning?: unknown } | null | undefined;

export function startingSettings(choices: ChatSettingsChoice[], connected?: readonly ModelSource[]) {
  const found = choices.find((choice) => choice && modelUsable(choice.model, connected));
  return found ? settingsFor(found.model, found.reasoning, connected) : settingsFor(DEFAULT_MODEL, DEFAULT_REASONING, connected);
}
