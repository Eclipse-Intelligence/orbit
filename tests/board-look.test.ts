import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GET as getOpportunityRoute } from "@/app/api/v1/opportunities/[id]/route";
import { GET as listOpportunitiesRoute } from "@/app/api/v1/opportunities/route";
import { archiveActivity, createActivity } from "@/lib/crm/activities";
import { lastCompanyActivities, myOpenTaskCounts, opportunityStageTotals } from "@/lib/crm/board-cards";
import { activityAgo, amountsLabel, dueLabel, dueTone, mergeAmounts, shortMoney, wholeMoney } from "@/lib/crm/board-format";
import { createBoard, getBoard } from "@/lib/crm/boards";
import { createCompany } from "@/lib/crm/companies";
import { archiveOpportunity, createOpportunity, listOpportunities, listPipeline } from "@/lib/crm/opportunities";
import { SCOPES, scopesForRole } from "@/lib/crm/scopes";
import { addTaskParticipants, archiveTask, completeTask, createTask } from "@/lib/crm/tasks";
import type { AgentActor, Opportunity, PipelineStage, UserActor, WorkspaceRole } from "@/lib/crm/types";
import { opportunityQueryFromSearchParams } from "@/lib/crm/validation";
import { todayValue } from "@/lib/date-input";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createCrmMcpServer } from "@/server/mcp/server";
import { authenticatePersonal, createPersonalToken } from "@/lib/auth/personal";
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
let atlas: string;

function shiftDays(days: number) {
  const [year, month, day] = todayValue().split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

function stage(name: string) {
  const found = stages.find((item) => item.name === name);
  assert.ok(found, name);
  return found.id;
}

async function join(user: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [mark.workspaceId, user.userId, role]);
  return { ...user, workspaceId: mark.workspaceId, workspaceName: mark.workspaceName, role, scopes: scopesForRole(role) };
}

