import { withActor } from "@/lib/crm/context";
import { hiddenByPending } from "@/lib/mail/pending-sql";
import { FREE_MAIL_DOMAINS } from "@/lib/mail/patterns";
import { CrmError } from "@/lib/crm/errors";
import { iso, isUuid } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { addWorkingDays, dayKeyAt, nonWorkingReason, shiftDay, wallClockAt } from "@/lib/crm/working-days";
import type { Db } from "@/lib/db/pool";
import { hiddenSubscriptionSql } from "@/lib/mail/subscriptions";
import { filingDomain, parseRouteKey, routedParams, routedSql } from "@/lib/mail/routing";
import { UNSUBSCRIBE_TEXT } from "@/lib/mail/patterns";
import { automatedLooking, crmSender, crmValues, ownAddressesSql, replyableSplit, sameThread, splitJoin } from "@/lib/mail/split";

export { ownAddressesSql };
import { DEFERRAL_GRACE_MINUTES } from "@/lib/mail/deferral-dates";
import { finishDeferralTask } from "@/lib/mail/deferrals";

const CRM = { workspaces: "$7", free: "$8", own: "$9" };
import type { MailAddress } from "@/lib/mail/types";

export const CAPTURE_LOOKBACK_DAYS = 30;
const REPLY_AFTER_WORKING_DAYS = 2;
const REPLY_LIMIT = 100;
const WAITING_PEOPLE_LIMIT = 2_000;
const NUDGE_LIMIT = 50;
const REMINDER_LIMIT = 50;
export const CLOSED_ROLES = ["drafts", "outbox", "junk", "trash"];

export function toOwnSql(alias: string) {
  return `exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(${alias}.to_recipients) = 'array' then ${alias}.to_recipients else '[]'::jsonb end) r
    where jsonb_typeof(r) = 'object' and lower(r->>'address') in (select email from own)
  )`;
}

export function latestForReplySql(alias: string, closedParam: string) {
  return `not exists (
    select 1 from crm.mail_messages o join crm.mail_folders ofo on ofo.id = o.folder_id
    where o.source_id = ${alias}.source_id and o.thread_key = ${alias}.thread_key and o.id <> ${alias}.id and not o.is_draft
      and coalesce(o.received_at, o.sent_at, o.created_at) > ${alias}.at
      and (ofo.role <> all(${closedParam}::text[]) or lower(coalesce(o.from_email, '')) in (select email from own))
  )`;
}

export function captureCutoff(nowMs: number) {
  return new Date(nowMs - CAPTURE_LOOKBACK_DAYS * 86_400_000);
}


export type WaitingReply = {
  kind: "reply";
  key: string;
  messageId: string;
  workspaceId: string;
  from: { name: string | null; email: string };
  company: string | null;
  subject: string | null;
  snippet: string | null;
  at: string;
  waitingDays: number;
  ready: boolean;
  arrivedAt: string;
};

export type WaitingReminder = {
  kind: "reminder";
  id: string;
  key: string;
  workspaceId: string;
  subject: string | null;
  to: MailAddress[];
  checkIn: boolean;
  at: string;
  arrivedAt: string;
};

export type WaitingNudge = {
  kind: "nudge";
  id: string;
  key: string;
  workspaceId: string;
  subject: string | null;
  to: MailAddress[];
  body: string;
  sentAt: string;
  opens: number;
  checkIn: boolean;
  inbound: boolean;
  arrivedAt: string;
};

export function workingDaysSince(at: Date | string, now: Date) {
  const today = dayKeyAt(now);
  let count = 0;
  for (let key = shiftDay(dayKeyAt(new Date(at)), 1), guard = 0; key <= today && guard < 800; key = shiftDay(key, 1), guard += 1) {
    if (!nonWorkingReason(key)) count += 1;
  }
  return count;
}

function previousWorkingDay(key: string) {
  let next = key;
  for (let guard = 0; guard < 40 && nonWorkingReason(next); guard += 1) next = shiftDay(next, -1);
  return next;
}

