import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { AssistantError, StoppedError, complete, type ChatMessage, type ProviderState, type Source, type ToolCall } from "@/lib/assistant/gateway";
import { agentProvider, assistantModel, settingsFor, startingSettings, type AgentProvider, type ModelSource, type ReasoningLevel } from "@/lib/assistant/models";
import { chatFileNote, chatFilesFor, isChatImage, removeChatObjects, type ChatFile } from "@/lib/assistant/files";
import { pageContext, readPageInput, taggedTaskIds } from "@/lib/assistant/page-context";
import { approvalNote, systemPrompt, turnContext } from "@/lib/assistant/prompt";
import { messageFence, turnFence, withoutMarkers } from "@/lib/assistant/untrusted";
import { docLinkOf } from "@/lib/assistant/doc-link";
import {
  ACTION_ALTERNATIVES,
  actionAlternative,
  assistantTools,
  crossWorkspaceRefusal,
  taskDocsRefusalFor,
  taskRepeatRefusalFor,
  resolveToolCall,
  taskTimingRefusalFor,
  describeAction,
  findTool,
  isWriteCall,
  loadedDomains,
  usedDomains,
  matchWorkspace,
  recordNames,
  runTool,
  toolDefinitions,
  toolDescription,
  toolJson,
  toolLabel,
  WORKSPACE_READ_TOOLS,
  SEEN_IMAGE_LINE,
  UNSEEN_IMAGE_LINE,
  hiddenToolRefusal,
  toolRefusal,
  type ToolOptions,
  type ToolSwitches,
} from "@/lib/assistant/tools";
import { eclipseAvailable } from "@/lib/assistant/eclipse-scope";
import { ownText } from "@/lib/assistant/web-gate";
import { linearHere } from "@/lib/crm/linear-connection";
import { listMcpServers } from "@/lib/mcp/servers";
import { brandOrEmpty } from "@/lib/crm/brand";
import { approvalFor, docRefusalForCard, editsWithoutApproval, type DocApproval } from "@/lib/assistant/docs";
import type { DocDiffLine } from "@/lib/docs/types";
import { DECLINED_FOR_MESSAGE, type CompanionImage, type CompanionSteer, type Effort } from "@/companion/src/protocol";
import {
  CUT_OFF_REPLY,
  ORBIT_NOTICE_MODEL,
  cancelCompanionJob,
  cancelConversationJobs,
  companionBusy,
  companionJobConversation,
  companionWorking,
  enqueueCompanionJob,
  expireAgentCards,
  failureReply,
  readCompanionJob,
} from "@/lib/companion/jobs";
import {
  AGENT_UPDATE_MESSAGE,
  actorFor,
  companionOfflineMessage,
  companionOnline,
  companionOutdated,
  listCompanions,
  type AuthenticatedCompanion,
} from "@/lib/companion/pairing";
import { answerAgentCard, declineAgentCards, stepLabel, type AgentAnswer, type AgentCard } from "@/lib/assistant/agent";
import { chatFileKey, signedDownloadUrl, storageConfigured } from "@/lib/storage";
import { userLinks } from "@/lib/assistant/links";
import { aboutYouSection, getColleagues, getPersonalContext } from "@/lib/crm/personal-context";
import { memoryBriefing } from "@/lib/learning/memories";
import { BRIEF_MESSAGE_MODEL, latestBrief, londonDay } from "@/lib/learning/nightly";
import { CLOSE_THOSE, CREATE_THOSE, LOOKS_DONE_HEADING, QUIET_HEADING, SUGGESTED_TASK, suggestsClosing, suggestsTasks } from "@/lib/learning/brief-format";
import { expandMentions, plainMentions } from "@/lib/mentions";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { iso, isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import { workspaceActors } from "@/lib/crm/workspaces";
import { query, type Db } from "@/lib/db/pool";

export const MAX_ROUNDS = 40;
export const STOPPED_MESSAGE = "Stopped after a lot of steps. Say \"carry on\" or narrow the question.";
export const FULL_MESSAGE = "That was too much to read at once. Say \"carry on\" or narrow the question.";
export const CUT_OFF_MESSAGE = CUT_OFF_REPLY;
export const CUT_OFF_CALL = "Your reply was cut off before it finished, so this call didn't run. Make it again, and keep each reply shorter (fewer calls at once, or less text in the arguments).";
export const BROKEN_CALL = "The arguments for this call weren't valid JSON, so it didn't run. Call it again with valid arguments.";
const EMPTY_REPLY = "I didn't get an answer back. Try again.";
const STOP_POLL_MS = 3_000;
const HISTORY_BUDGET = 900_000;
const OLD_RESULT_MAX = 100_000;
const CURRENT_RESULT_MAX = 400_000;
const COMPANION_POLL_MS = 500;
const COMPANION_CLAIM_MS = 20_000;
const TITLE_MAX = 80;
export const MESSAGE_MAX = 200_000;

export type ActionStatus = "pending" | "running" | "done" | "failed" | "declined" | "expired";

export type AssistantAction = {
  id: string;
  name: string;
  title: string;
  lines: string[];
  status: ActionStatus;
  result?: string | null;
  alternative?: { key: "send"; label: string };
  chose?: "send";
  startedAt?: string;
  diff?: DocDiffLine[];
  docId?: string;
  unattended?: boolean;
  approval?: DocApproval;
  baseRevision?: number;
  agent?: AgentCard;
};

export const ALL_TOOLS_LOADED = "On Orbit Agent every tool is already loaded, so call any tool directly and never call find_tools.";

export type ConversationSummary = {
  id: string;
  title: string;
  model: string;
  reasoning: ReasoningLevel;
  webSearch: boolean;
  updatedAt: string;
  email?: boolean;
  agentProvider?: AgentProvider;
};

export type DisplayMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools: { id: string; name: string; label: string; done?: boolean }[];
  actions: AssistantAction[];
  sources: Source[];
  files: ChatFile[];
  createdAt: string;
  waiting?: boolean;
  suggestsTasks?: boolean;
  suggestsClosing?: boolean;
};

export type AssistantEvent =
  | { type: "conversation"; conversation: ConversationSummary }
  | { type: "user"; message: DisplayMessage }
  | { type: "tool"; id: string; name: string; label: string; status: "running" | "done" }
  | { type: "message"; message: DisplayMessage }
  | { type: "actions"; messageId: string; actions: AssistantAction[] }
  | { type: "done" }
  | { type: "ping" }
  | { type: "waiting"; message: string }
  | { type: "draft"; text: string }
  | { type: "steered"; ids: string[] }
  | { type: "error"; message: string };

type Emit = (event: AssistantEvent) => void;

export type MessageRow = {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  tool_calls: ToolCall[] | null;
  tool_call_id: string | null;
  tool_name: string | null;
  actions: AssistantAction[] | null;
  sources: Source[] | null;
  provider_state: ProviderState | null;
  files?: ChatFile[] | null;
  page_context?: string | null;
  turn_context?: string | null;
  steering?: Steering | null;
  model?: string | null;
  created_at: Date | string;
};

type Steering = "waiting" | "folded";

type ConversationRow = {
  id: string;
  title: string;
  model: string;
  reasoning: ReasoningLevel;
  web_search: boolean;
  updated_at: Date | string;
  stopped_at: Date | string | null;
  turn_until?: Date | string | null;
  email?: boolean;
  agent_provider?: AgentProvider | null;
};

function summary(row: ConversationRow): ConversationSummary {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    reasoning: row.reasoning,
    webSearch: row.web_search,
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
    ...(row.email ? { email: true } : {}),
    ...(chatProvider(row) ? { agentProvider: chatProvider(row)! } : {}),
  };
}

export function chatProvider(row: { model: string; agent_provider?: AgentProvider | null }) {
  return row.agent_provider ?? agentProvider(row.model);
}

function display(row: MessageRow): DisplayMessage {
  return {
    id: row.id,
    role: row.role === "user" ? "user" : "assistant",
    content: row.content,
    tools: (row.tool_calls ?? [])
      .filter((call) => !isWriteCall(call.function.name, parseArgs(call.function.arguments)) && !(row.actions ?? []).some((action) => action.id === call.id || action.agent?.callId === call.id))
      .map((call) => ({ id: call.id, name: call.function.name, label: findTool(call.function.name) ? toolLabel(call.function.name) : stepLabel(call.function.name, parseArgs(call.function.arguments)) })),
    actions: row.actions ?? [],
    sources: row.sources ?? [],
    files: row.files ?? [],
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    ...(row.steering === "waiting" ? { waiting: true } : {}),
    ...(row.role === "assistant" && row.model === BRIEF_MESSAGE_MODEL && suggestsTasks(row.content) ? { suggestsTasks: true } : {}),
    ...(row.role === "assistant" && row.model === BRIEF_MESSAGE_MODEL && suggestsClosing(row.content) ? { suggestsClosing: true } : {}),
  };
}

export function argsOf(raw: string) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseArgs(raw: string) {
  return argsOf(raw) ?? {};
}

