import {
  ColumnBarChart,
  HorizontalComparisonBars,
  KpiCard,
  OutcomeStrip,
  Panel,
} from "@/components/analytics/charts";
import { formatCountDelta, formatPercent } from "@/lib/analytics/format";
import type { GrowthAnalytics } from "@/lib/analytics/types";

const SINGULAR_ACTIVITY_LABELS: Record<GrowthAnalytics["activities"][number]["type"], string> = {
  meeting: "meeting",
  note: "note",
  research: "research",
  call: "call",
  linkedin: "LinkedIn",
  agent_update: "agent update",
  other: "other",
};

export default function GrowthTab({ data }: { data: GrowthAnalytics }) {
  const companiesDelta = formatCountDelta(data.companiesAdded, data.previousCompaniesAdded);
  const contactsDelta = formatCountDelta(data.contactsAdded, data.previousContactsAdded);
  const activityDelta = formatCountDelta(data.activityCount, data.previousActivityCount);

  const trendPoints = data.trend.map((point) => ({
    key: point.key,
    label: point.label,
    primary: point.contacts,
    secondary: point.companies,
    title: `${point.label}: ${point.companies} ${point.companies === 1 ? "company" : "companies"}, ${point.contacts} ${point.contacts === 1 ? "contact" : "contacts"}`,
  }));

  const lifecycleRows = data.lifecycles.map((row) => ({
    id: row.lifecycle,
    label: row.label,
    primary: row.count,
    primaryText: row.count.toLocaleString("en-GB"),
    meta: row.addedInPeriod > 0 ? `+${row.addedInPeriod} in period` : undefined,
  }));

  const activityRows = data.activities.map((row) => ({
    id: row.type,
    label: row.label,
    primary: row.count,
    secondary: row.previousCount > 0 ? row.previousCount : undefined,
    primaryText: row.count.toLocaleString("en-GB"),
    secondaryText: row.previousCount > 0 ? `Prior ${row.previousCount}` : undefined,
  }));

  const topActivitiesSummary =
    data.activities.length > 0
      ? data.activities
          .slice(0, 2)
          .map((item) => `${item.count} ${item.count === 1 || item.type === "linkedin" ? SINGULAR_ACTIVITY_LABELS[item.type] : item.label.toLowerCase()}`)
          .join(" · ")
      : "Meetings, notes, calls, and research";

  const hasHealthData = data.health.healthy + data.health.watch + data.health.atRisk > 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={`Companies added (${data.scope.rangeLabel.toLowerCase()})`}
          value={data.companiesAdded.toLocaleString("en-GB")}
          detail={`${data.totalCompanies.toLocaleString("en-GB")} total active`}
          delta={companiesDelta}
        />
        <KpiCard
          label={`Contacts added (${data.scope.rangeLabel.toLowerCase()})`}
          value={data.contactsAdded.toLocaleString("en-GB")}
          detail={`${data.totalContacts.toLocaleString("en-GB")} total active`}
          delta={contactsDelta}
        />
        <KpiCard
          label="Enriched companies"
          value={formatPercent(data.enrichedRate)}
          detail={`${data.enrichedCompanies.toLocaleString("en-GB")} of ${data.enrichableCompanies.toLocaleString("en-GB")} with a website`}
          tone={data.enrichedRate !== null && data.enrichedRate >= 0.7 ? "success" : "default"}
        />
        <KpiCard
          label="CRM touches"
          value={data.activityCount.toLocaleString("en-GB")}
          detail={topActivitiesSummary}
          delta={activityDelta}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Records added"
          trailing={<span className="caption-style text-subtle">{data.scope.rangeLabel}</span>}
          caption="New contacts overlaid with new companies created in this period."
        >
          <ColumnBarChart
            points={trendPoints}
            primaryLabel="Contacts"
            secondaryLabel="Companies"
            primaryClass="bg-foreground/25"
            secondaryClass="bg-primary"
            ariaLabel={`${data.scope.rangeLabel}: ${data.companiesAdded} companies and ${data.contactsAdded} contacts added`}
            emptyLabel="No new companies or contacts in this period."
          />
        </Panel>

        <Panel
          title="Company lifecycle"
          trailing={<span className="caption-style text-subtle">{data.totalCompanies.toLocaleString("en-GB")} active</span>}
          caption="Current lifecycle stage across active companies."
        >
          <div className="flex flex-col gap-4">
            <HorizontalComparisonBars
              rows={lifecycleRows}
              primaryClass="bg-primary"
              emptyLabel="No active companies yet."
            />
            {hasHealthData && (
              <div className="border-border border-t pt-3">
                <p className="caption-style text-subtle mb-2">Account health</p>
                <OutcomeStrip
                  segments={[
                    { id: "healthy", label: "Healthy", value: data.health.healthy, colorClass: "bg-trend" },
                    { id: "watch", label: "Watch", value: data.health.watch, colorClass: "bg-warning" },
                    { id: "at_risk", label: "At risk", value: data.health.atRisk, colorClass: "bg-destructive" },
                    { id: "unset", label: "Unset", value: data.health.unset, colorClass: "bg-foreground/20" },
                  ]}
                />
              </div>
            )}
          </div>
        </Panel>
      </div>

      <Panel
        title="CRM touches by type"
        trailing={<span className="caption-style text-subtle">{data.scope.rangeLabel}</span>}
        caption="Meetings, notes, research, calls, and LinkedIn touches logged on records, compared with the prior period."
      >
        <HorizontalComparisonBars
          rows={activityRows}
          primaryLabel="This period"
          secondaryLabel="Prior period"
          primaryClass="bg-trend"
          secondaryClass="bg-foreground/30"
          emptyLabel="No CRM touches logged in this period."
        />
      </Panel>

      {data.sources.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2>Companies by source</h2>
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[600px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Source</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Added</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Total</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Prospects &amp; customers</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Enriched</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Open opportunities</th>
                </tr>
              </thead>
              <tbody>
                {data.sources.map((row) => (
                  <tr key={row.source} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="ui-style text-foreground px-3.5 py-2.5">{row.source}</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{row.addedInPeriod}</td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">{row.total}</td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">
                      {row.prospectsAndCustomers}
                    </td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">
                      {formatPercent(row.enrichedRate)}
                    </td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {row.openOpportunities}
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
