import { randomUUID } from "node:crypto";
import type { AppServer, RequestId } from "./app-server";
import { CARRY_ON, StoppedInOrbit, createCheckIn, createWorkClock, holding, type WorkClock } from "./check-in";
import { NO_SUCH_METHOD, RpcError } from "./app-server";
import { imageFile, savedFile, type ConvertImage } from "./images";
import { startOrbitMcp, type McpCallMeta, type OrbitMcp } from "./orbit-mcp";
import { createOutbox, type Outbox } from "./outbox";
import { promptHash } from "./prompt-hash";
import { NOTHING_TO_DO, QUESTION_TOOLS, yoloAllows } from "./protocol";
import type {
  CompanionDecision,
  CompanionJob,
  CompanionMessage,
  CompanionPermission,
  CompanionRequest,
  CompanionSource,
  CompanionSteer,
  CompanionTool,
  CompanionToolResult,
  GrantedPermission,
  StepCall,
} from "./protocol";
import { collectSources, rejected, retrying, type SessionApi, type SessionEnding } from "./turn";

export type CodexDeps = {
  start: (cwd: string, signal?: AbortSignal) => Promise<AppServer>;
  api: SessionApi;
  folder: string;
  signal?: AbortSignal;
  fatal?: (error: unknown) => boolean;
  onTool?: (name: string) => void;
  onDraft?: (text: string) => void;
  onRejected?: (what: string) => void;
  steerEveryMs?: number;
  retryMs?: number;
  fetchImpl?: typeof fetch;
  convert?: ConvertImage | null;
  outbox?: { partChars?: number; batchBytes?: number };
  clock?: WorkClock;
  mcp?: (tools: CompanionTool[], call: (meta: McpCallMeta, name: string, args: Record<string, unknown>) => Promise<CompanionToolResult>) => Promise<OrbitMcp>;
};

export const STRIPPED_CODEX_ENV = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL", "OPENAI_ORGANIZATION", "OPENAI_PROJECT"];

export function codexEnv(env: Record<string, string | undefined>, home: string) {
  const copy: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !STRIPPED_CODEX_ENV.includes(key)) copy[key] = value;
  }
  copy.CODEX_HOME = home;
  return copy;
}

export type CodexAccount = { signedIn: boolean; email: string | null; plan: string | null; apiKey: boolean };

export async function readCodexAccount(server: AppServer): Promise<CodexAccount> {
  const result = await server.request<{ account: Record<string, unknown> | null }>("account/read", { refreshToken: false });
  const account = record(result.account);
  if (account.type === "chatgpt") return { signedIn: true, email: str(account.email) || null, plan: str(account.planType) || null, apiKey: false };
  return { signedIn: false, email: null, plan: null, apiKey: account.type === "apiKey" };
}

export function lostThread(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /^no rollout found\b/i.test(message) || /^invalid (session|thread) id\b/i.test(message);
}

export const SERVER = "orbit";
export const APPROVAL_PREFIX = "mcp_tool_call_approval_";
export const QUESTION_TOOL = QUESTION_TOOLS[1];
export const ALLOW = "Allow";
export const ALLOW_SESSION = "Allow for this session";
export const CANCEL = "Cancel";
export const WRONG_THREAD = "This call didn't come from this chat's Codex thread, so nothing ran.";
export const NO_TURN_ANSWER = "Codex stopped before finishing.";
const STEER_EVERY_MS = 3_000;
const RETRY_MS = 2_000;
const TOOL_TIMEOUT_SEC = 900;
const COMMAND = /^\/[A-Za-z][\w:-]*(?:\s[\s\S]*)?$/;
const NEW_THREAD = new Set(["/new", "/clear"]);

type Item = Record<string, unknown> & { id: string; type: string };
type Turn = { id: string; status: string; error?: { message?: string } | null };
type TextInput = { type: "text"; text: string; text_elements: [] };
type Input = TextInput | { type: "localImage"; path: string };

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown) {
  return typeof value === "string" ? value : "";
}

const text = (value: string): TextInput => ({ type: "text", text: value, text_elements: [] });

export function threadConfig(request: CompanionRequest, mcp: OrbitMcp, folder: string) {
  const config: Record<string, unknown> = {
    [`mcp_servers.${SERVER}.url`]: mcp.url,
    [`mcp_servers.${SERVER}.http_headers`]: mcp.headers,
    [`mcp_servers.${SERVER}.tool_timeout_sec`]: TOOL_TIMEOUT_SEC,
    "features.tool_call_mcp_elicitation": false,
    projects: { [folder]: { trust_level: "trusted" } },
  };
  for (const tool of request.tools) config[`mcp_servers.${SERVER}.tools.${tool.name}.approval_mode`] = tool.write ? "prompt" : "approve";
  if (!request.webSearch) config.web_search = "disabled";
  return config;
}

