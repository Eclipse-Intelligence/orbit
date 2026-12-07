import { z } from "zod";
import { quoteRange } from "@/lib/ai-fields/quotes";
import { brandOrEmpty, brandWriterNote } from "@/lib/crm/brand";
import { CALENDAR_BACK_MS } from "@/lib/crm/calendar";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFound, notSetUp } from "@/lib/crm/errors";
import { FULL_CONTEXT_MODEL, FULL_CONTEXT_TOKENS, fullContext, withSourceIds, withWholeContext, type CitedSource, type ContextSection } from "@/lib/crm/full-context";
import { briefableBetween, briefableMeeting, currentBasis, isStale, type BriefableMeeting, type CurrentBasis, type Guest, type GuestRecord } from "@/lib/crm/meeting-brief-store";
import { aboutWriterNote, getPersonalContext } from "@/lib/crm/personal-context";
import { assertScope, hasScope } from "@/lib/crm/scopes";
import {
  aiReady,
  BRIEF_HOUR,
  CLAIM_SECONDS,
  inTurn,
  MAX_FAILURES,
  morningTargets,
  ON_DEMAND_MS,
  prepareAllowed,
  RETRY_MINUTES,
  STEP_MS,
  taskPrepareSettings,
  UNTRUSTED,
  WRITE_MS,
  type MorningPass,
  type MorningReport,
  type MorningTarget,
} from "@/lib/crm/task-prepare";
import type { UserActor } from "@/lib/crm/types";
import { actorForWorkspace } from "@/lib/crm/workspaces";
import { completeJson, LlmError } from "@/lib/llm";
import { clean, today } from "@/lib/mail/ai";
import { mailFullWhen } from "@/lib/mail/format";
import type { BriefContent, BriefPerson, BriefSource, MeetingBriefView } from "@/lib/meeting-brief";
import { mindcaseConfigured } from "@/lib/mindcase";
import { openLink, safeOpenTarget } from "@/lib/open-link";
import { socialLookup } from "@/lib/social-lookup";
import { appTimeZone, dayWindow, zonedParts } from "@/lib/time";
import { writingStyle } from "@/lib/writing-style";

const REFRESH_MS = 2 * 60 * 60_000;
const POSTS_KEPT_MS = 24 * 60 * 60_000;
const POSTS_MS = 60_000;
const POSTS_AT_ONCE = 4;
const SAME_MEETING_MS = 2 * 60 * 60_000;
const PERSONAL_PAGES = ["/mail", "/calendar", "/docs/daily", "/settings/memory"];
const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const cited = z.object({ text: z.string(), source: z.string().nullish() });

const ANSWER = z.object({
  summary: z.array(z.object({ text: z.string(), sources: z.array(z.string()) })),
  people: z.array(
    z.object({
      guest: z.string(),
      metBefore: z.boolean().nullish(),
      role: z.string().nullish(),
      roleSource: z.string().nullish(),
      note: z.string().nullish(),
      source: z.string().nullish(),
    }),
  ),
  youOwe: z.array(cited),
  theyOwe: z.array(cited),
  questions: z.array(z.object({ field: z.string(), question: z.string() })),
  concerns: z.array(z.object({ quote: z.string(), who: z.string().nullish(), source: z.string().nullish() })),
  mentions: z.array(cited),
});

type Answer = z.infer<typeof ANSWER>;
type RunOptions = { deadline: number; fetchImpl?: typeof fetch };
type Post = { url: string | null; posted: string | null; author: string | null; text: string | null };
type Known = { since: Date | null; met: Map<string, Date>; own: string[] };
type GuestFacts = Guest & { id: string; shown: string; record: GuestRecord | null; history: string | null; firstMeeting: boolean };

function firstWord(name: string) {
  return name.trim().split(/\s+/)[0];
}

