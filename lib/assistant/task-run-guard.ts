import { after } from "next/server";
import { sendAlert } from "@/lib/alerts";
import { resolveToolCall } from "@/lib/assistant/tools";
import { taskPanelHref } from "@/lib/chat/discussions";
import { actorFor } from "@/lib/companion/pairing";
import { recordRunsEnded } from "@/lib/assistant/task-run-events";
import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import { actorForWorkspace } from "@/lib/crm/workspaces";
import { query } from "@/lib/db/pool";
import { ORBIT_AGENT_NAME } from "@/lib/authorship";
import { publishLiveBatch } from "@/lib/docs/live/broadcast";
import { personTopic, type AlertMessage } from "@/lib/docs/live/protocol";
import type { PushSender } from "@/lib/push";

export const TASK_RUN_NO_COMPLETE = "Orbit Agent can't complete tasks. The user closes them.";
export const TASK_RUN_OFFERED =
  "Orbit Agent can't complete tasks, so Orbit has offered the user to close this one. Don't ask again: finish with a short summary of what you did and anything left for them.";
export const TASK_RUN_NO_UNDO = "Orbit Agent can't undo changes while working on a task.";
export const TASK_RUN_NO_HAND = "Orbit Agent can't hand tasks to itself while working on a task.";
export const DECLINED_SILENTLY =
  "The user declined this without saying why. Don't propose closing the task: post in the task's discussion why you stopped and ask them what they want, then end.";
export const DECLINED_BECAUSE = "The user declined this and said: ";
export const RUN_REQUEST_LEAD = "Work on the task below for me. It is one of my own Orbit tasks, and I've handed it to you to get on with.";
export const DISCUSSION_ASK = "I've written to you in this task's discussion. Reply to me there with post_task_discussion on this task";
export const UNASKED_POSTS_MAX = 10;
export const DECLINED_IN_DISCUSSION = "The user declined this and wrote to you in the task's discussion (reply there with post_task_discussion if you need to): ";
export const TASK_RUN_ASK_FIRST =
  "The user declined a step without saying why, so Orbit won't offer to close the task. Post in the task's discussion why you stopped and ask them what they want, then end.";
export const NEEDS_YOU_TITLE = `${ORBIT_AGENT_NAME} needs you`;
export const FINISHED_TITLE = `${ORBIT_AGENT_NAME} finished`;
export const COULDNT_FINISH_TITLE = `${ORBIT_AGENT_NAME} couldn't finish`;

type Args = Record<string, unknown>;

export function completesTask(name: string, args: Args) {
  const resolved = resolveToolCall(name, args);
  return resolved?.name === "update_task" && resolved.args.completed === true;
}

export function undoesChange(name: string, args: Args) {
  return resolveToolCall(name, args)?.name === "undo_change";
}

export function handsTaskOver(name: string, args: Args) {
  return resolveToolCall(name, args)?.name === "hand_task_to_orbit_agent";
}

export function refusedInTaskRun(name: string, args: Args) {
  if (completesTask(name, args)) return TASK_RUN_NO_COMPLETE;
  if (undoesChange(name, args)) return TASK_RUN_NO_UNDO;
  if (handsTaskOver(name, args)) return TASK_RUN_NO_HAND;
  return null;
}

export function ticksRunChecklist(name: string, args: Args, taskId: string) {
  const resolved = resolveToolCall(name, args);
  if (resolved?.name !== "update_task_checklist") return false;
  const target = typeof resolved.args.taskId === "string" ? resolved.args.taskId.trim().toLowerCase() : "";
  return resolved.args.action === "tick" && isUuid(target) && target === taskId.toLowerCase();
}

export function postsRunDiscussion(name: string, args: Args, taskId: string) {
  const resolved = resolveToolCall(name, args);
  if (resolved?.name !== "post_task_discussion") return false;
  const target = typeof resolved.args.taskId === "string" ? resolved.args.taskId.trim().toLowerCase() : "";
  return isUuid(target) && target === taskId.toLowerCase() && typeof resolved.args.text === "string" && resolved.args.text.trim().length > 0;
}

export function completedTaskId(name: string, args: Args) {
  const resolved = resolveToolCall(name, args);
  const target = typeof resolved?.args.taskId === "string" ? resolved.args.taskId.trim().toLowerCase() : "";
  return isUuid(target) ? target : null;
}

export async function runTaskOf(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => {
    const found = await db.query<{ task_id: string | null }>("select task_id from crm.assistant_conversations where id = $1 and user_id = $2", [conversationId, actor.userId]);
    return found.rows[0]?.task_id ?? null;
  });
}

export async function offerToCloseFromRun(actor: UserActor, taskId: string) {
  const result = await query<{ offered: boolean }>("select private.offer_task_done_by_agent($1, $2) as offered", [taskId, actor.userId]);
  return result.rows[0]?.offered === true;
}

export function openChecklistRefusal(items: { id: string; body: string }[]) {
  const listed = items.map((item) => `“${item.body}” (${item.id})`).join(", ");
  const count = items.length === 1 ? "1 checklist item is" : `${items.length} checklist items are`;
  return `Orbit hasn't offered the user to close this task: ${count} still open: ${listed}. Tick the ones you've done with update_task_checklist and try again, or finish with a short summary of what's left for them.`;
}

export async function closeOfferReply(actor: UserActor, taskId: string) {
  if (await offerToCloseFromRun(actor, taskId)) return TASK_RUN_OFFERED;
  const open = await withActor(actor, (db) =>
    db.query<{ id: string; body: string }>(
      "select id, body from crm.task_checklist_items where task_id = $1 and done_at is null order by position, created_at, id",
      [taskId],
    ),
  );
  return open.rows.length > 0 ? openChecklistRefusal(open.rows) : TASK_RUN_NO_COMPLETE;
}

