import type { PadRepeat } from "@/lib/task-pad";

export const ADD_TASK_EVENT = "orbit:add-task";

export type AddTaskSeed = { title: string; link: { label: string; href: string } | null; start?: { due: string | null; durationMinutes: number | null; repeat: PadRepeat | null } };

export function addTask(seed: AddTaskSeed) {
  const event = new CustomEvent<AddTaskSeed>(ADD_TASK_EVENT, { detail: seed, cancelable: true });
  return !window.dispatchEvent(event);
}

export const ADDED_EVENT = "orbit:added";

export type AddedNotice = { message: string; href?: string; undo?: () => Promise<string | null> };

export function showAdded(notice: AddedNotice) {
  window.dispatchEvent(new CustomEvent<AddedNotice>(ADDED_EVENT, { detail: notice }));
}
