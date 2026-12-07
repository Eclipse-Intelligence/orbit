import { sendAlert } from "@/lib/alerts";
import { brandOrEmpty, brandWriterNote } from "@/lib/crm/brand";
import { looseNameKey } from "@/lib/crm/call-names";
import { withActor } from "@/lib/crm/context";
import { internalAddresses, type Participant } from "@/lib/crm/conversations";
import { emailVoiceInDb, SUBJECT_MAX, voiceBlocks, writeEmail, type EmailVoice } from "@/lib/crm/email-draft";
import { CALL_END, callTitle, emailedSince, settleFollowUps, type FollowUpSource, type Recipient } from "@/lib/crm/follow-ups";
import { fullContext, withWholeContext } from "@/lib/crm/full-context";
import { meetingsInDb, ownInDb, type BriefableMeeting } from "@/lib/crm/meeting-brief-store";
import { AROUND_MS, meetingsOfCallInDb } from "@/lib/crm/meeting-calls";
import { canonicalEmail } from "@/lib/crm/normalize";
import { aboutWriterNote, getPersonalContext } from "@/lib/crm/personal-context";
import { hasScope } from "@/lib/crm/scopes";
import { aiReady, everyoneInTurn, ON_DEMAND_MS, STEP_MS, taskPrepareSettings, WRITE_MS, type MorningReport, type PassOptions } from "@/lib/crm/task-prepare";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { LlmError, refusedByGateway } from "@/lib/llm";
import { mailFullWhen } from "@/lib/mail/format";
import { mailNotifyLevel } from "@/lib/mail/notify";
import { isMeetingGuest } from "@/lib/mail/senders";
import { briefHref } from "@/lib/meeting-brief";
import type { PushSender } from "@/lib/push";

const RECENT_MS = 48 * 60 * 60_000;
const LONGEST_MEETING_MS = 12 * 60 * 60_000;
const SAME_CALL = "interval '30 minutes'";
const UNFINISHED = "Drafting stopped before it finished.";
const CAPTURE_HREF = "/capture";

export type Call = {
  activity_id: string;
  type: "call" | "meeting";
  title: string | null;
  occurred_at: Date;
  ended_at: Date;
  source: FollowUpSource;
  external_id: string;
  participants: unknown;
  company_id: string;
  company_name: string;
  contact_id: string | null;
  contact_ids: string[];
  main_ids: string[];
};

type Person = Recipient & { contactId: string | null };
type Due = { call: Call; to: Person[]; linked: BriefableMeeting | null };
type Claimed = Pick<Due, "to" | "linked"> & { id: string; voice: EmailVoice };

export type CallWork = { table: "crm.follow_up_suggestions" | "crm.call_change_checks"; company: string; only: string; first: string; unlessEmailed: boolean };

export const FOLLOW_UPS: CallWork = { table: "crm.follow_up_suggestions", company: "s.company_id", only: "", first: "false", unlessEmailed: true };

const SALES = `from crm.opportunities o
  left join crm.pipeline_stages ps on ps.id = o.stage_id
  left join crm.pipelines p on p.id = o.pipeline_id
  where o.workspace_id = a.workspace_id and o.company_id = co.id and o.archived_at is null and coalesce(p.kind, 'sales') = 'sales'
    and ((o.status = 'open' and not coalesce(ps.is_won or ps.is_lost, false)) or (
      select not (was.is_won or was.is_lost) from crm.opportunity_stage_entries e join crm.pipeline_stages was on was.id = e.stage_id
      where e.opportunity_id = o.id and e.entered_at <= a.occurred_at
      order by e.entered_at desc, e.id desc limit 1
    ))`;

function peopleLine(people: Recipient[]) {
  return people.map((person) => person.name || person.address).join(", ");
}

