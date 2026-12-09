import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, afterEach, before, describe, it } from "node:test";
import { runTool } from "@/lib/assistant/tools";
import { ShownError } from "@/lib/crm/errors";
import type { UserActor } from "@/lib/crm/types";
import { decryptSecret } from "@/lib/crypto/secret";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { CLIENT_REFUSED, discoverOAuth, parseChallenge, SIGN_IN_CANCELLED, SIGN_IN_EXPIRED, SIGN_IN_FAILED } from "@/lib/mcp/oauth";
import {
  callMcpTool,
  checkMcpServer,
  connectMcpServer,
  finishMcpSignIn,
  getMcpServer,
  listMcpServers,
  reconnectMcpServer,
  setMcpToolModes,
  signInDestination,
  updateMcpServer,
} from "@/lib/mcp/servers";
import { toServerView } from "@/lib/mcp/view";
import { routeOutsideWeb } from "@/lib/web-page";
import { createUser, queryAsUser, resetDatabase, useServerlessPool } from "./helpers";

delete process.env.TYPESAFE_API_KEY;
delete process.env.LLM_API_KEY;

const REDIRECT = "https://orbit.example.test/api/mcp/oauth/callback";

type Seen = { url: string; method: string; headers: Headers; body: string };

type WorldOptions = {
  host: string;
  mcpPath?: string;
  challenge?: (host: string) => string;
  resourceMetadataPath?: string;
  resource?: (host: string) => string;
  resourceScopes?: string[] | null;
  issuerPath?: string;
  issuerTrailingSlash?: boolean;
  asMetadataPaths?: string[];
  registration?: boolean;
  authMethods?: string[];
  asScopes?: string[];
  pkce?: string[];
  issSupported?: boolean;
  tokenEndpoint?: string;
  slackShape?: boolean;
  expiresIn?: number;
  rotate?: boolean;
  refreshDelayMs?: number;
};

function sha(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

function oauthWorld(options: WorldOptions) {
  const origin = `https://${options.host}`;
  const mcpUrl = `${origin}${options.mcpPath ?? "/mcp"}`;
  const issuerPath = options.issuerPath ?? "";
  const issuer = `${origin}${issuerPath}${options.issuerTrailingSlash ? "/" : ""}`;
  const tokenEndpoint = options.tokenEndpoint ?? `${origin}${issuerPath}/token`;
  const seen: Seen[] = [];
  const clients = new Map<string, { secret: string | null; redirect: string }>();
  const codes = new Map<string, { challenge: string; clientId: string; redirect: string; resource: string | null }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  let counter = 0;
  const state = {
    refreshCalls: 0,
    tokenStatus: 0,
    registrations: 0,
    forbid: false,
    refreshReply: null as (() => Response) | null,
    lastToken: null as URLSearchParams | null,
    lastRegistration: null as Record<string, unknown> | null,
  };

  const issue = () => {
    counter += 1;
    const pair = { access: `access-${options.host}-${counter}-value`, refresh: `refresh-${options.host}-${counter}-value` };
    access.add(pair.access);
    refresh.add(pair.refresh);
    return pair;
  };

  const tokenReply = (body: Record<string, unknown>, status = 200) => Response.json(body, { status });
  const tokenFailure = (error: string) => (options.slackShape ? tokenReply({ ok: false, error }) : tokenReply({ error }, 400));

  const mcp = (body: { method?: string; id?: string; params?: { name?: string } }) => {
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") {
      return reply({
        tools: [
          { name: "list_projects", description: "List projects.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "create_project", description: "Make a project.", inputSchema: { type: "object" } },
        ],
      });
    }
    if (body.method === "tools/call") return reply({ content: [{ type: "text", text: `ran ${body.params?.name}` }] });
    return new Response("Unexpected", { status: 400 });
  };

  const resourceMetadataUrl = `${origin}${options.resourceMetadataPath ?? "/.well-known/oauth-protected-resource/mcp"}`;
  const asPaths = options.asMetadataPaths ?? [`/.well-known/oauth-authorization-server${issuerPath}`];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    seen.push({ url, method, headers, body });
    if (url === mcpUrl && method === "POST") {
      const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (!access.has(token)) {
        const challenge = options.challenge ? options.challenge(options.host) : `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token"`;
        return new Response("unauthorised", { status: 401, headers: { "www-authenticate": challenge } });
      }
      if (state.forbid) return new Response("forbidden", { status: 403, headers: { "www-authenticate": 'Bearer error="insufficient_scope"' } });
      return mcp(JSON.parse(body));
    }
    if (method === "GET" && url === resourceMetadataUrl) {
      return Response.json({
        resource: options.resource ? options.resource(options.host) : mcpUrl,
        authorization_servers: [issuer],
        ...(options.resourceScopes === null ? {} : { scopes_supported: options.resourceScopes ?? ["projects:read", "projects:write"] }),
      });
    }
    if (method === "GET" && asPaths.some((path) => url === `${origin}${path}`)) {
      return Response.json({
        issuer,
        authorization_endpoint: `${origin}${issuerPath}/authorize`,
        token_endpoint: tokenEndpoint,
        ...(options.registration === false ? {} : { registration_endpoint: `${origin}${issuerPath}/register` }),
        token_endpoint_auth_methods_supported: options.authMethods ?? ["client_secret_post", "none"],
        code_challenge_methods_supported: options.pkce ?? ["S256"],
        ...(options.asScopes ? { scopes_supported: options.asScopes } : {}),
        authorization_response_iss_parameter_supported: options.issSupported ?? true,
      });
    }
    if (method === "POST" && url === `${origin}${issuerPath}/register`) {
      state.registrations += 1;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      state.lastRegistration = parsed;
      const id = `client-${state.registrations}`;
      clients.set(id, { secret: null, redirect: (parsed.redirect_uris as string[])[0] });
      return Response.json({ client_id: id, token_endpoint_auth_method: "none" }, { status: 201 });
    }
    if (method === "POST" && url === tokenEndpoint) {
      const form = new URLSearchParams(body);
      state.lastToken = form;
      if (state.tokenStatus) return new Response("down", { status: state.tokenStatus });
      const clientId = form.get("client_id") ?? "";
      const client = clients.get(clientId);
      if (!client || (client.secret !== null && form.get("client_secret") !== client.secret)) {
        return tokenFailure(options.slackShape ? "invalid_client_id" : "invalid_client");
      }
      if (form.get("grant_type") === "authorization_code") {
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!code || code.clientId !== clientId || code.redirect !== form.get("redirect_uri") || sha(form.get("code_verifier") ?? "") !== code.challenge) {
          return tokenFailure("invalid_grant");
        }
        const pair = issue();
        const tokens = { access_token: pair.access, refresh_token: pair.refresh, expires_in: options.expiresIn ?? 3600, token_type: "Bearer" };
        return tokenReply(options.slackShape ? { ok: true, ...tokens } : tokens);
      }
      if (form.get("grant_type") === "refresh_token") {
        state.refreshCalls += 1;
        if (state.refreshReply) return state.refreshReply();
        if (options.refreshDelayMs) await new Promise((resolve) => setTimeout(resolve, options.refreshDelayMs));
        const old = form.get("refresh_token") ?? "";
        if (!refresh.has(old)) return tokenFailure("invalid_grant");
        if (options.rotate !== false) refresh.delete(old);
        counter += 1;
        const fresh = `access-${options.host}-${counter}-value`;
        access.add(fresh);
        const rotated = options.rotate !== false ? `refresh-${options.host}-${counter}-value` : null;
        if (rotated) refresh.add(rotated);
        return tokenReply({ access_token: fresh, ...(rotated ? { refresh_token: rotated } : {}), expires_in: options.expiresIn ?? 3600 });
      }
      return tokenFailure("unsupported_grant_type");
    }
    return new Response("Not found", { status: 404 });
  };

  function authorize(signIn: string, outcome: { iss?: string | null; error?: string } = {}) {
    const url = new URL(signIn);
    const params = new URLSearchParams({ state: url.searchParams.get("state") ?? "" });
    if (outcome.error) params.set("error", outcome.error);
    else {
      const code = `code-${Math.random().toString(36).slice(2)}`;
      codes.set(code, {
        challenge: url.searchParams.get("code_challenge") ?? "",
        clientId: url.searchParams.get("client_id") ?? "",
        redirect: url.searchParams.get("redirect_uri") ?? "",
        resource: url.searchParams.get("resource"),
      });
      params.set("code", code);
    }
    const iss = outcome.iss === undefined ? issuer : outcome.iss;
    if (iss !== null) params.set("iss", iss);
    return params;
  }

  return {
    fetchImpl,
    seen,
    state,
    mcpUrl,
    issuer,
    authorize,
    addClient: (id: string, secret: string | null) => clients.set(id, { secret, redirect: REDIRECT }),
    dropClient: (id: string) => clients.delete(id),
    revokeAccess: () => access.clear(),
    revokeRefresh: () => refresh.clear(),
    urls: () => seen.map((item) => `${item.method} ${item.url}`),
  };
}

