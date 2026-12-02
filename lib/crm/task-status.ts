import { TASK_STATUSES, type TaskStatus } from "@/lib/crm/types";

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  todo: "To do",
  doing: "Doing",
  waiting: "Waiting",
};

export const DONE_COLUMN = "done";

export const UNKNOWN_TASK_STATUS = "Status is todo, doing or waiting. Send column for another column, by name or id, or completed true to mark it done.";

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function taskStatusLabel(value: unknown) {
  return isTaskStatus(value) ? TASK_STATUS_LABELS[value] : "To do";
}

export function taskColumnLabel(task: { completedAt: string | null; columnName?: string | null; status?: unknown }) {
  if (task.completedAt) return "Done";
  return task.columnName?.trim() || taskStatusLabel(task.status);
}

export function sortByDue<T extends { dueAt: string | null; createdAt: string; id: string }>(tasks: T[]) {
  return [...tasks].sort((left, right) => {
    if (left.dueAt !== right.dueAt) {
      if (!left.dueAt) return 1;
      if (!right.dueAt) return -1;
      const gap = new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime();
      if (gap !== 0) return gap;
    }
    return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
  });
}
