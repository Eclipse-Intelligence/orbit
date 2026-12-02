import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GET as getOpportunityRoute, PATCH as patchOpportunityRoute } from "@/app/api/v1/opportunities/[id]/route";
import { GET as listOpportunitiesRoute, POST as createOpportunityRoute } from "@/app/api/v1/opportunities/route";
import { describeAction, runTool } from "@/lib/assistant/tools";
import { boardCardContext, boardChangeMarker, EMPTY_CARD_CONTEXT, loadBoardCard, saveBoardCard } from "@/lib/crm/board-cards";
import { createActivity } from "@/lib/crm/activities";
import { savePipelineStages } from "@/lib/crm/pipeline";
import { createBoard, getBoard } from "@/lib/crm/boards";
import { createCompany } from "@/lib/crm/companies";
import { CrmError } from "@/lib/crm/errors";
import { opportunityHref } from "@/lib/crm/hrefs";
import { archiveOpportunity, createOpportunity, listOpportunities, listPipeline, updateOpportunity } from "@/lib/crm/opportunities";
import { SCOPES, scopesForRole } from "@/lib/crm/scopes";
import { fieldCommitValue } from "@/lib/crm/field-commit";
import { exportOpportunitiesCsv } from "@/lib/crm/spreadsheet";
import { addTaskParticipants, completeTask, createTask } from "@/lib/crm/tasks";
import type { AgentActor, Board, Opportunity, PipelineStage, UserActor, WorkspaceRole } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createCrmMcpServer } from "@/server/mcp/server";
import { createAgent, createUser, resetDatabase, useServerlessPool } from "./helpers";

let mark: UserActor;
let sam: UserActor;
let samHome: UserActor;
let outsider: UserActor;
let agent: AgentActor;
let agentToken = "";
let stages: PipelineStage[];
let pipelineId: string;
let northwind: string;
let lumen: string;
let delivery: Board;
let onboarding: Board;

async function join(user: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [mark.workspaceId, user.userId, role]);
  return { ...user, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role, scopes: scopesForRole(role) };
}