type AlertOptions = { send?: PushSender };

type RunTask = { task_id: string; title: string; workspace_id: string };

async function alertTaskRun(actor: UserActor, task: RunTask, title: string, key: string | null, options: AlertOptions) {
  const home = await actorForWorkspace(actor, task.workspace_id).catch(() => null);
  if (!home) return false;
  const href = taskPanelHref(task.task_id);
  const result = await sendAlert(
    home,
    { ...(key ? { key } : {}), title, body: task.title, url: href, tag: `task-run:${task.task_id}`, source: "task", bell: { title, body: task.title, href } },
    { send: options.send },
  );
  if (result.skipped) return false;
  const payload: AlertMessage = { source: "task" };
  await publishLiveBatch([{ topic: personTopic(home.userId), event: "alert", payload }]).catch(() => undefined);
  return true;
}

export async function notifyNeedsYou(actor: UserActor, conversationId: string, jobId: string, cardId: string, options: AlertOptions = {}) {
  const waiting = await withActor(actor, async (db) => {
    const result = await db.query<RunTask>(
      `select c.task_id, t.title, c.workspace_id
       from crm.assistant_conversations c
       join crm.tasks t on t.id = c.task_id and t.workspace_id = c.workspace_id
       where c.id = $1 and c.user_id = $2 and c.task_run_job_id = $3 and c.task_run_state = 'running'
         and t.completed_at is null and t.archived_at is null
         and coalesce(t.owner_id, t.created_by_user_id) = c.user_id`,
      [conversationId, actor.userId, jobId],
    );
    return result.rows[0] ?? null;
  });
  if (!waiting) return false;
  return alertTaskRun(actor, waiting, NEEDS_YOU_TITLE, `task-run-needs-you:${jobId}:${cardId}`, options);
}

export async function notifyTaskRunEnded(actor: UserActor, conversationId: string, options: AlertOptions = {}) {
  const ended = await withActor(actor, async (db) => {
    const result = await db.query<RunTask & { task_run_state: string; task_run_job_id: string }>(
      `select c.task_id, t.title, c.workspace_id, c.task_run_state, c.task_run_job_id
       from crm.assistant_conversations c
       join crm.tasks t on t.id = c.task_id and t.workspace_id = c.workspace_id
       where c.id = $1 and c.user_id = $2 and c.task_run_job_id is not null
         and c.task_run_state in ('done', 'failed', 'offline')
         and t.completed_at is null and t.archived_at is null
         and coalesce(t.owner_id, t.created_by_user_id) = c.user_id`,
      [conversationId, actor.userId],
    );
    return result.rows[0] ?? null;
  });
  if (!ended) return false;
  const title = ended.task_run_state === "done" ? FINISHED_TITLE : COULDNT_FINISH_TITLE;
  return alertTaskRun(actor, ended, title, `task-run-ended:${ended.task_run_job_id}`, options);
}

type SweptRun = { user_id?: unknown; workspace_id?: unknown; conversation_id?: unknown };

export type EndedRun = { user_id: string; workspace_id: string; conversation_id: string };

const SWEEP_ALERTS_AT_ONCE = 4;

function isSwept(row: SweptRun): row is EndedRun {
  return typeof row.user_id === "string" && typeof row.workspace_id === "string" && typeof row.conversation_id === "string";
}

const UNDEFINED_FUNCTION = "42883";

export async function expireStaleTaskRuns(): Promise<EndedRun[]> {
  try {
    const swept = await query<SweptRun>("select * from private.end_stale_task_runs()");
    return swept.rows.filter(isSwept);
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== UNDEFINED_FUNCTION) throw error;
    await query("select private.expire_stale_task_runs()");
    return [];
  }
}

export async function alertEndedRuns(ended: EndedRun[], options: AlertOptions = {}) {
  const queue = [...ended];
  let alerted = 0;
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const owner = await actorFor(row.user_id, row.workspace_id).catch(() => null);
      if (owner && (await notifyTaskRunEnded(owner, row.conversation_id, options).catch(failedAlert))) alerted += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(SWEEP_ALERTS_AT_ONCE, queue.length) }, worker));
  return alerted;
}

export async function sweepStaleTaskRuns() {
  const ended = await expireStaleTaskRuns();
  if (ended.length > 0) {
    later(async () => {
      await recordRunsEnded(
        ended.map((row) => ({ userId: row.user_id, workspaceId: row.workspace_id, conversationId: row.conversation_id })),
        { action: "offline" },
      );
      await alertEndedRuns(ended);
    });
  }
  return ended.length;
}

function failedAlert(error: unknown) {
  console.error("Couldn't send the Orbit Agent alert", error instanceof Error ? error.message : error);
  return false;
}

function later(work: () => Promise<unknown>) {
  const guarded = () => work().catch(failedAlert);
  try {
    after(guarded);
  } catch {
    void guarded();
  }
}

export function notifyNeedsYouLater(actor: UserActor, conversationId: string, jobId: string, cardId: string) {
  later(() => notifyNeedsYou(actor, conversationId, jobId, cardId));
}

export function notifyTaskRunEndedLater(actor: UserActor, conversationIds: string[]) {
  const ids = [...new Set(conversationIds)];
  if (ids.length === 0) return;
  later(async () => {
    for (const conversationId of ids) await notifyTaskRunEnded(actor, conversationId).catch(failedAlert);
  });
}
