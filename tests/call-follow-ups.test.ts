import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createActivity } from "@/lib/crm/activities";
import { saveBrandProfile } from "@/lib/crm/brand";
import { captureStatus } from "@/lib/crm/capture";
import { draftCallFollowUps, draftFollowUpsPass } from "@/lib/crm/call-follow-ups";
import { runCaptureAction } from "@/lib/crm/capture-actions";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { closeFollowUp, listFollowUps, reopenFollowUp, settleFollowUps, settleFollowUpsAcross } from "@/lib/crm/follow-ups";
import { saveMailbox } from "@/lib/crm/inbox";
import { createOpportunity, updateOpportunity } from "@/lib/crm/opportunities";
import { DEFAULT_STEPS } from "@/lib/crm/scheduler";
import { scopesForRole } from "@/lib/crm/scopes";
import { setTaskPrepareSettings } from "@/lib/crm/task-prepare";
import { createTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { createWorkspace, workspaceActors } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { savePushSubscription } from "@/lib/push";
import { createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "./helpers";

const HOUR = 3_600_000;
const DRAFT = { subject: "Starting with Leeds", body: "Hi Jane,\n\nAs agreed, we'll start with Leeds only, at £4,800.\n\nMark" };
const saved = process.env.LLM_API_KEY;

type Person = { name: string | null; email: string | null; response?: string };
type Prompt = { model: string; max_tokens: number; system: string; user: string };

let owner: UserActor;
let seeded = 0;
let people = 0;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

function model(reply: unknown = DRAFT, options: { status?: number; during?: () => Promise<unknown> } = {}) {
  const prompts: Prompt[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    prompts.push({ ...body, system: body.messages[0].content, user: body.messages[1].content });
    await options.during?.();
    if (options.status) return new Response("down", { status: options.status });
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }] });
  };
  return { fetchImpl, prompts };
}

const far = () => Date.now() + 280_000;

async function run(actors: UserActor[] = [owner], faked = model()) {
  const report = await draftCallFollowUps(actors, { deadline: far(), fetchImpl: faked.fetchImpl });
  return { ...report, prompts: faked.prompts };
}

type Seed = {
  actor?: UserActor;
  stage?: "open" | "lost" | "won" | null;
  hoursAgo?: number;
  source?: "granola" | "teams";
  externalId?: string;
  participants?: Person[];
  contact?: boolean;
  contactEmail?: string | null;
  transcript?: string;
  status?: string;
};

async function seedCall(options: Seed = {}) {
  seeded += 1;
  const actor = options.actor ?? owner;
  const domain = `acme-${seeded}.test`;
  const at = new Date(Date.now() - (options.hoursAgo ?? 3) * HOUR);
  const company = (await createCompany(actor, { name: `Acme ${seeded}`, domain })).body.company.id;
  const email = options.contactEmail === undefined ? `jane@${domain}` : options.contactEmail;
  const contact = options.contact === false ? null : (await createContact(actor, { firstName: "Jane", lastName: "Doe", companyId: company, ...(email ? { email } : { phone: `+44 20 7946 ${1000 + seeded}` }) })).body.contact.id;
  const stage = options.stage === undefined ? "open" : options.stage;
  const opportunity = stage ? (await createOpportunity(actor, { companyId: company, name: "Pilot" })).body.opportunity.id : null;
  if (opportunity && stage !== "open") await updateOpportunity(actor, opportunity, { status: stage! });
  const type = options.source === "teams" ? "call" : "meeting";
  const activity = (await createActivity(actor, { type, title: `Scope review ${seeded}`, occurredAt: at.toISOString(), ...(contact ? { contactId: contact } : {}), companyId: company })).body.activity.id;
  const external = options.externalId ?? `note-${seeded}`;
  await sql(
    `insert into crm.conversation_imports (workspace_id, user_id, source, external_id, kind, title, occurred_at, ended_at, participants, status, activity_id, contact_id, company_id)
     values ($1, $2, $3, $4, $5, 'Scope review', $6, $6::timestamptz + interval '30 minutes', $7::jsonb, 'filed', $8, $9, $10)`,
    [actor.workspaceId, actor.userId, options.source ?? "granola", external, type, at, JSON.stringify(options.participants ?? (email ? [{ name: "Jane Doe", email }] : [{ name: "Jane Doe", email: null }])), activity, contact, company],
  );
  await sql(
    `insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, status, summary, key_points, action_items)
     values ($1, $2, $3, $4, $5, $6, $7, 'They will start with Leeds.', '["One pipeline"]'::jsonb, '[]'::jsonb)`,
    [actor.workspaceId, activity, contact, company, options.source ?? "granola", options.transcript ?? "Jane Doe: Let's do Leeds at four thousand eight hundred.", options.status ?? "ready"],
  );
  return { company, contact, activity, domain, opportunity, external, at };
}

