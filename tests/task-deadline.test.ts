import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { readAddLine } from "@/lib/reminders-card";
import { snoozeTask } from "@/lib/crm/action-needed";
import { moveTasksToDay, readDayTasks, undoTaskDays } from "@/lib/crm/day-tasks";
import { scheduleTasks } from "@/lib/crm/plan-schedule";
import { addPadTask } from "@/lib/crm/pad-task";
import { deadlineState } from "@/lib/crm/task-deadline";
import { createTaskFromApi, deleteSeries, updateTaskFromApi } from "@/lib/crm/task-series";
import { createTask, getTask, placeTask, updateTask } from "@/lib/crm/tasks";
import type { Task, TaskWrite, UserActor } from "@/lib/crm/types";
import { undoAuditEvent } from "@/lib/crm/undo";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { readTaskLine } from "@/lib/task-line";
import { movedMessage, padReading, parseTaskText, parseTaskWithDeadline } from "@/lib/task-pad";
import { createUser, resetDatabase } from "./helpers";

const WEB = { operation: "test", source: "web" };
const today = dayKeyAt(new Date());
const inDays = (days: number) => shiftDay(today, days);

let mark: UserActor;

before(async () => {
  await resetDatabase();
  mark = await createUser("mark@deadline.test", "Mark Ridgeon");
});

after(async () => {
  await getPool().end();
  await getAdminPool().end();
});

async function make(input: Partial<TaskWrite>) {
  return (await createTask(mark, { title: "Send the proposal", ...input })).body.task;
}

async function change(task: Task, input: TaskWrite) {
  return (await updateTask(mark, task.id, input)).body.task;
}

async function lastEvent(task: Task) {
  const found = await getAdminPool().query<{ id: string }>("select id from crm.audit_events where entity_id = $1 order by created_at desc, id desc limit 1", [task.id]);
  return found.rows[0].id;
}

describe("a deadline always has a day to do it", () => {
  it("runs its migration twice and keeps the rule in the database", async () => {
    const sql = readFileSync("supabase/migrations/20270418100000_task_deadline.sql", "utf8");
    await getAdminPool().query(sql);
    await getAdminPool().query(sql);
    const task = await make({ dueDate: inDays(1), deadline: inDays(3) });
    await assert.rejects(getAdminPool().query("update crm.tasks set due_at = null where id = $1", [task.id]), /tasks_deadline_needs_due/);
  });

  it("keeps both days, and plans the task for its deadline when no day is given", async () => {
    const both = await make({ dueDate: inDays(1), deadline: inDays(3) });
    assert.deepEqual([both.dueDate, both.deadline], [inDays(1), inDays(3)]);
    const only = await make({ deadline: inDays(3) });
    assert.deepEqual([only.dueDate, only.dueHasTime, only.deadline], [inDays(3), false, inDays(3)]);
    const later = await change(await make({}), { deadline: inDays(4) });
    assert.deepEqual([later.dueDate, later.deadline], [inDays(4), inDays(4)]);
  });

  it("goes back to the deadline day when its day is cleared, dropping the time and reminder", async () => {
    const task = await make({ dueAt: `${inDays(1)}T15:00`, remindMinutes: 15, deadline: inDays(3) });
    const cleared = await change(task, { dueAt: null, remindMinutes: null });
    assert.deepEqual([cleared.dueDate, cleared.dueHasTime, cleared.remindMinutes, cleared.deadline], [inDays(3), false, null, inDays(3)]);
    const gone = await change(cleared, { dueDate: null, deadline: null });
    assert.deepEqual([gone.dueAt, gone.deadline], [null, null]);
  });

  it("leaves the day alone when the deadline is changed or removed", async () => {
    const task = await make({ dueDate: inDays(1), deadline: inDays(3) });
    assert.equal((await change(task, { deadline: inDays(5) })).dueDate, inDays(1));
    const removed = await change(task, { deadline: null });
    assert.deepEqual([removed.dueDate, removed.deadline], [inDays(1), null]);
  });

  it("takes a day only", async () => {
    await assert.rejects(make({ deadline: `${inDays(1)}T15:00` }), /deadline takes a day/);
    await assert.rejects(make({ deadline: "2027-02-30" }));
  });
});

