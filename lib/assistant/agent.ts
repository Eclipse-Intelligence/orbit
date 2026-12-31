import {
  BACKGROUND_STATUS_MAX,
  BACKGROUND_TASKS_MAX,
  BACKGROUND_TEXT_MAX,
  CHECK_IN_TOOL,
  DECLINED,
  EXPIRED,
  MAX_POSTS,
  QUESTION_TOOLS,
  claudeGrants,
  type AgentProvider,
  type BackgroundTask,
  type CompanionDecision,
  type CompanionImage,
  type CompanionInput,
  type CompanionMessage,
  type CompanionPermission,
  type CompanionPost,
  type GrantedPermission,
  type PermissionRule,
  type StepCall,
} from "@/companion/src/protocol";
import { agentToolLabel, agentToolLines } from "@/lib/assistant/agent-labels";
import {
  BRIEF_PREFACE,
  MESSAGE_COLUMNS,
  STUCK_MS,
  STUCK_RESULT,
  actionCard,
  anchorOf,
  moveWaiting,
  promptFor,
  readConversation,
  refusedWrites,
  type AssistantAction,
  type MessageRow,
} from "@/lib/assistant/chat";
import { approvalFor, docRefusalForCard, editsWithoutApproval } from "@/lib/assistant/docs";
import { clickupCardLink } from "@/lib/assistant/clickup-tools";
import { needsEmailConfirm, docIdsIn } from "@/lib/assistant/email-policy";
import { chatFileNote, companionFiles, visibleDiscussionFiles } from "@/lib/assistant/files";
import type { ToolCall } from "@/lib/assistant/types";
import { approvalNote, turnContext } from "@/lib/assistant/prompt";
import { ACTION_ALTERNATIVES, findTool, isWriteCall, resolveToolCall, runTool, toolJson, toolLabel } from "@/lib/assistant/tools";
import { messageFence, turnFence, withoutMarkers } from "@/lib/assistant/untrusted";
import {
  DISCUSSION_ASK,
  RUN_REQUEST_LEAD,
  UNASKED_POSTS_MAX,
  DECLINED_BECAUSE,
  DECLINED_IN_DISCUSSION,
  DECLINED_SILENTLY,
  TASK_RUN_ASK_FIRST,
  TASK_RUN_NO_COMPLETE,
  TASK_RUN_NO_HAND,
  TASK_RUN_NO_UNDO,
  TASK_RUN_OFFERED,
  closeOfferReply,
  completedTaskId,
  completesTask,
  handsTaskOver,
  notifyNeedsYouLater,
  postsRunDiscussion,
  refusedInTaskRun,
  runTaskOf,
  ticksRunChecklist,
  undoesChange,
} from "@/lib/assistant/task-run-guard";
import { agentDid, personDid, recordTaskRun, recordTaskRunInDb, type TaskRunChange } from "@/lib/assistant/task-run-events";
import { CHECK_IN_TITLE, RUN_RESUME_MODEL, resumeNote } from "@/lib/assistant/task-run-resume";
import { RULES_FULL, addTaskRunRulesInDb } from "@/lib/assistant/task-run-settings";
import { postTaskDiscussion } from "@/lib/chat/task-discussion";
import { ASSISTANT_WRITER } from "@/lib/authorship";
import { ORBIT_NOTICE_MODEL, lockJobConversation, addEvents, companionJob as jobOf, lockRunningJob, runningJob, type JobSwitches } from "@/lib/companion/jobs";
import { EMAIL_ROUNDS_MAX, THREAD_ROUNDS_MAX } from "@/lib/agent-mail/limits";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { buildPrompt, type TranscriptMessage } from "@/lib/companion/transcript";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { BRIEF_MESSAGE_MODEL } from "@/lib/learning/nightly";
import { taggedDocNames } from "@/lib/assistant/attached";
import { expandMentions, plainMentions } from "@/lib/mentions";
import { randomUUID } from "node:crypto";
import { promptHash } from "@/companion/src/prompt-hash";

export type AgentCardKind = "orbit" | "tool" | "question" | "plan" | "check";

export type AgentQuestion = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] };

export type AgentCard = {
  jobId: string;
  kind: AgentCardKind;
  call?: { name: string; arguments: string };
  input?: Record<string, unknown>;
  granted?: GrantedPermission[];
  questions?: AgentQuestion[];
  plan?: string;
  answers?: Record<string, string>;
  decision?: CompanionDecision;
  delivered?: boolean;
  callId?: string;
  subagent?: boolean;
  decidedAt?: string;
  reusable?: boolean;
};

export type AgentAnswer = { approve: boolean; always?: boolean; answers?: Record<string, string>; variant?: "send"; message?: string };

export const EMAIL_QUESTION = "The user is answering by email, where they can't pick options. Put the question in your reply instead.";
export const CARD_GONE = "That card has expired. Ask again.";
export const CANT_RUN = "This change can't run because Orbit didn't keep what it would do. Ask again.";
export const SUBAGENT_LINE = "Asked by a subagent.";
export const REUSED_ID = "This tool use id was already used in an earlier turn, so nothing ran. Call the tool again.";

const ORBIT_PREFIX = "mcp__orbit__";
export const CONTENT_MAX = 4_000_000;
const MARKER_ROOM = 200;
const WAIT_POLL_MS = 1_000;
const IMAGE_LINK_SECONDS = 3_600;
const COMMAND = /^\/[A-Za-z][\w:-]*(?:\s[\s\S]*)?$/;
const NEW_THREAD_COMMAND = /^\/(clear|new)(?:\s|$)/i;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function args(raw: string) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function cutMarker(cut: number) {
  return `\n[Cut ${cut.toLocaleString("en-GB")} characters from Orbit's copy. The model received all of it.]`;
}

export function kept(text: string, total = text.length) {
  if (total <= CONTENT_MAX) return text;
  const room = CONTENT_MAX - MARKER_ROOM;
  return `${text.slice(0, room)}${cutMarker(total - room)}`;
}

function piece(current: number, content: string, total: number) {
  if (total <= CONTENT_MAX) return content;
  const room = CONTENT_MAX - MARKER_ROOM;
  if (current >= room) return "";
  const take = room - current;
  return content.length >= take ? `${content.slice(0, take)}${cutMarker(total - room)}` : content;
}

export function stepLabel(name: string, input: Record<string, unknown>) {
  const label = toolLabel(name);
  return findTool(name) || label !== name ? label : agentToolLabel(name, input);
}

function agentUserContent(row: MessageRow) {
  const typed = expandMentions(row.content, taggedDocNames(row.attached));
  return [typed.trim() ? typed : "", chatFileNote(row.files ?? []), row.page_context ?? ""].filter(Boolean).join("\n\n");
}

function isCommand(row: MessageRow) {
  return row.role === "user" && (row.files ?? []).length === 0 && COMMAND.test(row.content.trim());
}

async function filesOf(db: Db, rows: MessageRow[], fetchImpl: typeof fetch): Promise<{ images: CompanionImage[]; files?: CompanionImage[] }> {
  const { images, files } = await companionFiles((ids) => visibleDiscussionFiles(db, ids), rows.flatMap((row) => row.files ?? []), IMAGE_LINK_SECONDS, fetchImpl);
  return files.length > 0 ? { images, files } : { images };
}

function chatMessages(rows: MessageRow[]): TranscriptMessage[] {
  const results = new Map(rows.filter((row) => row.role === "tool" && row.tool_call_id).map((row) => [row.tool_call_id!, row]));
  const placed = new Set<string>();
  const messages: TranscriptMessage[] = [];
  for (const row of rows) {
    if (row.role === "user") messages.push({ role: "user", content: agentUserContent(row) });
    else if (row.role === "assistant") {
      const calls = row.tool_calls ?? [];
      messages.push(calls.length > 0 ? { role: "assistant", content: row.content || null, tool_calls: calls } : { role: "assistant", content: row.content });
      for (const call of calls) {
        const result = results.get(call.id);
        if (!result) continue;
        placed.add(result.id);
        messages.push({ role: "tool", tool_call_id: call.id, content: result.content });
      }
    } else if (row.tool_call_id && !placed.has(row.id)) {
      placed.add(row.id);
      messages.push({ role: "tool", tool_call_id: row.tool_call_id, content: row.content, name: row.tool_name ?? undefined });
    }
  }
  return messages;
}

