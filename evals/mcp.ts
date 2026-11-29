import type { McpSeed } from "./types";

function rpc(id: unknown, result: unknown) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

export function mcpAnswer(seed: McpSeed, request: Record<string, unknown>) {
  const id = request.id;
  if (request.method === "initialize") {
    return rpc(id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: seed.name, version: "1" } });
  }
  if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
  if (request.method === "tools/list") {
    return rpc(id, {
      tools: seed.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        annotations: tool.readOnly ? { readOnlyHint: true } : {},
      })),
    });
  }
  if (request.method === "tools/call") {
    const name = String((request.params as { name?: unknown } | undefined)?.name ?? "");
    const tool = seed.tools.find((item) => item.name === name);
    return rpc(id, { content: [{ type: "text", text: tool?.result ?? "Nothing found." }], isError: !tool });
  }
  return rpc(id, {});
}

export function mcpFetch(seed: McpSeed): typeof fetch {
  return async (_input, init) => {
    const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    return mcpAnswer(seed, parsed);
  };
}
