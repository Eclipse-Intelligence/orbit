import { randomBytes, randomInt } from "node:crypto";
import { membershipsFor } from "@/lib/auth/user";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { iso, isUuid } from "@/lib/crm/mutate";
import { scopesForRole } from "@/lib/crm/scopes";
import { hashToken } from "@/lib/crm/tokens";
import type { UserActor } from "@/lib/crm/types";
import { query } from "@/lib/db/pool";
import { PAIR_FIRST } from "@/lib/assistant/models";
import { AGENT_VERSION_HEADER, MINIMUM_AGENT_VERSION, TASK_RUN_AGENT_VERSION, type AgentAccounts } from "@/companion/src/protocol";
import { agentPackageUrl, versionBefore } from "@/companion/src/release";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_TTL_MS = 10 * 60 * 1000;
const ONLINE_WINDOW_MS = 75 * 1000;

export type CompanionSummary = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  online: boolean;
  outdated: boolean;
  taskRuns: boolean;
  accounts: AgentAccounts;
  rules: SavedRule[];
  rulesOmitted: number;
};

export type SavedRule = { command: string[]; removing: boolean };

export type AuthenticatedCompanion = { companionId: string; name: string; actor: UserActor; version: string | null };

type CompanionRow = {
  id: string;
  name: string;
  created_at: Date | string;
  last_seen_at: Date | string | null;
  version: string | null;
  accounts: Record<string, unknown> | null;
  codex_rules: unknown;
  rule_removals: unknown;
};

const RULES_MAX = 1_000;
const RULES_BYTES = 250_000;
const JSONB_ENTRY_BYTES = 8;
const RULE_PARTS_MAX = 100;
const RULE_PART_CHARS = 2_000;

export function cleanRules(value: unknown): string[][] {
  return (Array.isArray(value) ? value : []).slice(0, RULES_MAX).flatMap((rule) =>
    Array.isArray(rule) && rule.length > 0 && rule.length <= RULE_PARTS_MAX && rule.every((part) => typeof part === "string" && part.length <= RULE_PART_CHARS) ? [rule as string[]] : [],
  );
}

const ruleKey = (rule: string[]) => JSON.stringify(rule);

export function fitRules(rules: string[][]) {
  const kept: string[][] = [];
  let bytes = JSONB_ENTRY_BYTES;
  for (const rule of rules) {
    const size = rule.reduce((sum, part) => sum + Buffer.byteLength(part) + JSONB_ENTRY_BYTES, JSONB_ENTRY_BYTES * 2);
    if (bytes + size > RULES_BYTES) break;
    kept.push(rule);
    bytes += size;
  }
  return kept;
}

function reportedAccounts(accounts: Record<string, unknown>): AgentAccounts {
  return Object.fromEntries((["claude", "codex", "codexApiKey"] as const).flatMap((key) => (typeof accounts[key] === "boolean" ? [[key, accounts[key]]] : [])));
}

