import type { McpServer, McpToolMode } from "@/lib/mcp/servers";

export type McpToolView = { name: string; title: string | null; description: string; readOnly: boolean };

export type McpServerView = {
  id: string;
  name: string;
  url: string;
  auth: "token" | "oauth";
  signedIn: boolean;
  needsSignIn: boolean;
  ownApp: boolean;
  clientId: string | null;
  hasClientSecret: boolean;
  hasToken: boolean;
  tokenHint: string | null;
  status: "connected" | "error";
  lastError: string | null;
  checkedAt: string | null;
  tools: McpToolView[];
  modes: Record<string, "run" | "off">;
};

export function toToolView(tool: { name: string; title: string | null; description: string; readOnly: boolean }): McpToolView {
  return { name: tool.name, title: tool.title, description: tool.description, readOnly: tool.readOnly };
}

export function toServerView(server: McpServer): McpServerView {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    auth: server.auth,
    signedIn: server.signedIn,
    needsSignIn: server.needsSignIn,
    ownApp: server.ownApp,
    clientId: server.clientId,
    hasClientSecret: server.hasClientSecret,
    hasToken: server.hasToken,
    tokenHint: server.tokenHint,
    status: server.status,
    lastError: server.lastError,
    checkedAt: server.checkedAt,
    tools: server.tools.map(toToolView),
    modes: Object.fromEntries(Object.entries(server.toolModes)),
  };
}

export function modeOf(server: Pick<McpServerView, "modes">, tool: string): McpToolMode {
  return Object.hasOwn(server.modes, tool) ? server.modes[tool] : "ask";
}

export function toolsLine(server: Pick<McpServerView, "tools" | "modes">) {
  const total = server.tools.length;
  const off = server.tools.filter((tool) => modeOf(server, tool.name) === "off").length;
  return `${total} ${total === 1 ? "tool" : "tools"}${off > 0 ? ` · ${off} off` : ""}`;
}

export function needsSignIn(server: Pick<McpServerView, "needsSignIn">) {
  return server.needsSignIn;
}
