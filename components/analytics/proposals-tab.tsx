import Link from "next/link";
import Tag from "@/components/_ui/tag";
import { HorizontalComparisonBars, KpiCard, OutcomeStrip, Panel } from "@/components/analytics/charts";
import { statusTag } from "@/components/proposals/status";
import {
  formatDaysShort,
  formatDurationShort,
  formatHoursShort,
  formatMoneyTotals,
  formatPercent,
  formatRateDelta,
} from "@/lib/analytics/format";
import type { ProposalAnalytics } from "@/lib/analytics/types";
import { relativeWhen } from "@/lib/companies";

export default function ProposalsTab({ data }: { data: ProposalAnalytics }) {
  const openDelta = formatRateDelta(data.openRate, data.previousOpenRate);
  const signDelta = formatRateDelta(data.signRate, data.previousSignRate);

  const funnelRows = [
    { id: "sent", label: "Sent", primary: data.sentCount, primaryText: String(data.sentCount) },
    {
      id: "opened",
      label: "Opened",
      primary: data.openedCount,
      primaryText: `${data.openedCount} (${formatPercent(data.openRate)})`,
    },
    {
      id: "engaged",
      label: "Read 30s+ or file opened",
      primary: data.engagedCount,
      primaryText: String(data.engagedCount),
    },
    {
      id: "signed",
      label: "Signed",
      primary: data.signedCount,
      primaryText: `${data.signedCount} (${formatPercent(data.signRate)})`,
    },
    {
      id: "completed",
      label: "Completed (both sides)",
      primary: data.completedCount,
      primaryText: String(data.completedCount),
    },
  ];

  const hasSignedVsUnsigned = data.tabDwell.some(
    (row) => row.signedAverageSeconds !== null && row.unsignedAverageSeconds !== null,
  );

  const dwellRows = data.tabDwell.map((row) => ({
    id: row.label,
    label: row.label,
    primary: hasSignedVsUnsigned ? (row.signedAverageSeconds ?? 0) : row.averageSeconds,
    primaryText: hasSignedVsUnsigned
      ? `Signed ${row.signedAverageSeconds !== null ? formatDurationShort(row.signedAverageSeconds) : "none"}`
      : `Avg ${formatDurationShort(row.averageSeconds)}`,
    secondary: hasSignedVsUnsigned ? (row.unsignedAverageSeconds ?? 0) : undefined,
    secondaryText: hasSignedVsUnsigned
      ? `Unsigned ${row.unsignedAverageSeconds !== null ? formatDurationShort(row.unsignedAverageSeconds) : "none"}`
      : undefined,
    meta: `${row.documentCount} ${row.documentCount === 1 ? "doc" : "docs"}`,
  }));

  const waitingCount =
    data.sentCount - data.signedCount - data.declinedCount - data.expiredCount - data.withdrawnCount;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <KpiCard
          label={`Sent (${data.scope.rangeLabel.toLowerCase()})`}
          value={String(data.sentCount)}
          detail={`${formatMoneyTotals(data.sentValue, true)} first year · ${data.draftCount} ${data.draftCount === 1 ? "draft" : "drafts"}`}
        />
        <KpiCard
          label="Open rate (of sent)"
          value={formatPercent(data.openRate)}
          detail={
            data.medianHoursToOpen !== null
              ? `Median ${formatHoursShort(data.medianHoursToOpen)} to first open`
              : `${data.openedCount} opened`
          }
          delta={openDelta}
        />
        <KpiCard
          label="Sign rate (of sent)"
          value={formatPercent(data.signRate)}
          detail={
            data.medianDaysToSign !== null
              ? `Median ${formatDaysShort(data.medianDaysToSign)} to sign`
              : `${data.signedCount} signed`
          }
          delta={signDelta}
          tone={data.signedCount > 0 ? "success" : "default"}
        />
        <KpiCard
          label="Average reading time"
          value={data.averageReadingSeconds !== null ? formatDurationShort(data.averageReadingSeconds) : "None"}
          detail={`${data.knowledgeFileOpens} ${data.knowledgeFileOpens === 1 ? "file open" : "file opens"} · ${data.pdfDownloads} ${data.pdfDownloads === 1 ? "PDF download" : "PDF downloads"}`}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Per-tab dwell time"
          trailing={<span className="caption-style text-subtle">{data.scope.rangeLabel}</span>}
          caption="Average client reading time by tab in this period, whenever sent."
        >
          <HorizontalComparisonBars
            rows={dwellRows}
            primaryLabel={hasSignedVsUnsigned ? "Signed proposals" : "Average dwell"}
            secondaryLabel={hasSignedVsUnsigned ? "Unsigned or declined" : undefined}
            primaryClass="bg-trend"
            secondaryClass="bg-foreground/30"
            emptyLabel="No reading dwell recorded in this period."
          />
        </Panel>

        <Panel
          title="Proposal conversion funnel"
          trailing={<span className="caption-style text-subtle">{data.sentCount} sent</span>}
          caption={
            data.stepsTotal > 0
              ? `Documents sent in this period. Steps done on all active documents: ${data.stepsDone} of ${data.stepsTotal}.`
              : "Documents sent in this period."
          }
        >
          <HorizontalComparisonBars
            rows={funnelRows}
            maxOverride={Math.max(1, data.sentCount)}
            primaryClass="bg-primary"
            emptyLabel="No proposals sent in this period."
          />
          <OutcomeStrip
            segments={[
              { id: "signed", label: "Signed", value: data.signedCount, colorClass: "bg-trend" },
              { id: "waiting", label: "Waiting", value: waitingCount, colorClass: "bg-primary" },
              { id: "declined", label: "Declined", value: data.declinedCount, colorClass: "bg-danger" },
              { id: "expired", label: "Expired", value: data.expiredCount, colorClass: "bg-warning" },
              { id: "withdrawn", label: "Withdrawn", value: data.withdrawnCount, colorClass: "bg-foreground/30" },
            ]}
          />
        </Panel>
      </div>

      {data.templates.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2>By template</h2>
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[540px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Template</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Sent</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Open rate</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Sign rate</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Signed first-year value</th>
                </tr>
              </thead>
              <tbody>
                {data.templates.map((row) => (
                  <tr key={row.templateId ?? row.name} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="ui-style text-foreground px-3.5 py-2.5">{row.name}</td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">{row.sent}</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.openRate)}
                    </td>
                    <td className="ui-style text-trend px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.signRate)}
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {formatMoneyTotals(row.signedValue, true)}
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
          <h2>Proposal engagement</h2>
          <span className="caption-style text-subtle">
            {data.documentCount > data.documents.length ? `${data.documents.length} of ${data.documentCount.toLocaleString("en-GB")} · ` : ""}
            All-time views and read time, hot first
          </span>
        </div>
        {data.documents.length === 0 ? (
          <div className="border-border bg-surface-panel rounded-lg border px-4 py-6">
            <p className="caption-style text-subtle">No sent proposals or NDAs in this period.</p>
          </div>
        ) : (
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[740px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Document</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Company</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Status</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Views</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Read time</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Top tab</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Value</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Last activity</th>
                </tr>
              </thead>
              <tbody>
                {data.documents.map((doc) => {
                  const tag = statusTag(doc.status);
                  const lastTime = doc.completedAt ?? doc.lastViewedAt ?? doc.sentAt;
                  return (
                    <tr key={doc.id} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                      <td className="px-3.5 py-2.5">
                        <div className="flex items-center gap-2">
                          <Link href={doc.href} className="ui-style text-foreground hover:underline">
                            {doc.title}
                          </Link>
                          {doc.hot && (
                            <Tag tone="amber" size="sm">
                              Hot
                            </Tag>
                          )}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        {doc.companyHref ? (
                          <Link href={doc.companyHref} className="ui-style text-subtle hover:text-foreground">
                            {doc.companyName}
                          </Link>
                        ) : (
                          <span className="ui-style text-subtle">{doc.companyName}</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5">
                        <Tag tone={tag.tone} size="sm">
                          {tag.label}
                        </Tag>
                      </td>
                      <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{doc.viewCount}</td>
                      <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                        {formatDurationShort(doc.readingSeconds)}
                      </td>
                      <td className="caption-style text-subtle px-3.5 py-2.5">
                        {doc.topTabLabel ? `${doc.topTabLabel} (${formatDurationShort(doc.topTabSeconds)})` : "None"}
                      </td>
                      <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{doc.totalLabel}</td>
                      <td className="caption-style text-subtle px-3.5 py-2.5">
                        {lastTime ? relativeWhen(lastTime) : "None"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
