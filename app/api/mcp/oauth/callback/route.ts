import { NextResponse } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import { ShownError } from "@/lib/crm/errors";
import { SIGN_IN_FAILED } from "@/lib/mcp/oauth";
import { finishMcpSignIn } from "@/lib/mcp/servers";
import { originFrom } from "@/lib/microsoft/oauth";
import { SETTINGS_PATHS } from "@/lib/settings-nav";
import { redactedError } from "@/lib/upstream";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const origin = originFrom(request);
  const user = await getUserActor();
  if (!user) return NextResponse.redirect(new URL("/login", origin));
  try {
    const id = await finishMcpSignIn(user, new URL(request.url).searchParams);
    return NextResponse.redirect(new URL(`${SETTINGS_PATHS.connections}/mcp/${id}`, origin));
  } catch (error) {
    if (!(error instanceof ShownError)) console.error("MCP sign-in failed", redactedError(error));
    const back = new URL(SETTINGS_PATHS.connections, origin);
    back.searchParams.set("error", error instanceof ShownError ? error.message : SIGN_IN_FAILED);
    return NextResponse.redirect(back);
  }
}
