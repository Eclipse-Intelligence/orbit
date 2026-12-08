import { z } from "zod";
import { quoteRange } from "@/lib/ai-fields/quotes";
import { brandOrEmpty, brandWriterNote } from "@/lib/crm/brand";
import { withActor } from "@/lib/crm/context";
import { UNTRUSTED } from "@/lib/crm/email-draft";
import { CrmError, notFound, notSetUp } from "@/lib/crm/errors";
import { followUpForCallInDb } from "@/lib/crm/follow-ups";
import { FULL_CONTEXT_MODEL, FULL_CONTEXT_TOKENS, fullContext, withSourceIds, withWholeContext, type CitedSource, type ContextSection } from "@/lib/crm/full-context";
import { companyHref, contactHref } from "@/lib/crm/hrefs";
import { unbriefedBetween, briefableMeeting, currentBasis, isStale, type BriefableMeeting, type CurrentBasis, type Guest, type GuestRecord } from "@/lib/crm/meeting-brief-store";
import { callsOfMeetingsInDb } from "@/lib/crm/meeting-calls";
import { normalizeCompanyName } from "@/lib/crm/normalize";
import { aboutWriterNote, getPersonalContext } from "@/lib/crm/personal-context";
import { assertScope, hasScope } from "@/lib/crm/scopes";
import {
  aiReady,
  CLAIM_SECONDS,
  everyoneInTurn,
  ON_DEMAND_MS,
  prepareAllowed,
  STEP_MS,
  taskPrepareSettings,
  WRITE_MS,
  type MorningReport,
  type PassOptions,
} from "@/lib/crm/task-prepare";
import type { UserActor } from "@/lib/crm/types";
import { actorForWorkspace } from "@/lib/crm/workspaces";
import { completeJson, LlmError, refusedByGateway } from "@/lib/llm";
import { clean, today } from "@/lib/mail/ai";
import { mailFullWhen, visibleText } from "@/lib/mail/format";
import type { BriefContent, BriefPerson, BriefSource, MeetingAfter, MeetingBriefView } from "@/lib/meeting-brief";
import { mindcaseConfigured } from "@/lib/mindcase";
import { openLink, safeOpenTarget } from "@/lib/open-link";
import { socialLookup } from "@/lib/social-lookup";
import { appTimeZone, zonedParts } from "@/lib/time";
import { writingStyle } from "@/lib/writing-style";

const WATCHED_MS = 90 * 24 * 60 * 60_000;
const AHEAD_MS = 45 * 60_000;
const POSTS_KEPT_MS = 24 * 60 * 60_000;
const POSTS_MS = 60_000;
const POSTS_AT_ONCE = 4;
const SAME_MEETING_MS = 2 * 60 * 60_000;
const PERSONAL_PAGES = ["/mail", "/calendar", "/docs/daily", "/settings/memory"];
const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const CITED = z.object({ text: z.string(), source: z.string().nullish() });
const SUMMARY = z.object({ text: z.string(), sources: z.array(z.string()) });
const PERSON = z.object({
  guest: z.string(),
  metBefore: z.boolean().nullish(),
  role: z.string().nullish(),
  roleSource: z.string().nullish(),
  note: z.string().nullish(),
  source: z.string().nullish(),
});
const QUESTION = z.object({ field: z.string(), question: z.string() });
const CONCERN = z.object({ quote: z.string(), who: z.string().nullish(), source: z.string().nullish() });
const PARTS = ["summary", "people", "youOwe", "theyOwe", "questions", "concerns", "mentions"];

function usable<T>(schema: z.ZodType<T>, entries: unknown): T[] {
  return (Array.isArray(entries) ? entries : []).flatMap((entry) => {
    const read = schema.safeParse(entry);
    return read.success ? [read.data] : [];
  });
}

const ANSWER = z
  .record(z.string(), z.unknown())
  .refine((reply) => PARTS.some((part) => Array.isArray(reply[part])), "No part of a brief in the reply.")
  .transform((reply) => ({
    summary: usable(SUMMARY, reply.summary),
    people: usable(PERSON, reply.people),
    youOwe: usable(CITED, reply.youOwe),
    theyOwe: usable(CITED, reply.theyOwe),
    questions: usable(QUESTION, reply.questions),
    concerns: usable(CONCERN, reply.concerns),
    mentions: usable(CITED, reply.mentions),
  }));

type Answer = z.infer<typeof ANSWER>;
type RunOptions = { deadline: number; fetchImpl?: typeof fetch };
type Post = { url: string | null; posted: string | null; author: string | null; text: string | null };
type Known = { met: Map<string, Date>; own: string[]; namesakes: { id: string; name: string }[] };
type GuestFacts = Guest & { id: string; shown: string; record: GuestRecord | null; history: string | null; firstMeeting: boolean };

function capitalised(text: string) {
  return text && `${text[0].toUpperCase()}${text.slice(1)}`;
}