function normaliseCode(code: string) {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function newCode() {
  const raw = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function summary(row: CompanionRow, now = Date.now()): CompanionSummary {
  const lastSeen = iso(row.last_seen_at);
  return {
    id: row.id,
    name: row.name,
    createdAt: iso(row.created_at) ?? new Date(now).toISOString(),
    lastSeenAt: lastSeen,
    online: Boolean(lastSeen && now - new Date(lastSeen).getTime() < ONLINE_WINDOW_MS),
    outdated: versionBefore(row.version, MINIMUM_AGENT_VERSION),
    taskRuns: !versionBefore(row.version, TASK_RUN_AGENT_VERSION),
    accounts: reportedAccounts(row.accounts ?? {}),
    rulesOmitted: typeof row.accounts?.rulesOmitted === "number" && row.accounts.rulesOmitted > 0 ? row.accounts.rulesOmitted : 0,
    rules: (() => {
      const removed = new Set(cleanRules(row.rule_removals).map(ruleKey));
      return cleanRules(row.codex_rules).map((command) => ({ command, removing: removed.has(ruleKey(command)) }));
    })(),
  };
}

export async function createPairingCode(actor: UserActor) {
  const code = newCode();
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  await withActor(actor, async (db) => {
    await db.query("delete from crm.ai_companion_pairings where user_id = $1 and (used_at is not null or expires_at < now())", [actor.userId]);
    await db.query(
      "insert into crm.ai_companion_pairings (workspace_id, user_id, code_hash, expires_at) values ($1, $2, $3, $4)",
      [actor.workspaceId, actor.userId, hashToken(normaliseCode(code)), expiresAt.toISOString()],
    );
  });
  return { code, expiresAt: expiresAt.toISOString() };
}

export async function listCompanions(actor: UserActor): Promise<CompanionSummary[]> {
  return withActor(actor, async (db) => {
    const result = await db.query<CompanionRow>(
      `select id, name, created_at, last_seen_at, version, accounts, codex_rules, rule_removals from crm.ai_companions
       where user_id = $1 and revoked_at is null order by created_at`,
      [actor.userId],
    );
    const now = Date.now();
    return result.rows.map((row) => summary(row, now));
  });
}

export async function companionOnline(actor: UserActor) {
  return (await listCompanions(actor)).some((companion) => companion.online);
}

export async function companionOutdated(actor: UserActor) {
  const companions = await listCompanions(actor);
  return companions.length > 0 && companions.every((companion) => companion.outdated);
}

export async function saveAgentAccounts(auth: AuthenticatedCompanion, body: Record<string, unknown>) {
  const patch: Record<string, boolean | number> = Object.fromEntries((["claude", "codex", "codexApiKey"] as const).flatMap((key) => (typeof body[key] === "boolean" ? [[key, body[key]]] : [])));
  const rules = Array.isArray(body.rules) ? fitRules(cleanRules(body.rules)) : null;
  if (rules && Array.isArray(body.rules)) patch.rulesOmitted = Math.max(0, body.rules.length - rules.length);
  return withActor(auth.actor, async (db) => {
    const result = await db.query<{ accounts: Record<string, unknown>; rule_removals: unknown }>(
      `update crm.ai_companions set accounts = accounts || $2::jsonb, codex_rules = coalesce($3::jsonb, codex_rules)
       where id = $1 and user_id = $4 and revoked_at is null
       returning accounts, rule_removals`,
      [auth.companionId, JSON.stringify(patch), rules ? JSON.stringify(rules) : null, auth.actor.userId],
    );
    if (rules && result.rows[0]) {
      const present = new Set(rules.map(ruleKey));
      const left = cleanRules(result.rows[0].rule_removals).filter((rule) => present.has(ruleKey(rule)));
      await db.query("update crm.ai_companions set rule_removals = $2::jsonb where id = $1", [auth.companionId, JSON.stringify(left)]);
    }
    return reportedAccounts(result.rows[0]?.accounts ?? {});
  });
}

export async function ruleRemovals(auth: AuthenticatedCompanion) {
  return withActor(auth.actor, async (db) => {
    const result = await db.query<{ rule_removals: unknown }>("select rule_removals from crm.ai_companions where id = $1 and user_id = $2 and revoked_at is null", [
      auth.companionId,
      auth.actor.userId,
    ]);
    return cleanRules(result.rows[0]?.rule_removals);
  });
}

export async function removeAgentRule(actor: UserActor, companionId: unknown, rule: unknown) {
  const [wanted] = cleanRules([rule]);
  if (typeof companionId !== "string" || !isUuid(companionId) || !wanted) throw notFound("rule");
  await withActor(actor, async (db) => {
    const result = await db.query<{ codex_rules: unknown; rule_removals: unknown }>(
      "select codex_rules, rule_removals from crm.ai_companions where id = $1 and user_id = $2 and revoked_at is null for update",
      [companionId, actor.userId],
    );
    const row = result.rows[0];
    if (!row || !cleanRules(row.codex_rules).some((rule) => ruleKey(rule) === ruleKey(wanted))) throw notFound("rule");
    const removals = cleanRules(row.rule_removals);
    if (removals.some((rule) => ruleKey(rule) === ruleKey(wanted))) return;
    await db.query("update crm.ai_companions set rule_removals = $2::jsonb where id = $1", [companionId, JSON.stringify([...removals, wanted])]);
  });
}

export async function revokeCompanion(actor: UserActor, id: unknown) {
  if (typeof id !== "string" || !isUuid(id)) throw notFound("Mac");
  await withActor(actor, async (db) => {
    const result = await db.query("update crm.ai_companions set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null", [
      id,
      actor.userId,
    ]);
    if (result.rowCount === 0) throw notFound("Mac");
  });
  await closeReplaced(actor);
}

async function closeReplaced(actor: UserActor) {
  const { closeAgentJobs } = await import("@/lib/companion/jobs");
  await closeAgentJobs(actor, null);
}

export async function actorFor(userId: string, workspaceId: string): Promise<UserActor | null> {
  const membership = (await membershipsFor(userId)).find((item) => item.workspace_id === workspaceId);
  if (!membership) return null;
  return {
    type: "user",
    userId,
    email: membership.email ?? "",
    fullName: membership.full_name,
    workspaceId: membership.workspace_id,
    workspaceName: membership.workspace_name,
    role: membership.role,
    scopes: scopesForRole(membership.role),
  };
}

export async function redeemPairing(code: unknown, name: unknown, options: { closeReplaced?: (actor: UserActor) => Promise<void> } = {}) {
  const clean = typeof code === "string" ? normaliseCode(code) : "";
  if (clean.length !== 8) throw new CrmError("invalid_input", "Enter the 8-character code from Orbit.", 400);
  const token = `oa_${randomBytes(32).toString("base64url")}`;
  const result = await query<{ companion_id: string; user_id: string; workspace_id: string }>(
    "select * from private.redeem_companion_pairing($1, $2, $3)",
    [hashToken(clean), hashToken(token), typeof name === "string" ? name.slice(0, 120) : "Mac"],
  );
  const row = result.rows[0];
  if (!row) throw new CrmError("invalid_input", "Code expired or used. Make a new one in Orbit.", 400);
  const actor = await actorFor(row.user_id, row.workspace_id);
  if (actor) {
    await (options.closeReplaced ?? closeReplaced)(actor).catch((error: unknown) =>
      console.error("Couldn't close the jobs of a replaced Orbit Agent", error instanceof Error ? error.message : error),
    );
  }
  return { token, companionId: row.companion_id, email: actor?.email ?? null, workspace: actor?.workspaceName ?? null };
}

export async function authenticateCompanion(request: Request): Promise<AuthenticatedCompanion> {
  const match = /^Bearer\s+(oa_\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) throw new CrmError("unauthorized", "Pair Orbit Agent again.", 401);
  const version = request.headers.get(AGENT_VERSION_HEADER)?.trim().slice(0, 40) || null;
  const result = await query<{ companion_id: string; user_id: string; workspace_id: string; name: string; version: string | null }>(
    "select * from private.authenticate_companion($1, $2)",
    [hashToken(match[1]), versionBefore(version, MINIMUM_AGENT_VERSION) ? null : version],
  );
  const row = result.rows[0];
  if (!row) throw new CrmError("unauthorized", "This Mac was removed from Orbit. Pair it again.", 401);
  const actor = await actorFor(row.user_id, row.workspace_id);
  if (!actor) throw new CrmError("unauthorized", "This Mac was removed from Orbit. Pair it again.", 401);
  return { companionId: row.companion_id, name: row.name, actor, version };
}

export const AGENT_START_COMMAND = `npx -y --package=${agentPackageUrl("https://orbit.geteclipse.co")} orbit-agent --install`;

export const AGENT_UPDATE_MESSAGE = `Orbit Agent on your Mac needs updating. Run this in Terminal: ${AGENT_START_COMMAND}`;

function sinceText(iso: string, now: number) {
  const minutes = Math.max(1, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export async function companionOfflineMessage(actor: UserActor, now = Date.now()) {
  const companions = await listCompanions(actor);
  if (companions.length === 0) {
    return PAIR_FIRST;
  }
  const latest = companions
    .filter((companion) => companion.lastSeenAt)
    .sort((a, b) => new Date(b.lastSeenAt!).getTime() - new Date(a.lastSeenAt!).getTime())[0];
  const seen = latest ? ` ${latest.name} was last seen ${sinceText(latest.lastSeenAt!, now)}.` : "";
  return `Orbit Agent isn't running on your Mac.${seen} Start it in Terminal: ${AGENT_START_COMMAND}`;
}
