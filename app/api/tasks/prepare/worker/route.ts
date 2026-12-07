import { after } from "next/server";
import { runPrepareWorker } from "@/lib/crm/prepare-worker";
import { cronAuthorization } from "@/lib/crm/scheduler";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const BUDGET_MS = 285_000;

export async function POST(request: Request) {
  const deadline = Date.now() + BUDGET_MS;
  const auth = cronAuthorization(request.headers.get("authorization"));
  if (auth === "unconfigured") return Response.json({ error: "Set CRON_SECRET to prepare meetings and tasks." }, { status: 503 });
  if (auth === "unauthorized") return Response.json({ error: "Unauthorized." }, { status: 401 });
  const from = new URL(request.url).searchParams.get("from");
  after(() => runPrepareWorker({ deadline, from: from === "follow-ups" || from === "tasks" ? from : null }));
  return Response.json({ started: true }, { status: 202 });
}
