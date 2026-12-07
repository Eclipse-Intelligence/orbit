import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { checkConversations, checkRecordConversations, conversationsWaiting, drainConversationFields, readValue } from "@/lib/ai-fields/conversations";
import { parseAiFilter, aiFilterValue } from "@/lib/ai-fields/params";
import { findQuote, quoteRange } from "@/lib/ai-fields/quotes";
import { opportunityCells } from "@/lib/ai-fields/cells";
import { getAnswer, getCompanyAnswers, getOpportunityAnswers, revertToWebAnswer, setManualAnswer } from "@/lib/ai-fields/answers";
import { aiFieldEditImpact, aiFieldStats, checkFieldAgain, listAiFields, saveAiField, setAiFieldPaused, type AiFieldInput } from "@/lib/ai-fields/fields";
import { checkedMessage, runAiFields } from "@/lib/ai-fields/runner";
import { archiveActivity, createActivity, updateActivity } from "@/lib/crm/activities";
import { createCompany, listCompanies } from "@/lib/crm/companies";
import { createContact, updateContact } from "@/lib/crm/contacts";
import { mergeCompanies } from "@/lib/crm/merge";
import { moveRecordsToWorkspace } from "@/lib/crm/move-workspace";
import { createOpportunity, listOpportunities, updateOpportunity } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import { listRecentChanges } from "@/lib/crm/undo";
import type { UserActor } from "@/lib/crm/types";
import { companyQueryFromSearchParams, opportunityQueryFromSearchParams } from "@/lib/crm/validation";
import { createWorkspace } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, queryAsUser, resetDatabase, useServerlessPool } from "./helpers";

type Asked = {
  about: { company: string; opportunity?: string };
  us: string[];
  fields: { id: string; question: string; type: string; reads: string[] }[];
  conversations: { id: string; kind: string; date: string; from: string | null; text: string }[];
};
type Answer = { id: string; value: unknown; source?: string; quote?: string };

const admin = () => getAdminPool();
const savedKey = process.env.LLM_API_KEY;
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const HIRE = "I really want to bring somebody in to develop the AI systems, like in-house.";
const NO_HIRE = "We have dropped the idea of hiring anyone for this.";

function hiring(asked: Asked): Answer[] {
  return asked.fields.map((field) => {
    for (const item of asked.conversations) {
      if (item.text.includes(NO_HIRE)) return { id: field.id, value: false, source: item.id, quote: NO_HIRE };
      if (item.text.includes(HIRE)) return { id: field.id, value: true, source: item.id, quote: HIRE };
    }
    return { id: field.id, value: null };
  });
}

type Ended = { id: string; source: string; quote: string };

function gateway(reply: (asked: Asked) => Answer[] | "fail" | "down" = hiring, during?: () => Promise<unknown>, ended: (asked: Asked) => Ended[] = () => []) {
  const requests: Asked[] = [];
  const doubts: Asked[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
    const asked = JSON.parse(body.messages[1].content) as Asked;
    if (body.messages[0].content.startsWith("Orbit holds answers")) {
      doubts.push(asked);
      return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify({ ended: ended(asked) }) }, finish_reason: "stop" }] });
    }
    requests.push(asked);
    await during?.();
    const answers = reply(asked);
    if (answers === "down") return new Response("down", { status: 401 });
    if (answers === "fail") return new Response("down", { status: 400 });
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify({ answers }) }, finish_reason: "stop" }] });
  };
  return { fetchImpl, requests, doubts };
}

describe("quotes and values", () => {
  it("finds a quote whatever its case, spacing and punctuation, and returns the words as they were said", () => {
    assert.equal(findQuote("Ross: That's why  I really\nwant somebody, in-house.", "thats why i really want somebody in house"), "That's why I really want somebody, in-house");
  });

  it("refuses words that were not said, part words and quotes too short to prove anything", () => {
    assert.equal(findQuote("They sound like reasonable figures to me.", "They sound like great figures"), null);
    assert.equal(findQuote("They sound like reasonable figures to me.", "ound like reasonable figures"), null);
    assert.equal(findQuote("Yes, that works.", "Yes"), null);
  });

  it("finds a saved quote again in the text it came from", () => {
    const text = "Ross: Well,\n  I really want\nsomebody in-house. Yes.";
    const range = quoteRange(text, findQuote(text, "I really want somebody in-house")!);
    assert.equal(range && text.slice(range.start, range.end), "I really want\nsomebody in-house");
  });

  it("reads each kind of value strictly", () => {
    const base = { options: ["Us", "Them"], multiple: true };
    assert.equal(readValue({ ...base, kind: "date" }, "2026-12-08")?.date, "2026-12-08");
    assert.equal(readValue({ ...base, kind: "date" }, "2026-02-31"), null);
    assert.equal(readValue({ ...base, kind: "date" }, "Tuesday"), null);
    assert.deepEqual(readValue({ ...base, kind: "pick" }, ["us", "Them"])?.options, ["Us", "Them"]);
    assert.equal(readValue({ ...base, kind: "pick" }, ["Us", "Nobody"]), null);
    assert.equal(readValue({ ...base, multiple: false, kind: "pick" }, ["Us", "Them"]), null);
    assert.equal(readValue({ ...base, kind: "yes_no" }, "maybe"), null);
    assert.equal(readValue({ ...base, kind: "text" }, "unknown"), null);
  });
});