export function workingDaysCutoff(now: Date, days: number) {
  let key = previousWorkingDay(dayKeyAt(now));
  for (let left = days - 1; left > 0; left -= 1) key = previousWorkingDay(shiftDay(key, -1));
  return new Date(wallClockAt(key, 0, 0));
}

export function replyArrival(at: Date | string) {
  return new Date(wallClockAt(addWorkingDays(dayKeyAt(new Date(at)), REPLY_AFTER_WORKING_DAYS), 0, 0)).toISOString();
}

type Placeable = { sourceId: string; key: string; counterpart: string | null; filedIn: string[] | null };

export async function ownAddresses(db: Db, actor: UserActor) {
  const result = await db.query<{ email: string }>(ownAddressesSql("$1", "$2"), [actor.userId, actor.email]);
  return new Set([...result.rows.map((row) => row.email), actor.email.toLowerCase()]);
}

async function placeThreads(db: Db, actor: UserActor, actors: UserActor[], threads: Placeable[]) {
  const ids = actors.map((item) => item.workspaceId);
  const placed = new Map<string, string>();
  const keyOf = (thread: Placeable) => `${thread.sourceId}|${thread.key}`;
  if (ids.length < 2) {
    for (const thread of threads) placed.set(keyOf(thread), actor.workspaceId);
    return placed;
  }
  const home = ids[0];
  const first = (list: string[] | null | undefined) => ids.find((id) => list?.includes(id)) ?? null;
  const own = await ownAddresses(db, actor);
  const rules = new Map(
    (
      await db.query<{ domain: string; workspace_ids: string[] }>("select domain, workspace_ids from crm.mail_domain_rules where user_id = $1", [actor.userId])
    ).rows.map((row) => [row.domain, row.workspace_ids]),
  );
  const open: Placeable[] = [];
  for (const thread of threads) {
    const domain = filingDomain(thread.counterpart, own);
    const chosen = first(thread.filedIn) ?? (domain ? first(rules.get(domain)) : null);
    if (chosen) placed.set(keyOf(thread), chosen);
    else open.push(thread);
  }
  if (open.length > 0) {
    const matched = await db.query<{ source_id: string; tk: string; workspace_id: string }>(
      `${routedSql(`m.id in (
         select x.id from crm.mail_messages x
         join unnest($6::uuid[], $7::text[]) as u(source_id, thread_key) on x.source_id = u.source_id and x.thread_key = u.thread_key
       )`)}
       select distinct x.source_id, x.tk, x.workspace_id from matched x`,
      routedParams(actor, ids, [open.map((thread) => thread.sourceId), open.map((thread) => thread.key)]),
    );
    const found = new Map<string, string[]>();
    for (const row of matched.rows) {
      const key = `${row.source_id}|${row.tk}`;
      found.set(key, [...(found.get(key) ?? []), row.workspace_id]);
    }
    for (const thread of open) placed.set(keyOf(thread), first(found.get(keyOf(thread))) ?? home);
  }
  return placed;
}

async function companyNames(db: Db, people: { email: string; workspaceId: string }[]) {
  if (people.length === 0) return new Map<string, string>();
  const emails = [...new Set(people.map((person) => person.email))];
  const workspaces = [...new Set(people.map((person) => person.workspaceId))];
  const domains = [...new Set(emails.map((email) => email.split("@")[1] ?? "").filter((domain) => domain && !FREE_MAIL_DOMAINS.has(domain)))];
  const result = await db.query<{ key: string; workspace_id: string; name: string; rank: number }>(
    `select c.normalized_email as key, c.workspace_id, co.name, 0 as rank
     from crm.contacts c join crm.companies co on co.id = c.company_id and co.archived_at is null
     where c.archived_at is null and c.normalized_email = any($1::text[]) and c.workspace_id = any($2::uuid[])
     union all
     select '@' || co.domain, co.workspace_id, co.name, 1
     from crm.companies co
     where co.archived_at is null and co.domain = any($3::text[]) and co.workspace_id = any($2::uuid[])
     order by rank`,
    [emails, workspaces, domains],
  );
  const names = new Map<string, string>();
  for (const row of result.rows) {
    const key = `${row.workspace_id}|${row.key}`;
    if (!names.has(key)) names.set(key, row.name);
  }
  return names;
}

