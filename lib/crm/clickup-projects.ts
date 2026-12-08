import { ClickUpError, clickupClient, clickupToken, isClickUpId, type ClickUpClient, type ClickUpFolder, type ClickUpListInfo, type ClickUpTask, type ClickUpTaskWrite } from "@/lib/clickup";
import { clickupFolderUrl } from "@/lib/clickup-url";
import { getClickUpState, isDoneStatus, readClickUpDue, statusFor, toClickUpDue } from "@/lib/crm/clickup";
import { readCompanyInDb } from "@/lib/crm/companies";
import { withActor } from "@/lib/crm/context";
import { configuredSiteOrigin } from "@/lib/crm/conversations";
import { CrmError, notFound } from "@/lib/crm/errors";
import { companyHref } from "@/lib/crm/hrefs";
import { isUuid, recordAudit } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import type { Company, Provenance, UserActor } from "@/lib/crm/types";
import { appTimeZone, dayKeyIn, zonedTimeToDate } from "@/lib/time";

export const CLIENT_TAG = "client";
export const CLICKUP_PROJECTS_UNAVAILABLE = "ClickUp isn't set up in this workspace. Choose its workspace and lists in Settings › Tools.";

const PROJECT_WRITE_MS = 150_000;
const PROJECT_READS_AT_ONCE = 4;
const MAX_TASK_PAGES = 20;
const MAX_STAGES = 30;
const MAX_CHANGES = 100;
const TITLE_MAX = 200;
const NAME_MAX = 100;
const DESCRIPTION_MAX = 1_000;

export type ProjectTaskInput = { title: string; dueDate: string | null; client: boolean; description: string };
export type ProjectStageInput = { name: string; tasks: ProjectTaskInput[] };
export type ProjectAddInput = ProjectTaskInput & { stage: string };
export type ProjectChangeInput = { taskId: string; title?: string; dueDate?: string | null; done?: boolean; status?: string; client?: boolean };

export type ProjectTask = {
  id: string;
  title: string;
  stage: string;
  status: string | null;
  done: boolean;
  dueDate: string | null;
  late: boolean;
  client: boolean;
  assignees: string[];
  parentId: string | null;
  url: string;
};

export type ProjectView = {
  companyId: string;
  companyName: string;
  companyHref: string;
  name: string;
  url: string;
  space: string;
  stages: string[];
  total: number;
  done: number;
  late: number;
  tasks: ProjectTask[];
  truncated?: true;
};

type ProjectOptions = { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; deadline?: number; now?: Date };
type Connection = { api: ClickUpClient; teamId: string; defaultSpaceId: string | null; spaces: () => Promise<{ id: string; name: string }[]> };
type LinkedCompany = Pick<Company, "id" | "name"> & { folderId: string; folderName: string };
type Loaded = { view: ProjectView; folder: ClickUpFolder; lists: { id: string; name: string }[]; listOf: Map<string, string> };

export async function clickupHere(actor: UserActor) {
  return (await projectTeamId(actor)) !== null;
}

export async function projectTeamId(actor: UserActor) {
  return clickupToken() ? ((await getClickUpState(actor))?.teamId ?? null) : null;
}

async function connect(actor: UserActor, options: ProjectOptions): Promise<Connection> {
  const token = clickupToken();
  const state = token ? await getClickUpState(actor) : null;
  if (!token || !state?.teamId) throw new CrmError("invalid_input", CLICKUP_PROJECTS_UNAVAILABLE, 400);
  const api = clickupClient({ token, fetchImpl: options.fetchImpl, sleep: options.sleep, deadline: options.deadline });
  const teamId = state.teamId;
  let spaces: ReturnType<ClickUpClient["getSpaces"]> | null = null;
  return {
    api,
    teamId,
    spaces: () => (spaces ??= api.getSpaces(teamId)),
    defaultSpaceId: state.lists.find((list) => list.id === state.defaultListId)?.spaceId ?? null,
  };
}

function problemText(error: unknown) {
  if (error instanceof ClickUpError && error.status === 429) return "ClickUp is busy. Try again in a minute.";
  return error instanceof ClickUpError || error instanceof CrmError ? error.message : "Couldn't reach ClickUp. Try again.";
}

