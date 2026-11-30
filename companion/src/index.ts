import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import type { AccountInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import { ApiError, createApi, type Api } from "./api";
import { CLAUDE_DIR, chatFolder, clearConfig, loadConfig, prepareChats, prepareClaude, saveConfig, sessionFileExists } from "./config";
import { installLaunchAgent, LOG_FILE, uninstallLaunchAgent } from "./launch";
import type { CompanionJob } from "./protocol";
import { AGENT_VERSION } from "./release";
import { STRIPPED_ENV, cleanEnv, retrying, runSession, type Sdk } from "./turn";

const VERSION = AGENT_VERSION;
const DRAFT_EVERY_MS = 500;
const DEFAULT_URL = "https://orbit.geteclipse.co";
const ACCOUNT_TIMEOUT_MS = 45_000;
const HEARTBEAT_MS = 15_000;
const sdk: Sdk = { query, createSdkMcpServer, tool };
const RETRY_MS = 2_000;

type Args = { pair?: string; url?: string; name?: string; logout: boolean; help: boolean; version: boolean; install: boolean; uninstall: boolean; login: boolean };

function parseArgs(argv: string[]): Args {
  const args: Args = { logout: false, help: false, version: false, install: false, uninstall: false, login: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    const next = () => argv[++index];
    if (value === "--pair") args.pair = next();
    else if (value.startsWith("--pair=")) args.pair = value.slice(7);
    else if (value === "--url") args.url = next();
    else if (value.startsWith("--url=")) args.url = value.slice(6);
    else if (value === "--name") args.name = next();
    else if (value === "--logout") args.logout = true;
    else if (value === "--login") args.login = true;
    else if (value === "--install") args.install = true;
    else if (value === "--uninstall") args.uninstall = true;
    else if (value === "--help" || value === "-h") args.help = true;
    else if (value === "--version" || value === "-v") args.version = true;
  }
  return args;
}

function log(message: string) {
  const time = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  process.stdout.write(`${time}  ${message}\n`);
}

function stop(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

async function ask(question: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(question)).trim();
  } finally {
    prompt.close();
  }
}

async function claudeAccount(cwd: string): Promise<AccountInfo> {
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* idle(): AsyncGenerator<SDKUserMessage> {
    await hold;
  }
  const session = query({
    prompt: idle(),
    options: { cwd, settingSources: [], tools: [], env: cleanEnv(process.env), persistSession: false },
  });
  const timer = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Claude Code didn't respond.")), ACCOUNT_TIMEOUT_MS));
  try {
    return await Promise.race([session.accountInfo(), timer]);
  } finally {
    release();
    session.close();
  }
}

const LOGIN_HELP = `Sign in to Claude for Orbit Agent: run orbit-agent --login in Terminal, then type /login.`;

async function signIn() {
  log("Opening Claude Code to sign in. Type /login, follow the steps, then type /exit.");
  const code = await new Promise<number | null>((resolve) => {
    const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: CLAUDE_DIR };
    for (const key of STRIPPED_ENV) delete env[key];
    const child = spawn("claude", [], { stdio: "inherit", env: env as unknown as NodeJS.ProcessEnv });
    child.on("error", () => resolve(-1));
    child.on("exit", (status) => resolve(status));
  });
  if (code === -1) stop("Couldn't start Claude Code. Install it from claude.com/code, then run orbit-agent --login again.");
}

function signedIn(account: AccountInfo) {
  return Boolean(account.email || account.subscriptionType);
}

async function checkClaude(cwd: string, interactive: boolean) {
  let account: AccountInfo;
  try {
    account = await claudeAccount(cwd);
  } catch (error) {
    stop(`Couldn't start Claude Code: ${error instanceof Error ? error.message : String(error)}\n${LOGIN_HELP}`);
  }
  if (!signedIn(account) && interactive) {
    await signIn();
    account = await claudeAccount(cwd).catch(() => account);
  }
  if (!signedIn(account)) stop(`Claude isn't signed in for Orbit Agent. ${LOGIN_HELP}`);
  if (account.apiKeySource && account.apiKeySource !== "none") {
    log(`Note: Claude Code is using an API key (${account.apiKeySource}), not your Claude plan.`);
  }
  return account;
}

