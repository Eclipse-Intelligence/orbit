"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { NativeSelect } from "@/components/_ui/native-select";
import OverviewTab from "@/components/analytics/overview-tab";
import PipelineTab from "@/components/analytics/pipeline-tab";
import ProposalsTab from "@/components/analytics/proposals-tab";
import SectionHeader from "@/components/crm/section-header";
import type { Viewer } from "@/components/crm/viewer";
import { RANGE_SHORT_LABELS } from "@/lib/analytics/format";
import {
  ANALYTICS_RANGES,
  ANALYTICS_TABS,
  type AnalyticsMemberOption,
  type AnalyticsRange,
  type AnalyticsTab,
  type OverviewAnalytics,
  type PipelineAnalytics,
  type ProposalAnalytics,
  type ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { cn } from "@/lib/utils";

const TAB_LABELS: Record<AnalyticsTab, string> = {
  overview: "Overview",
  pipeline: "Pipeline",
  proposals: "Proposals",
};

function buildAnalyticsHref(params: {
  tab: AnalyticsTab;
  range: AnalyticsRange;
  member: string;
  pipelineId?: string | null;
}) {
  const search = new URLSearchParams();
  if (params.tab !== "overview") search.set("tab", params.tab);
  if (params.range !== "30d") search.set("range", params.range);
  if (params.member && params.member !== "me") search.set("member", params.member);
  if (params.tab === "pipeline" && params.pipelineId) search.set("pipeline", params.pipelineId);
  const query = search.toString();
  return query ? `/analytics?${query}` : "/analytics";
}

export default function AnalyticsScreen({
  viewer,
  tab,
  scope,
  members,
  overview,
  pipeline,
  proposals,
}: {
  viewer: Viewer;
  tab: AnalyticsTab;
  scope: ResolvedAnalyticsScope;
  members: AnalyticsMemberOption[];
  overview: OverviewAnalytics | null;
  pipeline: PipelineAnalytics | null;
  proposals: ProposalAnalytics | null;
}) {
  const router = useRouter();
  const selectedPipelineId = pipeline?.selectedPipeline?.isDefault ? null : (pipeline?.selectedPipeline?.id ?? null);

  function navigate(next: Partial<{ tab: AnalyticsTab; range: AnalyticsRange; member: string; pipelineId: string | null }>) {
    const target = buildAnalyticsHref({
      tab: next.tab ?? tab,
      range: next.range ?? scope.range,
      member: next.member ?? scope.memberFilter,
      pipelineId: next.pipelineId !== undefined ? next.pipelineId : selectedPipelineId,
    });
    router.push(target);
  }

  const proposalsHref = buildAnalyticsHref({
    tab: "proposals",
    range: scope.range,
    member: scope.memberFilter,
  });

  const controls = (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {scope.canFilterMembers && (
        <NativeSelect
          aria-label="Filter by person"
          value={scope.memberFilter}
          onChange={(event) => navigate({ member: event.target.value })}
          className="h-[30px] w-auto max-w-[12rem] py-0 text-[13px]"
        >
          <option value="me">{viewer.name} (You)</option>
          <option value="all">All workspace</option>
          {members
            .filter((item) => item.id !== viewer.id)
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
        </NativeSelect>
      )}
    </div>
  );

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SectionHeader title="Analytics" viewer={viewer} action={controls} />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex w-full max-w-[66em] flex-col gap-6 px-4 py-6 pb-24">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <nav aria-label="Analytics sections" className="flex items-center gap-1">
              {ANALYTICS_TABS.map((item) => (
                <Link
                  key={item}
                  href={buildAnalyticsHref({
                    tab: item,
                    range: scope.range,
                    member: scope.memberFilter,
                  })}
                  aria-current={tab === item ? "page" : undefined}
                  className={cn(
                    "ease-power3-out hit rounded-full px-3 py-1.5 text-[13.5px] transition-colors duration-150",
                    tab === item ? "bg-secondary text-foreground" : "text-subtle hover:text-foreground",
                  )}
                >
                  {TAB_LABELS[item]}
                </Link>
              ))}
            </nav>

            <div role="group" aria-label="Date range" className="flex flex-wrap items-center gap-1">
              {ANALYTICS_RANGES.map((item) => (
                <Button
                  key={item}
                  variant={scope.range === item ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={scope.range === item}
                  onClick={() => navigate({ range: item })}
                >
                  {RANGE_SHORT_LABELS[item]}
                </Button>
              ))}
            </div>
          </div>

          {scope.canFilterMembers && scope.memberFilter !== "me" && (
            <p role="status" className="caption-style text-subtle border-border bg-surface-panel rounded-lg border px-3.5 py-2">
              Showing shared CRM analytics for {scope.memberLabel} in {viewer.workspaceName}.
            </p>
          )}

          {tab === "overview" && overview && <OverviewTab data={overview} proposalsHref={proposalsHref} />}
          {tab === "pipeline" && pipeline && (
            <PipelineTab
              data={pipeline}
              onSelectPipeline={(pipelineId) => navigate({ tab: "pipeline", pipelineId })}
            />
          )}
          {tab === "proposals" && proposals && <ProposalsTab data={proposals} />}
        </div>
      </div>
    </section>
  );
}
