import type { Db } from "@/lib/db/pool";
import { bookingUrl } from "@/lib/assistant/links";
import { getBookingPage } from "@/lib/booking/pages";
import { createActivityInDb } from "@/lib/crm/activities";
import { headline } from "@/lib/crm/activity-pad";
import { withActor } from "@/lib/crm/context";
import { CrmError, isPgError, notFound, tooLong } from "@/lib/crm/errors";
import { currentLinksInDb } from "@/lib/crm/links";
import { iso, isUuid } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import type { TaskPreparation } from "@/lib/crm/task-preparation";
import { currentBasisInDb, readPreparationInDb } from "@/lib/crm/task-preparation-store";
import { canChangeTask, createTaskInDb, readTaskInDb, updateTaskInDb } from "@/lib/crm/tasks";
import { undoAuditEvent } from "@/lib/crm/undo";
import { followSeriesLinksOnSave } from "@/lib/crm/task-series";
import type { ActivityType, Provenance, Task, UserActor } from "@/lib/crm/types";
import type { LookupState } from "@/lib/enrichment/contacts";

export type TaskPerson = { id: string; name: string; jobTitle: string | null; phone: string | null; email: string | null };

export type TaskContext = {
  opportunity: { id: string; name: string; stage: string | null; status: string; value: string | null; currency: string } | null;
  lastActivity: { type: ActivityType; title: string | null; occurredAt: string } | null;
  lastEmail: { subject: string | null; at: string } | null;
  thread: { key: string; subject: string | null; at: string | null } | null;
  bookingUrl: string | null;
  people: TaskPerson[];
  lookups: TaskLookups;
  preparation: TaskPreparation | null;
};

export type TaskLookups = Partial<Record<"phone" | "email", LookupState>>;

export type OutcomeKind = "call" | "email" | "meeting";

export type TaskOutcome = {
  outcomeId: string;
  note: string;
  kind: OutcomeKind | null;
  next: { title: string; dueAt: string | null } | null;
  activityId?: string | null;
};

export type LinkChange = { companyId?: string | null; contactId?: string | null; opportunityId?: string | null; mailThreadKey?: null };

const OUTCOME_KINDS: OutcomeKind[] = ["call", "email", "meeting"];
const PEOPLE_SHOWN = 8;
const LINKED_NOTE_LIMIT = 4000;
const EMAIL_WINDOW_MONTHS = 12;
const EMAIL_SCAN_LIMIT = 2000;
const EMAIL_DEADLINE_MS = 800;

function cannotChange() {
  return new CrmError("forbidden", "Only the assignee or the task's creator can change it.", 403);
}

const LINK_FIELDS = ["companyId", "contactId", "opportunityId", "mailThreadKey"];

export function linkedThread(task: Pick<Task, "mailThreadKey">) {
  const value = task.mailThreadKey;
  if (!value) return null;
  const split = value.indexOf("|");
  const sourceId = value.slice(0, split);
  const key = value.slice(split + 1);
  return split > 0 && isUuid(sourceId) && key && key.length <= 450 ? { value, sourceId, key } : null;
}

async function opportunityFor(db: Db, workspaceId: string, task: Task) {
  type Row = { id: string; name: string; stage: string | null; status: string; value: string | null; currency: string };
  const columns = "o.id, o.name, s.name as stage, o.status, o.value::text as value, o.currency";
  if (task.opportunityId) {
    const linked = await db.query<Row>(
      `select ${columns} from crm.opportunities o left join crm.pipeline_stages s on s.id = o.stage_id where o.id = $1 and o.workspace_id = $2`,
      [task.opportunityId, workspaceId],
    );
    return linked.rows[0] ?? null;
  }
  if (!task.contactId && !task.companyId) return null;
  const open = await db.query<Row>(
    `select ${columns} from crm.opportunities o
     left join crm.pipeline_stages s on s.id = o.stage_id
     where o.workspace_id = $1 and o.archived_at is null and o.status = 'open'
       and (($2::uuid is not null and o.primary_contact_id = $2) or ($3::uuid is not null and o.company_id = $3))
     order by ($2::uuid is not null and o.primary_contact_id = $2) desc, o.updated_at desc
     limit 1`,
    [workspaceId, task.contactId, task.companyId],
  );
  return open.rows[0] ?? null;
}

