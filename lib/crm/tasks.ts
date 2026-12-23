import { isAssistantSource } from "@/lib/assistant/source";
import { actorWriter, ALERT_TITLE_MAX, alertTitle, ASSISTANT_WRITER, type Writer } from "@/lib/authorship";
import type { Db } from "@/lib/db/pool";
import { alertMembersAfterCommit } from "@/lib/alerts";
import { taskPanelHref } from "@/lib/chat/discussions";
import { withActor } from "@/lib/crm/context";
import { CrmError, isPgError, notFound } from "@/lib/crm/errors";
import { resolveLinks } from "@/lib/crm/links";
import { detectedIds, detectTaskRecordsInDb, type DetectedLinkIds, type DetectedTaskLinks } from "@/lib/crm/task-detect";
import {
  actorIds,
  assertOwner,
  assignColumns,
  changedFields,
  constraintError,
  iso,
  isUuid,
  pageWindow,
  recordAudit,
  replayOrRun,
  requestHash,
  type MutationOptions,
  type MutationOutcome,
} from "@/lib/crm/mutate";
import { cleanText, likePattern } from "@/lib/crm/normalize";
import { assertScope, hasScope, scopesForRole } from "@/lib/crm/scopes";
import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Actor,
  type Provenance,
  type Task,
  type TaskListQuery,
  type TaskAgentState,
  type TaskPriority,
  type TaskScheduledBy,
  type TaskColumnKind,
  type TaskStatus,
  type TaskView,
  type TaskWrite,
  type UserActor,
} from "@/lib/crm/types";
import { isReminderMinutes, REMINDER_LOOKAHEAD_MS } from "@/lib/crm/reminder-options";
import { directTaskSql } from "@/lib/crm/task-access";
import { wallMinutes } from "@/lib/calendar-view";
import { shiftDay } from "@/lib/crm/working-days";
import { dayStartIso, DEFAULT_TASK_DURATION, isTaskDuration, MAX_TASK_DURATION, MIN_TASK_DURATION, taskDueDay } from "@/lib/crm/task-time";
import { queueTaskBlock } from "@/lib/crm/task-block-queue";
import { TASKS_PATH } from "@/lib/crm/task-views";
import { assertOwnThreadInDb, readMailThreadKey } from "@/lib/crm/task-mail";
import { canChangeTask, type SeriesRights } from "@/lib/crm/task-rights";
import { TASK_DOC_IDS_SQL } from "@/lib/crm/task-doc-sql";
import { COLUMN_GONE, columnOfKindInDb, resolveColumnInDb } from "@/lib/crm/task-columns";
import { taskStatusLabel, UNKNOWN_TASK_STATUS } from "@/lib/crm/task-status";
import { planTaskDocsInDb, readDocIds, withoutViewerLinks, withViewerLinksInDb, writeTaskDocsInDb } from "@/lib/crm/task-docs";
import { dayWindow, readDateTime } from "@/lib/time";
import { describeRepeat, type OccurrenceChange, type RepeatEnds, type RepeatPattern, type RepeatRule } from "@/lib/task-repeat";
import { archiveAsSkipInDb, SKIP_MOVED_ON, seriesAfterArchive, seriesAfterTaskChange, seriesAfterUnarchive, seriesBeforeReopen, seriesBeforeUnarchive } from "@/lib/crm/task-series";

const TASK_SQL = `
  select
    t.id,
    t.workspace_id,
    t.title,
    t.description,
    t.due_at,
    t.due_has_time,
    t.deadline::text as deadline,
    t.duration_minutes,
    t.scheduled_by,
    t.remind_minutes,
    t.completed_at,
    t.parked_at,
    t.back_on_reply,
    t.follow_ups,
    t.returned_at,
    t.returned_on_reply,
    t.status,
    t.column_id,
    tc.name as column_name,
    cl.done as checklist_done,
    cl.total as checklist_total,
    ar.state as agent_run_state,
    ar.changed_at as agent_run_at,
    coalesce(t.owner_id, t.created_by_user_id) as agent_run_for_id,
    coalesce(nullif(btrim(arp.full_name), ''), arp.email) as agent_run_for_name,
    t.priority,
    t.owner_id,
    p.full_name as owner_name,
    t.company_id,
    co.name as company_name,
    nullif(trim(co.phone), '') as company_phone,
    t.contact_id,
    ct.company_id as contact_company_id,
    coalesce(
      nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), ''),
      ct.email,
      ct.phone
    ) as contact_name,
    nullif(trim(ct.first_name), '') as contact_first_name,
    nullif(trim(ct.last_name), '') as contact_last_name,
    nullif(trim(ct.job_title), '') as contact_job_title,
    nullif(trim(ct.phone), '') as contact_phone,
    nullif(trim(ct.email), '') as contact_email,
    t.opportunity_id,
    op.name as opportunity_name,
    t.created_by_user_id,
    t.created_by_agent_id,
    t.archived_at,
    t.clickup_task_id,
    t.clickup_list_id,
    t.clickup_url,
    t.clickup_error,
    t.calendar_event_ref,
    t.mail_thread_key,
    t.series_id,
    t.occurs_on::text as occurs_on,
    rs.starts_on::text as series_starts_on,
    to_char(rs.at, 'HH24:MI') as series_at,
    rs.rule as series_rule,
    rs.ends as series_ends,
    rs.current_task_id as series_current_task_id,
    rs.owner_id as series_owner_id,
    rs.created_by_user_id as series_creator_id,
    rs.created_by_agent_id as series_creator_agent_id,
    (rs.ended_at is not null or rs.archived_at is not null) as series_stopped,
    rc.rows as series_changes,
    rp.parts as series_parts,
    ${TASK_DOC_IDS_SQL} as doc_ids,
    t.created_at,
    t.updated_at
  from crm.tasks t
  left join crm.task_columns tc on tc.id = t.column_id
  left join crm.profiles p on p.id = t.owner_id
  left join crm.companies co on co.id = t.company_id
  left join crm.contacts ct on ct.id = t.contact_id
  left join crm.opportunities op on op.id = t.opportunity_id
  left join crm.task_series rs on rs.id = t.series_id
  left join crm.task_agent_runs ar on ar.task_id = t.id
  left join crm.profiles arp on ar.task_id is not null and arp.id = coalesce(t.owner_id, t.created_by_user_id)
  left join lateral (
    select count(*)::int as total, (count(*) filter (where ci.done_at is not null))::int as done
    from crm.task_checklist_items ci
    where ci.task_id = t.id
  ) cl on true
  left join lateral (
    select coalesce(jsonb_agg(jsonb_build_object(
      'occursOn', c.occurs_on::text, 'skip', c.skip, 'dueAt', c.due_at, 'dueHasTime', c.due_has_time,
      'durationMinutes', c.duration_minutes, 'title', c.title, 'description', c.description
    ) order by c.occurs_on), '[]'::jsonb) as rows
    from (
      select * from crm.task_occurrence_changes c
      where c.series_id = rs.id and c.occurs_on > t.occurs_on
      order by c.occurs_on
      limit 200
    ) c
  ) rc on rs.id is not null
  left join lateral (
    select jsonb_agg(jsonb_build_object('startsOn', v.starts_on::text, 'at', to_char(v.at, 'HH24:MI'), 'rule', v.rule, 'ends', v.ends) order by v.starts_on) as parts
    from (select rs.id where rs.current_task_id = t.id and rs.ended_at is null and rs.archived_at is null) open_series
    cross join lateral crm.series_view_parts(open_series.id) v
  ) rp on rs.id is not null
`;

