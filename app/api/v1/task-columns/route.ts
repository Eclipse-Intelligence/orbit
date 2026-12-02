import { requireAgent } from "@/lib/api/agent";
import { withApi } from "@/lib/api/http";
import { listTaskColumns } from "@/lib/crm/task-columns";

export async function GET(request: Request) {
  return withApi(async () => {
    const actor = await requireAgent(request);
    return Response.json({ columns: await listTaskColumns(actor) });
  });
}
