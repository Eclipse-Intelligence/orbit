import { getCampaignAnalyticsInDb } from "@/lib/analytics/campaigns";
import { formatCurrencyAmount, formatDurationShort } from "@/lib/analytics/format";
import { getPipelineAnalyticsInDb, listAnalyticsMembersInDb } from "@/lib/analytics/pipeline";
import { getProposalAnalyticsInDb } from "@/lib/analytics/proposals";
import { resolveAnalyticsScope } from "@/lib/analytics/scope";
import type { AttentionItem, OverviewAnalytics } from "@/lib/analytics/types";
import { withActor } from "@/lib/crm/context";
import { companyHref } from "@/lib/crm/hrefs";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor } from "@/lib/crm/types";

export async function getOverviewAnalytics(
  actor: Actor,
  options: { range?: unknown; member?: unknown; now?: Date } = {},
) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    const scope = resolveAnalyticsScope(actor, options, members);
    const pipeline = await getPipelineAnalyticsInDb(db, actor, scope);
    const proposals = await getProposalAnalyticsInDb(db, actor, scope);
    const campaigns = await getCampaignAnalyticsInDb(db, actor, scope);

    const attention: AttentionItem[] = [];

    for (const proposal of proposals.hotProposals.slice(0, 5)) {
      const signalParts: string[] = [];
      if (proposal.status === "client_signed") {
        signalParts.push("Signed by client, ready to countersign");
      } else {
        signalParts.push(`${proposal.viewsSinceSent} ${proposal.viewsSinceSent === 1 ? "view" : "views"}`);
        if (proposal.readingSinceSent > 0) {
          signalParts.push(`${formatDurationShort(proposal.readingSinceSent)} read`);
        }
        if (proposal.topTabLabel) {
          signalParts.push(`most time on ${proposal.topTabLabel}`);
        }
      }
      attention.push({
        id: `proposal:${proposal.id}`,
        kind: "proposal",
        title: proposal.title,
        href: proposal.href,
        companyName: proposal.companyName,
        companyHref: proposal.companyHref,
        signal: signalParts.join(", "),
        valueLabel: proposal.totalLabel,
        ownerName: proposal.ownerName,
        urgency: proposal.status === "client_signed" || proposal.viewsSinceSent >= 3 ? "high" : "medium",
        status: proposal.status,
      });
    }

    for (const reply of campaigns.waitingReplies.slice(0, 4)) {
      attention.push({
        id: `campaign:${reply.prospectId}`,
        kind: "campaign",
        title: reply.name,
        href: reply.href,
        companyName: reply.companyName ?? reply.campaignName,
        companyHref: null,
        signal: reply.category
          ? `Waiting for reply on ${reply.campaignName} (${reply.category})`
          : `Waiting for reply on ${reply.campaignName}`,
        valueLabel: reply.channel === "linkedin" ? "LinkedIn" : "Email",
        ownerName: null,
        urgency: "high",
      });
    }

    const ownView = scope.memberFilter === "me";
    for (const deal of pipeline.stalled.slice(0, 6)) {
      const valueNum = deal.value ? Number(deal.value) : 0;
      attention.push({
        id: `opportunity:${deal.opportunityId}`,
        kind: "opportunity",
        title: deal.name,
        href: deal.href,
        companyName: deal.companyName ?? "Company",
        companyHref: companyHref(deal.companyId),
        signal: `${deal.daysQuiet}d quiet in ${deal.stageName}${ownView ? ", no task due" : ""}`,
        valueLabel: valueNum > 0 ? formatCurrencyAmount(valueNum, deal.currency) : "No value",
        ownerName: deal.ownerName,
        urgency: deal.daysQuiet >= 14 ? "high" : "medium",
        status: "open",
      });
    }

    const salesPipelines = pipeline.pipelines.filter((item) => item.kind === "sales");

    const data: OverviewAnalytics = {
      scope,
      pipeline: {
        name: salesPipelines.length > 1 ? (pipeline.selectedPipeline?.name ?? null) : null,
        openCount: pipeline.openCount,
        openValue: pipeline.openValue,
        weightedValue: pipeline.weightedValue,
        wonCount: pipeline.wonCount,
        lostCount: pipeline.lostCount,
        winRate: pipeline.winRate,
        previousWinRate: pipeline.previousWinRate,
        wonValue: pipeline.wonValue,
        previousWonValue: pipeline.previousWonValue,
        medianCycleDays: pipeline.medianCycleDays,
        stalledCount: pipeline.stalledCount,
        trend: pipeline.trend,
      },
      proposals: {
        sentCount: proposals.sentCount,
        openedCount: proposals.openedCount,
        signedCount: proposals.signedCount,
        openRate: proposals.openRate,
        signRate: proposals.signRate,
        previousOpenRate: proposals.previousOpenRate,
        previousSignRate: proposals.previousSignRate,
        signedValue: proposals.signedValue,
        hotCount: proposals.hotCount,
        averageReadingSeconds: proposals.averageReadingSeconds,
        trend: proposals.trend,
        topTabs: proposals.tabDwell.slice(0, 5),
      },
      campaigns: {
        activeCampaigns: campaigns.activeCampaigns,
        outreachEvents: campaigns.outreachEvents,
        contactedCount: campaigns.contactedCount,
        repliedCount: campaigns.repliedCount,
        replyRate: campaigns.replyRate,
        previousReplyRate: campaigns.previousReplyRate,
        acceptanceRate: campaigns.acceptanceRate,
        needsReplyCount: campaigns.needsReplyCount,
        attributedOpportunityCount: campaigns.attributedOpportunityCount,
      },
      attention,
    };

    return { data, members };
  });
}