type InputContext = { learned: string; briefReady: boolean; webSearch: boolean; email: boolean };

async function contextFor(db: Db, conversationId: string, anchor: MessageRow, context: InputContext, sentNotes: string | null) {
  if (anchor.turn_context) return anchor.turn_context;
  const notes = context.learned.trim() && context.learned !== sentNotes ? context.learned : "";
  const rendered = turnContext({ now: new Date(), webSearch: context.webSearch, briefReady: context.briefReady, notes, fence: messageFence(anchor.id) });
  await db.query("update crm.assistant_messages set turn_context = $2 where id = $1 and turn_context is null", [anchor.id, rendered]);
  if (notes) await db.query("update crm.assistant_conversations set agent_notes = $2 where id = $1", [conversationId, notes]);
  return rendered;
}

export async function buildAgentInput(
  db: Db,
  conversationId: string,
  rows: MessageRow[],
  context: InputContext,
  sentNotes: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<CompanionMessage[]> {
  if (rows.length === 0) return [];
  const last = rows.at(-1)!;
  const command = !context.email && isCommand(last) && last.steering !== "folded" ? last : null;
  const body = command ? rows.slice(0, -1) : rows;
  const messages: CompanionMessage[] = [];
  if (body.some((row) => row.role === "user")) {
    const trailing = body.findLastIndex((row) => row.role !== "user") + 1;
    const latest = body.slice(trailing);
    const earlier = body.slice(0, trailing);
    const anchor = anchorOf(latest);
    const block = anchor ? await contextFor(db, conversationId, anchor, context, sentNotes) : "";
    const lastText = (row: MessageRow) => [agentUserContent(row), row === anchor ? block : ""].filter(Boolean).join("\n\n");
    let text: string;
    if (earlier.length === 0 && !context.email) {
      const notes = latest.flatMap((row) => {
        const docNames = taggedDocNames(row.attached);
        const expanded = expandMentions(row.content, docNames);
        const tagged = expanded !== row.content ? `[Orbit note: the records tagged in "${plainMentions(row.content, docNames).trim()}": ${expanded.trim()}]` : "";
        return [tagged, chatFileNote(row.files ?? []), row.page_context ?? "", row === anchor ? block : ""].filter(Boolean);
      });
      const untyped = latest.filter((row) => !plainMentions(row.content).trim());
      const turn: CompanionMessage[] = [];
      if (notes.length > 0 || untyped.length > 0) {
        turn.push({ id: randomUUID(), text: notes.join("\n\n"), ...(await filesOf(db, untyped, fetchImpl)), composed: true });
      }
      for (const row of latest) {
        const typed = plainMentions(row.content, taggedDocNames(row.attached)).trim();
        if (typed) turn.push({ id: row.id, text: typed, ...(await filesOf(db, [row], fetchImpl)), composed: false });
      }
      messages.push(...turn.map((message, index) => (index < turn.length - 1 ? { ...message, query: false as const } : message)));
    } else if (earlier.length === 0) {
      text = latest.map(lastText).join("\n\n");
      messages.push({ id: body.at(-1)!.id, text, ...(await filesOf(db, latest, fetchImpl)), composed: true });
    } else {
      const converted = [...chatMessages(earlier), ...latest.map((row): TranscriptMessage => ({ role: "user", content: lastText(row) }))];
      const preface = earlier.some((row) => row.model === BRIEF_MESSAGE_MODEL) ? `${BRIEF_PREFACE}\n\n` : "";
      const contextOnly = command !== null && latest.length === 0;
      text = `${preface}${buildPrompt(converted, { contextOnly })}`;
      if (text.trim()) {
        const attached = await filesOf(db, body.filter((row) => row.role === "user"), fetchImpl);
        messages.push({ id: body.at(-1)!.id, text, ...attached, composed: true, ...(contextOnly ? { query: false as const } : {}) });
      }
    }
  }
  if (command) messages.push({ id: command.id, text: command.content.trim(), images: [], composed: false });
  return messages;
}

export async function companionInput(auth: AuthenticatedCompanion, jobId: string, sessionFound: boolean, fetchImpl: typeof fetch = fetch): Promise<CompanionInput> {
  const job = await runningJob(auth, jobId);
  const actor = auth.actor;
  const conversation = await withActor(actor, (db) => readConversation(db, actor, job.conversation_id));
  const prompt = await promptFor(actor, conversation, { headless: Boolean(job.agent_mail_id), fetchImpl });
  return withActor(actor, async (db) => {
    const state = await db.query<{ agent_watermark: string; agent_notes: string | null; agent_prompt_hash: string | null; agent_session_pending: boolean }>(
      "select agent_watermark::text, agent_notes, agent_prompt_hash, agent_session_pending from crm.assistant_conversations where id = $1 for update",
      [conversation.id],
    );
    await db.query("update crm.ai_companion_jobs set updated_at = now() where id = $1 and status = 'running' and finished_at is null", [jobId]);
    if (!sessionFound) {
      await db.query(
        "update crm.assistant_conversations set agent_session_id = null, agent_watermark = 0, agent_notes = null, agent_session_pending = false, agent_prompt_hash = null where id = $1",
        [conversation.id],
      );
    }
    const watermark = sessionFound ? Number(state.rows[0]?.agent_watermark ?? 0) : 0;
    const after = async () =>
      (
        await db.query<MessageRow & { position: string }>(
          `select ${MESSAGE_COLUMNS}, seq::text as position from crm.assistant_messages
           where conversation_id = $1 and seq > $2 and steering is distinct from 'waiting' order by seq`,
          [conversation.id, watermark],
        )
      ).rows;
    let all = await after();
    const resume = job.task_run ? await needsResumeNote(db, conversation.id, jobId, job.requeued_at, all) : null;
    if (resume) {
      await addResumeNote(db, actor, conversation.id, jobId, resume === "requeued" && job.requeued_at ? `resume:${jobId}:${job.requeued_at.toISOString()}` : `resume:${jobId}:${randomUUID()}`);
      all = await after();
    }
    const rows = all.filter((row) => row.model !== ORBIT_NOTICE_MODEL);
    const messages = await buildAgentInput(
      db,
      conversation.id,
      rows,
      { learned: prompt.learned, briefReady: prompt.briefReady, webSearch: conversation.web_search, email: Boolean(job.agent_mail_id) },
      sessionFound ? (state.rows[0]?.agent_notes ?? null) : null,
      fetchImpl,
    );
    const through = all.length > 0 ? Number(all.at(-1)!.position) : watermark;
    const system = job.system ?? "";
    const typed = (message: CompanionMessage) => !message.composed && message.images.length === 0 && COMMAND.test(message.text.trim());
    const clears = messages.length > 0 && typed(messages.at(-1)!) && NEW_THREAD_COMMAND.test(messages.at(-1)!.text.trim());
    const changed =
      job.provider === "codex" &&
      job.steady &&
      sessionFound &&
      !clears &&
      !state.rows[0]?.agent_session_pending &&
      messages.some((message) => !typed(message)) &&
      state.rows[0]?.agent_prompt_hash !== promptHash(system);
    const instructions: CompanionMessage[] = changed ? [{ id: randomUUID(), text: instructionsChanged(system), images: [], composed: true, query: false }] : [];
    return { messages: [...instructions, ...messages], through, fresh: !sessionFound };
  });
}

async function needsResumeNote(db: Db, conversationId: string, jobId: string, requeuedAt: Date | null, rows: MessageRow[]) {
  const asks = rows.filter((row) => row.role === "user" && (row.model === null || row.model === RUN_RESUME_MODEL));
  if (asks.length === 0) return "empty" as const;
  if (!requeuedAt || rows.some((row) => row.role === "user" && row.model === RUN_RESUME_MODEL)) return null;
  const worked = await db.query("select 1 from crm.assistant_messages where conversation_id = $1 and companion_job_id = $2 and role = 'assistant' limit 1", [conversationId, jobId]);
  return (worked.rowCount ?? 0) > 0 ? ("requeued" as const) : null;
}

async function addResumeNote(db: Db, actor: UserActor, conversationId: string, jobId: string, key: string) {
  await db.query("select 1 from crm.ai_companion_jobs where id = $1 for update", [jobId]);
  const rows = await db.query<{ id: string; actions: AssistantAction[] }>(
    "select id, actions from crm.assistant_messages where conversation_id = $1 and companion_job_id = $2 and actions is not null order by seq for update",
    [conversationId, jobId],
  );
  const cards = rows.rows.flatMap((row) => row.actions.map((card) => ({ rowId: row.id, card })));
  const note = resumeNote(cards.map((entry) => entry.card), jobId);
  const inserted = await db.query(
    `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, model, agent_key)
     select c.id, c.workspace_id, $2, 'user', $3, $4, $5 from crm.assistant_conversations c where c.id = $1
     on conflict (conversation_id, agent_key) where agent_key is not null do nothing`,
    [conversationId, actor.userId, note.text, RUN_RESUME_MODEL, key],
  );
  if ((inserted.rowCount ?? 0) === 0) return;
  for (const { rowId, card } of cards) {
    if (note.told.has(card.id)) await patchCard(db, rowId, card.id, { agent: { delivered: true, ...(note.reusable.has(card.id) ? { reusable: true } : {}) } });
  }
}

export const INSTRUCTIONS_CHANGED = "Orbit's instructions have changed. From now on, follow these in place of the ones you were given before:";

export function instructionsChanged(system: string) {
  return `${INSTRUCTIONS_CHANGED}\n\n<orbit_instructions>\n${system}\n</orbit_instructions>`;
}

function toolCallsOf(calls: StepCall[]): ToolCall[] {
  return calls.map((call) => {
    const name = call.name.startsWith(ORBIT_PREFIX) ? call.name.slice(ORBIT_PREFIX.length) : call.name;
    return { id: call.id, type: "function", function: { name, arguments: JSON.stringify(call.input ?? {}) } };
  });
}

type ToolEvent = { type: "tool"; id: string; name: string; label: string; status: "running" | "done" };

async function raiseWatermark(db: Db, conversationId: string, seq: string | number) {
  await db.query("update crm.assistant_conversations set agent_watermark = greatest(agent_watermark, $2::bigint) where id = $1", [conversationId, String(seq)]);
}

async function applyPost(db: Db, actor: UserActor, job: { id: string; provider: AgentProvider }, conversationId: string, post: CompanionPost, events: ToolEvent[]) {
  const jobId = job.id;
  if (post.kind === "session") {
    await db.query(
      `update crm.assistant_conversations
       set agent_notes = case when agent_session_id is not null and agent_session_id is distinct from $2 then null else agent_notes end,
         agent_prompt_hash = case when $5::text is not null then $5::text when agent_session_id is distinct from $2 then null else agent_prompt_hash end,
         agent_session_id = $2, agent_watermark = greatest(agent_watermark, $3::bigint),
         agent_session_pending = $4, agent_provider = $6
       where id = $1`,
      [conversationId, post.sessionId, String(post.through), post.pending === true, post.promptHash ?? null, job.provider],
    );
    return;
  }
  if (post.kind === "steered") {
    const moved = await moveWaiting(db, conversationId, "folded", [post.id]);
    if (moved.length === 0) return;
    const folded = await db.query<{ position: string }>("select seq::text as position from crm.assistant_messages where id = $1", [post.id]);
    if (folded.rows[0]) await raiseWatermark(db, conversationId, folded.rows[0].position);
    return;
  }
  if (post.kind === "background") {
    await db.query("update crm.ai_companion_jobs set background = $2::jsonb where id = $1", [
      jobId,
      post.tasks.length > 0 || !post.replying ? JSON.stringify({ tasks: post.tasks, replying: post.replying }) : null,
    ]);
    return;
  }
  if (post.kind === "step") {
    const key = `msg:${post.key}`;
    const calls = toolCallsOf(post.calls);
    const before = await db.query<{ tool_calls: ToolCall[] | null }>("select tool_calls from crm.assistant_messages where conversation_id = $1 and agent_key = $2", [
      conversationId,
      key,
    ]);
    const known = new Set((before.rows[0]?.tool_calls ?? []).map((call) => call.id));
    const saved = await db.query<{ position: string }>(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_calls, agent_key, companion_job_id)
       select c.id, c.workspace_id, $2, 'assistant', $3, $4::jsonb, $5, $6 from crm.assistant_conversations c where c.id = $1
       on conflict (conversation_id, agent_key) where agent_key is not null
       do update set content = excluded.content, tool_calls = excluded.tool_calls
       returning seq::text as position`,
      [conversationId, actor.userId, kept(withoutMarkers(post.text)), calls.length > 0 ? JSON.stringify(calls) : null, key, jobId],
    );
    if (saved.rows[0]) await raiseWatermark(db, conversationId, saved.rows[0].position);
    for (const call of calls) {
      if (known.has(call.id)) continue;
      events.push({ type: "tool", id: call.id, name: call.function.name, label: stepLabel(call.function.name, args(call.function.arguments)), status: "running" });
    }
    return;
  }
  const key = `result:${post.key}`;
  const name = post.name.startsWith(ORBIT_PREFIX) ? post.name.slice(ORBIT_PREFIX.length) : post.name;
  if (post.part === 0) {
    const saved = await db.query<{ position: string }>(
      `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_call_id, tool_name, agent_key, companion_job_id)
       select c.id, c.workspace_id, $2, 'tool', $3, $4, $5, $6, $7 from crm.assistant_conversations c where c.id = $1
       on conflict (conversation_id, agent_key) where agent_key is not null
       do update set content = excluded.content
       returning seq::text as position`,
      [conversationId, actor.userId, piece(0, post.content, post.length), post.key, name, key, jobId],
    );
    if (saved.rows[0]) await raiseWatermark(db, conversationId, saved.rows[0].position);
  } else {
    const current = await db.query<{ length: number }>("select char_length(content) as length from crm.assistant_messages where conversation_id = $1 and agent_key = $2", [
      conversationId,
      key,
    ]);
    const added = piece(current.rows[0]?.length ?? 0, post.content, post.length);
    if (added) await db.query("update crm.assistant_messages set content = content || $3 where conversation_id = $1 and agent_key = $2", [conversationId, key, added]);
  }
  if (post.part === post.parts - 1) events.push({ type: "tool", id: post.key, name, label: stepLabel(name, {}), status: "done" });
}

export async function applyCompanionPosts(auth: AuthenticatedCompanion, jobId: string, posts: CompanionPost[]) {
  return withActor(auth.actor, async (db) => {
    await lockJobConversation(db, jobId, auth.actor.userId);
    const job = await lockRunningJob(db, auth, jobId);
    let last = job.post_seq;
    const events: ToolEvent[] = [];
    for (const post of [...posts].sort((first, second) => first.seq - second.seq)) {
      if (post.seq <= last) continue;
      await applyPost(db, auth.actor, { id: jobId, provider: job.provider }, job.conversation_id, post, events);
      last = post.seq;
    }
    await db.query("update crm.ai_companion_jobs set post_seq = $2, updated_at = now() where id = $1", [jobId, last]);
    await addEvents(db, jobId, events);
    return last;
  });
}

const TEXT_MAX = 2_000_000;

function text(value: unknown, max = TEXT_MAX) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function oneLine(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  const points = Array.from(value.replace(LONE_SURROGATE, "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim());
  return points.length > max ? `${points.slice(0, max - 1).join("").trimEnd()}…` : points.join("");
}

const TASK_TYPES: ReadonlySet<unknown> = new Set<BackgroundTask["type"]>(["agent", "command", "other"]);
const STEPS_MAX = 1_000_000;

export function readBackgroundTasks(value: unknown, now = Date.now()): BackgroundTask[] {
  const seen = new Set<string>();
  return (Array.isArray(value) ? value : []).slice(0, BACKGROUND_TASKS_MAX).flatMap((raw): BackgroundTask[] => {
    const task = record(raw);
    if (typeof task.id !== "string" || !task.id.trim() || task.id.length > 200 || new RegExp(LONE_SURROGATE.source).test(task.id) || seen.has(task.id)) return [];
    const parsed = typeof task.startedAt === "string" && task.startedAt.length <= 40 ? Date.parse(task.startedAt) : Number.NaN;
    const started = Number.isFinite(parsed) ? parsed : now;
    seen.add(task.id);
    const steps = typeof task.steps === "number" && Number.isInteger(task.steps) && task.steps >= 0 ? Math.min(task.steps, STEPS_MAX) : null;
    return [
      {
        id: task.id,
        type: TASK_TYPES.has(task.type) ? (task.type as BackgroundTask["type"]) : "other",
        description: oneLine(task.description, BACKGROUND_TEXT_MAX),
        status: oneLine(task.status, BACKGROUND_STATUS_MAX) || null,
        steps,
        startedAt: new Date(Math.min(started, now)).toISOString(),
      },
    ];
  });
}

export function readCompanionPosts(body: Record<string, unknown>): CompanionPost[] {
  const list = Array.isArray(body.posts) ? body.posts : [];
  return list.slice(0, MAX_POSTS).flatMap((raw): CompanionPost[] => {
    const post = record(raw);
    const seq = typeof post.seq === "number" && Number.isInteger(post.seq) && post.seq > 0 ? post.seq : null;
    if (seq === null) return [];
    if (post.kind === "session" && typeof post.sessionId === "string" && post.sessionId && typeof post.through === "number") {
      return [
        {
          seq,
          kind: "session",
          sessionId: post.sessionId.slice(0, 200),
          through: Math.max(0, Math.floor(post.through)),
          ...(post.pending === true ? { pending: true } : {}),
          ...(typeof post.promptHash === "string" && /^[0-9a-f]{64}$/.test(post.promptHash) ? { promptHash: post.promptHash } : {}),
        },
      ];
    }
    if (post.kind === "steered" && typeof post.id === "string" && isUuid(post.id)) return [{ seq, kind: "steered", id: post.id }];
    if (post.kind === "background" && Array.isArray(post.tasks)) return [{ seq, kind: "background", tasks: readBackgroundTasks(post.tasks), replying: post.replying === true }];
    if (post.kind === "step" && typeof post.key === "string" && post.key) {
      const calls = (Array.isArray(post.calls) ? post.calls : []).slice(0, 200).flatMap((entry) => {
        const call = record(entry);
        return typeof call.id === "string" && typeof call.name === "string" ? [{ id: call.id.slice(0, 200), name: call.name.slice(0, 200), input: record(call.input) }] : [];
      });
      return [{ seq, kind: "step", key: post.key.slice(0, 200), text: text(post.text), calls }];
    }
    if (post.kind === "result" && typeof post.key === "string" && post.key) {
      const parts = typeof post.parts === "number" && Number.isInteger(post.parts) && post.parts > 0 ? post.parts : 1;
      const part = typeof post.part === "number" && Number.isInteger(post.part) && post.part >= 0 && post.part < parts ? post.part : 0;
      const content = text(post.content, CONTENT_MAX);
      const length = typeof post.length === "number" && Number.isInteger(post.length) && post.length >= content.length ? post.length : content.length;
      return [{ seq, kind: "result", key: post.key.slice(0, 200), name: text(post.name, 200), content, isError: post.isError === true, part, parts, length }];
    }
    return [];
  });
}

function cleanRule(value: unknown): PermissionRule | null {
  const rule = record(value);
  if (typeof rule.toolName !== "string" || !rule.toolName) return null;
  return typeof rule.ruleContent === "string" ? { toolName: rule.toolName.slice(0, 200), ruleContent: rule.ruleContent.slice(0, 2_000) } : { toolName: rule.toolName.slice(0, 200) };
}

export function cleanGranted(value: unknown): GrantedPermission[] {
  return (Array.isArray(value) ? value : []).slice(0, 20).flatMap((raw): GrantedPermission[] => {
    const entry = record(raw);
    if (entry.type === "addRules" && entry.behavior === "allow") {
      const rules = (Array.isArray(entry.rules) ? entry.rules : [])
        .map(cleanRule)
        .filter((rule): rule is PermissionRule => rule !== null && !rule.toolName.startsWith(ORBIT_PREFIX));
      return rules.length > 0 ? [{ type: "addRules", rules, behavior: "allow" }] : [];
    }
    if (entry.type === "addDirectories") {
      const directories = (Array.isArray(entry.directories) ? entry.directories : []).filter((item): item is string => typeof item === "string" && item.length > 0).map((item) => item.slice(0, 1_000));
      return directories.length > 0 ? [{ type: "addDirectories", directories }] : [];
    }
    if (entry.type === "setMode" && entry.mode === "acceptEdits") return [{ type: "setMode", mode: "acceptEdits" }];
    if (entry.type === "codexSession") return [{ type: "codexSession" }];
    if (
      entry.type === "codexRule" &&
      Array.isArray(entry.command) &&
      entry.command.length > 0 &&
      entry.command.length <= 100 &&
      entry.command.every((part) => typeof part === "string" && part.length <= 2_000)
    ) {
      return [{ type: "codexRule", command: entry.command as string[] }];
    }
    return [];
  });
}

export function grantsFor(granted: GrantedPermission[], email: boolean) {
  return email ? granted.filter((entry) => entry.type !== "codexRule") : granted;
}

export function readCompanionPermission(body: Record<string, unknown>): CompanionPermission | null {
  if (typeof body.toolUseId !== "string" || !body.toolUseId || typeof body.toolName !== "string" || !body.toolName) return null;
  const optional = (value: unknown) => (typeof value === "string" && value.trim() ? value.slice(0, 4_000) : undefined);
  return {
    toolUseId: body.toolUseId.slice(0, 200),
    toolName: body.toolName.slice(0, 200),
    input: record(body.input),
    title: optional(body.title),
    displayName: optional(body.displayName),
    description: optional(body.description),
    decisionReason: optional(body.decisionReason),
    blockedPath: optional(body.blockedPath),
    granted: cleanGranted(body.granted),
    orbit: body.toolName.startsWith(ORBIT_PREFIX),
    subagent: body.subagent === true,
    ...(typeof body.callId === "string" && body.callId ? { callId: body.callId.slice(0, 200) } : {}),
  };
}

function questionsOf(input: Record<string, unknown>): AgentQuestion[] {
  return (Array.isArray(input.questions) ? input.questions : []).flatMap((raw) => {
    const question = record(raw);
    if (typeof question.question !== "string") return [];
    const options = (Array.isArray(question.options) ? question.options : []).flatMap((entry) => {
      const option = record(entry);
      return typeof option.label === "string" ? [{ label: option.label, description: typeof option.description === "string" ? option.description : "" }] : [];
    });
    return [{ question: question.question, header: typeof question.header === "string" ? question.header : "", multiSelect: question.multiSelect === true, options }];
  });
}

type CardRow = { id: string; actions: AssistantAction[] | null; tool_calls: ToolCall[] | null };

async function cardRow(db: Db, actor: UserActor, conversationId: string, jobId: string, toolUseId: string, stepCallId = toolUseId) {
  const found = await db.query<CardRow>(
    `select id, actions, tool_calls from crm.assistant_messages
     where conversation_id = $1 and role = 'assistant' and (tool_calls @> $2::jsonb or agent_key = $3)
     order by seq desc limit 1 for update`,
    [conversationId, JSON.stringify([{ id: stepCallId }]), `card:${toolUseId}`],
  );
  if (found.rows[0]) return found.rows[0];
  const created = await db.query<CardRow & { position: string }>(
    `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, agent_key, companion_job_id)
     select c.id, c.workspace_id, $2, 'assistant', '', $3, $4 from crm.assistant_conversations c where c.id = $1
     returning id, actions, tool_calls, seq::text as position`,
    [conversationId, actor.userId, `card:${toolUseId}`, jobId],
  );
  await raiseWatermark(db, conversationId, created.rows[0].position);
  return created.rows[0];
}

async function saveCard(db: Db, rowId: string, jobId: string, card: AssistantAction) {
  await db.query(
    "update crm.assistant_messages set actions = coalesce(actions, '[]'::jsonb) || $2::jsonb, companion_job_id = coalesce(companion_job_id, $3) where id = $1",
    [rowId, JSON.stringify([card]), jobId],
  );
}

type CardPatch = Partial<Omit<AssistantAction, "agent">> & { agent?: Partial<AgentCard> };

async function patchCard(db: Db, rowId: string, id: string, patch: CardPatch) {
  const result = await db.query<{ actions: AssistantAction[] }>(
    `update crm.assistant_messages set actions = (
       select jsonb_agg(
         case when entry.item->>'id' = $2
           then entry.item || ($3::jsonb - 'agent') || case when $3::jsonb ? 'agent' then jsonb_build_object('agent', coalesce(entry.item->'agent', '{}'::jsonb) || ($3::jsonb->'agent')) else '{}'::jsonb end
           else entry.item end
         order by entry.position)
       from jsonb_array_elements(actions) with ordinality as entry(item, position)
     )
     where id = $1 returning actions`,
    [rowId, id, JSON.stringify(patch)],
  );
  return result.rows[0]?.actions ?? [];
}

async function storeResult(db: Db, actor: UserActor, conversationId: string, jobId: string, toolUseId: string, name: string, content: string) {
  await db.query(
    `insert into crm.assistant_messages (conversation_id, workspace_id, user_id, role, content, tool_call_id, tool_name, agent_key, companion_job_id)
     select c.id, c.workspace_id, $2, 'tool', $3, $4, $5, $6, $7 from crm.assistant_conversations c where c.id = $1
     on conflict (conversation_id, agent_key) where agent_key is not null do update set content = excluded.content`,
    [conversationId, actor.userId, kept(content), toolUseId, name, `result:${toolUseId}`, jobId],
  );
}

function emailContinuesLater(actor: UserActor, jobId: string) {
  void import("@/lib/agent-mail/jobs").then(({ continueAfterCompanionLater }) => continueAfterCompanionLater(actor, jobId)).catch(() => undefined);
}

async function requester(db: Db, mailId: string, actor: UserActor) {
  const found = await db.query<{ from_address: string | null }>("select from_address from crm.agent_mail_messages where id = $1", [mailId]);
  return [found.rows[0]?.from_address ?? "", actor.email].filter(Boolean);
}

async function ownedDocs(db: Db, actor: UserActor, ids: string[]) {
  const wanted = ids.filter(isUuid);
  if (wanted.length === 0) return new Set<string>();
  const result = await db.query<{ id: string }>("select id from crm.pages where id = any($1::uuid[]) and user_id = $2 and (workspace_id = $3 or kind = 'daily')", [
    wanted,
    actor.userId,
    actor.workspaceId,
  ]);
  return new Set(result.rows.map((row) => row.id));
}

async function runOrbitWrite(actor: UserActor, input: { call: ToolCall; card: AssistantAction; variant?: "send"; source?: "email"; unattended?: boolean; automatic?: boolean; fence: string }) {
  const { call, card } = input;
  const alternative = input.variant ? ACTION_ALTERNATIVES[card.name] : undefined;
  const chosen = alternative && alternative.key === input.variant ? alternative : undefined;
  const callArgs = args(call.function.arguments);
  const output = (await runTool(actor, chosen?.tool ?? call.function.name, chosen ? chosen.args(callArgs) : callArgs, {
    callId: call.id,
    approval: card.name === "save_doc" ? approvalFor(card) : card.approval,
    source: input.source,
    unattended: input.unattended,
    fence: input.fence,
  })) as Record<string, unknown> | null;
  const failed = Boolean(output && typeof output === "object" && "error" in output);
  const link = clickupCardLink(chosen?.tool ?? call.function.name, withoutMarkers(output));
  const content = toolJson({
    ...(input.unattended || input.automatic ? {} : { approved: approvalNote(new Date()) }),
    ...(output && typeof output === "object" && !Array.isArray(output) ? output : { result: output }),
    ...(chosen ? { note: `The user chose ${chosen.label}, so this ran ${chosen.tool} instead of ${card.name}.` } : {}),
  });
  return {
    content,
    failed,
    patch: {
      status: (failed ? "failed" : "done") as AssistantAction["status"],
      result: failed ? docRefusalForCard(String((output as { error: unknown }).error)) : null,
      ...(link ? { link } : {}),
      ...(chosen && !failed ? { chose: chosen.key, title: chosen.title(card.title), lines: chosen.lines(card.lines) } : {}),
    },
  };
}

async function conversationRows(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from crm.assistant_messages where conversation_id = $1 order by seq`, [conversationId])).rows);
}