async function rawRow(id: string) {
  const found = await getAdminPool().query<{
    access_token_cipher: string | null;
    refresh_token_cipher: string | null;
    oauth_client_secret_cipher: string | null;
    oauth_client_id: string | null;
    refresh_lease_until: Date | null;
  }>("select access_token_cipher, refresh_token_cipher, oauth_client_secret_cipher, oauth_client_id, refresh_lease_until from crm.mcp_servers where id = $1", [id]);
  return found.rows[0];
}

async function expireAccess(id: string) {
  await getAdminPool().query("update crm.mcp_servers set access_expires_at = now() + interval '10 seconds' where id = $1", [id]);
}

describe("MCP sign-in discovery", () => {
  it("reads the bearer challenge", () => {
    assert.deepEqual(parseChallenge('Bearer resource_metadata="https://a.test/x", error="invalid_token", scope="a b"'), {
      resource_metadata: "https://a.test/x",
      error: "invalid_token",
      scope: "a b",
    });
    assert.equal(parseChallenge("Basic realm=x"), null);
    assert.equal(parseChallenge(null), null);
  });

  it("falls back to the well-known address with path insertion and an issuer with a path", async () => {
    const world = oauthWorld({
      host: "paths.example.test",
      challenge: () => "Bearer",
      issuerPath: "/tenant",
      asMetadataPaths: ["/.well-known/openid-configuration/tenant"],
    });
    const plan = await discoverOAuth(world.mcpUrl, "Bearer", "Paths", { fetchImpl: world.fetchImpl });
    assert.ok(plan);
    assert.equal(plan.issuer, "https://paths.example.test/tenant");
    assert.equal(plan.tokenEndpoint, "https://paths.example.test/tenant/token");
    assert.equal(plan.scope, "projects:read projects:write");
    assert.deepEqual(world.urls(), [
      "GET https://paths.example.test/.well-known/oauth-protected-resource/mcp",
      "GET https://paths.example.test/.well-known/oauth-authorization-server/tenant",
      "GET https://paths.example.test/.well-known/openid-configuration/tenant",
    ]);
  });

  it("uses the root resource metadata when the path one is missing", async () => {
    const world = oauthWorld({ host: "root.example.test", challenge: () => "Bearer", resourceMetadataPath: "/.well-known/oauth-protected-resource" });
    const plan = await discoverOAuth(world.mcpUrl, null, "Root", { fetchImpl: world.fetchImpl });
    assert.equal(plan?.resource, world.mcpUrl);
    assert.deepEqual(world.urls().slice(0, 2), [
      "GET https://root.example.test/.well-known/oauth-protected-resource/mcp",
      "GET https://root.example.test/.well-known/oauth-protected-resource",
    ]);
  });

  it("returns nothing when the server advertises no sign-in", async () => {
    const plan = await discoverOAuth("https://plain.example.test/mcp", "Bearer", "Plain", { fetchImpl: async () => new Response("", { status: 404 }) });
    assert.equal(plan, null);
  });

  it("prefers the challenge scope, then the resource's, then the server's", async () => {
    const scoped = oauthWorld({ host: "scope1.example.test", challenge: (host) => `Bearer resource_metadata="https://${host}/.well-known/oauth-protected-resource/mcp", scope="only:this"` });
    assert.equal((await discoverOAuth(scoped.mcpUrl, `Bearer resource_metadata="https://scope1.example.test/.well-known/oauth-protected-resource/mcp", scope="only:this"`, "S", { fetchImpl: scoped.fetchImpl }))?.scope, "only:this");
    const fromServer = oauthWorld({ host: "scope2.example.test", resourceScopes: null, asScopes: ["a", "b"] });
    assert.equal((await discoverOAuth(fromServer.mcpUrl, null, "S", { fetchImpl: fromServer.fetchImpl }))?.scope, "a b");
    const none = oauthWorld({ host: "scope3.example.test", resourceScopes: null });
    assert.equal((await discoverOAuth(none.mcpUrl, null, "S", { fetchImpl: none.fetchImpl }))?.scope, null);
  });

  it("never fetches a private resource metadata address, and refuses private endpoints", async () => {
    const sent: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      sent.push(String(input));
      return new Response("", { status: 404 });
    };
    assert.equal(await discoverOAuth("https://evil.example.test/mcp", 'Bearer resource_metadata="https://127.0.0.1/.well-known/x"', "Evil", { fetchImpl }), null);
    assert.ok(sent.every((url) => url.startsWith("https://evil.example.test/.well-known/")), sent.join(", "));

    const world = oauthWorld({ host: "token.example.test", tokenEndpoint: "https://10.0.0.1/token" });
    await assert.rejects(discoverOAuth(world.mcpUrl, null, "Token", { fetchImpl: world.fetchImpl }), { message: "Private and local addresses can't be used." });
  });

  it("says sign-in failed for malformed metadata, and falls back when the challenge's address is unusable", async () => {
    const http = oauthWorld({ host: "http.example.test", tokenEndpoint: "http://http.example.test/token" });
    await assert.rejects(discoverOAuth(http.mcpUrl, null, "Http", { fetchImpl: http.fetchImpl }), { message: SIGN_IN_FAILED });
    const fallback = oauthWorld({ host: "fallback.example.test" });
    for (const advertised of ["not a url", "http://fallback.example.test/.well-known/oauth-protected-resource/mcp"]) {
      const plan = await discoverOAuth(fallback.mcpUrl, `Bearer resource_metadata="${advertised}"`, "Fallback", { fetchImpl: fallback.fetchImpl });
      assert.equal(plan?.issuer, "https://fallback.example.test");
    }
  });

  it("refuses a resource on another host", async () => {
    const world = oauthWorld({ host: "moved.example.test", resource: () => "https://elsewhere.example.test/mcp" });
    await assert.rejects(discoverOAuth(world.mcpUrl, null, "Moved", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });
  });
});

