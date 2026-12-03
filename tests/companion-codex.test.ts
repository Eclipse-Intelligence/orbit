import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { connect, RpcError, startAppServer, withTail, type AppServer, type NotificationHandler, type ServerRequestHandler } from "@/companion/src/app-server";
import { ALLOW, ALLOW_SESSION, CANCEL, WRONG_THREAD, codexEnv, readCodexAccount, resultOf, runCodexSession, threadConfig } from "@/companion/src/codex";
import { startOrbitMcp } from "@/companion/src/orbit-mcp";
import { promptHash } from "@/companion/src/prompt-hash";
import { CARRY_ON, StoppedInOrbit, createWorkClock } from "@/companion/src/check-in";

const WHOLE = { ticking: false, maxTickMs: Number.MAX_SAFE_INTEGER };
import { CHECK_IN_TOOL } from "@/companion/src/protocol";
import { readRules, removeRules } from "@/companion/src/rules";
import type { CompanionCall, CompanionInput, CompanionJob, CompanionPermission, CompanionPost, CompanionSteer } from "@/companion/src/protocol";
import type { SessionApi } from "@/companion/src/turn";
import { INSTRUCTIONS_CHANGED, applyCompanionPosts, cleanGranted, companionInput, readCompanionPermission, requestCompanionPermission, waitCompanionPermission } from "@/lib/assistant/agent";
import { agentToolLabel, agentToolLines } from "@/lib/assistant/agent-labels";
import { KEEPS_CHATGPT, KEEPS_CLAUDE, answerCard, companionSteers, connectedSources, getConversation, promptFor, sendMessage, stopConversation, type AssistantEvent } from "@/lib/assistant/chat";
import { NEEDS_APPROVAL, finishCompanionJob, nextCompanionJob, runCompanionTool, startCompanion } from "@/lib/companion/jobs";
import { fitRules, listCompanions, removeAgentRule, ruleRemovals, saveAgentAccounts, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import { requireCompanion } from "@/lib/companion/http";
import { CrmError } from "@/lib/crm/errors";
import { POST as postAccounts } from "@/app/api/companion/accounts/route";
import { createCompany } from "@/lib/crm/companies";
import { listTasks } from "@/lib/crm/tasks";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { bearer, pairMac } from "./agent-helpers";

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

const rollouts = new Set<string>();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function oldThread() {
  const id = randomUUID();
  rollouts.add(id);
  return id;
}

function fakeCodex(options: { resume?: (params: Params) => Params | Error | null; turns?: Scenario[]; compact?: Scenario } = {}): FakeCodex {
  const notified: NotificationHandler[] = [];
  let requested: ServerRequestHandler | null = null;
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
    ask: (method, params) => requested!(asked++, method, params),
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
          const id = String(given.threadId);
          const resumed = options.resume?.(given);
          if (resumed instanceof Error) throw resumed;
          if (!UUID.test(id)) throw new RpcError(`invalid session id: invalid character in ${id}`, -32600);
          if (!rollouts.has(id)) throw new RpcError(`no rollout found for thread id ${id}`, -32600);
          codex.thread = id;
          return (resumed ?? { thread: { id }, model: given.model }) as T;
        }
        if (method === "thread/start") {
          codex.thread = randomUUID();
          return { thread: { id: codex.thread }, model: given.model } as T;
        }
        if (method === "turn/start") {
          rollouts.add(String(given.threadId));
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

type FakeApi = SessionApi & { posts: CompanionPost[]; permissions: CompanionPermission[]; opened: boolean[]; tools: CompanionCall[]; decide: Map<string, CompanionPermission["granted"] | "deny" | "expired" | Record<string, string>>; steerQueue: CompanionSteer[] };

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
      const choice = api.decide.get(toolUseId) ?? api.decide.get(toolUseId.split("@")[0]);
      if (choice === undefined) return { decision: null };
      if (choice === "deny") return { decision: { behavior: "deny", message: "The user declined this." } };
      if (choice === "expired") return { decision: { behavior: "deny", message: "Expired. Ask again." } };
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

describe("Codex task runs: the working-time check", () => {
  function longStep(advance: () => void): Scenario {
    return async (fake) => {
      advance();
      fake.item("started", { id: "cmd-1", type: "commandExecution", command: "ls", cwd: folder, status: "inProgress" });
      fake.item("completed", { id: "cmd-1", type: "commandExecution", command: "ls", cwd: folder, status: "completed", aggregatedOutput: "", exitCode: 0 });
    };
  }

  it("interrupts after the step that ran out the time, asks whether to carry on, and carries on in a new turn on the same thread", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    const codex = fakeCodex({ turns: [longStep(() => (now = 31 * 60_000)), async (fake, turn) => fake.finish(turn.id)] });
    const api = fakeApi();
    api.wait = async (toolUseId) => (toolUseId.startsWith("check-in:") ? { decision: { behavior: "allow" } } : { decision: null });
    await runCodexSession(job({ request: { ...job().request, checkInAfterMs: 30 * 60_000 } }), { start: async () => codex.server, api, folder, steerEveryMs: 20, retryMs: 5, clock });
    assert.equal(codex.requests.filter((request) => request.method === "turn/interrupt").length, 1);
    const turns = codex.requests.filter((request) => request.method === "turn/start");
    assert.equal(turns.length, 2);
    assert.equal(turns[1].params.threadId, turns[0].params.threadId);
    assert.deepEqual(turns[1].params.input, [{ type: "text", text: CARRY_ON, text_elements: [] }]);
    assert.deepEqual(api.permissions.map((permission) => permission.toolName), [CHECK_IN_TOOL]);
    assert.ok(api.posts.some((post) => post.kind === "result" && post.key === "cmd-1"), "the step that ran is kept");
  });

  it("stops when the owner chooses Stop", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    const codex = fakeCodex({ turns: [longStep(() => (now = 31 * 60_000))] });
    const api = fakeApi();
    api.wait = async (toolUseId) => (toolUseId.startsWith("check-in:") ? { decision: { behavior: "deny", message: "The user chose Stop." } } : { decision: null });
    await assert.rejects(
      runCodexSession(job({ request: { ...job().request, checkInAfterMs: 30 * 60_000 } }), { start: async () => codex.server, api, folder, steerEveryMs: 20, retryMs: 5, clock }),
      (error) => error instanceof StoppedInOrbit,
    );
    assert.equal(codex.requests.filter((request) => request.method === "turn/start").length, 1);
  });

  it("never finishes a task run Orbit sent nothing to work on", async () => {
    const codex = fakeCodex();
    const api = fakeApi({ messages: [], through: 3, fresh: false });
    await assert.rejects(runCodexSession(job({ taskRun: true }), { start: async () => codex.server, api, folder, steerEveryMs: 20, retryMs: 5 }), /nothing to work on/);
    assert.equal(codex.requests.filter((request) => request.method === "turn/start").length, 0);
  });

  it("never interrupts a chat", async () => {
    let now = 0;
    const clock = createWorkClock(() => now, WHOLE);
    const codex = fakeCodex({ turns: [async (fake, turn) => {
      await longStep(() => (now = 90 * 60_000))(fake, turn);
      fake.finish(turn.id);
    }] });
    const api = fakeApi();
    await runCodexSession(job(), { start: async () => codex.server, api, folder, steerEveryMs: 20, retryMs: 5, clock });
    assert.equal(codex.requests.filter((request) => request.method === "turn/interrupt").length, 0);
    assert.deepEqual(api.permissions, []);
  });
});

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
    assert.equal(turn.params.threadId, codex.thread);
    assert.equal(turn.params.model, "gpt-6.1-sol");
    assert.equal(turn.params.effort, "high");
    assert.equal(turn.params.clientUserMessageId, "m-1");
    assert.deepEqual(api.posts[0], { seq: 1, kind: "session", sessionId: codex.thread, through: 9, promptHash: promptHash("Be Orbit.") });
    assert.equal(ending.model, "gpt-6.1-sol");
    assert.equal(codex.closed, true);
    assert.equal(threadConfig({ ...job().request, webSearch: true }, { url: "u", headers: {}, close: async () => undefined }, folder).web_search, undefined);
  });

  it("resumes the chat's thread by id and asks Orbit only for what came after the watermark", async () => {
    const old = oldThread();
    const codex = fakeCodex({ resume: () => ({ thread: { id: old }, model: "gpt-6-astra" }) });
    const api = fakeApi();
    await run(codex, api, { sessionId: old });
    assert.deepEqual(api.opened, [true]);
    const resume = codex.requests[0];
    assert.equal(resume.method, "thread/resume");
    assert.equal(resume.params.threadId, old);
    assert.equal(resume.params.developerInstructions, "Be Orbit.");
    assert.equal(resume.params.excludeTurns, true);
    assert.ok(!codex.requests.some((request) => request.method === "thread/start"));
    assert.equal(codex.requests.find((request) => request.method === "turn/start")!.params.threadId, old);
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
    assert.deepEqual(input[2], { type: "localImage", path: join(folder, "files", "converted", "f2-photo.jpg") });
    assert.deepEqual(converted, [join(folder, "files", "f2-photo.heic")]);
  });

  it("runs /compact with Codex's own compaction, and /new or /clear on a new thread that Orbit follows", async () => {
    const compactedThread = oldThread();
    const compacted = fakeCodex({
      compact: async (fake, turn) => {
        fake.item("started", { type: "contextCompaction", id: "cc1" });
        fake.item("completed", { type: "contextCompaction", id: "cc1" });
        fake.finish(turn.id);
      },
    });
    const api = fakeApi({ messages: [{ id: "cmd", text: "/compact", images: [], composed: false }], through: 12, fresh: false });
    await run(compacted, api, { sessionId: compactedThread });
    assert.deepEqual(
      compacted.requests.map((request) => request.method),
      ["thread/resume", "thread/compact/start"],
    );
    assert.deepEqual(
      api.posts.map((post) => post.kind),
      ["session", "step", "result"],
    );
    assert.deepEqual(api.posts[1], { seq: 2, kind: "step", key: "cc1", text: "", calls: [{ id: "cc1", name: "compact", input: {} }] });

    const clearedThread = oldThread();
    const cleared = fakeCodex();
    const clearApi = fakeApi({
      messages: [
        { id: "m-before", text: "Earlier", images: [], composed: true },
        { id: "cmd", text: "/clear", images: [], composed: false },
      ],
      through: 14,
      fresh: false,
    });
    await run(cleared, clearApi, { sessionId: clearedThread });
    assert.deepEqual(
      cleared.requests.map((request) => request.method),
      ["thread/resume", "turn/start", "thread/start"],
    );
    assert.deepEqual(
      clearApi.posts.filter((post) => post.kind === "session").map((post) => [(post as { sessionId: string }).sessionId, (post as { pending?: boolean }).pending]),
      [
        [clearedThread, undefined],
        [cleared.thread, true],
      ],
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
    assert.deepEqual(steer.params, { threadId: codex.thread, expectedTurnId: "turn-1", input: [{ type: "text", text: "Also Beta", text_elements: [] }], clientUserMessageId: "s-1" });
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
    assert.deepEqual(codex.requests.find((request) => request.method === "turn/interrupt")!.params, { threadId: codex.thread, turnId: "turn-1" });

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
    api.decide.set("q1", { "Which colour?": "Blue", "Name it?": "Sky" });
    api.decide.set("q2", "deny");
    await run(codex, api);
    assert.deepEqual(answers.always, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/x"] } } });
    assert.deepEqual(answers.declined, { decision: "decline" });
    assert.deepEqual(answers.network, { decision: "accept" });
    assert.deepEqual(answers.file, { decision: "acceptForSession" });
    assert.deepEqual(answers.access, { permissions: { fileSystem: { write: ["/tmp/x"] }, network: null }, scope: "turn" });
    assert.deepEqual(answers.question, { answers: { colour: { answers: ["Blue"] }, name: { answers: ["Sky"] } } });
    assert.deepEqual(answers.unanswered, { answers: { x: { answers: ["The user declined this."] } } });
    const byId = new Map(api.permissions.map((permission) => [permission.toolUseId.split("@")[0], permission]));
    assert.deepEqual(byId.get("call_sh"), {
      toolUseId: "call_sh@job-1#1",
      callId: "call_sh",
      toolName: "exec_command",
      input: { command: "touch /etc/x", cwd: "/chat" },
      granted: [{ type: "codexRule", command: ["touch", "/etc/x"] }],
      orbit: false,
      subagent: false,
      description: "Needs root",
    });
    assert.deepEqual(byId.get("call_net")!.input, { network: "https api.acme.test" });
    assert.deepEqual(byId.get("fc1")!.input, { changes: [{ path: "a.md", kind: "update", diff: "-a\n+b" }] });
    assert.equal(byId.get("q1")!.toolName, "request_user_input");
    assert.deepEqual((byId.get("q1")!.input.questions as { question: string }[]).map((question) => question.question), ["Which colour?", "Name it?"]);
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
    api.decide.set("elicitation:linear", { "Urgent?": "Yes", Points: "3", Team: "Web" });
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
          fake.notify("serverRequest/resolved", { threadId: fake.thread, requestId: 0 });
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

describe("Codex threads, cards and sub-agents: the general rules", () => {
  it("counts only a missing or invalid thread as lost, and fails the job on any other resume error without touching the chat", async () => {
    const busy = fakeCodex({ resume: () => new RpcError("Codex is busy loading plugins", -32603) });
    const api = fakeApi();
    await assert.rejects(run(busy, api, { sessionId: oldThread() }), /busy loading plugins/);
    assert.deepEqual(api.opened, []);
    assert.ok(!busy.requests.some((request) => request.method === "thread/start"));

    const invalid = fakeCodex();
    const invalidApi = fakeApi();
    await run(invalid, invalidApi, { sessionId: "not-a-thread" });
    assert.deepEqual(invalidApi.opened, [false]);
  });

  it("keeps the watermark when the chat's thread was started by /clear or /new and never used", async () => {
    const codex = fakeCodex();
    const api = fakeApi({ messages: [{ id: "m-next", text: "Next", images: [], composed: false }], through: 20, fresh: false });
    await run(codex, api, { sessionId: randomUUID(), sessionPending: true });
    assert.deepEqual(api.opened, [true]);
    assert.deepEqual(
      codex.requests.map((request) => request.method),
      ["thread/resume", "thread/start", "turn/start"],
    );
    const session = api.posts.find((post) => post.kind === "session") as { pending?: boolean; sessionId: string };
    assert.equal(session.pending, undefined);
    assert.equal(session.sessionId, codex.thread);
  });

  it("gives every approval request its own card, even when Codex asks again about the same item", async () => {
    const answers: unknown[] = [];
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          fake.item("started", { type: "commandExecution", id: "call_same", command: "curl acme.test", cwd: "/chat", status: "inProgress" });
          for (let index = 0; index < 2; index += 1) {
            answers.push(await fake.ask("item/commandExecution/requestApproval", { threadId: fake.thread, turnId: turn.id, itemId: "call_same", kind: "command", command: "curl acme.test", cwd: "/chat" }));
          }
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    api.decide.set("call_same", []);
    await run(codex, api);
    assert.deepEqual(
      api.permissions.map((permission) => [permission.toolUseId, permission.callId]),
      [
        ["call_same@job-1#1", "call_same"],
        ["call_same@job-1#2", "call_same"],
      ],
    );
    assert.deepEqual(answers, [{ decision: "accept" }, { decision: "accept" }]);
  });

  it("answers Codex with a decline for an expired file change, extra access, form or link, and Cancel when nobody decided", async () => {
    const answers: Record<string, unknown> = {};
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          const base = { threadId: fake.thread, turnId: turn.id };
          fake.item("started", { type: "fileChange", id: "fc_x", changes: [{ path: "a.md", kind: { type: "add" }, diff: "+a" }], status: "inProgress" });
          answers.file = await fake.ask("item/fileChange/requestApproval", { ...base, itemId: "fc_x" });
          answers.access = await fake.ask("item/permissions/requestApproval", { ...base, itemId: "perm_x", cwd: "/chat", reason: null, permissions: { network: { enabled: true }, fileSystem: null } });
          answers.form = await fake.ask("mcpServer/elicitation/request", { ...base, serverName: "linear", mode: "form", _meta: null, message: "Pick", requestedSchema: { type: "object", properties: { team: { type: "string", enum: ["Core"] } } } });
          answers.link = await fake.ask("mcpServer/elicitation/request", { ...base, serverName: "linear", mode: "url", _meta: null, message: "Sign in", url: "https://linear.test/auth", elicitationId: "e1" });
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    for (const key of ["fc_x", "perm_x", "elicitation:linear"]) api.decide.set(key, "expired");
    await run(codex, api);
    assert.deepEqual(answers, {
      file: { decision: "decline" },
      access: { permissions: {}, scope: "turn" },
      form: { action: "decline", content: null, _meta: null },
      link: { action: "decline", content: null, _meta: null },
    });

    const undecided: Record<string, unknown> = {};
    const stop = new AbortController();
    const waitingApi = fakeApi();
    const waiting = fakeCodex({
      turns: [
        async (fake, turn) => {
          const base = { threadId: fake.thread, turnId: turn.id };
          const pending = [
            fake.ask("item/fileChange/requestApproval", { ...base, itemId: "fc_y" }).then((value) => (undecided.file = value)),
            fake.ask("item/permissions/requestApproval", { ...base, itemId: "perm_y", cwd: "/chat", reason: null, permissions: {} }).then((value) => (undecided.access = value)),
            fake.ask("mcpServer/elicitation/request", { ...base, serverName: "linear", mode: "url", _meta: null, message: "Sign in", url: "https://linear.test/auth", elicitationId: "e2" }).then((value) => (undecided.link = value)),
          ];
          await until(() => waitingApi.permissions.length === 3, "three cards");
          stop.abort(new Error("Stopped in Orbit."));
          await Promise.all(pending);
        },
      ],
    });
    await assert.rejects(run(waiting, waitingApi, {}, { signal: stop.signal }), /Stopped in Orbit/);
    await until(() => Object.keys(undecided).length === 3, "Codex's answers");
    assert.deepEqual(undecided, { file: { decision: "cancel" }, access: { permissions: {}, scope: "turn" }, link: { action: "cancel", content: null, _meta: null } });
    assert.ok(waiting.requests.some((request) => request.method === "turn/interrupt"));
  });

  it("follows Codex's sub-agents: their steps, cards and Orbit reads work, and other threads are refused", async () => {
    const sub = randomUUID();
    const second = randomUUID();
    const outcomes: Record<string, unknown> = {};
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          outcomes.before = await fake.callOrbit("call_early", "search_records", { query: "Acme" }, sub);
          fake.item("started", { type: "collabAgentToolCall", id: "spawn1", tool: "spawnAgent", status: "inProgress", senderThreadId: fake.thread, receiverThreadIds: [], prompt: "Look up Acme", agentsStates: {} });
          outcomes.beforeSpawned = await fake.callOrbit("call_early2", "search_records", { query: "Acme" }, sub);
          fake.item("completed", { type: "collabAgentToolCall", id: "spawn1", tool: "spawnAgent", status: "completed", senderThreadId: fake.thread, receiverThreadIds: [sub], prompt: "Look up Acme", agentsStates: {} });
          fake.item("started", { type: "subAgentActivity", id: "act1", kind: "started", agentThreadId: second, agentPath: "/root/1", model: null, reasoningEffort: null });
          outcomes.second = await fake.callOrbit("call_second", "search_records", { query: "Beta" }, second);
          fake.notify("item/started", { threadId: sub, turnId: "sub-turn", item: { type: "commandExecution", id: "sub_sh", command: "ls", cwd: "/chat", status: "inProgress" } });
          outcomes.approval = await fake.ask("item/commandExecution/requestApproval", { threadId: sub, turnId: "sub-turn", itemId: "sub_sh", kind: "command", command: "ls", cwd: "/chat" });
          outcomes.read = await fake.callOrbit("call_sub", "search_records", { query: "Acme" }, sub);
          outcomes.stranger = await fake
            .ask("item/commandExecution/requestApproval", { threadId: randomUUID(), turnId: "x", itemId: "x_sh", kind: "command", command: "rm", cwd: "/" })
            .catch((error: Error) => error.message);
          fake.notify("item/agentMessage/delta", { threadId: sub, itemId: "sub_msg", delta: "Found" });
          fake.notify("item/completed", { threadId: sub, turnId: "sub-turn", item: { type: "agentMessage", id: "sub_msg", text: "Found Acme." } });
          fake.finish(turn.id);
        },
      ],
    });
    const api = fakeApi();
    api.decide.set("sub_sh", []);
    const drafts: string[] = [];
    await run(codex, api, {}, { onDraft: (text) => drafts.push(text) });
    assert.deepEqual(outcomes.before, { text: WRONG_THREAD, isError: true });
    assert.deepEqual(outcomes.beforeSpawned, { text: WRONG_THREAD, isError: true });
    assert.deepEqual(outcomes.second, { text: "ran search_records for call_second", isError: false });
    assert.deepEqual(outcomes.approval, { decision: "accept" });
    assert.deepEqual(outcomes.read, { text: "ran search_records for call_sub", isError: false });
    assert.match(String(outcomes.stranger), /isn't part of this Orbit chat/);
    assert.equal(api.permissions[0].subagent, true);
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "step").map((post) => (post as { key: string }).key),
      ["spawn1", "sub_sh"],
    );
    assert.deepEqual(drafts, []);
  });

  it("lists and removes the commands Codex always runs from its rules file, leaving every other line alone", async () => {
    const home = await mkdtemp(join(tmpdir(), "orbit-codex-home-"));
    const { mkdir, writeFile, readFile } = await import("node:fs/promises");
    await mkdir(join(home, "rules"));
    const lines = ["# mine", 'prefix_rule(pattern=["touch", "/etc/x"], decision="allow")', 'prefix_rule(pattern=["git", "status"], decision="prompt")', 'prefix_rule(pattern=["npm", "test"], decision="allow")', ""];
    await writeFile(join(home, "rules", "default.rules"), lines.join("\n"));
    assert.deepEqual(await readRules(home), [
      ["touch", "/etc/x"],
      ["npm", "test"],
    ]);
    assert.equal(await removeRules(home, [["touch", "/etc/x"]]), 1);
    assert.equal(await readFile(join(home, "rules", "default.rules"), "utf8"), [lines[0], lines[2], lines[3], ""].join("\n"));
    assert.equal(await removeRules(home, [["nothing"]]), 0);
    assert.deepEqual(await readRules(join(home, "missing")), []);
  });

  it("puts the end of Codex's own error output in the failure", () => {
    assert.equal(withTail("Codex stopped (exit 1).", "\x1b[31mERROR\x1b[0m config.toml: unknown key\n"), "Codex stopped (exit 1). ERROR config.toml: unknown key");
    assert.equal(withTail("Codex stopped.", "  "), "Codex stopped.");
  });
});