type TaskRow = {
  id: string;
  workspace_id: string;
  title: string;
  description: string | null;
  due_at: Date | string | null;
  due_has_time: boolean;
  deadline: string | null;
  duration_minutes: number;
  scheduled_by: TaskScheduledBy | null;
  remind_minutes: number | null;
  completed_at: Date | string | null;
  parked_at: Date | string | null;
  back_on_reply: boolean;
  follow_ups: number;
  returned_at: Date | string | null;
  returned_on_reply: boolean;
  status: TaskColumnKind;
  column_id: string;
  column_name: string | null;
  checklist_done: number | null;
  checklist_total: number | null;
  agent_run_state: TaskAgentState | null;
  agent_run_at: Date | string | null;
  agent_run_for_id: string | null;
  agent_run_for_name: string | null;
  priority: TaskPriority;
  owner_id: string | null;
  owner_name: string | null;
  company_id: string | null;
  company_name: string | null;
  company_phone: string | null;
  contact_id: string | null;
  contact_company_id: string | null;
  contact_name: string | null;
  contact_first_name: string | null;
  contact_last_name: string | null;
  contact_job_title: string | null;
  contact_phone: string | null;
  contact_email: string | null;
  opportunity_id: string | null;
  opportunity_name: string | null;
  created_by_user_id: string | null;
  created_by_agent_id: string | null;
  archived_at: Date | string | null;
  clickup_task_id: string | null;
  clickup_list_id: string | null;
  clickup_url: string | null;
  clickup_error: string | null;
  calendar_event_ref: string | null;
  mail_thread_key: string | null;
  series_id: string | null;
  occurs_on: string | null;
  series_starts_on: string | null;
  series_at: string | null;
  series_rule: RepeatRule | null;
  series_ends: RepeatEnds | null;
  series_current_task_id: string | null;
  series_owner_id: string | null;
  series_creator_id: string | null;
  series_creator_agent_id: string | null;
  series_stopped: boolean | null;
  series_changes: OccurrenceChange[] | null;
  series_parts: RepeatPattern[] | null;
  doc_ids: string[] | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function repeatOf(row: TaskRow) {
  if (!row.series_id || !row.series_rule || !row.series_ends || !row.series_starts_on) return null;
  return describeRepeat({
    seriesId: row.series_id,
    ownerId: row.series_owner_id,
    creatorId: row.series_creator_id,
    startsOn: row.series_starts_on,
    at: row.series_at,
    rule: row.series_rule,
    ends: row.series_ends,
    current: row.series_current_task_id === row.id,
    stopped: Boolean(row.series_stopped),
    occursOn: row.occurs_on,
    dueDay: taskDueDay(iso(row.due_at)),
    changes: (row.series_changes ?? []).map((change) => ({ ...change, dueAt: change.dueAt ? new Date(change.dueAt).toISOString() : null })),
    parts: row.series_parts ?? [],
  });
}

type PreparedTask = {
  title?: string;
  description?: string | null;
  dueAt?: string | null;
  dueHasTime?: boolean;
  deadline?: string | null;
  wallTime?: boolean;
  scheduledBy?: TaskScheduledBy | null;
  durationMinutes?: number;
  remindMinutes?: number | null;
  priority?: TaskPriority;
  ownerId?: string | null;
  companyId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
  mailThreadKey?: string | null;
  docIds?: string[];
  completed?: boolean;
  completedAt?: string | null;
  status?: TaskStatus;
  column?: string;
};

function mapTask(row: TaskRow): Task {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    description: row.description,
    dueAt: iso(row.due_at),
    dueDate: taskDueDay(iso(row.due_at)),
    dueHasTime: Boolean(row.due_has_time) && row.due_at !== null,
    deadline: row.deadline,
    durationMinutes: row.duration_minutes ?? DEFAULT_TASK_DURATION,
    scheduledBy: row.due_has_time ? (row.scheduled_by ?? null) : null,
    remindMinutes: row.remind_minutes,
    completedAt: iso(row.completed_at),
    parkedAt: iso(row.parked_at),
    backOnReply: row.back_on_reply,
    followUps: row.follow_ups,
    returnedAt: iso(row.returned_at),
    returnedOnReply: row.returned_on_reply,
    status: row.status ?? "todo",
    columnId: row.column_id,
    columnName: row.column_name ?? taskStatusLabel(row.status),
    checklist: { done: row.checklist_done ?? 0, total: row.checklist_total ?? 0 },
    withAgent: row.agent_run_state ? { state: row.agent_run_state, since: iso(row.agent_run_at), forUserId: row.agent_run_for_id, forName: row.agent_run_for_name } : null,
    priority: row.priority,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    companyId: row.company_id,
    companyName: row.company_name,
    companyPhone: row.company_phone,
    contactId: row.contact_id,
    contactCompanyId: row.contact_id ? row.contact_company_id : null,
    contactName: row.contact_name,
    contactFirstName: row.contact_first_name,
    contactLastName: row.contact_last_name,
    contactJobTitle: row.contact_job_title,
    contactPhone: row.contact_phone,
    contactEmail: row.contact_email,
    opportunityId: row.opportunity_id,
    opportunityName: row.opportunity_name,
    createdByUserId: row.created_by_user_id,
    createdByAgentId: row.created_by_agent_id,
    archivedAt: iso(row.archived_at),
    clickupTaskId: row.clickup_task_id,
    clickupListId: row.clickup_list_id,
    clickupUrl: row.clickup_url,
    clickupError: row.clickup_error,
    inOutlook: Boolean(row.calendar_event_ref),
    mailThreadKey: row.mail_thread_key,
    mailThread: row.mail_thread_key ? { subject: null, readable: false } : null,
    seriesId: row.series_id,
    occursOn: row.occurs_on,
    repeat: repeatOf(row),
    docIds: row.doc_ids ?? [],
    docs: [],
    canLinkDocs: false,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function blank(value: string | null | undefined) {
  return value === null || (typeof value === "string" && value.trim() === "");
}

function readDayOnly(value: string | null, field: "dueDate" | "deadline", hint = "") {
  if (value === null || value.trim() === "") return null;
  const reading = readDateTime(value);
  if (!reading.ok) throw new CrmError("invalid_input", reading.error, 400, { field });
  if (!reading.dateOnly) throw new CrmError("invalid_input", `${field} takes a day, such as 2026-11-14.${hint}`, 400, { field });
  return reading.date.toISOString();
}

export function readDue(given: TaskWrite): { dueAt: string | null; dueHasTime: boolean; wallTime?: boolean } | undefined {
  const input = { ...given };
  if (input.dueAt !== undefined && input.dueDate !== undefined) {
    if (blank(input.dueAt)) input.dueAt = undefined;
    else if (blank(input.dueDate)) input.dueDate = undefined;
    else throw new CrmError("invalid_input", "Send dueDate for a day or dueAt for a time, not both.", 400, { field: "dueDate" });
  }
  if (input.dueDate !== undefined) return { dueAt: readDayOnly(input.dueDate, "dueDate", " Send dueAt for a time."), dueHasTime: false };
  if (input.dueAt === undefined) return undefined;
  const value = input.dueAt;
  if (value === null || value.trim() === "") return { dueAt: null, dueHasTime: false };
  const reading = readDateTime(value);
  if (!reading.ok) throw new CrmError("invalid_input", reading.error, 400, { field: "dueAt" });
  if (reading.dateOnly || input.dueHasTime === false) {
    const day = taskDueDay(reading.date.toISOString());
    return { dueAt: day ? dayStartIso(day) : reading.date.toISOString(), dueHasTime: false };
  }
  return { dueAt: reading.date.toISOString(), dueHasTime: true, wallTime: input.dueHasTime === true };
}

export function checkTaskWrite(input: TaskWrite) {
  prepareTask(input, "patch");
}

function prepareTask(input: TaskWrite, mode: "create" | "patch"): PreparedTask {
  const next: PreparedTask = {};
  if (input.title !== undefined) {
    const title = cleanText(input.title, 200, "title");
    if (!title) throw new CrmError("invalid_input", "Enter a task.", 400, { field: "title" });
    next.title = title;
  } else if (mode === "create") {
    throw new CrmError("invalid_input", "Enter a task.", 400, { field: "title" });
  }
  if (input.description !== undefined) next.description = cleanText(input.description, 10000, "description");
  const due = readDue(input);
  if (due) {
    next.dueAt = due.dueAt;
    next.dueHasTime = due.dueHasTime;
    if (due.wallTime) next.wallTime = true;
    next.scheduledBy = due.dueHasTime ? (input.scheduledBy ?? "person") : null;
  }
  if (input.deadline !== undefined) next.deadline = taskDueDay(readDayOnly(input.deadline, "deadline"));
  if (input.durationMinutes !== undefined) {
    if (!isTaskDuration(input.durationMinutes)) {
      throw new CrmError("invalid_input", `Choose a duration between ${MIN_TASK_DURATION} and ${MAX_TASK_DURATION} minutes.`, 400, { field: "durationMinutes" });
    }
    next.durationMinutes = input.durationMinutes;
  }
  if (input.remindMinutes !== undefined) {
    if (input.remindMinutes !== null && !isReminderMinutes(input.remindMinutes)) {
      throw new CrmError("invalid_input", "Choose a reminder.", 400, { field: "remindMinutes" });
    }
    next.remindMinutes = input.remindMinutes;
  }
  if (input.priority !== undefined) {
    if (!(TASK_PRIORITIES as readonly string[]).includes(input.priority)) {
      throw new CrmError("invalid_input", "Unknown priority.", 400, { field: "priority" });
    }
    next.priority = input.priority;
  }
  if (input.ownerId !== undefined) next.ownerId = input.ownerId || null;
  if (input.companyId !== undefined) next.companyId = input.companyId || null;
  if (input.contactId !== undefined) next.contactId = input.contactId || null;
  if (input.opportunityId !== undefined) next.opportunityId = input.opportunityId || null;
  if (input.mailThreadKey !== undefined) next.mailThreadKey = readMailThreadKey(input.mailThreadKey);
  if (input.docIds !== undefined) next.docIds = readDocIds(input.docIds);
  if (input.completed !== undefined) next.completed = input.completed;
  if (input.status !== undefined && input.column !== undefined) {
    throw new CrmError("invalid_input", "Send status or column, not both.", 400, { field: "column" });
  }
  if (input.status !== undefined) {
    if (!(TASK_STATUSES as readonly string[]).includes(input.status)) {
      throw new CrmError("invalid_input", UNKNOWN_TASK_STATUS, 400, { field: "status" });
    }
    next.status = input.status;
  }
  if (input.column !== undefined) {
    if (typeof input.column !== "string" || !input.column.trim()) throw new CrmError("invalid_input", "Name a column.", 400, { field: "column" });
    next.column = input.column.trim();
  }
  return next;
}

function sameDue(write: PreparedTask, current: TaskRow, strict = false) {
  const before = iso(current.due_at);
  const after = write.dueAt ?? null;
  const instant = before === null || after === null ? before === after : new Date(before).getTime() === new Date(after).getTime();
  const timed = Boolean(current.due_has_time && current.due_at);
  if (strict) return instant && timed === Boolean(write.dueHasTime);
  return instant && (!timed || Boolean(write.dueHasTime));
}

function settleReminder(write: PreparedTask, current: { dueHasTime: boolean; remindMinutes?: number | null }) {
  const timed = write.dueHasTime ?? current.dueHasTime;
  if (timed) return;
  if (write.remindMinutes !== undefined && write.remindMinutes !== null) {
    throw new CrmError("invalid_input", "Pick a time for the reminder.", 400, { field: "remindMinutes" });
  }
  if (write.remindMinutes === undefined && current.remindMinutes !== null && current.remindMinutes !== undefined) write.remindMinutes = null;
}

export const REPEATS_HAVE_NO_DEADLINE = "Repeating tasks have no deadline.";

function planByDeadline(write: PreparedTask, current: { dueAt: string | null; deadline: string | null }) {
  const deadline = write.deadline === undefined ? current.deadline : write.deadline;
  const dueAt = write.dueAt === undefined ? current.dueAt : write.dueAt;
  if (!deadline || dueAt) return;
  write.dueAt = dayStartIso(deadline);
  write.dueHasTime = false;
  write.scheduledBy = null;
}

function agentMadeIt(actor: Actor, createdByAgentId: string | null | undefined) {
  return actor.type === "agent" && createdByAgentId === actor.agentId;
}

function setsSomeoneElsesTime(actor: Actor, write: PreparedTask, current: { ownerId: string | null; timed: boolean; createdByAgentId: string | null } | null) {
  if (actor.type === "agent" && (current === null || agentMadeIt(actor, current.createdByAgentId))) return false;
  const owner = write.ownerId !== undefined ? (write.ownerId ?? null) : (current?.ownerId ?? null);
  if (!owner || (actor.type === "user" && actor.userId === owner)) return false;
  if (!(write.dueHasTime ?? current?.timed ?? false)) return false;
  const ownerChanges = write.ownerId !== undefined && (write.ownerId ?? null) !== (current?.ownerId ?? null);
  return ownerChanges || write.dueAt !== undefined;
}

export const NO_TIME_FOR_REMINDER = "This task has no time. Send dueHasTime: true to set one, then a reminder.";

export const REMINDER_TIME_PASSED = "That time has passed. Move the task to a later time first, then set the reminder.";

export const CREATE_OPEN = "Create the task, then complete it.";

export const DONE_REOPEN_FIRST = "This task is done. Reopen it first.";


function withColumnNames(changes: { fields: string[]; before: Record<string, unknown>; after: Record<string, unknown> }, before: Task, after: Task) {
  if (!changes.fields.includes("columnId")) return changes;
  return { ...changes, before: { ...changes.before, columnName: before.columnName }, after: { ...changes.after, columnName: after.columnName } };
}

function assertReminderCanFire(dueAt: string | null | undefined, remindMinutes: number | null | undefined, now = Date.now()) {
  if (typeof remindMinutes !== "number" || !dueAt || new Date(dueAt).getTime() > now) return;
  throw new CrmError("invalid_input", REMINDER_TIME_PASSED, 400, { field: "remindMinutes" });
}

function taskConstraintError(error: unknown): never {
  if (isPgError(error) && error.code === "23514" && error.constraint === "tasks_reminder_needs_time") {
    throw new CrmError("invalid_input", "Pick a time for the reminder.", 400, { field: "remindMinutes" });
  }
  constraintError(error, "duplicate_task", "A matching task already exists.");
}

function sameInstant(a: string | null, b: string | null) {
  return a === null || b === null ? a === b : new Date(a).getTime() === new Date(b).getTime();
}

function sameId(a: string | null | undefined, b: string | null) {
  return (a ?? null)?.toLowerCase() === (b ?? null)?.toLowerCase();
}

export const OWNER_SETS_LENGTH = "Only the owner can change the length of a timed task.";

function resizesSomeoneElsesBlock(actor: Actor, write: PreparedTask, current: TaskRow) {
  if (write.durationMinutes === undefined || write.durationMinutes === current.duration_minutes) return false;
  if (agentMadeIt(actor, current.created_by_agent_id)) return false;
  const owner = write.ownerId !== undefined ? (write.ownerId ?? null) : current.owner_id;
  if (!owner || (actor.type === "user" && actor.userId === owner)) return false;
  return write.dueHasTime ?? Boolean(current.due_has_time && current.due_at);
}

function keepDayOnly(write: PreparedTask, current: { dueAt: string | null; dueHasTime: boolean }) {
  const timed = write.dueHasTime ?? current.dueHasTime;
  const dueAt = write.dueAt === undefined ? current.dueAt : write.dueAt;
  if (!timed || !dueAt) return;
  const day = taskDueDay(dueAt);
  if (!day) return;
  write.dueAt = dayStartIso(day);
  write.dueHasTime = false;
  write.scheduledBy = null;
  write.remindMinutes = null;
}

function actorName(actor: Actor) {
  return actor.type === "user" ? actor.fullName?.trim() || actor.email || "Someone" : actor.agentName || "An agent";
}

function actorWriterFor(actor: Actor, provenance: Provenance | undefined): Writer | null {
  if (actor.type !== "user") return null;
  return isAssistantSource(provenance?.source) ? ASSISTANT_WRITER : actorWriter(actor);
}

function silent(provenance: Provenance | undefined) {
  return provenance?.source === "clickup";
}

function taskAlerts(db: Db, actor: Actor, before: Task | null, task: Task, provenance: Provenance | undefined) {
  if (silent(provenance)) return;
  const name = actorName(actor);
  const writer = actorWriterFor(actor, provenance);
  if (task.ownerId && task.ownerId !== (before?.ownerId ?? null) && !task.completedAt) {
    const handed = Boolean(before && actor.type === "user" && before.ownerId === actor.userId && task.createdByUserId !== actor.userId);
    alertMembersAfterCommit(db, actor, [task.ownerId], {
      source: "task",
      key: `task:${task.id}:owner:${task.ownerId}:${task.updatedAt}`,
      title: alertTitle(name, writer, handed ? " handed you a task" : " assigned you a task"),
      body: task.title,
      href: taskPanelHref(task.id),
      tag: `task:${task.id}`,
      workspaceId: task.workspaceId,
    });
  }
  if (before && !before.completedAt && task.completedAt && task.createdByUserId) {
    alertMembersAfterCommit(db, actor, [task.createdByUserId], {
      source: "task",
      key: `task:${task.id}:done`,
      title: `Done by ${alertTitle(name, writer, "", ALERT_TITLE_MAX - 8)}`,
      body: task.title,
      href: `${TASKS_PATH}?view=completed&task=${task.id}`,
      tag: `task:${task.id}`,
      workspaceId: task.workspaceId,
    });
  }
}

export { canChangeTask };

export async function workspaceOwner(db: Db, workspaceId: string) {
  const result = await db.query<{ user_id: string }>(
    "select user_id from crm.workspace_members where workspace_id = $1 and role = 'owner' order by created_at, user_id limit 1",
    [workspaceId],
  );
  return result.rows[0]?.user_id ?? null;
}

async function ownerForAgent(db: Db, actor: Actor, current: TaskRow) {
  if (actor.type !== "agent" || current.owner_id || current.created_by_agent_id !== actor.agentId) return null;
  return workspaceOwner(db, actor.workspaceId);
}

async function assertAssignee(db: Db, workspaceId: string, ownerId: string | null | undefined) {
  try {
    await assertOwner(db, workspaceId, ownerId);
  } catch (error) {
    if (error instanceof CrmError && error.code === "invalid_input") {
      throw new CrmError("invalid_input", "Choose an assignee in this workspace.", 400, { field: "ownerId" });
    }
    throw error;
  }
}

async function tagInDb(db: Db, actor: UserActor, task: { id: string; title: string }, userIds: string[], provenance: Provenance | undefined) {
  const added = await db.query<{ user_id: string }>(
    `insert into crm.task_participants (task_id, user_id, added_by)
     select $1, person, $3 from unnest($2::uuid[]) as person
     on conflict (task_id, user_id) do nothing
     returning user_id`,
    [task.id, userIds, actor.userId],
  );
  const fresh = added.rows.map((row) => row.user_id);
  for (const userId of fresh) {
    await recordAudit(db, actor, "task.participant_added", "task", task.id, provenance ?? { operation: "tag_task" }, {
      after: { title: task.title },
      participant: { userId, addedBy: actor.userId },
    });
  }
  return fresh;
}

async function keepAssignerTagged(
  db: Db,
  actor: Actor,
  task: { id: string; title: string; createdByUserId: string | null },
  previousOwner: string | null,
  nextOwner: string | null,
  provenance: Provenance | undefined,
) {
  if (actor.type !== "user" || nextOwner === actor.userId || nextOwner === previousOwner) return false;
  if (nextOwner === null && canChangeTask(actor, { ownerId: null, createdByUserId: task.createdByUserId, createdByAgentId: null })) return false;
  return (await tagInDb(db, actor, task, [actor.userId], provenance)).length > 0;
}

async function readTask(db: Db, actor: Actor, id: string) {
  const result = await db.query<TaskRow>(`${TASK_SQL} where t.id = $1 and t.workspace_id = $2`, [id, actor.workspaceId]);
  return result.rows[0] ?? null;
}

async function readTaskForWrite(db: Db, actor: Actor, id: string) {
  await db.query("select 1 from crm.tasks where id = $1 for no key update", [id]);
  return readTask(db, actor, id);
}

export async function createTaskInDb(
  db: Db,
  actor: Actor,
  input: TaskWrite,
  provenance?: Provenance,
  options: { detectedLinks?: DetectedLinkIds; detection?: DetectedTaskLinks; ownThread?: boolean; series?: { id: string; occursOn: string } } = {},
) {
  const write = prepareTask(input, "create");
  if (!write.title) throw new CrmError("invalid_input", "Enter a task.", 400, { field: "title" });
  if (write.completed && !silent(provenance)) throw new CrmError("invalid_input", CREATE_OPEN, 400, { field: "completed" });
  if (write.ownerId === undefined && actor.type === "user") write.ownerId = actor.userId;
  if ((write.ownerId === undefined || write.ownerId === null) && actor.type === "agent") write.ownerId = await workspaceOwner(db, actor.workspaceId);
  if (write.deadline && options.series) throw new CrmError("invalid_input", REPEATS_HAVE_NO_DEADLINE, 400, { field: "deadline" });
  planByDeadline(write, { dueAt: null, deadline: null });
  if (setsSomeoneElsesTime(actor, write, null)) keepDayOnly(write, { dueAt: null, dueHasTime: false });
  settleReminder(write, { dueHasTime: false });
  assertReminderCanFire(write.dueAt, write.remindMinutes);
  await assertAssignee(db, actor.workspaceId, write.ownerId);
  if (!options.ownThread) await assertOwnThreadInDb(db, actor, write.mailThreadKey);
  let detectedLinks = Object.keys(options.detectedLinks ?? {});
  let detecting = false;
  if (write.companyId === undefined && write.contactId === undefined && write.opportunityId === undefined) {
    const found = detectedIds(options.detection ?? (await detectTaskRecordsInDb(db, actor.workspaceId, write.title)));
    Object.assign(write, found);
    detectedLinks.push(...Object.keys(found));
    detecting = detectedLinks.length > 0;
  }
  let links;
  try {
    links = await resolveLinks(db, actor.workspaceId, write);
  } catch (error) {
    if (!detecting || !(error instanceof CrmError)) throw error;
    write.companyId = write.contactId = write.opportunityId = undefined;
    detectedLinks = [];
    links = await resolveLinks(db, actor.workspaceId, write);
  }
  const actorRef = actorIds(actor);
  const column = write.column !== undefined ? await resolveColumnInDb(db, actor.workspaceId, write.column) : null;
  try {
    const inserted = await db.query<{ id: string }>(
      `insert into crm.tasks (
        workspace_id, title, description, due_at, completed_at, priority, owner_id,
        company_id, contact_id, opportunity_id, created_by_user_id, created_by_agent_id, remind_minutes,
        due_has_time, scheduled_by, duration_minutes, mail_thread_key, series_id, occurs_on, status, column_id,
        deadline
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22
      ) returning id`,
      [
        actor.workspaceId,
        write.title,
        write.description ?? null,
        write.dueAt ?? null,
        write.completed ? new Date().toISOString() : null,
        write.priority ?? "normal",
        write.ownerId ?? null,
        links.companyId,
        links.contactId,
        links.opportunityId,
        actorRef.userId,
        actorRef.agentId,
        write.remindMinutes ?? null,
        write.dueHasTime ?? false,
        write.scheduledBy ?? null,
        write.durationMinutes ?? DEFAULT_TASK_DURATION,
        write.mailThreadKey ?? null,
        options.series?.id ?? null,
        options.series?.occursOn ?? null,
        column?.kind ?? write.status ?? "todo",
        column?.id ?? null,
        write.deadline ?? null,
      ],
    );
    const docs = await planTaskDocsInDb(db, actor, actor.workspaceId, [], write.docIds);
    if (docs) await writeTaskDocsInDb(db, actor, { id: inserted.rows[0].id, workspaceId: actor.workspaceId }, docs);
    const saved = await readTask(db, actor, inserted.rows[0].id);
    if (!saved) throw new CrmError("internal_error", "Couldn't save. Try again.", 500);
    queueTaskBlock(db, saved.id);
    const task = mapTask(saved);
    await recordAudit(db, actor, "task.created", "task", task.id, provenance, {
      after: withoutViewerLinks(task),
      ...(detectedLinks.length > 0 ? { detectedLinks: [...new Set(detectedLinks)] } : {}),
    });
    if (!silent(provenance)) await keepAssignerTagged(db, actor, task, null, task.ownerId, provenance);
    taskAlerts(db, actor, null, task, provenance);
    return (await withViewerLinksInDb(db, actor, [task]))[0];
  } catch (error) {
    if (isPgError(error) && error.code === "23503" && error.constraint === "tasks_column_fk") throw new CrmError("conflict", COLUMN_GONE, 409, { field: "column" });
    taskConstraintError(error);
  }
}

function seriesRightsOfRow(row: TaskRow): SeriesRights | undefined {
  return row.series_id ? { id: row.series_id, ownerId: row.series_owner_id, createdByUserId: row.series_creator_id, createdByAgentId: row.series_creator_agent_id } : undefined;
}

function taskRights(row: TaskRow) {
  return { ownerId: row.owner_id, createdByUserId: row.created_by_user_id, createdByAgentId: row.created_by_agent_id, seriesId: row.series_id, completedAt: iso(row.completed_at) };
}

function cannotChange(write: PreparedTask = {}) {
  const reassigning = write.ownerId !== undefined;
  return new CrmError(
    "forbidden",
    `Only the assignee or the task's creator can ${reassigning ? "reassign" : "change"} it.`,
    403,
    reassigning ? { field: "ownerId" } : undefined,
  );
}

async function applyTask(
  db: Db,
  actor: Actor,
  current: TaskRow,
  write: PreparedTask,
  provenance: Provenance | undefined,
  options: TaskApplyOptions = {},
) {
  if (current.archived_at && !options.restoring) throw notFound("task");
  const ownTask = canChangeTask(actor, taskRights(current));
  const may = ownTask || canChangeTask(actor, taskRights(current), options.series);
  if (!may) throw cannotChange(write);
  if (
    actor.type === "agent" &&
    (write.ownerId === null || (write.ownerId === undefined && !current.owner_id)) &&
    canChangeTask(actor, { ownerId: current.owner_id, createdByUserId: current.created_by_user_id, createdByAgentId: current.created_by_agent_id })
  ) {
    write.ownerId = await workspaceOwner(db, actor.workspaceId);
  }
  await assertAssignee(db, actor.workspaceId, write.ownerId);
  if (write.deadline && current.series_id && (!current.series_stopped || current.completed_at)) {
    throw new CrmError("invalid_input", REPEATS_HAVE_NO_DEADLINE, 400, { field: "deadline" });
  }
  planByDeadline(write, { dueAt: iso(current.due_at), deadline: current.deadline });
  const restoresTime = Boolean((options.restoring && write.dueAt !== undefined && write.ownerId !== undefined) || options.seriesMove);
  const echoesDay = write.dueAt !== undefined && Boolean(write.dueHasTime) && !current.due_has_time && !options.claimSchedule && !write.wallTime && sameDue(write, current);
  if (echoesDay && write.remindMinutes !== undefined && write.remindMinutes !== null) {
    throw new CrmError("invalid_input", NO_TIME_FOR_REMINDER, 400, { field: "dueHasTime" });
  }
  if (write.dueAt !== undefined && sameDue(write, current, options.claimSchedule || write.wallTime)) {
    delete write.dueAt;
    delete write.dueHasTime;
    if (!options.claimSchedule || write.scheduledBy === (current.scheduled_by ?? null)) delete write.scheduledBy;
  }
  const timed = Boolean(current.due_has_time && current.due_at);
  if (!restoresTime && setsSomeoneElsesTime(actor, write, { ownerId: current.owner_id, timed, createdByAgentId: current.created_by_agent_id })) {
    keepDayOnly(write, { dueAt: iso(current.due_at), dueHasTime: timed });
  }
  if (!restoresTime && resizesSomeoneElsesBlock(actor, write, current)) {
    throw new CrmError("forbidden", OWNER_SETS_LENGTH, 403, { field: "durationMinutes" });
  }
  settleReminder(write, { dueHasTime: Boolean(current.due_has_time), remindMinutes: current.remind_minutes });
  if (!options.restoring && !current.series_id && typeof write.remindMinutes === "number" && (write.remindMinutes !== current.remind_minutes || write.dueAt !== undefined)) {
    assertReminderCanFire(write.dueAt === undefined ? iso(current.due_at) : write.dueAt, write.remindMinutes);
  }
  if (write.mailThreadKey !== undefined && write.mailThreadKey === current.mail_thread_key) delete write.mailThreadKey;
  if (!options.restoring) await assertOwnThreadInDb(db, actor, write.mailThreadKey);
  const links = await resolveLinks(
    db,
    actor.workspaceId,
    write,
    {
      companyId: current.company_id,
      contactId: current.contact_id,
      opportunityId: current.opportunity_id,
    },
  );
  const asked =
    write.column !== undefined
      ? await resolveColumnInDb(db, current.workspace_id, write.column)
      : write.status !== undefined
        ? await columnOfKindInDb(db, current.workspace_id, write.status)
        : null;
  if (asked && asked.id !== current.column_id && current.completed_at && write.completed !== false && write.completedAt === undefined && !options.restoring) {
    throw new CrmError("invalid_input", DONE_REOPEN_FIRST, 400, { field: write.column !== undefined ? "column" : "status" });
  }
  const settled = write.completedAt === undefined && write.completed !== undefined && Boolean(current.completed_at) === write.completed;
  const completedAt =
    write.completedAt !== undefined
      ? write.completedAt !== null && current.completed_at
        ? undefined
        : write.completedAt
      : write.completed === undefined || settled
        ? undefined
        : write.completed
          ? new Date().toISOString()
          : null;
  const reopens = Boolean(current.completed_at) && completedAt === null;
  const nextColumn = asked ?? (reopens && !options.restoring ? await columnOfKindInDb(db, current.workspace_id, "todo") : null);
  const relinks = write.companyId !== undefined || write.contactId !== undefined || write.opportunityId !== undefined;
  const retimes =
    (write.dueAt !== undefined && !sameInstant(write.dueAt ?? null, iso(current.due_at))) ||
    (write.dueHasTime !== undefined && write.dueHasTime !== Boolean(current.due_has_time)) ||
    (write.scheduledBy !== undefined && (write.scheduledBy ?? null) !== (current.scheduled_by ?? null));
  const change = assignColumns([
    [write.title !== undefined && write.title !== current.title, "title", "title", write.title ?? null],
    [write.description !== undefined && (write.description ?? null) !== current.description, "description", "description", write.description ?? null],
    [retimes && write.dueAt !== undefined, "due_at", "dueAt", write.dueAt ?? null],
    [retimes && write.dueHasTime !== undefined, "due_has_time", "dueHasTime", write.dueHasTime ?? false],
    [retimes && write.scheduledBy !== undefined, "scheduled_by", "scheduledBy", write.scheduledBy ?? null],
    [write.deadline !== undefined && write.deadline !== current.deadline, "deadline", "deadline", write.deadline ?? null],
    [write.durationMinutes !== undefined && write.durationMinutes !== current.duration_minutes, "duration_minutes", "durationMinutes", write.durationMinutes ?? DEFAULT_TASK_DURATION],
    [write.remindMinutes !== undefined && (write.remindMinutes ?? null) !== current.remind_minutes, "remind_minutes", "remindMinutes", write.remindMinutes ?? null],
    [write.priority !== undefined && write.priority !== current.priority, "priority", "priority", write.priority ?? null],
    [write.ownerId !== undefined && !sameId(write.ownerId, current.owner_id), "owner_id", "ownerId", write.ownerId ?? null],
    [relinks && !sameId(links.companyId, current.company_id), "company_id", "companyId", links.companyId],
    [write.contactId !== undefined && !sameId(links.contactId, current.contact_id), "contact_id", "contactId", links.contactId],
    [write.opportunityId !== undefined && !sameId(links.opportunityId, current.opportunity_id), "opportunity_id", "opportunityId", links.opportunityId],
    [write.mailThreadKey !== undefined, "mail_thread_key", "mailThreadKey", write.mailThreadKey ?? null],
    [completedAt !== undefined && !sameInstant(completedAt ?? null, iso(current.completed_at)), "completed_at", "completedAt", completedAt ?? null],
    [nextColumn !== null && nextColumn.id !== current.column_id, "column_id", "columnId", nextColumn?.id ?? null],
  ]);
  if (change.fields.includes("columnId")) change.fields.splice(change.fields.indexOf("columnId"), 0, "status");
  const docs = await planTaskDocsInDb(db, actor, current.workspace_id, current.doc_ids ?? [], write.docIds, {
    lenient: options.restoring,
    task: { ownerId: current.owner_id, createdByUserId: current.created_by_user_id, createdByAgentId: current.created_by_agent_id },
  });
  if (docs) {
    change.fields.push("docIds");
    if (change.sets.length === 0) change.sets.push("updated_at = now()");
  }
  const before = mapTask(current);
  if (change.sets.length === 0 && options.seriesMove && options.auditExtra) change.sets.push("updated_at = now()");
  if (change.sets.length === 0) {
    return { task: (await withViewerLinksInDb(db, actor, [before]))[0], changed: false };
  }
  if (!ownTask && (docs || change.fields.some((field) => field === "mailThreadKey" || field === "completedAt" || field === "columnId"))) throw cannotChange(write);
  if (docs) await writeTaskDocsInDb(db, actor, { id: current.id, workspaceId: current.workspace_id }, docs);
  const nextOwner = write.ownerId === undefined ? undefined : (write.ownerId ?? null);
  const reassigning = nextOwner !== undefined && nextOwner !== current.owner_id && may;
  let taggedAssigner = false;
  if (reassigning && !options.restoring && !silent(provenance)) {
    taggedAssigner = await keepAssignerTagged(db, actor, { id: current.id, title: current.title, createdByUserId: current.created_by_user_id }, current.owner_id, nextOwner, provenance);
  }
  if (current.series_id && current.completed_at && completedAt === null && may) {
    await seriesBeforeReopen(db, actor, mapTask(current), provenance);
  }
  change.values.push(current.id);
  let updated = 0;
  try {
    const result = await db.query(
      `update crm.tasks set ${change.sets.join(", ")} where id = $${change.values.length}`,
      change.values,
    );
    updated = result.rowCount ?? 0;
  } catch (error) {
    if (isPgError(error) && error.code === "42501") throw cannotChange(write);
    if (isPgError(error) && error.code === "23503" && error.constraint === "tasks_column_fk") throw new CrmError("conflict", COLUMN_GONE, 409, { field: "column" });
    taskConstraintError(error);
  }
  if (updated === 0) throw cannotChange(write);
  if (change.fields.some((field) => field !== "docIds")) queueTaskBlock(db, current.id);
  const saved = await readTask(db, actor, current.id);
  if (!saved) throw notFound("task");
  const task = mapTask(saved);
  if (reassigning && options.restoring && options.undoing && actor.type === "user" && canChangeTask(actor, task) && !silent(provenance)) {
    const untagged = await db.query(
      `delete from crm.task_participants p
       using crm.audit_events e
       where e.id = $3 and e.entity_id = p.task_id and coalesce((e.changes ->> 'taggedAssigner')::boolean, false)
         and p.task_id = $1 and p.user_id = $2 and p.added_by = $2 and p.created_at = e.created_at
       returning p.user_id`,
      [current.id, actor.userId, options.undoing],
    );
    if ((untagged.rowCount ?? 0) > 0) {
      await recordAudit(db, actor, "task.participant_removed", "task", current.id, provenance, {
        after: { title: task.title },
        participant: { userId: actor.userId, removedBy: actor.userId },
      });
    }
  }
  const event =
    before.completedAt !== task.completedAt
      ? task.completedAt
        ? "task.completed"
        : "task.reopened"
      : "task.updated";
  await recordAudit(
    db,
    actor,
    event,
    "task",
    task.id,
    provenance,
    {
      ...withColumnNames(
        changedFields(
          before as unknown as Record<string, unknown>,
          task as unknown as Record<string, unknown>,
          change.fields,
        ),
        before,
        task,
      ),
      ...(taggedAssigner ? { taggedAssigner: true } : {}),
      ...options.auditExtra,
      ...((options.beforeAudit ? await options.beforeAudit(task, change.fields) : null) ?? {}),
    },
  );
  if (!options.seriesMove) taskAlerts(db, actor, before, task, provenance);
  const settledTask = task.seriesId ? ((await seriesAfterTaskChange(db, actor, before, task, provenance)) ?? task) : task;
  return { task: (await withViewerLinksInDb(db, actor, [settledTask]))[0], changed: true };
}

export type TaskApplyOptions = {
  restoring?: boolean;
  undoing?: string | null;
  claimSchedule?: boolean;
  seriesMove?: boolean;
  auditExtra?: Record<string, unknown>;
  series?: SeriesRights;
  beforeAudit?: (task: Task, fields: string[]) => Promise<Record<string, unknown> | null>;
};

export async function updateTaskInDb(
  db: Db,
  actor: Actor,
  id: string,
  input: TaskWrite,
  provenance?: Provenance,
  options: Pick<TaskApplyOptions, "auditExtra" | "restoring" | "series" | "beforeAudit" | "seriesMove"> = {},
) {
  const current = await readTaskForWrite(db, actor, id);
  if (!current) throw notFound("task");
  return applyTask(db, actor, current, preparedUpdate(current, input), provenance, options);
}

function preparedUpdate(current: TaskRow, input: TaskWrite) {
  const write = prepareTask(input, "patch");
  if (input.scheduledBy === undefined && write.scheduledBy === "person" && keepsPlannersTime(current, write.dueAt)) write.scheduledBy = "planner";
  return write;
}

export function keepsPlannersTime(current: Pick<TaskRow, "due_at" | "due_has_time" | "scheduled_by">, dueAt: string | null | undefined) {
  const before = iso(current.due_at);
  if (!dueAt || !before || !current.due_has_time || current.scheduled_by !== "planner") return false;
  return taskDueDay(before) !== taskDueDay(dueAt) && wallMinutes(before) === wallMinutes(dueAt);
}

export type TaskPlacement = { at: string; durationMinutes: number; dateOnly?: undefined } | { dateOnly: true };

export const TASK_PLACE_FAILED = "Couldn't move the task. Try again.";

function placementWrite(current: TaskRow, actor: UserActor, placement: TaskPlacement): TaskWrite {
  if (placement.dateOnly === true) {
    const day = taskDueDay(iso(current.due_at));
    if (!day) throw new CrmError("invalid_input", "This task has no day to keep. Give it a date first.", 400, { field: "dueDate" });
    return current.due_has_time ? { dueDate: day } : {};
  }
  if (typeof placement.at !== "string" || !/T\d{2}:\d{2}/.test(placement.at) || Number.isNaN(Date.parse(placement.at))) {
    throw new CrmError("invalid_input", TASK_PLACE_FAILED, 400, { field: "dueAt" });
  }
  if (!isTaskDuration(placement.durationMinutes)) {
    throw new CrmError("invalid_input", `Choose a duration between ${MIN_TASK_DURATION} and ${MAX_TASK_DURATION} minutes.`, 400, { field: "durationMinutes" });
  }
  const write: TaskWrite = {};
  const before = iso(current.due_at);
  const sameTime = Boolean(current.due_has_time && before && new Date(before).getTime() === Date.parse(placement.at));
  if (!sameTime || current.scheduled_by !== "person") {
    write.dueAt = placement.at;
    write.scheduledBy = keepsPlannersTime(current, placement.at) ? "planner" : "person";
  }
  if (placement.durationMinutes !== current.duration_minutes) write.durationMinutes = placement.durationMinutes;
  if (!current.owner_id) write.ownerId = actor.userId;
  return write;
}

export async function placeTask(
  actor: UserActor,
  id: string,
  placement: TaskPlacement,
  options: MutationOptions = {},
): Promise<{ task: Task; changed: boolean }> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id) || !placement || typeof placement !== "object") throw notFound("task");
  const provenance = options.provenance ?? { operation: "drag_task", source: "web" };
  return withActor(actor, async (db) => {
    const current = await readTaskForWrite(db, actor, id);
    if (!current || current.archived_at || current.workspace_id !== actor.workspaceId) throw notFound("task");
    if (!canChangeTask(actor, { ownerId: current.owner_id, createdByUserId: current.created_by_user_id, createdByAgentId: current.created_by_agent_id })) throw cannotChange();
    if (current.completed_at) throw new CrmError("invalid_input", "This task is done. Reopen it to move it.", 400);
    const input = placementWrite(current, actor, placement);
    if (Object.keys(input).length === 0) return { task: (await withViewerLinksInDb(db, actor, [mapTask(current)]))[0], changed: false };
    return applyTask(db, actor, current, prepareTask(input, "patch"), provenance, { claimSchedule: placement.dateOnly !== true });
  });
}