async function asCrmError<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CrmError) throw error;
    throw new CrmError("upstream", problemText(error), 502);
  }
}

async function readCompany(actor: UserActor, companyId: string) {
  if (!isUuid(companyId)) throw notFound("company");
  const company = await withActor(actor, (db) => readCompanyInDb(db, companyId, actor.workspaceId));
  if (!company) throw notFound("company");
  return company;
}

export async function changeableCompany(actor: UserActor, companyId: string) {
  const company = await readCompany(actor, companyId);
  if (company.archivedAt) throw new CrmError("invalid_input", "Restore this company first.", 400);
  return company;
}

function linkedCompany(company: Company): LinkedCompany {
  if (!company.clickupFolderId) {
    throw new CrmError("invalid_input", `${company.name} has no ClickUp project. Create one, or choose its folder on the company page.`, 400);
  }
  return { id: company.id, name: company.name, folderId: company.clickupFolderId, folderName: company.clickupFolderName ?? "" };
}

async function saveLink(actor: UserActor, companyId: string, folder: { id: string; name: string } | null, provenance: Provenance, onlyWhenEmpty = false) {
  return withActor(actor, async (db) => {
    const locked = await db.query("select 1 from crm.companies where id = $1 and workspace_id = $2 for update", [companyId, actor.workspaceId]);
    const before = locked.rowCount ? await readCompanyInDb(db, companyId, actor.workspaceId) : null;
    if (!before) throw notFound("company");
    if (before.archivedAt) throw new CrmError("invalid_input", "Restore this company first.", 400);
    if (onlyWhenEmpty && before.clickupFolderId) throw new CrmError("conflict", `${before.name} was linked to another ClickUp project just now.`, 409);
    const name = folder ? folder.name.trim().slice(0, 200) || folder.id : null;
    if (before.clickupFolderId === (folder?.id ?? null) && before.clickupFolderName === name) return before;
    await db.query("update crm.companies set clickup_folder_id = $2, clickup_folder_name = $3 where id = $1", [companyId, folder?.id ?? null, name]);
    const company = await readCompanyInDb(db, companyId, actor.workspaceId);
    if (!company) throw notFound("company");
    await recordAudit(db, actor, "company.clickup_project", "company", companyId, provenance, {
      fields: ["clickupFolderId", "clickupFolderName"],
      before: { clickupFolderId: before.clickupFolderId, clickupFolderName: before.clickupFolderName },
      after: { clickupFolderId: company.clickupFolderId, clickupFolderName: company.clickupFolderName },
    });
    return company;
  });
}

export async function listProjectFolders(actor: UserActor, options: ProjectOptions = {}) {
  assertScope(actor.scopes, "companies:write");
  const { api, teamId } = await connect(actor, { deadline: Date.now() + 20_000, ...options });
  return asCrmError(async () => (await api.teamFolders(teamId)).folders);
}

export async function linkCompanyProject(actor: UserActor, companyId: string, folderId: string | null, provenance: Provenance, options: ProjectOptions = {}) {
  assertScope(actor.scopes, "companies:write");
  if (!isUuid(companyId)) throw notFound("company");
  if (!folderId) return saveLink(actor, companyId, null, provenance);
  if (!isClickUpId(folderId)) throw new CrmError("invalid_input", "Choose a ClickUp folder from the list.", 400);
  const { api, teamId } = await connect(actor, { deadline: Date.now() + 20_000, ...options });
  const folder = await asCrmError(async () => (await api.teamFolders(teamId)).folders.find((item) => item.id === folderId));
  if (!folder) throw new CrmError("invalid_input", "That ClickUp folder no longer exists.", 400);
  return saveLink(actor, companyId, folder, provenance);
}

