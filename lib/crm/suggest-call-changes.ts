import { z } from "zod";
import { alertAboutCall, dueCallInDb, followUpAlertKey, FOLLOW_UPS, draftFollowUpsPass, lockCalls, participantsOf, refusedTryInDb, workThroughCalls, type Call, type CallWork, type RunOptions } from "@/lib/crm/call-follow-ups";
import { callChangesInDb, closeOvertakenChanges, type ChangeField } from "@/lib/crm/call-changes";
import { withActor } from "@/lib/crm/context";
import { internalAddresses } from "@/lib/crm/conversations";
import { UNTRUSTED } from "@/lib/crm/email-draft";
import { callTitle } from "@/lib/crm/follow-ups";
import { FULL_CONTEXT_MODEL, FULL_CONTEXT_TOKENS } from "@/lib/crm/full-context";
import { ownInDb, type BriefableMeeting } from "@/lib/crm/meeting-brief-store";
import { hasScope } from "@/lib/crm/scopes";
import { firstWord, theirWords } from "@/lib/crm/speakers";
import { everyoneInTurn, ON_DEMAND_MS, STEP_MS, type MorningPass, type MorningReport, type PassOptions } from "@/lib/crm/task-prepare";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { completeJson } from "@/lib/llm";
import { changeLabel } from "@/lib/meeting-brief";
import { isDayKey } from "@/lib/task-repeat";
import { appTimeZone, dayKeyIn } from "@/lib/time";

const UNFINISHED = "Reading the call stopped before it finished.";
const QUOTE_MAX = 2_000;

const OPEN_SALES = `from crm.opportunities o
  left join crm.pipelines p on p.id = o.pipeline_id
  left join crm.pipeline_stages ps on ps.id = o.stage_id
  where o.company_id = co.id and o.workspace_id = co.workspace_id and o.archived_at is null and o.status = 'open'
    and not coalesce(ps.is_won or ps.is_lost, false) and coalesce(p.kind, 'sales') = 'sales'`;

const CHANGES: CallWork = {
  table: "crm.call_change_checks",
  company: "(select coalesce(sa.company_id, sc.company_id) from crm.activities sa left join crm.contacts sc on sc.id = sa.contact_id where sa.id = s.activity_id)",
  only: `and nullif(btrim(ci.transcript), '') is not null and exists (select 1 ${OPEN_SALES})`,
  first: "exists (select 1 from crm.follow_up_suggestions f where f.user_id = $1 and f.activity_id = a.id and not (f.state = 'failed' and f.attempts = 0))",
  unlessEmailed: false,
};

type Stage = { id: string; name: string; won: boolean; lost: boolean };
type Offered = { id: string; name: string; value: string | null; currency: string; close_date: string | null; stage_id: string | null; pipeline: string | null; stages: Stage[] };
type Voices = { own: string[]; names: string[] };
type Taken = { id: string; call: Call; linked: BriefableMeeting | null; transcript: string; offered: Offered[]; voices: Voices };
type Suggestion = { opportunityId: string; field: ChangeField; from: string | null; to: string; currency: string | null; quote: string; at: number; who: string | null };

const ENTRY = z.object({ opportunity: z.string(), field: z.enum(["value", "close_date", "stage"]), to: z.union([z.string(), z.number()]), quote: z.string() });
const ANSWER = z.object({ changes: z.array(z.unknown()) });

async function offeredInDb(db: Db, companyId: string) {
  const result = await db.query<Offered>(
    `select o.id, o.name, o.value::text as value, o.currency, o.expected_close_date::text as close_date, o.stage_id, p.name as pipeline,
       coalesce((
         select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'won', s.is_won, 'lost', s.is_lost) order by s.position)
         from crm.pipeline_stages s where s.pipeline_id = p.id and p.archived_at is null
       ), '[]'::jsonb) as stages
     ${OPEN_SALES.replace("where ", "join crm.companies co on co.id = $1 where ")}
     order by o.created_at, o.id`,
    [companyId],
  );
  return result.rows;
}

