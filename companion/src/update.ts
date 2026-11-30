import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "./api";
import { CONFIG_DIR } from "./config";
import { LABEL, LOG_FILE, REPLACES_ENV } from "./launch";
import { AGENT_VERSION, versionBefore } from "./release";

export const UPDATE_EVERY_MS = 60 * 60_000;
const UPDATE_FILE = join(CONFIG_DIR, "update.json");
const PACKAGE_PATH = /^\/downloads\/orbit-agent-(\d+\.\d+\.\d+)\.tgz$/;
export const OUTDATED_RETRY_MS = 60_000;

type Env = Record<string, string | undefined>;

export type UpdateDeps = {
  env: Env;
  platform: NodeJS.Platform;
  pid: number;
  version?: string;
  now: () => number;
  lastAttempt: () => Promise<number | null>;
  saveAttempt: (time: number) => Promise<void>;
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  openLog: () => number | "ignore";
  closeLog: (fd: number) => void;
  log: (message: string) => void;
};

export function runningAsService(env: Env, platform: NodeJS.Platform) {
  return platform === "darwin" && env.XPC_SERVICE_NAME === LABEL;
}

export function trustedPackageUrl(value: unknown, orbitUrl: string) {
  if (typeof value !== "string") return null;
  let parsed: URL;
  let orbit: URL;
  try {
    parsed = new URL(value);
    orbit = new URL(orbitUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== orbit.origin || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const version = PACKAGE_PATH.exec(parsed.pathname)?.[1];
  if (!version) return null;
  return { href: parsed.href, version };
}

export function installerArgs(packageUrl: string, orbitUrl: string) {
  return ["-y", `--package=${packageUrl}`, "orbit-agent", "--url", orbitUrl, "--install"];
}

async function readLastAttempt() {
  try {
    const saved = JSON.parse(await readFile(UPDATE_FILE, "utf8")) as { attemptedAt?: unknown };
    return typeof saved.attemptedAt === "number" ? saved.attemptedAt : null;
  } catch {
    return null;
  }
}

async function writeLastAttempt(time: number) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(UPDATE_FILE, JSON.stringify({ attemptedAt: time }), { mode: 0o600 });
}

function openLogFile() {
  try {
    return openSync(LOG_FILE, "a");
  } catch {
    return "ignore" as const;
  }
}

export function defaultUpdateDeps(log: (message: string) => void): UpdateDeps {
  return {
    env: process.env,
    platform: process.platform,
    pid: process.pid,
    now: Date.now,
    lastAttempt: readLastAttempt,
    saveAttempt: writeLastAttempt,
    spawn,
    openLog: openLogFile,
    closeLog: closeSync,
    log,
  };
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function updateWhenOutdated(error: unknown, orbitUrl: string, deps: UpdateDeps) {
  if (!(error instanceof ApiError) || error.status !== 426) return false;
  if (!runningAsService(deps.env, deps.platform)) return false;
  const trusted = trustedPackageUrl(error.details?.packageUrl, orbitUrl);
  if (!trusted || !versionBefore(deps.version ?? AGENT_VERSION, trusted.version)) return false;
  const packageUrl = trusted.href;
  const now = deps.now();
  const last = await deps.lastAttempt().catch(() => null);
  if (last !== null && now >= last && now - last < UPDATE_EVERY_MS) return false;
  try {
    await deps.saveAttempt(now);
  } catch (saveError) {
    deps.log(`Couldn't update Orbit Agent: ${reason(saveError)}`);
    return false;
  }
  const args = installerArgs(packageUrl, orbitUrl);
  deps.log(`Updating Orbit Agent: npx ${args.join(" ")}`);
  const output = deps.openLog();
  const env: Env = { ...deps.env, [REPLACES_ENV]: String(deps.pid) };
  delete env.XPC_SERVICE_NAME;
  try {
    const child = deps.spawn("npx", args, { detached: true, stdio: ["ignore", output, output], env: env as unknown as NodeJS.ProcessEnv });
    const failed = await new Promise<Error | null>((resolve) => {
      child.once("spawn", () => resolve(null));
      child.once("error", (spawnError) => resolve(spawnError));
    });
    if (failed) {
      deps.log(`Couldn't update Orbit Agent: ${failed.message}`);
      return false;
    }
    child.unref();
    deps.log("Update started. This agent stops now.");
    return true;
  } catch (spawnError) {
    deps.log(`Couldn't update Orbit Agent: ${reason(spawnError)}`);
    return false;
  } finally {
    if (typeof output === "number") deps.closeLog(output);
  }
}

export async function afterOutdatedStart(error: unknown, orbitUrl: string, deps: UpdateDeps) {
  if (await updateWhenOutdated(error, orbitUrl, deps)) return "updated" as const;
  if (error instanceof ApiError && error.status === 426 && runningAsService(deps.env, deps.platform)) return "wait" as const;
  return "stop" as const;
}