type Seeded = Awaited<ReturnType<typeof seedCall>>;

async function sent(to: string, at: Date, values: { subject?: string; field?: "to_recipients" | "cc_recipients"; actor?: UserActor } = {}) {
  seeded += 1;
  const actor = values.actor ?? owner;
  const source = (await sql<{ id: string; workspace_id: string }>("select id, workspace_id from crm.mail_sources where user_id = $1 limit 1", [actor.userId]))[0];
  const folder = (await sql<{ id: string }>("select id from crm.mail_folders where source_id = $1 and role = 'sent'", [source.id]))[0].id;
  await sql(
    `insert into crm.mail_messages (workspace_id, user_id, source_id, folder_id, provider_message_id, thread_key, subject, body_text, from_email, ${values.field ?? "to_recipients"}, sent_at, received_at)
     values ($1, $2, $3, $4, $5, $5, $6, 'Thanks for today.', $7, $8::jsonb, $9, $9)`,
    [source.workspace_id, actor.userId, source.id, folder, `m-${seeded}`, values.subject ?? "Next steps", actor.email, JSON.stringify([{ name: null, address: to }]), at],
  );
}

async function event(call: Seeded, attendees: Person[], values: { actor?: UserActor; minutes?: number; subject?: string } = {}) {
  seeded += 1;
  const actor = values.actor ?? owner;
  const connection = (await sql<{ id: string }>("select id from crm.mailbox_connections where user_id = $1", [actor.userId]))[0].id;
  const calendar =
    (await sql<{ id: string }>("select id from crm.calendars where user_id = $1", [actor.userId]))[0]?.id ??
    (
      await sql<{ id: string }>(
        `insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, is_default, is_visible, use_for_crm, can_edit)
         values ($1, $2, $3, 'cal', 'Calendar', '#4f9be8', true, true, true, true) returning id`,
        [actor.workspaceId, actor.userId, connection],
      )
    )[0].id;
  const start = new Date(call.at.getTime() + (values.minutes ?? 0) * 60_000);
  return (
    await sql<{ id: string }>(
      `insert into crm.calendar_events (workspace_id, calendar_id, connection_id, user_id, provider_event_id, subject, starts_at, ends_at, organizer, attendees, company_ids)
       values ($1, $2, $3, $4, $5, $6, $7, $7::timestamptz + interval '30 minutes', $8::jsonb, $9::jsonb, array[$10]::uuid[]) returning id`,
      [actor.workspaceId, calendar, connection, actor.userId, `evt-${seeded}`, values.subject ?? "Scope review", start, JSON.stringify({ email: actor.email }), JSON.stringify(attendees), call.company],
    )
  )[0].id;
}

async function person(name = "Mark Ridgeon") {
  people += 1;
  const actor = await createUser(`mark-${people}@eclipse-${people}.test`, name);
  await saveMailbox(actor, { email: actor.email, refreshToken: "refresh", accessToken: "access", expiresAt: new Date(Date.now() + HOUR).toISOString() });
  const connection = (await sql<{ id: string }>("select id from crm.mailbox_connections where user_id = $1", [actor.userId]))[0].id;
  const source =
    (await sql<{ id: string }>("select id from crm.mail_sources where user_id = $1", [actor.userId]))[0]?.id ??
    (await sql<{ id: string }>("insert into crm.mail_sources (workspace_id, user_id, connection_id, email) values ($1, $2, $3, $4) returning id", [actor.workspaceId, actor.userId, connection, actor.email]))[0].id;
  await sql("insert into crm.mail_folders (workspace_id, user_id, source_id, provider_folder_id, role, name) values ($1, $2, $3, 'sent', 'sent', 'Sent')", [actor.workspaceId, actor.userId, source]);
  return actor;
}

