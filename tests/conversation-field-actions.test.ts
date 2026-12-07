import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { checkConversations } from "@/lib/ai-fields/conversations";
import { setManualAnswer } from "@/lib/ai-fields/answers";
import { saveAiField, type AiFieldInput } from "@/lib/ai-fields/fields";
import { withOpportunityAnswers } from "@/lib/ai-fields/opportunities";
import { runTool } from "@/lib/assistant/tools";
import { createActivity } from "@/lib/crm/activities";
import { createCompany } from "@/lib/crm/companies";
import { createOpportunity, getOpportunity, listPipeline, updateOpportunity } from "@/lib/crm/opportunities";
import { exportOpportunitiesCsv } from "@/lib/crm/spreadsheet";
import type { UserActor } from "@/lib/crm/types";
import { WEBHOOK_EVENTS } from "@/lib/crm/webhooks";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { definitionFromInput } from "@/lib/workflows/definition";
import { runWorkflowTick } from "@/lib/workflows/engine";
import { createWorkflow, getRunSteps, listRuns, saveWorkflow, setWorkflowStatus, startRun } from "@/lib/workflows/store";
import { variableOptions } from "@/lib/workflows/variables";
import { createCrmMcpServer } from "@/server/mcp/server";
import { createUser, resetDatabase } from "./helpers";

const HIRE = "I really want to bring somebody in to develop the AI systems";

