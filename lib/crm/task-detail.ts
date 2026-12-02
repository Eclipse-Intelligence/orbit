import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { iso, isUuid } from "@/lib/crm/mutate";
import { assertScope, hasScope } from "@/lib/crm/scopes";
import { looksDoneInDb, type LooksDone } from "@/lib/crm/task-done";
import { listChecklistInDb } from "@/lib/crm/task-checklist";
import { linkedThread, sharedTaskContextInDb, viewerLastEmailInDb, type TaskPerson } from "@/lib/crm/task-act";
import type { TaskPreparation } from "@/lib/crm/task-preparation";
import { currentBasisInDb, readPreparationInDb, type CurrentBasis } from "@/lib/crm/task-preparation-store";
import { canChangeTask, readTaskInDb } from "@/lib/crm/tasks";
import { listTaskDocsInDb, withViewerLinksInDb, type TaskDocEntry } from "@/lib/crm/task-docs";
import type { Actor, ActivityType, Task, TaskChecklistItem, UserActor } from "@/lib/crm/types";
import { actorForTask } from "@/lib/crm/workspaces";
import { parseThreadKey } from "@/lib/mail/threads";
import type { Db } from "@/lib/db/pool";

export type TaskThread = { emailId: string; subject: string | null; messages: number; latest: string | null; fromNames: string[] };

export type TaskDetail = {
  task: Task;
  workspace: { id: string; name: string | null; current: boolean };
  readOnly: boolean;
  canChange: boolean;
  assignedToViewer: boolean;
  agentForViewer: boolean;
  contact: (TaskPerson & { source: string | null }) | null;
  company: { id: string; name: string; phone: string | null; source: string | null } | null;
  opportunity: { id: string; name: string; stage: string | null; status: string; value: string | null; currency: string; linked: boolean } | null;
  people: TaskPerson[];
  lastActivity: { type: ActivityType; title: string | null; occurredAt: string } | null;
  mail: { lastEmail: { subject: string | null; at: string } | null; thread: TaskThread | null } | null;
  docs: TaskDocEntry[];
  checklist: TaskChecklistItem[];
  preparation: TaskPreparation | null;
  looksDone: LooksDone | null;
};

export async function threadSummaryInDb(db: Db, userId: string, value: string): Promise<TaskThread | null> {
  let parsed: { sourceId: string; key: string };
  try {
    parsed = parseThreadKey(value);
  } catch {
    return null;
  }
  const result = await db.query<{ id: string; subject: string | null; messages: number; latest: Date | null; people: string[] | null }>(
    `select (array_agg(m.id order by coalesce(m.received_at, m.sent_at, m.created_at) desc))[1] as id,
       (array_agg(m.subject order by coalesce(m.received_at, m.sent_at, m.created_at) desc))[1] as subject,
       count(*)::int as messages,
       max(coalesce(m.received_at, m.sent_at, m.created_at)) as latest,
       array_agg(distinct coalesce(nullif(m.from_name, ''), m.from_email)) filter (where m.from_email is not null) as people
     from crm.mail_messages m
     where m.user_id = $1 and m.source_id = $2 and coalesce(m.thread_key, 'm:' || m.id::text) = $3`,
    [userId, parsed.sourceId, parsed.key],
  );
  const row = result.rows[0];
  if (!row?.id) return null;
  return { emailId: row.id, subject: row.subject, messages: row.messages, latest: iso(row.latest), fromNames: row.people ?? [] };
}

async function leadSources(db: Db, task: Task) {
  if (!task.contactId && !task.companyId) return { contact: null, company: null };
  const result = await db.query<{ contact: string | null; company: string | null }>(
    `select (select source from crm.contacts where id = $1) as contact, (select source from crm.companies where id = $2) as company`,
    [task.contactId, task.companyId],
  );
  return result.rows[0] ?? { contact: null, company: null };
}

