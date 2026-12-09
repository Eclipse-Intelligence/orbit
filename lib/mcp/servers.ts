import { withActor } from "@/lib/crm/context";
import { CrmError, ShownError, tooMany } from "@/lib/crm/errors";
import type { UserActor } from "@/lib/crm/types";
import { homeWorkspaceId } from "@/lib/crm/workspaces";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secret";
import { callMcpServerTool, listMcpTools, McpClientError, MCP_TOOLS_MAX, validateMcpUrl, type McpCallResult, type McpTool } from "@/lib/mcp/client";
import { SETTINGS_PATHS } from "@/lib/settings-nav";
import { redactedError } from "@/lib/upstream";
import {
  authorizeUrl,
  CLIENT_REFUSED,
  discoverOAuth,
  issuerMatches,
  McpOAuthError,
  newPkce,
  newState,
  ownAppMethod,
  registerClient,
  requestTokens,
  sameIssuer,
  SIGN_IN_CANCELLED,
  SIGN_IN_EXPIRED,
  SIGN_IN_FAILED,
  stateHash,
  type AuthMethod,
  type OAuthClient,
  type OAuthPlan,
} from "@/lib/mcp/oauth";

export const MCP_SERVERS_MAX = 20;
export const NAME_MAX = 40;

export type McpToolMode = "ask" | "run" | "off";
export type McpServerStatus = "connected" | "error";

export type McpServer = {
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
  status: McpServerStatus;
  lastError: string | null;
  checkedAt: string | null;
  tools: McpTool[];
  toolModes: Record<string, "run" | "off">;
  createdAt: string;
  updatedAt: string;
};

export type McpServerInput = { name: string; url: string; token?: string | null };
export type McpServerChanges = { name?: string; url?: string; token?: string | null; clientId?: string; clientSecret?: string };
export type McpConnectInput = McpServerInput & { clientId?: string | null; clientSecret?: string | null };
export type McpConnectResult = { tools: McpTool[] } | { signIn: string } | { ownApp: { redirectUri: string } };
type Options = { fetchImpl?: typeof fetch; refreshWaitMs?: number };
type SignInOptions = Options & { redirectUri: string };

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
  auth_kind: "token" | "oauth";
  access_token_cipher: string | null;
  refresh_token_cipher: string | null;
  access_expires_at: Date | null;
  oauth_issuer: string | null;
  oauth_token_endpoint: string | null;
  oauth_client_id: string | null;
  oauth_client_secret_cipher: string | null;
  oauth_client_kind: "registered" | "own" | null;
  oauth_auth_method: AuthMethod | null;
  oauth_redirect_uri: string | null;
  oauth_resource: string | null;
  oauth_scope: string | null;
  needs_sign_in: boolean;
};

const COLUMNS = [
  "id, name, url, token_cipher, token_hint, status, last_error, checked_at, tools, tool_modes, created_at, updated_at",
  "auth_kind, access_token_cipher, refresh_token_cipher, access_expires_at, oauth_issuer, oauth_token_endpoint, oauth_client_id",
  "oauth_client_secret_cipher, oauth_client_kind, oauth_auth_method, oauth_redirect_uri, oauth_resource, oauth_scope, needs_sign_in",
].join(", ");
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

function hasTokens(row: Pick<Row, "access_token_cipher" | "refresh_token_cipher">) {
  return row.access_token_cipher !== null || row.refresh_token_cipher !== null;
}

