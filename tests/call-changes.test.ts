import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { runTool } from "@/lib/assistant/tools";
import { createActivity } from "@/lib/crm/activities";
import { acceptCallChange, callChangeFocus, dismissCallChange, listCallChanges, undoCallChange } from "@/lib/crm/call-changes";
import { captureStatus } from "@/lib/crm/capture";
import { runCaptureAction } from "@/lib/crm/capture-actions";
import { createCompany } from "@/lib/crm/companies";
import { withActor } from "@/lib/crm/context";
import { createContact } from "@/lib/crm/contacts";
import { listFollowUps } from "@/lib/crm/follow-ups";
import { saveMailbox } from "@/lib/crm/inbox";
import { readMeetingBrief } from "@/lib/crm/meeting-brief";
import { mergeCompanies, mergeContacts } from "@/lib/crm/merge";
import { moveRecordsToWorkspace } from "@/lib/crm/move-workspace";
import { createOpportunity, getOpportunity, updateOpportunity } from "@/lib/crm/opportunities";
import { runPrepareWorker } from "@/lib/crm/prepare-worker";
import { scopesForRole } from "@/lib/crm/scopes";
import { afterCallsPass, suggestCallChanges } from "@/lib/crm/suggest-call-changes";
import { setTaskPrepareSettings } from "@/lib/crm/task-prepare";
import type { UserActor } from "@/lib/crm/types";
import { listRecentChanges } from "@/lib/crm/undo";
import { createWorkspace, workspaceActors } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { closeDayLabel } from "@/lib/meeting-brief";
import { dayKeyIn } from "@/lib/time";
import { createAgent, createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "./helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const VALUE = "Let's do Leeds on its own for the four thousand eight hundred.";
const CLOSE = "If I have it Friday, I'll sign it off by the eighteenth.";
const STAGE = "Send me the proposal and I'll read it tonight.";
const OURS = "We could do the whole thing for four thousand eight hundred.";
const TRANSCRIPT = `Mark Ridgeon: ${OURS}\nDaniel Price: ${VALUE}\nMark Ridgeon: Great, and when would you sign?\nDaniel Price: ${CLOSE} ${STAGE}`;
const saved = process.env.LLM_API_KEY;

type Entry = { opportunity?: unknown; field?: unknown; to?: unknown; quote?: unknown };
type Prompt = { model: string; max_tokens: number; reasoning_effort: string; system: string; user: string };

let owner: UserActor;
let seeded = 0;
let people = 0;

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

const soon = dayKeyIn(new Date(Date.now() + 10 * DAY));
const value = (to: unknown = "4800", quote = VALUE, opportunity = "o1"): Entry => ({ opportunity, field: "value", to, quote });
const close = (to: unknown = soon, quote = CLOSE, opportunity = "o1"): Entry => ({ opportunity, field: "close_date", to, quote });
const stage = (to: unknown = "s3", quote = STAGE, opportunity = "o1"): Entry => ({ opportunity, field: "stage", to, quote });

function model(changes: unknown = [value(), close(), stage()], options: { status?: number; during?: () => Promise<unknown>; email?: boolean } = {}) {
  const prompts: Prompt[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const system = body.messages[0].content as string;
    const email = /You write the email/.test(system);
    if (!email) prompts.push({ ...body, system, user: body.messages[1].content });
    if (!email) await options.during?.();
    if (options.status && !(email && options.email)) return new Response("down", { status: options.status });
    const reply = email ? { subject: "Starting with Leeds", body: "Hi Daniel,\n\nThanks for today.\n\nMark" } : { changes };
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }] });
  };
  return { fetchImpl, prompts };
}

const far = () => Date.now() + 280_000;

async function run(actors: UserActor[] = [owner], faked = model()) {
  const report = await suggestCallChanges(actors, { deadline: far(), fetchImpl: faked.fetchImpl });
  return { ...report, prompts: faked.prompts };
}

type Seed = { actor?: UserActor; opportunity?: boolean; hoursAgo?: number; source?: "granola" | "teams"; externalId?: string; transcript?: string; status?: string; participants?: { name: string | null; email: string | null }[] };

async function seedCall(options: Seed = {}) {
  seeded += 1;
  const actor = options.actor ?? owner;
  const domain = `northgate-${seeded}.test`;
  const at = new Date(Date.now() - (options.hoursAgo ?? 3) * HOUR);
  const name = `Northgate ${seeded}`;
  const company = (await createCompany(actor, { name, domain })).body.company.id;
  const contact = (await createContact(actor, { firstName: "Daniel", lastName: "Price", companyId: company, email: `daniel@${domain}` })).body.contact.id;
  const opportunity = options.opportunity === false ? "" : (await createOpportunity(actor, { companyId: company, name: "Pilot", value: "12400" })).body.opportunity.id;
  const type = options.source === "teams" ? "call" : "meeting";
  const activity = (await createActivity(actor, { type, title: "Scope review", occurredAt: at.toISOString(), contactId: contact, companyId: company })).body.activity.id;
  await sql(
    `insert into crm.conversation_imports (workspace_id, user_id, source, external_id, kind, title, occurred_at, ended_at, participants, status, activity_id, contact_id, company_id)
     values ($1, $2, $3, $4, $5, 'Scope review', $6, $6::timestamptz + interval '30 minutes', $7::jsonb, 'filed', $8, $9, $10)`,
    [actor.workspaceId, actor.userId, options.source ?? "granola", options.externalId ?? `note-${seeded}`, type, at, JSON.stringify(options.participants ?? [{ name: "Daniel Price", email: `daniel@${domain}` }]), activity, contact, company],
  );
  await sql(
    `insert into crm.call_insights (workspace_id, activity_id, contact_id, company_id, source, transcript, status, summary, key_points, action_items)
     values ($1, $2, $3, $4, $5, $6, $7, 'They will start with Leeds.', '[]'::jsonb, '[]'::jsonb)`,
    [actor.workspaceId, activity, contact, company, options.source ?? "granola", options.transcript ?? TRANSCRIPT, options.status ?? "ready"],
  );
  return { name, company, contact, activity, domain, opportunity, at };
}