type ReplyRow = {
  id: string;
  source_id: string;
  tk: string;
  subject: string | null;
  snippet: string | null;
  from_email: string;
  from_name: string | null;
  at: Date;
  filed_in: string[] | null;
  ready: boolean;
};

function repliesSql() {
  return `with own as (
      ${ownAddressesSql("$1", "$2")}
    ),
    candidates as materialized (
      select m.id, m.source_id, m.thread_key, m.thread_key as tk, m.subject, m.snippet,
        lower(m.from_email) as from_email, m.from_name, m.focused, m.received_at as at
      from crm.mail_messages m
      join crm.mail_folders f on f.id = m.folder_id
      where m.user_id = $1 and not m.is_draft and f.role = 'inbox'
        and ${hiddenByPending("m", "f")}
        and m.received_at >= $3 and m.received_at < $4
        and nullif(m.from_email, '') is not null
        and lower(m.from_email) not in (select email from own)
        and (not ${automatedLooking("m")} or ${crmSender("m", CRM)})
        and ${toOwnSql("m")}
    ),
    latest as (
      select n.* from candidates n
      where ${latestForReplySql("n", "$5")}
    )
    select l.id, l.source_id, l.tk, l.subject, l.snippet, l.from_email, l.from_name, l.at, l.filed_in,
      exists (
        select 1 from crm.mail_prepared p
        where p.user_id = $1 and p.message_id = l.id and p.kind = 'reply' and p.state = 'ready' and p.body is not null
      ) as ready
    from (
    select n.id, n.source_id, n.tk, n.subject, n.snippet, n.from_email, n.from_name, n.at, rt.filed_in,
      ${crmSender("n", CRM)} as known
    from latest n
    ${splitJoin("n", "$1")}
    left join crm.mail_thread_routes rt on rt.user_id = $1 and rt.source_id = n.source_id and rt.thread_key = n.tk
    where ${replyableSplit("n", CRM)}
      and rt.ignored_at is null
      and not exists (
        select 1 from crm.capture_dismissals d
        where d.user_id = $1 and d.kind = 'reply' and d.source_id = n.source_id and d.thread_key = n.tk and d.message_at >= n.at
      )
      and not exists (
        select 1 from crm.mail_reminders dr
        where dr.user_id = $1 and dr.source_id = n.source_id and dr.thread_key = n.tk
          and dr.kind = 'follow_up' and dr.deferral and dr.state <> 'cancelled'
          and n.at <= dr.created_at + make_interval(mins => ${DEFERRAL_GRACE_MINUTES})
      )
      and not ${hiddenSubscriptionSql("$1", "n.from_email")}
      and not exists (
        select 1 from crm.mail_prepared p
        where p.user_id = $1 and p.source_id = n.source_id and p.thread_key = n.tk and p.kind = 'pitch' and p.state = 'ready'
      )
    order by n.at asc
    offset 0
    ) l
    where l.known or not exists (
      select 1 from crm.mail_messages b where b.id = l.id and right(coalesce(b.body_text, ''), 4000) ~* '${UNSUBSCRIBE_TEXT}'
    )
    limit $6`;
}