export const MESSAGE_COLUMNS = "id, role, content, tool_calls, tool_call_id, tool_name, actions, sources, provider_state, files, page_context, turn_context, steering, model, created_at";
const CONVERSATION_COLUMNS = "id, title, model, reasoning, web_search, updated_at, stopped_at, turn_until, agent_provider";
const EMAIL_MARK = "exists (select 1 from crm.agent_mail_threads t where t.conversation_id = crm.assistant_conversations.id) as email";

export async function readConversation(db: Db, actor: UserActor, id: string) {
  if (!isUuid(id)) throw new CrmError("not_found", "Conversation not found.", 404);
  const result = await db.query<ConversationRow>(
    `select ${CONVERSATION_COLUMNS}, ${EMAIL_MARK} from crm.assistant_conversations
     where id = $1 and user_id = $2 and workspace_id = $3 and archived_at is null`,
    [id, actor.userId, actor.workspaceId],
  );
  if (!result.rows[0]) throw new CrmError("not_found", "Conversation not found.", 404);
  return result.rows[0];
}

async function readMessages(db: Db, conversationId: string) {
  const result = await db.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from crm.assistant_messages where conversation_id = $1 order by seq`,
    [conversationId],
  );
  return result.rows;
}

async function insertMessage(
  actor: UserActor,
  conversationId: string,
  message: {
    role: "user" | "assistant" | "tool";
    content: string;
    toolCalls?: ToolCall[] | null;
    toolCallId?: string | null;
    toolName?: string | null;
    sources?: Source[] | null;
    model?: string | null;
    usage?: Record<string, unknown> | null;
    state?: ProviderState | null;
    files?: ChatFile[];
    pageContext?: string | null;
    steering?: "waiting" | null;
  },
) {
  return withActor(actor, async (db) => {
    const result = await db.query<MessageRow>(
      `insert into crm.assistant_messages
         (conversation_id, workspace_id, user_id, role, content, tool_calls, tool_call_id, tool_name, sources, model, usage, provider_state, files, page_context, steering)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15)
       returning ${MESSAGE_COLUMNS}`,
      [
        conversationId,
        actor.workspaceId,
        actor.userId,
        message.role,
        message.content,
        message.toolCalls && message.toolCalls.length > 0 ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId ?? null,
        message.toolName ?? null,
        message.sources && message.sources.length > 0 ? JSON.stringify(message.sources) : null,
        message.model ?? null,
        message.usage ? JSON.stringify(message.usage) : null,
        message.state ? JSON.stringify(message.state) : null,
        message.files && message.files.length > 0 ? JSON.stringify(message.files) : null,
        message.pageContext || null,
        message.steering ?? null,
      ],
    );
    if (message.files && message.files.length > 0) {
      const claimed = await db.query(
        "update crm.chat_files set conversation_id = $1, message_id = $2 where id = any($3::uuid[]) and message_id is null",
        [conversationId, result.rows[0].id, message.files.map((file) => file.id)],
      );
      if (claimed.rowCount !== message.files.length) throw new CrmError("not_found", "A file has expired. Attach it again.", 404, { field: "files" });
    }
    await db.query("update crm.assistant_conversations set updated_at = now() where id = $1", [conversationId]);
    return result.rows[0];
  });
}

async function saveActions(actor: UserActor, messageId: string, actions: AssistantAction[]) {
  await withActor(actor, (db) =>
    db.query("update crm.assistant_messages set actions = $2::jsonb where id = $1", [messageId, JSON.stringify(actions)]),
  );
}

async function claimActions(
  actor: UserActor,
  messageId: string,
  next: (action: AssistantAction) => AssistantAction["status"] | null,
  options: { strict: boolean; from?: AssistantAction["status"]; extra?: Partial<AssistantAction> },
) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ actions: AssistantAction[] | null }>("select actions from crm.assistant_messages where id = $1 for update", [messageId]);
    const current = result.rows[0]?.actions ?? [];
    const claimed: AssistantAction[] = [];
    const actions = current.map((action) => {
      const status = next(action);
      if (!status) return action;
      if (action.status !== (options.from ?? "pending")) {
        if (options.strict) throw new AssistantError("That action has already been handled.");
        return action;
      }
      claimed.push(action);
      return { ...action, ...options.extra, status };
    });
    if (claimed.length > 0) await db.query("update crm.assistant_messages set actions = $2::jsonb where id = $1", [messageId, JSON.stringify(actions)]);
    return { actions, claimed };
  });
}

async function patchAction(actor: UserActor, messageId: string, id: string, patch: Partial<AssistantAction>) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ actions: AssistantAction[] }>(
      `update crm.assistant_messages set actions = (
         select jsonb_agg(case when entry.item->>'id' = $2 then entry.item || $3::jsonb else entry.item end order by entry.position)
         from jsonb_array_elements(actions) with ordinality as entry(item, position)
       )
       where id = $1 returning actions`,
      [messageId, id, JSON.stringify(patch)],
    );
    return result.rows[0]?.actions ?? [];
  });
}

export async function listConversations(actor: UserActor): Promise<ConversationSummary[]> {
  return withActor(actor, async (db) => {
    const result = await db.query<ConversationRow>(
      `select ${CONVERSATION_COLUMNS}, ${EMAIL_MARK} from crm.assistant_conversations
       where user_id = $1 and workspace_id = $2 and archived_at is null
       order by updated_at desc limit 100`,
      [actor.userId, actor.workspaceId],
    );
    return result.rows.map(summary);
  });
}

export const STUCK_MS = 6 * 60_000;
export const STUCK_RESULT = "This didn't finish. Check whether it happened before trying again.";

async function settleStuckActions(actor: UserActor, conversationId: string, rows: MessageRow[]) {
  const now = Date.now();
  const answered = new Set(rows.filter((row) => row.role === "tool").map((row) => row.tool_call_id));
  let settled = false;
  for (const row of rows) {
    const stuck = (action: AssistantAction) =>
      action.status === "running" && now - new Date(action.startedAt ?? row.created_at).getTime() > STUCK_MS;
    if (!(row.actions ?? []).some(stuck)) continue;
    const { claimed } = await claimActions(actor, row.id, (action) => (stuck(action) ? "failed" : null), {
      strict: false,
      from: "running",
      extra: { result: STUCK_RESULT },
    });
    for (const action of claimed) {
      settled = true;
      if (answered.has(action.id) || action.agent) continue;
      await insertMessage(actor, conversationId, { role: "tool", content: toolJson({ error: STUCK_RESULT }), toolCallId: action.id, toolName: action.name });
    }
  }
  return settled;
}

export type Working = { where: "mac" | "orbit"; steps: number; current: string | null; since: string };

const MID_TURN_MS = 6 * 60_000;

type JobProgress = { status: string; created_at: Date; claimed_at: Date | null; events: { id: string; label: string; status: string }[] };

export function anchorOf<T extends { role: string; steering?: Steering | null }>(rows: readonly T[]) {
  return rows.filter((row) => row.role === "user" && !row.steering).at(-1) ?? rows.filter((row) => row.role === "user").at(-1);
}

function workingState(all: MessageRow[], conversation: ConversationRow, job: JobProgress | null): Working | null {
  const rows = all.filter((row) => row.steering !== "waiting");
  const updatedAt = conversation.updated_at;
  if (job) {
    if (conversation.stopped_at && new Date(conversation.stopped_at).getTime() >= new Date(job.created_at).getTime()) return null;
    const done = new Set(job.events.filter((event) => event.status === "done").map((event) => event.id));
    const running = [...job.events].reverse().find((event) => event.status === "running" && !done.has(event.id));
    return { where: "mac", steps: done.size, current: running?.label ?? null, since: new Date(job.claimed_at ?? job.created_at).toISOString() };
  }
  const since = anchorOf(rows)?.created_at ?? updatedAt;
  const steps = () => rows.filter((row) => row.role === "tool" && new Date(row.created_at) >= new Date(since)).length;
  if (conversation.turn_until && new Date(conversation.turn_until).getTime() > Date.now()) {
    return { where: "orbit", steps: steps(), current: null, since: new Date(since).toISOString() };
  }
  const last = rows.at(-1);
  if (!last || Date.now() - new Date(updatedAt).getTime() > MID_TURN_MS) return null;
  const waitingOnTools = last.role === "assistant" && (last.tool_calls ?? []).length > 0 && !(last.actions ?? []).some((action) => action.status === "pending");
  if (last.role !== "user" && last.role !== "tool" && !waitingOnTools) return null;
  if (conversation.stopped_at && new Date(conversation.stopped_at) >= new Date(since)) return null;
  return { where: "orbit", steps: steps(), current: null, since: new Date(since).toISOString() };
}

export async function getConversation(actor: UserActor, id: string) {
  const before = await withActor(actor, async (db) => {
    await readConversation(db, actor, id);
    return readMessages(db, id);
  });
  await settleStuckActions(actor, id, before);
  return withActor(actor, async (db) => {
    const conversation = await readConversation(db, actor, id);
    const messages = await readMessages(db, id);
    const job = await db.query<JobProgress>(
      `select status, created_at, claimed_at, events from crm.ai_companion_jobs
       where conversation_id = $1 and status in ('queued', 'running') order by created_at desc limit 1`,
      [id],
    );
    const shown = messages
      .filter((row) => row.role !== "tool")
      .filter((row) => row.role === "user" || row.content || (row.tool_calls ?? []).length > 0 || (row.actions ?? []).length > 0);
    const briefToday = shown.some((row) => row.model === BRIEF_MESSAGE_MODEL)
      ? (await db.query("select 1 from crm.daily_briefs where conversation_id = $1 and day = $2::date", [id, londonDay(new Date())])).rowCount !== 0
      : false;
    return {
      conversation: summary(conversation),
      messages: [...shown.filter((row) => row.steering !== "waiting"), ...shown.filter((row) => row.steering === "waiting")]
        .map(display)
        .map((message) => (briefToday || (!message.suggestsTasks && !message.suggestsClosing) ? message : { ...message, suggestsTasks: undefined, suggestsClosing: undefined })),
      working: workingState(messages, conversation, job.rows[0] ?? null),
    };
  });
}

export async function deleteConversation(actor: UserActor, id: string, fetchImpl: typeof fetch = fetch) {
  const files = await withActor(actor, async (db) => {
    await readConversation(db, actor, id);
    const removed = await db.query<{ id: string }>("delete from crm.chat_files where conversation_id = $1 returning id", [id]);
    await db.query("delete from crm.assistant_conversations where id = $1", [id]);
    return removed.rows.map((row) => row.id);
  });
  await removeChatObjects(files, fetchImpl);
}

export const KEEPS_CLAUDE = "This chat uses Claude. Start a new chat to use ChatGPT.";
export const KEEPS_CHATGPT = "This chat uses ChatGPT. Start a new chat to use Claude.";

async function openConversation(
  actor: UserActor,
  input: { conversationId?: string | null; model: string; reasoning: ReasoningLevel; webSearch: boolean; title?: string },
) {
  return withActor(actor, async (db) => {
    if (input.conversationId) {
      const current = await readConversation(db, actor, input.conversationId);
      const was = chatProvider(current);
      const now = agentProvider(input.model);
      if (was && now && was !== now) throw new AssistantError(was === "claude" ? KEEPS_CLAUDE : KEEPS_CHATGPT);
      const result = await db.query<ConversationRow>(
        `update crm.assistant_conversations set model = $2, reasoning = $3, web_search = $4, updated_at = now()
         where id = $1 returning ${CONVERSATION_COLUMNS}`,
        [input.conversationId, input.model, input.reasoning, input.webSearch],
      );
      return result.rows[0];
    }
    const result = await db.query<ConversationRow>(
      `insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search)
       values ($1, $2, $3, $4, $5, $6) returning ${CONVERSATION_COLUMNS}`,
      [actor.workspaceId, actor.userId, input.title || "New chat", input.model, input.reasoning, input.webSearch],
    );
    return result.rows[0];
  });
}

function clipResult(content: string, max: number) {
  return content.length > max
    ? `${content.slice(0, max)}\n[Cut ${content.length - max} characters to save space. Call the tool again if you need the rest.]`
    : content;
}

function weight(message: ChatMessage) {
  const calls = message.role === "assistant" && message.tool_calls ? message.tool_calls.reduce((sum, call) => sum + call.function.arguments.length, 0) : 0;
  return (typeof message.content === "string" ? message.content.length : 0) + calls;
}

function userContent(row: MessageRow) {
  const note = chatFileNote(row.files ?? []);
  const typed = expandMentions(row.content);
  return [typed.trim() ? typed : "", note, row.page_context ?? ""].filter(Boolean).join("\n\n");
}

export function history(all: MessageRow[], budget = HISTORY_BUDGET, context = ""): ChatMessage[] {
  const rows = all.filter((row) => row.steering !== "waiting");
  const answered = new Set(rows.filter((row) => row.role === "tool").map((row) => row.tool_call_id));
  const anchor = anchorOf(rows);
  const lastUser = anchor ? rows.indexOf(anchor) : -1;
  const messages: ChatMessage[] = [];
  const results = new Map<string, number[]>();
  rows.forEach((row, index) => {
    if (row.role === "tool" && row.tool_call_id) results.set(row.tool_call_id, [...(results.get(row.tool_call_id) ?? []), index]);
  });
  const called = new Set(rows.flatMap((row) => (row.role === "assistant" ? (row.tool_calls ?? []).map((call) => call.id) : [])));
  const placed = new Set<string>();
  const result = (index: number): ChatMessage => {
    const row = rows[index];
    return { role: "tool", tool_call_id: row.tool_call_id!, content: clipResult(row.content, index > lastUser ? CURRENT_RESULT_MAX : OLD_RESULT_MAX) };
  };
  let anchorAt = -1;
  rows.forEach((row, index) => {
    if (row.role === "user") {
      if (index === lastUser) anchorAt = messages.length;
      messages.push({ role: "user", content: index === lastUser && context ? `${userContent(row)}\n\n${context}` : userContent(row) });
    } else if (row.role === "tool" && row.tool_call_id) {
      if (!called.has(row.tool_call_id)) messages.push(result(index));
    } else if (row.role === "assistant") {
      const calls = (row.tool_calls ?? []).filter((call) => answered.has(call.id) && !placed.has(call.id));
      if (calls.length === 0 && !row.content.trim()) return;
      const state = row.provider_state ?? null;
      messages.push(
        calls.length > 0
          ? { role: "assistant", content: row.content || null, tool_calls: calls, state }
          : { role: "assistant", content: row.content || "", state },
      );
      for (const call of calls) placed.add(call.id);
      const answers = calls.flatMap((call) => results.get(call.id) ?? []).sort((first, second) => first - second);
      for (const at of answers) messages.push(result(at));
    }
  });
  if (messages[0]?.role === "assistant") {
    messages.unshift({ role: "user", content: BRIEF_PREFACE });
    if (anchorAt >= 0) anchorAt += 1;
  }
  const suffix = new Array<number>(messages.length + 1).fill(0);
  for (let index = messages.length - 1; index >= 0; index -= 1) suffix[index] = suffix[index + 1] + weight(messages[index]);
  if (suffix[0] <= budget) return messages;
  const starts = messages.flatMap((message, index) => (message.role === "user" && (anchorAt < 0 || index <= anchorAt) ? [index] : []));
  const start = starts.find((index) => suffix[index] <= budget) ?? starts[starts.length - 1] ?? 0;
  const kept = messages.slice(start);
  const first = kept[0];
  if (first?.role === "user") {
    kept[0] = { role: "user", content: `(Earlier parts of this conversation were left out to save space. Ask the user if you need something from them.)\n\n${first.content}` };
  }
  return kept;
}

export const BRIEF_PREFACE =
  "(Orbit wrote the user's morning brief overnight and opened this conversation with it. The next message is that brief, not something the user wrote. " +
  `Each line under ${QUIET_HEADING} ends with "${SUGGESTED_TASK}" and a task. When the user says "${CREATE_THOSE}" or asks for those tasks, first call list_tasks once with mine true and skip any opportunity that already has an open task. Then call create_task once for each remaining suggestion, all in one round so each gets its own approval card: the suggested text as title, the id from the opportunity's /opportunities/<id> link as opportunityId, and today as dueDate unless the user says otherwise. Don't search for the records. Each line under ${LOOKS_DONE_HEADING} is an open task with a call, email or meeting that may have done it. When the user says "${CLOSE_THOSE}" or asks to close those tasks, first call list_tasks once with mine true, then call update_task once for each of those tasks that still has an open looksDone, all in one round so each gets its own approval card: the task's id as taskId, completed true and the looksDone activityId as activityId, and nothing else. Skip any task that is done or has no looksDone now.)`;

