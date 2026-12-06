import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { getGrowthAnalytics } from "@/lib/analytics/growth";
import { getSystemsAnalytics } from "@/lib/analytics/systems";
import { fileAddedActivity, fileMessageActivity } from "@/lib/campaigns/messages";
import { createActivity } from "@/lib/crm/activities";
import { createBoard } from "@/lib/crm/boards";
import { storeGrantedScopes } from "@/lib/crm/calendar";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { withActor } from "@/lib/crm/context";
import { saveMailbox } from "@/lib/crm/inbox";
import { cancelInvite, createInvite, rescheduleInvite } from "@/lib/crm/invites";
import { createOpportunity } from "@/lib/crm/opportunities";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { enrichCompany } from "@/lib/enrichment/companies";
import { enrichContact } from "@/lib/enrichment/contacts";
import { verifyEmail } from "@/lib/enrichment/email-check";
import type { WorkflowDefinition } from "@/lib/workflows/definition";
import { LONG_TICK_MS, runWorkflowTick } from "@/lib/workflows/engine";
import { archiveWorkflow, cancelRun, createWorkflow, listRuns, saveWorkflow, setWorkflowStatus, setWorkflowTemplate, startRun } from "@/lib/workflows/store";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const DAY = 86_400_000;
const WRITE_SCOPES = "https://graph.microsoft.com/Calendars.ReadWrite offline_access";

type Reply = { status?: number; body: unknown } | null;
type Route = (url: string, method: string, body: Record<string, unknown>) => Reply;

function fake(...routes: Route[]) {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    for (const route of routes) {
      const hit = route(String(input), init.method ?? "GET", body);
      if (hit) return new Response(hit.status === 202 ? null : JSON.stringify(hit.body), { status: hit.status ?? 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ message: "unexpected" }), { status: 404 });
  }) as typeof fetch;
}

const contextFinds = (person: Record<string, unknown>): Route => (url) =>
  url.endsWith("/v1/people/enrich") ? { body: { match: { status: "candidate", score: 90, person } } } : null;
const contextNone: Route = (url) => (url.endsWith("/v1/people/enrich") ? { body: { match: { status: "not_found" } } } : null);
const hunterFinds = (email: string | null, extra: Record<string, unknown> = {}): Route => (url) =>
  url.includes("/v2/email-finder") ? { body: { data: { email, score: 96, verification: { status: email ? "valid" : null }, ...extra } } } : null;
const hunterChecks = (status: string): Route => (url) => (url.includes("/v2/email-verifier") ? { body: { data: { status } } } : null);
const brand = (value: Record<string, unknown> | null): Route => (url) =>
  url.endsWith("/v1/brand/retrieve")
    ? value
      ? { body: { status: "ok", brand: value } }
      : { status: 400, body: { code: "NOT_FOUND", message: "Brand not found" } }
    : null;

const ENV = { CONTEXT_DEV_API_KEY: "ctx", HUNTER_API_KEY: "hun" };

function flow(nodes: { id: string; type: WorkflowDefinition["nodes"][number]["type"]; config: Record<string, unknown> }[]): WorkflowDefinition {
  return {
    version: 2,
    trigger: { type: "manual", object: "contact" },
    triggerPosition: { x: 0, y: 0 },
    nodes: nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } })),
    edges: nodes.map((node, index) => ({ source: index === 0 ? "trigger" : nodes[index - 1].id, handle: "out", target: node.id })),
  };
}

