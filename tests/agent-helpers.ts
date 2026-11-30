import assert from "node:assert/strict";
import {
  AGENT_VERSION_HEADER,
  type CompanionEnding,
  type CompanionInput,
  type CompanionJob,
  type CompanionPermission,
  type CompanionPost,
  type StepCall,
} from "@/companion/src/protocol";
import { AGENT_VERSION } from "@/companion/src/release";
import { applyCompanionPosts, companionInput, requestCompanionPermission, waitCompanionPermission } from "@/lib/assistant/agent";
import { finishCompanionJob, nextCompanionJob, runCompanionTool } from "@/lib/companion/jobs";
import { authenticateCompanion, createPairingCode, redeemPairing, saveAgentAccounts, type AuthenticatedCompanion } from "@/lib/companion/pairing";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool } from "@/lib/db/pool";

export function bearer(token: string, version: string | null = AGENT_VERSION) {
  return new Request("https://orbit.test/api/companion/me", {
    headers: { authorization: `Bearer ${token}`, ...(version ? { [AGENT_VERSION_HEADER]: version } : {}) },
  });
}

export async function pairMac(owner: UserActor, name = "Mark's Mac mini") {
  const { code } = await createPairingCode(owner);
  const paired = await redeemPairing(code.toLowerCase(), name);
  const auth = await authenticateCompanion(bearer(paired.token));
  await saveAgentAccounts(auth, { claude: true });
  return { token: paired.token, auth };
}

type NewPost = { kind: "session"; sessionId: string; through: number } | { kind: "step"; key: string; text: string; calls?: StepCall[] } | { kind: "result"; key: string; name: string; content: string; isError?: boolean; part?: number; parts?: number; length?: number } | { kind: "steered"; id: string };

export function agentJob(auth: AuthenticatedCompanion, job: CompanionJob) {
  let seq = 0;
  return {
    job,
    open: (sessionFound = false): Promise<CompanionInput> => companionInput(auth, job.id, sessionFound),
    post: (...posts: NewPost[]) =>
      applyCompanionPosts(
        auth,
        job.id,
        posts.map((post) => {
          seq += 1;
          if (post.kind === "step") return { ...post, calls: post.calls ?? [], seq };
          if (post.kind === "result") return { ...post, isError: post.isError ?? false, part: post.part ?? 0, parts: post.parts ?? 1, length: post.length ?? post.content.length, seq };
          return { ...post, seq };
        }) as CompanionPost[],
      ),
    repost: (posts: CompanionPost[]) => applyCompanionPosts(auth, job.id, posts),
    ask: (permission: Partial<CompanionPermission> & { toolUseId: string; toolName: string }) =>
      requestCompanionPermission(auth, job.id, { input: {}, granted: [], orbit: permission.toolName.startsWith("mcp__orbit__"), subagent: false, ...permission }),
    wait: (toolUseId: string, ms = 0) => waitCompanionPermission(auth, job.id, toolUseId, ms),
    tool: (id: string, name: string, input: Record<string, unknown> = {}) => runCompanionTool(auth, job.id, { id, name, arguments: JSON.stringify(input) }),
    complete: (ending: Partial<CompanionEnding> & { reply?: string | null } = {}) =>
      finishCompanionJob(auth, job.id, { model: null, usage: null, sources: [], cutOff: false, reply: null, ...ending }),
  };
}

export type AgentJob = ReturnType<typeof agentJob>;

export async function claimJob(auth: AuthenticatedCompanion, waitMs = 15_000) {
  const job = await nextCompanionJob(auth, waitMs);
  assert.ok(job, "Orbit Agent should receive a job");
  return agentJob(auth, job);
}

export async function answerWith(auth: AuthenticatedCompanion, text: string, options: { sessionId?: string; waitMs?: number } = {}) {
  const work = await claimJob(auth, options.waitMs);
  const input = await work.open(Boolean(work.job.sessionId));
  await work.post({ kind: "session", sessionId: options.sessionId ?? work.job.sessionId ?? `session-${work.job.conversationId}`, through: input.through });
  if (text) await work.post({ kind: "step", key: `msg-${work.job.id}`, text });
  await work.complete();
  return { work, input };
}

export async function runningJob(auth: AuthenticatedCompanion, conversationId: string, switches: Record<string, boolean> = {}) {
  const inserted = await getAdminPool().query<{ id: string }>(
    `insert into crm.ai_companion_jobs (workspace_id, user_id, conversation_id, request, status, companion_id, claimed_at)
     select c.workspace_id, c.user_id, c.id, jsonb_build_object('switches', $2::jsonb), 'running', $3, now() from crm.assistant_conversations c where c.id = $1
     returning id`,
    [conversationId, JSON.stringify(switches), auth.companionId],
  );
  const job: CompanionJob = {
    id: inserted.rows[0].id,
    conversationId,
    sessionId: null,
    request: { model: "claude-fable-5-1", effort: "medium", webSearch: false, system: "", tools: [], granted: [] },
  };
  return agentJob(auth, job);
}
