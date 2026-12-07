import { AUTO_ADD_LABELS, CHANNEL_TAGS, campaignResults, percent } from "@/lib/campaigns/format";
import { PROVIDER_NAMES } from "@/lib/campaigns/types";
import type { CampaignDetail, CampaignNote, CampaignResults, SequenceStep, StatKey } from "@/lib/campaigns/types";
import { brandOrEmpty } from "@/lib/crm/brand";
import { campaignOptions, getCampaign, listCampaignNotes, listLiveResults } from "@/lib/crm/campaigns";
import { withActor } from "@/lib/crm/context";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { MODEL_WINDOW_CHARS } from "@/lib/llm";
import { stripQuoted } from "@/lib/mail/format";
import { dayKeyIn } from "@/lib/time";

const BRIEF_CHARS = MODEL_WINDOW_CHARS - 20_000;
const NOTES_SHARE = 0.3;
const PEOPLE_MAX = 1000;
const TITLES_MAX = 100;
const SAME_MESSAGE_MS = 120_000;

const RESULT_LABELS: [StatKey, string][] = [
  ["leads", "people in the campaign"],
  ["contacted", "contacted"],
  ["invites", "invites sent"],
  ["accepted", "accepted the invite"],
  ["messages", "messages sent after accepting"],
  ["sent", "emails sent"],
  ["opened", "opened"],
  ["replied", "replied"],
  ["interested", "marked interested by HeyReach"],
  ["positive", "positive replies"],
  ["bounced", "bounced"],
  ["unsubscribed", "unsubscribed"],
];

type Message = { prospect_id: string; direction: "inbound" | "outbound"; subject: string | null; body: string; sent_at: Date; automatic: boolean; channel: "email" | "linkedin" };
type Person = { id: string; name: string; title: string | null; company: string | null; category: string | null; in_orbit: boolean; replied: boolean; meetings: number };
type Outcome = { name: string; status: string; stage: string | null; value: string | null; currency: string; person: string };

function day(value: Date | string) {
  return dayKeyIn(new Date(value));
}

export function resultsLine(results: CampaignResults) {
  return RESULT_LABELS.flatMap(([key, label]) => (results[key] === undefined ? [] : [`${results[key]} ${label}`])).join(", ");
}

function rates(results: CampaignResults, linkedin: boolean) {
  const pairs =
    linkedin && results.contacted === undefined
      ? [[percent(results.accepted, results.invites), "of invites accepted"]]
      : [
          [percent(linkedin ? results.accepted : results.opened, results.contacted), linkedin ? "of people contacted accepted" : "of people contacted opened"],
          [percent(results.replied, results.contacted), "of people contacted replied"],
        ];
  return pairs
    .filter(([value]) => value)
    .map((pair) => pair.join(" "))
    .join(", ");
}

function stepKey(step: SequenceStep) {
  return `${step.step}${step.variant ?? ""}`;
}

function stepText(step: SequenceStep) {
  return [step.subject, step.body].filter(Boolean).join("\n") || "No text";
}

export function changedSteps(before: SequenceStep[], now: SequenceStep[]) {
  const earlier = new Map(before.map((step) => [stepKey(step), step]));
  const current = new Map(now.map((step) => [stepKey(step), step]));
  const lines: string[] = [];
  for (const [key, step] of earlier) {
    const next = current.get(key);
    if (!next) lines.push(`Step ${key} was removed. It said: ${stepText(step)}`);
    else if (stepText(step) !== stepText(next)) lines.push(`Step ${key} was rewritten. It used to say: ${stepText(step)}`);
    else if ((step.delayDays ?? 0) !== (next.delayDays ?? 0)) lines.push(`Step ${key} now waits ${next.delayDays ?? 0} days, not ${step.delayDays ?? 0}.`);
  }
  for (const key of current.keys()) if (!earlier.has(key)) lines.push(`Step ${key} was added.`);
  return lines;
}

function stepsSection(campaign: CampaignDetail) {
  if (campaign.sequence.length === 0) return "No steps.";
  const linkedin = campaign.channel === "linkedin";
  const versions = new Set(campaign.sequence.filter((step) => step.variant).map((step) => step.step));
  const lines = campaign.sequence.map((step) => {
    const stats = campaign.stepStats.find((item) => item.step === step.step && (item.variant ?? null) === (step.variant ?? null));
    const counts = stats && (!linkedin || step.body) && !(linkedin && versions.has(step.step)) ? (linkedin ? `, sent to ${stats.sent}` : `, sent ${stats.sent}, opened ${stats.opened}, replied ${stats.replied}`) : "";
    const wait = step.delayDays ? `, ${step.delayDays} ${step.delayDays === 1 ? "day" : "days"} after the one before` : "";
    return `Step ${stepKey(step)}${wait}${counts}:\n${stepText(step)}`;
  });
  if (linkedin && versions.size > 0) lines.push("Orbit doesn't know which version most people were sent, so results can't be split by version. The conversations show it for people who accepted.");
  return lines.join("\n\n");
}

