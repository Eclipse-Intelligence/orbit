import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { pageContext } from "@/lib/assistant/page-context";
import { calendarAlerts } from "@/lib/calendar-alerts";
import { mergeDuplicateEvents } from "@/lib/calendar-view";
import { createActivity } from "@/lib/crm/activities";
import { getMeetings, syncCalendar } from "@/lib/crm/calendar";
import { listCalendarItems } from "@/lib/crm/calendars";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { withActor } from "@/lib/crm/context";
import { closeFollowUp } from "@/lib/crm/follow-ups";
import { contextText, withSourceIds, wholeContext } from "@/lib/crm/full-context";
import { prepareBriefRequest, prepareBriefsPass, prepareMeetingBrief, prepareUpcomingBriefs, readBriefRequest, readMeetingBrief } from "@/lib/crm/meeting-brief";
import { withBriefs, withMeetingBriefs } from "@/lib/crm/meeting-brief-store";
import { runPrepareWorker } from "@/lib/crm/prepare-worker";
import { createTask } from "@/lib/crm/tasks";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { createProof } from "@/lib/crm/proof";
import { scopesForRole } from "@/lib/crm/scopes";
import { setTaskPrepareSettings } from "@/lib/crm/task-prepare";
import type { UserActor, WorkspaceRole } from "@/lib/crm/types";
import { createWorkspace, workspaceActors } from "@/lib/crm/workspaces";
import { saveMailbox } from "@/lib/crm/inbox";
import { getAdminPool, getPool } from "@/lib/db/pool";
import type { BriefContent } from "@/lib/meeting-brief";
import { sourceLabel } from "@/lib/meeting-brief";
import { savePushSubscription } from "@/lib/push";
import { createAgent, createUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "./helpers";

const HOUR = 3_600_000;
const TRANSCRIPT = "Mark Ridgeon: I don't know how we would price that yet.\nSarah Cole: I don't know how we'd get the front desk to actually use it. And Daniel Price, our Finance Director, approves anything over £10,000.\nMark Ridgeon: I'll send a version starting with one clinic.";
const saved = { key: process.env.LLM_API_KEY, mindcase: process.env.MINDCASE_API_KEY, limit: process.env.MINDCASE_MONTHLY_LIMIT_USD };

type Answer = Record<"summary" | "people" | "youOwe" | "theyOwe" | "questions" | "concerns" | "mentions", unknown[]>;
type Prompt = { model: string; max_tokens: number; reasoning_effort: string; system: string; user: string };

let mark: UserActor;
let sam: UserActor;
let calendarId: string;
let company: string;
let sarah: string;
let opportunity: string;
let counter = 0;
const mail: Record<string, string> = {};

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function join(user: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [mark.workspaceId, user.userId, role]);
  return { ...user, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role, scopes: scopesForRole(role) };
}

const SARAH = { name: "Sarah Cole", email: "sarah@northgate.test" };
const DANIEL = { name: "Daniel Price", email: "daniel@northgate.test" };

async function event(values: Record<string, unknown> = {}, start = new Date(Date.now() + HOUR)) {
  counter += 1;
  const row: Record<string, unknown> = {
    workspace_id: mark.workspaceId,
    user_id: mark.userId,
    connection_id: mail.connection,
    calendar_id: calendarId,
    provider_event_id: `event-${counter}`,
    ical_uid: `uid-${counter}`,
    subject: "Northgate Clinics: scope review",
    starts_at: start,
    ends_at: new Date(start.getTime() + HOUR / 2),
    attendees: JSON.stringify([SARAH, DANIEL]),
    ...values,
  };
  const keys = Object.keys(row);
  return (await sql<{ id: string }>(`insert into crm.calendar_events (${keys.join(", ")}) values (${keys.map((_, index) => `$${index + 1}`).join(", ")}) returning id`, Object.values(row)))[0].id;
}

async function email(values: { from: string; to?: string; body: string; at: Date; subject?: string }) {
  counter += 1;
  await sql(
    `insert into crm.mail_messages (workspace_id, user_id, source_id, folder_id, provider_message_id, internet_message_id, thread_key, subject, body_text, from_email, from_name, to_recipients, cc_recipients, sent_at, received_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, '[]'::jsonb, $13, $13)`,
    [mark.workspaceId, mark.userId, mail.source, mail.inbox, `m-${counter}`, `<m-${counter}@brief.test>`, `t-${counter}`, values.subject ?? "Numbers", values.body, values.from, values.from === SARAH.email ? SARAH.name : null, JSON.stringify([{ name: "", address: values.to ?? mark.email }]), values.at],
  );
}

function idOf(prompt: string, snippet: string) {
  const at = prompt.indexOf(snippet);
  assert.ok(at >= 0, `the model should read "${snippet}"`);
  return prompt.slice(0, at).match(/^\[s\d+\]$/gm)!.at(-1)!.slice(1, -1);
}

function gapId(prompt: string, label: string) {
  return prompt.split("\n").find((line) => line.includes(`: ${label} (`))?.split(":")[0] ?? "f999";
}

function empty(): Answer {
  return { summary: [], people: [], youOwe: [], theyOwe: [], questions: [], concerns: [], mentions: [] };
}

function outside(reply: (prompt: string) => Partial<Answer> = () => ({}), options: { status?: number; posts?: () => Response } = {}) {
  const prompts: Prompt[] = [];
  const lookups: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (String(input).includes("mindcase")) {
      lookups.push(body.params.urls);
      return options.posts?.() ?? Response.json({ status: "completed", data: [] });
    }
    prompts.push({ ...body, system: body.messages[0].content, user: body.messages[1].content });
    if (options.status) return new Response("down", { status: options.status });
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify({ ...empty(), ...reply(body.messages[1].content) }) }, finish_reason: "stop" }] });
  };
  return { fetchImpl, prompts, lookups };
}

async function prepared(id: string, reply?: (prompt: string) => Partial<Answer>): Promise<BriefContent> {
  return (await prepareMeetingBrief(mark, id, { fetchImpl: outside(reply).fetchImpl })).brief!.content;
}

const far = () => Date.now() + 280_000;

before(async () => {
  process.env.LLM_API_KEY = "test-key";
  delete process.env.MINDCASE_API_KEY;
  await resetDatabase();
  await reapplyMigrationsFrom("20270410100000_meeting_briefs.sql");
  mark = await createUser("mark@eclipse.test", "Mark Ridgeon");
  sam = await join(await createUser("sam@eclipse.test", "Sam Okafor"), "admin");
  await saveMailbox(mark, { email: mark.email, refreshToken: "refresh", accessToken: "access", expiresAt: new Date(Date.now() + HOUR).toISOString() });
  mail.connection = (await sql<{ id: string }>("select id from crm.mailbox_connections where user_id = $1", [mark.userId]))[0].id;
  calendarId = (await sql<{ id: string }>("insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, is_default, use_for_crm, created_at) values ($1, $2, $3, 'cal-1', 'Calendar', '#4124fb', true, true, now() - interval '120 days') returning id", [mark.workspaceId, mark.userId, mail.connection]))[0].id;
  mail.source = (await sql<{ id: string }>("insert into crm.mail_sources (workspace_id, user_id, connection_id, email) values ($1, $2, $3, $4) on conflict do nothing returning id", [mark.workspaceId, mark.userId, mail.connection, mark.email]))[0]?.id ?? (await sql<{ id: string }>("select id from crm.mail_sources where user_id = $1", [mark.userId]))[0].id;
  mail.inbox = (await sql<{ id: string }>("insert into crm.mail_folders (workspace_id, user_id, source_id, provider_folder_id, name, role) values ($1, $2, $3, 'inbox', 'Inbox', 'inbox') returning id", [mark.workspaceId, mark.userId, mail.source]))[0].id;
  company = (await createCompany(mark, { name: "Northgate Clinics", domain: "northgate.test" })).body.company.id;
  sarah = (await createContact(mark, { companyId: company, firstName: "Sarah", lastName: "Cole", email: SARAH.email, jobTitle: "Operations Director", linkedinUrl: "https://www.linkedin.com/in/sarah-cole" })).body.contact.id;
  opportunity = (await createOpportunity(mark, { companyId: company, name: "Northgate rollout", stageId: (await listPipeline(mark)).stages[0].id, value: 12400, currency: "GBP", primaryContactId: sarah })).body.opportunity.id;
  const call = (await createActivity(mark, { type: "call", title: "Plan", body: "Sarah seemed unsure about rolling it out everywhere.", contactId: sarah, occurredAt: new Date(Date.now() - 11 * 24 * HOUR).toISOString() })).body.activity.id;
  await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, summary, status) values ($1, $2, $3, $4, 'manual', $5, 'Sarah worries that nobody on reception will use it.', 'ready')", [mark.workspaceId, call, sarah, company, TRANSCRIPT]);
  await email({ from: SARAH.email, body: "I'll send the missed call numbers for October.", at: new Date(Date.now() - 9 * 24 * HOUR) });
  await email({ from: mark.email, to: SARAH.email, body: "We are worried about the timeline on our side too.", at: new Date(Date.now() - 8 * 24 * HOUR) });
});