function firstWord(name: string) {
  return name.trim().split(/\s+/)[0];
}

function nameKey(name: string) {
  const plain = name.replace(/\([^)]*\)/g, " ").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "");
  return (plain.match(/[\p{L}\p{N}-]+/gu) ?? []).sort().join(" ");
}

function sameFullName(left: string, right: string) {
  const [short, long] = [nameKey(left).split(" "), nameKey(right).split(" ")].sort((a, b) => a.length - b.length);
  return short.length > 1 && short.every((word) => long.includes(word));
}

async function knownInDb(actor: UserActor, meeting: BriefableMeeting, current: CurrentBasis): Promise<Known> {
  return withActor(actor, async (db) => {
    const namesakes = await db.query<{ id: string; name: string }>(
      `select id, concat_ws(' ', first_name, last_name) as name from crm.contacts
       where workspace_id = $1 and archived_at is null and regexp_split_to_array(lower(concat_ws(' ', first_name, last_name)), '\\s+') && $2::text[]`,
      [actor.workspaceId, [...meeting.guests.map((guest) => guest.name ?? ""), ...current.records.map((person) => person.name)].flatMap((name) => name.toLowerCase().split(/[\s,()]+/).filter(Boolean))],
    );
    const met = await db.query<{ address: string; met_first: Date }>(
      "select address, met_first from crm.mail_known_addresses where user_id = $1 and address = any($2::text[]) and met_first is not null",
      [actor.userId, meeting.guests.map((guest) => guest.email)],
    );
    const own = await db.query<{ name: string }>(
      "select p.full_name as name from crm.workspace_members m join crm.profiles p on p.id = m.user_id where m.workspace_id = $1 and nullif(trim(p.full_name), '') is not null",
      [actor.workspaceId],
    );
    return { namesakes: namesakes.rows, met: new Map(met.rows.map((row) => [row.address, row.met_first])), own: own.rows.map((row) => row.name) };
  });
}

function counted(count: number, noun: string) {
  return count === 0 ? [] : [`${NUMBERS[count] ?? count} ${noun}${count === 1 ? "" : "s"}`];
}

function sentence(text: string) {
  return `${capitalised(text)}.`;
}

function historyOf(guest: Guest, record: GuestRecord | null, sources: CitedSource[], now: Date) {
  const past = sources.filter((source) => source.at && new Date(source.at) < now);
  const logged = past.filter((source) => (source.kind === "call" || source.kind === "meeting") && record && source.people?.includes(record.id));
  const calendar = past.filter(
    (source) => source.kind === "calendar" && source.people?.includes(guest.email) && !logged.some((entry) => Math.abs(Date.parse(entry.at!) - Date.parse(source.at!)) <= SAME_MEETING_MS),
  );
  const emails = past.filter((source) => source.kind === "email" && source.people?.includes(guest.email));
  const all = [...logged, ...calendar, ...emails].map((source) => source.at!).sort();
  const parts = [
    ...counted(logged.filter((source) => source.kind === "call").length, "call"),
    ...counted(logged.filter((source) => source.kind === "meeting").length + calendar.length, "meeting"),
    ...counted(emails.length, "email"),
  ];
  const listed = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  const first = all[0] ? new Date(all[0]) : null;
  const sameYear = first && zonedParts(first).year === zonedParts(now).year;
  const when = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: appTimeZone(), ...options, ...(sameYear ? {} : { year: "numeric" }) }).format(first!);
  const since = !first ? "" : all.length === 1 ? ` on ${when({ day: "numeric", month: "short" })}` : ` since ${when({ month: "long" })}`;
  return {
    text: [record?.main ? "Your main contact." : "", listed ? sentence(`${listed}${since}`) : ""].filter(Boolean).join(" ") || null,
    met: logged.length + calendar.length > 0,
    first,
  };
}

function guestFacts(meeting: BriefableMeeting, current: CurrentBasis, known: Known, sources: CitedSource[], now: Date): GuestFacts[] {
  return meeting.guests
    .filter((guest) => !guest.declined)
    .map((guest, index) => {
      const record = current.records.find((person) => person.email === guest.email) ?? null;
      const history = historyOf(guest, record, sources, now);
      const metAt = known.met.get(guest.email);
      const fullName = record?.name ?? guest.name ?? "";
      const namesake = !nameKey(fullName).includes(" ") || known.namesakes.some((contact) => contact.id !== record?.id && sameFullName(contact.name, fullName));
      const watched = meeting.startsAt.getTime() - meeting.watchedSince.getTime() >= WATCHED_MS && (!history.first || history.first >= meeting.watchedSince);
      return {
        ...guest,
        id: `g${index + 1}`,
        shown: record?.name ?? guest.name ?? guest.email,
        record,
        history: history.text,
        firstMeeting: watched && !namesake && !history.met && !(metAt && metAt < meeting.startsAt),
      };
    });
}