async function pair(url: string, code: string, name: string) {
  const result = await createApi(url, null).pair(code, name);
  await saveConfig({ url, token: result.token, email: result.email });
  log(`Paired with Orbit${result.email ? ` as ${result.email}` : ""}.`);
  return result.token;
}

const running = new Map<string, { api: Api; cancel: AbortController; conversationId: string; done: Promise<void> }>();
let stopping = false;

function isCancelled(error: unknown) {
  return error instanceof ApiError && (error.status === 409 || error.status === 404 || error.status === 401 || error.status === 426);
}

async function handle(api: Api, job: CompanionJob, chats: string) {
  const started = Date.now();
  const cancel = new AbortController();
  const cancelled = (error: unknown) => {
    if (isCancelled(error)) cancel.abort();
  };
  const beat = setInterval(() => void api.heartbeat(job.id).catch(cancelled), HEARTBEAT_MS);
  let pending: string | null = null;
  let sending = false;
  let waiting: ReturnType<typeof setTimeout> | null = null;
  let lastSent = 0;
  const flush = () => {
    if (sending || waiting || pending === null || cancel.signal.aborted) return;
    const wait = DRAFT_EVERY_MS - (Date.now() - lastSent);
    if (wait > 0) {
      waiting = setTimeout(() => {
        waiting = null;
        flush();
      }, wait);
      return;
    }
    const text = pending;
    pending = null;
    sending = true;
    lastSent = Date.now();
    void api
      .draft(job.id, text)
      .catch(cancelled)
      .finally(() => {
        sending = false;
        if (pending !== null) flush();
      });
  };
  let steering = true;
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const earlier = [...running.values()].filter((work) => work.conversationId === job.conversationId);
  running.set(job.id, { api, cancel, conversationId: job.conversationId, done });
  log(`Answering on ${job.request.model}…`);
  try {
    for (const work of earlier) work.cancel.abort();
    await Promise.all(earlier.map((work) => work.done));
    const folder = await chatFolder(chats, job.conversationId);
    const ending = await runSession(job, {
      sdk,
      folder,
      sessionExists: (sessionId) => sessionFileExists(CLAUDE_DIR, sessionId),
      onRejected: (what) => log(`  ${what}`),
      env: process.env,
      signal: cancel.signal,
      fatal: isCancelled,
      onTool: (name) => log(`  ${name}`),
      onDraft: (text) => {
        pending = text;
        flush();
      },
      api: {
        open: (sessionFound) => api.open(job.id, sessionFound),
        steps: (posts) => api.steps(job.id, posts),
        permission: (permission) => api.permission(job.id, permission),
        wait: (toolUseId) => api.wait(job.id, toolUseId),
        tool: (call) => api.tool(job.id, call),
        steers: async () => {
          if (!steering || cancel.signal.aborted) return [];
          try {
            return (await api.messages(job.id)).messages;
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) steering = false;
            cancelled(error);
            return [];
          }
        },
      },
    });
    if (cancel.signal.aborted) throw new ApiError("That question was cancelled in Orbit.", 409);
    await retrying(() => api.complete(job.id, ending), { signal: cancel.signal, fatal: isCancelled, retryMs: RETRY_MS });
    log(`Done in ${Math.round((Date.now() - started) / 1000)}s.`);
  } catch (error) {
    if (stopping) return;
    if (cancel.signal.aborted || isCancelled(error)) {
      log("That question was cancelled in Orbit.");
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    log(`Couldn't answer: ${message}`);
    await api.fail(job.id, message).catch(() => undefined);
  } finally {
    clearInterval(beat);
    if (waiting) clearTimeout(waiting);
    pending = null;
    running.delete(job.id);
    finish();
  }
}

const STOPPED_ON_MAC = "Orbit Agent was stopped on the Mac before it finished.";

async function shutdown() {
  if (stopping) return;
  stopping = true;
  log("Stopped.");
  await Promise.all(
    [...running.entries()].map(async ([jobId, work]) => {
      work.cancel.abort();
      await work.api.fail(jobId, STOPPED_ON_MAC, 5_000).catch(() => undefined);
    }),
  );
  process.exit(0);
}

