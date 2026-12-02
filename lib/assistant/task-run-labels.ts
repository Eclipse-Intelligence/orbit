import type { TaskRunBadge, TaskRunState } from "@/lib/assistant/task-run";
import type { TaskAgentState, TaskWithAgent } from "@/lib/crm/types";

export const TASK_RUN_LABELS: Record<TaskRunState, string> = {
  queued: "Queued",
  working: "Working",
  needs_you: "Needs you",
  failed: "Couldn't finish",
  offline: "Mac offline",
  stopped: "Stopped",
  done: "Finished",
  looks_done: "Looks done",
};

export const UPDATE_FOR_TASKS = "Update Orbit Agent on your Mac to hand it tasks.";

export const MAC_NOT_RUNNING = "Orbit Agent on your Mac isn't running. It starts when your Mac is back.";

export const ORBIT_AGENT_FOR = "Orbit Agent";

export function agentStateLabel(agent: Pick<TaskWithAgent, "state" | "forUserId" | "forName">, viewerId: string) {
  if (agent.state !== "needs_you" || !agent.forUserId || agent.forUserId === viewerId) return TASK_RUN_LABELS[agent.state];
  const first = agent.forName?.trim().split(/\s+/)[0];
  return first ? `Needs ${first}` : TASK_RUN_LABELS.needs_you;
}

export function publicRunState(state: TaskRunState): TaskAgentState | null {
  return state === "done" ? null : state;
}

type RunTask = { ownerId: string | null; createdByUserId: string | null };

export function runOwnerId(task: RunTask) {
  return task.ownerId ?? task.createdByUserId;
}

export function seesTaskRun(task: RunTask, viewerId: string) {
  return runOwnerId(task) === viewerId;
}

export function taskRunLabel(badge: TaskRunBadge) {
  const label = TASK_RUN_LABELS[badge.state];
  return badge.state === "needs_you" && badge.approvals > 0 ? `${label} · ${badge.approvals} ${badge.approvals === 1 ? "approval" : "approvals"}` : label;
}

export function taskRunActive(state: TaskRunState) {
  return state === "queued" || state === "working" || state === "needs_you";
}

export function workingFor(since: string | null, now: number) {
  if (!since) return null;
  const minutes = Math.max(1, Math.round((now - new Date(since).getTime()) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function panelHandsOver(panel: { open: boolean; busy: boolean; inThread: boolean; concluding: boolean; handable: boolean }) {
  return panel.open && !panel.busy && !panel.inThread && !panel.concluding && panel.handable;
}