async function keptPosts(actor: UserActor, url: string) {
  const result = await withActor(actor, (db) =>
    db.query<{ found: { at: string; posts: Post[] } }>(
      `select posts -> $2::text as found from crm.meeting_briefs where user_id = $1 and posts ? $2::text
       order by posts -> $2::text ->> 'at' desc limit 1`,
      [actor.userId, url],
    ),
  );
  const found = result.rows[0]?.found;
  return found && Date.now() - Date.parse(found.at) < POSTS_KEPT_MS ? found.posts : null;
}

async function readPosts(actor: UserActor, eventId: string, url: string, options: RunOptions) {
  const kept = await keptPosts(actor, url);
  if (kept) return kept;
  if (!mindcaseConfigured()) return [];
  const result = await socialLookup(actor, "linkedin_posts", url, 5, { fetchImpl: options.fetchImpl, source: "meeting brief", deadline: options.deadline, wholePosts: true });
  const posts = ("posts" in result ? (result.posts as Post[]) : []).filter((post) => post.text);
  await withActor(actor, (db) =>
    db.query("update crm.meeting_briefs set posts = posts || jsonb_build_object($2::text, $3::jsonb) where event_id = $1", [eventId, url, JSON.stringify({ at: new Date().toISOString(), posts })]),
  );
  return posts;
}

async function postsSection(actor: UserActor, meeting: BriefableMeeting, current: CurrentBasis, options: RunOptions): Promise<ContextSection> {
  const people = current.records.filter((person) => person.linkedinUrl?.trim() && meeting.guests.some((guest) => guest.email === person.email && !guest.declined));
  const deadline = Math.min(options.deadline, Date.now() + POSTS_MS);
  const found = new Map<string, Post[]>();
  const waiting = [...people];
  const worker = async () => {
    for (let person = waiting.shift(); person && Date.now() < deadline; person = waiting.shift()) {
      try {
        found.set(person.id, await readPosts(actor, meeting.briefId, person.linkedinUrl!.trim(), { ...options, deadline }));
      } catch (error) {
        console.error("Reading LinkedIn posts for a brief failed", error instanceof Error ? error.message : error);
      }
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(Array.from({ length: POSTS_AT_ONCE }, worker)), new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))))]).finally(() => clearTimeout(timer));
  const posts = people.flatMap((person) => (found.get(person.id) ?? []).map((post) => ({ person, post })));
  return {
    title: "Recent LinkedIn posts by people coming to the meeting",
    items: posts.map(({ person, post }) => `${person.name} posted${post.posted ? `, ${post.posted}` : ""}:\n${post.text}`),
    sources: posts.map(({ post }) => ({
      kind: "post" as const,
      label: "LinkedIn",
      at: post.posted && !Number.isNaN(Date.parse(post.posted)) ? new Date(post.posted).toISOString() : null,
      href: post.url && /^https:\/\//.test(post.url) ? post.url : null,
    })),
  };
}

function inviteSection(meeting: BriefableMeeting): ContextSection {
  return {
    title: "The invite for this meeting",
    items: meeting.notes ? [meeting.notes] : [],
    sources: meeting.notes ? [{ kind: "calendar", label: "Invite", at: null, href: null }] : [],
  };
}

function systemPrompt(name: string, first: string, meeting: BriefableMeeting) {
  return (
    `You prepare ${name} for a meeting with people outside their business. Reply with JSON only: {"summary": [{"text": string, "sources": string[]}], "people": [{"guest": string, "metBefore": boolean, "role": string or null, "roleSource": string or null, "note": string or null, "source": string or null}], "youOwe": [{"text": string, "source": string}], "theyOwe": [{"text": string, "source": string}], "questions": [{"field": string, "question": string}], "concerns": [{"quote": string, "who": string, "source": string}], "mentions": [{"text": string, "source": string}]}. ` +
    "Every item in the material starts with its id on its own line, such as [s12]. A source is the id of the one item that says what you wrote, such as \"s12\". Anything without a real source is thrown away, so never guess an id, and never write ids inside text. " +
    `summary is the two to four short sentences ${first} needs most: what these people want from this meeting, where things stand and what is in the way. One entry for each sentence, with the ids it comes from. ` +
    "people has one entry for each guest listed, by guest id. metBefore is true when anything shows they have already met or spoken on a call with anyone from the business, or when you can't tell. role is their job only when the guest list gives none, in the exact words of roleSource. note is one short sentence on what matters about them for this meeting that the guest list doesn't already say, or null. " +
    `youOwe lists everything ${first} or the business promised them and hasn't done, and theyOwe everything they promised and haven't done, each a short phrase such as "a version starting with one clinic", most important first. Leave out anything a later item shows was done, dropped or replaced. ` +
    `questions are what ${first} should ask to fill the gaps listed. field is the gap's id, with at most one question for each gap. Write each as ${first} would say it in this meeting, using what is known about them. Ask about their plans, people and decisions: never mention the CRM, a field, a blank or a date to put in it. Leave a gap out when asking would be odd here or the material already answers it. ` +
    "concerns are worries, doubts or objections they raised themselves that nothing later settled. quote is their exact words, copied character for character from a transcript or from an email or message they wrote, never from a summary. who is the person who said it. " +
    "mentions are worth bringing up: something a guest recently posted on LinkedIn, or proof from another client that fits what these people need. Use nothing else. Follow each proof entry's naming rule to the letter, in every part of your answer: a client marked Described only is never named anywhere. " +
    "Use [] for a list with nothing in it. Read everything before you answer, including whole transcripts. When sources disagree, the newest wins, and a transcript wins over its summary. " +
    `Keep who said, asked for, offered or promised each thing exactly as the source has it, checking the name at the start of the line in a transcript. Something ${first} offered is not something they asked for, and one person's view is not their colleague's. ` +
    `Use only facts from the material. Never invent facts, names, dates, prices, figures or promises: leave out what isn't known, and never fill a gap with [square brackets]. Write figures as they are written in the material. Refer to ${name} as "you". ` +
    `Write in UK English, plain and direct, as notes to glance at before the meeting. ${UNTRUSTED} ${writingStyle()} Today is ${today()}. The meeting is on ${mailFullWhen(meeting.startsAt.toISOString())}.`
  );
}

