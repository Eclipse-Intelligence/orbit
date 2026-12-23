import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  clearClickUpCache,
  clickupClient,
  signClickUpWebhook,
  verifyClickUpSignature,
  type ClickUpTask,
} from "@/lib/clickup";
import {
  createTaskWithClickUp,
  enableClickUpWebhook,
  fromClickUpDue,
  readClickUpDue,
  getClickUpPicker,
  getClickUpSettings,
  handleClickUpWebhook,
  processClickUpEvent,
  pushClickUpTask,
  saveClickUpSettings,
  sendTaskToDefaultList,
  syncClickUp,
  toClickUpDue,
} from "@/lib/crm/clickup";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { fileInboundMessages, saveMailbox } from "@/lib/crm/inbox";
import { syncTargets } from "@/lib/crm/scheduler";
import { scopesForRole } from "@/lib/crm/scopes";
import { withActor } from "@/lib/crm/context";
import { completeTask, createTask, getTask, unarchiveTaskInDb, updateTask } from "@/lib/crm/tasks";
import type { TaskWrite, UserActor } from "@/lib/crm/types";
import { createTaskFromApi, updateTaskFromApi } from "@/lib/crm/task-series";
import { createWorkspace } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { runWorkflowTick } from "@/lib/workflows/engine";
import { createWorkflow, listRuns, setWorkflowStatus } from "@/lib/workflows/store";
import { createUser, resetDatabase, withStrictPool } from "./helpers";

const TOKEN = "pk_101_TESTTOKEN";
const SITE = "https://orbit.example.com";
const TEAM = "90121919133";

type Status = { status: string; type: string; orderindex: number };

type FakeList = {
  id: string;
  name: string;
  spaceId: string;
  folderId: string | null;
  statuses: Status[];
  fields: { id: string; name: string; type: string }[];
};

type Fake = {
  lists: Map<string, FakeList>;
  tasks: Map<string, ClickUpTask>;
  webhooks: Map<string, { id: string; endpoint: string; secret: string; space_id: number | null; list_id: number | null }>;
  requests: { method: string; path: string; body: unknown }[];
  failCreate: number;
  rateLimited: number;
  next: number;
};

const RELATIONSHIP_STATUSES: Status[] = [
  { status: "to do", type: "open", orderindex: 0 },
  { status: "waiting", type: "custom", orderindex: 1 },
  { status: "done", type: "closed", orderindex: 2 },
];

const ZEUS_STATUSES: Status[] = [
  { status: "closed", type: "closed", orderindex: 4 },
  { status: "backlog", type: "open", orderindex: 0 },
  { status: "in progress", type: "custom", orderindex: 1 },
  { status: "complete", type: "done", orderindex: 2 },
];

function makeFake(): Fake {
  const lists = new Map<string, FakeList>();
  lists.set("901223313517", {
    id: "901223313517",
    name: "Relationships",
    spaceId: "90128661245",
    folderId: null,
    statuses: RELATIONSHIP_STATUSES,
    fields: [{ id: "742d5d9b-4160-4647-8b24-b005923c51b6", name: "Orbit", type: "short_text" }],
  });
  lists.set("901219828897", {
    id: "901219828897",
    name: "Zeus",
    spaceId: "90128511222",
    folderId: null,
    statuses: ZEUS_STATUSES,
    fields: [{ id: "crm-field", name: "crm", type: "url" }],
  });
  lists.set("901219833963", {
    id: "901219833963",
    name: "Todoist",
    spaceId: "90128492395",
    folderId: "inbox-folder",
    statuses: RELATIONSHIP_STATUSES,
    fields: [],
  });
  return {
    lists,
    tasks: new Map(),
    webhooks: new Map(),
    requests: [],
    failCreate: 0,
    rateLimited: 0,
    next: 1,
  };
}

const SPACES = [
  { id: "90128661245", name: "Eclipse" },
  { id: "90128511222", name: "Zeus" },
  { id: "90128492395", name: "Triage" },
];

function statusOf(list: FakeList, name: string) {
  const found = list.statuses.find((status) => status.status === name);
  return found ? { status: found.status, type: found.type } : { status: list.statuses[0].status, type: list.statuses[0].type };
}