export function isCommand(message: CompanionMessage) {
  return !message.composed && message.images.length === 0 && (message.files ?? []).length === 0 && COMMAND.test(message.text.trim());
}

export function callOf(item: Item): StepCall | null {
  const input = record(item.arguments);
  switch (item.type) {
    case "mcpToolCall":
      return { id: item.id, name: `mcp__${str(item.server)}__${str(item.tool)}`, input };
    case "commandExecution":
      return { id: item.id, name: "exec_command", input: { command: str(item.command), cwd: str(item.cwd) } };
    case "fileChange":
      return {
        id: item.id,
        name: "apply_patch",
        input: {
          changes: (Array.isArray(item.changes) ? item.changes : []).map((raw) => {
            const change = record(raw);
            return { path: str(change.path), kind: str(record(change.kind).type), diff: str(change.diff) };
          }),
        },
      };
    case "webSearch":
      return { id: item.id, name: "web_search", input: { query: str(item.query) } };
    case "imageView":
      return { id: item.id, name: "view_image", input: { path: str(item.path) } };
    case "dynamicToolCall":
      return { id: item.id, name: str(item.tool), input };
    case "collabAgentToolCall":
      return { id: item.id, name: `agent_${str(item.tool)}`, input: item.prompt ? { prompt: str(item.prompt) } : {} };
    case "imageGeneration":
      return { id: item.id, name: "image_generation", input: {} };
    case "contextCompaction":
      return { id: item.id, name: "compact", input: {} };
    default:
      return null;
  }
}

function contentText(content: unknown) {
  return (Array.isArray(content) ? content : [])
    .map((part) => {
      const block = record(part);
      if (typeof block.text === "string") return block.text;
      return block.type === "image" ? "[image]" : "";
    })
    .filter(Boolean)
    .join("\n");
}

export function resultOf(item: Item): { content: string; isError: boolean } {
  const status = str(item.status);
  const declined = status === "declined";
  switch (item.type) {
    case "mcpToolCall": {
      const error = record(item.error);
      if (typeof error.message === "string") return { content: error.message, isError: true };
      return { content: contentText(record(item.result).content), isError: status === "failed" };
    }
    case "commandExecution": {
      if (declined) return { content: "Declined.", isError: true };
      const exit = typeof item.exitCode === "number" ? item.exitCode : null;
      const output = str(item.aggregatedOutput);
      return { content: exit !== null && exit !== 0 ? `${output}${output ? "\n" : ""}Exit code ${exit}` : output, isError: status === "failed" || (exit !== null && exit !== 0) };
    }
    case "fileChange":
      return { content: declined ? "Declined." : status === "failed" ? "Couldn't apply the change." : "Applied.", isError: declined || status === "failed" };
    case "webSearch": {
      const action = record(item.action);
      const shown = str(action.url) || str(action.query) || str(item.query);
      return { content: shown ? `Searched: ${shown}` : "Searched.", isError: false };
    }
    case "dynamicToolCall":
      return { content: contentText(item.contentItems), isError: item.success === false };
    case "contextCompaction":
      return { content: "Compacted.", isError: false };
    case "imageGeneration": {
      const shown = Object.fromEntries(
        Object.entries({ status, revisedPrompt: item.revisedPrompt, savedPath: item.savedPath, fileId: item.fileId, failure: item.failure }).filter(([, value]) => typeof value === "string" && value),
      );
      return { content: JSON.stringify(shown), isError: status === "failed" };
    }
    default: {
      const rest = Object.fromEntries(Object.entries(item).filter(([key]) => key !== "id" && key !== "type"));
      return { content: JSON.stringify(rest), isError: status === "failed" };
    }
  }
}

export function choiceFor(decision: CompanionDecision, offered: { session: boolean }) {
  if (decision.behavior === "deny") return CANCEL;
  return decision.granted?.some((entry) => entry.type === "codexSession") && offered.session ? ALLOW_SESSION : ALLOW;
}

