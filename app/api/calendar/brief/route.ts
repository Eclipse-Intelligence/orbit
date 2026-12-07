import { after } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import { prepareBriefRequest, readBriefRequest } from "@/lib/crm/meeting-brief";
import { keptAlive } from "@/lib/kept-alive";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request) {
  const result = await readBriefRequest(await getUserActor(), { eventId: new URL(request.url).searchParams.get("event") });
  return Response.json(result.body, { status: result.status, headers: { "cache-control": "private, no-store" } });
}

export async function POST(request: Request) {
  const user = await getUserActor();
  const input = await request.json().catch(() => ({}));
  const work = prepareBriefRequest(user, input);
  after(() => work.then(() => undefined));
  return keptAlive(work);
}
