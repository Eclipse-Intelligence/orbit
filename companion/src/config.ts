import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR = join(homedir(), ".config", "orbit-agent");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
export const CLAUDE_DIR = join(CONFIG_DIR, "claude");
export const CODEX_DIR = join(CONFIG_DIR, "codex");
const CHATS_DIR = join(CONFIG_DIR, "chats");
const KEEP_SESSIONS_DAYS = 36_500;

type Config = { url: string; token: string; email: string | null };

export async function loadConfig(): Promise<Partial<Config>> {
  try {
    return JSON.parse(await readFile(CONFIG_FILE, "utf8")) as Partial<Config>;
  } catch {
    return {};
  }
}

export async function saveConfig(config: Config) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(CONFIG_FILE, 0o600);
}

export async function clearConfig() {
  await rm(CONFIG_FILE, { force: true });
}

export async function keepSessions(settingsFile: string) {
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(settingsFile, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (typeof settings.cleanupPeriodDays === "number" && settings.cleanupPeriodDays >= KEEP_SESSIONS_DAYS) return false;
  await writeFile(settingsFile, `${JSON.stringify({ ...settings, cleanupPeriodDays: KEEP_SESSIONS_DAYS }, null, 2)}\n`, { mode: 0o600 });
  return true;
}

export async function prepareClaude() {
  await mkdir(CLAUDE_DIR, { recursive: true, mode: 0o700 });
  await keepSessions(join(CLAUDE_DIR, "settings.json"));
  process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
  return CLAUDE_DIR;
}

export async function prepareCodex() {
  await mkdir(CODEX_DIR, { recursive: true, mode: 0o700 });
  return CODEX_DIR;
}

export async function prepareChats() {
  await mkdir(CHATS_DIR, { recursive: true, mode: 0o700 });
  return CHATS_DIR;
}

const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function chatFolder(root: string, conversationId: string) {
  if (!CHAT_ID.test(conversationId)) throw new Error("Orbit sent a chat id that isn't valid.");
  const folder = join(root, conversationId.toLowerCase());
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return folder;
}

export async function sessionFileExists(configDir: string, sessionId: string) {
  if (!CHAT_ID.test(sessionId)) return false;
  const projects = join(configDir, "projects");
  let folders: string[];
  try {
    folders = await readdir(projects);
  } catch {
    return false;
  }
  for (const folder of folders) {
    const found = await stat(join(projects, folder, `${sessionId}.jsonl`)).catch(() => null);
    if (found?.isFile() && found.size > 0) return true;
  }
  return false;
}