function settingsSection(campaign: CampaignDetail) {
  const recent = campaign.days.slice(-7).reduce((sum, item) => sum + item.sent, 0);
  return [
    `Status: ${campaign.status}`,
    `Steps are edited in ${PROVIDER_NAMES[campaign.provider]}, not Orbit${campaign.provider === "heyreach" ? ", and the campaign has to be paused first" : ""}. Orbit doesn't know whether people who have already finished would get a new step.`,
    campaign.capacity
      ? `Senders: ${campaign.capacity.senders}, with limits of ${campaign.capacity.invites ?? "unknown"} invites and ${campaign.capacity.messages ?? "unknown"} messages a day, shared with every other campaign they send`
      : null,
    `${campaign.channel === "linkedin" ? "Invites" : "Emails"} sent in the last 7 days: ${recent}`,
    campaign.stats.notEnrolled !== undefined ? `Waiting to start: ${campaign.stats.notEnrolled}` : campaign.stats.notStarted !== undefined ? `Waiting to start: ${campaign.stats.notStarted}` : null,
    `People are added to Orbit as contacts: ${AUTO_ADD_LABELS[campaign.autoAdd].toLowerCase()}`,
    campaign.syncedAt ? `Last synced: ${day(campaign.syncedAt)}` : "Never synced",
    campaign.syncError ? `Sync problem: ${campaign.syncError}` : null,
    ...campaign.briefs.map((item) => `Variable ${item.name}: ${item.brief || "no brief"}`),
  ]
    .filter(Boolean)
    .join("\n");
}

function weeksSection(campaign: CampaignDetail) {
  const weeks: string[] = [];
  for (let end = campaign.days.length; end > 0; end -= 7) {
    const days = campaign.days.slice(Math.max(0, end - 7), end);
    const total = (key: "sent" | "accepted" | "replied") => days.reduce((sum, item) => sum + (item[key] ?? 0), 0);
    const accepted = campaign.channel === "linkedin" ? `, ${total("accepted")} accepted` : "";
    weeks.push(`${days[0].day} to ${days[days.length - 1].day}: ${total("sent")} ${campaign.channel === "linkedin" ? "invites" : "emails"}${accepted}, ${total("replied")} replies`);
  }
  while (weeks.length > 1 && / 0 (invites|emails)(, 0 accepted)?, 0 replies$/.test(weeks[weeks.length - 1])) weeks.pop();
  return weeks.join("\n");
}

function othersSection(campaign: CampaignDetail, live: Awaited<ReturnType<typeof listLiveResults>>) {
  return live
    .filter((item) => item.id !== campaign.id)
    .map((item) => {
      const results = campaignResults(item);
      return `${item.name}: ${[resultsLine(results), rates(results, item.channel === "linkedin")].filter(Boolean).join("; ") || "no results yet"}`;
    })
    .join("\n");
}