describe("moving a task never moves its deadline", () => {
  const movers: [string, (task: Task) => Promise<unknown>][] = [
    ["a new day", (task) => change(task, { dueDate: inDays(5) })],
    ["Remind me", (task) => snoozeTask(mark, task.id, new Date(Date.now() + 5 * 86_400_000).toISOString())],
    ["the daily note", (task) => moveTasksToDay(mark, [task.id], inDays(5))],
    ["a calendar drag", (task) => placeTask(mark, task.id, { at: `${inDays(5)}T10:00:00.000Z`, durationMinutes: 30 })],
  ];
  for (const [name, move] of movers) {
    it(`keeps it after ${name}`, async () => {
      const task = await make({ dueDate: inDays(2), deadline: inDays(3) });
      await move(task);
      const moved = await getTask(mark, task.id);
      assert.notEqual(moved.dueAt, task.dueAt);
      assert.equal(moved.deadline, inDays(3));
    });
  }

  it("keeps it after Plan", async () => {
    const task = await make({ dueDate: "2038-03-03", deadline: "2038-03-04" });
    await scheduleTasks(mark, [{ taskId: task.id, at: "2038-03-03T11:00:00.000Z", durationMinutes: 30 }], { mode: "agent", provenance: WEB, now: Date.parse("2038-03-02T09:00:00Z") });
    const placed = await getTask(mark, task.id);
    assert.deepEqual([placed.dueAt, placed.deadline], ["2038-03-03T11:00:00.000Z", "2038-03-04"]);
  });

  it("is read by the daily note, whose Undo leaves it too", async () => {
    const task = await make({ dueDate: today, deadline: inDays(1) });
    assert.equal((await readDayTasks(mark, today)).tasks.find((item) => item.id === task.id)?.deadline, inDays(1));
    const { moved } = await moveTasksToDay(mark, [task.id], inDays(4));
    await undoTaskDays(mark, moved);
    const back = await getTask(mark, task.id);
    assert.deepEqual([back.dueDate, back.deadline], [today, inDays(1)]);
  });
});

describe("undoing", () => {
  it("puts back a deadline, and a day moved past it", async () => {
    const task = await make({ dueDate: inDays(1), deadline: inDays(3) });
    await change(task, { deadline: inDays(6) });
    await undoAuditEvent(mark, await lastEvent(task), WEB);
    assert.equal((await getTask(mark, task.id)).deadline, inDays(3));
    await change(task, { dueDate: inDays(5) });
    await undoAuditEvent(mark, await lastEvent(task), WEB);
    const back = await getTask(mark, task.id);
    assert.deepEqual([back.dueDate, back.deadline], [inDays(1), inDays(3)]);
  });

  it("takes off the day a deadline brought with it", async () => {
    const task = await make({});
    await change(task, { deadline: inDays(3) });
    await undoAuditEvent(mark, await lastEvent(task), WEB);
    const back = await getTask(mark, task.id);
    assert.deepEqual([back.dueAt, back.deadline], [null, null]);
  });
});

