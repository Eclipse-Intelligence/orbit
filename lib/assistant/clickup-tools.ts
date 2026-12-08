import type { AssistantTool, Names } from "@/lib/assistant/tools";
import { toolSource } from "@/lib/assistant/source";
import { changeableCompany, createProject, listProjects, readCompanyProject, readProjectChanges, readStages, updateProject, type ProjectView } from "@/lib/crm/clickup-projects";
import { CrmError } from "@/lib/crm/errors";
import type { UserActor } from "@/lib/crm/types";
import type { DocDiffLine } from "@/lib/docs/types";
import { formatDateLabel } from "@/lib/date-input";

type Args = Record<string, unknown>;

export type CardPlan = { name: string; tasks: { title: string; client: boolean; due: string; notes?: string }[] }[];

export const CLICKUP_TOOL_NAMES = ["clickup_projects", "create_clickup_project", "update_clickup_project"];

const NO_DATE = "No date";
const PROPOSAL_READ_MS = 60_000;

const proposalReads = new Map<string, { at: number; project: ProjectView }>();

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function due(value: string | null) {
  return value ? formatDateLabel(value) : NO_DATE;
}

function known(name: Names, key: string) {
  const value = name(key);
  return value === key ? "" : value;
}

function notes(value: string) {
  return value.replace(/\s+/g, " ");
}

function readKey(actor: UserActor, companyId: string) {
  return `${actor.workspaceId}:${actor.userId}:${companyId}`;
}

async function readForProposal(actor: UserActor, companyId: string) {
  const project = await readCompanyProject(actor, companyId, { deadline: Date.now() + 20_000 });
  for (const [key, entry] of proposalReads) if (Date.now() - entry.at > PROPOSAL_READ_MS) proposalReads.delete(key);
  proposalReads.set(readKey(actor, companyId), { at: Date.now(), project });
  return project;
}

