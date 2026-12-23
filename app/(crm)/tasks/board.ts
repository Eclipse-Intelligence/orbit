"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import { clickupToken } from "@/lib/clickup";
import { actionError } from "@/lib/companies";
import { CrmError } from "@/lib/crm/errors";
import { pushClickUpTask } from "@/lib/crm/clickup";
import { isUuid } from "@/lib/crm/mutate";
import { taskActivity, type TaskActivityItem } from "@/lib/crm/task-activity";
import { changeTaskChecklist, readTaskChecklist, type ChecklistChange } from "@/lib/crm/task-checklist";
import { setTaskLayout } from "@/lib/crm/task-layout";
import { addTaskColumn, listTaskColumns, moveTaskColumn, removeTaskColumn, renameTaskColumn } from "@/lib/crm/task-columns";
import { TASKS_PATH } from "@/lib/crm/task-views";
import { parkTask } from "@/lib/crm/task-waiting";
import { updateTask } from "@/lib/crm/tasks";
import type { Task, TaskBoardColumn, TaskChecklistItem, TaskLayout, UserActor } from "@/lib/crm/types";
import { taskActorOrError } from "@/lib/crm/workspaces";

const SESSION_ENDED = "Sign in again.";

async function taskActor(id: unknown): Promise<{ actor: UserActor; error?: undefined } | { actor?: undefined; error: string }> {
  const user = await getUserActor();
  if (!user) return { error: SESSION_ENDED };
  return taskActorOrError(user, id);
}

function pushLater(actor: UserActor, id: string) {
  if (!clickupToken()) return;
  try {
    after(async () => {
      try {
        await pushClickUpTask(actor, id);
      } catch (error) {
        console.error("ClickUp push failed", error);
      }
    });
  } catch (error) {
    console.error("ClickUp push failed", error);
  }
}

function refresh() {
  revalidatePath(TASKS_PATH);
  revalidatePath("/calendar");
  revalidatePath("/");
}

export type MoveResult = { task?: Task; error?: string; shown?: boolean };

export async function moveTaskToColumnAction(id: string, columnId: string, options: { reopen?: boolean } = {}): Promise<MoveResult> {
  if (!isUuid(String(id)) || !isUuid(String(columnId))) return { error: "Couldn't move the task. Try again." };
  const user = await getUserActor();
  if (!user) return { error: SESSION_ENDED, shown: true };
  const resolved = await taskActorOrError(user, id);
  if (!resolved.actor) return { error: resolved.error };
  try {
    const result = await updateTask(resolved.actor, id, { column: columnId, ...(options.reopen === true ? { completed: false } : {}) }, { provenance: { operation: "move_task", source: "web" } });
    pushLater(resolved.actor, id);
    refresh();
    return { task: result.body.task };
  } catch (error) {
    if (error instanceof CrmError && (error.status === 403 || error.status === 400 || error.status === 409)) return { error: error.message, shown: true };
    if (error instanceof CrmError) return { error: error.message };
    console.error("Couldn't move the task", error);
    return { error: "Couldn't move the task. Try again." };
  }
}

export async function parkTaskAction(id: string, input: { day: string; onReply: boolean }): Promise<MoveResult> {
  const resolved = await taskActor(id);
  if (!resolved.actor) return { error: resolved.error };
  try {
    const task = await parkTask(resolved.actor, id, { day: String(input?.day), onReply: input?.onReply === true });
    pushLater(resolved.actor, id);
    refresh();
    return { task };
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message, shown: true };
    console.error("Couldn't move the task", error);
    return { error: "Couldn't move the task. Try again." };
  }
}

export type ColumnsResult = { columns?: TaskBoardColumn[]; error?: string };

async function changeColumns(change: (user: UserActor) => Promise<TaskBoardColumn[]>, failed: string): Promise<ColumnsResult> {
  const user = await getUserActor();
  if (!user) return { error: SESSION_ENDED };
  try {
    const columns = await change(user);
    revalidatePath(TASKS_PATH);
    return { columns };
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message };
    console.error(failed, error);
    return { error: failed };
  }
}

export async function addTaskColumnAction(name: string, index?: number): Promise<ColumnsResult> {
  return changeColumns((user) => addTaskColumn(user, { name, index }), "Couldn't add the column. Try again.");
}

export async function renameTaskColumnAction(id: string, name: string): Promise<ColumnsResult> {
  return changeColumns((user) => renameTaskColumn(user, String(id), name), "Couldn't rename the column. Try again.");
}

export async function moveTaskColumnAction(id: string, index: number): Promise<ColumnsResult> {
  return changeColumns((user) => moveTaskColumn(user, String(id), Number(index)), "Couldn't move the column. Try again.");
}

export async function removeTaskColumnAction(id: string): Promise<ColumnsResult> {
  return changeColumns((user) => removeTaskColumn(user, String(id)), "Couldn't remove the column. Try again.");
}

export async function changeTaskChecklistAction(taskId: string, change: ChecklistChange): Promise<{ checklist?: TaskChecklistItem[]; error?: string }> {
  if (!isUuid(String(taskId))) return { error: "Couldn't save. Try again." };
  const resolved = await taskActor(taskId);
  if (!resolved.actor) return { error: resolved.error };
  try {
    const result = await changeTaskChecklist(resolved.actor, taskId, change, { provenance: { operation: "change_task_checklist", source: "web" } });
    refresh();
    return { checklist: result.body.checklist };
  } catch (error) {
    return { error: actionError(error).error ?? "Couldn't save. Try again." };
  }
}

export async function taskPanelExtrasAction(taskId: string): Promise<{ checklist?: TaskChecklistItem[]; activity?: TaskActivityItem[]; columns?: TaskBoardColumn[]; error?: string }> {
  if (!isUuid(String(taskId))) return { error: "Couldn't load the task. Try again." };
  const resolved = await taskActor(taskId);
  if (!resolved.actor) return { error: resolved.error };
  try {
    const checklist = await readTaskChecklist(resolved.actor, taskId);
    const activity = await taskActivity(resolved.actor, taskId);
    const columns = await listTaskColumns(resolved.actor);
    return { checklist, activity, columns };
  } catch (error) {
    return { error: actionError(error).error ?? "Couldn't load the task. Try again." };
  }
}

export async function setTaskLayoutAction(layout: TaskLayout): Promise<{ ok?: true; error?: string }> {
  const user = await getUserActor();
  if (!user) return { error: SESSION_ENDED };
  try {
    await setTaskLayout(user, layout);
    return { ok: true };
  } catch (error) {
    return { error: actionError(error).error ?? "Couldn't save. Try again." };
  }
}
