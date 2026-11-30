import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { connect, RpcError, startAppServer, type AppServer, type NotificationHandler, type ServerRequestHandler } from "@/companion/src/app-server";
import { ALLOW, ALLOW_SESSION, CANCEL, WRONG_THREAD, codexEnv, readCodexAccount, runCodexSession, threadConfig } from "@/companion/src/codex";
import { startOrbitMcp } from "@/companion/src/orbit-mcp";
import type { CompanionCall, CompanionInput, CompanionJob, CompanionPermission, CompanionPost, CompanionSteer } from "@/companion/src/protocol";
import type { SessionApi } from "@/companion/src/turn";
import { applyCompanionPosts, companionInput, readCompanionPermission, requestCompanionPermission, waitCompanionPermission } from "@/lib/assistant/agent";
import { agentToolLabel, agentToolLines } from "@/lib/assistant/agent-labels";
import { KEEPS_CLAUDE, answerCard, companionSteers, connectedSources, getConversation, sendMessage, stopConversation, type AssistantEvent } from "@/lib/assistant/chat";
import { NEEDS_APPROVAL, finishCompanionJob, nextCompanionJob, runCompanionTool } from "@/lib/companion/jobs";
import { listCompanions, saveAgentAccounts, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import { createCompany } from "@/lib/crm/companies";
import { listTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { pairMac } from "./agent-helpers";

type Params = Record<string, unknown>;
type Request = { method: string; params: Params };
type TurnInfo = { id: string; params: Params };
type Scenario = (codex: FakeCodex, turn: TurnInfo) => Promise<void>;

type FakeCodex = {
  server: AppServer;
  requests: Request[];
  thread: string | null;
  active: string | null;
  closed: boolean;
  notify: (method: string, params: Params) => void;
  ask: (method: string, params: Params) => Promise<unknown>;
  item: (phase: "started" | "completed", item: Params) => void;
  finish: (turnId: string, status?: string, error?: string) => void;
  callOrbit: (callId: string, name: string, args: Params, threadId?: string) => Promise<{ text: string; isError: boolean }>;
  done: Promise<void>;
};

async function until(check: () => Promise<boolean> | boolean, what: string, tries = 200) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${what}`);
}

function fakeCodex(options: { resume?: (params: Params) => Params | null; turns?: Scenario[]; compact?: Scenario } = {}): FakeCodex {
  const notified: NotificationHandler[] = [];
  let requested: ServerRequestHandler | null = null;
  let threads = 0;
  let turns = 0;
  let asked = 0;
  let exit: (reason: string) => void = () => undefined;
  const exited = new Promise<string>((resolve) => {
    exit = resolve;
  });
  const running: Promise<void>[] = [];
  const scenarios = [...(options.turns ?? [])];
  const codex: FakeCodex = {
    requests: [],
    thread: null,
    active: null,
    closed: false,
    notify: (method, params) => {
      for (const handler of notified) handler(method, params);
    },
    ask: (method, params) => requested!(`req-${++asked}`, method, params),
    item: (phase, item) => codex.notify(`item/${phase}`, { threadId: codex.thread, turnId: codex.active, item }),
    finish: (turnId, status = "completed", error) => {
      if (codex.active === turnId) codex.active = null;
      codex.notify("turn/completed", { threadId: codex.thread, turn: { id: turnId, status, error: error ? { message: error } : null } });
    },
    callOrbit: async (callId, name, args, threadId) => {
      const start = codex.requests.find((request) => request.method === "thread/start" || request.method === "thread/resume")!;
      const config = start.params.config as Params;
      const response = await fetch(String(config["mcp_servers.orbit.url"]), {
        method: "POST",
        headers: { "content-type": "application/json", ...(config["mcp_servers.orbit.http_headers"] as Record<string, string>) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { callId, threadId: threadId ?? codex.thread } } }),
      });
      const body = (await response.json()) as { result: { content: { text: string }[]; isError: boolean } };
      return { text: body.result.content[0].text, isError: body.result.isError };
    },
    done: Promise.resolve(),
    server: {
      request: async <T,>(method: string, params: unknown): Promise<T> => {
        const given = (params ?? {}) as Params;
        codex.requests.push({ method, params: given });
        if (method === "thread/resume") {
          const resumed = options.resume?.(given) ?? null;
          if (!resumed) throw new RpcError(`no rollout found for thread id ${String(given.threadId)}`, -32600);
          codex.thread = String(given.threadId);
          return resumed as T;
        }
        if (method === "thread/start") {
          codex.thread = `thread-${++threads}`;
          return { thread: { id: codex.thread }, model: given.model } as T;
        }
        if (method === "turn/start") {
          const id = `turn-${++turns}`;
          codex.active = id;
          const scenario = scenarios.shift() ?? (async (fake, turn) => fake.finish(turn.id));
          setTimeout(() => {
            codex.notify("turn/started", { threadId: codex.thread, turn: { id, status: "inProgress" } });
            running.push(scenario(codex, { id, params: given }));
          }, 5);
          return { turn: { id, status: "inProgress" } } as T;
        }
        if (method === "turn/steer") {
          if (codex.active !== given.expectedTurnId) throw new RpcError("no active turn to steer", -32600);
          return { turnId: given.expectedTurnId } as T;
        }
        if (method === "turn/interrupt") {
          setTimeout(() => codex.finish(String(given.turnId), "interrupted"), 5);
          return {} as T;
        }
        if (method === "thread/compact/start") {
          const id = `turn-${++turns}`;
          codex.active = id;
          setTimeout(() => {
            codex.notify("turn/started", { threadId: codex.thread, turn: { id, status: "inProgress" } });
            running.push((options.compact ?? (async (fake, turn) => fake.finish(turn.id)))(codex, { id, params: given }));
          }, 5);
          return {} as T;
        }
        return {} as T;
      },
      onNotification: (handler) => {
        notified.push(handler);
      },
      onRequest: (handler) => {
        requested = handler;
      },
      exited,
      close: () => {
        codex.closed = true;
        exit("Codex stopped.");
      },
    },
  };
  Object.defineProperty(codex, "done", { get: () => Promise.all(running).then(() => undefined) });
  return codex;
}

const TOOLS = [
  { name: "search_records", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, write: false },
  { name: "create_task", description: "Create", parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] }, write: true },
];

const job = (overrides: Partial<CompanionJob> = {}): CompanionJob => ({
  id: "job-1",
  conversationId: "00000000-0000-4000-8000-000000000001",
  sessionId: null,
  request: { provider: "codex", model: "gpt-6.1-sol", effort: "high", webSearch: false, system: "Be Orbit.", granted: [], tools: TOOLS },
  ...overrides,
});

type FakeApi = SessionApi & { posts: CompanionPost[]; permissions: CompanionPermission[]; opened: boolean[]; tools: CompanionCall[]; decide: Map<string, CompanionPermission["granted"] | "deny" | Record<string, string>>; steerQueue: CompanionSteer[] };

function fakeApi(input: CompanionInput = { messages: [{ id: "m-1", text: "Call Acme", images: [], composed: false }], through: 7, fresh: true }): FakeApi {
  const api: FakeApi = {
    posts: [],
    permissions: [],
    opened: [],
    tools: [],
    decide: new Map(),
    steerQueue: [],
    open: async (found) => {
      api.opened.push(found);
      return input;
    },
    steps: async (batch) => {
      api.posts.push(...batch);
      return {};
    },
    permission: async (permission) => {
      api.permissions.push(permission);
      return { decision: null };
    },
    wait: async (toolUseId) => {
      const choice = api.decide.get(toolUseId);
      if (choice === undefined) return { decision: null };
      if (choice === "deny") return { decision: { behavior: "deny", message: "The user declined this." } };
      if (Array.isArray(choice)) return { decision: { behavior: "allow", granted: choice } };
      return { decision: { behavior: "allow", updatedInput: { answers: choice } } };
    },
    tool: async (call) => {
      api.tools.push(call);
      return { content: `ran ${call.name} for ${call.id}`, isError: false };
    },
    steers: async () => api.steerQueue.splice(0),
  };
  return api;
}

let folder: string;

before(async () => {
  folder = await mkdtemp(join(tmpdir(), "orbit-codex-chat-"));
});

function run(codex: FakeCodex, api: FakeApi, overrides: Partial<CompanionJob> = {}, extra: { signal?: AbortSignal; onDraft?: (text: string) => void } = {}) {
  return runCodexSession(job(overrides), { start: async () => codex.server, api, folder, steerEveryMs: 20, retryMs: 5, ...extra });
}

describe("Codex through the app server: threads and input", () => {
  it("starts a thread with Codex's own prompt and Orbit's instructions added, Orbit's tools over a local MCP server, and the chat folder trusted", async () => {
    const codex = fakeCodex();
    const api = fakeApi({
      messages: [
        { id: "ctx", text: "<orbit_context>Now</orbit_context>", images: [], composed: true, query: false },
        { id: "m-1", text: "Call Acme", images: [], composed: false },
      ],
      through: 9,
      fresh: true,
    });
    const ending = await run(codex, api);
    assert.deepEqual(api.opened, [false]);
    const start = codex.requests.find((request) => request.method === "thread/start")!;
    assert.equal(start.params.cwd, folder);
    assert.equal(start.params.model, "gpt-6.1-sol");
    assert.equal(start.params.developerInstructions, "Be Orbit.");
    assert.equal(start.params.baseInstructions, undefined);
    assert.equal(start.params.approvalPolicy, undefined);
    assert.equal(start.params.sandbox, undefined);
    const config = start.params.config as Params;
    assert.match(String(config["mcp_servers.orbit.url"]), /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.match(String((config["mcp_servers.orbit.http_headers"] as Record<string, string>).Authorization), /^Bearer \S{40,}$/);
    assert.equal(config["mcp_servers.orbit.tools.create_task.approval_mode"], "prompt");
    assert.equal(config["mcp_servers.orbit.tools.search_records.approval_mode"], "approve");
    assert.equal(config["features.tool_call_mcp_elicitation"], false);
    assert.deepEqual(config.projects, { [folder]: { trust_level: "trusted" } });
    assert.equal(config.web_search, "disabled");
    const turn = codex.requests.find((request) => request.method === "turn/start")!;
    assert.deepEqual(turn.params.input, [
      { type: "text", text: "<orbit_context>Now</orbit_context>", text_elements: [] },
      { type: "text", text: "Call Acme", text_elements: [] },
    ]);
    assert.equal(turn.params.threadId, "thread-1");
    assert.equal(turn.params.model, "gpt-6.1-sol");
    assert.equal(turn.params.effort, "high");
    assert.equal(turn.params.clientUserMessageId, "m-1");
    assert.deepEqual(api.posts[0], { seq: 1, kind: "session", sessionId: "thread-1", through: 9 });
    assert.equal(ending.model, "gpt-6.1-sol");
    assert.equal(codex.closed, true);
    assert.equal(threadConfig({ ...job().request, webSearch: true }, { url: "u", headers: {}, close: async () => undefined }, folder).web_search, undefined);
  });

  it("resumes the chat's thread by id and asks Orbit only for what came after the watermark", async () => {
    const codex = fakeCodex({ resume: () => ({ thread: { id: "thread-old" }, model: "gpt-6-astra" }) });
    const api = fakeApi();
    await run(codex, api, { sessionId: "thread-old" });
    assert.deepEqual(api.opened, [true]);
    const resume = codex.requests[0];
    assert.equal(resume.method, "thread/resume");
    assert.equal(resume.params.threadId, "thread-old");
    assert.equal(resume.params.developerInstructions, "Be Orbit.");
    assert.equal(resume.params.excludeTurns, true);
    assert.ok(!codex.requests.some((request) => request.method === "thread/start"));
    assert.equal(codex.requests.find((request) => request.method === "turn/start")!.params.threadId, "thread-old");
  });

  it("starts again from nothing when the thread can't be resumed", async () => {
    const codex = fakeCodex();
    const api = fakeApi();
    await run(codex, api, { sessionId: "thread-gone" });
    assert.deepEqual(api.opened, [false]);
    assert.deepEqual(
      codex.requests.map((request) => request.method),
      ["thread/resume", "thread/start", "turn/start"],
    );
  });

  it("sends images as local images, converting the ones Codex can't read", async () => {
    const codex = fakeCodex();
    const bytes = new Uint8Array([1, 2, 3]);
    const fetchImpl = (async () => new Response(bytes)) as typeof fetch;
    const api = fakeApi({
      messages: [
        {
          id: "m-img",
          text: "What's this?",
          images: [
            { fileId: "f1", name: "shot.png", mediaType: "image/png", url: "https://files.test/1" },
            { fileId: "f2", name: "photo.heic", mediaType: "image/heic", url: "https://files.test/2" },
          ],
          composed: false,
        },
      ],
      through: 3,
      fresh: true,
    });
    const converted: string[] = [];
    await runCodexSession(job(), {
      start: async () => codex.server,
      api,
      folder,
      fetchImpl,
      convert: async (input, output) => {
        converted.push(input);
        const { writeFile } = await import("node:fs/promises");
        await writeFile(output, "jpeg");
      },
    });
    const input = codex.requests.find((request) => request.method === "turn/start")!.params.input as Params[];
    assert.deepEqual(input[0], { type: "text", text: "What's this?", text_elements: [] });
    assert.deepEqual(input[1], { type: "localImage", path: join(folder, "files", "f1-shot.png") });
    assert.deepEqual(input[2], { type: "localImage", path: join(folder, "files", "f2-photo.jpg") });
    assert.deepEqual(converted, [join(folder, "files", "f2-photo.heic")]);
  });

  it("runs /compact with Codex's own compaction, and /new or /clear on a new thread that Orbit follows", async () => {
    const compacted = fakeCodex({
      resume: () => ({ thread: { id: "thread-old" } }),
      compact: async (fake, turn) => {
        fake.item("started", { type: "contextCompaction", id: "cc1" });
        fake.item("completed", { type: "contextCompaction", id: "cc1" });
        fake.finish(turn.id);
      },
    });
    const api = fakeApi({ messages: [{ id: "cmd", text: "/compact", images: [], composed: false }], through: 12, fresh: false });
    await run(compacted, api, { sessionId: "thread-old" });
    assert.deepEqual(
      compacted.requests.map((request) => request.method),
      ["thread/resume", "thread/compact/start"],
    );
    assert.deepEqual(
      api.posts.map((post) => post.kind),
      ["session", "step", "result"],
    );
    assert.deepEqual(api.posts[1], { seq: 2, kind: "step", key: "cc1", text: "", calls: [{ id: "cc1", name: "compact", input: {} }] });

    const cleared = fakeCodex({ resume: () => ({ thread: { id: "thread-old" } }) });
    const clearApi = fakeApi({
      messages: [
        { id: "m-before", text: "Earlier", images: [], composed: true },
        { id: "cmd", text: "/clear", images: [], composed: false },
      ],
      through: 14,
      fresh: false,
    });
    await run(cleared, clearApi, { sessionId: "thread-old" });
    assert.deepEqual(
      cleared.requests.map((request) => request.method),
      ["thread/resume", "turn/start", "thread/start"],
    );
    assert.deepEqual(
      clearApi.posts.filter((post) => post.kind === "session").map((post) => (post as { sessionId: string }).sessionId),
      ["thread-old", "thread-1"],
    );

    const typed = fakeCodex();
    const typedApi = fakeApi({ messages: [{ id: "cmd", text: "/review the diff", images: [], composed: false }], through: 2, fresh: true });
    await run(typed, typedApi);
    assert.deepEqual(typed.requests.find((request) => request.method === "turn/start")!.params.input, [{ type: "text", text: "/review the diff", text_elements: [] }]);
  });
});

describe("Codex through the app server: steps and steering", () => {
  it("posts each step as it happens, keyed by item id, with tool results, web sources, usage and the draft", async () => {
    const drafts: string[] = [];
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          fake.item("started", { type: "userMessage", id: "u1", clientId: "m-1" });
          fake.item("started", { type: "agentMessage", id: "a1", text: "" });
          fake.notify("item/agentMessage/delta", { threadId: fake.thread, itemId: "a1", delta: "Check" });
          fake.notify("item/agentMessage/delta", { threadId: fake.thread, itemId: "a1", delta: "ing." });
          fake.item("completed", { type: "agentMessage", id: "a1", text: "Checking." });
          fake.item("started", { type: "reasoning", id: "r1", summary: [], content: [] });
          fake.item("completed", { type: "reasoning", id: "r1", summary: ["x"], content: [] });
          fake.item("started", { type: "mcpToolCall", id: "call_r", server: "orbit", tool: "search_records", arguments: { query: "Acme" }, status: "inProgress" });
          const read = await fake.callOrbit("call_r", "search_records", { query: "Acme" });
          fake.item("completed", { type: "mcpToolCall", id: "call_r", server: "orbit", tool: "search_records", arguments: { query: "Acme" }, status: "completed", result: { content: [{ type: "text", text: read.text }] } });
          fake.item("started", { type: "commandExecution", id: "call_sh", command: "ls", cwd: "/chat", status: "inProgress" });
          fake.item("completed", { type: "commandExecution", id: "call_sh", command: "ls", cwd: "/chat", status: "failed", aggregatedOutput: "nope", exitCode: 2 });
          fake.item("started", { type: "webSearch", id: "ws1", query: "", action: null, results: null });
          fake.item("completed", { type: "webSearch", id: "ws1", query: "acme news", action: { type: "openPage", url: "https://acme.test/news" }, results: [{ title: "Acme", url: "https://acme.test" }] });
          fake.item("started", { type: "fileChange", id: "fc1", changes: [{ path: "notes.md", kind: { type: "add" }, diff: "+hi" }], status: "inProgress" });
          fake.item("completed", { type: "fileChange", id: "fc1", changes: [{ path: "notes.md", kind: { type: "add" }, diff: "+hi" }], status: "completed" });
          fake.notify("thread/tokenUsage/updated", { threadId: fake.thread, turnId: turn.id, tokenUsage: { total: { inputTokens: 9 }, last: { inputTokens: 3 }, modelContextWindow: 400000 } });
          fake.item("completed", { type: "agentMessage", id: "a2", text: "Done." });
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    const ending = await run(codex, api, {}, { onDraft: (text) => drafts.push(text) });
    assert.deepEqual(drafts, ["Check", "Checking."]);
    assert.deepEqual(
      api.posts.map((post) => [post.kind, "key" in post ? post.key : ""]),
      [
        ["session", ""],
        ["step", "a1"],
        ["step", "call_r"],
        ["result", "call_r"],
        ["step", "call_sh"],
        ["result", "call_sh"],
        ["step", "ws1"],
        ["step", "ws1"],
        ["result", "ws1"],
        ["step", "fc1"],
        ["result", "fc1"],
        ["step", "a2"],
      ],
    );
    assert.deepEqual(api.posts[2], { seq: 3, kind: "step", key: "call_r", text: "", calls: [{ id: "call_r", name: "mcp__orbit__search_records", input: { query: "Acme" } }] });
    assert.deepEqual(api.posts[3], { seq: 4, kind: "result", key: "call_r", name: "mcp__orbit__search_records", content: "ran search_records for call_r", isError: false, part: 0, parts: 1, length: 29 });
    assert.deepEqual(api.posts[5], { seq: 6, kind: "result", key: "call_sh", name: "exec_command", content: "nope\nExit code 2", isError: true, part: 0, parts: 1, length: 16 });
    assert.deepEqual((api.posts[9] as { calls: unknown }).calls, [{ id: "fc1", name: "apply_patch", input: { changes: [{ path: "notes.md", kind: "add", diff: "+hi" }] } }]);
    assert.deepEqual(api.tools, [{ id: "call_r", name: "search_records", arguments: JSON.stringify({ query: "Acme" }) }]);
    assert.deepEqual(ending.sources, [
      { url: "https://acme.test", title: "Acme" },
      { url: "https://acme.test/news", title: null },
    ]);
    assert.deepEqual(ending.usage, { total: { inputTokens: 9 }, last: { inputTokens: 3 }, modelContextWindow: 400000 });
    assert.equal(ending.reply, null);
  });

  it("steers a message sent mid-turn into the running turn, and starts a new turn for one that arrives after it ends", async () => {
    const api = fakeApi();
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          api.steerQueue.push({ id: "s-1", text: "Also Beta", images: [], composed: true });
          await until(() => fake.requests.some((request) => request.method === "turn/steer"), "the steer");
          fake.item("started", { type: "userMessage", id: "u2", clientId: "s-1" });
          fake.item("completed", { type: "agentMessage", id: "a1", text: "Acme and Beta." });
          fake.finish(turn.id);
          api.steerQueue.push({ id: "s-2", text: "And Gamma", images: [], composed: true });
        },
        async (fake, turn) => {
          fake.item("completed", { type: "agentMessage", id: "a2", text: "Gamma too." });
          fake.finish(turn.id);
        },
      ],
    });
    await run(codex, api);
    const steer = codex.requests.find((request) => request.method === "turn/steer")!;
    assert.deepEqual(steer.params, { threadId: "thread-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "Also Beta", text_elements: [] }], clientUserMessageId: "s-1" });
    const turns = codex.requests.filter((request) => request.method === "turn/start");
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[1].params.input, [{ type: "text", text: "And Gamma", text_elements: [] }]);
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "steered").map((post) => (post as { id: string }).id),
      ["s-1", "s-2"],
    );
    const order = api.posts.map((post) => (post.kind === "steered" ? `steered:${post.id}` : post.kind === "step" ? `step:${post.key}` : post.kind));
    assert.ok(order.indexOf("steered:s-1") < order.indexOf("step:a1"));
    assert.ok(order.indexOf("steered:s-2") < order.indexOf("step:a2"));
  });

  it("stops the turn when Orbit stops the job, and reports Codex's errors", async () => {
    const stop = new AbortController();
    const codex = fakeCodex({
      turns: [
        async (fake) => {
          fake.item("completed", { type: "agentMessage", id: "a1", text: "Working." });
          stop.abort(new Error("cancelled"));
        },
      ],
    });
    const api = fakeApi();
    await assert.rejects(run(codex, api, {}, { signal: stop.signal }), /cancelled/);
    await until(() => codex.requests.some((request) => request.method === "turn/interrupt"), "the interrupt");
    assert.deepEqual(codex.requests.find((request) => request.method === "turn/interrupt")!.params, { threadId: "thread-1", turnId: "turn-1" });

    const failing = fakeCodex({
      turns: [
        async (fake, turn) => {
          fake.notify("error", { threadId: fake.thread, turnId: turn.id, willRetry: true, error: { message: "Reconnecting" } });
          fake.finish(turn.id, "failed", "You've hit your usage limit.");
        },
      ],
    });
    await assert.rejects(run(failing, fakeApi()), /usage limit/);
  });
});

describe("Codex approval requests as Orbit cards", () => {
  it("shows an Orbit write's approval as its card by call id, waits for the decision and answers Codex", async () => {
    const results: { text: string; isError: boolean }[] = [];
    let answer: unknown;
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          fake.item("started", { type: "mcpToolCall", id: "call_w", server: "orbit", tool: "create_task", arguments: { title: "Ring" }, status: "inProgress" });
          answer = await fake.ask("item/tool/requestUserInput", {
            threadId: fake.thread,
            turnId: turn.id,
            itemId: "call_w",
            questions: [{ id: "mcp_tool_call_approval_call_w", header: "Approve app tool call?", question: 'Allow the orbit MCP server to run tool "create_task"?', isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }],
            isBlocking: true,
            autoResolutionMs: null,
          });
          results.push(await fake.callOrbit("call_w", "create_task", { title: "Ring" }));
          results.push(await fake.callOrbit("call_w", "create_task", { title: "Ring" }, "another-thread"));
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    let waits = 0;
    api.wait = async () => ({ decision: ++waits < 3 ? null : { behavior: "allow" } });
    await run(codex, api);
    assert.equal(api.permissions.length, 1);
    assert.deepEqual(api.permissions[0], {
      toolUseId: "call_w",
      toolName: "mcp__orbit__create_task",
      input: { title: "Ring" },
      granted: [],
      orbit: true,
      subagent: false,
      description: 'Allow the orbit MCP server to run tool "create_task"?',
    });
    assert.ok(api.posts.findIndex((post) => post.kind === "step" && post.key === "call_w") >= 0, "the step is saved before the card");
    assert.deepEqual(answer, { answers: { mcp_tool_call_approval_call_w: { answers: [ALLOW] } } });
    assert.deepEqual(results, [
      { text: "ran create_task for call_w", isError: false },
      { text: WRONG_THREAD, isError: true },
    ]);
    assert.deepEqual(api.tools, [{ id: "call_w", name: "create_task", arguments: JSON.stringify({ title: "Ring" }) }]);
  });

  it("answers Codex with Cancel when the card is declined, and offers a session allow only where Codex does", async () => {
    const answers: unknown[] = [];
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          fake.item("started", { type: "mcpToolCall", id: "call_d", server: "orbit", tool: "create_task", arguments: { title: "No" }, status: "inProgress" });
          answers.push(
            await fake.ask("item/tool/requestUserInput", {
              threadId: fake.thread,
              turnId: turn.id,
              itemId: "call_d",
              questions: [{ id: "mcp_tool_call_approval_call_d", header: "h", question: "q", isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }],
            }),
          );
          fake.item("started", { type: "mcpToolCall", id: "call_gh", server: "github", tool: "create_issue", arguments: { title: "Bug" }, status: "inProgress" });
          answers.push(
            await fake.ask("item/tool/requestUserInput", {
              threadId: fake.thread,
              turnId: turn.id,
              itemId: "call_gh",
              questions: [{ id: "mcp_tool_call_approval_call_gh", header: "h", question: 'Allow the github MCP server to run tool "create_issue"?', isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: ALLOW_SESSION, description: "" }, { label: "Cancel", description: "" }] }],
            }),
          );
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    api.decide.set("call_d", "deny");
    api.decide.set("call_gh", [{ type: "codexSession" }]);
    await run(codex, api);
    assert.deepEqual(answers, [{ answers: { mcp_tool_call_approval_call_d: { answers: [CANCEL] } } }, { answers: { mcp_tool_call_approval_call_gh: { answers: [ALLOW_SESSION] } } }]);
    assert.deepEqual(api.permissions[1].granted, [{ type: "codexSession" }]);
    assert.equal(api.permissions[1].orbit, false);
    assert.equal(api.permissions[1].toolName, "mcp__github__create_issue");
  });

  it("shows commands, file changes, extra access and questions as cards and gives Codex each decision", async () => {
    const answers: Record<string, unknown> = {};
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          const base = { threadId: fake.thread, turnId: turn.id };
          fake.item("started", { type: "commandExecution", id: "call_sh", command: "touch /etc/x", cwd: "/chat", status: "inProgress" });
          answers.always = await fake.ask("item/commandExecution/requestApproval", {
            ...base,
            itemId: "call_sh",
            kind: "command",
            reason: "Needs root",
            command: "touch /etc/x",
            cwd: "/chat",
            availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/x"] } }, "cancel"],
          });
          answers.declined = await fake.ask("item/commandExecution/requestApproval", { ...base, itemId: "call_sh2", approvalId: "ap-2", kind: "command", command: "rm -rf /", cwd: "/chat", availableDecisions: ["accept", "decline"] });
          answers.network = await fake.ask("item/commandExecution/requestApproval", { ...base, itemId: "call_net", kind: "command", networkApprovalContext: { host: "api.acme.test", protocol: "https" } });
          fake.item("started", { type: "fileChange", id: "fc1", changes: [{ path: "a.md", kind: { type: "update", move_path: null }, diff: "-a\n+b" }], status: "inProgress" });
          answers.file = await fake.ask("item/fileChange/requestApproval", { ...base, itemId: "fc1", reason: null, grantRoot: null });
          answers.access = await fake.ask("item/permissions/requestApproval", { ...base, itemId: "perm1", cwd: "/chat", reason: "Write outside", permissions: { fileSystem: { write: ["/tmp/x"] }, network: null } });
          answers.question = await fake.ask("item/tool/requestUserInput", {
            ...base,
            itemId: "q1",
            questions: [
              { id: "colour", header: "Colour", question: "Which colour?", isOther: true, isSecret: false, options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "" }] },
              { id: "name", header: "Name", question: "Name it?", isOther: true, isSecret: false, options: null },
            ],
          });
          answers.unanswered = await fake.ask("item/tool/requestUserInput", { ...base, itemId: "q2", questions: [{ id: "x", header: "X", question: "Pick?", isOther: false, isSecret: false, options: [] }] });
          await assert.rejects(fake.ask("item/tool/call", { ...base, callId: "dyn", tool: "nope", arguments: {} }), /doesn't handle item\/tool\/call/);
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    api.decide.set("call_sh", [{ type: "codexRule", command: ["touch", "/etc/x"] }]);
    api.decide.set("ap-2", "deny");
    api.decide.set("call_net", []);
    api.decide.set("fc1", [{ type: "codexSession" }]);
    api.decide.set("perm1", []);
    api.decide.set("q1:req-6", { "Which colour?": "Blue", "Name it?": "Sky" });
    api.decide.set("q2:req-7", "deny");
    await run(codex, api);
    assert.deepEqual(answers.always, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/x"] } } });
    assert.deepEqual(answers.declined, { decision: "decline" });
    assert.deepEqual(answers.network, { decision: "accept" });
    assert.deepEqual(answers.file, { decision: "acceptForSession" });
    assert.deepEqual(answers.access, { permissions: { fileSystem: { write: ["/tmp/x"] }, network: null }, scope: "turn" });
    assert.deepEqual(answers.question, { answers: { colour: { answers: ["Blue"] }, name: { answers: ["Sky"] } } });
    assert.deepEqual(answers.unanswered, { answers: { x: { answers: ["The user declined this."] } } });
    const byId = new Map(api.permissions.map((permission) => [permission.toolUseId, permission]));
    assert.deepEqual(byId.get("call_sh"), {
      toolUseId: "call_sh",
      toolName: "exec_command",
      input: { command: "touch /etc/x", cwd: "/chat" },
      granted: [{ type: "codexRule", command: ["touch", "/etc/x"] }],
      orbit: false,
      subagent: false,
      description: "Needs root",
    });
    assert.deepEqual(byId.get("call_net")!.input, { network: "https api.acme.test" });
    assert.deepEqual(byId.get("fc1")!.input, { changes: [{ path: "a.md", kind: "update", diff: "-a\n+b" }] });
    assert.equal(byId.get("q1:req-6")!.toolName, "request_user_input");
    assert.deepEqual((byId.get("q1:req-6")!.input.questions as { question: string }[]).map((question) => question.question), ["Which colour?", "Name it?"]);
  });

  it("asks for an MCP server's form as a question and returns typed values", async () => {
    let answer: unknown;
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          answer = await fake.ask("mcpServer/elicitation/request", {
            threadId: fake.thread,
            turnId: turn.id,
            serverName: "linear",
            mode: "form",
            _meta: null,
            message: "Fill in the issue",
            requestedSchema: { type: "object", properties: { urgent: { type: "boolean", title: "Urgent?" }, points: { type: "integer", title: "Points" }, team: { type: "string", enum: ["Core", "Web"], title: "Team" } } },
          });
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    api.decide.set("elicitation:linear:req-1", { "Urgent?": "Yes", Points: "3", Team: "Web" });
    await run(codex, api);
    assert.deepEqual(answer, { action: "accept", content: { urgent: true, points: 3, team: "Web" }, _meta: null });
    const questions = api.permissions[0].input.questions as { question: string; options: { label: string }[] }[];
    assert.deepEqual(questions.map((question) => [question.question, question.options.map((option) => option.label)]), [
      ["Urgent?", ["Yes", "No"]],
      ["Points", []],
      ["Team", ["Core", "Web"]],
    ]);
  });

  it("stops waiting on a card when Codex resolves the request itself", async () => {
    let answer: unknown;
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          fake.item("started", { type: "commandExecution", id: "call_x", command: "ls", cwd: "/chat", status: "inProgress" });
          const pending = fake.ask("item/commandExecution/requestApproval", { threadId: fake.thread, turnId: turn.id, itemId: "call_x", kind: "command", command: "ls", cwd: "/chat" });
          await until(() => api.permissions.length === 1, "the card");
          fake.notify("serverRequest/resolved", { threadId: fake.thread, requestId: "req-1" });
          answer = await pending;
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    await run(codex, api);
    assert.deepEqual(answer, { decision: "cancel" });
  });
});

describe("Orbit Agent's link to the Codex app server", () => {
  it("talks JSON-RPC over stdio: initialize, requests, notifications and Codex's own requests", async () => {
    const toCodex = new PassThrough();
    const fromCodex = new PassThrough();
    const written: Params[] = [];
    let exit: (reason: string) => void = () => undefined;
    const lines = createInterface({ input: toCodex });
    lines.on("line", (line) => {
      const message = JSON.parse(line) as Params;
      written.push(message);
      if (message.method === "initialize") fromCodex.write(`${JSON.stringify({ id: message.id, result: { userAgent: "codex" } })}\n`);
      if (message.method === "account/read") fromCodex.write(`${JSON.stringify({ id: message.id, result: { account: { type: "chatgpt", email: "mark@ridgeon.me", planType: "pro" }, requiresOpenaiAuth: true } })}\n`);
      if (message.method === "thread/start") fromCodex.write(`${JSON.stringify({ id: message.id, error: { code: -32600, message: "bad" } })}\n`);
    });
    const server = await startAppServer({
      write: (line) => toCodex.write(line),
      lines: createInterface({ input: fromCodex }),
      exited: new Promise<string>((resolve) => {
        exit = resolve;
      }),
      kill: () => exit("Codex stopped."),
    });
    assert.deepEqual(written[0].params, { clientInfo: { name: "orbit_agent", title: "Orbit Agent", version: (written[0].params as { clientInfo: { version: string } }).clientInfo.version }, capabilities: { experimentalApi: false, requestAttestation: false } });
    await until(() => written.some((message) => message.method === "initialized"), "initialized");
    assert.deepEqual(await readCodexAccount(server), { signedIn: true, email: "mark@ridgeon.me", plan: "pro", apiKey: false });
    await assert.rejects(server.request("thread/start", {}), (error: unknown) => error instanceof RpcError && error.code === -32600);
    const notes: string[] = [];
    server.onNotification((method) => notes.push(method));
    server.onRequest(async (_id, method) => ({ answered: method }));
    fromCodex.write(`${JSON.stringify({ method: "turn/started", params: {} })}\n`);
    fromCodex.write(`${JSON.stringify({ id: 99, method: "item/tool/requestUserInput", params: {} })}\n`);
    await until(() => written.some((message) => message.id === 99), "the answer to Codex");
    assert.deepEqual(written.find((message) => message.id === 99), { jsonrpc: "2.0", id: 99, result: { answered: "item/tool/requestUserInput" } });
    assert.deepEqual(notes, ["turn/started"]);
    const pending = server.request("turn/start", {});
    server.close();
    await assert.rejects(pending, /Codex stopped/);
    await assert.rejects(server.request("thread/read", {}), /Codex stopped/);
    assert.equal(connect({ write: () => undefined, lines: createInterface({ input: new PassThrough() }), exited: new Promise(() => undefined), kill: () => undefined }).close(), undefined);
  });

  it("keeps API keys out of Codex so it uses the ChatGPT plan, and its own home folder", () => {
    assert.deepEqual(codexEnv({ PATH: "/usr/bin", OPENAI_API_KEY: "sk", CODEX_API_KEY: "k", OPENAI_BASE_URL: "https://proxy", CODEX_HOME: "/Users/mark/.codex" }, "/Users/mark/.config/orbit-agent/codex"), {
      PATH: "/usr/bin",
      CODEX_HOME: "/Users/mark/.config/orbit-agent/codex",
    });
  });

  it("serves Orbit's tools over MCP only to callers with its secret", async () => {
    const calls: unknown[] = [];
    const mcp = await startOrbitMcp(TOOLS, async (meta, name, args) => {
      calls.push({ meta, name, args });
      return { content: "ok", isError: false };
    });
    const post = (body: unknown, headers: Record<string, string> = mcp.headers) =>
      fetch(mcp.url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {})).status, 401);
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer wrong" })).status, 401);
    const init = (await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as { result: Params };
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const listed = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: Params[] } };
    assert.deepEqual(listed.result.tools.map((tool) => [tool.name, tool.annotations]), [
      ["search_records", { readOnlyHint: true }],
      ["create_task", { readOnlyHint: false }],
    ]);
    const unknown = (await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "drop_tables", arguments: {} } })).json()) as { result: { isError: boolean } };
    assert.equal(unknown.result.isError, true);
    assert.equal(calls.length, 0);
    await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_records", arguments: { query: "a" }, _meta: { callId: "c1", threadId: "t1" } } });
    assert.deepEqual(calls, [{ meta: { callId: "c1", threadId: "t1" }, name: "search_records", args: { query: "a" } }]);
    await mcp.close();
  });

  it("labels Codex's tools on steps and cards", () => {
    assert.equal(agentToolLabel("exec_command", { command: "npm test" }), "Running a command: npm test");
    assert.equal(agentToolLabel("apply_patch", { changes: [{ path: "notes.md" }] }), "Editing files: notes.md");
    assert.equal(agentToolLabel("web_search", { query: "acme" }), "Searching the web: acme");
    assert.equal(agentToolLabel("agent_spawnAgent", {}), "Working with a subagent");
    assert.deepEqual(agentToolLines("exec_command", { command: "ls", cwd: "/chat" }), ["Command: ls", "Folder: /chat"]);
    assert.deepEqual(agentToolLines("apply_patch", { changes: [{ path: "a.md", kind: "add", diff: "+x" }] }), ["File: a.md", "Change: add", "Diff: +x"]);
  });
});

describe("ChatGPT chats on Orbit Agent", () => {
  let owner: UserActor;
  let auth: AuthenticatedCompanion;

  before(async () => {
    await resetDatabase();
    owner = await createUser("codex-owner@orbit.test", "Mark Ridgeon");
    await createCompany(owner, { name: "Acme Codex", domain: "acme-codex.test" });
    auth = (await pairMac(owner)).auth;
  });
  useServerlessPool();

  after(async () => {
    await getPool().end();
  });

  function serverApi(jobId: string): SessionApi {
    return {
      open: (found) => companionInput(auth, jobId, found),
      steps: (posts) => applyCompanionPosts(auth, jobId, posts),
      permission: async (permission) => requestCompanionPermission(auth, jobId, readCompanionPermission(JSON.parse(JSON.stringify(permission)))!),
      wait: (toolUseId) => waitCompanionPermission(auth, jobId, toolUseId, 0),
      tool: (call) => runCompanionTool(auth, jobId, call),
      steers: () => companionSteers(auth, jobId),
    };
  }

  async function claim() {
    const job = await nextCompanionJob(auth, 10_000);
    assert.ok(job, "Orbit Agent should receive a job");
    return job;
  }

  it("offers ChatGPT only once Orbit Agent reports Codex signed in, and says how to sign in", async () => {
    await saveAgentAccounts(auth, { claude: true, codex: false });
    assert.deepEqual(await connectedSources(owner), ["claude"]);
    await assert.rejects(
      sendMessage(owner, { message: "Hi", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 30_000 }),
      /sign in to ChatGPT on Orbit Agent/,
    );
    await saveAgentAccounts(auth, { claude: true, codex: true, extra: "x" } as Record<string, unknown>);
    assert.deepEqual(await connectedSources(owner), ["claude", "chatgpt"]);
    assert.deepEqual((await listCompanions(owner))[0].accounts, { claude: true, codex: true });
  });

  it("runs a ChatGPT chat as one Codex thread: a write waits for its card and runs once on Orbit's server by call id", async () => {
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const events: AssistantEvent[] = [];
    const turn = sendMessage(owner, { message: "Add a task to call Acme", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, (event) => events.push(event), {
      deadline: Date.now() + 60_000,
    });
    const job = await claim();
    assert.equal(job.request.provider, "codex");
    assert.equal(job.request.model, "gpt-6.1-sol");
    assert.equal(job.request.effort, "high");
    const args = { title: "Call Acme Codex", sendToClickUp: false };
    const outcomes: Record<string, unknown> = {};
    const codex = fakeCodex({
      turns: [
        async (fake, current) => {
          fake.item("completed", { type: "agentMessage", id: "msg_a", text: "Looking up Acme." });
          fake.item("started", { type: "mcpToolCall", id: "call_read", server: "orbit", tool: "search_records", arguments: { query: "Acme Codex" }, status: "inProgress" });
          const read = await fake.callOrbit("call_read", "search_records", { query: "Acme Codex" });
          outcomes.read = read;
          fake.item("completed", { type: "mcpToolCall", id: "call_read", server: "orbit", tool: "search_records", arguments: { query: "Acme Codex" }, status: "completed", result: { content: [{ type: "text", text: read.text }] } });
          fake.item("started", { type: "mcpToolCall", id: "call_write", server: "orbit", tool: "create_task", arguments: args, status: "inProgress" });
          outcomes.early = await fake.callOrbit("call_write", "create_task", args);
          outcomes.answer = await fake.ask("item/tool/requestUserInput", {
            threadId: fake.thread,
            turnId: current.id,
            itemId: "call_write",
            questions: [{ id: "mcp_tool_call_approval_call_write", header: "Approve app tool call?", question: 'Allow the orbit MCP server to run tool "create_task"?', isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }],
          });
          outcomes.stored = await fake.callOrbit("call_write", "create_task", args);
          outcomes.other = await fake.callOrbit("call_other", "create_task", args);
          fake.item("completed", { type: "mcpToolCall", id: "call_write", server: "orbit", tool: "create_task", arguments: args, status: "completed", result: { content: [{ type: "text", text: (outcomes.stored as { text: string }).text }] } });
          fake.item("completed", { type: "agentMessage", id: "msg_b", text: "Done. The task is in Orbit." });
          fake.finish(current.id);
        },
      ],
    });
    const running = runCodexSession(job, { start: async () => codex.server, api: serverApi(job.id), folder, steerEveryMs: 50, retryMs: 10 });
    const conversationId = await (async () => {
      await until(() => events.some((event) => event.type === "conversation"), "the chat");
      return (events.find((event) => event.type === "conversation") as Extract<AssistantEvent, { type: "conversation" }>).conversation.id;
    })();
    await until(async () => (await getConversation(owner, conversationId)).messages.some((message) => message.actions.some((action) => action.id === "call_write" && action.status === "pending")), "the card", 400);
    assert.equal((await listTasks(owner, { query: "Call Acme Codex" })).data.length, 0);
    await answerCard(owner, { conversationId, id: "call_write", approve: true });
    const ending = await running;
    await finishCompanionJob(auth, job.id, ending);
    await turn;

    assert.match((outcomes.read as { text: string }).text, /Acme Codex/);
    assert.deepEqual(outcomes.early, { text: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    assert.deepEqual(outcomes.answer, { answers: { mcp_tool_call_approval_call_write: { answers: [ALLOW] } } });
    assert.match((outcomes.stored as { text: string }).text, /"approved":"Approved at /);
    assert.deepEqual(outcomes.other, { text: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    assert.equal((await listTasks(owner, { query: "Call Acme Codex" })).data.length, 1);

    const saved = await getConversation(owner, conversationId);
    assert.deepEqual(
      saved.messages.filter((message) => message.content).map((message) => [message.role, message.content]),
      [
        ["user", "Add a task to call Acme"],
        ["assistant", "Looking up Acme."],
        ["assistant", "Done. The task is in Orbit."],
      ],
    );
    const card = saved.messages.flatMap((message) => message.actions).find((action) => action.id === "call_write")!;
    assert.equal(card.status, "done");
    const state = await getAdminPool().query<{ agent_session_id: string; agent_watermark: string }>("select agent_session_id, agent_watermark::text from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(state.rows[0].agent_session_id, "thread-1");

    const second = sendMessage(owner, { conversationId, message: "Thanks", model: "chatgpt/gpt-6.1-terra", reasoning: "medium", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const next = await claim();
    assert.equal(next.sessionId, "thread-1");
    assert.equal(next.request.model, "gpt-6.1-terra");
    const resumed = fakeCodex({ resume: (params) => ({ thread: { id: String(params.threadId) } }) });
    await finishCompanionJob(auth, next.id, await runCodexSession(next, { start: async () => resumed.server, api: serverApi(next.id), folder, steerEveryMs: 50, retryMs: 10 }));
    await second;
    const input = resumed.requests.find((request) => request.method === "turn/start")!.params.input as { text: string }[];
    assert.ok(input.some((part) => part.text === "Thanks"));
    assert.ok(!input.some((part) => /Add a task to call Acme/.test(part.text)), "only what came after the watermark");
    assert.equal(resumed.requests.find((request) => request.method === "turn/start")!.params.model, "gpt-6.1-terra");

    await assert.rejects(
      sendMessage(owner, { conversationId, message: "Switch", model: "claude/claude-opus-5-5", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 30_000 }),
      /This chat uses ChatGPT\. Start a new chat to use Claude\./,
    );
  });

  it("catches a chat whose thread is gone up on everything, once and whole", async () => {
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const first = sendMessage(owner, { message: "Remember the word kiwi", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const job = await claim();
    const codex = fakeCodex({
      turns: [
        async (fake, current) => {
          fake.item("completed", { type: "agentMessage", id: "msg_k", text: "Noted: kiwi." });
          fake.finish(current.id);
        },
      ],
    });
    await finishCompanionJob(auth, job.id, await runCodexSession(job, { start: async () => codex.server, api: serverApi(job.id), folder, retryMs: 10 }));
    await first;
    const conversationId = job.conversationId;
    const again = sendMessage(owner, { conversationId, message: "What was the word?", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const next = await claim();
    assert.equal(next.sessionId, "thread-1");
    const gone = fakeCodex();
    await finishCompanionJob(auth, next.id, await runCodexSession(next, { start: async () => gone.server, api: serverApi(next.id), folder, retryMs: 10 }));
    await again;
    assert.deepEqual(
      gone.requests.map((request) => request.method),
      ["thread/resume", "thread/start", "turn/start"],
    );
    const text = (gone.requests[2].params.input as { text: string }[]).map((part) => part.text).join("\n");
    assert.match(text, /Remember the word kiwi/);
    assert.match(text, /Noted: kiwi\./);
    assert.match(text, /What was the word\?/);
    const state = await getAdminPool().query<{ agent_session_id: string }>("select agent_session_id from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(state.rows[0].agent_session_id, "thread-1");
  });

  it("expires a waiting card when you press Stop, and Codex hears the card is gone", async () => {
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const turn = sendMessage(owner, { message: "Add a task to ring Beta", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const job = await claim();
    let answer: unknown;
    const codex = fakeCodex({
      turns: [
        async (fake, current) => {
          fake.item("started", { type: "mcpToolCall", id: "call_stop", server: "orbit", tool: "create_task", arguments: { title: "Ring Beta" }, status: "inProgress" });
          answer = await fake.ask("item/tool/requestUserInput", {
            threadId: fake.thread,
            turnId: current.id,
            itemId: "call_stop",
            questions: [{ id: "mcp_tool_call_approval_call_stop", header: "h", question: "q", isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }],
          });
          fake.finish(current.id);
        },
      ],
    });
    const running = runCodexSession(job, { start: async () => codex.server, api: serverApi(job.id), folder, retryMs: 10, fatal: () => false });
    await until(async () => (await getConversation(owner, job.conversationId)).messages.some((message) => message.actions.some((action) => action.id === "call_stop")), "the card", 400);
    await stopConversation(owner, job.conversationId);
    await turn;
    await running.catch(() => undefined);
    const card = (await getConversation(owner, job.conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "call_stop")!;
    assert.equal(card.status, "expired");
    assert.deepEqual(answer, { answers: { mcp_tool_call_approval_call_stop: { answers: [CANCEL] } } });
    assert.equal((await listTasks(owner, { query: "Ring Beta" })).data.length, 0);
  });

  it("keeps a Claude chat on Claude", async () => {
    const turn = sendMessage(owner, { message: "Hello", model: "claude/claude-opus-5-5", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const job = await claim();
    assert.equal(job.request.provider, "claude");
    await finishCompanionJob(auth, job.id, { model: null, usage: null, sources: [], cutOff: false, reply: "Hi." });
    await turn;
    await assert.rejects(
      sendMessage(owner, { conversationId: job.conversationId, message: "Again", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 30_000 }),
      new RegExp(KEEPS_CLAUDE.replace(/\./g, "\\.")),
    );
  });

  it("stores only Claude's rules on the chat: Codex keeps its own", async () => {
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const events: AssistantEvent[] = [];
    const turn = sendMessage(owner, { message: "Touch the file", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, (event) => events.push(event), {
      deadline: Date.now() + 60_000,
    });
    const job = await claim();
    let answer: unknown;
    const codex = fakeCodex({
      turns: [
        async (fake, current) => {
          fake.item("started", { type: "commandExecution", id: "call_touch", command: "touch /etc/x", cwd: "/chat", status: "inProgress" });
          answer = await fake.ask("item/commandExecution/requestApproval", {
            threadId: fake.thread,
            turnId: current.id,
            itemId: "call_touch",
            kind: "command",
            command: "touch /etc/x",
            cwd: "/chat",
            availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/x"] } }, "cancel"],
          });
          fake.finish(current.id);
        },
      ],
    });
    const running = runCodexSession(job, { start: async () => codex.server, api: serverApi(job.id), folder, retryMs: 10 });
    await until(async () => (await getConversation(owner, job.conversationId)).messages.some((message) => message.actions.some((action) => action.id === "call_touch")), "the card", 400);
    const card = (await getConversation(owner, job.conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id === "call_touch")!;
    assert.equal(card.title, "Running a command: touch /etc/x");
    assert.ok(card.lines.includes('Always allow: any command starting with "touch /etc/x", in every chat.'));
    await answerCard(owner, { conversationId: job.conversationId, id: "call_touch", approve: true, always: true });
    await finishCompanionJob(auth, job.id, await running);
    await turn;
    assert.deepEqual(answer, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/x"] } } });
    const rules = await getAdminPool().query<{ agent_rules: unknown[] }>("select agent_rules from crm.assistant_conversations where id = $1", [job.conversationId]);
    assert.deepEqual(rules.rows[0].agent_rules, []);
  });
});