function toServer(row: Row): McpServer {
  const modes = modesOf(row.tool_modes);
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    auth: row.auth_kind,
    signedIn: row.auth_kind === "oauth" && hasTokens(row),
    needsSignIn: row.auth_kind === "oauth" && (row.needs_sign_in || !hasTokens(row)),
    ownApp: row.auth_kind === "oauth" && row.oauth_client_kind === "own",
    clientId: row.oauth_client_kind === "own" ? row.oauth_client_id : null,
    hasClientSecret: row.oauth_client_kind === "own" && row.oauth_client_secret_cipher !== null,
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
  if (row.auth_kind === "oauth") return updateSignedInServer(actor, row, changes, options);
  if (changes.clientId !== undefined || changes.clientSecret !== undefined) {
    throw new CrmError("invalid_input", "This server uses a token, not a client ID.", 400, { field: "clientId" });
  }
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
  try {
    const tools = snapshot(await withServer(actor, row, options, (token) => listMcpTools({ url: row.url, token, label: row.name, fetchImpl: options.fetchImpl })));
    const saved = await withActor(actor, (db) =>
      db.query<Row>(
        `update crm.mcp_servers
         set tools = $3::jsonb, tool_modes = coalesce((select jsonb_object_agg(key, value) from jsonb_each(tool_modes) where value = '"off"'::jsonb or key = any($4::text[])), '{}'::jsonb), status = 'connected', last_error = null, checked_at = now(), needs_sign_in = false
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
  const outcome = await withServer(actor, row, options, (token) =>
    callMcpServerTool({ url: row.url, token, label: current.name, fetchImpl: options.fetchImpl }, tool, args),
  );
  return { ...outcome, server: current.name, tool };
}

const REFRESH_EARLY_MS = 60_000;
const REFRESH_LEASE_SECONDS = 30;
const REFRESH_WAIT_MS = 250;
const REFRESH_WAIT_ROUNDS = 80;
const SIGN_INS_KEPT = 10;
const CLIENT_FIELD_MAX = 2000;

function expiredError() {
  return new McpClientError(SIGN_IN_EXPIRED, "sign_in_expired");
}

function refusedSignIn(name: string) {
  return `${name} refused the sign-in. Reconnect.`;
}

const ENTER_CLIENT = "Enter the client ID in Edit, then Reconnect.";
const SAVE_RETRIES = 3;
const SAVE_RETRY_MS = 150;

function unanswered(name: string) {
  return new McpClientError(`${name} didn't answer. Try again.`);
}

function opened(cipher: string) {
  try {
    return decryptSecret(cipher);
  } catch {
    throw expiredError();
  }
}

function freshEnough(row: Row) {
  return row.access_expires_at === null || row.access_expires_at.getTime() - Date.now() > REFRESH_EARLY_MS;
}

function clientOf(row: Row): OAuthClient {
  return {
    clientId: row.oauth_client_id ?? "",
    clientSecret: row.oauth_client_secret_cipher ? opened(row.oauth_client_secret_cipher) : null,
    authMethod: row.oauth_auth_method ?? "none",
  };
}

async function markExpired(actor: UserActor, row: Row, by: "refresh" | "access", dropClient = false) {
  await withActor(actor, (db) =>
    db.query(
      `update crm.mcp_servers
       set status = 'error', last_error = $3, checked_at = now(), access_token_cipher = null, refresh_token_cipher = null,
         access_expires_at = null, refresh_lease_until = null, needs_sign_in = true,
         oauth_client_id = case when $5::boolean then null else oauth_client_id end
       where id = $1 and user_id = $2 and auth_kind = 'oauth'
         and ${by === "refresh" ? "refresh_token_cipher is not distinct from $4::text" : "access_token_cipher is not distinct from $4::text"}`,
      [row.id, actor.userId, SIGN_IN_EXPIRED, by === "refresh" ? row.refresh_token_cipher : row.access_token_cipher, dropClient],
    ),
  );
}

async function markRefused(actor: UserActor, row: Row, accessCipher: string) {
  await withActor(actor, (db) =>
    db.query(
      `update crm.mcp_servers set status = 'error', last_error = $3, checked_at = now(), needs_sign_in = true
       where id = $1 and user_id = $2 and auth_kind = 'oauth' and access_token_cipher is not distinct from $4::text`,
      [row.id, actor.userId, refusedSignIn(row.name), accessCipher],
    ),
  );
  return new McpClientError(refusedSignIn(row.name), "sign_in_refused");
}

async function claimRefresh(actor: UserActor, row: Row) {
  const claimed = await withActor(actor, (db) =>
    db.query<Row>(
      `update crm.mcp_servers set refresh_lease_until = now() + make_interval(secs => $4)
       where id = $1 and user_id = $2 and refresh_token_cipher = $3 and (refresh_lease_until is null or refresh_lease_until < now())
       returning ${COLUMNS}`,
      [row.id, actor.userId, row.refresh_token_cipher, REFRESH_LEASE_SECONDS],
    ),
  );
  return claimed.rows[0] ?? null;
}

async function refreshWith(actor: UserActor, row: Row, options: Options) {
  const refreshToken = opened(row.refresh_token_cipher!);
  let tokens;
  try {
    tokens = await requestTokens(
      row.oauth_token_endpoint!,
      clientOf(row),
      { grant_type: "refresh_token", refresh_token: refreshToken, ...(row.oauth_resource ? { resource: row.oauth_resource } : {}) },
      options,
    );
  } catch (error) {
    if (error instanceof McpOAuthError && error.kind !== "transient") {
      await markExpired(actor, row, "refresh", error.kind === "client" && row.oauth_client_kind === "registered");
      throw expiredError();
    }
    await withActor(actor, (db) =>
      db.query("update crm.mcp_servers set refresh_lease_until = null where id = $1 and user_id = $2 and refresh_token_cipher = $3", [
        row.id,
        actor.userId,
        row.refresh_token_cipher,
      ]),
    );
    if (error instanceof McpClientError) throw error;
    throw unanswered(row.name);
  }
  const accessCipher = encryptSecret(tokens.accessToken);
  const refreshCipher = tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const saved = await withActor(actor, (db) =>
        db.query<Row>(
          `update crm.mcp_servers
           set access_token_cipher = $4, refresh_token_cipher = coalesce($5::text, refresh_token_cipher), access_expires_at = $6,
             refresh_lease_until = null
           where id = $1 and user_id = $2 and refresh_token_cipher = $3
           returning ${COLUMNS}`,
          [row.id, actor.userId, row.refresh_token_cipher, accessCipher, refreshCipher, tokens.expiresAt],
        ),
      );
      if (!saved.rows[0]) throw new CrmError("conflict", SAVE_CONFLICT, 409);
      return { token: tokens.accessToken, cipher: accessCipher };
    } catch (error) {
      if (error instanceof ShownError) throw error;
      console.error("Saving a renewed MCP sign-in failed", redactedError(error));
      if (attempt >= SAVE_RETRIES) throw new CrmError("conflict", SAVE_CONFLICT, 409);
      await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_MS * attempt));
    }
  }
}

