import { createHash, randomBytes } from "node:crypto";
import { ShownError } from "@/lib/crm/errors";
import { McpClientError, validateMcpUrl } from "@/lib/mcp/client";
import { logUpstream } from "@/lib/upstream";
import { publicFetch, WebPageError } from "@/lib/web-page";

export const MCP_CALLBACK_PATH = "/api/mcp/oauth/callback";
export const SIGN_IN_FAILED = "Couldn't sign in. Try again.";
export const SIGN_IN_CANCELLED = "Sign-in was cancelled.";
export const CLIENT_REFUSED = "The client ID was refused. Check it and try again.";
export const SIGN_IN_EXPIRED = "Sign-in expired. Reconnect.";

const METADATA_BYTES_MAX = 1_000_000;
const OAUTH_TIMEOUT_MS = 20_000;
const NOT_REFUSALS = new Set([
  "server_error",
  "temporarily_unavailable",
  "ratelimited",
  "accesslimited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);
const CLIENT_ERROR = /client/i;
const PRIVATE_REFUSED = "Private and local addresses can't be used.";

export type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export type OAuthPlan = {
  resource: string;
  issuer: string;
  issRequired: boolean;
  authorizeEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  authMethods: string[];
  scope: string | null;
};

export type OAuthClient = {
  clientId: string;
  clientSecret: string | null;
  authMethod: AuthMethod;
};

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
};

export type OAuthOptions = { fetchImpl?: typeof fetch };

export class McpOAuthError extends ShownError {
  readonly kind: "auth" | "client" | "transient";

  constructor(message: string, kind: "auth" | "client" | "transient" = "auth") {
    super(message);
    this.kind = kind;
  }
}

export function mcpRedirectUri(origin: string) {
  return `${origin.replace(/\/+$/, "")}${MCP_CALLBACK_PATH}`;
}

export function parseChallenge(header: string | null | undefined) {
  if (!header || !/\bbearer\b/i.test(header)) return null;
  const params: Record<string, string> = {};
  const pattern = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (let match = pattern.exec(header); match; match = pattern.exec(header)) {
    const key = match[1].toLowerCase();
    if (!Object.hasOwn(params, key)) params[key] = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3];
  }
  return params;
}

function checked(raw: string) {
  try {
    return validateMcpUrl(raw);
  } catch (error) {
    if (error instanceof McpClientError && error.message === PRIVATE_REFUSED) throw error;
    throw new McpOAuthError(SIGN_IN_FAILED);
  }
}

function usable(raw: string) {
  try {
    return validateMcpUrl(raw).href;
  } catch {
    return null;
  }
}

function endpoint(raw: unknown) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !raw.trim()) throw new McpOAuthError(SIGN_IN_FAILED);
  return checked(raw).href;
}

