import { after } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import { prepareTaskRequest } from "@/lib/crm/task-prepare";
import { keptAlive } from "@/lib/kept-alive";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request) {
  const user = await getUserActor();
  const input = await request.json().catch(() => ({}));
  const work = prepareTaskRequest(user, input);
  after(() => work.then(() => undefined));
  return keptAlive(work);
}