function notesSection(notes: CampaignNote[], campaign: CampaignDetail, budget: number) {
  const shown: string[] = [];
  let used = 0;
  for (const [index, note] of notes.entries()) {
    const changes = index === 0 ? changedSteps(note.steps, campaign.sequence) : [];
    const text = [
      `${day(note.createdAt)}: ${note.title}`,
      note.body,
      `Results then: ${resultsLine(note.results) || "none"}`,
      index === 0 ? (changes.length > 0 ? `Steps changed since this note:\n${changes.join("\n")}` : "No steps have changed since this note.") : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (used + text.length > budget) continue;
    used += text.length;
    shown.push(text);
  }
  if (shown.length < notes.length) shown.push(`${notes.length - shown.length} more notes didn't fit here.`);
  return shown.join("\n\n");
}

function personLine(person: Person) {
  const facts = [person.title, person.company].filter(Boolean).join(", ");
  return facts ? `${person.name} (${facts})` : person.name;
}

function onePerPerson(people: Person[]) {
  const seen = new Set<string>();
  return people.filter((person) => {
    if (!person.company || person.name === "Unnamed") return true;
    const key = `${person.name}|${person.company}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function flat(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function withoutRepeats(messages: Message[]) {
  return messages.filter(
    (message, index) =>
      !messages
        .slice(0, index)
        .some((earlier) => earlier.direction === message.direction && flat(earlier.body) === flat(message.body) && message.sent_at.getTime() - earlier.sent_at.getTime() < SAME_MESSAGE_MS),
  );
}

function conversation(person: Person, messages: Message[]) {
  const lines = withoutRepeats(messages).map((message) => {
    const text = message.channel === "email" ? stripQuoted(message.body) || message.body : message.body;
    const who = message.direction === "inbound" ? (message.automatic ? "Them (automatic)" : "Them") : "Us";
    return `${day(message.sent_at)} ${who}: ${[message.subject, text.trim()].filter(Boolean).join(" | ")}`;
  });
  const facts = [person.category ? `labelled ${person.category}` : null, person.in_orbit ? "in Orbit as a contact" : "not in Orbit", person.meetings > 0 ? `${person.meetings} calls or meetings logged` : null].filter(Boolean).join(", ");
  return `${personLine(person)}; ${facts}\n${lines.join("\n") || "The reply's text isn't in Orbit."}`;
}

async function readPeople(db: Db, workspaceId: string, campaignId: string) {
  const people = await db.query<Person>(
    `select * from (
       select p.id,
              coalesce(nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), ''), nullif(btrim(concat_ws(' ', p.lead->>'firstName', p.lead->>'lastName')), ''), 'Unnamed') as name,
              coalesce(nullif(btrim(c.job_title), ''), nullif(btrim(p.lead->>'title'), '')) as title,
              coalesce(co.name, nullif(btrim(p.lead->>'companyName'), '')) as company,
              p.category,
              p.contact_id is not null as in_orbit,
              (p.replied_at is not null or exists (select 1 from crm.campaign_messages m where m.prospect_id = p.id and m.direction = 'inbound')) as replied,
              exists (select 1 from crm.campaign_events e where e.prospect_id = p.id and e.kind = 'invite_accepted') as accepted,
              case when p.contact_id is null then 0 else (
                select count(*)::int from crm.activities a
                where a.workspace_id = p.workspace_id and a.contact_id = p.contact_id and a.archived_at is null and a.type in ('call', 'meeting') and a.occurred_at >= p.created_at
              ) end as meetings,
              coalesce(p.last_event_at, p.created_at) as latest
       from crm.campaign_prospects p
       left join crm.contacts c on c.id = p.contact_id
       left join crm.companies co on co.id = coalesce(p.company_id, c.company_id)
       where p.campaign_id = $1 and p.workspace_id = $2 and p.last_event_at is not null
     ) found
     where found.replied or found.accepted
     order by found.replied desc, found.latest desc, found.id
     limit $3`,
    [campaignId, workspaceId, PEOPLE_MAX],
  );
  const replied = people.rows.filter((person) => person.replied).map((person) => person.id);
  const messages = await db.query<Message>(
    `select m.prospect_id, m.direction, m.subject, m.body, m.sent_at, m.automatic, m.channel
     from crm.campaign_messages m
     where m.workspace_id = $1 and m.prospect_id = any($2::uuid[]) and coalesce(m.send_state, 'sent') <> 'failed'
     order by m.sent_at, m.created_at`,
    [workspaceId, replied],
  );
  const titles = await db.query<{ title: string; count: number }>(
    `select coalesce(nullif(btrim(c.job_title), ''), nullif(btrim(p.lead->>'title'), ''), 'No job title') as title, count(*)::int as count
     from crm.campaign_prospects p
     left join crm.contacts c on c.id = p.contact_id
     where p.campaign_id = $1 and p.workspace_id = $2
       and exists (select 1 from crm.campaign_events e where e.prospect_id = p.id and e.kind in ('sent', 'invite_sent', 'message_sent', 'inmail_sent'))
     group by 1
     order by 2 desc, 1
     limit $3`,
    [campaignId, workspaceId, TITLES_MAX],
  );
  const outcomes = await db.query<Outcome>(
    `select distinct on (o.id) o.name, o.status, s.name as stage, o.value, o.currency,
            coalesce(nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), ''), nullif(btrim(concat_ws(' ', p.lead->>'firstName', p.lead->>'lastName')), ''), 'Unnamed') as person
     from crm.campaign_prospects p
     left join crm.contacts c on c.id = p.contact_id
     join crm.opportunities o on o.workspace_id = p.workspace_id and o.archived_at is null
       and (o.primary_contact_id = p.contact_id or o.company_id = coalesce(p.company_id, c.company_id))
     join crm.pipelines l on l.id = o.pipeline_id and l.kind = 'sales'
     left join crm.pipeline_stages s on s.id = o.stage_id
     where p.campaign_id = $1 and p.workspace_id = $2
       and exists (
         select 1 from crm.campaign_events e
         where e.prospect_id = p.id and e.kind in ('sent', 'invite_sent', 'message_sent', 'inmail_sent', 'replied') and e.occurred_at <= o.created_at
       )
     order by o.id, (o.primary_contact_id = p.contact_id) desc nulls last`,
    [campaignId, workspaceId],
  );
  return { people: people.rows, messages: messages.rows, titles: titles.rows, outcomes: outcomes.rows };
}

function fitted(items: string[], budget: number, separator: string, noun: string) {
  const shown: string[] = [];
  let used = 0;
  for (const item of items) {
    if (used + item.length + separator.length > budget) continue;
    used += item.length + separator.length;
    shown.push(item);
  }
  const left = items.length - shown.length;
  if (left > 0) shown.push(`${left} more ${noun} didn't fit here.`);
  return shown.join(separator);
}

