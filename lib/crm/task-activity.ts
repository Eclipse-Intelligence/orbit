import type { Db } from "@/lib/db/pool";
import { ORBIT_AGENT_NAME, type ActorKind } from "@/lib/authorship";
import { TASK_RUN_EVENT } from "@/lib/assistant/task-run-events";
import { AUDIT_ACTOR_COLUMNS, auditWho } from "@/lib/crm/audit-actor";
import { withActor } from "@/lib/crm/context";
import { notFound } from "@/lib/crm/errors";
import { iso, isUuid } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import { taskStatusLabel } from "@/lib/crm/task-status";
import type { Actor } from "@/lib/crm/types";
import { isDayKey, shortDay } from "@/lib/task-repeat";

export type TaskActivityItem = {
  id: string;
  at: string;
  who: string;
  kind: ActorKind;
  askedBy: string | null;
  text: string;
  created?: true;
};

type AuditRow = {
  id: string;
  event_type: string;
  actor_type: string;
  source: string | null;
  actor_token_name: string | null;
  changes: Record<string, unknown> | null;
  created_at: Date | string;
  user_name: string | null;
  agent_name: string | null;
};

const FIELD_WORDS: Record<string, string> = {
  title: "the title",
  description: "the detail",
  dueAt: "the due date",
  deadline: "the deadline",
  durationMinutes: "the length",
  remindMinutes: "the reminder",
  priority: "the priority",
  companyId: "the company",
  contactId: "the person",
  opportunityId: "the opportunity",
  mailThreadKey: "the email",
  docIds: "the docs",
};

const TIMING = new Set(["dueHasTime", "scheduledBy"]);

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function quoted(value: unknown) {
  return typeof value === "string" && value ? `“${value.length > 80 ? `${value.slice(0, 79)}…` : value}”` : "an item";
}

function listWords(words: string[]) {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function clipped(value: unknown, max = 200) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function describeRun(changes: Record<string, unknown>, byAgent: boolean): string | null {
  const agent = record(changes.agent) ?? {};
  const said = clipped(agent.said);
  switch (agent.action) {
    case "handed":
      return byAgent ? "Took this on" : `Handed this to ${ORBIT_AGENT_NAME}`;
    case "carried_on":
      return "Carried on with what it was asked";
    case "repeats":
      return byAgent ? "Took this on" : `Handed this to ${ORBIT_AGENT_NAME}`;
    case "repeats_refused":
      return byAgent ? "Couldn't take this on" : `${ORBIT_AGENT_NAME} couldn't take this on`;
    case "asked":
      if (agent.kind === "question") return "Asked a question";
      if (agent.kind === "plan") return "Asked to approve a plan";
      if (agent.kind === "check") return "Asked whether to carry on";
      return "Asked for approval";
    case "approved":
      return agent.kind === "check" ? "Chose Carry on" : "Approved it";
    case "answered":
      return "Answered it";
    case "cancelled":
      return said ? `Cancelled it in the discussion: ${said}` : "Cancelled it";
    case "offered":
      return "Offered to close the task";
    case "closed":
      return "Closed it";
    case "kept_open":
      return "Chose Not yet";
    case "finished":
      return "Finished";
    case "failed":
      return "Couldn't finish";
    case "offline":
      return "Stopped: Mac offline";
    case "stopped":
      return byAgent ? "Stopped" : `Stopped ${ORBIT_AGENT_NAME}`;
    case "posted_summary":
      return byAgent ? "Posted its summary to the discussion" : `Posted ${ORBIT_AGENT_NAME}'s summary to the discussion`;
    default:
      return null;
  }
}

function movedText(changes: Record<string, unknown>, after: Record<string, unknown>) {
  const to = typeof after.columnName === "string" && after.columnName.trim() ? after.columnName.trim() : taskStatusLabel(after.status);
  const removed = record(changes.before)?.columnName;
  if (changes.columnRemoved === true && typeof removed === "string" && removed) return `Moved it to ${to} when ${removed} was removed`;
  return `Moved it to ${to}`;
}

function describe(row: AuditRow, names: Map<string, string>): string | null {
  const changes = record(row.changes) ?? {};
  const name = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "a former member") : "nobody");
  switch (row.event_type) {
    case "task.created":
      return "Created the task";
    case "task.completed":
      return "Marked it done";
    case "task.reopened":
      return "Reopened it";
    case "task.archived":
      return "Archived it";
    case "task.undone":
      return "Undid a change";
    case TASK_RUN_EVENT:
      return describeRun(changes, auditWho(row).kind === "assistant");
    case "task.participant_added":
      return `Tagged ${name(record(changes.participant)?.userId)}`;
    case "task.participant_removed":
      return `Untagged ${name(record(changes.participant)?.userId)}`;
    case "task.checklist_changed": {
      const checklist = record(changes.checklist) ?? {};
      const item = quoted(record(checklist.item)?.body);
      if (checklist.action === "add") return `Added ${item} to the checklist`;
      if (checklist.action === "tick") return `Ticked ${item}`;
      if (checklist.action === "untick") return `Unticked ${item}`;
      if (checklist.action === "remove") return `Removed ${item} from the checklist`;
      if (checklist.action === "edit") return `Renamed ${quoted(checklist.previousBody)} to ${item}`;
      return "Changed the checklist";
    }
    case "task.updated": {
      const fields = Array.isArray(changes.fields) ? changes.fields.filter((field): field is string => typeof field === "string") : [];
      const after = record(changes.after) ?? {};
      const cameBack = record(changes.cameBack);
      if (cameBack) return cameBack.repliedAt && typeof cameBack.name === "string" ? `Brought it back: ${cameBack.name} replied` : cameBack.repliedAt ? "Brought it back: they replied" : "Brought it back";
      const parts: string[] = [];
      if (fields.includes("archivedAt")) parts.push("Restored it");
      if (fields.includes("status") || fields.includes("columnId")) parts.push(movedText(changes, after));
      if (fields.includes("ownerId")) parts.push(after.ownerId ? `Assigned it to ${name(after.ownerId)}` : "Unassigned it");
      const bringBack = record(changes.bringBack);
      if (typeof bringBack?.day === "string" && isDayKey(bringBack.day)) parts.push(`Set it to come back ${shortDay(bringBack.day)}${bringBack.onReply === true ? " or on reply" : ""}`);
      const other = (bringBack ? [] : fields).filter((field) => field !== "status" && field !== "columnId" && field !== "ownerId" && field !== "archivedAt" && !TIMING.has(field)).map((field) => FIELD_WORDS[field] ?? null).filter((word): word is string => Boolean(word));
      if (other.length > 0) parts.push(`Changed ${listWords([...new Set(other)])}`);
      if (parts.length === 0) return fields.length > 0 ? "Changed the time" : null;
      return parts.map((part, index) => (index === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1))).join(", ");
    }
    default:
      if (row.event_type.startsWith("task_series.")) return "Changed how it repeats";
      return null;
  }
}

