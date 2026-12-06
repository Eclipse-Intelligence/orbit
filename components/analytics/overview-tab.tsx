import Link from "next/link";
import Tag from "@/components/_ui/tag";
import { ColumnBarChart, HorizontalComparisonBars, KpiCard, Panel } from "@/components/analytics/charts";
import {
  formatDaysShort,
  formatDurationShort,
  formatMoneyTotals,
  formatPercent,
  formatRateDelta,
  primaryCurrencyOf,
} from "@/lib/analytics/format";
import type { OverviewAnalytics } from "@/lib/analytics/types";

export default function OverviewTab({
  data,
  proposalsHref,
}: {
  data: OverviewAnalytics;
  proposalsHref: string;
}) {
  const { pipeline, proposals, campaigns, attention, scope } = data;
  const winDelta = formatRateDelta(pipeline.winRate, pipeline.previousWinRate);
  const openDelta = formatRateDelta(proposals.openRate, proposals.previousOpenRate);
  const signDelta = formatRateDelta(proposals.signRate, proposals.previousSignRate);
  const replyDelta = formatRateDelta(campaigns.replyRate, campaigns.previousReplyRate);

  const primaryCurrency = primaryCurrencyOf(pipeline.wonValue);
  const hasMoneyTrend = pipeline.wonValue.length > 0;
  const wonPoints = pipeline.trend.map((point) => {
    const amount = point.wonValue.find((item) => item.currency === primaryCurrency)?.amount ?? 0;
    const value = point.wonValue.length > 0 ? ` (${formatMoneyTotals(point.wonValue)})` : "";
    return {
      key: point.key,
      label: point.label,
      primary: hasMoneyTrend ? amount : point.wonCount,
      title: `${point.label}: ${point.wonCount} won${value}, ${point.lostCount} lost`,
    };
  });

  const proposalPoints = proposals.trend.map((point) => ({
    key: point.key,
    label: point.label,
    primary: point.opened,
    secondary: point.signed,
    title: `${point.label}: ${point.sent} sent, ${point.opened} opened, ${point.signed} signed`,
  }));

  const openedInPeriod = proposals.trend.reduce((sum, point) => sum + point.opened, 0);
  const signedInPeriod = proposals.trend.reduce((sum, point) => sum + point.signed, 0);
  const inPipeline = pipeline.name ? ` · ${pipeline.name}` : "";

  const tabRows = proposals.topTabs.map((item) => ({
    id: item.label,
    label: item.label,
    primary: item.averageSeconds,
    primaryText: `${formatDurationShort(item.averageSeconds)} avg`,
    meta: `${item.documentCount} ${item.documentCount === 1 ? "doc" : "docs"}`,
  }));

  const attentionSummaryParts = [
    `${proposals.hotCount} hot ${proposals.hotCount === 1 ? "proposal" : "proposals"}`,
    ...(campaigns.needsReplyCount > 0
      ? [`${campaigns.needsReplyCount} campaign ${campaigns.needsReplyCount === 1 ? "reply" : "replies"} waiting`]
      : []),
    `${pipeline.stalledCount} stalled ${pipeline.stalledCount === 1 ? "opportunity" : "opportunities"}${pipeline.name ? ` in ${pipeline.name}` : ""}`,
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <KpiCard
          label={`Open pipeline${inPipeline}`}
          value={formatMoneyTotals(pipeline.openValue, true)}
          detail={`${pipeline.openCount} open · Weighted ${formatMoneyTotals(pipeline.weightedValue, true)}`}
        />
        <KpiCard
          label={`Won (${scope.rangeLabel.toLowerCase()})${inPipeline}`}
          value={formatMoneyTotals(pipeline.wonValue, true)}
          detail={`${pipeline.wonCount} won, ${pipeline.lostCount} lost`}
          tone={pipeline.wonCount > 0 ? "success" : "default"}
        />
        <KpiCard
          label={`Win rate${inPipeline}`}
          value={formatPercent(pipeline.winRate)}
          detail={pipeline.medianCycleDays !== null ? `Median cycle ${formatDaysShort(pipeline.medianCycleDays)}` : undefined}
          delta={winDelta}
          tone={pipeline.winRate !== null && pipeline.winRate >= 0.35 ? "success" : "default"}
        />
        <KpiCard
          label="Campaign replies"
          value={campaigns.repliedCount.toLocaleString("en-GB")}
          detail={
            campaigns.contactedCount > 0
              ? `${formatPercent(campaigns.replyRate)} of ${campaigns.contactedCount.toLocaleString("en-GB")} contacted${campaigns.needsReplyCount > 0 ? ` · ${campaigns.needsReplyCount} waiting` : ""}`
              : `${campaigns.activeCampaigns} active ${campaigns.activeCampaigns === 1 ? "campaign" : "campaigns"}`
          }
          delta={replyDelta}
          tone={campaigns.repliedCount > 0 ? "success" : "default"}
        />
        <KpiCard
          label="Proposals opened"
          value={formatPercent(proposals.openRate)}
          detail={`${proposals.openedCount} of ${proposals.sentCount} sent`}
          delta={openDelta}
        />
        <KpiCard
          label="Proposals signed"
          value={formatPercent(proposals.signRate)}
          detail={
            proposals.averageReadingSeconds !== null
              ? `Avg read ${formatDurationShort(proposals.averageReadingSeconds)}`
              : `${proposals.signedCount} signed`
          }
          delta={signDelta}
          tone={proposals.signedCount > 0 ? "success" : "default"}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title={`${hasMoneyTrend ? `Won value (${primaryCurrency})` : "Won opportunities"}${inPipeline}`}
          trailing={<span className="caption-style text-subtle">{scope.rangeLabel}</span>}
          caption="Based on when opportunities reached a won stage."
        >
          <ColumnBarChart
            points={wonPoints}
            primaryLabel={hasMoneyTrend ? `Won (${primaryCurrency})` : "Won"}
            primaryClass="bg-trend"
            ariaLabel={`${scope.rangeLabel}: ${pipeline.wonCount} won${hasMoneyTrend ? ` (${formatMoneyTotals(pipeline.wonValue)})` : ""}`}
            emptyLabel="No won opportunities in this period."
          />
        </Panel>

        <Panel
          title="Proposal activity"
          trailing={<span className="caption-style text-subtle">{scope.rangeLabel}</span>}
          caption="First opens and signatures, by the date they happened."
        >
          <ColumnBarChart
            points={proposalPoints}
            primaryLabel="Opened"
            secondaryLabel="Signed"
            primaryClass="bg-foreground/25"
            secondaryClass="bg-trend"
            ariaLabel={`${scope.rangeLabel}: ${openedInPeriod} first opened, ${signedInPeriod} signed`}
            emptyLabel="No proposal activity in this period."
          />
        </Panel>
      </div>

      {tabRows.length > 0 && (
        <Panel
          title="Most read proposal tabs"
          trailing={
            <Link href={proposalsHref} className="caption-style text-subtle hover:text-foreground transition-colors">
              Full proposal analytics
            </Link>
          }
          caption="Average client dwell time per tab across active proposals."
        >
          <HorizontalComparisonBars rows={tabRows} primaryClass="bg-primary" />
        </Panel>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2>Needs attention</h2>
          <span className="caption-style text-subtle">{attentionSummaryParts.join(" · ")}</span>
        </div>

        {attention.length === 0 ? (
          <div className="border-border bg-surface-panel rounded-lg border px-4 py-6">
            <p className="caption-style text-subtle">No stalled opportunities, waiting replies, or hot unsigned proposals right now.</p>
          </div>
        ) : (
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[600px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Record</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Company</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Signal</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Value</th>
                </tr>
              </thead>
              <tbody>
                {attention.map((item) => (
                  <tr key={item.id} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="px-3.5 py-2.5">
                      <div className="flex items-center gap-2">
                        <Tag
                          tone={item.kind === "proposal" ? "purple" : item.kind === "campaign" ? "blue" : "amber"}
                          size="sm"
                        >
                          {item.kind === "proposal" ? "Proposal" : item.kind === "campaign" ? "Reply" : "Stalled"}
                        </Tag>
                        <Link href={item.href} className="ui-style text-foreground hover:underline">
                          {item.title}
                        </Link>
                      </div>
                    </td>
                    <td className="px-3.5 py-2.5">
                      {item.companyHref ? (
                        <Link href={item.companyHref} className="ui-style text-subtle hover:text-foreground">
                          {item.companyName}
                        </Link>
                      ) : (
                        <span className="ui-style text-subtle">{item.companyName}</span>
                      )}
                    </td>
                    <td className="caption-style text-subtle px-3.5 py-2.5">{item.signal}</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{item.valueLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
