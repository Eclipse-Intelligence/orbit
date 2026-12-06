import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getCampaignAnalytics, parseCampaignChannelFilter } from "@/lib/analytics/campaigns";
import { getGrowthAnalytics } from "@/lib/analytics/growth";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import { parseAnalyticsTab } from "@/lib/analytics/scope";
import { createActivity } from "@/lib/crm/activities";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe("analytics phase 2 (campaigns and growth)", () => {
  let owner: UserActor;
  let member: UserActor;
  let outsider: UserActor;
  const now = new Date("2026-12-06T12:00:00Z");

  function agoDays(days: number) {
    return new Date(now.getTime() - days * DAY);
  }

  before(async () => {
    await resetDatabase();
    owner = await createUser("mark@analytics2.test", "Mark Ridgeon");
    const admin = getAdminPool();
    const samId = (
      await admin.query<{ id: string }>(
        "select private.create_local_user('sam@analytics2.test', 'password-123', 'Sam Patel') as id",
      )
    ).rows[0].id;
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [
      owner.workspaceId,
      samId,
    ]);
    member = {
      ...owner,
      userId: samId,
      email: "sam@analytics2.test",
      fullName: "Sam Patel",
      role: "member",
      scopes: scopesForRole("member"),
    };
    outsider = await createUser("outsider@analytics2.test", "Outsider Owner");

    const pipeline = await listPipeline(owner);
    const stage = Object.fromEntries(pipeline.stages.map((item) => [item.name, item.id]));

    const markCo1 = (
      await createCompany(owner, {
        name: "Alpha Labs",
        domain: "alphalabs.test",
        lifecycle: "prospect",
        source: "HeyReach",
        ownerId: owner.userId,
      })
    ).body.company.id;
    const markCo2 = (
      await createCompany(owner, {
        name: "Beta Media",
        domain: "betamedia.test",
        lifecycle: "customer",
        source: "Referral",
        ownerId: owner.userId,
      })
    ).body.company.id;
    const samCo = (
      await createCompany(member, {
        name: "Gamma Cloud",
        domain: "gammacloud.test",
        lifecycle: "lead",
        source: "Outbound",
        ownerId: member.userId,
      })
    ).body.company.id;
    const unassignedCo = (
      await createCompany(owner, {
        name: "Agent Discovered Co",
        domain: "agentco.test",
        lifecycle: "lead",
        source: "Meta Lead Ad",
      })
    ).body.company.id;

    await admin.query(
      "update crm.companies set enriched_at = $2, brand = '{}'::jsonb, health = 'healthy', created_at = $2 where id = $1",
      [markCo1, agoDays(10)],
    );
    await admin.query(
      "update crm.companies set enriched_at = $2, brand = '{}'::jsonb, health = 'watch', created_at = $3 where id = $1",
      [markCo2, agoDays(5), agoDays(40)],
    );
    await admin.query("update crm.companies set created_at = $2 where id = $1", [samCo, agoDays(8)]);
    await admin.query(
      "update crm.companies set owner_id = null, created_by_user_id = null, created_at = $2 where id = $1",
      [unassignedCo, agoDays(6)],
    );

    const markContact1 = (
      await createContact(owner, {
        firstName: "Alice",
        lastName: "Brown",
        email: "alice@alphalabs.test",
        companyId: markCo1,
        ownerId: owner.userId,
      })
    ).body.contact.id;
    const markContact2 = (
      await createContact(owner, {
        firstName: "Ben",
        lastName: "Cole",
        email: "ben@betamedia.test",
        companyId: markCo2,
        ownerId: owner.userId,
      })
    ).body.contact.id;
    const samContact = (
      await createContact(member, {
        firstName: "Nadia",
        lastName: "Khan",
        email: "nadia@gammacloud.test",
        companyId: samCo,
        ownerId: member.userId,
      })
    ).body.contact.id;

    await admin.query("update crm.contacts set created_at = $2 where id = $1", [markContact1, agoDays(9)]);
    await admin.query("update crm.contacts set created_at = $2 where id = $1", [markContact2, agoDays(42)]);
    await admin.query("update crm.contacts set created_at = $2 where id = $1", [samContact, agoDays(7)]);

    const markOppAfterTouch = (
      await createOpportunity(owner, {
        companyId: markCo1,
        primaryContactId: markContact1,
        name: "Alpha Retainer",
        stageId: stage.Working,
        value: 18000,
        currency: "GBP",
        ownerId: owner.userId,
      })
    ).body.opportunity.id;
    await admin.query("update crm.opportunities set created_at = $2 where id = $1", [markOppAfterTouch, agoDays(5)]);

    const markOppBeforeTouch = (
      await createOpportunity(owner, {
        companyId: markCo1,
        primaryContactId: markContact1,
        name: "Pre-existing Alpha Deal",
        stageId: stage.New,
        value: 99000,
        currency: "GBP",
        ownerId: owner.userId,
      })
    ).body.opportunity.id;
    await admin.query("update crm.opportunities set created_at = $2 where id = $1", [markOppBeforeTouch, agoDays(25)]);

    const samOpp = (
      await createOpportunity(member, {
        companyId: samCo,
        primaryContactId: samContact,
        name: "Gamma Pilot",
        stageId: stage.Won,
        value: 12000,
        currency: "GBP",
        ownerId: member.userId,
      })
    ).body.opportunity.id;
    await admin.query("update crm.opportunities set created_at = $2 where id = $1", [samOpp, agoDays(4)]);

    await createActivity(owner, {
      type: "meeting",
      title: "Alpha discovery call",
      companyId: markCo1,
      occurredAt: agoDays(6).toISOString(),
    });
    await createActivity(owner, {
      type: "note",
      title: "Alpha brief notes",
      companyId: markCo1,
      occurredAt: agoDays(4).toISOString(),
    });
    await createActivity(owner, {
      type: "email",
      title: "Email that must be excluded from analytics",
      companyId: markCo1,
      occurredAt: agoDays(3).toISOString(),
    });
    await createActivity(owner, {
      type: "call",
      title: "Prior period call",
      companyId: markCo2,
      occurredAt: agoDays(38).toISOString(),
    });
    await createActivity(member, {
      type: "research",
      title: "Sam research note",
      companyId: samCo,
      occurredAt: agoDays(5).toISOString(),
    });
    await createActivity(member, {
      type: "email",
      title: "Sam email excluded",
      companyId: samCo,
      occurredAt: agoDays(2).toISOString(),
    });

    await admin.query(
      `insert into crm.campaign_senders (workspace_id, provider, external_id, name, email, user_id)
       values ($1, 'heyreach', 'hr-mark', 'Mark LinkedIn', 'mark@analytics2.test', $2),
              ($1, 'heyreach', 'hr-sam', 'Sam LinkedIn', 'sam@analytics2.test', $3)`,
      [owner.workspaceId, owner.userId, member.userId],
    );

    const liCampaignId = (
      await admin.query<{ id: string }>(
        `insert into crm.campaigns (workspace_id, provider, channel, external_id, name, status, sender_ids)
         values ($1, 'heyreach', 'linkedin', 'camp-li-1', 'Agency Founders LinkedIn', 'active', array['hr-mark', 'hr-sam'])
         returning id`,
        [owner.workspaceId],
      )
    ).rows[0].id;

    const emailCampaignId = (
      await admin.query<{ id: string }>(
        `insert into crm.campaigns (workspace_id, provider, channel, external_id, name, status, sender_ids)
         values ($1, 'smartlead', 'email', 'camp-em-1', 'Q4 Cold Email', 'active', '{}')
         returning id`,
        [owner.workspaceId],
      )
    ).rows[0].id;

    const outsiderCampaignId = (
      await admin.query<{ id: string }>(
        `insert into crm.campaigns (workspace_id, provider, channel, external_id, name, status, sender_ids)
         values ($1, 'heyreach', 'linkedin', 'camp-out-1', 'Secret Outsider Campaign', 'active', array['hr-out'])
         returning id`,
        [outsider.workspaceId],
      )
    ).rows[0].id;

    const pMarkLi1 = (
      await admin.query<{ id: string }>(
        `insert into crm.campaign_prospects (workspace_id, campaign_id, contact_id, sender_id, state, category, replied_at, lead)
         values ($1, $2, $3, 'hr-mark', 'pushed', 'Interested', $4, '{"firstName":"Alice","lastName":"Brown"}'::jsonb)
         returning id`,
        [owner.workspaceId, liCampaignId, markContact1, agoDays(7)],
      )
    ).rows[0].id;

    const pMarkLi2 = (
      await admin.query<{ id: string }>(
        `insert into crm.campaign_prospects (workspace_id, campaign_id, sender_id, state, lead)
         values ($1, $2, 'hr-mark', 'pushed', '{"firstName":"Chris","lastName":"Ward","companyName":"Ward Co"}'::jsonb)
         returning id`,
        [owner.workspaceId, liCampaignId],
      )
    ).rows[0].id;

    const pSamLi = (
      await admin.query<{ id: string }>(
        `insert into crm.campaign_prospects (workspace_id, campaign_id, contact_id, sender_id, state, category, replied_at, lead)
         values ($1, $2, $3, 'hr-sam', 'pushed', 'Meeting booked', $4, '{"firstName":"Nadia","lastName":"Khan"}'::jsonb)
         returning id`,
        [owner.workspaceId, liCampaignId, samContact, agoDays(6)],
      )
    ).rows[0].id;

    const pMarkEm = (
      await admin.query<{ id: string }>(
        `insert into crm.campaign_prospects (workspace_id, campaign_id, contact_id, email, state, lead, added_by_user_id)
         values ($1, $2, $3, 'ben@betamedia.test', 'pushed', '{"firstName":"Ben","lastName":"Cole"}'::jsonb, $4)
         returning id`,
        [owner.workspaceId, emailCampaignId, markContact2, owner.userId],
      )
    ).rows[0].id;

    const pSamEm = (
      await admin.query<{ id: string }>(
        `insert into crm.campaign_prospects (workspace_id, campaign_id, email, state, lead, added_by_user_id)
         values ($1, $2, 'lead@samemail.test', 'pushed', '{"firstName":"SamLead","lastName":"One"}'::jsonb, $3)
         returning id`,
        [owner.workspaceId, emailCampaignId, member.userId],
      )
    ).rows[0].id;

    const pOut = (
      await admin.query<{ id: string }>(
        `insert into crm.campaign_prospects (workspace_id, campaign_id, sender_id, state, lead)
         values ($1, $2, 'hr-out', 'pushed', '{"firstName":"Secret","lastName":"Lead"}'::jsonb)
         returning id`,
        [outsider.workspaceId, outsiderCampaignId],
      )
    ).rows[0].id;

    await admin.query(
      `insert into crm.campaign_events (workspace_id, campaign_id, prospect_id, kind, occurred_at, dedupe_key)
       values
         ($1, $2, $3, 'profile_viewed', $9, 'k1'),
         ($1, $2, $3, 'invite_sent', $10, 'k2'),
         ($1, $2, $3, 'invite_accepted', $11, 'k3'),
         ($1, $2, $3, 'replied', $12, 'k4'),
         ($1, $2, $4, 'invite_sent', $10, 'k5'),
         ($1, $2, $5, 'invite_sent', $10, 'k6'),
         ($1, $2, $5, 'invite_accepted', $11, 'k7'),
         ($1, $2, $5, 'replied', $13, 'k8'),
         ($1, $6, $7, 'sent', $10, 'k9'),
         ($1, $6, $7, 'opened', $11, 'k10'),
         ($1, $6, $8, 'sent', $10, 'k11'),
         ($1, $6, $8, 'bounced', $11, 'k12')`,
      [
        owner.workspaceId,
        liCampaignId,
        pMarkLi1,
        pMarkLi2,
        pSamLi,
        emailCampaignId,
        pMarkEm,
        pSamEm,
        agoDays(11),
        agoDays(10),
        agoDays(8),
        agoDays(7),
        agoDays(6),
      ],
    );

    await admin.query(
      `insert into crm.campaign_events (workspace_id, campaign_id, prospect_id, kind, occurred_at, dedupe_key)
       values ($1, $2, $3, 'invite_sent', $4, 'out-1')`,
      [outsider.workspaceId, outsiderCampaignId, pOut, agoDays(5)],
    );

    await admin.query(
      `insert into crm.campaign_messages (workspace_id, campaign_id, prospect_id, channel, direction, body, sent_at, from_address)
       values
         ($1, $2, $3, 'linkedin', 'outbound', 'Hi Alice, quick question', $8, null),
         ($1, $2, $3, 'linkedin', 'inbound', 'Sure, let us chat next week', $9, null),
         ($1, $2, $4, 'linkedin', 'outbound', 'Hi Nadia', $8, null),
         ($1, $2, $4, 'linkedin', 'inbound', 'Sounds good', $9, null),
         ($1, $5, $6, 'email', 'outbound', 'Hello Ben', $8, 'Mark Ridgeon <mark@analytics2.test>'),
         ($1, $5, $7, 'email', 'outbound', 'Hello Sam lead', $8, 'Sam Patel <sam@analytics2.test>')`,
      [
        owner.workspaceId,
        liCampaignId,
        pMarkLi1,
        pSamLi,
        emailCampaignId,
        pMarkEm,
        pSamEm,
        agoDays(8),
        new Date(agoDays(7).getTime() + 2 * HOUR),
      ],
    );
  });

  useServerlessPool();

  after(async () => {
    await getPool().end();
  });

  it("parses phase 2 tabs and channel filters safely", () => {
    assert.equal(parseAnalyticsTab("campaigns"), "campaigns");
    assert.equal(parseAnalyticsTab("growth"), "growth");
    assert.equal(parseCampaignChannelFilter("linkedin"), "linkedin");
    assert.equal(parseCampaignChannelFilter("email"), "email");
    assert.equal(parseCampaignChannelFilter("unknown"), "all");
  });

  it("scopes campaigns strictly per user via connected senders and email addresses", async () => {
    const samTampered = await getCampaignAnalytics(member, { range: "30d", member: "all", now });
    assert.equal(samTampered.data.scope.canFilterMembers, false);
    assert.equal(samTampered.data.scope.ownerId, member.userId);
    assert.equal(samTampered.data.linkedinInvites, 1);
    assert.equal(samTampered.data.emailSent, 1);
    assert.equal(samTampered.data.contactedCount, 2);
    assert.equal(samTampered.data.inviteAcceptedProspects, 1);
    assert.equal(samTampered.data.acceptanceRate, 1);
    assert.equal(samTampered.data.repliedCount, 1);
    assert.equal(samTampered.data.positiveCount, 1);
    assert.equal(samTampered.data.bouncedCount, 1);
    assert.equal(samTampered.data.needsReplyCount, 1);
    assert.deepEqual(
      samTampered.data.waitingReplies.map((item) => item.name),
      ["Nadia Khan"],
    );
    assert.equal(samTampered.data.attributedOpportunityCount, 1);
    assert.equal(samTampered.data.attributedWonCount, 1);
    assert.deepEqual(samTampered.data.attributedWonValue, [{ currency: "GBP", amount: 12000 }]);

    const markOwn = await getCampaignAnalytics(owner, { range: "30d", now });
    assert.equal(markOwn.data.scope.canFilterMembers, true);
    assert.equal(markOwn.data.scope.ownerId, owner.userId);
    assert.equal(markOwn.data.linkedinInvites, 2);
    assert.equal(markOwn.data.warmupEvents, 1);
    assert.equal(markOwn.data.emailSent, 1);
    assert.equal(markOwn.data.emailOpenedProspects, 1);
    assert.equal(markOwn.data.emailOpenRate, 1);
    assert.equal(markOwn.data.contactedCount, 3);
    assert.equal(markOwn.data.inviteAcceptedProspects, 1);
    assert.equal(markOwn.data.acceptanceRate, 0.5);
    assert.equal(markOwn.data.repliedCount, 1);
    assert.equal(markOwn.data.positiveCount, 1);
    assert.equal(markOwn.data.bouncedCount, 0);
    assert.equal(markOwn.data.needsReplyCount, 1);
    assert.deepEqual(
      markOwn.data.waitingReplies.map((item) => item.name),
      ["Alice Brown"],
    );
    assert.equal(markOwn.data.attributedOpportunityCount, 1);
    assert.deepEqual(markOwn.data.attributedPipelineValue, [{ currency: "GBP", amount: 18000 }]);

    const markLinkedinOnly = await getCampaignAnalytics(owner, { range: "30d", channel: "linkedin", now });
    assert.equal(markLinkedinOnly.data.channelFilter, "linkedin");
    assert.equal(markLinkedinOnly.data.hasEmail, true);
    assert.equal(markLinkedinOnly.data.hasLinkedin, true);
    assert.equal(markLinkedinOnly.data.emailSent, 0);
    assert.equal(markLinkedinOnly.data.linkedinInvites, 2);
    assert.equal(markLinkedinOnly.data.campaigns.length, 1);

    const allWorkspace = await getCampaignAnalytics(owner, { range: "30d", member: "all", now });
    assert.equal(allWorkspace.data.scope.ownerId, null);
    assert.equal(allWorkspace.data.linkedinInvites, 3);
    assert.equal(allWorkspace.data.emailSent, 2);
    assert.equal(allWorkspace.data.repliedCount, 2);
    assert.equal(allWorkspace.data.needsReplyCount, 2);
    assert.equal(allWorkspace.data.attributedOpportunityCount, 2);
    assert.deepEqual(allWorkspace.data.senders.filter((row) => row.channel === "email").map((row) => row.name), ["Several mailboxes"]);
    assert.equal(allWorkspace.data.senders.length, 3);
    assert.ok(!allWorkspace.data.campaigns.some((item) => item.name.includes("Outsider")));
  });

  it("computes CRM growth, lifecycle, health, sources and non-email touches with strict member scoping", async () => {
    const samGrowth = await getGrowthAnalytics(member, { range: "30d", member: owner.userId, now });
    assert.equal(samGrowth.data.scope.ownerId, member.userId);
    assert.equal(samGrowth.data.companiesAdded, 1);
    assert.equal(samGrowth.data.totalCompanies, 1);
    assert.equal(samGrowth.data.contactsAdded, 1);
    assert.equal(samGrowth.data.totalContacts, 1);
    assert.equal(samGrowth.data.activityCount, 1);
    assert.deepEqual(
      samGrowth.data.activities.map((item) => [item.type, item.count]),
      [["research", 1]],
    );

    const markGrowth = await getGrowthAnalytics(owner, { range: "30d", now });
    assert.equal(markGrowth.data.companiesAdded, 1);
    assert.equal(markGrowth.data.previousCompaniesAdded, 1);
    assert.equal(markGrowth.data.totalCompanies, 2);
    assert.equal(markGrowth.data.enrichedCompanies, 2);
    assert.equal(markGrowth.data.enrichedRate, 1);
    assert.equal(markGrowth.data.contactsAdded, 1);
    assert.equal(markGrowth.data.previousContactsAdded, 1);
    assert.equal(markGrowth.data.activityCount, 2);
    assert.equal(markGrowth.data.previousActivityCount, 1);
    assert.deepEqual(markGrowth.data.health, { healthy: 1, watch: 1, atRisk: 0, unset: 0 });
    assert.ok(!markGrowth.data.activities.some((item) => (item.type as string) === "email"));

    const allGrowth = await getGrowthAnalytics(owner, { range: "30d", member: "all", now });
    assert.equal(allGrowth.data.companiesAdded, 3);
    assert.equal(allGrowth.data.totalCompanies, 4);
    assert.equal(allGrowth.data.activityCount, 3);
  });

  it("surfaces campaign summary and waiting replies inside Overview", async () => {
    const overview = await getOverviewAnalytics(owner, { range: "30d", now });
    assert.equal(overview.data.campaigns.activeCampaigns, 2);
    assert.equal(overview.data.campaigns.repliedCount, 1);
    assert.equal(overview.data.campaigns.needsReplyCount, 1);
    assert.ok(overview.data.attention.some((item) => item.kind === "campaign" && item.title === "Alice Brown"));
  });
});