export function sameIssuer(a: string, b: string) {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

function privateRefusal(error: unknown) {
  for (let current = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    if (current instanceof WebPageError) return new McpClientError(PRIVATE_REFUSED);
  }
  return null;
}

async function readCapped(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > METADATA_BYTES_MAX) {
      await reader.cancel().catch(() => undefined);
      throw new McpOAuthError(SIGN_IN_FAILED, "transient");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function objectOf(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function getJson(url: string, options: OAuthOptions) {
  const target = validateMcpUrl(url);
  const fetchImpl = options.fetchImpl ?? publicFetch;
  let response: Response;
  try {
    response = await fetchImpl(target.href, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
  } catch (error) {
    const refused = privateRefusal(error);
    if (refused) throw refused;
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  return objectOf(await readCapped(response).catch(() => ""));
}

function wellKnown(base: URL, name: string, insert: boolean) {
  const path = base.pathname.replace(/\/+$/, "");
  return insert && path ? `${base.origin}/.well-known/${name}${path}` : `${base.origin}/.well-known/${name}`;
}

function resourceMetadataUrls(serverUrl: URL, challenge: Record<string, string> | null) {
  const advertised = challenge?.resource_metadata ? usable(challenge.resource_metadata) : null;
  if (advertised) return [advertised];
  const urls = [wellKnown(serverUrl, "oauth-protected-resource", true), wellKnown(serverUrl, "oauth-protected-resource", false)];
  return [...new Set(urls)];
}

function authorizationMetadataUrls(issuer: URL) {
  const path = issuer.pathname.replace(/\/+$/, "");
  if (!path) return [wellKnown(issuer, "oauth-authorization-server", false), wellKnown(issuer, "openid-configuration", false)];
  return [
    wellKnown(issuer, "oauth-authorization-server", true),
    wellKnown(issuer, "openid-configuration", true),
    `${issuer.origin}${path}/.well-known/openid-configuration`,
  ];
}

function scopeList(value: unknown) {
  if (!Array.isArray(value)) return null;
  const scopes = value.filter((item): item is string => typeof item === "string" && item.trim() !== "" && !/\s/.test(item));
  return scopes.length > 0 ? scopes.join(" ") : null;
}

export async function discoverOAuth(serverUrl: string, challengeHeader: string | null, label: string, options: OAuthOptions = {}): Promise<OAuthPlan | null> {
  const server = validateMcpUrl(serverUrl);
  const challenge = parseChallenge(challengeHeader);
  let resourceMetadata: Record<string, unknown> | null = null;
  for (const url of resourceMetadataUrls(server, challenge)) {
    const found = await getJson(url, options);
    if (found && Array.isArray(found.authorization_servers) && typeof found.authorization_servers[0] === "string") {
      resourceMetadata = found;
      break;
    }
  }
  if (!resourceMetadata) return null;
  const resource = typeof resourceMetadata.resource === "string" && resourceMetadata.resource.trim() ? resourceMetadata.resource.trim() : server.href;
  let resourceUrl: URL;
  try {
    resourceUrl = new URL(resource);
  } catch {
    throw new McpOAuthError(SIGN_IN_FAILED);
  }
  if (resourceUrl.origin !== server.origin) throw new McpOAuthError(SIGN_IN_FAILED);
  const issuerText = String((resourceMetadata.authorization_servers as unknown[])[0]).trim();
  const issuerUrl = checked(issuerText);
  let metadata: Record<string, unknown> | null = null;
  for (const url of authorizationMetadataUrls(issuerUrl)) {
    const found = await getJson(url, options);
    if (found && typeof found.issuer === "string" && sameIssuer(found.issuer, issuerText)) {
      metadata = found;
      break;
    }
  }
  if (!metadata) throw new McpOAuthError(SIGN_IN_FAILED);
  const authorizeEndpoint = endpoint(metadata.authorization_endpoint ?? "");
  const tokenEndpoint = endpoint(metadata.token_endpoint ?? "");
  if (!authorizeEndpoint || !tokenEndpoint) throw new McpOAuthError(SIGN_IN_FAILED);
  const methods = Array.isArray(metadata.code_challenge_methods_supported) ? metadata.code_challenge_methods_supported : [];
  if (!methods.includes("S256")) throw new McpOAuthError(`${label} doesn't offer secure sign-in (PKCE), so Orbit can't sign in to it.`);
  const authMethods = Array.isArray(metadata.token_endpoint_auth_methods_supported)
    ? metadata.token_endpoint_auth_methods_supported.filter((item): item is string => typeof item === "string")
    : ["client_secret_basic"];
  return {
    resource,
    issuer: metadata.issuer as string,
    issRequired: metadata.authorization_response_iss_parameter_supported === true,
    authorizeEndpoint,
    tokenEndpoint,
    registrationEndpoint: endpoint(metadata.registration_endpoint),
    authMethods,
    scope: (challenge?.scope?.trim() || null) ?? scopeList(resourceMetadata.scopes_supported) ?? scopeList(metadata.scopes_supported),
  };
}

export function ownAppMethod(authMethods: string[], hasSecret: boolean): AuthMethod {
  if (!hasSecret) return "none";
  if (authMethods.includes("client_secret_post")) return "client_secret_post";
  if (authMethods.includes("client_secret_basic")) return "client_secret_basic";
  return "client_secret_post";
}

async function postTo(url: string, init: { headers: Record<string, string>; body: string }, options: OAuthOptions) {
  const target = validateMcpUrl(url);
  const fetchImpl = options.fetchImpl ?? publicFetch;
  try {
    return await fetchImpl(target.href, { method: "POST", ...init, redirect: "manual", signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
  } catch (error) {
    const refused = privateRefusal(error);
    if (refused) throw refused;
    throw new McpOAuthError(SIGN_IN_FAILED, "transient");
  }
}

export async function registerClient(plan: OAuthPlan, redirectUri: string, options: OAuthOptions = {}): Promise<OAuthClient> {
  if (!plan.registrationEndpoint) throw new McpOAuthError(SIGN_IN_FAILED);
  const method: AuthMethod = plan.authMethods.includes("none")
    ? "none"
    : plan.authMethods.includes("client_secret_post")
      ? "client_secret_post"
      : "client_secret_basic";
  const response = await postTo(
    plan.registrationEndpoint,
    {
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "Orbit",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method,
        ...(plan.scope ? { scope: plan.scope } : {}),
      }),
    },
    options,
  );
  const text = await readCapped(response).catch(() => "");
  const body = objectOf(text);
  if (!response.ok || !body || typeof body.client_id !== "string" || !body.client_id) {
    logUpstream("MCP client registration", response.status, text, [typeof body?.client_secret === "string" ? body.client_secret : null]);
    throw new McpOAuthError(SIGN_IN_FAILED, response.status >= 500 || response.status === 429 ? "transient" : "auth");
  }
  const returned = body.token_endpoint_auth_method;
  const authMethod: AuthMethod =
    returned === "none" || returned === "client_secret_post" || returned === "client_secret_basic" ? returned : method;
  const clientSecret = typeof body.client_secret === "string" && body.client_secret ? body.client_secret : null;
  return { clientId: body.client_id, clientSecret, authMethod: clientSecret || authMethod === "none" ? authMethod : "none" };
}

function base64url(bytes: Buffer) {
  return bytes.toString("base64url");
}

export function newPkce() {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

export function newState() {
  return base64url(randomBytes(32));
}

export function stateHash(state: string) {
  return createHash("sha256").update(state).digest("hex");
}

export function authorizeUrl(
  plan: Pick<OAuthPlan, "authorizeEndpoint" | "resource" | "scope">,
  input: { clientId: string; redirectUri: string; state: string; challenge: string },
) {
  const url = new URL(plan.authorizeEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", plan.resource);
  if (plan.scope) url.searchParams.set("scope", plan.scope);
  return url.href;
}

export function issuerMatches(expected: string, returned: string | null, required: boolean) {
  if (returned === null) return !required;
  return sameIssuer(expected, returned);
}

function classify(status: number, body: Record<string, unknown> | null) {
  const error = typeof body?.error === "string" ? body.error : null;
  if (!error || NOT_REFUSALS.has(error)) return "transient" as const;
  if (status === 408 || status === 429 || status >= 500) return "transient" as const;
  if (status >= 300 && status < 400) return "transient" as const;
  return CLIENT_ERROR.test(error) ? ("client" as const) : ("auth" as const);
}

export async function requestTokens(
  tokenEndpoint: string,
  client: OAuthClient,
  grant: Record<string, string>,
  options: OAuthOptions = {},
): Promise<OAuthTokens> {
  const form = new URLSearchParams(grant);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (client.authMethod === "client_secret_basic" && client.clientSecret) {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString("base64")}`;
  } else {
    form.set("client_id", client.clientId);
    if (client.authMethod === "client_secret_post" && client.clientSecret) form.set("client_secret", client.clientSecret);
  }
  const secrets = [client.clientSecret, grant.code, grant.code_verifier, grant.refresh_token];
  let response: Response;
  try {
    response = await postTo(tokenEndpoint, { headers, body: form.toString() }, options);
  } catch (error) {
    if (error instanceof McpOAuthError || error instanceof McpClientError) throw error;
    throw new McpOAuthError(SIGN_IN_FAILED, "transient");
  }
  let text: string;
  try {
    text = await readCapped(response);
  } catch {
    throw new McpOAuthError(SIGN_IN_FAILED, "transient");
  }
  const body = objectOf(text);
  const nested = body?.authed_user && typeof body.authed_user === "object" ? (body.authed_user as Record<string, unknown>) : null;
  const source = body && typeof body.access_token === "string" ? body : nested && typeof nested.access_token === "string" ? nested : null;
  const failed = !response.ok || !body || body.ok === false || typeof body.error === "string" || !source;
  if (failed) {
    logUpstream("MCP sign-in", response.status, text, secrets);
    throw new McpOAuthError(SIGN_IN_FAILED, classify(response.status, body));
  }
  const access = source.access_token as string;
  const refresh = typeof source.refresh_token === "string" && source.refresh_token ? source.refresh_token : null;
  const seconds = typeof source.expires_in === "number" ? source.expires_in : typeof source.expires_in === "string" ? Number(source.expires_in) : NaN;
  return {
    accessToken: access,
    refreshToken: refresh,
    expiresAt: Number.isFinite(seconds) && seconds > 0 ? new Date(Date.now() + seconds * 1000) : null,
  };
}