describe("systems and growth analytics count what really happened", () => {
  let owner: UserActor;
  let company: string;
  let jane: string;
  let bob: string;

  before(() => {
    process.env.HUNTER_API_KEY = "hun";
    process.env.MICROSOFT_CLIENT_ID = "test-client";
    process.env.MICROSOFT_CLIENT_SECRET = "test-secret";
  });

  beforeEach(async () => {
    await resetDatabase();
    owner = await createUser("mark@systems.test", "Mark Ridgeon");
    company = (await createCompany(owner, { name: "Globex", domain: "globex.test" })).body.company.id;
    jane = (await createContact(owner, { firstName: "Jane", lastName: "Doe", companyId: company, email: "jane@globex.test" })).body.contact.id;
    bob = (await createContact(owner, { firstName: "Bob", lastName: "Stone", companyId: company, email: "bob@globex.test" })).body.contact.id;
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  async function person(firstName: string, lastName: string) {
    return (await createContact(owner, { firstName, lastName, companyId: company })).body.contact.id;
  }

  async function systems(now = new Date()) {
    return (await getSystemsAnalytics(owner, { range: "30d", now })).data;
  }

  async function growth(now = new Date()) {
    return (await getGrowthAnalytics(owner, { range: "30d", now })).data;
  }

  it("credits every provider tried and leaves out rows that aren't lookups", async () => {
    const options = { env: ENV, pollMs: 5 };
    const found = await enrichContact(owner, await person("Hank", "Scorpio"), "email", {
      ...options,
      fetchImpl: fake(contextNone, hunterFinds("hank@globex.test", { linkedin_url: "https://www.linkedin.com/in/hank-scorpio" })),
    });
    assert.equal(found.linkedinUrl, "https://www.linkedin.com/in/hank-scorpio");
    const missed = await enrichContact(owner, await person("Gil", "Gunderson"), "email", { ...options, fetchImpl: fake(contextNone, hunterFinds(null)) });
    assert.equal(missed.status, "not_found");
    const profile = await enrichContact(owner, await person("Moe", "Szyslak"), "linkedin", {
      ...options,
      fetchImpl: fake(contextFinds({ email: "moe@globex.test", linkedin_url: "https://www.linkedin.com/in/moe" }), hunterChecks("valid"), hunterFinds("moe@globex.test", { linkedin_url: "https://www.linkedin.com/in/moe" })),
    });
    assert.equal(profile.status, "found");
    assert.equal(profile.email, "moe@globex.test");
    await verifyEmail(owner, "jane@globex.test", { ...options, fetchImpl: fake(hunterChecks("invalid")) });
    await verifyEmail(owner, "bob@globex.test", { ...options, fetchImpl: fake(hunterChecks("accept_all")) });
    for (const provider of ["smartlead", "heyreach"]) {
      await getAdminPool().query(
        `insert into crm.enrichment_lookups (workspace_id, record_type, record_id, field, status, provider, value)
         values ($1, 'contact', $2, 'email_check', 'invalid', $3, 'jane@globex.test')`,
        [owner.workspaceId, jane, provider],
      );
    }

    const { enrichment } = await systems();
    assert.equal(enrichment.totalLookups, 6);
    assert.equal(enrichment.foundCount, 4);
    const fields = Object.fromEntries(enrichment.fields.map((row) => [row.field, [row.lookups, row.found]]));
    assert.deepEqual(fields, { email: [3, 2], linkedin: [1, 1], email_check: [2, 1] });
    const providers = Object.fromEntries(enrichment.providers.map((row) => [row.provider, [row.lookups, row.found]]));
    assert.deepEqual(providers, { Context: [4, 1], Hunter: [5, 3] });
  });

  it("keeps skipped runs out of the rates, times work rather than waiting, and lists deleted workflows with runs", async () => {
    const note = { id: "add_note_1", type: "add_note" as const, config: { title: "From a workflow", body: "Hello" } };
    async function live(name: string, definition: WorkflowDefinition) {
      const created = await createWorkflow(owner, { name });
      await saveWorkflow(owner, created.id, { definition });
      await setWorkflowStatus(owner, created.id, "active");
      return created.id;
    }
    async function run(workflowId: string, contactId: string) {
      return (await startRun(owner, workflowId, { test: false, record: { type: "contact", id: contactId } })).runId;
    }
    const notes = await live("Notes", flow([note]));
    const finder = await live("Finder", flow([{ id: "find_email_1", type: "find_email", config: {} }, note]));
    const waits = await live("Waits", flow([{ id: "delay_1", type: "delay", config: { amount: 3, unit: "days" } }, note]));
    const unused = await live("Unused", flow([note]));
    const done = await run(notes, jane);
    const skipped = await run(finder, await person("Gil", "Gunderson"));
    await runWorkflowTick({ fetchImpl: fake(hunterFinds(null)), budgetMs: LONG_TICK_MS, long: true, limit: 25 });
    const stopped = await run(waits, jane);
    await cancelRun(owner, stopped);
    const [history] = await listRuns(owner, finder);
    assert.equal(history.id, skipped);
    assert.equal(history.status, "succeeded");
    assert.ok(history.skipReason);

    const admin = getAdminPool();
    await admin.query("update crm.workflow_runs set started_at = now() - interval '3 days' where workspace_id = $1", [owner.workspaceId]);
    await admin.query("update crm.workflow_run_steps set started_at = finished_at - interval '4 seconds' where run_id = $1", [done]);
    await admin.query("update crm.workflow_run_steps set started_at = finished_at - interval '90 seconds' where run_id <> $1", [done]);
    await archiveWorkflow(owner, notes);
    await archiveWorkflow(owner, unused);

    const { workflows } = await systems();
    assert.equal(workflows.runsInPeriod, 3);
    assert.equal(workflows.succeededCount, 1);
    assert.equal(workflows.skippedCount, 1);
    assert.equal(workflows.cancelledCount, 1);
    assert.equal(workflows.successRate, 1);
    assert.equal(workflows.medianDurationSeconds, 4);
    assert.equal(workflows.trend.reduce((sum, point) => sum + point.succeeded, 0), 1);
    assert.equal(workflows.activeCount, 2);
    assert.equal(workflows.pausedCount, 0);
    assert.equal(workflows.rows.reduce((sum, row) => sum + row.runs, 0), workflows.runsInPeriod);
    assert.deepEqual(
      workflows.rows.map((row) => [row.name, row.status, row.href === null, row.successRate]),
      [
        ["Finder", "active", false, null],
        ["Notes", "deleted", true, 1],
        ["Waits", "active", false, null],
      ],
    );
    assert.equal((await growth()).activityCount, 0);
  });

  it("keeps a workflow shared as a template in the counts and the table", async () => {
    const created = await createWorkflow(owner, { name: "Shared" });
    const definition = flow([{ id: "add_note_1", type: "add_note", config: { title: "Hi", body: "Hello" } }]);
    await saveWorkflow(owner, created.id, { definition });
    await setWorkflowStatus(owner, created.id, "active");
    await setWorkflowTemplate(owner, created.id, true);
    const { workflows } = await systems();
    assert.equal(workflows.activeCount, 1);
    assert.deepEqual(workflows.rows.map((row) => row.name), ["Shared"]);
  });

  it("lists web checks apart from company profiles", async () => {
    await getAdminPool().query(
      `insert into crm.enrichment_lookups (workspace_id, record_type, record_id, field, status, provider)
       values ($1, 'company', $2, 'company', 'found', 'context'), ($1, 'company', $2, 'company', 'not_found', 'parallel'), ($1, 'company', $2, 'company', 'found', 'parallel')`,
      [owner.workspaceId, company],
    );
    const { enrichment } = await systems();
    assert.deepEqual(enrichment.fields.map((row) => [row.label, row.lookups, row.hitRate]), [["Web checks", 2, 0.5], ["Company profile", 1, 1]]);
  });

  it("counts only sales pipelines as open opportunities, and adds up every source", async () => {
    const board = await createBoard(owner, { name: "Delivery" });
    await createOpportunity(owner, { companyId: company, name: "Card", pipelineId: board.id });
    await createOpportunity(owner, { companyId: company, name: "Deal" });
    for (let index = 0; index < 11; index += 1) await createCompany(owner, { name: `Source ${index}`, source: `Source ${index}` });
    const data = await growth();
    assert.equal(data.sources.reduce((sum, row) => sum + row.openOpportunities, 0), 1);
    assert.equal(data.sources.length, 11);
    assert.equal(data.sources[10].source, "2 other sources");
    assert.equal(data.sources.reduce((sum, row) => sum + row.total, 0), data.totalCompanies);
  });

  it("shows only this month's AI field counts whatever the range", async () => {
    await getAdminPool().query(
      `insert into crm.ai_field_spend (workspace_id, month, decisions, tasks)
       values ($1, date_trunc('month', now())::date, 7, 2), ($1, (date_trunc('month', now()) - interval '1 month')::date, 100, 50)`,
      [owner.workspaceId],
    );
    const { data } = await getSystemsAnalytics(owner, { range: "90d" });
    assert.deepEqual(data.aiFields, { decisions: 7, tasks: 2 });
  });

  it("counts an invited meeting once, at its new time, and never when cancelled or still to come", async () => {
    await saveMailbox(owner, {
      email: "mark@systems.test",
      refreshToken: "refresh-token",
      accessToken: "access-token",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const connection = (await getAdminPool().query<{ id: string }>("select id from crm.mailbox_connections where user_id = $1", [owner.userId])).rows[0].id;
    await withActor(owner, (db) => storeGrantedScopes(db, owner, connection, WRITE_SCOPES));
    await getAdminPool().query(
      `insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color, is_default, is_visible, use_for_crm, can_edit)
       values ($1, $2, $3, 'cal-main', 'Calendar', '#4f9be8', true, true, true, true)`,
      [owner.workspaceId, owner.userId, connection],
    );
    const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
    const instant = (offset: number) => new Date(`${day(offset)}T12:00:00.000Z`);
    let created = 0;
    const graphTime = (value: Date) => ({ dateTime: value.toISOString().replace("Z", ""), timeZone: "UTC" });
    const event = (id: string, starts: Date) => ({
      id,
      iCalUId: `ical-${id}`,
      subject: "Intro",
      start: graphTime(starts),
      end: graphTime(new Date(starts.getTime() + 30 * 60_000)),
      organizer: { emailAddress: { name: "Mark", address: "mark@systems.test" } },
      attendees: ["jane@globex.test", "bob@globex.test"].map((address) => ({ type: "required", status: { response: "none" }, emailAddress: { address } })),
      showAs: "busy",
    });
    const graph = (starts: Date) =>
      fake((url, method) => {
        if (url.endsWith("/cancel")) return { status: 202, body: null };
        if (method === "POST" && url.endsWith("/events")) return { status: 201, body: event(`evt-${(created += 1)}`, starts) };
        if (method === "PATCH") return { body: event(url.split("/").at(-1)!, starts) };
        return url.includes("/me/events/") ? { body: { body: { contentType: "html", content: "" } } } : null;
      });
    async function invite(offset: number) {
      const result = await createInvite(
        owner,
        {
          title: "Intro",
          startLocal: `${day(offset)}T12:00`,
          durationMinutes: 30,
          attendees: [{ email: "jane@globex.test" }, { email: "bob@globex.test" }],
          transactionId: randomUUID(),
          includeMeetingLink: false,
        },
        { fetchImpl: graph(instant(offset)) },
      );
      assert.equal(result.loggedOn, 2);
      return result.eventId!;
    }
    await invite(2);
    const moved = await invite(3);
    const cancelled = await invite(4);
    const moveResult = await rescheduleInvite(owner, { eventId: moved, startLocal: `${day(6)}T12:00`, durationMinutes: 30 }, { fetchImpl: graph(instant(6)) });
    assert.equal(moveResult.warning, null);
    await cancelInvite(owner, cancelled, "", { fetchImpl: graph(instant(4)) });

    assert.equal((await growth()).activityCount, 0);
    assert.equal((await growth(new Date(instant(5)))).activityCount, 1);
    assert.equal((await growth(new Date(instant(7)))).activityCount, 2);

    await createActivity(owner, {
      type: "meeting",
      title: "Intro notes",
      contactId: jane,
      companyId: company,
      occurredAt: new Date(instant(2).getTime() + 5 * 60_000).toISOString(),
      metadata: { source: "granola" },
    });
    assert.equal((await growth(new Date(instant(7)))).activityCount, 2);

    await getAdminPool().query("delete from crm.calendar_events where workspace_id = $1", [owner.workspaceId]);
    assert.equal((await growth(new Date(instant(5)))).activityCount, 1);
    assert.equal((await growth(new Date(instant(7)))).activityCount, 2);
  });

  it("counts a meeting once when Granola and the pad both log it, and keeps separate logs apart", async () => {
    const log = (minute: number, source: string) =>
      createActivity(owner, {
        type: "meeting",
        title: "Call",
        contactId: jane,
        companyId: company,
        occurredAt: new Date(Date.UTC(2026, 0, 15, 10, minute)).toISOString(),
        metadata: { source },
      });
    const meetings = async () => (await growth(new Date("2026-01-20T12:00:00Z"))).activityCount;
    await log(0, "granola");
    await log(10, "pad");
    assert.equal(await meetings(), 1);
    await log(14, "pad");
    assert.equal(await meetings(), 1);
    await log(40, "pad");
    assert.equal(await meetings(), 2);
  });

  it("leaves campaign, Meta lead and workflow rows out of CRM touches", async () => {
    const campaign = { campaignId: randomUUID(), campaignName: "Founders", prospectId: randomUUID(), contactId: jane };
    await withActor(owner, async (db) => {
      await fileAddedActivity(db, owner, campaign, { operation: "campaign_prospect_added", source: "campaign" });
      for (const direction of ["inbound", "outbound"] as const) {
        await fileMessageActivity(
          db,
          owner,
          { ...campaign, id: randomUUID(), direction, channel: "linkedin", body: "Hi", subject: null, sentAt: new Date() },
          { operation: "campaign_reply", source: "campaign" },
        );
      }
    });
    await createActivity(owner, { type: "note", title: "Meta lead: Form", contactId: jane, metadata: { source: "meta_lead_ad" } });
    assert.equal((await growth()).activityCount, 0);
    await createActivity(owner, { type: "note", title: "Spoke at the event", contactId: bob, metadata: { source: "web" } });
    await createActivity(owner, { type: "linkedin", title: "LinkedIn message to Jane", contactId: jane, metadata: { direction: "sent" } });
    await createActivity(owner, { type: "meeting", title: "Coffee", contactId: jane });
    const data = await growth();
    assert.equal(data.activityCount, 3);
    assert.deepEqual(data.activities.map((row) => row.type).sort(), ["linkedin", "meeting", "note"]);
  });

  it("counts companies enrichment found something for, out of those with a website, and keeps custom lifecycle names", async () => {
    const missing = (await createCompany(owner, { name: "Nothing Known", domain: "nothing.test", lifecycle: "Ex-customer" })).body.company.id;
    await createCompany(owner, { name: "No Site" });
    assert.equal((await enrichCompany(owner, company, { env: ENV, fetchImpl: fake(brand({ description: "Energy." })) })).status, "updated");
    assert.equal((await enrichCompany(owner, missing, { env: ENV, fetchImpl: fake(brand(null)) })).status, "not_found");
    const data = await growth();
    assert.equal(data.totalCompanies, 3);
    assert.equal(data.enrichableCompanies, 2);
    assert.equal(data.enrichedCompanies, 1);
    assert.equal(data.enrichedRate, 0.5);
    assert.equal(data.sources[0].enrichedRate, 0.5);
    assert.ok(data.lifecycles.some((row) => row.label === "Ex-customer"));
  });
});