async function existingCard(actor: UserActor, conversationId: string, toolUseId: string) {
  return withActor(actor, async (db) => {
    const found = await db.query<{ actions: AssistantAction[] | null }>(
      "select actions from crm.assistant_messages where conversation_id = $1 and actions @> $2::jsonb limit 1",
      [conversationId, JSON.stringify([{ id: toolUseId }])],
    );
    return (found.rows[0]?.actions ?? []).find((action) => action.id === toolUseId) ?? null;
  });
}

function settled(card: AssistantAction): CompanionDecision | null {
  if (card.status === "expired") return { behavior: "deny", message: EXPIRED };
  if (card.status === "pending" || card.status === "running") return null;
  return card.agent?.decision ?? { behavior: "deny", message: card.result || STUCK_RESULT };
}

type Placed = { existing: AssistantAction } | { card: AssistantAction; rowId: string };

async function placeCard(
  auth: AuthenticatedCompanion,
  jobId: string,
  conversationId: string,
  toolUseId: string,
  decide: (db: Db) => Promise<AssistantAction>,
  stepCallId = toolUseId,
): Promise<Placed> {
  const actor = auth.actor;
  return withActor(actor, async (db) => {
    await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [conversationId]);
    await lockRunningJob(db, auth, jobId);
    const found = await db.query<{ actions: AssistantAction[] | null }>(
      "select actions from crm.assistant_messages where conversation_id = $1 and actions @> $2::jsonb limit 1",
      [conversationId, JSON.stringify([{ id: toolUseId }])],
    );
    const existing = (found.rows[0]?.actions ?? []).find((action) => action.id === toolUseId);
    if (existing) return { existing };
    const card = await decide(db);
    const row = await cardRow(db, actor, conversationId, jobId, toolUseId, stepCallId);
    await saveCard(db, row.id, jobId, card);
    return { card, rowId: row.id };
  });
}

