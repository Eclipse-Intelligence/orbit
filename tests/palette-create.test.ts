import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { CrmError } from "@/lib/crm/errors";
import { addPadTask, undoPadTask } from "@/lib/crm/pad-task";
import { detectPadRecords, NO_PAD_DETECTION } from "@/lib/crm/task-pad";
import { addTaskParticipants, createTask, searchTasks, updateTask } from "@/lib/crm/tasks";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool } from "@/lib/db/pool";
import { lineNeedsLook, readTaskLine, type TaskLineSetup } from "@/lib/task-line";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const NOW = new Date("2026-12-23T09:00:00Z");
const ANNA = { id: "anna", name: "Anna Weber", company: { id: "corvid", name: "Corvid Studio" } };
const setup = (found: Partial<NonNullable<TaskLineSetup["found"]>> = {}): TaskLineSetup => ({ found: { ...NO_PAD_DETECTION, ...found }, clickup: null });

describe("typed task line", () => {
  it("reads the title, day, time and person", () => {
    const line = readTaskLine("Call Anna tomorrow 10:00", setup({ contact: ANNA, matchedBy: "name", word: "Anna" }), NOW);
    assert.equal(line?.title, "Call Anna");
    assert.equal(line?.due, "2026-12-24T10:00");
    assert.equal(line?.question, null);
    assert.equal(line?.input.dueAt, "2026-12-24T10:00:00.000Z");
    assert.equal(line?.input.contactId, "anna");
    assert.equal(line?.input.companyId, "corvid");
    for (const [text, due] of [
      ["Call Anna tomorrow at 10", "2026-12-24T10:00"],
      ["Call Anna 10:00 tomorrow", "2026-12-24T10:00"],
      ["Call Anna Monday 3pm", "2026-12-28T15:00"],
      ["Call Anna 29 Dec", "2026-12-29"],
    ]) {
      const read = readTaskLine(text, setup(), NOW);
      assert.deepEqual([read?.title, read?.due, read?.question], ["Call Anna", due, null], text);
    }
  });

  it("keeps a repeat and a day without a time", () => {
    const line = readTaskLine("Send the report every Monday", setup(), NOW);
    assert.equal(line?.title, "Send the report");
    assert.equal(line?.due, "2026-12-28");
    assert.equal(line?.input.dueAt, "2026-12-28");
    assert.ok(line?.input.repeat);
  });

  it("asks instead of guessing an unclear date or person", () => {
    assert.equal(readTaskLine("Call Anna sometime soon", setup(), NOW)?.question, "When?");
    const candidates = [{ id: "a", name: "Anna Weber", detail: null, company: null }, { id: "b", name: "Anna Cole", detail: null, company: null }];
    assert.equal(readTaskLine("Call Anna tomorrow", setup({ ask: { word: "Anna", candidates } }), NOW)?.question, "Which Anna?");
  });

  it("never saves a guessed time or a first name match nobody has seen", () => {
    const byName = { ...NO_PAD_DETECTION, contact: ANNA, matchedBy: "name" as const, word: "Anna" };
    assert.equal(lineNeedsLook(readTaskLine("Call Anna", { found: byName, clickup: null }, NOW)!, byName), true);
    const full = { ...byName, matchedBy: "full" as const, word: null };
    assert.equal(lineNeedsLook(readTaskLine("Call Anna Weber", { found: full, clickup: null }, NOW)!, full), false);
    assert.equal(lineNeedsLook(readTaskLine("Call Anna Weber tomorrow 10:00", { found: full, clickup: null }, NOW)!, full), true);
    assert.equal(lineNeedsLook(readTaskLine("Call Anna Weber tomorrow 3pm", { found: full, clickup: null }, NOW)!, full), false);
    assert.equal(lineNeedsLook(readTaskLine("Buy milk", null, NOW)!, null), false);
  });

  it("sends no links when the records couldn't be read, and shows the ClickUp list it will use", () => {
    const line = readTaskLine("Buy milk", { found: null, clickup: { id: "list", name: "Studio" } }, NOW);
    assert.equal(line?.input.contactId, undefined);
    assert.equal(line?.input.companyId, undefined);
    assert.equal(line?.input.clickupListId, "list");
  });
});