describe("repeating tasks have no deadline", () => {
  it("refuses one on a repeat, and a repeat on one", async () => {
    const repeating = (await createTaskFromApi(mark, { title: "Weekly report", dueDate: inDays(1), repeat: { every: "week" } })).body.task;
    await assert.rejects(change(repeating, { deadline: inDays(3) }), /Repeating tasks have no deadline/);
    await assert.rejects(updateTaskFromApi(mark, { taskId: repeating.id }, { deadline: inDays(3), repeatScope: "all" }), /Repeating tasks have no deadline/);
    await assert.rejects(createTaskFromApi(mark, { title: "Both", deadline: inDays(3), repeat: { every: "week" } }), /Repeating tasks have no deadline/);
    const task = await make({ dueDate: inDays(1), deadline: inDays(3) });
    await assert.rejects(updateTaskFromApi(mark, { taskId: task.id }, { repeat: { every: "week" } }), /Remove the deadline first/);
    const swapped = (await updateTaskFromApi(mark, { taskId: task.id }, { deadline: null, repeat: { every: "week" } })).body.task;
    assert.ok(swapped.repeat?.current && swapped.deadline === null);
  });

  it("won't undo a stopped repeat while its task has a deadline", async () => {
    const repeating = (await createTaskFromApi(mark, { title: "Weekly review", dueDate: inDays(1), repeat: { every: "week" } })).body.task;
    await updateTaskFromApi(mark, { taskId: repeating.id }, { repeat: null });
    const stopped = await lastEvent(repeating);
    await change(repeating, { deadline: inDays(3) });
    await assert.rejects(undoAuditEvent(mark, stopped, WEB), /remove the deadline first/);
    await change(repeating, { deadline: null });
    await undoAuditEvent(mark, stopped, WEB);
    assert.equal((await updateTaskFromApi(mark, { taskId: repeating.id }, { repeatScope: "all", title: "Weekly review again" })).body.task.repeat?.ended, false);
  });

  it("undoes a deleted repeat that had already stopped, deadline and all", async () => {
    const repeating = (await createTaskFromApi(mark, { title: "Weekly sum", dueDate: inDays(1), repeat: { every: "week" } })).body.task;
    const stopped = (await updateTaskFromApi(mark, { taskId: repeating.id }, { repeat: null, deadline: inDays(3) })).body.task;
    await deleteSeries(mark, repeating.id, { provenance: WEB });
    const deleted = await getAdminPool().query<{ id: string }>("select id from crm.audit_events where event_type = 'task_series.deleted' order by created_at desc limit 1");
    await undoAuditEvent(mark, deleted.rows[0].id, WEB);
    const back = (await getTask(mark, repeating.id))!;
    assert.deepEqual([back.deadline, back.repeat?.stopped, back.archivedAt], [stopped.deadline, true, null]);
  });

  it("keeps a stopped repeat stopped when its last one is reopened with a deadline", async () => {
    const repeating = (await createTaskFromApi(mark, { title: "One more", dueDate: inDays(1), repeat: { every: "week", ends: { after: 1 } } })).body.task;
    assert.equal(repeating.repeat?.stopped, false);
    await updateTaskFromApi(mark, { taskId: repeating.id }, { repeat: null, deadline: inDays(3) });
    await change(repeating, { completed: true });
    await change(repeating, { completed: false });
    const open = (await getTask(mark, repeating.id))!;
    assert.deepEqual([open.deadline, open.repeat?.stopped], [inDays(3), true]);
    assert.equal((await change(repeating, { deadline: null })).deadline, null);
  });

  it("allows one once the repeat has stopped", async () => {
    const repeating = (await createTaskFromApi(mark, { title: "Weekly call", dueDate: inDays(1), repeat: { every: "week" } })).body.task;
    const stopped = (await updateTaskFromApi(mark, { taskId: repeating.id }, { repeat: null, deadline: inDays(3) })).body.task;
    assert.equal(stopped.deadline, inDays(3));
  });
});