function request(path: string, token = agentToken) {
  return new Request(`http://crm.test/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
}

async function deal(input: { companyId: string; name: string; stage: string; value?: string; currency?: string; ownerId?: string | null; close?: string | null }) {
  return (
    await createOpportunity(mark, {
      companyId: input.companyId,
      name: input.name,
      stageId: stage(input.stage),
      value: input.value ?? null,
      currency: input.currency ?? "GBP",
      ownerId: input.ownerId ?? null,
      expectedCloseDate: input.close ?? null,
    })
  ).body.opportunity;
}

function names(items: Opportunity[]) {
  return items.map((item) => item.name).sort();
}

function keysDeep(value: unknown, found = new Set<string>()) {
  if (Array.isArray(value)) for (const item of value) keysDeep(item, found);
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      found.add(key);
      keysDeep(inner, found);
    }
  }
  return found;
}

before(async () => {
  await resetDatabase();
  mark = await createUser("mark@board-look.test", "Mark Ridgeon");
  samHome = await createUser("sam@board-look.test", "Sam Member");
  sam = await join(samHome, "member");
  outsider = await createUser("olly@elsewhere.test", "Olly Outside");
  const issued = await createAgent(mark.workspaceId, [...SCOPES].filter((scope) => scope !== "admin"), "Board agent");
  agent = issued.actor;
  agentToken = issued.token;
  const pipeline = await listPipeline(mark);
  stages = pipeline.stages;
  pipelineId = pipeline.id;
  northwind = (await createCompany(mark, { name: "Northwind Foods", domain: "northwind-look.test", tags: ["ecommerce", "retainer"] })).body.company.id;
  lumen = (await createCompany(mark, { name: "Lumen Dental", domain: "lumen-look.test", tags: ["health"] })).body.company.id;
  atlas = (await createCompany(mark, { name: "Atlas Freight", domain: "atlas-look.test" })).body.company.id;

  await deal({ companyId: northwind, name: "Website rebuild", stage: "New", value: "12000.40", ownerId: mark.userId, close: shiftDays(3) });
  await deal({ companyId: lumen, name: "Local SEO", stage: "Proposal", value: "8000", currency: "USD", ownerId: sam.userId, close: shiftDays(20) });
  await deal({ companyId: atlas, name: "Paid social", stage: "Proposal", value: "24000", ownerId: mark.userId, close: shiftDays(-2) });
  await deal({ companyId: atlas, name: "Content plan", stage: "Proposal", value: "3200", ownerId: sam.userId, close: shiftDays(45) });
  await deal({ companyId: northwind, name: "Halcyon pilot", stage: "New", ownerId: null });
  await deal({ companyId: lumen, name: "Old retainer", stage: "Won", value: "15000", ownerId: mark.userId, close: shiftDays(-10) });
});

after(async () => {
  await getPool().end();
  await getAdminPool().end();
});

describe("board totals", () => {
  useServerlessPool();

  it("counts and totals each column by stage and currency, beyond the loaded page", async () => {
    const totals = await opportunityStageTotals(mark, { pipelineId });
    const byStage = new Map(totals.map((total) => [total.stageId, total]));
    assert.equal(byStage.get(stage("New"))?.count, 2);
    assert.deepEqual(byStage.get(stage("New"))?.amounts, [{ currency: "GBP", amount: 12000.4 }]);
    assert.equal(byStage.get(stage("Proposal"))?.count, 3);
    assert.deepEqual(byStage.get(stage("Proposal"))?.amounts, [
      { currency: "GBP", amount: 27200 },
      { currency: "USD", amount: 8000 },
    ]);
    assert.equal(amountsLabel(byStage.get(stage("Proposal"))!.amounts), "£27.2k · $8k");
    assert.equal(byStage.get(stage("Won"))?.count, 1);
    assert.equal(byStage.has(stage("Working")), false);

    const page = await listOpportunities(mark, { pipelineId, limit: 1 });
    assert.equal(page.data.length, 1);
    const all = totals.reduce((sum, total) => sum + total.count, 0);
    assert.equal(all, page.total);
  });

  it("applies the same filters to the totals as to the cards", async () => {
    const mine = await opportunityStageTotals(sam, { pipelineId, mine: true });
    assert.deepEqual(
      mine.map((total) => [total.stageId, total.count, total.amounts]),
      [[stage("Proposal"), 2, [{ currency: "USD", amount: 8000 }, { currency: "GBP", amount: 3200 }]]],
    );
    const tagged = await opportunityStageTotals(mark, { pipelineId, tag: "retainer" });
    assert.deepEqual(tagged.map((total) => [total.stageId, total.count]), [[stage("New"), 2]]);
  });

  it("never counts another workspace's opportunities", async () => {
    assert.deepEqual(await opportunityStageTotals(outsider, { pipelineId }), []);
  });
});

describe("board filters", () => {
  useServerlessPool();

  it("reads Mine, Tag and Closing from the address", () => {
    const query = opportunityQueryFromSearchParams(new URLSearchParams("owner=me&tag=Retainer&closing=true"));
    assert.equal(query.mine, true);
    assert.equal(query.tag, "retainer");
    assert.equal(query.closing, true);
    const plain = opportunityQueryFromSearchParams(new URLSearchParams(`owner=${sam.userId}&closing=soon`));
    assert.equal(plain.mine, undefined);
    assert.equal(plain.ownerId, sam.userId);
    assert.equal(plain.closing, undefined);
  });

  it("filters on the server by owner, company tag and close date", async () => {
    assert.deepEqual(names((await listOpportunities(mark, { pipelineId, mine: true })).data), ["Old retainer", "Paid social", "Website rebuild"]);
    assert.deepEqual(names((await listOpportunities(sam, { pipelineId, mine: true })).data), ["Content plan", "Local SEO"]);
    assert.deepEqual(names((await listOpportunities(mark, { pipelineId, ownerId: "unassigned" })).data), ["Halcyon pilot"]);
    assert.deepEqual(names((await listOpportunities(mark, { pipelineId, tag: "health" })).data), ["Local SEO", "Old retainer"]);
    const closing = await listOpportunities(mark, { pipelineId, closing: true });
    assert.deepEqual(names(closing.data), ["Local SEO", "Paid social", "Website rebuild"]);
    assert.equal(closing.total, 3);
    assert.deepEqual(names((await listOpportunities(mark, { pipelineId, closing: true, mine: true, tag: "ecommerce" })).data), ["Website rebuild"]);
  });

  it("finds open opportunities with no value, no close date or a close date that has passed", async () => {
    assert.equal(opportunityQueryFromSearchParams(new URLSearchParams("needs_details=true")).needsDetails, true);
    assert.equal(opportunityQueryFromSearchParams(new URLSearchParams("needs_details=yes")).needsDetails, undefined);
    const added = [
      await deal({ companyId: northwind, name: "No value", stage: "New", close: shiftDays(10) }),
      await deal({ companyId: northwind, name: "No date", stage: "New", value: "500" }),
      await deal({ companyId: northwind, name: "Free today", stage: "New", value: "0", close: shiftDays(0) }),
      await deal({ companyId: northwind, name: "Lost bare", stage: "Lost" }),
    ];
    const board = await createBoard(mark, { name: "Needs details board" });
    const card = (await createOpportunity(mark, { companyId: northwind, pipelineId: board.id, name: "Board card" })).body.opportunity;
    try {
      const expected = ["Halcyon pilot", "No date", "No value", "Paid social"];
      assert.deepEqual(names((await listOpportunities(mark, { pipelineId, needsDetails: true })).data), expected);
      assert.deepEqual(names((await listOpportunities(mark, { needsDetails: true })).data), expected);
      const totals = await opportunityStageTotals(mark, { pipelineId, needsDetails: true });
      assert.equal(totals.reduce((sum, total) => sum + total.count, 0), expected.length);
    } finally {
      for (const item of [...added, card]) await archiveOpportunity(mark, item.id);
    }
  });

  it("gives an agent token nothing for Mine and the same filters over REST", async () => {
    assert.equal((await listOpportunities(agent, { pipelineId, mine: true })).total, 0);
    const response = await listOpportunitiesRoute(request(`/opportunities?pipeline_id=${pipelineId}&tag=retainer&closing=true`));
    assert.equal(response.status, 200);
    const body = (await response.json()) as { data: Opportunity[] };
    assert.deepEqual(names(body.data), ["Website rebuild"]);
    assert.deepEqual(body.data[0].companyTags, ["ecommerce", "retainer"]);
  });

  it("reads owner=me as the person behind a personal token, and refuses an owner that isn't an id", async () => {
    const token = (await createPersonalToken(sam, "Board check")).token;
    const person = (await authenticatePersonal(token)).actor;
    const fromAddress = opportunityQueryFromSearchParams(new URLSearchParams(`pipeline_id=${pipelineId}&owner=me`));
    assert.deepEqual(names((await listOpportunities(person, fromAddress)).data), ["Content plan", "Local SEO"]);
    const agentMine = await listOpportunitiesRoute(request(`/opportunities?pipeline_id=${pipelineId}&owner=me`));
    assert.equal(agentMine.status, 200);
    assert.equal(((await agentMine.json()) as { data: Opportunity[] }).data.length, 0);
    assert.equal((await listOpportunitiesRoute(request(`/opportunities?owner=me`, token))).status, 401);
    const garbage = await listOpportunitiesRoute(request(`/opportunities?pipeline_id=${pipelineId}&owner=garbage`));
    assert.equal(garbage.status, 400);
    const error = (await garbage.json()) as { error: { code: string; details: { field?: string } | null } };
    assert.equal(error.error.code, "invalid_input");
    assert.equal(error.error.details?.field, "owner_id");
  });
});

describe("your open tasks on a card", () => {
  useServerlessPool();

  it("counts only the viewer's own open tasks, never a colleague's private ones", async () => {
    await createTask(mark, { title: "Chase Northwind for access", companyId: northwind, ownerId: mark.userId });
    await createTask(mark, { title: "Send Northwind the report", companyId: northwind });
    const done = (await createTask(mark, { title: "Old Northwind call", companyId: northwind, ownerId: mark.userId })).body.task;
    await completeTask(mark, done.id);
    const archived = (await createTask(mark, { title: "Dropped Northwind idea", companyId: northwind, ownerId: mark.userId })).body.task;
    await archiveTask(mark, archived.id);
    await createTask(sam, { title: "Sam's private Northwind note", companyId: northwind, ownerId: sam.userId });
    await createTask(sam, { title: "Sam's private Atlas follow-up", companyId: atlas, ownerId: sam.userId });
    const tagged = (await createTask(sam, { title: "Sam's Lumen task, Mark tagged", companyId: lumen, ownerId: sam.userId })).body.task;
    await addTaskParticipants(sam, tagged.id, [mark.userId]);
    await createTask(mark, { title: "Mark asks Sam to call Lumen", companyId: lumen, ownerId: sam.userId });

    const companies = [northwind, lumen, atlas, northwind];
    assert.deepEqual(await myOpenTaskCounts(mark, companies), { [northwind]: 2 });
    assert.deepEqual(await myOpenTaskCounts(sam, companies), { [northwind]: 1, [atlas]: 1, [lumen]: 2 });
    assert.deepEqual(await myOpenTaskCounts(outsider, companies), {});

    const homeCompany = (await createCompany(samHome, { name: "Sam's own client", domain: "sams-own-look.test" })).body.company.id;
    await createTask(samHome, { title: "Call my own client", companyId: homeCompany, ownerId: samHome.userId });
    assert.deepEqual(await myOpenTaskCounts(samHome, [homeCompany]), { [homeCompany]: 1 });
    assert.deepEqual(await myOpenTaskCounts(sam, [homeCompany, northwind]), { [northwind]: 1 });
    assert.deepEqual(await myOpenTaskCounts(samHome, [northwind, atlas, lumen]), {});
    assert.deepEqual(await myOpenTaskCounts(mark, []), {});
    assert.deepEqual(await myOpenTaskCounts(mark, ["not-a-uuid"]), {});
  });

  it("is never part of what the REST API or MCP return for an opportunity", async () => {
    const forbidden = /task/i;
    const listed = await listOpportunitiesRoute(request(`/opportunities?pipeline_id=${pipelineId}`));
    const listBody = (await listed.json()) as { data: Opportunity[] };
    assert.ok(listBody.data.length > 0);
    assert.deepEqual([...keysDeep(listBody)].filter((key) => forbidden.test(key)), []);
    const one = await getOpportunityRoute(request(`/opportunities/${listBody.data[0].id}`), {
      params: Promise.resolve({ id: listBody.data[0].id }),
    });
    assert.equal(one.status, 200);
    assert.deepEqual([...keysDeep(await one.json())].filter((key) => forbidden.test(key)), []);

    for (const actor of [agent, mark]) {
      const server = createCrmMcpServer(actor);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      const client = new Client({ name: "board-look", version: "1.0.0" });
      await client.connect(clientSide);
      try {
        const result = (await client.callTool({ name: "search_opportunities", arguments: { query: "Northwind" } })) as { content: { text: string }[] };
        const parsed = JSON.parse(result.content[0].text) as { data: Opportunity[] };
        assert.ok(parsed.data.length > 0);
        assert.deepEqual([...keysDeep(parsed)].filter((key) => forbidden.test(key)), []);
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
});

describe("last activity on company boards", () => {
  useServerlessPool();

  it("shows each company's latest past activity in one grouped read", async () => {
    const board = await createBoard(mark, { name: "Client delivery" });
    const full = await getBoard(mark, board.id);
    await createOpportunity(mark, { companyId: northwind, pipelineId: board.id, stageId: full.stages[0].id });
    const now = Date.now();
    const at = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
    await createActivity(mark, { type: "email", title: "Brief", companyId: northwind, occurredAt: at(50) });
    await createActivity(mark, { type: "call", title: "Kick-off", companyId: northwind, occurredAt: at(2) });
    await createActivity(mark, { type: "meeting", title: "Next week", companyId: northwind, occurredAt: new Date(now + 7 * 86_400_000).toISOString() });
    const dropped = (await createActivity(mark, { type: "note", title: "Dropped", companyId: lumen, occurredAt: at(1) })).body.activity;
    await createActivity(mark, { type: "email", title: "Older", companyId: lumen, occurredAt: at(24 * 9) });
    await archiveActivity(mark, dropped.id, { operation: "archive_activity", source: "web" });

    const latest = await lastCompanyActivities(sam, [northwind, lumen, atlas], new Date(now));
    assert.equal(latest[northwind]?.type, "call");
    assert.equal(latest[lumen]?.type, "email");
    assert.equal(latest[atlas], undefined);
    assert.equal(activityAgo(latest[northwind].type, latest[northwind].occurredAt, now), "Call 2h ago");
    assert.equal(activityAgo(latest[lumen].type, latest[lumen].occurredAt, now), "Email 1w ago");
    assert.deepEqual(await lastCompanyActivities(outsider, [northwind], new Date(now)), {});
  });
});

describe("card formats", () => {
  it("shows whole amounts, short mixed totals and due tones", () => {
    assert.equal(wholeMoney("12000.40", "GBP"), "£12,000");
    assert.equal(wholeMoney(null, "GBP"), null);
    assert.equal(shortMoney(950, "GBP"), "£950");
    assert.equal(shortMoney(104000, "GBP"), "£104k");
    assert.equal(amountsLabel(mergeAmounts([[{ currency: "GBP", amount: 24000 }], [{ currency: "USD", amount: 8000 }, { currency: "GBP", amount: 3200 }]])), "£27.2k · $8k");
    assert.equal(dueTone("2026-12-01", "2026-12-02"), "overdue");
    assert.equal(dueTone("2026-12-09", "2026-12-02"), "soon");
    assert.equal(dueTone("2026-12-10", "2026-12-02"), "later");
    assert.equal(dueLabel("2026-12-02", "2026-12-02"), "Today");
    assert.equal(dueLabel("2026-12-01", "2026-12-02"), "Yesterday");
  });
});
