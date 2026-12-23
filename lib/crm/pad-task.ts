import { createTaskWithClickUp } from "@/lib/crm/clickup";
import { isUuid } from "@/lib/crm/mutate";
import { isReminderMinutes } from "@/lib/crm/reminder-options";
import { deleteReminder } from "@/lib/crm/reminders";
import { deleteSeriesInDb } from "@/lib/crm/task-series";
import { isTaskDuration } from "@/lib/crm/task-time";
import { archiveTaskInDb, getTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { withActor } from "@/lib/crm/context";
import { REMINDER_NOT_REMOVED } from "@/lib/reminders-card";
import type { RepeatInput } from "@/lib/task-repeat";

export { REMINDER_NOT_REMOVED };

export type PadTaskInput = {
  title: string;
  dueAt: string | null;
  deadline?: string | null;
  remindMinutes: number | null;
  companyId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
  clickupListId: string | null;
  ownerId?: string | null;
  durationMinutes?: number | null;
  mailThreadKey?: string | null;
  description?: string | null;
  docIds?: string[];
  repeat?: RepeatInput;
  key?: string;
  fromReminderId?: string | null;
};

export type PadTaskResult = { ok: true; taskId: string; warning?: string; reminderError?: string };

function padLink(value: unknown) {
  return typeof value === "string" && isUuid(value) ? value : null;
}

function padLinks(input: { companyId?: unknown; contactId?: unknown; opportunityId?: unknown }) {
  return Object.fromEntries(
    (["companyId", "contactId", "opportunityId"] as const).flatMap((key) => (input[key] === undefined ? [] : [[key, padLink(input[key])]])),
  ) as { companyId?: string | null; contactId?: string | null; opportunityId?: string | null };
}

export async function addPadTask(user: UserActor, input: PadTaskInput, options: { removeReminder?: typeof deleteReminder } = {}): Promise<PadTaskResult> {
  const due = typeof input.dueAt === "string" && input.dueAt ? input.dueAt : null;
  const timed = Boolean(due && due.includes("T"));
  const reminderId = typeof input.fromReminderId === "string" && input.fromReminderId ? input.fromReminderId : null;
  const created = await createTaskWithClickUp(
    user,
    {
      title: typeof input.title === "string" ? input.title : "",
      ...(timed ? { dueAt: due } : { dueDate: due }),
      ...(typeof input.deadline === "string" && input.deadline ? { deadline: input.deadline } : {}),
      remindMinutes: due && isReminderMinutes(input.remindMinutes) ? input.remindMinutes : null,
      ...(isTaskDuration(input.durationMinutes) ? { durationMinutes: input.durationMinutes } : {}),
      ...padLinks(input),
      ownerId: typeof input.ownerId === "string" && isUuid(input.ownerId) ? input.ownerId : user.userId,
      ...(typeof input.mailThreadKey === "string" && input.mailThreadKey ? { mailThreadKey: input.mailThreadKey } : {}),
      ...(typeof input.description === "string" && input.description.trim() ? { description: input.description } : {}),
      ...(Array.isArray(input.docIds) && input.docIds.length > 0 ? { docIds: input.docIds } : {}),
      priority: "normal",
      ...(input.repeat && typeof input.repeat === "object" ? { repeat: input.repeat } : {}),
    },
    input.clickupListId || null,
    { provenance: { operation: "create_task", source: "web" }, ...(typeof input.key === "string" && isUuid(input.key) ? { idempotencyKey: input.key } : {}) },
  );
  const result: PadTaskResult = {
    ok: true,
    taskId: created.task.id,
    ...(created.clickupError ? { warning: `Saved. ClickUp sync failed and will retry: ${created.clickupError}` } : {}),
  };
  if (!reminderId) return result;
  try {
    await (options.removeReminder ?? deleteReminder)(user, reminderId);
    return result;
  } catch (error) {
    console.error("Removing the reminder after Turn into task failed", error instanceof Error ? error.message : error);
    return { ...result, reminderError: REMINDER_NOT_REMOVED };
  }
}

export async function undoPadTask(user: UserActor, id: string) {
  const task = await getTask(user, id, { direct: true });
  if (task.archivedAt) return;
  const provenance = { operation: "undo_create_task", source: "web" };
  await withActor(user, async (db) => {
    const gone = task.seriesId ? await deleteSeriesInDb(db, user, id, provenance) : (await archiveTaskInDb(db, user, id, provenance)).task;
    if (gone.archivedAt && (gone.clickupTaskId || gone.clickupListId)) await db.query(`update crm.tasks set clickup_sync = clickup_sync || '{"deleteRemote": true}'::jsonb where id = $1`, [gone.id]);
  });
}