function request(path: string, init: { method?: string; body?: unknown } = {}) {
  return new Request(`http://crm.test/api/v1${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function mcpCall(actor: UserActor | AgentActor, name: string, args: Record<string, unknown>) {
  const server = createCrmMcpServer(actor);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "board-card", version: "1.0.0" });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { error: result.isError === true, body: JSON.parse(result.content[0].text) as Record<string, unknown> };
  } finally {
    await client.close();
    await server.close();
  }
}

async function deal(name: string, extra: { description?: string | null } = {}) {
  return (await createOpportunity(mark, { companyId: northwind, name, stageId: stages[0].id, ...extra })).body.opportunity;
}

async function auditFields(id: string) {
  const result = await getAdminPool().query<{ changes: { fields?: string[]; before?: Record<string, unknown>; after?: Record<string, unknown> } }>(
    "select changes from crm.audit_events where entity_id = $1 and event_type = 'opportunity.updated' order by created_at desc, id desc limit 1",
    [id],
  );
  return result.rows[0]?.changes ?? null;
}

before(async () => {
  await resetDatabase();
  mark = await createUser("mark@board-card.test", "Mark Ridgeon");
  samHome = await createUser("sam@board-card.test", "Sam Member");
  sam = await join(samHome, "member");
  outsider = await createUser("olly@elsewhere-card.test", "Olly Outside");
  const issued = await createAgent(mark.workspaceId, [...SCOPES].filter((scope) => scope !== "admin"), "Card agent");
  agent = issued.actor;
  agentToken = issued.token;
  const pipeline = await listPipeline(mark);
  stages = pipeline.stages;
  pipelineId = pipeline.id;
  northwind = (await createCompany(mark, { name: "Northwind Foods", domain: "northwind-card.test", tags: ["retainer"] })).body.company.id;
  lumen = (await createCompany(mark, { name: "Lumen Dental", domain: "lumen-card.test" })).body.company.id;
  delivery = await getBoard(mark, (await createBoard(mark, { name: "Client delivery" })).id);
  onboarding = await getBoard(mark, (await createBoard(mark, { name: "Onboarding" })).id);
});

after(async () => {
  await getPool().end();
  await getAdminPool().end();
});

describe("opportunity description", () => {
  useServerlessPool();

  it("saves, clears and audits a description through lib", async () => {
    const created = await deal("Website rebuild", { description: "  Rebuild the shop.\nThen SEO.  " });
    assert.equal(created.description, "Rebuild the shop.\nThen SEO.");

    const updated = (await updateOpportunity(mark, created.id, { description: "Launch in March." })).body.opportunity;
    assert.equal(updated.description, "Launch in March.");
    const changes = await auditFields(created.id);
    assert.deepEqual(changes?.fields, ["description"]);
    assert.equal(changes?.before?.description, "Rebuild the shop.\nThen SEO.");
    assert.equal(changes?.after?.description, "Launch in March.");

    const cleared = (await updateOpportunity(mark, created.id, { description: "   " })).body.opportunity;
    assert.equal(cleared.description, null);

    await assert.rejects(
      updateOpportunity(mark, created.id, { description: "x".repeat(10_001) }),
      (error: unknown) => error instanceof CrmError && error.code === "invalid_input" && error.details?.field === "description",
    );
  });

  it("reads and writes it over the REST API", async () => {
    const created = await createOpportunityRoute(request("/opportunities", { method: "POST", body: { companyId: lumen, name: "Local SEO", description: "Three locations." } }));
    assert.equal(created.status, 201);
    const id = ((await created.json()) as { opportunity: Opportunity }).opportunity.id;

    const patched = await patchOpportunityRoute(request(`/opportunities/${id}`, { method: "PATCH", body: { description: "Four locations." } }), {
      params: Promise.resolve({ id }),
    });
    assert.equal(patched.status, 200);
    const read = await getOpportunityRoute(request(`/opportunities/${id}`), { params: Promise.resolve({ id }) });
    assert.equal(((await read.json()) as { opportunity: Opportunity }).opportunity.description, "Four locations.");

    const cleared = await patchOpportunityRoute(request(`/opportunities/${id}`, { method: "PATCH", body: { description: null } }), {
      params: Promise.resolve({ id }),
    });
    assert.equal(((await cleared.json()) as { opportunity: Opportunity }).opportunity.description, null);

    const tooLong = await patchOpportunityRoute(request(`/opportunities/${id}`, { method: "PATCH", body: { description: "y".repeat(10_001) } }), {
      params: Promise.resolve({ id }),
    });
    assert.equal(tooLong.status, 400);
  });

  it("reads and writes it over MCP", async () => {
    const created = await mcpCall(agent, "create_opportunity", { companyId: northwind, name: "Paid social", description: "Q1 campaign." });
    assert.equal(created.error, false);
    const opportunity = created.body.opportunity as Opportunity;
    assert.equal(opportunity.description, "Q1 campaign.");
    const updated = await mcpCall(mark, "update_opportunity", { id: opportunity.id, description: "Q2 campaign." });
    assert.equal((updated.body.opportunity as Opportunity).description, "Q2 campaign.");
    const cleared = await mcpCall(mark, "update_opportunity", { id: opportunity.id, description: null });
    assert.equal((cleared.body.opportunity as Opportunity).description, null);
  });

  it("reads and writes it through the assistant, and shows it on the approval card", async () => {
    const created = (await runTool(mark, "create_opportunity", { companyId: northwind, name: "Content plan", description: "Monthly blog." })) as { opportunity: Opportunity };
    assert.equal(created.opportunity.description, "Monthly blog.");
    const args = { opportunityId: created.opportunity.id, description: "Fortnightly blog." };
    assert.ok(describeAction("update_opportunity", args).lines.includes("Description: Fortnightly blog."));
    const updated = (await runTool(mark, "update_opportunity", args)) as { opportunity: Opportunity };
    assert.equal(updated.opportunity.description, "Fortnightly blog.");
    assert.ok(describeAction("update_opportunity", { opportunityId: created.opportunity.id, description: "" }).lines.includes("Description: cleared"));
    assert.ok(describeAction("update_opportunity", { opportunityId: created.opportunity.id, description: null }).lines.includes("Description: cleared"));
    const long = describeAction("update_opportunity", { opportunityId: created.opportunity.id, description: "word ".repeat(400) }).lines.find((line) => line.startsWith("Description: "));
    assert.ok(long && long.length <= 180 && long.endsWith("…"));
    const cleared = (await runTool(mark, "update_opportunity", { opportunityId: created.opportunity.id, description: "" })) as { opportunity: Opportunity };
    assert.equal(cleared.opportunity.description, null);

    const card = (await runTool(mark, "add_to_board", { boardId: delivery.id, companyId: lumen, description: "Set up tracking." })) as { card: Opportunity };
    assert.equal(card.card.description, "Set up tracking.");
    assert.equal(card.card.pipelineId, delivery.id);
    const moved = (await runTool(mark, "move_card", { cardId: card.card.id, description: "Tracking live." })) as { card: Opportunity };
    assert.equal(moved.card.description, "Tracking live.");
    assert.ok(describeAction("move_card", { cardId: card.card.id, description: "Tracking live." }).lines.includes("Description: Tracking live."));
    const board = (await runTool(mark, "get_board", { boardId: delivery.id })) as { stages: { cards: { cardId: string; description: string | null; ownerId: string | null; ownerName: string | null }[] }[] };
    const listed = board.stages.flatMap((stage) => stage.cards).find((item) => item.cardId === card.card.id);
    assert.deepEqual(listed && { description: listed.description, ownerId: listed.ownerId, ownerName: listed.ownerName }, { description: "Tracking live.", ownerId: moved.card.ownerId, ownerName: moved.card.ownerName });
    await archiveOpportunity(mark, card.card.id);
  });

  it("exports it as the last CSV column", async () => {
    await deal("Export check", { description: "Has a, comma" });
    const exported = await exportOpportunitiesCsv(mark);
    const header = exported.rows[0];
    assert.equal(header[header.length - 1], "Description");
    const row = exported.rows.find((cells) => cells[0] === "Export check");
    assert.equal(row?.[row.length - 1], "Has a, comma");
  });
});

describe("board order", () => {
  useServerlessPool();

  it("keeps a card in place on the board when it is saved, and the API keeps its order", async () => {
    const first = await deal("Order first");
    const second = await deal("Order second");
    const before = (await listOpportunities(mark, { pipelineId, order: "board", limit: 100 })).data.map((item) => item.id);
    await updateOpportunity(mark, first.id, { description: "Touched." });
    const afterSave = (await listOpportunities(mark, { pipelineId, order: "board", limit: 100 })).data.map((item) => item.id);
    assert.deepEqual(afterSave, before);
    assert.ok(afterSave.indexOf(second.id) < afterSave.indexOf(first.id));

    const api = await listOpportunitiesRoute(request(`/opportunities?pipeline_id=${pipelineId}&limit=100`));
    const apiIds = ((await api.json()) as { data: Opportunity[] }).data.map((item) => item.id);
    assert.equal(apiIds[0], first.id);
  });
});

describe("card link", () => {
  useServerlessPool();

  it("loads a card by id wherever it is in the workspace, and nothing outside it", async () => {
    const card = (await createOpportunity(mark, { companyId: northwind, pipelineId: delivery.id, stageId: delivery.stages[1].id, description: "Kick-off done." })).body.opportunity;
    const loaded = await loadBoardCard(sam, card.id);
    assert.equal(loaded?.opportunity.id, card.id);
    assert.equal(loaded?.opportunity.description, "Kick-off done.");
    assert.deepEqual(loaded?.stages.map((stage) => stage.id), delivery.stages.map((stage) => stage.id));
    assert.equal(loaded?.boardName, "Client delivery");
    assert.equal(opportunityHref(card), `/boards/${delivery.id}?card=${card.id}`);

    const other = (await createOpportunity(mark, { companyId: lumen, pipelineId: onboarding.id })).body.opportunity;
    assert.deepEqual((await loadBoardCard(mark, other.id))?.stages.map((stage) => stage.id), onboarding.stages.map((stage) => stage.id));

    await archiveOpportunity(mark, other.id);
    const archived = await loadBoardCard(mark, other.id);
    assert.ok(archived?.opportunity.archivedAt);

    const sales = await deal("Card link sales");
    assert.equal((await loadBoardCard(mark, sales.id))?.opportunity.pipelineKind, "sales");

    assert.equal(await loadBoardCard(mark, "not-a-card"), null);
    assert.equal(await loadBoardCard(mark, "00000000-0000-4000-8000-000000000000"), null);
    assert.equal(await loadBoardCard(outsider, card.id), null);

    const homeCompany = (await createCompany(samHome, { name: "Sam's own client", domain: "sams-own.test" })).body.company.id;
    const homeDeal = (await createOpportunity(samHome, { companyId: homeCompany, name: "Sam's own deal" })).body.opportunity;
    assert.ok(await loadBoardCard(samHome, homeDeal.id));
    assert.equal(await loadBoardCard(sam, homeDeal.id), null);
    assert.deepEqual(await boardCardContext(sam, homeDeal.id), EMPTY_CARD_CONTEXT);
  });
});

describe("card saves", () => {
  useServerlessPool();

  const refused = (code: string) => (error: unknown) => error instanceof CrmError && error.code === code;

  it("saves only the card's own fields and refuses a stage from another board", async () => {
    const atlas = (await createCompany(mark, { name: "Atlas Freight", domain: "atlas-card.test" })).body.company.id;
    const card = (await createOpportunity(mark, { companyId: atlas, pipelineId: delivery.id, stageId: delivery.stages[0].id })).body.opportunity;
    const saved = await saveBoardCard(mark, card.id, { pipelineId: onboarding.id, status: "won", description: "Only this." });
    assert.equal(saved.description, "Only this.");
    assert.equal(saved.pipelineId, delivery.id);
    assert.equal(saved.status, "open");
    assert.equal(saved.stageId, delivery.stages[0].id);

    await assert.rejects(saveBoardCard(mark, card.id, { stageId: onboarding.stages[1].id }), refused("not_found"));
    assert.equal((await loadBoardCard(mark, card.id))?.opportunity.stageId, delivery.stages[0].id);
    const moved = await saveBoardCard(mark, card.id, { stageId: delivery.stages[1].id });
    assert.equal(moved.stageId, delivery.stages[1].id);

    await assert.rejects(saveBoardCard(mark, card.id, "not a patch"), refused("invalid_input"));
    await assert.rejects(saveBoardCard(mark, card.id, { stageId: 5 }), refused("invalid_input"));
    await assert.rejects(saveBoardCard(mark, card.id, { pipelineId: onboarding.id }), refused("invalid_input"));
    await archiveOpportunity(mark, card.id);
  });

  it("refuses a card in the viewer's other workspace", async () => {
    const homeCompany = (await createCompany(samHome, { name: "Sam's second client", domain: "sams-second.test" })).body.company.id;
    const homeDeal = (await createOpportunity(samHome, { companyId: homeCompany, name: "Sam's second deal" })).body.opportunity;
    await assert.rejects(saveBoardCard(sam, homeDeal.id, { description: "From the wrong workspace." }), refused("not_found"));
    await assert.rejects(saveBoardCard(outsider, homeDeal.id, { description: "From outside." }), refused("not_found"));
    const unchanged = await loadBoardCard(samHome, homeDeal.id);
    assert.equal(unchanged?.opportunity.description, null);
  });
});

describe("card context", () => {
  useServerlessPool();

  it("lists only the viewer's own open tasks, and only this card's stage changes", async () => {
    const card = (await createOpportunity(mark, { companyId: lumen, pipelineId: delivery.id, stageId: delivery.stages[0].id })).body.opportunity;
    await updateOpportunity(mark, card.id, { stageId: delivery.stages[1].id });

    const mine = (await createTask(mark, { title: "Mark's Lumen call", companyId: lumen, ownerId: mark.userId })).body.task;
    const unassigned = (await createTask(mark, { title: "Mark's unassigned Lumen note", companyId: lumen, ownerId: null })).body.task;
    const done = (await createTask(mark, { title: "Mark's finished Lumen task", companyId: lumen, ownerId: mark.userId })).body.task;
    await completeTask(mark, done.id);
    await createTask(mark, { title: "Mark gave Sam this Lumen task", companyId: lumen, ownerId: sam.userId });
    const samsPrivate = (await createTask(sam, { title: "Sam's private Lumen task", companyId: lumen, ownerId: sam.userId })).body.task;
    const tagged = (await createTask(sam, { title: "Sam's Lumen task, Mark tagged", companyId: lumen, ownerId: sam.userId })).body.task;
    await addTaskParticipants(sam, tagged.id, [mark.userId]);
    await createTask(mark, { title: "Mark's Northwind task", companyId: northwind, ownerId: mark.userId });

    const context = await boardCardContext(mark, card.id);
    assert.equal(context.card?.opportunity.id, card.id);
    assert.deepEqual(context.tasks.map((task) => task.id).sort(), [mine.id, unassigned.id].sort());

    const samContext = await boardCardContext(sam, card.id);
    const samTitles = samContext.tasks.map((task) => task.title);
    assert.ok(samTitles.includes("Sam's private Lumen task"));
    assert.ok(samTitles.includes("Mark gave Sam this Lumen task"));
    assert.ok(!samTitles.includes("Mark's Lumen call"));
    assert.ok(!samTitles.includes("Mark's unassigned Lumen note"));
    assert.ok(!context.tasks.some((task) => task.id === samsPrivate.id));

    assert.deepEqual(context.stays.map((stay) => stay.stageId), [delivery.stages[0].id, delivery.stages[1].id]);
    assert.equal(context.stays[1].by.name, "Mark Ridgeon");
    assert.ok(context.members.some((member) => member.id === sam.userId));
  });

  it("feeds only this company's activity and this card's stage moves, never task events", async () => {
    const card = (await createOpportunity(mark, { companyId: lumen, pipelineId: onboarding.id, stageId: onboarding.stages[0].id })).body.opportunity;
    const ours = (await createActivity(mark, { type: "call", title: "Lumen kick-off", companyId: lumen })).body.activity;
    const theirs = (await createActivity(mark, { type: "call", title: "Northwind check-in", companyId: northwind })).body.activity;
    const task = (await createTask(mark, { title: "Lumen follow-up", companyId: lumen, ownerId: mark.userId })).body.task;
    await completeTask(mark, task.id);
    const other = (await createOpportunity(mark, { companyId: northwind, pipelineId: onboarding.id, stageId: onboarding.stages[0].id })).body.opportunity;
    await updateOpportunity(mark, other.id, { stageId: onboarding.stages[1].id });

    const context = await boardCardContext(mark, card.id);
    assert.ok(context.activities.length > 0);
    assert.ok(context.activities.every((activity) => activity.companyId === lumen));
    assert.ok(context.activities.some((activity) => activity.id === ours.id));
    assert.ok(!context.activities.some((activity) => activity.id === theirs.id));
    assert.ok(!context.activities.some((activity) => activity.id === task.id || activity.title === "Lumen follow-up"));
    assert.deepEqual(context.stays.map((stay) => stay.stageId), [onboarding.stages[0].id]);
    await archiveOpportunity(mark, card.id);
    await archiveOpportunity(mark, other.id);
  });
});

describe("board changes", () => {
  useServerlessPool();

  it("moves when a card on the board changes and stays put otherwise", async () => {
    const card = (await createOpportunity(mark, { companyId: northwind, pipelineId: onboarding.id })).body.opportunity;
    const first = await boardChangeMarker(sam, onboarding.id);
    assert.equal(await boardChangeMarker(mark, onboarding.id), first);
    await updateOpportunity(mark, card.id, { description: "New note." });
    const second = await boardChangeMarker(mark, onboarding.id);
    assert.notEqual(second, first);
    await updateOpportunity(mark, (await deal("Elsewhere")).id, { description: "Sales only." });
    assert.equal(await boardChangeMarker(mark, onboarding.id), second);

    const beforeRename = await boardChangeMarker(mark, onboarding.id);
    const current = (await getBoard(mark, onboarding.id)).stages;
    await savePipelineStages(
      mark,
      current.map((stage, index) => ({ id: stage.id, name: index === 0 ? `${stage.name} renamed` : stage.name, isWon: stage.isWon, isLost: stage.isLost })),
      onboarding.id,
    );
    assert.notEqual(await boardChangeMarker(mark, onboarding.id), beforeRename);

    const salesBefore = await boardChangeMarker(mark, pipelineId);
    await deal("New sales deal");
    assert.notEqual(await boardChangeMarker(mark, pipelineId), salesBefore);
  });

  it("is bound to the caller's workspace", async () => {
    const notFound = (error: unknown) => error instanceof CrmError && error.code === "not_found";
    await assert.rejects(boardChangeMarker(outsider, onboarding.id), notFound);
    const homeBoard = await createBoard(samHome, { name: "Sam's board" });
    await boardChangeMarker(samHome, homeBoard.id);
    await assert.rejects(boardChangeMarker(sam, homeBoard.id), notFound);
    await assert.rejects(boardChangeMarker(mark, "nope"), notFound);
  });
});

describe("card text fields", () => {
  it("never saves what was shown at focus over a newer value when nothing was typed", () => {
    assert.equal(fieldCommitValue({ draft: "Old note", shownAtFocus: "Old note", base: "Newer note from a teammate" }), null);
    assert.equal(fieldCommitValue({ draft: "Old note", shownAtFocus: "Old note", base: "Old note" }), null);
  });

  it("saves what was typed, trimmed, unless it matches what is already saved", () => {
    assert.equal(fieldCommitValue({ draft: " Typed note ", shownAtFocus: "Old note", base: "Newer note" }), "Typed note");
    assert.equal(fieldCommitValue({ draft: "Newer note ", shownAtFocus: "Old note", base: "Newer note" }), null);
    assert.equal(fieldCommitValue({ draft: "", shownAtFocus: "Old note", base: "Old note" }), "");
    assert.equal(fieldCommitValue({ draft: " ", shownAtFocus: "Acme", base: "Acme", required: true }), null);
  });

  it("retries a failed save on blur even when nothing changed", () => {
    assert.equal(fieldCommitValue({ draft: "Unsaved", shownAtFocus: "Unsaved", base: "Unsaved", failed: true }), "Unsaved");
  });
});