export async function scheduleTaskInDb(
  db: Db,
  actor: UserActor,
  id: string,
  slot: { at: string; durationMinutes: number | null; byHand?: boolean },
  provenance: Provenance,
  refuse: (task: Task) => string | null,
): Promise<{ task: Task; changed: boolean }> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id)) throw notFound("task");
  const current = await readTaskForWrite(db, actor, id);
  if (!current || current.archived_at || current.workspace_id !== actor.workspaceId) throw notFound("task");
  if (!canChangeTask(actor, { ownerId: current.owner_id, createdByUserId: current.created_by_user_id, createdByAgentId: current.created_by_agent_id })) throw cannotChange();
  const refusal = refuse(mapTask(current));
  if (refusal) throw new CrmError("invalid_input", refusal, 400, { field: "schedule" });
  const placedByPerson = Boolean(current.due_has_time && current.due_at && current.scheduled_by === "person");
  const write: TaskWrite = { dueAt: slot.at, scheduledBy: slot.byHand || placedByPerson ? "person" : "planner" };
  if (slot.durationMinutes && slot.durationMinutes !== current.duration_minutes) write.durationMinutes = slot.durationMinutes;
  return applyTask(db, actor, current, prepareTask(write, "patch"), provenance, { claimSchedule: true });
}