async function row(activity: string) {
  return (await sql<{ id: string; state: string; attempts: number; error: string | null; body: string | null }>("select id, state, attempts, error, body from crm.follow_up_suggestions where activity_id = $1", [activity]))[0];
}

const drafted = async (call: Seeded) => (await row(call.activity))?.state === "ready";

before(async () => {
  process.env.LLM_API_KEY = "test-key";
  await resetDatabase();
  await reapplyMigrationsFrom("20270411100000_call_follow_up_emails.sql");
});

beforeEach(async () => {
  process.env.LLM_API_KEY = "test-key";
  owner = await person();
});

after(async () => {
  if (saved === undefined) delete process.env.LLM_API_KEY;
  else process.env.LLM_API_KEY = saved;
  await getPool().end();
});

describe("which calls get a follow-up", () => {
  it("needs a sales opportunity open now or when the call took place", async () => {
    const open = await seedCall();
    const none = await seedCall({ stage: null });
    const lost = await seedCall({ stage: "lost" });
    const wonSince = await seedCall({ stage: "won" });
    await sql("update crm.opportunity_stage_entries e set entered_at = now() - interval '10 days' from crm.pipeline_stages s where s.id = e.stage_id and not s.is_won and not s.is_lost and e.opportunity_id = any($1::uuid[])", [[wonSince.opportunity]]);
    const wonBefore = await seedCall({ stage: "won" });
    await sql("update crm.opportunity_stage_entries set entered_at = entered_at - interval '10 days' where opportunity_id = $1", [wonBefore.opportunity]);
    const board = await seedCall();
    const list = (await sql<{ id: string }>("insert into crm.pipelines (workspace_id, name, kind) values ($1, 'Content', 'board') returning id", [owner.workspaceId]))[0].id;
    const stage = (await sql<{ id: string }>("insert into crm.pipeline_stages (workspace_id, pipeline_id, name, position) values ($1, $2, 'Doing', 1) returning id", [owner.workspaceId, list]))[0].id;
    await sql("update crm.opportunities set pipeline_id = $2, stage_id = $3 where id = $1", [board.opportunity, list, stage]);
    await run();
    assert.deepEqual(await Promise.all([open, wonSince, none, lost, wonBefore, board].map(drafted)), [true, true, false, false, false, false]);
  });

  it("is only for the person's own calls, filed, summarised and from the last 48 hours", async () => {
    const old = await seedCall({ hoursAgo: 49 });
    const recent = await seedCall({ hoursAgo: 47 });
    const pending = await seedCall({ status: "pending" });
    const unfiled = await seedCall();
    await sql("update crm.conversation_imports set status = 'unfiled' where activity_id = $1", [unfiled.activity]);
    const colleague = await person("Colleague");
    const theirs = await seedCall();
    await sql("update crm.conversation_imports set user_id = $2 where activity_id = $1", [theirs.activity, colleague.userId]);
    await run();
    assert.deepEqual(await Promise.all([recent, old, pending, unfiled, theirs].map(drafted)), [true, false, false, false, false]);
  });

  it("isn't stopped by a task, an accepted action or a booked meeting, even with its invite in Sent", async () => {
    const call = await seedCall();
    await createTask(owner, { title: "Send the plan", companyId: call.company });
    await sql(`update crm.call_insights set action_items = '[{"id": "a", "title": "Send it", "status": "accepted", "taskId": null}]'::jsonb where activity_id = $1`, [call.activity]);
    await event(call, [{ name: "Jane Doe", email: `jane@${call.domain}` }], { minutes: 24 * 60, subject: "Kick-off" });
    await sent(`jane@${call.domain}`, new Date(Date.now() - HOUR), { subject: "Kick-off" });
    await sent(`jane@${call.domain}`, new Date(Date.now() - HOUR), { subject: "Accepted: Kick-off" });
    assert.equal((await run()).prepared, 1);
  });

  it("is stopped by an email to anyone on the call since it ended", async () => {
    const guests = (domain: string) => [{ name: "Jane Doe", email: `jane@${domain}` }, { name: "Dan", email: `dan@${domain}` }];
    const [emailed, copied, during, earlier, colleague] = [await seedCall(), await seedCall(), await seedCall(), await seedCall(), await seedCall()];
    for (const call of [emailed, copied, during, earlier, colleague]) await sql("update crm.conversation_imports set participants = $2::jsonb where activity_id = $1", [call.activity, JSON.stringify(guests(call.domain))]);
    await sent(`dan@${emailed.domain}`, new Date(Date.now() - HOUR));
    await sent(`jane@${copied.domain}`, new Date(Date.now() - HOUR), { field: "cc_recipients" });
    await sent(`jane@${during.domain}`, new Date(during.at.getTime() + 10 * 60_000));
    await sent(`jane@${earlier.domain}`, new Date(earlier.at.getTime() - HOUR));
    await sent(`accounts@${colleague.domain}`, new Date(Date.now() - HOUR));
    const { prompts } = await run();
    assert.deepEqual(await Promise.all([emailed, copied, during, earlier, colleague].map(drafted)), [false, false, true, true, true]);
    assert.equal(prompts.length, 3);
    assert.equal(await row(emailed.activity), undefined, "nothing is claimed");
  });

  it("counts an email logged from another sending address", async () => {
    const call = await seedCall();
    await createActivity(owner, { type: "email", title: "Next steps", body: "Hello", contactId: call.contact!, occurredAt: new Date(Date.now() - HOUR).toISOString(), metadata: { direction: "outbound" } });
    assert.equal((await run()).prepared, 0);
  });

  useServerlessPool();
});

