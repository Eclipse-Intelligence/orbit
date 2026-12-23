import type { CanUseTool, Options, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type * as AgentSdk from "@anthropic-ai/claude-agent-sdk";
import { CHECK_IN_HOOK_SECONDS, CHECK_IN_UNANSWERED, CHECK_IN_WAIT_MS, STOPPED_IN_ORBIT, StoppedInOrbit, beforeDeadline, createCheckIn, createWorkClock, holding, stopIfStopped, type WorkClock } from "./check-in";
import { createBackground, type ReadOutput } from "./background";
import { readOnlyCommand } from "./read-only";
import { imageBlock, savedFile, type ConvertImage, type ImageBlock, type TextBlock } from "./images";
import { createOutbox, type Outbox } from "./outbox";
import type {
  CompanionCall,
  CompanionDecision,
  CompanionEnding,
  CompanionInput,
  CompanionJob,
  CompanionMessage,
  CompanionPermission,
  CompanionPost,
  CompanionSource,
  CompanionSteer,
  CompanionToolResult,
  CompanionWait,
  GrantedPermission,
  StepCall,
} from "./protocol";
import { NOTHING_TO_DO, claudeGrants, failureReply, yoloAllows } from "./protocol";
import { inputProblem, shapeFor } from "./schema";

export type Sdk = Pick<typeof AgentSdk, "query" | "createSdkMcpServer" | "tool">;

export type SessionApi = {
  open: (sessionFound: boolean) => Promise<CompanionInput>;
  steps: (posts: CompanionPost[]) => Promise<unknown>;
  permission: (permission: CompanionPermission) => Promise<CompanionWait>;
  wait: (toolUseId: string) => Promise<CompanionWait>;
  tool: (call: CompanionCall) => Promise<CompanionToolResult>;
  steers?: () => Promise<CompanionSteer[]>;
  interruptAt?: () => string | null;
};

export type SessionDeps = {
  sdk: Sdk;
  api: SessionApi;
  folder: string;
  sessionExists: (sessionId: string) => Promise<boolean>;
  onRejected?: (what: string) => void;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  fatal?: (error: unknown) => boolean;
  onTool?: (name: string) => void;
  onDraft?: (text: string) => void;
  steerEveryMs?: number;
  retryMs?: number;
  fetchImpl?: typeof fetch;
  convert?: ConvertImage | null;
  outbox?: { partChars?: number; batchBytes?: number };
  clock?: WorkClock;
  checkInWaitMs?: number;
  backgroundPostMs?: number;
  outputEveryMs?: number;
  foregroundAfterMs?: number;
  foregroundRetryMs?: number;
  settleMs?: number;
};

export type SessionEnding = CompanionEnding & { reply: string | null };

const SERVER = "orbit";
const PREFIX = `mcp__${SERVER}__`;
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "LS", "NotebookRead", "WebFetch", "WebSearch", "TodoWrite", "BashOutput", "ToolSearch"];
export const READ_ONLY_COMMANDS = ["cat", "head", "tail", "grep", "jq", "ls", "wc", "stat", "pwd"].map((command) => `Bash(${command}:*)`);

export function readsFreely(toolName: string, webSearch: boolean) {
  if (toolName === "WebSearch") return webSearch;
  return READ_ONLY_TOOLS.includes(toolName);
}
const STEER_EVERY_MS = 3_000;
const RETRY_MS = 2_000;
const TOOL_USE_KEY = "claudecode/toolUseId";
export const FOREGROUND_AFTER_MS = 20_000;
export const SETTLE_MS = 20_000;
export const FOREGROUND_RETRY_MS = 30_000;
const FOREGROUND_RETRY_MAX_MS = 300_000;
const BLOCKING_TOOLS = new Set(["Bash", "Agent", "Task"]);

export const CLAUDE_WORK_NOTE = `

# Long work
Run anything that takes more than a couple of minutes in the background: Bash with run_in_background, or an Agent in the background. Never block waiting on it: no sleep loops and no blocking waits. You stay in the chat while it runs and hear when it finishes. The user's messages reach you while you work and never stop you or your background work. Answer them straight away.`;

type ControlledQuery = Partial<Pick<Query, "interrupt" | "backgroundTasks">> & { getTaskOutput?: ReadOutput };

export const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

function addUsage(total: Record<string, unknown> | null, next: Record<string, unknown> | null) {
  if (!total || !next) return next ?? total;
  const sum: Record<string, unknown> = { ...total };
  for (const [key, value] of Object.entries(next)) {
    const before = sum[key];
    sum[key] = typeof value === "number" && typeof before === "number" ? before + value : (before ?? value);
  }
  return sum;
}

