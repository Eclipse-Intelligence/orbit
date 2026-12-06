import Link from "next/link";
import Button from "@/components/_ui/button";
import Tag from "@/components/_ui/tag";
import { ColumnBarChart, HorizontalComparisonBars, KpiCard, Panel } from "@/components/analytics/charts";
import { formatCountDelta, formatMoneyTotals, formatPercent, formatRateDelta } from "@/lib/analytics/format";
import type { CampaignAnalytics } from "@/lib/analytics/types";
import { STATUS_LABELS } from "@/lib/campaigns/format";
import type { CampaignChannel, CampaignStatus } from "@/lib/campaigns/types";
import { appTimeZone, dayKeyIn } from "@/lib/time";

function campaignStatusTone(status: CampaignStatus) {
  if (status === "active") return "green" as const;
  if (status === "paused") return "amber" as const;
  if (status === "completed") return "blue" as const;
  if (status === "stopped") return "red" as const;
  return "neutral" as const;
}

function receivedLabel(iso: string, nowIso: string) {
  const received = new Date(iso);
  const days = (Date.parse(dayKeyIn(new Date(nowIso))) - Date.parse(dayKeyIn(received))) / 86_400_000;
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 30) return `${days} days ago`;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: appTimeZone() }).format(received);
}

function outcomeParts(won: number, lost: number) {
  return [...(won > 0 ? [`${won} won`] : []), ...(lost > 0 ? [`${lost} lost`] : [])];
}