export function briefTitle(day: string) {
  const date = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return "Brief";
  const label = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(date);
  return `Brief, ${label.replace(/,/g, "")}`;
}

export async function openBrief(
  actor: UserActor,
  id: string,
  input: { model?: unknown; reasoning?: unknown; webSearch?: unknown } = {},
) {
  if (!isUuid(id)) throw new CrmError("not_found", "That brief doesn't exist.", 404);
  const settings = input.model === undefined ? (await chatDefaults(actor)).settings : settingsFor(input.model, input.reasoning);
  const conversationId = await withActor(actor, async (db) => {
    const found = await db.query<{ day: string; body: string; conversation_id: string | null }>(
      `select day::text, body, conversation_id from crm.daily_briefs
       where id = $1 and user_id = $2 and workspace_id = $3 for update`,
      [id, actor.userId, actor.workspaceId],
    );
    const brief = found.rows[0];
    if (!brief) throw new CrmError("not_found", "That brief doesn't exist.", 404);
    if (brief.conversation_id) {
      const existing = await db.query(
        "select 1 from crm.assistant_conversations where id = $1 and user_id = $2 and archived_at is null",
        [brief.conversation_id, actor.userId],
      );
      if (existing.rowCount) {
        await db.query("update crm.daily_briefs set read_at = coalesce(read_at, now()) where id = $1", [id]);
        return brief.conversation_id;
      }
    }
    const created = await db.query<{ id: string }>(
      `insert into crm.assistant_conversations (workspace_id, user_id, title, model, reasoning, web_search)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [actor.workspaceId, actor.userId, briefTitle(brief.day), settings.model, settings.reasoning, input.webSearch === true],
    );
    const conversation = created.rows[0].id;
    await db.query(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, model)
       values ($1, $2, $3, 'assistant', $4, $5)`,
      [conversation, actor.workspaceId, actor.userId, brief.body, BRIEF_MESSAGE_MODEL],
    );
    await db.query("update crm.daily_briefs set read_at = now(), conversation_id = $2 where id = $1", [id, conversation]);
    return conversation;
  });
  return getConversation(actor, conversationId);
}