export async function campaignBrief(actor: UserActor, campaignId: string): Promise<{ campaign: CampaignDetail; details: string }> {
  const campaign = await getCampaign(actor, campaignId);
  const notes = await listCampaignNotes(actor, campaign.id);
  const live = await listLiveResults(actor, campaign.channel);
  const brand = await brandOrEmpty(actor);
  const found = await withActor(actor, (db) => readPeople(db, actor.workspaceId, campaign.id));
  const linkedin = campaign.channel === "linkedin";
  const results = campaignResults(campaign);
  const byPerson = new Map<string, Message[]>();
  for (const message of found.messages) byPerson.set(message.prospect_id, [...(byPerson.get(message.prospect_id) ?? []), message]);
  const people = onePerPerson(found.people);
  const replied = people.filter((person) => person.replied);
  const quiet = people.filter((person) => !person.replied);
  const section = (title: string, text: string) => (text ? `## ${title}\n${text}` : "");
  const fixed = [
    `# ${campaign.name || "Untitled campaign"} (${CHANNEL_TAGS[campaign.channel]})`,
    section("Goal", campaign.goal || "No goal has been set for this campaign."),
    section("What we sell", brand.whatYouSell),
    section("Our ideal customer", brand.whoItsFor),
    section("Results so far", [resultsLine(results) || "None yet.", rates(results, linkedin)].filter(Boolean).join("\n")),
    section("By week, newest first", weeksSection(campaign)),
    section("Steps as they are now", stepsSection(campaign)),
    section("Settings", settingsSection(campaign)),
    section(
      "Opportunities opened after we contacted someone",
      found.outcomes.map((item) => `${item.name}: ${[item.status, item.stage, item.value ? `${item.value} ${item.currency}` : null].filter(Boolean).join(", ")} (from ${item.person})`).join("\n") || "None linked to these people in Orbit.",
    ),
    section("Our other live campaigns on this channel", othersSection(campaign, live)),
    section("Job titles of the people contacted", found.titles.map((item) => `${item.title}: ${item.count}`).join("\n")),
  ].filter(Boolean);
  const room = Math.max(0, BRIEF_CHARS - fixed.join("\n\n").length);
  const earlier = notesSection(notes, campaign, room * NOTES_SHARE);
  const talks = fitted(replied.map((person) => conversation(person, byPerson.get(person.id) ?? [])), (room - earlier.length) * 0.8, "\n\n", "conversations");
  const silent = fitted(quiet.map(personLine), room - earlier.length - talks.length - 200, "\n", "people");
  const details = [
    ...fixed,
    section("Everyone who replied, newest first", talks || "Nobody has replied yet."),
    linkedin ? section("Accepted but haven't replied", silent) : "",
    section("Earlier notes, newest first", earlier || "None."),
  ]
    .filter(Boolean)
    .join("\n\n");
  return { campaign, details };
}

export async function findLiveCampaigns(actor: UserActor, input: { channel: "email" | "linkedin" | null; campaignIds: string[] }) {
  const live = await campaignOptions(actor, { live: true });
  return live
    .filter((item) => (!input.channel || item.channel === input.channel) && (input.campaignIds.length === 0 || input.campaignIds.includes(item.id)))
    .map((item) => ({ type: "campaign" as const, id: item.id, name: item.name || "Untitled campaign", channel: item.channel }));
}