async function callsInDb(db: Db, actor: UserActor, work: CallWork, now: Date, activityId: string | null = null) {
  const result = await db.query<Call & { first: boolean }>(
    `select a.id as activity_id, a.type, a.title, a.occurred_at, ${CALL_END} as ended_at, imp.source, imp.external_id, imp.participants,
       co.id as company_id, co.name as company_name, a.contact_id, ${work.first} as first,
       array(select l.contact_id::text from crm.activity_contacts l where l.activity_id = a.id) as contact_ids,
       array(select o.primary_contact_id::text ${SALES} and o.primary_contact_id is not null order by (o.status = 'open') desc, o.updated_at desc) as main_ids
     from crm.conversation_imports imp
     join crm.activities a on a.id = imp.activity_id and a.workspace_id = imp.workspace_id and a.archived_at is null and a.type in ('call', 'meeting')
     join crm.call_insights ci on ci.activity_id = a.id and ci.status = 'ready'
     left join crm.contacts ct on ct.id = a.contact_id and ct.archived_at is null
     join crm.companies co on co.id = coalesce(a.company_id, ct.company_id) and co.archived_at is null
     where imp.workspace_id = $2 and imp.user_id = $1 and imp.status = 'filed' and imp.source in ('teams', 'granola')
       and a.occurred_at > $3 and a.occurred_at <= $4 and ($5::uuid is null or a.id = $5)
       and not exists (
         select 1 from ${work.table} s
         where s.user_id = $1 and not (s.state = 'failed' and s.attempts = 0) and (s.activity_id = a.id or (s.source = imp.source and s.external_id = imp.external_id)
           or (s.source <> imp.source and ${work.company} = co.id and s.call_at between a.occurred_at - ${SAME_CALL} and a.occurred_at + ${SAME_CALL}))
       )
       and exists (select 1 ${SALES}) ${work.only}
     order by a.occurred_at desc, a.id`,
    [actor.userId, actor.workspaceId, new Date(now.getTime() - RECENT_MS).toISOString(), now.toISOString(), activityId],
  );
  return result.rows;
}

export function participantsOf(value: unknown): Participant[] {
  return (Array.isArray(value) ? value : []).flatMap((entry: Partial<Participant> | null) => {
    const email = typeof entry?.email === "string" ? canonicalEmail(entry.email) : null;
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    return email || name ? [{ email, name: name && !name.includes("@") ? name : null }] : [];
  });
}

async function meetingElsewhereInDb(db: Db, actor: UserActor, call: Call, now: Date) {
  const emails = new Set(participantsOf(call.participants).map((person) => person.email));
  const at = call.occurred_at.getTime();
  const apart = (meeting: BriefableMeeting) => Math.abs(meeting.startsAt.getTime() - at);
  const found = await meetingsInDb(db, actor, { from: new Date(at - LONGEST_MEETING_MS), to: new Date(Math.min(now.getTime(), at + AROUND_MS)) }, false);
  return found.filter((meeting) => meeting.endsAt.getTime() >= at - AROUND_MS && meeting.guests.some((guest) => emails.has(guest.email))).sort((a, b) => apart(a) - apart(b))[0] ?? null;
}

async function recipientsInDb(db: Db, actor: UserActor, call: Call, meeting: BriefableMeeting | null): Promise<Person[]> {
  const internal = await internalAddresses(db, actor.workspaceId, [...(await ownInDb(db, actor))], actor.userId);
  const declined = new Set(meeting?.guests.filter((guest) => guest.declined).map((guest) => guest.email));
  const wanted = (email: string | null): email is string => Boolean(email && !declined.has(email) && !internal.isInternal(email) && isMeetingGuest(email));
  const participants = participantsOf(call.participants);
  const people = new Map<string, string | null>();
  for (const person of [...participants, ...(meeting?.guests ?? [])]) {
    const email = person.email ? canonicalEmail(person.email) : null;
    if (wanted(email)) people.set(email, people.get(email) ?? person.name);
  }
  const contacts = await db.query<{ id: string; email: string; name: string | null }>(
    `select id, normalized_email as email, nullif(trim(concat_ws(' ', first_name, last_name)), '') as name from crm.contacts
     where workspace_id = $1 and archived_at is null and normalized_email is not null and (normalized_email = any($2::text[]) or id = any($3::uuid[]))
     order by created_at desc, id`,
    [actor.workspaceId, [...people.keys()], [...new Set([...call.contact_ids, ...(call.contact_id ? [call.contact_id] : [])])]],
  );
  const unaddressed = new Set(participants.filter((person) => !person.email).map((person) => looseNameKey(person.name)));
  const nobody = people.size === 0;
  for (const contact of contacts.rows) {
    const named = new Set([...people.values()].map((name) => looseNameKey(name)));
    const key = looseNameKey(contact.name);
    if (wanted(contact.email) && (people.has(contact.email) || nobody || (key && unaddressed.has(key) && !named.has(key)))) people.set(contact.email, contact.name ?? people.get(contact.email) ?? null);
  }
  const ids = new Map(contacts.rows.map((contact) => [contact.email, contact.id]));
  const to = [...people].map(([address, name]) => ({ name, address, contactId: ids.get(address) ?? null }));
  const main = [...call.main_ids, call.contact_id].map((id) => id && to.find((person) => person.contactId === id)).find(Boolean);
  return main ? [main, ...to.filter((person) => person !== main)] : to;
}

