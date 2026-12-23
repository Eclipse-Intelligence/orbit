import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { moveTasksToDay, readDayTasks, undoTaskDays } from "@/lib/crm/day-tasks";
import { changedPlan, dayView, nextDayChoice, type DayMeeting, type DayTask } from "@/lib/crm/day-view";
import { scopesForRole } from "@/lib/crm/scopes";
import { wallInstant } from "@/lib/crm/task-time";
import { completeTask, createTask, getTask } from "@/lib/crm/tasks";
import type { TaskWrite, UserActor } from "@/lib/crm/types";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { getAdminPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

function at(day: string, hour: number, minute = 0) {
  return new Date(wallInstant(day, hour, minute)).toISOString();
}

function row(id: string, input: Partial<DayTask> = {}): DayTask {
  return { id, title: id, dueAt: at("2026-11-18", 0), dueHasTime: false, deadline: null, completedAt: null, status: "todo", followUps: 0, companyName: null, workspaceName: null, canChange: true, ...input };
}

function meeting(id: string, start: string, end: string): DayMeeting {
  return { id, title: id, start, end, href: "/calendar" };
}

describe("the day as shown on the daily note", () => {
  const day = "2026-11-18";
  const meetings = [meeting("review", at(day, 11), at(day, 12)), meeting("stand-up", at(day, 9, 30), at(day, 10))];
  const keys = (view: ReturnType<typeof dayView>) => view.rows.map((item) => item.key);

  it("lists meetings and timed tasks in order, then the rest, with what was left on top in the morning", () => {
    const view = dayView({
      day,
      meetings,
      tasks: [row("pricing"), row("call", { dueAt: at(day, 14), dueHasTime: true })],
      left: [row("old", { dueAt: at("2026-11-17", 0) })],
      now: Date.parse(at(day, 8)),
    });
    assert.equal(view.heading, "2 meetings, 2 tasks");
    assert.deepEqual(keys(view), ["meeting-stand-up", "meeting-review", "task-call", "task-pricing"]);
    assert.deepEqual(view.rows.map((item) => item.clock), ["09:30", "11:00", "14:00", null]);
    assert.equal(view.left?.heading, "1 left from yesterday");
    assert.deepEqual(view.left?.moveTo, { day, label: "Move all to today" });
  });

  it("says earlier when something is older than yesterday, newest first", () => {
    const view = dayView({
      day,
      meetings: [],
      tasks: [],
      left: [row("older", { dueAt: at("2026-11-10", 0) }), row("old", { dueAt: at("2026-11-17", 0) })],
      now: Date.parse(at(day, 8)),
    });
    assert.equal(view.heading, "No tasks today");
    assert.equal(view.left?.heading, "2 left from earlier");
    assert.deepEqual(view.left?.tasks.map((task) => task.id), ["old", "older"]);
  });

  it("puts what's left on top from 17:00, keeping a later timed task in its place", () => {
    const tasks = [
      row("done", { completedAt: at(day, 10) }),
      row("open"),
      row("missed", { dueAt: at(day, 14), dueHasTime: true }),
      row("tonight", { dueAt: at(day, 19), dueHasTime: true }),
    ];
    const input = { day, meetings, tasks, left: [row("old", { dueAt: at("2026-11-17", 0) })] };
    const before = dayView({ ...input, now: Date.parse(at(day, 16, 59)) });
    assert.equal(before.left?.heading, "1 left from yesterday");
    const after = dayView({ ...input, now: Date.parse(at(day, 17)) });
    assert.equal(after.heading, "2 meetings, 1 of 5 tasks done");
    assert.equal(after.left?.heading, "3 left today");
    assert.deepEqual(after.left?.moveTo, { day: "2026-11-19", label: "Move all to tomorrow" });
    assert.deepEqual(after.left?.tasks.map((task) => task.id), ["open", "missed", "old"]);
    assert.deepEqual(keys(after), ["meeting-stand-up", "meeting-review", "task-tonight", "task-done"]);
  });

  it("names the next working day when it isn't tomorrow", () => {
    assert.deepEqual(nextDayChoice("2026-11-20"), { day: "2026-11-23", label: "Mon 23 Nov", inSentence: "Mon 23 Nov" });
    assert.equal(nextDayChoice("2026-12-23").inSentence, "Mon 4 Jan");
  });

  it("keeps a ticked task in view, and puts it back when it is unticked", () => {
    const plan = { meetings: [], tasks: [], left: [row("old", { dueAt: at("2026-11-17", 0) })] };
    const set = (completedAt: string | null) => (task: DayTask) => ({ ...task, completedAt });
    const ticked = changedPlan(plan, set(at(day, 10)), day, true);
    assert.deepEqual([ticked.tasks.length, ticked.left.length], [1, 0]);
    const back = changedPlan(ticked, set(null), day, true);
    assert.deepEqual([back.tasks.length, back.left.length], [0, 1]);
  });

  it("says nothing on a day with nothing", () => {
    const empty = { meetings: [], tasks: [], left: [], now: Date.parse(at(day, 10)) };
    assert.equal(dayView({ ...empty, day: "2026-11-17" }).heading, "");
    assert.equal(dayView({ ...empty, day }).heading, "");
  });

  it("shows no box on another day's note", () => {
    const view = dayView({ day: "2026-11-17", meetings: [], tasks: [row("late", { dueAt: at("2026-11-17", 0) })], left: [], now: Date.parse(at(day, 18)) });
    assert.equal(view.left, null);
    assert.deepEqual(keys(view), ["task-late"]);
  });
});

describe("the day's tasks", () => {
  let mark: UserActor;
  let sam: UserActor;
  let other: UserActor;
  const today = dayKeyAt(new Date());
  const yesterday = shiftDay(today, -1);
  const admin = getAdminPool;
  const morning = Date.parse(at(today, 0)) + 60_000;

  async function made(actor: UserActor, title: string, input: Partial<TaskWrite> = {}) {
    return (await createTask(actor, { title, dueDate: today, ...input })).body.task;
  }

  before(async () => {
    await resetDatabase();
    mark = await createUser("mark@day.test", "Mark");
    sam = await createUser("sam@day.test", "Sam");
    await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [mark.workspaceId, sam.userId]);
    await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [sam.workspaceId, mark.userId]);
    other = { ...mark, workspaceId: sam.workspaceId, workspaceName: sam.workspaceName, role: "admin", scopes: scopesForRole("admin") };
  });
  useServerlessPool();
  beforeEach(async () => {
    await admin().query("update crm.tasks set archived_at = now() where archived_at is null");
  });

  it("reads the viewer's own tasks from every workspace, with what was left only today", async () => {
    await made(mark, "Mine");
    await made(other, "Mine elsewhere");
    await made(mark, "No date", { dueDate: null });
    await made(mark, "Tomorrow", { dueDate: shiftDay(today, 1) });
    await made(mark, "Old", { dueDate: yesterday });
    const finished = await made(mark, "Finished early", { dueDate: shiftDay(today, 3) });
    await completeTask(mark, finished.id);
    const read = await readDayTasks(mark, today);
    assert.deepEqual(read.tasks.map((task) => task.title).sort(), ["Finished early", "Mine", "Mine elsewhere"]);
    assert.deepEqual(read.left.map((task) => task.title), ["Old"]);
    assert.ok(read.tasks.every((task) => task.workspaceName && task.canChange));
    const past = await readDayTasks(mark, yesterday);
    assert.deepEqual([past.tasks.map((task) => task.title), past.left], [["Old"], []]);
  });

  it("never shows a colleague's task, even to an admin, nor one the viewer is only tagged on", async () => {
    await made(sam, "Sam's");
    const given = await made(mark, "Given to Sam", { ownerId: sam.userId });
    const read = await readDayTasks(mark, today);
    assert.deepEqual([read.tasks, read.left], [[], []]);
    assert.deepEqual((await readDayTasks(sam, today)).tasks.map((task) => task.title).sort(), ["Given to Sam", "Sam's"]);
    assert.ok(given.id);
  });

  it("moves tasks across workspaces, keeps a time that is still to come, and undoes it", async () => {
    const dated = await made(mark, "Dated", { dueDate: yesterday });
    const timed = await made(other, "Timed", { dueDate: undefined, dueAt: at(yesterday, 15) });
    const done = await made(mark, "Done", { dueDate: yesterday });
    await completeTask(mark, done.id);
    const result = await moveTasksToDay(mark, [dated.id, timed.id, done.id, dated.id], today, morning);
    assert.deepEqual([result.moved.length, result.failed], [2, 0]);
    assert.equal((await getTask(mark, dated.id)).dueDate, today);
    assert.equal((await getTask(other, timed.id)).dueAt, at(today, 15));
    assert.equal((await getTask(mark, done.id)).dueDate, yesterday);
    assert.deepEqual(await undoTaskDays(mark, result.moved), { failed: 0 });
    assert.equal((await getTask(mark, dated.id)).dueDate, yesterday);
    assert.deepEqual([(await getTask(other, timed.id)).dueAt, (await getTask(other, timed.id)).dueHasTime], [at(yesterday, 15), true]);
  });

  it("drops a time that has already passed today", async () => {
    const timed = await made(mark, "Timed", { dueDate: undefined, dueAt: at(yesterday, 9) });
    await moveTasksToDay(mark, [timed.id], today, Date.parse(at(today, 12)));
    const moved = await getTask(mark, timed.id);
    assert.deepEqual([moved.dueDate, moved.dueHasTime], [today, false]);
  });

  it("gives back the time and reminder it dropped, and moves nothing twice", async () => {
    const timed = await made(mark, "Timed", { dueDate: undefined, dueAt: at(shiftDay(today, 1), 9), remindMinutes: 10 });
    await admin().query("update crm.tasks set due_at = $2 where id = $1", [timed.id, at(yesterday, 9)]);
    const noon = Date.parse(at(today, 12));
    const result = await moveTasksToDay(mark, [timed.id], today, noon);
    assert.equal((await getTask(mark, timed.id)).remindMinutes, null);
    assert.deepEqual((await moveTasksToDay(mark, [timed.id], today, noon)).moved, []);
    assert.deepEqual(await undoTaskDays(mark, result.moved), { failed: 0 });
    const back = await getTask(mark, timed.id);
    assert.deepEqual([back.dueAt, back.remindMinutes], [at(yesterday, 9), 10]);
  });

  it("leaves a task alone when undo finds it was moved again", async () => {
    const task = await made(mark, "Moved twice", { dueDate: yesterday });
    const first = await moveTasksToDay(mark, [task.id], today, morning);
    await moveTasksToDay(mark, [task.id], shiftDay(today, 2), morning);
    await undoTaskDays(mark, first.moved);
    assert.equal((await getTask(mark, task.id)).dueDate, shiftDay(today, 2));
  });

  it("refuses a colleague's task and a day that has passed", async () => {
    const theirs = await made(sam, "Sam's", { dueDate: yesterday });
    const result = await moveTasksToDay(mark, [theirs.id], today, morning);
    assert.deepEqual([result.moved.length, result.failed], [0, 1]);
    const forged = { id: theirs.id, from: { dueAt: at(today, 0), dueHasTime: false }, to: { dueAt: theirs.dueAt, dueHasTime: false } };
    assert.deepEqual(await undoTaskDays(mark, [forged]), { failed: 1 });
    assert.equal((await getTask({ ...sam }, theirs.id)).dueDate, yesterday);
    await assert.rejects(moveTasksToDay(mark, [theirs.id], yesterday, morning), /today or a later day/);
  });
});