export function commandDecision(decision: CompanionDecision, offered: unknown[]) {
  if (decision.behavior === "deny") return "decline";
  const rule = decision.granted?.find((entry): entry is Extract<GrantedPermission, { type: "codexRule" }> => entry.type === "codexRule");
  if (rule) return { acceptWithExecpolicyAmendment: { execpolicy_amendment: rule.command } };
  if (decision.granted?.some((entry) => entry.type === "codexSession") && offered.includes("acceptForSession")) return "acceptForSession";
  return "accept";
}

function commandGrant(params: Record<string, unknown>): GrantedPermission[] {
  const offered = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "acceptForSession", "decline", "cancel"];
  for (const option of offered) {
    const amendment = record(record(option).acceptWithExecpolicyAmendment).execpolicy_amendment;
    if (Array.isArray(amendment) && amendment.every((part) => typeof part === "string")) return [{ type: "codexRule", command: amendment as string[] }];
  }
  return offered.includes("acceptForSession") ? [{ type: "codexSession" }] : [];
}

type Question = { id: string; question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean };

function questionsFrom(raw: unknown): Question[] {
  return (Array.isArray(raw) ? raw : []).map((entry) => {
    const question = record(entry);
    return {
      id: str(question.id),
      question: str(question.question),
      header: str(question.header),
      options: (Array.isArray(question.options) ? question.options : []).map((option) => ({ label: str(record(option).label), description: str(record(option).description) })),
      multiSelect: false,
    };
  });
}

function formQuestions(schema: Record<string, unknown>, header: string): { questions: Question[]; types: Map<string, string> } {
  const types = new Map<string, string>();
  const seen = new Set<string>();
  const questions = Object.entries(record(schema.properties)).map(([key, raw]) => {
    const property = record(raw);
    const type = str(property.type);
    types.set(key, type);
    let question = str(property.title) || str(property.description) || key;
    if (seen.has(question)) question = `${question} (${key})`;
    seen.add(question);
    const items = record(property.items);
    const choices = Array.isArray(property.enum)
      ? property.enum.map((value) => ({ label: String(value), description: "" }))
      : Array.isArray(property.oneOf)
        ? property.oneOf.map((option) => ({ label: str(record(option).const), description: str(record(option).title) }))
        : Array.isArray(items.enum)
          ? items.enum.map((value) => ({ label: String(value), description: "" }))
          : Array.isArray(items.anyOf)
            ? items.anyOf.map((option) => ({ label: str(record(option).const), description: str(record(option).title) }))
            : type === "boolean"
              ? [
                  { label: "Yes", description: "" },
                  { label: "No", description: "" },
                ]
              : [];
    return { id: key, question, header, options: choices, multiSelect: type === "array" };
  });
  return { questions, types };
}

function formValue(answer: string, type: string | undefined): unknown {
  if (type === "boolean") return /^(yes|true)$/i.test(answer.trim());
  if (type === "number" || type === "integer") return Number(answer);
  if (type === "array") return answer.split(", ").filter(Boolean);
  return answer;
}

