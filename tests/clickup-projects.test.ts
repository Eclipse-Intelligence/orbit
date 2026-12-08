import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { CLICKUP_PROJECT_TOOLS, clickupCardLink } from "@/lib/assistant/clickup-tools";
import { companionTools, refusedWrites } from "@/lib/assistant/chat";
import { needsEmailConfirm } from "@/lib/assistant/email-policy";
import { TOOL_BY_NAME, describeAction, hiddenToolRefusal, recordNames, runTool } from "@/lib/assistant/tools";
import { replyText } from "@/lib/agent-mail/jobs";
import { createProject, linkCompanyProject, listProjectFolders, listProjects, readCompanyProject, updateProject } from "@/lib/crm/clickup-projects";
import { createCompany, getCompany } from "@/lib/crm/companies";
import { mergeCompanies } from "@/lib/crm/merge";
import { moveRecordsToWorkspace } from "@/lib/crm/move-workspace";
import { createWorkspace, workspaceActors } from "@/lib/crm/workspaces";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const TEAM = "9012";
const SPACE = "space-1";
const NOW = new Date("2026-12-14T09:00:00Z");
const MADE = { operation: "create_clickup_project", source: "assistant" };
const STATUSES = [
  { status: "to do", type: "open", orderindex: 0 },
  { status: "in review", type: "custom", orderindex: 1 },
  { status: "complete", type: "closed", orderindex: 2 },
];

type Task = { id: string; name: string; list: { id: string; name: string }; status: { status: string; type: string }; due_date: string | null; due_date_time: boolean; tags: { name: string }[]; url: string; orderindex: string; date_updated: string; markdown_content?: string };

function fakeClickUp() {
  const state = {
    folders: [{ id: "f-old", name: "Old site", space: SPACE }] as { id: string; name: string; space: string }[],
    lists: [] as { id: string; name: string; folder: string; content?: string }[],
    tasks: new Map<string, Task>(),
    tags: [] as string[],
    writes: [] as string[],
    reads: [] as string[],
    failAfter: Number.POSITIVE_INFINITY,
    next: 1,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/v2/, ""));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method === "GET") state.reads.push(`${path}${url.search}`);
    else {
      if (state.writes.length >= state.failAfter) return Response.json({ err: "down" }, { status: 500 });
      state.writes.push(`${method} ${path}`);
    }
    if (path === `/team/${TEAM}/space`) return Response.json({ spaces: [{ id: SPACE, name: "Consultancy" }, { id: "space-2", name: "Zeus" }] });
    let match = path.match(/^\/space\/([^/]+)\/folder$/);
    if (match && method === "GET") return Response.json({ folders: state.folders.filter((folder) => folder.space === match![1]).map(({ id, name }) => ({ id, name, hidden: false, lists: [] })) });
    if (match) {
      const folder = { id: `f${state.next++}`, name: body.name, space: match[1] };
      state.folders.push(folder);
      return Response.json({ id: folder.id, name: folder.name });
    }
    match = path.match(/^\/space\/([^/]+)\/tag$/);
    if (match) {
      if (method === "POST") state.tags.push(body.tag.name);
      return Response.json(method === "POST" ? {} : { tags: state.tags.map((name) => ({ name })) });
    }
    match = path.match(/^\/folder\/([^/]+)\/list$/);
    if (match && method === "GET") return Response.json({ lists: state.lists.filter((list) => list.folder === match![1]).map(({ id, name }) => ({ id, name })) });
    if (match) {
      const list = { id: `l${state.next++}`, name: body.name, folder: match[1], content: body.markdown_content };
      state.lists.push(list);
      return Response.json({ id: list.id, name: list.name });
    }
    match = path.match(/^\/folder\/([^/]+)$/);
    if (match) {
      const folder = state.folders.find((item) => item.id === match![1]);
      return folder ? Response.json({ id: folder.id, name: folder.name, space: { id: folder.space, name: "Consultancy" } }) : new Response("{}", { status: 404 });
    }
    match = path.match(/^\/list\/([^/]+)$/);
    if (match) return Response.json({ id: match[1], name: state.lists.find((list) => list.id === match![1])?.name, statuses: STATUSES });
    match = path.match(/^\/list\/([^/]+)\/task$/);
    if (match) {
      const list = state.lists.find((item) => item.id === match![1])!;
      const id = `t${state.next++}`;
      const task: Task = {
        id,
        name: body.name,
        list: { id: list.id, name: list.name },
        status: { status: "to do", type: "open" },
        due_date: body.due_date ? String(body.due_date) : null,
        due_date_time: false,
        tags: (body.tags ?? []).map((name: string) => ({ name })),
        url: `https://app.clickup.com/t/${id}`,
        orderindex: `${state.next}.00`,
        date_updated: "1",
        markdown_content: body.markdown_content,
      };
      state.tasks.set(id, task);
      return Response.json(task);
    }
    match = path.match(/^\/task\/([^/]+)\/tag\/([^/]+)$/);
    if (match) {
      const task = state.tasks.get(match[1])!;
      task.tags = method === "POST" ? [...task.tags, { name: match[2] }] : task.tags.filter((tag) => tag.name !== match![2]);
      return Response.json({});
    }
    match = path.match(/^\/task\/([^/]+)$/);
    if (match) {
      const task = state.tasks.get(match[1]);
      if (!task) return new Response("{}", { status: 404 });
      if (method === "DELETE") {
        state.tasks.delete(task.id);
        return new Response(null, { status: 204 });
      }
      if (body.name) task.name = body.name;
      if ("due_date" in body) task.due_date = body.due_date ? String(body.due_date) : null;
      if (body.status) task.status = STATUSES.find((status) => status.status === body.status)!;
      return Response.json(task);
    }
    if (path === `/team/${TEAM}/task`) {
      const ids = url.searchParams.getAll("list_ids[]");
      const page = Number(url.searchParams.get("page"));
      const found = [...state.tasks.values()].filter((task) => ids.length === 0 || ids.includes(task.list.id)).reverse();
      return Response.json({ tasks: found.slice(page * 100, page * 100 + 100), last_page: found.length <= (page + 1) * 100 });
    }
    throw new Error(`Unexpected ${method} ${path}`);
  };
  return { state, fetchImpl };
}

