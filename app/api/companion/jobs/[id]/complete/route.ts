import { continueAfterCompanionLater } from "@/lib/agent-mail/jobs";
import { withApi } from "@/lib/api/http";
import { continueSteersLater } from "@/lib/assistant/chat";
import { continueTaskRunLater } from "@/lib/assistant/task-run";
import { notifyTaskRunEndedLater } from "@/lib/assistant/task-run-guard";
import { NO_STORE, readObject, requireCompanionJob } from "@/lib/companion/http";
import { finishCompanionJob, readCompanionEnding } from "@/lib/companion/jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return withApi(async () => {
    const { id } = await context.params;
    const auth = await requireCompanionJob(request, id);
    const ending = readCompanionEnding(await readObject(request, 1_000_000));
    const conversationId = await finishCompanionJob(auth, id, ending);
    continueAfterCompanionLater(auth.actor, id);
    continueSteersLater(auth.actor, conversationId);
    notifyTaskRunEndedLater(auth.actor, [conversationId]);
    continueTaskRunLater(auth.actor, conversationId);
    return Response.json({ ok: true }, { headers: NO_STORE });
  });
}
