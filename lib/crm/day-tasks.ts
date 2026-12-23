import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import { MOVE_DAY_LIMIT, type DayTask, type DayTasks, type MovedTask, type MovedTasks, type TaskDue } from "@/lib/crm/day-view";
import { onDayKeepingKind } from "@/lib/crm/task-time";
import { assertScope } from "@/lib/crm/scopes";
import { canChangeTask } from "@/lib/crm/task-rights";
import { listDayTasks, readTaskInDb, updateTaskInDb } from "@/lib/crm/tasks";
import type { Task, UserActor } from "@/lib/crm/types";
import { actorForTask, workspaceActors } from "@/lib/crm/workspaces";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { isDayKey } from "@/lib/task-repeat";

const FURTHEST_DAYS = 366;

function dayTask(actor: UserActor, task: Task, named: boolean): DayTask {
  return {
    id: task.id,
    title: task.title,
    dueAt: task.dueAt,
    dueHasTime: task.dueHasTime,
    deadline: task.deadline,
    completedAt: task.completedAt,
    status: task.status,
    followUps: task.followUps,
    companyName: task.companyName,
    workspaceName: named ? actor.workspaceName : null,
    canChange: canChangeTask(actor, task),
  };
}

export async function readDayTasks(actor: UserActor, day: string, now = Date.now()): Promise<DayTasks> {
  if (!isDayKey(day)) throw new CrmError("invalid_input", "Choose a valid day.", 400, { field: "date" });
  const today = dayKeyAt(new Date(now));
  const actors = await workspaceActors(actor);
  const read = await Promise.all(actors.map(async (target) => ({ target, found: await listDayTasks(target, day, { left: day === today }) })));
  const named = actors.length > 1;
  const pick = (from: "tasks" | "left") => read.flatMap(({ target, found }) => found[from].map((task) => dayTask(target, task, named)));
  return { tasks: pick("tasks"), left: pick("left") };
}

function dueOf(task: Pick<Task, "dueAt" | "dueHasTime" | "remindMinutes" | "scheduledBy">): TaskDue {
  return { dueAt: task.dueAt, dueHasTime: Boolean(task.dueHasTime && task.dueAt), remindMinutes: task.remindMinutes, scheduledBy: task.scheduledBy };
}

function sameDue(left: TaskDue, right: TaskDue) {
  return left.dueHasTime === right.dueHasTime && (left.dueAt ? new Date(left.dueAt).getTime() : null) === (right.dueAt ? new Date(right.dueAt).getTime() : null);
}

async function moveOne(actor: UserActor, id: string, day: string, now: number): Promise<MovedTask | null> {
  const home = await actorForTask(actor, id);
  return withActor(home, async (db) => {
    await db.query("select id from crm.tasks where id = $1 for update", [id]);
    const task = await readTaskInDb(db, home, id);
    if (!task || task.archivedAt) throw notFound("task");
    if (task.completedAt) return null;
    const kept = onDayKeepingKind(task, day);
    const write = "dueAt" in kept && kept.dueAt && new Date(kept.dueAt).getTime() <= now ? { dueDate: day } : kept;
    const { task: moved } = await updateTaskInDb(db, home, id, write, { operation: "move_task_day", source: "web" });
    return sameDue(dueOf(task), dueOf(moved)) ? null : { id, from: dueOf(task), to: dueOf(moved) };
  });
}

async function eachTask<T>(ids: string[], run: (id: string) => Promise<T | null>) {
  const done: T[] = [];
  let failed = 0;
  let reason: string | null = null;
  for (const id of ids) {
    try {
      const result = await run(id);
      if (result) done.push(result);
    } catch (error) {
      failed += 1;
      if (error instanceof CrmError) reason = error.message;
      else console.error("Couldn't move a task to another day", error);
    }
  }
  return { done, failed, reason };
}

export async function moveTasksToDay(actor: UserActor, ids: string[], day: string, now = Date.now()): Promise<MovedTasks> {
  assertScope(actor.scopes, "tasks:write");
  const today = dayKeyAt(new Date(now));
  if (!isDayKey(day) || day < today || day > shiftDay(today, FURTHEST_DAYS)) {
    throw new CrmError("invalid_input", "Choose today or a later day, within a year.", 400, { field: "day" });
  }
  const wanted = [...new Set(ids.filter(isUuid))].slice(0, MOVE_DAY_LIMIT);
  const { done, failed, reason } = await eachTask(wanted, (id) => moveOne(actor, id, day, now));
  return { moved: done, failed, reason };
}

export async function undoTaskDays(actor: UserActor, moved: MovedTask[]): Promise<{ failed: number }> {
  assertScope(actor.scopes, "tasks:write");
  const byId = new Map(moved.filter((item) => isUuid(item.id)).map((item) => [item.id, item]));
  const { failed } = await eachTask([...byId.keys()].slice(0, MOVE_DAY_LIMIT), async (id) => {
    const { from, to } = byId.get(id)!;
    const home = await actorForTask(actor, id);
    return withActor(home, async (db) => {
      await db.query("select id from crm.tasks where id = $1 for update", [id]);
      const task = await readTaskInDb(db, home, id);
      if (!task || task.archivedAt) throw notFound("task");
      if (task.completedAt || !from.dueAt || !sameDue(dueOf(task), to)) return null;
      const write = from.dueHasTime ? { dueAt: from.dueAt, remindMinutes: from.remindMinutes ?? null, ...(from.scheduledBy ? { scheduledBy: from.scheduledBy } : {}) } : { dueDate: dayKeyAt(new Date(from.dueAt)) };
      await updateTaskInDb(db, home, id, write, { operation: "undo_move_task_day", source: "web" }, { restoring: true });
      return true;
    });
  });
  return { failed };
}
