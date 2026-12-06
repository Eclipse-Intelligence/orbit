import { redirect } from "next/navigation";
import AnalyticsScreen from "@/components/analytics/analytics-screen";
import { getCampaignAnalytics } from "@/lib/analytics/campaigns";
import { getGrowthAnalytics } from "@/lib/analytics/growth";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import { getPipelineAnalytics } from "@/lib/analytics/pipeline";
import { getProposalAnalytics } from "@/lib/analytics/proposals";
import { parseAnalyticsTab } from "@/lib/analytics/scope";
import { getSystemsAnalytics } from "@/lib/analytics/systems";
import { getWorkAnalytics } from "@/lib/analytics/work";
import { getUserActor } from "@/lib/auth/user";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const metadata = { title: "Analytics" };

function firstParam(value: string | string[] | undefined) {
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getUserActor();
  if (!user) redirect("/login");

  const resolved = await searchParams;
  const tab = parseAnalyticsTab(firstParam(resolved.tab));
  const range = firstParam(resolved.range);
  const member = firstParam(resolved.member);
  const pipelineId = firstParam(resolved.pipeline);
  const channel = firstParam(resolved.channel);

  const viewer = {
    id: user.userId,
    name: user.fullName || user.email,
    email: user.email,
    role: user.role,
    workspaceName: user.workspaceName,
    workspaceId: user.workspaceId,
  };

  if (tab === "pipeline") {
    const { data, members } = await getPipelineAnalytics(user, { range, member, pipelineId });
    return (
      <AnalyticsScreen
        viewer={viewer}
        tab={tab}
        scope={data.scope}
        members={data.scope.canFilterMembers ? members : []}
        overview={null}
        pipeline={data}
        proposals={null}
        campaigns={null}
        growth={null}
        work={null}
        systems={null}
      />
    );
  }

  if (tab === "proposals") {
    const { data, members } = await getProposalAnalytics(user, { range, member });
    return (
      <AnalyticsScreen
        viewer={viewer}
        tab={tab}
        scope={data.scope}
        members={data.scope.canFilterMembers ? members : []}
        overview={null}
        pipeline={null}
        proposals={data}
        campaigns={null}
        growth={null}
        work={null}
        systems={null}
      />
    );
  }

  if (tab === "campaigns") {
    const { data, members } = await getCampaignAnalytics(user, { range, member, channel });
    return (
      <AnalyticsScreen
        viewer={viewer}
        tab={tab}
        scope={data.scope}
        members={data.scope.canFilterMembers ? members : []}
        overview={null}
        pipeline={null}
        proposals={null}
        campaigns={data}
        growth={null}
        work={null}
        systems={null}
      />
    );
  }

  if (tab === "growth") {
    const { data, members } = await getGrowthAnalytics(user, { range, member });
    return (
      <AnalyticsScreen
        viewer={viewer}
        tab={tab}
        scope={data.scope}
        members={data.scope.canFilterMembers ? members : []}
        overview={null}
        pipeline={null}
        proposals={null}
        campaigns={null}
        growth={data}
        work={null}
        systems={null}
      />
    );
  }

  if (tab === "work") {
    const { data } = await getWorkAnalytics(user, { range });
    return (
      <AnalyticsScreen
        viewer={viewer}
        tab={tab}
        scope={data.scope}
        members={[]}
        overview={null}
        pipeline={null}
        proposals={null}
        campaigns={null}
        growth={null}
        work={data}
        systems={null}
      />
    );
  }

  if (tab === "systems") {
    const { data, members } = await getSystemsAnalytics(user, { range, member });
    return (
      <AnalyticsScreen
        viewer={viewer}
        tab={tab}
        scope={data.scope}
        members={data.scope.canFilterMembers ? members : []}
        overview={null}
        pipeline={null}
        proposals={null}
        campaigns={null}
        growth={null}
        work={null}
        systems={data}
      />
    );
  }

  const { data, members } = await getOverviewAnalytics(user, { range, member });
  return (
    <AnalyticsScreen
      viewer={viewer}
      tab="overview"
      scope={data.scope}
      members={data.scope.canFilterMembers ? members : []}
      overview={data}
      pipeline={null}
      proposals={null}
      campaigns={null}
      growth={null}
      work={null}
      systems={null}
    />
  );
}