async function lastActivityFor(db: Db, workspaceId: string, task: Task) {
  const match = task.contactId
    ? "id in (select l.activity_id from crm.activity_contacts l where l.contact_id = $2)"
    : task.companyId
      ? "company_id = $2"
      : task.opportunityId
        ? "opportunity_id = $2"
        : null;
  const id = task.contactId ?? task.companyId ?? task.opportunityId;
  if (!match || !id) return null;
  const result = await db.query<{ type: ActivityType; title: string | null; occurred_at: Date }>(
    `select type, title, occurred_at from crm.activities
     where workspace_id = $1 and ${match} and archived_at is null and occurred_at <= now()
     order by occurred_at desc limit 1`,
    [workspaceId, id],
  );
  const row = result.rows[0];
  return row ? { type: row.type, title: row.title, occurredAt: iso(row.occurred_at) ?? new Date(0).toISOString() } : null;
}

const EMAIL_MATCH = `f.role not in ('trash', 'junk', 'outbox', 'drafts')
       and (lower(m.from_email) = $2
         or exists (select 1 from jsonb_array_elements(m.to_recipients) r where lower(r ->> 'address') = $2)
         or exists (select 1 from jsonb_array_elements(m.cc_recipients) r where lower(r ->> 'address') = $2))`;

function lastEmailRow(row: { subject: string | null; at: Date } | undefined) {
  return row ? { subject: row.subject, at: iso(row.at) ?? new Date(0).toISOString() } : null;
}

async function lastEmailFor(db: Db, actor: UserActor, address: string | null) {
  const email = address?.trim().toLowerCase();
  if (!email) return null;
  const result = await db.query<{ subject: string | null; at: Date }>(
    `select m.subject, m.received_at as at
     from (
       select r.id, r.subject, r.received_at, r.folder_id, r.from_email, r.to_recipients, r.cc_recipients
       from crm.mail_messages r
       where r.user_id = $1 and r.received_at > now() - make_interval(months => ${EMAIL_WINDOW_MONTHS}) and not r.is_draft
       order by r.received_at desc
       limit ${EMAIL_SCAN_LIMIT}
     ) m
     join crm.mail_folders f on f.id = m.folder_id
     where ${EMAIL_MATCH}
     order by m.received_at desc
     limit 1`,
    [actor.userId, email],
  );
  return lastEmailRow(result.rows[0]);
}

async function lastEmailAnywhere(db: Db, actor: UserActor, address: string | null) {
  const email = address?.trim().toLowerCase();
  if (!email) return null;
  await db.query("savepoint last_email");
  try {
    await db.query("select set_config('statement_timeout', $1, true)", [String(EMAIL_DEADLINE_MS)]);
    const result = await db.query<{ subject: string | null; at: Date }>(
      `select m.subject, m.received_at as at
       from crm.mail_messages m
       join crm.mail_folders f on f.id = m.folder_id
       where m.user_id = $1 and m.received_at is not null and not m.is_draft and ${EMAIL_MATCH}
       order by m.received_at desc
       limit 1`,
      [actor.userId, email],
    );
    await db.query("rollback to savepoint last_email");
    return lastEmailRow(result.rows[0]);
  } catch (error) {
    await db.query("rollback to savepoint last_email");
    if (isPgError(error) && error.code === "57014") return undefined;
    throw error;
  } finally {
    await db.query("release savepoint last_email");
  }
}

async function threadFor(db: Db, actor: UserActor, task: Task) {
  const thread = linkedThread(task);
  if (!thread) return null;
  const result = await db.query<{ subject: string | null; at: Date | null; latest: Date | null }>(
    `select (array_agg(m.subject order by coalesce(m.sent_at, m.received_at, m.created_at) desc))[1] as subject,
       max(coalesce(m.sent_at, m.received_at, m.created_at)) as at,
       max(coalesce(m.received_at, m.sent_at, m.created_at)) as latest
     from crm.mail_messages m
     where m.user_id = $1 and m.source_id = $2 and m.thread_key = $3
     having count(*) > 0`,
    [actor.userId, thread.sourceId, thread.key],
  );
  const row = result.rows[0];
  return row ? { key: thread.value, subject: row.subject, at: iso(row.at), latest: iso(row.latest) } : null;
}

async function contactLookupsFor(db: Db, workspaceId: string, contactId: string | null): Promise<TaskLookups> {
  if (!contactId) return {};
  const result = await db.query<{ field: "phone" | "email"; status: LookupState["status"]; provider: string | null; created_at: Date | string }>(
    `select distinct on (field) field, status, provider, created_at
     from crm.enrichment_lookups
     where workspace_id = $1 and record_type = 'contact' and record_id = $2 and field in ('email', 'phone')
     order by field, created_at desc`,
    [workspaceId, contactId],
  );
  return Object.fromEntries(result.rows.map((row) => [row.field, { status: row.status, provider: row.provider, at: iso(row.created_at) ?? "" }]));
}