beforeEach(async () => {
  await sql("delete from crm.calendar_events");
  await sql("delete from crm.mail_known_addresses");
  await sql("delete from private.rate_limits").catch(() => undefined);
});

after(async () => {
  for (const [name, value] of [["LLM_API_KEY", saved.key], ["MINDCASE_API_KEY", saved.mindcase], ["MINDCASE_MONTHLY_LIMIT_USD", saved.limit]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await getPool().end();
  await getAdminPool().end();
});

describe("what gets a brief", () => {
  const offered = async (id: string, actor = mark) => {
    const items = await listCalendarItems(mark, { start: new Date(Date.now() - 48 * HOUR), end: new Date(Date.now() + 48 * HOUR) });
    return (await withBriefs(actor, items, Date.now())).find((item) => item.id === id)?.brief ?? null;
  };

  it("offers one for a meeting with someone outside, contact or not", async () => {
    const known = await event();
    const unknown = await event({ attendees: JSON.stringify([{ name: "New Person", email: "new@elsewhere.test" }]) });
    const organiser = await event({ attendees: "[]", organizer: JSON.stringify({ name: "New Person", email: "new@elsewhere.test" }) });
    for (const id of [known, unknown, organiser]) assert.deepEqual(await offered(id), { id, ready: false, after: false });
  });

  it("counts a firm's info address only when the meeting is linked to a record", async () => {
    const attendees = JSON.stringify([{ name: "Vendor", email: "info@vendor.test" }]);
    const webinar = await event({ attendees });
    const known = await event({ attendees, company_ids: [company] });
    await assert.rejects(readMeetingBrief(mark, webinar), /not found/i);
    assert.equal((await readMeetingBrief(mark, known)).meeting.id, known);
  });

  it("offers none for anything else", async () => {
    const task = (await sql<{ id: string }>("insert into crm.tasks (workspace_id, title, owner_id, created_by_user_id) values ($1, 'Block', $2, $2) returning id", [mark.workspaceId, mark.userId]))[0].id;
    const shared = (await sql<{ id: string }>("insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, owner_email) values ($1, $2, $3, $4, 'Priya', '#4124fb', 'priya@partner.test') returning id", [mark.workspaceId, mark.userId, mail.connection, crypto.randomUUID()]))[0].id;
    const past = new Date(Date.now() - 3 * HOUR);
    const refused = {
      cancelled: await event({ is_cancelled: true }),
      declined: await event({ response_status: "declined" }),
      allDay: await event({ is_all_day: true }),
      ended: await event({}, past),
      block: await event({ task_id: task }),
      colleagues: await event({ attendees: JSON.stringify([{ name: "Sam", email: sam.email }, { name: "Someone", email: "anyone@eclipse.test" }]) }),
      alone: await event({ attendees: "[]" }),
      someoneElses: await event({ calendar_id: shared }),
    };
    for (const [name, id] of Object.entries(refused)) {
      assert.equal(await offered(id), null, name);
      const response = await prepareBriefRequest(mark, { eventId: id }, { fetchImpl: async () => assert.fail("nothing is asked") });
      assert.ok(response.status === 404 || response.status === 400, name);
    }
  });

  it("keeps one brief for a meeting on two calendars", async () => {
    const start = new Date(Date.now() + HOUR);
    const other = (await sql<{ id: string }>("insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color) values ($1, $2, $3, $4, 'Copy', '#4124fb') returning id", [mark.workspaceId, mark.userId, mail.connection, crypto.randomUUID()]))[0].id;
    const first = await event({ ical_uid: "twin" }, start);
    const second = await event({ ical_uid: "twin", calendar_id: other }, start);
    await prepared(first);
    const copy = await readMeetingBrief(mark, second);
    assert.equal(copy.meeting.id, second);
    assert.ok(copy.brief);
    await prepared(second);
    assert.deepEqual(await sql("select event_id from crm.meeting_briefs"), [{ event_id: first }]);
    assert.deepEqual(await offered(second), { id: second, ready: true, after: false });
    await sql("update crm.calendar_events set response_status = 'declined' where id = $1", [first]);
    await sql("update crm.calendar_events set response_status = 'accepted' where id = $1", [second]);
    assert.ok((await readMeetingBrief(mark, second)).brief, "the copy they accepted still opens it");
    const base = { subject: "x", startsAt: "a", endsAt: "b", icalUid: "twin", alsoIn: [], canCancel: false, granolaHref: null };
    const merged = (one: boolean[], two: boolean[]) =>
      mergeDuplicateEvents([one, two].map(([ready, done], index) => ({ ...base, calendarId: `${index}`, brief: { id: `${index}`, ready, after: done } })))[0].brief?.id;
    assert.deepEqual([merged([false, false], [true, false]), merged([true, false], [false, false]), merged([true, false], [false, true])], ["1", "0", "1"]);
  });

  it("gives the next meeting on a contact its brief", async () => {
    const id = await event({ contact_ids: [sarah] });
    const meetings = await withMeetingBriefs(mark, await getMeetings(mark, { contactId: sarah }));
    assert.deepEqual(meetings.nextBrief, { id, ready: false, after: false });
    assert.equal((await withMeetingBriefs(sam, await getMeetings(sam, { contactId: sarah }))).nextBrief, null);
  });

  useServerlessPool();
});

describe("what a brief says", () => {
  it("runs on Opus 5.5 with everything, and keeps only what its sources hold", async () => {
    const id = await event();
    await createProof(mark, { client: "Alder Dental", result: "Whole desk using it within a month", permission: "named" }, { source: "ui", operation: "create_proof" });
    await createProof(mark, { client: "Secret Surgery", description: "A surgery in Leeds", result: "Halved missed calls", permission: "described" }, { source: "ui", operation: "create_proof" });
    const { fetchImpl, prompts } = outside((prompt) => {
      const call = idOf(prompt, TRANSCRIPT);
      const numbers = idOf(prompt, "missed call numbers for October");
      const mine = idOf(prompt, "worried about the timeline on our side");
      return {
        summary: [{ text: "Sarah wants a smaller first phase.", sources: [call] }, { text: "Invented line.", sources: ["s9999"] }],
        people: [
          { guest: "g1", metBefore: true, role: "Chief Wizard", roleSource: call, note: "Invented note.", source: null },
          { guest: "g2", metBefore: false, role: "Finance Director", roleSource: `[${call}]`, note: "Sarah said he approves anything over £10,000.", source: call },
        ],
        youOwe: [{ text: "a version starting with one clinic", source: call }, { text: "a free trial", source: "s0" }, { text: "a discount" }],
        theyOwe: [{ text: "missed call numbers for October", source: numbers }],
        concerns: [
          { quote: "I don’t know how we'd get the front desk to actually use it", who: "Sarah", source: call },
          { quote: "We will never buy this from you", who: "Sarah", source: call },
          { quote: "nobody on reception will use it", who: "Sarah", source: call },
          { quote: "I don't know how we would price that", who: "Sarah", source: call },
          { quote: "We are worried about the timeline", who: "Sarah", source: mine },
        ],
        mentions: [
          { text: "Alder Dental had the whole desk using it within a month.", source: idOf(prompt, "Alder Dental (") },
          { text: "Secret Surgery halved missed calls.", source: idOf(prompt, "Secret Surgery (") },
          { text: "A surgery in Leeds halved missed calls.", source: idOf(prompt, "Secret Surgery (") },
          { text: "They had a call.", source: call },
        ],
      };
    });
    const view = await prepareMeetingBrief(mark, id, { fetchImpl });
    assert.equal(prompts.length, 1);
    assert.deepEqual([prompts[0].model, prompts[0].max_tokens, prompts[0].reasoning_effort], ["anthropic/claude-opus-5-5", 64_000, "high"]);
    const brief = view.brief!.content;
    assert.equal(brief.summary, "Sarah wants a smaller first phase.");
    assert.deepEqual(brief.people.map((person) => [person.name, person.role, person.firstMeeting, person.note?.text ?? null]), [
      ["Sarah Cole", "Operations Director", false, null],
      ["Daniel Price", "Finance Director", true, "Sarah said he approves anything over £10,000."],
    ]);
    assert.match(brief.people[0].history!, /^Your main contact\. One call and two emails since \w+( \d{4})?\.$/);
    assert.equal(brief.people[1].history, null);
    assert.deepEqual(brief.open.map((item) => [item.owes, item.text, item.source.label]), [["you", "a version starting with one clinic", "Call"], ["them", "missed call numbers for October", "Email"]]);
    assert.match(brief.open[0].source.href!, new RegExp(`^/contacts/${sarah}#activity-`));
    assert.match(brief.open[1].source.href!, /^\/mail\?thread=/);
    assert.deepEqual(brief.concerns.map((item) => [item.quote, item.who]), [["I don't know how we'd get the front desk to actually use it.", "Sarah"]]);
    assert.deepEqual(brief.mentions.map((item) => item.text), ["Alder Dental had the whole desk using it within a month.", "A surgery in Leeds halved missed calls."]);
    assert.equal(sourceLabel({ label: "Call", at: "2026-11-26T10:00:00Z", href: null }, "Sarah", new Date("2026-12-07")), "Sarah · Call · 26 Nov");
    assert.deepEqual((await readMeetingBrief(mark, id)).brief?.content, brief);
  });

  it("works out blank and unknown fields itself", async () => {
    const id = await event();
    const field = (await sql<{ id: string }>("insert into crm.ai_fields (workspace_id, label, question, kind, source, object, reads) values ($1, 'Champion', 'Who is the champion?', 'text', 'conversations', 'opportunity', '{calls}') returning id", [mark.workspaceId]))[0].id;
    await sql("insert into crm.ai_field_opportunity_answers (workspace_id, field_id, opportunity_id, state) values ($1, $2, $3, 'unknown')", [mark.workspaceId, field, opportunity]);
    const reply = (prompt: string) => ({
      questions: [
        { field: gapId(prompt, "Close date is blank"), question: "What would Daniel need to see to approve this before January?" },
        { field: gapId(prompt, "Close date is blank"), question: "A second question for the same gap?" },
        { field: gapId(prompt, "Champion is unknown"), question: "Who at reception would run the first month?" },
        { field: gapId(prompt, "Value is blank"), question: "What is it worth?" },
        { field: "Competitors is unknown", question: "Who else are you looking at?" },
      ],
    });
    assert.deepEqual((await prepared(id, reply)).questions, [
      { question: "What would Daniel need to see to approve this before January?", gap: "Close date is blank" },
      { question: "Who at reception would run the first month?", gap: "Champion is unknown" },
    ]);
    await sql("update crm.opportunities set expected_close_date = '2027-01-31' where id = $1", [opportunity]);
    assert.equal((await readMeetingBrief(mark, id)).brief?.stale, true);
    assert.deepEqual((await prepared(id, reply)).questions.map((item) => item.gap), ["Champion is unknown"]);
    await sql("update crm.opportunities set expected_close_date = null where id = $1", [opportunity]);
    await sql("delete from crm.ai_fields where id = $1", [field]);
  });

  it("keeps a concern from a call recorded on one microphone, where every line is under one name", async () => {
    const id = await event();
    const call = (await createActivity(mark, { type: "call", title: "One microphone", contactId: sarah, occurredAt: new Date(Date.now() - 6 * 24 * HOUR).toISOString() })).body.activity.id;
    await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, status) values ($1, $2, $3, $4, 'granola', $5, 'ready')", [mark.workspaceId, call, sarah, company, "Mark Ridgeon: How does it look?\nMark Ridgeon: The January start really worries me."]);
    const brief = await prepared(id, (prompt) => {
      const source = idOf(prompt, "The January start really worries me.");
      return { concerns: [{ quote: "The January start really worries me", who: "Sarah Cole", source }, { quote: "The January start really worries me", who: "Mark Ridgeon", source }] };
    });
    assert.deepEqual(brief.concerns.map((item) => [item.quote, item.who]), [["The January start really worries me.", null]]);
    await sql("delete from crm.activities where id = $1", [call]);
  });

  it("keeps long answers and long material whole", async () => {
    const id = await event();
    const end = `${"They talked it through at length. ".repeat(6_000)}The very last word.`;
    const said = `We need ${"many clinics and ".repeat(80)}one more`;
    await email({ from: SARAH.email, subject: "Long", body: `${said}. ${end}`, at: new Date(Date.now() - 7 * 24 * HOUR) });
    const owed = Array.from({ length: 40 }, (_, index) => `Thing ${index} ${"in full ".repeat(120)}end`);
    const brief = await prepared(id, (prompt) => {
      const source = idOf(prompt, "The very last word.");
      return { summary: [{ text: owed[0], sources: [source] }], youOwe: owed.map((text) => ({ text, source })), concerns: [{ quote: said, who: "Sarah", source }] };
    });
    assert.deepEqual(brief.open.map((item) => item.text), owed);
    assert.equal(brief.summary, owed[0]);
    assert.equal(brief.concerns[0].quote, `${said}.`);
    await sql("delete from crm.mail_messages where subject = 'Long'");
  });

  it("keeps the ids when the material is read in parts, and never shows them to Prepare", async () => {
    const sections = [{ title: "Calls", items: ["One.\n".repeat(100), "Two.\n".repeat(100)], sources: [1, 2].map(() => ({ kind: "call" as const, label: "Call", at: null, href: null })) }];
    assert.doesNotMatch(contextText(sections), /\[s1\]/);
    const systems: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      systems.push(JSON.parse(String(init?.body)).messages[0].content);
      return Response.json({ choices: [{ message: { content: '{"notes":"Kept."}' }, finish_reason: "stop" }] });
    };
    const options = { deadline: far(), purpose: "a brief.", limit: 600, fetchImpl };
    await wholeContext(mark, withSourceIds(sections).sections, { ...options, cited: true });
    assert.match(systems[0], /This part begins inside \[s1\]/);
    assert.match(systems.at(-1)!, /This part begins inside \[s2\]/);
    systems.length = 0;
    await wholeContext(mark, sections, options);
    assert.ok(systems.length > 0 && systems.every((system) => !system.includes("such as [s12]")));
  });

  it("reads email with a guest who isn't a contact", async () => {
    await email({ from: "new@elsewhere.test", subject: "Stranger", body: "Our budget is fixed until April.", at: new Date(Date.now() - 24 * HOUR) });
    const id = await event({ attendees: JSON.stringify([{ name: "New Person", email: "new@elsewhere.test" }]) });
    const { fetchImpl, prompts } = outside();
    const view = await prepareMeetingBrief(mark, id, { fetchImpl });
    assert.match(prompts[0].user, /Our budget is fixed until April\./);
    assert.doesNotMatch(prompts[0].user, /missed call numbers/);
    assert.match(view.brief!.content.people[0].history!, /^One email on /);
    await sql("delete from crm.mail_messages where subject = 'Stranger'");
  });

  it("says First meeting only when the records prove it", async () => {
    const reply = () => ({ people: [{ guest: "g1", metBefore: false }, { guest: "g2", metBefore: false }] });
    const flags = async (id: string) => (await prepared(id, reply)).people.map((person) => person.firstMeeting);
    assert.deepEqual(await flags(await event()), [false, true]);
    assert.equal((await prepared(await event(), () => ({ people: [{ guest: "g2" }] }))).people[1].firstMeeting, false);
    await event({}, new Date(Date.now() - 48 * HOUR));
    assert.deepEqual(await flags(await event()), [false, false]);
    await sql("update crm.calendar_events set response_status = 'declined' where starts_at < now()");
    const declined = await prepared(await event(), reply);
    assert.doesNotMatch(declined.people[0].history!, /meeting/, "a meeting they declined isn't counted");
    assert.equal(declined.people[1].history, null);
    await sql("delete from crm.calendar_events");
    assert.deepEqual(await flags(await event()), [false, false], "an earlier meeting that has left the calendar still counts");
    await sql("delete from crm.mail_known_addresses");
    await email({ from: DANIEL.email, subject: "Old", body: "Hello again.", at: new Date(Date.now() - 200 * 24 * HOUR) });
    assert.deepEqual(await flags(await event()), [false, false], "they were in touch before Orbit had the calendar");
    await sql("delete from crm.mail_messages where subject = 'Old'");
    const namesake = (await createContact(mark, { firstName: "Daniel", lastName: "Price", email: "dan@personal.test" })).body.contact.id;
    for (const name of ["Daniel Price", "Price, Daniel", "DANIEL  PRICE (Northgate)", "Daniel J Price", "Daniel", null]) {
      assert.deepEqual(await flags(await event({ attendees: JSON.stringify([SARAH, { ...DANIEL, name }]) })), [false, false], `${name} may be the contact`);
      await sql("delete from crm.mail_known_addresses");
    }
    await sql("update crm.contacts set archived_at = now() where id = $1", [namesake]);
    assert.deepEqual(await flags(await event()), [false, true]);
    await sql("update crm.calendars set created_at = now() - interval '80 days' where id = $1", [calendarId]);
    assert.deepEqual(await flags(await event()), [false, false], "the calendar hasn't been watched for long enough");
    await sql("update crm.calendars set created_at = now() - interval '120 days' where id = $1", [calendarId]);
  });

  it("never shows our side's words, or someone else's earlier email, as their concern", async () => {
    const ours = "The rollout date really worries us";
    const at = new Date(Date.now() - 5 * 24 * HOUR);
    const wraps = [
      `Thanks.\n\nOn Thu, 3 Dec 2026 at 10:00, Mark Ridgeon <mark@eclipse.test> wrote:\n> ${ours}`,
      `Thanks.\n\nOn Thu, 3 Dec 2026 at 10:00, Mark Ridgeon\n<mark@eclipse.test>\nwrote:\n${ours}`,
      `Thanks. On 3 Dec Mark wrote: ${ours}`,
      `Thanks.\n\n*From:* Mark Ridgeon\n*Sent:* Thursday\n${ours}`,
      `From: Mark Ridgeon\nSubject: Dates\n${ours}`,
      `Thanks.\n\n-----Original Message-----\n${ours}`,
      `Merci.\n\nLe 3 déc. 2026, Mark <mark@eclipse.test> a écrit :\n${ours}`,
      `You said:\n> ${ours}`,
    ];
    for (const [index, body] of wraps.entries()) await email({ from: SARAH.email, subject: "Voices", body: `Case ${index}. ${body}`.replace("Case 4. From", "From"), at });
    await email({ from: "leaver@eclipse.test", to: SARAH.email, subject: "Voices", body: "Colleague here. Our own team cannot staff this.", at });
    await email({ from: mark.email, to: SARAH.email, subject: "Voices", body: "We have never done this before.", at: new Date(at.getTime() - HOUR) });
    await email({ from: SARAH.email, subject: "Voices", body: "Pasting it here. We have never done this before. But budgets are very tight.", at });
    await email({ from: DANIEL.email, subject: "Voices", body: "The invoice terms are far too short.", at: new Date(at.getTime() - HOUR) });
    await email({ from: SARAH.email, subject: "Voices", body: "From Daniel today: The invoice terms are far too short.", at });
    const logged = (await createActivity(mark, { type: "email", title: "Logged", body: `Logged reply. On 3 Dec Mark wrote: ${ours}`, contactId: sarah, occurredAt: at.toISOString(), metadata: { direction: "inbound", from: SARAH.email } })).body.activity.id;
    const campaign = (await sql<{ id: string }>("insert into crm.campaigns (workspace_id, provider, channel, external_id, name) values ($1, 'smartlead', 'email', 'voices', 'Voices') returning id", [mark.workspaceId]))[0].id;
    const prospect = (await sql<{ id: string }>("insert into crm.campaign_prospects (workspace_id, campaign_id, contact_id) values ($1, $2, $3) returning id", [mark.workspaceId, campaign, sarah]))[0].id;
    const pitch = "Most clinics lose a third of calls";
    for (const [direction, body] of [["outbound", `Pitch. ${pitch}.`], ["inbound", `Reply A. Not now. ${pitch}.`], ["inbound", `Reply B. On 3 Dec Mark wrote: ${ours}`]]) {
      await sql("insert into crm.campaign_messages (workspace_id, campaign_id, prospect_id, channel, direction, body, sent_at) values ($1, $2, $3, 'email', $4, $5, $6)", [mark.workspaceId, campaign, prospect, direction, body, at]);
    }
    const { fetchImpl, prompts } = outside((prompt) => {
      const say = (near: string, quote: string) => ({ quote, who: "Sarah Cole", source: idOf(prompt, near) });
      return {
        concerns: [
          ...wraps.map((body, index) => say(index === 4 ? "Subject: Dates" : `Case ${index}.`, ours)),
          say("Colleague here.", "Our own team cannot staff this"),
          say("Pasting it here.", "We have never done this before"),
          say("From Daniel today", "The invoice terms are far too short"),
          say("Logged reply.", ours),
          say("Pitch.", pitch),
          say("Reply A.", pitch),
          say("Reply B.", ours),
          say("Pasting it here.", "budgets are very tight"),
        ],
      };
    });
    const brief = (await prepareMeetingBrief(mark, await event(), { fetchImpl })).brief!.content;
    assert.deepEqual(brief.concerns.map((item) => [item.quote, item.who]), [["budgets are very tight.", "Sarah"]]);
    assert.ok(prompts[0].user.split(ours).length > wraps.length, "the model still reads the whole email");
    await sql("delete from crm.mail_messages where subject = 'Voices'");
    await sql("delete from crm.activities where id = $1", [logged]);
    await sql("delete from crm.campaigns where id = $1", [campaign]);
  });

  it("drops a speaker who may be one of ours", async () => {
    const call = (await createActivity(mark, { type: "call", title: "Three voices", contactId: sarah, occurredAt: new Date(Date.now() - 6 * 24 * HOUR).toISOString() })).body.activity.id;
    await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, status) values ($1, $2, $3, $4, 'manual', $5, 'ready')", [mark.workspaceId, call, sarah, company, "Okafor, Sam (Eclipse): We are short of people.\nSam: The date may slip badly.\nThem: Our board is nervous about this."]);
    const brief = await prepared(await event(), (prompt) => ({
      concerns: ["We are short of people", "The date may slip badly", "Our board is nervous about this"].map((quote) => ({ quote, who: "Sarah Cole", source: idOf(prompt, "Three voices") })),
    }));
    assert.deepEqual(brief.concerns.map((item) => [item.quote, item.who]), [["Our board is nervous about this.", "Sarah"]]);
    await sql("delete from crm.activities where id = $1", [call]);
  });

  it("never names a Described only client anywhere, unless they are who you're meeting", async () => {
    await createProof(mark, { client: "The Harbour & Quay (UK) L.L.P.", description: "A law firm", result: "Saved a day", permission: "described" }, { source: "ui", operation: "create_proof" });
    await createProof(mark, { client: "Northgate Clinics Limited", description: "A clinic group", result: "Fewer missed calls", permission: "described" }, { source: "ui", operation: "create_proof" });
    const brief = await prepared(await event(), (prompt) => {
      const source = idOf(prompt, TRANSCRIPT);
      const proof = idOf(prompt, "Alder Dental (");
      return {
        summary: ["Harbour and Quay did this.", "Northgate Clinics wants a pilot."].map((text) => ({ text, sources: [source] })),
        people: [{ guest: "[g1]", note: "Knows Harbour & Quay LLP.", source }, { guest: " [G2] ", note: "Approves spending.", source }],
        youOwe: [{ text: "the Harbour & Quay’s case study", source }, { text: "a version", source }],
        theyOwe: [{ text: "an intro to HARBOUR AND QUAY", source }],
        questions: [{ field: gapId(prompt, "Close date is blank"), question: "Have you spoken to HarbourandQuay?" }],
        mentions: [{ text: "Harbour & Quay saved a day.", source: proof }, { text: "A law firm saved a day.", source: proof }],
      };
    });
    assert.doesNotMatch(JSON.stringify(brief), /harbour/i);
    assert.equal(brief.summary, "Northgate Clinics wants a pilot.");
    assert.deepEqual(brief.people.map((person) => person.note?.text ?? null), [null, "Approves spending."]);
    assert.deepEqual([brief.open.map((item) => item.text), brief.questions, brief.mentions.map((item) => item.text)], [["a version"], [], ["A law firm saved a day."]]);
  });

  it("keeps an everyday word that is also a Described only client's name", async () => {
    await createProof(mark, { client: "Next PLC", description: "A retailer", result: "Faster returns", permission: "described" }, { source: "ui", operation: "create_proof" });
    const brief = await prepared(await event(), (prompt) => {
      const source = idOf(prompt, TRANSCRIPT);
      return { youOwe: ["the next version", "what we did for Next", "the NEXT plc case study"].map((text) => ({ text, source })) };
    });
    assert.deepEqual(brief.open.map((item) => item.text), ["the next version"]);
    await sql("delete from crm.proof_entries where client = 'Next PLC'");
  });

  it("loses only a badly shaped entry, and fails on a reply with nothing in it", async () => {
    const reply = (prompt: string) => {
      const source = idOf(prompt, TRANSCRIPT);
      return { summary: "not a list", people: [null, { guest: 3 }], youOwe: [{ text: 7, source }, "words", { text: "a version", source }], questions: {}, concerns: [{ quote: null }] } as unknown as Partial<Answer>;
    };
    const brief = await prepared(await event(), reply);
    assert.deepEqual([brief.summary, brief.open.map((item) => item.text), brief.people.length], ["", ["a version"], 2]);
    for (const content of ["No idea.", "{}", '{"error":"no"}']) {
      const fetchImpl: typeof fetch = async () => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
      await assert.rejects(prepareMeetingBrief(mark, await event(), { fetchImpl }), /unusable/);
    }
  });

  it("links only https news", async () => {
    for (const url of ["http://news.test/a", "https://news.test/b"]) await sql("insert into crm.market_notes (workspace_id, kind, headline, url, company_id) values ($1, 'signal', $2, $2, $3)", [mark.workspaceId, url, company]);
    const brief = await prepared(await event(), (prompt) => ({ youOwe: ["http://news.test/a", "https://news.test/b"].map((url) => ({ text: url, source: idOf(prompt, url) })) }));
    assert.deepEqual(brief.open.map((item) => item.source.href), [null, "https://news.test/b"]);
    await sql("delete from crm.market_notes");
  });

  it("leaves a guest who declined out of who's coming", async () => {
    const id = await event({ attendees: JSON.stringify([SARAH, { ...DANIEL, response: "declined" }]) });
    assert.deepEqual((await prepared(id)).people.map((person) => person.name), ["Sarah Cole"]);
  });

  useServerlessPool();
});

