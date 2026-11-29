import { withActor } from "@/lib/crm/context";
import { CrmError, ShownError, tooMany } from "@/lib/crm/errors";
import type { UserActor } from "@/lib/crm/types";
import { homeWorkspaceId } from "@/lib/crm/workspaces";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secret";
import { callMcpServerTool, listMcpTools, MCP_TOOLS_MAX, validateMcpUrl, type McpCallResult, type McpTool } from "@/lib/mcp/client";

export const MCP_SERVERS_MAX = 20;
export const NAME_MAX = 40;

export type McpToolMode = "ask" | "run" | "off";
export type McpServerStatus = "connected" | "error";

export type McpServer = {
  id: string;
  name: string;
  url: string;
  hasToken: boolean;
  tokenHint: string | null;
  status: McpServerStatus;
  lastError: string | null;
  checkedAt: string | null;
  tools: McpTool[];
  toolModes: Record<string, "run" | "off">;
  createdAt: string;
  updatedAt: string;
};

export type McpServerInput = { name: string; url: string; token?: string | null };
export type McpServerChanges = { name?: string; url?: string; token?: string | null };
type Options = { fetchImpl?: typeof fetch };

type Row = {
  id: string;
  name: string;
  url: string;
  token_cipher: string | null;
  token_hint: string | null;
  status: McpServerStatus;
  last_error: string | null;
  checked_at: Date | null;
  tools: McpTool[];
  tool_modes: Record<string, string>;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS = "id, name, url, token_cipher, token_hint, status, last_error, checked_at, tools, tool_modes, created_at, updated_at";
const NOT_FOUND = "That server isn't in your list.";
const SAVE_CONFLICT = "Couldn't save. Try again.";
const TOKEN_UNREADABLE = "Couldn't read the saved token. Enter it again in Settings › Connections.";

function modesOf(value: unknown) {
  const modes: Record<string, "run" | "off"> = Object.create(null);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [tool, mode] of Object.entries(value)) {
      if (mode === "run" || mode === "off") modes[tool] = mode;
    }
  }
  return modes;
}

function toServer(row: Row): McpServer {
  const modes = modesOf(row.tool_modes);
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    hasToken: row.token_cipher !== null,
    tokenHint: row.token_hint,
    status: row.status,
    lastError: row.last_error,
    checkedAt: row.checked_at ? row.checked_at.toISOString() : null,
    tools: Array.isArray(row.tools) ? row.tools : [],
    toolModes: modes,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toolMode(server: Pick<McpServer, "toolModes">, tool: string): McpToolMode {
  return Object.hasOwn(server.toolModes, tool) ? server.toolModes[tool] : "ask";
}

function cleanName(value: unknown) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name) throw new CrmError("invalid_input", "Give the server a name.", 400, { field: "name" });
  if (name.length > NAME_MAX) throw new CrmError("invalid_input", `Keep the name to ${NAME_MAX} characters.`, 400, { field: "name" });
  return name;
}

function cleanUrl(value: unknown) {
  try {
    return validateMcpUrl(typeof value === "string" ? value : "").href;
  } catch (error) {
    if (error instanceof ShownError) throw new CrmError("invalid_input", error.message, 400, { field: "url" });
    throw error;
  }
}

function cleanToken(value: unknown) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const token = typeof value === "string" ? value.trim() : "";
  if (token === "") return null;
  if (token.length > 2000 || /\s/.test(token)) {
    throw new CrmError("invalid_input", "Paste the whole token, with no spaces.", 400, { field: "token" });
  }
  return token;
}

function savedToken(row: Pick<Row, "token_cipher">) {
  if (row.token_cipher === null) return null;
  try {
    return decryptSecret(row.token_cipher);
  } catch {
    throw new CrmError("not_connected", TOKEN_UNREADABLE, 400);
  }
}