type Seeded = Awaited<ReturnType<typeof seedCall>>;

async function emailed(call: Seeded) {
  await createActivity(owner, { type: "email", title: "Next steps", body: "Hello", contactId: call.contact, occurredAt: new Date(Date.now() - HOUR).toISOString(), metadata: { direction: "outbound" } });
}

async function event(call: Seeded, actor = owner) {
  seeded += 1;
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
  return (
    await sql<{ id: string }>(
      `insert into crm.calendar_events (workspace_id, calendar_id, connection_id, user_id, provider_event_id, subject, starts_at, ends_at, organizer, attendees, company_ids)
       values ($1, $2, $3, $4, $5, 'Scope review', $6, $6::timestamptz + interval '30 minutes', $7::jsonb, $8::jsonb, array[$9]::uuid[]) returning id`,
      [actor.workspaceId, calendar, connection, actor.userId, `evt-${seeded}`, call.at, JSON.stringify({ email: actor.email }), JSON.stringify([{ name: "Daniel Price", email: `daniel@${call.domain}` }]), call.company],
    )
  )[0].id;
}

async function person(name = "Mark Ridgeon") {
  people += 1;
  const actor = await createUser(`person-${people}@eclipse-${people}.test`, name);
  await saveMailbox(actor, { email: actor.email, refreshToken: "refresh", accessToken: "access", expiresAt: new Date(Date.now() + HOUR).toISOString() });
  return actor;
}

async function second() {
  seeded += 1;
  const side = await createWorkspace(owner, { name: `Side ${seeded}` });
  return (await workspaceActors(owner)).find((item) => item.workspaceId === side.id)!;
}

async function colleague(role: "admin" | "member") {
  const other = await person("Priya Shah");
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [owner.workspaceId, other.userId, role]);
  return { ...other, workspaceId: owner.workspaceId, workspaceName: owner.workspaceName, role, scopes: scopesForRole(role) } satisfies UserActor;
}

async function check(activity: string) {
  return (await sql<{ id: string; state: string; attempts: number; error: string | null }>("select id, state, attempts, error from crm.call_change_checks where activity_id = $1", [activity]))[0];
}

const read = async (call: Seeded) => Boolean(await check(call.activity));
const fields = async (actor = owner) => (await listCallChanges(actor)).map((item) => item.field);
const stateOf = async (id: string) => (await sql<{ state: string }>("select state from crm.call_changes where id = $1", [id]))[0].state;
const events = (opportunity: string) =>
  sql<{ id: string; event_type: string; actor_user_id: string; operation: string; source: string; source_url: string; changes: { before: Record<string, unknown>; after: Record<string, unknown> } }>(
    "select * from crm.audit_events where entity_id = $1 and event_type <> 'opportunity.created' order by created_at, id",
    [opportunity],
  );

async function suggested(entries?: Entry[], options: Seed = {}) {
  const call = await seedCall(options);
  await run([options.actor ?? owner], model(entries));
  return { call, items: await listCallChanges(options.actor ?? owner) };
}

async function kept(entries: unknown, options: Seed = {}) {
  const call = await seedCall(options);
  const report = await run([owner], model(entries));
  assert.equal(report.prepared, 1);
  return (await listCallChanges(owner)).filter((item) => item.opportunityId === call.opportunity);
}