export function cleanEnv(env: Record<string, string | undefined>) {
  const copy: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !STRIPPED_ENV.includes(key)) copy[key] = value;
  }
  return copy;
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const block = part as { type?: unknown; text?: unknown };
      if (typeof block.text === "string") return block.text;
      return block.type === "image" ? "[image]" : "";
    })
    .join("");
}

export function collectSources(value: unknown, into: Map<string, CompanionSource>, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6 || into.size >= 30) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSources(item, into, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.url === "string" && /^https?:\/\//.test(record.url) && !into.has(record.url)) {
    into.set(record.url, { url: record.url, title: typeof record.title === "string" ? record.title : null });
  }
  for (const nested of Object.values(record)) collectSources(nested, into, depth + 1);
}

function echoedIds(message: unknown) {
  const ids = (message as { user_message_uuids?: unknown }).user_message_uuids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function permissionRules(granted: GrantedPermission[]) {
  return granted.flatMap((entry) =>
    entry.type === "addRules" ? entry.rules.map((rule) => (rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName)) : [],
  );
}

export function grantedFromSuggestions(suggestions: PermissionUpdate[] | undefined): GrantedPermission[] {
  return (suggestions ?? []).flatMap((entry): GrantedPermission[] => {
    if (entry.type === "addRules" && entry.behavior === "allow" && entry.rules.length > 0) return [{ type: "addRules", rules: entry.rules, behavior: "allow" }];
    if (entry.type === "addDirectories" && entry.directories.length > 0) return [{ type: "addDirectories", directories: entry.directories }];
    if (entry.type === "setMode" && entry.mode === "acceptEdits") return [{ type: "setMode", mode: "acceptEdits" }];
    return [];
  });
}

function sdkUpdates(granted: GrantedPermission[]): PermissionUpdate[] {
  return claudeGrants(granted).map((entry): PermissionUpdate => {
    if (entry.type === "addRules") return { type: "addRules", rules: entry.rules, behavior: "allow", destination: "session" };
    if (entry.type === "addDirectories") return { type: "addDirectories", directories: entry.directories, destination: "session" };
    return { type: "setMode", mode: entry.mode, destination: "session" };
  });
}

function inbox() {
  const queue: SDKUserMessage[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  async function* messages(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = null;
    }
  }
  return {
    messages,
    push(message: SDKUserMessage) {
      if (closed) return false;
      queue.push(message);
      wake?.();
      return true;
    },
    close() {
      closed = true;
      wake?.();
    },
    get closed() {
      return closed;
    },
  };
}

async function userMessage(message: CompanionMessage, folder: string, deps: Pick<SessionDeps, "fetchImpl" | "convert">): Promise<SDKUserMessage> {
  const blocks: (TextBlock | ImageBlock)[] = [];
  for (const image of message.images) blocks.push(await imageBlock(image, folder, deps));
  for (const file of message.files ?? []) blocks.push(await savedFile(file, folder, deps));
  const content = blocks.length > 0 ? [{ type: "text" as const, text: message.text }, ...blocks] : message.text;
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    uuid: message.id as SDKUserMessage["uuid"],
    ...(message.composed ? { client_composed: true as const } : {}),
    ...(message.query === false ? { shouldQuery: false } : {}),
  };
}

