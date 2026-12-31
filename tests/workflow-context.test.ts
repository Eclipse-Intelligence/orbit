import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createActivity } from "@/lib/crm/activities";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { contextText } from "@/lib/crm/full-context";
import { saveMailbox } from "@/lib/crm/inbox";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import { setTaskPrepareSettings } from "@/lib/crm/task-prepare";
import { createTask } from "@/lib/crm/tasks";
import type { UserActor, WorkspaceRole } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { AI_MODELS, aiModelId, pinnedModel, type WorkflowDefinition } from "@/lib/workflows/definition";
import { LONG_TICK_MS, runWorkflowTick } from "@/lib/workflows/engine";
import { retryWhenUnavailable, runRecordSections } from "@/lib/workflows/record-context";
import { CrmError } from "@/lib/crm/errors";
import { createWorkflow, getRunSteps, saveWorkflow, startRun } from "@/lib/workflows/store";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SARAH = { name: "Sarah Cole", email: "sarah@northgate.test" };

let mark: UserActor;
let sam: UserActor;
let company: string;
let sarah: string;
let calendarId: string;
let counter = 0;
const mail: Record<string, string> = {};

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function join(user: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [mark.workspaceId, user.userId, role]);
  return { ...user, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role, scopes: scopesForRole(role) };
}

async function meeting(subject: string, startsAt: Date, values: Record<string, unknown> = {}) {
  counter += 1;
  const row: Record<string, unknown> = {
    workspace_id: mark.workspaceId,
    user_id: mark.userId,
    connection_id: mail.connection,
    calendar_id: calendarId,
    provider_event_id: `event-${counter}`,
    ical_uid: `uid-${counter}`,
    subject,
    starts_at: startsAt,
    ends_at: new Date(startsAt.getTime() + HOUR / 2),
    attendees: JSON.stringify([SARAH]),
    ...values,
  };
  const keys = Object.keys(row);
  return (await sql<{ id: string }>(`insert into crm.calendar_events (${keys.join(", ")}) values (${keys.map((_, index) => `$${index + 1}`).join(", ")}) returning id`, Object.values(row)))[0].id;
}

async function readyBrief(eventId: string) {
  await sql(
    `insert into crm.meeting_briefs (event_id, user_id, workspace_id, content, basis, prepared_at)
     values ($1, $2, $3, '{"summary": []}'::jsonb, '{"contacts": [], "companies": [], "emailAt": null, "facts": {}}'::jsonb, now())`,
    [eventId, mark.userId, mark.workspaceId],
  );
}

async function email(body: string, at: Date, from = SARAH.email) {
  counter += 1;
  await sql(
    `insert into crm.mail_messages (workspace_id, user_id, source_id, folder_id, provider_message_id, internet_message_id, thread_key, subject, body_text, from_email, from_name, to_recipients, cc_recipients, sent_at, received_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'Rollout', $8, $9, null, $10::jsonb, '[]'::jsonb, $11, $11)`,
    [mark.workspaceId, mark.userId, mail.source, mail.inbox, `m-${counter}`, `<m-${counter}@context.test>`, `t-${counter}`, body, from, JSON.stringify([{ name: "", address: from === SARAH.email ? mark.email : SARAH.email }]), at],
  );
}

async function seen(records: { companyId: string | null; contactId: string | null }, actor = mark) {
  return contextText(await runRecordSections(actor, records, { deadline: Date.now() + 60_000 }));
}

function gateway() {
  const asked: { model: string; user: string }[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    asked.push({ model: body.model, user: String(body.messages?.[1]?.content ?? "") });
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify({ needsAttention: false, flag: "Fine." }) }, finish_reason: "stop" }] });
  };
  return { fetchImpl, asked };
}

const REVIEW: WorkflowDefinition = {
  version: 2,
  trigger: { type: "manual", object: "company" },
  triggerPosition: { x: 0, y: 0 },
  nodes: [
    {
      id: "ai_1",
      type: "ai",
      label: "Next step?",
      config: {
        prompt: "Does {{company.name}} have a next step?",
        context: true,
        outputs: [
          { key: "needsAttention", type: "boolean", description: "True without a next step." },
          { key: "flag", type: "text", description: "Why." },
        ],
      },
      position: { x: 0, y: 0 },
    },
  ],
  edges: [{ source: "trigger", target: "ai_1", handle: "out" }],
} as unknown as WorkflowDefinition;