describe("LinkedIn posts", () => {
  before(() => {
    process.env.MINDCASE_API_KEY = "test-mindcase";
    process.env.MINDCASE_MONTHLY_LIMIT_USD = "20";
  });
  after(() => {
    delete process.env.MINDCASE_API_KEY;
  });

  const text = `Opening a fourth clinic in March. ${"More about it. ".repeat(100)}The end.`;
  const posts = () => Response.json({ status: "completed", data: [{ postUrl: "https://www.linkedin.com/posts/1", postedDate: "2026-12-07", authorName: "Sarah Cole", postText: text }] });
  const mention = (prompt: string) => ({ mentions: [{ text: "Sarah posted about opening a fourth clinic.", source: idOf(prompt, "Opening a fourth clinic") }] });

  it("uses a whole post, logs the lookup and reuses it for a day", async () => {
    const first = outside(mention, { posts });
    const brief = (await prepareMeetingBrief(mark, await event(), { fetchImpl: first.fetchImpl })).brief!.content;
    assert.ok(first.prompts[0].user.includes(text));
    assert.deepEqual(brief.mentions[0].source, { label: "LinkedIn", at: "2026-12-07T00:00:00.000Z", href: "https://www.linkedin.com/posts/1" });
    assert.deepEqual(await sql("select agent, rows, source from crm.data_usage"), [{ agent: "linkedin/posts", rows: 1, source: "meeting brief" }]);
    const second = outside(mention, { posts });
    await prepareMeetingBrief(mark, await event(), { fetchImpl: second.fetchImpl });
    assert.equal(second.lookups.length, 0);
    await sql(`update crm.meeting_briefs set posts = replace(posts::text, to_char(now() at time zone 'utc', 'YYYY-'), '2020-')::jsonb`);
    const third = outside(undefined, { posts });
    await prepareMeetingBrief(mark, await event(), { fetchImpl: third.fetchImpl });
    assert.equal(third.lookups.length, 1);
  });

  it("doesn't look up a guest who declined", async () => {
    await sql("update crm.meeting_briefs set posts = '{}'");
    const faked = outside(undefined, { posts });
    await prepareMeetingBrief(mark, await event({ attendees: JSON.stringify([{ ...SARAH, response: "declined" }, DANIEL]) }), { fetchImpl: faked.fetchImpl });
    assert.equal(faked.lookups.length, 0);
  });

  it("keeps a paid lookup when the model then fails", async () => {
    const id = await event();
    await assert.rejects(prepareMeetingBrief(mark, id, { fetchImpl: outside(undefined, { posts, status: 400 }).fetchImpl }));
    const again = outside(mention, { posts });
    await prepareMeetingBrief(mark, id, { fetchImpl: again.fetchImpl });
    assert.equal(again.lookups.length, 0);
  });

  it("carries on when the lookup fails or the month's limit is reached", async () => {
    const failing = outside(undefined, { posts: () => new Response("down", { status: 500 }) });
    assert.ok((await prepareMeetingBrief(mark, await event(), { fetchImpl: failing.fetchImpl })).brief);
    assert.equal(failing.lookups.length, 1);
    process.env.MINDCASE_MONTHLY_LIMIT_USD = "0";
    const capped = outside(undefined, { posts });
    assert.ok((await prepareMeetingBrief(mark, await event(), { fetchImpl: capped.fetchImpl })).brief);
    assert.equal(capped.lookups.length, 0);
  });

  useServerlessPool();
});

