"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import { clickupToken } from "@/lib/clickup";
import { pushClickUpTask } from "@/lib/crm/clickup";
import { moveTasksToDay, undoTaskDays } from "@/lib/crm/day-tasks";
import type { MovedTask, MovedTasks } from "@/lib/crm/day-view";
import { CrmError } from "@/lib/crm/errors";
import { TASKS_PATH } from "@/lib/crm/task-views";
import type { UserActor } from "@/lib/crm/types";
import { actorsForTasks } from "@/lib/crm/workspaces";

const SESSION_ENDED = "Sign in again.";
const MOVE_FAILED = "Couldn't move the tasks. Try again.";
const UNDO_FAILED = "Couldn't undo. Try again.";

function moved(actor: UserActor, ids: string[]) {
  revalidatePath(TASKS_PATH);
  revalidatePath("/calendar");
  revalidatePath("/");
  if (!clickupToken() || ids.length === 0) return;
  try {
    after(async () => {
      try {
        const homes = await actorsForTasks(actor, ids);
        for (const [index, id] of ids.entries()) await pushClickUpTask(homes[index], id);
      } catch (error) {
        console.error("ClickUp push failed", error);
      }
    });
  } catch (error) {
    console.error("ClickUp push failed", error);
  }
}

export async function moveTasksToDayAction(ids: string[], day: string): Promise<(MovedTasks & { error?: undefined }) | { error: string }> {
  const actor = await getUserActor();
  if (!actor) return { error: SESSION_ENDED };
  if (!Array.isArray(ids) || typeof day !== "string") return { error: MOVE_FAILED };
  try {
    const result = await moveTasksToDay(actor, ids, day);
    moved(actor, result.moved.map((item) => item.id));
    return result;
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message };
    console.error("Couldn't move tasks to another day", error);
    return { error: MOVE_FAILED };
  }
}

export async function undoTaskDaysAction(items: MovedTask[]): Promise<{ error?: string }> {
  const actor = await getUserActor();
  if (!actor) return { error: SESSION_ENDED };
  if (!Array.isArray(items) || !items.every((item) => typeof item?.id === "string" && item.from && item.to)) return { error: UNDO_FAILED };
  try {
    const { failed } = await undoTaskDays(actor, items);
    moved(actor, items.map((item) => item.id));
    return failed > 0 ? { error: UNDO_FAILED } : {};
  } catch (error) {
    console.error("Couldn't undo moving tasks", error);
    return { error: UNDO_FAILED };
  }
}