async function waitingRepliesInDb(db: Db, actor: UserActor, actors: UserActor[], now: Date, before = workingDaysCutoff(now, REPLY_AFTER_WORKING_DAYS), limit = REPLY_LIMIT) {
  const crm = await crmValues(
    db,
    actor,
    actors.map((item) => item.workspaceId),
  );
  const result = await db.query<ReplyRow>(repliesSql(), [
    actor.userId,
    actor.email,
    captureCutoff(now.getTime()),
    before,
    CLOSED_ROLES,
    limit,
    crm.workspaceIds,
    crm.free,
    crm.own,
  ]);
  return result.rows.sort((left, right) => new Date(left.at).getTime() - new Date(right.at).getTime());
}

export async function peopleWaitingInDb(db: Db, actor: UserActor, actors: UserActor[], now: Date) {
  return new Set((await waitingRepliesInDb(db, actor, actors, now, now, WAITING_PEOPLE_LIMIT)).map((row) => row.from_email));
}

type NudgeRow = {
  id: string;
  source_id: string;
  thread_key: string;
  body: string;
  updated_at: Date;
  subject: string | null;
  to_recipients: { name?: string | null; address?: string }[] | null;
  sent_at: Date;
  filed_in: string[] | null;
  opens: number;
  from_email: string | null;
  from_name: string | null;
  check_in: boolean;
};

async function readyNudgesInDb(db: Db, actor: UserActor) {
  const result = await db.query<NudgeRow>(
    `select p.id, p.source_id, p.thread_key, p.body, p.updated_at, m.subject, m.to_recipients,
       coalesce(m.sent_at, m.received_at, m.created_at) as sent_at, rt.filed_in, lower(m.from_email) as from_email, m.from_name,
       exists (
         select 1 from crm.mail_reminders r
         where r.user_id = $1 and r.source_id = p.source_id and r.thread_key = p.thread_key and r.kind = 'follow_up' and r.deferral and r.state = 'due'
       ) as check_in,
       case when m.tracking_id is null then 0 else (select count(*)::int from crm.mail_opens o where o.tracking_id = m.tracking_id) end as opens
     from crm.mail_prepared p
     join crm.mail_messages m on m.id = p.message_id
     left join crm.mail_thread_routes rt on rt.user_id = $1 and rt.source_id = p.source_id and rt.thread_key = p.thread_key
     where p.user_id = $1 and p.kind = 'nudge' and p.state = 'ready' and p.body is not null
       and not exists (
         select 1 from crm.mail_messages o join crm.mail_folders ofo on ofo.id = o.folder_id
         where o.source_id = p.source_id and o.thread_key = p.thread_key and o.id <> m.id and not o.is_draft
           and ofo.role <> all($2::text[])
           and coalesce(o.received_at, o.sent_at, o.created_at) > coalesce(m.sent_at, m.received_at, m.created_at)
       )
     order by p.updated_at desc
     limit $3`,
    [actor.userId, CLOSED_ROLES, NUDGE_LIMIT],
  );
  return result.rows;
}

type ReminderRow = {
  id: string;
  source_id: string;
  thread_key: string;
  subject: string | null;
  deferral: boolean;
  surfaced_at: Date;
  filed_in: string[] | null;
  to_recipients: NudgeRow["to_recipients"];
};

