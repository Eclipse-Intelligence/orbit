import type { RunVia, TaskRunBadge, TaskRunOutcome, TaskRunState, TaskRunView } from "@/lib/assistant/task-run";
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

export const RUN_OUTCOME_LABELS: Record<TaskRunOutcome, string> = {
  done: "Finished",
  failed: "Couldn't finish",
  stopped: "Stopped",
  expired: "Mac didn't pick it up",
  lost: "Mac stopped answering",
};

export const RUN_VIA_LABELS: Record<RunVia, string> = {
  panel: "Handed over",
  discussion: "Mentioned in the discussion",
  assistant: "Asked in the assistant",
  repeats: "Repeats",
  carried_on: "Carried on",
};

export const UPDATE_FOR_TASKS = "Update Orbit Agent on your Mac to hand it tasks.";

export const MAC_NOT_RUNNING = "Orbit Agent on your Mac isn't running. It starts when your Mac is back.";

export const MAC_NOT_RUNNING_RESUMES = "Orbit Agent on your Mac isn't running. It carries on when your Mac is back.";

export const ORBIT_AGENT_FOR = "Orbit Agent";

export const WRITING_STEP = "Writing";

export const AGENT_CANCEL_HINT = "Mention Orbit Agent to cancel the waiting step, with your comment as the reason.";

export const AGENT_CARRY_ON_HINT = "Mention Orbit Agent to carry on with your comment.";

export const SUMMARY_PART_MAX = 10_000;

export const SUMMARY_TEXT_MAX = 100_000;

export const SUMMARY_TOO_LONG = `Keep it to ${SUMMARY_TEXT_MAX.toLocaleString("en-GB")} characters.`;

function cutAt(text: string, max: number) {
  if (text.length <= max) return text.length;
  for (const breaker of ["\n\n", "\n", ". ", " "]) {
    const at = text.lastIndexOf(breaker, max - breaker.length);
    if (at > max / 2) return at + breaker.length;
  }
  return max;
}

export function summaryParts(text: string, max = SUMMARY_PART_MAX) {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > 0) {
    const at = cutAt(rest, max);
    const part = rest.slice(0, at).trim();
    if (part) parts.push(part);
    rest = rest.slice(at).trim();
  }
  return parts;
}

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

export function inLine(line: number) {
  if (line <= 1) return "next in line";
  const tens = line % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : line % 10 === 1 ? "st" : line % 10 === 2 ? "nd" : line % 10 === 3 ? "rd" : "th";
  return `${line}${suffix} in line`;
}

export function taskRunLabel(badge: TaskRunBadge & { line?: number | null }) {
  const label = TASK_RUN_LABELS[badge.state];
  if (badge.state === "queued" && badge.line) return `${label} · ${inLine(badge.line)}`;
  return badge.state === "needs_you" && badge.approvals > 0 ? `${label} · ${badge.approvals} ${badge.approvals === 1 ? "approval" : "approvals"}` : label;
}

export function taskRunActive(state: TaskRunState) {
  return state === "queued" || state === "working" || state === "needs_you";
}

export function queuedNote(run: Pick<TaskRunView, "state" | "agentOutdated" | "macRunning" | "resumes">) {
  if (run.state !== "queued") return null;
  if (run.agentOutdated) return UPDATE_FOR_TASKS;
  if (run.macRunning) return null;
  return run.resumes ? MAC_NOT_RUNNING_RESUMES : MAC_NOT_RUNNING;
}

type AgentLineRun = Pick<TaskRunView, "state" | "agentOutdated" | "macRunning" | "resumes" | "step" | "reason" | "offerId"> & { cards: unknown[]; output: unknown };

export function agentLine(state: TaskAgentState | null, run: AgentLineRun | null): { state: TaskRunState; waits: boolean; note: string | null } | null {
  const waits = Boolean(run && (run.output || (run.state === "needs_you" && run.cards.length > 0) || (run.state === "looks_done" && run.offerId)));
  const shown = state ?? (waits ? "done" : null);
  if (!shown || (shown === "stopped" && !waits)) return null;
  const step = run?.state === "working" && run.step ? `${run.step}…` : null;
  return { state: shown, waits, note: run ? (queuedNote(run) ?? step ?? run.reason) : null };
}

export function workingFor(since: string | null, now: number) {
  if (!since) return null;
  const minutes = Math.max(1, Math.round((now - new Date(since).getTime()) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function panelHandsOver(panel: { open: boolean; busy: boolean; inThread: boolean; concluding: boolean; handable: boolean }) {
  return panel.open && !panel.busy && !panel.inThread && !panel.concluding && panel.handable;
}

export function rowHandable(task: RunTask & { completedAt: string | null; archivedAt: string | null; withAgent?: { state: TaskAgentState } | null }, viewerId: string, completed: boolean) {
  return !completed && !task.completedAt && !task.archivedAt && seesTaskRun(task, viewerId) && !(task.withAgent && taskRunActive(task.withAgent.state));
}