function duplicate(error: unknown, name: string) {
  if (typeof error === "object" && error !== null && (error as { code?: string }).code === "23505") {
    return new CrmError("conflict", `You already have a server called ${name}.`, 409, { field: "name" });
  }
  return null;
}

async function readRow(actor: UserActor, id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new CrmError("not_found", NOT_FOUND, 404);
  const found = await withActor(actor, (db) =>
    db.query<Row>(`select ${COLUMNS} from crm.mcp_servers where id = $1 and user_id = $2`, [id, actor.userId]),
  );
  const row = found.rows[0];
  if (!row) throw new CrmError("not_found", NOT_FOUND, 404);
  return row;
}

function snapshot(tools: McpTool[]) {
  if (tools.length > MCP_TOOLS_MAX) throw new CrmError("invalid_input", tooMany(MCP_TOOLS_MAX, "tools on one server"), 400);
  return tools;
}

export async function listMcpServers(actor: UserActor) {
  const found = await withActor(actor, (db) =>
    db.query<Row>(`select ${COLUMNS} from crm.mcp_servers where user_id = $1 order by lower(btrim(name)), created_at`, [actor.userId]),
  );
  return found.rows.map(toServer);
}

export async function getMcpServer(actor: UserActor, id: string) {
  return toServer(await readRow(actor, id));
}

async function ensureRoom(actor: UserActor, name: string) {
  const before = await withActor(actor, (db) =>
    db.query<{ total: number; taken: boolean }>(
      `select count(*)::int as total, coalesce(bool_or(lower(btrim(name)) = lower($2)), false) as taken
       from crm.mcp_servers where user_id = $1`,
      [actor.userId, name],
    ),
  );
  if (before.rows[0].taken) throw new CrmError("conflict", `You already have a server called ${name}.`, 409, { field: "name" });
  if (before.rows[0].total >= MCP_SERVERS_MAX) throw new CrmError("limit", tooMany(MCP_SERVERS_MAX, "servers"), 400);
}

export async function previewMcpServer(actor: UserActor, input: McpServerInput, options: Options = {}) {
  const name = cleanName(input.name);
  const url = cleanUrl(input.url);
  const token = cleanToken(input.token) ?? null;
  await ensureRoom(actor, name);
  return snapshot(await listMcpTools({ url, token, label: name, fetchImpl: options.fetchImpl }));
}

export async function addMcpServer(actor: UserActor, input: McpServerInput, options: Options = {}) {
  const name = cleanName(input.name);
  const url = cleanUrl(input.url);
  const token = cleanToken(input.token) ?? null;
  await ensureRoom(actor, name);
  const tools = snapshot(await listMcpTools({ url, token, label: name, fetchImpl: options.fetchImpl }));
  const home = await homeWorkspaceId(actor);
  try {
    const saved = await withActor(actor, (db) =>
      db.query<Row>(
        `insert into crm.mcp_servers (workspace_id, user_id, name, url, token_cipher, token_hint, status, checked_at, tools)
         values ($1, $2, $3, $4, $5, $6, 'connected', now(), $7::jsonb)
         returning ${COLUMNS}`,
        [home, actor.userId, name, url, token ? encryptSecret(token) : null, token ? token.slice(-4) : null, JSON.stringify(tools)],
      ),
    );
    return toServer(saved.rows[0]);
  } catch (error) {
    throw duplicate(error, name) ?? error;
  }
}

