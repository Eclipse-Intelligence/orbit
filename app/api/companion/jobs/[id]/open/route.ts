import { withApi } from "@/lib/api/http";
import { companionInput } from "@/lib/assistant/agent";
import { NO_STORE, readObject, requireCompanionJob } from "@/lib/companion/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return withApi(async () => {
    const { id } = await context.params;
    const auth = await requireCompanionJob(request, id);
    const body = await readObject(request, 2_000);
    return Response.json(await companionInput(auth, id, body.sessionFound === true), { headers: NO_STORE });
  });
}