async function hold(): Promise<never> {
  return new Promise<never>(() => undefined);
}

async function serve(api: Api, chats: string) {
  let backoff = 1_000;
  for (;;) {
    if (stopping) await hold();
    try {
      const { job, retryAfterMs } = await api.next();
      backoff = 1_000;
      if (stopping) {
        if (job) await api.fail(job.id, STOPPED_ON_MAC, 5_000).catch(() => undefined);
        await hold();
      }
      if (job) void handle(api, job, chats);
      else if (retryAfterMs && retryAfterMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfterMs, 60_000)));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        await clearConfig();
        stop(`${error.message}\nRun orbit-agent again with --pair and a new code from Orbit › Settings › Connections.`);
      }
      log(`${error instanceof Error ? error.message : String(error)} Retrying in ${Math.round(backoff / 1000)}s.`);
      await new Promise((resolve) => setTimeout(resolve, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (args.help) {
    process.stdout.write(
      [
        "orbit-agent: answers Orbit assistant questions with your own Claude login.",
        "",
        "  orbit-agent --pair CODE   pair this Mac using the code from Orbit › Settings › Connections",
        "  orbit-agent               start answering (after pairing)",
        "  orbit-agent --login       sign in to Claude for Orbit Agent",
        "  orbit-agent --install     keep it running: start at login and restart if it stops (Mac)",
        "  orbit-agent --uninstall   stop starting at login",
        "  orbit-agent --logout      forget this Mac's pairing (and stop starting at login)",
        "",
        "  --url URL    Orbit address (default https://orbit.geteclipse.co)",
        "  --name NAME  how this Mac appears in Orbit",
        "",
      ].join("\n"),
    );
    return;
  }
  if (args.logout) {
    await uninstallLaunchAgent();
    await clearConfig();
    log("Forgot this Mac's pairing.");
    return;
  }
  if (args.uninstall) {
    const removed = await uninstallLaunchAgent();
    log(removed ? "Orbit Agent won't start at login any more." : "Orbit Agent wasn't set to start at login.");
    return;
  }

  await prepareClaude();
  const chats = await prepareChats();
  if (args.login) {
    await signIn();
    await checkClaude(chats, false);
    log("Signed in to Claude for Orbit Agent.");
    return;
  }

  const saved = await loadConfig();
  const url = (args.url ?? saved.url ?? DEFAULT_URL).replace(/\/+$/, "");
  let token = args.pair ? null : (saved.token ?? null);
  if (!token) {
    if (!args.pair && !process.stdin.isTTY) stop("This Mac isn't paired. Run orbit-agent --pair CODE in Terminal with a code from Orbit › Settings › Connections.");
    const code = args.pair ?? (await ask("Pairing code from Orbit › Settings › Connections: "));
    if (!code) stop("A pairing code is needed.");
    try {
      token = await pair(url, code, args.name ?? hostname().replace(/\.local$/, ""));
    } catch (error) {
      stop(error instanceof Error ? error.message : String(error));
    }
  }

  log("Checking Claude Code…");
  const account = await checkClaude(chats, process.stdin.isTTY === true);

  if (args.install) {
    try {
      await installLaunchAgent(url);
    } catch (error) {
      stop(error instanceof Error ? error.message : String(error));
    }
    log(`Orbit Agent now runs in the background, starts when you log in, and restarts if it stops. You can close this window. Its log is ${LOG_FILE}.`);
    return;
  }

  const api = createApi(url, token);
  let me;
  try {
    me = await api.me();
    await api.start();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await clearConfig();
      stop(`${error.message}\nRun orbit-agent again with --pair and a new code from Orbit.`);
    }
    stop(error instanceof Error ? error.message : String(error));
  }
  log(
    `Connected to Orbit as ${me.email} on "${me.name}". Claude: ${account.email ?? "signed in"}${account.subscriptionType ? ` (${account.subscriptionType})` : ""}.`,
  );
  log(
    process.stdin.isTTY
      ? "Waiting for questions. Leave this running; press Ctrl+C to stop. To keep it running without this window, run it again with --install."
      : "Waiting for questions.",
  );
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await serve(api, chats);
}

main().catch((error) => stop(error instanceof Error ? error.message : String(error)));