describe("who sees a brief", () => {
  it("is the person whose calendar it is on, and nobody else", async () => {
    const id = await event({ contact_ids: [sarah], company_ids: [company] });
    await prepared(id, (prompt) => ({ summary: [{ text: "Private words.", sources: [idOf(prompt, TRANSCRIPT)] }] }));
    const rows = (actor: UserActor) => withActor(actor, async (db) => (await db.query("select * from crm.meeting_briefs")).rowCount);
    assert.equal(await rows(mark), 1);
    assert.equal(await rows(sam), 0);
    await assert.rejects(withActor(mark, (db) => db.query("delete from crm.meeting_briefs")), /permission denied/);
    assert.equal((await readBriefRequest(sam, { eventId: id })).status, 404);
    assert.equal((await prepareBriefRequest(sam, { eventId: id })).status, 404);
    assert.equal((await readBriefRequest(null, { eventId: id })).status, 401);
    const agent = await createAgent(mark.workspaceId, ["crm:read"]);
    await assert.rejects(withActor(agent.actor, (db) => db.query("select * from crm.meeting_briefs")), /permission denied/);
    await assert.rejects(withActor(sam, (db) => db.query("insert into crm.meeting_briefs (event_id, user_id, workspace_id) values ($1, $2, $3)", [id, sam.userId, sam.workspaceId])));
    const focus = { path: `/contacts/${sarah}`, search: "", selection: null, focus: { kind: "calendar_event" as const, id } };
    assert.match(await pageContext(mark, focus), /meeting brief for it.*Private words\./);
    assert.doesNotMatch(await pageContext(sam, focus), /Private words/);
  });

  it("keeps two workspaces apart", async () => {
    const other = await createWorkspace(mark, { name: "Mark Ridgeon" });
    const away = (await workspaceActors(mark)).find((actor) => actor.workspaceId === other.id)!;
    const theirs = (await createCompany(away, { name: "Northgate elsewhere", domain: "northgate.test" })).body.company.id;
    const contact = (await createContact(away, { companyId: theirs, firstName: "Sarah", lastName: "Elsewhere", email: SARAH.email, notes: "Only in the other workspace." })).body.contact.id;
    await createActivity(away, { type: "note", title: "Elsewhere", body: "A note from the other workspace.", contactId: contact, occurredAt: new Date(Date.now() - HOUR).toISOString() });
    const id = await event();
    const { fetchImpl, prompts } = outside((prompt) => ({ youOwe: [{ text: "a version", source: idOf(prompt, TRANSCRIPT) }] }));
    const view = await prepareMeetingBrief(away, id, { fetchImpl });
    assert.match(prompts[0].user, /front desk/);
    assert.doesNotMatch(prompts[0].user, /other workspace|Elsewhere/);
    assert.match(view.brief!.content.open[0].source.href!, new RegExp(`^/open\\?workspace=${mark.workspaceId}&to=%2Fcontacts%2F`));
    const focus = { path: "/calendar", search: "", selection: null, focus: { kind: "calendar_event" as const, id } };
    assert.match(await pageContext(mark, focus), /meeting brief/);
    assert.doesNotMatch(await pageContext(away, focus), /meeting brief/);
    await sql("update crm.calendar_events set workspace_id = $2 where id = $1", [id, other.id]);
    assert.deepEqual(await sql("select 1 from crm.meeting_briefs"), []);
    await sql("delete from crm.workspace_members where workspace_id = $1", [other.id]);
  });

  it("isn't shown once its records have left the workspace", async () => {
    const guest = (await createContact(mark, { firstName: "Moving", lastName: "Person", email: "moving@away.test" })).body.contact.id;
    const id = await event({ attendees: JSON.stringify([{ name: "Moving Person", email: "moving@away.test" }]) });
    await prepared(id);
    assert.ok((await readMeetingBrief(mark, id)).brief);
    await sql("delete from crm.contacts where id = $1", [guest]);
    const view = await readMeetingBrief(mark, id);
    assert.deepEqual([view.brief, view.canPrepare], [null, true]);
  });

  it("stays through a calendar sync and goes with the event", async () => {
    const start = new Date(Math.ceil((Date.now() + HOUR) / HOUR) * HOUR);
    const id = await event({ provider_event_id: "kept" }, start);
    await prepared(id);
    let events: unknown[] = [
      {
        id: "kept",
        iCalUId: "kept-uid",
        subject: "Northgate Clinics: scope review",
        start: { dateTime: start.toISOString().slice(0, 19), timeZone: "UTC" },
        end: { dateTime: new Date(start.getTime() + HOUR).toISOString().slice(0, 19), timeZone: "UTC" },
        attendees: [SARAH, DANIEL].map((person) => ({ emailAddress: { name: person.name, address: person.email } })),
      },
    ];
    const graph: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("calendarView")) return Response.json({ value: events });
      if (url.includes("/me/calendars")) return Response.json({ value: [{ id: "cal-1", name: "Calendar", isDefaultCalendar: true, canEdit: true, owner: { address: mark.email } }] });
      return Response.json({ value: [] });
    };
    const sync = () => syncCalendar(mark, { fetchImpl: graph, force: true });
    process.env.MICROSOFT_CLIENT_ID ??= "client";
    process.env.MICROSOFT_CLIENT_SECRET ??= "secret";
    assert.equal((await sync()).saved, 1);
    assert.equal((await sql<{ ical_uid: string }>("select ical_uid from crm.calendar_events where id = $1", [id]))[0].ical_uid, "kept-uid");
    assert.ok((await readMeetingBrief(mark, id)).brief);
    events = [];
    await sync();
    assert.deepEqual(await sql("select 1 from crm.meeting_briefs"), []);
  });

  it("can't be read by someone removed from the workspace", async () => {
    const id = await event();
    await prepared(id);
    const held = await sql<{ role: string; created_at: Date }>("delete from crm.workspace_members where workspace_id = $1 and user_id = $2 returning role, created_at", [mark.workspaceId, mark.userId]);
    const seen = await withActor(mark, async (db) => (await db.query("select 1 from crm.meeting_briefs")).rowCount);
    await sql("insert into crm.workspace_members (workspace_id, user_id, role, created_at) values ($1, $2, $3, $4)", [mark.workspaceId, mark.userId, held[0].role, held[0].created_at]);
    assert.equal(seen, 0);
  });

  useServerlessPool();
});