export const AGENT_VIEW_KEPT_DAYS = 14;

const ENDED_RUN_STATES = "('failed', 'offline', 'stopped')";

function agentViewSince() {
  return new Date(Date.now() - AGENT_VIEW_KEPT_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

function finishedRunSql(userId: string, values: unknown[], since: string, alias: string) {
  values.push(userId);
  const me = `$${values.length}`;
  return `coalesce(${alias}.owner_id, ${alias}.created_by_user_id) = ${me} and exists (
    select 1 from crm.task_run_history finished
    where finished.task_id = ${alias}.id and finished.user_id = ${me} and finished.workspace_id = ${alias}.workspace_id
      and finished.outcome = 'done' and finished.ended_at >= ${since}
  )`;
}

export function agentViewSql(actor: Actor, values: unknown[], alias = "t") {
  values.push(agentViewSince());
  const since = `$${values.length}`;
  const live = `exists (
    select 1 from crm.task_agent_runs run
    where run.task_id = ${alias}.id and (run.state not in ${ENDED_RUN_STATES} or run.changed_at >= ${since})
  )`;
  const finished = actor.type === "user" ? finishedRunSql(actor.userId, values, since, alias) : null;
  return `${alias}.completed_at is null and (${live}${finished ? ` or (${finished})` : ""})`;
}

const AGENT_VIEW_ORDER = `case ar.state when 'needs_you' then 0 when 'looks_done' then 1 when 'failed' then 2 when 'offline' then 2 when 'working' then 3 when 'queued' then 4 else 5 end`;

function agentViewOrder(actor: Actor, values: unknown[]) {
  if (actor.type !== "user") return `${AGENT_VIEW_ORDER}, ar.changed_at desc`;
  values.push(actor.userId);
  return `${AGENT_VIEW_ORDER}, coalesce(ar.changed_at, (
    select max(finished.ended_at) from crm.task_run_history finished
    where finished.task_id = t.id and finished.user_id = $${values.length} and finished.outcome = 'done'
  )) desc nulls last`;
}

async function withFinishedRunsInDb(db: Db, actor: Actor, tasks: Task[]) {
  if (actor.type !== "user") return tasks;
  const ids = tasks.filter((task) => !task.withAgent && (task.ownerId ?? task.createdByUserId) === actor.userId).map((task) => task.id);
  if (ids.length === 0) return tasks;
  const found = await db.query<{ task_id: string; ended_at: Date; name: string | null }>(
    `select h.task_id, max(h.ended_at) as ended_at, max(coalesce(nullif(btrim(p.full_name), ''), p.email)) as name
     from crm.task_run_history h
     left join crm.profiles p on p.id = h.user_id
     where h.task_id = any($1::uuid[]) and h.user_id = $2 and h.workspace_id = $3 and h.outcome = 'done' and h.ended_at >= $4
     group by h.task_id`,
    [ids, actor.userId, actor.workspaceId, agentViewSince()],
  );
  const finished = new Map(found.rows.map((row) => [row.task_id, row]));
  return tasks.map((task) => {
    const run = finished.get(task.id);
    return run ? { ...task, withAgent: { state: "done" as const, since: iso(run.ended_at), forUserId: actor.userId, forName: run.name } } : task;
  });
}

export function mineFilter(actor: Actor, values: unknown[], alias = "t") {
  if (actor.type !== "user") return null;
  values.push(actor.userId);
  return `(${alias}.owner_id = $${values.length} or (${alias}.owner_id is null and ${directTaskSql(alias)}))`;
}

export function taggedFilter(actor: Actor, values: unknown[], alias = "t") {
  if (actor.type !== "user") return "false";
  values.push(actor.userId);
  const ref = `$${values.length}`;
  return `(${alias}.owner_id is distinct from ${ref} and exists (
    select 1 from crm.task_participants tagged where tagged.task_id = ${alias}.id and tagged.user_id = ${ref}
  ))`;
}

export async function countOpenTasks(actor: Actor, options: { mine?: boolean } = {}) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId];
    const mine = options.mine ? mineFilter(actor, values) : null;
    const result = await db.query<{ total: number }>(
      `select count(*)::int as total
       from crm.tasks t
       where t.workspace_id = $1 and t.archived_at is null and t.completed_at is null and ${directTaskSql("t")}${mine ? ` and ${mine}` : ""}`,
      values,
    );
    return result.rows[0]?.total ?? 0;
  });
}

