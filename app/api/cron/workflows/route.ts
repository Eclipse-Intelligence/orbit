import { drainConversationFields } from "@/lib/ai-fields/conversations";
import { cronAuthorization } from "@/lib/crm/scheduler";
import { CRON_RUNS_AT_ONCE, LONG_TICK_MS, runWorkflowTick } from "@/lib/workflows/engine";
import { startWorkers } from "@/lib/workflows/workers";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

async function handle(request: Request) {
  const auth = cronAuthorization(request.headers.get("authorization"));
  if (auth === "unconfigured") return Response.json({ error: "Set CRON_SECRET to run workflows on a schedule." }, { status: 503 });
  if (auth === "unauthorized") return Response.json({ error: "Unauthorized." }, { status: 401 });
  const workers = await startWorkers().catch((error) => {
    console.error("Couldn't start workflow workers", error);
    return 0;
  });
  const [tick, conversationFields] = await Promise.all([
    runWorkflowTick({ budgetMs: LONG_TICK_MS, long: true, limit: CRON_RUNS_AT_ONCE }),
    drainConversationFields().catch((error) => {
      console.error("AI fields from conversations failed", error);
      return null;
    }),
  ]);
  return Response.json({ ...tick, workers, conversationFields });
}

export const GET = handle;
export const POST = handle;
