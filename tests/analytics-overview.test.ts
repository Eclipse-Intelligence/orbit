import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PipelineTab from "@/components/analytics/pipeline-tab";
import { formatCountDelta, formatCurrencyAmount, formatPercent } from "@/lib/analytics/format";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import { getPipelineAnalytics, resolveAnalyticsMember } from "@/lib/analytics/pipeline";
import { createBoard } from "@/lib/crm/boards";
import { createCompany } from "@/lib/crm/companies";
import { moveRecordsToWorkspace } from "@/lib/crm/move-workspace";
import { createOpportunity, listPipeline, updateOpportunity } from "@/lib/crm/opportunities";
import { stalledDeals } from "@/lib/crm/pipeline-history";
import { scopesForRole } from "@/lib/crm/scopes";
import { createTask } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { createWorkspace } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const DAY = 86_400_000;
const PROVENANCE = { operation: "analytics_overview_test", source: "test" };

async function company(actor: UserActor, name: string) {
  return (await createCompany(actor, { name, domain: `${name.toLowerCase().replace(/\W+/g, "-")}.test` })).body.company.id;
}

async function stagesOf(actor: UserActor) {
  return Object.fromEntries((await listPipeline(actor)).stages.map((item) => [item.name, item.id]));
}

async function shiftHistory(opportunityId: string, days: number) {
  const client = await getAdminPool().connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    const by = [opportunityId, days];
    await client.query("update crm.opportunities set created_at = created_at - make_interval(days => $2), updated_at = updated_at - make_interval(days => $2) where id = $1", by);
    await client.query("update crm.opportunity_stage_entries set entered_at = entered_at - make_interval(days => $2) where opportunity_id = $1", by);
    await client.query("update crm.audit_events set created_at = created_at - make_interval(days => $2) where entity_id = $1", by);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

describe("analytics number formats", () => {
  it("rounds up to millions instead of showing 1000k", () => {
    assert.equal(formatCurrencyAmount(999_950, "GBP", true), "£1m");
    assert.equal(formatCurrencyAmount(999_500, "GBP", true), "£1m");
    assert.equal(formatCurrencyAmount(999_499, "GBP", true), "£999k");
    assert.equal(formatCurrencyAmount(-999_950, "SEK", true), "-1m SEK");
    assert.equal(formatCurrencyAmount(1_250_000, "GBP", true), "£1.3m");
  });

  it("calls a change that rounds to nothing flat", () => {
    const flat = { text: "Flat vs prior", tone: "neutral" };
    assert.deepEqual(formatCountDelta(1001, 1000), flat);
    assert.deepEqual(formatCountDelta(999, 1000), flat);
    assert.deepEqual(formatCountDelta(1010, 1000), { text: "+1% vs prior", tone: "positive" });
    assert.deepEqual(formatCountDelta(900, 1000), { text: "-10% vs prior", tone: "negative" });
  });

  it("never shows a small share as zero", () => {
    assert.equal(formatPercent(0), "0%");
    assert.equal(formatPercent(0.0004), "<0.1%");
    assert.equal(formatPercent(0.0005), "0.1%");
    assert.equal(formatPercent(0.077), "7.7%");
    assert.equal(formatPercent(0.0996), "10%");
  });
});

describe("overview and pipeline analytics", () => {
  let owner: UserActor;
  let sam: UserActor;
  let second: UserActor;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mark@overview.test", "Mark Ridgeon");
    const created = await createWorkspace(owner, { name: "Second" });
    second = { ...owner, workspaceId: created.id, workspaceName: "Second", role: "owner", scopes: scopesForRole("owner") };
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("keeps the real close date when a company moves workspace", async () => {
    const from = await stagesOf(owner);
    const oldCo = await company(owner, "Old Client");
    const deal = async (name: string, companyId: string, path: string[]) => {
      const id = (await createOpportunity(owner, { companyId, name, stageId: from[path[0]], value: 1000, currency: "GBP" })).body.opportunity.id;
      for (const stage of path.slice(1)) await updateOpportunity(owner, id, { stageId: from[stage] });
      return id;
    };
    const ids = [
      await deal("Old win", oldCo, ["New", "Won"]),
      await deal("Old loss", oldCo, ["New", "Lost"]),
      await deal("Started won", oldCo, ["Won"]),
    ];
    for (const id of ids) await shiftHistory(id, 45);
    const recent = await deal("Lost then won", oldCo, ["New", "Lost"]);
    await shiftHistory(recent, 45);
    await updateOpportunity(owner, recent, { stageId: from.Won });
    await shiftHistory(recent, 3);

    const beforeMove = (await getPipelineAnalytics(owner, { range: "30d" })).data;
    assert.deepEqual([beforeMove.wonCount, beforeMove.lostCount], [1, 0]);

    await moveRecordsToWorkspace(owner, { companyIds: [oldCo], workspaceId: second.workspaceId }, PROVENANCE);

    const moved = (await getPipelineAnalytics(second, { range: "30d" })).data;
    assert.deepEqual([moved.wonCount, moved.lostCount], [1, 0]);
    assert.deepEqual([moved.previousWonCount, moved.previousLostCount], [2, 2]);
    const closedOn = moved.trend.find((point) => point.wonCount > 0);
    assert.equal(closedOn?.key, beforeMove.trend.find((point) => point.wonCount > 0)?.key);
  });

  it("counts a win made by the move itself on the day of the move", async () => {
    const openCo = await company(owner, "Open Client");
    const from = await stagesOf(owner);
    const to = await listPipeline(second);
    const id = (await createOpportunity(owner, { companyId: openCo, name: "Open deal", stageId: from.New, value: 10, currency: "GBP" })).body.opportunity.id;
    await shiftHistory(id, 45);
    const earlier = (await getPipelineAnalytics(second, { range: "7d" })).data.wonCount;
    const won = to.stages.find((stage) => stage.isWon)!.id;
    await moveRecordsToWorkspace(owner, { companyIds: [openCo], workspaceId: second.workspaceId, pipelineId: to.id, stageId: won }, PROVENANCE);
    assert.equal((await getPipelineAnalytics(second, { range: "7d" })).data.wonCount, earlier + 1);
  });

  it("matches the win rate card to the stage breakdown for ordinary closes", async () => {
    const stages = await stagesOf(owner);
    const companyId = await company(owner, "Ordinary");
    for (const [index, end] of ["Won", "Lost", "Lost"].entries()) {
      const id = (await createOpportunity(owner, { companyId, name: `Ordinary ${index}`, stageId: stages.New, value: 100, currency: "GBP" })).body.opportunity.id;
      await updateOpportunity(owner, id, { stageId: stages[end] });
      await shiftHistory(id, 2);
      const boundary = (
        await getAdminPool().query<{ at: Date }>(
          "select created_at as at from crm.audit_events where entity_id = $1 and event_type = 'opportunity.stage_changed'",
          [id],
        )
      ).rows[0].at;
      for (const offset of [0, 1]) {
        const { data } = await getPipelineAnalytics(owner, { range: "7d", now: new Date(boundary.getTime() + 7 * DAY + offset) });
        assert.equal(data.wonCount, data.stages.reduce((sum, stage) => sum + stage.outcomes.won, 0));
        assert.equal(data.lostCount, data.stages.reduce((sum, stage) => sum + stage.outcomes.lost, 0));
      }
    }
    const { data } = await getPipelineAnalytics(owner, { range: "30d" });
    assert.deepEqual([data.wonCount, data.lostCount], [1, 2]);
    assert.equal(data.winRate, 0.333);
    assert.equal(data.stages.find((stage) => stage.name === "New")?.conversionToWon, data.winRate);
  });

  it("keeps last period's win rate when its opportunities are reopened or archived later", async () => {
    const actor = await createUser("mark@previous.test", "Mark Ridgeon");
    const stages = await stagesOf(actor);
    const companyId = await company(actor, "Previous");
    const closed = async (end: string) => {
      const id = (await createOpportunity(actor, { companyId, name: end, stageId: stages.New, value: 100, currency: "GBP" })).body.opportunity.id;
      await updateOpportunity(actor, id, { stageId: stages[end] });
      await shiftHistory(id, 45);
      return id;
    };
    const won = await closed("Won");
    const lost = await closed("Lost");
    const previous = async () => {
      const { data } = await getPipelineAnalytics(actor, { range: "30d" });
      return [data.previousWonCount, data.previousLostCount, data.previousWinRate, data.previousWonValue[0]?.amount];
    };
    assert.deepEqual(await previous(), [1, 1, 0.5, 100]);
    await updateOpportunity(actor, won, { stageId: stages.New });
    assert.deepEqual(await previous(), [1, 1, 0.5, 100]);
    await getAdminPool().query("update crm.opportunities set archived_at = now() where id = $1", [lost]);
    assert.deepEqual(await previous(), [1, 1, 0.5, 100]);
    await getAdminPool().query("update crm.opportunities set archived_at = now() - interval '40 days' where id = $1", [lost]);
    assert.deepEqual(await previous(), [1, 0, 1, 100]);
  });

  it("never calls cards in a board's last column stalled, and shows no sales figures for a board", async () => {
    const board = await createBoard(owner, { name: "Delivery" });
    const stages = (await getPipelineAnalytics(owner, { pipelineId: board.id })).data.stages;
    for (const stage of [stages[0], stages[stages.length - 1]]) {
      const companyId = await company(owner, `Card in ${stage.name}`);
      const id = (await createOpportunity(owner, { companyId, name: stage.name, pipelineId: board.id, stageId: stage.stageId })).body.opportunity.id;
      await shiftHistory(id, 20);
    }
    const { data } = await getPipelineAnalytics(owner, { pipelineId: board.id });
    assert.deepEqual(data.stalled.map((deal) => deal.name), [stages[0].name]);
    assert.equal(data.stalledCount, 1);
    assert.equal(data.stages[data.stages.length - 1].outcomes.stalled, 0);
    const html = renderToStaticMarkup(createElement(PipelineTab, { data, onSelectPipeline: () => undefined }));
    for (const label of ["Win rate", "Median sales cycle", "Stage conversion to won", ">Won<", ">Lost<"]) assert.ok(!html.includes(label), label);
    const sales = (await getPipelineAnalytics(owner)).data;
    assert.ok(renderToStaticMarkup(createElement(PipelineTab, { data: sales, onSelectPipeline: () => undefined })).includes("Win rate"));
  });

  it("counts every stalled opportunity and lists the first 50", async () => {
    const stages = await stagesOf(owner);
    const companyId = await company(owner, "Quiet");
    for (let index = 0; index < 53; index += 1) {
      const id = (await createOpportunity(owner, { companyId, name: `Quiet ${index}`, stageId: stages.New })).body.opportunity.id;
      await shiftHistory(id, 20);
    }
    const { data } = await getPipelineAnalytics(owner);
    assert.equal(data.stalled.length, 50);
    assert.equal(data.stalledCount, 53);
    assert.equal(data.stages.reduce((sum, stage) => sum + stage.outcomes.stalled, 0), 53);
    assert.match(data.stalled[0].reason, /no task due/);
    const overview = (await getOverviewAnalytics(owner)).data;
    assert.equal(overview.pipeline.stalledCount, 53);
    assert.match(overview.attention.find((item) => item.kind === "opportunity")!.signal, /^20d quiet in New, no task due$/);
    assert.equal((await stalledDeals(owner)).length, 50);
    await getAdminPool().query("update crm.opportunities set archived_at = now() where company_id = $1", [companyId]);
  });

  it("says nothing about tasks when looking beyond your own opportunities", async () => {
    const admin = getAdminPool();
    const samId = (
      await admin.query<{ id: string }>("select private.create_local_user('sam@overview.test', 'password-123', 'Sam Patel') as id")
    ).rows[0].id;
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, samId]);
    sam = { ...owner, userId: samId, email: "sam@overview.test", fullName: "Sam Patel", role: "member", scopes: scopesForRole("member") };
    const stages = await stagesOf(owner);
    const due = new Date(Date.now() + 2 * DAY).toISOString();
    for (const [actor, name] of [[sam, "Sam busy"], [owner, "Mark busy"], [owner, "Mark quiet"]] as const) {
      const companyId = await company(actor, name);
      const id = (await createOpportunity(actor, { companyId, name, stageId: stages.New, ownerId: actor.userId })).body.opportunity.id;
      await shiftHistory(id, 20);
      if (name.endsWith("busy")) await createTask(actor, { title: `Call ${name}`, dueAt: due, opportunityId: id, companyId });
    }
    const namesFor = async (actor: UserActor, member?: string) => {
      const { data } = await getPipelineAnalytics(actor, { member });
      assert.equal(data.stalledCount, data.stages.reduce((sum, stage) => sum + stage.outcomes.stalled, 0));
      const signals = (await getOverviewAnalytics(actor, { member })).data.attention.map((item) => item.signal);
      return { names: data.stalled.map((item) => item.name).sort(), text: [...data.stalled.map((item) => item.reason), ...signals].join(" ") };
    };
    const mine = await namesFor(owner);
    assert.deepEqual(mine.names, ["Mark quiet"]);
    assert.match(mine.text, /no task due/);
    assert.deepEqual((await namesFor(sam)).names, []);
    const all = await namesFor(owner, "all");
    assert.deepEqual(all.names, ["Mark busy", "Mark quiet", "Sam busy"]);
    assert.doesNotMatch(all.text, /task/);
    const forSam = await namesFor(owner, samId);
    assert.deepEqual(forSam.names, ["Sam busy"]);
    assert.doesNotMatch(forSam.text, /task/);
    assert.match(forSam.text, /20d quiet in New/);
  });

  it("carries only a person the viewer may filter by", async () => {
    assert.equal(await resolveAnalyticsMember(owner, undefined), "me");
    assert.equal(await resolveAnalyticsMember(owner, "all"), "all");
    assert.equal(await resolveAnalyticsMember(owner, sam.userId), sam.userId);
    assert.equal(await resolveAnalyticsMember(owner, owner.userId), "me");
    assert.equal(await resolveAnalyticsMember(owner, "00000000-0000-4000-8000-000000000000"), "me");
    assert.equal(await resolveAnalyticsMember(sam, "all"), "me");
    assert.equal(await resolveAnalyticsMember(second, "all"), "me");
  });

  it("names the pipeline on Overview only when there is more than one sales pipeline", async () => {
    assert.equal((await getOverviewAnalytics(owner)).data.pipeline.name, null);
    await createBoard(owner, { name: "Hiring" });
    assert.equal((await getOverviewAnalytics(owner)).data.pipeline.name, null);
    const admin = getAdminPool();
    await admin.query("insert into crm.pipelines (workspace_id, name, is_default, kind) values ($1, 'Partnerships', false, 'sales')", [owner.workspaceId]);
    const standard = await admin.query<{ name: string }>("select name from crm.pipelines where workspace_id = $1 and is_default", [owner.workspaceId]);
    assert.equal((await getOverviewAnalytics(owner)).data.pipeline.name, standard.rows[0].name);
  });
});
