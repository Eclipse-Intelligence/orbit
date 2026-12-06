import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CampaignsTab from "@/components/analytics/campaigns-tab";
import { getCampaignAnalytics } from "@/lib/analytics/campaigns";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import type { CampaignAnalytics } from "@/lib/analytics/types";
import { conversationsWaiting } from "@/lib/campaigns/conversations";
import { saveThread } from "@/lib/campaigns/messages";
import { setDoNotContact } from "@/lib/campaigns/suppression";
import { saveProviderEvents, saveProviderLeads } from "@/lib/campaigns/sync";
import type { CampaignChannel, CampaignEventKind } from "@/lib/campaigns/types";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity, listPipeline } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const now = new Date("2026-12-06T12:00:00Z");
const MARK = "Mark Ridgeon <mark@ancamp.test>";
const SAM = "sam@ancamp.test";

let mark: UserActor;
let sam: UserActor;

function ago(days: number) {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function campaign(name: string, channel: CampaignChannel, senderIds: string[] = []) {
  const rows = await sql<{ id: string }>(
    `insert into crm.campaigns (workspace_id, provider, channel, external_id, name, status, sender_ids, backfilled_at)
     values ($1, $2, $3, $4, $4, 'active', $5, $6) returning id`,
    [mark.workspaceId, channel === "email" ? "smartlead" : "heyreach", channel, name, senderIds, ago(200)],
  );
  return { id: rows[0].id, channel };
}

type Campaign = Awaited<ReturnType<typeof campaign>>;

function keys(target: Campaign, lead: string) {
  return {
    email: target.channel === "email" ? `${lead}@lead.test` : null,
    linkedin: target.channel === "linkedin" ? `linkedin.com/in/${lead}` : null,
    lead: { firstName: lead, lastName: "Lead" },
  };
}

async function lead(target: Campaign, name: string, options: { senderId?: string; category?: string } = {}) {
  await saveProviderLeads(target.id, [
    { externalId: name, ...keys(target, name), leadStatus: "in_progress", category: options.category ?? null, addedAt: ago(190), senderId: options.senderId ?? null },
  ]);
  return (await sql<{ id: string }>("select id from crm.campaign_prospects where campaign_id = $1 and external_lead_id = $2", [target.id, name]))[0].id;
}

async function happened(target: Campaign, name: string, kind: CampaignEventKind, days: number, senderId?: string) {
  const saved = await saveProviderEvents(
    target.id,
    [{ externalLeadId: name, ...keys(target, name), kind, step: null, variant: null, occurredAt: ago(days), dedupeKey: `${name}:${kind}:${days}`, category: null, payload: senderId ? { senderId } : {} }],
    true,
  );
  assert.equal(saved.length, 1, `${name} ${kind}`);
}

async function thread(target: Campaign, prospectId: string, messages: { out?: string; in?: true; days: number }[], senderId: string | null = null) {
  const saved = await saveThread(
    prospectId,
    messages.map((message) => ({
      externalId: `${prospectId}:${message.days}`,
      direction: message.in ? "inbound" : "outbound",
      step: null,
      subject: null,
      body: `Message ${message.days}`,
      sentAt: ago(message.days),
      conversationId: senderId ? `c:${prospectId}` : null,
      senderId,
      statsId: null,
      providerMessageId: null,
      fromAddress: message.out ?? null,
      automatic: false,
      replyKey: message.in ? `reply:${prospectId}:${message.days}` : null,
    })),
    { replyEvents: target.channel === "linkedin", handled: true },
  );
  assert.equal(saved.length, messages.length);
}

async function view(member: string, channel?: CampaignChannel, range = "30d") {
  return (await getCampaignAnalytics(mark, { member, channel, range, now })).data;
}

function rowFor(data: CampaignAnalytics, name: string) {
  return data.campaigns.find((row) => row.name === name)!;
}

function addsUp(data: CampaignAnalytics) {
  for (const rows of [data.senders, data.campaigns]) {
    for (const [key, total] of [["contacted", data.contactedCount], ["outreachEvents", data.outreachEvents], ["replied", data.repliedCount]] as const) {
      assert.equal(rows.reduce((sum, row) => sum + row[key], 0), total, key);
    }
    assert.equal(rows.reduce((sum, row) => sum + row.acceptedOrOpened, 0), data.inviteAcceptedProspects + data.emailOpenedProspects);
  }
  for (const rate of [data.replyRate, data.previousReplyRate, data.acceptanceRate, data.previousAcceptanceRate, data.emailOpenRate, ...[...data.campaigns, ...data.senders].flatMap((row) => [row.replyRate, row.acceptedOrOpenedRate])]) {
    assert.ok(rate === null || (rate >= 0 && rate <= 1), String(rate));
  }
}

function text(data: CampaignAnalytics) {
  return renderToStaticMarkup(createElement(CampaignsTab, { data, onSelectChannel: () => undefined })).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
}

describe("campaign analytics numbers", () => {
  before(async () => {
    await resetDatabase();
    mark = await createUser("mark@ancamp.test", "Mark Ridgeon");
    const second = await createUser(SAM, "Sam Patel");
    await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [mark.workspaceId, second.userId]);
    sam = { ...second, workspaceId: mark.workspaceId, role: "member", scopes: scopesForRole("member") };
    await sql(
      `insert into crm.campaign_senders (workspace_id, provider, external_id, name, user_id)
       values ($1, 'heyreach', '1', 'Mark LinkedIn', $2), ($1, 'heyreach', '2', 'Sam LinkedIn', $3)`,
      [mark.workspaceId, mark.userId, sam.userId],
    );

    const solo = await campaign("Solo mailbox", "email");
    for (let index = 0; index < 10; index += 1) {
      const id = await lead(solo, `solo${index}`);
      await happened(solo, `solo${index}`, "sent", 10);
      if (index === 0) {
        await happened(solo, "solo0", "replied", 8);
        await thread(solo, id, [{ out: MARK, days: 10 }, { in: true, days: 8 }, { out: MARK, days: 7 }]);
      }
    }

    const shared = await campaign("Shared mailboxes", "email");
    const threads: Record<string, string[]> = { sharedMark: [MARK], sharedSam: [SAM], sharedBoth: [MARK, SAM], sharedAdded: [], sharedNobody: [] };
    for (const [name, from] of Object.entries(threads)) {
      const id = await lead(shared, name);
      await happened(shared, name, "sent", 10);
      if (from.length > 0) await thread(shared, id, from.map((out, index) => ({ out, days: 10 - index })));
      const addedBy = { sharedMark: mark.userId, sharedSam: mark.userId, sharedBoth: mark.userId, sharedAdded: sam.userId }[name];
      if (addedBy) await sql("update crm.campaign_prospects set added_by_user_id = $2 where id = $1", [id, addedBy]);
    }
    await happened(shared, "sharedMark", "opened", 9);

    const linkedin = await campaign("LinkedIn pair", "linkedin", ["1", "2"]);
    await lead(linkedin, "liKnown", { senderId: "1" });
    await happened(linkedin, "liKnown", "invite_sent", 12);
    await happened(linkedin, "liKnown", "invite_accepted", 11);
    await lead(linkedin, "liPayload");
    await happened(linkedin, "liPayload", "invite_sent", 12, "2");
    await lead(linkedin, "liUnknown");
    await happened(linkedin, "liUnknown", "invite_sent", 12);
    for (const name of ["liEarlierA", "liEarlierB", "liEarlierC"]) {
      const id = await lead(linkedin, name, { senderId: "1" });
      await happened(linkedin, name, "invite_sent", 40);
      await happened(linkedin, name, "invite_accepted", name === "liEarlierC" ? 35 : 6);
      if (name === "liEarlierA") await thread(linkedin, id, [{ in: true, days: 5 }, { in: true, days: 4 }, { in: true, days: 3 }, { out: "", days: 2 }], "1");
    }
  });

  useServerlessPool();

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  it("credits an email prospect to the campaign's only mailbox owner, else who added it, whether or not they replied", async () => {
    const own = await view("me", "email");
    assert.equal(rowFor(own, "Solo mailbox").contacted, 10);
    assert.equal(rowFor(own, "Solo mailbox").replyRate, 0.1);
    assert.equal(rowFor(own, "Shared mailboxes").contacted, 3);
    const theirs = await view(sam.userId, "email");
    assert.deepEqual(theirs.campaigns.map((row) => [row.name, row.contacted]), [["Shared mailboxes", 1]]);
    const all = await view("all", "email");
    assert.equal(all.contactedCount, 15);
    assert.equal(rowFor(all, "Shared mailboxes").contacted, 5);
  });

  it("adds By sender and By campaign up to the totals, with a row for unknown senders", async () => {
    for (const member of ["me", sam.userId, "all"]) {
      for (const channel of [undefined, "email", "linkedin"] as const) {
        for (const range of ["7d", "30d", "90d"]) addsUp(await view(member, channel, range));
      }
    }
    const senders = new Map((await view("all")).senders.map((row) => [row.name, row.contacted]));
    assert.deepEqual(Object.fromEntries(senders), { "mark@ancamp.test": 10, "Several mailboxes": 5, "Mark LinkedIn": 1, "Sam LinkedIn": 1, "Unknown sender": 1 });
    assert.deepEqual((await view(sam.userId, "linkedin")).senders.map((row) => row.name), ["Sam LinkedIn"]);
  });

  it("measures rates on the people contacted in the period and the previous period as it stood then", async () => {
    const data = await view("all", "linkedin");
    assert.equal(data.inviteSentProspects, 3);
    assert.equal(data.inviteAcceptedProspects, 1);
    assert.equal(data.repliedCount, 0);
    assert.equal(data.replyRate, 0);
    assert.equal(data.previousAcceptanceRate, 0.333);
    assert.equal(data.previousReplyRate, 0);
    const wide = await view("all", "linkedin", "90d");
    assert.equal(wide.acceptanceRate, 0.667);
    assert.equal(wide.repliedCount, 1);
  });

  it("charts activity by date and counts a person's several replies once, on the first", async () => {
    const data = await view("all", "linkedin");
    assert.deepEqual(data.trend.filter((point) => point.replied > 0).map((point) => [point.key, point.replied]), [["2026-12-01", 1]]);
    assert.equal(data.trend.reduce((sum, point) => sum + point.accepted, 0), 3);
  });

  it("values opportunities created in the period after a prospect's first touch at any time, without lost ones", async () => {
    const stages = Object.fromEntries((await listPipeline(mark)).stages.map((stage) => [stage.name, stage.id]));
    const first = await campaign("Long ago", "email");
    const later = await campaign("Too late", "email");
    const company = (await createCompany(mark, { name: "Alpha", domain: "alpha.test" })).body.company.id;
    const contact = (await createContact(mark, { firstName: "Alice", lastName: "Alpha", email: "alice@alpha.test", companyId: company })).body.contact.id;
    for (const [target, name, days] of [[first, "aliceFirst", 120], [later, "aliceLater", 1]] as const) {
      const id = await lead(target, name);
      await sql("update crm.campaign_prospects set contact_id = $2 where id = $1", [id, contact]);
      await happened(target, name, "sent", days);
    }
    for (const [name, stage, value, days] of [["Open", "New", 1000, 5], ["Won", "Won", 200, 4], ["Lost", "Lost", 50_000, 3], ["Before the period", "New", 7000, 60], ["Before any touch", "New", 9000, 150]] as const) {
      const id = (await createOpportunity(mark, { companyId: company, primaryContactId: contact, name, stageId: stages[stage], value, currency: "GBP" })).body.opportunity.id;
      await sql("update crm.opportunities set created_at = $2 where id = $1", [id, ago(days)]);
    }
    const data = await view("all");
    assert.equal(data.attributedOpportunityCount, 3);
    assert.equal(data.attributedWonCount, 1);
    assert.equal(data.attributedLostCount, 1);
    assert.deepEqual(data.attributedPipelineValue, [{ currency: "GBP", amount: 1200 }]);
    assert.deepEqual(data.attributedWonValue, [{ currency: "GBP", amount: 200 }]);
    const row = rowFor(data, "Long ago");
    assert.deepEqual([row.contacted, row.opportunities, row.lostOpportunities, row.opportunityValue], [0, 3, 1, [{ currency: "GBP", amount: 1200 }]]);
    assert.equal(rowFor(data, "Too late").opportunities, 0);
    assert.match(text(data), /\|1 open · 1 won\|/);
    assert.match(text(data), /\|3 \(1 won, 1 lost\)\|/);
    assert.match(text(data), /\|3 \(£1\.2k, 1 lost\)\|/);
  });

  it("counts everyone waiting for a reply the way Conversations does, before cutting the list", async () => {
    const waiting = await campaign("Waiting", "email");
    const again = await campaign("Waiting again", "email");
    for (let index = 0; index < 60; index += 1) {
      const id = await lead(waiting, `waiting${index}`, index === 1 ? { category: "Not interested" } : {});
      await thread(waiting, id, [{ out: SAM, days: 3 }, { in: true, days: 1 + index / 100 }]);
      if (index === 2) await setDoNotContact(mark, { prospectId: id });
      if (index === 3) await thread(again, await lead(again, "waiting3"), [{ out: SAM, days: 2 }, { in: true, days: 1.5 }]);
      if (index === 4) await thread(again, await lead(again, "waiting4"), [{ out: SAM, days: 0.5 }]);
    }
    const older = await campaign("Waiting on Mark", "linkedin", ["1"]);
    await thread(older, await lead(older, "markWaiting", { senderId: "1" }), [{ in: true, days: 20 }], "1");

    const all = await view("all");
    assert.equal(all.needsReplyCount, 58);
    assert.equal(all.needsReplyCount, await conversationsWaiting(mark));
    assert.equal(all.waitingReplies.length, 8);
    assert.equal((await view(sam.userId)).needsReplyCount, 57);
    assert.equal((await view("all", "email")).needsReplyCount, 57);
    const own = await view("me");
    assert.deepEqual(own.waitingReplies.map((item) => item.name), ["markWaiting Lead"]);
    assert.equal((await getOverviewAnalytics(mark, { member: "all", now })).data.campaigns.needsReplyCount, 58);
    const shown = text(all);
    assert.match(shown, /Waiting for reply \(58\)|Waiting for reply \(\|58\|\)/);
    assert.match(shown, /\|All conversations\|/);
  });

  it("follows the channel filter in the funnel and keeps the picker when that channel is empty", async () => {
    const all = await view("all");
    const email = await view("all", "email");
    const linkedin = await view("all", "linkedin");
    assert.match(text(all), /\|Accepted or opened\|/);
    assert.match(text(email), /\|Opened\|/);
    assert.doesNotMatch(text(email), /Accepted or opened|Invites accepted/);
    assert.match(text(linkedin), /\|Invites accepted\|/);
    const empty = text({ ...linkedin, hasLinkedin: false, hasEmail: true, campaigns: [] });
    assert.match(empty, /\|Channel\|All\|LinkedIn\|Email\|/);
    assert.match(empty, /\|Invite acceptance\|/);
  });

  it("labels when a reply came in by London calendar day", async () => {
    const data = await view("all");
    const at = (lastInboundAt: string, until: string) =>
      text({ ...data, scope: { ...data.scope, until }, waitingReplies: [{ ...data.waitingReplies[0], lastInboundAt }] });
    assert.match(at("2026-12-05T23:30:00Z", "2026-12-06T08:00:00Z"), /\|Yesterday\|/);
    assert.match(at("2026-07-05T23:30:00Z", "2026-07-06T08:00:00Z"), /\|Today\|/);
    assert.match(at("2026-06-01T23:30:00Z", "2026-07-06T08:00:00Z"), /\|2 Jun\|/);
  });
});
