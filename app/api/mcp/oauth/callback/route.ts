import { NextResponse } from "next/server";
import { getUserActor } from "@/lib/auth/user";
import { signInDestination } from "@/lib/mcp/servers";
import { originFrom } from "@/lib/microsoft/oauth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const user = await getUserActor();
  return NextResponse.redirect(await signInDestination(user, new URL(request.url).searchParams, originFrom(request)));
}