export async function clickupProposalRefusal(actor: UserActor, name: string, args: Args) {
  try {
    if (name === "create_clickup_project") readStages(args.stages);
    if (name === "update_clickup_project") {
      const { change, remove } = readProjectChanges(args);
      await changeableCompany(actor, text(args.companyId));
      const project = await readForProposal(actor, text(args.companyId));
      const ids = new Set(project.tasks.map((task) => task.id));
      const missing = [...change.map((item) => item.taskId), ...remove].filter((id) => !ids.has(id));
      if (missing.length) return { error: `These tasks aren't in this project: ${missing.join(", ")}. Read it again with clickup_projects.`, field: "taskId" };
    }
    return null;
  } catch (error) {
    if (!(error instanceof CrmError)) return { error: "Couldn't read the project from ClickUp. Try again.", field: null };
    return { error: error.message, field: typeof error.details?.field === "string" ? error.details.field : null };
  }
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function describeCreate(args: Args, name: Names) {
  const stages = readStages(args.stages);
  const plan: CardPlan = stages.map((stage) => ({ name: stage.name, tasks: stage.tasks.map((task) => ({ title: task.title, client: task.client, due: due(task.dueDate), ...(task.description ? { notes: notes(task.description) } : {}) })) }));
  return {
    title: `Create ClickUp project: ${text(args.name)}`,
    lines: [
      `Space: ${text(args.space)}`,
      `Company: ${name(args.companyId)}`,
      `${plural(stages.length, "stage")}, ${plural(stages.reduce((total, stage) => total + stage.tasks.length, 0), "task")}`,
    ],
    plan,
  };
}

function describeUpdate(args: Args, name: Names) {
  const { add, change, remove } = readProjectChanges(args);
  const company = text(args.companyId);
  const project = known(name, `${company}:project`);
  const stages = known(name, `${company}:stages`).split("\n").filter(Boolean);
  const existing = new Set(stages.map((stage) => stage.toLowerCase()));
  const diff: DocDiffLine[] = [];
  const put = (kind: "add" | "remove", line: string) => diff.push({ kind, text: line });
  for (const item of add) {
    if (project && !existing.has(item.stage.toLowerCase())) {
      existing.add(item.stage.toLowerCase());
      put("add", `New stage: ${item.stage}`);
    }
    put("add", `${item.stage}: ${item.title}, ${due(item.dueDate)}${item.client ? ", Client" : ""}`);
    if (item.description) put("add", `Notes: ${notes(item.description)}`);
  }
  for (const item of change) {
    const before = known(name, `${item.taskId}:title`) || "Unknown task";
    const title = item.title ?? before;
    if (item.title !== undefined && item.title !== before) {
      put("remove", before);
      put("add", title);
    }
    if (item.dueDate !== undefined) {
      const was = known(name, `${item.taskId}:due`);
      if (was) put("remove", `${title}: ${due(was)}`);
      put("add", `${title}: ${due(item.dueDate)}`);
    }
    if (item.done !== undefined) put("add", `${title}: ${item.done ? "Done" : "Not done"}`);
    if (item.status !== undefined) put("add", `${title}: ${item.status}`);
    if (item.client !== undefined) put(item.client ? "add" : "remove", `${title}: Client`);
  }
  for (const id of remove) put("remove", `Delete ${known(name, `${id}:title`) || "Unknown task"}`);
  return { title: `Update ClickUp project: ${project || name(company)}`, lines: [], diff };
}

const TASK_FIELDS = {
  title: { type: "string", description: "What has to be done, short and specific." },
  dueDate: { type: "string", description: "YYYY-MM-DD, only when the plan or the user gives a date. Leave out otherwise." },
  client: { type: "boolean", description: "True when the client has to do it or supply it, so the project is waiting on them." },
  description: { type: "string", description: "Markdown, only when the task needs context, such as a link to the Orbit doc it came from." },
};

export const CLICKUP_PROJECT_TOOLS: AssistantTool[] = [
  {
    name: "clickup_projects",
    label: "Checking ClickUp projects",
    description:
      "Read client projects live from ClickUp. With companyId: that company's project with every stage and task, its id, status, due date, whether it is done, late or waiting on the client, and links. Without it: every company's linked project with its open tasks, plus the ClickUp spaces a new project can go in. A company has a project when clickupFolderName is set.",
    parameters: { type: "object", properties: { companyId: { type: "string", description: "The Orbit company. Leave out for every project." } } },
    run: async (actor, args, context) =>
      text(args.companyId) ? { project: await readCompanyProject(actor, text(args.companyId), { deadline: context.deadline }) } : listProjects(actor, { deadline: context.deadline }),
  },
  {
    name: "create_clickup_project",
    label: "Creating a ClickUp project",
    write: true,
    description:
      "Create a company's project in ClickUp, as a folder with a list per stage, and link it to the company. Only when the user asks. Read the clickup guide first. A company has one project, so add to an existing one with update_clickup_project.",
    parameters: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "The Orbit company the project is for." },
        name: { type: "string", description: "The project's name, such as ClimateWorks website." },
        space: { type: "string", description: "The ClickUp space's name, from clickup_projects. Use the default one unless the user says otherwise." },
        stages: {
          type: "array",
          description: "The stages in order, each with its tasks in order.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "The stage's name, such as Design." },
              tasks: { type: "array", description: "The stage's tasks.", items: { type: "object", properties: TASK_FIELDS, required: ["title"] } },
            },
            required: ["name", "tasks"],
          },
        },
      },
      required: ["companyId", "name", "space", "stages"],
    },
    describe: describeCreate,
    run: (actor, args) =>
      createProject(actor, { companyId: text(args.companyId), name: args.name, space: args.space, stages: args.stages }, { operation: "create_clickup_project", source: toolSource() }),
  },
  {
    name: "update_clickup_project",
    label: "Updating a ClickUp project",
    write: true,
    description:
      "Add, change or delete tasks in a company's ClickUp project, all in one call. Only when the user asks. Read the project with clickup_projects first for the task ids and stage names. A stage that doesn't exist yet is created.",
    parameters: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "The Orbit company whose project it is." },
        add: {
          type: "array",
          description: "Tasks to add.",
          items: { type: "object", properties: { stage: { type: "string", description: "The stage's name." }, ...TASK_FIELDS }, required: ["stage", "title"] },
        },
        change: {
          type: "array",
          description: "Tasks to change, with only what changes.",
          items: {
            type: "object",
            properties: {
              taskId: { type: "string", description: "The ClickUp task's id from clickup_projects." },
              title: { type: "string", description: "The new title." },
              dueDate: { type: "string", description: "The new date, YYYY-MM-DD, or null to remove it." },
              done: { type: "boolean", description: "True to mark it done, false to reopen it." },
              status: { type: "string", description: "A ClickUp status by name, instead of done. An unknown one is refused with the list of valid ones." },
              client: { type: "boolean", description: "Whether it is waiting on the client." },
            },
            required: ["taskId"],
          },
        },
        remove: { type: "array", items: { type: "string" }, description: "Ids of tasks to delete from ClickUp, only when the user wants them gone rather than done." },
      },
      required: ["companyId"],
    },
    details: async (actor, args) => {
      const companyId = text(args.companyId);
      const recent = proposalReads.get(readKey(actor, companyId));
      const project = recent && Date.now() - recent.at < PROPOSAL_READ_MS ? recent.project : await readForProposal(actor, companyId);
      return {
        [`${companyId}:project`]: project.name,
        [`${companyId}:stages`]: project.stages.join("\n"),
        ...Object.fromEntries(project.tasks.flatMap((task) => [[`${task.id}:title`, task.title], [`${task.id}:due`, task.dueDate ?? ""]])),
      };
    },
    describe: describeUpdate,
    run: (actor, args) => updateProject(actor, { companyId: text(args.companyId), add: args.add, change: args.change, remove: args.remove }),
  },
];

export function clickupCardLink(name: string, output: Record<string, unknown> | null) {
  if (name !== "create_clickup_project" && name !== "update_clickup_project") return null;
  const project = output?.project as { url?: unknown } | undefined;
  const url = text(project?.url ?? output?.url);
  return url.startsWith("https://app.clickup.com/") ? { label: "Open in ClickUp", href: url } : null;
}