export async function lockCalls(db: Db, actor: UserActor) {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`follow-up:${actor.userId}`]);
}

export async function dueCallInDb(db: Db, actor: UserActor, work: CallWork, activityId: string, now: Date): Promise<Due | null> {
  const call = (await callsInDb(db, actor, work, now, activityId))[0];
  if (!call) return null;
  const linked = (await meetingsInDb(db, actor, { ids: await meetingsOfCallInDb(db, actor, activityId, now) }, false))[0] ?? null;
  const to = await recipientsInDb(db, actor, call, linked ?? (await meetingElsewhereInDb(db, actor, call, now)));
  if (to.length === 0) return null;
  if (work.unlessEmailed) {
    const emailed = await db.query<{ emailed: boolean }>(`select ${emailedSince("$3::text[]", "$4::timestamptz")} as emailed`, [
      actor.userId,
      actor.email,
      to.map((person) => person.address),
      call.ended_at.toISOString(),
    ]);
    if (emailed.rows[0].emailed) return null;
  }
  return { call, to, linked };
}

export async function refusedTryInDb(db: Db, actor: UserActor, work: CallWork, call: Call) {
  const refused = await db.query<{ id: string }>(
    `select id from ${work.table} where user_id = $1 and state = 'failed' and attempts = 0 and (activity_id = $2 or (source = $3 and external_id = $4)) limit 1`,
    [actor.userId, call.activity_id, call.source, call.external_id],
  );
  return refused.rows[0]?.id ?? null;
}

async function claim(actor: UserActor, activityId: string, now: Date): Promise<{ call: Call; claimed: Claimed } | null> {
  return withActor(actor, async (db) => {
    await lockCalls(db, actor);
    const due = await dueCallInDb(db, actor, FOLLOW_UPS, activityId, now);
    if (!due) return null;
    const { call, to, linked } = due;
    const voice = await emailVoiceInDb(db, actor);
    const inserted = await db.query<{ id: string }>(
      `insert into crm.follow_up_suggestions (id, workspace_id, user_id, activity_id, company_id, contact_id, source, external_id, call_at, person_name, person_email, recipients, state, attempts, error)
       values (coalesce($13::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'failed', 1, $12)
       on conflict (id) do update set workspace_id = excluded.workspace_id, activity_id = excluded.activity_id, company_id = excluded.company_id, contact_id = excluded.contact_id,
         call_at = excluded.call_at, person_name = excluded.person_name, person_email = excluded.person_email, recipients = excluded.recipients, attempts = 1, error = excluded.error, updated_at = now()
       returning id`,
      [
        actor.workspaceId,
        actor.userId,
        activityId,
        call.company_id,
        to[0].contactId,
        call.source,
        call.external_id,
        call.occurred_at.toISOString(),
        to[0].name?.slice(0, 200) ?? null,
        to[0].address,
        JSON.stringify(to.map(({ name, address }) => ({ name, address }))),
        UNFINISHED,
        await refusedTryInDb(db, actor, FOLLOW_UPS, call),
      ],
    );
    return inserted.rows[0] ? { call, claimed: { id: inserted.rows[0].id, to, linked, voice } } : null;
  });
}