export async function listTasks(actor: Actor, query: TaskListQuery = {}, options: { maxLimit?: number } = {}) {
  assertScope(actor.scopes, "crm:read");
  const page = pageWindow(query.limit, query.offset, options.maxLimit);
  const view: TaskView | undefined = query.view;
  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId];
    const where = ["t.workspace_id = $1"];
    if (!query.includeArchived) where.push("t.archived_at is null");
    if (query.companyId) {
      values.push(query.companyId);
      where.push(`t.company_id = $${values.length}`);
    }
    if (query.contactId) {
      values.push(query.contactId);
      where.push(`t.contact_id = $${values.length}`);
    }
    if (query.tagged) where.push(taggedFilter(actor, values));
    else {
      where.push(directTaskSql("t"));
      const mine = query.mine ? mineFilter(actor, values) : null;
      if (mine) where.push(mine);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`t.status = $${values.length} and t.completed_at is null`);
    }
    if (query.column) {
      const column = await resolveColumnInDb(db, actor.workspaceId, query.column);
      values.push(column.id);
      where.push(`t.completed_at is null and t.column_id = $${values.length}`);
    }
    if (query.ownerId === "unassigned") where.push("t.owner_id is null");
    else if (query.ownerId) {
      values.push(query.ownerId);
      where.push(`t.owner_id = $${values.length}`);
    }
    const window = dayWindow();
    if (view === "overdue") {
      where.push("t.completed_at is null");
      values.push(window.start.toISOString());
      where.push(`t.due_at < $${values.length}`);
    } else if (view === "today") {
      where.push("t.completed_at is null");
      values.push(window.start.toISOString(), window.end.toISOString());
      where.push(`(t.due_at is null or (t.due_at >= $${values.length - 1} and t.due_at < $${values.length}))`);
    } else if (view === "upcoming") {
      where.push("t.completed_at is null");
      values.push(window.end.toISOString());
      where.push(`t.due_at >= $${values.length} and t.parked_at is null`);
    } else if (view === "waiting") {
      where.push("t.completed_at is null and t.status = 'waiting'");
    } else if (view === "completed") {
      values.push(new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString());
      where.push(`t.completed_at is not null and t.completed_at >= $${values.length}`);
    } else if (view === "agent") {
      where.push(agentViewSql(actor, values));
    } else if (view !== "none") {
      where.push("t.completed_at is null");
    }
    const text = query.query?.trim();
    if (text) {
      values.push(likePattern(text.slice(0, 200)));
      const ref = `$${values.length}`;
      where.push(`(
        t.title ilike ${ref} escape '\\'
        or coalesce(t.description, '') ilike ${ref} escape '\\'
        or coalesce(co.name, '') ilike ${ref} escape '\\'
      )`);
    }
    const whereSql = where.join(" and ");
    const count = await db.query<{ total: number }>(
      `select count(*)::int as total
       from crm.tasks t
       left join crm.companies co on co.id = t.company_id
       where ${whereSql}`,
      values,
    );
    const order =
      view === "completed"
        ? "t.completed_at desc"
        : view === "agent"
          ? agentViewOrder(actor, values)
          : `t.due_at asc nulls last,
           case t.priority when 'high' then 0 when 'normal' then 1 else 2 end,
           t.created_at asc`;
    const listed = [...values, page.limit, page.offset];
    const rows = await db.query<TaskRow>(
      `${TASK_SQL}
       where ${whereSql}
       order by ${order}, t.id asc
       limit $${listed.length - 1} offset $${listed.length}`,
      listed,
    );
    const mapped = rows.rows.map(mapTask);
    return {
      data: await withViewerLinksInDb(db, actor, view === "agent" ? await withFinishedRunsInDb(db, actor, mapped) : mapped),
      total: count.rows[0]?.total ?? 0,
      limit: page.limit,
      offset: page.offset,
    };
  });
}

