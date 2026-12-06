"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import ChipStrip from "@/components/_ui/chip-strip";
import { NativeSelect } from "@/components/_ui/native-select";
import CampaignsTab from "@/components/analytics/campaigns-tab";
import GrowthTab from "@/components/analytics/growth-tab";
import OverviewTab from "@/components/analytics/overview-tab";
import PipelineTab from "@/components/analytics/pipeline-tab";
import ProposalsTab from "@/components/analytics/proposals-tab";
import SystemsTab from "@/components/analytics/systems-tab";
import WorkTab from "@/components/analytics/work-tab";
import SectionHeader from "@/components/crm/section-header";
import type { Viewer } from "@/components/crm/viewer";
import { RANGE_SHORT_LABELS } from "@/lib/analytics/format";
import {
  ANALYTICS_RANGES,
  ANALYTICS_TABS,
  type AnalyticsMemberOption,
  type AnalyticsRange,
  type AnalyticsTab,
  type CampaignAnalytics,
  type GrowthAnalytics,
  type OverviewAnalytics,
  type PipelineAnalytics,
  type ProposalAnalytics,
  type ResolvedAnalyticsScope,
  type SystemsAnalytics,
  type WorkAnalytics,
} from "@/lib/analytics/types";
import type { CampaignChannel } from "@/lib/campaigns/types";
import { cn } from "@/lib/utils";

const TAB_LABELS: Record<AnalyticsTab, string> = {
  overview: "Overview",
  pipeline: "Pipeline",
  proposals: "Proposals",
  campaigns: "Campaigns",
  growth: "Growth",
  work: "My work",
  systems: "Systems",
};

function buildAnalyticsHref(params: {
  tab: AnalyticsTab;
  range: AnalyticsRange;
  member: string;
  pipelineId?: string | null;
  channel?: "all" | CampaignChannel;
}) {
  const search = new URLSearchParams();
  if (params.tab !== "overview") search.set("tab", params.tab);
  if (params.range !== "30d") search.set("range", params.range);
  if (params.member && params.member !== "me") search.set("member", params.member);
  if (params.pipelineId) search.set("pipeline", params.pipelineId);
  if (params.channel && params.channel !== "all") search.set("channel", params.channel);
  const query = search.toString();
  return query ? `/analytics?${query}` : "/analytics";
}

export default function AnalyticsScreen({
  viewer,
  tab,
  scope,
  members,
  member,
  pipelineId,
  channel,
  overview,
  pipeline,
  proposals,
  campaigns,
  growth,
  work,
  systems,
}: {
  viewer: Viewer;
  tab: AnalyticsTab;
  scope: ResolvedAnalyticsScope;
  members: AnalyticsMemberOption[];
  member: string;
  pipelineId: string | null;
  channel: "all" | CampaignChannel;
  overview: OverviewAnalytics | null;
  pipeline: PipelineAnalytics | null;
  proposals: ProposalAnalytics | null;
  campaigns: CampaignAnalytics | null;
  growth: GrowthAnalytics | null;
  work: WorkAnalytics | null;
  systems: SystemsAnalytics | null;
}) {
  const router = useRouter();
  const selectedPipelineId = !pipeline
    ? pipelineId
    : pipeline.selectedPipeline && !pipeline.selectedPipeline.isDefault
      ? pipeline.selectedPipeline.id
      : null;

  function navigate(
    next: Partial<{
      tab: AnalyticsTab;
      range: AnalyticsRange;
      member: string;
      pipelineId: string | null;
      channel: "all" | CampaignChannel;
    }>,
  ) {
    const target = buildAnalyticsHref({
      tab: next.tab ?? tab,
      range: next.range ?? scope.range,
      member: next.member ?? member,
      pipelineId: next.pipelineId !== undefined ? next.pipelineId : selectedPipelineId,
      channel: next.channel ?? channel,
    });
    router.push(target);
  }

  const proposalsHref = buildAnalyticsHref({
    tab: "proposals",
    range: scope.range,
    member,
    pipelineId: selectedPipelineId,
    channel,
  });

  const controls = (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {tab === "work" ? (
        <span className="caption-style text-subtle rounded-full bg-surface-hover px-2.5 py-1">
          Private to you
        </span>
      ) : (
        scope.canFilterMembers && (
          <NativeSelect
            aria-label="Filter by person"
            value={scope.memberFilter}
            onChange={(event) => navigate({ member: event.target.value, channel: "all" })}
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
        )
      )}
    </div>
  );

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SectionHeader title="Analytics" viewer={viewer} action={controls} />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex w-full max-w-[66em] flex-col gap-6 px-4 py-6 pb-24">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <ChipStrip label="Analytics sections" role="navigation" current={tab} className="-my-2 min-w-0 items-center gap-1 py-2">
              {ANALYTICS_TABS.map((item) => (
                <Link
                  key={item}
                  href={buildAnalyticsHref({
                    tab: item,
                    range: scope.range,
                    member,
                    pipelineId: selectedPipelineId,
                    channel,
                  })}
                  aria-current={tab === item ? "page" : undefined}
                  className={cn(
                    "hit ui-style shrink-0 rounded-full px-3 py-1.5 whitespace-nowrap transition-colors",
                    tab === item
                      ? "bg-surface-active text-foreground"
                      : "text-subtle hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {TAB_LABELS[item]}
                </Link>
              ))}
            </ChipStrip>

            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Date range">
              {ANALYTICS_RANGES.map((item) => (
                <Button
                  key={item}
                  variant={scope.range === item ? "secondary" : "ghost"}
                  size="sm"
                  onClick={() => navigate({ range: item })}
                  aria-pressed={scope.range === item}
                >
                  {RANGE_SHORT_LABELS[item]}
                </Button>
              ))}
            </div>
          </div>

          {tab === "overview" && overview && <OverviewTab data={overview} proposalsHref={proposalsHref} />}
          {tab === "pipeline" && pipeline && (
            <PipelineTab
              data={pipeline}
              onSelectPipeline={(id) => {
                const chosen = pipeline.pipelines.find((item) => item.id === id);
                navigate({ pipelineId: chosen?.isDefault ? null : id });
              }}
            />
          )}
          {tab === "proposals" && proposals && <ProposalsTab data={proposals} />}
          {tab === "campaigns" && campaigns && (
            <CampaignsTab data={campaigns} onSelectChannel={(channel) => navigate({ channel })} />
          )}
          {tab === "growth" && growth && <GrowthTab data={growth} />}
          {tab === "work" && work && <WorkTab data={work} />}
          {tab === "systems" && systems && <SystemsTab data={systems} />}
        </div>
      </div>
    </section>
  );
}
