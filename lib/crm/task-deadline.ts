import { dayStartIso, taskDueDay } from "@/lib/crm/task-time";
import { taskDueLabel } from "@/lib/crm/task-views";
import type { Task } from "@/lib/crm/types";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { appTimeZone } from "@/lib/time";

export type DeadlineState = { tone: "neutral" | "amber" | "red"; label: string; short: string; onWhen: boolean };

export function deadlineState(task: Pick<Task, "deadline" | "dueAt">, now: number, timeZone = appTimeZone()): DeadlineState | null {
  const { deadline } = task;
  if (!deadline) return null;
  const today = dayKeyAt(new Date(now), timeZone);
  const when = taskDueDay(task.dueAt, timeZone);
  const missed = deadline < today;
  const day = deadline === today ? "today" : taskDueLabel({ dueAt: dayStartIso(deadline, timeZone) }, now, timeZone);
  const short = `${missed ? "was " : ""}${day}`;
  return {
    tone: missed || passesDeadline(deadline, when) ? "red" : deadline <= shiftDay(today, 1) ? "amber" : "neutral",
    label: `Deadline ${short}`,
    short: `${short[0].toUpperCase()}${short.slice(1)}`,
    onWhen: when === deadline,
  };
}

export function passesDeadline(deadline: string | null | undefined, day: string | null) {
  return Boolean(deadline && day && day > deadline);
}