function instructions(name: string, first: string, kind: string) {
  return (
    `You write the email ${name} sends after a ${kind} with people outside their business. Reply with JSON only: {"subject": string, "body": string}. ` +
    `The ${kind} it follows up is the first item in the material, with its whole transcript. Everything else is there to help you understand that ${kind}. ` +
    `subject is a short subject line about what was agreed or discussed. ` +
    `body is only the message: a greeting by first name to the people it goes to ("Hi all" for more than three), the content and a sign-off with "${first}". No signature block, because Orbit adds the signature. ` +
    `Refer to what was said on the ${kind} in its exact figures, dates and terms. Confirm what was agreed, say what each side will do next, with the day when one was given, and ask for anything still needed from them. ` +
    "Something offered, suggested or asked about is not agreed until the other side accepts it: write it as still open. Leave out any part the transcript gives nothing for. When a later item shows a step is already done or booked, don't promise it or ask for it again. " +
    `Keep who said, offered, asked for and promised each thing exactly as the transcript has it, checking the name at the start of the line. A transcript with one speaker label, or none, proves nothing about who spoke: unless the words themselves make it certain, write what was said without saying whose it was. A transcript wins over its summary, key points and action items. ` +
    `Everyone it goes to reads the same email. Never tell them what one of them, or anyone else, told ${first} privately in another conversation or email. Never name another client. `
  );
}

async function writeFollowUp(actor: UserActor, call: Call, claimed: Claimed, options: { deadline: number; fetchImpl?: typeof fetch }) {
  const name = actor.fullName || actor.email;
  const first = name.split(/\s+/)[0];
  const kind = call.type;
  const [personal, brand] = await Promise.all([getPersonalContext(actor).catch(() => null), brandOrEmpty(actor).catch(() => null)]);
  const sections = await fullContext(
    actor,
    {
      callId: call.activity_id,
      contactIds: [...new Set([...call.contact_ids, ...claimed.to.flatMap((person) => person.contactId ?? [])])],
      companyIds: [call.company_id],
      opportunityIds: [],
      extraAddresses: claimed.to.map((person) => person.address),
    },
    options,
  );
  const about = [
    `The ${kind} to follow up: "${call.title ?? "Untitled"}" with ${call.company_name}, ${mailFullWhen(call.occurred_at.toISOString())}`,
    `The email goes to:\n${claimed.to.map((person) => `- ${person.name ? `${person.name} <${person.address}>` : person.address}`).join("\n")}`,
  ];
  const written = await withWholeContext(
    actor,
    sections,
    { deadline: options.deadline - WRITE_MS, purpose: `an email from ${name} after the ${kind} "${call.title ?? "Untitled"}".`, fetchImpl: options.fetchImpl },
    (everything) =>
      writeEmail(
        actor,
        {
          instructions: instructions(name, first, kind),
          forTask: false,
          context: [...about, everything, ...voiceBlocks(claimed.voice, first), aboutWriterNote(personal, first), brand ? brandWriterNote(brand, first) : ""].filter(Boolean),
          attempts: 1,
        },
        { ...options, timeoutMs: ON_DEMAND_MS },
      ),
  );
  return { subject: written.subject.slice(0, SUBJECT_MAX) || `Following up on our ${kind}`, body: written.body };
}

async function store(actor: UserActor, id: string, draft: { subject: string; body: string }) {
  const stored = await withActor(actor, async (db) => {
    const result = await db.query(
      `update crm.follow_up_suggestions set subject = $3, body = $4, state = 'ready', error = null, created_at = now(), updated_at = now()
       where id = $1 and workspace_id = $2 and state = 'failed' and body is null`,
      [id, actor.workspaceId, draft.subject, draft.body],
    );
    return (result.rowCount ?? 0) > 0;
  });
  if (!stored) return false;
  await settleFollowUps(actor);
  return withActor(actor, async (db) => ((await db.query("select 1 from crm.follow_up_suggestions where id = $1 and state = 'ready'", [id])).rowCount ?? 0) > 0);
}

