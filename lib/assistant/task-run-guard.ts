import { after } from "next/server";
import { resolveToolCall } from "@/lib/assistant/tools";
import { taskPanelHref } from "@/lib/chat/discussions";
import { withActor } from "@/lib/crm/context";
import { isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import { query } from "@/lib/db/pool";
import { ORBIT_AGENT_NAME } from "@/lib/authorship";
import { pushToUser, type PushSender } from "@/lib/push";

export const TASK_RUN_NO_COMPLETE = "Orbit Agent can't complete tasks. The user closes them.";
export const TASK_RUN_OFFERED =
  "Orbit Agent can't complete tasks, so Orbit has offered the user to close this one. Don't ask again: finish with a short summary of what you did and anything left for them.";
export const TASK_RUN_NO_UNDO = "Orbit Agent can't undo changes while working on a task.";
export const NEEDS_YOU_TITLE = `${ORBIT_AGENT_NAME} needs you`;

type Args = Record<string, unknown>;

export function completesTask(name: string, args: Args) {
  const resolved = resolveToolCall(name, args);
  return resolved?.name === "update_task" && resolved.args.completed === true;
}

export function undoesChange(name: string, args: Args) {
  return resolveToolCall(name, args)?.name === "undo_change";
}

export function refusedInTaskRun(name: string, args: Args) {
  if (completesTask(name, args)) return TASK_RUN_NO_COMPLETE;
  if (undoesChange(name, args)) return TASK_RUN_NO_UNDO;
  return null;
}

export function ticksRunChecklist(name: string, args: Args, taskId: string) {
  const resolved = resolveToolCall(name, args);
  if (resolved?.name !== "update_task_checklist") return false;
  const target = typeof resolved.args.taskId === "string" ? resolved.args.taskId.trim().toLowerCase() : "";
  return resolved.args.action === "tick" && isUuid(target) && target === taskId.toLowerCase();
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

export async function notifyNeedsYou(actor: UserActor, conversationId: string, jobId: string, options: { send?: PushSender } = {}) {
  const claimed = await withActor(actor, async (db) => {
    const result = await db.query<{ task_id: string; title: string }>(
      `update crm.assistant_conversations c set task_pushed_job_id = $2
       from crm.tasks t
       where c.id = $1 and c.user_id = $3 and t.id = c.task_id
         and c.task_pushed_job_id is distinct from $2
       returning c.task_id, t.title`,
      [conversationId, jobId, actor.userId],
    );
    return result.rows[0] ?? null;
  });
  if (!claimed) return false;
  await pushToUser(actor, { title: NEEDS_YOU_TITLE, body: claimed.title, url: taskPanelHref(claimed.task_id), tag: `task-run:${claimed.task_id}` }, { send: options.send });
  return true;
}

export function notifyNeedsYouLater(actor: UserActor, conversationId: string, jobId: string) {
  const work = () =>
    notifyNeedsYou(actor, conversationId, jobId).catch((error) => {
      console.error("Couldn't send the Orbit Agent push", error instanceof Error ? error.message : error);
      return false;
    });
  try {
    after(work);
  } catch {
    void work();
  }
}