describe("palette tasks", () => {
  let mark: UserActor;
  let sam: UserActor;
  let company: string;

  before(async () => {
    await resetDatabase();
    mark = await createUser("mark-palette@orbit.test", "Mark Ridgeon");
    sam = await createUser("sam-palette@orbit.test", "Sam Teammate");
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [mark.workspaceId, sam.userId]);
    sam = { ...sam, workspaceId: mark.workspaceId, role: "admin", scopes: scopesForRole("admin") };
    company = (await createCompany(mark, { name: "Brightwater Partners" })).body.company.id;
    await createContact(mark, { firstName: "Anna", lastName: "Weber", companyId: company });
  });

  after(async () => {
    await getAdminPool().end();
  });

  useServerlessPool();

  const titles = async (actor: UserActor, query: string) => (await searchTasks(actor, query)).map((task) => task.title);

  it("matches words in any order across the title and company, open tasks first", async () => {
    const done = (await createTask(mark, { title: "Prep intro deck", companyId: company })).body.task;
    await updateTask(mark, done.id, { completed: true });
    await createTask(mark, { title: "Send renewal pricing", companyId: company });
    await createTask(mark, { title: "Brightwater renewal call" });
    assert.deepEqual(await titles(mark, "brightwater"), ["Brightwater renewal call", "Send renewal pricing", "Prep intro deck"]);
    assert.deepEqual(await titles(mark, "pricing bright"), ["Send renewal pricing"]);
    assert.deepEqual(await titles(mark, "100%"), []);
    assert.deepEqual(await titles(mark, "  "), []);
  });

  it("shows a colleague only the tasks they can see", async () => {
    const secret = (await createTask(mark, { title: "Plan the surprise party" })).body.task;
    assert.deepEqual(await titles(sam, "surprise"), []);
    await addTaskParticipants(mark, secret.id, [sam.userId]);
    assert.deepEqual(await titles(sam, "surprise"), ["Plan the surprise party"]);
  });

  it("saves the typed line with its person, then undo removes it", async () => {
    const text = "Call Anna Weber tomorrow 10:00";
    const line = readTaskLine(text, { found: await detectPadRecords(mark, text), clickup: null })!;
    const { taskId } = await addPadTask(mark, { ...line.input, key: randomUUID() });
    const [saved] = await searchTasks(mark, "call anna");
    assert.equal(saved.id, taskId);
    assert.equal(saved.contactName, "Anna Weber");
    assert.equal(saved.companyId, company);
    await undoPadTask(mark, taskId);
    await undoPadTask(mark, taskId);
    assert.deepEqual(await titles(mark, "call anna"), []);
  });

  it("undoing a repeating task removes the whole repeat, not just its first day", async () => {
    const line = readTaskLine("Water the plants every Monday", { found: null, clickup: null })!;
    const { taskId } = await addPadTask(mark, { ...line.input, key: randomUUID() });
    await undoPadTask(mark, taskId);
    const open = await getAdminPool().query("select 1 from crm.tasks where title = 'Water the plants' and archived_at is null");
    assert.equal(open.rowCount, 0);
    const series = await getAdminPool().query("select 1 from crm.task_series s join crm.tasks t on t.series_id = s.id where t.id = $1 and s.archived_at is null", [taskId]);
    assert.equal(series.rowCount, 0);
  });

  it("undo asks ClickUp to remove its copy too, for one task and for a repeat", async () => {
    const flagged = async (id: string) => (await getAdminPool().query("select archived_at is not null as archived, clickup_sync ? 'deleteRemote' as removed from crm.tasks where id = $1", [id])).rows[0];
    for (const [text, linked] of [["Post the parcel", true], ["Check the meter every Monday", true], ["Local only", false]] as const) {
      const line = readTaskLine(text, { found: null, clickup: null })!;
      const { taskId } = await addPadTask(mark, { ...line.input, key: randomUUID() });
      if (linked) await getAdminPool().query("update crm.tasks set clickup_task_id = $2, clickup_list_id = 'list-1' where id = $1", [taskId, `cu-${taskId}`]);
      await undoPadTask(mark, taskId);
      assert.deepEqual(await flagged(taskId), { archived: true, removed: linked }, text);
    }
  });

  it("nobody else can undo it", async () => {
    const { taskId } = await addPadTask(mark, { title: "Mine alone", dueAt: null, remindMinutes: null, clickupListId: null, key: randomUUID() });
    await assert.rejects(undoPadTask(sam, taskId), (error: unknown) => error instanceof CrmError);
    assert.deepEqual(await titles(mark, "mine alone"), ["Mine alone"]);
  });
});
