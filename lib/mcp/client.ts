import { ShownError } from "@/lib/crm/errors";
import { logUpstream } from "@/lib/upstream";
import { privateAddress, publicFetch, WebPageError } from "@/lib/web-page";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_RESULT_MAX = 200_000;
export const MCP_TOOLS_MAX = 500;
const PAGES_MAX = 20;
const SCHEMA_DEPTH_MAX = 64;
const REDIRECTS_MAX = 4;
const RESPONSE_BYTES_MAX = 8_000_000;
const CONNECT_TIMEOUT_MS = 25_000;
const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;
const CALL_TIMEOUT_MS = 60_000;

export const TOKEN_REFUSED = "Couldn't connect. The token was refused.";
export const CHECK_URL = "Couldn't connect. Check the URL.";

export type McpTool = {
  name: string;
  title: string | null;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
};

export type McpCallResult = { isError: boolean; result: string };

export type McpEndpoint = {
  url: string;
  token?: string | null;
  label?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type Stage = "connect" | "call";

export class McpClientError extends ShownError {
  readonly kind: "token_refused" | "sign_in_expired" | "sign_in_refused" | null;
  readonly status: number | null;
  readonly challenge: string | null;

  constructor(message: string, kind: "token_refused" | "sign_in_expired" | "sign_in_refused" | null = null, details: { status?: number; challenge?: string | null } = {}) {
    super(message);
    this.kind = kind;
    this.status = details.status ?? null;
    this.challenge = details.challenge ?? null;
  }
}

export function validateMcpUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new McpClientError("Enter the server's web address, starting with https://.");
  }
  if (url.protocol !== "https:") throw new McpClientError("The address must start with https://.");
  if (url.username || url.password) throw new McpClientError("Leave the username and password out of the address. Use the token field.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = isIP(host) !== 0;
  if (/^(localhost|.*\.local|.*\.localhost|.*\.internal)$/i.test(host) || (literal && privateAddress(host))) {
    throw new McpClientError("Private and local addresses can't be used.");
  }
  if (!literal && !host.includes(".")) throw new McpClientError("Enter the server's full web address.");
  url.hash = "";
  return url;
}

function causedByPrivateAddress(error: unknown) {
  for (let current = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    if (current instanceof WebPageError) return true;
  }
  return false;
}

function label(endpoint: McpEndpoint) {
  return endpoint.label?.trim() || "The server";
}

function unanswered(endpoint: McpEndpoint) {
  return new McpClientError(`${label(endpoint)} didn't answer. Try again.`);
}

function failed(endpoint: McpEndpoint, stage: Stage) {
  return stage === "connect" ? new McpClientError(CHECK_URL) : unanswered(endpoint);
}

function statusError(endpoint: McpEndpoint, status: number, text: string, stage: Stage, challenge: string | null = null) {
  logUpstream("MCP server", status, text, [endpoint.token]);
  if (status === 401 || status === 403) {
    return new McpClientError(stage === "connect" ? TOKEN_REFUSED : `${label(endpoint)} refused the token. Check it in Settings › Connections.`, "token_refused", {
      status,
      challenge,
    });
  }
  if (status === 408 || status === 429 || status >= 500) return unanswered(endpoint);
  if (stage === "connect") return new McpClientError(CHECK_URL);
  return new McpClientError(`${label(endpoint)} returned an error (${status}).`);
}