function titleFrom(message: string) {
  const clean = plainMentions(message).replace(/\s+/g, " ").trim();
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1).trimEnd()}…` : clean || "New chat";
}

async function declinePending(actor: UserActor, conversationId: string, rows: MessageRow[], reason: string) {
  for (const row of rows) {
    if (!(row.actions ?? []).some((action) => action.status === "pending" && !action.agent)) continue;
    const { claimed } = await claimActions(actor, row.id, (action) => (action.status === "pending" && !action.agent ? "declined" : null), { strict: false });
    for (const action of claimed) {
      await insertMessage(actor, conversationId, {
        role: "tool",
        content: toolJson({ declined: true, message: reason }),
        toolCallId: action.id,
        toolName: action.name,
      });
    }
  }
}

const LEASE_SLACK_MS = 15_000;
const DETACHED_MS = 120_000;
const FOLLOW_ON_MS = 45_000;
const BLOCKED = `exists (select 1 from crm.assistant_messages b where b.conversation_id = $1 and (b.actions @> '[{"status":"pending"}]'::jsonb or b.actions @> '[{"status":"running"}]'::jsonb))
  or exists (select 1 from crm.ai_companion_jobs j where j.conversation_id = $1 and j.status in ('queued', 'running'))`;

export async function moveWaiting(db: Db, conversationId: string, as: Steering | null, ids?: string[]) {
  const waiting = await db.query<{ id: string }>(
    `select id from crm.assistant_messages
     where conversation_id = $1 and role = 'user' and steering = 'waiting' and ($2::uuid[] is null or id = any($2::uuid[]))
     order by seq for update`,
    [conversationId, ids ?? null],
  );
  for (const row of waiting.rows) await db.query("update crm.assistant_messages set steering = $2, seq = default where id = $1", [row.id, as]);
  return waiting.rows.map((row) => row.id);
}

async function takeWaiting(actor: UserActor, conversationId: string, as: Steering | null, options: { unlessBlocked?: boolean; runner?: string } = {}) {
  return withActor(actor, async (db) => {
    if (options.runner) {
      const lease = await db.query<{ turn_runner: string | null }>("select turn_runner from crm.assistant_conversations where id = $1 for update", [conversationId]);
      if (lease.rows[0]?.turn_runner !== options.runner) return null;
    }
    if (options.unlessBlocked) {
      const blocked = await db.query<{ blocked: boolean }>(`select (${BLOCKED}) as blocked`, [conversationId]);
      if (blocked.rows[0]?.blocked) return [];
    }
    return moveWaiting(db, conversationId, as);
  });
}

async function steersReady(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ ready: boolean }>(
      `select exists (select 1 from crm.assistant_messages where conversation_id = $1 and role = 'user' and steering = 'waiting')
         and not (${BLOCKED}) as ready`,
      [conversationId],
    );
    return result.rows[0]?.ready === true;
  });
}

async function claimTurn(actor: UserActor, conversationId: string, runner: string, until: number, force: boolean) {
  return withActor(actor, async (db) => {
    const result = await db.query(
      `update crm.assistant_conversations set turn_runner = $2, turn_until = $3
       where id = $1 and ($4 or turn_runner is null or turn_runner = $2 or turn_until is null or turn_until < now())
       returning id`,
      [conversationId, runner, new Date(until), force],
    );
    return (result.rowCount ?? 0) > 0;
  });
}

async function releaseTurn(actor: UserActor, conversationId: string, runner: string) {
  await withActor(actor, (db) =>
    db.query("update crm.assistant_conversations set turn_runner = null, turn_until = null where id = $1 and turn_runner = $2", [conversationId, runner]),
  );
}

type Opening = "turn" | "steers";

async function runTurns(actor: UserActor, conversation: ConversationRow, emit: Emit, options: TurnOptions, opening: Opening, held?: string) {
  if (options.headless) {
    await runLoop(actor, conversation, emit, options);
    return true;
  }
  const runner = held ?? randomUUID();
  const owned = { ...options, runner };
  let next = opening;
  let ran = false;
  let claimed = Boolean(held);
  for (;;) {
    if (!claimed && !(await claimTurn(actor, conversation.id, runner, options.deadline + LEASE_SLACK_MS, next === "turn"))) return ran;
    claimed = false;
    let carryOn = false;
    try {
      for (;;) {
        if (next === "steers") {
          const ids = await takeWaiting(actor, conversation.id, null, { unlessBlocked: true, runner });
          if (!ids) return ran;
          if (ids.length === 0) break;
          emit({ type: "steered", ids });
        }
        ran = true;
        const finished = await runLoop(actor, conversation, emit, owned);
        next = "steers";
        if (!finished || options.detach || options.deadline - Date.now() < FOLLOW_ON_MS) return ran;
      }
      carryOn = true;
    } finally {
      await releaseTurn(actor, conversation.id, runner).catch(() => undefined);
    }
    if (!carryOn || options.deadline - Date.now() < FOLLOW_ON_MS || !(await steersReady(actor, conversation.id))) return ran;
  }
}

export function companionTools(options: ToolOptions) {
  return assistantTools(options)
    .filter((tool) => tool.name !== "find_tools")
    .map((tool) => ({
      name: tool.name,
      description: toolDescription(tool).replace(UNSEEN_IMAGE_LINE, SEEN_IMAGE_LINE),
      parameters: tool.parameters,
      write: Boolean(tool.write),
    }));
}

type Refusal = { error: string; field: string | null };

export async function refusedWrites(actor: UserActor, writes: ToolCall[], switches?: ToolSwitches) {
  const refused = new Map<string, Refusal>();
  for (const call of writes) {
    const hidden = switches ? hiddenToolRefusal(call.function.name, switches) : null;
    if (hidden) {
      refused.set(call.id, { error: hidden, field: null });
      continue;
    }
    const timing = resolveToolCall(call.function.name, parseArgs(call.function.arguments));
    const timingRefusal = timing ? await taskTimingRefusalFor(actor, timing.name, timing.args) : null;
    if (timingRefusal) {
      refused.set(call.id, timingRefusal);
      continue;
    }
    const docsRefusal = timing ? await taskDocsRefusalFor(actor, timing.name, timing.args) : null;
    if (docsRefusal) {
      refused.set(call.id, docsRefusal);
      continue;
    }
    const repeatRefusal = timing ? await taskRepeatRefusalFor(actor, timing.name, timing.args) : null;
    if (repeatRefusal) {
      refused.set(call.id, repeatRefusal);
      continue;
    }
    const unusable = toolRefusal(call.function.name, parseArgs(call.function.arguments));
    if (unusable) {
      refused.set(call.id, { error: unusable, field: null });
      continue;
    }
    const reason = await crossWorkspaceRefusal(actor, call.function.name, parseArgs(call.function.arguments)).catch(() => null);
    if (reason) refused.set(call.id, { error: reason, field: "workspace" });
  }
  return refused;
}

const CROSS_BRAND_NOUNS: Record<string, string> = {
  send_email: "email",
  save_email_draft: "email",
  change_scheduled_email: "email",
  save_email_template: "email template",
  save_doc: "doc",
  create_proposal: "proposal",
  update_proposal: "proposal",
  update_proposal_steps: "proposal",
  revise_proposal: "proposal",
  send_proposal: "proposal",
  create_proposal_template: "proposal template",
  update_proposal_template: "proposal template",
  create_meeting_invite: "invite",
  log_activity: "activity",
  remember: "note",
  eclipse_action: "Eclipse action",
  linear_create_issue: "issue",
  team_chat: "message",
};

function memoryWorkspaces(content: string) {
  try {
    const parsed = JSON.parse(content) as { memories?: { workspaceId?: unknown }[] };
    return (parsed.memories ?? []).map((memory) => memory.workspaceId).filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export async function crossBrandWorkspaces(actor: UserActor, rows: Pick<MessageRow, "role" | "tool_calls" | "content" | "tool_name">[]) {
  const wanted = rows
    .flatMap((row) => (row.role === "assistant" ? (row.tool_calls ?? []) : []))
    .filter((call) => WORKSPACE_READ_TOOLS.has(call.function.name))
    .map((call) => parseArgs(call.function.arguments).workspace)
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
  const remembered = rows.flatMap((row) => (row.role === "tool" && row.tool_name === "recall" ? memoryWorkspaces(row.content) : []));
  if (wanted.length === 0 && remembered.length === 0) return [];
  const actors = await workspaceActors(actor);
  const names = new Set<string>();
  for (const value of wanted) {
    const found = value.trim().toLowerCase() === "all" ? actors : [matchWorkspace(actors, value)];
    for (const item of found) if (item && item.workspaceId !== actor.workspaceId) names.add(item.workspaceName);
  }
  for (const id of remembered) {
    const found = actors.find((item) => item.workspaceId === id);
    if (found && found.workspaceId !== actor.workspaceId) names.add(found.workspaceName);
  }
  return [...names];
}

export function crossBrandLine(name: string, workspaces: string[]) {
  const noun = CROSS_BRAND_NOUNS[findTool(name)?.name ?? name];
  if (!noun || workspaces.length === 0) return null;
  return `This chat read ${workspaces.join(" and ")} data. Check nothing from it is in this ${noun}.`;
}

function cardFor(call: ToolCall, names: Map<string, string>, crossBrand: string[]) {
  const described = describeAction(call.function.name, parseArgs(call.function.arguments), names);
  const warning = crossBrandLine(call.function.name, crossBrand);
  return warning ? { ...described, lines: [...described.lines, warning] } : described;
}

export async function actionCard(actor: UserActor, call: ToolCall, rows: MessageRow[]) {
  const args = parseArgs(call.function.arguments);
  const names = await recordNames(actor, [args], [call.function.name]).catch(() => new Map<string, string>());
  const crossBrand = await crossBrandWorkspaces(actor, rows).catch(() => []);
  const alternative = actionAlternative(call.function.name);
  return {
    id: call.id,
    name: call.function.name,
    ...cardFor(call, names, crossBrand),
    ...docLinkOf(call.function.name, args),
    ...(alternative ? { alternative } : {}),
    status: "pending" as const,
  };
}

const STEERS_PER_FETCH = 20;

const STEER_LINK_SECONDS = 3_600;

async function steerImages(files: ChatFile[], fetchImpl: typeof fetch): Promise<CompanionImage[]> {
  if (!storageConfigured()) return [];
  const images: CompanionImage[] = [];
  for (const file of files.filter(isChatImage)) {
    const url = await signedDownloadUrl(chatFileKey(file.id), { expiresIn: STEER_LINK_SECONDS }, fetchImpl).catch(() => null);
    if (url) images.push({ fileId: file.id, name: file.name, mediaType: file.contentType, url });
  }
  return images;
}

export async function companionSteers(auth: AuthenticatedCompanion, jobId: string, fetchImpl: typeof fetch = fetch): Promise<CompanionSteer[]> {
  const { conversationId, email } = await companionJobConversation(auth, jobId);
  if (email) return [];
  const rows = await withActor(auth.actor, async (db) => {
    const result = await db.query<MessageRow>(
      `select ${MESSAGE_COLUMNS} from crm.assistant_messages
       where conversation_id = $1 and role = 'user' and steering = 'waiting' order by seq limit ${STEERS_PER_FETCH}`,
      [conversationId],
    );
    return result.rows;
  });
  const steers: CompanionSteer[] = [];
  for (const row of rows) {
    const text = [expandMentions(row.content).trim() ? expandMentions(row.content) : "", chatFileNote(row.files ?? [], { seesImages: true }), row.page_context ?? ""].filter(Boolean).join("\n\n");
    steers.push({ id: row.id, text, images: await steerImages(row.files ?? [], fetchImpl), composed: true });
  }
  return steers;
}

export async function isBriefConversation(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => {
    const result = await db.query("select 1 from crm.assistant_messages where conversation_id = $1 and model = $2 limit 1", [
      conversationId,
      BRIEF_MESSAGE_MODEL,
    ]);
    return (result.rowCount ?? 0) > 0;
  });
}

export async function promptFor(actor: UserActor, conversation: ConversationRow, options: { headless?: boolean; fetchImpl?: typeof fetch; seesImages?: boolean } = {}) {
  let steady = true;
  const fallback = <T,>(value: T) => () => {
    steady = false;
    return value;
  };
  const [links, about, colleagues, brief, briefChat, focus, brand, workspaces, eclipse, linear, mcpServers] = await Promise.all([
    userLinks(actor).catch(fallback(null)),
    getPersonalContext(actor).catch(fallback(null)),
    getColleagues(actor).catch(fallback([])),
    latestBrief(actor).catch(() => null),
    isBriefConversation(actor, conversation.id).catch(() => false),
    withActor(actor, async (db) =>
      (
        await db.query<{ content: string }>(
          "select content from crm.assistant_messages where conversation_id = $1 and role = 'user' order by seq desc limit 2",
          [conversation.id],
        )
      ).rows
        .map((row) => row.content)
        .join("\n"),
    ).catch(() => ""),
    brandOrEmpty(actor),
    workspaceActors(actor)
      .then((list) => list.map((item) => ({ id: item.workspaceId, name: item.workspaceName })))
      .catch(fallback([])),
    eclipseAvailable(actor, {
      fetchImpl: options.fetchImpl,
      onFallback: () => {
        steady = false;
      },
    }),
    linearHere(actor).catch(fallback(false)),
    listMcpServers(actor)
      .then((list) => list.map((server) => server.name))
      .catch(fallback<string[]>([])),
  ]);
  if (brand.unread) steady = false;
  const learned = await memoryBriefing(actor, { focus }).catch(() => "");
  const shown = options.headless ? [] : workspaces;
  return {
    system: systemPrompt(actor, { links, about: aboutYouSection(about, colleagues), brand, workspaces: shown, sections: { eclipse, linear, mcpServers }, seesImages: options.seesImages }),
    learned,
    briefReady: Boolean(brief) && !briefChat,
    tools: { multiWorkspace: shown.length > 1, eclipse, linear, mcp: mcpServers.length > 0 } satisfies ToolOptions,
    steady,
  };
}

function contextFor(now: Date, conversation: ConversationRow, prompt: { learned: string; briefReady: boolean }, fence: string) {
  return turnContext({ now, webSearch: conversation.web_search, briefReady: prompt.briefReady, notes: prompt.learned, fence });
}

async function savedContext(actor: UserActor, conversation: ConversationRow, rows: MessageRow[], prompt: { learned: string; briefReady: boolean }) {
  const user = anchorOf(rows.filter((row) => row.steering !== "waiting"));
  if (!user) return "";
  if (user.turn_context) return user.turn_context;
  const rendered = contextFor(new Date(), conversation, prompt, messageFence(user.id));
  return withActor(actor, async (db) => {
    const saved = await db.query("update crm.assistant_messages set turn_context = $2 where id = $1 and turn_context is null", [user.id, rendered]);
    if ((saved.rowCount ?? 0) > 0) return rendered;
    const stored = await db.query<{ turn_context: string | null }>("select turn_context from crm.assistant_messages where id = $1", [user.id]);
    return stored.rows[0]?.turn_context ?? rendered;
  });
}

function historyCalls(rows: Pick<MessageRow, "tool_calls">[]) {
  return rows.flatMap((row) => (row.tool_calls ?? []).map((call) => ({ name: call.function.name, arguments: call.function.arguments })));
}

function historyUse(rows: Pick<MessageRow, "tool_calls">[]) {
  return usedDomains(historyCalls(rows));
}

function toolsFor(rows: MessageRow[], options: ToolOptions) {
  const calls = historyCalls(rows);
  return toolDefinitions({ ...options, domains: loadedDomains(calls), used: usedDomains(calls) });
}

function rowSignature(row: MessageRow) {
  return JSON.stringify([row.content.length, row.content.slice(-200), row.tool_calls, row.actions, row.steering, row.sources]);
}

async function rowsAfter(actor: UserActor, conversationId: string, seq: string) {
  return withActor(actor, async (db) => {
    const result = await db.query<MessageRow>(
      `select ${MESSAGE_COLUMNS} from crm.assistant_messages where conversation_id = $1 and seq > $2::bigint order by seq`,
      [conversationId, seq],
    );
    return result.rows;
  });
}

async function newestSeq(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ seq: string | null }>("select max(seq)::text as seq from crm.assistant_messages where conversation_id = $1", [conversationId]);
    return result.rows[0]?.seq ?? "0";
  });
}

async function runCompanionTurn(
  actor: UserActor,
  conversation: ConversationRow,
  provider: AgentProvider,
  apiModel: string,
  emit: Emit,
  deadline: number,
  signal?: AbortSignal,
  headless?: HeadlessTurn,
  fetchImpl?: typeof fetch,
  detach?: boolean,
) {
  const online = (await companionOnline(actor)) || (await companionWorking(actor));
  if (!online && (!headless || (await listCompanions(actor)).length === 0)) throw new AssistantError(await companionOfflineMessage(actor));
  if (online && !headless && (await companionOutdated(actor))) throw new AssistantError(AGENT_UPDATE_MESSAGE);
  const baseline = await newestSeq(actor, conversation.id);
  const before = await withActor(actor, (db) => readMessages(db, conversation.id));
  const folded = new Set(before.filter((row) => row.steering === "folded").map((row) => row.id));
  const prompt = await promptFor(actor, conversation, { headless: Boolean(headless), fetchImpl, seesImages: true });
  const jobId = await enqueueCompanionJob(
    actor,
    conversation.id,
    {
      provider,
      ...(prompt.steady ? {} : { steady: false }),
      model: apiModel,
      effort: conversation.reasoning as Effort,
      webSearch: conversation.web_search,
      system: `${prompt.system}\n\n${ALL_TOOLS_LOADED}`,
      tools: companionTools(prompt.tools),
    },
    {
      agentMailId: headless?.agentMailId ?? null,
      switches: { multiWorkspace: prompt.tools.multiWorkspace === true, eclipse: prompt.tools.eclipse === true, linear: prompt.tools.linear === true, mcp: prompt.tools.mcp === true },
    },
  );
  if (headless) {
    headless.queued?.({ jobId, online });
    return;
  }
  if (detach) return;
  await followCompanionJob(actor, conversation.id, jobId, baseline, folded, emit, deadline, signal);
}

async function followCompanionJob(
  actor: UserActor,
  conversationId: string,
  jobId: string,
  baseline: string,
  folded: Set<string>,
  emit: Emit,
  deadline: number,
  signal?: AbortSignal,
) {
  const shown = new Map<string, string>();
  const sync = async () => {
    for (const row of await rowsAfter(actor, conversationId, baseline)) {
      if (row.role === "user") {
        if (row.steering === "folded" && !folded.has(row.id)) {
          folded.add(row.id);
          emit({ type: "steered", ids: [row.id] });
        }
        continue;
      }
      if (row.role !== "assistant") continue;
      const signature = rowSignature(row);
      if (shown.get(row.id) === signature) continue;
      const first = !shown.has(row.id);
      shown.set(row.id, signature);
      if (first && !row.content && (row.tool_calls ?? []).length === 0 && (row.actions ?? []).length === 0) continue;
      emit({ type: "message", message: display(row) });
      if ((row.actions ?? []).length > 0) emit({ type: "actions", messageId: row.id, actions: row.actions ?? [] });
    }
  };
  const started = Date.now();
  let seen = 0;
  let draft: string | null = null;
  let queuedNotice = false;
  while (Date.now() < deadline - 5_000) {
    if (signal?.aborted) {
      await cancelCompanionJob(actor, jobId);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, COMPANION_POLL_MS));
    const job = await readCompanionJob(actor, jobId);
    for (const event of job.events.slice(seen)) emit(event);
    seen = job.events.length;
    if (job.status === "running" && job.draft && job.draft !== draft) {
      draft = job.draft;
      emit({ type: "draft", text: withoutMarkers(job.draft) });
    }
    await sync();
    if (job.status === "done" || job.status === "failed" || job.status === "cancelled") {
      await sync();
      return;
    }
    if (job.status === "queued" && Date.now() - started > COMPANION_CLAIM_MS) {
      if (await companionBusy(actor, jobId)) {
        if (!queuedNotice) emit({ type: "waiting", message: "Waiting for your Mac to finish another answer." });
        queuedNotice = true;
        continue;
      }
      await cancelCompanionJob(actor, jobId);
      throw new AssistantError("Orbit Agent on your Mac isn't picking up. Check it's still running, then try again.");
    }
  }
  emit({ type: "waiting", message: "Still working on your Mac." });
}

export type HeadlessTurn = { agentMailId: string; queued?: (job: { jobId: string; online: boolean }) => void };

type TurnOptions = { deadline: number; fetchImpl?: typeof fetch; signal?: AbortSignal; headless?: HeadlessTurn; detach?: boolean; runner?: string };

export const HEADLESS_MODEL_ERROR = "Email jobs only run on Orbit Agent, so they need a Claude or ChatGPT account model.";

async function turnMarker(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => {
    const result = await db.query<{ stopped_at: Date | null; last_user: string | null }>(
      `select c.stopped_at,
         (select m.id from crm.assistant_messages m where m.conversation_id = c.id and m.role = 'user' and m.steering is null order by m.seq desc limit 1) as last_user
       from crm.assistant_conversations c where c.id = $1`,
      [conversationId],
    );
    const row = result.rows[0];
    return row ? `${row.stopped_at ? new Date(row.stopped_at).toISOString() : ""}|${row.last_user ?? ""}` : "";
  });
}

export async function connectedSources(actor: UserActor): Promise<ModelSource[]> {
  const companions = await listCompanions(actor);
  return [
    ...(companions.some((companion) => companion.accounts.claude !== false) ? (["claude"] as const) : []),
    ...(companions.some((companion) => companion.accounts.codex) ? (["chatgpt"] as const) : []),
  ];
}

export async function lastChatSettings(actor: UserActor): Promise<{ model: string; reasoning: string } | null> {
  return withActor(actor, async (db) => {
    const result = await db.query<{ model: string; reasoning: string }>(
      `select c.model, c.reasoning
       from crm.assistant_messages m
       join crm.assistant_conversations c on c.id = m.conversation_id
       where m.user_id = $1 and m.role = 'user' and c.user_id = $1
         and not exists (select 1 from crm.agent_mail_threads t where t.conversation_id = c.id)
       order by m.created_at desc
       limit 1`,
      [actor.userId],
    );
    return result.rows[0] ?? null;
  });
}

export async function chatDefaults(actor: UserActor) {
  const [last, connected] = await Promise.all([lastChatSettings(actor).catch(() => null), connectedSources(actor).catch(() => null)]);
  return { connected, last, settings: startingSettings([last], connected ?? []) };
}

export async function stopConversation(actor: UserActor, id: string) {
  await withActor(actor, async (db) => {
    await readConversation(db, actor, id);
    await db.query("update crm.assistant_conversations set stopped_at = now() where id = $1", [id]);
    await cancelConversationJobs(db, id);
    await expireAgentCards(db, { conversationId: id });
    await moveWaiting(db, id, null);
  });
}

async function runLoop(actor: UserActor, conversation: ConversationRow, emit: Emit, options: TurnOptions) {
  const baseline = await turnMarker(actor, conversation.id).catch(() => null);
  const stop = new AbortController();
  const watch =
    baseline === null
      ? null
      : setInterval(() => {
          void turnMarker(actor, conversation.id).then(
            (marker) => {
              if (marker !== baseline) stop.abort();
            },
            () => undefined,
          );
        }, STOP_POLL_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  try {
    await runRounds(actor, conversation, emit, { ...options, signal });
    return !signal.aborted;
  } catch (error) {
    if (!(error instanceof AssistantError)) throw error;
    if (error instanceof StoppedError || signal.aborted) return false;
    const failed = await insertMessage(actor, conversation.id, {
      role: "assistant",
      content: failureReply(error.message),
      ...(agentProvider(conversation.model) ? { model: ORBIT_NOTICE_MODEL } : {}),
    });
    emit({ type: "message", message: display(failed) });
    return true;
  } finally {
    if (watch) clearInterval(watch);
  }
}

const DRAFT_EVERY_MS = 80;

function draftEmitter(emit: Emit) {
  let last = 0;
  return (text: string) => {
    const now = Date.now();
    if (now - last < DRAFT_EVERY_MS) return;
    last = now;
    emit({ type: "draft", text: withoutMarkers(text) });
  };
}

async function runRounds(actor: UserActor, conversation: ConversationRow, emit: Emit, options: TurnOptions) {
  const { deadline, fetchImpl, signal } = options;
  const chosen = assistantModel(conversation.model);
  const pickUp = async () => {
    if (options.headless || !options.runner) return true;
    const ids = await takeWaiting(actor, conversation.id, "folded", { runner: options.runner });
    if (!ids) return false;
    if (ids.length > 0) emit({ type: "steered", ids });
    return true;
  };
  const provider = agentProvider(conversation.model);
  if (chosen && provider) {
    if (!(await pickUp())) return;
    return runCompanionTurn(actor, conversation, provider, chosen.apiModel, emit, deadline, signal, options.headless, fetchImpl, options.detach);
  }
  if (options.headless) throw new AssistantError(HEADLESS_MODEL_ERROR);
  const prompt = await promptFor(actor, conversation, { fetchImpl });
  const { system, tools: toolOptions } = prompt;
  const switches = { multiWorkspace: toolOptions.multiWorkspace, eclipse: toolOptions.eclipse, linear: toolOptions.linear, mcp: toolOptions.mcp };
  let continuedAfterCut = false;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (signal?.aborted) return;
    const remaining = deadline - Date.now();
    if (remaining < 15_000) {
      const paused = await insertMessage(actor, conversation.id, {
        role: "assistant",
        content: "Ran out of time. Say \"carry on\".",
      });
      emit({ type: "message", message: display(paused) });
      return;
    }
    if (!(await pickUp())) return;
    const rows = await withActor(actor, (db) => readMessages(db, conversation.id));
    const tools = toolsFor(rows, toolOptions);
    const fence = turnFence(rows, conversation.id);
    const context = await savedContext(actor, conversation, rows, prompt);
    const messages = history(rows, HISTORY_BUDGET, context);
    if (round > 0 && messages.reduce((sum, message) => sum + weight(message), 0) > HISTORY_BUDGET) {
      const full = await insertMessage(actor, conversation.id, { role: "assistant", content: FULL_MESSAGE });
      emit({ type: "message", message: display(full) });
      return;
    }
    const result = await complete({
      model: conversation.model,
      reasoning: conversation.reasoning,
      webSearch: conversation.web_search,
      messages: [{ role: "system", content: system }, ...messages],
      tools,
      timeoutMs: Math.min(240_000, remaining - 5_000),
      fetchImpl,
      actor,
      signal,
      onText: draftEmitter(emit),
    });
    if (signal?.aborted) return;
    const cutOff = Boolean(result.cutOff || result.contextFull);
    const stopsHere = cutOff && (continuedAfterCut || result.toolCalls.length === 0 || Boolean(result.contextFull));
    const text = result.content.trim() ? withoutMarkers(result.content) : "";
    const saved = await insertMessage(actor, conversation.id, {
      role: "assistant",
      content: stopsHere ? [text, result.contextFull ? FULL_MESSAGE : CUT_OFF_MESSAGE].filter(Boolean).join("\n\n") : text || result.toolCalls.length > 0 ? withoutMarkers(result.content) : EMPTY_REPLY,
      toolCalls: result.toolCalls,
      sources: result.sources,
      model: result.model,
      usage: result.usage,
      state: result.state ?? null,
    });
    const blocked = result.toolCalls.filter((call) => cutOff || argsOf(call.function.arguments) === null);
    for (const call of blocked) {
      await insertMessage(actor, conversation.id, {
        role: "tool",
        content: toolJson({ error: cutOff ? CUT_OFF_CALL : BROKEN_CALL }),
        toolCallId: call.id,
        toolName: call.function.name,
      });
    }
    emit({ type: "message", message: display(saved) });
    if (stopsHere || result.toolCalls.length === 0) return;
    if (cutOff) {
      continuedAfterCut = true;
      continue;
    }
    const runnable = result.toolCalls.filter((call) => !blocked.includes(call));
    const reads = runnable.filter((call) => !isWriteCall(call.function.name, parseArgs(call.function.arguments)));
    let writes = runnable.filter((call) => isWriteCall(call.function.name, parseArgs(call.function.arguments)));
    await Promise.all(
      reads.map(async (call) => {
        const label = toolLabel(call.function.name);
        emit({ type: "tool", id: call.id, name: call.function.name, label, status: "running" });
        const output = await runTool(actor, call.function.name, parseArgs(call.function.arguments), { deadline: deadline - 20_000, fence, ...switches, loaded: historyUse(rows) });
        if (signal?.aborted) return;
        await insertMessage(actor, conversation.id, {
          role: "tool",
          content: toolJson(output),
          toolCallId: call.id,
          toolName: call.function.name,
        });
        emit({ type: "tool", id: call.id, name: call.function.name, label, status: "done" });
      }),
    );
    if (signal?.aborted) return;
    const refused = await refusedWrites(actor, writes, switches);
    for (const call of writes.filter((entry) => refused.has(entry.id))) {
      await insertMessage(actor, conversation.id, {
        role: "tool",
        content: toolJson(refused.get(call.id)),
        toolCallId: call.id,
        toolName: call.function.name,
      });
    }
    writes = writes.filter((call) => !refused.has(call.id));
    if (writes.length > 0) {
      const unattended = new Set<string>();
      for (const call of writes) {
        if (await editsWithoutApproval(actor, call.function.name, parseArgs(call.function.arguments)).catch(() => false)) unattended.add(call.id);
      }
      const names = await recordNames(
        actor,
        writes.map((call) => parseArgs(call.function.arguments)),
        writes.map((call) => call.function.name),
      ).catch(() => new Map<string, string>());
      const crossBrand = await crossBrandWorkspaces(actor, [...rows, saved]).catch(() => []);
      let actions: AssistantAction[] = writes.map((call) => {
        const described = cardFor(call, names, crossBrand);
        const automatic = unattended.has(call.id);
        return {
          id: call.id,
          name: call.function.name,
          ...described,
          ...docLinkOf(call.function.name, parseArgs(call.function.arguments)),
          ...(automatic ? { unattended: true } : {}),
          ...(actionAlternative(call.function.name) ? { alternative: actionAlternative(call.function.name) } : {}),
          status: automatic ? "running" : "pending",
          ...(automatic ? { startedAt: new Date().toISOString() } : {}),
        };
      });
      await saveActions(actor, saved.id, actions);
      emit({ type: "actions", messageId: saved.id, actions });
      for (const call of writes.filter((entry) => unattended.has(entry.id))) {
        const label = toolLabel(call.function.name);
        emit({ type: "tool", id: call.id, name: call.function.name, label, status: "running" });
        const output = (await runTool(actor, call.function.name, parseArgs(call.function.arguments), {
          deadline: deadline - 20_000,
          callId: call.id,
          unattended: true,
          fence,
        })) as Record<string, unknown> | null;
        const failed = Boolean(output && typeof output === "object" && "error" in output);
        await insertMessage(actor, conversation.id, { role: "tool", content: toolJson(output), toolCallId: call.id, toolName: call.function.name });
        actions = await patchAction(actor, saved.id, call.id, { status: failed ? "failed" : "done", result: failed ? String((output as { error: unknown }).error) : null });
        emit({ type: "tool", id: call.id, name: call.function.name, label, status: "done" });
        emit({ type: "actions", messageId: saved.id, actions });
      }
      if (actions.some((action) => action.status === "pending")) return;
      continue;
    }
  }
  const stopped = await insertMessage(actor, conversation.id, {
    role: "assistant",
    content: STOPPED_MESSAGE,
  });
  emit({ type: "message", message: display(stopped) });
}

export async function sendMessage(
  actor: UserActor,
  input: {
    conversationId?: string | null;
    message: string;
    model: unknown;
    reasoning: unknown;
    webSearch: unknown;
    files?: unknown;
    title?: string;
    keepPending?: boolean;
    page?: unknown;
    steer?: boolean;
  },
  emit: Emit,
  options: TurnOptions,
) {
  const message = input.message.trim();
  const files = await chatFilesFor(actor, input.files);
  if (!message && files.length === 0) throw new AssistantError("Type a message first.");
  if (message.length > MESSAGE_MAX) {
    throw new AssistantError(
      `That message is ${message.length.toLocaleString("en-GB")} characters. The limit is ${MESSAGE_MAX.toLocaleString("en-GB")}. Cut ${(message.length - MESSAGE_MAX).toLocaleString("en-GB")} characters and send it again.`,
    );
  }
  if (input.steer && input.conversationId && !options.headless) {
    const conversation = await withActor(actor, (db) => readConversation(db, actor, input.conversationId!));
    emit({ type: "conversation", conversation: summary(conversation) });
    const page = await readPage(actor, input.page, message);
    const stopped = await stoppedTurn(actor, conversation);
    const user = await insertMessage(actor, conversation.id, { role: "user", content: message, files, pageContext: page, steering: stopped ? null : "waiting" });
    emit({ type: "user", message: display(user) });
    if (!stopped && (await declineAgentCards(actor, conversation.id, DECLINED_FOR_MESSAGE)) > 0) {
      const rows = await withActor(actor, (db) => readMessages(db, conversation.id));
      for (const row of rows.filter((entry) => (entry.actions ?? []).some((action) => action.agent && action.status === "declined"))) {
        emit({ type: "actions", messageId: row.id, actions: row.actions ?? [] });
      }
    }
    if (!stopped) await runTurns(actor, conversation, emit, options, "steers");
    emit({ type: "done" });
    return;
  }
  const settings = settingsFor(input.model, input.reasoning);
  const picked = assistantModel(settings.model);
  if (picked && picked.source !== "orbit") {
    const connected = await connectedSources(actor).catch(() => null);
    if (connected && !connected.includes(picked.source)) {
      const paired = (await listCompanions(actor).catch(() => [])).length > 0;
      throw new AssistantError(
        !paired
          ? `To use your ${picked.source === "claude" ? "Claude" : "ChatGPT"} account, pair your Mac in Settings › Connections, or pick one of Orbit's models.`
          : picked.source === "claude"
            ? "To use your Claude account, sign in to Claude on Orbit Agent. See Settings › Connections."
            : "To use your ChatGPT account, sign in to ChatGPT on Orbit Agent. See Settings › Connections.",
      );
    }
  }
  const conversation = await openConversation(actor, {
    conversationId: input.conversationId,
    model: settings.model,
    reasoning: settings.reasoning,
    webSearch: input.webSearch === true,
    title: input.title ? titleFrom(input.title) : titleFrom(message || files.map((file) => file.name).join(", ")),
  });
  emit({ type: "conversation", conversation: summary(conversation) });
  const rows = await withActor(actor, (db) => readMessages(db, conversation.id));
  await settleStuckActions(actor, conversation.id, rows);
  if (!input.keepPending) await declinePending(actor, conversation.id, rows, "The user moved on without confirming this action.");
  const page = await readPage(actor, input.page, message);
  if (!options.headless) {
    const earlier = (await takeWaiting(actor, conversation.id, null)) ?? [];
    if (earlier.length > 0) emit({ type: "steered", ids: earlier });
  }
  if (agentProvider(conversation.model)) await withActor(actor, (db) => cancelConversationJobs(db, conversation.id));
  const user = await insertMessage(actor, conversation.id, { role: "user", content: message, files, pageContext: page });
  emit({ type: "user", message: display(user) });
  await runTurns(actor, conversation, emit, options, "turn");
  emit({ type: "done" });
}

