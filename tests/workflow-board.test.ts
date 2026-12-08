import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createBoard } from "@/lib/crm/boards";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity, listOpportunities, listPipeline, updateOpportunity } from "@/lib/crm/opportunities";
import type { UserActor } from "@/lib/crm/types";
import { createWorkflow, saveWorkflow, setWorkflowStatus, startRun } from "@/lib/workflows/store";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

describe("workflow step: add to or move on a board", () => {
  let owner: UserActor;
  let pipeline: Awaited<ReturnType<typeof listPipeline>>;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mark@board-step.test", "Mark Ridgeon");
    pipeline = await listPipeline(owner);
  });

  useServerlessPool();

  async function run(record: { type: "company" | "contact"; id: string }, config: Record<string, unknown>) {
    const created = await createWorkflow(owner, { name: `Board ${Math.random()}` });
    await saveWorkflow(owner, created.id, {
      definition: {
        version: 2,
        trigger: { type: "manual", object: record.type },
        triggerPosition: { x: 0, y: 0 },
        nodes: [{ id: "board_1", type: "board", config, position: { x: 0, y: 0 } }],
        edges: [{ source: "trigger", handle: "out", target: "board_1" }],
      },
    });
    await setWorkflowStatus(owner, created.id, "active");
    const started = await startRun(owner, created.id, { test: false, record });
    assert.equal(started.status, "succeeded");
  }

  const company = async (name: string) => (await createCompany(owner, { name })).body.company.id;
  const deals = async (companyId: string, pipelineId = pipeline.id) => (await listOpportunities(owner, { companyId, pipelineId })).data;
  const openStages = () => pipeline.stages.filter((stage) => !stage.isWon && !stage.isLost);
  const wonStage = () => pipeline.stages.find((stage) => stage.isWon)!;

  it("adds a named opportunity for the run's contact, and a second run adds no other", async () => {
    const companyId = await company("Surrey Ceramics");
    const contact = (await createContact(owner, { firstName: "Sam", lastName: "Lead", companyId })).body.contact;
    const config = { boardId: pipeline.id, stageId: openStages()[0].id, name: "{{company.name}}, Meta lead" };
    await run({ type: "contact", id: contact.id }, config);
    await run({ type: "contact", id: contact.id }, config);
    const found = await deals(companyId);
    assert.deepEqual(found.map((deal) => [deal.name, deal.stageId, deal.primaryContactId, deal.status]), [["Surrey Ceramics, Meta lead", openStages()[0].id, contact.id, "open"]]);
  });

  it("uses the company's name when the step has no name or its fields are empty", async () => {
    for (const [title, config] of [["No Name Ltd", {}], ["Empty Field Ltd", { name: " {{contact.name}} " }]] as const) {
      const companyId = await company(title);
      await run({ type: "company", id: companyId }, { boardId: pipeline.id, stageId: "", ...config });
      assert.deepEqual((await deals(companyId)).map((deal) => deal.name), [title]);
    }
  });

  it("moves the open opportunity and keeps its name", async () => {
    const companyId = await company("Moving Ltd");
    await createOpportunity(owner, { companyId, name: "Website rebuild" });
    await run({ type: "company", id: companyId }, { boardId: pipeline.id, stageId: openStages()[1].id, name: "Other" });
    assert.deepEqual((await deals(companyId)).map((deal) => [deal.name, deal.stageId]), [["Website rebuild", openStages()[1].id]]);
  });

  it("leaves a won opportunity alone and adds a new one", async () => {
    const companyId = await company("Returning Ltd");
    const won = (await createOpportunity(owner, { companyId, name: "First project" })).body.opportunity;
    await updateOpportunity(owner, won.id, { status: "won" });
    await run({ type: "company", id: companyId }, { boardId: pipeline.id, stageId: openStages()[0].id, name: "Second project" });
    assert.deepEqual((await deals(companyId)).map((deal) => [deal.name, deal.status]).sort(), [["First project", "won"], ["Second project", "open"]]);
  });

  it("moving to won twice adds no second opportunity", async () => {
    const companyId = await company("Winning Ltd");
    await createOpportunity(owner, { companyId, name: "Big project" });
    const config = { boardId: pipeline.id, stageId: wonStage().id };
    await run({ type: "company", id: companyId }, config);
    await run({ type: "company", id: companyId }, config);
    assert.deepEqual((await deals(companyId)).map((deal) => [deal.name, deal.status]), [["Big project", "won"]]);
  });

  it("still names a board card after the company", async () => {
    const companyId = await company("Card Ltd");
    const board = await createBoard(owner, { name: "Onboarding" });
    await run({ type: "company", id: companyId }, { boardId: board.id, stageId: "", name: "Ignored" });
    assert.deepEqual((await deals(companyId, board.id)).map((deal) => deal.name), ["Card Ltd"]);
  });
});
