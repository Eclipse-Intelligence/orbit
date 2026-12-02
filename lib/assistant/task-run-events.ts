import { actorFor } from "@/lib/companion/pairing";
import { withActor } from "@/lib/crm/context";
import { recordAudit } from "@/lib/crm/mutate";
import type { Provenance, UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

export const TASK_RUN_EVENT = "task.orbit_agent";

export const TASK_RUN_ACTIONS = ["handed", "asked", "approved", "answered", "cancelled", "offered", "closed", "kept_open", "finished", "failed", "offline", "stopped", "posted_summary"] as const;

export type TaskRunAction = (typeof TASK_RUN_ACTIONS)[number];

export type TaskRunChange = { action: TaskRunAction; title?: string | null; kind?: string | null; reason?: string | null };

const TITLE_MAX = 200;
const REASON_MAX = 1_000;

function clip(value: string | null | undefined, max: number) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function cleaned(change: TaskRunChange) {
  const title = clip(change.title, TITLE_MAX);
  const reason = clip(change.reason, REASON_MAX);
  return { action: change.action, ...(title ? { title } : {}), ...(change.kind ? { kind: change.kind } : {}), ...(reason ? { reason } : {}) };
}

export function personDid(operation: string, source: Provenance["source"] = "web"): Provenance {
  return { operation, source: source ?? "web" };
}

export function agentDid(operation: string): Provenance {
  return { operation, source: "assistant" };
}

export async function recordTaskRunInDb(db: Db, actor: UserActor, taskId: string, change: TaskRunChange, provenance: Provenance) {
  await recordAudit(db, actor, TASK_RUN_EVENT, "task", taskId, provenance, { agent: cleaned(change) });
}

export async function recordTaskRun(actor: UserActor, taskId: string, change: TaskRunChange, provenance: Provenance) {
  await withActor(actor, (db) => recordTaskRunInDb(db, actor, taskId, change, provenance));
}

export type EndedRun = { userId: string; workspaceId: string; conversationId: string };

async function taskOfConversation(actor: UserActor, conversationId: string) {
  return withActor(actor, async (db) => {
    const found = await db.query<{ task_id: string | null }>("select task_id from crm.assistant_conversations where id = $1 and user_id = $2", [conversationId, actor.userId]);
    return found.rows[0]?.task_id ?? null;
  });
}

export async function recordRunsEnded(ended: EndedRun[], change: TaskRunChange, known?: UserActor) {
  for (const run of ended) {
    try {
      const owner = known && known.userId === run.userId && known.workspaceId === run.workspaceId ? known : await actorFor(run.userId, run.workspaceId);
      if (!owner) continue;
      const taskId = await taskOfConversation(owner, run.conversationId);
      if (taskId) await recordTaskRun(owner, taskId, change, agentDid(`task_agent_${change.action}`));
    } catch (error) {
      console.error("Couldn't record how Orbit Agent's run ended", error instanceof Error ? error.message : error);
    }
  }
}
