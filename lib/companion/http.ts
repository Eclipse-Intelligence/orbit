import { readJson } from "@/lib/api/http";
import { companionForJob } from "@/lib/companion/jobs";
import { MINIMUM_AGENT_VERSION } from "@/companion/src/protocol";
import { agentPackageUrl, versionBefore } from "@/companion/src/release";
import { AGENT_START_COMMAND, authenticateCompanion } from "@/lib/companion/pairing";
import { CrmError } from "@/lib/crm/errors";
import { query } from "@/lib/db/pool";

async function allow(key: string, limit: number, windowSeconds: number) {
  const result = await query<{ allowed: boolean }>("select private.consume_rate_limit($1, $2, $3) as allowed", [key, limit, windowSeconds]);
  if (!result.rows[0]?.allowed) throw new CrmError("rate_limited", "Too many requests. Try again in a minute.", 429);
}

export const OUTDATED_AGENT = `This Orbit Agent is too old for Orbit. Update it by running this in Terminal: ${AGENT_START_COMMAND}`;

export async function requireCompanion(request: Request, options: { anyVersion?: boolean } = {}) {
  const auth = await authenticateCompanion(request);
  await allow(`companion:${auth.companionId}`, 1200, 60);
  if (!options.anyVersion && versionBefore(auth.version, MINIMUM_AGENT_VERSION)) {
    throw new CrmError("upgrade_required", OUTDATED_AGENT, 426, { packageUrl: agentPackageUrl(new URL(request.url).origin) });
  }
  return auth;
}

export async function requireCompanionJob(request: Request, jobId: string) {
  return companionForJob(await requireCompanion(request), jobId);
}

export async function limitPairing(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  await allow(`companion-pair:${ip}`, 10, 600);
}

export async function readObject(request: Request, maxBytes: number) {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) {
    throw new CrmError("invalid_input", "That request is too large.", 413);
  }
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new CrmError("invalid_input", "Request body must be a JSON object.", 400);
  }
  return withoutNulls(body) as Record<string, unknown>;
}

export function withoutNulls(value: unknown): unknown {
  if (typeof value === "string") return value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [withoutNulls(key) as string, withoutNulls(entry)]));
  return value;
}

export const NO_STORE = { "cache-control": "no-store" };