async function knownInDb(actor: UserActor, meeting: BriefableMeeting): Promise<Known> {
  return withActor(actor, async (db) => {
    const since = await db.query<{ since: Date | null }>("select min(created_at) as since from crm.calendars where user_id = $1", [actor.userId]);
    const met = await db.query<{ address: string; met_first: Date }>(
      "select address, met_first from crm.mail_known_addresses where user_id = $1 and address = any($2::text[]) and met_first is not null",
      [actor.userId, meeting.guests.map((guest) => guest.email)],
    );
    const own = await db.query<{ name: string }>(
      "select p.full_name as name from crm.workspace_members m join crm.profiles p on p.id = m.user_id where m.workspace_id = $1 and nullif(trim(p.full_name), '') is not null",
      [actor.workspaceId],
    );
    return { since: since.rows[0]?.since ?? null, met: new Map(met.rows.map((row) => [row.address, row.met_first])), own: own.rows.map((row) => row.name) };
  });
}

function counted(count: number, noun: string) {
  return count === 0 ? [] : [`${NUMBERS[count] ?? count} ${noun}${count === 1 ? "" : "s"}`];
}

function sentence(text: string) {
  return `${text[0].toUpperCase()}${text.slice(1)}.`;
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
      const watchedFrom = known.since ? known.since.getTime() - CALENDAR_BACK_MS : null;
      const provable = watchedFrom !== null && (!history.first || history.first.getTime() >= watchedFrom);
      return {
        ...guest,
        id: `g${index + 1}`,
        shown: record?.name ?? guest.name ?? guest.email,
        record,
        history: history.text,
        firstMeeting: provable && !history.met && !(metAt && metAt < meeting.startsAt),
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
  const people = current.records.filter((person) => person.linkedinUrl?.trim());
  const deadline = Math.min(options.deadline, Date.now() + POSTS_MS);
  const found = new Map<string, Post[]>();
  const waiting = [...people];
  const worker = async () => {
    for (let person = waiting.shift(); person && Date.now() < deadline; person = waiting.shift()) {
      try {
        found.set(person.id, await readPosts(actor, meeting.id, person.linkedinUrl!.trim(), { ...options, deadline }));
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
    `questions are what ${first} should ask to fill the gaps listed. field is the gap's id, with at most one question for each gap. Write each as ${first} would say it in this meeting, using what is known about them. Leave a gap out when asking would be odd here or the material already answers it. ` +
    "concerns are worries, doubts or objections they raised themselves that nothing later settled. quote is their exact words, copied character for character from a transcript or from an email or message they wrote, never from a summary. who is the person who said it. " +
    "mentions are worth bringing up: something a guest recently posted on LinkedIn, or proof from another client that fits what these people need. Use nothing else. Follow each proof entry's naming rule to the letter. " +
    "Use [] for a list with nothing in it. Read everything before you answer, including whole transcripts. When sources disagree, the newest wins, and a transcript wins over its summary. " +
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

function sourceOf(sources: Map<string, CitedSource>, id: string | null | undefined) {
  return sources.get((id ?? "").replace(/[[\]\s]/g, "")) ?? null;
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

function concernOf(entry: Answer["concerns"][number], source: CitedSource | null, names: string[], own: string[], isOwn: (address: string) => boolean) {
  if (!source) return null;
  const spoken = source.said ?? "";
  const heard = quoteRange(spoken, entry.quote);
  const written = heard ? null : quoteRange(source.text, entry.quote);
  const text = heard ? spoken : source.text;
  const range = heard ?? (written && quotedBy(source.text, written) ? written : null);
  if (!range) return null;
  const speaker = heard && (source.kind === "call" || source.kind === "meeting") && !oneMicrophone(spoken) ? speakerAt(spoken, range.start) : null;
  if (source.from && isOwn(source.from.address)) return null;
  const outside = speaker ? names.find((name) => sameName(name, speaker)) : null;
  if (speaker && !outside && (/^(me|you)$/i.test(speaker) || own.some((name) => sameName(name, speaker)))) return null;
  const said = source.from?.name ?? outside ?? names.find((name) => sameName(name, entry.who ?? "")) ?? null;
  if (!said && own.some((name) => sameName(name, entry.who ?? ""))) return null;
  const end = range.end + (/^[.?!…]+/.exec(text.slice(range.end))?.[0].length ?? 0);
  return { quote: text.slice(range.start, end).replace(/\s+/g, " "), who: said ? firstWord(said) : null, source: shownSource(source) };
}

function assemble(answer: Answer, input: { guests: GuestFacts[]; current: CurrentBasis; known: Known; sources: Map<string, CitedSource>; own: Set<string> }): BriefContent {
  const { guests, current, known, sources } = input;
  const items = (entries: Answer["youOwe"]) =>
    entries.flatMap((entry) => {
      const source = sourceOf(sources, entry.source);
      const text = clean(entry.text);
      return source && text ? [{ text, source }] : [];
    });
  const asked = new Set<number>();
  const names = [...guests.map((guest) => guest.shown), ...current.knownNames];
  const people = guests.map((guest): BriefPerson => {
    const found = answer.people.find((person) => person.guest.trim() === guest.id);
    const source = sourceOf(sources, found?.source);
    const roleSource = sourceOf(sources, found?.roleSource);
    const role = found?.role && roleSource && quoteRange(roleSource.text, found.role, 1) ? clean(found.role) : null;
    const note = clean(found?.note ?? "");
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
      .map((entry) => clean(entry.text))
      .filter(Boolean)
      .join(" "),
    people,
    open: [
      ...items(answer.youOwe).map((item) => ({ owes: "you" as const, text: item.text, source: shownSource(item.source) })),
      ...items(answer.theyOwe).map((item) => ({ owes: "them" as const, text: item.text, source: shownSource(item.source) })),
    ],
    questions: answer.questions.flatMap((entry) => {
      const index = Number(/^\[?f(\d+)\]?$/.exec(entry.field.trim())?.[1] ?? 0) - 1;
      const gap = current.gaps[index];
      const question = clean(entry.question);
      if (!gap || !question || asked.has(index)) return [];
      asked.add(index);
      return [{ question, gap: gap.label }];
    }),
    concerns: answer.concerns.flatMap((entry) => concernOf(entry, sourceOf(sources, entry.source), names, known.own, (address) => input.own.has(address)) ?? []),
    mentions: items(answer.mentions).flatMap(({ text, source }) => {
      if (source.kind !== "post" && source.kind !== "proof") return [];
      if (source.proof?.permission === "described" && quoteRange(text, source.proof.client, 1)) return [];
      return [{ text, source: shownSource(source) }];
    }),
  };
}

async function writeBrief(actor: UserActor, meeting: BriefableMeeting, current: CurrentBasis, options: RunOptions): Promise<BriefContent> {
  const name = actor.fullName || actor.email;
  const first = firstWord(name);
  const [personal, brand] = await Promise.all([getPersonalContext(actor).catch(() => null), brandOrEmpty(actor).catch(() => null)]);
  const known = await knownInDb(actor, meeting);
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
        timeoutMs: ON_DEMAND_MS,
        deadline: options.deadline,
        fetchImpl: options.fetchImpl,
        viewer: actor,
      }),
  );
  return assemble(answer.data, { guests, current, known, sources: material.sources, own: current.own });
}

async function claim(actor: UserActor, meeting: BriefableMeeting) {
  const claimed = await withActor(actor, (db) =>
    db.query(
      `insert into crm.meeting_briefs (event_id, user_id, workspace_id, started_at) values ($1, $2, $3, now())
       on conflict (event_id) do update set started_at = now()
       where crm.meeting_briefs.started_at is null or crm.meeting_briefs.started_at < now() - make_interval(secs => ${CLAIM_SECONDS})`,
      [meeting.id, actor.userId, actor.workspaceId],
    ),
  );
  return (claimed.rowCount ?? 0) > 0;
}

async function store(actor: UserActor, meeting: BriefableMeeting, current: CurrentBasis, content: BriefContent, checkedAt: Date) {
  const stored = await withActor(actor, (db) =>
    db.query<{ prepared_at: Date }>(
      `update crm.meeting_briefs set content = $2::jsonb, basis = $3::jsonb, failures = 0, started_at = null, prepared_at = now(), checked_at = $4
       where event_id = $1 returning prepared_at`,
      [meeting.id, JSON.stringify(content), JSON.stringify(current.basis), checkedAt.toISOString()],
    ),
  );
  if (!stored.rows[0]) throw notFound("meeting");
  return stored.rows[0].prepared_at;
}

async function release(actor: UserActor, meeting: BriefableMeeting) {
  await withActor(actor, (db) => db.query("update crm.meeting_briefs set started_at = null where event_id = $1", [meeting.id])).catch(() => undefined);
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

function viewOf(viewer: UserActor, meeting: BriefableMeeting, brief: { content: BriefContent; preparedAt: Date; stale: boolean } | null): MeetingBriefView {
  return {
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
    return viewOf(viewer, meeting, { content, preparedAt: await store(actor, meeting, current, content, new Date()), stale: false });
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

async function noteFailure(actor: UserActor, meeting: BriefableMeeting, dayStart: Date, checkedAt: Date) {
  await withActor(actor, (db) =>
    db.query("update crm.meeting_briefs set failures = case when checked_at < $2 then 1 else failures + 1 end, started_at = null, checked_at = $3 where event_id = $1", [
      meeting.id,
      dayStart.toISOString(),
      checkedAt.toISOString(),
    ]),
  );
}

function worthChecking(meeting: BriefableMeeting, now: Date, dayStart: Date) {
  const stored = meeting.stored;
  if (!stored || stored.checkedAt < dayStart.getTime()) return true;
  if (stored.failures > 0) return stored.failures < MAX_FAILURES && stored.checkedAt < now.getTime() - RETRY_MINUTES * 60_000;
  return !stored.content || meeting.startsAt.getTime() - now.getTime() <= REFRESH_MS;
}

export async function prepareTodaysBriefs(actors: UserActor[], options: RunOptions & { now?: Date }): Promise<MorningReport> {
  const report: MorningReport = { prepared: 0, fresh: 0, failed: 0 };
  const person = actors[0];
  const now = options.now ?? new Date();
  if (!person || !aiReady() || !hasScope(person.scopes, "crm:read") || zonedParts(now).hour < BRIEF_HOUR) return report;
  if (options.deadline - Date.now() < STEP_MS || !(await taskPrepareSettings(person)).prepareEachMorning) return report;
  const day = dayWindow(now);
  for (const meeting of await briefableBetween(person, now, day.end)) {
    if (options.deadline - Date.now() < STEP_MS) break;
    const actor = actors.find((item) => item.workspaceId === meeting.workspaceId);
    if (!actor || !worthChecking(meeting, now, day.start)) continue;
    let claimed = false;
    try {
      const current = await currentBasis(actor, meeting);
      if (meeting.stored?.content && !isStale(meeting.stored, current)) {
        await withActor(actor, (db) => db.query("update crm.meeting_briefs set checked_at = $2, failures = 0 where event_id = $1", [meeting.id, now.toISOString()]));
        report.fresh += 1;
        continue;
      }
      claimed = await claim(actor, meeting);
      if (!claimed) continue;
      await store(actor, meeting, current, await writeBrief(actor, meeting, current, options), now);
      report.prepared += 1;
    } catch (error) {
      report.failed += 1;
      console.error("Preparing a meeting brief failed", error instanceof Error ? error.message : error);
      if (claimed) await noteFailure(actor, meeting, day.start, now).catch(() => undefined);
      if (error instanceof LlmError) break;
    }
  }
  return report;
}

export async function prepareBriefsPass(options: RunOptions & { now?: Date; targets?: MorningTarget[] }): Promise<MorningPass> {
  const total: MorningPass = { prepared: 0, fresh: 0, failed: 0, more: false };
  for (const target of inTurn(options.targets ?? (await morningTargets()), options.now)) {
    if (options.deadline - Date.now() < STEP_MS) break;
    try {
      const report = await prepareTodaysBriefs(target.actors, options);
      total.prepared += report.prepared;
      total.fresh += report.fresh;
      total.failed += report.failed;
    } catch (error) {
      console.error("Preparing meeting briefs failed", error instanceof Error ? error.message : error);
    }
  }
  total.more = total.prepared > 0 && options.deadline - Date.now() < STEP_MS;
  return total;
}
