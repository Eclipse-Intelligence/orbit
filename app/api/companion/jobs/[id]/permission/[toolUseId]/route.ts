import { withApi } from "@/lib/api/http";
import { waitCompanionPermission } from "@/lib/assistant/agent";
import { NO_STORE, requireCompanionJob } from "@/lib/companion/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const WAIT_MS = 25_000;

export async function POST(request: Request, context: { params: Promise<{ id: string; toolUseId: string }> }) {
  return withApi(async () => {
    const { id, toolUseId } = await context.params;
    const auth = await requireCompanionJob(request, id);
    return Response.json(await waitCompanionPermission(auth, id, decodeURIComponent(toolUseId).slice(0, 200), WAIT_MS), { headers: NO_STORE });
  });
}