before(async () => {
  await resetDatabase();
  mark = await createUser("mark@eclipse.test", "Mark Ridgeon");
  sam = await join(await createUser("sam@eclipse.test", "Sam Okafor"), "admin");
  await saveMailbox(mark, { email: mark.email, refreshToken: "refresh", accessToken: "access", expiresAt: new Date(Date.now() + HOUR).toISOString() });
  mail.connection = (await sql<{ id: string }>("select id from crm.mailbox_connections where user_id = $1", [mark.userId]))[0].id;
  calendarId = (await sql<{ id: string }>(
    "insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, is_default, use_for_crm, created_at) values ($1, $2, $3, 'cal-1', 'Calendar', '#4124fb', true, true, now() - interval '120 days') returning id",
    [mark.workspaceId, mark.userId, mail.connection],
  ))[0].id;
  mail.source =
    (await sql<{ id: string }>("insert into crm.mail_sources (workspace_id, user_id, connection_id, email) values ($1, $2, $3, $4) on conflict do nothing returning id", [mark.workspaceId, mark.userId, mail.connection, mark.email]))[0]?.id ??
    (await sql<{ id: string }>("select id from crm.mail_sources where user_id = $1", [mark.userId]))[0].id;
  mail.inbox = (await sql<{ id: string }>("insert into crm.mail_folders (workspace_id, user_id, source_id, provider_folder_id, name, role) values ($1, $2, $3, 'inbox', 'Inbox', 'inbox') returning id", [mark.workspaceId, mark.userId, mail.source]))[0].id;

  company = (await createCompany(mark, { name: "Northgate Clinics", domain: "northgate.test" })).body.company.id;
  sarah = (await createContact(mark, { companyId: company, firstName: "Sarah", lastName: "Cole", email: SARAH.email, jobTitle: "Operations Director" })).body.contact.id;
  await createContact(mark, { companyId: company, firstName: "Daniel", lastName: "Price", email: "daniel@northgate.test", jobTitle: "Finance Director" });
  await createOpportunity(mark, { companyId: company, name: "Northgate rollout", stageId: (await listPipeline(mark)).stages[0].id, value: 12400, currency: "GBP", primaryContactId: sarah });
  const call = (await createActivity(mark, { type: "call", title: "Scope call", body: "Went through the rollout.", contactId: sarah, occurredAt: new Date(Date.now() - 40 * DAY).toISOString() })).body.activity.id;
  await sql("insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, summary, status) values ($1, $2, $3, $4, 'manual', $5, 'Sarah wants one clinic first.', 'ready')", [
    mark.workspaceId,
    call,
    sarah,
    company,
    "Sarah Cole: Daniel signs off anything over ten thousand pounds.",
  ]);
  for (let index = 0; index < 15; index += 1) {
    await createActivity(mark, { type: "note", title: `Old note ${index}`, body: `Older history ${index}.`, companyId: company, occurredAt: new Date(Date.now() - (60 + index) * DAY).toISOString() });
  }
  await email("Can you send the pricing for one clinic by Friday?", new Date(Date.now() - 3 * DAY));
  await email("Pricing attached, starting with one clinic.", new Date(Date.now() - 2 * DAY), mark.email);
  await createTask(mark, { title: "Chase Northgate pricing decision", companyId: company, ownerId: mark.userId, dueAt: new Date(Date.now() + 2 * DAY).toISOString() });
  await createTask(sam, { title: "Sam's private Northgate task", companyId: company, ownerId: sam.userId });
});

beforeEach(async () => {
  process.env.LLM_API_KEY = "test-llm-key";
  await sql("delete from crm.calendar_events");
  await setTaskPrepareSettings(mark, { prepareEachMorning: true });
});

after(async () => {
  await getPool().end();
  await getAdminPool().end();
});

