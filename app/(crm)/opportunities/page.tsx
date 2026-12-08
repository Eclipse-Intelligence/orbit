import { redirect } from "next/navigation";
import OpportunitiesScreen from "@/components/crm/opportunities-screen";
import { PAGE_SIZE, pageFromParams, pageOffset } from "@/components/crm/paging";
import { opportunityCells } from "@/lib/ai-fields/cells";
import { hiddenAiFields, listAiFields, publicField } from "@/lib/ai-fields/fields";
import { getUserActor } from "@/lib/auth/user";
import { myOpenTaskCounts, opportunityStageTotals } from "@/lib/crm/board-cards";
import { listOpportunities, listPipeline } from "@/lib/crm/opportunities";
import { listTags } from "@/lib/crm/tags";
import { opportunityQueryFromSearchParams } from "@/lib/crm/validation";
import { proposalsForDeals } from "@/lib/proposals/documents";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export default async function OpportunitiesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getUserActor();
  if (!user) redirect("/login");
  const resolved = await searchParams;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(resolved)) {
    if (typeof value === "string") params.set(key, value);
  }
  const filters = opportunityQueryFromSearchParams(params);
  const page = pageFromParams(params);
  filters.limit = PAGE_SIZE;
  filters.offset = pageOffset(page);
  filters.order = "board";
  const pipeline = await listPipeline(user);
  filters.pipelineId = pipeline.id;
  const view = params.get("view") === "list" ? "list" : "board";
  if (view === "board") {
    filters.ai = undefined;
    filters.sort = undefined;
    filters.aiSort = undefined;
  }
  const [listed, totals, tags, fields, hidden] = await Promise.all([
    listOpportunities(user, filters),
    view === "board" ? opportunityStageTotals(user, filters) : Promise.resolve([]),
    listTags(user),
    view === "list" ? listAiFields(user, "opportunity") : [],
    view === "list" ? hiddenAiFields(user) : [],
  ]);
  const known = new Set(fields.map((field) => field.id));
  const [proposals, taskCounts, cells] = await Promise.all([
    proposalsForDeals(user, listed.data.map((item) => ({ id: item.id, companyId: item.companyId }))),
    view === "board" ? myOpenTaskCounts(user, listed.data.map((item) => item.companyId)) : Promise.resolve({}),
    view === "list" ? opportunityCells(user, listed.data.map((item) => item.id)) : {},
  ]);

  return (
    <OpportunitiesScreen
      viewer={{
        id: user.userId,
        name: user.fullName || user.email,
        email: user.email,
        role: user.role,
        workspaceName: user.workspaceName,
      }}
      opportunities={listed.data}
      proposals={proposals}
      totals={totals}
      taskCounts={taskCounts}
      tags={tags}
      filters={{
        mine: Boolean(filters.mine),
        tag: filters.tag ?? "",
        closing: Boolean(filters.closing),
        needsDetails: Boolean(filters.needsDetails),
      }}
      total={listed.total}
      page={page}
      query={filters.query ?? ""}
      stages={pipeline.stages}
      view={view}
      table={{
        fields: fields.map(publicField),
        hidden,
        cells,
        filters: filters.ai?.filter((filter) => known.has(filter.fieldId)) ?? [],
        sort: filters.sort ?? null,
        aiSort: filters.aiSort && known.has(filters.aiSort) ? filters.aiSort : null,
        direction: filters.direction ?? null,
      }}
    />
  );
}