export async function updateMcpServer(actor: UserActor, id: string, changes: McpServerChanges, options: Options = {}) {
  const row = await readRow(actor, id);
  const name = changes.name === undefined ? row.name : cleanName(changes.name);
  const url = changes.url === undefined ? row.url : cleanUrl(changes.url);
  const sameHost = new URL(url).origin === new URL(row.url).origin;
  let token = cleanToken(changes.token);
  if (token === undefined) token = sameHost ? savedToken(row) : null;
  const tokenChanged = changes.token !== undefined || (!sameHost && row.token_cipher !== null);
  const urlChanged = url !== row.url;
  const check = urlChanged || tokenChanged;
  const tools = check ? snapshot(await listMcpTools({ url, token, label: name, fetchImpl: options.fetchImpl })) : null;
  try {
    const saved = await withActor(actor, (db) =>
      db.query<Row>(
        `update crm.mcp_servers set
           name = $3, url = $4,
           token_cipher = case when $5::boolean then $6::text else token_cipher end,
           token_hint = case when $5::boolean then $7::text else token_hint end,
           tools = case when $8::boolean then $9::jsonb else tools end,
           tool_modes = case when $11::boolean then '{}'::jsonb when $8::boolean then coalesce((select jsonb_object_agg(key, value) from jsonb_each(tool_modes) where value = '"off"'::jsonb or key = any($10::text[])), '{}'::jsonb) else tool_modes end,
           status = case when $8::boolean then 'connected' else status end,
           last_error = case when $8::boolean then null else last_error end,
           checked_at = case when $8::boolean then now() else checked_at end
         where id = $1 and user_id = $2 and url = $12 and token_cipher is not distinct from $13::text and name = $14
         returning ${COLUMNS}`,
        [
          id,
          actor.userId,
          name,
          url,
          tokenChanged,
          token ? encryptSecret(token) : null,
          token ? token.slice(-4) : null,
          check,
          JSON.stringify(tools ?? []),
          (tools ?? []).map((tool) => tool.name),
          !sameHost,
          row.url,
          row.token_cipher,
          row.name,
        ],
      ),
    );
    if (!saved.rows[0]) {
      await readRow(actor, id);
      throw new CrmError("conflict", SAVE_CONFLICT, 409);
    }
    return toServer(saved.rows[0]);
  } catch (error) {
    throw duplicate(error, name) ?? error;
  }
}

export async function checkMcpServer(actor: UserActor, id: string, options: Options = {}) {
  const row = await readRow(actor, id);
  let token: string | null;
  try {
    token = savedToken(row);
  } catch (error) {
    if (error instanceof CrmError) return recordFailure(actor, row, error.message);
    throw error;
  }
  try {
    const tools = snapshot(await listMcpTools({ url: row.url, token, label: row.name, fetchImpl: options.fetchImpl }));
    const saved = await withActor(actor, (db) =>
      db.query<Row>(
        `update crm.mcp_servers
         set tools = $3::jsonb, tool_modes = coalesce((select jsonb_object_agg(key, value) from jsonb_each(tool_modes) where value = '"off"'::jsonb or key = any($4::text[])), '{}'::jsonb), status = 'connected', last_error = null, checked_at = now()
         where id = $1 and user_id = $2 and url = $5 and token_cipher is not distinct from $6::text
         returning ${COLUMNS}`,
        [id, actor.userId, JSON.stringify(tools), tools.map((tool) => tool.name), row.url, row.token_cipher],
      ),
    );
    return saved.rows[0] ? toServer(saved.rows[0]) : getMcpServer(actor, id);
  } catch (error) {
    if (error instanceof ShownError && !(error instanceof CrmError && error.code === "not_found")) return recordFailure(actor, row, error.message);
    throw error;
  }
}

async function recordFailure(actor: UserActor, row: Row, message: string) {
  const saved = await withActor(actor, (db) =>
    db.query<Row>(
      `update crm.mcp_servers set status = 'error', last_error = $3, checked_at = now()
       where id = $1 and user_id = $2 and url = $4 and token_cipher is not distinct from $5::text
       returning ${COLUMNS}`,
      [row.id, actor.userId, message.replace(/\u0000/g, "").slice(0, 500), row.url, row.token_cipher],
    ),
  );
  return saved.rows[0] ? toServer(saved.rows[0]) : getMcpServer(actor, row.id);
}

