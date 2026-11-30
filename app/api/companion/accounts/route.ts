import { withApi } from "@/lib/api/http";
import { NO_STORE, readObject, requireCompanion } from "@/lib/companion/http";
import { saveAgentAccounts } from "@/lib/companion/pairing";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApi(async () => {
    const auth = await requireCompanion(request);
    const accounts = await saveAgentAccounts(auth, await readObject(request, 1_000_000));
    return Response.json({ ok: true, accounts }, { headers: NO_STORE });
  });
}
