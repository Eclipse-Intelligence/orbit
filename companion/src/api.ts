import {
  AGENT_VERSION_HEADER,
  type AccountsReport,
  type CompanionCall,
  type CompanionEnding,
  type CompanionInput,
  type CompanionJob,
  type CompanionPermission,
  type CompanionPost,
  type CompanionSteer,
  type CompanionToolResult,
  type CompanionWait,
  type PairResponse,
} from "./protocol";
import { AGENT_VERSION } from "./release";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Me = { companionId: string; name: string; email: string; workspace: string };

export function createApi(baseUrl: string, token: string | null, fetchImpl: typeof fetch = fetch) {
  async function call<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: {
          [AGENT_VERSION_HEADER]: AGENT_VERSION,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
      });
    } catch {
      throw new ApiError(`Couldn't reach Orbit at ${baseUrl}.`, 0);
    }
    const payload = (await response.json().catch(() => null)) as { error?: { message?: string; details?: unknown } } | null;
    if (!response.ok) {
      const details = payload?.error?.details;
      throw new ApiError(payload?.error?.message ?? `Orbit returned ${response.status}.`, response.status, details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : null);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new ApiError(`Couldn't reach Orbit at ${baseUrl}.`, 0);
    return payload as T;
  }

  const job = (id: string) => `/api/companion/jobs/${encodeURIComponent(id)}`;

  return {
    pair: (code: string, name: string) => call<PairResponse>("/api/companion/pair", { body: { code, name } }),
    me: () => call<Me>("/api/companion/me"),
    start: () => call<{ closed: number }>("/api/companion/start", { body: {} }),
    accounts: (accounts: AccountsReport) => call<{ ok: true }>("/api/companion/accounts", { body: accounts, timeoutMs: 20_000 }),
    next: () => call<{ job: CompanionJob | null; retryAfterMs?: number; removeRules?: string[][] }>("/api/companion/next?mode=short", { timeoutMs: 70_000 }),
    open: (jobId: string, sessionFound: boolean) => call<CompanionInput>(`${job(jobId)}/open`, { body: { sessionFound }, timeoutMs: 120_000 }),
    steps: (jobId: string, posts: CompanionPost[]) => call<{ seq: number }>(`${job(jobId)}/steps`, { body: { posts }, timeoutMs: 120_000 }),
    permission: (jobId: string, permission: CompanionPermission) => call<CompanionWait>(`${job(jobId)}/permission`, { body: permission, timeoutMs: 320_000 }),
    wait: (jobId: string, toolUseId: string) => call<CompanionWait>(`${job(jobId)}/permission/${encodeURIComponent(toolUseId)}`, { body: {}, timeoutMs: 70_000 }),
    tool: (jobId: string, toolCall: CompanionCall) => call<CompanionToolResult>(`${job(jobId)}/tool`, { body: toolCall, timeoutMs: 130_000 }),
    complete: (jobId: string, ending: CompanionEnding & { reply: string | null }) => call<{ ok: true }>(`${job(jobId)}/complete`, { body: ending }),
    fail: (jobId: string, error: string, timeoutMs?: number) => call<{ ok: true }>(`${job(jobId)}/fail`, { body: { error }, timeoutMs }),
    draft: (jobId: string, text: string) => call<{ ok: true }>(`${job(jobId)}/draft`, { body: { text }, timeoutMs: 15_000 }),
    heartbeat: (jobId: string) => call<{ ok: true }>(`${job(jobId)}/heartbeat`, { body: {}, timeoutMs: 20_000 }),
    messages: (jobId: string) => call<{ messages: CompanionSteer[] }>(`${job(jobId)}/messages`, { body: {}, timeoutMs: 15_000 }),
  };
}

export type Api = ReturnType<typeof createApi>;