function taskView(task: ClickUpTask, stages: Map<string, string>, today: string): ProjectTask {
  const due = readClickUpDue(task);
  const dueDate = due ? dayKeyIn(new Date(due.dueAt)) : null;
  const done = isDoneStatus(task.status?.type);
  return {
    id: task.id,
    title: task.name,
    stage: (task.list ? (stages.get(String(task.list.id)) ?? task.list.name) : null) ?? "",
    status: task.status?.status ?? null,
    done,
    dueDate,
    late: !done && dueDate !== null && dueDate < today,
    client: (task.tags ?? []).some((tag) => tag.name.toLowerCase() === CLIENT_TAG),
    assignees: (task.assignees ?? []).map((person) => person.username || person.email || "").filter(Boolean),
    parentId: task.parent ?? null,
    url: task.url,
  };
}

async function loadProject({ api, teamId, spaces }: Connection, company: LinkedCompany, now: Date): Promise<Loaded> {
  const [folder, allowed] = await Promise.all([api.getFolder(company.folderId), spaces()]);
  if (!folder || !allowed.some((space) => space.id === folder.spaceId)) throw new CrmError("invalid_input", `The ClickUp folder "${company.folderName}" isn't in this workspace's ClickUp any more. Choose another on the company page.`, 400);
  const lists = await api.getFolderLists(folder.id);
  const found: ClickUpTask[] = [];
  let complete = lists.length === 0;
  for (let page = 0; !complete && page < MAX_TASK_PAGES; page += 1) {
    const batch = await api.teamTasks({ teamId, listIds: lists.map((list) => list.id), updatedAfter: 0, page });
    found.push(...batch.tasks);
    complete = batch.lastPage;
  }
  const stages = new Map(lists.map((list) => [list.id, list.name]));
  const stageOrder = new Map(lists.map((list, index) => [list.id, index]));
  const today = dayKeyIn(now);
  const unique = [...new Map(found.filter((task) => !task.archived).map((task) => [task.id, task])).values()];
  unique.sort(
    (a, b) =>
      (stageOrder.get(String(a.list?.id)) ?? lists.length) - (stageOrder.get(String(b.list?.id)) ?? lists.length) ||
      (Number(a.orderindex) || 0) - (Number(b.orderindex) || 0),
  );
  const tasks = unique.map((task) => taskView(task, stages, today));
  return {
    folder,
    lists,
    listOf: new Map(unique.flatMap((task) => (task.list ? [[task.id, String(task.list.id)] as const] : []))),
    view: {
      companyId: company.id,
      companyName: company.name,
      companyHref: companyHref(company.id),
      name: folder.name,
      url: clickupFolderUrl(teamId, folder.id),
      space: folder.spaceName,
      stages: lists.map((list) => list.name),
      total: tasks.length,
      done: tasks.filter((task) => task.done).length,
      late: tasks.filter((task) => task.late).length,
      tasks,
      ...(complete ? {} : { truncated: true as const }),
    },
  };
}

export async function readCompanyProject(actor: UserActor, companyId: string, options: ProjectOptions = {}): Promise<ProjectView> {
  assertScope(actor.scopes, "crm:read");
  const company = linkedCompany(await readCompany(actor, companyId));
  const connection = await connect(actor, options);
  return asCrmError(async () => (await loadProject(connection, company, options.now ?? new Date())).view);
}

export async function listProjects(actor: UserActor, options: ProjectOptions = {}) {
  assertScope(actor.scopes, "crm:read");
  const connection = await connect(actor, options);
  const rows = await withActor(actor, async (db) => {
    const result = await db.query<{ id: string; name: string; folder_id: string; folder_name: string }>(
      `select id, name, clickup_folder_id as folder_id, clickup_folder_name as folder_name from crm.companies
       where workspace_id = $1 and clickup_folder_id is not null and archived_at is null order by lower(name), id`,
      [actor.workspaceId],
    );
    return result.rows;
  });
  const projects: (ProjectView | { companyId: string; companyName: string; name: string; problem: string })[] = [];
  for (let start = 0; start < rows.length; start += PROJECT_READS_AT_ONCE) {
    projects.push(
      ...(await Promise.all(
        rows.slice(start, start + PROJECT_READS_AT_ONCE).map(async (row) => {
          const company = { id: row.id, name: row.name, folderId: row.folder_id, folderName: row.folder_name };
          try {
            const { view } = await loadProject(connection, company, options.now ?? new Date());
            return { ...view, tasks: view.tasks.filter((task) => !task.done) };
          } catch (error) {
            return { companyId: row.id, companyName: row.name, name: row.folder_name, problem: problemText(error) };
          }
        }),
      )),
    );
  }
  const spaces = await connection.spaces().catch(() => []);
  return { projects, spaces: spaces.map((space) => ({ name: space.name, ...(space.id === connection.defaultSpaceId ? { default: true } : {}) })) };
}