describe("one model call for each call", () => {
  it("never drafts again after a failure, a crash or a dismissal", async () => {
    const failed = await seedCall();
    const first = await run([owner], model(DRAFT, { status: 400 }));
    assert.deepEqual([first.failed, first.prompts.length], [1, 1]);
    assert.equal((await row(failed.activity)).attempts, 1);
    assert.equal((await run()).prompts.length, 0);

    const crashed = await seedCall();
    await run([owner], model(DRAFT, {
      during: async () => {
        const held = await row(crashed.activity);
        assert.deepEqual([held.state, held.attempts, held.body], ["failed", 1, null], "the try is stored before the model answers");
        assert.equal((await run()).prompts.length, 0, "a second worker leaves it alone");
      },
    }));
    assert.ok(await drafted(crashed));
    await sql("update crm.follow_up_suggestions set state = 'failed', body = null where activity_id = $1", [crashed.activity]);
    assert.equal((await run()).prompts.length, 0);

    await seedCall();
    await run();
    await closeFollowUp(owner, (await listFollowUps(owner))[0].id, "dismissed");
    assert.equal((await run()).prompts.length, 0);
  });

  it("drafts once when several workers start together", async () => {
    await seedCall();
    const faked = model();
    const reports = await Promise.all([1, 2, 3].map(() => run([owner], faked)));
    assert.equal(faked.prompts.length, 1);
    assert.equal(reports.reduce((sum, report) => sum + report.prepared, 0), 1);
  });

  it("drafts once for a call filed in two workspaces, even when both start together", async () => {
    const side = await createWorkspace(owner, { name: "Side" });
    const there = (await workspaceActors(owner)).find((item) => item.workspaceId === side.id)!;
    const one = await seedCall({ externalId: "shared", source: "teams" });
    const two = await seedCall({ externalId: "shared", source: "teams", actor: there });
    const faked = model();
    await Promise.all([run([owner], faked), run([there], faked)]);
    await run([owner, there], faked);
    assert.equal(faked.prompts.length, 1);
    assert.equal([await row(one.activity), await row(two.activity)].filter(Boolean).length, 1);
    assert.equal((await listFollowUps(owner)).length + (await listFollowUps(there)).length, 1);
  });

  it("drafts once when Teams and Granola both recorded it", async () => {
    const call = await seedCall();
    const twin = await seedCall({ source: "teams" });
    await sql("update crm.activities set company_id = $2, contact_id = $3 where id = $1", [twin.activity, call.company, call.contact]);
    assert.equal((await run()).prompts.length, 1);
  });

  it("stops after the provider fails, so an outage doesn't use up every call", async () => {
    await seedCall();
    await seedCall();
    assert.equal((await run([owner], model(DRAFT, { status: 504 }))).prompts.length, 1);
    assert.equal((await run()).prepared, 1);
  });

  it("tries again only when the provider refused the request, then drafts once", async () => {
    const call = await seedCall();
    for (const status of [503, 429, 401]) {
      assert.equal((await run([owner], model(DRAFT, { status }))).prompts.length, 1, String(status));
      assert.deepEqual([(await row(call.activity)).state, (await row(call.activity)).attempts], ["failed", 0]);
      assert.equal((await listFollowUps(owner)).length, 0);
    }
    await Promise.all([run(), run()]);
    assert.ok(await drafted(call));
    assert.equal((await sql("select 1 from crm.follow_up_suggestions where user_id = $1", [owner.userId])).length, 1);
    assert.equal((await run()).prompts.length, 0);
  });

  it("follows the switch and stops without time", async () => {
    const call = await seedCall();
    await setTaskPrepareSettings(owner, { prepareEachMorning: false });
    assert.equal((await run()).prompts.length, 0);
    await setTaskPrepareSettings(owner, { prepareEachMorning: true });
    const never: typeof fetch = async () => assert.fail("no time");
    assert.equal((await draftCallFollowUps([owner], { deadline: Date.now() + 60_000, fetchImpl: never })).prepared, 0);
    assert.equal(await row(call.activity), undefined);
    const other = await person("Other");
    assert.deepEqual(await draftFollowUpsPass({ deadline: far(), fetchImpl: model().fetchImpl, targets: [owner, other].map((actor) => ({ actor, actors: [actor] })) }), { prepared: 1, fresh: 0, failed: 0, more: false });
    assert.ok(!DEFAULT_STEPS.some((step) => step.name === "call_follow_ups"), "the sync no longer drafts");
  });

  useServerlessPool();
});

