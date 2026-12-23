import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import { snoozeTask } from "@/lib/crm/action-needed";
import { relinkTask } from "@/lib/crm/task-act";
import { PAD_READS_PER_WINDOW, readPadRequest } from "@/lib/crm/task-pad";
import { createTask, updateTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { reconcileDone } from "@/lib/task-done";
import { timingSaves } from "@/lib/timing-saves";
import { dayOnlyHint, dayOnlyNote, movedMessage, ownerSetsTime, relinkChange, relinkNote } from "@/lib/task-pad";
import { createUser, resetDatabase } from "./helpers";

let mark: UserActor;
let sam: UserActor;
let acme: string;
let beta: string;
let jane: string;
let bob: string;
let renewal: string;

const web = { operation: "link_task", source: "web" } as const;

describe("task UI fixes", () => {
  before(async () => {
    await resetDatabase();
    mark = await createUser("mark@ui-fixes.test", "Mark Ridgeon");
    const samUser = await createUser("sam@ui-fixes.test", "Sam Okafor");
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, samUser.userId]);
    sam = { ...samUser, workspaceId: mark.workspaceId, role: "member", scopes: scopesForRole("member") };
    acme = (await createCompany(mark, { name: "Acme", domain: "acme-ui.test" })).body.company.id;
    beta = (await createCompany(mark, { name: "Beta", domain: "beta-ui.test" })).body.company.id;
    jane = (await createContact(mark, { companyId: acme, firstName: "Jane", lastName: "Doe", email: "jane@acme-ui.test" })).body.contact.id;
    bob = (await createContact(mark, { companyId: beta, firstName: "Bob", lastName: "Ray", email: "bob@beta-ui.test" })).body.contact.id;
    renewal = (await createOpportunity(mark, { companyId: acme, name: "Acme renewal" })).body.opportunity.id;
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  it("changes a task's company from Edit links by dropping the person and opportunity that don't fit", async () => {
    const task = (await createTask(mark, { title: "Check in", contactId: jane, opportunityId: renewal })).body.task;
    await assert.rejects(() => relinkTask(mark, task.id, { companyId: beta }, web), /different company/);
    assert.deepEqual(relinkChange(task, "company", null), { companyId: null }, "Don't link on Company leaves the person and opportunity");
    const change = relinkChange(task, "company", { id: beta });
    assert.deepEqual(change, { companyId: beta, opportunityId: null, contactId: null });
    assert.equal(relinkNote(task, "company", change), "Removed Jane Doe and Acme renewal. They belong to another company.");
    const moved = await relinkTask(mark, task.id, change, web);
    assert.deepEqual([moved.companyId, moved.contactId, moved.opportunityId], [beta, null, null]);

    const again = (await createTask(mark, { title: "Check in again", contactId: jane, opportunityId: renewal })).body.task;
    const person = await relinkTask(mark, again.id, relinkChange(again, "contact", { id: bob, company: { id: beta, name: "Beta" } }), web);
    assert.deepEqual([person.companyId, person.contactId, person.opportunityId], [beta, bob, null]);
    const back = await relinkTask(mark, again.id, relinkChange(person, "opportunity", { id: renewal, company: { id: acme, name: "Acme" } }), web);
    assert.deepEqual([back.companyId, back.contactId, back.opportunityId], [acme, null, renewal]);

    const loner = (await createContact(mark, { firstName: "Lena", lastName: "Fox", email: "lena@fox-ui.test" })).body.contact.id;
    const free = (await createTask(mark, { title: "Ring Lena", contactId: loner, companyId: acme, opportunityId: renewal })).body.task;
    assert.equal(free.contactCompanyId, null);
    const kept = relinkChange(free, "company", { id: beta });
    assert.deepEqual(kept, { companyId: beta, opportunityId: null }, "a person with no company stays");
    assert.equal(relinkNote(free, "company", kept), "Removed Acme renewal. It belongs to another company.");
    const keptPerson = await relinkTask(mark, free.id, kept, web);
    assert.deepEqual([keptPerson.companyId, keptPerson.contactId, keptPerson.opportunityId], [beta, loner, null]);
    assert.equal(relinkNote(keptPerson, "opportunity", relinkChange(keptPerson, "opportunity", { id: renewal, company: { id: acme, name: "Acme" } })), null);

    const lone = (await createTask(mark, { title: "Ring Acme", companyId: acme })).body.task;
    assert.deepEqual(relinkChange(lone, "company", { id: acme }), { companyId: acme });
    assert.deepEqual(relinkChange(lone, "company", null), { companyId: null });
  });

  it("shows what was saved when a time on a teammate's task is kept as the day only", async () => {
    assert.equal(ownerSetsTime(mark.userId, sam.userId), true);
    assert.equal(ownerSetsTime(mark.userId, mark.userId), false);
    assert.equal(ownerSetsTime(mark.userId, null), false);
    assert.equal(dayOnlyNote("Sam Okafor"), "Saved the day only. Only Sam can set a time.");
    assert.equal(dayOnlyHint("Sam Okafor"), "Only Sam can set a time, so this saves the day only.");
    assert.equal(dayOnlyNote(null), "Saved the day only. Only the assignee can set a time.");

    const task = (await createTask(mark, { title: "Send Sam the deck", ownerId: sam.userId, dueDate: "2026-11-20" })).body.task;
    const saved = (await updateTask(mark, task.id, { dueAt: "2026-11-20T09:00:00Z", remindMinutes: 15 })).body.task;
    assert.deepEqual([saved.dueHasTime, saved.remindMinutes, saved.dueDate], [false, null, "2026-11-20"]);

    const timed = (await updateTask(sam, task.id, { dueAt: "2026-11-20T09:00:00Z" })).body.task;
    assert.equal(timed.dueHasTime, true);
    const now = new Date("2026-11-16T10:00:00Z").getTime();
    const moved = (await snoozeTask(mark, task.id, "2026-11-23T09:00:00Z", now)).body.task;
    assert.equal(moved.dueHasTime, false);
    assert.equal(movedMessage(timed, "2026-11-23T09:00:00Z", { dueAt: moved.dueAt, dueHasTime: moved.dueHasTime }, now), "Due Mon 23 Nov. Only Sam can set a time.");
    assert.equal(movedMessage({ dueHasTime: true, ownerName: "Mark" }, "2026-11-23T09:00:00Z", { dueAt: "2026-11-23T09:00:00.000Z", dueHasTime: true }, now), "Due Mon 23 Nov, 09:00.");
  });

  it("reads unsure wording through its own same-origin route, within a rate limit, and skips the AI when none is set up", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      const content = JSON.stringify({ phrases: ["at 3"], due: "2026-10-16T15:00", remindMinutes: null, durationMinutes: null });
      return Response.json({ model: "test", choices: [{ message: { content }, finish_reason: "stop" }] });
    };
    const read = (headers: Record<string, string> = { origin: "http://orbit.test", "content-type": "application/json" }, text = "Call Sam at 3") =>
      new Request("http://orbit.test/api/tasks/read", { method: "POST", headers: { host: "orbit.test", ...headers }, body: JSON.stringify({ text }) });
    const now = new Date("2026-10-16T09:00:00Z");
    const previous = process.env.LLM_API_KEY;
    try {
      delete process.env.LLM_API_KEY;
      assert.deepEqual(await readPadRequest(mark, read(), { fetchImpl, now }), { status: 200, body: { value: null, available: false } });
      assert.equal(calls, 0);
      process.env.LLM_API_KEY = "llm-test";
      assert.equal((await readPadRequest(null, read(), { fetchImpl })).status, 401);
      assert.equal((await readPadRequest(mark, read({ origin: "https://other.example", "content-type": "application/json" }), { fetchImpl })).status, 403);
      assert.equal((await readPadRequest(mark, read({ "sec-fetch-site": "cross-site", "content-type": "application/json" }), { fetchImpl })).status, 403);
      assert.equal((await readPadRequest(mark, read({ origin: "http://orbit.test", "content-type": "text/plain" }), { fetchImpl })).status, 415);
      assert.equal(calls, 0);
      assert.deepEqual(await readPadRequest(mark, read(), { fetchImpl, now }), {
        status: 200,
        body: { value: { title: "Call Sam", due: "2026-10-16T15:00", remindMinutes: null, durationMinutes: null, marks: [{ start: 9, end: 13, kind: "when" }] }, available: true },
      });
      const padded = await readPadRequest(mark, read(undefined, "\n  Call Sam at 3"), { fetchImpl, now });
      assert.deepEqual(padded.body.value?.marks, [{ start: 12, end: 16, kind: "when" }], "the highlight lines up with the text as typed");
      for (let index = 2; index < PAD_READS_PER_WINDOW; index += 1) await readPadRequest(mark, read(), { fetchImpl, now });
      assert.equal(calls, PAD_READS_PER_WINDOW);
      assert.deepEqual(await readPadRequest(mark, read(), { fetchImpl, now }), { status: 200, body: { value: null, available: true } }, "over the limit the card keeps its own guess, with no error");
      assert.equal(calls, PAD_READS_PER_WINDOW);
    } finally {
      if (previous === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = previous;
    }
  });

  it("puts back the last saved timing when the latest edit fails, and ignores stale answers", () => {
    const base = { due: "2026-11-17", deadline: "", reminder: null, duration: 15 };
    const twoFailures = timingSaves(base);
    const first = twoFailures.start();
    const second = twoFailures.start();
    assert.equal(twoFailures.fail(first), null, "an older failure changes nothing");
    assert.deepEqual(twoFailures.fail(second), base, "the latest failure goes back to what the server last confirmed");

    const thenFail = timingSaves(base);
    const saved = { due: "2026-11-17", deadline: "", reminder: null, duration: 30 };
    const one = thenFail.start();
    const two = thenFail.start();
    assert.equal(thenFail.succeed(one, saved), null, "an older success isn't shown over a newer edit");
    assert.deepEqual(thenFail.fail(two), saved, "but it is what a later failure goes back to");

    const hook = timingSaves({ due: "2026-11-17", deadline: "", reminder: null, duration: 15 });
    const typed = hook.start();
    assert.deepEqual(hook.succeed(typed, { due: "2026-11-17", deadline: "", reminder: null, duration: 15 }), { due: "2026-11-17", deadline: "", reminder: null, duration: 15 }, "a day kept by the server replaces the time typed");
    assert.equal(hook.pending(), false);
    const edit = hook.start();
    hook.observe({ due: "2026-11-20", deadline: "", reminder: null, duration: 15 });
    assert.equal(hook.pending(), true, "fresh data that arrives during a save waits");
    assert.deepEqual(hook.fail(edit), { due: "2026-11-20", deadline: "", reminder: null, duration: 15 }, "a failed save goes back to the fresh data that arrived while it ran");
    const next = hook.start();
    assert.deepEqual(hook.fail(next), { due: "2026-11-20", deadline: "", reminder: null, duration: 15 }, "and that data is what counts as saved afterwards");

    const quiet = timingSaves(base);
    const saving = quiet.start();
    quiet.observe({ due: "2026-11-21", deadline: "", reminder: 15, duration: 30 });
    assert.deepEqual(quiet.succeed(saving, { due: "2026-11-18", deadline: "", reminder: null, duration: 15 }), { due: "2026-11-18", deadline: "", reminder: null, duration: 15 });
    const after = quiet.start();
    assert.deepEqual(quiet.fail(after), { due: "2026-11-18", deadline: "", reminder: null, duration: 15 }, "a successful save is newer than data read before it finished");

    const overlap = timingSaves(base);
    const older = overlap.start();
    const newer = overlap.start();
    overlap.observe({ due: "2026-11-21", deadline: "", reminder: null, duration: 15 });
    assert.equal(overlap.succeed(older, { due: "2026-11-19", deadline: "", reminder: null, duration: 45 }), null);
    assert.deepEqual(overlap.fail(newer), { due: "2026-11-19", deadline: "", reminder: null, duration: 45 }, "the latest successful save wins over data read before it");
  });

  it("shows a done task again once fresh data says it was reopened", () => {
    const none = () => new Set<string>();
    const marked = { done: new Set(["a", "b", "c"]), awaiting: new Set(["a"]), confirmed: none(), sent: new Set(["c"]) };
    const settled = reconcileDone(new Set(["b", "d"]), marked);
    assert.deepEqual([[...settled.done], [...settled.awaiting], [...settled.confirmed].sort(), [...settled.sent]], [["a", "b", "c"], [], ["a", "c"], []]);
    const viewSwitch = reconcileDone(new Set(["d"]), settled);
    assert.ok(!viewSwitch.confirmed.has("b"), "a task in its Undo window that leaves the list isn't counted as done on the server");
    const back = reconcileDone(new Set(["b", "d"]), viewSwitch);
    assert.ok(back.done.has("b"), "so it stays hidden when the view comes back");
    const reopened = reconcileDone(new Set(["a", "b", "c", "d"]), settled);
    assert.deepEqual([...reopened.done], ["b"], "tasks reopened elsewhere show again, one still in its Undo window stays hidden");
    assert.deepEqual([...reopened.confirmed], []);
    const pending = reconcileDone(new Set(["e"]), { done: new Set(["e"]), awaiting: none(), confirmed: none(), sent: new Set(["e"]) });
    assert.deepEqual([[...pending.done], [...pending.sent], [...pending.confirmed]], [["e"], ["e"], []], "a completion still on its way keeps the task hidden");
    const failed = reconcileDone(new Set(["a"]), { done: new Set(["a"]), awaiting: new Set(["a"]), confirmed: none(), sent: none() });
    assert.deepEqual([...failed.done], []);
  });
});
