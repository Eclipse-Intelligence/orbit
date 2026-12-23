import { withActor } from "@/lib/crm/context";
import { memberActor } from "@/lib/crm/conversations";
import { CrmError, notFound } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import { isDayKey } from "@/lib/task-repeat";
import { onDayKeepingKind } from "@/lib/crm/task-time";
import { BRING_BACK_OPERATION, canWatchReplies } from "@/lib/crm/task-parking";
import { readTaskInDb, updateTaskInDb } from "@/lib/crm/tasks";
import type { Task, UserActor, WorkspaceRole } from "@/lib/crm/types";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { query } from "@/lib/db/pool";
import { dayWindow } from "@/lib/time";

const FURTHEST_DAYS = 366;

export async function parkTask(actor: UserActor, id: string, input: { day: string; onReply: boolean }, now = Date.now()): Promise<Task> {
  if (!isUuid(id)) throw notFound("task");
  const today = dayKeyAt(new Date(now));
  if (!isDayKey(input.day) || input.day <= today || input.day > shiftDay(today, FURTHEST_DAYS)) {
    throw new CrmError("invalid_input", "Choose a day after today, within a year.", 400, { field: "day" });
  }
  return withActor(actor, async (db) => {
    await db.query("select id from crm.tasks where id = $1 for update", [id]);
    const task = await readTaskInDb(db, actor, id);
    if (!task || task.archivedAt || task.workspaceId !== actor.workspaceId) throw notFound("task");
    if (task.completedAt) throw new CrmError("invalid_input", "This task is done. Reopen it first.", 400);
    const onReply = input.onReply === true && (canWatchReplies(task, actor.userId) || (task.backOnReply && Boolean(task.contactEmail)));
    await updateTaskInDb(
      db,
      actor,
      id,
      { ...(task.status === "waiting" ? {} : { status: "waiting" as const }), ...onDayKeepingKind(task, input.day) },
      { operation: "park_task", source: "web" },
      { auditExtra: { bringBack: { day: input.day, onReply } } },
    );
    const parked = await db.query(
      `update crm.tasks set back_on_reply = $2, parked_at = case when parked_at is not null and back_on_reply = $2 then parked_at else now() end
       where id = $1`,
      [id, onReply],
    );
    if ((parked.rowCount ?? 0) === 0) throw new CrmError("forbidden", "Only the assignee or the task's creator can change it.", 403);
    return (await readTaskInDb(db, actor, id))!;
  });
}

type ReturningRow = {
  task_id: string;
  workspace_id: string;
  workspace_name: string;
  user_id: string;
  role: WorkspaceRole;
  email: string | null;
  full_name: string | null;
  replied_at: Date | string | null;
};

async function bringBack(actor: UserActor, row: ReturningRow, now: number) {
  return withActor(actor, async (db) => {
    const locked = await db.query("select id from crm.tasks where id = $1 and parked_at is not null and completed_at is null and archived_at is null for update", [row.task_id]);
    if (locked.rowCount === 0) return false;
    const task = await readTaskInDb(db, actor, row.task_id);
    if (!task) return false;
    const today = dayKeyAt(new Date(now));
    const kept = onDayKeepingKind(task, today);
    const due = "dueAt" in kept && kept.dueAt && Date.parse(kept.dueAt) <= now ? { dueDate: today } : kept;
    const repliedAt = row.replied_at ? new Date(row.replied_at).toISOString() : null;
    await updateTaskInDb(
      db,
      actor,
      task.id,
      { status: "todo", ...(task.dueDate === today ? {} : due) },
      { operation: BRING_BACK_OPERATION, source: "background" },
      { auditExtra: { cameBack: { repliedAt, name: repliedAt ? (task.contactFirstName ?? task.contactName) : null } } },
    );
    await db.query("update crm.tasks set follow_ups = follow_ups + 1, returned_at = $2, returned_on_reply = $3 where id = $1", [task.id, repliedAt ?? new Date(now).toISOString(), Boolean(repliedAt)]);
    return true;
  });
}

export async function bringBackWaiting(options: { deadline: number; now?: number; limit?: number }) {
  const now = options.now ?? Date.now();
  const found = await query<ReturningRow>("select * from private.tasks_to_bring_back($1, $2)", [dayWindow(new Date(now)).end.toISOString(), options.limit ?? 200]);
  let returned = 0;
  let failed = 0;
  for (const row of found.rows) {
    if (Date.now() > options.deadline) break;
    try {
      if (await bringBack(memberActor(row), row, now)) returned += 1;
    } catch (error) {
      failed += 1;
      console.error("Bringing a task back failed", row.task_id, error instanceof Error ? error.name : "unknown");
    }
  }
  return { due: found.rows.length, returned, failed };
}