describe("typing two dates", () => {
  const now = new Date("2027-01-13T10:00:00Z");
  const read = (text: string) => {
    const parsed = parseTaskWithDeadline(text, now);
    return [padReading(text, parsed, null, []).title, parsed.due, parsed.deadline];
  };

  const phrases: [string, string, string | null, string | null][] = [
    ["Send the proposal by Friday", "Send the proposal", "2027-01-15", "2027-01-15"],
    ["Send the proposal tomorrow by Friday", "Send the proposal", "2027-01-14", "2027-01-15"],
    ["Send the contract tomorrow, by Friday", "Send the contract", "2027-01-14", "2027-01-15"],
    ["By Friday, send the contract tomorrow", "send the contract", "2027-01-14", "2027-01-15"],
    ["Draft the deck tomorrow, due by Friday", "Draft the deck", "2027-01-14", "2027-01-15"],
    ["Draft the deck Thursday 3pm by Friday", "Draft the deck", "2027-01-14T15:00", "2027-01-15"],
    ["Draft the deck Monday by Friday", "Draft the deck", "2027-01-18", "2027-01-22"],
    ["Draft the deck tomorrow by 22 January", "Draft the deck", "2027-01-14", "2027-01-22"],
    ["Send the deck 26 January by Friday", "Send the deck", "2027-01-26", "2027-01-29"],
    ["Draft the deck tomorrow by Friday 22 January", "Draft the deck", "2027-01-14", "2027-01-22"],
    ["Draft the deck tomorrow by 3 Feb 2028", "Draft the deck", "2027-01-14", "2028-02-03"],
    ["Pay the invoice today by tomorrow", "Pay the invoice", "2027-01-13", "2027-01-14"],
    ["Draft the deck by Friday 5pm", "Draft the deck", "2027-01-15T17:00", "2027-01-15"],
    ["Draft the deck by Friday next week", "Draft the deck", "2027-01-22", "2027-01-22"],
    ["Draft the deck by next week", "Draft the deck", "2027-01-18", null],
    ["Draft the deck tomorrow", "Draft the deck", "2027-01-14", null],
    ["Send notes [[Plan by Friday]] tomorrow", "Send notes [[Plan by Friday]]", "2027-01-14", null],
    ["Weekly report by Friday every week", "Weekly report", "2027-01-15", null],
  ];
  for (const [text, title, due, deadline] of phrases) {
    it(`reads “${text}”`, () => assert.deepEqual(read(text), [title, due, deadline]));
  }

  it("still asks when the words could mean something else", () => {
    for (const text of ["Draft the deck by 5pm", "Draft the deck by Friday or Monday", "Book the cab tomorrow by Friday noon", "Ring Jo Monday by Friday at 5pm", "Draft the deck by Friday tomorrow?", "Book flights by Friday for the trip on 3 March", "Jane to send the deck by Friday, chase Monday"]) {
      const parsed = parseTaskWithDeadline(text, now);
      assert.deepEqual([parsed.unsure, parsed.deadline], [true, null], text);
      assert.deepEqual(parsed, { ...parseTaskText(text, now), deadline: null });
    }
  });

  it("marks both dates and keeps the reminder with the first", () => {
    const text = "Send it tomorrow at 9am by Friday remind me 1 hour before";
    const parsed = parseTaskWithDeadline(text, now);
    assert.deepEqual([parsed.due, parsed.remindMinutes, parsed.deadline], ["2027-01-14T09:00", 60, "2027-01-15"]);
    assert.ok(parsed.marks.every((mark, index) => index === 0 || mark.start >= parsed.marks[index - 1].end));
    assert.ok(parsed.marks.some((mark) => text.slice(mark.start, mark.end) === "by Friday"));
  });

  it("carries the deadline from ⌘K and the add box into the task", async () => {
    const line = readTaskLine("Send the proposal tomorrow by Friday", null, now);
    assert.deepEqual([line?.input.dueAt, line?.input.deadline], ["2027-01-14", "2027-01-15"]);
    const saved = await addPadTask(mark, { title: "Send it", dueAt: inDays(1), deadline: inDays(2), remindMinutes: null, clickupListId: null });
    assert.equal((await getTask(mark, saved.taskId)).deadline, inDays(2));
  });

  it("leaves reminders reading one date", () => {
    assert.equal(readAddLine("Ring the bank by Friday", { kept: [] }, now)?.due, "2027-01-15");
  });
});

describe("the flag", () => {
  const now = Date.parse("2027-01-13T10:00:00Z");
  const flag = (when: string, deadline: string) => deadlineState({ dueAt: `${when}T00:00:00.000Z`, deadline }, now);

  it("is grey, then amber the day before, then red once missed or planned past", () => {
    assert.deepEqual(flag("2027-01-14", "2027-01-15"), { tone: "neutral", label: "Deadline Fri 15 Jan", short: "Fri 15 Jan", onWhen: false });
    assert.equal(flag("2027-01-13", "2027-01-14")?.tone, "amber");
    assert.deepEqual(flag("2027-01-13", "2027-01-13"), { tone: "amber", label: "Deadline today", short: "Today", onWhen: true });
    assert.deepEqual(flag("2027-01-11", "2027-01-12"), { tone: "red", label: "Deadline was Tue 12 Jan", short: "Was Tue 12 Jan", onWhen: false });
    assert.equal(flag("2027-01-22", "2027-01-20")?.tone, "red");
    assert.equal(deadlineState({ dueAt: null, deadline: null }, now), null);
  });

  it("says when Remind me goes past it", () => {
    const saved = { dueAt: "2027-01-18T00:00:00.000Z", dueHasTime: false };
    assert.equal(movedMessage({ dueHasTime: false, ownerName: "Mark", deadline: "2027-01-15" }, saved.dueAt, saved, now), "Due Mon, after its deadline.");
    assert.equal(movedMessage({ dueHasTime: false, ownerName: "Mark", deadline: "2027-01-18" }, saved.dueAt, saved, now), "Due Mon.");
  });
});