export async function searchTasks(actor: Actor, query: string, limit = 5): Promise<Task[]> {
  assertScope(actor.scopes, "crm:read");
  const words = query.trim().slice(0, 200).split(/\s+/).filter(Boolean).slice(0, 12);
  if (words.length === 0) return [];
  return withActor(actor, async (db) => {
    const patterns = words.map(likePattern);
    const contact = "concat_ws(' ', ct.first_name, ct.last_name)";
    const found = await db.query<TaskRow>(
      `${TASK_SQL}
       where t.workspace_id = $1 and t.archived_at is null
         and not exists (
           select 1 from unnest($2::text[]) as word
           where not (t.title ilike word escape '\\' or coalesce(co.name, '') ilike word escape '\\' or ${contact} ilike word escape '\\')
         )
       order by
         t.completed_at is not null,
         t.title ilike all($2::text[]) desc,
         t.completed_at desc nulls last,
         t.due_at asc nulls last,
         t.created_at desc,
         t.id
       limit $3`,
      [actor.workspaceId, patterns, limit],
    );
    return withViewerLinksInDb(db, actor, found.rows.map(mapTask));
  });
}

export async function getTask(actor: Actor, id: string, options: { direct?: boolean } = {}) {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) throw notFound("task");
  return withActor(actor, async (db) => {
    const row = options.direct
      ? (await db.query<TaskRow>(`${TASK_SQL} where t.id = $1 and t.workspace_id = $2 and ${directTaskSql("t")}`, [id, actor.workspaceId])).rows[0]
      : await readTask(db, actor, id);
    if (!row) throw notFound("task");
    return (await withViewerLinksInDb(db, actor, [mapTask(row)]))[0];
  });
}