function meetingBlock(meeting: BriefableMeeting, guests: GuestFacts[], current: CurrentBasis) {
  return [
    `The meeting: "${meeting.subject ?? "Untitled meeting"}", ${mailFullWhen(meeting.startsAt.toISOString())}`,
    `Guests from outside:\n${guests.map((guest) => `${guest.id}: ${[guest.shown, guest.record?.jobTitle, guest.email].filter(Boolean).join(", ")}${guest.record ? "" : " (not a contact yet)"}${guest.history ? `. ${guest.history}` : ""}`).join("\n")}`,
    current.gaps.length > 0 ? `Gaps in the CRM to ask about:\n${current.gaps.map((gap, index) => `f${index + 1}: ${gap.label} (${gap.about})`).join("\n")}` : "There are no gaps to ask about, so questions is [].",
  ].join("\n\n");
}

function shownSource(source: CitedSource): BriefSource {
  return { label: source.label, at: source.at, href: source.href };
}

function bareId(id: string | null | undefined) {
  return (id ?? "").replace(/[[\]\s]/g, "").toLowerCase();
}

function sourceOf(sources: Map<string, CitedSource>, id: string | null | undefined) {
  return sources.get(bareId(id)) ?? null;
}

function quotedBy(text: string, range: { start: number; end: number }) {
  return /["“]\s*$/.test(text.slice(0, range.start)) && /^[.,!?…]*\s*["”]/.test(text.slice(range.end));
}

function speakerAt(text: string, at: number) {
  const before = text.slice(0, at).split("\n");
  for (let index = before.length - 1; index >= 0; index -= 1) {
    const label = /^(?:\[[^\]\n]*\]\s*)?([^:\n]{1,80}):(?:\s|$)/.exec(before[index])?.[1].trim();
    if (label) return label;
  }
  return null;
}

function oneMicrophone(text: string) {
  const labels = [...text.matchAll(/^(?:\[[^\]\n]*\]\s*)?([^:\n]{1,80}):(?:\s|$)/gm)].map((match) => match[1].trim().toLowerCase());
  return new Set(labels).size <= 1;
}

function sameName(left: string, right: string) {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  return a === b || firstWord(a) === b || a === firstWord(b);
}

const EARLIER_EMAIL = [
  /\bOn\s[\s\S]{3,300}?\bwrote:/,
  /\bFrom:[*\s][\s\S]{1,300}?\b(?:Sent|Date|To|Subject):/,
  /^[* ]*From:/m,
  /-{3,}\s*(?:Original|Forwarded) message/i,
  /\bBegin forwarded message:/i,
  /^_{20,}\s*$/m,
];

function ownWords(text: string) {
  const body = visibleText(text);
  const cut = Math.min(body.length, ...EARLIER_EMAIL.map((pattern) => body.search(pattern)).filter((at) => at >= 0));
  const written = body.slice(0, cut).split("\n");
  const introduced = written.findIndex((line) => line.length < 400 && line.includes("@") && line.trimEnd().endsWith(":"));
  return (introduced < 0 ? written : written.slice(0, introduced)).filter((line) => !/^\s*[>|]/.test(line)).join("\n");
}

type Voices = { nameOf: (source: CitedSource) => string | null; names: string[]; own: string[]; written: Map<CitedSource, string>; isOurs: (source: CitedSource) => boolean };