describe("AI fields from conversations", () => {
  let mark: UserActor;
  let sam: UserActor;
  let other: UserActor;
  let outsider: UserActor;
  let counter = 0;

  before(async () => {
    process.env.LLM_API_KEY = "test-llm-key";
    await resetDatabase();
    mark = await createUser("mark@conversations.test", "Mark Ridgeon");
    const person = await createUser("sam@conversations.test", "Sam Member");
    await admin().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, person.userId]);
    sam = { ...person, workspaceId: mark.workspaceId, role: "member", scopes: scopesForRole("member") };
    const created = await createWorkspace(mark, { name: "Second" });
    other = { ...mark, workspaceId: created.id, workspaceName: "Second" };
    outsider = await createUser("outsider@conversations.test", "Oscar Outsider");
  });

  after(async () => {
    if (savedKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = savedKey;
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  beforeEach(async () => {
    await admin().query("delete from crm.ai_fields");
    await admin().query("delete from crm.activities");
    await admin().query("delete from crm.campaign_messages");
    await admin().query("delete from crm.conversation_field_queue");
  });

  const field = (input: Partial<AiFieldInput> = {}, actor = mark) =>
    saveAiField(actor, { label: "Might do in-house", question: "Are they thinking of doing this work themselves?", kind: "yes_no", source: "conversations", object: "opportunity", ...input });

  async function scene(actor = mark) {
    counter += 1;
    const company = (await createCompany(actor, { name: `Scene ${counter}`, domain: `scene${counter}-conversations.test` })).body.company.id;
    const opportunity = (await createOpportunity(actor, { companyId: company, name: `Build ${counter}` })).body.opportunity.id;
    return { company, opportunity };
  }

  async function log(companyId: string, body: string, options: { type?: "call" | "note" | "meeting" | "email"; days?: number; opportunityId?: string; actor?: UserActor; metadata?: Record<string, unknown> } = {}) {
    const result = await createActivity(options.actor ?? mark, {
      type: options.type ?? "call",
      title: "Catch up",
      body,
      occurredAt: daysAgo(options.days ?? 1),
      companyId,
      opportunityId: options.opportunityId,
      metadata: options.metadata,
    });
    return result.body.activity.id;
  }

  async function drain(fake = gateway()) {
    await admin().query("update crm.conversation_field_queue set queued_at = queued_at - interval '3 minutes' where backlog");
    const totals = await drainConversationFields({ deadline: Date.now() + 90_000, fetchImpl: fake.fetchImpl });
    return { ...totals, requests: fake.requests };
  }

  async function answer(fieldId: string, opportunityId: string) {
    const result = await admin().query("select *, value_date::text as day from crm.ai_field_opportunity_answers where field_id = $1 and opportunity_id = $2", [fieldId, opportunityId]);
    return result.rows[0];
  }

  async function events(recordId: string) {
    const result = await admin().query<{ event_type: string; changes: { before: Record<string, unknown>; after: Record<string, unknown> } }>(
      "select event_type, changes from crm.audit_events where entity_id = $1 and event_type like '%.ai_field_changed' order by created_at",
      [recordId],
    );
    return result.rows;
  }

  it("answers from a call with the quote and the call it came from, and records the change once", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    const call = await log(company, `Ross: ${HIRE}`);
    const first = await drain();
    assert.equal(first.asked, 1);
    assert.deepEqual(first.requests[0].us, ["Mark Ridgeon", "Sam Member"]);
    const row = await answer(inHouse.id, opportunity);
    assert.equal(row.value_bool, true);
    assert.equal(row.reason, HIRE.slice(0, -1));
    assert.equal(row.source_activity_id, call);
    assert.equal((await events(opportunity)).length, 1);
    assert.equal((await drain()).asked, 0);
    await admin().query("insert into crm.conversation_field_queue (company_id) values ($1)", [company]);
    const again = await drain();
    assert.equal(again.companies, 1);
    assert.equal(again.asked, 0);
    assert.equal((await events(opportunity)).length, 1);
    assert.ok(!(await listRecentChanges(mark)).some((change) => change.type.endsWith(".ai_field_changed")));
  });

  it("shows Unknown when the quote is not in the conversation it names", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, "We talked about the weather for a while.");
    await drain(gateway((asked) => asked.fields.map((item) => ({ id: item.id, value: true, source: asked.conversations[0].id, quote: "We are hiring an AI person next month" }))));
    assert.equal((await answer(inHouse.id, opportunity)).state, "unknown");
    assert.equal((await events(opportunity)).length, 0);
  });

  it("lets the newest conversation win, and leaves the answer alone when a newer one is silent or an older one arrives late", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE, { days: 5 });
    await drain();
    await log(company, "A short chat about invoices and nothing else.", { days: 4 });
    await drain(gateway((asked) => asked.fields.map((item) => ({ id: item.id, value: null }))));
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    await log(company, NO_HIRE, { days: 2 });
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
    const late = "Back then we wanted to hire for it.";
    await log(company, late, { days: 9 });
    await drain(gateway((asked) => asked.fields.map((item) => ({ id: item.id, value: true, source: asked.conversations.find((entry) => entry.text === late)!.id, quote: late }))));
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
    assert.equal((await events(opportunity)).length, 2);
  });

  it("never reads email, calendar invitations, archived activity or another workspace", async () => {
    const { company } = await scene();
    await field();
    await log(company, "SECRET private email text", { type: "email" });
    await log(company, "SECRET invitation text", { type: "meeting", metadata: { source: "orbit" } });
    const gone = await log(company, "SECRET archived text", { type: "note" });
    await archiveActivity(mark, gone, { operation: "test" });
    const elsewhere = await scene(other);
    await log(elsewhere.company, "SECRET other workspace text", { actor: other });
    await log(company, "The one call that counts here.");
    const { requests } = await drain();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].conversations.map((item) => item.text), ["The one call that counts here."]);
    assert.ok(!JSON.stringify(requests).includes("SECRET"));
  });

  it("uses the full transcript when there is one and only the kinds a field reads", async () => {
    const { company, opportunity } = await scene();
    const callsOnly = await field({ reads: ["calls"] });
    const meeting = await log(company, "AI summary of the meeting", { type: "meeting" });
    await admin().query(
      "insert into crm.call_insights (workspace_id, activity_id, company_id, source, transcript, status) values ($1, $2, $3, 'granola', $4, 'ready')",
      [mark.workspaceId, meeting, company, `Ross: ${HIRE}`],
    );
    await log(company, NO_HIRE, { type: "note", days: 0.5 });
    const { requests } = await drain();
    assert.deepEqual(requests[0].conversations.map((item) => item.text), [`Ross: ${HIRE}`]);
    assert.equal((await answer(callsOnly.id, opportunity)).value_bool, true);
  });

  it("reads campaign replies, but not automatic ones", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    const contact = (await createContact(mark, { companyId: company, firstName: "Ross", email: `ross${counter}@conversations.test` })).body.contact.id;
    const campaign = (
      await admin().query<{ id: string }>("insert into crm.campaigns (workspace_id, provider, channel, external_id, name) values ($1, 'smartlead', 'email', $2, 'Test') returning id", [mark.workspaceId, `c${counter}`])
    ).rows[0].id;
    const prospect = (
      await admin().query<{ id: string }>("insert into crm.campaign_prospects (workspace_id, campaign_id, contact_id, email) values ($1, $2, $3, $4) returning id", [mark.workspaceId, campaign, contact, `ross${counter}@conversations.test`])
    ).rows[0].id;
    const message = async (body: string, automatic: boolean) =>
      (
        await admin().query<{ id: string }>(
          "insert into crm.campaign_messages (workspace_id, campaign_id, prospect_id, channel, direction, body, sent_at, automatic) values ($1, $2, $3, 'email', 'inbound', $4, now() - interval '1 hour', $5) returning id",
          [mark.workspaceId, campaign, prospect, body, automatic],
        )
      ).rows[0].id;
    await admin().query("delete from crm.conversation_field_queue");
    await message("I am out of the office.", true);
    assert.equal((await drain()).companies, 0);
    const reply = await message(`${HIRE}\n\nOn Mon, 30 Nov 2026 at 09:00, Mark Ridgeon <mark@conversations.test> wrote:\n> Our own words`, false);
    const { requests } = await drain();
    assert.deepEqual(requests[0].conversations.map((item) => [item.kind, item.from, item.text]), [["campaigns", "Ross", HIRE]]);
    assert.equal((await answer(inHouse.id, opportunity)).source_message_id, reply);
  });

  it("counts a linked call for its own opportunity and an unlinked one for every open opportunity", async () => {
    const { company, opportunity } = await scene();
    const second = (await createOpportunity(mark, { companyId: company, name: "Website" })).body.opportunity.id;
    const inHouse = await field();
    await log(company, HIRE, { opportunityId: second });
    await drain();
    assert.equal(await answer(inHouse.id, opportunity), undefined);
    assert.equal((await answer(inHouse.id, second)).value_bool, true);
    await log(company, NO_HIRE, { days: 0.5 });
    const { requests } = await drain();
    assert.deepEqual(requests.map((item) => item.about.opportunity).sort(), [`Build ${counter}`, "Website"].sort());
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
    assert.equal((await answer(inHouse.id, second)).value_bool, false);
  });

  it("keeps the latest won opportunity up to date when none is open, and leaves it as it was once another opens or it is lost", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await updateOpportunity(mark, opportunity, { status: "won" });
    await log(company, HIRE, { days: 3 });
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    const next = (await createOpportunity(mark, { companyId: company, name: "Phase two" })).body.opportunity.id;
    await log(company, NO_HIRE, { days: 1 });
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    assert.equal((await answer(inHouse.id, next)).value_bool, false);
    await updateOpportunity(mark, next, { status: "lost" });
    await updateOpportunity(mark, opportunity, { status: "lost" });
    await log(company, HIRE, { days: 0.2 });
    assert.equal((await drain()).asked, 0);
    assert.equal((await answer(inHouse.id, next)).value_bool, false);
  });

  it("clears an answer when its call is archived or the words are edited out", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    const call = await log(company, HIRE);
    await drain();
    await updateActivity(mark, call, { body: "Nothing about people now." }, { operation: "test" });
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).state, "unknown");
    await updateActivity(mark, call, { body: HIRE }, { operation: "test" });
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    await archiveActivity(mark, call, { operation: "test" });
    const { asked } = await drain();
    assert.equal(asked, 0);
    assert.equal((await answer(inHouse.id, opportunity)).state, "unknown");
  });

  it("never overwrites an answer set by hand, even one set while the AI was reading", async () => {
    const { company } = await scene();
    const onCompany = await field({ object: "company" });
    await log(company, HIRE);
    await drain(gateway(hiring, () => setManualAnswer(mark, onCompany.id, company, "no")));
    const row = async () => (await admin().query("select value_bool, manual from crm.ai_field_answers where field_id = $1 and company_id = $2", [onCompany.id, company])).rows[0];
    assert.deepEqual(await row(), { value_bool: false, manual: true });
    await log(company, HIRE, { days: 0.5 });
    assert.equal((await drain()).asked, 0);
    assert.deepEqual(await row(), { value_bool: false, manual: true });
  });

  it("drops a reading when the question changed while the AI was reading, then answers the new one", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE);
    let edited = false;
    const fake = gateway(hiring, async () => {
      if (edited) return;
      edited = true;
      await field({ id: inHouse.id, question: "Will they hire somebody for this instead?" });
    });
    await drain(fake);
    await drain(fake);
    assert.deepEqual(fake.requests.map((item) => item.fields[0].question), ["Are they thinking of doing this work themselves?", "Will they hire somebody for this instead?"]);
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    assert.equal((await events(opportunity)).length, 1);
  });

  it("picks up a call that lands while the company is being read", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE, { days: 2 });
    let landed = false;
    let claimable = -1;
    await drain(
      gateway(hiring, async () => {
        if (landed) return;
        landed = true;
        await log(company, NO_HIRE, { days: 1 });
        claimable = (await admin().query("select * from private.claim_conversation_fields()")).rows.length;
      }),
    );
    assert.equal(claimable, 0);
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
  });

  it("waits longer after each failure, keeps the company through a long outage, and gives up after 20 tries", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE);
    const waits: number[] = [];
    const failOnce = async () => {
      assert.equal((await drain(gateway(() => "down"))).retried, 1);
      assert.equal((await drain()).companies, 0);
      const row = (await admin().query<{ wait: number }>("select round(extract(epoch from max(next_attempt_at) - now()) / 60)::int as wait from crm.conversation_field_queue")).rows[0];
      await admin().query("update crm.conversation_field_queue set next_attempt_at = now()");
      return row.wait;
    };
    for (let attempt = 0; attempt < 7; attempt += 1) waits.push(await failOnce());
    assert.deepEqual(waits, [1, 5, 15, 60, 360, 360, 360]);
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    await log(company, NO_HIRE, { days: 0.5 });
    await admin().query("update crm.conversation_field_queue set attempts = 19");
    await failOnce();
    assert.equal((await drain()).companies, 0);
    assert.equal((await admin().query("select 1 from crm.conversation_field_queue")).rows.length, 0);
  });

  it("goes on to other companies when one fails, and ends the pass after three failures in a row", async () => {
    const scenes = [await scene(), await scene(), await scene(), await scene()];
    const inHouse = await field();
    for (const item of scenes) await log(item.company, HIRE);
    const slow = `Scene ${counter - 3}`;
    const one = await drain(gateway((asked) => (asked.about.company === slow ? "fail" : hiring(asked))));
    assert.deepEqual([one.retried, one.companies], [1, 3]);
    assert.equal((await answer(inHouse.id, scenes[3].opportunity)).value_bool, true);
    await checkFieldAgain(mark, inHouse.id);
    await admin().query("update crm.conversation_field_queue set next_attempt_at = now()");
    const all = await drain(gateway(() => "down"));
    assert.equal(all.retried, 3);
    assert.equal(all.requests.length, 3);
  });

  it("reads a new call before the backlog of a field that was just added", async () => {
    const old = await scene();
    const fresh = await scene();
    await log(old.company, HIRE);
    await field();
    await log(fresh.company, HIRE);
    const { requests } = await drain();
    assert.deepEqual(requests.map((item) => item.about.company), [`Scene ${counter}`, `Scene ${counter - 1}`]);
  });

  it("takes an answer off the other opportunities when its call is linked to one", async () => {
    const { company, opportunity } = await scene();
    const website = (await createOpportunity(mark, { companyId: company, name: "Website" })).body.opportunity.id;
    const inHouse = await field();
    const call = await log(company, HIRE);
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    await admin().query("update crm.activities set opportunity_id = $2 where id = $1", [call, website]);
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).state, "unknown");
    assert.equal((await answer(inHouse.id, website)).value_bool, true);
  });

  it("corrects a wrong answer on Check all again, and keeps one on a won opportunity that nothing counts for any more", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await updateOpportunity(mark, opportunity, { status: "won" });
    await log(company, HIRE);
    await drain();
    const open = (await createOpportunity(mark, { companyId: company, name: "Phase two" })).body.opportunity.id;
    await drain();
    await checkFieldAgain(mark, inHouse.id);
    await drain(gateway((asked) => asked.fields.map((item) => ({ id: item.id, value: null }))));
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    assert.equal((await answer(inHouse.id, open)).state, "unknown");
  });

  it("reads the conversations again when a hand-set answer is cleared", async () => {
    const { company } = await scene();
    const onCompany = await field({ object: "company" });
    await log(company, HIRE);
    await drain();
    await setManualAnswer(mark, onCompany.id, company, "no");
    await revertToWebAnswer(mark, onCompany.id, company);
    assert.equal((await drain()).asked, 1);
    const row = (await admin().query("select value_bool, manual from crm.ai_field_answers where field_id = $1 and company_id = $2", [onCompany.id, company])).rows[0];
    assert.deepEqual(row, { value_bool: true, manual: false });
  });

  it("reads the calls already there when a field is added, resumed or checked again, and nothing while paused", async () => {
    const { company, opportunity } = await scene();
    await log(company, HIRE);
    await admin().query("delete from crm.conversation_field_queue");
    const inHouse = await field();
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    await checkFieldAgain(mark, inHouse.id);
    assert.ok((await drain()).asked >= 1);
    await setAiFieldPaused(mark, inHouse.id, true);
    await log(company, NO_HIRE, { days: 0.5 });
    assert.equal((await drain()).companies, 0);
    await setAiFieldPaused(mark, inHouse.id, false);
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
  });

  it("stores a date", async () => {
    const { company, opportunity } = await scene();
    const next = await field({ label: "Next date", question: "What is the next date either side agreed to?", kind: "date" });
    const words = "I would imagine by Tuesday.";
    await log(company, words);
    await drain(gateway((asked) => asked.fields.map((item) => ({ id: item.id, value: "2026-12-08", source: asked.conversations[0].id, quote: words }))));
    assert.equal((await answer(next.id, opportunity)).day, "2026-12-08");
    assert.match(String(Object.values((await events(opportunity))[0].changes.after)[0]), /^2026-12-08$/);
  });

  it("keeps web fields and conversation fields apart", async () => {
    await assert.rejects(saveAiField(mark, { label: "When", question: "When were they founded, exactly?", kind: "date" }), /answer type/);
    await assert.rejects(field({ reads: [] }), /what to read/);
    const inHouse = await field();
    await assert.rejects(field({ id: inHouse.id, source: "web" }), /somewhere else/);
    await assert.rejects(field({ id: inHouse.id, object: "company" }), /somewhere else/);
    const onCompany = await field({ label: "Job system", object: "company" });
    assert.deepEqual((await listAiFields(mark)).map((item) => item.id), [onCompany.id]);
    const sent: string[] = [];
    await runAiFields(mark, {
      deadline: Date.now() + 30_000,
      env: { PARALLEL_API_KEY: "par_test" },
      fetchImpl: async (input) => {
        sent.push(String(input));
        return new Response("no", { status: 500 });
      },
    });
    assert.deepEqual(sent, []);
  });

  it("clears opportunity answers when the company moves workspace, and follows a merge", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE);
    await drain();
    const { company: keep } = await scene();
    await mergeCompanies(mark, keep, company, { operation: "test" } as never);
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    await moveRecordsToWorkspace(mark, { workspaceId: other.workspaceId, companyIds: [keep] } as never, { operation: "test" });
    assert.equal(await answer(inHouse.id, opportunity), undefined);
    assert.equal((await drain()).asked, 0);
  });

  it("shows answers to the workspace only, and only admins can write them or queue a check", async () => {
    const { company, opportunity } = await scene();
    await field();
    await log(company, HIRE);
    await drain();
    const read = "select opportunity_id from crm.ai_field_opportunity_answers where opportunity_id = $1";
    assert.equal((await queryAsUser(sam.userId, read, [opportunity])).length, 1);
    assert.equal((await queryAsUser(outsider.userId, read, [opportunity])).length, 0);
    assert.equal((await queryAsUser(sam.userId, "update crm.ai_field_opportunity_answers set state = 'unknown' where opportunity_id = $1 returning 1 as done", [opportunity])).length, 0);
    await assert.rejects(queryAsUser(sam.userId, "insert into crm.conversation_field_queue (company_id) values ($1)", [company]), /row-level security/);
    await assert.rejects(queryAsUser(outsider.userId, "insert into crm.conversation_field_queue (company_id) values ($1)", [company]), /row-level security/);
    await assert.rejects(queryAsUser(mark.userId, "select * from crm.conversation_field_queue"), /permission denied/);
  });

  it("stops without asking when there is no time left", async () => {
    const { company } = await scene();
    await field();
    await log(company, HIRE);
    const fake = gateway();
    const report = await checkConversations(mark, company, { deadline: Date.now() + 1_000, fetchImpl: fake.fetchImpl });
    assert.equal(report.outOfTime, true);
    assert.equal(fake.requests.length, 0);
  });

  const pass = (asked: Asked) => asked.fields.map((item): Answer => ({ id: item.id, value: null }));

  it("shows an opportunity's answers with the conversation each came from, only to its workspace", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    const job = await field({ label: "Job system", object: "company", question: "What job system do they use today?" });
    const call = await log(company, HIRE);
    assert.equal((await getOpportunityAnswers(mark, opportunity)).answers[0].state, "outside");
    await drain();
    const { fields, answers } = await getOpportunityAnswers(sam, opportunity);
    assert.deepEqual(fields.map((item) => item.id), [inHouse.id]);
    assert.equal(answers[0].value, true);
    assert.equal(answers[0].reason, HIRE.slice(0, -1));
    assert.equal(answers[0].conversation?.activityId, call);
    assert.equal(answers[0].conversation?.label, "Call");
    assert.deepEqual((await getCompanyAnswers(sam, company)).fields.map((item) => item.id), [job.id]);
    assert.deepEqual((await getOpportunityAnswers(outsider, opportunity)).answers, []);
    await assert.rejects(getAnswer(outsider, inHouse.id, opportunity), { status: 404 });
  });

  it("keeps a hand-set answer on an opportunity until it is cleared, then reads again", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE, { days: 3 });
    await drain();
    await assert.rejects(setManualAnswer(sam, inHouse.id, opportunity, "no"), { status: 403 });
    const set = await setManualAnswer(mark, inHouse.id, opportunity, "no");
    assert.equal(set.answer.value, false);
    assert.equal(set.answer.manual, true);
    assert.equal(set.answer.conversation, null);
    await log(company, HIRE, { days: 1 });
    await drain();
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
    assert.equal((await revertToWebAnswer(mark, inHouse.id, opportunity)).answer.state, "checking");
    const fake = gateway();
    assert.deepEqual(await checkRecordConversations(mark, "opportunity", opportunity, { fieldIds: [inHouse.id], fetchImpl: fake.fetchImpl }), { ok: true, message: "Checked." });
    assert.equal((await getAnswer(mark, inHouse.id, opportunity)).answer.value, true);
    assert.deepEqual((await events(opportunity)).map((event) => Object.values(event.changes.after)[0]), ["Yes", "No", null, "Yes"]);
    assert.equal((await drain()).asked, 0);
  });

  it("takes a date by hand and filters and sorts companies by it", async () => {
    const first = await scene();
    const second = await scene();
    const next = await field({ label: "Next date", question: "When is the next agreed date with them?", kind: "date", object: "company" });
    await assert.rejects(setManualAnswer(mark, next.id, first.company, "next week"), { message: "Choose a date." });
    assert.equal((await setManualAnswer(mark, next.id, first.company, "2026-12-08")).answer.value, "2026-12-08");
    await setManualAnswer(mark, next.id, second.company, "2027-01-04");
    const filter = parseAiFilter(next.id, "dates:2026-12-01..2026-12-31");
    assert.ok(filter);
    assert.equal(aiFilterValue(filter), "dates:2026-12-01..2026-12-31");
    assert.equal(parseAiFilter(next.id, "dates:2026-02-31..") , null);
    assert.deepEqual((await listCompanies(mark, { ai: [filter] })).data.map((item) => item.id), [first.company]);
    const sorted = await listCompanies(mark, { aiSort: next.id, order: "desc", limit: 2 });
    assert.deepEqual(sorted.data.map((item) => item.id), [second.company, first.company]);
  });

  it("checks one record again without reading the company's other records", async () => {
    const { company, opportunity } = await scene();
    const other = (await createOpportunity(mark, { companyId: company, name: "Second piece of work" })).body.opportunity.id;
    const inHouse = await field();
    await log(company, HIRE);
    await drain(gateway(pass));
    assert.equal((await answer(inHouse.id, opportunity)).state, "unknown");
    const fake = gateway();
    await assert.rejects(checkRecordConversations(sam, "opportunity", opportunity, { fetchImpl: fake.fetchImpl }), { status: 403 });
    await assert.rejects(checkRecordConversations(outsider, "opportunity", opportunity, { fetchImpl: fake.fetchImpl }), { status: 404 });
    await checkRecordConversations(mark, "opportunity", opportunity, { fetchImpl: fake.fetchImpl });
    assert.equal(fake.requests.length, 1);
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    assert.equal((await answer(inHouse.id, other)).state, "unknown");
    assert.equal((await drain()).asked, 0);
  });

  it("says so when there is nothing to read, and leaves a lost opportunity as it was", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    assert.deepEqual(await checkRecordConversations(mark, "opportunity", opportunity), { ok: true, message: "No conversations to read" });
    await log(company, HIRE);
    await drain();
    await setManualAnswer(mark, inHouse.id, opportunity, "no");
    await updateOpportunity(mark, opportunity, { status: "lost" });
    await assert.rejects(checkRecordConversations(mark, "opportunity", opportunity), { message: "Reopen the opportunity to check it again." });
    await assert.rejects(revertToWebAnswer(mark, inHouse.id, opportunity), { message: "Reopen the opportunity to check it again." });
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, false);
  });

  it("keeps the old answer and tries again later when checking a record fails", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await log(company, HIRE);
    await drain();
    const result = await checkRecordConversations(mark, "opportunity", opportunity, { fetchImpl: gateway(() => "down").fetchImpl });
    assert.ok("error" in result);
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    assert.equal((await drain()).asked, 1);
  });

  it("shows an AI failure on the field and clears it once the AI answers", async () => {
    const { company } = await scene();
    await field();
    await log(company, HIRE);
    await drain(gateway(() => "fail"));
    assert.equal((await listAiFields(mark, "opportunity"))[0].lastError, null);
    await admin().query("update crm.conversation_field_queue set next_attempt_at = now(), attempts = 2");
    await drain(gateway(() => "fail"));
    assert.match((await listAiFields(mark, "opportunity"))[0].lastError ?? "", /^Couldn't read Scene \d+'s conversations\./);
    await admin().query("update crm.conversation_field_queue set next_attempt_at = now(), attempts = 0");
    await drain(gateway(() => "down"));
    assert.doesNotMatch((await listAiFields(mark, "opportunity"))[0].lastError ?? "Couldn't read", /Couldn't read/);
    await admin().query("update crm.conversation_field_queue set next_attempt_at = now()");
    await drain();
    const cleared = (await listAiFields(mark, "opportunity"))[0];
    assert.equal(cleared.lastError, null);
    assert.ok(cleared.lastRunAt);
  });

  it("clears the failure when checking one record works, and says what worked when only the web check fails", async () => {
    const { company, opportunity } = await scene();
    await field();
    await log(company, HIRE);
    await drain(gateway(() => "down"));
    assert.ok((await listAiFields(mark, "opportunity"))[0].lastError);
    await checkRecordConversations(mark, "opportunity", opportunity, { fetchImpl: gateway().fetchImpl });
    assert.equal((await listAiFields(mark, "opportunity"))[0].lastError, null);
    assert.deepEqual(checkedMessage([{ error: "Monthly limit of $100 reached." }, { ok: true, message: "Checked." }]), { ok: true, message: "Checked. Monthly limit of $100 reached." });
    assert.deepEqual(checkedMessage([{ error: "Web check failed. Try again." }]), { error: "Web check failed. Try again." });
  });

  it("counts answers and the companies still to read for Settings", async () => {
    const { company } = await scene();
    const silent = await scene();
    await log(company, HIRE);
    await log(silent.company, "A short chat about invoices and nothing else.");
    const inHouse = await field();
    assert.equal(await conversationsWaiting(mark), 2);
    assert.equal(await conversationsWaiting(outsider), 0);
    await drain();
    assert.equal(await conversationsWaiting(mark), 0);
    const [stats] = await aiFieldStats(mark, await listAiFields(mark, "opportunity"));
    assert.equal(stats.fieldId, inHouse.id);
    assert.equal(stats.total, 2);
    assert.equal(stats.answered, 1);
    assert.deepEqual(await aiFieldEditImpact(mark, inHouse.id), { web: 2, manual: 0 });
  });

  it("filters and sorts opportunities by their answers, only within the workspace", async () => {
    const first = await scene();
    const second = await scene();
    const third = await scene();
    const inHouse = await field();
    const next = await field({ label: "Next date", question: "What is the next date either side agreed to?", kind: "date" });
    const pain = await field({ label: "Main pain", question: "What is the main problem they want solved?", kind: "pick", options: ["Admin", "Slow quoting"], multiple: true });
    await setManualAnswer(mark, inHouse.id, first.opportunity, "yes");
    await setManualAnswer(mark, inHouse.id, second.opportunity, "no");
    await setManualAnswer(mark, next.id, first.opportunity, "2027-01-04");
    await setManualAnswer(mark, next.id, second.opportunity, "2026-12-08");
    await setManualAnswer(mark, pain.id, first.opportunity, ["Admin", "Slow quoting"]);
    const find = async (text: string, actor = mark) => (await listOpportunities(actor, { ...opportunityQueryFromSearchParams(new URLSearchParams(text)), limit: 100 })).data.map((item) => item.id);
    assert.deepEqual(await find(`ai.${inHouse.id}=is:yes`), [first.opportunity]);
    assert.deepEqual(await find(`ai.${pain.id}=any:Slow quoting&ai.${inHouse.id}=is:yes`), [first.opportunity]);
    assert.deepEqual(await find(`ai.${pain.id}=any:Slow quoting&ai.${inHouse.id}=is:no`), []);
    assert.deepEqual(await find(`ai.${next.id}=dates:..2026-12-31`), [second.opportunity]);
    const unknown = await find(`ai.${inHouse.id}=is:unknown`);
    assert.ok(unknown.includes(third.opportunity) && !unknown.includes(first.opportunity));
    assert.deepEqual((await find(`sort=ai.${next.id}&order=asc`)).slice(0, 2), [second.opportunity, first.opportunity]);
    assert.deepEqual((await find(`sort=ai.${next.id}&order=desc`)).slice(0, 2), [first.opportunity, second.opportunity]);
    assert.ok(!(await find(`ai.${inHouse.id}=is:yes`, outsider)).includes(first.opportunity));
    const cells = await opportunityCells(sam, [first.opportunity, third.opportunity]);
    assert.equal(cells[first.opportunity][inHouse.id].value, true);
    assert.equal(cells[third.opportunity][inHouse.id].state, "outside");
    assert.deepEqual(await opportunityCells(outsider, [first.opportunity]), {});
    const all = (await listCompanies(mark, { limit: 1 })).total;
    assert.equal((await listCompanies(mark, { ...companyQueryFromSearchParams(new URLSearchParams(`ai.${inHouse.id}=is:yes`)), limit: 1 })).total, all);
  });

  it("sorts opportunities by their own columns, with empty ones last", async () => {
    const { company } = await scene();
    const make = async (name: string, extra: Record<string, unknown>) => (await createOpportunity(mark, { companyId: company, name, ...extra })).body.opportunity.id;
    const small = await make("Beta", { value: 100, expectedCloseDate: "2027-03-01" });
    const large = await make("alpha", { value: 900 });
    const sorted = async (text: string) =>
      (await listOpportunities(mark, { ...opportunityQueryFromSearchParams(new URLSearchParams(text)), companyId: company })).data.map((item) => item.id).filter((id) => id === small || id === large);
    assert.deepEqual(await sorted("sort=name"), [large, small]);
    assert.deepEqual(await sorted("sort=name&order=desc"), [small, large]);
    assert.deepEqual(await sorted("sort=value"), [large, small]);
    assert.deepEqual(await sorted("sort=close&order=desc"), [small, large]);
    assert.equal(opportunityQueryFromSearchParams(new URLSearchParams("sort=created_at;drop")).sort, undefined);
  });

  const blocker = () => field({ label: "Blocker", question: "What is stopping them from going ahead now?", kind: "text" });
  const BUDGET = "We still need finance to sign off the budget";
  const SORTED = "Finance has signed it off so nothing is in the way now";

  it("clears an answer a later conversation shows is over, but not one that is only left out", async () => {
    const { company, opportunity } = await scene();
    const item = await blocker();
    await log(company, BUDGET, { days: 5 });
    const budget = (asked: Asked) => asked.fields.map((one): Answer => ({ id: one.id, value: "Budget sign-off", source: "c1", quote: BUDGET }));
    const silent = (asked: Asked) => asked.fields.map((one): Answer => ({ id: one.id, value: null }));
    await drain(gateway(budget));
    await log(company, "A short chat about invoices and nothing else.", { days: 3 });
    const unproven = gateway(silent, undefined, () => [{ id: "f1", source: "c1", quote: "nothing like this was said" }]);
    await drain(unproven);
    assert.equal(unproven.doubts.length, 1);
    assert.equal(unproven.doubts[0].conversations.length, 1);
    assert.equal((await answer(item.id, opportunity)).value_text, "Budget sign-off");
    await log(company, SORTED, { days: 1 });
    await drain(gateway(silent, undefined, () => [{ id: "f1", source: "c1", quote: SORTED }]));
    const cleared = await answer(item.id, opportunity);
    assert.deepEqual([cleared.state, cleared.value_text, cleared.reason], ["unknown", null, null]);
    assert.deepEqual((await events(opportunity)).map((event) => Object.values(event.changes.after)[0]), ["Budget sign-off", null]);
  });

  it("doesn't let the same conversation reword its answer, until the conversation itself changes", async () => {
    const { company, opportunity } = await scene();
    const item = await blocker();
    const call = await log(company, BUDGET, { days: 5 });
    const says = (value: string) =>
      gateway((asked) => asked.fields.map((one) => ({ id: one.id, value, source: asked.conversations.find((conversation) => conversation.text.includes(BUDGET))?.id, quote: BUDGET })));
    await drain(says("Budget sign-off"));
    await log(company, "A short chat about invoices and nothing else.", { days: 3 });
    assert.equal((await drain(says("Waiting for finance"))).asked, 1);
    assert.equal((await answer(item.id, opportunity)).value_text, "Budget sign-off");
    assert.equal((await events(opportunity)).length, 1);
    await updateActivity(mark, call, { body: `${BUDGET}, which is the only thing left` }, { operation: "test" });
    await drain(says("Only finance is left"));
    assert.equal((await answer(item.id, opportunity)).value_text, "Only finance is left");
  });

  it("waits for fields added in a row and reads them together, without holding up a new call", async () => {
    const { company } = await scene();
    await log(company, HIRE);
    await field();
    await blocker();
    const early = gateway();
    await drainConversationFields({ deadline: Date.now() + 90_000, fetchImpl: early.fetchImpl });
    assert.equal(early.requests.length, 0);
    const later = await drain();
    assert.equal(later.asked, 1);
    assert.equal(later.requests[0].fields.length, 2);
    await field({ label: "Third", question: "Is there a third thing to know about them?" });
    await log(company, "A brand new call that has just been logged.");
    const fresh = gateway();
    await drainConversationFields({ deadline: Date.now() + 90_000, fetchImpl: fresh.fetchImpl });
    assert.equal(fresh.requests.length, 1);
  });

  it("keeps answers that still fit when an option is added or removed", async () => {
    const { company, opportunity } = await scene();
    const other = await scene();
    const input = { label: "Job system", question: "Which job system do they use today?", kind: "pick", options: ["JobLogic", "Jobber"] };
    const system = await field(input);
    await log(company, "We run everything on JobLogic at the moment.");
    await log(other.company, "We run everything on Jobber at the moment.");
    const uses = (asked: Asked) => asked.fields.map((one): Answer => ({ id: one.id, value: [asked.conversations[0].text.includes("JobLogic") ? "JobLogic" : "Jobber"], source: "c1", quote: asked.conversations[0].text }));
    await drain(gateway(uses));
    await field({ ...input, id: system.id, options: ["JobLogic", "Tradify"] });
    assert.deepEqual((await answer(system.id, opportunity)).value_options, ["JobLogic"]);
    assert.equal(await answer(system.id, other.opportunity), undefined);
    assert.equal((await drain(gateway(uses))).asked, 2);
    assert.equal((await events(opportunity)).length, 1);
    assert.equal((await answer(system.id, other.opportunity)).state, "unknown");
  });

  it("reads a campaign reply once the person is linked, and an earlier note once its contact has a company", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    const person = (await createContact(mark, { firstName: "Nadia", lastName: "New", email: `nadia${counter}@conversations.test` })).body.contact.id;
    const campaign = (await admin().query("insert into crm.campaigns (workspace_id, provider, external_id, name, channel) values ($1, 'smartlead', $2, 'Cold', 'email') returning id", [mark.workspaceId, `late-${counter}`])).rows[0].id;
    const prospect = (await admin().query("insert into crm.campaign_prospects (workspace_id, campaign_id, email) values ($1, $2, $3) returning id", [mark.workspaceId, campaign, `nadia${counter}@conversations.test`])).rows[0].id;
    await admin().query("insert into crm.campaign_messages (workspace_id, campaign_id, prospect_id, channel, direction, body, sent_at) values ($1, $2, $3, 'email', 'inbound', $4, now() - interval '1 day')", [mark.workspaceId, campaign, prospect, HIRE]);
    assert.equal((await drain()).asked, 0);
    await admin().query("update crm.campaign_prospects set contact_id = $2, company_id = $3 where id = $1", [prospect, person, company]);
    assert.equal((await drain()).asked, 1);
    assert.equal((await answer(inHouse.id, opportunity)).value_bool, true);
    const second = await scene();
    const loose = (await createContact(mark, { firstName: "Lee", lastName: "Loose", email: `lee${counter}@conversations.test` })).body.contact.id;
    await createActivity(mark, { type: "note", title: "Chat", body: HIRE, contactId: loose, occurredAt: daysAgo(1) });
    await drain();
    await updateContact(mark, loose, { companyId: second.company });
    await drain();
    assert.equal((await answer(inHouse.id, second.opportunity)).value_bool, true);
  });

  it("updates a list when a newer call adds or ends part of it, even when the quote is in the older call", async () => {
    const { company, opportunity } = await scene();
    const stuck = await field({ label: "Stuck on", question: "What is the deal stuck on right now?", kind: "pick", multiple: true, options: ["Budget", "Legal"] });
    const older = "We are stuck on budget approval for now";
    await log(company, older, { days: 5 });
    const says = (value: string[]) => gateway((asked) => asked.fields.map((one) => ({ id: one.id, value, source: asked.conversations.find((item) => item.text === older)?.id, quote: older })));
    await drain(says(["Budget"]));
    await log(company, "Legal want to look at it too.", { days: 3 });
    await drain(says(["Budget", "Legal"]));
    assert.deepEqual((await answer(stuck.id, opportunity)).value_options, ["Budget", "Legal"]);
    await log(company, "Legal are done, only the budget is left.", { days: 1 });
    await drain(says(["Budget"]));
    assert.deepEqual((await answer(stuck.id, opportunity)).value_options, ["Budget"]);
  });

  it("keeps an opportunity's call with it when it moves company, without answering for the new company", async () => {
    const from = await scene();
    const to = await scene();
    const inHouse = await field();
    const onCompany = await field({ label: "Company in-house", object: "company" });
    await log(from.company, HIRE, { opportunityId: from.opportunity });
    await drain();
    await admin().query("update crm.opportunities set company_id = $2 where id = $1", [from.opportunity, to.company]);
    await drain();
    assert.equal((await answer(inHouse.id, from.opportunity)).value_bool, true);
    const companies = await admin().query<{ company_id: string }>("select company_id from crm.ai_field_answers where field_id = $1 and state = 'answered'", [onCompany.id]);
    assert.deepEqual(companies.rows.map((row) => row.company_id), [from.company]);
  });
});