describe("what a workflow's AI step knows about its record", () => {
  useServerlessPool();

  it("reads everything about the company, not just recent activity or one contact", async () => {
    const text = await seen({ companyId: company, contactId: null });
    for (const expected of [
      "Northgate Clinics",
      "Daniel Price, Finance Director",
      "Northgate rollout",
      "Daniel signs off anything over ten thousand pounds.",
      "Sarah wants one clinic first.",
      "Old note 14",
      "Can you send the pricing for one clinic by Friday?",
      "Pricing attached, starting with one clinic.",
      "Chase Northgate pricing decision",
    ]) {
      assert.ok(text.includes(expected), `the step should read "${expected}"`);
    }
  });

  it("never reads a colleague's private task", async () => {
    assert.doesNotMatch(await seen({ companyId: company, contactId: null }), /Sam's private Northgate task/);
    assert.match(await seen({ companyId: company, contactId: null }, sam), /Sam's private Northgate task/);
    assert.doesNotMatch(await seen({ companyId: company, contactId: null }, sam), /Chase Northgate pricing decision|Can you send the pricing/);
  });

  it("lists upcoming meetings with whether each has a brief", async () => {
    const briefed = await meeting("Northgate: pricing review", new Date(Date.now() + 2 * HOUR));
    await readyBrief(briefed);
    await meeting("Northgate: rollout plan", new Date(Date.now() + 3 * DAY), { company_ids: [company], attendees: JSON.stringify([{ name: "New Person", email: "new@agency.test" }]) });
    await meeting("Northgate: internal prep", new Date(Date.now() + 4 * DAY), { company_ids: [company], attendees: "[]" });
    await meeting("Someone else entirely", new Date(Date.now() + DAY), { attendees: JSON.stringify([{ name: "Other", email: "other@elsewhere.test" }]) });
    await meeting("Northgate: last month", new Date(Date.now() - 30 * DAY));
    await meeting("Northgate: Sarah declined", new Date(Date.now() + 5 * DAY), { attendees: JSON.stringify([{ ...SARAH, response: "declined" }, { name: "Other", email: "other@elsewhere.test" }]) });
    const text = await seen({ companyId: company, contactId: null });
    const upcoming = text.slice(text.indexOf("upcoming meetings with them"));
    assert.match(upcoming, /Northgate: pricing review, with Sarah Cole\. Brief: ready/);
    assert.match(upcoming, /Northgate: rollout plan, with New Person\. Brief: none yet/);
    assert.doesNotMatch(upcoming, /Someone else entirely|last month|internal prep|Sarah declined/);
    assert.match(text, /Northgate: internal prep/);
    assert.match(upcoming, /in the 45 minutes before a meeting/);
    assert.ok(upcoming.indexOf("pricing review") < upcoming.indexOf("rollout plan"));
    await setTaskPrepareSettings(mark, { prepareEachMorning: false });
    assert.match(await seen({ companyId: company, contactId: null }), /turned off automatic briefs/);
  });

  it("reads around a contact the same way", async () => {
    const text = await seen({ companyId: null, contactId: sarah });
    assert.match(text, /Can you send the pricing for one clinic by Friday\?/);
    assert.match(text, /Daniel signs off anything over ten thousand pounds\./);
  });

  it("retries when the mailbox was too slow to read, and nothing else", () => {
    const slow = retryWhenUnavailable(new CrmError("unavailable", "Couldn't read your email. Try again.", 503));
    assert.ok(slow instanceof CrmError && slow.details?.retry === true && slow.message === "Couldn't read your email. Try again.");
    const missing = new CrmError("not_found", "Company not found.", 404);
    assert.equal(retryWhenUnavailable(missing), missing);
    const broken = new Error("boom");
    assert.equal(retryWhenUnavailable(broken), broken);
  });

  it("reads nothing when the run has no record", async () => {
    assert.deepEqual(await runRecordSections(mark, { companyId: null, contactId: null }, { deadline: Date.now() + 60_000 }), []);
  });
});

describe("workflow models", () => {
  it("always go to Anthropic itself, whichever model the step picks", () => {
    assert.equal(pinnedModel(""), "anthropic/claude-haiku-5-5");
    assert.equal(pinnedModel("claude-sonnet-5-5"), "anthropic/claude-sonnet-5-5");
    assert.equal(pinnedModel("claude-opus-5-6"), "anthropic/claude-opus-5-6");
    assert.equal(pinnedModel("anthropic/claude-opus-5-6"), "anthropic/claude-opus-5-6");
  });

  it("move a step saved on Opus 5.5 to Opus 5.6", () => {
    assert.equal(pinnedModel("claude-opus-5-5"), "anthropic/claude-opus-5-6");
    assert.ok(!AI_MODELS.some((model) => String(model.id) === "claude-opus-5-5"));
    assert.ok(AI_MODELS.some((model) => model.id === aiModelId("claude-opus-5-5")));
    assert.equal(aiModelId(""), "");
  });
});

describe("an AI step with what Orbit knows switched on", () => {
  it("waits for a long tick, then sends the whole picture to the model", async () => {
    const workflow = await createWorkflow(mark, { name: "Monday review" });
    await saveWorkflow(mark, workflow.id, { definition: REVIEW });
    const first = gateway();
    const started = await startRun(mark, workflow.id, { test: true, record: { type: "company", id: company }, fetchImpl: first.fetchImpl });
    assert.equal(started.status, "paused");
    assert.equal(first.asked.length, 0);

    const later = gateway();
    await runWorkflowTick({ fetchImpl: later.fetchImpl, budgetMs: LONG_TICK_MS, long: true });
    assert.equal(later.asked.length, 1);
    const user = later.asked[0].user;
    assert.match(user, /Does Northgate Clinics have a next step\?/);
    assert.match(user, /What Orbit knows:\n## The record this run is about\n\nCompany: \{[^\n]*"name":"Northgate Clinics"/);
    assert.match(user, /Chase Northgate pricing decision/);
    assert.match(user, /Can you send the pricing for one clinic by Friday\?/);
    assert.doesNotMatch(user, /Sam's private Northgate task/);
    assert.equal(later.asked[0].model, "anthropic/claude-haiku-5-5");
    const steps = await getRunSteps(mark, started.runId);
    assert.equal(steps.run?.status, "succeeded");
  });
});