async function companyPeople(db: Db, workspaceId: string, task: Task) {
  if (task.contactId || !task.companyId) return [];
  const result = await db.query<{ id: string; name: string; job_title: string | null; phone: string | null; email: string | null }>(
    `select c.id,
       coalesce(nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), c.email, c.phone, 'Unnamed contact') as name,
       nullif(trim(c.job_title), '') as job_title, nullif(trim(c.phone), '') as phone, nullif(trim(c.email), '') as email
     from crm.contacts c
     where c.workspace_id = $1 and c.company_id = $2 and c.archived_at is null
     order by (nullif(trim(c.phone), '') is not null) desc, c.updated_at desc, c.id
     limit ${PEOPLE_SHOWN}`,
    [workspaceId, task.companyId],
  );
  return result.rows.map((row) => ({ id: row.id, name: row.name, jobTitle: row.job_title, phone: row.phone, email: row.email }));
}

async function viewerBookingUrl(actor: UserActor) {
  const page = await getBookingPage(actor).catch(() => null);
  return page?.exists && page.enabled ? bookingUrl(page.slug) : null;
}

export type SharedTaskContext = Pick<TaskContext, "opportunity" | "lastActivity" | "people">;

export async function sharedTaskContextInDb(db: Db, workspaceId: string, task: Task): Promise<SharedTaskContext> {
  const opportunity = await opportunityFor(db, workspaceId, task);
  const lastActivity = await lastActivityFor(db, workspaceId, task);
  const people = await companyPeople(db, workspaceId, task);
  return { opportunity, lastActivity, people };
}

export async function viewerLastEmailInDb(db: Db, actor: UserActor, task: Task) {
  const found = (await lastEmailFor(db, actor, task.contactEmail)) ?? (await lastEmailAnywhere(db, actor, task.contactEmail));
  return { lastEmail: found ?? null, known: found !== undefined };
}

export async function taskContextInDb(db: Db, actor: UserActor, task: Task): Promise<Omit<TaskContext, "bookingUrl">> {
  const shared = await sharedTaskContextInDb(db, actor.workspaceId, task);
  const lookups = await contactLookupsFor(db, actor.workspaceId, task.contactId);
  const recent = await lastEmailFor(db, actor, task.contactEmail);
  const found = await threadFor(db, actor, task);
  const anywhere = recent ?? (await lastEmailAnywhere(db, actor, task.contactEmail));
  const lastEmail = anywhere ?? null;
  const thread = found ? { key: found.key, subject: found.subject, at: found.at } : null;
  const current = await currentBasisInDb(
    db,
    task,
    { opportunity: shared.opportunity, lastActivity: shared.lastActivity, lastEmailAt: lastEmail?.at ?? null, threadLatest: found?.latest ?? null },
    anywhere !== undefined,
  );
  const preparation = await readPreparationInDb(db, actor.userId, task.id, current);
  return { ...shared, lookups, lastEmail, thread, preparation };
}

export async function taskContext(actor: UserActor, taskId: string): Promise<TaskContext> {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(taskId)) throw notFound("task");
  const [found, booking] = await Promise.all([
    withActor(actor, async (db) => {
      const task = await readTaskInDb(db, actor, taskId);
      if (!task || task.workspaceId !== actor.workspaceId) throw notFound("task");
      return taskContextInDb(db, actor, task);
    }),
    viewerBookingUrl(actor),
  ]);
  return { ...found, bookingUrl: booking };
}

async function lockedTask(db: Db, actor: UserActor, taskId: string) {
  await db.query("select 1 from crm.tasks where id = $1 for no key update", [taskId]);
  const task = await readTaskInDb(db, actor, taskId);
  if (!task || task.workspaceId !== actor.workspaceId || task.archivedAt) throw notFound("task");
  if (!canChangeTask(actor, task)) throw cannotChange();
  return task;
}

function linkValue(value: unknown) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !isUuid(value)) throw new CrmError("invalid_input", "Choose a record in this workspace.", 400);
  return value.toLowerCase();
}