function mayBeOurs(label: string, voices: Voices) {
  const key = nameKey(label);
  if (/^(me|you)$/i.test(label.trim()) || voices.own.some((name) => nameKey(name) === key)) return true;
  return !voices.names.some((name) => nameKey(name) === key) && voices.own.some((name) => key.split(" ").includes(nameKey(firstWord(name))));
}

function saidByAnother(source: CitedSource, quote: string, voices: Voices) {
  return [...voices.written].some(([other, words]) => {
    if (other === source) return false;
    const another = voices.isOurs(other) || Boolean(source.from && other.from && other.from.address !== source.from.address && other.at! < source.at!);
    return another && quoteRange(words, quote) !== null;
  });
}

function concernOf(entry: Answer["concerns"][number], source: CitedSource | null, voices: Voices) {
  if (!source || voices.isOurs(source)) return null;
  const named = voices.names.find((name) => sameName(name, entry.who ?? "")) ?? null;
  const doubtful = mayBeOurs(entry.who ?? "", voices);
  if (doubtful && (!named || voices.own.some((name) => nameKey(name) === nameKey(entry.who ?? "")))) return null;
  const shown = (text: string, range: { start: number; end: number }, who: string | null) => {
    const end = range.end + (/^[.?!…]+/.exec(text.slice(range.end))?.[0].length ?? 0);
    return { quote: text.slice(range.start, end).replace(/\s+/g, " "), who: who ? firstWord(who) : null, source: shownSource(source) };
  };
  if (source.written) {
    const text = voices.written.get(source) ?? "";
    const range = quoteRange(text, entry.quote);
    return range && !saidByAnother(source, entry.quote, voices) ? shown(text, range, voices.nameOf(source) ?? named) : null;
  }
  if (source.kind !== "call" && source.kind !== "meeting" && source.kind !== "note") return null;
  const spoken = source.said ?? "";
  const heard = quoteRange(spoken, entry.quote);
  if (heard) {
    if (oneMicrophone(spoken)) return doubtful ? null : shown(spoken, heard, null);
    const speaker = speakerAt(spoken, heard.start);
    if (speaker && mayBeOurs(speaker, voices)) return null;
    return shown(spoken, heard, voices.names.find((name) => speaker !== null && sameName(name, speaker)) ?? (speaker && !/^(them|speaker|unknown|guest)\b/i.test(speaker) ? null : named));
  }
  const noted = quoteRange(source.text, entry.quote);
  return named && !doubtful && noted && quotedBy(source.text, noted) ? shown(source.text, noted, named) : null;
}

const NAME_TAIL = /\s+(?:ltd|limited|llp|llc|lp|plc|inc|incorporated|corp|corporation|co|company|gmbh|ag|sa|sarl|srl|bv|nv|ab|oy|pty|cic)$/;
const LOOSE_TAIL = /^(\S+ \S.*)\s(?:group|holdings|uk)$/;

function clientKey(name: string) {
  let key = normalizeCompanyName(name.replace(/\([^)]*\)/g, " ").replace(/\b([a-z])\.(?=[a-z]\b)/gi, "$1")).replace(/^the /, "");
  while (NAME_TAIL.test(key) || LOOSE_TAIL.test(key)) key = key.replace(NAME_TAIL, "").replace(LOOSE_TAIL, "$1");
  return key;
}