const STAGES = [
  { name: "Design", tasks: [{ title: "Send logo files", dueDate: "2026-12-09", client: true }, { title: "Clickable designs", dueDate: "2026-12-18", description: "From the [agenda](https://orbit.test/docs/1)" }] },
  { name: "Launch", tasks: [{ title: "Go live", dueDate: "2026-12-23" }, { title: "DNS access", client: true }] },
];

describe("ClickUp projects", () => {
  let owner: UserActor;
  let outsider: UserActor;
  let companyId: string;
  let fake: ReturnType<typeof fakeClickUp>;
  const realFetch = globalThis.fetch;
  const token = process.env.CLICKUP_API_TOKEN;

  async function connect(actor: UserActor) {
    await getAdminPool().query(
      `insert into crm.integration_state (workspace_id, source, user_id, team_id, default_list_id, list_choices)
       values ($1, 'clickup', $2, $3, 'list-a', $4::jsonb)`,
      [actor.workspaceId, actor.userId, TEAM, JSON.stringify([{ id: "list-a", name: "List", spaceId: SPACE, spaceName: "Consultancy" }])],
    );
  }

  before(() => {
    process.env.CLICKUP_API_TOKEN = "pk_test";
  });

  beforeEach(async () => {
    await resetDatabase();
    owner = await createUser("mark@orbit.test", "Mark Ridgeon");
    outsider = await createUser("other@elsewhere.test", "Other Person");
    await connect(owner);
    companyId = (await createCompany(owner, { name: "Climateworks", domain: "climateworks.test" })).body.company.id;
    fake = fakeClickUp();
    globalThis.fetch = fake.fetchImpl;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    if (token === undefined) delete process.env.CLICKUP_API_TOKEN;
    else process.env.CLICKUP_API_TOKEN = token;
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  const create = (extra: Record<string, unknown> = {}) => createProject(owner, { companyId, name: "ClimateWorks website", space: "consultancy", stages: STAGES, ...extra }, MADE);

  it("creates a folder, a list per stage and the tasks in order, and links the company", async () => {
    const made = await create();
    assert.ok("project" in made && made.project);
    assert.equal(made.project.tasks, 4);
    const { body } = { body: await getCompany(owner, companyId) };
    assert.equal(body.clickupFolderName, "ClimateWorks website");
    assert.deepEqual(fake.state.tags, ["client"]);
    const view = await readCompanyProject(owner, companyId, { now: NOW });
    assert.deepEqual(view.stages, ["Design", "Launch"]);
    assert.deepEqual(
      view.tasks.map((task) => [task.stage, task.title, task.dueDate, task.client, task.late]),
      [
        ["Design", "Send logo files", "2026-12-09", true, true],
        ["Design", "Clickable designs", "2026-12-18", false, false],
        ["Launch", "Go live", "2026-12-23", false, false],
        ["Launch", "DNS access", null, true, false],
      ],
    );
    assert.deepEqual([view.total, view.done, view.late], [4, 0, 1]);
    const audit = await getAdminPool().query("select event_type from crm.audit_events where entity_id = $1 and event_type = 'company.clickup_project'", [companyId]);
    assert.equal(audit.rowCount, 1);
  });

  it("refuses a second project, an unknown space, a taken name and bad input without writing to ClickUp", async () => {
    await assert.rejects(create({ space: "Nowhere" }), /Choose a ClickUp space: Consultancy, Zeus/);
    await assert.rejects(create({ name: "old site" }), /already has a ClickUp folder/);
    await assert.rejects(create({ stages: [] }), /at least one stage/);
    await assert.rejects(create({ stages: [{ name: "A", tasks: [{ title: "X", dueDate: "2026-02-30" }] }] }), /YYYY-MM-DD/);
    assert.deepEqual(fake.state.writes, []);
    await create();
    const writes = fake.state.writes.length;
    await assert.rejects(create({ name: "Another" }), /already has a ClickUp project/);
    assert.equal(fake.state.writes.length, writes);
  });

  it("says what is left when ClickUp fails part way, and keeps the link so it can be finished", async () => {
    fake.state.failAfter = 4;
    const made = (await create()) as { error: string; left: string[]; url: string };
    assert.match(made.error, /not all of it.*4 of 6 stages and tasks are left/);
    assert.deepEqual(made.left, ["Design: Clickable designs", "Stage: Launch", "Launch: Go live", "Launch: DNS access"]);
    assert.ok((await getCompany(owner, companyId)).clickupFolderId);
    fake.state.failAfter = Number.POSITIVE_INFINITY;
    await updateProject(owner, { companyId, add: [{ stage: "Design", title: "Clickable designs" }, { stage: "Launch", title: "Go live" }, { stage: "launch", title: "DNS access" }] });
    assert.deepEqual((await readCompanyProject(owner, companyId)).stages, ["Design", "Launch"]);
  });

  it("adds, changes and deletes tasks, and checks everything before the first change", async () => {
    await create();
    const before = await readCompanyProject(owner, companyId);
    const id = (title: string) => before.tasks.find((task) => task.title === title)!.id;
    const writes = fake.state.writes.length;
    await assert.rejects(updateProject(owner, { companyId, change: [{ taskId: id("Go live"), done: true }, { taskId: "t999", done: true }] }), /aren't in this project: t999/);
    await assert.rejects(updateProject(owner, { companyId, change: [{ taskId: id("Go live"), title: "Launch day" }, { taskId: id("DNS access"), status: "nope" }] }), /It has: to do, in review, complete/);
    await assert.rejects(updateProject(owner, { companyId, change: [{ taskId: id("Go live"), done: true }], remove: [id("Go live")] }), /changed once/);
    assert.equal(fake.state.writes.length, writes);
    const result = (await updateProject(owner, {
      companyId,
      add: [{ stage: "Aftercare", title: "Check rankings", dueDate: "2027-01-11" }],
      change: [
        { taskId: id("Send logo files"), done: true, client: false },
        { taskId: id("Go live"), dueDate: null, status: "In Review" },
        { taskId: id("Clickable designs"), title: "Designs", dueDate: "2026-12-21" },
      ],
      remove: [id("DNS access")],
    })) as { project: Awaited<ReturnType<typeof readCompanyProject>> };
    assert.deepEqual(
      result.project.tasks.map((task) => [task.stage, task.title, task.dueDate, task.status, task.client]),
      [
        ["Design", "Send logo files", "2026-12-09", "complete", false],
        ["Design", "Designs", "2026-12-21", "to do", false],
        ["Launch", "Go live", null, "in review", false],
        ["Aftercare", "Check rankings", "2027-01-11", "to do", false],
      ],
    );
  });

  it("never reads tasks outside the project when its folder has no lists", async () => {
    await linkCompanyProject(owner, companyId, "f-old", MADE);
    const view = await readCompanyProject(owner, companyId);
    assert.equal(view.total, 0);
    assert.ok(!fake.state.reads.some((path) => path.startsWith(`/team/${TEAM}/task`)));
  });

  it("reads every page of a long project", async () => {
    await create();
    const list = fake.state.lists[0];
    for (let index = 0; index < 130; index += 1) {
      const id = `x${index}`;
      fake.state.tasks.set(id, { ...[...fake.state.tasks.values()][0], id, name: id, list: { id: list.id, name: list.name } });
    }
    const view = await readCompanyProject(owner, companyId);
    assert.equal(view.total, 134);
    assert.equal(view.truncated, undefined);
  });

  it("lists every project with its open tasks, and one broken link doesn't hide the rest", async () => {
    await create();
    const other = (await createCompany(owner, { name: "Ambient", domain: "ambient.test" })).body.company.id;
    await linkCompanyProject(owner, other, "f-old", MADE);
    fake.state.folders = fake.state.folders.filter((folder) => folder.id !== "f-old");
    [...fake.state.tasks.values()][0].status = STATUSES[2];
    const { projects, spaces } = await listProjects(owner, { now: NOW });
    assert.deepEqual(projects.map((project) => project.companyName), ["Ambient", "Climateworks"]);
    assert.match("problem" in projects[0] ? projects[0].problem : "", /isn't in this workspace's ClickUp any more/);
    const second = projects[1];
    assert.ok("tasks" in second);
    assert.deepEqual([second.total, second.done, second.tasks.length], [4, 1, 3]);
    assert.deepEqual(spaces, [{ name: "Consultancy", default: true }, { name: "Zeus" }]);
  });

  it("links and unlinks an existing folder, and keeps the link through a merge", async () => {
    assert.deepEqual((await listProjectFolders(owner)).map((folder) => [folder.name, folder.spaceName]), [["Old site", "Consultancy"]]);
    await assert.rejects(linkCompanyProject(owner, companyId, "f-missing", MADE), /no longer exists/);
    assert.equal((await linkCompanyProject(owner, companyId, "f-old", MADE)).clickupFolderName, "Old site");
    const keep = (await createCompany(owner, { name: "ClimateWorks Ltd", domain: "cw.test" })).body.company.id;
    await mergeCompanies(owner, keep, companyId, MADE);
    assert.equal((await getCompany(owner, keep)).clickupFolderId, "f-old");
    assert.equal((await linkCompanyProject(owner, keep, null, MADE)).clickupFolderId, null);
  });

  it("never reads or writes a folder outside the workspace's ClickUp team", async () => {
    fake.state.folders.push({ id: "f-foreign", name: "Someone else", space: "space-9" });
    await getAdminPool().query("update crm.companies set clickup_folder_id = 'f-foreign', clickup_folder_name = 'Someone else' where id = $1", [companyId]);
    await assert.rejects(readCompanyProject(owner, companyId), /isn't in this workspace's ClickUp/);
    await assert.rejects(updateProject(owner, { companyId, add: [{ stage: "Design", title: "Leak" }] }), /isn't in this workspace's ClickUp/);
    assert.deepEqual(fake.state.writes, []);
  });

  it("refuses to place an update card when the project can't be read or a task isn't in it", async () => {
    await create();
    const id = (await readCompanyProject(owner, companyId)).tasks[0].id;
    const call = (args: Record<string, unknown>) => ({ id: "c1", type: "function" as const, function: { name: "update_clickup_project", arguments: JSON.stringify({ companyId, ...args }) } });
    assert.equal((await refusedWrites(owner, [call({ change: [{ taskId: id, title: null, done: true }] })])).size, 0);
    assert.match((await refusedWrites(owner, [call({ remove: ["t999"] })])).get("c1")?.error ?? "", /aren't in this project: t999/);
    globalThis.fetch = async () => new Response("{}", { status: 500 });
    assert.ok((await refusedWrites(owner, [call({ remove: [id] })])).get("c1")?.error);
  });

  it("points to the right workspace, and refuses an archived company, before a card is placed", async () => {
    await create();
    const call = { id: "c1", type: "function" as const, function: { name: "update_clickup_project", arguments: JSON.stringify({ companyId, add: [{ stage: "Design", title: "More" }] }) } };
    const elsewhere = await createWorkspace(owner, { name: "Second" });
    const second = (await workspaceActors(owner)).find((actor) => actor.workspaceId === elsewhere.id)!;
    await connect(second);
    await createCompany(second, { name: "Climateworks", domain: "climateworks.test" });
    assert.match((await refusedWrites(second, [call])).get("c1")?.error ?? "", /Switch to .* in the sidebar/);
    await moveRecordsToWorkspace(owner, { workspaceId: second.workspaceId, companyIds: [companyId], copy: true }, MADE);
    const copies = await getAdminPool().query<{ clickup_folder_id: string | null }>("select clickup_folder_id from crm.companies where workspace_id = $1", [second.workspaceId]);
    assert.deepEqual(copies.rows, [{ clickup_folder_id: null }]);
    await getAdminPool().query("update crm.companies set archived_at = now() where id = $1", [companyId]);
    assert.match((await refusedWrites(owner, [call])).get("c1")?.error ?? "", /Restore this company first/);
  });

  it("says which changes are left when an update fails part way", async () => {
    await create();
    const [first, second] = (await readCompanyProject(owner, companyId)).tasks;
    fake.state.failAfter = fake.state.writes.length + 1;
    const result = (await updateProject(owner, { companyId, change: [{ taskId: first.id, done: true }, { taskId: second.id, done: true }] })) as { error: string; left: string[] };
    assert.match(result.error, /^Only 1 of 2 changes were made\./);
    assert.deepEqual(result.left, ["Change Clickable designs"]);
  });

  it("keeps projects to people in the company's workspace", async () => {
    await create();
    await connect(outsider);
    await assert.rejects(readCompanyProject(outsider, companyId), /Company not found/);
    await assert.rejects(linkCompanyProject(outsider, companyId, null, MADE), /Company not found/);
    await assert.rejects(updateProject(outsider, { companyId, add: [{ stage: "Design", title: "Leak" }] }), /Company not found/);
    assert.deepEqual((await listProjects(outsider)).projects, []);
  });

  it("reads without a card, asks before every change, and is hidden where ClickUp isn't set up", async () => {
    assert.notEqual(TOOL_BY_NAME.get("clickup_projects")?.write, true);
    for (const name of ["create_clickup_project", "update_clickup_project"]) {
      assert.equal(TOOL_BY_NAME.get(name)?.write, true, name);
      assert.equal(needsEmailConfirm(name, { companyId }, { requester: [], ownedDocs: new Set() } as never), true, name);
    }
    const shown = companionTools({ clickup: true }).map((tool) => tool.name);
    const hidden = companionTools({ clickup: false }).map((tool) => tool.name);
    for (const { name } of CLICKUP_PROJECT_TOOLS) {
      assert.ok(shown.includes(name) && !hidden.includes(name), name);
      assert.match(hiddenToolRefusal(name, { clickup: false }) ?? "", /ClickUp isn't set up/);
    }
    assert.match(((await runTool(outsider, "clickup_projects", {})) as { error: string }).error, /ClickUp isn't set up/);
    assert.match(((await runTool(owner, "guide", { topic: "clickup" })) as { guide: string }).guide, /# ClickUp projects/);
  });

  it("shows the whole plan on the create card and in an emailed request", async () => {
    const args = { companyId, name: "ClimateWorks website", space: "Consultancy", stages: STAGES };
    const card = describeAction("create_clickup_project", args, await recordNames(owner, [args], ["create_clickup_project"]));
    assert.equal(card.title, "Create ClickUp project: ClimateWorks website");
    assert.deepEqual(card.lines, ["Space: Consultancy", "Company: Climateworks", "2 stages, 4 tasks"]);
    assert.equal(card.plan?.[1].tasks[1].due, "No date");
    assert.match(card.plan?.[0].tasks[0].due ?? "", /^Wed 9 Dec/);
    assert.equal(card.plan?.[0].tasks[1].notes, "From the [agenda](https://orbit.test/docs/1)");
    const email = replyText({ final: "", done: [], pending: [{ id: "1", name: "create_clickup_project", status: "pending", ...card }], link: null });
    assert.match(email, /Launch: DNS access, No date, Client/);
    const output = (await runTool(owner, "create_clickup_project", args)) as Record<string, unknown>;
    assert.match(clickupCardLink("create_clickup_project", output)?.href ?? "", /^https:\/\/app\.clickup\.com\/9012\/v\/o\/f\//);
  });

  it("shows what each change was and will be on the update card", async () => {
    await create();
    const view = await readCompanyProject(owner, companyId);
    const id = (title: string) => view.tasks.find((task) => task.title === title)!.id;
    const args = {
      companyId,
      add: [{ stage: "Aftercare", title: "Check rankings" }],
      change: [{ taskId: id("Clickable designs"), dueDate: "2026-12-21" }, { taskId: id("Send logo files"), done: true }],
      remove: [id("DNS access")],
    };
    const card = describeAction("update_clickup_project", args, await recordNames(owner, [args], ["update_clickup_project"]));
    assert.equal(card.title, "Update ClickUp project: ClimateWorks website");
    assert.deepEqual(
      card.diff?.map((line) => [line.kind, line.text.replace(/ 2026/, "")]),
      [
        ["add", "New stage: Aftercare"],
        ["add", "Aftercare: Check rankings, No date"],
        ["remove", "Clickable designs: Fri 18 Dec"],
        ["add", "Clickable designs: Mon 21 Dec"],
        ["add", "Send logo files: Done"],
        ["remove", "Delete DNS access"],
      ],
    );
  });
});
