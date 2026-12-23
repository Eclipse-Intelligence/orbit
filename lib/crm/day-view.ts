import { clockLabel, taskDueDay, taskDueEnd } from "@/lib/crm/task-time";
import type { Task } from "@/lib/crm/types";
import { shortDay } from "@/lib/docs/format";
import { addWorkingDays, dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { appTimeZone, zonedParts } from "@/lib/time";

export const MOVE_DAY_LIMIT = 200;
export const LEFT_SHOWN = 5;
export const LEFT_FULL = 8;
const EVENING_HOUR = 17;

export type DayTask = Pick<Task, "id" | "title" | "dueAt" | "dueHasTime" | "deadline" | "completedAt" | "status" | "followUps" | "companyName"> & {
  workspaceName: string | null;
  canChange: boolean;
};

export type DayTasks = { tasks: DayTask[]; left: DayTask[] };

export type TaskDue = { dueAt: string | null; dueHasTime: boolean; remindMinutes?: number | null; scheduledBy?: Task["scheduledBy"] };
export type MovedTask = { id: string; from: TaskDue; to: TaskDue };
export type MovedTasks = { moved: MovedTask[]; failed: number; reason: string | null };

export type DayMeeting = { id: string; title: string; start: string; end: string; href: string };

export type DayPlan = DayTasks & { meetings: DayMeeting[] };

export type DayRow = { key: string; clock: string | null; at: number } & ({ meeting: DayMeeting; past: boolean; task?: undefined } | { task: DayTask; meeting?: undefined });

export type DayView = {
  heading: string;
  rows: DayRow[];
  left: { heading: string; tasks: DayTask[]; moveTo: { day: string; label: string } } | null;
};

function plural(count: number, one: string) {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

export function changedPlan(plan: DayPlan, change: (task: DayTask) => DayTask, day: string, isToday: boolean, timeZone = appTimeZone()): DayPlan {
  const tasks = [...plan.tasks, ...plan.left].map(change);
  const behind = (task: DayTask) => isToday && !task.completedAt && (taskDueDay(task.dueAt, timeZone) ?? day) < day;
  return { ...plan, tasks: tasks.filter((task) => !behind(task)), left: tasks.filter(behind) };
}

export function nextDayChoice(today: string) {
  const day = addWorkingDays(today, 1);
  const tomorrow = day === shiftDay(today, 1);
  return { day, label: tomorrow ? "Tomorrow" : shortDay(day), inSentence: tomorrow ? "tomorrow" : shortDay(day) };
}

function headingFor(meetings: number, tasks: DayTask[]) {
  const done = tasks.filter((task) => task.completedAt).length;
  return [
    meetings > 0 ? plural(meetings, "meeting") : null,
    tasks.length > 0 ? (done > 0 ? `${done} of ${plural(tasks.length, "task")} done` : plural(tasks.length, "task")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

function byDue(left: DayTask, right: DayTask) {
  return new Date(left.dueAt ?? 0).getTime() - new Date(right.dueAt ?? 0).getTime();
}

export function dayView(input: { day: string; meetings: DayMeeting[]; tasks: DayTask[]; left: DayTask[]; now: number }, timeZone = appTimeZone()): DayView {
  const { day, meetings, now } = input;
  const today = dayKeyAt(new Date(now), timeZone);
  const isToday = day === today;
  const evening = isToday && zonedParts(new Date(now), timeZone).hour >= EVENING_HOUR;
  const older = isToday ? input.left.filter((task) => !task.completedAt).sort((left, right) => byDue(right, left)) : [];
  const leftNow = (task: DayTask) => !task.completedAt && (!task.dueHasTime || (taskDueEnd(task, timeZone) ?? 0) <= now);
  const box = evening ? [...input.tasks.filter(leftNow).sort(byDue), ...older] : older;
  const boxed = new Set(box.map((task) => task.id));
  const shown = input.tasks.filter((task) => !boxed.has(task.id));
  const timed = (task: DayTask) => Boolean(task.dueAt && task.dueHasTime && taskDueDay(task.dueAt, timeZone) === day);
  const rows = [
    ...meetings.map((meeting): DayRow => {
      const at = new Date(meeting.start).getTime();
      return { key: `meeting-${meeting.id}`, clock: clockLabel(meeting.start, timeZone), at, meeting, past: isToday && new Date(meeting.end).getTime() <= now };
    }),
    ...shown.map((task): DayRow => {
      const at = timed(task) ? new Date(task.dueAt!).getTime() : Infinity;
      return { key: `task-${task.id}`, clock: timed(task) ? clockLabel(task.dueAt!, timeZone) : null, at, task };
    }),
  ].sort((left, right) => {
    if (left.at !== right.at) return left.at < right.at ? -1 : 1;
    return Number(Boolean(left.task?.completedAt)) - Number(Boolean(right.task?.completedAt));
  });
  const next = nextDayChoice(today);
  const yesterday = shiftDay(today, -1);
  const allYesterday = box.every((task) => taskDueDay(task.dueAt, timeZone) === yesterday);
  return {
    heading: headingFor(meetings.length, evening ? [...shown, ...box] : shown) || (isToday && box.length > 0 ? "No tasks today" : ""),
    rows,
    left:
      box.length === 0
        ? null
        : evening
          ? { heading: `${box.length} left today`, tasks: box, moveTo: { day: next.day, label: `Move all to ${next.inSentence}` } }
          : { heading: `${box.length} left from ${allYesterday ? "yesterday" : "earlier"}`, tasks: box, moveTo: { day: today, label: "Move all to today" } },
  };
}
