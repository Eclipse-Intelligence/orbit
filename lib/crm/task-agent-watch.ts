import type { Task, TaskAgentState } from "@/lib/crm/types";

const ACTIVE_STATES: readonly TaskAgentState[] = ["queued", "working", "needs_you"];

export type AgentWatched = Pick<Task, "id" | "completedAt" | "withAgent"> | null | undefined;

export function activeAgentKey(tasks: readonly AgentWatched[]) {
  const watched = new Map<string, TaskAgentState>();
  for (const task of tasks) {
    if (!task || task.completedAt) continue;
    const state = task.withAgent?.state;
    if (state && ACTIVE_STATES.includes(state)) watched.set(task.id, state);
  }
  return [...watched].sort(([left], [right]) => left.localeCompare(right)).map(([id, state]) => `${id}:${state}`).join("|");
}

export function agentStatesChanged(key: string, states: Record<string, TaskAgentState>) {
  return key.split("|").some((entry) => {
    const [id, state] = entry.split(":");
    return (states[id] ?? null) !== state;
  });
}