async function dueRemindersInDb(db: Db, actor: UserActor) {
  const result = await db.query<ReminderRow>(
    `with own as (${ownAddressesSql("$1", "$2")}),
     due as (
       select distinct on (r.source_id, r.thread_key) r.id, r.source_id, r.thread_key, r.subject, r.deferral, r.created_at,
         coalesce(r.surfaced_at, r.due_at) as surfaced_at
       from crm.mail_reminders r
       where r.user_id = $1 and r.kind = 'follow_up' and r.state = 'due'
       order by r.source_id, r.thread_key, coalesce(r.surfaced_at, r.due_at) desc
     )
     select r.id, r.source_id, r.thread_key, coalesce(nullif(btrim(r.subject), ''), last.subject) as subject, r.deferral, r.surfaced_at,
       rt.filed_in, last.to_recipients
     from due r
     left join crm.mail_thread_routes rt on rt.user_id = $1 and rt.source_id = r.source_id and rt.thread_key = r.thread_key
     left join lateral (
       select m.subject, m.to_recipients from crm.mail_messages m join crm.mail_folders f on f.id = m.folder_id
       where m.source_id = r.source_id and ${sameThread("m", "r.thread_key")} and not m.is_draft and f.role = 'sent'
       order by coalesce(m.sent_at, m.received_at, m.created_at) desc
       limit 1
     ) last on true
     where not exists (
         select 1 from crm.mail_prepared p
         where p.user_id = $1 and p.source_id = r.source_id and p.thread_key = r.thread_key and p.kind = 'nudge' and p.state = 'ready'
           and p.body is not null
       )
       and not exists (
         select 1 from crm.mail_messages o join crm.mail_folders ofo on ofo.id = o.folder_id
         where o.source_id = r.source_id and o.thread_key = r.thread_key and not o.is_draft and ofo.role <> all($3::text[])
           and (
             coalesce(o.received_at, o.sent_at, o.created_at) > r.surfaced_at
             or (coalesce(o.received_at, o.sent_at, o.created_at) > r.created_at and lower(coalesce(o.from_email, '')) not in (select email from own))
           )
       )
     order by r.surfaced_at desc
     limit $4`,
    [actor.userId, actor.email, CLOSED_ROLES, REMINDER_LIMIT],
  );
  return result.rows;
}

async function attempt<T>(db: Db, label: string, run: () => Promise<T>): Promise<T | null> {
  await db.query("savepoint capture_section");
  try {
    const value = await run();
    await db.query("release savepoint capture_section");
    return value;
  } catch (error) {
    await db.query("rollback to savepoint capture_section");
    console.error(label, error instanceof Error ? error.message : error);
    return null;
  }
}

function addresses(value: NudgeRow["to_recipients"]): MailAddress[] {
  return (Array.isArray(value) ? value : [])
    .filter((entry) => typeof entry?.address === "string" && entry.address)
    .map((entry) => ({ name: entry.name?.trim() || null, address: entry.address!.toLowerCase() }));
}

function counterpart(to: MailAddress[], own: Set<string>) {
  return to.find((entry) => !own.has(entry.address))?.address ?? null;
}

export type WaitingMail = {
  replies: WaitingReply[];
  nudges: WaitingNudge[];
  reminders: WaitingReminder[];
  failed: { replies: boolean; followUps: boolean };
};