describe("who it goes to", () => {
  it("writes to every outside guest once, main contact first, without anyone who declined", async () => {
    const call = await seedCall({ contact: false });
    const at = (name: string) => `${name}@${call.domain}`;
    const sarah = (await createContact(owner, { firstName: "Sarah", lastName: "Cole", email: at("sarah"), companyId: call.company })).body.contact.id;
    await updateOpportunity(owner, call.opportunity!, { primaryContactId: sarah });
    await sql("update crm.conversation_imports set participants = $2::jsonb where activity_id = $1", [
      call.activity,
      JSON.stringify([{ name: "Daniel Price", email: at("daniel").toUpperCase() }, { name: null, email: at("sarah") }, { name: "Mark", email: owner.email }, { name: "Gone", email: at("gone") }, { name: "Nobody", email: "not an address" }, { name: "Notes", email: "room@resource.calendar.google.com" }]),
    ]);
    await event(call, [{ name: "Daniel P", email: at("daniel") }, { name: "Gone", email: at("gone"), response: "declined" }, { name: "Priya Shah", email: "priya@adviser.test" }, { name: "Colleague", email: `sam@${owner.email.split("@")[1]}` }]);
    const { prompts } = await run();
    assert.deepEqual((await listFollowUps(owner))[0].to, [
      { name: "Sarah Cole", address: at("sarah") },
      { name: "Daniel Price", address: at("daniel") },
      { name: "Priya Shah", address: "priya@adviser.test" },
    ]);
    assert.match(prompts[0].user, new RegExp(`The email goes to:\n- Sarah Cole <${at("sarah")}>\n- Daniel Price`));
  });

  it("writes to a firm's info address and never to a notetaker", async () => {
    const call = await seedCall({ contactEmail: "info@solefirm.test", participants: [{ name: "Jane Doe", email: "info@solefirm.test" }, { name: "Fireflies Notetaker", email: "fred@fireflies.ai" }] });
    await event(call, [{ name: "Fred", email: "fred@fireflies.ai" }, { name: "Jane Doe", email: "info@solefirm.test" }]);
    await run();
    assert.deepEqual((await listFollowUps(owner))[0].to, [{ name: "Jane Doe", address: "info@solefirm.test" }]);
  });

  it("uses the contact's address for someone on the call with only a name", async () => {
    const call = await seedCall({ source: "teams", participants: [{ name: "Mark Ridgeon", email: null }, { name: "Jane Doe", email: null }] });
    await run();
    assert.deepEqual((await listFollowUps(owner))[0].to, [{ name: "Jane Doe", address: `jane@${call.domain}` }]);
  });

  it("leaves out a filed contact who wasn't on the call, and another meeting's guests", async () => {
    const call = await seedCall({ participants: [{ name: "Bob", email: "bob@elsewhere.test" }] });
    await event(call, [{ name: "Carl", email: `carl@${call.domain}` }], { minutes: -60 });
    await run();
    assert.deepEqual((await listFollowUps(owner))[0].to, [{ name: "Bob", address: "bob@elsewhere.test" }]);
  });

  it("makes no draft and no model call when nobody has an address", async () => {
    const call = await seedCall({ contactEmail: null });
    assert.equal((await run()).prompts.length, 0);
    assert.equal(await row(call.activity), undefined);
  });

  useServerlessPool();
});