function answerExisting(existing: AssistantAction, jobId: string): { decision: CompanionDecision | null } {
  if (existing.agent?.jobId !== jobId) return { decision: { behavior: "deny", message: REUSED_ID } };
  return { decision: settled(existing) };
}

export async function requestCompanionPermission(auth: AuthenticatedCompanion, jobId: string, permission: CompanionPermission): Promise<{ decision: CompanionDecision | null }> {
  const job = await runningJob(auth, jobId);
  const actor = auth.actor;
  const conversationId = job.conversation_id;
  const email = Boolean(job.agent_mail_id);
  const existing = await existingCard(actor, conversationId, permission.toolUseId);
  if (existing) return answerExisting(existing, jobId);

  if (permission.toolName === CHECK_IN_TOOL) return checkInCard(auth, jobId, job, permission);
  if (permission.toolName.startsWith(ORBIT_PREFIX)) return orbitPermission(auth, jobId, job, permission, permission.toolName.slice(ORBIT_PREFIX.length));

  const asks = QUESTION_TOOLS.includes(permission.toolName);
  if (asks && email) return { decision: { behavior: "deny", message: EMAIL_QUESTION } };
  const kind: AgentCardKind = asks ? "question" : permission.toolName === "ExitPlanMode" ? "plan" : "tool";
  const questions = kind === "question" ? questionsOf(permission.input) : undefined;
  const plan = kind === "plan" && typeof permission.input.plan === "string" ? permission.input.plan : undefined;
  const granted = grantsFor(permission.granted, email);
  const message = kind === "question" && typeof permission.input.message === "string" && permission.input.message.trim() ? permission.input.message.trim() : null;
  const card: AssistantAction = {
    id: permission.toolUseId,
    name: permission.toolName,
    title: kind === "question" ? questions?.[0]?.header || "Question" : kind === "plan" ? "Plan" : permission.title || permission.displayName || agentToolLabel(permission.toolName, permission.input),
    lines:
      kind === "tool"
        ? [
            permission.description,
            ...agentToolLines(permission.toolName, permission.input),
            permission.decisionReason,
            permission.blockedPath ? `Path: ${permission.blockedPath}` : undefined,
          ].filter((line): line is string => Boolean(line))
        : message
          ? [message]
          : [],
    status: "pending",
    agent: {
      jobId,
      kind,
      input: permission.input,
      ...(permission.subagent ? { subagent: true } : {}),
      ...(kind === "tool" && granted.length > 0 ? { granted } : {}),
      ...(permission.callId ? { callId: permission.callId } : {}),
      ...(questions ? { questions } : {}),
      ...(plan !== undefined ? { plan } : {}),
    },
  };
  if (job.task_run && job.provider === "claude" && kind === "tool" && Object.keys(permission.input).length > 0) {
    const reused = await reuseAllowedTool(auth, jobId, conversationId, permission);
    if (reused) return { decision: reused };
  }
  const shown = permission.subagent ? { ...card, lines: [...card.lines, SUBAGENT_LINE] } : card;
  const placed = await placeCard(auth, jobId, conversationId, permission.toolUseId, async () => shown, permission.callId ?? permission.toolUseId);
  if ("existing" in placed) return answerExisting(placed.existing, jobId);
  if (job.task_run) await recordAsked(actor, conversationId, placed.card);
  if (email) emailContinuesLater(actor, jobId);
  if (job.task_run) notifyNeedsYouLater(actor, conversationId, jobId, permission.toolUseId);
  return { decision: null };
}