function invalid(message: string, field: string) {
  return new CrmError("invalid_input", message, 400, { field });
}

function cleanTitle(value: unknown, field: string) {
  const title = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!title) throw invalid("Every task needs a title.", field);
  if (title.length > TITLE_MAX) throw invalid(`Keep task titles under ${TITLE_MAX} characters.`, field);
  return title;
}

function cleanName(value: unknown, what: string, field: string) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name) throw invalid(`${what} needs a name.`, field);
  if (name.length > NAME_MAX) throw invalid(`Keep names under ${NAME_MAX} characters.`, field);
  return name;
}

function dayStart(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = zonedTimeToDate({ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: 0, minute: 0, second: 0 }, appTimeZone());
  return dayKeyIn(date) === value ? date.toISOString() : null;
}

function cleanDay(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !dayStart(value)) throw invalid("Give dates as YYYY-MM-DD.", "dueDate");
  return value;
}

function entries(value: unknown) {
  return Array.isArray(value) ? value.map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>) : {})) : [];
}

function readTask(item: Record<string, unknown>): ProjectTaskInput {
  const description = typeof item.description === "string" ? item.description.trim() : "";
  if (description.length > DESCRIPTION_MAX) throw invalid(`Keep task descriptions under ${DESCRIPTION_MAX.toLocaleString("en-GB")} characters, and link the doc for the rest.`, "description");
  return {
    title: cleanTitle(item.title, "title"),
    dueDate: cleanDay(item.dueDate),
    client: item.client === true,
    description,
  };
}

function key(value: string) {
  return value.trim().toLowerCase();
}

export function readStages(value: unknown): ProjectStageInput[] {
  const stages = entries(value).map((item) => ({ name: cleanName(item.name, "Every stage", "stages"), tasks: entries(item.tasks).map(readTask) }));
  if (stages.length === 0) throw invalid("Give at least one stage.", "stages");
  if (stages.length > MAX_STAGES) throw invalid(`A project can start with up to ${MAX_STAGES} stages.`, "stages");
  if (new Set(stages.map((stage) => key(stage.name))).size !== stages.length) throw invalid("Two stages have the same name.", "stages");
  const count = stages.reduce((total, stage) => total + stage.tasks.length, 0);
  if (count === 0) throw invalid("Give at least one task.", "stages");
  if (count > MAX_CHANGES) throw invalid(`A project can start with up to ${MAX_CHANGES} tasks. Add the rest afterwards.`, "stages");
  return stages;
}

export function readProjectChanges(input: { add?: unknown; change?: unknown; remove?: unknown }) {
  const add: ProjectAddInput[] = entries(input.add).map((item) => ({ ...readTask(item), stage: cleanName(item.stage, "The task's stage", "stage") }));
  const change: ProjectChangeInput[] = entries(input.change).map((item) => {
    const next: ProjectChangeInput = { taskId: typeof item.taskId === "string" ? item.taskId.trim() : "" };
    if (!next.taskId) throw invalid("Every change needs a task id from clickup_projects.", "taskId");
    if (item.title !== undefined && item.title !== null) next.title = cleanTitle(item.title, "title");
    if (item.dueDate !== undefined) next.dueDate = cleanDay(item.dueDate);
    if (typeof item.done === "boolean") next.done = item.done;
    if (typeof item.status === "string" && item.status.trim()) next.status = item.status.trim();
    if (typeof item.client === "boolean") next.client = item.client;
    if (next.done !== undefined && next.status !== undefined) throw invalid("Give done or status, not both.", "status");
    if (Object.keys(next).length === 1) throw invalid("Say what to change on each task.", "change");
    return next;
  });
  const remove = [...new Set((Array.isArray(input.remove) ? input.remove : []).filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim()))];
  const touched = [...change.map((item) => item.taskId), ...remove];
  if (new Set(touched).size !== touched.length) throw invalid("Each task can be changed once.", "change");
  if (add.length + touched.length === 0) throw invalid("Say what to add, change or remove.", "change");
  if (add.length + touched.length > MAX_CHANGES) throw invalid(`Change up to ${MAX_CHANGES} tasks at a time.`, "change");
  return { add, change, remove };
}