before(async () => {
  process.env.LLM_API_KEY = "test-key";
  await resetDatabase();
  await reapplyMigrationsFrom("20270412100000_call_changes.sql");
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

describe("which calls are read", () => {
  it("needs a sales opportunity that is open now", async () => {
    const open = await seedCall();
    const none = await seedCall({ opportunity: false });
    const won = await seedCall();
    await sql("update crm.opportunity_stage_entries set entered_at = now() - interval '10 days' where opportunity_id = $1", [won.opportunity]);
    await updateOpportunity(owner, won.opportunity, { status: "won" });
    const archived = await seedCall();
    await sql("update crm.opportunities set archived_at = now() where id = $1", [archived.opportunity]);
    const board = await seedCall();
    const list = (await sql<{ id: string }>("insert into crm.pipelines (workspace_id, name, kind) values ($1, 'Content', 'board') returning id", [owner.workspaceId]))[0].id;
    const doing = (await sql<{ id: string }>("insert into crm.pipeline_stages (workspace_id, pipeline_id, name, position) values ($1, $2, 'Doing', 1) returning id", [owner.workspaceId, list]))[0].id;
    await sql("update crm.opportunities set pipeline_id = $2, stage_id = $3 where id = $1", [board.opportunity, list, doing]);
    assert.equal((await run()).prompts.length, 1);
    assert.deepEqual(await Promise.all([open, none, won, archived, board].map(read)), [true, false, false, false, false]);
  });

  it("is only for the person's own calls, filed, summarised, with a transcript and from the last 48 hours", async () => {
    const recent = await seedCall({ hoursAgo: 47 });
    const others = [await seedCall({ hoursAgo: 49 }), await seedCall({ status: "pending" }), await seedCall({ transcript: " " }), await seedCall(), await seedCall()];
    await sql("update crm.conversation_imports set status = 'unfiled' where activity_id = $1", [others[3].activity]);
    await sql("update crm.conversation_imports set user_id = $2 where activity_id = $1", [others[4].activity, (await person("Colleague")).userId]);
    await run();
    assert.deepEqual(await Promise.all([recent, ...others].map(read)), [true, false, false, false, false, false]);
  });

  it("isn't stopped by an email they have already sent", async () => {
    const call = await seedCall();
    await emailed(call);
    await run();
    assert.ok(await read(call));
  });

  useServerlessPool();
});

describe("one model call for each call", () => {
  it("never reads a call again after a failure, a crash or an unusable answer", async () => {
    const failed = await seedCall();
    const first = await run([owner], model([], { status: 400 }));
    assert.deepEqual([first.failed, first.prompts.length], [1, 1]);
    assert.deepEqual([(await check(failed.activity)).state, (await check(failed.activity)).attempts], ["failed", 1]);
    assert.equal((await run()).prompts.length, 0);

    const crashed = await seedCall();
    await run([owner], model(undefined, {
      during: async () => {
        assert.deepEqual([(await check(crashed.activity)).state, (await check(crashed.activity)).attempts], ["failed", 1], "the try is stored before the model answers");
        assert.equal((await run()).prompts.length, 0, "a second worker leaves it alone");
      },
    }));
    assert.equal((await check(crashed.activity)).state, "done");
    await sql("update crm.call_change_checks set state = 'failed' where activity_id = $1", [crashed.activity]);
    assert.equal((await run()).prompts.length, 0);

    await seedCall();
    assert.equal((await run([owner], model("nothing"))).failed, 1);
    assert.equal((await run()).prompts.length, 0);
  });

  it("reads once when several workers start together", async () => {
    await seedCall();
    const faked = model();
    await Promise.all([1, 2, 3].map(() => run([owner], faked)));
    assert.equal(faked.prompts.length, 1);
    assert.equal((await listCallChanges(owner)).length, 3);
  });

  it("reads once when Teams and Granola both recorded it, also after their company was merged", async () => {
    const call = await seedCall();
    const twin = await seedCall({ source: "teams", opportunity: false });
    assert.equal((await run()).prompts.length, 1);
    await mergeCompanies(owner, twin.company, call.company, { operation: "test" });
    assert.equal((await run()).prompts.length, 0);
  });

  it("uses the workspace with the open opportunity, and reads once when both start together", async () => {
    const there = await second();
    const won = await seedCall({ externalId: "shared", source: "teams" });
    await updateOpportunity(owner, won.opportunity, { status: "won" });
    const open = await seedCall({ externalId: "shared", source: "teams", actor: there });
    const faked = model();
    await Promise.all([run([owner, there], faked), run([there, owner], faked)]);
    assert.equal(faked.prompts.length, 1);
    assert.deepEqual([await read(won), await read(open)], [false, true]);
    assert.deepEqual([(await listCallChanges(owner)).length, (await listCallChanges(there)).length], [0, 3]);
  });

  it("uses the follow-up email's workspace when both have one", async () => {
    const there = await second();
    const actors = await workspaceActors(owner);
    const [here, away] = [await seedCall({ externalId: "both" }), await seedCall({ externalId: "both", actor: there })];
    const faked = model();
    await sql("update crm.conversation_imports set status = 'unfiled' where activity_id = $1", [here.activity]);
    await afterCallsPass({ deadline: far(), fetchImpl: model([], { status: 503, email: true }).fetchImpl, targets: [{ actor: owner, actors }] });
    await sql("update crm.conversation_imports set status = 'filed' where activity_id = $1", [here.activity]);
    assert.equal((await listFollowUps(there)).length, 1);
    await run(actors, faked);
    assert.equal(faked.prompts.length, 1);
    assert.deepEqual([await read(here), await read(away)], [false, true]);
  });

  it("tries again only when the provider refused the request, then reads once", async () => {
    const call = await seedCall();
    for (const status of [503, 429, 401]) {
      assert.equal((await run([owner], model([], { status }))).prompts.length, 1, String(status));
      assert.deepEqual([(await check(call.activity)).state, (await check(call.activity)).attempts], ["failed", 0]);
    }
    const faked = model();
    await Promise.all([run([owner], faked), run([owner], faked)]);
    assert.equal(faked.prompts.length, 1);
    assert.equal((await sql("select 1 from crm.call_change_checks where user_id = $1", [owner.userId])).length, 1);
    assert.equal((await run()).prompts.length, 0);
  });

  it("stops after the provider fails, follows the switch and stops without time", async () => {
    await seedCall();
    await seedCall();
    assert.equal((await run([owner], model([], { status: 504 }))).prompts.length, 1);
    await setTaskPrepareSettings(owner, { prepareEachMorning: false });
    assert.equal((await run()).prompts.length, 0);
    await setTaskPrepareSettings(owner, { prepareEachMorning: true });
    assert.equal((await suggestCallChanges([owner], { deadline: Date.now() + 60_000, fetchImpl: async () => assert.fail("no time") })).prepared, 0);
    assert.equal((await run()).prepared, 1);
  });

  it("never lets the follow-up email and the changes affect each other", async () => {
    const call = await seedCall();
    const targets = [{ actor: owner, actors: [owner] }];
    await afterCallsPass({ deadline: far(), fetchImpl: model([], { status: 400, email: true }).fetchImpl, targets });
    assert.deepEqual([(await listFollowUps(owner)).length, (await check(call.activity)).state], [1, "failed"]);
    const other = await seedCall();
    const onlyChanges: typeof fetch = async (input, init) => (/You write the email/.test(String(init?.body)) ? new Response("no", { status: 400 }) : model().fetchImpl(input, init));
    const report = await afterCallsPass({ deadline: far(), fetchImpl: onlyChanges, targets });
    assert.deepEqual(report, { prepared: 1, fresh: 0, failed: 1, more: false });
    assert.deepEqual([(await listFollowUps(owner)).length, (await check(other.activity)).state], [1, "done"]);
    const none = { prepared: 0, fresh: 0, failed: 0, more: false };
    await runPrepareWorker({ deadline: far() }, { briefs: async () => none, followUps: afterCallsPass, tasks: async () => none, start: async () => true });
  });

  useServerlessPool();
});

describe("what the model reads", () => {
  it("is the whole transcript, the day of the call and the open opportunities, and nothing else", async () => {
    const long = `${TRANSCRIPT}\nDaniel Price: START ${"Let us keep going. ".repeat(9_000)}END`;
    const call = await seedCall({ transcript: long });
    await createOpportunity(owner, { companyId: call.company, name: "Second phase", currency: "EUR", expectedCloseDate: "2027-03-01" });
    const lost = (await createOpportunity(owner, { companyId: call.company, name: "Old one" })).body.opportunity.id;
    await updateOpportunity(owner, lost, { status: "lost" });
    await createActivity(owner, { type: "note", title: "Earlier", body: "They use two CRMs.", companyId: call.company, occurredAt: new Date(Date.now() - 90 * DAY).toISOString() });
    const [{ system, user, model: used, max_tokens, reasoning_effort }] = (await run()).prompts;
    assert.deepEqual([used, max_tokens, reasoning_effort], ["anthropic/claude-opus-5-5", 64_000, "high"]);
    assert.ok(user.includes(long));
    const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(call.at);
    assert.ok(user.includes(`on ${day} (${dayKeyIn(call.at)})`));
    assert.match(user, /o1: Pilot\nValue: 12400 \(GBP\)\nClose date: blank\nStage: New\nStages of its pipeline, .+, in order: s1 New, s2 Working, s3 Proposal, s4 Won \(won\), s5 Lost \(lost\)/);
    assert.match(user, /o2: Second phase\nValue: blank \(EUR\)\nClose date: 2027-03-01/);
    assert.match(user, /Our side: Mark Ridgeon\n/);
    assert.doesNotMatch(user, /Old one|two CRMs/);
    assert.doesNotMatch(system, /Northgate|Daniel|Scope review/);
  });

  useServerlessPool();
});

describe("every answer is checked", () => {
  it("keeps a sound one, with who said it", async () => {
    const items = await kept([value(), close(), stage()]);
    assert.deepEqual(
      items.map(({ field, from, to, quote, who, opportunity }) => ({ field, from, to, quote, who, opportunity })),
      [
        { field: "Value", from: "£12,400", to: "£4,800", quote: VALUE, who: "Daniel", opportunity: null },
        { field: "Close date", from: "Blank", to: closeDayLabel(soon), quote: CLOSE, who: "Daniel", opportunity: null },
        { field: "Stage", from: "New", to: "Proposal", quote: STAGE, who: "Daniel", opportunity: null },
      ],
    );
  });

  it("drops a bad one on its own", async () => {
    assert.deepEqual((await kept([value("4800", "We agreed four thousand eight hundred pounds."), close()])).map((item) => item.field), ["Close date"]);
    assert.deepEqual((await kept(["text", null, { field: "value" }, { ...value(), field: "name" }, value("4800", VALUE, "o2"), value("4800", VALUE, "o0"), value("4800", VALUE, "Pilot"), stage()])).map((item) => item.field), ["Stage"]);
    assert.deepEqual(await kept([]), []);
  });

  it("needs a positive amount, a real day from the call on, and something new", async () => {
    for (const amount of ["0", "-4800", "about 4800", "$4800", "4800.123", "", 12400, "12,400.00", Number.MAX_VALUE]) assert.deepEqual(await kept([value(amount)]), [], String(amount));
    for (const amount of [4800, "4,800", "4800.00"]) assert.equal((await kept([value(amount)]))[0].to, "£4,800");
    for (const day of ["2027-02-30", "18 December", "", dayKeyIn(new Date(Date.now() - 3 * DAY))]) assert.deepEqual(await kept([close(day)]), [], day);
    const call = await seedCall();
    await updateOpportunity(owner, call.opportunity, { expectedCloseDate: soon });
    await run([owner], model([close(), stage("s1")]));
    assert.deepEqual(await listCallChanges(owner).then((items) => items.filter((item) => item.opportunityId === call.opportunity)), []);
    assert.equal((await kept([close(dayKeyIn(new Date(Date.now() - 3 * HOUR)))])).length, 1, "the day of the call");
  });

  it("drops a stage from another pipeline and one that doesn't exist", async () => {
    const call = await seedCall();
    const other = (await sql<{ id: string }>("insert into crm.pipelines (workspace_id, name, kind) values ($1, 'Renewals', 'sales') returning id", [owner.workspaceId]))[0].id;
    const due = (await sql<{ id: string }>("insert into crm.pipeline_stages (workspace_id, pipeline_id, name, position) values ($1, $2, 'Due', 1) returning id", [owner.workspaceId, other]))[0].id;
    const renewal = (await createOpportunity(owner, { companyId: call.company, name: "Renewal", stageId: due })).body.opportunity.id;
    const { prompts } = await run([owner], model([stage("s6"), stage("s9", STAGE, "o2"), stage("s3", STAGE, "o2"), value()]));
    assert.match(prompts[0].user, /o2: Renewal[\s\S]*s6 Due/);
    const items = await listCallChanges(owner);
    assert.deepEqual(items.map((item) => [item.field, item.opportunity]), [["Value", "Pilot"]], "named, because two are open");
    await updateOpportunity(owner, renewal, { stageId: due, value: "1" });
  });

  it("drops our side's words, whoever on our side said them", async () => {
    assert.deepEqual(await kept([value("4800", OURS)]), []);
    assert.deepEqual(await kept([value("4800", `Mark Ridgeon: ${OURS}`)]), []);
    assert.deepEqual(await kept([value("4800", `${OURS} Daniel Price ${VALUE}`)]), [], "words from two people");
    assert.deepEqual(await kept([value("4800", OURS)], { transcript: TRANSCRIPT.replaceAll("Mark Ridgeon:", "Me:").replaceAll("Daniel Price:", "Them:") }), []);
    const participants = [{ name: "Sam Hill", email: `sam@${owner.email.split("@")[1]}` }, { name: "Daniel Price", email: "daniel@elsewhere.test" }];
    assert.deepEqual(await kept([value("4800", OURS)], { transcript: TRANSCRIPT.replaceAll("Mark Ridgeon:", "Sam Hill:"), participants }), [], "a colleague without an Orbit account");
  });

  it("finds their words when our side said the same first", async () => {
    const said = "four thousand eight hundred for Leeds";
    const transcript = `Mark Ridgeon: So ${said}?\nDaniel Price: Yes, ${said}.`;
    const [item] = await kept([value("4800", said)], { transcript });
    assert.deepEqual([item.who, item.quote], ["Daniel", `${said}.`]);
    assert.equal((await callChangeFocus(owner, item.id))!.at, transcript.lastIndexOf(said));
  });

  it("takes the label off a quote, and needs a few words", async () => {
    assert.equal((await kept([value("4800", `Daniel Price: ${VALUE}`)]))[0].quote, VALUE);
    assert.deepEqual(await kept([value("4800", "eight hundred")]), []);
    for (const label of ["Speaker 2", "Dan Price", "[00:09] Daniel Price"]) {
      const spoken = { transcript: `Mark Ridgeon: And the price?\n${label}: ${VALUE}` };
      assert.equal((await kept([value("4800", `${label}: ${VALUE}`)], spoken))[0].quote, VALUE, label);
    }
    const plain = "Four thousand eight hundred for Leeds";
    assert.equal((await kept([value("4800", plain)], { transcript: `So how much is it?\n${plain}, and one more thing: the start date.` }))[0].quote, plain);
    const colon = "What we agreed is this: four thousand eight hundred for Leeds.";
    assert.equal((await kept([value("4800", colon)], { transcript: `Mark Ridgeon: Go on.\nDaniel Price: ${colon}` }))[0].quote, colon);
    assert.deepEqual(await kept([value("4800", "Mark Ridgeon: Four thousand.")], { transcript: "Daniel Price: How much is it?\nMark Ridgeon: Four thousand.\nDaniel Price: Right." }), [], "our short turn isn't the previous speaker's");
  });

  it("drops a figure said in another currency", async () => {
    const said = (words: string) => ({ transcript: `Mark Ridgeon: And the price?\nDaniel Price: ${words}` });
    const dollars = "Four thousand eight hundred dollars for all of it.";
    const pounds = "Four thousand eight hundred pounds for all of it.";
    assert.deepEqual(await kept([value("4800", dollars)], said(dollars)), []);
    assert.equal((await kept([value("4800", pounds)], said(pounds))).length, 1);
  });

  it("keeps a quote from a transcript with one label or none, without a name", async () => {
    for (const label of ["Mark Ridgeon: ", ""]) {
      const [item] = await kept([value()], { transcript: `${label}So what do you think? ${VALUE} Good.` });
      assert.deepEqual([item.quote, item.who], [VALUE, null]);
    }
    assert.equal((await kept([value()], { transcript: TRANSCRIPT.replaceAll("Daniel Price:", "Them:") }))[0].who, null);
  });

  it("keeps one for each field, and the latest call's", async () => {
    assert.deepEqual((await kept([value("4800"), value("5200")])).map((item) => item.to), ["£4,800"]);
    const older = await seedCall({ hoursAgo: 20 });
    const newer = await seedCall({ hoursAgo: 2 });
    await sql("update crm.opportunities set archived_at = now() where id = $1", [newer.opportunity]);
    await sql("update crm.activities set company_id = $2, contact_id = $3 where id = $1", [newer.activity, older.company, older.contact]);
    const mine = async () => (await listCallChanges(owner)).filter((item) => item.opportunityId === older.opportunity);
    await sql("update crm.call_insights set status = 'pending' where activity_id = $1", [newer.activity]);
    await run([owner], model([value("5000"), close()]));
    await sql("update crm.call_insights set status = 'ready' where activity_id = $1", [newer.activity]);
    await run([owner], model([value("5500")]));
    assert.deepEqual((await mine()).map((item) => item.to).sort(), [closeDayLabel(soon), "£5,500"].sort());
    await dismissCallChange(owner, (await mine()).find((item) => item.field === "Value")!.id);
    const oldest = await seedCall({ hoursAgo: 40 });
    await sql("update crm.activities set company_id = $2, contact_id = $3 where id = $1", [oldest.activity, older.company, older.contact]);
    await run([owner], model([value("3000")]));
    assert.deepEqual((await mine()).map((item) => item.field), ["Close date"], "an earlier call never replaces a later one");
  });

  it("drops one whose opportunity changed, closed or went while the model was reading", async () => {
    const during = (work: (call: Seeded) => Promise<unknown>) => async () => {
      const call = await seedCall();
      await run([owner], model([value()], { during: () => work(call) }));
      return (await listCallChanges(owner)).filter((item) => item.opportunityId === call.opportunity).length;
    };
    assert.equal(await during((call) => updateOpportunity(owner, call.opportunity, { value: "9000" }))(), 0);
    assert.equal(await during((call) => updateOpportunity(owner, call.opportunity, { currency: "USD" }))(), 0);
    assert.equal(await during((call) => updateOpportunity(owner, call.opportunity, { status: "lost" }))(), 0);
    assert.equal(await during((call) => sql("delete from crm.opportunities where id = $1", [call.opportunity]))(), 0);
    assert.equal(await during((call) => sql("delete from crm.activities where id = $1", [call.activity]))(), 0);
  });

  useServerlessPool();
});

describe("accepting", () => {
  it("saves each one as the person, with the call in its history", async () => {
    const { call, items } = await suggested();
    for (const item of items) await acceptCallChange(owner, item.id);
    const now = await getOpportunity(owner, call.opportunity);
    assert.deepEqual([now.value, now.expectedCloseDate, now.stageName], ["4800.00", soon, "Proposal"]);
    const history = await events(call.opportunity);
    assert.deepEqual(history.map((item) => item.event_type), ["opportunity.updated", "opportunity.updated", "opportunity.stage_changed"]);
    for (const item of history) {
      assert.deepEqual([item.actor_user_id, item.operation, item.source, item.source_url], [owner.userId, "accept_call_change", "call", `/companies/${call.company}#activity-${call.activity}`]);
    }
    assert.deepEqual([history[0].changes.before.value, history[0].changes.after.value], ["12400.00", "4800.00"]);
    assert.deepEqual(await listCallChanges(owner), []);
    assert.ok((await listRecentChanges(owner, { entityType: "opportunity" })).filter((item) => item.entityId === call.opportunity).slice(0, 3).every((item) => item.canUndo));
  });

  it("changes it once when accepted twice or from two tabs", async () => {
    const { call, items } = await suggested([value()]);
    await Promise.all([1, 2, 3].map(() => acceptCallChange(owner, items[0].id)));
    await acceptCallChange(owner, items[0].id);
    assert.equal((await events(call.opportunity)).length, 1);
  });

  it("closes it and overwrites nothing when the field has changed", async () => {
    const { call, items } = await suggested();
    await updateOpportunity(owner, call.opportunity, { value: "9000", expectedCloseDate: "2027-06-01" });
    assert.deepEqual(await fields(), ["Stage"], "it goes by itself");
    await assert.rejects(acceptCallChange(owner, items[0].id), /^CrmError: The value has changed since\.$/);
    await assert.rejects(acceptCallChange(owner, items[1].id), /The close date has changed since\./);
    assert.equal(await stateOf(items[0].id), "closed");
    assert.equal((await getOpportunity(owner, call.opportunity)).value, "9000.00");
    await updateOpportunity(owner, call.opportunity, { status: "lost" });
    await assert.rejects(acceptCallChange(owner, items[2].id), /The stage has changed since\./);
    await assert.rejects(acceptCallChange(owner, items[0].id), /That suggestion has gone\./);
    await assert.rejects(acceptCallChange(owner, "nope"), /That suggestion has gone\./);
  });

  it("never comes back when the field returns to its old value", async () => {
    const { call, items } = await suggested([value()]);
    await updateOpportunity(owner, call.opportunity, { value: "9000" });
    await run();
    await updateOpportunity(owner, call.opportunity, { value: "12400" });
    assert.deepEqual(await fields(), []);
    assert.equal(await stateOf(items[0].id), "closed");
  });

  it("goes when the opportunity is won by hand after another stage was accepted", async () => {
    const { call, items } = await suggested([value(), stage()]);
    await acceptCallChange(owner, items[1].id);
    assert.deepEqual(await fields(), ["Value"]);
    await updateOpportunity(owner, call.opportunity, { status: "won" });
    assert.deepEqual(await fields(), []);
  });

  it("lets only one of an edit and an accept at the same moment win", async () => {
    const { call, items } = await suggested([value()]);
    const [, accepted] = await Promise.allSettled([updateOpportunity(owner, call.opportunity, { value: "9000" }), acceptCallChange(owner, items[0].id)]);
    const history = await events(call.opportunity);
    assert.equal((await getOpportunity(owner, call.opportunity)).value, "9000.00");
    assert.equal(history.length, accepted.status === "fulfilled" ? 2 : 1);
  });

  it("wins an opportunity as if by hand, and keeps the call's other changes on it", async () => {
    const { call, items } = await suggested([value(), stage("s4")]);
    await acceptCallChange(owner, items[1].id);
    assert.equal((await getOpportunity(owner, call.opportunity)).status, "won");
    assert.equal((await sql<{ lifecycle: string }>("select lifecycle from crm.companies where id = $1", [call.company]))[0].lifecycle, "customer");
    await acceptCallChange(owner, items[0].id);
    assert.equal((await getOpportunity(owner, call.opportunity)).value, "4800.00");
  });

  it("can be undone, once, and is then waiting again", async () => {
    const { call, items } = await suggested();
    for (const item of items) await acceptCallChange(owner, item.id);
    for (const item of items) await undoCallChange(owner, item.id);
    const back = await getOpportunity(owner, call.opportunity);
    assert.deepEqual([back.value, back.expectedCloseDate, back.stageName], ["12400.00", null, "New"]);
    assert.deepEqual(await fields(), ["Value", "Close date", "Stage"]);
    const undone = (await events(call.opportunity)).filter((item) => item.event_type === "opportunity.undone").length;
    await undoCallChange(owner, items[0].id);
    assert.equal((await events(call.opportunity)).filter((item) => item.event_type === "opportunity.undone").length, undone);
    await acceptCallChange(owner, items[0].id);
    await updateOpportunity(owner, call.opportunity, { value: "7000" });
    await assert.rejects(undoCallChange(owner, items[0].id), /Can't undo: Value has changed since/);
    assert.equal((await getOpportunity(owner, call.opportunity)).value, "7000.00");
  });

  it("dismisses with Undo, and never reads the call again", async () => {
    const { call, items } = await suggested([value(), close()]);
    await dismissCallChange(owner, items[0].id);
    assert.deepEqual(await fields(), ["Close date"]);
    await assert.rejects(acceptCallChange(owner, items[0].id), /That suggestion has gone\./);
    await undoCallChange(owner, items[0].id);
    assert.deepEqual(await fields(), ["Value", "Close date"]);
    await acceptCallChange(owner, items[0].id);
    await dismissCallChange(owner, items[0].id);
    assert.equal(await stateOf(items[0].id), "accepted");
    assert.equal((await events(call.opportunity)).length, 1);
    assert.equal((await run()).prompts.length, 0);
  });

  useServerlessPool();
});

describe("privacy", () => {
  it("is only for the person whose call it was", async () => {
    const { call, items } = await suggested([value()]);
    const { id } = items[0];
    for (const role of ["member", "admin"] as const) {
      const other = await colleague(role);
      assert.deepEqual(await listCallChanges(other), []);
      assert.equal(await callChangeFocus(other, id), null);
      for (const table of ["call_changes", "call_change_checks"]) assert.deepEqual(await queryAsUser(other.userId, `select id from crm.${table}`), []);
      await assert.rejects(acceptCallChange(other, id), /gone/);
      await assert.rejects(undoCallChange(other, id), /gone/);
      await dismissCallChange(other, id);
      assert.equal(await stateOf(id), "waiting");
      assert.equal((await run([other])).prompts.length, 0);
      assert.equal((await captureStatus(other)).sections.followUps, 0);
      const { check_id } = (await sql<{ check_id: string }>("select check_id from crm.call_changes where id = $1", [id]))[0];
      await assert.rejects(
        queryAsUser(other.userId, "insert into crm.call_changes (check_id, user_id, opportunity_id, field, to_value, quote, quote_at) values ($1, $2, $3, 'stage', 'x', 'a b c', 0)", [check_id, other.userId, call.opportunity]),
      );
    }
    const { actor: agent } = await createAgent(owner.workspaceId, ["crm:read", "opportunities:write", "admin"]);
    for (const table of ["call_changes", "call_change_checks"]) await assert.rejects(withActor(agent, (db) => db.query(`select 1 from crm.${table}`)), /permission denied/);
    await assert.rejects(listCallChanges({ ...owner, scopes: [] }));
    await assert.rejects(acceptCallChange({ ...owner, scopes: ["crm:read"] }, id));
  });

  it("forces row-level security and grants only what the app uses", async () => {
    for (const table of ["call_changes", "call_change_checks"]) {
      assert.deepEqual(await sql("select relrowsecurity, relforcerowsecurity from pg_class where oid = $1::regclass", [`crm.${table}`]), [{ relrowsecurity: true, relforcerowsecurity: true }]);
      const grants = await sql<{ grantee: string; privilege_type: string }>("select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'crm' and table_name = $1 and grantee in ('anon', 'authenticated', 'crm_agent') order by 2", [table]);
      assert.deepEqual(grants, ["INSERT", "SELECT", "UPDATE"].map((privilege_type) => ({ grantee: "authenticated", privilege_type })));
    }
  });

  it("stays in its own workspace, and is saved there from either", async () => {
    const there = await second();
    const { call, items } = await suggested([value()], { actor: there });
    assert.deepEqual(await listCallChanges(owner), []);
    assert.equal((await captureStatus(owner)).sections.followUps, 0);
    await acceptCallChange(owner, items[0].id);
    assert.equal((await getOpportunity(there, call.opportunity)).value, "4800.00");
    assert.equal((await sql<{ workspace_id: string }>("select workspace_id from crm.audit_events where operation = 'accept_call_change' and entity_id = $1", [call.opportunity]))[0].workspace_id, there.workspaceId);
  });

  it("goes when the person leaves the workspace, without reading the call again elsewhere", async () => {
    const there = await second();
    const { items } = await suggested([value()], { actor: there, externalId: "left" });
    await seedCall({ externalId: "left" });
    await sql("delete from crm.workspace_members where workspace_id = $1 and user_id = $2", [there.workspaceId, owner.userId]);
    assert.deepEqual(await queryAsUser(owner.userId, "select id from crm.call_changes"), []);
    await assert.rejects(acceptCallChange(owner, items[0].id), /gone/);
    assert.equal((await run()).prompts.length, 0);
  });

  useServerlessPool();
});

describe("when records change", () => {
  it("goes while the call, company or opportunity is archived, and with a deleted one", async () => {
    const { call } = await suggested([value()]);
    for (const [table, id] of [["activities", call.activity], ["companies", call.company], ["opportunities", call.opportunity]]) {
      await sql(`update crm.${table} set archived_at = now() where id = $1`, [id]);
      assert.deepEqual(await fields(), [], table);
      assert.equal((await captureStatus(owner)).sections.followUps, 0);
      await sql(`update crm.${table} set archived_at = null where id = $1`, [id]);
      assert.deepEqual(await fields(), ["Value"], table);
    }
    await sql("delete from crm.opportunities where id = $1", [call.opportunity]);
    assert.equal((await sql("select 1 from crm.call_changes where user_id = $1", [owner.userId])).length, 0);
    assert.equal((await check(call.activity)).state, "done");
  });

  it("goes when the call is filed to another company", async () => {
    const { call } = await suggested([value()]);
    const other = await seedCall({ opportunity: false, hoursAgo: 60 });
    await sql("update crm.activities set company_id = $2, contact_id = $3 where id = $1", [call.activity, other.company, other.contact]);
    assert.deepEqual(await fields(), []);
  });

  it("follows a merged company and contact", async () => {
    const { call, items } = await suggested([value(), stage()]);
    const keep = await seedCall({ opportunity: false, hoursAgo: 60 });
    await mergeCompanies(owner, keep.company, call.company, { operation: "test" });
    await mergeContacts(owner, keep.contact, call.contact, { operation: "test" });
    const now = await listCallChanges(owner);
    assert.deepEqual(now.map((item) => [item.field, item.title]), [["Value", `Meeting with ${keep.name}`], ["Stage", `Meeting with ${keep.name}`]]);
    await acceptCallChange(owner, items[0].id);
    assert.equal((await getOpportunity(owner, call.opportunity)).value, "4800.00");
  });

  it("follows a company moved to another workspace, without a stage from the old pipeline", async () => {
    const there = await second();
    const { call, items } = await suggested();
    await moveRecordsToWorkspace(owner, { companyIds: [call.company], workspaceId: there.workspaceId }, { operation: "test" });
    assert.deepEqual(await fields(), []);
    assert.deepEqual(await fields(there), ["Value", "Close date"]);
    await acceptCallChange(owner, items[0].id);
    assert.equal((await getOpportunity(there, call.opportunity)).value, "4800.00");
    assert.equal((await run([owner, there])).prompts.length, 0);
  });

  useServerlessPool();
});

describe("in the After view, Capture and the bell", () => {
  const bells = () => sql<{ title: string; body: string; href: string }>("select title, body, href from crm.notifications where user_id = $1 order by created_at", [owner.userId]);
  const pass = (faked = model()) => afterCallsPass({ deadline: far(), fetchImpl: faked.fetchImpl, targets: [{ actor: owner, actors: [owner] }] });

  it("shows them beside the draft, with only the follow-up's bell", async () => {
    const call = await seedCall();
    const id = await event(call);
    await pass();
    const view = (await readMeetingBrief(owner, id)).after!;
    assert.ok(view.followUp);
    assert.deepEqual(view.changes.map((item) => item.field), ["Value", "Close date", "Stage"]);
    assert.deepEqual(view.changes[0].source, { label: "Meeting", at: call.at.toISOString(), href: `/opportunities/${call.opportunity}?said=${view.changes[0].id}` });
    assert.deepEqual(await callChangeFocus(owner, view.changes[0].id), { activityId: call.activity, quote: VALUE, at: TRANSCRIPT.indexOf(VALUE), fieldId: view.changes[0].id });
    assert.deepEqual((await bells()).map((item) => item.title), [`Follow-up ready: Meeting with ${call.name}`]);
  });

  it("sends one bell when they had already emailed, which opens the After view", async () => {
    const call = await seedCall({ source: "teams" });
    const id = await event(call);
    await emailed(call);
    await pass(model([value(), close()]));
    const view = (await readMeetingBrief(owner, id)).after!;
    assert.deepEqual([view.followUp, view.changes.length], [null, 2]);
    const [bell, ...more] = await bells();
    assert.deepEqual(more, []);
    assert.deepEqual([bell.title, bell.body], [`Suggested changes: Call with ${call.name}`, `Value £12,400 → £4,800, Close date Blank → ${closeDayLabel(soon)}`]);
    assert.match(bell.href, new RegExp(`brief=${id}$`));
  });

  it("sends none when nothing changed, or while the follow-up is still to come", async () => {
    const call = await seedCall();
    await emailed(call);
    await pass(model([]));
    await seedCall();
    await run();
    assert.deepEqual(await bells(), []);
  });

  it("links to the other workspace from a meeting there", async () => {
    const there = await second();
    const call = await seedCall({ actor: there });
    const id = await event(call, there);
    await sql("update crm.calendar_events set workspace_id = $2 where id = $1", [id, there.workspaceId]);
    await run([there]);
    const [item] = (await readMeetingBrief(owner, id)).after!.changes;
    assert.equal(item.source.href, `/open?workspace=${there.workspaceId}&to=${encodeURIComponent(`/opportunities/${call.opportunity}?said=${item.id}`)}`);
  });

  it("counts and lists each one in Capture and keeps both places in step", async () => {
    const call = await seedCall();
    const id = await event(call);
    await run();
    const status = await captureStatus(owner);
    assert.deepEqual([status.sections.followUps, status.waiting >= 3, status.fresh >= 3], [3, true, true]);
    const [first, next] = await listCallChanges(owner);
    await runCaptureAction(owner, { kind: "change-accept", id: first.id });
    await runCaptureAction(owner, { kind: "change-dismiss", id: next.id });
    assert.equal((await getOpportunity(owner, call.opportunity)).value, "4800.00");
    assert.deepEqual((await readMeetingBrief(owner, id)).after!.changes.map((item) => item.field), ["Stage"]);
    assert.equal((await captureStatus(owner)).sections.followUps, 1);
  });

  it("is in get_capture for its owner only", async () => {
    const { call } = await suggested([value()]);
    const changes = async (actor: UserActor) => ((await runTool(actor, "get_capture", {})) as { followUps: { changes: unknown[] } }).followUps.changes;
    assert.deepEqual(await changes(owner), [
      { opportunityId: call.opportunity, opportunity: "Pilot", call: `Meeting with ${call.name}`, callAt: call.at.toISOString(), field: "Value", from: "£12,400", to: "£4,800", quote: VALUE, saidBy: "Daniel" },
    ]);
    assert.deepEqual(await changes(await colleague("admin")), []);
  });

  useServerlessPool();
});