describe("the automatic run", () => {
  const at = (hour: number, minute = 0) => new Date(Date.UTC(2027, 0, 12, hour, minute));
  const run = (now: Date, options: Parameters<typeof outside>[1] = {}) => {
    const faked = outside(undefined, options);
    return prepareUpcomingBriefs([mark], { deadline: far(), now, fetchImpl: faked.fetchImpl }).then((report) => ({ ...report, calls: faked.prompts.length }));
  };
  const touch = () => createActivity(mark, { type: "note", title: "New", body: "Something changed.", contactId: sarah, occurredAt: new Date(Date.now() - 1_000).toISOString() });

  it("prepares one brief about 30 minutes before, at any hour, and never again", async () => {
    const id = await event({}, at(5));
    assert.equal((await run(at(4))).calls, 0);
    assert.deepEqual(await run(at(4, 16)), { prepared: 1, fresh: 0, failed: 0, calls: 1 });
    await touch();
    await email({ from: SARAH.email, subject: "Late", body: "One more thing.", at: new Date() });
    for (const minute of [30, 45, 59]) assert.equal((await run(at(4, minute))).calls, 0);
    assert.equal((await readMeetingBrief(mark, id)).brief?.stale, true);
    await event({}, at(9, 10));
    assert.equal((await run(at(9))).prepared, 1);
    await event({}, at(10));
    assert.equal((await run(at(10, 1))).calls, 0);
    await sql("delete from crm.mail_messages where subject = 'Late'");
  });

  it("makes one for a meeting on calendars in two workspaces, whichever copy was tried", async () => {
    const other = await createWorkspace(mark, { name: "Both" });
    const first = await event({ ical_uid: "two-workspaces" }, at(14));
    const second = await event({ ical_uid: "two-workspaces" }, at(14));
    await sql("update crm.calendar_events set workspace_id = $2 where id = $1", [second, other.id]);
    const actors = await workspaceActors(mark);
    const { fetchImpl, prompts } = outside();
    const again = () => prepareUpcomingBriefs(actors, { deadline: far(), now: at(13, 30), fetchImpl });
    await again();
    assert.equal(prompts.length, 1);
    for (const id of [first, second]) await prepareMeetingBrief(mark, id, { fetchImpl: outside(undefined, { status: 400 }).fetchImpl }).catch(() => undefined);
    await again();
    assert.equal(prompts.length, 1);
    await sql("delete from crm.workspace_members where workspace_id = $1", [other.id]);
  });

  it("leaves one the person prepared earlier alone", async () => {
    await prepared(await event({}, at(14)));
    await touch();
    assert.equal((await run(at(13, 30))).calls, 0);
  });

  it("tries once, carries on with the next meeting, and leaves Prepare to the person", async () => {
    const id = await event({}, at(14));
    await event({}, at(14, 5));
    const first = await run(at(13, 30), { status: 504 });
    assert.deepEqual([first.failed, first.calls], [2, 2]);
    assert.equal((await run(at(13, 45))).calls, 0);
    const view = await readMeetingBrief(mark, id);
    assert.equal(view.brief, null);
    assert.ok(await prepared(id));
  });

  it("tries again at the next run when the provider refused the request", async () => {
    await event({}, at(14));
    await event({}, at(14, 5));
    assert.equal((await run(at(13, 25), { status: 503 })).calls, 1);
    assert.equal((await run(at(13, 40))).prepared, 2);
    assert.equal((await run(at(13, 50))).calls, 0);
  });

  it("still runs when the person's own try failed", async () => {
    const id = await event({}, at(14));
    await assert.rejects(prepareMeetingBrief(mark, id, { fetchImpl: outside(undefined, { status: 400 }).fetchImpl }));
    assert.equal((await run(at(13, 30))).prepared, 1);
  });

  it("follows the switch and stops without time", async () => {
    await event({}, at(14));
    await setTaskPrepareSettings(mark, { prepareEachMorning: false });
    assert.equal((await run(at(13, 30))).calls, 0);
    await setTaskPrepareSettings(mark, { prepareEachMorning: true });
    assert.equal((await prepareUpcomingBriefs([mark], { deadline: Date.now() + 60_000, now: at(13, 30), fetchImpl: async () => assert.fail("no time") })).prepared, 0);
    const { fetchImpl } = outside();
    assert.deepEqual(await prepareBriefsPass({ deadline: far(), now: at(13, 30), fetchImpl, targets: [{ actor: mark, actors: [mark] }, { actor: sam, actors: [sam] }] }), { prepared: 1, fresh: 0, failed: 0, more: false });
  });

  it("gives each pass its own chance and never chains without progress", async () => {
    const none = { prepared: 0, fresh: 0, failed: 0, more: false };
    type Step = () => Promise<typeof none>;
    const idle: Step = async () => none;
    const worker = async (options: Parameters<typeof runPrepareWorker>[0], briefs: Step, followUps: Step, tasks: Step) => {
      const log: string[] = [];
      await runPrepareWorker(options, {
        briefs: async () => (log.push("briefs"), briefs()),
        followUps: async () => (log.push("follow-ups"), followUps()),
        tasks: async () => (log.push("tasks"), tasks()),
        start: async (next) => (log.push(`start ${next?.from ?? "all"}`), true),
      });
      return log;
    };
    const fails: Step = async () => {
      throw new Error("broken");
    };
    const more: Step = async () => ({ ...none, prepared: 1, more: true });
    const soon = Date.now() + 1_000;
    assert.deepEqual(await worker({ deadline: far() }, fails, fails, idle), ["briefs", "follow-ups", "tasks"]);
    assert.deepEqual(await worker({ deadline: soon }, more, idle, idle), ["briefs", "start all"]);
    assert.deepEqual(await worker({ deadline: soon }, fails, idle, idle), ["briefs", "start follow-ups"]);
    assert.deepEqual(await worker({ deadline: soon, from: "follow-ups" }, idle, more, idle), ["follow-ups", "start follow-ups"]);
    assert.deepEqual(await worker({ deadline: soon, from: "follow-ups" }, idle, fails, idle), ["follow-ups", "start tasks"]);
    assert.deepEqual(await worker({ deadline: soon, from: "tasks" }, idle, idle, more), ["tasks", "start tasks"]);
    assert.deepEqual(await worker({ deadline: soon, from: "tasks" }, idle, idle, fails), ["tasks"]);
  });

  it("never prepares the same meeting twice at once", async () => {
    const id = await event({}, at(14));
    const inner: Awaited<ReturnType<typeof run>>[] = [];
    let second: Awaited<ReturnType<typeof prepareBriefRequest>> | null = null;
    const { fetchImpl } = outside();
    await prepareMeetingBrief(mark, id, {
      fetchImpl: async (input, init) => {
        second = await prepareBriefRequest(mark, { eventId: id }, { fetchImpl });
        inner.push(await run(at(13, 30)));
        return fetchImpl(input, init);
      },
    });
    assert.equal(second!.status, 409);
    assert.equal(inner[0].calls, 0);
    await sql("update crm.meeting_briefs set started_at = now() - interval '311 seconds'");
    assert.equal((await prepareBriefRequest(mark, { eventId: id }, { fetchImpl })).status, 200);
  });

  useServerlessPool();
});