function newTask(task: ProjectTaskInput): ClickUpTaskWrite {
  return {
    name: task.title,
    ...(task.description ? { markdown_content: task.description } : {}),
    ...(task.dueDate ? toClickUpDue(dayStart(task.dueDate), false) : {}),
    ...(task.client ? { tags: [CLIENT_TAG] } : {}),
  };
}

function stageNote(company: { id: string; name: string }) {
  const origin = configuredSiteOrigin();
  return origin ? `Orbit: [${company.name}](${origin}${companyHref(company.id)})` : undefined;
}

type Step = { label: string; run: () => Promise<unknown> };

async function runSteps(steps: Step[]) {
  for (let index = 0; index < steps.length; index += 1) {
    try {
      await steps[index].run();
    } catch (error) {
      return { finished: index, left: steps.slice(index).map((step) => step.label), problem: problemText(error) };
    }
  }
  return { finished: steps.length, left: [] as string[], problem: null };
}

export async function createProject(
  actor: UserActor,
  input: { companyId: string; name: unknown; space: unknown; stages: unknown },
  provenance: Provenance,
  options: ProjectOptions = {},
) {
  assertScope(actor.scopes, "companies:write");
  const name = cleanName(input.name, "The project", "name");
  const stages = readStages(input.stages);
  const company = await changeableCompany(actor, input.companyId);
  if (company.clickupFolderId) {
    throw new CrmError("conflict", `${company.name} already has a ClickUp project, "${company.clickupFolderName}". Add stages and tasks to it instead.`, 409);
  }
  const { api, teamId } = await connect(actor, { deadline: Date.now() + PROJECT_WRITE_MS, ...options });
  const folder = await asCrmError(async () => {
    const { spaces, folders } = await api.teamFolders(teamId);
    const wanted = typeof input.space === "string" ? key(input.space) : "";
    const space = spaces.find((item) => key(item.name) === wanted);
    if (!space) throw invalid(`Choose a ClickUp space: ${spaces.map((item) => item.name).join(", ")}.`, "space");
    if (folders.some((item) => item.spaceId === space.id && key(item.name) === key(name))) {
      throw new CrmError("conflict", `${space.name} already has a ClickUp folder called "${name}". Choose it on the company page, or use another name.`, 409);
    }
    if (stages.some((stage) => stage.tasks.some((task) => task.client))) await api.ensureSpaceTag(space.id, CLIENT_TAG);
    return api.createFolder(space.id, name);
  });
  await saveLink(actor, company.id, folder, provenance, true);
  const url = clickupFolderUrl(teamId, folder.id);
  const outcome = await runSteps(
    stages.flatMap((stage) => {
      let listId = "";
      return [
        {
          label: `Stage: ${stage.name}`,
          run: async () => {
            listId = (await api.createFolderList(folder.id, { name: stage.name, markdown_content: stageNote(company) })).id;
          },
        },
        ...stage.tasks.map((task) => ({ label: `${stage.name}: ${task.title}`, run: () => api.createTask(listId, newTask(task)) })),
      ];
    }),
  );
  if (outcome.problem) {
    return {
      error: `The project was created, but not all of it. ${outcome.problem} ${outcome.left.length} of ${outcome.finished + outcome.left.length} stages and tasks are left.`,
      url,
      left: outcome.left,
      next: "Read the project with clickup_projects before adding what is left: the first one may have been created.",
    };
  }
  return { project: { companyId: company.id, companyName: company.name, name: folder.name, url, stages: stages.length, tasks: stages.reduce((total, stage) => total + stage.tasks.length, 0) } };
}