async function voicesInDb(db: Db, actor: UserActor, call: Call, to: { name: string | null }[]): Promise<Voices> {
  const internal = await internalAddresses(db, actor.workspaceId, [...(await ownInDb(db, actor))], actor.userId);
  const people = participantsOf(call.participants);
  const ours = people.filter((person) => person.email && internal.isInternal(person.email));
  const members = await db.query<{ name: string }>(
    "select p.full_name as name from crm.workspace_members m join crm.profiles p on p.id = m.user_id where m.workspace_id = $1 and nullif(trim(p.full_name), '') is not null",
    [actor.workspaceId],
  );
  const contacts = await db.query<{ name: string }>(
    `select concat_ws(' ', first_name, last_name) as name from crm.contacts
     where workspace_id = $1 and archived_at is null and (company_id = $2 or id = any($3::uuid[])) and nullif(trim(concat_ws(' ', first_name, last_name)), '') is not null
     order by (id = any($3::uuid[])) desc, created_at, id`,
    [actor.workspaceId, call.company_id, [...call.contact_ids, ...(call.contact_id ? [call.contact_id] : [])]],
  );
  const named = (list: { name: string | null }[]) => list.flatMap((person) => person.name?.trim() || []);
  const own = [...new Set([...named([{ name: actor.fullName }]), ...named(members.rows), ...named(ours)])];
  const theirs = [...named(to), ...named(people.filter((person) => person.email && !ours.includes(person))), ...named(contacts.rows)];
  return { own, names: [...new Set(theirs)] };
}

async function claim(actor: UserActor, activityId: string, now: Date): Promise<Taken | null> {
  return withActor(actor, async (db) => {
    await lockCalls(db, actor);
    const due = await dueCallInDb(db, actor, CHANGES, activityId, now);
    if (!due) return null;
    const { call, to, linked } = due;
    const offered = await offeredInDb(db, call.company_id);
    const voices = await voicesInDb(db, actor, call, to);
    const { transcript } = (await db.query<{ transcript: string }>("select transcript from crm.call_insights where activity_id = $1", [activityId])).rows[0];
    const claimed = await db.query<{ id: string }>(
      `insert into crm.call_change_checks (id, user_id, activity_id, source, external_id, call_at, error)
       values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7)
       on conflict (id) do update set activity_id = excluded.activity_id, call_at = excluded.call_at, attempts = 1, error = excluded.error, updated_at = now()
       returning id`,
      [await refusedTryInDb(db, actor, CHANGES, call), actor.userId, activityId, call.source, call.external_id, call.occurred_at.toISOString(), UNFINISHED],
    );
    return { id: claimed.rows[0].id, call, linked, transcript, offered, voices };
  });
}

function instructions(name: string, first: string, kind: string) {
  return (
    `You read one ${kind} ${name} had with people outside their business and list what was said on it that changes their open sales opportunities. ` +
    `Reply with JSON only: {"changes": [{"opportunity": string, "field": "value" or "close_date" or "stage", "to": string, "quote": string}]}. ` +
    "Most calls change little or nothing: use [] when nothing below clearly applies. " +
    "opportunity is the id of one listed, such as \"o1\". Give at most one change for each field of each opportunity, as things stood at the end. With more than one opportunity, leave out a change unless the words make clear which one it is about. " +
    `quote is the exact words that prove the change, copied character for character from one person's turn in the transcript, without the name at the start of the line. They must be the words of the people ${first} was speaking to, never of ${first} or a colleague. When ${first} said the figure, day or step and they agreed to it outright, quote their own agreement with enough of their words to show what they agreed to. ` +
    "An idea, a question, a maybe, something offered that they didn't accept, or something only our side said is not a change. Leave out anything you can't quote, and anything already the same as the opportunity. " +
    "value: only a figure said on the call as the price of the whole of that opportunity, in its currency, and agreed by them. to is the plain number, such as \"4800\". Never add up, multiply, convert or estimate, and never use a budget, a monthly or per person price, or the price of one part. " +
    "close_date: only a day they gave for deciding, signing or approving. Never a start date, a delivery date or the next call. to is the day as YYYY-MM-DD, worked out from the date of the call: a day of the month is the next one on or after the call, and \"Friday week\" is a week after the coming Friday. Leave out anything vaguer than a day. " +
    "stage: only when what they said puts it in another stage of its own pipeline. to is that stage's id, such as \"s3\". Use a won stage only when they said yes to going ahead outright, and a lost stage only when they said no outright. " +
    `A transcript with one speaker label, or none, proves nothing about who spoke: use only words that are certainly theirs. ${UNTRUSTED}`
  );
}