describe("the reminder before a meeting", () => {
  it("opens the brief when there is one and the call when there isn't", async () => {
    await savePushSubscription(mark, { endpoint: "https://web.push.apple.com/phone", keys: { p256dh: "BKey", auth: "auth" } }, "iPhone");
    const start = new Date(Date.now() + 5 * 60_000);
    const join = "https://teams.microsoft.com/l/meetup-join/abc";
    const id = await event({ subject: "With brief", online_meeting_url: join }, start);
    await event({ subject: "Without", online_meeting_url: join }, start);
    await prepared(id);
    const sent: { title: string; body: string; url: string }[] = [];
    await calendarAlerts(mark, { send: async (_subscription, payload) => void sent.push(JSON.parse(payload)) });
    const [withBrief, without] = ["With brief", "Without"].map((title) => sent.find((item) => item.title.startsWith(title))!);
    assert.match(withBrief.url, new RegExp(`^/calendar\\?date=\\d{4}-\\d\\d-\\d\\d&brief=${id}$`));
    assert.match(withBrief.body, /Tap for the brief$/);
    assert.equal(without.url, join);
    assert.match(without.body, /Tap to join$/);
  });

  it("links the copy on the person's own calendar, never one on a colleague's", async () => {
    const shared = (await sql<{ id: string }>("insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, owner_email) values ($1, $2, $3, 'shared', 'Priya', '#4124fb', 'priya@partner.test') returning id", [mark.workspaceId, mark.userId, mail.connection]))[0].id;
    for (const ownFirst of [true, false, true, false]) {
      await sql("delete from crm.calendar_events");
      await sql("delete from crm.push_log");
      const start = new Date(Date.now() + 5 * 60_000);
      const copy = (own: boolean) => event({ ical_uid: "both", calendar_id: own ? calendarId : shared }, start);
      const first = await copy(ownFirst);
      const second = await copy(!ownFirst);
      await prepared(ownFirst ? first : second);
      const sent: { url: string }[] = [];
      await calendarAlerts(mark, { send: async (_subscription, payload) => void sent.push(JSON.parse(payload)) });
      assert.equal(sent.length, 1);
      assert.ok(sent[0].url.endsWith(ownFirst ? first : second));
    }
    await sql("delete from crm.calendar_events");
    await sql("delete from crm.calendars where id = $1", [shared]);
  });

  it("opens the meeting's own workspace, and the call when they declined", async () => {
    const other = await createWorkspace(mark, { name: "Second" });
    const home = (await workspaceActors(mark))[0];
    const start = new Date(Date.now() + 4 * 60_000);
    const join = "https://teams.microsoft.com/l/meetup-join/abc";
    const id = await event({ subject: "Away" }, start);
    const plain = await event({ subject: "Plain" }, start);
    const declined = await event({ subject: "Declined", online_meeting_url: join }, start);
    await prepared(declined);
    await sql("update crm.calendar_events set response_status = 'declined' where id = $1", [declined]);
    await sql("update crm.calendar_events set workspace_id = $2 where id = any($1::uuid[])", [[id, plain], other.id]);
    await prepared(id);
    const sent: { title: string; url: string }[] = [];
    await calendarAlerts(home, { send: async (_subscription, payload) => void sent.push(JSON.parse(payload)) });
    const url = (title: string) => sent.find((item) => item.title.startsWith(title))!.url;
    assert.ok(url("Away").startsWith(`/open?workspace=${other.id}&to=${encodeURIComponent("/calendar?date=")}`) && url("Away").endsWith(id));
    assert.equal(url("Plain"), `/open?workspace=${home.workspaceId}&to=%2Fcalendar`);
    assert.equal(url("Declined"), join);
    await sql("delete from crm.workspace_members where workspace_id = $1", [other.id]);
  });

  useServerlessPool();
});

