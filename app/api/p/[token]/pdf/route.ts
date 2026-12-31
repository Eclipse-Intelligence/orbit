import { CrmError } from "@/lib/crm/errors";
import { isLinkBot } from "@/lib/link-bots";
import { guardPublic, signedIn } from "@/lib/proposals/guard";
import { pdfResponse } from "@/lib/proposals/pdf-response";
import { publicFile } from "@/lib/proposals/public";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const guard = await guardPublic(request, "pdf", 60);
  if ("error" in guard) return new Response("Too many requests. Wait a few minutes and try again.", { status: 429 });
  const search = new URL(request.url).searchParams;
  const kind = search.get("kind") === "signed" ? "executed" : "issued";
  try {
    return pdfResponse(await publicFile(token, kind, { track: !search.has("view") && !isLinkBot(request.headers) && !(await signedIn()) }));
  } catch (error) {
    if (error instanceof CrmError) return new Response(error.message, { status: error.status });
    console.error("Opening an agreement's PDF failed", error);
    return new Response("The PDF isn't available.", { status: 500 });
  }
}