async function readPage(actor: UserActor, page: unknown, message: string) {
  return pageContext(actor, readPageInput(page), { taggedTaskIds: taggedTaskIds(ownText(message).own) }).catch((error) => {
    console.error("Couldn't read the page context", error instanceof Error ? error.message : error);
    return "";
  });
}

export async function resumeConversation(actor: UserActor, conversationId: string, emit: Emit, options: TurnOptions) {
  const conversation = await withActor(actor, (db) => readConversation(db, actor, conversationId));
  emit({ type: "conversation", conversation: summary(conversation) });
  const ran = await runTurns(actor, conversation, emit, options, "steers");
  if (!ran && (await steersReady(actor, conversationId))) emit({ type: "waiting", message: "Still working." });
  emit({ type: "done" });
}

async function stoppedTurn(actor: UserActor, conversation: ConversationRow) {
  if (!conversation.stopped_at) return false;
  return withActor(actor, async (db) => {
    const result = await db.query<{ stopped: boolean }>(
      `select coalesce(max(created_at) <= $2, false) as stopped from crm.assistant_messages
       where conversation_id = $1 and role = 'user' and steering is null`,
      [conversation.id, new Date(conversation.stopped_at!)],
    );
    return result.rows[0]?.stopped === true;
  });
}

async function answerWaiting(actor: UserActor, conversationId: string, deadline: number, onlyAgent: boolean, fetchImpl?: typeof fetch) {
  const conversation = await withActor(actor, (db) => readConversation(db, actor, conversationId));
  const onAgent = agentProvider(conversation.model) !== null;
  if ((onlyAgent && !onAgent) || conversation.email) return false;
  if (!(await steersReady(actor, conversationId))) return false;
  return runTurns(actor, conversation, () => undefined, { deadline, detach: onAgent, fetchImpl }, "steers");
}