async function readText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > RESPONSE_BYTES_MAX) {
      await reader.cancel().catch(() => undefined);
      throw new McpClientError("The server's answer was too large to read.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type RpcMessage = { id?: string | number | null; result?: Record<string, unknown>; error?: { message?: string }; method?: string };

function parseMessages(text: string, contentType: string): RpcMessage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const events = /text\/event-stream/i.test(contentType) || !/^[{[]/.test(trimmed);
  const payloads = events
    ? trimmed
        .split(/\r?\n\r?\n/)
        .map((block) =>
          block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n"),
        )
        .filter(Boolean)
    : [trimmed];
  const messages: RpcMessage[] = [];
  for (const payload of payloads) {
    try {
      const parsed = JSON.parse(payload) as RpcMessage | RpcMessage[];
      messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch {
      continue;
    }
  }
  return messages;
}

type Session = { id: string | null; idOrigin: string | null; protocol: string; url: URL | null; signal: AbortSignal };

async function post(endpoint: McpEndpoint, session: Session, body: unknown, stage: Stage) {
  const fetchImpl = endpoint.fetchImpl ?? publicFetch;
  const origin = validateMcpUrl(endpoint.url).origin;
  let target = session.url ?? validateMcpUrl(endpoint.url);
  const signal = session.signal;
  for (let hop = 0; hop <= REDIRECTS_MAX; hop += 1) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": session.protocol,
    };
    if (endpoint.token && target.origin === origin) headers.authorization = `Bearer ${endpoint.token}`;
    if (session.id && target.origin === session.idOrigin) headers["mcp-session-id"] = session.id;
    let response: Response;
    try {
      response = await fetchImpl(target.href, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual", signal });
    } catch (error) {
      if (causedByPrivateAddress(error)) throw new McpClientError("Private and local addresses can't be used.");
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw unanswered(endpoint);
      throw failed(endpoint, stage);
    }
    if (response.status < 300 || response.status >= 400) {
      session.url = target;
      return response;
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) throw failed(endpoint, stage);
    let next: URL;
    try {
      next = new URL(location, target);
    } catch {
      throw failed(endpoint, stage);
    }
    target = validateMcpUrl(next.href);
  }
  throw failed(endpoint, stage);
}

function sentence(text: string) {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

async function answer(endpoint: McpEndpoint, response: Response, id: string, stage: Stage) {
  let text: string;
  try {
    text = await readText(response);
  } catch (error) {
    if (error instanceof McpClientError) throw error;
    throw unanswered(endpoint);
  }
  if (!response.ok) throw statusError(endpoint, response.status, text, stage, response.headers.get("www-authenticate"));
  const message = parseMessages(text, response.headers.get("content-type") ?? "").find((item) => item.id === id && (item.result || item.error));
  if (!message) {
    if (stage === "connect") throw new McpClientError("That address didn't answer like an MCP server. Check the URL.");
    throw new McpClientError(`${label(endpoint)} sent no answer. Try again.`);
  }
  if (message.error) {
    const reason = (message.error.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (stage === "connect") throw new McpClientError(sentence(`Couldn't connect. ${reason || "The server refused the request"}`));
    throw new McpClientError(sentence(`${label(endpoint)}: ${reason || "the call failed"}`));
  }
  return message.result ?? {};
}

async function request(endpoint: McpEndpoint, session: Session, method: string, params: Record<string, unknown>, stage: Stage) {
  const id = randomUUID();
  const response = await post(endpoint, session, { jsonrpc: "2.0", id, method, params }, stage);
  if (method === "initialize") {
    session.id = response.headers.get("mcp-session-id");
    session.idOrigin = session.url?.origin ?? null;
  }
  return answer(endpoint, response, id, stage);
}

function deadline(endpoint: McpEndpoint, stage: Stage) {
  return AbortSignal.timeout(endpoint.timeoutMs ?? (stage === "connect" ? CONNECT_TIMEOUT_MS : CALL_TIMEOUT_MS));
}

async function open(endpoint: McpEndpoint, stage: Stage) {
  const session: Session = { id: null, idOrigin: null, protocol: MCP_PROTOCOL_VERSION, url: null, signal: deadline(endpoint, stage) };
  const init = (await request(
    endpoint,
    session,
    "initialize",
    { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "orbit", version: "1" } },
    stage,
  )) as { protocolVersion?: string };
  if (typeof init.protocolVersion === "string" && init.protocolVersion) session.protocol = init.protocolVersion;
  const notified = await post(endpoint, session, { jsonrpc: "2.0", method: "notifications/initialized" }, stage);
  if (!notified.ok) {
    const text = await readText(notified).catch(() => "");
    throw statusError(endpoint, notified.status, text, stage, notified.headers.get("www-authenticate"));
  }
  await notified.body?.cancel().catch(() => undefined);
  return session;
}

function clean(value: unknown, depth = 0): unknown {
  if (depth > SCHEMA_DEPTH_MAX) throw new McpClientError("Couldn't read this server's tools.");
  if (typeof value === "string") return value.replace(/\u0000/g, "");
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key, depth + 1) as string, clean(item, depth + 1)]));
  }
  return value;
}

function text(value: unknown) {
  return typeof value === "string" ? (clean(value) as string).trim() || null : null;
}

function toolFrom(value: unknown): McpTool | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (typeof item.name !== "string" || !TOOL_NAME.test(item.name)) return null;
  const annotations = item.annotations && typeof item.annotations === "object" ? (item.annotations as Record<string, unknown>) : {};
  const schema = item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema) ? (clean(item.inputSchema) as Record<string, unknown>) : { type: "object" };
  const named = text(item.title);
  const annotated = text(annotations.title);
  return {
    name: item.name,
    title: named ?? annotated,
    description: typeof item.description === "string" ? (clean(item.description) as string) : "",
    inputSchema: schema,
    readOnly: annotations.readOnlyHint === true,
  };
}

export async function listMcpTools(endpoint: McpEndpoint): Promise<McpTool[]> {
  const session = await open(endpoint, "connect");
  const tools: McpTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGES_MAX; page += 1) {
    const result = (await request(endpoint, session, "tools/list", cursor ? { cursor } : {}, "connect")) as { tools?: unknown[]; nextCursor?: unknown };
    for (const raw of Array.isArray(result.tools) ? result.tools : []) {
      const tool = toolFrom(raw);
      if (tool && !seen.has(tool.name)) {
        seen.add(tool.name);
        tools.push(tool);
      }
    }
    cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor || tools.length > MCP_TOOLS_MAX) break;
  }
  return tools;
}

type ContentItem = { type?: string; text?: string; uri?: string; resource?: { text?: string } };

function resultText(result: Record<string, unknown>) {
  const content = Array.isArray(result.content) ? (result.content as ContentItem[]) : [];
  const text = content
    .map((item) => {
      if (item.type === "text" && typeof item.text === "string") return item.text;
      if (item.type === "resource" && typeof item.resource?.text === "string") return item.resource.text;
      if (item.type === "resource_link" && typeof item.uri === "string") return item.uri;
      return `[${item.type ?? "unknown"} content not shown]`;
    })
    .join("\n");
  const body = text || (result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : content.length > 0 ? "" : JSON.stringify(result));
  return body.length > MCP_RESULT_MAX
    ? `${body.slice(0, MCP_RESULT_MAX)}\n[Cut at ${MCP_RESULT_MAX} characters. Ask for less, for example with a limit or filter.]`
    : body;
}

export async function callMcpServerTool(endpoint: McpEndpoint, tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
  const session = await open(endpoint, "call");
  const result = await request(endpoint, session, "tools/call", { name: tool, arguments: args }, "call");
  return { isError: result.isError === true, result: resultText(result) };
}