async function signedInToken(actor: UserActor, start: Row, options: Options, rejected: string | null) {
  let row = start;
  for (let round = 0; round < REFRESH_WAIT_ROUNDS; round += 1) {
    if (row.auth_kind !== "oauth") throw new CrmError("conflict", SAVE_CONFLICT, 409);
    const access = row.access_token_cipher;
    if (!access && !row.refresh_token_cipher) throw expiredError();
    if (access && access !== rejected && (freshEnough(row) || !row.refresh_token_cipher)) return { token: opened(access), cipher: access };
    if (!row.refresh_token_cipher) {
      await markExpired(actor, row, "access");
      throw expiredError();
    }
    const claimed = await claimRefresh(actor, row);
    if (claimed) return refreshWith(actor, claimed, options);
    await new Promise((resolve) => setTimeout(resolve, options.refreshWaitMs ?? REFRESH_WAIT_MS));
    row = await readRow(actor, row.id);
  }
  throw unanswered(start.name);
}

function refusedToken(error: unknown, status = 401) {
  return error instanceof McpClientError && error.kind === "token_refused" && error.status === status;
}

async function withServer<T>(actor: UserActor, row: Row, options: Options, run: (token: string | null) => Promise<T>): Promise<T> {
  if (row.auth_kind !== "oauth") return run(savedToken(row));
  const first = await signedInToken(actor, row, options, null);
  try {
    return await run(first.token);
  } catch (error) {
    if (refusedToken(error, 403)) throw await markRefused(actor, row, first.cipher);
    if (!refusedToken(error)) throw error;
  }
  const current = await readRow(actor, row.id);
  const second = await signedInToken(actor, current, options, first.cipher);
  try {
    return await run(second.token);
  } catch (error) {
    if (refusedToken(error, 403)) throw await markRefused(actor, current, second.cipher);
    if (!refusedToken(error)) throw error;
    await markExpired(actor, { ...current, access_token_cipher: second.cipher }, "access");
    throw expiredError();
  }
}

