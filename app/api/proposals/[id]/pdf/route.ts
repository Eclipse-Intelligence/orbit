import { getUserActor } from "@/lib/auth/user";
import { CrmError } from "@/lib/crm/errors";
import { documentFile, wordingFile } from "@/lib/proposals/documents";
import { pdfResponse } from "@/lib/proposals/pdf-response";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getUserActor();
  if (!user) return new Response("Sign in again.", { status: 401 });
  const { id } = await params;
  const search = new URL(request.url).searchParams;
  try {
    return pdfResponse(search.has("view") ? await wordingFile(user, id) : await documentFile(user, id, search.get("kind") === "signed" ? "executed" : "issued"));
  } catch (error) {
    if (error instanceof CrmError) return new Response(error.message, { status: error.status });
    console.error("Opening a proposal's PDF failed", error);
    return new Response("The PDF isn't available.", { status: 500 });
  }
}