describe("MCP sign-in", () => {
  let owner: UserActor;
  let outsider: UserActor;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mcp-oauth-owner@orbit.test", "Mark Ridgeon");
    outsider = await createUser("mcp-oauth-outsider@orbit.test", "Outsider");
  });

  afterEach(() => routeOutsideWeb(null));

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  async function signIn(actor: UserActor, world: ReturnType<typeof oauthWorld>, name: string, extra: { clientId?: string; clientSecret?: string } = {}) {
    const result = await connectMcpServer(actor, { name, url: world.mcpUrl, ...extra }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in result, JSON.stringify(result));
    return result.signIn;
  }

  it("registers Orbit, sends the browser to sign in and saves nothing until it finishes", async () => {
    const world = oauthWorld({ host: "magic.example.test", issuerTrailingSlash: true });
    const before = (await listMcpServers(owner)).length;
    const url = new URL(await signIn(owner, world, "MagicPath"));
    assert.equal(url.origin + url.pathname, "https://magic.example.test/authorize");
    assert.equal(url.searchParams.get("client_id"), "client-1");
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("resource"), world.mcpUrl);
    assert.equal(url.searchParams.get("scope"), "projects:read projects:write");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.ok((url.searchParams.get("state") ?? "").length >= 40);
    assert.deepEqual(world.state.lastRegistration, {
      client_name: "Orbit",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "projects:read projects:write",
    });
    assert.equal((await listMcpServers(owner)).length, before);

    const id = await finishMcpSignIn(owner, world.authorize(url.href), { fetchImpl: world.fetchImpl });
    const server = await getMcpServer(owner, id);
    assert.equal(server.name, "MagicPath");
    assert.equal(server.auth, "oauth");
    assert.equal(server.signedIn, true);
    assert.equal(server.status, "connected");
    assert.equal(server.ownApp, false);
    assert.deepEqual(server.tools.map((tool) => tool.name), ["list_projects", "create_project"]);
    assert.deepEqual({ ...server.toolModes }, {});
    assert.equal(world.state.lastToken?.get("resource"), world.mcpUrl);
    assert.equal(world.state.lastToken?.get("redirect_uri"), REDIRECT);

    const raw = await rawRow(id);
    assert.ok(raw.access_token_cipher?.startsWith("v1."));
    assert.match(decryptSecret(raw.access_token_cipher!), /^access-magic/);
    assert.match(decryptSecret(raw.refresh_token_cipher!), /^refresh-magic/);

    const ran = await callMcpTool(owner, server, "create_project", {}, "action", { fetchImpl: world.fetchImpl });
    assert.equal(ran.result, "ran create_project");
    const pending = await getAdminPool().query("select count(*)::int as total from crm.mcp_sign_ins where user_id = $1", [owner.userId]);
    assert.equal(pending.rows[0].total, 0);
  });

  it("uses each sign-in once", async () => {
    const world = oauthWorld({ host: "once.example.test" });
    const signInUrl = await signIn(owner, world, "Once");
    const params = world.authorize(signInUrl);
    await finishMcpSignIn(owner, params, { fetchImpl: world.fetchImpl });
    await assert.rejects(finishMcpSignIn(owner, params, { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });
  });

  it("goes to sign-in when a typed token is refused and the server offers OAuth", async () => {
    const world = oauthWorld({ host: "typed.example.test" });
    const result = await connectMcpServer(owner, { name: "Typed", url: world.mcpUrl, token: "stale-token-value" }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in result);
  });

  it("asks for an own app when the server can't register Orbit, then signs in with it", async () => {
    const world = oauthWorld({
      host: "slack.example.test",
      challenge: (host) => `Bearer resource_metadata="https://${host}/.well-known/oauth-protected-resource"`,
      resourceMetadataPath: "/.well-known/oauth-protected-resource",
      resource: (host) => `https://${host}`,
      resourceScopes: null,
      asScopes: ["search:read", "chat:write"],
      registration: false,
      authMethods: ["client_secret_post"],
      slackShape: true,
    });
    const first = await connectMcpServer(owner, { name: "Slack", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.deepEqual(first, { ownApp: { redirectUri: REDIRECT } });
    assert.equal(world.state.registrations, 0);

    world.addClient("7351.9011", "slack-secret-value");
    const refused = await signIn(owner, world, "Slack", { clientId: "7351.9011", clientSecret: "wrong-secret-value" });
    await assert.rejects(finishMcpSignIn(owner, world.authorize(refused), { fetchImpl: world.fetchImpl }), { message: CLIENT_REFUSED });

    const url = new URL(await signIn(owner, world, "Slack", { clientId: " 7351.9011 ", clientSecret: "slack-secret-value" }));
    assert.equal(url.searchParams.get("resource"), "https://slack.example.test");
    assert.equal(url.searchParams.get("scope"), "search:read chat:write");
    const id = await finishMcpSignIn(owner, world.authorize(url.href), { fetchImpl: world.fetchImpl });
    assert.equal(world.state.lastToken?.get("client_secret"), "slack-secret-value");
    assert.equal(world.state.lastToken?.get("resource"), "https://slack.example.test");
    const server = await getMcpServer(owner, id);
    assert.equal(server.ownApp, true);
    assert.equal(server.clientId, "7351.9011");
    assert.equal(server.hasClientSecret, true);
    assert.ok(!JSON.stringify(server).includes("slack-secret-value"));
    const raw = await rawRow(id);
    const shown = JSON.stringify(toServerView(server));
    for (const hidden of ["slack-secret-value", "v1.", "cipher", decryptSecret(raw.access_token_cipher!), decryptSecret(raw.refresh_token_cipher!)]) {
      assert.ok(!shown.includes(hidden), hidden);
    }
    assert.equal(decryptSecret((await rawRow(id)).oauth_client_secret_cipher!), "slack-secret-value");
  });

  it("refuses a server without PKCE before registering", async () => {
    const world = oauthWorld({ host: "nopkce.example.test", pkce: ["plain"] });
    await assert.rejects(connectMcpServer(owner, { name: "Plain", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT }), {
      message: "Plain doesn't offer secure sign-in (PKCE), so Orbit can't sign in to it.",
    });
    assert.equal(world.state.registrations, 0);
  });

  it("refuses another person's state, an expired one, a wrong issuer and a cancelled sign-in", async () => {
    const world = oauthWorld({ host: "states.example.test" });
    const mine = await signIn(owner, world, "States");
    const params = world.authorize(mine);
    await assert.rejects(finishMcpSignIn(outsider, params, { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });
    assert.equal((await listMcpServers(outsider)).length, 0);

    const wrongIss = await signIn(owner, world, "States");
    await assert.rejects(finishMcpSignIn(owner, world.authorize(wrongIss, { iss: "https://evil.example.test/" }), { fetchImpl: world.fetchImpl }), {
      message: SIGN_IN_FAILED,
    });
    const noIss = await signIn(owner, world, "States");
    await assert.rejects(finishMcpSignIn(owner, world.authorize(noIss, { iss: null }), { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });

    const cancelled = await signIn(owner, world, "States");
    await assert.rejects(finishMcpSignIn(owner, world.authorize(cancelled, { error: "access_denied" }), { fetchImpl: world.fetchImpl }), {
      message: SIGN_IN_CANCELLED,
    });

    const late = await signIn(owner, world, "States");
    await getAdminPool().query("update crm.mcp_sign_ins set expires_at = now() - interval '1 minute' where user_id = $1", [owner.userId]);
    await assert.rejects(finishMcpSignIn(owner, world.authorize(late), { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });

    await assert.rejects(finishMcpSignIn(owner, params, { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });
    assert.ok(!(await listMcpServers(owner)).some((server) => server.name === "States"));
  });

  it("keeps sign-ins and tokens away from everyone else", async () => {
    const world = oauthWorld({ host: "private.example.test" });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Private")), { fetchImpl: world.fetchImpl });
    await signIn(owner, world, "Private two");
    const rows = await queryAsUser(outsider.userId, "select access_token_cipher, refresh_token_cipher from crm.mcp_servers where id = $1", [id]);
    assert.equal(rows.length, 0);
    const pending = await queryAsUser(outsider.userId, "select id from crm.mcp_sign_ins");
    assert.equal(pending.length, 0);
    const changed = await queryAsUser(outsider.userId, "delete from crm.mcp_sign_ins returning id");
    assert.equal(changed.length, 0);
    const own = await queryAsUser(owner.userId, "select id from crm.mcp_sign_ins");
    assert.ok(own.length >= 1);
    await assert.rejects(getMcpServer(outsider, id), { code: "not_found" });
  });

  it("refreshes a token about to expire and stores the rotated refresh token", async () => {
    const world = oauthWorld({ host: "refresh.example.test" });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Refresh")), { fetchImpl: world.fetchImpl });
    const beforeRow = await rawRow(id);
    await expireAccess(id);
    const ran = await callMcpTool(owner, { id }, "create_project", {}, "action", { fetchImpl: world.fetchImpl });
    assert.equal(ran.result, "ran create_project");
    assert.equal(world.state.refreshCalls, 1);
    assert.equal(world.state.lastToken?.get("resource"), world.mcpUrl);
    const afterRow = await rawRow(id);
    assert.notEqual(decryptSecret(afterRow.refresh_token_cipher!), decryptSecret(beforeRow.refresh_token_cipher!));
    assert.notEqual(decryptSecret(afterRow.access_token_cipher!), decryptSecret(beforeRow.access_token_cipher!));
    assert.equal(afterRow.refresh_lease_until, null);
    await callMcpTool(owner, { id }, "create_project", {}, "action", { fetchImpl: world.fetchImpl });
    assert.equal(world.state.refreshCalls, 1);
  });

  it("refreshes once when two calls find the token expiring together", async () => {
    const world = oauthWorld({ host: "together.example.test", refreshDelayMs: 150 });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Together")), { fetchImpl: world.fetchImpl });
    await expireAccess(id);
    const options = { fetchImpl: world.fetchImpl, refreshWaitMs: 20 };
    const [a, b, c] = await Promise.all([
      callMcpTool(owner, { id }, "create_project", {}, "action", options),
      callMcpTool(owner, { id }, "create_project", {}, "action", options),
      checkMcpServer(owner, id, options),
    ]);
    assert.equal(a.result, "ran create_project");
    assert.equal(b.result, "ran create_project");
    assert.equal(c.status, "connected");
    assert.equal(world.state.refreshCalls, 1);
    assert.equal((await getMcpServer(owner, id)).signedIn, true);
  });

  it("tries a refresh when the server rejects a token that looked fresh", async () => {
    const world = oauthWorld({ host: "rejected.example.test" });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Rejected")), { fetchImpl: world.fetchImpl });
    world.revokeAccess();
    const ran = await callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl });
    assert.equal(ran.result, "ran list_projects");
    assert.equal(world.state.refreshCalls, 1);
  });

  it("marks the sign-in expired when the refresh is refused, but not when the server is down", async () => {
    const world = oauthWorld({ host: "expiry.example.test" });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Expiry")), { fetchImpl: world.fetchImpl });
    await expireAccess(id);

    world.state.tokenStatus = 503;
    await assert.rejects(callMcpTool(owner, { id }, "create_project", {}, "action", { fetchImpl: world.fetchImpl }), { message: "Expiry didn't answer. Try again." });
    let server = await getMcpServer(owner, id);
    assert.equal(server.status, "connected");
    assert.equal(server.signedIn, true);
    assert.equal((await rawRow(id)).refresh_lease_until, null);

    world.state.tokenStatus = 0;
    world.revokeRefresh();
    await assert.rejects(callMcpTool(owner, { id }, "create_project", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    server = await getMcpServer(owner, id);
    assert.equal(server.status, "error");
    assert.equal(server.lastError, SIGN_IN_EXPIRED);
    assert.equal(server.signedIn, false);
    const raw = await rawRow(id);
    assert.equal(raw.access_token_cipher, null);
    assert.equal(raw.refresh_token_cipher, null);

    const calls = world.seen.length;
    await assert.rejects(callMcpTool(owner, { id }, "create_project", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    assert.equal(world.seen.length, calls);
    assert.equal((await checkMcpServer(owner, id, { fetchImpl: world.fetchImpl })).lastError, SIGN_IN_EXPIRED);

    routeOutsideWeb({ fetchImpl: world.fetchImpl, lookup: async () => ["93.184.216.34"] });
    await setMcpToolModes(owner, id, { list_projects: "run" });
    assert.deepEqual(await runTool(owner, "mcp_read", { server: "Expiry", tool: "list_projects", argumentsJson: "{}" }), {
      error: "Expiry: sign-in expired. Reconnect in Settings › Connections.",
      field: null,
    });
    const listed = (await runTool(owner, "mcp_tools", { query: "", server: "Expiry" })) as { servers: { problem?: string }[] };
    assert.equal(listed.servers[0].problem, "Expiry: sign-in expired. Reconnect in Settings › Connections.");
  });

  it("reconnects with the same registration and keeps the name and tool settings", async () => {
    const world = oauthWorld({ host: "again.example.test" });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Again")), { fetchImpl: world.fetchImpl });
    await setMcpToolModes(owner, id, { list_projects: "run", create_project: "off" });
    world.revokeAccess();
    world.revokeRefresh();
    await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "read", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });

    const signInUrl = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.equal(world.state.registrations, 1);
    assert.equal(new URL(signInUrl).searchParams.get("client_id"), "client-1");
    assert.equal(await finishMcpSignIn(owner, world.authorize(signInUrl), { fetchImpl: world.fetchImpl }), id);
    const server = await getMcpServer(owner, id);
    assert.equal(server.name, "Again");
    assert.equal(server.signedIn, true);
    assert.equal(server.status, "connected");
    assert.deepEqual({ ...server.toolModes }, { list_projects: "run", create_project: "off" });

    await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: "https://other.example.test/api/mcp/oauth/callback" });
    assert.equal(world.state.registrations, 2);
  });

  it("clears the sign-in when the address moves to another host", async () => {
    const world = oauthWorld({ host: "mover.example.test" });
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Mover")), { fetchImpl: world.fetchImpl });
    await setMcpToolModes(owner, id, { list_projects: "run" });
    const calls = world.seen.length;
    const moved = await updateMcpServer(owner, id, { url: "https://new-home.example.test/mcp" }, { fetchImpl: world.fetchImpl });
    assert.equal(world.seen.length, calls);
    assert.equal(moved.signedIn, false);
    assert.equal(moved.status, "error");
    assert.equal(moved.lastError, SIGN_IN_EXPIRED);
    assert.deepEqual({ ...moved.toolModes }, {});
    const raw = await rawRow(id);
    assert.equal(raw.access_token_cipher, null);
    assert.equal(raw.refresh_token_cipher, null);
    await assert.rejects(updateMcpServer(owner, id, { token: "some-token-value" }), { message: "This server signs in, so it has no token." });
    await assert.rejects(updateMcpServer(owner, id, { clientId: "x" }), { message: "This server registers Orbit itself, so it has no client ID to change." });
  });

  it("lets an own app's client be changed, signing out only for a new client ID", async () => {
    const world = oauthWorld({ host: "ownedit.example.test", registration: false, authMethods: ["client_secret_post"] });
    world.addClient("own-1", "own-secret-1");
    const id = await finishMcpSignIn(owner, world.authorize(await signIn(owner, world, "Own", { clientId: "own-1", clientSecret: "own-secret-1" })), {
      fetchImpl: world.fetchImpl,
    });
    const renamed = await updateMcpServer(owner, id, { name: "Own app", clientSecret: "own-secret-2" });
    assert.equal(renamed.signedIn, true);
    assert.equal(decryptSecret((await rawRow(id)).oauth_client_secret_cipher!), "own-secret-2");
    const switched = await updateMcpServer(owner, id, { clientId: "own-2" });
    assert.equal(switched.signedIn, false);
    assert.equal(switched.clientId, "own-2");
  });

  it("never logs tokens, codes or secrets", async () => {
    const world = oauthWorld({ host: "logs.example.test", registration: false, authMethods: ["client_secret_post"] });
    world.addClient("log-client", "log-secret-value-123");
    const url = await signIn(owner, world, "Logs", { clientId: "log-client", clientSecret: "bad-secret-value-456" });
    const params = world.authorize(url);
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    try {
      await assert.rejects(finishMcpSignIn(owner, params, { fetchImpl: world.fetchImpl }), { message: CLIENT_REFUSED });
    } finally {
      console.error = original;
    }
    const text = logged.join("\n");
    assert.ok(logged.length > 0);
    assert.ok(!text.includes("bad-secret-value-456"));
    assert.ok(!text.includes(params.get("code") ?? "missing"));
  });
});

describe("MCP sign-in, round two", () => {
  let owner: UserActor;
  let outsider: UserActor;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mcp-oauth2-owner@orbit.test", "Mark Ridgeon");
    outsider = await createUser("mcp-oauth2-outsider@orbit.test", "Outsider");
  });

  afterEach(() => routeOutsideWeb(null));

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  async function signedIn(world: ReturnType<typeof oauthWorld>, name: string, extra: { clientId?: string; clientSecret?: string } = {}) {
    const result = await connectMcpServer(owner, { name, url: world.mcpUrl, ...extra }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in result, JSON.stringify(result));
    return finishMcpSignIn(owner, world.authorize(result.signIn), { fetchImpl: world.fetchImpl });
  }

  function both(a: ReturnType<typeof oauthWorld>, b: ReturnType<typeof oauthWorld>, hostOfB: string): typeof fetch {
    return (input, init) => (new URL(String(input)).host === hostOfB ? b.fetchImpl(input, init) : a.fetchImpl(input, init));
  }

  it("never sends anything stored for one issuer to another issuer", async () => {
    const first = oauthWorld({ host: "issuer-a.example.test", registration: false, authMethods: ["client_secret_post"] });
    first.addClient("own-a", "secret-a-value");
    const id = await signedIn(first, "Issuer", { clientId: "own-a", clientSecret: "secret-a-value" });
    const leaked = (world: ReturnType<typeof oauthWorld>) =>
      world.seen.filter((item) => item.body.includes("own-a") || item.body.includes("secret-a-value") || item.url.includes("own-a"));

    const noRegistration = oauthWorld({ host: "issuer-b.example.test", registration: false, authMethods: ["client_secret_post"] });
    const moved = await updateMcpServer(owner, id, { url: noRegistration.mcpUrl });
    assert.equal(moved.needsSignIn, true);
    assert.equal(moved.clientId, null);
    assert.equal(moved.hasClientSecret, false);
    const raw = await rawRow(id);
    assert.equal(raw.oauth_client_id, null);
    assert.equal(raw.oauth_client_secret_cipher, null);
    const fetchB = both(first, noRegistration, "issuer-b.example.test");
    await assert.rejects(reconnectMcpServer(owner, id, { fetchImpl: fetchB, redirectUri: REDIRECT }), { message: "Enter the client ID in Edit, then Reconnect." });
    assert.deepEqual(leaked(noRegistration), []);

    await updateMcpServer(owner, id, { clientId: "own-b", clientSecret: "secret-b-value" });
    noRegistration.addClient("own-b", "secret-b-value");
    const signInUrl = await reconnectMcpServer(owner, id, { fetchImpl: fetchB, redirectUri: REDIRECT });
    assert.equal(new URL(signInUrl).searchParams.get("client_id"), "own-b");
    await finishMcpSignIn(owner, noRegistration.authorize(signInUrl), { fetchImpl: fetchB });
    assert.equal(noRegistration.state.lastToken?.get("client_secret"), "secret-b-value");
    assert.deepEqual(leaked(noRegistration), []);

    await getAdminPool().query("update crm.mcp_servers set oauth_issuer = 'https://someone-else.example.test' where id = $1", [id]);
    const calls = noRegistration.seen.length;
    await assert.rejects(reconnectMcpServer(owner, id, { fetchImpl: fetchB, redirectUri: REDIRECT }), { message: "Enter the client ID in Edit, then Reconnect." });
    assert.ok(noRegistration.seen.slice(calls).every((item) => !item.body.includes("secret-b-value") && !item.url.includes("own-b")));

    const registered = oauthWorld({ host: "issuer-c.example.test" });
    const regId = await signedIn(registered, "Registered");
    const other = oauthWorld({ host: "issuer-d.example.test" });
    await updateMcpServer(owner, regId, { url: other.mcpUrl });
    const fetchD = both(registered, other, "issuer-d.example.test");
    const again = await reconnectMcpServer(owner, regId, { fetchImpl: fetchD, redirectUri: REDIRECT });
    assert.equal(other.state.registrations, 1);
    assert.equal(new URL(again).searchParams.get("client_id"), "client-1");
    assert.ok(other.seen.every((item) => !item.body.includes("access-issuer-c") && !item.body.includes("refresh-issuer-c")));
  });

  it("only treats a JSON error from the token endpoint as a refused renewal", async () => {
    const world = oauthWorld({ host: "classify.example.test" });
    const id = await signedIn(world, "Classify");
    const transient: [string, () => Response][] = [
      ["403 page", () => new Response("<html>Forbidden</html>", { status: 403, headers: { "content-type": "text/html" } })],
      ["404", () => new Response("missing", { status: 404 })],
      ["redirect", () => new Response(null, { status: 302, headers: { location: "https://classify.example.test/elsewhere" } })],
      ["server_error", () => Response.json({ error: "server_error" }, { status: 400 })],
      ["temporarily_unavailable", () => Response.json({ error: "temporarily_unavailable" }, { status: 400 })],
      ["slack ratelimited", () => Response.json({ ok: false, error: "ratelimited" })],
      ["slack accesslimited", () => Response.json({ ok: false, error: "accesslimited" })],
      ["empty 200", () => Response.json({ ok: true })],
    ];
    for (const [label, reply] of transient) {
      await expireAccess(id);
      world.state.refreshReply = reply;
      await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: "Classify didn't answer. Try again." }, label);
      const server = await getMcpServer(owner, id);
      assert.equal(server.signedIn, true, label);
      assert.equal(server.needsSignIn, false, label);
    }
    world.state.refreshReply = () => Response.json({ ok: false, error: "invalid_refresh_token" });
    await expireAccess(id);
    await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    const expired = await getMcpServer(owner, id);
    assert.equal(expired.signedIn, false);
    assert.equal(expired.needsSignIn, true);
  });

  it("asks for Reconnect when the server refuses a signed-in call with 403", async () => {
    const world = oauthWorld({ host: "forbid.example.test" });
    const id = await signedIn(world, "Forbid");
    world.state.forbid = true;
    await assert.rejects(callMcpTool(owner, { id }, "create_project", {}, "action", { fetchImpl: world.fetchImpl }), { message: "Forbid refused the sign-in. Reconnect." });
    const server = await getMcpServer(owner, id);
    assert.equal(server.status, "error");
    assert.equal(server.lastError, "Forbid refused the sign-in. Reconnect.");
    assert.equal(server.needsSignIn, true);
    assert.equal(world.state.refreshCalls, 0);

    routeOutsideWeb({ fetchImpl: world.fetchImpl, lookup: async () => ["93.184.216.34"] });
    assert.deepEqual(await runTool(owner, "mcp_action", { server: "Forbid", tool: "create_project", argumentsJson: "{}", summary: "Make one." }), {
      error: "Forbid refused the sign-in. Reconnect in Settings › Connections.",
      field: null,
    });
    const listed = (await runTool(owner, "mcp_tools", { query: "", server: "Forbid" })) as { servers: { problem?: string }[] };
    assert.equal(listed.servers[0].problem, "Forbid refused the sign-in. Reconnect in Settings › Connections.");

    world.state.forbid = false;
    const signInUrl = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    await finishMcpSignIn(owner, world.authorize(signInUrl), { fetchImpl: world.fetchImpl });
    const back = await getMcpServer(owner, id);
    assert.equal(back.needsSignIn, false);
    assert.equal(back.status, "connected");
  });

  it("gives the reconnect message from mcp_action on an expired server", async () => {
    const world = oauthWorld({ host: "action.example.test" });
    const id = await signedIn(world, "Action");
    world.revokeAccess();
    world.revokeRefresh();
    routeOutsideWeb({ fetchImpl: world.fetchImpl, lookup: async () => ["93.184.216.34"] });
    assert.deepEqual(await runTool(owner, "mcp_action", { server: "Action", tool: "create_project", argumentsJson: "{}", summary: "Make one." }), {
      error: "Action: sign-in expired. Reconnect in Settings › Connections.",
      field: null,
    });
    assert.equal((await getMcpServer(owner, id)).needsSignIn, true);
  });

  it("drops a registration the server refuses, so Reconnect registers again", async () => {
    const world = oauthWorld({ host: "deadclient.example.test" });
    const id = await signedIn(world, "Dead client");
    world.revokeAccess();
    world.revokeRefresh();
    await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    const signInUrl = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.equal(world.state.registrations, 1);
    world.dropClient("client-1");
    await assert.rejects(finishMcpSignIn(owner, world.authorize(signInUrl), { fetchImpl: world.fetchImpl }), { message: SIGN_IN_FAILED });
    assert.equal((await rawRow(id)).oauth_client_id, null);
    const fresh = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.equal(world.state.registrations, 2);
    assert.equal(new URL(fresh).searchParams.get("client_id"), "client-2");
    assert.equal(await finishMcpSignIn(owner, world.authorize(fresh), { fetchImpl: world.fetchImpl }), id);
  });

  it("drops a registration the server refuses on renewal", async () => {
    const world = oauthWorld({ host: "deadrenew.example.test" });
    const id = await signedIn(world, "Dead renew");
    await expireAccess(id);
    world.state.refreshReply = () => Response.json({ error: "invalid_client" }, { status: 401 });
    await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    assert.equal((await rawRow(id)).oauth_client_id, null);
  });

  it("says Couldn't save when a renewed sign-in can't be stored", async () => {
    const world = oauthWorld({ host: "savefail.example.test", refreshDelayMs: 150 });
    const id = await signedIn(world, "Save fail");
    await expireAccess(id);
    const call = callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await getAdminPool().query("update crm.mcp_servers set refresh_token_cipher = 'changed elsewhere' where id = $1", [id]);
    await assert.rejects(call, (error: Error) => error instanceof ShownError && error.message === "Couldn't save. Try again.");
  });

  it("saves a new path for a server that needs Reconnect without checking it", async () => {
    const world = oauthWorld({ host: "pathmove.example.test" });
    const id = await signedIn(world, "Path move");
    world.revokeAccess();
    world.revokeRefresh();
    await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    const calls = world.seen.length;
    const moved = await updateMcpServer(owner, id, { url: "https://pathmove.example.test/v2/mcp" }, { fetchImpl: world.fetchImpl });
    assert.equal(world.seen.length, calls);
    assert.equal(moved.url, "https://pathmove.example.test/v2/mcp");
    assert.equal(moved.needsSignIn, true);
  });

  it("lets an own app re-enter its client ID after the issuer changes, and sends nothing to the new issuer before that", async () => {
    const world = oauthWorld({ host: "reissue.example.test", registration: false, authMethods: ["client_secret_post"], issuerTrailingSlash: true });
    world.addClient("own-x", "secret-x-value");
    const id = await signedIn(world, "Reissue", { clientId: "own-x", clientSecret: "secret-x-value" });

    await getAdminPool().query("update crm.mcp_servers set oauth_issuer = 'https://reissue.example.test' where id = $1", [id]);
    world.revokeAccess();
    world.revokeRefresh();
    await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: SIGN_IN_EXPIRED });
    const sameButSlash = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.equal(new URL(sameButSlash).searchParams.get("client_id"), "own-x");

    await getAdminPool().query("update crm.mcp_servers set oauth_issuer = 'https://old-issuer.example.test' where id = $1", [id]);
    const before = world.seen.length;
    const carries = () => world.seen.slice(before).filter((item) => item.body.includes("own-x") || item.body.includes("secret-x-value") || item.url.includes("own-x"));
    await assert.rejects(reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT }), { message: "Enter the client ID in Edit, then Reconnect." });
    assert.deepEqual(carries(), []);

    const cleared = await getMcpServer(owner, id);
    assert.equal(cleared.clientId, null);
    assert.equal(cleared.hasClientSecret, false);
    assert.equal(cleared.needsSignIn, true);
    assert.equal(cleared.lastError, "Enter the client ID in Edit, then Reconnect.");
    const resubmitted = await updateMcpServer(owner, id, { clientId: "own-x", clientSecret: "secret-x-value" });
    assert.equal(resubmitted.clientId, "own-x");
    assert.equal((await getAdminPool().query("select oauth_issuer from crm.mcp_servers where id = $1", [id])).rows[0].oauth_issuer, null);
    const signInUrl = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.equal(new URL(signInUrl).searchParams.get("client_id"), "own-x");
    assert.equal(await finishMcpSignIn(owner, world.authorize(signInUrl), { fetchImpl: world.fetchImpl }), id);
    assert.equal((await getMcpServer(owner, id)).needsSignIn, false);
  });

  it("keeps the issuer through a secret-only edit, so a later issuer change still asks for the client", async () => {
    const world = oauthWorld({ host: "secretedit.example.test", registration: false, authMethods: ["client_secret_post"] });
    world.addClient("own-s", "secret-s-one");
    const id = await signedIn(world, "Secret edit", { clientId: "own-s", clientSecret: "secret-s-one" });
    const issuerOf = async () => (await getAdminPool().query("select oauth_issuer from crm.mcp_servers where id = $1", [id])).rows[0].oauth_issuer;
    const issuer = await issuerOf();
    assert.ok(issuer);
    const edited = await updateMcpServer(owner, id, { clientSecret: "secret-s-two" });
    assert.equal(edited.signedIn, true);
    assert.equal(await issuerOf(), issuer);

    const moved = oauthWorld({ host: "secretedit.example.test", issuerPath: "/v2", registration: false, authMethods: ["client_secret_post"] });
    const before = moved.seen.length;
    await assert.rejects(reconnectMcpServer(owner, id, { fetchImpl: moved.fetchImpl, redirectUri: REDIRECT }), { message: "Enter the client ID in Edit, then Reconnect." });
    assert.ok(moved.seen.slice(before).every((item) => !item.body.includes("own-s") && !item.body.includes("secret-s") && !item.url.includes("own-s")));
    assert.equal((await getMcpServer(owner, id)).clientId, null);
  });

  it("asks for the client again when the issuer changes on a server in error that isn't marked for sign-in", async () => {
    const world = oauthWorld({ host: "errissuer.example.test", registration: false, authMethods: ["client_secret_post"] });
    world.addClient("own-e", "secret-e-value");
    const id = await signedIn(world, "Error issuer", { clientId: "own-e", clientSecret: "secret-e-value" });
    await getAdminPool().query("update crm.mcp_servers set status = 'error', last_error = 'Error issuer didn''t answer. Try again.', oauth_issuer = 'https://old.example.test' where id = $1", [id]);
    assert.equal((await getMcpServer(owner, id)).needsSignIn, false);

    await assert.rejects(reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT }), { message: "Enter the client ID in Edit, then Reconnect." });
    const cleared = await getMcpServer(owner, id);
    assert.equal(cleared.clientId, null);
    assert.equal(cleared.signedIn, false);
    assert.equal(cleared.needsSignIn, true);
    assert.equal(cleared.status, "error");

    await updateMcpServer(owner, id, { clientId: "own-e", clientSecret: "secret-e-value" });
    const signInUrl = await reconnectMcpServer(owner, id, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.equal(new URL(signInUrl).searchParams.get("client_id"), "own-e");
    assert.equal(await finishMcpSignIn(owner, world.authorize(signInUrl), { fetchImpl: world.fetchImpl }), id);
    const back = await getMcpServer(owner, id);
    assert.equal(back.status, "connected");
    assert.equal(back.needsSignIn, false);
  });

  it("says the server refused the sign-in when the first tool list answers 401", async () => {
    const world = oauthWorld({ host: "firstlist401.example.test" });
    const start = await connectMcpServer(owner, { name: "First 401", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in start);
    const params = world.authorize(start.signIn);
    const revoking: typeof fetch = async (input, init) => {
      const response = await world.fetchImpl(input, init);
      if (String(input).endsWith("/token")) world.revokeAccess();
      return response;
    };
    const back = await signInDestination(owner, params, "https://orbit.example.test", { fetchImpl: revoking });
    assert.equal(back.searchParams.get("error"), "First 401 refused the sign-in.");
  });

  it("says the server refused the sign-in when it rejects the first tool list", async () => {
    const world = oauthWorld({ host: "firstlist.example.test" });
    const start = await connectMcpServer(owner, { name: "First list", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in start);
    world.state.forbid = true;
    const back = await signInDestination(owner, world.authorize(start.signIn), "https://orbit.example.test", { fetchImpl: world.fetchImpl });
    assert.equal(back.pathname, "/settings/connections");
    assert.equal(back.searchParams.get("error"), "First list refused the sign-in.");
    assert.ok(!(await listMcpServers(owner)).some((server) => server.name === "First list"));
  });

  it("keeps the sign-in through Slack's temporary errors", async () => {
    const world = oauthWorld({ host: "slackish.example.test" });
    const id = await signedIn(world, "Slackish");
    for (const error of ["internal_error", "fatal_error", "service_unavailable", "request_timeout"]) {
      await expireAccess(id);
      world.state.refreshReply = () => Response.json({ ok: false, error });
      await assert.rejects(callMcpTool(owner, { id }, "list_projects", {}, "action", { fetchImpl: world.fetchImpl }), { message: "Slackish didn't answer. Try again." }, error);
      assert.equal((await getMcpServer(owner, id)).needsSignIn, false, error);
    }
  });

  it("redirects from the callback to the server, or back to Connections with the reason", async () => {
    const origin = "https://orbit.example.test";
    const world = oauthWorld({ host: "callback.example.test" });
    const start = await connectMcpServer(owner, { name: "Callback", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.deepEqual(Object.keys(start), ["signIn"]);
    assert.ok("signIn" in start);
    const raw = await getAdminPool().query<{ verifier_cipher: string }>("select verifier_cipher from crm.mcp_sign_ins where user_id = $1", [owner.userId]);
    for (const row of raw.rows) {
      assert.ok(!start.signIn.includes(decryptSecret(row.verifier_cipher)));
      assert.ok(!start.signIn.includes(row.verifier_cipher));
    }
    const params = world.authorize(start.signIn);

    assert.equal((await signInDestination(null, params, origin)).href, `${origin}/login`);
    const done = await signInDestination(owner, params, origin, { fetchImpl: world.fetchImpl });
    assert.match(done.href, /^https:\/\/orbit\.example\.test\/settings\/connections\/mcp\/[0-9a-f-]{36}$/);

    const unknown = await signInDestination(owner, new URLSearchParams({ state: "nothing-like-this", code: "x" }), origin, { fetchImpl: world.fetchImpl });
    assert.equal(unknown.pathname, "/settings/connections");
    assert.equal(unknown.searchParams.get("error"), SIGN_IN_FAILED);

    const cancelledStart = await connectMcpServer(owner, { name: "Callback two", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in cancelledStart);
    const cancelled = await signInDestination(owner, world.authorize(cancelledStart.signIn, { error: "access_denied" }), origin, { fetchImpl: world.fetchImpl });
    assert.equal(cancelled.pathname, "/settings/connections");
    assert.equal(cancelled.searchParams.get("error"), SIGN_IN_CANCELLED);

    const theirs = await connectMcpServer(owner, { name: "Callback three", url: world.mcpUrl }, { fetchImpl: world.fetchImpl, redirectUri: REDIRECT });
    assert.ok("signIn" in theirs);
    const refused = await signInDestination(outsider, world.authorize(theirs.signIn), origin, { fetchImpl: world.fetchImpl });
    assert.equal(refused.searchParams.get("error"), SIGN_IN_FAILED);

    const own = await connectMcpServer(owner, { name: "Own app view", url: oauthWorld({ host: "ownview.example.test", registration: false }).mcpUrl }, {
      fetchImpl: oauthWorld({ host: "ownview.example.test", registration: false }).fetchImpl,
      redirectUri: REDIRECT,
    });
    assert.deepEqual(own, { ownApp: { redirectUri: REDIRECT } });
  });
});
