"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getUserActor } from "@/lib/auth/user";
import { ShownError } from "@/lib/crm/errors";
import {
  addMcpServer,
  allowReadOnlyTools,
  checkMcpServer,
  connectMcpServer,
  deleteMcpServer,
  reconnectMcpServer,
  setMcpToolModes,
  updateMcpServer,
  type McpToolMode,
} from "@/lib/mcp/servers";
import { toServerView, toToolView, type McpServerView, type McpToolView } from "@/lib/mcp/view";
import { mcpRedirectUri } from "@/lib/mcp/oauth";
import { SETTINGS_PATHS } from "@/lib/settings-nav";
import { siteOrigin } from "@/lib/site-url";

const SAVE_FAILED = "Couldn't save. Try again.";

async function requireUser() {
  const user = await getUserActor();
  if (!user) redirect("/login");
  return user;
}

function failure(error: unknown, fallback = SAVE_FAILED) {
  if (!(error instanceof ShownError)) console.error("MCP server action failed", error);
  return { error: error instanceof ShownError ? error.message : fallback };
}

function refresh(id?: string) {
  revalidatePath(SETTINGS_PATHS.connections);
  if (id) revalidatePath(`${SETTINGS_PATHS.connections}/mcp/${id}`);
}

type ServerFields = { name: string; url: string; token: string };
type ConnectFields = ServerFields & { clientId?: string; clientSecret?: string };

async function redirectUri() {
  const store = await headers();
  const host = store.get("x-forwarded-host") ?? store.get("host");
  const proto = store.get("x-forwarded-proto") ?? "http";
  return mcpRedirectUri(siteOrigin() ?? `${proto}://${host}`);
}

export async function connectMcpServerAction(
  input: ConnectFields,
): Promise<{ error: string } | { tools: McpToolView[] } | { signIn: string } | { ownApp: { redirectUri: string } }> {
  const user = await requireUser();
  try {
    const result = await connectMcpServer(user, input, { redirectUri: await redirectUri() });
    if ("tools" in result) return { tools: result.tools.map(toToolView) };
    return result;
  } catch (error) {
    return failure(error, "Couldn't connect. Try again.");
  }
}

export async function reconnectMcpServerAction(id: string): Promise<{ error: string } | { signIn: string }> {
  const user = await requireUser();
  try {
    return { signIn: await reconnectMcpServer(user, id, { redirectUri: await redirectUri() }) };
  } catch (error) {
    return failure(error, "Couldn't sign in. Try again.");
  }
}

export async function addMcpServerAction(input: ServerFields): Promise<{ error: string } | { id: string }> {
  const user = await requireUser();
  try {
    const server = await addMcpServer(user, input);
    refresh();
    return { id: server.id };
  } catch (error) {
    return failure(error);
  }
}

export async function updateMcpServerAction(
  id: string,
  changes: { name?: string; url?: string; token?: string | null; clientId?: string; clientSecret?: string },
): Promise<{ error: string } | { server: McpServerView }> {
  const user = await requireUser();
  try {
    const server = await updateMcpServer(user, id, changes);
    refresh(id);
    return { server: toServerView(server) };
  } catch (error) {
    return failure(error);
  }
}

export async function checkMcpServerAction(id: string): Promise<{ error: string } | { server: McpServerView }> {
  const user = await requireUser();
  try {
    const server = await checkMcpServer(user, id);
    refresh(id);
    return { server: toServerView(server) };
  } catch (error) {
    return failure(error, "Couldn't connect. Try again.");
  }
}

export async function setMcpToolModeAction(id: string, tool: string, mode: McpToolMode): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    await setMcpToolModes(user, id, { [tool]: mode });
    refresh(id);
    return {};
  } catch (error) {
    return failure(error);
  }
}

export async function allowReadOnlyToolsAction(id: string): Promise<{ error: string } | { server: McpServerView; changed: number }> {
  const user = await requireUser();
  try {
    const result = await allowReadOnlyTools(user, id);
    refresh(id);
    return { server: toServerView(result.server), changed: result.changed };
  } catch (error) {
    return failure(error);
  }
}

export async function deleteMcpServerAction(id: string): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    await deleteMcpServer(user, id);
    refresh();
    return {};
  } catch (error) {
    return failure(error, "Couldn't delete. Try again.");
  }
}