describe("what the model reads and writes", () => {
  it("reads the whole transcript first, with everything else and Prepare's email rules", async () => {
    const long = `Jane Doe: START ${"Let us keep going. ".repeat(9_000)}Leeds at £4,800. END`;
    const call = await seedCall({ transcript: long });
    await createActivity(owner, { type: "note", title: "Earlier", body: "They use two CRMs.", companyId: call.company, occurredAt: new Date(Date.now() - 90 * 24 * HOUR).toISOString() });
    await saveBrandProfile(owner, { website: "", whatYouSell: "Fractional COO work.", whoItsFor: "", tone: "Short." }, { operation: "test", source: "test" });
    const { prompts } = await run();
    const [{ system, user, model: used, max_tokens }] = prompts;
    assert.deepEqual([used, max_tokens], ["anthropic/claude-opus-5-5", 64_000]);
    assert.ok(user.includes(long));
    assert.equal(user.split("START").length, 2, "the call is there once");
    assert.ok(user.indexOf("## The call or meeting this is about") < user.indexOf("## People"));
    assert.match(user, /The meeting to follow up: "Scope review/);
    assert.match(user, /They use two CRMs/);
    assert.match(user, /Fractional COO work/);
    assert.match(system, /exact figures/);
    assert.match(system, /one speaker label, or none, proves nothing about who spoke/);
    assert.match(system, /Never name another client/);
    assert.match(system, /Never work out a price, total, saving, timescale or scope yourself/);
    assert.match(system, /never pass on internal notes/);
    assert.doesNotMatch(system, /the task|Jane|Acme|Scope review/);
  });

  it("keeps a long body whole and fails one that is too long", async () => {
    const body = `Hi Jane,\n\n${"a".repeat(19_000)}\n\nMark`;
    await seedCall();
    await run([owner], model({ subject: "Leeds", body }));
    assert.equal((await listFollowUps(owner))[0].body, body);
    const over = await seedCall();
    assert.equal((await run([owner], model({ subject: "Leeds", body: "a".repeat(20_001) }))).failed, 1);
    assert.equal((await row(over.activity)).body, null);
  });

  useServerlessPool();
});

describe("in Capture and the bell", () => {
  async function pushes(work: (send: (subscription: unknown, payload: string) => Promise<void>) => Promise<unknown>) {
    const out: { title: string; body: string; url: string }[] = [];
    await savePushSubscription(owner, { endpoint: `https://web.push.apple.com/${owner.userId}`, keys: { p256dh: "BKey", auth: "auth" } }, "iPhone");
    await work(async (_subscription, payload) => void out.push(JSON.parse(payload)));
    return out;
  }
  const draftWith = (actors: UserActor[]) => pushes((send) => draftCallFollowUps(actors, { deadline: far(), fetchImpl: model().fetchImpl, send: send as never }));
  const bells = () => sql<{ title: string; body: string; href: string }>("select title, body, href from crm.notifications where user_id = $1", [owner.userId]);

  it("shows one row, one bell and one push, which open Capture without a meeting", async () => {
    const call = await seedCall({ source: "teams" });
    const name = (await sql<{ name: string }>("select name from crm.companies where id = $1", [call.company]))[0].name;
    const sends = await draftWith([owner]);
    const expected = { title: `Follow-up ready: Call with ${name}`, body: "To Jane Doe" };
    assert.deepEqual(await bells(), [{ ...expected, href: "/capture" }]);
    assert.deepEqual(sends.map(({ title, body, url }) => ({ title, body, url })), [{ ...expected, url: "/capture" }]);
    const [item] = await listFollowUps(owner);
    assert.deepEqual([item.title, item.subject, item.source], [`Call with ${name}`, DRAFT.subject, "teams"]);
    const status = await captureStatus(owner);
    assert.deepEqual([status.sections.followUps, status.fresh], [1, 1]);
    await runCaptureAction(owner, { kind: "call-dismiss", id: item.id });
    assert.deepEqual(await listFollowUps(owner), []);
    await reopenFollowUp(owner, item.id);
    assert.equal((await listFollowUps(owner)).length, 1);
    await closeFollowUp(owner, item.id, "used");
    await reopenFollowUp(owner, item.id);
    assert.deepEqual(await listFollowUps(owner), [], "a sent one stays used");
  });

  it("opens the meeting, in its workspace for someone in two", async () => {
    const call = await seedCall();
    const id = await event(call, [{ name: "Jane Doe", email: `jane@${call.domain}` }]);
    await draftWith([owner]);
    assert.match((await bells())[0].href, new RegExp(`^/calendar\\?date=\\d{4}-\\d\\d-\\d\\d&brief=${id}$`));
    await sql("delete from crm.notifications where user_id = $1", [owner.userId]);

    const side = await createWorkspace(owner, { name: "Second" });
    const actors = await workspaceActors(owner);
    const there = actors.find((item) => item.workspaceId === side.id)!;
    const second = await seedCall({ actor: there });
    const other = await event(second, [{ name: "Jane Doe", email: `jane@${second.domain}` }], { actor: there });
    await sql("update crm.calendar_events set workspace_id = $2, company_ids = array[$3]::uuid[] where id = $1", [other, side.id, second.company]);
    const sends = await draftWith(actors);
    for (const href of [(await bells())[0].href, sends[0].url]) {
      const url = new URL(href, "https://orbit.test");
      assert.deepEqual([url.pathname, url.searchParams.get("workspace")], ["/open", side.id]);
      assert.match(url.searchParams.get("to")!, new RegExp(`brief=${other}$`));
    }
  });

  it("opens Capture in the call's workspace when the meeting is on another workspace's calendar, and still leaves out who declined", async () => {
    const side = await createWorkspace(owner, { name: "Third" });
    const actors = await workspaceActors(owner);
    const call = await seedCall({ actor: actors.find((item) => item.workspaceId === side.id)! });
    const guests = [{ name: "Jane Doe", email: `jane@${call.domain}` }, { name: "Gone", email: `gone@${call.domain}` }];
    await sql("update crm.conversation_imports set participants = $2::jsonb where activity_id = $1", [call.activity, JSON.stringify(guests)]);
    await event(call, [guests[0], { ...guests[1], response: "declined" }]);
    const [sent] = await draftWith(actors);
    assert.equal(sent.body, "To Jane Doe");
    assert.equal(sent.url, `/open?workspace=${side.id}&to=%2Fcapture`);
  });

  it("sends no push when mail notifications are off", async () => {
    await sql("insert into crm.mail_preferences (workspace_id, user_id, notify_mail) values ($1, $2, 'none') on conflict do nothing", [owner.workspaceId, owner.userId]);
    await seedCall();
    assert.deepEqual(await draftWith([owner]), []);
    assert.equal((await bells()).length, 1);
  });

  it("says nothing when they wrote while it was being drafted", async () => {
    const call = await seedCall();
    const faked = model(DRAFT, { during: () => sent(`jane@${call.domain}`, new Date()) });
    await run([owner], faked);
    assert.equal((await row(call.activity)).state, "done");
    assert.deepEqual(await bells(), []);
  });

  useServerlessPool();
});

describe("settling", () => {
  it("clears a draft once they write to any of them, or the call or company is archived, and for nothing else", async () => {
    const calls = [await seedCall(), await seedCall(), await seedCall(), await seedCall()];
    const [emailed, archived, companyGone, kept] = calls;
    await sql("update crm.conversation_imports set participants = participants || $2::jsonb where activity_id = $1", [emailed.activity, JSON.stringify([{ name: "Dan", email: `dan@${emailed.domain}` }])]);
    assert.equal((await run()).prepared, 4);
    await createTask(owner, { title: "Send the plan", companyId: kept.company });
    await updateOpportunity(owner, kept.opportunity!, { status: "won" });
    await event(kept, [{ name: "Jane Doe", email: `jane@${kept.domain}` }], { minutes: 48 * 60 });
    assert.equal(await settleFollowUps(owner), 0);
    await sent(`dan@${emailed.domain}`, new Date());
    await sql("update crm.activities set archived_at = now() where id = $1", [archived.activity]);
    await sql("update crm.companies set archived_at = now() where id = $1", [companyGone.company]);
    await settleFollowUpsAcross(owner);
    assert.deepEqual(await Promise.all(calls.map(async (call) => (await row(call.activity)).state)), ["done", "done", "done", "ready"]);
  });

  it("keeps drafts from before the change working", async () => {
    const call = await seedCall({ hoursAgo: 80 });
    await sql(
      `insert into crm.follow_up_suggestions (workspace_id, user_id, activity_id, company_id, source, call_at, label, person_name, person_email, subject, body)
       values ($1, $2, $3, $4, 'granola', $5, 'Demo', 'Jane Doe', $6, 'Hello', 'Hi Jane')`,
      [owner.workspaceId, owner.userId, call.activity, call.company, call.at, `jane@${call.domain}`],
    );
    const [item] = await listFollowUps(owner);
    assert.match(item.title, /^Demo with Acme/);
    assert.deepEqual(item.to, [{ name: "Jane Doe", address: `jane@${call.domain}` }]);
    await sent(`jane@${call.domain}`, new Date());
    assert.equal(await settleFollowUps(owner), 1);
  });

  useServerlessPool();
});

describe("privacy", () => {
  it("is only for the person whose call it was", async () => {
    const call = await seedCall();
    await run();
    const colleague = await person("Colleague");
    await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')", [owner.workspaceId, colleague.userId]);
    const admin: UserActor = { ...colleague, workspaceId: owner.workspaceId, workspaceName: owner.workspaceName, role: "admin", scopes: scopesForRole("admin") };
    const { id } = await row(call.activity);
    assert.deepEqual(await listFollowUps(admin), []);
    assert.deepEqual(await queryAsUser(admin.userId, "select id from crm.follow_up_suggestions"), []);
    await closeFollowUp(admin, id, "dismissed");
    assert.ok(await drafted(call));
    assert.equal((await run([admin])).prompts.length, 0);
    await assert.rejects(queryAsUser(admin.userId, "insert into crm.follow_up_suggestions (workspace_id, user_id, activity_id, source, call_at) values ($1, $2, $3, 'teams', now())", [owner.workspaceId, owner.userId, call.activity]));
    await assert.rejects(listFollowUps({ ...owner, scopes: [] }));
    await assert.rejects(closeFollowUp({ ...owner, scopes: [] }, id, "dismissed"));
  });

  useServerlessPool();
});