export default function CampaignsTab({
  data,
  onSelectChannel,
}: {
  data: CampaignAnalytics;
  onSelectChannel: (channel: "all" | CampaignChannel) => void;
}) {
  const outreachDelta = formatCountDelta(data.outreachEvents, data.previousOutreachEvents);
  const replyDelta = formatRateDelta(data.replyRate, data.previousReplyRate);
  const acceptDelta = formatRateDelta(data.acceptanceRate, data.previousAcceptanceRate);

  const showLinkedin = data.channelFilter === "linkedin" || (data.channelFilter === "all" && data.hasLinkedin);
  const showEmail = data.channelFilter === "email" || (data.channelFilter === "all" && data.hasEmail);

  const outreachDetailParts: string[] = [];
  if (data.linkedinInvites > 0) {
    outreachDetailParts.push(`${data.linkedinInvites.toLocaleString("en-GB")} ${data.linkedinInvites === 1 ? "invite" : "invites"}`);
  }
  if (data.linkedinMessages > 0) {
    outreachDetailParts.push(`${data.linkedinMessages.toLocaleString("en-GB")} ${data.linkedinMessages === 1 ? "message" : "messages"}`);
  }
  if (data.emailSent > 0) {
    outreachDetailParts.push(`${data.emailSent.toLocaleString("en-GB")} ${data.emailSent === 1 ? "email" : "emails"}`);
  }
  if (outreachDetailParts.length === 0) {
    outreachDetailParts.push(`${data.activeCampaigns} active ${data.activeCampaigns === 1 ? "campaign" : "campaigns"}`);
  }
  if (data.warmupEvents > 0) {
    outreachDetailParts.push(
      `${data.warmupEvents.toLocaleString("en-GB")} warm-up ${data.warmupEvents === 1 ? "touch" : "touches"}`,
    );
  }

  const trendPoints = data.trend.map((point) => ({
    key: point.key,
    label: point.label,
    primary: point.outreach,
    secondary: point.replied,
    title: `${point.label}: ${point.outreach} sent, ${point.accepted} accepted, ${point.replied} replied`,
  }));

  const repliesInPeriod = data.trend.reduce((sum, point) => sum + point.replied, 0);
  const acceptedOrOpenedTotal = data.inviteAcceptedProspects + data.emailOpenedProspects;
  const opportunityOutcomes = outcomeParts(data.attributedWonCount, data.attributedLostCount);
  const funnelRows = [
    {
      id: "contacted",
      label: "Contacted",
      primary: data.contactedCount,
      primaryText: data.contactedCount.toLocaleString("en-GB"),
    },
    {
      id: "accepted",
      label: showLinkedin && showEmail ? "Accepted or opened" : showLinkedin ? "Invites accepted" : "Opened",
      primary: acceptedOrOpenedTotal,
      primaryText:
        showLinkedin && showEmail
          ? acceptedOrOpenedTotal.toLocaleString("en-GB")
          : `${acceptedOrOpenedTotal.toLocaleString("en-GB")} (${formatPercent(showLinkedin ? data.acceptanceRate : data.emailOpenRate)})`,
    },
    {
      id: "replied",
      label: "Replied",
      primary: data.repliedCount,
      primaryText: `${data.repliedCount.toLocaleString("en-GB")} (${formatPercent(data.replyRate)})`,
    },
    {
      id: "positive",
      label: "Interested or booked",
      primary: data.positiveCount,
      primaryText: data.positiveCount.toLocaleString("en-GB"),
    },
    {
      id: "opportunities",
      label: "Opportunities created",
      primary: data.attributedOpportunityCount,
      primaryText:
        opportunityOutcomes.length > 0
          ? `${data.attributedOpportunityCount} (${opportunityOutcomes.join(", ")})`
          : String(data.attributedOpportunityCount),
    },
  ];

  const showChannelPicker = data.channelFilter !== "all" || (data.hasEmail && data.hasLinkedin);

  return (
    <div className="flex flex-col gap-6">
      {showChannelPicker && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="caption-style text-subtle">Channel</span>
          <div className="flex items-center gap-1">
            {(["all", "linkedin", "email"] as const).map((channel) => (
              <Button
                key={channel}
                variant={data.channelFilter === channel ? "secondary" : "ghost"}
                size="sm"
                onClick={() => onSelectChannel(channel)}
                aria-pressed={data.channelFilter === channel}
              >
                {channel === "all" ? "All" : channel === "linkedin" ? "LinkedIn" : "Email"}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={`Outreach (${data.scope.rangeLabel.toLowerCase()})`}
          value={data.outreachEvents.toLocaleString("en-GB")}
          detail={outreachDetailParts.join(" · ")}
          delta={outreachDelta}
        />
        <KpiCard
          label="Reply rate"
          value={formatPercent(data.replyRate)}
          detail={`${data.repliedCount.toLocaleString("en-GB")} of ${data.contactedCount.toLocaleString("en-GB")} contacted${data.positiveCount > 0 ? ` · ${data.positiveCount} positive` : ""}`}
          delta={replyDelta}
          tone={data.repliedCount > 0 ? "success" : "default"}
        />
        <KpiCard
          label={showLinkedin ? "Invite acceptance" : "Email open rate"}
          value={formatPercent(showLinkedin ? data.acceptanceRate : data.emailOpenRate)}
          detail={
            showLinkedin
              ? `${data.inviteAcceptedProspects.toLocaleString("en-GB")} of ${data.inviteSentProspects.toLocaleString("en-GB")} invites`
              : `${data.emailOpenedProspects.toLocaleString("en-GB")} of ${data.emailSentProspects.toLocaleString("en-GB")} sent`
          }
          delta={showLinkedin ? acceptDelta : null}
        />
        <KpiCard
          label="Attributed pipeline"
          value={
            data.attributedOpportunityCount > 0
              ? formatMoneyTotals(data.attributedPipelineValue, true)
              : "£0"
          }
          detail={
            data.attributedOpportunityCount > 0
              ? `${data.attributedOpportunityCount - data.attributedWonCount - data.attributedLostCount} open · ${data.attributedWonCount} won`
              : data.needsReplyCount > 0
                ? `${data.needsReplyCount} ${data.needsReplyCount === 1 ? "reply" : "replies"} waiting`
                : "Opportunities created after outreach"
          }
          tone={data.attributedWonCount > 0 ? "success" : "default"}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Outreach and replies"
          trailing={<span className="caption-style text-subtle">{data.scope.rangeLabel}</span>}
          caption="By date. Each person's first reply, including to earlier outreach."
        >
          <ColumnBarChart
            points={trendPoints}
            primaryLabel="Outreach"
            secondaryLabel="Replied"
            primaryClass="bg-foreground/25"
            secondaryClass="bg-trend"
            ariaLabel={`${data.scope.rangeLabel}: ${data.outreachEvents} outreach events, ${repliesInPeriod} people replied`}
            emptyLabel="No campaign outreach recorded in this period."
          />
        </Panel>

        <Panel
          title="Outreach funnel"
          trailing={<span className="caption-style text-subtle">{data.contactedCount.toLocaleString("en-GB")} contacted</span>}
          caption={`People contacted in this period${
            data.bouncedCount > 0 || data.unsubscribedCount > 0
              ? `: ${data.bouncedCount} bounced, ${data.unsubscribedCount} unsubscribed`
              : ""
          }. Opportunities can follow earlier outreach.`}
        >
          <HorizontalComparisonBars
            rows={funnelRows}
            primaryClass="bg-primary"
            emptyLabel="No prospects contacted in this period."
          />
        </Panel>
      </div>

      {data.waitingReplies.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2>Waiting for reply ({data.needsReplyCount.toLocaleString("en-GB")})</h2>
            <Link href="/campaigns/conversations" className="caption-style text-subtle hover:text-foreground transition-colors">
              All conversations
            </Link>
          </div>
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[560px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Prospect</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Campaign</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Channel</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Received</th>
                </tr>
              </thead>
              <tbody>
                {data.waitingReplies.map((item) => (
                  <tr key={item.prospectId} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="px-3.5 py-2.5">
                      <Link href={item.href} className="ui-style text-foreground hover:underline">
                        {item.name}
                      </Link>
                      {item.companyName && <span className="caption-style text-subtle ml-2">{item.companyName}</span>}
                    </td>
                    <td className="ui-style text-subtle px-3.5 py-2.5">{item.campaignName}</td>
                    <td className="px-3.5 py-2.5">
                      <Tag tone={item.channel === "linkedin" ? "blue" : "neutral"} size="sm">
                        {item.channel === "linkedin" ? "LinkedIn" : "Email"}
                      </Tag>
                    </td>
                    <td className="caption-style text-subtle px-3.5 py-2.5 text-right">
                      {receivedLabel(item.lastInboundAt, data.scope.until)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2>By campaign</h2>
          <span className="caption-style text-subtle">
            {data.activeCampaigns} active of {data.totalCampaigns} {data.totalCampaigns === 1 ? "campaign" : "campaigns"}
          </span>
        </div>

        {data.campaigns.length === 0 ? (
          <div className="border-border bg-surface-panel rounded-lg border px-4 py-6">
            <p className="caption-style text-subtle">
              No campaigns linked to your senders yet. Connect a sender in Settings to track campaign performance here.
            </p>
          </div>
        ) : (
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[680px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Campaign</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Status</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Contacted</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Accept / open</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Replied</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Reply rate</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Opportunities</th>
                </tr>
              </thead>
              <tbody>
                {data.campaigns.map((row) => (
                  <tr key={row.id} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="px-3.5 py-2.5">
                      <div className="flex items-center gap-2">
                        <Link href={row.href} className="ui-style text-foreground hover:underline">
                          {row.name}
                        </Link>
                        <Tag tone={row.channel === "linkedin" ? "blue" : "neutral"} size="sm">
                          {row.channel === "linkedin" ? "LinkedIn" : "Email"}
                        </Tag>
                      </div>
                    </td>
                    <td className="px-3.5 py-2.5">
                      <Tag tone={campaignStatusTone(row.status)} size="sm">
                        {STATUS_LABELS[row.status]}
                      </Tag>
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {row.contacted.toLocaleString("en-GB")}
                    </td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.acceptedOrOpenedRate)}
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{row.replied}</td>
                    <td className="ui-style text-trend px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.replyRate)}
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {row.opportunities > 0
                        ? `${row.opportunities} (${[formatMoneyTotals(row.opportunityValue, true), ...outcomeParts(0, row.lostOpportunities)].join(", ")})`
                        : "0"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data.senders.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2>By sender</h2>
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[600px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Sender</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Channel</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Contacted</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Accept / open</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Replied</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Reply rate</th>
                </tr>
              </thead>
              <tbody>
                {data.senders.map((row) => (
                  <tr key={row.key} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="px-3.5 py-2.5">
                      <span className="ui-style text-foreground">{row.name}</span>
                      {row.ownerName && row.ownerName !== row.name && (
                        <span className="caption-style text-subtle ml-2">{row.ownerName}</span>
                      )}
                    </td>
                    <td className="px-3.5 py-2.5">
                      <Tag tone={row.channel === "linkedin" ? "blue" : "neutral"} size="sm">
                        {row.channel === "linkedin" ? "LinkedIn" : "Email"}
                      </Tag>
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {row.contacted.toLocaleString("en-GB")}
                    </td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.acceptedOrOpenedRate)}
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{row.replied}</td>
                    <td className="ui-style text-trend px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.replyRate)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
