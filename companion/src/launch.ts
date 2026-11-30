import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { agentPackageUrl } from "./release";

export const LABEL = "co.geteclipse.orbit-agent";
export const REPLACES_ENV = "ORBIT_AGENT_REPLACES";
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
export const LOG_FILE = join(homedir(), "Library", "Logs", "orbit-agent.log");

function escapeXml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function findOnPath(name: string) {
  try {
    return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

export function launchPath(npx: string) {
  const parts = [dirname(process.execPath), dirname(npx), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return [...new Set(parts)].join(":");
}

export function launchPlist(input: { npx: string; url: string; path: string; log: string }) {
  const args = [input.npx, "-y", `--package=${agentPackageUrl(input.url)}`, "orbit-agent", "--url", input.url];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(input.path)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.log)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.log)}</string>
</dict>
</plist>
`;
}

function launchctl(args: string[]) {
  try {
    execFileSync("/bin/launchctl", args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const AGENT_PROGRAM = /^(?:\S*\/)?(?:node|npm|npx|sh|bash|zsh|orbit-agent)(?:\s|$)/;
const AGENT_COMMAND = /(?:^|[\s/])orbit-agent(?:\.mjs)?(?:\s|$)|--package=\S*orbit-agent(?:-[\d.]+)?\.tgz/;

export function strayAgents(listing: string, self: number, replaced: number | null = null) {
  const parents = new Map<number, number>();
  const commands = new Map<number, string>();
  for (const line of listing.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    parents.set(Number(match[1]), Number(match[2]));
    commands.set(Number(match[1]), match[3]);
  }
  const keep = new Set<number>();
  for (let pid: number | undefined = self; pid && pid !== replaced && !keep.has(pid); pid = parents.get(pid)) keep.add(pid);
  return [...commands].flatMap(([pid, command]) => (!keep.has(pid) && AGENT_PROGRAM.test(command) && AGENT_COMMAND.test(command) ? [pid] : []));
}

function stopStrayAgents() {
  let listing = "";
  try {
    listing = execFileSync("/bin/ps", ["-Aww", "-o", "pid=,ppid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return;
  }
  const replaced = Number.parseInt(process.env[REPLACES_ENV] ?? "", 10);
  for (const pid of strayAgents(listing, process.pid, Number.isInteger(replaced) && replaced > 1 ? replaced : null)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      continue;
    }
  }
}

export async function installLaunchAgent(url: string) {
  if (process.platform !== "darwin") throw new Error("Starting at login is only set up on a Mac. Run orbit-agent in a terminal on other computers.");
  const npx = findOnPath("npx");
  if (!npx) throw new Error("Couldn't find npx. Install Node.js from nodejs.org, then run this again.");
  await mkdir(dirname(PLIST), { recursive: true });
  await mkdir(dirname(LOG_FILE), { recursive: true });
  await writeFile(PLIST, launchPlist({ npx, url, path: launchPath(npx), log: LOG_FILE }), { mode: 0o644 });
  const domain = `gui/${userInfo().uid}`;
  await replaceService(launchctl, domain, PLIST, stopStrayAgents);
}

export const START_TRIES = 10;
export const GONE_TRIES = 50;
export const START_GAP_MS = 500;

type Launchctl = (args: string[]) => boolean;
type Wait = (ms: number) => Promise<void>;

const pause: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function notStarted(plist: string) {
  return new Error(`macOS didn't start Orbit Agent. The setup file is at ${plist}.`);
}

export async function replaceService(run: Launchctl, domain: string, plist: string, stopStrays: () => void, wait: Wait = pause) {
  const bootedOut = run(["bootout", domain, plist]);
  stopStrays();
  if (bootedOut) await serviceGone(run, domain, plist, wait);
  await startService(run, domain, plist, wait);
}

export async function serviceGone(run: Launchctl, domain: string, plist: string, wait: Wait = pause) {
  for (let attempt = 1; attempt <= GONE_TRIES; attempt += 1) {
    if (!run(["print", `${domain}/${LABEL}`])) return;
    if (attempt < GONE_TRIES) await wait(START_GAP_MS);
  }
  throw notStarted(plist);
}

export async function startService(run: Launchctl, domain: string, plist: string, wait: Wait = pause) {
  for (let attempt = 1; attempt <= START_TRIES; attempt += 1) {
    if (!run(["bootstrap", domain, plist])) run(["load", "-w", plist]);
    if (run(["print", `${domain}/${LABEL}`])) return;
    if (attempt < START_TRIES) await wait(START_GAP_MS);
  }
  throw notStarted(plist);
}

export async function uninstallLaunchAgent() {
  if (process.platform !== "darwin") return false;
  const existed = existsSync(PLIST);
  if (!launchctl(["bootout", `gui/${userInfo().uid}`, PLIST])) launchctl(["unload", "-w", PLIST]);
  await rm(PLIST, { force: true });
  return existed;
}