export async function waitingMail(actor: UserActor, actors: UserActor[], now: Date): Promise<WaitingMail> {
  return withActor(actor, async (db) => {
    const replyRows = await attempt(db, "Reading replies waiting on you failed", () => waitingRepliesInDb(db, actor, actors, now));
    const followUps = await attempt(db, "Reading follow-ups waiting on you failed", async () => ({
      nudges: await readyNudgesInDb(db, actor),
      reminders: await dueRemindersInDb(db, actor),
    }));
    const replies = replyRows ?? [];
    const nudgeRows = followUps?.nudges ?? [];
    const reminderRows = followUps?.reminders ?? [];
    const own = await ownAddresses(db, actor);
    const nudgeInbound = nudgeRows.map((row) => Boolean(row.from_email) && !own.has(row.from_email!));
    const nudgeTo = nudgeRows.map((row, index) =>
      nudgeInbound[index] ? [{ name: row.from_name?.trim() || null, address: row.from_email! }] : addresses(row.to_recipients),
    );
    const reminderTo = reminderRows.map((row) => addresses(row.to_recipients));
    const placed = await placeThreads(db, actor, actors, [
      ...replies.map((row) => ({ sourceId: row.source_id, key: row.tk, counterpart: row.from_email, filedIn: row.filed_in })),
      ...nudgeRows.map((row, index) => ({ sourceId: row.source_id, key: row.thread_key, counterpart: counterpart(nudgeTo[index], own), filedIn: row.filed_in })),
      ...reminderRows.map((row, index) => ({
        sourceId: row.source_id,
        key: row.thread_key,
        counterpart: counterpart(reminderTo[index], own),
        filedIn: row.filed_in,
      })),
    ]);
    const workspaceOf = (key: string) => placed.get(key) ?? actor.workspaceId;
    const names = await companyNames(
      db,
      replies.map((row) => ({ email: row.from_email, workspaceId: workspaceOf(`${row.source_id}|${row.tk}`) })),
    );
    const waitingReplies: WaitingReply[] = replies.map((row) => {
      const key = `${row.source_id}|${row.tk}`;
      const workspaceId = workspaceOf(key);
      const domain = row.from_email.split("@")[1] ?? "";
      return {
        kind: "reply",
        key,
        messageId: row.id,
        workspaceId,
        from: { name: row.from_name?.trim() || null, email: row.from_email },
        company: names.get(`${workspaceId}|${row.from_email}`) ?? names.get(`${workspaceId}|@${domain}`) ?? null,
        subject: row.subject,
        snippet: row.snippet,
        at: new Date(row.at).toISOString(),
        waitingDays: workingDaysSince(row.at, now),
        ready: row.ready,
        arrivedAt: replyArrival(row.at),
      };
    });
    const nudges: WaitingNudge[] = nudgeRows.map((row, index) => ({
      kind: "nudge",
      id: row.id,
      key: `${row.source_id}|${row.thread_key}`,
      workspaceId: workspaceOf(`${row.source_id}|${row.thread_key}`),
      subject: row.subject,
      to: nudgeTo[index],
      body: row.body,
      sentAt: new Date(row.sent_at).toISOString(),
      opens: row.opens,
      checkIn: row.check_in,
      inbound: nudgeInbound[index],
      arrivedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
    }));
    const reminders: WaitingReminder[] = reminderRows.map((row, index) => {
      const at = iso(row.surfaced_at) ?? new Date(0).toISOString();
      return {
        kind: "reminder",
        id: row.id,
        key: `${row.source_id}|${row.thread_key}`,
        workspaceId: workspaceOf(`${row.source_id}|${row.thread_key}`),
        subject: row.subject,
        to: reminderTo[index],
        checkIn: row.deferral,
        at,
        arrivedAt: at,
      };
    });
    return { replies: waitingReplies, nudges, reminders, failed: { replies: replyRows === null, followUps: followUps === null } };
  });
}

export async function finishReminder(actor: UserActor, id: string) {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) throw new CrmError("not_found", "That reminder has gone.", 404);
  const finished = await withActor(actor, (db) =>
    db.query<{ deferral: boolean }>(
      "update crm.mail_reminders set state = 'done' where id = $1 and user_id = $2 and kind = 'follow_up' and state = 'due' returning deferral",
      [id, actor.userId],
    ),
  );
  if (finished.rows[0]?.deferral) await finishDeferralTask(actor, id, "deferral_checked_in");
  return { id };
}

export async function dismissReply(actor: UserActor, thread: string, messageAt: string) {
  assertScope(actor.scopes, "crm:read");
  const { sourceId, key } = parseRouteKey(thread);
  const at = new Date(messageAt);
  if (Number.isNaN(at.getTime())) throw new CrmError("invalid_input", "That email has changed. Reload Capture and try again.", 400);
  await withActor(actor, async (db) => {
    const source = await db.query("select 1 from crm.mail_sources where id = $1 and user_id = $2", [sourceId, actor.userId]);
    if (!source.rowCount) throw new CrmError("not_found", "Conversation not found.", 404);
    await db.query(
      `insert into crm.capture_dismissals (workspace_id, user_id, kind, source_id, thread_key, message_at)
       values ($1, $2, 'reply', $3, $4, $5)
       on conflict (user_id, kind, source_id, thread_key) do update set message_at = greatest(crm.capture_dismissals.message_at, excluded.message_at)`,
      [actor.workspaceId, actor.userId, sourceId, key, at],
    );
  });
  return { key: thread };
}
