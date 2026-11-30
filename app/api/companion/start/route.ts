import { withApi } from "@/lib/api/http";
import { NO_STORE, requireCompanion } from "@/lib/companion/http";
import { startCompanion } from "@/lib/companion/jobs";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApi(async () => {
    const auth = await requireCompanion(request);
    const closed = await startCompanion(auth);
    return Response.json({ closed }, { headers: NO_STORE });
  });
}
