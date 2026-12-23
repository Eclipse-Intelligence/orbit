import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, beforeEach, describe, it } from "node:test";
import { createContact, updateContact } from "@/lib/crm/contacts";
import { withActor } from "@/lib/crm/context";
import { getDueActions, countTaskViews } from "@/lib/crm/relationships";
import { scopesForRole } from "@/lib/crm/scopes";
import { taskActivity } from "@/lib/crm/task-activity";
import { backLabel, bringBackChoices, canWatchReplies, followUpLabel, repliedLabel, whenRepliesLabel } from "@/lib/crm/task-parking";
import { bringBackWaiting, parkTask } from "@/lib/crm/task-waiting";
import { completeTask, createTask, getTask, updateTask } from "@/lib/crm/tasks";
import type { TaskWrite, UserActor } from "@/lib/crm/types";
import { undoAuditEvent } from "@/lib/crm/undo";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { getAdminPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const DAY = 86_400_000;

describe("bring back choices", () => {
  it("skips weekends and bank holidays", () => {
    const shown = (at: string) => bringBackChoices(new Date(at)).map((choice) => [choice.label, choice.day, choice.detail]);
    assert.deepEqual(shown("2027-03-24T10:00:00Z"), [
      ["Tomorrow", "2027-03-25", "Thu"],
      ["Next week", "2027-03-30", "Tue"],
      ["In two weeks", "2027-04-07", "Wed 7 Apr"],
    ]);
    assert.deepEqual(shown("2026-12-23T10:00:00Z"), [
      ["Next working day", "2027-01-04", "Mon 4 Jan"],
      ["In two weeks", "2027-01-06", "Wed 6 Jan"],
    ]);
    assert.equal(bringBackChoices(new Date("2026-11-13T10:00:00Z"))[0].label, "Next working day");
  });

  it("words what a task is waiting for, and why it came back", () => {
    const task = { parkedAt: "2026-12-23T10:00:00Z", completedAt: null, dueAt: "2026-12-29T00:00:00Z", backOnReply: true, contactEmail: "tom@b.test", contactFirstName: "Tom", contactName: "Tom Ellison", status: "waiting" as const, followUps: 1, returnedAt: null, returnedOnReply: false };
    const now = Date.parse("2026-12-23T12:00:00Z");
    assert.equal(whenRepliesLabel(task), "When Tom replies");
    assert.equal(backLabel(task, now), "Back Tue 29 Dec or on reply");
    assert.equal(backLabel({ ...task, contactEmail: null }, now), "Back Tue 29 Dec");
    assert.equal(backLabel({ ...task, parkedAt: null }, now), null);
    assert.equal(followUpLabel(task), null);
    const back = { ...task, status: "todo" as const, followUps: 2, returnedAt: "2026-12-23T08:12:00Z", returnedOnReply: true };
    assert.equal(repliedLabel(back, now), "Tom replied 08:12");
    assert.equal(followUpLabel(back), "Follow-up 2");
    assert.equal(followUpLabel({ ...back, completedAt: "2026-12-23T09:00:00Z" }), null);
  });
});

describe("waiting that comes back", () => {
  let mark: UserActor;
  let sam: UserActor;
  let tom: string;
  let noEmail: string;
  let source: string;
  const folders: Record<string, string> = {};
  const now = Date.now();
  const today = dayKeyAt(new Date(now));
  const later = shiftDay(today, 6);
  const admin = getAdminPool;

  async function mailTo(owner: UserActor, input: { from?: string; subject?: string; thread?: string; role?: string; at?: number }) {
    await admin().query(
      `insert into crm.mail_messages (workspace_id, user_id, source_id, folder_id, provider_message_id, thread_key, subject, body_text, from_email, from_name, received_at)
       select $1, $2, $3, $4, $5, $6, $7, 'Hello', $8, 'Tom', $9`,
      [owner.workspaceId, owner.userId, source, folders[input.role ?? "inbox"], randomUUID(), input.thread ?? randomUUID(), input.subject ?? "Re: terms", input.from ?? "Tom@Brightwater.test", new Date(input.at ?? Date.now() + 1000).toISOString()],
    );
  }

  async function made(input: Partial<TaskWrite> = {}) {
    return (await createTask(mark, { title: "Ask Tom for the signed terms", contactId: tom, dueDate: today, ...input })).body.task;
  }

  const run = (at = Date.now()) => bringBackWaiting({ deadline: Date.now() + 20_000, now: at });

  before(async () => {
    await resetDatabase();
    mark = await createUser("mark@waiting.test", "Mark");
    const other = await createUser("sam@waiting.test", "Sam");
    await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [mark.workspaceId, other.userId]);
    sam = { ...other, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role: "admin", scopes: scopesForRole("admin") };
    tom = (await createContact(mark, { firstName: "Tom", lastName: "Ellison", email: "tom@brightwater.test" })).body.contact.id;
    noEmail = (await createContact(mark, { firstName: "Priya", phone: "07700 900123" })).body.contact.id;
    const account = (await admin().query<{ id: string }>("insert into crm.calendar_accounts (workspace_id, user_id, provider, email, status, refresh_token) values ($1, $2, 'microsoft', 'mark@waiting.test', 'connected', 'cipher') returning id", [mark.workspaceId, mark.userId])).rows[0].id;
    source = (await admin().query<{ id: string }>("insert into crm.mail_sources (workspace_id, user_id, account_id, email) values ($1, $2, $3, 'mark@waiting.test') returning id", [mark.workspaceId, mark.userId, account])).rows[0].id;
    for (const role of ["inbox", "sent", "junk", "trash"]) {
      folders[role] = (await admin().query<{ id: string }>("insert into crm.mail_folders (workspace_id, user_id, source_id, provider_folder_id, name, role) values ($1, $2, $3, $4, $4, $4) returning id", [mark.workspaceId, mark.userId, source, role])).rows[0].id;
    }
  });
  useServerlessPool();
  beforeEach(async () => {
    await admin().query("delete from crm.mail_messages");
    await admin().query("update crm.tasks set archived_at = now() where archived_at is null");
  });

  it("parks a task until a day, out of Today and Upcoming and into Waiting", async () => {
    const task = await made();
    const parked = await parkTask(mark, task.id, { day: later, onReply: true });
    assert.deepEqual([parked.status, parked.dueDate, parked.backOnReply, Boolean(parked.parkedAt)], ["waiting", later, true, true]);
    const counts = await countTaskViews(mark, { mine: true });
    assert.deepEqual([counts.today, counts.overdue, counts.upcoming, counts.waiting], [0, 0, 0, 1]);
    assert.deepEqual((await getDueActions(mark, "waiting", { mine: true })).tasks.map((item) => item.id), [task.id]);
    assert.deepEqual((await getDueActions(mark, "upcoming", { mine: true })).tasks, []);
    assert.equal((await run()).returned, 0);
  });

  it("lets only the person whose mailbox is read wait for a reply", async () => {
    const given = await made({ ownerId: sam.userId });
    assert.deepEqual([canWatchReplies(given, mark.userId), canWatchReplies(given, sam.userId)], [false, true]);
    assert.equal((await parkTask(mark, given.id, { day: later, onReply: true })).backOnReply, false);
    assert.equal((await parkTask(sam, given.id, { day: later, onReply: true })).backOnReply, true);
    assert.equal((await parkTask(mark, given.id, { day: shiftDay(later, 1), onReply: false })).backOnReply, true);
    await updateContact(mark, tom, { email: null, phone: "07700 900456" });
    assert.equal((await parkTask(sam, given.id, { day: later, onReply: true })).backOnReply, true);
    assert.equal((await parkTask(sam, given.id, { day: later, onReply: false })).backOnReply, false);
    assert.equal((await parkTask(sam, given.id, { day: later, onReply: true })).backOnReply, false);
    await updateContact(mark, tom, { email: "tom@brightwater.test" });
    assert.equal((await parkTask(sam, given.id, { day: later, onReply: true })).backOnReply, true);
    const relinked = (await updateTask(mark, given.id, { contactId: noEmail })).body.task;
    assert.deepEqual([relinked.backOnReply, Boolean(relinked.parkedAt)], [false, true]);
    const mine = await made();
    await parkTask(mark, mine.id, { day: later, onReply: true });
    const handed = (await updateTask(mark, mine.id, { ownerId: sam.userId })).body.task;
    assert.deepEqual([handed.backOnReply, handed.dueDate], [false, later]);
  });

  it("keeps waiting for the address it was set to, whatever the contact becomes", async () => {
    const given = await made({ ownerId: sam.userId });
    await parkTask(sam, given.id, { day: later, onReply: true });
    const stored = async () => (await admin().query<{ reply_from: string | null }>("select reply_from from crm.tasks where id = $1", [given.id])).rows[0].reply_from;
    await updateContact(mark, tom, { email: "someone@elsewhere.test" });
    assert.equal(await stored(), "tom@brightwater.test");
    await parkTask(mark, given.id, { day: shiftDay(later, 1), onReply: true });
    assert.equal(await stored(), "tom@brightwater.test");
    await updateContact(mark, tom, { email: "tom@brightwater.test" });
  });

  it("refuses a watch switched on by anyone but the person whose mailbox is read", async () => {
    const given = await made({ ownerId: sam.userId });
    const watched = await withActor(mark, (db) =>
      db.query<{ back_on_reply: boolean; reply_from: string | null }>("update crm.tasks set status = 'waiting', parked_at = now(), back_on_reply = true, reply_from = 'x@y.test' where id = $1 returning back_on_reply, reply_from", [given.id]),
    );
    assert.deepEqual(watched.rows, [{ back_on_reply: false, reply_from: null }]);
  });

  it("goes back to plain Waiting when setting the day is undone", async () => {
    const task = await made({ status: "waiting" });
    await parkTask(mark, task.id, { day: later, onReply: false });
    const event = (await admin().query<{ id: string }>("select id from crm.audit_events where entity_id = $1 and operation = 'park_task'", [task.id])).rows[0].id;
    await undoAuditEvent(mark, event, { operation: "undo", source: "web" });
    const undone = await getTask(mark, task.id);
    assert.deepEqual([undone.status, undone.dueDate, undone.parkedAt], ["waiting", today, null]);
    assert.equal((await run()).returned, 0);
  });

  it("records a change to the reply switch alone, and says Orbit brought it back", async () => {
    const task = await made();
    await parkTask(mark, task.id, { day: later, onReply: true });
    await parkTask(mark, task.id, { day: later, onReply: false });
    await parkTask(mark, task.id, { day: later, onReply: false });
    await run(now + 6 * DAY);
    const shown = (await taskActivity(mark, task.id)).map((item) => [item.who, item.text]);
    assert.deepEqual(shown[0], ["Orbit", "Brought it back"]);
    assert.match(shown[1][1], /^Set it to come back [^,]+ \d+ \w+$/);
    assert.match(shown[2][1], /or on reply$/);
    assert.equal(shown.length, 4);
  });

  it("doesn't count a calendar answer or a read receipt as a reply", async () => {
    const task = await made();
    await parkTask(mark, task.id, { day: later, onReply: true });
    for (const subject of ["Accepted: Review", "Declined: Review", "Tentative: Review", "Read: Terms"]) await mailTo(mark, { subject });
    assert.equal((await run()).returned, 0);
    await mailTo(mark, { subject: "Accepted with thanks" });
    assert.equal((await run()).returned, 1);
    const back = (await getTask(mark, task.id));
    assert.equal(back.returnedOnReply, true);
    assert.equal((await updateTask(mark, task.id, { contactId: noEmail })).body.task.returnedOnReply, false);
  });

  it("comes back on the day as a counted follow-up, once", async () => {
    const task = await made();
    await parkTask(mark, task.id, { day: later, onReply: false });
    assert.equal((await run(now + 5 * DAY)).returned, 0);
    const both = await Promise.all([run(now + 6 * DAY), run(now + 6 * DAY)]);
    assert.equal(both[0].returned + both[1].returned, 1);
    const back = await getTask(mark, task.id);
    assert.deepEqual([back.status, back.dueDate, back.followUps, back.returnedOnReply, back.parkedAt], ["todo", later, 1, false, null]);
    await admin().query("update crm.tasks set due_at = now() where id = $1", [task.id]);
    await parkTask(mark, task.id, { day: later, onReply: false });
    await run(now + 6 * DAY);
    assert.equal((await getTask(mark, task.id)).followUps, 2);
  });

  it("comes back due today when the person writes, and says so", async () => {
    const task = await made();
    await parkTask(mark, task.id, { day: later, onReply: true });
    await mailTo(mark, {});
    assert.equal((await run()).returned, 1);
    const back = await getTask(mark, task.id);
    assert.deepEqual([back.status, back.dueDate, back.followUps, back.returnedOnReply], ["todo", today, 1, true]);
    const activity = await taskActivity(mark, task.id);
    assert.equal(activity[0].text, "Brought it back: Tom replied");
    assert.equal(activity[0].who, "Orbit");
  });

  it("ignores mail that isn't a reply from them", async () => {
    const task = await made();
    await mailTo(mark, { at: Date.now() - 60_000 });
    await parkTask(mark, task.id, { day: later, onReply: true });
    await mailTo(mark, { from: "kate@brightwater.test" });
    await mailTo(mark, { subject: "Automatic reply: terms" });
    await mailTo(mark, { subject: "Out of office" });
    for (const role of ["sent", "junk", "trash"]) await mailTo(mark, { role });
    assert.equal((await run()).returned, 0);
    await parkTask(mark, task.id, { day: later, onReply: false });
    await mailTo(mark, {});
    assert.equal((await run()).returned, 0, "the switch is off");
  });

  it("only listens to its own thread when the task came from an email", async () => {
    const task = await made();
    await admin().query("update crm.tasks set mail_thread_key = $2 where id = $1", [task.id, `${source}|conv-1`]);
    await parkTask(mark, task.id, { day: later, onReply: true });
    await mailTo(mark, { thread: "conv-2" });
    assert.equal((await run()).returned, 0);
    await mailTo(mark, { thread: "conv-1" });
    assert.equal((await run()).returned, 1);
  });

  it("never reads a colleague's mailbox", async () => {
    const task = await made({ ownerId: sam.userId });
    await parkTask(mark, task.id, { day: later, onReply: true });
    await mailTo(mark, {});
    assert.equal((await run()).returned, 0);
  });

  it("can't watch for a reply without an email address", async () => {
    const task = await made({ contactId: noEmail });
    assert.equal((await parkTask(mark, task.id, { day: later, onReply: true })).backOnReply, false);
  });

  it("stops when the task moves, is done or loses its date, and leaves plain Waiting alone", async () => {
    const moved = await made();
    await parkTask(mark, moved.id, { day: later, onReply: true });
    assert.equal((await updateTask(mark, moved.id, { status: "doing" })).body.task.parkedAt, null);
    const undated = await made();
    await parkTask(mark, undated.id, { day: later, onReply: true });
    assert.equal((await updateTask(mark, undated.id, { dueDate: null })).body.task.parkedAt, null);
    const done = await made();
    await parkTask(mark, done.id, { day: later, onReply: true });
    await completeTask(mark, done.id);
    const plain = await made({ dueDate: null });
    await updateTask(mark, plain.id, { status: "waiting" });
    await mailTo(mark, {});
    assert.equal((await run(now + 8 * DAY)).returned, 0);
    assert.equal((await getTask(mark, plain.id)).status, "waiting");
  });

  it("keeps a timed task's time, or just the day once that time has passed", async () => {
    const start = new Date(`${today}T00:01:00Z`).toISOString();
    const task = await made({ dueDate: undefined, dueAt: start, dueHasTime: true });
    const parked = await parkTask(mark, task.id, { day: later, onReply: true });
    assert.equal(parked.dueHasTime, true);
    await mailTo(mark, {});
    await run();
    const back = await getTask(mark, task.id);
    assert.deepEqual([back.dueDate, back.dueHasTime], [today, false]);
  });

  it("refuses today, the past, a done task and someone else's task", async () => {
    const task = await made();
    await assert.rejects(parkTask(mark, task.id, { day: today, onReply: false }), /after today/);
    await assert.rejects(parkTask(mark, task.id, { day: "soon", onReply: false }), /after today/);
    await assert.rejects(parkTask(sam, task.id, { day: later, onReply: false }));
    await completeTask(mark, task.id);
    await assert.rejects(parkTask(mark, task.id, { day: later, onReply: false }), /Reopen it first/);
  });
});
