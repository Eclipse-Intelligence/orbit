import { requireAgent } from "@/lib/api/agent";
import { idempotencyKey, readJson, withApi } from "@/lib/api/http";
import { CrmError } from "@/lib/crm/errors";
import { changeTaskChecklist, type ChecklistChange } from "@/lib/crm/task-checklist";
import { checklistItemSchema, parseInput, takeProvenance } from "@/lib/crm/validation";

type Context = { params: Promise<{ id: string; itemId: string }> };

export async function PATCH(request: Request, context: Context) {
  return withApi(async () => {
    const actor = await requireAgent(request);
    const { id, itemId } = await context.params;
    const parsed = parseInput(checklistItemSchema, await readJson(request));
    const { write, provenance } = takeProvenance(parsed, "change_task_checklist");
    if (write.body === undefined && write.done === undefined) throw new CrmError("invalid_input", "Send body or done.", 400, { field: "body" });
    if (write.body !== undefined && write.done !== undefined) throw new CrmError("invalid_input", "Send body or done, not both.", 400, { field: "done" });
    const change: ChecklistChange = write.body !== undefined ? { action: "edit", itemId, body: write.body } : { action: write.done ? "tick" : "untick", itemId };
    const result = await changeTaskChecklist(actor, id, change, { idempotencyKey: idempotencyKey(request), provenance });
    return Response.json(result.body, { status: result.status });
  });
}

export async function DELETE(request: Request, context: Context) {
  return withApi(async () => {
    const actor = await requireAgent(request);
    const { id, itemId } = await context.params;
    const result = await changeTaskChecklist(actor, id, { action: "remove", itemId }, { idempotencyKey: idempotencyKey(request), provenance: { operation: "change_task_checklist" } });
    return Response.json(result.body, { status: result.status });
  });
}
