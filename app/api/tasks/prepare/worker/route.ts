import { after } from "next/server";
import { cronAuthorization } from "@/lib/crm/scheduler";
import { prepareMorningPass, startMorningPass } from "@/lib/crm/task-prepare";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const BUDGET_MS = 285_000;

async function run(deadline: number) {
  try {
    const pass = await prepareMorningPass({ deadline });
    if (pass.more) await startMorningPass();
  } catch (error) {
    console.error("Preparing tasks failed", error instanceof Error ? error.message : error);
  }
}

export async function POST(request: Request) {
  const deadline = Date.now() + BUDGET_MS;
  const auth = cronAuthorization(request.headers.get("authorization"));
  if (auth === "unconfigured") return Response.json({ error: "Set CRON_SECRET to prepare tasks." }, { status: 503 });
  if (auth === "unauthorized") return Response.json({ error: "Unauthorized." }, { status: 401 });
  after(() => run(deadline));
  return Response.json({ started: true }, { status: 202 });
}
