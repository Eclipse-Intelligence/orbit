import { requireAgent } from "@/lib/api/agent";
import { idempotencyKey, readJson, withApi } from "@/lib/api/http";
import { changeTaskChecklist, readTaskChecklist } from "@/lib/crm/task-checklist";
import { checklistAddSchema, parseInput, takeProvenance } from "@/lib/crm/validation";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return withApi(async () => {
    const actor = await requireAgent(request);
    const { id } = await context.params;
    return Response.json({ data: await readTaskChecklist(actor, id) });
  });
}

export async function POST(request: Request, context: Context) {
  return withApi(async () => {
    const actor = await requireAgent(request);
    const { id } = await context.params;
    const parsed = parseInput(checklistAddSchema, await readJson(request));
    const { write, provenance } = takeProvenance(parsed, "change_task_checklist");
    const result = await changeTaskChecklist(actor, id, { action: "add", body: write.body }, { idempotencyKey: idempotencyKey(request), provenance });
    return Response.json(result.body, { status: result.status });
  });
}