export async function createTask(
  actor: Actor,
  input: TaskWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ task: Task }>> {
  assertScope(actor.scopes, "tasks:write");
  const provenance = options.provenance ?? { operation: "create_task" };
  const hash = requestHash("create_task", { input, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 201, async () => ({
      task: await createTaskInDb(db, actor, input, provenance),
    })),
  );
}

export async function updateTask(
  actor: Actor,
  id: string,
  input: TaskWrite,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ task: Task }>> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id)) throw notFound("task");
  const provenance = options.provenance ?? { operation: "update_task" };
  const hash = requestHash("update_task", { id, input, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      const current = await readTaskForWrite(db, actor, id);
      if (!current) throw notFound("task");
      const updated = await applyTask(db, actor, current, preparedUpdate(current, input), provenance);
      return { task: updated.task };
    }),
  );
}

export async function completeTask(
  actor: Actor,
  id: string,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ task: Task }>> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id)) throw notFound("task");
  const input: TaskWrite = { completed: true };
  const provenance = options.provenance ?? { operation: "complete_task" };
  const hash = requestHash("update_task", { id, input, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      const current = await readTaskForWrite(db, actor, id);
      if (!current || current.archived_at) throw notFound("task");
      if (current.completed_at && canChangeTask(actor, { ownerId: current.owner_id, createdByUserId: current.created_by_user_id, createdByAgentId: current.created_by_agent_id })) {
        return { task: (await withViewerLinksInDb(db, actor, [mapTask(current)]))[0] };
      }
      const updated = await applyTask(db, actor, current, prepareTask(input, "patch"), provenance);
      return { task: updated.task };
    }),
  );
}

export async function reopenTask(
  actor: Actor,
  id: string,
  options: MutationOptions = {},
): Promise<MutationOutcome<{ task: Task }>> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id)) throw notFound("task");
  const provenance = options.provenance ?? { operation: "reopen_task" };
  const hash = requestHash("reopen_task", { id, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      const current = await readTaskForWrite(db, actor, id);
      if (!current) throw notFound("task");
      if (!canChangeTask(actor, { ownerId: current.owner_id, createdByUserId: current.created_by_user_id, createdByAgentId: current.created_by_agent_id })) throw cannotChange();
      if (!current.completed_at || current.archived_at) return { task: (await withViewerLinksInDb(db, actor, [mapTask(current)]))[0] };
      const updated = await applyTask(db, actor, current, prepareTask({ completed: false }, "patch"), provenance);
      return { task: updated.task };
    }),
  );
}

export async function archiveTask(
  actor: Actor,
  id: string,
  options: MutationOptions & { expect?: string } = {},
): Promise<MutationOutcome<{ task: Task; skipped?: string }>> {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(id)) throw notFound("task");
  const provenance = options.provenance ?? { operation: "archive_task" };
  const hash = requestHash("archive_task", { id, provenance, expect: options.expect });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, () => archiveTaskInDb(db, actor, id, provenance, { expect: options.expect })),
  );
}

export async function archiveTaskInDb(
  db: Db,
  actor: Actor,
  id: string,
  provenance: Provenance,
  options: { goneFromClickUp?: boolean; keepSeries?: boolean; noSkip?: boolean; series?: SeriesRights; expect?: string } = {},
): Promise<{ task: Task; skipped?: string }> {
  const current = await readTaskForWrite(db, actor, id);
  if (!current) throw notFound("task");
  if (current.archived_at) return { task: (await withViewerLinksInDb(db, actor, [mapTask(current)]))[0] };
  const skips = Boolean(current.series_id && !options.keepSeries && !options.noSkip && !current.completed_at);
  const own = canChangeTask(actor, taskRights(current), options.series);
  const viaSeries = !own && skips && current.series_current_task_id === current.id && canChangeTask(actor, taskRights(current), seriesRightsOfRow(current));
  if (!own && !viaSeries) throw cannotChange();
  if (skips) {
    if (options.expect !== undefined && current.occurs_on !== options.expect) throw new CrmError("conflict", SKIP_MOVED_ON, 409, { field: "occursOn" });
    const skipped = await archiveAsSkipInDb(db, actor, mapTask(current), provenance);
    if (skipped) return { task: skipped, skipped: current.occurs_on ?? undefined };
  }
  if (viaSeries) throw cannotChange();
  const keeper = await ownerForAgent(db, actor, current);
  const archived = await db.query(
    `update crm.tasks set archived_at = now(), owner_id = coalesce(owner_id, $3::uuid),
       clickup_sync = case when $2::boolean then clickup_sync || '{"goneFromClickUp": true}'::jsonb else clickup_sync end
     where id = $1 and archived_at is null`,
    [id, Boolean(options.goneFromClickUp), keeper],
  );
  if ((archived.rowCount ?? 0) === 0) throw cannotChange();
  queueTaskBlock(db, id);
  const saved = await readTask(db, actor, id);
  if (!saved) throw notFound("task");
  const task = mapTask(saved);
  await recordAudit(db, actor, "task.archived", "task", task.id, provenance, {
    before: { archivedAt: null, ...(keeper ? { ownerId: null } : {}) },
    after: { archivedAt: task.archivedAt, ...(keeper ? { ownerId: task.ownerId } : {}) },
  });
  if (task.seriesId && !options.keepSeries) await seriesAfterArchive(db, actor, task);
  return { task: (await withViewerLinksInDb(db, actor, [task]))[0] };
}

export async function unarchiveTaskInDb(db: Db, actor: Actor, id: string, provenance: Provenance, options: { series?: SeriesRights } = {}) {
  const current = await readTaskForWrite(db, actor, id);
  if (!current) throw notFound("task");
  if (!current.archived_at) return { task: (await withViewerLinksInDb(db, actor, [mapTask(current)]))[0] };
  if (!canChangeTask(actor, taskRights(current), options.series)) throw cannotChange();
  if (current.series_id) await seriesBeforeUnarchive(db, mapTask(current));
  const keeper = await ownerForAgent(db, actor, current);
  const restored = await db.query(
    `update crm.tasks set archived_at = null, owner_id = coalesce(owner_id, $2::uuid),
       clickup_task_id = case when clickup_sync ? 'goneFromClickUp' then null else clickup_task_id end,
       clickup_list_id = case when clickup_sync ? 'goneFromClickUp' then null else clickup_list_id end,
       clickup_url = case when clickup_sync ? 'goneFromClickUp' then null else clickup_url end,
       clickup_error = case when clickup_sync ? 'goneFromClickUp' then null else clickup_error end,
       clickup_sync = case when clickup_sync ? 'goneFromClickUp' then '{}'::jsonb else clickup_sync - 'deleteRemote' end
     where id = $1 and archived_at is not null`,
    [id, keeper],
  );
  if ((restored.rowCount ?? 0) === 0) throw cannotChange();
  queueTaskBlock(db, id);
  const saved = await readTask(db, actor, id);
  if (!saved) throw notFound("task");
  const task = mapTask(saved);
  const unlinked = current.clickup_task_id !== null && saved.clickup_task_id === null;
  await recordAudit(db, actor, "task.updated", "task", task.id, provenance, {
    fields: keeper ? ["archivedAt", "ownerId"] : ["archivedAt"],
    before: { archivedAt: iso(current.archived_at), ...(keeper ? { ownerId: null } : {}) },
    after: { archivedAt: null, ...(keeper ? { ownerId: task.ownerId } : {}) },
    ...(unlinked ? { clickupUnlinked: { clickupTaskId: current.clickup_task_id, clickupListId: current.clickup_list_id, clickupUrl: current.clickup_url } } : {}),
  });
  if (task.seriesId) await seriesAfterUnarchive(db, actor, task, iso(current.archived_at));
  const fresh = task.seriesId ? ((await readTask(db, actor, id)) ?? saved) : saved;
  return { task: (await withViewerLinksInDb(db, actor, [mapTask(fresh)]))[0] };
}