function matchStatus(list: ClickUpListInfo, wanted: string) {
  const found = list.statuses.find((status) => key(status.status) === key(wanted));
  if (!found) throw invalid(`${list.name} has no status "${wanted}". It has: ${list.statuses.map((status) => status.status).join(", ")}.`, "status");
  return found.status;
}

function doneStatus(list: ClickUpListInfo, done: boolean) {
  const status = statusFor(list, done);
  if (!status) throw invalid(`${list.name} has no status for that in ClickUp.`, "done");
  return status;
}

export async function updateProject(
  actor: UserActor,
  input: { companyId: string; add?: unknown; change?: unknown; remove?: unknown },
  options: ProjectOptions = {},
) {
  assertScope(actor.scopes, "companies:write");
  const { add, change, remove } = readProjectChanges(input);
  const company = linkedCompany(await changeableCompany(actor, input.companyId));
  const connection = await connect(actor, { deadline: Date.now() + PROJECT_WRITE_MS, ...options });
  const { api } = connection;
  const steps = await asCrmError(async () => {
    const { folder, lists, listOf, view } = await loadProject(connection, company, options.now ?? new Date());
    const tasks = new Map(view.tasks.map((task) => [task.id, task]));
    const missing = [...change.map((item) => item.taskId), ...remove].filter((id) => !tasks.has(id));
    if (missing.length) throw invalid(`These tasks aren't in this project: ${missing.join(", ")}. Read it again with clickup_projects.`, "taskId");
    const infos = new Map<string, Promise<ClickUpListInfo>>();
    const info = (taskId: string) => {
      const listId = listOf.get(taskId)!;
      if (!infos.has(listId)) infos.set(listId, api.getList(listId));
      return infos.get(listId)!;
    };
    const stageIds = new Map(lists.map((list) => [key(list.name), list.id]));
    const planned: Step[] = [];
    for (const item of add) {
      if (stageIds.has(key(item.stage))) continue;
      stageIds.set(key(item.stage), "");
      planned.push({
        label: `Stage: ${item.stage}`,
        run: async () => stageIds.set(key(item.stage), (await api.createFolderList(folder.id, { name: item.stage, markdown_content: stageNote(company) })).id),
      });
    }
    for (const item of add) planned.push({ label: `Add ${item.title}`, run: () => api.createTask(stageIds.get(key(item.stage))!, newTask(item)) });
    for (const item of change) {
      const task = tasks.get(item.taskId)!;
      const status = item.status !== undefined ? matchStatus(await info(item.taskId), item.status) : item.done !== undefined && item.done !== task.done ? doneStatus(await info(item.taskId), item.done) : undefined;
      const write: ClickUpTaskWrite = {
        ...(item.title !== undefined ? { name: item.title } : {}),
        ...(item.dueDate !== undefined ? toClickUpDue(item.dueDate ? dayStart(item.dueDate) : null, false) : {}),
        ...(status !== undefined ? { status } : {}),
      };
      if (Object.keys(write).length) {
        planned.push({
          label: `Change ${task.title}`,
          run: async () => {
            if (!(await api.updateTask(item.taskId, write))) throw new CrmError("not_found", `"${task.title}" is no longer in ClickUp.`, 404);
          },
        });
      }
      if (item.client !== undefined && item.client !== task.client) planned.push({ label: `Change ${task.title}`, run: () => api.setTaskTag(item.taskId, CLIENT_TAG, item.client!) });
    }
    for (const id of remove) planned.push({ label: `Delete ${tasks.get(id)!.title}`, run: () => api.deleteTask(id) });
    if (add.some((item) => item.client) || change.some((item) => item.client === true)) await api.ensureSpaceTag(folder.spaceId, CLIENT_TAG);
    return planned;
  });
  const outcome = await runSteps(steps);
  if (outcome.problem) {
    return {
      error: `${outcome.finished ? `Only ${outcome.finished} of ${steps.length} changes were made.` : "Nothing was changed."} ${outcome.problem}`,
      left: outcome.left,
      next: "Read the project with clickup_projects before trying again: the first one left may have gone through.",
    };
  }
  const project = await loadProject(connection, company, options.now ?? new Date()).catch(() => null);
  return { updated: true, ...(project ? { project: project.view } : {}) };
}