async function viewerMail(db: Db, actor: UserActor, task: Task) {
  const thread = linkedThread(task);
  const summary = thread ? await threadSummaryInDb(db, actor.userId, thread.value) : null;
  const last = await viewerLastEmailInDb(db, actor, task);
  return { mail: { lastEmail: last.lastEmail, thread: summary }, emailKnown: last.known };
}

export async function taskDetailInDb(db: Db, home: Actor, task: Task, viewer: Actor = home): Promise<TaskDetail> {
  return (await taskDetailWithBasisInDb(db, home, task, viewer)).detail;
}

export async function taskDetailWithBasisInDb(db: Db, home: Actor, task: Task, viewer: Actor = home): Promise<{ detail: TaskDetail; current: CurrentBasis | null }> {
  const shared = await sharedTaskContextInDb(db, home.workspaceId, task);
  const sources = await leadSources(db, task);
  const viewed = home.type === "user" ? await viewerMail(db, home, task) : null;
  const mail = viewed?.mail ?? null;
  const readOnly = home.workspaceId !== viewer.workspaceId;
  const deal = shared.opportunity;
  const detail: TaskDetail = {
    task: (await withViewerLinksInDb(db, home, [task]))[0],
    workspace: { id: home.workspaceId, name: home.type === "user" ? home.workspaceName : null, current: !readOnly },
    readOnly,
    canChange: !readOnly && !task.archivedAt && hasScope(home.scopes, "tasks:write") && canChangeTask(home, task),
    assignedToViewer: home.type === "user" && task.ownerId === home.userId,
    agentForViewer: home.type === "user" && Boolean(task.withAgent) && task.withAgent?.forUserId === home.userId,
    contact: task.contactId
      ? { id: task.contactId, name: task.contactName ?? task.contactEmail ?? "Unnamed person", jobTitle: task.contactJobTitle, phone: task.contactPhone, email: task.contactEmail, source: sources.contact }
      : null,
    company: task.companyId ? { id: task.companyId, name: task.companyName ?? "Unnamed company", phone: task.companyPhone, source: sources.company } : null,
    opportunity: deal ? { ...deal, linked: task.opportunityId === deal.id } : null,
    people: shared.people,
    lastActivity: shared.lastActivity,
    mail,
    docs: await listTaskDocsInDb(db, home, task),
    checklist: await listChecklistInDb(db, task.id),
    preparation: null,
    looksDone: (await looksDoneInDb(db, home.workspaceId, [task.id]))[task.id] ?? null,
  };
  if (home.type !== "user" || !viewed) return { detail, current: null };
  const current = await currentBasisInDb(
    db,
    task,
    { opportunity: shared.opportunity, lastActivity: shared.lastActivity, lastEmailAt: mail?.lastEmail?.at ?? null, threadLatest: mail?.thread?.latest ?? null },
    viewed.emailKnown,
  );
  detail.preparation = await readPreparationInDb(db, home.userId, task.id, current);
  return { detail, current };
}

export async function taskDetail(actor: Actor, taskId: string, options: { anyWorkspace?: boolean } = {}): Promise<TaskDetail> {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(taskId)) throw notFound("task");
  const home = actor.type === "user" && options.anyWorkspace ? await actorForTask(actor, taskId) : actor;
  return withActor(home, async (db) => {
    const task = await readTaskInDb(db, home, taskId);
    if (!task || task.workspaceId !== home.workspaceId) throw notFound("task");
    return taskDetailInDb(db, home, task, actor);
  });
}

export async function detailOfTask(actor: Actor, task: Task): Promise<TaskDetail | null> {
  try {
    return await withActor(actor, (db) => taskDetailInDb(db, actor, task));
  } catch (error) {
    console.error("Couldn't read the task's detail", error instanceof Error ? error.message : error);
    return null;
  }
}

export async function taskDetailOrNull(actor: UserActor, taskId: string) {
  try {
    return await taskDetail(actor, taskId, { anyWorkspace: true });
  } catch (error) {
    if (error instanceof CrmError && (error.code === "not_found" || error.code === "forbidden")) return null;
    throw error;
  }
}
