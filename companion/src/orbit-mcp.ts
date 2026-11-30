import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { CompanionTool, CompanionToolResult } from "./protocol";
import { AGENT_VERSION } from "./release";

export type McpCallMeta = { callId: string; threadId: string };

export type OrbitToolCall = (meta: McpCallMeta, name: string, args: Record<string, unknown>) => Promise<CompanionToolResult>;

export type OrbitMcp = { url: string; headers: Record<string, string>; close: () => Promise<void> };

const BODY_MAX = 64_000_000;

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readBody(request: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_MAX) {
        reject(new Error("too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export function toolList(tools: CompanionTool[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: { type: "object", ...record(tool.parameters) },
    annotations: { readOnlyHint: !tool.write },
  }));
}

export async function startOrbitMcp(tools: CompanionTool[], call: OrbitToolCall): Promise<OrbitMcp> {
  const secret = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${secret}`);
  const listed = toolList(tools);
  const known = new Set(tools.map((tool) => tool.name));

  const handle = async (message: Rpc): Promise<Record<string, unknown> | null> => {
    if (message.id === undefined || message.id === null) return null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    const params = record(message.params);
    if (message.method === "initialize") {
      return reply({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "orbit", version: AGENT_VERSION },
      });
    }
    if (message.method === "ping") return reply({});
    if (message.method === "tools/list") return reply({ tools: listed });
    if (message.method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      if (!known.has(name)) return reply({ content: [{ type: "text", text: `There is no tool called ${name}.` }], isError: true });
      const meta = record(params._meta);
      const result = await call(
        { callId: typeof meta.callId === "string" ? meta.callId : "", threadId: typeof meta.threadId === "string" ? meta.threadId : "" },
        name,
        record(params.arguments),
      );
      return reply({ content: [{ type: "text", text: result.content }], isError: result.isError });
    }
    return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Orbit doesn't handle ${message.method}.` } };
  };

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const given = Buffer.from(request.headers.authorization ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        response.writeHead(401).end();
        return;
      }
      if (request.method === "DELETE") {
        response.writeHead(200).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { allow: "POST, DELETE" }).end();
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readBody(request));
      } catch {
        response.writeHead(400).end();
        return;
      }
      const batch = Array.isArray(parsed);
      const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      const answers = (await Promise.all(messages.map((message) => handle(record(message) as Rpc)))).filter(
        (answer): answer is Record<string, unknown> => answer !== null,
      );
      if (answers.length === 0) {
        response.writeHead(202).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(batch ? answers : answers[0]));
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    headers: { Authorization: `Bearer ${secret}` },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
