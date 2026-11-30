import { withApi } from "@/lib/api/http";
import { readCompanionPermission, requestCompanionPermission } from "@/lib/assistant/agent";
import { NO_STORE, readObject, requireCompanionJob } from "@/lib/companion/http";
import { CrmError } from "@/lib/crm/errors";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return withApi(async () => {
    const { id } = await context.params;
    const auth = await requireCompanionJob(request, id);
    const permission = readCompanionPermission(await readObject(request, 4_000_000));
    if (!permission) throw new CrmError("invalid_input", "Send the tool use id and tool name.", 400);
    return Response.json(await requestCompanionPermission(auth, id, permission), { headers: NO_STORE });
  });
}