function statusOf(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

export function transient(error: unknown) {
  const status = statusOf(error);
  return status === undefined || status === 0 || status === 429 || status >= 500;
}

export function rejected(error: unknown) {
  const status = statusOf(error);
  return status === 400 || status === 413 || status === 422;
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export async function retrying<T>(work: () => Promise<T>, deps: { signal: AbortSignal; fatal: (error: unknown) => boolean; retryMs: number }): Promise<T> {
  for (;;) {
    try {
      return await work();
    } catch (error) {
      if (deps.fatal(error) || deps.signal.aborted || !transient(error)) throw error;
      await wait(deps.retryMs, deps.signal);
      if (deps.signal.aborted) throw error;
    }
  }
}

function toPermissionResult(decision: CompanionDecision, input: Record<string, unknown>, toolUseID: string): PermissionResult {
  if (decision.behavior === "deny") return { behavior: "deny", message: decision.message, toolUseID };
  const granted = decision.granted ?? [];
  return {
    behavior: "allow",
    updatedInput: decision.updatedInput ?? input,
    toolUseID,
    ...(granted.length > 0 ? { updatedPermissions: sdkUpdates(granted), decisionClassification: "user_permanent" as const } : {}),
  };
}

export async function runSession(job: CompanionJob, deps: SessionDeps): Promise<SessionEnding> {
  const { request } = job;
  const abort = new AbortController();
  if (deps.signal?.aborted) abort.abort(deps.signal.reason);
  else deps.signal?.addEventListener("abort", () => abort.abort(deps.signal?.reason), { once: true });
  const fatal = deps.fatal ?? (() => false);
  const retryMs = deps.retryMs ?? RETRY_MS;
  const guard = { signal: abort.signal, fatal, retryMs };

  const sessionFound = job.sessionId ? await deps.sessionExists(job.sessionId).catch(() => false) : false;
  if (abort.signal.aborted) throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error("Stopped.");
  const input = await retrying(() => deps.api.open(sessionFound), guard);
  if (input.messages.length === 0 && job.taskRun) throw new Error(NOTHING_TO_DO);
  if (input.messages.length === 0) return { model: null, usage: null, sources: [], cutOff: false, reply: null };

  const clock = deps.clock ?? createWorkClock();
  const decide = async (permission: CompanionPermission) => {
    let { decision } = await retrying(() => deps.api.permission(permission), guard);
    while (!decision) {
      stopIfStopped(abort.signal);
      ({ decision } = await retrying(() => deps.api.wait(permission.toolUseId), guard));
    }
    return decision;
  };
  const checkIn = createCheckIn({
    jobId: job.id,
    afterMs: request.checkInAfterMs,
    clock,
    ask: async (permission) => {
      await outbox.flush();
      return decide(permission);
    },
  });

  const outbox: Outbox = createOutbox({
    send: (posts) => deps.api.steps(posts),
    fatal,
    rejected,
    onRejected: (post) => deps.onRejected?.(`Orbit refused a ${post.kind} it was sent, so it saved a note instead.`),
    onFatal: () => abort.abort(),
    signal: abort.signal,
    ...deps.outbox,
  });

  const writes = new Set(request.tools.filter((tool) => tool.write).map((tool) => tool.name));
  const server = deps.sdk.createSdkMcpServer({
    name: SERVER,
    version: "2.0.0",
    tools: request.tools.map((definition) =>
      deps.sdk.tool(definition.name, definition.description, shapeFor(definition.parameters), async (args, extra) => {
        const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
        const toolUseId = typeof meta?.[TOOL_USE_KEY] === "string" ? (meta[TOOL_USE_KEY] as string) : "";
        deps.onTool?.(definition.name);
        const result = await retrying(() => deps.api.tool({ id: toolUseId, name: definition.name, arguments: JSON.stringify(args ?? {}) }), guard);
        return { content: [{ type: "text" as const, text: result.content }], isError: result.isError };
      }),
    ),
  });
  const orbit = { ...server, tools: [...writes].map((name) => ({ name, permission_policy: "always_ask" as const })) };
  const definitions = new Map(request.tools.map((definition) => [`${PREFIX}${definition.name}`, definition]));

  const cardWaits = new Set<string>();
  const approvedAt = new Map<string, number>();

  const canUseTool: CanUseTool = async (toolName, toolInput, options) => {
    const ours = !options.mcpServer || (options.mcpServer.name === SERVER && options.mcpServer.source === "sdk");
    const definition = ours ? definitions.get(toolName) : undefined;
    const problem = definition ? inputProblem(definition, toolInput) : null;
    if (problem) return { behavior: "deny", message: problem, toolUseID: options.toolUseID };
    const orbitCall = toolName.startsWith(PREFIX) && ours;
    if (yoloAllows(request, { toolName, orbit: orbitCall })) return { behavior: "allow", updatedInput: toolInput, toolUseID: options.toolUseID };
    if (!options.mcpServer && (readsFreely(toolName, request.webSearch) || (toolName === "Bash" && readOnlyCommand(toolInput.command)))) return { behavior: "allow", updatedInput: toolInput, toolUseID: options.toolUseID };
    try {
      await outbox.flush();
      const permission: CompanionPermission = {
        toolUseId: options.toolUseID,
        toolName,
        input: toolInput,
        title: options.title,
        displayName: options.displayName,
        description: options.description,
        decisionReason: options.decisionReason,
        blockedPath: options.blockedPath,
        granted: options.suppressAlwaysAllowRule ? [] : grantedFromSuggestions(options.suggestions),
        orbit: orbitCall,
        subagent: Boolean(options.agentID),
      };
      cardWaits.add(options.toolUseID);
      const decision = await holding(clock, () => decide(permission)).finally(() => {
        cardWaits.delete(options.toolUseID);
        approvedAt.set(options.toolUseID, Date.now());
      });
      return toPermissionResult(decision, toolInput, options.toolUseID);
    } catch (error) {
      if (fatal(error) || abort.signal.aborted) {
        abort.abort();
        return { behavior: "deny", message: "Orbit stopped this.", interrupt: true, toolUseID: options.toolUseID };
      }
      deps.onRejected?.("Orbit couldn't show a permission request, so it was declined.");
      return { behavior: "deny", message: "Orbit couldn't show this request to the user, so nothing ran. Try again or ask the user.", toolUseID: options.toolUseID };
    }
  };

  const pause = async () => {
    try {
      const going = await beforeDeadline<boolean | null>(checkIn.pass(), deps.checkInWaitMs ?? CHECK_IN_WAIT_MS, () => null);
      if (going === null) {
        abort.abort(new Error(CHECK_IN_UNANSWERED));
        return { continue: false, stopReason: CHECK_IN_UNANSWERED };
      }
      if (going) return {};
    } catch (error) {
      if (!fatal(error) && !abort.signal.aborted) return {};
    }
    abort.abort(new StoppedInOrbit());
    return { continue: false, stopReason: STOPPED_IN_ORBIT };
  };

  const granted = claudeGrants(request.granted ?? []);
  const web = request.webSearch ? [] : ["WebSearch"];
  const options: Options = {
    model: request.model,
    effort: request.effort,
    systemPrompt: { type: "preset", preset: "claude_code", append: `${request.system}${CLAUDE_WORK_NOTE}` },
    cwd: deps.folder,
    ...(sessionFound && job.sessionId ? { resume: job.sessionId } : {}),
    mcpServers: { [SERVER]: orbit },
    allowedTools: [
      ...request.tools.filter((tool) => !tool.write).map((tool) => `${PREFIX}${tool.name}`),
      ...READ_ONLY_TOOLS.filter((tool) => readsFreely(tool, request.webSearch)),
      ...READ_ONLY_COMMANDS,
      ...permissionRules(granted),
    ],
    disallowedTools: web,
    permissionMode: granted.some((entry) => entry.type === "setMode") ? "acceptEdits" : "default",
    additionalDirectories: granted.flatMap((entry) => (entry.type === "addDirectories" ? entry.directories : [])),
    canUseTool,
    ...(request.checkInAfterMs ? { hooks: { PreToolUse: [{ hooks: [pause], timeout: CHECK_IN_HOOK_SECONDS }] } } : {}),
    includePartialMessages: true,
    agentProgressSummaries: true,
    perTaskStopAffordance: true,
    extraArgs: { "replay-user-messages": null },
    env: { ...cleanEnv(deps.env), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" },
    abortController: abort,
  };

  const queue = inbox();
  for (const message of input.messages) queue.push(await userMessage(message, deps.folder, deps));

  const steps = new Map<string, { text: string; calls: StepCall[] }>();
  const webCalls = new Set<string>();
  const sources = new Map<string, CompanionSource>();
  const pushed = new Set<string>();
  const folded = new Set<string>(input.messages.map((message) => message.id));
  const unanswered = new Set<string>(input.messages.map((message) => message.id));
  const lastSent = input.messages.at(-1)?.id ?? null;
  const foreground = new Map<string, number>();
  const backgrounding = new Set<string>();
  const retryAt = new Map<string, { at: number; wait: number }>();
  let sessionId: string | null = null;
  let model: string | null = null;
  let usage: Record<string, unknown> | null = null;
  let failure: string | null = null;
  let cutOff = false;
  let turnCut = false;
  let wrote = false;
  let outputs = 0;
  let draft = "";
  let turning = true;
  let queuedTurns = 0;
  let interrupting = false;
  let interruptSeen: string | null | undefined;
  let sessionState: string | null = null;
  let replied = false;
  let settle: ReturnType<typeof setTimeout> | null = null;

  const fold = (ids: string[]) => {
    for (const id of ids) {
      if (!pushed.has(id) || folded.has(id)) continue;
      folded.add(id);
      outbox.push({ kind: "steered", id });
    }
  };

  abort.signal.addEventListener("abort", () => queue.close(), { once: true });
  const stream = deps.sdk.query({ prompt: queue.messages(), options });
  const control = stream as unknown as ControlledQuery;

  const unsettle = () => {
    if (settle) clearTimeout(settle);
    settle = null;
  };
  const idle = () => !turning && queuedTurns === 0 && unanswered.size === 0 && background.size === 0;
  const sessionBusy = () => sessionState === "running" || sessionState === "requires_action";
  const maybeClose = () => {
    if (queue.closed) return;
    if (!idle()) {
      unsettle();
      return;
    }
    if (!background.seen) {
      queue.close();
      return;
    }
    if (sessionBusy()) {
      unsettle();
      return;
    }
    settle ??= setTimeout(() => {
      settle = null;
      if (idle() && !sessionBusy()) queue.close();
    }, deps.settleMs ?? SETTLE_MS);
  };
  const background = createBackground({
    post: (work) => outbox.push({ kind: "background", ...work }),
    replying: () => turning,
    onChange: () => maybeClose(),
    readOutput: (taskId) => (typeof control.getTaskOutput === "function" ? control.getTaskOutput(taskId) : Promise.resolve(undefined)),
    postEveryMs: deps.backgroundPostMs,
    outputEveryMs: deps.outputEveryMs,
  });
  const setTurning = (value: boolean) => {
    if (turning === value) return;
    turning = value;
    if (value) unsettle();
    background.touch();
  };

  const interruptIfAsked = () => {
    const asked = deps.api.interruptAt?.() ?? null;
    if (interruptSeen === undefined) {
      interruptSeen = asked;
      return;
    }
    if (!asked || asked === interruptSeen) return;
    interruptSeen = asked;
    if (!turning || typeof control.interrupt !== "function") return;
    interrupting = true;
    control.interrupt().catch(() => {
      interrupting = false;
    });
  };

  const freeBlockedTurn = () => {
    if (typeof control.backgroundTasks !== "function" || ![...pushed].some((id) => !folded.has(id))) return;
    const now = Date.now();
    for (const [id, since] of foreground) {
      if (cardWaits.has(id) || backgrounding.has(id) || (retryAt.get(id)?.at ?? 0) > now) continue;
      if (now - Math.max(since, approvedAt.get(id) ?? 0) < (deps.foregroundAfterMs ?? FOREGROUND_AFTER_MS)) continue;
      backgrounding.add(id);
      control.backgroundTasks(id).then(
        (moved) => {
          backgrounding.delete(id);
          if (moved) {
            foreground.delete(id);
            return;
          }
          const wait = Math.min((retryAt.get(id)?.wait ?? (deps.foregroundRetryMs ?? FOREGROUND_RETRY_MS) / 2) * 2, FOREGROUND_RETRY_MAX_MS);
          retryAt.set(id, { at: Date.now() + wait, wait });
        },
        () => {
          backgrounding.delete(id);
          foreground.delete(id);
        },
      );
    }
  };

  let polling = false;
  const poll = async () => {
    if (!deps.api.steers || queue.closed || polling) return;
    polling = true;
    try {
      for (const steer of await deps.api.steers()) {
        if (pushed.has(steer.id) || queue.closed) continue;
        pushed.add(steer.id);
        const message = await userMessage({ ...steer, composed: true }, deps.folder, deps);
        if (queue.closed) continue;
        if (!turning) unanswered.add(steer.id);
        setTurning(true);
        queue.push(message);
      }
      interruptIfAsked();
      freeBlockedTurn();
    } catch {
      return;
    } finally {
      polling = false;
    }
  };
  const timer = deps.api.steers ? setInterval(() => void poll(), deps.steerEveryMs ?? STEER_EVERY_MS) : null;

  let crashed: unknown = null;
  try {
    for await (const message of stream as AsyncIterable<SDKMessage>) {
      const lifecycle = message as { type: string; command_uuid?: unknown; state?: unknown };
      if (lifecycle.type === "command_lifecycle") {
        if (lifecycle.state === "started" && typeof lifecycle.command_uuid === "string") {
          setTurning(true);
          fold([lifecycle.command_uuid]);
        }
      } else if (message.type === "system" && message.subtype === "init") {
        if (message.session_id && message.session_id !== sessionId) {
          sessionId = message.session_id;
          outbox.push({ kind: "session", sessionId, through: input.through });
        }
      } else if (message.type === "system" && message.subtype === "session_state_changed") {
        sessionState = message.state;
        if (sessionBusy()) unsettle();
        else if (background.seen && idle() && !queue.closed) queue.close();
      } else if (message.type === "system" && message.subtype === "background_tasks_changed") {
        background.replace(Array.isArray(message.tasks) ? message.tasks : []);
      } else if (message.type === "system" && message.subtype === "task_started") {
        background.started(message);
      } else if (message.type === "system" && message.subtype === "task_progress") {
        background.progress(message);
      } else if (message.type === "system" && message.subtype === "task_notification") {
        background.ended(message.task_id);
      } else if (message.type === "stream_event") {
        if (message.parent_tool_use_id) continue;
        setTurning(true);
        const event = message.event as { type?: string; delta?: { type?: string; text?: string } };
        if (event.type === "message_start") draft = "";
        else if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
          draft += event.delta.text;
          deps.onDraft?.(draft);
        }
      } else if (message.type === "assistant") {
        if (message.parent_tool_use_id) continue;
        setTurning(true);
        fold(echoedIds(message));
        const id = message.message.id ?? message.uuid;
        const step = steps.get(id) ?? { text: "", calls: [] };
        steps.set(id, step);
        model = message.message.model ?? model;
        if (message.error === "max_output_tokens") turnCut = true;
        let changed = false;
        for (const block of message.message.content ?? []) {
          if (block.type === "text" && block.text) {
            step.text = step.text ? `${step.text}\n\n${block.text}` : block.text;
            changed = true;
            wrote = true;
          } else if (block.type === "tool_use" && !step.calls.some((call) => call.id === block.id)) {
            step.calls.push({ id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> });
            if (block.name === "WebSearch") webCalls.add(block.id);
            if (BLOCKING_TOOLS.has(block.name) && (block.input as { run_in_background?: unknown } | undefined)?.run_in_background !== true) foreground.set(block.id, Date.now());
            changed = true;
          }
        }
        if (changed) outbox.push({ kind: "step", key: id, text: step.text, calls: step.calls });
      } else if (message.type === "user") {
        if (message.parent_tool_use_id) continue;
        if ((message as { isReplay?: boolean }).isReplay && typeof message.uuid === "string") fold([message.uuid]);
        const content = message.message.content;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          if (block.type !== "tool_result") continue;
          foreground.delete(block.tool_use_id);
          if (webCalls.has(block.tool_use_id)) collectSources(message.tool_use_result, sources);
          const name = [...steps.values()].flatMap((step) => step.calls).find((call) => call.id === block.tool_use_id)?.name ?? "tool";
          outbox.push({ kind: "result", key: block.tool_use_id, name, content: text(block.content), isError: block.is_error === true });
        }
      } else if (message.type === "result") {
        fold(echoedIds(message));
        const stopped = interrupting;
        interrupting = false;
        usage = addUsage(usage, (message.usage as unknown as Record<string, unknown>) ?? null);
        cutOff = turnCut || message.stop_reason === "max_tokens";
        turnCut = false;
        failure = null;
        if (stopped) cutOff = false;
        else if (message.subtype !== "success") failure = message.errors.join(" ") || "Claude Code stopped before finishing.";
        else if (message.is_error && !cutOff) failure = message.result || "Claude Code couldn't answer.";
        else if (!wrote && message.result) outbox.push({ kind: "step", key: `output-${job.id}-${++outputs}`, text: message.result, calls: [] });
        wrote = false;
        if (failure && replied) {
          outbox.push({ kind: "step", key: `output-${job.id}-${++outputs}`, text: failureReply(failure), calls: [] });
          failure = null;
        } else if (!failure && !stopped) replied = true;
        const answered = echoedIds(message);
        if (answered.length === 0) {
          const oldest = unanswered.values().next();
          if (!oldest.done) unanswered.delete(oldest.value);
        }
        for (const id of answered) unanswered.delete(id);
        if (stopped || (lastSent && answered.includes(lastSent))) unanswered.clear();
        const queued = (message as { queued_turn_count?: unknown }).queued_turn_count;
        queuedTurns = typeof queued === "number" && queued > 0 ? queued : 0;
        foreground.clear();
        retryAt.clear();
        setTurning(false);
        maybeClose();
      }
    }
  } catch (error) {
    crashed = error;
  } finally {
    if (timer) clearInterval(timer);
    unsettle();
    background.stop();
    if (!deps.clock) clock.stop();
    queue.close();
  }
  if (!abort.signal.aborted) await outbox.flush().catch((error: unknown) => (crashed ??= error));
  if (crashed && !abort.signal.aborted) throw crashed;
  if (abort.signal.aborted) throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error("Stopped.");
  if (failure) throw new Error(failure);
  return { model, usage, sources: [...sources.values()], cutOff, reply: null };
}
