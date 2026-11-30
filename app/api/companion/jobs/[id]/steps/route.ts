import { withApi } from "@/lib/api/http";
import { applyCompanionPosts, readCompanionPosts } from "@/lib/assistant/agent";
import { NO_STORE, readObject, requireCompanionJob } from "@/lib/companion/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return withApi(async () => {
    const { id } = await context.params;
    const auth = await requireCompanionJob(request, id);
    const posts = readCompanionPosts(await readObject(request, 4_400_000));
    const seq = await applyCompanionPosts(auth, id, posts);
    return Response.json({ seq }, { headers: NO_STORE });
  });
}