async function checkInCard(auth: AuthenticatedCompanion, jobId: string, job: { conversation_id: string; task_run: boolean }, permission: CompanionPermission): Promise<{ decision: CompanionDecision | null }> {
  if (!job.task_run) return { decision: { behavior: "allow" } };
  const card: AssistantAction = { id: permission.toolUseId, name: CHECK_IN_TOOL, title: CHECK_IN_TITLE, lines: [], status: "pending", agent: { jobId, kind: "check" } };
  const placed = await placeCard(auth, jobId, job.conversation_id, permission.toolUseId, async () => card);
  if ("existing" in placed) return answerExisting(placed.existing, jobId);
  await recordAsked(auth.actor, job.conversation_id, placed.card);
  notifyNeedsYouLater(auth.actor, job.conversation_id, jobId, permission.toolUseId);
  return { decision: null };
}

async function reuseAllowedTool(auth: AuthenticatedCompanion, jobId: string, conversationId: string, permission: CompanionPermission): Promise<CompanionDecision | null> {
  return withActor(auth.actor, async (db) => {
    await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [conversationId]);
    await lockRunningJob(db, auth, jobId);
    const found = await db.query<{ id: string; card_id: string }>(
      `select m.id, card ->> 'id' as card_id from crm.assistant_messages m, jsonb_array_elements(m.actions) card
       where m.conversation_id = $1 and m.companion_job_id = $2 and m.actions is not null
         and card -> 'agent' ->> 'jobId' = $2::text and card -> 'agent' ->> 'kind' = 'tool'
         and coalesce((card -> 'agent' ->> 'reusable')::boolean, false)
         and card ->> 'name' = $3 and card -> 'agent' -> 'input' = $4::jsonb
       order by m.seq limit 1
       for update of m`,
      [conversationId, jobId, permission.toolName, JSON.stringify(permission.input)],
    );
    const row = found.rows[0];
    if (!row) return null;
    await patchCard(db, row.id, row.card_id, { agent: { reusable: false } });
    return { behavior: "allow" };
  });
}