function personIds(rows: AuditRow[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    const changes = record(row.changes) ?? {};
    const participant = record(changes.participant)?.userId;
    if (typeof participant === "string" && isUuid(participant)) ids.add(participant);
    const owner = record(changes.after)?.ownerId;
    if (typeof owner === "string" && isUuid(owner)) ids.add(owner);
  }
  return [...ids];
}

export async function taskActivityInDb(db: Db, actor: Actor, taskId: string, limit = 50): Promise<TaskActivityItem[]> {
  const result = await db.query<AuditRow>(
    `select e.id, e.event_type, ${AUDIT_ACTOR_COLUMNS}, e.changes, e.created_at,
       coalesce(nullif(p.full_name, ''), p.email) as user_name, a.name as agent_name
     from crm.audit_events e
     left join crm.profiles p on p.id = e.actor_user_id
     left join crm.agents a on a.id = e.actor_agent_id
     where e.workspace_id = $1 and e.entity_type = 'task' and e.entity_id = $2
     order by e.created_at desc, e.id desc
     limit $3`,
    [actor.workspaceId, taskId, limit],
  );
  const ids = personIds(result.rows);
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const people = await db.query<{ id: string; name: string }>(
      "select id, coalesce(nullif(full_name, ''), email) as name from crm.profiles where id = any($1::uuid[])",
      [ids],
    );
    for (const person of people.rows) names.set(person.id, person.name);
  }
  const closedByAgentOffer = new Set(
    result.rows.filter((row) => row.event_type === TASK_RUN_EVENT && record(record(row.changes)?.agent)?.action === "closed").map((row) => new Date(row.created_at).getTime()),
  );
  return result.rows.flatMap((row) => {
    if (row.event_type === "task.completed" && closedByAgentOffer.has(new Date(row.created_at).getTime())) return [];
    const text = describe(row, names);
    if (!text) return [];
    const { kind, who, askedBy } = auditWho(row);
    return [{ id: row.id, at: iso(row.created_at) ?? new Date(0).toISOString(), who, kind, askedBy, text, ...(row.event_type === "task.created" ? { created: true as const } : {}) }];
  });
}

export async function taskActivity(actor: Actor, taskId: string): Promise<TaskActivityItem[]> {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(taskId)) throw notFound("task");
  return withActor(actor, async (db) => {
    const found = await db.query("select 1 from crm.tasks where id = $1 and workspace_id = $2", [taskId, actor.workspaceId]);
    if ((found.rowCount ?? 0) === 0) throw notFound("task");
    return taskActivityInDb(db, actor, taskId);
  });
}