describe("after the call", () => {
  const start = () => new Date(Date.now() - 2 * HOUR);

  async function call(at: Date, values: { user?: UserActor; draft?: boolean; taskIds?: string[]; status?: string; summary?: string } = {}) {
    counter += 1;
    const user = values.user ?? mark;
    const id = (await createActivity(mark, { type: "meeting", title: "Scope review", contactId: sarah, companyId: company, occurredAt: at.toISOString() })).body.activity.id;
    const items = (values.taskIds ?? []).map((taskId) => ({ id: taskId, title: "x", status: "accepted", taskId }));
    await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, summary, status, action_items) values ($1, $2, $3, $4, 'granola', 'Sarah Cole: Leeds.', $5, $6, $7::jsonb)", [mark.workspaceId, id, sarah, company, values.summary ?? "They'll start with Leeds.", values.status ?? "ready", JSON.stringify(items)]);
    if (values.draft) {
      await sql(
        `insert into crm.follow_up_suggestions (workspace_id, user_id, activity_id, company_id, source, external_id, call_at, person_name, person_email, recipients, subject, body)
         values ($1, $2, $3, $4, 'granola', $5, $6, 'Sarah Cole', $7, $8::jsonb, 'Starting with Leeds', 'Hi Sarah and Daniel')`,
        [mark.workspaceId, user.userId, id, company, `after-${counter}`, at, SARAH.email, JSON.stringify([SARAH, DANIEL].map((person) => ({ name: person.name, address: person.email })))],
      );
    }
    return id;
  }

  const linked = (at: Date, values: Record<string, unknown> = {}) => event({ contact_ids: [sarah], company_ids: [company], ...values }, at);
  const refs = async (id: string) => {
    const items = await listCalendarItems(mark, { start: new Date(Date.now() - 48 * HOUR), end: new Date(Date.now() + 48 * HOUR) });
    return (await withBriefs(mark, items, Date.now())).find((item) => item.id === id)?.brief ?? null;
  };

  beforeEach(async () => {
    await sql("delete from crm.activities where title = 'Scope review'");
  });

  it("shows the notes, the whole draft and the tasks the person can see", async () => {
    const at = start();
    const id = await linked(at);
    const mine = (await createTask(mark, { title: "Send the revised proposal", companyId: company, dueDate: "2027-01-15" })).body.task.id;
    const hidden = (await createTask(sam, { title: "Sam's own task", companyId: company })).body.task.id;
    const activity = await call(at, { draft: true, taskIds: [mine, hidden] });
    const { after: shown, brief, canPrepare } = await readMeetingBrief(mark, id);
    assert.deepEqual([brief, canPrepare], [null, false]);
    assert.equal(shown?.summary, "They'll start with Leeds.");
    assert.deepEqual(shown?.notes, { label: "Open call notes", at: null, href: `/contacts/${sarah}#activity-${activity}` });
    assert.deepEqual(shown?.followUp && { ...shown.followUp, id: "" }, { id: "", to: [{ name: "Sarah Cole", address: SARAH.email }, { name: "Daniel Price", address: DANIEL.email }], subject: "Starting with Leeds", body: "Hi Sarah and Daniel" });
    assert.deepEqual(shown?.tasks.map((task) => task.title), ["Send the revised proposal"]);
    assert.deepEqual(await refs(id), { id, ready: false, after: true });
    const meetings = await withMeetingBriefs(mark, await getMeetings(mark, { contactId: sarah }));
    assert.deepEqual(meetings.recent.map((meeting) => meeting.brief), [{ id, ready: false, after: true }]);
    await closeFollowUp(mark, shown!.followUp!.id, "dismissed");
    assert.equal((await readMeetingBrief(mark, id)).after?.followUp, null);
  });

  it("keeps the brief beside it", async () => {
    const at = new Date(Date.now() + HOUR);
    const id = await linked(at);
    await prepared(id);
    const past = start();
    await sql("update crm.calendar_events set starts_at = $2, ends_at = $3 where id = $1", [id, past, new Date(past.getTime() + HOUR / 2)]);
    await call(past);
    const view = await readMeetingBrief(mark, id);
    assert.ok(view.brief && view.after);
    assert.deepEqual([view.after.followUp, view.after.tasks], [null, []]);
  });

  it("never shows a colleague's draft for a meeting both had", async () => {
    const at = start();
    const id = await linked(at);
    await call(at, { draft: true, user: sam });
    assert.equal((await readMeetingBrief(mark, id)).after?.followUp, null);
    assert.equal((await readBriefRequest(sam, { eventId: id })).status, 404);
  });

  it("needs notes that are ready and belong to this meeting", async () => {
    const at = start();
    const id = await linked(at);
    await call(at, { status: "pending" });
    assert.equal(await refs(id), null);
    await call(new Date(at.getTime() - HOUR));
    assert.equal(await refs(id), null, "an earlier call");
    const next = await linked(new Date(at.getTime() + HOUR / 2));
    await call(new Date(at.getTime() + HOUR / 2 + 60_000), { summary: "The second one." });
    assert.equal(await refs(id), null, "the meeting straight after");
    assert.equal((await readMeetingBrief(mark, next)).after?.summary, "The second one.");
    const future = await linked(new Date(Date.now() + 10 * 60_000));
    await call(new Date(Date.now() - 60_000));
    assert.deepEqual(await refs(future), { id: future, ready: false, after: false });
  });

  it("reads only the meeting's own workspace, and links back to it", async () => {
    const other = await createWorkspace(mark, { name: "Third" });
    const home = (await workspaceActors(mark))[0];
    const at = start();
    const id = await linked(at);
    await call(at, { draft: true });
    await sql("update crm.calendar_events set workspace_id = $2 where id = $1", [id, other.id]);
    assert.equal((await readMeetingBrief(home, id)).after, null);
    await sql("update crm.calendar_events set workspace_id = $2 where id = $1", [id, home.workspaceId]);
    const there = (await workspaceActors(mark)).find((actor) => actor.workspaceId === other.id)!;
    const shown = (await readMeetingBrief(there, id)).after;
    assert.ok(shown?.followUp);
    assert.ok(shown.notes.href?.startsWith(`/open?workspace=${home.workspaceId}&to=`));
    await sql("delete from crm.workspace_members where workspace_id = $1", [other.id]);
  });

  useServerlessPool();
});