async function takeEmailRound(db: Db, mailId: string) {
  const found = await db.query<{ rounds: number; mailbox_id: string; thread_id: string | null; user_id: string; thread_rounds: number }>(
    `select m.rounds, m.mailbox_id, m.thread_id, m.user_id, coalesce(t.rounds, 0) as thread_rounds
     from crm.agent_mail_messages m
     left join crm.agent_mail_threads t on t.mailbox_id = m.mailbox_id and t.thread_id = m.thread_id and t.user_id = m.user_id
     where m.id = $1 for update of m`,
    [mailId],
  );
  const mail = found.rows[0];
  if (!mail || mail.rounds >= EMAIL_ROUNDS_MAX || mail.thread_rounds >= THREAD_ROUNDS_MAX) return false;
  await db.query("update crm.agent_mail_messages set rounds = rounds + 1 where id = $1", [mailId]);
  if (mail.thread_id) {
    await db.query("update crm.agent_mail_threads set rounds = rounds + 1 where mailbox_id = $1 and thread_id = $2 and user_id = $3", [mail.mailbox_id, mail.thread_id, mail.user_id]);
  }
  return true;
}

async function orbitPermission(
  auth: AuthenticatedCompanion,
  jobId: string,
  job: { conversation_id: string; agent_mail_id: string | null; switches: JobSwitches | null; task_run: boolean },
  permission: CompanionPermission,
  name: string,
): Promise<{ decision: CompanionDecision | null }> {
  const actor = auth.actor;
  const conversationId = job.conversation_id;
  if (!findTool(name)) return { decision: { behavior: "deny", message: toolJson({ error: `There is no tool called ${name}.` }) } };
  const call: ToolCall = { id: permission.toolUseId, type: "function", function: { name, arguments: JSON.stringify(permission.input) } };
  if (!isWriteCall(name, permission.input)) return { decision: { behavior: "allow" } };
  const switches = { multiWorkspace: job.switches?.multiWorkspace === true, eclipse: job.switches?.eclipse === true, linear: job.switches?.linear === true, clickup: job.switches?.clickup === true, mcp: job.switches?.mcp === true };
  const refused = (await refusedWrites(actor, [call], switches)).get(call.id);
  if (refused) return { decision: { behavior: "deny", message: toolJson(refused) } };
  const runTask = job.task_run ? await runTaskOf(actor, conversationId) : null;
  if (job.task_run && completesTask(name, withoutMarkers(permission.input))) {
    const own = runTask !== null && completedTaskId(name, withoutMarkers(permission.input)) === runTask;
    if (own && (await declinedSilently(actor, conversationId, jobId))) return { decision: { behavior: "deny", message: toolJson({ error: TASK_RUN_ASK_FIRST }) } };
    const before = own ? await agentOffered(actor, runTask!) : true;
    const reply = own ? await closeOfferReply(actor, runTask!).catch(() => TASK_RUN_NO_COMPLETE) : TASK_RUN_NO_COMPLETE;
    if (reply === TASK_RUN_OFFERED && !before) await recordTaskRun(actor, runTask!, { action: "offered" }, agentDid("offer_task_done_by_agent")).catch(() => undefined);
    return { decision: { behavior: "deny", message: toolJson({ error: reply }) } };
  }
  if (job.task_run && undoesChange(name, withoutMarkers(permission.input))) return { decision: { behavior: "deny", message: toolJson({ error: TASK_RUN_NO_UNDO }) } };
  if (job.task_run && handsTaskOver(name, withoutMarkers(permission.input))) return { decision: { behavior: "deny", message: toolJson({ error: TASK_RUN_NO_HAND }) } };
  const rows = await conversationRows(actor, conversationId);
  const proposed = await actionCard(actor, call, rows);
  const card = permission.subagent ? { ...proposed, lines: [...proposed.lines, SUBAGENT_LINE] } : proposed;
  const fence = turnFence(rows, conversationId);
  const agent: AgentCard = { jobId, kind: "orbit", call: { name, arguments: call.function.arguments }, ...(permission.subagent ? { subagent: true } : {}) };
  const executed = withoutMarkers(permission.input);
  const unattended = !job.task_run && (await editsWithoutApproval(actor, name, executed).catch(() => false));
  const ticking = !unattended && runTask !== null && ticksRunChecklist(name, executed, runTask);
  const discussing = !unattended && !ticking && runTask !== null && postsRunDiscussion(name, executed, runTask) && (await mayReplyUnasked(actor, conversationId, jobId));
  const resolved = resolveToolCall(name, executed);
  const allowed =
    !unattended &&
    job.agent_mail_id !== null &&
    resolved !== null &&
    resolved.write &&
    !(await withActor(actor, async (db) =>
      needsEmailConfirm(resolved.name, resolved.args, {
        requester: await requester(db, job.agent_mail_id!, actor),
        ownedDocs: await ownedDocs(db, actor, docIdsIn([{ name: resolved.name, args: resolved.args }])),
      }),
    ));
  const placed = await placeCard(auth, jobId, conversationId, call.id, async (db) => {
    const running: AssistantAction = { ...card, status: "running", startedAt: new Date().toISOString(), agent };
    if (unattended || ticking || discussing) return { ...running, unattended: true };
    if (allowed && (await takeEmailRound(db, job.agent_mail_id!))) return running;
    return { ...card, status: "pending", agent };
  });
  if ("existing" in placed) return answerExisting(placed.existing, jobId);
  if (placed.card.status === "running") {
    const outcome = discussing
      ? await postRunReply(actor, runTask!, executed, call.id)
      : await runOrbitWrite(actor, { call, card: placed.card, source: unattended || ticking ? undefined : "email", unattended, automatic: ticking, fence });
    const decision: CompanionDecision = { behavior: "allow" };
    await withActor(actor, async (db) => {
      await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [conversationId]);
      await db.query("select 1 from crm.ai_companion_jobs where id = $1 for update", [jobId]);
      await storeResult(db, actor, conversationId, jobId, call.id, name, outcome.content);
      await patchCard(db, placed.rowId, call.id, { ...outcome.patch, agent: { decision, delivered: true } });
    });
    return { decision };
  }
  if (job.task_run) await recordAsked(actor, conversationId, placed.card);
  if (job.agent_mail_id) emailContinuesLater(actor, jobId);
  if (job.task_run) notifyNeedsYouLater(actor, conversationId, jobId, call.id);
  return { decision: null };
}