describe("acting on AI fields from conversations", () => {
  let mark: UserActor;
  let outsider: UserActor;
  let counter = 0;

  before(async () => {
    process.env.LLM_API_KEY = "test-llm-key";
    await resetDatabase();
    mark = await createUser("mark@actions.test", "Mark Ridgeon");
    outsider = await createUser("outsider@actions.test", "Oscar Outsider");
  });

  after(async () => {
    delete process.env.LLM_API_KEY;
    await getPool().end();
    await getAdminPool().end();
  });

  beforeEach(async () => {
    await getAdminPool().query("delete from crm.workflows");
    await getAdminPool().query("delete from crm.workflow_events");
    await getAdminPool().query("delete from crm.ai_fields");
  });

  const field = (input: Partial<AiFieldInput> = {}) =>
    saveAiField(mark, { label: "Might do in-house", question: "Are they thinking of doing this work themselves?", kind: "yes_no", source: "conversations", object: "opportunity", ...input });

  async function scene() {
    counter += 1;
    const company = (await createCompany(mark, { name: `Actions ${counter}`, domain: `actions${counter}.test` })).body.company.id;
    const opportunity = (await createOpportunity(mark, { companyId: company, name: `Build ${counter}` })).body.opportunity.id;
    return { company, opportunity };
  }

  async function workflow(trigger: Record<string, unknown>, steps: Record<string, unknown>[]) {
    const read = definitionFromInput({ trigger, steps });
    assert.ok("definition" in read, JSON.stringify(read));
    const created = await createWorkflow(mark, { name: "On an answer" });
    await saveWorkflow(mark, created.id, { definition: read.definition });
    await setWorkflowStatus(mark, created.id, "active");
    return created.id;
  }

  async function tasks(company: string) {
    await runWorkflowTick({ budgetMs: 30_000 });
    const result = await getAdminPool().query<{ title: string }>("select title from crm.tasks where company_id = $1 order by created_at, title", [company]);
    return result.rows.map((row) => row.title);
  }

  const hears = (value: boolean): typeof fetch => async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
    const asked = JSON.parse(body.messages[1].content) as { fields: { id: string }[]; conversations: { id: string; text: string }[] };
    const said = asked.conversations.find((item) => item.text.includes(HIRE));
    const answers = asked.fields.map((item) => (said ? { id: item.id, value, source: said.id, quote: HIRE } : { id: item.id, value: null }));
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify({ answers }) }, finish_reason: "stop" }] });
  };

  const task = (title: string, extra: Record<string, unknown> = {}) => ({ id: "create_task_1", type: "create_task", config: { title, assignee: "owner", link: "company", ...extra } });

  it("runs once when a call changes the answer to the one asked for, and not for other answers", async () => {
    const { company } = await scene();
    const inHouse = await field();
    await workflow({ type: "field_changed", object: "opportunity", field: `ai:${inHouse.id}`, to: "Yes" }, [task("Cover in-house for {{deal.name}}, now {{change.to}}")]);
    await createActivity(mark, { type: "call", title: "Catch up", body: HIRE, companyId: company });
    await checkConversations(mark, company, { deadline: Date.now() + 90_000, fetchImpl: hears(true) });
    assert.deepEqual(await tasks(company), [`Cover in-house for Build ${counter}, now Yes`]);
    await checkConversations(mark, company, { deadline: Date.now() + 90_000, fetchImpl: hears(true) });
    assert.equal((await tasks(company)).length, 1);
    const other = await scene();
    await setManualAnswer(mark, inHouse.id, other.opportunity, "no");
    assert.deepEqual(await tasks(other.company), []);
  });

  it("matches one option of a list when it is added, not when it was already there", async () => {
    const { company, opportunity } = await scene();
    const pain = await field({ label: "Main pain", question: "What is the main problem they want solved?", kind: "pick", multiple: true, options: ["Admin", "Slow quoting"] });
    await workflow({ type: "field_changed", object: "opportunity", field: `ai:${pain.id}`, to: "Slow quoting" }, [task("Send the quoting demo")]);
    await setManualAnswer(mark, pain.id, opportunity, ["Admin"]);
    assert.equal((await tasks(company)).length, 0);
    await setManualAnswer(mark, pain.id, opportunity, ["Admin", "Slow quoting"]);
    assert.equal((await tasks(company)).length, 1);
    await setManualAnswer(mark, pain.id, opportunity, ["Slow quoting"]);
    await setManualAnswer(mark, pain.id, opportunity, ["Admin"]);
    assert.equal((await tasks(company)).length, 1);
    await setManualAnswer(mark, pain.id, opportunity, ["Slow quoting"]);
    assert.equal((await tasks(company)).length, 2);
  });

  it("matches numbers and dates however they are shown, and ignores only mine", async () => {
    const { company, opportunity } = await scene();
    const seats = await field({ label: "Engineers", question: "How many engineers do they have working?", kind: "number" });
    const next = await field({ label: "Next date", question: "What is the next date either side agreed to?", kind: "date" });
    await workflow({ type: "field_changed", object: "opportunity", field: `ai:${seats.id}`, to: "1200", mine: true }, [task("Large team")]);
    await workflow({ type: "field_changed", object: "opportunity", field: `ai:${next.id}`, to: "2027-02-03" }, [task("Prepare for {{change.to}}")]);
    await setManualAnswer(mark, seats.id, opportunity, 1200);
    await setManualAnswer(mark, next.id, opportunity, "2027-02-03");
    assert.deepEqual((await tasks(company)).sort(), ["Large team", "Prepare for 2027-02-03"]);
  });

  it("lets a stage change depend on the opportunity's answers", async () => {
    const inHouse = await field();
    const pain = await field({ label: "Main pain", question: "What is the main problem they want solved?", kind: "pick", multiple: true, options: ["Admin", "Slow quoting"] });
    const path = (id: string) => `{{deal.ai.${id.replaceAll("-", "")}}}`;
    const { stages } = await listPipeline(mark);
    const proposal = stages.find((stage) => stage.name === "Proposal")!;
    await workflow({ type: "stage_changed", stageId: proposal.id }, [
      { id: "filter_1", type: "filter", config: { match: "all", conditions: [{ left: path(inHouse.id), op: "is", right: "Yes" }, { left: path(pain.id), op: "contains", right: "Slow quoting" }] } },
      task("Cover in-house in the proposal"),
    ]);
    const yes = await scene();
    const no = await scene();
    const unknown = await scene();
    await setManualAnswer(mark, inHouse.id, yes.opportunity, "yes");
    await setManualAnswer(mark, pain.id, yes.opportunity, ["Admin", "Slow quoting"]);
    await setManualAnswer(mark, inHouse.id, no.opportunity, "no");
    for (const item of [yes, no, unknown]) await updateOpportunity(mark, item.opportunity, { stageId: proposal.id });
    assert.deepEqual(await tasks(yes.company), ["Cover in-house in the proposal"]);
    assert.deepEqual(await tasks(no.company), []);
    assert.deepEqual(await tasks(unknown.company), []);
  });

  it("offers the answers in the editor only where there is an opportunity", async () => {
    const options = [{ id: "11111111-1111-4111-8111-111111111111", label: "Blocker", object: "opportunity" as const, kind: "text", options: [], multiple: false }];
    const paths = (trigger: Record<string, unknown>) => {
      const read = definitionFromInput({ trigger, steps: [] });
      assert.ok("definition" in read);
      return variableOptions(read.definition, undefined, options).map((option) => option.path);
    };
    const path = "deal.ai.11111111111141118111111111111111";
    assert.ok(paths({ type: "stage_changed" }).includes(path));
    assert.ok(paths({ type: "field_changed", object: "opportunity", field: "ai:x" }).includes(path));
    assert.ok(!paths({ type: "stage_changed", pipelineId: "22222222-2222-4222-8222-222222222222" }).includes(path));
    assert.ok(!paths({ type: "field_changed", object: "company", field: "health" }).includes(path));
    assert.equal("error" in definitionFromInput({ trigger: { type: "manual", object: "opportunity" }, steps: [] }), true);
  });

  it("tests an opportunity workflow with the company's latest opportunity", async () => {
    const { company } = await scene();
    const inHouse = await field();
    const id = await workflow({ type: "field_changed", object: "opportunity", field: `ai:${inHouse.id}`, to: "Yes" }, [task("Cover in-house for {{deal.name}}")]);
    const run = await startRun(mark, id, { test: true, record: { type: "company", id: company } });
    assert.equal(run.status, "succeeded");
    assert.match(JSON.stringify(await getRunSteps(mark, run.runId)), new RegExp(`Build ${counter}`));
    assert.equal((await listRuns(mark, id)).length, 1);
    const empty = (await createCompany(mark, { name: "Nothing open", domain: "nothing-open.test" })).body.company.id;
    await assert.rejects(startRun(mark, id, { test: true, record: { type: "company", id: empty } }), /no opportunity for this company/);
  });

  it("never reads a note a workflow wrote", async () => {
    const { company, opportunity } = await scene();
    const inHouse = await field();
    await createActivity(mark, { type: "note", title: "From a workflow", body: HIRE, companyId: company, metadata: { source: "workflow" } });
    const report = await checkConversations(mark, company, { deadline: Date.now() + 90_000, fetchImpl: hears(true) });
    assert.equal(report.asked, 0);
    const { data } = await withOpportunityAnswers(mark, [await getOpportunity(mark, opportunity)]);
    assert.deepEqual(data[0].aiFields, {});
    assert.ok(inHouse.id);
  });

  it("gives the assistant, MCP and the export the answers, and filters by them", async () => {
    const first = await scene();
    const second = await scene();
    const inHouse = await field();
    const next = await field({ label: "Next date", question: "What is the next date either side agreed to?", kind: "date" });
    await createActivity(mark, { type: "call", title: "Catch up", body: HIRE, companyId: first.company });
    await checkConversations(mark, first.company, { deadline: Date.now() + 90_000, fetchImpl: hears(true) });
    await setManualAnswer(mark, inHouse.id, second.opportunity, "no");
    await setManualAnswer(mark, next.id, second.opportunity, "2027-02-03");
    type Listed = { total: number; aiFields: { name: string }[]; data: { id: string; aiFields: Record<string, { answer: string; quote: string | null; from: string | null; setByHand: boolean }> }[]; error?: string };
    const yes = (await runTool(mark, "list_opportunities", { ai: [{ field: "might do in-house", is: "yes" }] })) as Listed;
    assert.deepEqual(yes.data.map((item) => item.id), [first.opportunity]);
    assert.equal(yes.total, 1);
    assert.deepEqual(yes.aiFields.map((item) => item.name), ["Might do in-house", "Next date"]);
    const said = yes.data[0].aiFields["Might do in-house"];
    assert.deepEqual([said.answer, said.quote, said.from, said.setByHand], ["Yes", HIRE, "Call", false]);
    const dated = (await runTool(mark, "list_opportunities", { ai: [{ field: "Next date", from: "2027-02-01", to: "2027-02-28" }] })) as Listed;
    assert.deepEqual(dated.data.map((item) => item.id), [second.opportunity]);
    assert.match(((await runTool(mark, "list_opportunities", { ai: [{ field: "Nope", is: "yes" }] })) as Listed).error ?? "", /no AI field called Nope/);
    assert.match(((await runTool(mark, "list_opportunities", { ai: [{ field: "Next date", from: "soon" }] })) as Listed).error ?? "", /YYYY-MM-DD/);
    assert.deepEqual(((await runTool(outsider, "list_opportunities", {})) as Listed).data, []);
    const company = (await runTool(mark, "get_company", { companyId: first.company })) as { opportunities: Listed["data"] };
    assert.equal(company.opportunities[0].aiFields["Might do in-house"].answer, "Yes");

    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await createCrmMcpServer(mark).connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const found = (await client.callTool({ name: "search_opportunities", arguments: { ai: [{ field: "Might do in-house", is: "no" }] } })) as { content: { text: string }[] };
    assert.deepEqual((JSON.parse(found.content[0].text) as Listed).data.map((item) => item.id), [second.opportunity]);
    await client.close();

    const { rows } = await exportOpportunitiesCsv(mark);
    assert.deepEqual(rows[0].slice(-2), ["Might do in-house", "Next date"]);
    assert.deepEqual(rows.find((row) => row[0] === `Build ${counter}`)?.slice(-2), ["No", "2027-02-03"]);
    assert.ok((WEBHOOK_EVENTS as readonly string[]).includes("opportunity.ai_field_changed"));
  });
});