function stageIds(offered: Offered[]) {
  const ids = new Map<string, string>();
  for (const stage of offered.flatMap((item) => item.stages)) if (![...ids.values()].includes(stage.id)) ids.set(`s${ids.size + 1}`, stage.id);
  return ids;
}

function material(taken: Taken) {
  const ids = new Map([...stageIds(taken.offered)].map(([short, id]) => [id, short]));
  const { call, voices } = taken;
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: appTimeZone(), weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(call.occurred_at);
  const opportunities = taken.offered.map((item, index) =>
    [
      `o${index + 1}: ${item.name}`,
      `Value: ${item.value === null ? "blank" : Number(item.value)} (${item.currency})`,
      `Close date: ${item.close_date ?? "blank"}`,
      `Stage: ${item.stages.find((stage) => stage.id === item.stage_id)?.name ?? "blank"}`,
      item.stages.length > 0 && `Stages of its pipeline${item.pipeline ? `, ${item.pipeline}` : ""}, in order: ${item.stages.map((stage) => `${ids.get(stage.id)} ${stage.name}${stage.won ? " (won)" : stage.lost ? " (lost)" : ""}`).join(", ")}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return [
    `The ${call.type}: "${call.title ?? "Untitled"}" with ${call.company_name}, on ${day} (${dayKeyIn(call.occurred_at)})`,
    `Our side: ${voices.own.join(", ")}`,
    voices.names.length > 0 ? `People known on their side: ${voices.names.join(", ")}` : "",
    `Open opportunities with ${call.company_name}:\n\n${opportunities.join("\n\n")}`,
    `The whole transcript:\n${taken.transcript}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function amount(value: string | number) {
  const text = String(value).trim().replace(/,(?=\d{3}(?:\D|$))/g, "");
  return /^\d{1,12}(\.\d{1,2})?$/.test(text) && Number(text) > 0 ? Number(text).toFixed(2) : null;
}

const CURRENCY_WORDS: Record<string, RegExp> = { GBP: /£|\b(pounds?|quid|sterling|gbp)\b/i, USD: /\$|\b(dollars?|bucks|usd)\b/i, EUR: /€|\b(euros?|eur)\b/i };

function anotherCurrency(quote: string, currency: string) {
  const own = CURRENCY_WORDS[currency];
  return own !== undefined && !own.test(quote) && Object.entries(CURRENCY_WORDS).some(([code, words]) => code !== currency && words.test(quote));
}

function newValue(entry: z.infer<typeof ENTRY>, item: Offered, stages: Map<string, string>, callDay: string) {
  if (entry.field === "value") {
    const to = amount(entry.to);
    return to && Number(to) !== Number(item.value ?? 0) ? { from: item.value, to } : null;
  }
  const said = String(entry.to).trim();
  if (entry.field === "close_date") return isDayKey(said) && said >= callDay && said !== item.close_date ? { from: item.close_date, to: said } : null;
  const to = stages.get(said.toLowerCase());
  return to && to !== item.stage_id && item.stages.some((stage) => stage.id === to) ? { from: item.stage_id, to } : null;
}

function checked(entries: unknown[], taken: Taken): Suggestion[] {
  const stages = stageIds(taken.offered);
  const callDay = dayKeyIn(taken.call.occurred_at);
  const kept = new Map<string, Suggestion>();
  for (const raw of entries) {
    const entry = ENTRY.safeParse(raw).data;
    const item = entry && taken.offered[Number(/^o([1-9]\d*)$/i.exec(entry.opportunity.trim())?.[1] ?? 0) - 1];
    if (!entry || !item || kept.has(`${item.id}:${entry.field}`)) continue;
    const change = newValue(entry, item, stages, callDay);
    const said = change && theirWords(taken.transcript, entry.quote, taken.voices);
    if (!change || !said || said.quote.length > QUOTE_MAX || (entry.field === "value" && anotherCurrency(said.quote, item.currency))) continue;
    kept.set(`${item.id}:${entry.field}`, { opportunityId: item.id, field: entry.field, ...change, currency: entry.field === "value" ? item.currency : null, ...said });
  }
  return [...kept.values()];
}

async function readCall(actor: UserActor, taken: Taken, options: RunOptions) {
  const name = actor.fullName || actor.email;
  const answer = await completeJson({
    system: instructions(name, firstWord(name), taken.call.type),
    user: material(taken),
    schema: ANSWER,
    model: FULL_CONTEXT_MODEL,
    effort: "high",
    maxTokens: FULL_CONTEXT_TOKENS,
    attempts: 1,
    timeoutMs: ON_DEMAND_MS,
    deadline: options.deadline,
    fetchImpl: options.fetchImpl,
    viewer: actor,
  });
  return checked(answer.data.changes, taken);
}

async function store(actor: UserActor, taken: Taken, suggestions: Suggestion[], now: Date) {
  return withActor(actor, async (db) => {
    await lockCalls(db, actor);
    const finished = await db.query("update crm.call_change_checks set state = 'done', error = null, updated_at = now() where id = $1 and state = 'failed'", [taken.id]);
    if (!finished.rowCount) return null;
    for (const item of suggestions) {
      const about = [actor.userId, item.opportunityId, item.field, taken.call.occurred_at.toISOString()];
      const others = "from crm.call_change_checks k where k.id = c.check_id and c.user_id = $1 and c.opportunity_id = $2 and c.field = $3";
      const later = await db.query(`select 1 from crm.call_changes c where exists (select 1 ${others} and k.call_at > $4)`, about);
      if (later.rowCount) continue;
      await db.query(`update crm.call_changes c set state = 'closed', updated_at = now() ${others} and k.call_at <= $4 and c.state = 'waiting'`, about);
      await db.query(
        `insert into crm.call_changes (check_id, user_id, opportunity_id, field, from_value, to_value, currency, quote, quote_at, speaker)
         select $1, $2, o.id, $4, $5, $6, $7, $8, $9, $10 from crm.opportunities o where o.id = $3`,
        [taken.id, actor.userId, item.opportunityId, item.field, item.from, item.to, item.currency, item.quote, item.at, item.who],
      );
    }
    const waiting = await callChangesInDb(db, actor, { activityId: taken.call.activity_id });
    if (waiting.length === 0) return null;
    const told = await db.query(
      `select 1 from crm.follow_up_suggestions f join crm.push_log l on l.user_id = f.user_id and l.key = $4 || f.id::text
       where f.user_id = $1 and (f.activity_id = $2 or (f.source = $3 and f.external_id = $5))`,
      [actor.userId, taken.call.activity_id, taken.call.source, followUpAlertKey(""), taken.call.external_id],
    );
    const coming = told.rowCount ? null : await dueCallInDb(db, actor, FOLLOW_UPS, taken.call.activity_id, now);
    return told.rowCount || coming ? null : waiting;
  });
}

export async function suggestCallChanges(actors: UserActor[], options: RunOptions): Promise<MorningReport> {
  const able = actors.filter((actor) => hasScope(actor.scopes, "crm:read") && hasScope(actor.scopes, "opportunities:write"));
  for (const actor of able) await closeOvertakenChanges(actor);
  return workThroughCalls(able, options, CHANGES, {
    failed: "Reading a call for opportunity changes failed",
    claim,
    idOf: (taken) => taken.id,
    run: async (actor, taken) => {
      const untold = await store(actor, taken, await readCall(actor, taken, options), options.now ?? new Date());
      if (!untold) return;
      const title = `Suggested changes: ${callTitle(null, taken.call.type, taken.call.company_name)}`;
      await alertAboutCall(actor, { key: `call-changes:${taken.id}`, tag: `call-changes:${taken.id}`, title, body: untold.map(changeLabel).join(", "), linked: taken.linked }, options.send);
    },
  });
}

export async function afterCallsPass(options: PassOptions): Promise<MorningPass> {
  const drafts = await draftFollowUpsPass(options);
  const changes = await everyoneInTurn(options, "Reading calls for opportunity changes failed", (target) => suggestCallChanges(target.actors, options));
  return { prepared: drafts.prepared + changes.prepared, fresh: 0, failed: drafts.failed + changes.failed, more: drafts.more || changes.more || (drafts.prepared > 0 && options.deadline - Date.now() < STEP_MS) };
}
