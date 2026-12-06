import Link from "next/link";
import {
  ColumnBarChart,
  HorizontalComparisonBars,
  KpiCard,
  Panel,
} from "@/components/analytics/charts";
import {
  formatCountDelta,
  formatDurationShort,
  formatPercent,
  formatRateDelta,
  formatUsdSpend,
} from "@/lib/analytics/format";
import type { SystemsAnalytics } from "@/lib/analytics/types";
import { cn } from "@/lib/utils";

function formatShortDate(iso: string | null) {
  if (!iso) return "Never";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "Europe/London",
  }).format(new Date(iso));
}

const WORKFLOW_STATUS_LABELS: Record<SystemsAnalytics["workflows"]["rows"][number]["status"], string> = {
  active: "Active",
  paused: "Paused",
  draft: "Draft",
  deleted: "Deleted",
};

export default function SystemsTab({ data }: { data: SystemsAnalytics }) {
  const runsDelta = formatCountDelta(data.workflows.runsInPeriod, data.workflows.previousRuns);
  const successDelta = formatRateDelta(data.workflows.successRate, data.workflows.previousSuccessRate);
  const lookupsDelta = formatCountDelta(data.enrichment.totalLookups, data.enrichment.previousLookups);
  const hitRateDelta = formatRateDelta(data.enrichment.hitRate, data.enrichment.previousHitRate);

  const workflowTrendPoints = data.workflows.trend.map((point) => ({
    key: point.key,
    label: point.label,
    primary: point.succeeded,
    secondary: point.failed,
    title: `${point.label}: ${point.succeeded} succeeded, ${point.failed} failed`,
  }));

  const enrichmentTrendPoints = data.spendTrend.map((point) => ({
    key: point.key,
    label: point.label,
    primary: point.lookups,
    title: `${point.label}: ${point.lookups} ${point.lookups === 1 ? "lookup" : "lookups"}, ${formatUsdSpend(point.spendUsd)} data spend`,
  }));

  const fieldRows = data.enrichment.fields.map((row) => ({
    id: row.field,
    label: row.label,
    primary: row.lookups,
    secondary: row.found,
    primaryText: `${row.lookups.toLocaleString("en-GB")} lookups`,
    secondaryText: row.hitRate !== null ? `${formatPercent(row.hitRate)} hit` : undefined,
  }));

  const workflowDetailParts = [
    `${data.workflows.activeCount} active`,
    data.workflows.waitingCount > 0 ? `${data.workflows.waitingCount} waiting` : null,
    data.workflows.failedCount > 0 ? `${data.workflows.failedCount} failed` : null,
    data.workflows.skippedCount > 0 ? `${data.workflows.skippedCount} skipped` : null,
  ].filter(Boolean);

  const workflowOwnerNote = data.workflows.scopedToViewerOnly ? "Your workflows only" : null;

  const spendDetail =
    data.usage.totalCalls > 0
      ? `${data.usage.totalCalls.toLocaleString("en-GB")} ${data.usage.totalCalls === 1 ? "call" : "calls"} · ${data.usage.totalRows.toLocaleString("en-GB")} rows`
      : "No paid data calls in period";

  const rawSpendDelta =
    data.usage.previousSpendUsd > 0
      ? formatCountDelta(
          Math.round(data.usage.totalSpendUsd * 10_000),
          Math.round(data.usage.previousSpendUsd * 10_000),
        )
      : null;
  const spendDelta = rawSpendDelta ? { text: rawSpendDelta.text, tone: "neutral" as const } : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={`${workflowOwnerNote ? "Your workflow runs" : "Workflow runs"} (${data.scope.rangeLabel.toLowerCase()})`}
          value={data.workflows.runsInPeriod.toLocaleString("en-GB")}
          detail={workflowDetailParts.join(" · ") || "No active workflows"}
          delta={runsDelta}
        />
        <KpiCard
          label={workflowOwnerNote ? "Your workflow success rate" : "Workflow success rate"}
          value={formatPercent(data.workflows.successRate)}
          detail={
            data.workflows.medianDurationSeconds !== null
              ? `Median work time ${formatDurationShort(data.workflows.medianDurationSeconds)}`
              : "Completed runs excluding tests"
          }
          delta={successDelta}
          tone={
            data.workflows.successRate !== null
              ? data.workflows.successRate >= 0.9
                ? "success"
                : data.workflows.successRate < 0.75
                  ? "danger"
                  : "warning"
              : "default"
          }
        />
        <KpiCard
          label="Enrichment lookups"
          value={data.enrichment.totalLookups.toLocaleString("en-GB")}
          detail={
            data.enrichment.hitRate !== null
              ? `${formatPercent(data.enrichment.hitRate)} hit rate · ${data.enrichment.foundCount} ${data.enrichment.foundCount === 1 ? "hit" : "hits"}`
              : "No enrichment lookups in period"
          }
          delta={hitRateDelta ?? lookupsDelta}
          tone={
            data.enrichment.hitRate !== null && data.enrichment.hitRate >= 0.75 ? "success" : "default"
          }
        />
        <KpiCard
          label="Data API spend"
          value={formatUsdSpend(data.usage.totalSpendUsd)}
          detail={spendDetail}
          delta={spendDelta}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Workflow runs over time"
          trailing={
            <Link href="/workflows" className="caption-style text-subtle hover:text-foreground transition-colors">
              Open workflows
            </Link>
          }
          caption={
            data.workflows.scopedToViewerOnly
              ? "Workflow runs are private to each member; showing your own. Succeeded and failed runs only, without test runs and loop sub-runs."
              : "Succeeded and failed runs only, without test runs and loop sub-runs."
          }
        >
          <ColumnBarChart
            points={workflowTrendPoints}
            primaryLabel="Succeeded"
            secondaryLabel="Failed"
            primaryClass="bg-trend"
            secondaryClass="bg-danger"
            ariaLabel="Workflow runs over time"
            emptyLabel={data.workflows.runsInPeriod > 0 ? "No runs succeeded or failed in this period." : "No workflow runs in this period."}
          />
        </Panel>

        <Panel
          title="Enrichment activity"
          caption={`Lookups in ${data.scope.rangeLabel.toLowerCase()} for ${data.scope.memberLabel}.`}
        >
          <ColumnBarChart
            points={enrichmentTrendPoints}
            primaryLabel="Lookups"
            primaryClass="bg-primary"
            ariaLabel="Enrichment lookups over time"
            emptyLabel="No enrichment lookups in this period."
          />
        </Panel>
      </div>

      <Panel
        title="Workflow breakdown"
        caption={[
          workflowOwnerNote,
          `${data.workflows.activeCount} active`,
          `${data.workflows.pausedCount} paused`,
          `${data.workflows.draftCount} draft`,
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        {data.workflows.rows.length === 0 ? (
          <p className="caption-style text-subtle py-4 text-center">No workflows yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle py-2 pr-3 font-medium">Workflow</th>
                  <th className="caption-style text-subtle px-2 py-2 font-medium">Status</th>
                  <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Runs</th>
                  <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Success</th>
                  <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Failed</th>
                  <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Waiting</th>
                  <th className="caption-style text-subtle py-2 pl-2 text-right font-medium">Last run</th>
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {data.workflows.rows.map((row) => (
                  <tr key={row.id} className="hover:bg-surface-hover/50 transition-colors">
                    <td className="ui-style text-foreground py-2 pr-3 font-medium">
                      {row.href ? (
                        <Link href={row.href} className="hover:underline">
                          {row.name}
                        </Link>
                      ) : (
                        row.name
                      )}
                    </td>
                    <td className="caption-style px-2 py-2">
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 font-medium",
                          row.status === "active"
                            ? "bg-trend/15 text-trend"
                            : "bg-surface-hover text-subtle",
                        )}
                      >
                        {WORKFLOW_STATUS_LABELS[row.status]}
                      </span>
                    </td>
                    <td className="ui-style text-foreground px-2 py-2 text-right tabular-nums">
                      {row.runs.toLocaleString("en-GB")}
                    </td>
                    <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                      {formatPercent(row.successRate)}
                    </td>
                    <td
                      className={cn(
                        "ui-style px-2 py-2 text-right tabular-nums",
                        row.failed > 0 ? "text-danger font-medium" : "text-faint",
                      )}
                    >
                      {row.failed.toLocaleString("en-GB")}
                    </td>
                    <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                      {row.waiting.toLocaleString("en-GB")}
                    </td>
                    <td className="caption-style text-subtle py-2 pl-2 text-right tabular-nums">
                      {formatShortDate(row.lastRunAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Enrichment by field"
          caption="A hit is a match found, or an email confirmed valid or invalid."
        >
          <HorizontalComparisonBars
            rows={fieldRows}
            primaryLabel="Lookups"
            secondaryLabel="Hits"
            primaryClass="bg-foreground/20"
            secondaryClass="bg-trend"
            emptyLabel="No enrichment lookups in this period."
          />
        </Panel>

        <Panel title="Enrichment by provider" caption="One lookup can try several providers.">
          {data.enrichment.providers.length === 0 ? (
            <p className="caption-style text-subtle py-4 text-center">No enrichment lookups in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-border border-b">
                    <th className="caption-style text-subtle py-2 pr-3 font-medium">Provider</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Lookups</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Hits</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Hit rate</th>
                    <th className="caption-style text-subtle py-2 pl-2 text-right font-medium">Failed</th>
                  </tr>
                </thead>
                <tbody className="divide-border divide-y">
                  {data.enrichment.providers.map((row) => (
                    <tr key={row.provider}>
                      <td className="ui-style text-foreground py-2 pr-3 font-medium">{row.provider}</td>
                      <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                        {row.lookups.toLocaleString("en-GB")}
                      </td>
                      <td className="ui-style text-foreground px-2 py-2 text-right tabular-nums">
                        {row.found.toLocaleString("en-GB")}
                      </td>
                      <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                        {formatPercent(row.hitRate)}
                      </td>
                      <td
                        className={cn(
                          "ui-style py-2 pl-2 text-right tabular-nums",
                          row.failed > 0 ? "text-danger" : "text-faint",
                        )}
                      >
                        {row.failed.toLocaleString("en-GB")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel
          title="Data API spend by endpoint"
          className="lg:col-span-2"
          caption={`Tracked provider calls in ${data.scope.rangeLabel.toLowerCase()} for ${data.scope.memberLabel}.`}
        >
          {data.usage.providers.length === 0 ? (
            <p className="caption-style text-subtle py-4 text-center">No data API usage in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-border border-b">
                    <th className="caption-style text-subtle py-2 pr-3 font-medium">Provider</th>
                    <th className="caption-style text-subtle px-2 py-2 font-medium">Endpoint</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Calls</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Rows</th>
                    <th className="caption-style text-subtle py-2 pl-2 text-right font-medium">Spend</th>
                  </tr>
                </thead>
                <tbody className="divide-border divide-y">
                  {data.usage.providers.map((row) => (
                    <tr key={`${row.provider}-${row.agent}`}>
                      <td className="ui-style text-foreground py-2 pr-3 font-medium">{row.provider}</td>
                      <td className="caption-style text-subtle px-2 py-2 font-mono">{row.agent}</td>
                      <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                        {row.calls.toLocaleString("en-GB")}
                      </td>
                      <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                        {row.rows.toLocaleString("en-GB")}
                      </td>
                      <td className="ui-style text-foreground py-2 pl-2 text-right font-medium tabular-nums">
                        {formatUsdSpend(row.spendUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title="AI fields this month"
          trailing={
            <Link
              href="/settings/ai-fields"
              className="caption-style text-subtle hover:text-foreground transition-colors"
            >
              Configure
            </Link>
          }
          caption="Whole workspace."
        >
          <div className="flex flex-col gap-3">
            <div className="border-border flex items-baseline justify-between border-b pb-2.5">
              <span className="caption-style text-subtle">Yes/no and pick checks</span>
              <span className="ui-style text-foreground font-medium tabular-nums">
                {data.aiFields.decisions.toLocaleString("en-GB")}
              </span>
            </div>
            <div className="flex items-baseline justify-between">
              <span className="caption-style text-subtle">Other web checks</span>
              <span className="ui-style text-foreground font-medium tabular-nums">
                {data.aiFields.tasks.toLocaleString("en-GB")}
              </span>
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
}
