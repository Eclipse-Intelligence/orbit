import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import { getPipelineAnalytics } from "@/lib/analytics/pipeline";
import { getProposalAnalytics } from "@/lib/analytics/proposals";
import { parseAnalyticsRange, parseAnalyticsTab } from "@/lib/analytics/scope";
import { createBoard } from "@/lib/crm/boards";
import { saveBusinessDetails } from "@/lib/crm/business-details";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity, listPipeline, updateOpportunity } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createTemplate, updateTemplate } from "@/lib/proposals/catalogue";
import { countersignDocument, createDocument, sendDocument } from "@/lib/proposals/documents";
import { clientDecline, clientSign, openDocument, publicFile, recordReading } from "@/lib/proposals/public";
import { addStep, updateStep } from "@/lib/proposals/steps";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const DAY = 86_400_000;
const HOUR = 3_600_000;

function tokenOf(url: string) {
  return url.split("/p/")[1];
}

async function setOpportunityTimes(
  id: string,
  createdAt: Date,
  stageEntryTimes: Date[],
) {
  const client = await getAdminPool().connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    await client.query("update crm.opportunities set created_at = $2, updated_at = $3 where id = $1", [
      id,
      createdAt,
      stageEntryTimes[stageEntryTimes.length - 1] ?? createdAt,
    ]);
    const entries = await client.query<{ id: string }>(
      "select id from crm.opportunity_stage_entries where opportunity_id = $1 order by entered_at, id",
      [id],
    );
    for (let i = 0; i < Math.min(entries.rows.length, stageEntryTimes.length); i += 1) {
      await client.query("update crm.opportunity_stage_entries set entered_at = $2 where id = $1", [
        entries.rows[i].id,
        stageEntryTimes[i],
      ]);
    }
    const audits = await client.query<{ id: string }>(
      "select id from crm.audit_events where entity_id = $1 and event_type = 'opportunity.stage_changed' order by created_at, id",
      [id],
    );
    const changeTimes = stageEntryTimes.slice(1);
    for (let i = 0; i < Math.min(audits.rows.length, changeTimes.length); i += 1) {
      await client.query("update crm.audit_events set created_at = $2 where id = $1", [
        audits.rows[i].id,
        changeTimes[i],
      ]);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

describe("analytics", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const agoDays = (days: number) => new Date(now.getTime() - days * DAY);

  let owner: UserActor;
  let member: UserActor;
  let outsider: UserActor;
  let boardId: string;

  before(async () => {
    process.env.SITE_URL = "https://orbit.test";
    await resetDatabase();

    owner = await createUser("mark@analytics.test", "Mark Ridgeon");
    await saveBusinessDetails(owner, { name: "Eclipse" }, { operation: "analytics_test", source: "web" });

    const admin = getAdminPool();
    const samId = (
      await admin.query<{ id: string }>(
        "select private.create_local_user('sam@analytics.test', 'password-123', 'Sam Patel') as id",
      )
    ).rows[0].id;
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [
      owner.workspaceId,
      samId,
    ]);
    member = {
      ...owner,
      userId: samId,
      email: "sam@analytics.test",
      fullName: "Sam Patel",
      role: "member",
      scopes: scopesForRole("member"),
    };

    outsider = await createUser("outsider@other.test", "Other Owner");

    const pipeline = await listPipeline(owner);
    const stage = Object.fromEntries(pipeline.stages.map((item) => [item.name, item.id]));

    const acme = (await createCompany(owner, { name: "Acme Corp", domain: "acme.test" })).body.company.id;
    const acmeContact = (
      await createContact(owner, {
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@acme.test",
        companyId: acme,
      })
    ).body.contact.id;

    const north = (await createCompany(owner, { name: "Northbridge", domain: "northbridge.test" })).body.company.id;

    const samCo = (await createCompany(member, { name: "Sam Client", domain: "samclient.test" })).body.company.id;
    const samContact = (
      await createContact(member, {
        firstName: "Priya",
        lastName: "Shah",
        email: "priya@samclient.test",
        companyId: samCo,
      })
    ).body.contact.id;

    const outCo = (await createCompany(outsider, { name: "Outsider Inc", domain: "outsider.test" })).body.company.id;

    const markWon = (
      await createOpportunity(owner, {
        companyId: acme,
        name: "Acme Retainer",
        stageId: stage.New,
        value: 20000,
        currency: "GBP",
        source: "Meta Lead Ad",
        ownerId: owner.userId,
      })
    ).body.opportunity;
    await updateOpportunity(owner, markWon.id, { stageId: stage.Working });
    await updateOpportunity(owner, markWon.id, { stageId: stage.Won });
    await setOpportunityTimes(markWon.id, agoDays(20), [agoDays(20), agoDays(15), agoDays(5)]);

    const markOpenGbp = (
      await createOpportunity(owner, {
        companyId: north,
        name: "Northbridge Platform",
        stageId: stage.Working,
        value: 10000,
        currency: "GBP",
        probability: 50,
        source: "Referral",
        ownerId: owner.userId,
      })
    ).body.opportunity;
    await setOpportunityTimes(markOpenGbp.id, agoDays(12), [agoDays(12)]);

    const markOpenUsd = (
      await createOpportunity(owner, {
        companyId: acme,
        name: "Acme US Expansion",
        stageId: stage.Proposal,
        value: 15000,
        currency: "USD",
        probability: 80,
        source: "Referral",
        ownerId: owner.userId,
      })
    ).body.opportunity;
    await setOpportunityTimes(markOpenUsd.id, agoDays(2), [agoDays(2)]);

    const markPrevLost = (
      await createOpportunity(owner, {
        companyId: north,
        name: "Old Pilot",
        stageId: stage.New,
        value: 8000,
        currency: "GBP",
        ownerId: owner.userId,
      })
    ).body.opportunity;
    await updateOpportunity(owner, markPrevLost.id, { stageId: stage.Lost });
    await setOpportunityTimes(markPrevLost.id, agoDays(50), [agoDays(50), agoDays(40)]);

    const samWon = (
      await createOpportunity(member, {
        companyId: samCo,
        name: "Sam Enterprise Deal",
        stageId: stage.New,
        value: 30000,
        currency: "GBP",
        source: "Outbound",
        ownerId: member.userId,
      })
    ).body.opportunity;
    await updateOpportunity(member, samWon.id, { stageId: stage.Won });
    await setOpportunityTimes(samWon.id, agoDays(10), [agoDays(10), agoDays(3)]);

    const outPipeline = await listPipeline(outsider);
    const outWonStage = outPipeline.stages.find((item) => item.isWon)!.id;
    const outDeal = (
      await createOpportunity(outsider, {
        companyId: outCo,
        name: "Secret Outsider Deal",
        stageId: outWonStage,
        value: 999999,
        currency: "GBP",
        ownerId: outsider.userId,
      })
    ).body.opportunity;
    await setOpportunityTimes(outDeal.id, agoDays(5), [agoDays(5)]);

    const board = await createBoard(owner, { name: "Partner Board" });
    boardId = board.id;

    const template = await createTemplate(owner, {
      name: "Retainer Template",
      kind: "proposal",
    });
    await updateTemplate(owner, template.id, {
      status: "active",
      blocks: [
        { id: "t1", type: "tab", label: "Overview" },
        { id: "p1", type: "section", heading: "Overview", body: "Overview copy" },
        { id: "t2", type: "tab", label: "Pricing" },
        { id: "pr1", type: "pricing", heading: "Investment" },
      ],
    });

    const propSignedId = await createDocument(owner, {
      templateId: template.id,
      title: "Acme Signed Proposal",
      companyId: acme,
      contactId: acmeContact,
      opportunityId: markWon.id,
      currency: "GBP",
      items: [{ productId: null, name: "Retainer", description: "", billing: "one_off", unitPrice: 20000, quantity: 1 }],
    });
    const steps = await addStep(owner, propSignedId, { title: "Kick-off call", side: "us" });
    await updateStep(owner, steps[0].id, { done: true });
    const signedSent = await sendDocument(owner, propSignedId, { email: false });
    const signedToken = tokenOf(signedSent.url);
    const signedView = await openDocument(signedToken, { track: true, ip: "198.51.100.10" });
    assert.ok(signedView);
    await recordReading(signedToken, { tabs: { Pricing: 180, Overview: 60 } }, { ip: "198.51.100.10" });
    await publicFile(signedToken, "issued", { track: true });
    await clientSign(
      signedToken,
      { name: "Jane Doe", signatureText: "Jane Doe", agree: true, hash: signedView.hash },
      { ip: "198.51.100.10" },
    );
    await countersignDocument(owner, propSignedId, { signatureText: "Mark Ridgeon" });
    await admin.query(
      `update crm.documents
       set sent_at = $2, first_viewed_at = $3, last_viewed_at = $3, client_signed_at = $4, completed_at = $4
       where id = $1`,
      [propSignedId, agoDays(8), new Date(agoDays(8).getTime() + 2 * HOUR), agoDays(5)],
    );
    await admin.query("update crm.document_events set occurred_at = $2 where document_id = $1", [
      propSignedId,
      agoDays(7),
    ]);

    const propHotId = await createDocument(owner, {
      templateId: template.id,
      title: "Northbridge Hot Proposal",
      companyId: acme,
      contactId: acmeContact,
      opportunityId: markOpenUsd.id,
      currency: "GBP",
      items: [{ productId: null, name: "Platform", description: "", billing: "one_off", unitPrice: 10000, quantity: 1 }],
    });
    const hotSent = await sendDocument(owner, propHotId, { email: false });
    const hotToken = tokenOf(hotSent.url);
    await openDocument(hotToken, { track: true, ip: "198.51.100.20" });
    await openDocument(hotToken, { track: true, ip: "198.51.100.21" });
    await recordReading(hotToken, { tabs: { Pricing: 90, Overview: 30 } }, { ip: "198.51.100.20" });
    await admin.query(
      "update crm.documents set sent_at = $2, first_viewed_at = $3, last_viewed_at = $4 where id = $1",
      [propHotId, agoDays(4), new Date(agoDays(4).getTime() + 4 * HOUR), agoDays(1)],
    );
    await admin.query("update crm.document_events set occurred_at = $2 where document_id = $1", [
      propHotId,
      agoDays(1),
    ]);

    const samPropId = await createDocument(member, {
      templateId: template.id,
      title: "Sam Declined Proposal",
      companyId: samCo,
      contactId: samContact,
      opportunityId: samWon.id,
      currency: "GBP",
      items: [{ productId: null, name: "Audit", description: "", billing: "one_off", unitPrice: 5000, quantity: 1 }],
    });
    const samSent = await sendDocument(member, samPropId, { email: false });
    const samToken = tokenOf(samSent.url);
    const samView = await openDocument(samToken, { track: true, ip: "198.51.100.30" });
    assert.ok(samView);
    await recordReading(samToken, { tabs: { Pricing: 40 } }, { ip: "198.51.100.30" });
    await clientDecline(samToken, { reason: "Budget frozen", hash: samView.hash }, { ip: "198.51.100.30" });
    await admin.query(
      "update crm.documents set sent_at = $2, first_viewed_at = $3, last_viewed_at = $3, declined_at = $4 where id = $1",
      [samPropId, agoDays(6), new Date(agoDays(6).getTime() + 3 * HOUR), agoDays(4)],
    );
    await admin.query("update crm.document_events set occurred_at = $2 where document_id = $1", [
      samPropId,
      agoDays(5),
    ]);
  });

  useServerlessPool();

  after(async () => {
    await getPool().end();
  });

  it("parses tabs and ranges safely with defaults", () => {
    assert.equal(parseAnalyticsTab("pipeline"), "pipeline");
    assert.equal(parseAnalyticsTab("proposals"), "proposals");
    assert.equal(parseAnalyticsTab("unknown"), "overview");
    assert.equal(parseAnalyticsRange("7d"), "7d");
    assert.equal(parseAnalyticsRange("quarter"), "quarter");
    assert.equal(parseAnalyticsRange("ytd"), "ytd");
    assert.equal(parseAnalyticsRange("invalid"), "30d");
  });

  it("isolates standard members strictly to their own opportunities and proposals even if member filter is tampered", async () => {
    const pipeline = await getPipelineAnalytics(member, { range: "30d", member: "all", now });
    assert.equal(pipeline.data.scope.canFilterMembers, false);
    assert.equal(pipeline.data.scope.ownerId, member.userId);
    assert.equal(pipeline.data.scope.memberFilter, "me");
    assert.equal(pipeline.data.wonCount, 1);
    assert.deepEqual(pipeline.data.wonValue, [{ currency: "GBP", amount: 30000 }]);
    assert.equal(pipeline.data.openCount, 0);

    const tampered = await getPipelineAnalytics(member, { range: "30d", member: owner.userId, now });
    assert.equal(tampered.data.scope.ownerId, member.userId);
    assert.equal(tampered.data.wonCount, 1);
    assert.deepEqual(tampered.data.wonValue, [{ currency: "GBP", amount: 30000 }]);

    const proposals = await getProposalAnalytics(member, { range: "30d", member: owner.userId, now });
    assert.equal(proposals.data.scope.ownerId, member.userId);
    assert.equal(proposals.data.sentCount, 1);
    assert.equal(proposals.data.declinedCount, 1);
    assert.equal(proposals.data.signedCount, 0);
    assert.deepEqual(
      proposals.data.documents.map((item) => item.title),
      ["Sam Declined Proposal"],
    );
  });

  it("lets workspace owners default to their own data, switch to all workspace or a colleague, and never leak another workspace", async () => {
    const own = await getPipelineAnalytics(owner, { range: "30d", now });
    assert.equal(own.data.scope.canFilterMembers, true);
    assert.equal(own.data.scope.memberFilter, "me");
    assert.equal(own.data.wonCount, 1);
    assert.deepEqual(own.data.wonValue, [{ currency: "GBP", amount: 20000 }]);
    assert.equal(own.data.openCount, 2);
    assert.deepEqual(own.data.openValue, [
      { currency: "GBP", amount: 10000 },
      { currency: "USD", amount: 15000 },
    ]);
    assert.deepEqual(own.data.weightedValue, [
      { currency: "GBP", amount: 5000 },
      { currency: "USD", amount: 12000 },
    ]);
    assert.equal(own.data.medianCycleDays, 15);
    assert.equal(own.data.previousLostCount, 1);
    assert.equal(own.data.previousWinRate, 0);
    assert.equal(own.data.stalled.length, 1);
    assert.equal(own.data.stalled[0].name, "Northbridge Platform");

    const all = await getPipelineAnalytics(owner, { range: "30d", member: "all", now });
    assert.equal(all.data.scope.memberFilter, "all");
    assert.equal(all.data.scope.ownerId, null);
    assert.equal(all.data.wonCount, 2);
    assert.deepEqual(all.data.wonValue, [{ currency: "GBP", amount: 50000 }]);

    const forSam = await getPipelineAnalytics(owner, { range: "30d", member: member.userId, now });
    assert.equal(forSam.data.scope.ownerId, member.userId);
    assert.equal(forSam.data.wonCount, 1);
    assert.deepEqual(forSam.data.wonValue, [{ currency: "GBP", amount: 30000 }]);

    const crossWorkspace = await getPipelineAnalytics(owner, { range: "30d", member: outsider.userId, now });
    assert.equal(crossWorkspace.data.scope.ownerId, owner.userId);
    assert.equal(crossWorkspace.data.wonCount, 1);

    const singleMemberWorkspace = await getPipelineAnalytics(outsider, { range: "30d", now });
    assert.equal(singleMemberWorkspace.data.scope.canFilterMembers, false);
    assert.equal(singleMemberWorkspace.data.wonCount, 1);

    const customBoard = await getPipelineAnalytics(owner, { range: "30d", pipelineId: boardId, now });
    assert.equal(customBoard.data.selectedPipeline?.id, boardId);
    assert.equal(customBoard.data.openCount, 0);
  });

  it("computes proposal funnel, latency, per-tab dwell time and hot proposals accurately", async () => {
    const own = await getProposalAnalytics(owner, { range: "30d", now });
    assert.equal(own.data.sentCount, 2);
    assert.equal(own.data.openedCount, 2);
    assert.equal(own.data.signedCount, 1);
    assert.equal(own.data.completedCount, 1);
    assert.equal(own.data.openRate, 1);
    assert.equal(own.data.signRate, 0.5);
    assert.equal(own.data.medianHoursToOpen, 3);
    assert.equal(own.data.medianDaysToSign, 3);
    assert.equal(own.data.pdfDownloads, 1);
    assert.equal(own.data.stepsDone, 1);
    assert.equal(own.data.stepsTotal, 1);

    const pricingTab = own.data.tabDwell.find((item) => item.label === "Pricing");
    assert.ok(pricingTab);
    assert.equal(pricingTab.totalSeconds, 270);
    assert.equal(pricingTab.averageSeconds, 135);
    assert.equal(pricingTab.signedAverageSeconds, 180);
    assert.equal(pricingTab.unsignedAverageSeconds, 90);

    const overviewTab = own.data.tabDwell.find((item) => item.label === "Overview");
    assert.ok(overviewTab);
    assert.equal(overviewTab.averageSeconds, 45);
    assert.equal(overviewTab.signedAverageSeconds, 60);
    assert.equal(overviewTab.unsignedAverageSeconds, 30);

    assert.equal(own.data.hotProposals.length, 1);
    assert.equal(own.data.hotProposals[0].title, "Northbridge Hot Proposal");

    const all = await getProposalAnalytics(owner, { range: "30d", member: "all", now });
    assert.equal(all.data.sentCount, 3);
    assert.equal(all.data.declinedCount, 1);
    assert.equal(all.data.signedCount, 1);
  });

  it("combines pipeline and proposals into overview with actionable attention items", async () => {
    const overview = await getOverviewAnalytics(owner, { range: "30d", now });
    assert.equal(overview.data.pipeline.wonCount, 1);
    assert.equal(overview.data.pipeline.stalledCount, 1);
    assert.equal(overview.data.proposals.sentCount, 2);
    assert.equal(overview.data.proposals.hotCount, 1);
    assert.deepEqual(
      overview.data.attention.map((item) => [item.kind, item.title]),
      [
        ["proposal", "Northbridge Hot Proposal"],
        ["opportunity", "Northbridge Platform"],
      ],
    );
  });
});