export async function relinkTaskUndoable(actor: UserActor, taskId: string, change: LinkChange, provenance: Provenance) {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(taskId)) throw notFound("task");
  if (change.mailThreadKey !== undefined && change.mailThreadKey !== null) {
    throw new CrmError("invalid_input", "A linked email can only be removed here.", 400, { field: "mailThreadKey" });
  }
  const write = {
    companyId: linkValue(change.companyId),
    contactId: linkValue(change.contactId),
    opportunityId: linkValue(change.opportunityId),
    ...(change.mailThreadKey === null ? { mailThreadKey: null } : {}),
  };
  if (write.companyId === undefined && write.contactId === undefined && write.opportunityId === undefined && write.mailThreadKey === undefined) {
    throw new CrmError("invalid_input", "Choose a person, company or opportunity.", 400);
  }
  return withActor(actor, async (db) => {
    const task = await lockedTask(db, actor, taskId);
    const same = (Object.keys(write) as (keyof typeof write)[]).every((key) => write[key] === undefined || write[key] === (task[key]?.toLowerCase() ?? null));
    if (same) return { task, undo: null };
    const updated = await updateTaskInDb(db, actor, taskId, write, provenance, { beforeAudit: followSeriesLinksOnSave(db, actor, provenance) });
    const event = await db.query<{ id: string }>(
      `select id from crm.audit_events
       where workspace_id = $1 and entity_type = 'task' and entity_id = $2 and event_type = 'task.updated' and created_at = now()
       order by id desc limit 1`,
      [actor.workspaceId, taskId],
    );
    return { task: updated.task, undo: event.rows[0]?.id ?? null };
  });
}

export async function relinkTask(actor: UserActor, taskId: string, change: LinkChange, provenance: Provenance) {
  return (await relinkTaskUndoable(actor, taskId, change, provenance)).task;
}

export async function undoTaskLinkChange(actor: UserActor, taskId: string, eventId: string) {
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(taskId) || !isUuid(eventId)) throw notFound("change");
  const event = await withActor(actor, (db) =>
    db.query<{ id: string }>(
      `select id from crm.audit_events
       where id = $1 and workspace_id = $2 and entity_type = 'task' and entity_id = $3 and event_type = 'task.updated'
         and jsonb_typeof(changes->'fields') = 'array' and jsonb_array_length(changes->'fields') > 0
         and not exists (select 1 from jsonb_array_elements_text(changes->'fields') as field where field <> all($4::text[]))`,
      [eventId, actor.workspaceId, taskId, LINK_FIELDS],
    ),
  );
  if (!event.rows[0]) throw notFound("change");
  return undoAuditEvent(actor, eventId, { operation: "undo_change", source: "web" });
}

function cleanOutcome(input: TaskOutcome) {
  if (typeof input?.outcomeId !== "string" || !isUuid(input.outcomeId)) throw new CrmError("invalid_input", "Couldn't save. Try again.", 400);
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > 10_000) throw new CrmError("invalid_input", tooLong("the note", 10_000), 400, { field: "note" });
  const kind = OUTCOME_KINDS.includes(input.kind as OutcomeKind) ? (input.kind as OutcomeKind) : null;
  const title = typeof input.next?.title === "string" ? input.next.title.trim() : "";
  const dueAt = typeof input.next?.dueAt === "string" && input.next.dueAt.trim() ? input.next.dueAt.trim() : null;
  const linked = input.activityId === undefined || input.activityId === null ? null : input.activityId;
  if (linked !== null && (typeof linked !== "string" || !isUuid(linked))) throw new CrmError("invalid_input", "Couldn't save. Try again.", 400);
  if (linked !== null && note.length > LINKED_NOTE_LIMIT) throw new CrmError("invalid_input", tooLong("the note", LINKED_NOTE_LIMIT), 400, { field: "note" });
  return { outcomeId: input.outcomeId.toLowerCase(), note, kind, next: title ? { title, dueAt } : null, activityId: linked ? linked.toLowerCase() : null };
}

async function nextOwner(db: Db, workspaceId: string, ownerId: string | null, actor: UserActor) {
  if (!ownerId) return actor.userId;
  const member = await db.query("select 1 from crm.workspace_members where workspace_id = $1 and user_id = $2", [workspaceId, ownerId]);
  return (member.rowCount ?? 0) > 0 ? ownerId : actor.userId;
}

export type SavedOutcome = { task: Task; activityId: string | null; next: Task | null; replayed: boolean };

const OFFER_KIND_NAMES: Record<string, string> = { call: "the call", email: "the email", meeting: "the meeting" };