const SWEEP_TURN_MS = 240_000;
const SWEEP_START_MS = 90_000;

export async function sweepWaitingSteers(until: number, options: { fetchImpl?: typeof fetch } = {}) {
  const found = await query<{ conversation_id: string; workspace_id: string; user_id: string }>("select * from private.assistant_waiting_conversations($1)", [10]);
  let answered = 0;
  for (const row of found.rows) {
    if (until - Date.now() < SWEEP_START_MS) break;
    const actor = await actorFor(row.user_id, row.workspace_id).catch(() => null);
    if (!actor) continue;
    const ran = await answerWaiting(actor, row.conversation_id, Math.min(until, Date.now() + SWEEP_TURN_MS), false, options.fetchImpl).catch((error) => {
      console.error("Couldn't answer messages left waiting", error instanceof Error ? error.message : error);
      return false;
    });
    if (ran) answered += 1;
  }
  return answered;
}

export function continueSteersLater(actor: UserActor, conversationId: string) {
  const work = async () => {
    await answerWaiting(actor, conversationId, Date.now() + DETACHED_MS, true);
  };
  const guarded = () => work().catch((error) => console.error("Couldn't answer the messages sent while Orbit Agent was working", error instanceof Error ? error.message : error));
  try {
    after(guarded);
  } catch {
    void guarded();
  }
}

