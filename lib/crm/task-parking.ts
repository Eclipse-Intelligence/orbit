import { snoozeDetail } from "@/lib/crm/task-snooze";
import { clockLabel, dayStartIso, taskDueDay } from "@/lib/crm/task-time";
import { taskDueLabel } from "@/lib/crm/task-views";
import type { Task } from "@/lib/crm/types";
import { addWorkingDays, dayKeyAt, nextWorkingDay, shiftDay, weekday } from "@/lib/crm/working-days";
import { appTimeZone } from "@/lib/time";

export const BRING_BACK_OPERATION = "bring_back_task";

export type BringBackChoice = { id: string; day: string; label: string; detail: string };

type Named = Pick<Task, "contactFirstName" | "contactName">;

export function isParked(task: Pick<Task, "parkedAt" | "completedAt">) {
  return Boolean(task.parkedAt) && !task.completedAt;
}

export function canWatchReplies(task: Pick<Task, "contactEmail" | "backOnReply" | "ownerId" | "createdByUserId">, userId: string) {
  return Boolean(task.contactEmail || task.backOnReply) && (task.ownerId ?? task.createdByUserId) === userId;
}

export function replierName(task: Named) {
  return task.contactFirstName ?? task.contactName ?? "they";
}

export function whenRepliesLabel(task: Named) {
  return task.contactFirstName || task.contactName ? `When ${replierName(task)} replies` : "When they reply";
}

export function bringBackChoices(now: Date, timeZone = appTimeZone()): BringBackChoice[] {
  const today = dayKeyAt(now, timeZone);
  const next = addWorkingDays(today, 1);
  const week = nextWorkingDay(shiftDay(today, (8 - weekday(today)) % 7 || 7));
  const fortnight = nextWorkingDay(shiftDay(today, 14));
  const choice = (id: string, label: string, day: string) => ({ id, label, day, detail: snoozeDetail(dayStartIso(day, timeZone), false, now.getTime(), timeZone) });
  return [
    choice("tomorrow", next === shiftDay(today, 1) ? "Tomorrow" : "Next working day", next),
    ...(week === next ? [] : [choice("next-week", "Next week", week)]),
    choice("two-weeks", "In two weeks", fortnight),
  ];
}

export function backLabel(task: Pick<Task, "parkedAt" | "completedAt" | "dueAt" | "backOnReply" | "contactEmail">, now: number, timeZone = appTimeZone()) {
  if (!isParked(task) || !task.dueAt) return null;
  return `Back ${taskDueLabel({ dueAt: task.dueAt }, now, timeZone)}${task.backOnReply && task.contactEmail ? " or on reply" : ""}`;
}

export function repliedLabel(task: Named & Pick<Task, "returnedAt" | "returnedOnReply" | "completedAt" | "status">, now: number, timeZone = appTimeZone()) {
  if (!task.returnedAt || !task.returnedOnReply || task.completedAt || task.status === "waiting") return null;
  const name = task.contactFirstName ?? task.contactName;
  if (!name) return null;
  const today = taskDueDay(task.returnedAt, timeZone) === dayKeyAt(new Date(now), timeZone);
  return `${name} replied ${today ? clockLabel(task.returnedAt, timeZone) : taskDueLabel({ dueAt: task.returnedAt }, now, timeZone)}`;
}

export function followUpLabel(task: Pick<Task, "followUps" | "completedAt" | "status">) {
  return task.followUps > 0 && !task.completedAt && task.status !== "waiting" ? `Follow-up ${task.followUps}` : null;
}