async function recordAsked(actor: UserActor, conversationId: string, card: AssistantAction) {
  try {
    const taskId = await runTaskOf(actor, conversationId);
    if (taskId) await recordTaskRun(actor, taskId, { action: "asked", kind: card.agent?.kind ?? null }, agentDid("task_agent_asked"));
  } catch (error) {
    console.error("Couldn't record Orbit Agent's request", error instanceof Error ? error.message : error);
  }
}

async function mayReplyUnasked(actor: UserActor, conversationId: string, jobId: string) {
  return withActor(actor, async (db) => {
    const found = await db.query<{ addressed: boolean; posts: number }>(
      `select (
         exists (
           select 1 from crm.assistant_messages said
           where said.conversation_id = $1 and said.role = 'user' and said.model is null and strpos(said.content, $3) > 0
             and said.seq >= coalesce((
               select max(request.seq) from crm.assistant_messages request
               where request.conversation_id = $1 and request.role = 'user' and starts_with(request.content, $4)
             ), 0)
         )
         or exists (
           select 1 from crm.assistant_messages m, jsonb_array_elements(m.actions) card
           where m.conversation_id = $1 and m.actions is not null and card -> 'agent' ->> 'jobId' = $2
             and card ->> 'status' = 'declined' and starts_with(card -> 'agent' -> 'decision' ->> 'message', $5)
         )
       ) as addressed,
       (select count(*)::int from crm.assistant_messages m, jsonb_array_elements(m.actions) card
        where m.conversation_id = $1 and m.actions is not null and card -> 'agent' ->> 'jobId' = $2
          and card ->> 'name' = 'post_task_discussion' and coalesce((card ->> 'unattended')::boolean, false)) as posts`,
      [conversationId, jobId, DISCUSSION_ASK, RUN_REQUEST_LEAD, DECLINED_IN_DISCUSSION],
    );
    const row = found.rows[0];
    return Boolean(row?.addressed) && (row?.posts ?? 0) < UNASKED_POSTS_MAX;
  });
}

async function agentOffered(actor: UserActor, taskId: string) {
  return withActor(actor, async (db) => {
    const found = await db.query("select 1 from crm.task_done_offers where task_id = $1 and state = 'offered'", [taskId]);
    return (found.rowCount ?? 0) > 0;
  });
}

async function declinedSilently(actor: UserActor, conversationId: string, jobId: string) {
  return withActor(actor, async (db) => {
    const found = await db.query(
      `select 1 from crm.assistant_messages m, jsonb_array_elements(m.actions) card
       where m.conversation_id = $1 and m.actions is not null
         and card -> 'agent' ->> 'jobId' = $2 and card ->> 'status' = 'declined'
         and card -> 'agent' -> 'decision' ->> 'message' = $3
         and not exists (
           select 1 from crm.assistant_messages said
           where said.conversation_id = m.conversation_id and said.role = 'user' and said.model is null
             and said.created_at > coalesce((card -> 'agent' ->> 'decidedAt')::timestamptz, m.created_at)
         )
         and not exists (
           select 1 from crm.assistant_messages later, jsonb_array_elements(later.actions) answer
           where later.conversation_id = m.conversation_id and later.actions is not null
             and answer ->> 'status' = 'declined'
             and (starts_with(answer -> 'agent' -> 'decision' ->> 'message', $4) or starts_with(answer -> 'agent' -> 'decision' ->> 'message', $5))
             and (answer -> 'agent' ->> 'decidedAt')::timestamptz > coalesce((card -> 'agent' ->> 'decidedAt')::timestamptz, m.created_at)
         )
       limit 1`,
      [conversationId, jobId, DECLINED_SILENTLY, DECLINED_IN_DISCUSSION, DECLINED_BECAUSE],
    );
    return (found.rowCount ?? 0) > 0;
  });
}

async function postRunReply(actor: UserActor, taskId: string, input: Record<string, unknown>, callId: string) {
  const threadId = typeof input.threadId === "string" && input.threadId.trim() ? input.threadId.trim() : null;
  try {
    const posted = await postTaskDiscussion(actor, { taskId, text: input.text, threadId, key: `agent-${callId}`.slice(0, 200) }, { mentions: "plain", writer: ASSISTANT_WRITER });
    return { content: toolJson(posted), failed: false, patch: { status: "done" as AssistantAction["status"], result: null } };
  } catch (error) {
    const message = error instanceof CrmError ? error.message : "Couldn't post in the discussion. Try again.";
    if (!(error instanceof CrmError)) console.error("Orbit Agent's discussion post failed", error);
    return { content: toolJson({ error: message }), failed: true, patch: { status: "failed" as AssistantAction["status"], result: message } };
  }
}

export async function waitCompanionPermission(auth: AuthenticatedCompanion, jobId: string, toolUseId: string, waitMs: number): Promise<{ decision: CompanionDecision | null }> {
  const until = Date.now() + waitMs;
  for (;;) {
    const job = await jobOf(auth, jobId);
    const decision = await withActor(auth.actor, async (db) => {
      await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [job.conversation_id]);
      await db.query("select 1 from crm.ai_companion_jobs where id = $1 for update", [jobId]);
      const found = await db.query<{ id: string; actions: AssistantAction[] }>(
        "select id, actions from crm.assistant_messages where conversation_id = $1 and actions @> $2::jsonb limit 1 for update",
        [job.conversation_id, JSON.stringify([{ id: toolUseId }])],
      );
      const row = found.rows[0];
      const card = row?.actions.find((action) => action.id === toolUseId);
      if (!row || !card?.agent || card.agent.jobId !== jobId) throw new CrmError("not_found", "That card isn't in this chat.", 404);
      if (card.status === "running" && Date.now() - new Date(card.startedAt ?? 0).getTime() > STUCK_MS) {
        await patchCard(db, row.id, toolUseId, { status: "failed", result: STUCK_RESULT });
        card.status = "failed";
        card.result = STUCK_RESULT;
      }
      const answer = settled(card);
      if (!answer) {
        if (job.status !== "running" || job.finished) throw new CrmError("conflict", "That request was cancelled.", 409);
        return null;
      }
      if (!card.agent.delivered) {
        await patchCard(db, row.id, toolUseId, { agent: { delivered: true } });
        await db.query("update crm.ai_companion_jobs set updated_at = now() where id = $1 and status = 'running'", [jobId]);
      }
      return answer;
    });
    if (decision || Date.now() + WAIT_POLL_MS > until) return { decision };
    await sleep(WAIT_POLL_MS);
  }
}

type Claimed =
  | { state: "expired" }
  | { state: "run"; rowId: string; card: AssistantAction; call: ToolCall; actions: AssistantAction[] }
  | { state: "settled"; actions: AssistantAction[] };