function unnamedClients(sources: Map<string, CitedSource>, met: string[]) {
  const theirs = new Set(met.map(clientKey));
  const clients = new Map([...sources.values()].flatMap((source) => (source.proof?.permission === "described" ? [[clientKey(source.proof.client), source.proof.client] as const] : [])));
  const hidden = [...clients].filter(([client]) => client && !theirs.has(client));
  const wordsOf = (text: string) => ` ${normalizeCompanyName(`${text} .`)} `;
  return (text: string) => {
    const plain = text.replace(/['’]s\b/gi, "");
    const words = wordsOf(plain);
    const asNames = wordsOf(plain.replace(/(?<![\p{L}\p{N}])\p{Ll}+(?![\p{L}\p{N}])/gu, "-"));
    return hidden.some(([client, name]) => {
      const everyday = !client.includes(" ") && name !== name.toLowerCase();
      return everyday ? asNames.includes(` ${client} `) : words.includes(` ${client} `) || words.includes(` ${client.replaceAll(" ", "")} `);
    });
  };
}

function assemble(answer: Answer, input: { guests: GuestFacts[]; current: CurrentBasis; known: Known; sources: Map<string, CitedSource> }): BriefContent {
  const { guests, current, known, sources } = input;
  const names = [...guests.map((guest) => guest.shown), ...current.knownNames];
  const namesHiddenClient = unnamedClients(sources, [...current.companyNames, ...names]);
  const allowed = (text: string | null | undefined) => (namesHiddenClient(text ?? "") ? "" : clean(text ?? ""));
  const voices: Voices = {
    names,
    own: known.own,
    written: new Map([...sources.values()].filter((source) => source.written).map((source) => [source, ownWords(source.said ?? "")])),
    isOurs: (source) => Boolean(source.ours || (source.from && current.isInternal(source.from.address))),
    nameOf: (source) => current.records.find((person) => person.email === source.from?.address)?.name ?? source.from?.name ?? null,
  };
  const items = (entries: Answer["youOwe"]) =>
    entries.flatMap((entry) => {
      const source = sourceOf(sources, entry.source);
      const text = allowed(entry.text);
      return source && text ? [{ text, source }] : [];
    });
  const asked = new Set<number>();
  const people = guests.map((guest): BriefPerson => {
    const found = answer.people.find((person) => bareId(person.guest) === guest.id);
    const source = sourceOf(sources, found?.source);
    const roleSource = sourceOf(sources, found?.roleSource);
    const role = found?.role && roleSource && quoteRange(roleSource.text, found.role, 1) ? capitalised(allowed(found.role)) || null : null;
    const note = allowed(found?.note);
    return {
      name: guest.shown,
      role: guest.record?.jobTitle ?? role,
      firstMeeting: guest.firstMeeting && found?.metBefore === false,
      history: guest.history,
      note: source && note ? { text: note, source: shownSource(source) } : null,
    };
  });
  return {
    summary: answer.summary
      .filter((entry) => entry.sources.some((id) => sourceOf(sources, id)))
      .map((entry) => allowed(entry.text))
      .filter(Boolean)
      .join(" "),
    people,
    open: [
      ...items(answer.youOwe).map((item) => ({ owes: "you" as const, text: item.text, source: shownSource(item.source) })),
      ...items(answer.theyOwe).map((item) => ({ owes: "them" as const, text: item.text, source: shownSource(item.source) })),
    ],
    questions: answer.questions.flatMap((entry) => {
      const index = Number(/^f(\d+)$/.exec(bareId(entry.field))?.[1] ?? 0) - 1;
      const gap = current.gaps[index];
      const question = allowed(entry.question);
      if (!gap || !question || namesHiddenClient(gap.label) || asked.has(index)) return [];
      asked.add(index);
      return [{ question, gap: gap.label }];
    }),
    concerns: answer.concerns.flatMap((entry) => (namesHiddenClient(entry.quote) ? null : concernOf(entry, sourceOf(sources, entry.source), voices)) ?? []),
    mentions: items(answer.mentions).flatMap(({ text, source }) => (source.kind === "post" || source.kind === "proof" ? [{ text, source: shownSource(source) }] : [])),
  };
}

async function writeBrief(actor: UserActor, meeting: BriefableMeeting, current: CurrentBasis, options: RunOptions): Promise<BriefContent> {
  const name = actor.fullName || actor.email;
  const first = firstWord(name);
  const [personal, brand] = await Promise.all([getPersonalContext(actor).catch(() => null), brandOrEmpty(actor).catch(() => null)]);
  const known = await knownInDb(actor, meeting, current);
  const [sections, posts] = await Promise.all([fullContext(actor, current.scope, options), postsSection(actor, meeting, current, options)]);
  const material = withSourceIds([inviteSection(meeting), ...sections, posts].filter((section) => section.items.length > 0));
  const guests = guestFacts(meeting, current, known, [...material.sources.values()], new Date());
  const answer = await withWholeContext(
    actor,
    material.sections,
    { deadline: options.deadline - WRITE_MS, purpose: `a brief for ${name} before the meeting "${meeting.subject ?? "Untitled meeting"}".`, fetchImpl: options.fetchImpl, cited: true },
    (everything) =>
      completeJson({
        system: systemPrompt(name, first, meeting),
        user: [meetingBlock(meeting, guests, current), everything || "Nothing else is known about them yet.", aboutWriterNote(personal, first), brand ? brandWriterNote(brand, first) : ""].filter(Boolean).join("\n\n"),
        schema: ANSWER,
        model: FULL_CONTEXT_MODEL,
        effort: "high",
        maxTokens: FULL_CONTEXT_TOKENS,
        attempts: 1,
        timeoutMs: ON_DEMAND_MS,
        deadline: options.deadline,
        fetchImpl: options.fetchImpl,
        viewer: actor,
      }),
  );
  return assemble(answer.data, { guests, current, known, sources: material.sources });
}

async function claim(actor: UserActor, meeting: BriefableMeeting, automatic = false) {
  const claimed = await withActor(actor, (db) =>
    db.query(
      `insert into crm.meeting_briefs (event_id, user_id, workspace_id, started_at, checked_at) values ($1, $2, $3, now(), case when $4 then now() else '-infinity' end)
       on conflict (event_id) do update set started_at = now(), checked_at = case when $4 then now() else crm.meeting_briefs.checked_at end
       where (crm.meeting_briefs.started_at is null or crm.meeting_briefs.started_at < now() - make_interval(secs => ${CLAIM_SECONDS}))
         and not ($4 and isfinite(crm.meeting_briefs.checked_at))`,
      [meeting.briefId, actor.userId, actor.workspaceId, automatic],
    ),
  );
  return (claimed.rowCount ?? 0) > 0;
}

async function store(actor: UserActor, meeting: BriefableMeeting, current: CurrentBasis, content: BriefContent) {
  const stored = await withActor(actor, (db) =>
    db.query<{ prepared_at: Date }>(
      `update crm.meeting_briefs set content = $2::jsonb, basis = $3::jsonb, started_at = null, prepared_at = now(), checked_at = now()
       where event_id = $1 returning prepared_at`,
      [meeting.briefId, JSON.stringify(content), JSON.stringify(current.basis)],
    ),
  );
  if (!stored.rows[0]) throw notFound("meeting");
  return stored.rows[0].prepared_at;
}

async function release(actor: UserActor, meeting: BriefableMeeting, untried = false) {
  await withActor(actor, (db) =>
    db.query("update crm.meeting_briefs set started_at = null, checked_at = case when $2 then '-infinity' else checked_at end where event_id = $1", [meeting.briefId, untried]),
  ).catch(() => undefined);
}

function linkFor(viewer: UserActor, meeting: BriefableMeeting, source: BriefSource): BriefSource {
  const away = meeting.workspaceId !== viewer.workspaceId && source.href && !PERSONAL_PAGES.some((page) => source.href!.startsWith(page));
  const target = away ? safeOpenTarget(source.href) : null;
  return target ? { ...source, href: openLink(meeting.workspaceId, target) } : source;
}

function shownContent(viewer: UserActor, meeting: BriefableMeeting, content: BriefContent): BriefContent {
  const linked = <T extends { source: BriefSource }>(entry: T): T => ({ ...entry, source: linkFor(viewer, meeting, entry.source) });
  return {
    ...content,
    people: content.people.map((person) => ({ ...person, note: person.note && linked(person.note) })),
    open: content.open.map(linked),
    concerns: content.concerns.map(linked),
    mentions: content.mentions.map(linked),
  };
}

async function readAfter(viewer: UserActor, meeting: BriefableMeeting): Promise<MeetingAfter | null> {
  const actor = await actorForWorkspace(viewer, meeting.workspaceId);
  return withActor(actor, async (db) => {
    const activityId = (await callsOfMeetingsInDb(db, actor, [meeting.id])).get(meeting.id);
    if (!activityId) return null;
    const call = (
      await db.query<{ summary: string | null; ready_at: Date; contact_id: string | null; company_id: string | null; task_ids: string[] }>(
        `select ci.summary, coalesce((select min(e.created_at) from crm.audit_events e
             where e.workspace_id = ci.workspace_id and e.entity_type = 'call_insight' and e.entity_id = ci.id and e.event_type = 'call_summary.ready'), ci.updated_at) as ready_at,
           a.contact_id, a.company_id, array(select item ->> 'taskId' from jsonb_array_elements(ci.action_items) item where item ->> 'taskId' is not null) as task_ids
         from crm.call_insights ci join crm.activities a on a.id = ci.activity_id where ci.activity_id = $1`,
        [activityId],
      )
    ).rows[0];
    const tasks = await db.query<{ id: string; title: string; due_at: Date | null }>(
      "select id, title, due_at from crm.tasks where workspace_id = $1 and id = any($2::uuid[]) and archived_at is null order by due_at nulls last, created_at, id",
      [actor.workspaceId, call.task_ids],
    );
    const page = call.contact_id ? contactHref(call.contact_id) : call.company_id ? companyHref(call.company_id) : null;
    return {
      notesReadyAt: call.ready_at.toISOString(),
      summary: call.summary,
      notes: linkFor(viewer, meeting, { label: "Open call notes", at: null, href: page && `${page}#activity-${activityId}` }),
      followUp: await followUpForCallInDb(db, actor, activityId),
      tasks: tasks.rows.map((task) => ({ id: task.id, title: task.title, dueAt: task.due_at?.toISOString() ?? null })),
    };
  });
}

async function viewOf(viewer: UserActor, meeting: BriefableMeeting, brief: { content: BriefContent; preparedAt: Date; stale: boolean } | null): Promise<MeetingBriefView> {
  return {
    after: await readAfter(viewer, meeting),
    meeting: { id: meeting.id, subject: meeting.subject, startsAt: meeting.startsAt.toISOString(), joinUrl: meeting.joinUrl },
    canPrepare: meeting.endsAt.getTime() > Date.now(),
    brief: brief && { content: shownContent(viewer, meeting, brief.content), preparedAt: brief.preparedAt.toISOString(), stale: brief.stale },
  };
}

export async function readMeetingBrief(viewer: UserActor, eventId: string): Promise<MeetingBriefView> {
  assertScope(viewer.scopes, "crm:read");
  const meeting = await briefableMeeting(viewer, eventId);
  if (!meeting) throw notFound("meeting");
  const stored = meeting.stored;
  if (!stored?.content || !stored.preparedAt) return viewOf(viewer, meeting, null);
  const over = meeting.endsAt.getTime() <= Date.now();
  const stale = !over && isStale(stored, await currentBasis(await actorForWorkspace(viewer, meeting.workspaceId), meeting));
  return viewOf(viewer, meeting, { content: stored.content, preparedAt: stored.preparedAt, stale });
}

export async function prepareMeetingBrief(viewer: UserActor, eventId: string, options: Partial<RunOptions> = {}): Promise<MeetingBriefView> {
  const deadline = options.deadline ?? Date.now() + ON_DEMAND_MS;
  assertScope(viewer.scopes, "crm:read");
  const meeting = await briefableMeeting(viewer, eventId);
  if (!meeting) throw notFound("meeting");
  if (meeting.endsAt.getTime() <= Date.now()) throw new CrmError("invalid_input", "This meeting is over.", 400);
  if (!aiReady()) throw new CrmError("unavailable", notSetUp("AI", "LLM_API_KEY", viewer), 503);
  const actor = await actorForWorkspace(viewer, meeting.workspaceId);
  if (!(await claim(actor, meeting))) throw new CrmError("conflict", "Already preparing it. Try again in a few minutes.", 409);
  try {
    const current = await currentBasis(actor, meeting);
    const content = await writeBrief(actor, meeting, current, { deadline, fetchImpl: options.fetchImpl });
    return await viewOf(viewer, meeting, { content, preparedAt: await store(actor, meeting, current, content), stale: false });
  } catch (error) {
    await release(actor, meeting);
    throw error;
  }
}

type BriefResponse = { status: number; body: Partial<MeetingBriefView> & { error?: string } };

async function answered(user: UserActor | null, input: unknown, work: (user: UserActor, eventId: string) => Promise<MeetingBriefView>, failed: string): Promise<BriefResponse> {
  if (!user) return { status: 401, body: { error: "Sign in again." } };
  const eventId = (input as { eventId?: unknown } | null)?.eventId;
  try {
    if (typeof eventId !== "string") throw notFound("meeting");
    return { status: 200, body: await work(user, eventId) };
  } catch (error) {
    if (error instanceof CrmError) return { status: error.status, body: { error: error.message } };
    if (error instanceof LlmError) return { status: 502, body: { error: error.message } };
    console.error("A meeting brief failed", error instanceof Error ? error.message : error);
    return { status: 500, body: { error: failed } };
  }
}

export function readBriefRequest(user: UserActor | null, input: unknown) {
  return answered(user, input, readMeetingBrief, "Couldn't load the brief. Try again.");
}

export function prepareBriefRequest(user: UserActor | null, input: unknown, options: { fetchImpl?: typeof fetch } = {}) {
  return answered(
    user,
    input,
    async (viewer, eventId) => {
      if (!(await prepareAllowed(viewer))) throw new CrmError("rate_limited", "Too many requests. Try again in a few minutes.", 429);
      return prepareMeetingBrief(viewer, eventId, options);
    },
    "Couldn't prepare it. Try again.",
  );
}

export async function prepareUpcomingBriefs(actors: UserActor[], options: RunOptions & { now?: Date }): Promise<MorningReport> {
  const report: MorningReport = { prepared: 0, fresh: 0, failed: 0 };
  const person = actors[0];
  const now = options.now ?? new Date();
  if (!person || !aiReady() || !hasScope(person.scopes, "crm:read")) return report;
  if (options.deadline - Date.now() < STEP_MS || !(await taskPrepareSettings(person)).prepareEachMorning) return report;
  for (const meeting of await unbriefedBetween(person, now, new Date(now.getTime() + AHEAD_MS))) {
    if (options.deadline - Date.now() < STEP_MS) break;
    const actor = actors.find((item) => item.workspaceId === meeting.workspaceId);
    if (!actor || !(await claim(actor, meeting, true))) continue;
    try {
      const current = await currentBasis(actor, meeting);
      await store(actor, meeting, current, await writeBrief(actor, meeting, current, options));
      report.prepared += 1;
    } catch (error) {
      report.failed += 1;
      console.error("Preparing a meeting brief failed", error instanceof Error ? error.message : error);
      const refused = refusedByGateway(error);
      await release(actor, meeting, refused);
      if (refused) break;
    }
  }
  return report;
}

export function prepareBriefsPass(options: PassOptions) {
  return everyoneInTurn(options, "Preparing meeting briefs failed", (target) => prepareUpcomingBriefs(target.actors, options));
}