export async function runCodexSession(job: CompanionJob, deps: CodexDeps): Promise<SessionEnding> {
  const { request } = job;
  const abort = new AbortController();
  if (deps.signal?.aborted) abort.abort(deps.signal.reason);
  else deps.signal?.addEventListener("abort", () => abort.abort(deps.signal?.reason), { once: true });
  const fatal = deps.fatal ?? (() => false);
  const guard = { signal: abort.signal, fatal, retryMs: deps.retryMs ?? RETRY_MS };
  const threads = new Set<string>();

  const toolCall = async (meta: McpCallMeta, name: string, args: Record<string, unknown>): Promise<CompanionToolResult> => {
    if (!threads.has(meta.threadId)) return { content: WRONG_THREAD, isError: true };
    deps.onTool?.(name);
    try {
      return await retrying(() => deps.api.tool({ id: meta.callId, name, arguments: JSON.stringify(args) }), guard);
    } catch (error) {
      if (fatal(error)) abort.abort(error);
      return { content: `Orbit couldn't run ${name}: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  };

  stopIfAborted(abort.signal);
  const mcp = await (deps.mcp ?? startOrbitMcp)(request.tools, toolCall);
  let server: AppServer | null = null;
  try {
    server = await startUnlessStopped(deps, abort.signal);
    stopIfAborted(abort.signal);
    return await converse(job, deps, server, mcp, abort, guard, threads);
  } finally {
    server?.close();
    await mcp.close();
  }
}

async function startUnlessStopped(deps: CodexDeps, signal: AbortSignal) {
  const starting = deps.start(deps.folder, signal);
  const stopped = new Promise<never>((_, reject) => {
    const stop = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Stopped."));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([starting, stopped]);
  } catch (error) {
    void starting.then((late) => late.close(), () => undefined);
    throw error;
  }
}

function stopIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Stopped.");
}

async function converse(
  job: CompanionJob,
  deps: CodexDeps,
  server: AppServer,
  mcp: OrbitMcp,
  abort: AbortController,
  guard: { signal: AbortSignal; fatal: (error: unknown) => boolean; retryMs: number },
  threads: Set<string>,
): Promise<SessionEnding> {
  const { request } = job;
  const fatal = guard.fatal;
  const config = threadConfig(request, mcp, deps.folder);
  const threadParams = { cwd: deps.folder, model: request.model, developerInstructions: request.system, config };

  let threadId: string | null = null;
  let model: string | null = null;
  let keepWatermark = false;
  const hash = request.steady === false ? undefined : promptHash(request.system);
  if (job.clearsThread) {
    const input = await retrying(() => deps.api.open(Boolean(job.sessionId)), guard);
    stopIfAborted(abort.signal);
    const started = await server.request<{ thread: { id: string }; model?: string }>("thread/start", threadParams);
    threads.add(started.thread.id);
    await retrying(() => deps.api.steps([{ seq: 1, kind: "session", sessionId: started.thread.id, through: input.through, pending: true, ...(hash ? { promptHash: hash } : {}) }]), guard);
    return { model: started.model ?? null, usage: null, sources: [], cutOff: false, reply: null };
  }
  if (job.sessionId) {
    try {
      const resumed = await server.request<{ thread: { id: string }; model?: string }>("thread/resume", { threadId: job.sessionId, excludeTurns: true, ...threadParams });
      threadId = resumed.thread.id;
      model = resumed.model ?? null;
    } catch (error) {
      if (abort.signal.aborted || !lostThread(error)) throw error;
      threadId = null;
      keepWatermark = job.sessionPending === true;
    }
  }
  if (threadId) threads.add(threadId);
  stopIfAborted(abort.signal);
  let cards = 0;
  const cardId = (base: string) => `${base.slice(0, 100)}@${job.id}#${++cards}`;

  const input = await retrying(() => deps.api.open(Boolean(threadId) || keepWatermark), guard);
  if (input.messages.length === 0 && job.taskRun) throw new Error(NOTHING_TO_DO);
  if (input.messages.length === 0) return { model: null, usage: null, sources: [], cutOff: false, reply: null };

  const outbox: Outbox = createOutbox({
    send: (posts) => deps.api.steps(posts),
    fatal,
    rejected,
    onRejected: (post) => deps.onRejected?.(`Orbit refused a ${post.kind} it was sent, so it saved a note instead.`),
    onFatal: (error) => abort.abort(error),
    signal: abort.signal,
    ...deps.outbox,
  });

  const items = new Map<string, Item>();
  const stepped = new Map<string, string>();
  const sources = new Map<string, CompanionSource>();
  const folded = new Set<string>(input.messages.map((message) => message.id));
  const drafts = new Map<string, string>();
  const turns = new Map<string, Turn>();
  const turnWaiters = new Map<string, (turn: Turn) => void>();
  const startedTurns: string[] = [];
  let onTurnStarted: (() => void) | null = null;
  const waits = new Map<RequestId, AbortController>();
  let usage: Record<string, unknown> | null = null;
  let failure: string | null = null;
  let activeTurn: string | null = null;
  let liveTurn: string | null = null;
  let finished = false;
  let pausing = false;
  const clock = deps.clock ?? createWorkClock();
  const decide = async (permission: CompanionPermission) => {
    await outbox.flush();
    let { decision } = await retrying(() => deps.api.permission(permission), guard);
    while (!decision) {
      stopIfAborted(abort.signal);
      ({ decision } = await retrying(() => deps.api.wait(permission.toolUseId), guard));
    }
    return decision;
  };
  const checkIn = createCheckIn({ jobId: job.id, afterMs: request.checkInAfterMs, clock, ask: decide });
  const pauseAfterStep = () => {
    if (pausing || !liveTurn || !threadId || !checkIn.due()) return;
    pausing = true;
    void server.request("turn/interrupt", { threadId, turnId: liveTurn }).catch(() => {
      pausing = false;
    });
  };

  const fold = (id: string) => {
    if (folded.has(id)) return;
    folded.add(id);
    outbox.push({ kind: "steered", id });
  };

  const postStep = (item: Item) => {
    if (item.type === "agentMessage") {
      const said = str(item.text);
      if (said && stepped.get(item.id) !== said) {
        stepped.set(item.id, said);
        outbox.push({ kind: "step", key: item.id, text: said, calls: [] });
      }
      return;
    }
    if (item.type === "plan") {
      const plan = str(item.text);
      if (plan && stepped.get(item.id) !== plan) {
        stepped.set(item.id, plan);
        outbox.push({ kind: "step", key: item.id, text: plan, calls: [] });
      }
      return;
    }
    const call = callOf(item);
    if (!call) return;
    const shape = JSON.stringify(call);
    if (stepped.get(item.id) === shape) return;
    stepped.set(item.id, shape);
    outbox.push({ kind: "step", key: item.id, text: "", calls: [call] });
  };

  const settle = (turn: Turn) => {
    turns.set(turn.id, turn);
    if (liveTurn === turn.id) liveTurn = null;
    turnWaiters.get(turn.id)?.(turn);
    turnWaiters.delete(turn.id);
  };

  const adopt = (item: Item) => {
    if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string" && item.agentThreadId) threads.add(item.agentThreadId);
    if (item.type !== "collabAgentToolCall" || !Array.isArray(item.receiverThreadIds)) return;
    for (const id of item.receiverThreadIds) if (typeof id === "string" && id) threads.add(id);
  };

  server.onNotification((method, params) => {
    if (finished) return;
    if (params.threadId !== undefined && threadId !== null && !threads.has(str(params.threadId))) return;
    const main = params.threadId === undefined || params.threadId === threadId;
    const item = record(params.item) as Item;
    if (item.id) adopt(item);
    if (method === "item/started" && item.id) {
      items.set(item.id, item);
      if (item.type === "userMessage") {
        if (typeof item.clientId === "string") fold(item.clientId);
      } else if (item.type === "agentMessage") {
        drafts.set(item.id, "");
      } else if (main || (item.type !== "plan" && item.type !== "agentMessage")) {
        postStep(item);
      }
    } else if (method === "item/agentMessage/delta") {
      if (!main) return;
      const id = str(params.itemId);
      const draft = `${drafts.get(id) ?? ""}${str(params.delta)}`;
      drafts.set(id, draft);
      deps.onDraft?.(draft);
    } else if (method === "item/completed" && item.id) {
      items.set(item.id, item);
      if (item.type === "userMessage" || item.type === "reasoning") return;
      if (!main && (item.type === "agentMessage" || item.type === "plan")) return;
      postStep(item);
      if (item.type === "agentMessage" || item.type === "plan") return;
      const call = callOf(item);
      if (!call) return;
      if (item.type === "webSearch") collectSources(item.results, sources);
      const action = record(item.action);
      if (item.type === "webSearch" && typeof action.url === "string" && /^https?:\/\//.test(action.url) && !sources.has(action.url)) {
        sources.set(action.url, { url: action.url, title: null });
      }
      const result = resultOf(item);
      outbox.push({ kind: "result", key: item.id, name: call.name, content: result.content, isError: result.isError });
      if (main) pauseAfterStep();
    } else if (method === "thread/tokenUsage/updated") {
      if (main) usage = record(params.tokenUsage);
    } else if (method === "error") {
      if (main && params.willRetry !== true) failure = str(record(params.error).message) || NO_TURN_ANSWER;
    } else if (method === "turn/started") {
      if (!main) return;
      const turn = record(params.turn);
      if (typeof turn.id === "string") startedTurns.push(turn.id);
      onTurnStarted?.();
    } else if (method === "turn/completed") {
      const turn = record(params.turn) as Turn;
      if (turn.id) settle(turn);
    } else if (method === "serverRequest/resolved") {
      waits.get(params.requestId as RequestId)?.abort();
    }
  });

  const ask = async (requestId: RequestId, permission: CompanionPermission): Promise<CompanionDecision | null> => {
    if (yoloAllows(request, permission)) return { behavior: "allow" };
    const resolved = new AbortController();
    waits.set(requestId, resolved);
    const signal = AbortSignal.any([abort.signal, resolved.signal]);
    try {
      return await holding(clock, async () => {
        await outbox.flush();
        let { decision } = await retrying(() => deps.api.permission(permission), { ...guard, signal });
        while (!decision && !signal.aborted) {
          await new Promise((resolve) => setImmediate(resolve));
          if (signal.aborted) break;
          ({ decision } = await retrying(() => deps.api.wait(permission.toolUseId), { ...guard, signal }));
        }
        return decision;
      });
    } catch (error) {
      if (fatal(error)) abort.abort(error);
      if (abort.signal.aborted || resolved.signal.aborted) return null;
      deps.onRejected?.("Orbit couldn't show a permission request, so it was declined.");
      return { behavior: "deny", message: "Orbit couldn't show this request to the user, so nothing ran." };
    } finally {
      waits.delete(requestId);
    }
  };

  server.onRequest(async (requestId, method, params) => {
    if (params.threadId !== undefined && !threads.has(str(params.threadId))) throw new RpcError("That thread isn't part of this Orbit chat.", -32602);
    const subagent = params.threadId !== undefined && params.threadId !== threadId;
    const itemId = str(params.itemId);
    const item = items.get(itemId);
    const permissionFor = (toolUseId: string, toolName: string, input: Record<string, unknown>, extra: Partial<CompanionPermission> = {}): CompanionPermission => ({
      toolUseId,
      toolName,
      input,
      granted: [],
      orbit: toolName.startsWith(`mcp__${SERVER}__`),
      subagent,
      ...(itemId && toolUseId !== itemId ? { callId: itemId } : {}),
      ...extra,
    });
    if (method === "item/tool/requestUserInput") {
      const questions = questionsFrom(params.questions);
      const approval = questions.length === 1 && questions[0].id === `${APPROVAL_PREFIX}${itemId}`;
      if (approval) {
        const offered = { session: questions[0].options.some((option) => option.label === ALLOW_SESSION) };
        const owner = item?.type === "mcpToolCall" ? str(item.server) : "";
        const tool = item?.type === "mcpToolCall" ? str(item.tool) : "";
        const permission = permissionFor(itemId, owner && tool ? `mcp__${owner}__${tool}` : "mcp_tool", record(item?.arguments), {
          description: questions[0].question,
          granted: offered.session ? [{ type: "codexSession" }] : [],
        });
        const decision = await ask(requestId, permission);
        return { answers: { [questions[0].id]: { answers: [decision ? choiceFor(decision, offered) : CANCEL] } } };
      }
      const decision = await ask(requestId, permissionFor(cardId(itemId || "question"), QUESTION_TOOL, { questions }));
      const answers = record(decision?.behavior === "allow" ? record(decision.updatedInput).answers : {});
      return {
        answers: Object.fromEntries(
          questions.map((question) => [
            question.id,
            { answers: [decision?.behavior === "deny" ? decision.message : str(answers[question.question])].filter(Boolean) },
          ]),
        ),
      };
    }
    if (method === "item/commandExecution/requestApproval") {
      const toolUseId = cardId(str(params.approvalId) || itemId);
      const network = record(params.networkApprovalContext);
      const input = network.host
        ? { network: `${str(network.protocol) || "network"} ${str(network.host)}` }
        : { command: str(params.command) || str(item?.command), cwd: str(params.cwd) || str(item?.cwd) };
      const decision = await ask(
        requestId,
        permissionFor(toolUseId, "exec_command", input, { description: str(params.reason) || undefined, granted: network.host ? [] : commandGrant(params) }),
      );
      return { decision: decision ? commandDecision(decision, Array.isArray(params.availableDecisions) ? params.availableDecisions : []) : "cancel" };
    }
    if (method === "item/fileChange/requestApproval") {
      const call = item ? callOf(item) : null;
      const decision = await ask(
        requestId,
        permissionFor(cardId(itemId), "apply_patch", call?.input ?? {}, {
          description: str(params.reason) || undefined,
          blockedPath: str(params.grantRoot) || undefined,
          granted: [{ type: "codexSession" }],
        }),
      );
      if (!decision) return { decision: "cancel" };
      if (decision.behavior === "deny") return { decision: "decline" };
      return { decision: decision.granted?.some((entry) => entry.type === "codexSession") ? "acceptForSession" : "accept" };
    }
    if (method === "item/permissions/requestApproval") {
      const decision = await ask(
        requestId,
        permissionFor(cardId(itemId), "request_permissions", { permissions: record(params.permissions), cwd: str(params.cwd) }, { description: str(params.reason) || undefined, granted: [{ type: "codexSession" }] }),
      );
      if (!decision || decision.behavior === "deny") return { permissions: {}, scope: "turn" };
      return { permissions: record(params.permissions), scope: decision.granted?.some((entry) => entry.type === "codexSession") ? "session" : "turn" };
    }
    if (method === "mcpServer/elicitation/request") {
      const serverName = str(params.serverName);
      const id = cardId(`elicitation:${serverName}`);
      if (params.mode === "url") {
        const decision = await ask(requestId, permissionFor(id, "open_url", { url: str(params.url) }, { title: str(params.message) || undefined }));
        return { action: decision?.behavior === "allow" ? "accept" : decision ? "decline" : "cancel", content: null, _meta: null };
      }
      const { questions, types } = formQuestions(record(params.requestedSchema), serverName);
      if (questions.length === 0) {
        const decision = await ask(requestId, permissionFor(id, "mcp_confirm", {}, { title: str(params.message) || serverName }));
        return { action: decision?.behavior === "allow" ? "accept" : decision ? "decline" : "cancel", content: decision?.behavior === "allow" ? {} : null, _meta: null };
      }
      const decision = await ask(requestId, permissionFor(id, QUESTION_TOOL, { questions, message: str(params.message) }));
      if (!decision) return { action: "cancel", content: null, _meta: null };
      if (decision.behavior === "deny") return { action: "decline", content: null, _meta: null };
      const answers = record(record(decision.updatedInput).answers);
      return {
        action: "accept",
        content: Object.fromEntries(questions.map((question) => [question.id, formValue(str(answers[question.question]), types.get(question.id))])),
        _meta: null,
      };
    }
    throw new RpcError(`Orbit Agent doesn't handle ${method}.`, NO_SUCH_METHOD);
  });

  const imagesOf = async (message: CompanionMessage): Promise<Input[]> => {
    const parts: Input[] = [];
    for (const image of message.images) {
      const file = await imageFile(image, deps.folder, deps);
      parts.push(file.type === "localImage" ? file : text(file.text));
    }
    for (const file of message.files ?? []) parts.push(text((await savedFile(file, deps.folder, { ...deps, codex: true })).text));
    return parts;
  };

  const inputOf = async (messages: CompanionMessage[]): Promise<Input[]> => {
    const parts: Input[] = [];
    for (const message of messages) {
      if (message.text) parts.push(text(message.text));
      parts.push(...(await imagesOf(message)));
    }
    return parts;
  };

  const startThread = async () => {
    const started = await server.request<{ thread: { id: string }; model?: string }>("thread/start", threadParams);
    threadId = started.thread.id;
    model = started.model ?? model;
    threads.add(threadId);
  };

  const waitTurn = (turnId: string) =>
    new Promise<Turn>((resolve, reject) => {
      const done = turns.get(turnId);
      if (done) return resolve(done);
      if (abort.signal.aborted) return reject(abort.signal.reason instanceof Error ? abort.signal.reason : new Error("Stopped."));
      turnWaiters.set(turnId, resolve);
      void server.exited.then((reason) => reject(new Error(reason)));
      abort.signal.addEventListener("abort", () => reject(abort.signal.reason instanceof Error ? abort.signal.reason : new Error("Stopped.")), { once: true });
    });

  const runTurn = async (parts: Input[], clientId: string, through: number | null, sentInstructions = true, carried: string[] = []) => {
    stopIfAborted(abort.signal);
    if (!threadId) await startThread();
    const started = await server.request<{ turn: Turn }>("turn/start", {
      threadId,
      input: parts,
      model: request.model,
      effort: request.effort,
      clientUserMessageId: clientId,
    });
    activeTurn = started.turn.id;
    if (!turns.has(started.turn.id)) liveTurn = started.turn.id;
    for (const id of carried) fold(id);
    if (through !== null) outbox.push({ kind: "session", sessionId: threadId!, through, ...(hash && sentInstructions ? { promptHash: hash } : {}) });
    model = request.model;
    try {
      let turn = await waitTurn(started.turn.id);
      while (turn.status === "interrupted" && pausing && !abort.signal.aborted) {
        pausing = false;
        if (!(await checkIn.ask())) {
          abort.abort(new StoppedInOrbit());
          break;
        }
        const resumed = await server.request<{ turn: Turn }>("turn/start", {
          threadId,
          input: [text(CARRY_ON)],
          model: request.model,
          effort: request.effort,
          clientUserMessageId: randomUUID(),
        });
        activeTurn = resumed.turn.id;
        if (!turns.has(resumed.turn.id)) liveTurn = resumed.turn.id;
        turn = await waitTurn(resumed.turn.id);
      }
      pausing = false;
      if (turn.status === "failed") throw new Error(turn.error?.message || failure || NO_TURN_ANSWER);
      if (turn.status === "interrupted" && !abort.signal.aborted) throw new Error(turn.error?.message || failure || NO_TURN_ANSWER);
      failure = null;
    } finally {
      activeTurn = null;
    }
  };

  const queued: { steer: CompanionSteer; parts: Input[] }[] = [];
  const pulled = new Set<string>();
  let polling = false;
  const poll = async () => {
    if (!deps.api.steers || polling || finished) return;
    polling = true;
    try {
      for (const steer of await deps.api.steers()) {
        if (pulled.has(steer.id) || folded.has(steer.id) || finished) continue;
        pulled.add(steer.id);
        const parts = await inputOf([steer]);
        const turnId = activeTurn;
        if (turnId && threadId) {
          try {
            await server.request("turn/steer", { threadId, expectedTurnId: turnId, input: parts, clientUserMessageId: steer.id });
            fold(steer.id);
            continue;
          } catch {
            queued.push({ steer, parts });
            continue;
          }
        }
        queued.push({ steer, parts });
      }
    } catch {
      return;
    } finally {
      polling = false;
    }
  };
  const timer = deps.api.steers ? setInterval(() => void poll(), deps.steerEveryMs ?? STEER_EVERY_MS) : null;

  const stopped = new Promise<never>((_, reject) => {
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason instanceof Error ? abort.signal.reason : new Error("Stopped.")), { once: true });
  });
  stopped.catch(() => undefined);
  const untilStopped = <T,>(work: Promise<T>) => {
    work.catch(() => undefined);
    return Promise.race([work, stopped]);
  };

  let crashed: unknown = null;
  try {
    const last = input.messages.at(-1)!;
    const command = isCommand(last) ? last.text.trim() : null;
    const before = command ? input.messages.slice(0, -1) : input.messages;
    const name = command ? command.split(/\s/)[0].toLowerCase() : null;
    const contextOnly = command !== null && before.length > 0 && before.every((message) => message.query === false);
    const body = contextOnly ? [] : before;
    const carried = contextOnly ? before : [];
    const nothingToCompact = contextOnly && name === "/compact" && !threadId;
    if (!nothingToCompact) {
      if (!threadId && !(name && NEW_THREAD.has(name) && body.length === 0)) await startThread();
      if (body.length > 0) await untilStopped(runTurn(await inputOf(body), body.at(-1)!.id, input.through));
      if (command && name) {
        if (NEW_THREAD.has(name)) {
          await startThread();
          outbox.push({ kind: "session", sessionId: threadId!, through: input.through, pending: true, ...(hash ? { promptHash: hash } : {}) });
        } else if (name === "/compact") {
          const mark = startedTurns.length;
          const compacting = new Promise<string>((resolve) => {
            const check = () => {
              if (startedTurns.length <= mark) return;
              onTurnStarted = null;
              resolve(startedTurns[mark]);
            };
            onTurnStarted = check;
            check();
          });
          await server.request("thread/compact/start", { threadId });
          outbox.push({ kind: "session", sessionId: threadId!, through: input.through });
          const turn = await untilStopped(compacting.then(waitTurn));
          if (turn.status === "failed") throw new Error(turn.error?.message || failure || NO_TURN_ANSWER);
        } else {
          await untilStopped(runTurn([...(await inputOf(carried)), text(command)], last.id, input.through, carried.length > 0));
        }
      }
    }
    for (;;) {
      await poll();
      const next = queued.splice(0);
      if (next.length === 0) break;
      const lead = nothingToCompact && !threadId ? await inputOf(carried) : [];
      await untilStopped(
        runTurn(
          [...lead, ...next.flatMap((entry) => entry.parts)],
          next.at(-1)!.steer.id,
          threadId ? null : input.through,
          true,
          next.map((entry) => entry.steer.id),
        ),
      );
    }
  } catch (error) {
    crashed = error;
  } finally {
    finished = true;
    if (timer) clearInterval(timer);
    if (!deps.clock) clock.stop();
  }
  if (abort.signal.aborted && liveTurn && threadId) await server.request("turn/interrupt", { threadId, turnId: liveTurn }).catch(() => undefined);
  if (!abort.signal.aborted) await outbox.flush().catch((error: unknown) => (crashed ??= error));
  if (abort.signal.aborted) throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error("Stopped.");
  if (crashed) throw crashed;
  return { model, usage, sources: [...sources.values()], cutOff: false, reply: null };
}