function cleanClientField(value: unknown, field: "clientId" | "clientSecret") {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  if (text.length > CLIENT_FIELD_MAX || /\s/.test(text)) {
    throw new CrmError(
      "invalid_input",
      field === "clientId" ? "Paste the whole client ID, with no spaces." : "Paste the whole client secret, with no spaces.",
      400,
      { field },
    );
  }
  return text;
}

async function oauthPlanFor(error: unknown, url: string, name: string, options: Options) {
  if (!refusedToken(error)) return null;
  return discoverOAuth(url, (error as McpClientError).challenge, name, options);
}

type SignInTarget = {
  name: string;
  url: string;
  serverId: string | null;
  reuse: Row | null;
  typed: { clientId: string; clientSecret: string | null } | null;
};

function pickClient(plan: OAuthPlan, target: SignInTarget, redirectUri: string): { client: OAuthClient; kind: "registered" | "own" } | null {
  const reuse = target.reuse;
  if (target.typed) {
    return { client: { ...target.typed, authMethod: ownAppMethod(plan.authMethods, target.typed.clientSecret !== null) }, kind: "own" };
  }
  if (reuse?.oauth_client_kind === "own" && reuse.oauth_client_id && (reuse.oauth_issuer === null || sameIssuer(reuse.oauth_issuer, plan.issuer))) {
    return { client: clientOf(reuse), kind: "own" };
  }
  if (
    reuse?.oauth_client_kind === "registered" &&
    reuse.oauth_client_id &&
    reuse.oauth_issuer !== null &&
    sameIssuer(reuse.oauth_issuer, plan.issuer) &&
    reuse.oauth_redirect_uri === redirectUri
  ) {
    return { client: clientOf(reuse), kind: "registered" };
  }
  return null;
}

async function forgetStaleClient(actor: UserActor, row: Row) {
  await withActor(actor, (db) =>
    db.query(
      `update crm.mcp_servers
       set oauth_client_id = null, oauth_client_secret_cipher = null, oauth_issuer = null,
         access_token_cipher = null, refresh_token_cipher = null, access_expires_at = null, refresh_lease_until = null,
         needs_sign_in = true, status = 'error', last_error = $4, checked_at = now()
       where id = $1 and user_id = $2 and oauth_client_kind = 'own' and oauth_client_id = $3`,
      [row.id, actor.userId, row.oauth_client_id, ENTER_CLIENT],
    ),
  );
}