export type ActionDecision = { id: string; approve: boolean; variant?: "send" };

export async function decideActions(
  actor: UserActor,
  input: { conversationId: string; decisions: ActionDecision[] },
  emit: Emit,
  options: TurnOptions,
) {
  const { conversation, rows } = await withActor(actor, async (db) => ({
    conversation: await readConversation(db, actor, input.conversationId),
    rows: await readMessages(db, input.conversationId),
  }));
  emit({ type: "conversation", conversation: summary(conversation) });
  const agentCards = rows.flatMap((row) => (row.actions ?? []).filter((action) => action.agent && input.decisions.some((decision) => decision.id === action.id)).map((action) => ({ row, action })));
  if (agentCards.length > 0) {
    for (const { row, action } of agentCards) {
      const decision = input.decisions.find((entry) => entry.id === action.id)!;
      try {
        const actions = await answerAgentCard(
          actor,
          { conversationId: conversation.id, id: action.id, approve: decision.approve, variant: decision.variant },
          { source: options.headless ? "email" : undefined, agentMailId: options.headless?.agentMailId ?? null },
        );
        emit({ type: "actions", messageId: row.id, actions });
      } catch (error) {
        if (error instanceof CrmError) throw new AssistantError(/already been answered/.test(error.message) ? "That action has already been handled." : error.message);
        throw error;
      }
    }
    emit({ type: "done" });
    return;
  }
  const decisions = new Map(input.decisions.map((decision) => [decision.id, decision.approve]));
  const approved = approvalNote(new Date());
  const variants = new Map(input.decisions.map((decision) => [decision.id, decision.variant]));
  const owner = rows.find((row) => (row.actions ?? []).some((action) => decisions.has(action.id)));
  if (!owner || decisions.size === 0) throw new AssistantError("That action is no longer available.");
  const fence = turnFence(rows.slice(0, rows.indexOf(owner) + 1), conversation.id);
  const chosen = (owner.actions ?? []).filter((action) => decisions.has(action.id));
  if (chosen.length !== decisions.size) throw new AssistantError("Some of those actions are no longer available.");
  if (chosen.some((action) => action.status !== "pending")) throw new AssistantError("That action has already been handled.");
  const callFor = (id: string) => (owner.tool_calls ?? []).find((entry) => entry.id === id);
  const runs = (action: AssistantAction) => Boolean(decisions.get(action.id) && callFor(action.id));
  const claim = await claimActions(actor, owner.id, (action) => (decisions.has(action.id) ? (runs(action) ? "running" : "declined") : null), {
    strict: true,
    extra: { startedAt: new Date().toISOString() },
  });
  const runner = options.headless ? undefined : randomUUID();
  if (runner) await claimTurn(actor, conversation.id, runner, options.deadline + LEASE_SLACK_MS, true);
  let handed = false;
  try {
    let actions = claim.actions;
    emit({ type: "actions", messageId: owner.id, actions });
    const update = async (id: string, patch: Partial<AssistantAction>) => {
      actions = await patchAction(actor, owner.id, id, patch);
      emit({ type: "actions", messageId: owner.id, actions });
    };
    for (const action of claim.claimed) {
      const call = callFor(action.id);
      if (!runs(action) || !call) {
        await insertMessage(actor, conversation.id, {
          role: "tool",
          content: toolJson({ declined: true, message: "The user declined this action." }),
          toolCallId: action.id,
          toolName: action.name,
        });
        continue;
      }
      const alternative = variants.get(action.id) ? ACTION_ALTERNATIVES[action.name] : undefined;
      const chosenAlternative = alternative && alternative.key === variants.get(action.id) ? alternative : undefined;
      const callArgs = parseArgs(call.function.arguments);
      const output = (await runTool(actor, chosenAlternative?.tool ?? call.function.name, chosenAlternative ? chosenAlternative.args(callArgs) : callArgs, {
        deadline: options.deadline - 20_000,
        callId: call.id,
        approval: action.name === "save_doc" ? approvalFor(action) : action.approval,
        source: options.headless ? "email" : undefined,
        fence,
      })) as Record<string, unknown> | null;
      const failed = Boolean(output && typeof output === "object" && "error" in output);
      await insertMessage(actor, conversation.id, {
        role: "tool",
        content: toolJson({
          approved,
          ...(output && typeof output === "object" && !Array.isArray(output) ? output : { result: output }),
          ...(chosenAlternative ? { note: `The user chose ${chosenAlternative.label}, so this ran ${chosenAlternative.tool} instead of ${action.name}.` } : {}),
        }),
        toolCallId: action.id,
        toolName: action.name,
      });
      await update(action.id, {
        status: failed ? "failed" : "done",
        result: failed ? docRefusalForCard(String((output as { error: unknown }).error)) : null,
        ...(chosenAlternative && !failed ? { chose: chosenAlternative.key, title: chosenAlternative.title(action.title), lines: chosenAlternative.lines(action.lines) } : {}),
      });
    }
    if (actions.some((entry) => entry.status === "pending")) {
      emit({ type: "done" });
      return;
    }
    handed = true;
    await runTurns(actor, conversation, emit, options, "turn", runner);
    emit({ type: "done" });
  } finally {
    if (runner && !handed) await releaseTurn(actor, conversation.id, runner).catch(() => undefined);
  }
}

export async function answerCard(actor: UserActor, input: { conversationId: string; id: string } & AgentAnswer) {
  const actions = await answerAgentCard(actor, input);
  return { actions };
}

export function readDecisions(body: Record<string, unknown>): ActionDecision[] | null {
  const variant = (value: unknown) => (value === "send" ? { variant: "send" as const } : {});
  if (typeof body.actionId === "string") return [{ id: body.actionId, approve: body.approve === true, ...variant(body.variant) }];
  if (!Array.isArray(body.decisions)) return null;
  const decisions = body.decisions.flatMap((entry) =>
    entry && typeof entry === "object" && typeof (entry as ActionDecision).id === "string"
      ? [{ id: (entry as ActionDecision).id, approve: (entry as ActionDecision).approve === true, ...variant((entry as ActionDecision).variant) }]
      : [],
  );
  return decisions.length > 0 && decisions.length <= 100 ? decisions : null;
}
