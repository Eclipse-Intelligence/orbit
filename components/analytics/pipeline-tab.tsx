import Link from "next/link";
import { NativeSelect } from "@/components/_ui/native-select";
import { HorizontalComparisonBars, KpiCard, Panel } from "@/components/analytics/charts";
import {
  formatCurrencyAmount,
  formatDaysShort,
  formatMoneyTotals,
  formatPercent,
  formatRateDelta,
} from "@/lib/analytics/format";
import type { PipelineAnalytics } from "@/lib/analytics/types";
import { companyHref } from "@/lib/crm/hrefs";
import { cn } from "@/lib/utils";

export default function PipelineTab({
  data,
  onSelectPipeline,
}: {
  data: PipelineAnalytics;
  onSelectPipeline: (pipelineId: string) => void;
}) {
  const sales = data.selectedPipeline?.kind !== "board";
  const winDelta = formatRateDelta(data.winRate, data.previousWinRate);
  const stalledRule = `Quiet ${data.stalledDays}+ days${data.scope.memberFilter === "me" ? ", no task due" : ""}`;
  const openStages = data.stages.filter((stage) => !stage.isWon && !stage.isLost);

  const conversionRows = openStages.map((stage) => ({
    id: stage.stageId,
    label: stage.name,
    primary: stage.conversionToWon !== null ? Math.round(stage.conversionToWon * 100) : 0,
    primaryText: formatPercent(stage.conversionToWon),
    meta: `${stage.reachedWon}/${stage.dealsEntered} won`,
  }));

  const velocityRows = openStages.map((stage) => ({
    id: stage.stageId,
    label: stage.name,
    primary: stage.daysInStage?.current.median ?? 0,
    primaryText: stage.daysInStage?.current.median !== null && stage.daysInStage?.current.median !== undefined
      ? `Current ${formatDaysShort(stage.daysInStage.current.median)}`
      : "No open",
    secondary: stage.daysInStage?.past.median ?? 0,
    secondaryText:
      stage.daysInStage?.past.median !== null && stage.daysInStage?.past.median !== undefined
        ? `Past ${formatDaysShort(stage.daysInStage.past.median)}`
        : "No past",
  }));

  return (
    <div className="flex flex-col gap-6">
      {data.pipelines.length > 1 && data.selectedPipeline && (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="analytics-pipeline-select" className="caption-style text-subtle">
            Pipeline
          </label>
          <NativeSelect
            id="analytics-pipeline-select"
            value={data.selectedPipeline.id}
            onChange={(event) => onSelectPipeline(event.target.value)}
            className="h-[30px] w-auto min-w-[12rem] py-0 text-[13px]"
          >
            {data.pipelines.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </NativeSelect>
        </div>
      )}

      <div className={cn("grid grid-cols-2 gap-3", sales && "sm:grid-cols-4")}>
        <KpiCard
          label="Open pipeline"
          value={formatMoneyTotals(data.openValue, true)}
          detail={`${data.openCount} open · Weighted ${formatMoneyTotals(data.weightedValue, true)}`}
        />
        {sales && (
          <>
            <KpiCard
              label="Win rate"
              value={formatPercent(data.winRate)}
              detail={`${data.wonCount} won, ${data.lostCount} lost`}
              delta={winDelta}
              tone={data.winRate !== null && data.winRate >= 0.35 ? "success" : "default"}
            />
            <KpiCard
              label="Median sales cycle"
              value={formatDaysShort(data.medianCycleDays)}
              detail={data.averageCycleDays !== null ? `Average ${formatDaysShort(data.averageCycleDays)}` : "No won opportunities"}
            />
          </>
        )}
        <KpiCard
          label="Stalled"
          value={data.stalledCount.toLocaleString("en-GB")}
          detail={stalledRule}
          tone={data.stalledCount > 0 ? "warning" : "success"}
        />
      </div>

      <div className={cn("grid grid-cols-1 gap-4", sales && "lg:grid-cols-2")}>
        {sales && (
          <Panel
            title="Stage conversion to won"
            trailing={<span className="caption-style text-subtle">{data.scope.rangeLabel}</span>}
            caption="Share of opportunities entering each stage in this period that reached Won."
          >
            <HorizontalComparisonBars
              rows={conversionRows}
              maxOverride={100}
              primaryLabel="Conversion to won (%)"
              primaryClass="bg-trend"
              emptyLabel="No active stages on this pipeline."
            />
          </Panel>
        )}

        <Panel
          title="Stage velocity (median days)"
          trailing={<span className="caption-style text-subtle">{data.scope.rangeLabel}</span>}
          caption="Current open stays compared with completed stays that left the stage."
        >
          <HorizontalComparisonBars
            rows={velocityRows}
            primaryLabel="Current open"
            secondaryLabel="Past stays"
            primaryClass="bg-warning"
            secondaryClass="bg-foreground/30"
            marker={{ value: data.stalledDays, label: `Stalled (${data.stalledDays}d)` }}
            emptyLabel="No stage velocity data yet."
          />
        </Panel>
      </div>

      <section className="flex flex-col gap-3">
        <h2>Stage breakdown</h2>
        {data.stages.length === 0 ? (
          <div className="border-border bg-surface-panel rounded-lg border px-4 py-6">
            <p className="caption-style text-subtle">No stages on this pipeline.</p>
          </div>
        ) : (
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[680px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Stage</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Now</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Entered</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Median days</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Forward</th>
                  {sales && <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Won</th>}
                  {sales && <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Lost</th>}
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Stalled</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Open value</th>
                </tr>
              </thead>
              <tbody>
                {data.stages.map((stage) => (
                  <tr key={stage.stageId} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="ui-style text-foreground px-3.5 py-2.5 font-medium">{stage.name}</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{stage.inStageNow}</td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">{stage.entered}</td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">
                      {stage.daysInStage ? formatDaysShort(stage.daysInStage.all.median) : "None"}
                    </td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">{stage.outcomes.forward}</td>
                    {sales && <td className="ui-style text-trend px-3.5 py-2.5 text-right tabular-nums">{stage.outcomes.won}</td>}
                    {sales && <td className="ui-style text-danger px-3.5 py-2.5 text-right tabular-nums">{stage.outcomes.lost}</td>}
                    <td className="ui-style text-warning px-3.5 py-2.5 text-right tabular-nums">{stage.outcomes.stalled}</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {stage.isWon || stage.isLost ? "Closed" : formatMoneyTotals(stage.openValue, true)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data.sources.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2>By source</h2>
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[540px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Source</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Created</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Open</th>
                  {sales && <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Won</th>}
                  {sales && <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Lost</th>}
                  {sales && <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Won value</th>}
                </tr>
              </thead>
              <tbody>
                {data.sources.map((row) => (
                  <tr key={row.source} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="ui-style text-foreground px-3.5 py-2.5">{row.source}</td>
                    <td className="ui-style text-subtle px-3.5 py-2.5 text-right tabular-nums">{row.created}</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">{row.open}</td>
                    {sales && <td className="ui-style text-trend px-3.5 py-2.5 text-right tabular-nums">{row.won}</td>}
                    {sales && <td className="ui-style text-danger px-3.5 py-2.5 text-right tabular-nums">{row.lost}</td>}
                    {sales && (
                      <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                        {formatMoneyTotals(row.wonValue, true)}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2>Stalled opportunities</h2>
          <span className="caption-style text-subtle">
            {data.stalledCount > data.stalled.length ? `${data.stalled.length} of ${data.stalledCount.toLocaleString("en-GB")} · ` : ""}
            {stalledRule}
          </span>
        </div>
        {data.stalled.length === 0 ? (
          <div className="border-border bg-surface-panel rounded-lg border px-4 py-6">
            <p className="caption-style text-subtle">No stalled opportunities on this pipeline.</p>
          </div>
        ) : (
          <div className="border-border bg-surface-panel overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[660px] border-collapse text-left">
              <thead>
                <tr className="border-border border-b">
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Opportunity</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Company</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Stage</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Quiet</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 text-right font-medium">Value</th>
                  <th className="caption-style text-subtle px-3.5 py-2.5 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody>
                {data.stalled.map((deal) => (
                  <tr key={deal.opportunityId} className="border-border hover:bg-surface-hover border-b last:border-b-0">
                    <td className="px-3.5 py-2.5">
                      <Link href={deal.href} className="ui-style text-foreground hover:underline">
                        {deal.name}
                      </Link>
                    </td>
                    <td className="px-3.5 py-2.5">
                      <Link href={companyHref(deal.companyId)} className="ui-style text-subtle hover:text-foreground">
                        {deal.companyName ?? "Company"}
                      </Link>
                    </td>
                    <td className="ui-style text-subtle px-3.5 py-2.5">{deal.stageName}</td>
                    <td className="ui-style text-warning px-3.5 py-2.5 text-right tabular-nums">{deal.daysQuiet}d</td>
                    <td className="ui-style text-foreground px-3.5 py-2.5 text-right tabular-nums">
                      {deal.value ? formatCurrencyAmount(Number(deal.value), deal.currency) : "None"}
                    </td>
                    <td className="caption-style text-subtle px-3.5 py-2.5">{deal.reason}</td>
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