export async function readTaskInDb(db: Db, actor: Actor, id: string) {
  const row = await readTask(db, actor, id);
  return row ? mapTask(row) : null;
}

export async function restoreTaskInDb(
  db: Db,
  actor: Actor,
  id: string,
  input: TaskWrite,
  completedAt: string | null | undefined,
  provenance: Provenance,
  undoing: string | null = null,
  series?: SeriesRights,
) {
  const current = await readTaskForWrite(db, actor, id);
  if (!current) throw notFound("task");
  const write = prepareTask(input, "patch");
  if (completedAt !== undefined) write.completedAt = completedAt;
  return applyTask(db, actor, current, write, provenance, { restoring: true, undoing, series });
}

export type DueReminder = {
  id: string;
  title: string;
  dueAt: string;
  remindMinutes: number;
  companyName: string | null;
  contactName: string | null;
  pushed: boolean;
};

export async function listDueReminders(actor: Actor, now = new Date()): Promise<DueReminder[]> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId, now.toISOString(), new Date(now.getTime() + REMINDER_LOOKAHEAD_MS).toISOString()];
    const mine = mineFilter(actor, values);
    const result = await db.query<TaskRow>(
      `${TASK_SQL}
       where t.workspace_id = $1${mine ? ` and ${mine}` : ""}
         and t.remind_minutes is not null
         and t.due_has_time
         and t.due_at is not null
         and t.completed_at is null
         and t.archived_at is null
         and t.due_at > $2::timestamptz
         and t.due_at - make_interval(mins => t.remind_minutes) <= $3::timestamptz
       order by t.due_at
       limit 50`,
      values,
    );
    return result.rows.map((row) => {
      const task = mapTask(row);
      return {
        id: task.id,
        title: task.title,
        dueAt: task.dueAt ?? now.toISOString(),
        remindMinutes: task.remindMinutes ?? 0,
        companyName: task.companyName,
        contactName: task.contactName,
        pushed: actor.type === "user" && (task.ownerId ?? task.createdByUserId) === actor.userId,
      };
    });
  });
}

export async function listPlannerTasks(actor: UserActor, now = Date.now(), options: { links?: boolean } = {}): Promise<Task[]> {
  return withActor(actor, async (db) => {
    const tasks = await listPlannerTasksInDb(db, actor, now);
    return options.links ? withViewerLinksInDb(db, actor, tasks) : tasks;
  });
}

export async function listPlannerTasksInDb(db: Db, actor: UserActor, now = Date.now()): Promise<Task[]> {
  assertScope(actor.scopes, "crm:read");
  {
    const values: unknown[] = [actor.workspaceId, dayWindow(new Date(now)).start.toISOString(), actor.userId];
    const mine = mineFilter(actor, values)!;
    const result = await db.query<TaskRow>(
      `${TASK_SQL}
       where t.workspace_id = $1
         and t.archived_at is null
         and (
           (t.completed_at is null and ${mine})
           or (t.completed_at >= $2::timestamptz and t.owner_id = $3 and t.due_has_time and t.due_at is not null)
         )
       order by t.due_at asc nulls last, t.created_at asc, t.id asc`,
      values,
    );
    return result.rows.map(mapTask);
  }
}

export async function listDayTasks(actor: UserActor, day: string, options: { left?: boolean } = {}): Promise<{ tasks: Task[]; left: Task[] }> {
  assertScope(actor.scopes, "crm:read");
  const start = dayStartIso(day);
  const end = dayStartIso(shiftDay(day, 1));
  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId, start, end];
    const mine = mineFilter(actor, values)!;
    const result = await db.query<TaskRow>(
      `${TASK_SQL}
       where t.workspace_id = $1
         and t.archived_at is null
         and ${mine}
         and (
           (t.due_at >= $2::timestamptz and t.due_at < $3::timestamptz)
           or (t.completed_at >= $2::timestamptz and t.completed_at < $3::timestamptz)
           ${options.left ? "or (t.completed_at is null and t.due_at < $2::timestamptz)" : ""}
         )
       order by t.due_at asc nulls last, t.created_at asc, t.id asc`,
      values,
    );
    const tasks = result.rows.map(mapTask);
    const old = (task: Task) => !task.completedAt && task.dueAt !== null && new Date(task.dueAt) < new Date(start);
    return { tasks: tasks.filter((task) => !old(task)), left: tasks.filter(old) };
  });
}

export async function listTaskParticipants(actor: UserActor, taskIds: string[]): Promise<Record<string, string[]>> {
  assertScope(actor.scopes, "crm:read");
  const ids = [...new Set(taskIds.filter(isUuid))];
  if (ids.length === 0) return {};
  return withActor(actor, async (db) => {
    const result = await db.query<{ task_id: string; user_id: string }>(
      `select p.task_id, p.user_id from crm.task_participants p
       join crm.tasks t on t.id = p.task_id
       where p.task_id = any($1::uuid[]) and p.user_id is distinct from t.owner_id
       order by p.created_at, p.user_id`,
      [ids],
    );
    const byTask: Record<string, string[]> = {};
    for (const row of result.rows) (byTask[row.task_id] ??= []).push(row.user_id);
    return byTask;
  });
}

async function actorInTaskWorkspace(db: Db, actor: UserActor, workspaceId: string): Promise<UserActor> {
  if (workspaceId === actor.workspaceId) return actor;
  const found = await db.query<{ role: UserActor["role"]; name: string }>(
    `select m.role, w.name from crm.workspace_members m
     join crm.workspaces w on w.id = m.workspace_id
     where m.workspace_id = $1 and m.user_id = $2`,
    [workspaceId, actor.userId],
  );
  const row = found.rows[0];
  if (!row) throw notFound("task");
  const scopes = scopesForRole(row.role).filter((scope) => hasScope(actor.scopes, scope));
  const home: UserActor = { ...actor, workspaceId, workspaceName: row.name, role: row.role, scopes };
  assertScope(home.scopes, "tasks:write");
  return home;
}

export async function addTaskParticipantsInDb(db: Db, caller: UserActor, taskId: string, userIds: string[], provenance?: Provenance, options: { alert?: boolean } = {}) {
  const task = (await db.query<TaskRow>(`${TASK_SQL} where t.id = $1`, [taskId])).rows[0];
  if (!task) throw notFound("task");
  const actor = await actorInTaskWorkspace(db, caller, task.workspace_id);
  const wanted = [...new Set(userIds.filter(isUuid).map((id) => id.toLowerCase()))].filter((id) => id !== task.owner_id);
  if (wanted.length === 0) return [];
  const members = await db.query<{ user_id: string }>(
    "select user_id from crm.workspace_members where workspace_id = $1 and user_id = any($2::uuid[])",
    [task.workspace_id, wanted],
  );
  if (members.rows.length !== wanted.length) {
    throw new CrmError("invalid_input", "Choose people in this workspace.", 400, { field: "userIds" });
  }
  const fresh = await tagInDb(db, actor, { id: task.id, title: task.title }, wanted, provenance);
  if (fresh.length > 0 && options.alert !== false) {
    alertMembersAfterCommit(db, actor, fresh, {
      source: "task",
      key: `task:${taskId}:tagged:${Date.now()}`,
      title: alertTitle(actorName(actor), actorWriterFor(actor, provenance), " tagged you in a task"),
      body: task.title,
      href: taskPanelHref(taskId, { tagged: true }),
      tag: `task:${taskId}`,
      workspaceId: task.workspace_id,
    });
  }
  return fresh;
}

export async function addTaskParticipants(actor: UserActor, taskId: string, userIds: string[]) {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(taskId)) throw notFound("task");
  return withActor(actor, async (db) => {
    if (!(await readTask(db, actor, taskId))) throw notFound("task");
    return addTaskParticipantsInDb(db, actor, taskId, userIds);
  });
}

export async function removeTaskParticipant(actor: UserActor, taskId: string, userId: string, provenance?: Provenance) {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(taskId)) throw notFound("task");
  if (!isUuid(userId)) return false;
  return withActor(actor, async (db) => {
    const task = await readTask(db, actor, taskId);
    if (!task) throw notFound("task");
    if (task.owner_id === userId) return false;
    const listed = await db.query("select 1 from crm.task_participants where task_id = $1 and user_id = $2", [taskId, userId]);
    if ((listed.rowCount ?? 0) === 0) return false;
    const removed = await db.query("delete from crm.task_participants where task_id = $1 and user_id = $2", [taskId, userId]);
    if ((removed.rowCount ?? 0) === 0) throw new CrmError("forbidden", "You can't remove them from this task.", 403);
    await recordAudit(db, actor, "task.participant_removed", "task", taskId, provenance ?? { operation: "untag_task" }, {
      after: { title: task.title },
      participant: { userId, removedBy: actor.userId },
    });
    return true;
  });
}