async function offerChanged(db: Db, taskId: string, activityId: string) {
  const found = await db.query<{ kind: string }>("select kind from crm.task_done_offers where task_id = $1 and activity_id = $2", [taskId, activityId]);
  const what = OFFER_KIND_NAMES[found.rows[0]?.kind ?? ""] ?? "the activity";
  return new CrmError("conflict", `Couldn't link it to ${what}. Save again to log your note instead.`, 409, { field: "offer" });
}

function alreadySaved() {
  return new CrmError("conflict", "What happened on this task is already saved.", 409);
}

export async function completeTaskWithOutcome(actor: UserActor, taskId: string, input: TaskOutcome, options: { source?: string } = {}): Promise<SavedOutcome> {
  const source = options.source ?? "task_outcome";
  assertScope(actor.scopes, "tasks:write");
  if (!isUuid(taskId)) throw notFound("task");
  const outcome = cleanOutcome(input);
  if (outcome.note && !outcome.activityId) assertScope(actor.scopes, "activities:write");
  return withActor(actor, async (db) => {
    const task = await lockedTask(db, actor, taskId);
    const earlier = await db.query<{ task_id: string; activity_id: string | null; next_task_id: string | null }>(
      "select task_id, activity_id, next_task_id from crm.task_outcomes where id = $1",
      [outcome.outcomeId],
    );
    if (earlier.rows[0]) {
      if (earlier.rows[0].task_id !== task.id) throw new CrmError("invalid_input", "Couldn't save. Try again.", 400);
      const next = earlier.rows[0].next_task_id ? await readTaskInDb(db, actor, earlier.rows[0].next_task_id) : null;
      return { task, activityId: earlier.rows[0].activity_id, next, replayed: true };
    }
    if (outcome.activityId) {
      const closed = await db.query(
        `update crm.task_done_offers o set state = 'closed', decided_at = now(), decided_by = $3
         from crm.activities a
         where o.task_id = $1 and o.activity_id = $2 and o.state = 'offered'
           and a.id = o.activity_id and a.workspace_id = $4 and a.archived_at is null
         returning o.id`,
        [task.id, outcome.activityId, actor.userId, actor.workspaceId],
      );
      if ((closed.rowCount ?? 0) === 0) throw await offerChanged(db, task.id, outcome.activityId);
    }
    const links = await currentLinksInDb(db, actor.workspaceId, { companyId: task.companyId, contactId: task.contactId, opportunityId: task.opportunityId });
    if (outcome.note && !outcome.activityId && !links.companyId && !links.contactId && !links.opportunityId) {
      throw new CrmError("invalid_input", "Link a person or company first.", 400, { field: "contactId" });
    }
    const done = task.completedAt
      ? task
      : (await updateTaskInDb(db, actor, taskId, { completed: true }, { operation: "complete_task", source })).task;
    const saved = await db.query(
      `select 1 from crm.task_outcomes o join crm.tasks t on t.id = o.task_id and o.completed_at = t.completed_at where t.id = $1`,
      [task.id],
    );
    if ((saved.rowCount ?? 0) > 0) throw alreadySaved();
    let activityId: string | null = outcome.activityId;
    if (outcome.note && !outcome.activityId) {
      const title = headline(outcome.note).slice(0, 200);
      const activity = await createActivityInDb(
        db,
        actor,
        { type: outcome.kind ?? "note", title, body: outcome.note === title ? null : outcome.note, ...links, metadata: { source: "task", taskId: task.id } },
        { operation: "log_activity", source },
      );
      activityId = activity.id;
    }
    let next: Task | null = null;
    if (outcome.next) {
      const ownerId = await nextOwner(db, actor.workspaceId, task.ownerId, actor);
      next = await createTaskInDb(
        db,
        actor,
        { title: outcome.next.title, dueAt: outcome.next.dueAt, ...links, ownerId, priority: "normal" },
        { operation: "create_task", source },
      );
      if (task.clickupListId) {
        await db.query("update crm.tasks set clickup_list_id = $2 where id = $1", [next.id, task.clickupListId]);
        next = { ...next, clickupListId: task.clickupListId };
      }
    }
    try {
      await db.query(
        `insert into crm.task_outcomes (id, task_id, completed_at, activity_id, next_task_id, created_by, note)
         select $1, t.id, t.completed_at, $3, $4, $5, $6 from crm.tasks t where t.id = $2`,
        [outcome.outcomeId, task.id, activityId, next?.id ?? null, actor.userId, outcome.activityId && outcome.note ? outcome.note : null],
      );
    } catch (error) {
      if (isPgError(error) && error.code === "23505") throw alreadySaved();
      throw error;
    }
    return { task: done, activityId, next, replayed: false };
  });
}