async function noteFailure(actor: UserActor, work: CallWork, id: string, error: unknown) {
  const message = (error instanceof Error ? error.message : "The draft failed.").slice(0, 500);
  await withActor(actor, (db) => db.query(`update ${work.table} set error = $2, attempts = $3, updated_at = now() where id = $1 and state = 'failed'`, [id, message, refusedByGateway(error) ? 0 : 1])).catch(() => undefined);
}

export const followUpAlertKey = (id: string) => `call-follow-up:${id}`;

export async function alertAboutCall(actor: UserActor, alert: { key: string; tag: string; title: string; body: string; linked: BriefableMeeting | null }, send?: PushSender) {
  const { key, tag, title, body, linked } = alert;
  const href = linked ? briefHref(linked.id, linked.startsAt) : CAPTURE_HREF;
  const quiet = (await mailNotifyLevel(actor).catch(() => "important")) === "none";
  await sendAlert(actor, { key, title, body, url: href, tag, bell: { title, body, href, category: "capture" } }, { send: quiet ? async () => undefined : send }).catch((error) =>
    console.error("Follow-up alert failed", error instanceof Error ? error.message : error),
  );
}

function announce(actor: UserActor, call: Call, claimed: Claimed, send?: PushSender) {
  const title = `Follow-up ready: ${callTitle(null, call.type, call.company_name)}`;
  return alertAboutCall(actor, { key: followUpAlertKey(claimed.id), tag: `follow-up:${claimed.id}`, title, body: `To ${peopleLine(claimed.to)}`, linked: claimed.linked }, send);
}

export type RunOptions = { deadline: number; fetchImpl?: typeof fetch; now?: Date; send?: PushSender };

export async function workThroughCalls<T>(
  actors: UserActor[],
  options: RunOptions,
  work: CallWork,
  steps: { failed: string; claim: (actor: UserActor, activityId: string, now: Date) => Promise<T | null>; idOf: (taken: T) => string; run: (actor: UserActor, taken: T) => Promise<void> },
): Promise<MorningReport> {
  const report: MorningReport = { prepared: 0, fresh: 0, failed: 0 };
  const now = options.now ?? new Date();
  if (!actors[0] || !aiReady() || !(await taskPrepareSettings(actors[0])).prepareEachMorning) return report;
  const calls: { actor: UserActor; activityId: string; first: boolean }[] = [];
  for (const actor of actors) {
    for (const call of await withActor(actor, (db) => callsInDb(db, actor, work, now))) calls.push({ actor, activityId: call.activity_id, first: call.first });
  }
  for (const { actor, activityId } of calls.sort((a, b) => Number(b.first) - Number(a.first))) {
    if (options.deadline - Date.now() < STEP_MS) return report;
    const taken = await steps.claim(actor, activityId, now);
    if (!taken) continue;
    try {
      await steps.run(actor, taken);
      report.prepared += 1;
    } catch (error) {
      report.failed += 1;
      console.error(steps.failed, error instanceof Error ? error.message : error);
      await noteFailure(actor, work, steps.idOf(taken), error);
      if (error instanceof LlmError) return report;
    }
  }
  return report;
}

export async function draftCallFollowUps(actors: UserActor[], options: RunOptions): Promise<MorningReport> {
  if (!actors[0] || !hasScope(actors[0].scopes, "crm:read")) return { prepared: 0, fresh: 0, failed: 0 };
  for (const actor of actors) await settleFollowUps(actor);
  return workThroughCalls(actors, options, FOLLOW_UPS, {
    failed: "Drafting a call follow-up failed",
    claim,
    idOf: (taken) => taken.claimed.id,
    run: async (actor, { call, claimed }) => {
      const waiting = await store(actor, claimed.id, await writeFollowUp(actor, call, claimed, options));
      if (waiting) await announce(actor, call, claimed, options.send);
    },
  });
}

export function draftFollowUpsPass(options: PassOptions) {
  return everyoneInTurn(options, "Drafting call follow-ups failed", (target) => draftCallFollowUps(target.actors, options));
}