describe("Codex round two rules", () => {
  it("stops before doing anything when Orbit stopped the job during start-up", async () => {
    const early = new AbortController();
    early.abort(new Error("Stopped in Orbit."));
    const before = fakeCodex();
    await assert.rejects(run(before, fakeApi(), {}, { signal: early.signal }), /Stopped in Orbit/);
    assert.deepEqual(before.requests, []);

    const during = new AbortController();
    const starting = fakeCodex();
    const api = fakeApi();
    await assert.rejects(
      runCodexSession(job(), {
        start: async () => {
          during.abort(new Error("A newer message replaced this one."));
          return starting.server;
        },
        api,
        folder,
        signal: during.signal,
      }),
      /newer message/,
    );
    assert.ok(!starting.requests.some((request) => request.method === "turn/start" || request.method === "thread/start"));
    assert.deepEqual(api.opened, []);
  });

  it("clears without resuming, so /clear works even when the old thread can't be loaded", async () => {
    const codex = fakeCodex({ resume: () => new RpcError("Codex is busy loading plugins", -32603) });
    const api = fakeApi({ messages: [{ id: "cmd", text: "/clear", images: [], composed: false }], through: 30, fresh: false });
    await run(codex, api, { sessionId: oldThread(), clearsThread: true });
    assert.deepEqual(api.opened, [true]);
    assert.deepEqual(
      codex.requests.map((request) => request.method),
      ["thread/start"],
    );
    assert.deepEqual(api.posts, [{ seq: 1, kind: "session", sessionId: codex.thread, through: 30, pending: true, promptHash: promptHash("Be Orbit.") }]);
  });

  it("records no instructions hash for a bare /compact, a typed command or instructions built from a failed lookup", async () => {
    const compacted = fakeCodex();
    const compactApi = fakeApi({ messages: [{ id: "cmd", text: "/compact", images: [], composed: false }], through: 5, fresh: false });
    await run(compacted, compactApi, { sessionId: oldThread() });
    assert.equal((compactApi.posts.find((post) => post.kind === "session") as { promptHash?: string }).promptHash, undefined);

    const typed = fakeCodex();
    const typedApi = fakeApi({ messages: [{ id: "cmd", text: "/review", images: [], composed: false }], through: 5, fresh: false });
    await run(typed, typedApi, { sessionId: oldThread() });
    assert.equal((typedApi.posts.find((post) => post.kind === "session") as { promptHash?: string }).promptHash, undefined);

    const shaky = fakeCodex();
    const shakyApi = fakeApi();
    await run(shaky, shakyApi, { request: { ...job().request, steady: false } });
    assert.equal((shakyApi.posts.find((post) => post.kind === "session") as { promptHash?: string }).promptHash, undefined);
  });

  it("tells Codex when an image couldn't be downloaded instead of failing the message", async () => {
    const codex = fakeCodex();
    const api = fakeApi({ messages: [{ id: "m", text: "Look", images: [{ fileId: "f9", name: "gone.png", mediaType: "image/png", url: "https://files.test/gone" }], composed: false }], through: 2, fresh: true });
    await runCodexSession(job(), { start: async () => codex.server, api, folder, fetchImpl: (async () => new Response("no", { status: 500 })) as typeof fetch });
    assert.deepEqual(codex.requests.find((request) => request.method === "turn/start")!.params.input, [
      { type: "text", text: "Look", text_elements: [] },
      { type: "text", text: "[Orbit note: the image gone.png couldn't be downloaded.]", text_elements: [] },
    ]);
  });

  it("answers only POST on the MCP endpoint", async () => {
    const mcp = await startOrbitMcp(TOOLS, async () => ({ content: "ok", isError: false }));
    assert.equal((await fetch(mcp.url, { headers: mcp.headers })).status, 405);
    assert.equal((await fetch(mcp.url)).status, 401);
    await mcp.close();
  });

  it("keeps a reported rules list within the column's limit, and drops a rule too big for a card instead of cutting it", () => {
    const big = Array.from({ length: 1_000 }, (_, index) => [`command-${index}`, "x".repeat(1_000)]);
    const kept = fitRules(big);
    assert.ok(Buffer.byteLength(JSON.stringify(kept)) <= 400_000);
    assert.ok(kept.length > 0 && kept.length < big.length);
    assert.deepEqual(kept, big.slice(0, kept.length));
    assert.deepEqual(cleanGranted([{ type: "codexRule", command: ["ok"] }, { type: "codexRule", command: ["x".repeat(2_001)] }, { type: "codexRule", command: Array(101).fill("a") }]), [
      { type: "codexRule", command: ["ok"] },
    ]);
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
    assert.deepEqual(written[0].params, { clientInfo: { name: "codex_cli_rs", title: "Orbit Agent", version: (written[0].params as { clientInfo: { version: string } }).clientInfo.version }, capabilities: { experimentalApi: false, requestAttestation: false } });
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
  let token: string;

  before(async () => {
    await resetDatabase();
    owner = await createUser("codex-owner@orbit.test", "Mark Ridgeon");
    await createCompany(owner, { name: "Acme Codex", domain: "acme-codex.test" });
    const paired = await pairMac(owner);
    auth = paired.auth;
    token = paired.token;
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
    assert.equal(state.rows[0].agent_session_id, codex.thread);

    const second = sendMessage(owner, { conversationId, message: "Thanks", model: "chatgpt/gpt-6.1-terra", reasoning: "medium", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const next = await claim();
    assert.equal(next.sessionId, codex.thread);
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
    assert.equal(next.sessionId, codex.thread);
    const gone = fakeCodex({ resume: (params) => new RpcError(`no rollout found for thread id ${String(params.threadId)}`, -32600) });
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
    assert.equal(state.rows[0].agent_session_id, gone.thread);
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
    await until(async () => (await getConversation(owner, job.conversationId)).messages.some((message) => message.actions.some((action) => action.id.startsWith("call_touch@"))), "the card", 400);
    const card = (await getConversation(owner, job.conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id.startsWith("call_touch@"))!;
    assert.equal(card.title, "Running a command: touch /etc/x");
    assert.ok(!card.lines.some((line) => /Always allow/.test(line)), "the rule note sits beside the button, not in the card");
    assert.deepEqual(card.agent!.granted, [{ type: "codexRule", command: ["touch", "/etc/x"] }]);
    await answerCard(owner, { conversationId: job.conversationId, id: card.id, approve: true, always: true });
    await finishCompanionJob(auth, job.id, await running);
    await turn;
    assert.deepEqual(answer, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/x"] } } });
    const rules = await getAdminPool().query<{ agent_rules: unknown[] }>("select agent_rules from crm.assistant_conversations where id = $1", [job.conversationId]);
    assert.deepEqual(rules.rows[0].agent_rules, []);
    const step = (await getConversation(owner, job.conversationId)).messages.find((message) => message.actions.some((action) => action.id === card.id))!;
    assert.ok(!step.tools.some((tool) => tool.id === "call_touch"), "the card replaces the step's tool chip");
  });

  async function chatGptTurn(message: string, scenario: Scenario, options: { conversationId?: string; codex?: FakeCodex; events?: AssistantEvent[]; fatal?: (error: unknown) => boolean } = {}) {
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const events = options.events ?? [];
    const turn = sendMessage(owner, { conversationId: options.conversationId, message, model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, (event) => events.push(event), {
      deadline: Date.now() + 60_000,
    });
    const job = await claim();
    const codex = options.codex ?? fakeCodex({ turns: [scenario] });
    const running = runCodexSession(job, { start: async () => codex.server, api: serverApi(job.id), folder, steerEveryMs: 50, retryMs: 10, fatal: options.fatal });
    running.catch(() => undefined);
    return { job, codex, turn, running, events };
  }

  async function finish(work: { job: CompanionJob; turn: Promise<unknown>; running: Promise<Awaited<ReturnType<typeof runCodexSession>>> }) {
    await finishCompanionJob(auth, work.job.id, await work.running);
    await work.turn;
  }

  const said = (text: string): Scenario => async (fake, turn) => {
    fake.item("completed", { type: "agentMessage", id: `msg_${randomUUID()}`, text });
    fake.finish(turn.id);
  };

  const inputText = (codex: FakeCodex) =>
    codex.requests
      .filter((request) => request.method === "turn/start")
      .flatMap((request) => (request.params.input as { text?: string }[]).map((part) => part.text ?? ""))
      .join("\n");

  it("keeps the chat's place after /clear: the next message starts a fresh thread and goes alone", async () => {
    const first = await chatGptTurn("Remember the word plum", said("Noted: plum."));
    await finish(first);
    const conversationId = first.job.conversationId;
    const clear = await chatGptTurn("/clear", said("unused"), { conversationId });
    await finish(clear);
    const cleared = await getAdminPool().query<{ agent_session_id: string; agent_session_pending: boolean }>("select agent_session_id, agent_session_pending from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(cleared.rows[0].agent_session_pending, true);
    assert.notEqual(cleared.rows[0].agent_session_id, first.codex.thread);
    const next = await chatGptTurn("What is two plus two?", said("Four."), { conversationId });
    assert.equal(next.job.sessionPending, true);
    await finish(next);
    assert.deepEqual(
      next.codex.requests.map((request) => request.method),
      ["thread/resume", "thread/start", "turn/start"],
    );
    const text = inputText(next.codex);
    assert.match(text, /What is two plus two\?/);
    assert.doesNotMatch(text, /plum/);
    const state = await getAdminPool().query<{ agent_session_id: string; agent_session_pending: boolean }>("select agent_session_id, agent_session_pending from crm.assistant_conversations where id = $1", [conversationId]);
    assert.deepEqual(state.rows[0], { agent_session_id: next.codex.thread, agent_session_pending: false });
  });

  it("sends Orbit's instructions again at the head of the next turn when they change, once", async () => {
    const first = await chatGptTurn("Hello", said("Hi."));
    await finish(first);
    const conversationId = first.job.conversationId;
    const stored = await getAdminPool().query<{ agent_prompt_hash: string }>("select agent_prompt_hash from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(stored.rows[0].agent_prompt_hash, promptHash(first.job.request.system));
    assert.doesNotMatch(inputText(first.codex), new RegExp(INSTRUCTIONS_CHANGED.slice(0, 20)));
    await getAdminPool().query("update crm.assistant_conversations set agent_prompt_hash = 'older' where id = $1", [conversationId]);
    const second = await chatGptTurn("Again", said("Yes."), { conversationId });
    await finish(second);
    const firstPart = (second.codex.requests.find((request) => request.method === "turn/start")!.params.input as { text: string }[])[0].text;
    assert.ok(firstPart.startsWith(INSTRUCTIONS_CHANGED));
    assert.ok(firstPart.includes(second.job.request.system));
    const third = await chatGptTurn("Once more", said("Sure."), { conversationId });
    await finish(third);
    assert.ok(!inputText(third.codex).includes(INSTRUCTIONS_CHANGED));
  });

  it("gives each job's forms their own cards even though Codex numbers its requests from zero every time", async () => {
    const form: Scenario = async (fake, turn) => {
      const answer = await fake.ask("mcpServer/elicitation/request", {
        threadId: fake.thread,
        turnId: turn.id,
        serverName: "linear",
        mode: "form",
        _meta: null,
        message: "Which team?",
        requestedSchema: { type: "object", properties: { team: { type: "string", enum: ["Core", "Web"], title: "Team" } } },
      });
      answers.push(answer);
      fake.finish(turn.id);
    };
    const answers: unknown[] = [];
    let conversationId: string | undefined;
    for (const team of ["Core", "Web"]) {
      const work = await chatGptTurn(`File it for ${team}`, form, { conversationId });
      conversationId = work.job.conversationId;
      let card: { id: string; lines: string[] } | undefined;
      await until(async () => {
        card = (await getConversation(owner, conversationId!)).messages.flatMap((message) => message.actions).find((action) => action.id.startsWith("elicitation:linear@") && action.status === "pending");
        return Boolean(card);
      }, "the form card", 400);
      assert.deepEqual(card!.lines, ["Which team?"]);
      await answerCard(owner, { conversationId, id: card!.id, approve: true, answers: { Team: team } });
      await finish(work);
    }
    assert.deepEqual(answers, [
      { action: "accept", content: { team: "Core" }, _meta: null },
      { action: "accept", content: { team: "Web" }, _meta: null },
    ]);
  });

  it("runs an approved write once for its call id, and refuses a different tool, a call without Codex's ids and an id from an earlier job", async () => {
    const args = { title: "Once only task", sendToClickUp: false };
    const outcomes: Record<string, unknown> = {};
    const approval = (itemId: string) => ({
      itemId,
      questions: [{ id: `mcp_tool_call_approval_${itemId}`, header: "h", question: "q", isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }],
    });
    const first = await chatGptTurn("Add the task once", async (fake, turn) => {
      fake.item("started", { type: "mcpToolCall", id: "call_once", server: "orbit", tool: "create_task", arguments: args, status: "inProgress" });
      outcomes.answer = await fake.ask("item/tool/requestUserInput", { threadId: fake.thread, turnId: turn.id, ...approval("call_once") });
      outcomes.first = await fake.callOrbit("call_once", "create_task", args);
      outcomes.again = await fake.callOrbit("call_once", "create_task", args);
      outcomes.otherTool = await fake.callOrbit("call_once", "archive_records", { companyIds: [randomUUID()] });
      const config = fake.requests.find((request) => request.method === "thread/start")!.params.config as Params;
      const bare = await fetch(String(config["mcp_servers.orbit.url"]), {
        method: "POST",
        headers: { "content-type": "application/json", ...(config["mcp_servers.orbit.http_headers"] as Record<string, string>) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "create_task", arguments: args } }),
      });
      outcomes.bare = ((await bare.json()) as { result: { content: { text: string }[] } }).result.content[0].text;
      fake.finish(turn.id);
    });
    await until(async () => (await getConversation(owner, first.job.conversationId)).messages.some((message) => message.actions.some((action) => action.id === "call_once" && action.status === "pending")), "the card", 400);
    await answerCard(owner, { conversationId: first.job.conversationId, id: "call_once", approve: true });
    await finish(first);
    assert.deepEqual(outcomes.answer, { answers: { mcp_tool_call_approval_call_once: { answers: [ALLOW] } } });
    assert.deepEqual(outcomes.again, outcomes.first);
    assert.match((outcomes.first as { text: string }).text, /"approved":"Approved at /);
    assert.deepEqual(outcomes.otherTool, { text: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    assert.equal(outcomes.bare, WRONG_THREAD);
    assert.equal((await listTasks(owner, { query: "Once only task" })).data.length, 1);

    const second = await chatGptTurn(
      "Add it again",
      async (fake, turn) => {
        fake.item("started", { type: "mcpToolCall", id: "call_once", server: "orbit", tool: "create_task", arguments: args, status: "inProgress" });
        outcomes.reused = await fake.ask("item/tool/requestUserInput", { threadId: fake.thread, turnId: turn.id, ...approval("call_once") });
        outcomes.reusedCall = await fake.callOrbit("call_once", "create_task", args);
        fake.finish(turn.id);
      },
      { conversationId: first.job.conversationId },
    );
    await finish(second);
    assert.deepEqual(outcomes.reused, { answers: { mcp_tool_call_approval_call_once: { answers: [CANCEL] } } });
    assert.deepEqual(outcomes.reusedCall, { text: JSON.stringify({ error: NEEDS_APPROVAL }), isError: true });
    assert.equal((await listTasks(owner, { query: "Once only task" })).data.length, 1);
  });

  it("steers a message sent in Orbit while Codex works into the running turn, and places it before the reply", async () => {
    const events: AssistantEvent[] = [];
    let conversationId = "";
    let steering: Promise<unknown> = Promise.resolve();
    const work = await chatGptTurn(
      "Look up Acme",
      async (fake, turn) => {
        fake.item("completed", { type: "agentMessage", id: "msg_first", text: "Looking." });
        steering = sendMessage(owner, { conversationId, message: "Also Beta", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false, steer: true }, () => undefined, { deadline: Date.now() + 30_000 });
        await until(() => fake.requests.some((request) => request.method === "turn/steer"), "the steer", 400);
        fake.item("completed", { type: "agentMessage", id: "msg_both", text: "Acme and Beta." });
        fake.finish(turn.id);
      },
      { events },
    );
    conversationId = work.job.conversationId;
    await finish(work);
    await steering;
    const steer = work.codex.requests.find((request) => request.method === "turn/steer")!;
    assert.match(JSON.stringify(steer.params.input), /Also Beta/);
    const saved = await getConversation(owner, conversationId);
    const order = saved.messages.map((message) => message.content);
    assert.ok(order.indexOf("Also Beta") > order.indexOf("Looking."));
    assert.ok(order.indexOf("Also Beta") < order.indexOf("Acme and Beta."));
    const row = await getAdminPool().query<{ steering: string | null }>("select steering from crm.assistant_messages where conversation_id = $1 and content = 'Also Beta'", [conversationId]);
    assert.equal(row.rows[0].steering, "folded");
  });

  it("stops Codex's turn when you press Stop while a card waits, and the next message isn't a catch-up", async () => {
    const fatal = (error: unknown) => error instanceof CrmError && (error.status === 409 || error.status === 404);
    const work = await chatGptTurn(
      "Ask me something",
      async (fake, turn) => {
        await fake.ask("item/tool/requestUserInput", {
          threadId: fake.thread,
          turnId: turn.id,
          itemId: "ask_1",
          questions: [{ id: "colour", header: "Colour", question: "Which colour?", isOther: true, isSecret: false, options: [{ label: "Red", description: "" }] }],
        });
        fake.item("completed", { type: "agentMessage", id: "msg_after_stop", text: "Carrying on." });
      },
      { fatal },
    );
    const conversationId = work.job.conversationId;
    await until(async () => (await getConversation(owner, conversationId)).messages.some((message) => message.actions.some((action) => action.id.startsWith("ask_1@") && action.status === "pending")), "the question", 400);
    await stopConversation(owner, conversationId);
    await work.turn;
    await assert.rejects(work.running, (error: unknown) => fatal(error));
    assert.ok(work.codex.requests.some((request) => request.method === "turn/interrupt"));
    const card = (await getConversation(owner, conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id.startsWith("ask_1@"))!;
    assert.equal(card.status, "expired");

    const next = await chatGptTurn("New question", said("Answer."), { conversationId });
    await finish(next);
    const text = inputText(next.codex);
    assert.match(text, /New question/);
    assert.doesNotMatch(text, /Earlier in this conversation/);
    assert.doesNotMatch(text, /Ask me something/);
  });

  it("keeps a chat's provider from what it ran on", async () => {
    const turn = sendMessage(owner, { message: "Hello Claude", model: "claude/claude-opus-5-5", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const job = await claim();
    const input = await companionInput(auth, job.id, false);
    await applyCompanionPosts(auth, job.id, [{ seq: 1, kind: "session", sessionId: "claude-session-1", through: input.through }]);
    await finishCompanionJob(auth, job.id, { model: null, usage: null, sources: [], cutOff: false, reply: "Hi." });
    await turn;
    const stored = await getAdminPool().query<{ agent_provider: string }>("select agent_provider from crm.assistant_conversations where id = $1", [job.conversationId]);
    assert.equal(stored.rows[0].agent_provider, "claude");
    assert.equal((await getConversation(owner, job.conversationId)).conversation.agentProvider, "claude");
    await assert.rejects(
      sendMessage(owner, { conversationId: job.conversationId, message: "To ChatGPT", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 30_000 }),
      /This chat uses Claude\. Start a new chat to use ChatGPT\./,
    );
  });

  it("keeps a ChatGPT chat stored on one of Orbit's old model ids on ChatGPT, refusing a send that would move it to Claude and queuing nothing", async () => {
    const conversationId = (
      await getAdminPool().query<{ id: string }>(
        "insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search, agent_provider) values ($1, $2, 'Old ChatGPT', 'gpt-6.1-sol', 'high', false, 'codex') returning id",
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;
    await assert.rejects(
      sendMessage(owner, { conversationId, message: "Still there?", model: "gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 30_000 }),
      (error: Error) => error.message === KEEPS_CHATGPT,
    );
    assert.equal((await getAdminPool().query("select 1 from crm.ai_companion_jobs where conversation_id = $1", [conversationId])).rowCount, 0);
    assert.equal((await getAdminPool().query("select 1 from crm.assistant_messages where conversation_id = $1", [conversationId])).rowCount, 0);
  });

  it("refuses Orbit Agent 2.4.0 and older with the update command, accepts 2.5.0, and refuses the accounts route without a token", async () => {
    await assert.rejects(requireCompanion(bearer(token, "2.0.1")), (error: unknown) => error instanceof CrmError && error.status === 426 && /orbit-agent --install/.test(error.message));
    await assert.rejects(requireCompanion(bearer(token, "2.4.0")), (error: unknown) => error instanceof CrmError && error.status === 426);
    assert.equal((await requireCompanion(bearer(token, "2.5.0"))).companionId, auth.companionId);
    const response = await postAccounts(new Request("https://orbit.test/api/companion/accounts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ codex: true }) }));
    assert.equal(response.status, 401);
  });

  it("changes only the accounts Orbit Agent could check, and lists, hides and forgets the Codex rules you remove", async () => {
    await saveAgentAccounts(auth, { claude: true, codex: true, codexApiKey: false });
    await saveAgentAccounts(auth, { codex: false, codexApiKey: true });
    assert.deepEqual((await listCompanions(owner))[0].accounts, { claude: true, codex: false, codexApiKey: true });
    await saveAgentAccounts(auth, { codex: true, codexApiKey: false, rules: [["touch", "/etc/x"], ["npm", "test"], [], [1]] as unknown as string[][] });
    assert.deepEqual((await listCompanions(owner))[0].rules, [
      { command: ["touch", "/etc/x"], removing: false },
      { command: ["npm", "test"], removing: false },
    ]);
    await removeAgentRule(owner, auth.companionId, ["touch", "/etc/x"]);
    await assert.rejects(removeAgentRule(owner, auth.companionId, ["rm", "-rf"]), /not found/i);
    assert.deepEqual((await listCompanions(owner))[0].rules, [
      { command: ["touch", "/etc/x"], removing: true },
      { command: ["npm", "test"], removing: false },
    ]);
    assert.deepEqual(await ruleRemovals(auth), [["touch", "/etc/x"]]);
    await saveAgentAccounts(auth, { rules: [["npm", "test"]] });
    assert.deepEqual(await ruleRemovals(auth), []);
    assert.deepEqual((await listCompanions(owner))[0].rules, [{ command: ["npm", "test"], removing: false }]);
  });

  it("offers Claude on a paired agent that hasn't reported its accounts, and hides a provider only when the agent says it's signed out", async () => {
    const other = await createUser("codex-unreported@orbit.test", "Una Reported");
    const paired = await pairMac(other);
    assert.deepEqual((await listCompanions(other))[0].accounts, {});
    assert.deepEqual(await connectedSources(other), ["claude"]);
    await saveAgentAccounts(paired.auth, { claude: false });
    assert.deepEqual(await connectedSources(other), []);
    await saveAgentAccounts(paired.auth, { codex: true });
    assert.deepEqual(await connectedSources(other), ["chatgpt"]);
  });

  it("waits for the next real message to resend changed instructions after a bare /compact", async () => {
    const first = await chatGptTurn("Hello compact", said("Hi."));
    await finish(first);
    const conversationId = first.job.conversationId;
    await getAdminPool().query("update crm.assistant_conversations set agent_prompt_hash = 'older' where id = $1", [conversationId]);
    const compact = await chatGptTurn("/compact", said("unused"), {
      conversationId,
      codex: fakeCodex({ compact: async (fake, turn) => fake.finish(turn.id) }),
    });
    await finish(compact);
    assert.ok(!compact.codex.requests.some((request) => request.method === "turn/start"), "a bare /compact runs no turn");
    const hash = await getAdminPool().query<{ agent_prompt_hash: string }>("select agent_prompt_hash from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(hash.rows[0].agent_prompt_hash, "older");
    const next = await chatGptTurn("Now a question", said("Answer."), { conversationId });
    await finish(next);
    assert.ok(inputText(next.codex).startsWith(INSTRUCTIONS_CHANGED));
  });

  it("neither resends instructions nor records their hash when the job's instructions came from a failed lookup", async () => {
    const first = await chatGptTurn("Hello steady", said("Hi."));
    await finish(first);
    const conversationId = first.job.conversationId;
    await getAdminPool().query("update crm.assistant_conversations set agent_prompt_hash = 'older' where id = $1", [conversationId]);
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const turn = sendMessage(owner, { conversationId, message: "Shaky", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const job = await claim();
    await getAdminPool().query("update crm.ai_companion_jobs set request = request || '{\"steady\": false}'::jsonb where id = $1", [job.id]);
    const codex = fakeCodex({ turns: [said("Fine.")] });
    await finishCompanionJob(auth, job.id, await runCodexSession({ ...job, request: { ...job.request, steady: false } }, { start: async () => codex.server, api: serverApi(job.id), folder, retryMs: 10 }));
    await turn;
    assert.ok(!inputText(codex).includes(INSTRUCTIONS_CHANGED));
    const hash = await getAdminPool().query<{ agent_prompt_hash: string }>("select agent_prompt_hash from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(hash.rows[0].agent_prompt_hash, "older");
  });

  it("marks a job whose latest message is a bare /clear so the agent clears without resuming", async () => {
    const first = await chatGptTurn("Before clear", said("Ok."));
    await finish(first);
    const conversationId = first.job.conversationId;
    const failing = fakeCodex({ resume: () => new RpcError("Codex is busy loading plugins", -32603) });
    const clear = await chatGptTurn("/clear", said("unused"), { conversationId, codex: failing });
    assert.equal(clear.job.clearsThread, true);
    await finish(clear);
    assert.deepEqual(
      failing.requests.map((request) => request.method),
      ["thread/start"],
    );
    const state = await getAdminPool().query<{ agent_session_id: string; agent_session_pending: boolean }>("select agent_session_id, agent_session_pending from crm.assistant_conversations where id = $1", [conversationId]);
    assert.deepEqual(state.rows[0], { agent_session_id: failing.thread, agent_session_pending: true });
    const next = await chatGptTurn("After clear", said("Fresh."), { conversationId });
    assert.equal(next.job.clearsThread, undefined);
    await finish(next);
    assert.doesNotMatch(inputText(next.codex), /Before clear/);
  });

  it("returns the approved change's result to a call with other arguments under its id, and never runs the new ones", async () => {
    const approved = { title: "Args approved task", sendToClickUp: false };
    const changed = { title: "Args changed task", sendToClickUp: false };
    let second: unknown;
    const work = await chatGptTurn("Add the args task", async (fake, turn) => {
      fake.item("started", { type: "mcpToolCall", id: "call_args", server: "orbit", tool: "create_task", arguments: approved, status: "inProgress" });
      await fake.ask("item/tool/requestUserInput", {
        threadId: fake.thread,
        turnId: turn.id,
        itemId: "call_args",
        questions: [{ id: "mcp_tool_call_approval_call_args", header: "h", question: "q", isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }],
      });
      const first = await fake.callOrbit("call_args", "create_task", approved);
      second = { first, changed: await fake.callOrbit("call_args", "create_task", changed) };
      fake.finish(turn.id);
    });
    await until(async () => (await getConversation(owner, work.job.conversationId)).messages.some((message) => message.actions.some((action) => action.id === "call_args" && action.status === "pending")), "the card", 400);
    await answerCard(owner, { conversationId: work.job.conversationId, id: "call_args", approve: true });
    await finish(work);
    const { first, changed: result } = second as { first: unknown; changed: unknown };
    assert.deepEqual(result, first);
    assert.equal((await listTasks(owner, { query: "Args approved task" })).data.length, 1);
    assert.equal((await listTasks(owner, { query: "Args changed task" })).data.length, 0);
  });

  it("expires a Codex job's waiting card when Orbit Agent starts again", async () => {
    let answer: unknown;
    const work = await chatGptTurn("Restart while waiting", async (fake, turn) => {
      fake.item("started", { type: "commandExecution", id: "call_restart", command: "ls", cwd: "/chat", status: "inProgress" });
      answer = await fake.ask("item/commandExecution/requestApproval", { threadId: fake.thread, turnId: turn.id, itemId: "call_restart", kind: "command", command: "ls", cwd: "/chat" });
      fake.finish(turn.id);
    });
    await until(async () => (await getConversation(owner, work.job.conversationId)).messages.some((message) => message.actions.some((action) => action.id.startsWith("call_restart@"))), "the card", 400);
    await startCompanion(auth);
    await work.turn;
    await work.running.catch(() => undefined);
    const card = (await getConversation(owner, work.job.conversationId)).messages.flatMap((message) => message.actions).find((action) => action.id.startsWith("call_restart@"))!;
    assert.equal(card.status, "expired");
    assert.ok(answer === undefined || JSON.stringify(answer) === JSON.stringify({ decision: "decline" }) || JSON.stringify(answer) === JSON.stringify({ decision: "cancel" }));
  });

  it("carries rules waiting to be removed over to a newly paired agent, and lists them as removing until a report leaves them out", async () => {
    await saveAgentAccounts(auth, { codex: true, rules: [["npm", "test"], ["git", "status"]] });
    await removeAgentRule(owner, auth.companionId, ["git", "status"]);
    assert.deepEqual((await listCompanions(owner))[0].rules, [
      { command: ["npm", "test"], removing: false },
      { command: ["git", "status"], removing: true },
    ]);
    const repaired = await pairMac(owner, "Mark's new Mac");
    assert.deepEqual(await ruleRemovals(repaired.auth), [["git", "status"]]);
    await saveAgentAccounts(repaired.auth, { codex: true, rules: [["npm", "test"]] });
    assert.deepEqual(await ruleRemovals(repaired.auth), []);
    auth = repaired.auth;
    token = repaired.token;
  });

  it("marks the instructions unsteady when the brand or Eclipse lookup falls back", async () => {
    const first = await chatGptTurn("Hello lookups", said("Hi."));
    await finish(first);
    const conversation = { ...(await getConversation(owner, first.job.conversationId)).conversation, id: first.job.conversationId } as unknown as Parameters<typeof promptFor>[1];
    assert.equal((await promptFor(owner, conversation)).steady, true);

    process.env.ECLIPSE_MCP_TOKEN = "ecl_pat_test";
    try {
      const failing = (async () => {
        throw new Error("Eclipse is down");
      }) as typeof fetch;
      assert.equal((await promptFor(owner, conversation, { fetchImpl: failing })).steady, false);
    } finally {
      delete process.env.ECLIPSE_MCP_TOKEN;
    }

    await getAdminPool().query("revoke select on crm.workspace_brands from authenticated");
    try {
      assert.equal((await promptFor(owner, conversation)).steady, false);
    } finally {
      await getAdminPool().query("grant select on crm.workspace_brands to authenticated");
    }
    assert.equal((await promptFor(owner, conversation)).steady, true);
  });

  it("doesn't resend instructions to the fresh thread after a /clear built on a failed lookup", async () => {
    const first = await chatGptTurn("Before shaky clear", said("Ok."));
    await finish(first);
    const conversationId = first.job.conversationId;
    await saveAgentAccounts(auth, { claude: true, codex: true });
    const turn = sendMessage(owner, { conversationId, message: "/clear", model: "chatgpt/gpt-6.1-sol", reasoning: "high", webSearch: false }, () => undefined, { deadline: Date.now() + 60_000 });
    const clear = await claim();
    assert.equal(clear.clearsThread, true);
    await getAdminPool().query("update crm.ai_companion_jobs set request = request || '{\"steady\": false}'::jsonb where id = $1", [clear.id]);
    const codex = fakeCodex();
    await finishCompanionJob(auth, clear.id, await runCodexSession({ ...clear, request: { ...clear.request, steady: false } }, { start: async () => codex.server, api: serverApi(clear.id), folder, retryMs: 10 }));
    await turn;
    const state = await getAdminPool().query<{ agent_session_pending: boolean; agent_prompt_hash: string | null }>("select agent_session_pending, agent_prompt_hash from crm.assistant_conversations where id = $1", [conversationId]);
    assert.deepEqual(state.rows[0], { agent_session_pending: true, agent_prompt_hash: null });
    const next = await chatGptTurn("After shaky clear", said("Fresh."), { conversationId });
    await finish(next);
    assert.ok(!inputText(next.codex).includes(INSTRUCTIONS_CHANGED));
    const after = await getAdminPool().query<{ agent_prompt_hash: string }>("select agent_prompt_hash from crm.assistant_conversations where id = $1", [conversationId]);
    assert.equal(after.rows[0].agent_prompt_hash, promptHash(next.job.request.system));
  });

  it("stores a rules report of many short parts within the column's limit, and counts the rules it left out", async () => {
    const rules = Array.from({ length: 1_000 }, (_, index) => [String(index), ...Array(99).fill("a")]);
    const accounts = await saveAgentAccounts(auth, { claude: true, codex: true, rules });
    assert.deepEqual(accounts, { claude: true, codex: true });
    const stored = await getAdminPool().query<{ size: number; count: number }>("select pg_column_size(codex_rules) as size, jsonb_array_length(codex_rules) as count from crm.ai_companions where id = $1", [auth.companionId]);
    assert.ok(stored.rows[0].size <= 500_000, `stored ${stored.rows[0].size} bytes`);
    const summary = (await listCompanions(owner)).find((companion) => companion.id === auth.companionId)!;
    assert.equal(summary.rules.length, stored.rows[0].count);
    assert.ok(summary.rules.length > 0 && summary.rules.length < rules.length);
    assert.equal(summary.rulesOmitted, rules.length - summary.rules.length);
    await saveAgentAccounts(auth, { rules: [["npm", "test"]] });
    assert.equal((await listCompanions(owner)).find((companion) => companion.id === auth.companionId)!.rulesOmitted, 0);
  });
});

describe("Codex review rules", () => {
  it("marks a waiting message as delivered only once Codex accepts the turn that carries it", async () => {
    const api = fakeApi();
    const codex = fakeCodex({
      turns: [
        async (fake, turn) => {
          api.steerQueue.push({ id: "11111111-1111-4111-8111-111111111111", text: "Also Beta", images: [], composed: true });
          await until(() => api.steerQueue.length === 0, "the steer to be read");
          fake.finish(turn.id);
        },
      ],
    });
    const request = codex.server.request;
    let starts = 0;
    codex.server.request = async <T,>(method: string, params: unknown): Promise<T> => {
      if (method === "turn/steer") throw new RpcError("no active turn to steer", -32600);
      if (method === "turn/start" && ++starts === 2) throw new RpcError("Input too large.", -32600);
      return request<T>(method, params);
    };
    await assert.rejects(run(codex, api), /Input too large/);
    assert.deepEqual(
      api.posts.filter((post) => post.kind === "steered"),
      [],
      "a refused turn leaves the message waiting for the next job",
    );

    const accepted = fakeApi();
    const ok = fakeCodex({
      turns: [
        async (fake, turn) => {
          accepted.steerQueue.push(
            { id: "22222222-2222-4222-8222-222222222222", text: "One", images: [], composed: true },
            { id: "33333333-3333-4333-8333-333333333333", text: "Two", images: [], composed: true },
          );
          await until(() => accepted.steerQueue.length === 0, "the steers to be read");
          fake.finish(turn.id);
        },
      ],
    });
    const okRequest = ok.server.request;
    ok.server.request = async <T,>(method: string, params: unknown): Promise<T> => {
      if (method === "turn/steer") throw new RpcError("no active turn to steer", -32600);
      return okRequest<T>(method, params);
    };
    await run(ok, accepted);
    assert.deepEqual(
      accepted.posts.filter((post) => post.kind === "steered").map((post) => (post as { id: string }).id),
      ["22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"],
    );
  });

  it("runs a command after a lost thread without a turn on the history alone", async () => {
    const history = { id: "ctx", text: "Earlier in this conversation:\n<conversation>\n<user>\nPlan it\n</user>\n</conversation>", images: [], composed: true, query: false as const };
    const typed = fakeCodex();
    const typedApi = fakeApi({ messages: [history, { id: "cmd", text: "/review", images: [], composed: false }], through: 6, fresh: true });
    await run(typed, typedApi);
    const turns = typed.requests.filter((request) => request.method === "turn/start");
    assert.equal(turns.length, 1, "the history goes with the command in one turn");
    assert.deepEqual(turns[0].params.input, [
      { type: "text", text: history.text, text_elements: [] },
      { type: "text", text: "/review", text_elements: [] },
    ]);

    const compacted = fakeCodex();
    const compactApi = fakeApi({ messages: [history, { id: "cmd", text: "/compact", images: [], composed: false }], through: 6, fresh: true });
    await run(compacted, compactApi);
    assert.ok(!compacted.requests.some((request) => ["turn/start", "thread/compact/start", "thread/start"].includes(request.method)), "nothing to compact on a lost thread");
    assert.deepEqual(compactApi.posts, [], "the history waits for the next message");

    const steered = fakeCodex();
    const steerApi = fakeApi({ messages: [history, { id: "cmd", text: "/compact", images: [], composed: false }], through: 6, fresh: true });
    steerApi.steerQueue.push({ id: "44444444-4444-4444-8444-444444444444", text: "And then?", images: [], composed: true });
    await run(steered, steerApi);
    const steerTurn = steered.requests.find((request) => request.method === "turn/start")!;
    assert.ok(steered.requests.findIndex((request) => request.method === "thread/start") < steered.requests.indexOf(steerTurn), "a thread is started first");
    assert.equal(steerTurn.params.threadId, steered.thread);
    assert.ok(steerTurn.params.threadId);
    assert.deepEqual(steerTurn.params.input, [
      { type: "text", text: history.text, text_elements: [] },
      { type: "text", text: "And then?", text_elements: [] },
    ]);
    assert.deepEqual(
      steerApi.posts.filter((post) => post.kind === "session").map((post) => (post as { sessionId: string; through: number }).through),
      [6],
    );

    const cleared = fakeCodex();
    const clearApi = fakeApi({ messages: [history, { id: "cmd", text: "/clear", images: [], composed: false }], through: 6, fresh: true });
    await run(cleared, clearApi);
    assert.ok(!cleared.requests.some((request) => request.method === "turn/start"));
    assert.equal(cleared.requests.filter((request) => request.method === "thread/start").length, 1);
  });

  it("stops waiting for a Codex that never finishes starting when the job is stopped", async () => {
    const stop = new AbortController();
    let closed = false;
    const late = fakeCodex();
    let hand: (server: AppServer) => void = () => undefined;
    const starting = new Promise<AppServer>((resolve) => {
      hand = resolve;
    });
    const session = runCodexSession(job(), { start: () => starting, api: fakeApi(), folder, signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    stop.abort(new Error("Stopped in Orbit."));
    await assert.rejects(session, /Stopped in Orbit/);
    hand({ ...late.server, close: () => void (closed = true) });
    await until(() => closed, "the late Codex to be closed");
  });

  it("keeps a generated image out of the step's saved result", () => {
    const image = "iVBORw0KGgo".repeat(100_000);
    const result = resultOf({ id: "ig1", type: "imageGeneration", status: "completed", revisedPrompt: "A red bus", savedPath: "/tmp/bus.png", result: image });
    assert.ok(!result.content.includes(image.slice(0, 50)));
    assert.deepEqual(JSON.parse(result.content), { status: "completed", revisedPrompt: "A red bus", savedPath: "/tmp/bus.png" });
    assert.equal(result.isError, false);
  });
});