async function startSignIn(actor: UserActor, plan: OAuthPlan, target: SignInTarget, options: SignInOptions): Promise<McpConnectResult> {
  const stale = target.reuse;
  if (stale?.oauth_client_kind === "own" && stale.oauth_client_id && stale.oauth_issuer !== null && !sameIssuer(stale.oauth_issuer, plan.issuer)) {
    await forgetStaleClient(actor, stale);
    throw new McpOAuthError(ENTER_CLIENT);
  }
  let chosen = pickClient(plan, target, options.redirectUri);
  if (!chosen && plan.registrationEndpoint) chosen = { client: await registerClient(plan, options.redirectUri, options), kind: "registered" };
  if (!chosen) {
    if (target.reuse?.oauth_client_kind === "own") throw new McpOAuthError(ENTER_CLIENT);
    if (target.reuse) throw new McpOAuthError(SIGN_IN_FAILED);
    return { ownApp: { redirectUri: options.redirectUri } };
  }
  const { client, kind } = chosen;
  const state = newState();
  const pkce = newPkce();
  await withActor(actor, async (db) => {
    await db.query(
      `delete from crm.mcp_sign_ins where user_id = $1 and (expires_at < now() or id not in (
         select id from crm.mcp_sign_ins where user_id = $1 order by created_at desc limit $2
       ))`,
      [actor.userId, SIGN_INS_KEPT - 1],
    );
    await db.query(
      `insert into crm.mcp_sign_ins (user_id, state_hash, verifier_cipher, server_id, name, url, issuer, iss_required, token_endpoint,
         client_id, client_secret_cipher, client_kind, auth_method, redirect_uri, resource, scope)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        actor.userId,
        stateHash(state),
        encryptSecret(pkce.verifier),
        target.serverId,
        target.name,
        target.url,
        plan.issuer,
        plan.issRequired,
        plan.tokenEndpoint,
        client.clientId,
        client.clientSecret ? encryptSecret(client.clientSecret) : null,
        kind,
        client.authMethod,
        options.redirectUri,
        plan.resource,
        plan.scope,
      ],
    );
  });
  return { signIn: authorizeUrl(plan, { clientId: client.clientId, redirectUri: options.redirectUri, state, challenge: pkce.challenge }) };
}

export async function connectMcpServer(actor: UserActor, input: McpConnectInput, options: SignInOptions): Promise<McpConnectResult> {
  const name = cleanName(input.name);
  const url = cleanUrl(input.url);
  const token = cleanToken(input.token) ?? null;
  const clientId = cleanClientField(input.clientId, "clientId");
  const clientSecret = clientId ? cleanClientField(input.clientSecret, "clientSecret") : null;
  await ensureRoom(actor, name);
  try {
    return { tools: snapshot(await listMcpTools({ url, token, label: name, fetchImpl: options.fetchImpl })) };
  } catch (error) {
    const plan = await oauthPlanFor(error, url, name, options);
    if (!plan) throw error;
    return startSignIn(actor, plan, { name, url, serverId: null, reuse: null, typed: clientId ? { clientId, clientSecret } : null }, options);
  }
}

export async function reconnectMcpServer(actor: UserActor, id: string, options: SignInOptions) {
  const row = await readRow(actor, id);
  if (row.auth_kind !== "oauth") throw new CrmError("invalid_input", "This server uses a token. Use Check again.", 400);
  let plan: OAuthPlan | null = null;
  try {
    await listMcpTools({ url: row.url, token: null, label: row.name, fetchImpl: options.fetchImpl });
  } catch (error) {
    plan = await oauthPlanFor(error, row.url, row.name, options);
  }
  plan ??= await discoverOAuth(row.url, null, row.name, options);
  if (!plan) throw new McpOAuthError(SIGN_IN_FAILED);
  const result = await startSignIn(actor, plan, { name: row.name, url: row.url, serverId: row.id, reuse: row, typed: null }, options);
  if (!("signIn" in result)) throw new McpOAuthError(SIGN_IN_FAILED);
  return result.signIn;
}

type SignInRow = {
  server_id: string | null;
  name: string;
  url: string;
  verifier_cipher: string;
  issuer: string;
  iss_required: boolean;
  token_endpoint: string;
  client_id: string;
  client_secret_cipher: string | null;
  client_kind: "registered" | "own";
  auth_method: AuthMethod;
  redirect_uri: string;
  resource: string;
  scope: string | null;
  expired: boolean;
};

function codeError(error: string) {
  if (error === "access_denied") return SIGN_IN_CANCELLED;
  if (error === "invalid_client" || error === "unauthorized_client") return CLIENT_REFUSED;
  return SIGN_IN_FAILED;
}

export async function finishMcpSignIn(actor: UserActor, params: URLSearchParams, options: Options = {}) {
  const state = params.get("state");
  if (!state || state.length > 200) throw new McpOAuthError(SIGN_IN_FAILED);
  const taken = await withActor(actor, (db) =>
    db.query<SignInRow>(
      `delete from crm.mcp_sign_ins where state_hash = $1 and user_id = $2
       returning server_id, name, url, verifier_cipher, issuer, iss_required, token_endpoint, client_id, client_secret_cipher,
         client_kind, auth_method, redirect_uri, resource, scope, expires_at < now() as expired`,
      [stateHash(state), actor.userId],
    ),
  );
  const pending = taken.rows[0];
  if (!pending || pending.expired) throw new McpOAuthError(SIGN_IN_FAILED);
  const refused = params.get("error");
  if (refused) throw new McpOAuthError(codeError(refused));
  if (!issuerMatches(pending.issuer, params.get("iss"), pending.iss_required)) throw new McpOAuthError(SIGN_IN_FAILED);
  const code = params.get("code");
  if (!code) throw new McpOAuthError(SIGN_IN_FAILED);
  const client: OAuthClient = {
    clientId: pending.client_id,
    clientSecret: pending.client_secret_cipher ? opened(pending.client_secret_cipher) : null,
    authMethod: pending.auth_method,
  };
  let tokens;
  try {
    tokens = await requestTokens(
      pending.token_endpoint,
      client,
      { grant_type: "authorization_code", code, redirect_uri: pending.redirect_uri, code_verifier: opened(pending.verifier_cipher), resource: pending.resource },
      options,
    );
  } catch (error) {
    if (!(error instanceof McpOAuthError)) throw error;
    if (error.kind === "client" && pending.client_kind === "registered") {
      if (pending.server_id) {
        await withActor(actor, (db) =>
          db.query("update crm.mcp_servers set oauth_client_id = null where id = $1 and user_id = $2 and oauth_client_id = $3 and oauth_client_kind = 'registered'", [
            pending.server_id,
            actor.userId,
            pending.client_id,
          ]),
        );
      }
      throw new McpOAuthError(SIGN_IN_FAILED, error.kind);
    }
    throw new McpOAuthError(error.kind === "client" ? CLIENT_REFUSED : SIGN_IN_FAILED, error.kind);
  }
  let listed: McpTool[];
  try {
    listed = await listMcpTools({ url: pending.url, token: tokens.accessToken, label: pending.name, fetchImpl: options.fetchImpl });
  } catch (error) {
    if (error instanceof McpClientError && error.kind === "token_refused") throw new McpOAuthError(`${pending.name} refused the sign-in.`);
    throw error;
  }
  const tools = snapshot(listed);
  const values = [
    encryptSecret(tokens.accessToken),
    tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null,
    tokens.expiresAt,
    pending.issuer,
    pending.token_endpoint,
    pending.client_id,
    pending.client_secret_cipher,
    pending.client_kind,
    pending.auth_method,
    pending.redirect_uri,
    pending.resource,
    pending.scope,
    JSON.stringify(tools),
  ];
  if (pending.server_id) {
    const saved = await withActor(actor, (db) =>
      db.query<{ id: string }>(
        `update crm.mcp_servers set
           auth_kind = 'oauth', token_cipher = null, token_hint = null,
           access_token_cipher = $1, refresh_token_cipher = $2, access_expires_at = $3, refresh_lease_until = null,
           oauth_issuer = $4, oauth_token_endpoint = $5, oauth_client_id = $6, oauth_client_secret_cipher = $7, oauth_client_kind = $8,
           oauth_auth_method = $9, oauth_redirect_uri = $10, oauth_resource = $11, oauth_scope = $12,
           tools = $13::jsonb,
           tool_modes = coalesce((select jsonb_object_agg(key, value) from jsonb_each(tool_modes) where value = '"off"'::jsonb or key = any($16::text[])), '{}'::jsonb),
           status = 'connected', last_error = null, checked_at = now(), needs_sign_in = false
         where id = $14 and user_id = $15 and url = $17
         returning id`,
        [...values, pending.server_id, actor.userId, tools.map((tool) => tool.name), pending.url],
      ),
    );
    if (!saved.rows[0]) throw new CrmError("conflict", SAVE_CONFLICT, 409);
    return saved.rows[0].id;
  }
  await ensureRoom(actor, pending.name);
  const home = await homeWorkspaceId(actor);
  try {
    const saved = await withActor(actor, (db) =>
      db.query<{ id: string }>(
        `insert into crm.mcp_servers (workspace_id, user_id, name, url, auth_kind, access_token_cipher, refresh_token_cipher, access_expires_at,
           oauth_issuer, oauth_token_endpoint, oauth_client_id, oauth_client_secret_cipher, oauth_client_kind, oauth_auth_method,
           oauth_redirect_uri, oauth_resource, oauth_scope, tools, status, checked_at)
         values ($14, $15, $16, $17, 'oauth', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, 'connected', now())
         returning id`,
        [...values, home, actor.userId, pending.name, pending.url],
      ),
    );
    return saved.rows[0].id;
  } catch (error) {
    throw duplicate(error, pending.name) ?? error;
  }
}

async function updateSignedInServer(actor: UserActor, row: Row, changes: McpServerChanges, options: Options) {
  if (typeof changes.token === "string" && changes.token.trim() !== "") {
    throw new CrmError("invalid_input", "This server signs in, so it has no token.", 400, { field: "token" });
  }
  const own = row.oauth_client_kind === "own";
  if (!own && (changes.clientId !== undefined || changes.clientSecret !== undefined)) {
    throw new CrmError("invalid_input", "This server registers Orbit itself, so it has no client ID to change.", 400, { field: "clientId" });
  }
  const name = changes.name === undefined ? row.name : cleanName(changes.name);
  const url = changes.url === undefined ? row.url : cleanUrl(changes.url);
  const newHost = new URL(url).origin !== new URL(row.url).origin;
  const typedId = changes.clientId === undefined ? null : cleanClientField(changes.clientId, "clientId");
  if (changes.clientId !== undefined && !typedId) throw new CrmError("invalid_input", "Enter the client ID.", 400, { field: "clientId" });
  const clientId = typedId ?? (newHost ? null : row.oauth_client_id);
  const typedSecret = changes.clientSecret === undefined ? null : cleanClientField(changes.clientSecret, "clientSecret");
  const secretCipher = typedSecret ? encryptSecret(typedSecret) : newHost ? null : row.oauth_client_secret_cipher;
  const signOut = newHost || clientId !== row.oauth_client_id;
  const relist = !signOut && url !== row.url && hasTokens(row) && !row.needs_sign_in;
  const tools = relist
    ? snapshot(await withServer(actor, row, options, (token) => listMcpTools({ url, token, label: name, fetchImpl: options.fetchImpl })))
    : null;
  try {
    const saved = await withActor(actor, (db) =>
      db.query<Row>(
        `update crm.mcp_servers set
           name = $3, url = $4, oauth_client_id = $5, oauth_client_secret_cipher = $6,
           access_token_cipher = case when $7::boolean then null else access_token_cipher end,
           refresh_token_cipher = case when $7::boolean then null else refresh_token_cipher end,
           access_expires_at = case when $7::boolean then null else access_expires_at end,
           refresh_lease_until = case when $7::boolean then null else refresh_lease_until end,
           needs_sign_in = case when $7::boolean then true else needs_sign_in end,
           oauth_issuer = case when $14::boolean or $16::boolean then null else oauth_issuer end,
           status = case when $7::boolean then 'error' when $8::boolean then 'connected' else status end,
           last_error = case when $7::boolean then $9 when $8::boolean then null else last_error end,
           tools = case when $8::boolean then $10::jsonb else tools end,
           tool_modes = case when $14::boolean then '{}'::jsonb when $8::boolean then coalesce((select jsonb_object_agg(key, value) from jsonb_each(tool_modes) where value = '"off"'::jsonb or key = any($11::text[])), '{}'::jsonb) else tool_modes end,
           checked_at = case when $7::boolean or $8::boolean then now() else checked_at end
         where id = $1 and user_id = $2 and url = $12 and name = $13 and oauth_client_id is not distinct from $15
         returning ${COLUMNS}`,
        [
          row.id,
          actor.userId,
          name,
          url,
          clientId,
          secretCipher,
          signOut,
          relist,
          SIGN_IN_EXPIRED,
          JSON.stringify(tools ?? []),
          (tools ?? []).map((tool) => tool.name),
          row.url,
          row.name,
          newHost,
          row.oauth_client_id,
          typedId !== null && typedId !== row.oauth_client_id,
        ],
      ),
    );
    if (!saved.rows[0]) {
      await readRow(actor, row.id);
      throw new CrmError("conflict", SAVE_CONFLICT, 409);
    }
    return toServer(saved.rows[0]);
  } catch (error) {
    throw duplicate(error, name) ?? error;
  }
}

export async function signInDestination(actor: UserActor | null, params: URLSearchParams, origin: string, options: Options = {}) {
  if (!actor) return new URL("/login", origin);
  try {
    const id = await finishMcpSignIn(actor, params, options);
    return new URL(`${SETTINGS_PATHS.connections}/mcp/${id}`, origin);
  } catch (error) {
    if (!(error instanceof ShownError)) console.error("MCP sign-in failed", redactedError(error));
    const back = new URL(SETTINGS_PATHS.connections, origin);
    back.searchParams.set("error", error instanceof ShownError ? error.message : SIGN_IN_FAILED);
    return back;
  }
}