export async function answerAgentCard(
  actor: UserActor,
  input: { conversationId: string; id: string } & AgentAnswer,
  options: { source?: "email"; agentMailId?: string | null; taskRun?: { taskId: string } } = {},
) {
  const decided = (db: Db, card: AssistantAction, change: Pick<TaskRunChange, "action">) =>
    options.taskRun ? recordTaskRunInDb(db, actor, options.taskRun.taskId, { action: change.action, kind: card.agent?.kind ?? null }, personDid("answer_task_agent_card")) : Promise.resolve();
  const claimed = await withActor(actor, async (db): Promise<Claimed> => {
    const conversation = await readConversation(db, actor, input.conversationId);
    if (conversation.task_id && !options.taskRun) throw new CrmError("not_found", "Conversation not found.", 404);
    await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [input.conversationId]);
    const owner = await db.query<{ job_id: string | null }>(
      `select card -> 'agent' ->> 'jobId' as job_id from crm.assistant_messages m cross join lateral jsonb_array_elements(m.actions) card
       where m.conversation_id = $1 and m.actions @> $2::jsonb and card ->> 'id' = $3 limit 1`,
      [input.conversationId, JSON.stringify([{ id: input.id }]), input.id],
    );
    if (owner.rows[0]?.job_id && isUuid(owner.rows[0].job_id)) await db.query("select 1 from crm.ai_companion_jobs where id = $1 for update", [owner.rows[0].job_id]);
    const found = await db.query<{ id: string; actions: AssistantAction[] }>(
      "select id, actions from crm.assistant_messages where conversation_id = $1 and actions @> $2::jsonb limit 1 for update",
      [input.conversationId, JSON.stringify([{ id: input.id }])],
    );
    const row = found.rows[0];
    const card = row?.actions.find((action) => action.id === input.id);
    if (!row || !card?.agent) throw new CrmError("not_found", "That card is no longer available.", 404);
    if (card.status === "expired") throw new CrmError("conflict", CARD_GONE, 409);
    if (card.status !== "pending") throw new CrmError("conflict", "That card has already been answered.", 409);
    const agent = card.agent;
    const job = await db.query<{ status: string; finished: boolean; task_run: boolean }>("select status, finished_at is not null as finished, task_run from crm.ai_companion_jobs where id = $1", [agent.jobId]);
    if (!job.rows[0] || job.rows[0].status !== "running" || job.rows[0].finished) {
      await patchCard(db, row.id, input.id, { status: "expired", result: EXPIRED });
      return { state: "expired" };
    }
    if (input.approve && agent.kind === "orbit") {
      if (!agent.call) {
        const decision: CompanionDecision = { behavior: "deny", message: CANT_RUN };
        return { state: "settled", actions: await patchCard(db, row.id, input.id, { status: "failed", result: CANT_RUN, agent: { decision } }) };
      }
      const refusedInRun = job.rows[0].task_run ? refusedInTaskRun(agent.call.name, args(agent.call.arguments)) : null;
      if (refusedInRun) {
        const decision: CompanionDecision = { behavior: "deny", message: toolJson({ error: refusedInRun }) };
        return { state: "settled", actions: await patchCard(db, row.id, input.id, { status: "failed", result: refusedInRun, agent: { decision } }) };
      }
      if (options.agentMailId) await db.query("update crm.ai_companion_jobs set agent_mail_id = $2 where id = $1", [agent.jobId, options.agentMailId]);
      const actions = await patchCard(db, row.id, input.id, { status: "running", startedAt: new Date().toISOString() });
      await decided(db, card, { action: "approved" });
      const call: ToolCall = { id: card.id, type: "function", function: { name: agent.call.name, arguments: agent.call.arguments } };
      return { state: "run", rowId: row.id, card, call, actions };
    }
    let decision: CompanionDecision;
    let patch: CardPatch;
    const reason = input.message?.trim().slice(0, 4_000) ?? "";
    if (!input.approve) {
      decision = { behavior: "deny", message: options.taskRun ? (reason ? `${DECLINED_BECAUSE}${reason}` : DECLINED_SILENTLY) : reason || DECLINED };
      patch = { status: "declined", agent: { decision, decidedAt: new Date().toISOString() } };
      await decided(db, card, { action: "cancelled" });
    } else if (agent.kind === "question") {
      const answers = Object.fromEntries(
        (agent.questions ?? []).map((question) => [question.question, typeof input.answers?.[question.question] === "string" ? input.answers[question.question].slice(0, 4_000) : ""]),
      );
      if (Object.values(answers).some((answer) => !answer.trim())) throw new CrmError("invalid_input", "Answer every question first.", 400);
      decision = { behavior: "allow", updatedInput: { ...(agent.input ?? { questions: agent.questions }), answers } };
      patch = { status: "done", agent: { decision, answers } };
      await decided(db, card, { action: "answered" });
    } else {
      const granted = input.always && agent.kind === "tool" ? (agent.granted ?? []) : [];
      decision = granted.length > 0 ? { behavior: "allow", granted } : { behavior: "allow" };
      patch = { status: "done", startedAt: new Date().toISOString(), agent: { decision } };
      await decided(db, card, { action: "approved" });
    }
    if (options.agentMailId) await db.query("update crm.ai_companion_jobs set agent_mail_id = $2 where id = $1", [agent.jobId, options.agentMailId]);
    const kept = decision.behavior === "allow" ? claudeGrants(decision.granted ?? []) : [];
    if (kept.length > 0 && conversation.task_id) {
      if (!(await addTaskRunRulesInDb(db, actor.userId, kept))) throw new CrmError("invalid_input", RULES_FULL, 400);
    } else if (kept.length > 0) {
      await db.query("update crm.assistant_conversations set agent_rules = agent_rules || $2::jsonb where id = $1", [input.conversationId, JSON.stringify(kept)]);
    }
    return { state: "settled", actions: await patchCard(db, row.id, card.id, patch) };
  });
  if (claimed.state === "expired") throw new CrmError("conflict", CARD_GONE, 409);
  if (claimed.state === "settled") return claimed.actions;
  const { rowId, card, call } = claimed;
  const rows = await conversationRows(actor, input.conversationId);
  const outcome = await runOrbitWrite(actor, {
    call,
    card,
    variant: input.variant,
    source: options.source,
    fence: turnFence(rows.slice(0, rows.findIndex((entry) => entry.id === rowId) + 1), input.conversationId),
  });
  return withActor(actor, async (db) => {
    await db.query("select 1 from crm.assistant_conversations where id = $1 for update", [input.conversationId]);
    await db.query("select 1 from crm.ai_companion_jobs where id = $1 for update", [card.agent!.jobId]);
    await storeResult(db, actor, input.conversationId, card.agent!.jobId, card.id, call.function.name, outcome.content);
    return patchCard(db, rowId, card.id, { ...outcome.patch, agent: { decision: { behavior: "allow" } } });
  });
}

export async function declinePendingCardsInDb(db: Db, conversationId: string, jobId: string, message: string, options: { mainOnly?: boolean } = {}) {
  const found = await db.query<{ id: string; actions: AssistantAction[] }>(
    `select id, actions from crm.assistant_messages
     where conversation_id = $1 and actions @> '[{"status":"pending"}]'::jsonb
     order by seq for update`,
    [conversationId],
  );
  const declined: AssistantAction[] = [];
  const decision: CompanionDecision = { behavior: "deny", message };
  for (const row of found.rows) {
    for (const card of row.actions) {
      if (!card.agent || card.status !== "pending" || card.agent.jobId !== jobId || (options.mainOnly && card.agent.subagent)) continue;
      await patchCard(db, row.id, card.id, { status: "declined", agent: { decision, decidedAt: new Date().toISOString() } });
      declined.push(card);
    }
  }
  return declined;
}

export async function carryOnCheckInsInDb(db: Db, conversationId: string, jobId: string) {
  const found = await db.query<{ id: string; actions: AssistantAction[] }>(
    `select id, actions from crm.assistant_messages
     where conversation_id = $1 and actions @> '[{"status":"pending"}]'::jsonb
     order by seq for update`,
    [conversationId],
  );
  const carried: AssistantAction[] = [];
  const decision: CompanionDecision = { behavior: "allow" };
  for (const row of found.rows) {
    for (const card of row.actions) {
      if (card.agent?.kind !== "check" || card.status !== "pending" || card.agent.jobId !== jobId) continue;
      await patchCard(db, row.id, card.id, { status: "done", agent: { decision, decidedAt: new Date().toISOString() } });
      carried.push(card);
    }
  }
  return carried;
}

export async function declineAgentCards(actor: UserActor, conversationId: string, message: string) {
  const pending = await withActor(actor, async (db) => {
    const found = await db.query<{ actions: AssistantAction[] }>(
      "select actions from crm.assistant_messages where conversation_id = $1 and actions @> '[{\"status\":\"pending\"}]'::jsonb",
      [conversationId],
    );
    return found.rows.flatMap((row) => row.actions.filter((action) => action.agent && action.status === "pending").map((action) => action.id));
  });
  for (const id of pending) {
    await answerAgentCard(actor, { conversationId, id, approve: false, message }).catch((error) => {
      if (!(error instanceof CrmError)) throw error;
    });
  }
  return pending.length;
}