async function changeModes(actor: UserActor, id: string, change: (row: Row, modes: Record<string, "run" | "off">) => Record<string, "run" | "off">) {
  return withActor(actor, async (db) => {
    const found = await db.query<Row>(`select ${COLUMNS} from crm.mcp_servers where id = $1 and user_id = $2 for update`, [id, actor.userId]);
    const row = found.rows[0];
    if (!row) throw new CrmError("not_found", NOT_FOUND, 404);
    const before = modesOf(row.tool_modes);
    const modes = change(row, modesOf(row.tool_modes));
    const saved = await db.query<Row>(`update crm.mcp_servers set tool_modes = $3::jsonb where id = $1 and user_id = $2 returning ${COLUMNS}`, [
      id,
      actor.userId,
      JSON.stringify(modes),
    ]);
    return { server: toServer(saved.rows[0]), before, after: modes };
  });
}

export async function setMcpToolModes(actor: UserActor, id: string, modes: Record<string, McpToolMode>) {
  const result = await changeModes(actor, id, (row, current) => {
    const known = new Set((Array.isArray(row.tools) ? row.tools : []).map((tool) => tool.name));
    for (const [tool, mode] of Object.entries(modes)) {
      if (!known.has(tool)) throw new CrmError("invalid_input", `${row.name} has no tool called ${tool}.`, 400);
      if (mode !== "ask" && mode !== "run" && mode !== "off") throw new CrmError("invalid_input", "A tool is Ask first, Runs or Off.", 400);
      if (mode === "ask") delete current[tool];
      else current[tool] = mode;
    }
    return current;
  });
  return result.server;
}

export async function allowReadOnlyTools(actor: UserActor, id: string) {
  const result = await changeModes(actor, id, (row, current) => {
    for (const tool of Array.isArray(row.tools) ? row.tools : []) {
      if (tool.readOnly && !Object.hasOwn(current, tool.name)) current[tool.name] = "run";
    }
    return current;
  });
  const changed = Object.keys(result.after).filter((tool) => result.before[tool] !== result.after[tool]).length;
  return { server: result.server, changed };
}

export async function deleteMcpServer(actor: UserActor, id: string) {
  const removed = await withActor(actor, (db) =>
    db.query("delete from crm.mcp_servers where id = $1 and user_id = $2 returning id", [id, actor.userId]),
  );
  if (!removed.rows[0]) throw new CrmError("not_found", NOT_FOUND, 404);
}

export type McpToolListing = {
  name: string;
  title: string | null;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  mode: "ask" | "run";
};

export async function mcpToolsFor(actor: UserActor, server: Pick<McpServer, "id">) {
  const current = toServer(await readRow(actor, server.id));
  const tools: McpToolListing[] = current.tools
    .filter((tool) => toolMode(current, tool.name) !== "off")
    .map((tool) => ({ ...tool, mode: toolMode(current, tool.name) as "ask" | "run" }));
  return { server: current, tools };
}

export async function callMcpTool(
  actor: UserActor,
  server: Pick<McpServer, "id">,
  tool: string,
  args: Record<string, unknown>,
  mode: "read" | "action",
  options: Options = {},
): Promise<McpCallResult & { server: string; tool: string }> {
  const row = await readRow(actor, server.id);
  const current = toServer(row);
  if (!current.tools.some((item) => item.name === tool)) {
    throw new CrmError("not_found", `${current.name} has no tool called ${tool}. Use mcp_tools to see what it has.`, 404);
  }
  const set = toolMode(current, tool);
  if (set === "off") throw new CrmError("forbidden", `${tool} is turned off for ${current.name}.`, 403);
  if (mode === "read" && set !== "run") {
    throw new CrmError("forbidden", `${tool} needs the user's approval before it runs. Use mcp_action.`, 403);
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new CrmError("invalid_input", "The arguments must be a JSON object.", 400);
  }
  const outcome = await callMcpServerTool(
    { url: row.url, token: savedToken(row), label: current.name, fetchImpl: options.fetchImpl },
    tool,
    args,
  );
  return { ...outcome, server: current.name, tool };
}