function clickup(fake: Fake) {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    assert.equal(url.origin, "https://api.clickup.com");
    assert.equal(new Headers(init?.headers).get("authorization"), TOKEN);
    const path = url.pathname.replace(/^\/api\/v2/, "");
    fake.requests.push({ method, path: `${path}${url.search}`, body });
    if (fake.rateLimited > 0) {
      fake.rateLimited -= 1;
      return Response.json(
        { err: "Rate limit reached", ECODE: "APP_002" },
        { status: 429, headers: { "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 2) } },
      );
    }
    if (path === "/user") return Response.json({ user: { id: 101, username: "Mark Ridgeon", email: "mark@orbit.test" } });
    if (path === "/team") {
      return Response.json({
        teams: [
          {
            id: TEAM,
            name: "Mark's Workspace",
            members: [
              { user: { id: 101, username: "Mark Ridgeon", email: "mark@orbit.test" } },
              { user: { id: 202, username: "Sam Colleague", email: "Sam@Orbit.test" } },
            ],
          },
        ],
      });
    }
    let match = /^\/team\/(\d+)\/space$/.exec(path);
    if (match) return Response.json({ spaces: SPACES });
    match = /^\/space\/(\d+)\/folder$/.exec(path);
    if (match) {
      const spaceId = match[1];
      const folders = spaceId === "90128492395" ? [{ id: "inbox-folder", name: "Inbox", hidden: false, lists: [] }] : [];
      return Response.json({ folders });
    }
    match = /^\/space\/(\d+)\/list$/.exec(path);
    if (match) {
      const spaceId = match[1];
      return Response.json({
        lists: [...fake.lists.values()]
          .filter((list) => list.spaceId === spaceId && !list.folderId)
          .map((list) => ({ id: list.id, name: list.name })),
      });
    }
    match = /^\/folder\/([^/]+)\/list$/.exec(path);
    if (match) {
      const folderId = match[1];
      return Response.json({
        lists: [...fake.lists.values()]
          .filter((list) => list.folderId === folderId)
          .map((list) => ({ id: list.id, name: list.name })),
      });
    }
    match = /^\/list\/(\d+)$/.exec(path);
    if (match) {
      const list = fake.lists.get(match[1]);
      if (!list) return Response.json({ err: "List not found", ECODE: "ITEM_013" }, { status: 404 });
      return Response.json({ id: list.id, name: list.name, statuses: list.statuses, space: { id: list.spaceId } });
    }
    match = /^\/list\/(\d+)\/field$/.exec(path);
    if (match) return Response.json({ fields: fake.lists.get(match[1])?.fields ?? [] });
    match = /^\/list\/(\d+)\/task$/.exec(path);
    if (match && method === "POST") {
      if (fake.failCreate > 0) {
        fake.failCreate -= 1;
        return Response.json({ err: "Internal error", ECODE: "ITEM_500" }, { status: 500 });
      }
      const list = fake.lists.get(match[1])!;
      const id = `cu${fake.next++}`;
      const task: ClickUpTask = {
        id,
        name: body.name,
        description: body.description ?? "",
        text_content: body.description ?? "",
        status: statusOf(list, body.status ?? list.statuses[0].status),
        date_created: String(Date.now()),
        date_updated: String(Date.now()),
        due_date: body.due_date === undefined || body.due_date === null ? null : String(body.due_date),
        url: `https://app.clickup.com/t/${id}`,
        list: { id: list.id },
        custom_fields: list.fields.map((field) => ({ ...field })),
      };
      fake.tasks.set(id, task);
      return Response.json(task);
    }
    match = /^\/task\/([^/]+)\/field\/([^/]+)$/.exec(path);
    if (match && method === "POST") {
      const task = fake.tasks.get(match[1]);
      const field = task?.custom_fields?.find((item) => item.id === match![2]);
      if (!task || !field) return Response.json({ err: "Field not found" }, { status: 400 });
      field.value = body.value;
      return Response.json({});
    }
    match = /^\/task\/([^/]+)$/.exec(path);
    if (match) {
      const task = fake.tasks.get(match[1]);
      if (!task) return Response.json({ err: "Task not found, deleted", ECODE: "ITEM_013" }, { status: 404 });
      if (method === "PUT") {
        const list = fake.lists.get(task.list!.id)!;
        if (body.name !== undefined) task.name = body.name;
        if (body.due_date !== undefined) task.due_date = body.due_date === null ? null : String(body.due_date);
        if (body.status !== undefined) task.status = statusOf(list, body.status);
        task.date_updated = String(Date.now());
      }
      return Response.json(task);
    }
    match = /^\/team\/(\d+)\/task$/.exec(path);
    if (match) {
      const ids = url.searchParams.getAll("list_ids[]");
      const since = Number(url.searchParams.get("date_updated_gt") ?? 0);
      const page = Number(url.searchParams.get("page") ?? 0);
      assert.equal(url.searchParams.get("include_closed"), "true");
      const createdAfter = Number(url.searchParams.get("date_created_gt") ?? Number.NEGATIVE_INFINITY);
      const createdBefore = Number(url.searchParams.get("date_created_lt") ?? Number.POSITIVE_INFINITY);
      const all = [...fake.tasks.values()].filter(
        (task) =>
          ids.includes(task.list!.id) &&
          Number(task.date_updated) > since &&
          Number(task.date_created ?? 0) > createdAfter &&
          Number(task.date_created ?? 0) < createdBefore,
      );
      const slice = all.slice(page * 2, page * 2 + 2);
      return Response.json({ tasks: slice, last_page: page * 2 + 2 >= all.length });
    }
    match = /^\/team\/(\d+)\/webhook$/.exec(path);
    if (match && method === "POST") {
      const id = `wh-${fake.next++}`;
      const hook = {
        id,
        endpoint: body.endpoint,
        secret: `secret-${id}`,
        space_id: body.space_id ?? null,
        list_id: body.list_id ?? null,
      };
      fake.webhooks.set(id, hook);
      return Response.json({ id, webhook: { ...hook, events: body.events, health: { status: "active", fail_count: 0 } } });
    }
    if (match) return Response.json({ webhooks: [...fake.webhooks.values()] });
    match = /^\/webhook\/([^/]+)$/.exec(path);
    if (match && method === "DELETE") {
      fake.webhooks.delete(match[1]);
      return Response.json({});
    }
    return Response.json({ err: `Unexpected ${method} ${path}` }, { status: 500 });
  };
  return fetchImpl;
}

function remoteTask(fake: Fake, input: Partial<ClickUpTask> & { id: string; listId: string; orbit?: string }) {
  const list = fake.lists.get(input.listId)!;
  const task: ClickUpTask = {
    name: "Remote task",
    description: "",
    text_content: "",
    status: statusOf(list, list.statuses[0].status),
    date_updated: String(Date.now()),
    due_date: null,
    url: `https://app.clickup.com/t/${input.id}`,
    list: { id: list.id },
    custom_fields: list.fields.map((field) =>
      input.orbit !== undefined ? { ...field, value: input.orbit } : { ...field },
    ),
    ...input,
  };
  fake.tasks.set(input.id, task);
  return task;
}

async function settleLostCreate(id: string) {
  await getAdminPool().query(
    `update crm.tasks
     set clickup_sync = jsonb_set(clickup_sync, '{unconfirmed,at}', to_jsonb((clickup_sync->'unconfirmed'->>'at')::bigint - 180000))
     where id = $1 and clickup_sync ? 'unconfirmed'`,
    [id],
  );
}

async function taskRow(id: string) {
  const result = await getAdminPool().query<{
    clickup_task_id: string | null;
    clickup_list_id: string | null;
    clickup_url: string | null;
    clickup_error: string | null;
    clickup_sync: Record<string, unknown>;
    archived_at: Date | null;
    updated_at: Date;
  }>(
    `select clickup_task_id, clickup_list_id, clickup_url, clickup_error, clickup_sync, archived_at, updated_at
     from crm.tasks where id = $1`,
    [id],
  );
  return result.rows[0];
}

async function importedTask(workspaceId: string, clickupTaskId: string) {
  const result = await getAdminPool().query<{
    id: string;
    title: string;
    due_at: Date | null;
    due_has_time: boolean;
    completed_at: Date | null;
    archived_at: Date | null;
    contact_id: string | null;
    company_id: string | null;
  }>(
    `select id, title, due_at, due_has_time, completed_at, archived_at, contact_id, company_id
     from crm.tasks where workspace_id = $1 and clickup_task_id = $2`,
    [workspaceId, clickupTaskId],
  );
  return result.rows[0] ?? null;
}

function puts(fake: Fake, taskId: string) {
  return fake.requests.filter((item) => item.method === "PUT" && item.path === `/task/${taskId}`);
}

before(async () => {
  await resetDatabase();
});

beforeEach(() => {
  clearClickUpCache();
  process.env.CLICKUP_API_TOKEN = TOKEN;
  process.env.SITE_URL = SITE;
  delete process.env.CLICKUP_API_BASE_URL;
});

after(async () => {
  delete process.env.CLICKUP_API_TOKEN;
  delete process.env.SITE_URL;
  await getPool().end();
});

describe("clickup client", () => {
  it("converts London due dates both ways", () => {
    assert.deepEqual(toClickUpDue("2026-11-03T14:30:00.000Z", true), { due_date: Date.UTC(2026, 10, 3, 14, 30), due_date_time: true });
    assert.deepEqual(toClickUpDue(new Date(Date.UTC(2026, 5, 30, 23, 0)).toISOString(), false), {
      due_date: Date.UTC(2026, 5, 30, 23, 0),
      due_date_time: false,
    });
    assert.deepEqual(toClickUpDue(new Date(Date.UTC(2026, 5, 30, 23, 0)).toISOString(), true), {
      due_date: Date.UTC(2026, 5, 30, 23, 0),
      due_date_time: true,
    });
    assert.deepEqual(toClickUpDue("2026-07-01T13:15:00.000Z", false), { due_date: Date.UTC(2026, 5, 30, 23, 0), due_date_time: false });
    assert.deepEqual(toClickUpDue(null, false), { due_date: null, due_date_time: false });
    assert.deepEqual(readClickUpDue({ due_date: String(Date.UTC(2026, 6, 1, 13, 15)), due_date_time: true }), {
      dueAt: new Date(Date.UTC(2026, 6, 1, 13, 15)).toISOString(),
      dueHasTime: true,
    });
    assert.deepEqual(readClickUpDue({ due_date: String(Date.UTC(2026, 6, 1, 13, 15)), due_date_time: false }), {
      dueAt: new Date(Date.UTC(2026, 5, 30, 23, 0)).toISOString(),
      dueHasTime: false,
    });
    assert.equal(
      fromClickUpDue({ due_date: String(Date.UTC(2026, 6, 1, 3, 0)) }),
      new Date(Date.UTC(2026, 5, 30, 23, 0)).toISOString(),
    );
    assert.equal(
      fromClickUpDue({ due_date: String(Date.UTC(2026, 6, 1, 13, 15)) }),
      new Date(Date.UTC(2026, 6, 1, 13, 15)).toISOString(),
    );
    assert.equal(
      fromClickUpDue({ due_date: String(Date.UTC(2026, 6, 1, 13, 15)), due_date_time: false }),
      new Date(Date.UTC(2026, 5, 30, 23, 0)).toISOString(),
    );
    assert.equal(fromClickUpDue({ due_date: null }), null);
  });

  it("verifies hex HMAC signatures in constant time", () => {
    const body = JSON.stringify({ event: "taskUpdated", task_id: "abc" });
    const signature = signClickUpWebhook("s3cret", body);
    assert.equal(verifyClickUpSignature("s3cret", body, signature), true);
    assert.equal(verifyClickUpSignature("s3cret", body, signature.toUpperCase()), true);
    assert.equal(verifyClickUpSignature("other", body, signature), false);
    assert.equal(verifyClickUpSignature("s3cret", `${body} `, signature), false);
    assert.equal(verifyClickUpSignature("s3cret", body, "abc"), false);
    assert.equal(verifyClickUpSignature("s3cret", body, null), false);
  });

  it("waits for the rate limit reset and gives up near the deadline", async () => {
    const fake = makeFake();
    fake.rateLimited = 1;
    const sleeps: number[] = [];
    const api = clickupClient({
      token: TOKEN,
      fetchImpl: clickup(fake),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const user = await api.getUser();
    assert.equal(user.id, 101);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 1_000 && sleeps[0] <= 15_000);
    fake.rateLimited = 1;
    const short = clickupClient({
      token: TOKEN,
      fetchImpl: clickup(fake),
      sleep: async () => assert.fail("should not sleep past the deadline"),
      deadline: Date.now() + 2_500,
    });
    await assert.rejects(short.getUser(), /ClickUp is busy\. Orbit will retry\./);
  });
});

describe("clickup sync", () => {
  let owner: UserActor;
  let acmeId: string;
  let globexId: string;
  let janeId: string;
  let bobId: string;
  const fake = makeFake();
  const fetchImpl = clickup(fake);
  const RELATIONSHIPS = "901223313517";
  const ZEUS = "901219828897";
  const TODOIST = "901219833963";

  before(async () => {
    owner = await createUser("mark@orbit.test", "Mark Ridgeon");
    acmeId = (await createCompany(owner, { name: "Acme", domain: "acme.com" })).body.company.id;
    globexId = (await createCompany(owner, { name: "Globex", domain: "globex.com" })).body.company.id;
    janeId = (
      await createContact(owner, { companyId: acmeId, firstName: "Jane", lastName: "Doe", email: "jane@acme.com" })
    ).body.contact.id;
    bobId = (
      await createContact(owner, { companyId: globexId, firstName: "Bob", lastName: "Stone", email: "bob@globex.com" })
    ).body.contact.id;
  });

  it("validates settings against the token's workspace and lists", async () => {
    assert.equal(await getClickUpPicker(owner), null);
    const view = await getClickUpSettings(owner, { fetchImpl });
    assert.equal(view.configured, true);
    assert.equal(view.teamId, TEAM);
    assert.deepEqual(view.user, { username: "Mark Ridgeon", email: "mark@orbit.test" });
    assert.deepEqual(
      view.lists.map((list) => [list.id, list.spaceName, list.folderName]),
      [
        [RELATIONSHIPS, "Eclipse", null],
        [ZEUS, "Zeus", null],
        [TODOIST, "Triage", "Inbox"],
      ],
    );
    await assert.rejects(
      saveClickUpSettings(owner, { teamId: "123", defaultListId: null, watchedListIds: [] }, { fetchImpl }),
      /workspace this token can see/,
    );
    await assert.rejects(
      saveClickUpSettings(owner, { teamId: TEAM, defaultListId: null, watchedListIds: [RELATIONSHIPS, "999"] }, { fetchImpl }),
      /Choose lists from the selected ClickUp workspace/,
    );
    await assert.rejects(
      saveClickUpSettings(owner, { teamId: TEAM, defaultListId: "999", watchedListIds: [] }, { fetchImpl }),
      /default list/,
    );
    const member = { ...owner, role: "member" as const, scopes: owner.scopes.filter((scope) => scope !== "admin") };
    await assert.rejects(
      saveClickUpSettings(member, { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [] }, { fetchImpl }),
    );
    await assert.rejects(
      createTaskWithClickUp(owner, { title: "Too early", contactId: janeId }, RELATIONSHIPS, { fetchImpl }),
      /Choose a ClickUp workspace/,
    );
    const saved = await saveClickUpSettings(
      owner,
      { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [RELATIONSHIPS, ZEUS, ZEUS] },
      { fetchImpl },
    );
    assert.deepEqual(saved.watchedListIds, [RELATIONSHIPS, ZEUS]);
    const picker = await getClickUpPicker(owner);
    assert.equal(picker?.listId, RELATIONSHIPS);
    assert.equal(picker?.lists.length, 3);
    await assert.rejects(
      createTaskWithClickUp(owner, { title: "Wrong list", contactId: janeId }, "999", { fetchImpl }),
      /Choose a ClickUp list/,
    );
  });

  it("creates the ClickUp task when an Orbit task is added", async () => {
    const created = await createTaskWithClickUp(
      owner,
      { title: "Send the proposal", description: "Pricing v2", contactId: janeId, dueAt: "2026-11-03T14:30" },
      RELATIONSHIPS,
      { fetchImpl },
    );
    assert.equal(created.clickupError, null);
    const row = await taskRow(created.task.id);
    assert.ok(row.clickup_task_id);
    assert.equal(row.clickup_list_id, RELATIONSHIPS);
    assert.equal(row.clickup_url, `https://app.clickup.com/t/${row.clickup_task_id}`);
    const post = fake.requests.find((item) => item.method === "POST" && item.path === `/list/${RELATIONSHIPS}/task`);
    const body = post?.body as Record<string, unknown>;
    assert.equal(body.name, "Send the proposal");
    assert.equal(body.due_date, Date.UTC(2026, 10, 3, 14, 30));
    assert.equal(body.due_date_time, true);
    assert.deepEqual(body.assignees, [101]);
    assert.match(String(body.description), /^Pricing v2\n\nContact: Jane Doe\nCompany: Acme\nOrbit: https:\/\/orbit\.example\.com\/contacts\//);
    assert.ok(String(body.description).includes(`${SITE}/contacts/${janeId}`));
    const remote = fake.tasks.get(row.clickup_task_id!)!;
    assert.equal(remote.custom_fields?.[0].value, `${SITE}/contacts/${janeId}`);

    const summer = await createTaskWithClickUp(
      owner,
      { title: "Check in with Globex", companyId: globexId, dueAt: "2026-07-01" },
      ZEUS,
      { fetchImpl },
    );
    const summerRow = await taskRow(summer.task.id);
    const zeusPost = fake.requests.filter((item) => item.method === "POST" && item.path === `/list/${ZEUS}/task`).at(-1);
    assert.equal((zeusPost?.body as Record<string, unknown>).due_date, Date.UTC(2026, 5, 30, 23, 0));
    assert.equal((zeusPost?.body as Record<string, unknown>).due_date_time, false);
    assert.match(String((zeusPost?.body as Record<string, unknown>).description), /Company: Globex\nOrbit: https:\/\/orbit\.example\.com\/companies\//);
    assert.equal(fake.tasks.get(summerRow.clickup_task_id!)?.custom_fields?.[0].value, `${SITE}/companies/${globexId}`);
    assert.equal((await getClickUpPicker(owner))?.listId, ZEUS);

    const local = await createTaskWithClickUp(owner, { title: "Orbit only", companyId: acmeId }, null, { fetchImpl });
    assert.equal((await taskRow(local.task.id)).clickup_list_id, null);
  });

  it("maps completion and reopening to the list's statuses", async () => {
    const created = await createTaskWithClickUp(owner, { title: "Close the loop", contactId: bobId }, RELATIONSHIPS, { fetchImpl });
    const id = created.task.id;
    const remoteId = (await taskRow(id)).clickup_task_id!;
    await completeTask(owner, id);
    assert.equal(await pushClickUpTask(owner, id, { fetchImpl }), "pushed");
    assert.deepEqual(puts(fake, remoteId).at(-1)?.body, { status: "done" });
    assert.equal(fake.tasks.get(remoteId)?.status?.type, "closed");
    await updateTask(owner, id, { completed: false });
    await pushClickUpTask(owner, id, { fetchImpl });
    assert.deepEqual(puts(fake, remoteId).at(-1)?.body, { status: "to do" });
    assert.equal(await pushClickUpTask(owner, id, { fetchImpl }), "unchanged");

    const zeus = await createTaskWithClickUp(owner, { title: "Zeus follow-up", companyId: globexId }, ZEUS, { fetchImpl });
    const zeusRemote = (await taskRow(zeus.task.id)).clickup_task_id!;
    await completeTask(owner, zeus.task.id);
    await pushClickUpTask(owner, zeus.task.id, { fetchImpl });
    assert.deepEqual(puts(fake, zeusRemote).at(-1)?.body, { status: "complete" });
    await updateTask(owner, zeus.task.id, { completed: false, title: "Zeus follow-up call", dueAt: null });
    await pushClickUpTask(owner, zeus.task.id, { fetchImpl });
    assert.deepEqual(puts(fake, zeusRemote).at(-1)?.body, {
      name: "Zeus follow-up call",
      status: "backlog",
    });
  });

  it("links watched ClickUp tasks to contacts and companies when polling", async () => {
    const twoDaysAgo = String(Date.now() - 2 * 24 * 60 * 60 * 1000);
    remoteTask(fake, { id: "byemail", listId: RELATIONSHIPS, name: "Intro call", orbit: "Jane@Acme.com", due_date: String(Date.UTC(2026, 6, 1, 3, 0)) });
    remoteTask(fake, { id: "bydomain", listId: ZEUS, name: "Renewal", orbit: "https://www.globex.com/" });
    remoteTask(fake, { id: "byurl", listId: RELATIONSHIPS, name: "Board pack", orbit: `${SITE}/companies/${acmeId}` });
    remoteTask(fake, {
      id: "bydescurl",
      listId: ZEUS,
      name: "Send deck",
      text_content: `Context: https://orbit.example.com/contacts/${bobId} please`,
    });
    remoteTask(fake, {
      id: "bydescemail",
      listId: RELATIONSHIPS,
      name: "Reply to Bob",
      markdown_description: "From mark@orbit.test: email **bob@globex.com** back",
      status: { status: "done", type: "closed" },
    });
    remoteTask(fake, { id: "nolink", listId: RELATIONSHIPS, name: "Buy milk", text_content: "nobody@nowhere.example" });
    remoteTask(fake, { id: "unwatched", listId: TODOIST, name: "Todoist item", text_content: "jane@acme.com" });
    remoteTask(fake, { id: "stale", listId: RELATIONSHIPS, name: "Old", orbit: "jane@acme.com", date_updated: String(Date.now() - 30 * 24 * 60 * 60 * 1000) });
    const result = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(result.error, undefined);
    assert.equal(result.imported, 5);
    assert.equal(result.complete, true);
    const email = await importedTask(owner.workspaceId, "byemail");
    assert.equal(email?.title, "Intro call");
    assert.equal(email?.contact_id, janeId);
    assert.equal(email?.company_id, acmeId);
    assert.equal(email?.due_at?.toISOString(), new Date(Date.UTC(2026, 5, 30, 23, 0)).toISOString());
    assert.equal(email?.due_has_time, false);
    assert.equal((await importedTask(owner.workspaceId, "bydomain"))?.company_id, globexId);
    const byUrl = await importedTask(owner.workspaceId, "byurl");
    assert.equal(byUrl?.company_id, acmeId);
    assert.equal(byUrl?.contact_id, null);
    assert.equal((await importedTask(owner.workspaceId, "bydescurl"))?.contact_id, bobId);
    const byDescEmail = await importedTask(owner.workspaceId, "bydescemail");
    assert.equal(byDescEmail?.contact_id, bobId);
    assert.ok(byDescEmail?.completed_at);
    assert.equal(await importedTask(owner.workspaceId, "nolink"), null);
    assert.equal(await importedTask(owner.workspaceId, "unwatched"), null);
    assert.equal(await importedTask(owner.workspaceId, "stale"), null);
    const pages = fake.requests.filter((item) => item.path.startsWith(`/team/${TEAM}/task`));
    assert.ok(pages.length >= 3);
    assert.ok(Number(new URL(`https://x${pages[0].path}`).searchParams.get("date_updated_gt")) < Number(twoDaysAgo));
    const task = await getTask(owner, email!.id);
    assert.equal(task.clickupUrl, "https://app.clickup.com/t/byemail");

    const again = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(again.imported, 0);
    assert.equal(again.updated, 0);
  });

  it("applies ClickUp edits, keeps newer Orbit edits, and ignores its own echoes", async () => {
    const before = await importedTask(owner.workspaceId, "byemail");
    const remote = fake.tasks.get("byemail")!;
    remote.name = "Intro call (moved)";
    remote.due_date = String(Date.UTC(2026, 6, 8, 9, 30));
    remote.date_updated = String(Date.now() + 1_000);
    const synced = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(synced.updated, 1);
    const after = await importedTask(owner.workspaceId, "byemail");
    assert.equal(after?.title, "Intro call (moved)");
    assert.equal(after?.due_at?.toISOString(), new Date(Date.UTC(2026, 6, 8, 9, 30)).toISOString());
    assert.equal(after?.due_has_time, true);
    assert.equal(before?.id, after?.id);
    assert.equal(puts(fake, "byemail").length, 0);

    await updateTask(owner, after!.id, { title: "Intro call with Jane" });
    assert.equal(await pushClickUpTask(owner, after!.id, { fetchImpl }), "pushed");
    assert.equal(remote.name, "Intro call with Jane");
    const audits = await getAdminPool().query("select count(*)::int as total from crm.audit_events where entity_id = $1", [after!.id]);
    const echoed = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(echoed.updated, 0);
    assert.equal(echoed.pushed, 0);
    const auditsAfter = await getAdminPool().query("select count(*)::int as total from crm.audit_events where entity_id = $1", [after!.id]);
    assert.equal(auditsAfter.rows[0].total, audits.rows[0].total);
    assert.equal(puts(fake, "byemail").length, 1);

    const requestsBefore = fake.requests.length;
    const pushedAt = Number((await taskRow(after!.id)).clickup_sync.pushedAt);
    const echo = await processClickUpEvent(owner, { event: "taskUpdated", taskId: "byemail", newestAt: pushedAt + 500 }, { fetchImpl });
    assert.equal(echo, "echo");
    assert.equal(fake.requests.length, requestsBefore);

    remote.name = "Older ClickUp rename";
    remote.date_updated = String(Date.now() - 60_000);
    await updateTask(owner, after!.id, { title: "Newest Orbit title" });
    const raced = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(raced.updated, 0);
    assert.equal(raced.pushed, 1);
    assert.equal((await importedTask(owner.workspaceId, "byemail"))?.title, "Newest Orbit title");
    assert.equal(remote.name, "Newest Orbit title");
  });

  it("leaves a migrated date-only task alone on a ClickUp edit, and pulls a change between timed and date only", async () => {
    const remote = remoteTask(fake, {
      id: "migrated",
      listId: RELATIONSHIPS,
      name: "Send the deck",
      orbit: "jane@acme.com",
      due_date: String(Date.UTC(2026, 6, 1, 8, 0)),
      due_date_time: true,
    });
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const imported = await importedTask(owner.workspaceId, "migrated");
    assert.equal(imported?.due_has_time, true);
    await getAdminPool().query(
      `update crm.tasks set due_at = '2026-06-30T23:00:00Z', due_has_time = false, scheduled_by = null,
         clickup_sync = (clickup_sync - 'dueHasTime') || '{"dueAt": "2026-06-30T23:00:00.000Z"}'::jsonb
       where id = $1`,
      [imported!.id],
    );
    remote.name = "Send the deck to Jane";
    remote.date_updated = String(Date.now() + 2_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const edited = await importedTask(owner.workspaceId, "migrated");
    assert.equal(edited?.title, "Send the deck to Jane");
    assert.equal(edited?.due_at?.toISOString(), "2026-06-30T23:00:00.000Z");
    assert.equal(edited?.due_has_time, false);
    assert.equal(puts(fake, "migrated").length, 0);

    assert.equal((await taskRow(edited!.id)).clickup_sync.remoteDueAt, "2026-07-01T08:00:00.000Z");
    remote.due_date = String(Date.UTC(2026, 6, 1, 13, 0));
    remote.due_date_time = true;
    remote.date_updated = String(Date.now() + 4_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const timed = await importedTask(owner.workspaceId, "migrated");
    assert.equal(timed?.due_at?.toISOString(), "2026-07-01T13:00:00.000Z");
    assert.equal(timed?.due_has_time, true);

    remote.due_date_time = false;
    remote.date_updated = String(Date.now() + 6_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const dayOnly = await importedTask(owner.workspaceId, "migrated");
    assert.equal(dayOnly?.due_at?.toISOString(), "2026-06-30T23:00:00.000Z");
    assert.equal(dayOnly?.due_has_time, false);
    assert.equal(puts(fake, "migrated").length, 0);

    await updateTask(owner, dayOnly!.id, { dueAt: "2026-07-01T04:00" });
    assert.equal(await pushClickUpTask(owner, dayOnly!.id, { fetchImpl }), "pushed");
    delete remote.due_date_time;
    remote.due_date = String(Date.UTC(2026, 6, 1, 3, 0));
    remote.name = "Send the deck early";
    remote.date_updated = String(Date.now() + 8_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const early = await importedTask(owner.workspaceId, "migrated");
    assert.equal(early?.title, "Send the deck early");
    assert.equal(early?.due_at?.toISOString(), "2026-07-01T03:00:00.000Z");
    assert.equal(early?.due_has_time, true);
  });

  it("archives the Orbit task when the ClickUp task is deleted", async () => {
    const linked = await importedTask(owner.workspaceId, "bydomain");
    fake.tasks.delete("bydomain");
    const outcome = await processClickUpEvent(owner, { event: "taskDeleted", taskId: "bydomain", newestAt: null }, { fetchImpl });
    assert.equal(outcome, "archived");
    assert.ok((await importedTask(owner.workspaceId, "bydomain"))?.archived_at);
    assert.equal(await processClickUpEvent(owner, { event: "taskDeleted", taskId: "never-linked", newestAt: null }, { fetchImpl }), "ignored");
    const audit = await getAdminPool().query<{ event_type: string; source: string }>(
      "select event_type, source from crm.audit_events where entity_id = $1 order by created_at desc limit 1",
      [linked!.id],
    );
    assert.deepEqual(audit.rows[0], { event_type: "task.archived", source: "clickup" });

    const verify = await importedTask(owner.workspaceId, "byurl");
    fake.tasks.delete("byurl");
    await getAdminPool().query("update crm.tasks set clickup_synced_at = now() - interval '7 hours' where id = $1", [verify!.id]);
    const result = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(result.archived, 1);
    assert.ok((await importedTask(owner.workspaceId, "byurl"))?.archived_at);

    const archivedOrbit = await createTaskWithClickUp(owner, { title: "Archive me", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const remoteId = (await taskRow(archivedOrbit.task.id)).clickup_task_id!;
    await getAdminPool().query("update crm.tasks set archived_at = now() where id = $1", [archivedOrbit.task.id]);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.ok(fake.tasks.has(remoteId));
  });

  it("records a failed push without blocking the Orbit task and retries it", async () => {
    fake.failCreate = 1;
    const created = await createTaskWithClickUp(owner, { title: "Flaky push", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    assert.equal(created.clickupError, "Couldn't reach ClickUp. Try again.");
    const failed = await taskRow(created.task.id);
    assert.equal(failed.clickup_task_id, null);
    assert.equal(failed.clickup_list_id, RELATIONSHIPS);
    assert.equal(failed.clickup_error, "Couldn't reach ClickUp. Try again.");
    assert.doesNotMatch(failed.clickup_error ?? "", /Internal error|ITEM_500/);
    assert.equal((await getTask(owner, created.task.id)).clickupError, failed.clickup_error);
    await settleLostCreate(created.task.id);
    const retried = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(retried.pushed, 1);
    const fixed = await taskRow(created.task.id);
    assert.ok(fixed.clickup_task_id);
    assert.equal(fixed.clickup_error, null);
    const poll = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(poll.imported, 0);
    const copies = await getAdminPool().query("select count(*)::int as total from crm.tasks where title = 'Flaky push'");
    assert.equal(copies.rows[0].total, 1);
  });

  it("links the ClickUp task instead of making a second one when ClickUp's reply to a create is lost", async () => {
    const lost: typeof fetch = async (input, init) => {
      const response = await fetchImpl(input, init);
      if ((init?.method ?? "GET") === "POST" && /\/list\/\d+\/task$/.test(new URL(String(input)).pathname)) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return response;
    };
    const remoteCopies = (name: string) => [...fake.tasks.values()].filter((task) => task.name === name);
    const orbitCopies = async (name: string) =>
      (await getAdminPool().query<{ id: string; clickup_task_id: string | null }>("select id, clickup_task_id from crm.tasks where title = $1", [name])).rows;

    for (const [name, listId] of [
      ["Lost reply on a watched list", RELATIONSHIPS],
      ["Lost reply on another list", TODOIST],
    ] as const) {
      const created = await createTaskWithClickUp(owner, { title: name, contactId: janeId }, listId, { fetchImpl: lost });
      assert.ok(created.clickupError);
      assert.equal(remoteCopies(name).length, 1);
      await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
      await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
      assert.equal(remoteCopies(name).length, 1, name);
      const rows = await orbitCopies(name);
      assert.equal(rows.length, 1, name);
      assert.equal(rows[0].clickup_task_id, remoteCopies(name)[0].id);
      const row = await taskRow(rows[0].id);
      assert.equal(row.clickup_error, null);
      assert.equal(row.clickup_sync.unconfirmed, undefined);
    }
  });

  it("links each of two lost creates with the same title to its own ClickUp task", async () => {
    const lost: typeof fetch = async (input, init) => {
      const response = await fetchImpl(input, init);
      if ((init?.method ?? "GET") === "POST" && /\/list\/\d+\/task$/.test(new URL(String(input)).pathname)) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return response;
    };
    const name = "Twice lost";
    const first = (await createTaskWithClickUp(owner, { title: name, contactId: janeId }, RELATIONSHIPS, { fetchImpl: lost })).task;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = (await createTaskWithClickUp(owner, { title: name, contactId: janeId }, RELATIONSHIPS, { fetchImpl: lost })).task;
    await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
    await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
    const remote = [...fake.tasks.values()].filter((task) => task.name === name).sort((a, b) => Number(a.date_created) - Number(b.date_created));
    assert.equal(remote.length, 2);
    assert.equal((await taskRow(first.id)).clickup_task_id, remote[0].id);
    assert.equal((await taskRow(second.id)).clickup_task_id, remote[1].id);
    const copies = await getAdminPool().query<{ n: number }>("select count(*)::int as n from crm.tasks where title = $1", [name]);
    assert.equal(copies.rows[0].n, 2);
  });

  it("doesn't take a same-titled ClickUp task made well after a create that never arrived", async () => {
    const unsent: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST" && /\/list\/\d+\/task$/.test(new URL(String(input)).pathname)) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return fetchImpl(input, init);
    };
    const name = "Never arrived";
    const task = (await createTaskWithClickUp(owner, { title: name, contactId: janeId }, RELATIONSHIPS, { fetchImpl: unsent })).task;
    assert.ok((await taskRow(task.id)).clickup_sync.unconfirmed);
    const later = remoteTask(fake, { id: "madebyhand", listId: RELATIONSHIPS, name, date_created: String(Date.now() + 10 * 60 * 1000) });
    await settleLostCreate(task.id);
    await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
    const linked = (await taskRow(task.id)).clickup_task_id;
    assert.ok(linked);
    assert.notEqual(linked, later.id);
    assert.equal([...fake.tasks.values()].filter((item) => item.name === name).length, 2);
  });

  it("links a lost create in the list it was sent to, even when the Orbit task's list changed before the next sync", async () => {
    const lost: typeof fetch = async (input, init) => {
      const response = await fetchImpl(input, init);
      if ((init?.method ?? "GET") === "POST" && /\/list\/\d+\/task$/.test(new URL(String(input)).pathname)) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return response;
    };
    const name = "Moved before sync";
    const task = (await createTaskWithClickUp(owner, { title: name, contactId: janeId }, RELATIONSHIPS, { fetchImpl: lost })).task;
    await getAdminPool().query("update crm.tasks set clickup_list_id = $2 where id = $1", [task.id, ZEUS]);
    await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
    await withStrictPool(() => syncClickUp({ actor: owner, force: true, fetchImpl }));
    const remote = [...fake.tasks.values()].filter((item) => item.name === name);
    assert.equal(remote.length, 1);
    const row = await taskRow(task.id);
    assert.equal(row.clickup_task_id, remote[0].id);
    assert.equal(row.clickup_list_id, RELATIONSHIPS);
  });

  it("forgets a lost create only when ClickUp's answer to the lookup settles it", async () => {
    const unsent: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST" && /\/list\/\d+\/task$/.test(new URL(String(input)).pathname)) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return fetchImpl(input, init);
    };
    for (const [status, forgets] of [
      [401, false],
      [429, false],
      [503, false],
      [404, true],
    ] as const) {
      const task = (await createTaskWithClickUp(owner, { title: `Lookup answered ${status}`, contactId: janeId }, TODOIST, { fetchImpl: unsent })).task;
      assert.ok((await taskRow(task.id)).clickup_sync.unconfirmed);
      const answering: typeof fetch = async (input, init) => {
        if (new URL(String(input)).searchParams.has("date_created_gt")) return Response.json({ err: "No", ECODE: "TEST" }, { status, headers: { "retry-after": "0" } });
        return fetchImpl(input, init);
      };
      await syncClickUp({ actor: owner, force: true, fetchImpl: answering, sleep: async () => {} });
      const row = await taskRow(task.id);
      assert.equal(row.clickup_task_id, null, String(status));
      assert.equal(row.clickup_sync.unconfirmed === undefined, forgets, String(status));
      assert.ok(row.clickup_error, String(status));
      await getAdminPool().query("update crm.tasks set archived_at = now() where id = $1", [task.id]);
    }
  });

  it("sends follow-up tasks suggested after an email to the default list", async () => {
    const company = (await createCompany(owner, { name: "Initech", domain: "initech-mail.test" })).body.company;
    await createContact(owner, { companyId: company.id, firstName: "Peter", lastName: "Gibbons", email: "peter@initech-mail.test" });
    await saveMailbox(owner, {
      email: "mark@orbit.test",
      refreshToken: "refresh-token",
      accessToken: "access-token",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const filed = await fileInboundMessages(owner, [
        {
          providerMessageId: "msg-initech",
          subject: "TPS reports",
          preview: "Did you get the memo?",
          fromEmail: "peter@initech-mail.test",
          receivedAt: new Date().toISOString(),
        },
      ]);
      assert.equal(filed.followUps, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
    const pool = getAdminPool();
    const row = await pool.query<{ clickup_task_id: string | null; clickup_list_id: string | null }>(
      "select clickup_task_id, clickup_list_id from crm.tasks where company_id = $1 and title = 'Reply to Peter Gibbons: TPS reports'",
      [company.id],
    );
    assert.equal(row.rows[0]?.clickup_list_id, RELATIONSHIPS);
    assert.ok(row.rows[0]?.clickup_task_id);
  });

  it("verifies webhook signatures before any work and ignores replays", async () => {
    delete process.env.SITE_URL;
    await assert.rejects(enableClickUpWebhook(owner, "http://localhost:4173", { fetchImpl }), /SITE_URL/);
    process.env.SITE_URL = SITE;
    const enabled = await enableClickUpWebhook(owner, "http://localhost:4173", { fetchImpl });
    assert.equal(enabled.enabled, true);
    const hook = [...fake.webhooks.values()][0];
    assert.equal(hook.endpoint, `${SITE}/api/clickup/webhook?workspace=${owner.workspaceId}`);
    assert.equal(hook.space_id, null);
    assert.equal(hook.list_id, null);
    const stored = await getAdminPool().query<{ webhook_secret: string; webhook_scope: string }>(
      "select webhook_secret, webhook_scope from crm.integration_state where workspace_id = $1 and source = 'clickup'",
      [owner.workspaceId],
    );
    assert.notEqual(stored.rows[0].webhook_secret, hook.secret);
    assert.equal(stored.rows[0].webhook_scope, "team");

    await saveClickUpSettings(owner, { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [RELATIONSHIPS] }, { fetchImpl });
    const scoped = [...fake.webhooks.values()];
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].list_id, Number(RELATIONSHIPS));
    await saveClickUpSettings(owner, { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [RELATIONSHIPS, ZEUS] }, { fetchImpl });
    const secret = [...fake.webhooks.values()][0].secret;

    remoteTask(fake, { id: "hooked", listId: RELATIONSHIPS, name: "From webhook", orbit: "bob@globex.com" });
    const body = JSON.stringify({
      event: "taskCreated",
      task_id: "hooked",
      webhook_id: [...fake.webhooks.values()][0].id,
      history_items: [{ id: "h1", date: String(Date.now()), field: "task_creation" }],
    });
    const scheduled: (() => Promise<unknown>)[] = [];
    const schedule = (task: () => Promise<unknown>) => {
      scheduled.push(task);
    };
    const send = (signature: string | null, payload = body) =>
      handleClickUpWebhook(
        new Request(`${SITE}/api/clickup/webhook`, {
          method: "POST",
          headers: signature ? { "x-signature": signature } : {},
          body: payload,
        }),
        { fetchImpl, schedule },
      );
    const upstream = fake.requests.length;
    assert.equal((await send(null)).status, 401);
    assert.equal((await send("f".repeat(64))).status, 401);
    assert.equal((await send(signClickUpWebhook("wrong", body))).status, 401);
    assert.equal((await send(signClickUpWebhook(secret, `${body} `))).status, 401);
    assert.equal(fake.requests.length, upstream);
    assert.equal(scheduled.length, 0);
    const good = await send(signClickUpWebhook(secret, body));
    assert.equal(good.status, 200);
    assert.equal(scheduled.length, 1);
    assert.equal(await scheduled[0](), "imported");
    assert.equal((await importedTask(owner.workspaceId, "hooked"))?.contact_id, bobId);
    const replay = await send(signClickUpWebhook(secret, body));
    assert.deepEqual(await replay.json(), { ok: true, duplicate: true });
    assert.equal(scheduled.length, 1);
    const stale = JSON.stringify({
      event: "taskUpdated",
      task_id: "hooked",
      history_items: [{ id: "h-old", date: String(Date.now() - 3 * 24 * 60 * 60 * 1000) }],
    });
    const old = await send(signClickUpWebhook(secret, stale), stale);
    assert.deepEqual(await old.json(), { ok: true, ignored: true });
    assert.equal(scheduled.length, 1);
    const broken = "{not json";
    assert.equal((await send(signClickUpWebhook(secret, broken), broken)).status, 400);

    delete process.env.CLICKUP_API_TOKEN;
    assert.equal((await send(signClickUpWebhook(secret, body))).status, 404);
  });

  it("assigns tasks to the matching ClickUp person, and imports ClickUp assignments to the right owner", async () => {
    const db = getAdminPool();
    const add = async (email: string, name: string) => {
      const id = (await db.query<{ id: string }>("select private.create_local_user($1, 'password-123', $2) as id", [email, name])).rows[0].id;
      await db.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, id]);
      return id;
    };
    const sam = await add("sam@orbit.test", "Sam Colleague");
    const ola = await add("ola@orbit.test", "Ola Outside");
    const post = () => fake.requests.filter((item) => item.method === "POST" && item.path === `/list/${RELATIONSHIPS}/task`).at(-1)?.body as Record<string, unknown>;

    await createTaskWithClickUp(owner, { title: "Sam's follow-up", contactId: janeId, ownerId: sam }, RELATIONSHIPS, { fetchImpl });
    assert.deepEqual(post().assignees, [202]);
    await createTaskWithClickUp(owner, { title: "Ola's follow-up", contactId: janeId, ownerId: ola }, RELATIONSHIPS, { fetchImpl });
    assert.deepEqual(post().assignees, []);
    await createTaskWithClickUp(owner, { title: "Mark's follow-up", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    assert.deepEqual(post().assignees, [101]);

    remoteTask(fake, { id: "forsam", listId: RELATIONSHIPS, name: "Sam calls Jane", orbit: "jane@acme.com", assignees: [{ id: 202, email: "sam@orbit.test" }] });
    remoteTask(fake, { id: "nobody", listId: RELATIONSHIPS, name: "Unassigned in ClickUp", orbit: "jane@acme.com" });
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const owners = await db.query<{ clickup_task_id: string; owner_id: string | null }>(
      "select clickup_task_id, owner_id from crm.tasks where clickup_task_id in ('forsam', 'nobody')",
    );
    const byId = Object.fromEntries(owners.rows.map((row) => [row.clickup_task_id, row.owner_id]));
    assert.equal(byId.forsam, sam);
    assert.equal(byId.nobody, owner.userId);
    const imported = await db.query("select 1 from crm.task_participants p join crm.tasks t on t.id = p.task_id where t.clickup_task_id = 'forsam'");
    assert.equal(imported.rowCount, 0);
    const tagged = await db.query(
      "select 1 from crm.audit_events e join crm.tasks t on t.id = e.entity_id where t.clickup_task_id = 'forsam' and e.event_type like 'task.participant_%'",
    );
    assert.equal(tagged.rowCount, 0);
    await db.query("delete from crm.workspace_members where user_id = any($1::uuid[])", [[sam, ola]]);
  });

  it("imports a teammate's timed ClickUp task as that teammate, keeping its time, and never echoes it back", async () => {
    const db = getAdminPool();
    const tia = (await db.query<{ id: string }>("select private.create_local_user($1, 'password-123', $2) as id", ["tia@orbit.test", "Tia Teammate"])).rows[0].id;
    await db.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, tia]);
    const remote = remoteTask(fake, {
      id: "fortia",
      listId: RELATIONSHIPS,
      name: "Tia calls Jane",
      orbit: "jane@acme.com",
      assignees: [{ id: 303, email: "tia@orbit.test" }],
      due_date: String(Date.UTC(2026, 6, 1, 13, 0)),
      due_date_time: true,
    });
    const mine = remoteTask(fake, { id: "formark", listId: RELATIONSHIPS, name: "Mark calls Jane", orbit: "jane@acme.com", due_date: String(Date.UTC(2026, 6, 2, 13, 0)), due_date_time: true });
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const theirs = await importedTask(owner.workspaceId, "fortia");
    assert.equal(theirs?.due_has_time, true);
    assert.equal(theirs?.due_at?.toISOString(), "2026-07-01T13:00:00.000Z");
    const made = await db.query<{ owner_id: string; created_by_user_id: string }>("select owner_id, created_by_user_id from crm.tasks where id = $1", [theirs!.id]);
    assert.deepEqual(made.rows[0], { owner_id: tia, created_by_user_id: tia });
    await assert.rejects(getTask(owner, theirs!.id), /not found/i);
    assert.equal((await importedTask(owner.workspaceId, "formark"))?.due_has_time, true);

    remote.name = "Tia calls Jane today";
    remote.due_date = String(Date.UTC(2026, 6, 1, 15, 0));
    remote.date_updated = String(Date.now() + 2_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    const edited = await importedTask(owner.workspaceId, "fortia");
    assert.equal(edited?.title, "Tia calls Jane today");
    assert.equal(edited?.due_has_time, true);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(puts(fake, "fortia").length, 0);
    assert.equal(mine.due_date_time, true);
    await db.query("delete from crm.workspace_members where workspace_id = $1 and user_id = $2", [owner.workspaceId, tia]);
  });

  it("skips ClickUp tasks already linked to a task the person can't change, after handing it on", async () => {
    const db = getAdminPool();
    const priyaId = (await db.query<{ id: string }>("select private.create_local_user($1, 'password-123', $2) as id", ["priya@orbit.test", "Priya Nair"])).rows[0].id;
    await db.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, priyaId]);
    const priya: UserActor = { ...owner, userId: priyaId, email: "priya@orbit.test", fullName: "Priya Nair", role: "member", scopes: scopesForRole("member") };
    const task = (await createTaskWithClickUp(owner, { title: "Priya hands this on", contactId: janeId, ownerId: priyaId }, RELATIONSHIPS, { fetchImpl })).task;
    await updateTask(priya, task.id, { ownerId: owner.userId });
    const linked = await db.query<{ clickup_task_id: string }>("select clickup_task_id from crm.tasks where id = $1", [task.id]);
    const clickupId = linked.rows[0].clickup_task_id;
    assert.ok(clickupId);
    const remote = fake.tasks.get(clickupId)!;
    remote.date_updated = String(Date.now() + 1_000);
    remote.custom_fields = remote.custom_fields?.map((field) => ({ ...field, value: "jane@acme.com" }));
    const result = await withStrictPool(() => syncClickUp({ actor: priya, force: true, fetchImpl }));
    assert.equal(result.failed, 0);
    assert.equal(result.imported, 0);
    const copies = await db.query<{ n: number }>("select count(*)::int as n from crm.tasks where clickup_task_id = $1", [clickupId]);
    assert.equal(copies.rows[0].n, 1);
    await db.query("delete from crm.workspace_members where user_id = $1", [priyaId]);
  });

  it("runs the task owner's Next step, not the syncing person's, when a task is ticked off in ClickUp", async () => {
    const db = getAdminPool();
    const samId = (await db.query<{ id: string }>("select private.create_local_user($1, 'password-123', $2) as id", ["sam-next@orbit.test", "Sam Next"])).rows[0].id;
    await db.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, samId]);
    const sam: UserActor = { ...owner, userId: samId, email: "sam-next@orbit.test", fullName: "Sam Next", role: "member", scopes: scopesForRole("member") };
    const markFlow = await createWorkflow(owner, { template: "next-step" });
    await setWorkflowStatus(owner, markFlow.id, "active");
    const samFlow = await createWorkflow(sam, { template: "next-step" });
    await setWorkflowStatus(sam, samFlow.id, "active");
    try {
      const task = (await createTaskWithClickUp(sam, { title: "Sam emails Jane", contactId: janeId, ownerId: samId }, RELATIONSHIPS, { fetchImpl })).task;
      const remote = fake.tasks.get((await taskRow(task.id)).clickup_task_id!)!;
      await db.query("delete from crm.workflow_events");
      remote.status = { status: "done", type: "closed" };
      remote.date_updated = String(Date.now() + 3_000);
      await syncClickUp({ actor: owner, force: true, fetchImpl });
      await assert.rejects(getTask(owner, task.id), /not found/i);
      assert.ok((await getTask(sam, task.id)).completedAt);
      const copies = await db.query<{ n: number }>("select count(*)::int as n from crm.tasks where clickup_task_id = $1", [remote.id]);
      assert.equal(copies.rows[0].n, 1);
      const events = await db.query<{ actor_user_id: string | null }>("select actor_user_id from crm.workflow_events where entity_id = $1", [task.id]);
      assert.deepEqual(events.rows, [{ actor_user_id: null }]);
      process.env.LLM_API_KEY = "llm-test";
      const llm: typeof fetch = async () =>
        Response.json({ model: "test", choices: [{ message: { role: "assistant", content: JSON.stringify({ nextTask: "Chase Jane", dueOn: "", why: "She asked." }) }, finish_reason: "stop" }] });
      await runWorkflowTick({ fetchImpl: llm, budgetMs: 30_000 });
      assert.equal((await listRuns(owner, markFlow.id)).length, 0);
      assert.equal((await listRuns(sam, samFlow.id)).length, 1);
    } finally {
      delete process.env.LLM_API_KEY;
      await setWorkflowStatus(owner, markFlow.id, "paused");
      await setWorkflowStatus(sam, samFlow.id, "paused");
      await db.query("delete from crm.workspace_members where user_id = $1", [samId]);
    }
  });

  async function colleague(email: string, name: string): Promise<UserActor> {
    const id = (await getAdminPool().query<{ id: string }>("select private.create_local_user($1, 'password-123', $2) as id", [email, name])).rows[0].id;
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, id]);
    return { ...owner, userId: id, email, fullName: name, role: "member", scopes: scopesForRole("member") };
  }

  async function leave(person: UserActor) {
    await getAdminPool().query("delete from crm.workspace_members where workspace_id = $1 and user_id = $2", [owner.workspaceId, person.userId]);
  }

  async function remoteOf(taskId: string) {
    const clickupId = (await taskRow(taskId)).clickup_task_id!;
    return { clickupId, remote: fake.tasks.get(clickupId)! };
  }

  it("syncs a colleague's task as its creator when its assignee has left, and leaves it alone when nobody can keep it", async () => {
    const kim = await colleague("kim-keeper@orbit.test", "Kim Keeper");
    const lee = await colleague("lee-keeper@orbit.test", "Lee Keeper");
    const task = (await createTaskWithClickUp(kim, { title: "Kim asks Lee", contactId: janeId, ownerId: lee.userId }, RELATIONSHIPS, { fetchImpl })).task;
    const { clickupId, remote } = await remoteOf(task.id);
    await leave(lee);
    remote.name = "Kim asks Lee again";
    remote.date_updated = String(Date.now() + 2_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    await assert.rejects(getTask(owner, task.id), /not found/i);
    assert.equal((await importedTask(owner.workspaceId, clickupId))?.title, "Kim asks Lee again");

    await leave(kim);
    remote.name = "Nobody keeps this";
    remote.date_updated = String(Date.now() + 4_000);
    const result = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(result.imported, 0);
    assert.equal((await importedTask(owner.workspaceId, clickupId))?.title, "Kim asks Lee again");
    const copies = await getAdminPool().query<{ n: number }>("select count(*)::int as n from crm.tasks where clickup_task_id = $1", [clickupId]);
    assert.equal(copies.rows[0].n, 1);
  });

  it("takes a ClickUp event for a colleague's task even when whoever receives it can't see the task", async () => {
    const kim = await colleague("kim-event@orbit.test", "Kim Event");
    const task = (await createTaskWithClickUp(kim, { title: "Kim's event task", contactId: janeId }, RELATIONSHIPS, { fetchImpl })).task;
    const { clickupId, remote } = await remoteOf(task.id);
    remote.name = "Kim's event task, renamed in ClickUp";
    remote.date_updated = String(Date.now() + 2_000);
    await assert.rejects(getTask(owner, task.id), /not found/i);
    await processClickUpEvent(owner, { event: "taskUpdated", taskId: clickupId, newestAt: null }, { fetchImpl });
    assert.equal((await getTask(kim, task.id)).title, "Kim's event task, renamed in ClickUp");
    await leave(kim);
  });

  it("pushes a colleague's edit as that colleague, even with more keeperless tasks waiting than one batch", async () => {
    const kim = await colleague("kim-push@orbit.test", "Kim Push");
    const ghost = (await getAdminPool().query<{ id: string }>("select private.create_local_user('ghost-push@orbit.test', 'password-123', 'Ghost') as id")).rows[0].id;
    await getAdminPool().query(
      `insert into crm.tasks (workspace_id, title, clickup_list_id, created_by_user_id)
       select $1, 'Ghost task ' || n, $2, $3 from generate_series(1, 30) as n`,
      [owner.workspaceId, RELATIONSHIPS, ghost],
    );
    try {
      const task = (await createTaskWithClickUp(kim, { title: "Kim's pushed task", contactId: janeId }, RELATIONSHIPS, { fetchImpl })).task;
      const { clickupId } = await remoteOf(task.id);
      await updateTask(kim, task.id, { title: "Kim's pushed task, renamed" });
      const before = puts(fake, clickupId).length;
      await syncClickUp({ actor: owner, force: true, fetchImpl });
      const sent = puts(fake, clickupId);
      assert.ok(sent.length > before);
      assert.match(JSON.stringify(sent[sent.length - 1].body), /Kim's pushed task, renamed/);
    } finally {
      await getAdminPool().query("update crm.tasks set archived_at = now() where created_by_user_id = $1", [ghost]);
      await leave(kim);
    }
  });

  it("deletes a colleague's undone next occurrence from ClickUp on someone else's sync", async () => {
    const kim = await colleague("kim-repeat@orbit.test", "Kim Repeat");
    try {
      const task = (await createTaskWithClickUp(kim, { title: "Kim weekly", contactId: janeId, dueAt: "2027-03-02T10:00", repeat: { every: "week" } }, RELATIONSHIPS, { fetchImpl })).task;
      await completeTask(kim, task.id);
      await syncClickUp({ actor: kim, force: true, fetchImpl });
      const next = (await getAdminPool().query<{ clickup_task_id: string | null }>("select clickup_task_id from crm.tasks where series_id = $1 and completed_at is null", [task.seriesId])).rows[0];
      assert.ok(next.clickup_task_id);
      await updateTask(kim, task.id, { completed: false });
      await syncClickUp({ actor: owner, force: true, fetchImpl });
      assert.ok(fake.requests.some((request) => request.method === "DELETE" && request.path === `/task/${next.clickup_task_id}`));
    } finally {
      await leave(kim);
    }
  });

  it("keeps a done repeating task done when ClickUp's own recurrence reopens it with a later date", async () => {
    const task = (await createTaskWithClickUp(owner, { title: "Mark weekly", contactId: janeId, dueAt: "2027-03-02T10:00", repeat: { every: "week" } }, RELATIONSHIPS, { fetchImpl })).task;
    const { remote } = await remoteOf(task.id);
    await completeTask(owner, task.id);
    await pushClickUpTask(owner, task.id, { fetchImpl });
    remote.status = { status: "to do", type: "open" };
    remote.due_date = String(Date.UTC(2027, 2, 9, 10, 0));
    remote.due_date_time = true;
    remote.date_updated = String(Date.now() + 5_000);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.ok((await getTask(owner, task.id)).completedAt);
    const open = await getAdminPool().query<{ n: number }>("select count(*)::int as n from crm.tasks where series_id = $1 and completed_at is null and archived_at is null", [task.seriesId]);
    assert.equal(open.rows[0].n, 1);
    assert.equal(await pushClickUpTask(owner, task.id, { fetchImpl }), "unchanged");
  });

  describe("a task with a deadline", () => {
    const queued = async (id: string) => (await getPool().query<{ id: string }>("select id from private.clickup_push_queue($1, 1000) as id", [owner.workspaceId])).rows.some((row) => row.id === id);
    const push = (id: string) => pushClickUpTask(owner, id, { fetchImpl });
    const dates = async (id: string) => {
      const task = await getTask(owner, id);
      return [task.dueDate, task.dueHasTime, task.deadline];
    };
    const dueInClickUp = async (id: string) => (await remoteOf(id)).remote.due_date;
    const london = (day: string) => String(Date.parse(`${day}T00:00:00Z`));
    let later = 600_000;
    async function editInClickUp(id: string, change: Partial<ClickUpTask>) {
      const { clickupId, remote } = await remoteOf(id);
      const editedAt = Date.now() + (later += 2_000);
      Object.assign(remote, change, { date_updated: String(editedAt) });
      const before = puts(fake, clickupId).length;
      await processClickUpEvent(owner, { event: "taskUpdated", taskId: clickupId, newestAt: editedAt }, { fetchImpl });
      return puts(fake, clickupId).length - before;
    }
    const make = async (input: Partial<TaskWrite>) => (await createTaskWithClickUp(owner, { title: "Send the terms", contactId: janeId, ...input }, RELATIONSHIPS, { fetchImpl })).task;

    it("shows the deadline as the due date, and stays put when the task moves", async () => {
      const task = await make({ dueAt: "2027-01-12T10:00", deadline: "2027-01-15" });
      assert.equal(await dueInClickUp(task.id), london("2027-01-15"));
      assert.equal(await queued(task.id), false);
      await updateTask(owner, task.id, { dueAt: "2027-01-13T11:00" });
      assert.equal(await queued(task.id), false);
      assert.equal(await push(task.id), "unchanged");
      assert.equal(await dueInClickUp(task.id), london("2027-01-15"));
    });

    it("sends a deadline when it is added, changed and removed", async () => {
      const task = await make({ dueDate: "2027-01-12" });
      for (const [deadline, due] of [["2027-01-15", "2027-01-15"], ["2027-01-18", "2027-01-18"], [null, "2027-01-12"]] as const) {
        await updateTask(owner, task.id, { deadline });
        assert.equal(await queued(task.id), true);
        await push(task.id);
        assert.equal(await dueInClickUp(task.id), london(due));
        assert.equal(await queued(task.id), false);
      }
    });

    it("counts the summer day the way ClickUp does", async () => {
      const task = await make({ dueDate: "2027-07-01", deadline: "2027-07-09" });
      assert.equal(await dueInClickUp(task.id), String(Date.parse("2027-07-08T23:00:00Z")));
      assert.equal(await queued(task.id), false);
    });

    it("changes only the deadline when the due date changes in ClickUp, and sends nothing back", async () => {
      const task = await make({ dueDate: "2027-01-12", deadline: "2027-01-15" });
      assert.equal(await editInClickUp(task.id, { due_date: london("2027-01-20"), due_date_time: false }), 0);
      assert.deepEqual(await dates(task.id), ["2027-01-12", false, "2027-01-20"]);
      assert.equal(await editInClickUp(task.id, { due_date: String(Date.parse("2027-01-21T16:00:00Z")), due_date_time: true }), 0);
      assert.deepEqual(await dates(task.id), ["2027-01-12", false, "2027-01-21"]);
      assert.equal(await queued(task.id), false);
      assert.equal(await editInClickUp(task.id, { name: "Send the new terms" }), 0);
      assert.deepEqual(await dates(task.id), ["2027-01-12", false, "2027-01-21"]);
    });

    it("removes the deadline when the due date is cleared in ClickUp, then shows When there", async () => {
      const task = await make({ dueDate: "2027-01-12", deadline: "2027-01-15" });
      await editInClickUp(task.id, { due_date: null, due_date_time: false });
      assert.deepEqual(await dates(task.id), ["2027-01-12", false, null]);
      await push(task.id);
      assert.equal(await dueInClickUp(task.id), london("2027-01-12"));
      assert.equal(await queued(task.id), false);
    });

    it("keeps a done task of a stopped repeat as it is when ClickUp changes its date", async () => {
      const task = await make({ dueDate: "2027-01-12", repeat: { every: "week" } } as Partial<TaskWrite>);
      await updateTaskFromApi(owner, { taskId: task.id }, { repeat: null, deadline: "2027-01-15" });
      await updateTask(owner, task.id, { completed: true });
      await push(task.id);
      await editInClickUp(task.id, { due_date: london("2027-01-14"), due_date_time: false });
      assert.deepEqual(await dates(task.id), ["2027-01-12", false, "2027-01-15"]);
      assert.equal((await taskRow(task.id)).clickup_error, null);
    });
  });

  it("sends a replayed save to its ClickUp list when the first try stopped before that step", async () => {
    const input = { title: "Replayed save", contactId: janeId };
    const provenance = { operation: "create_task", source: "web" };
    const key = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
    const first = await createTaskFromApi(owner, input, { provenance, idempotencyKey: key });
    const again = await createTaskWithClickUp(owner, input, RELATIONSHIPS, { fetchImpl, provenance, idempotencyKey: key });
    assert.equal(again.task.id, first.body.task.id);
    assert.ok((await taskRow(first.body.task.id)).clickup_task_id);
  });

  it("adds a clickup step for the workspace in scheduled sync", async () => {
    const { targets } = await syncTargets({ fetchImpl });
    const mine = targets.find((target) => target.actor.workspaceId === owner.workspaceId);
    assert.equal(mine?.clickup?.userId, owner.userId);
  });
});

describe("clickup per workspace", () => {
  const RELATIONSHIPS = "901223313517";
  const ZEUS = "901219828897";
  let eclipse: UserActor;
  let ridgeon: UserActor;
  let fake: Fake;
  let fetchImpl: typeof fetch;

  before(async () => {
    eclipse = await createUser("mark@perworkspace.test", "Mark Ridgeon");
    await getAdminPool().query("update crm.workspaces set name = 'Eclipse' where id = $1", [eclipse.workspaceId]);
    eclipse = { ...eclipse, workspaceName: "Eclipse" };
    const created = await createWorkspace(eclipse, { name: "Mark Ridgeon" });
    ridgeon = { ...eclipse, workspaceId: created.id, workspaceName: "Mark Ridgeon", role: "owner", scopes: scopesForRole("owner") };
    fake = makeFake();
    fetchImpl = clickup(fake);
  });

  it("keeps a default list per workspace and sends each task to its own workspace's list", async () => {
    await saveClickUpSettings(eclipse, { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [] }, { fetchImpl });
    const saved = await saveClickUpSettings(ridgeon, { teamId: TEAM, defaultListId: ZEUS, watchedListIds: [] }, { fetchImpl });
    assert.equal(saved.warning, null);
    assert.equal((await getClickUpSettings(eclipse, { fetchImpl })).defaultListId, RELATIONSHIPS);
    const view = await getClickUpSettings(ridgeon, { fetchImpl });
    assert.equal(view.defaultListId, ZEUS);
    assert.equal(view.workspaceName, "Mark Ridgeon");

    const here = await createTask(eclipse, { title: "Eclipse follow-up" });
    const there = await createTask(ridgeon, { title: "Consultancy follow-up" });
    assert.equal(await sendTaskToDefaultList(eclipse, there.body.task.id, { fetchImpl }), "pushed");
    assert.equal(await sendTaskToDefaultList(ridgeon, here.body.task.id, { fetchImpl }), "pushed");
    assert.equal((await taskRow(there.body.task.id)).clickup_list_id, ZEUS);
    assert.equal((await taskRow(here.body.task.id)).clickup_list_id, RELATIONSHIPS);
    const posted = fake.requests.filter((item) => item.method === "POST" && /^\/list\/\d+\/task$/.test(item.path));
    assert.deepEqual(
      posted.map((item) => [item.path, (item.body as { name: string }).name]),
      [
        [`/list/${ZEUS}/task`, "Consultancy follow-up"],
        [`/list/${RELATIONSHIPS}/task`, "Eclipse follow-up"],
      ],
    );

    await updateTask(ridgeon, there.body.task.id, { title: "Consultancy follow-up, renamed" });
    assert.equal(await pushClickUpTask(eclipse, there.body.task.id, { fetchImpl }), "pushed");
    const remote = fake.tasks.get((await taskRow(there.body.task.id)).clickup_task_id!)!;
    assert.equal(remote.name, "Consultancy follow-up, renamed");
    assert.equal(remote.list?.id, ZEUS);
  });

  it("gives each workspace its own instant sync webhook without removing the other's", async () => {
    await enableClickUpWebhook(eclipse, SITE, { fetchImpl });
    await enableClickUpWebhook(ridgeon, SITE, { fetchImpl });
    const hooks = [...fake.webhooks.values()].map((hook) => hook.endpoint).sort();
    assert.deepEqual(hooks, [`${SITE}/api/clickup/webhook?workspace=${eclipse.workspaceId}`, `${SITE}/api/clickup/webhook?workspace=${ridgeon.workspaceId}`].sort());
    await enableClickUpWebhook(ridgeon, SITE, { fetchImpl, replace: true });
    assert.equal(fake.webhooks.size, 2);
    assert.ok([...fake.webhooks.values()].some((hook) => hook.endpoint.endsWith(eclipse.workspaceId)));
  });

  it("says when another workspace already uses a list", async () => {
    const saved = await saveClickUpSettings(ridgeon, { teamId: TEAM, defaultListId: ZEUS, watchedListIds: [RELATIONSHIPS] }, { fetchImpl });
    assert.match(saved.warning ?? "", /Eclipse also uses Relationships/);
    const view = await getClickUpSettings(ridgeon, { fetchImpl });
    assert.deepEqual(view.shared, [{ workspaceId: eclipse.workspaceId, workspaceName: "Eclipse", listNames: ["Relationships"] }]);
  });
});

describe("clickup sync edge cases", () => {
  const RELATIONSHIPS = "901223313517";
  let owner: UserActor;
  let fake: Fake;
  let fetchImpl: typeof fetch;
  let acmeId: string;
  let janeId: string;

  before(async () => {
    owner = await createUser("mark@clickup-edges.test", "Mark Ridgeon");
    fake = makeFake();
    fetchImpl = clickup(fake);
    acmeId = (await createCompany(owner, { name: "Acme Edges", domain: "acme-edges.test" })).body.company.id;
    janeId = (await createContact(owner, { companyId: acmeId, firstName: "Jane", lastName: "Edge", email: "jane@acme-edges.test" })).body.contact.id;
    await saveClickUpSettings(owner, { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [] }, { fetchImpl });
  });

  it("keeps a task restored after it was deleted in ClickUp, as an Orbit task", async () => {
    const created = await createTaskWithClickUp(owner, { title: "Deleted remotely", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const remoteId = (await taskRow(created.task.id)).clickup_task_id!;
    fake.tasks.delete(remoteId);
    assert.equal(await processClickUpEvent(owner, { event: "taskDeleted", taskId: remoteId, newestAt: null }, { fetchImpl }), "archived");
    await withActor(owner, (db) => unarchiveTaskInDb(db, owner, created.task.id, { operation: "undo", source: "web" }));
    const restored = await taskRow(created.task.id);
    assert.equal(restored.archived_at, null);
    assert.deepEqual([restored.clickup_task_id, restored.clickup_list_id, restored.clickup_url], [null, null, null]);
    await getAdminPool().query("update crm.tasks set clickup_synced_at = now() - interval '7 hours' where id = $1", [created.task.id]);
    await syncClickUp({ actor: owner, force: true, fetchImpl });
    await updateTask(owner, created.task.id, { title: "Deleted remotely, kept" });
    assert.equal(await pushClickUpTask(owner, created.task.id, { fetchImpl }), "unchanged");
    assert.equal((await taskRow(created.task.id)).archived_at, null);
    assert.equal(fake.tasks.size, 0);
  });

  it("unlinks a task archived in Orbit and then deleted in ClickUp when it is restored, and records what it cleared", async () => {
    const created = await createTaskWithClickUp(owner, { title: "Archived first", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const remoteId = (await taskRow(created.task.id)).clickup_task_id!;
    await getAdminPool().query("update crm.tasks set archived_at = now() where id = $1", [created.task.id]);
    fake.tasks.delete(remoteId);
    await processClickUpEvent(owner, { event: "taskDeleted", taskId: remoteId, newestAt: null }, { fetchImpl });
    await withActor(owner, (db) => unarchiveTaskInDb(db, owner, created.task.id, { operation: "undo", source: "web" }));
    const restored = await taskRow(created.task.id);
    assert.deepEqual([restored.archived_at, restored.clickup_task_id, restored.clickup_list_id], [null, null, null]);
    const audit = await getAdminPool().query<{ changes: { clickupUnlinked?: { clickupTaskId: string } } }>(
      "select changes from crm.audit_events where entity_id = $1 and event_type = 'task.updated' order by created_at desc limit 1",
      [created.task.id],
    );
    assert.equal(audit.rows[0].changes.clickupUnlinked?.clickupTaskId, remoteId);
  });

  it("keeps the link on a task archived, not deleted, in ClickUp when it is restored", async () => {
    const created = await createTaskWithClickUp(owner, { title: "Archived remotely", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const remoteId = (await taskRow(created.task.id)).clickup_task_id!;
    fake.tasks.get(remoteId)!.archived = true;
    assert.equal(await processClickUpEvent(owner, { event: "taskUpdated", taskId: remoteId, newestAt: null }, { fetchImpl }), "archived");
    await withActor(owner, (db) => unarchiveTaskInDb(db, owner, created.task.id, { operation: "undo", source: "web" }));
    assert.equal((await taskRow(created.task.id)).clickup_task_id, remoteId);
    delete fake.tasks.get(remoteId)!.archived;
  });

  it("claims a push without changing when the task was last edited", async () => {
    const created = await createTaskWithClickUp(owner, { title: "Quiet push", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const before = (await taskRow(created.task.id)).updated_at;
    assert.equal(await pushClickUpTask(owner, created.task.id, { fetchImpl }), "unchanged");
    const after = await taskRow(created.task.id);
    assert.equal(after.updated_at.getTime(), before.getTime());
    assert.equal(after.clickup_sync.pushingAt, undefined);
  });

  it("ends with ClickUp matching Orbit when a done push and a reopen push cross", async () => {
    const created = await createTaskWithClickUp(owner, { title: "Crossed pushes", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const id = created.task.id;
    const remoteId = (await taskRow(id)).clickup_task_id!;
    let releaseDone: () => void = () => {};
    let releaseOpen: () => void = () => {};
    const doneHeld = new Promise<void>((resolve) => (releaseDone = resolve));
    const openHeld = new Promise<void>((resolve) => (releaseOpen = resolve));
    let doneArrived: () => void = () => {};
    const arrived = new Promise<void>((resolve) => (doneArrived = resolve));
    const gated: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if ((init?.method ?? "GET") === "PUT" && path.endsWith(`/task/${remoteId}`)) {
        const body = JSON.parse(String(init?.body)) as { status?: string };
        if (body.status === "done") {
          doneArrived();
          await doneHeld;
          return fetchImpl(input, init);
        }
        const answer = await fetchImpl(input, init);
        await openHeld;
        return answer;
      }
      return fetchImpl(input, init);
    };
    await completeTask(owner, id);
    const donePush = pushClickUpTask(owner, id, { fetchImpl: gated });
    await arrived;
    await updateTask(owner, id, { completed: false });
    const openPush = pushClickUpTask(owner, id, { fetchImpl: gated });
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseDone();
    releaseOpen();
    await Promise.all([donePush, openPush]);
    await pushClickUpTask(owner, id, { fetchImpl });
    assert.equal(fake.tasks.get(remoteId)?.status?.type, "open");
  });

  it("ends with ClickUp showing the latest title when two renames' pushes cross", async () => {
    const created = await createTaskWithClickUp(owner, { title: "First title", contactId: janeId }, RELATIONSHIPS, { fetchImpl });
    const id = created.task.id;
    const remoteId = (await taskRow(id)).clickup_task_id!;
    const isPut = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? "GET") === "PUT" && new URL(String(input)).pathname.endsWith(`/task/${remoteId}`);
    let releaseFirst: () => void = () => {};
    let releaseSecond: () => void = () => {};
    let firstArrived: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    const secondHeld = new Promise<void>((resolve) => (releaseSecond = resolve));
    const arrived = new Promise<void>((resolve) => (firstArrived = resolve));
    let held = false;
    const slowToArrive: typeof fetch = async (input, init) => {
      if (isPut(input, init) && !held) {
        held = true;
        firstArrived();
        await firstHeld;
      }
      return fetchImpl(input, init);
    };
    const slowToAnswer: typeof fetch = async (input, init) => {
      const answer = await fetchImpl(input, init);
      if (isPut(input, init)) await secondHeld;
      return answer;
    };
    await updateTask(owner, id, { title: "Second title" });
    const first = pushClickUpTask(owner, id, { fetchImpl: slowToArrive });
    await arrived;
    await updateTask(owner, id, { title: "Third title" });
    const second = pushClickUpTask(owner, id, { fetchImpl: slowToAnswer });
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseFirst();
    await first;
    releaseSecond();
    await second;
    await pushClickUpTask(owner, id, { fetchImpl });
    assert.equal(fake.tasks.get(remoteId)?.name, "Third title");
  });

  it("waits for ClickUp's search to catch up before sending a lost create again", async () => {
    const lost: typeof fetch = async (input, init) => {
      const answer = await fetchImpl(input, init);
      if ((init?.method ?? "GET") === "POST" && /\/list\/\d+\/task$/.test(new URL(String(input)).pathname)) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return answer;
    };
    const slowSearch: typeof fetch = async (input, init) => {
      if (new URL(String(input)).searchParams.has("date_created_gt")) return Response.json({ tasks: [], last_page: true });
      return fetchImpl(input, init);
    };
    const task = (await createTaskWithClickUp(owner, { title: "Lost create", contactId: janeId }, RELATIONSHIPS, { fetchImpl: lost })).task;
    assert.equal((await taskRow(task.id)).clickup_task_id, null);
    await pushClickUpTask(owner, task.id, { fetchImpl: slowSearch });
    const named = () => [...fake.tasks.values()].filter((item) => item.name === "Lost create").length;
    assert.equal(named(), 1);
    const waiting = await taskRow(task.id);
    assert.deepEqual([waiting.clickup_task_id, waiting.clickup_error], [null, null]);
    assert.equal(typeof waiting.clickup_sync.waitingSince, "number");
    await pushClickUpTask(owner, task.id, { fetchImpl });
    assert.equal(named(), 1);
    assert.ok((await taskRow(task.id)).clickup_task_id);
  });

  it("carries on from the page it reached when a poll stops early", async () => {
    const SOLO = "901219833963";
    await saveClickUpSettings(owner, { teamId: TEAM, defaultListId: RELATIONSHIPS, watchedListIds: [SOLO] }, { fetchImpl });
    for (let index = 0; index < 45; index += 1) {
      remoteTask(fake, { id: `page${index}`, listId: SOLO, name: `Paged ${index}`, text_content: "jane@acme-edges.test", date_updated: String(Date.now() - (45 - index) * 1000) });
    }
    const first = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(first.complete, false);
    const stored = await getAdminPool().query<{ clickup_poll: Record<string, { page: number }> }>(
      "select clickup_poll from crm.integration_state where workspace_id = $1 and source = 'clickup' and connection_id is null",
      [owner.workspaceId],
    );
    assert.equal(stored.rows[0].clickup_poll[owner.userId].page, 19);
    const second = await syncClickUp({ actor: owner, force: true, fetchImpl });
    assert.equal(second.complete, true);
    const cleared = await getAdminPool().query<{ clickup_poll: unknown }>(
      "select clickup_poll from crm.integration_state where workspace_id = $1 and source = 'clickup' and connection_id is null",
      [owner.workspaceId],
    );
    assert.equal(cleared.rows[0].clickup_poll, null);
    const imported = await getAdminPool().query<{ total: number }>(
      "select count(*)::int as total from crm.tasks where workspace_id = $1 and clickup_task_id like 'page%'",
      [owner.workspaceId],
    );
    assert.equal(imported.rows[0].total, 45);
  });
});
