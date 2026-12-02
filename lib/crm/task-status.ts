import { TASK_STATUSES, type TaskStatus } from "@/lib/crm/types";

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  todo: "To do",
  doing: "Doing",
  waiting: "Waiting",
};

export type TaskColumn = TaskStatus | "done";

export const TASK_COLUMNS: { id: TaskColumn; label: string }[] = [
  ...TASK_STATUSES.map((status) => ({ id: status, label: TASK_STATUS_LABELS[status] })),
  { id: "done", label: "Done" },
];

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function taskStatusLabel(value: unknown) {
  return isTaskStatus(value) ? TASK_STATUS_LABELS[value] : "To do";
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
