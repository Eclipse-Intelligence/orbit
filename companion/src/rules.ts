import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ALLOW_RULE = /^prefix_rule\(pattern=(\[.*\]), decision="allow"\)$/;

export function rulesFile(codexHome: string) {
  return join(codexHome, "rules", "default.rules");
}

export function ruleOf(line: string): string[] | null {
  const match = ALLOW_RULE.exec(line.trim());
  if (!match) return null;
  try {
    const pattern = JSON.parse(match[1]) as unknown;
    return Array.isArray(pattern) && pattern.length > 0 && pattern.every((part) => typeof part === "string") ? (pattern as string[]) : null;
  } catch {
    return null;
  }
}

export function parseRules(text: string) {
  const seen = new Set<string>();
  return text.split("\n").flatMap((line) => {
    const rule = ruleOf(line);
    if (!rule || seen.has(JSON.stringify(rule))) return [];
    seen.add(JSON.stringify(rule));
    return [rule];
  });
}

async function readText(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readRules(codexHome: string) {
  return parseRules((await readText(rulesFile(codexHome))) ?? "");
}

export async function removeRules(codexHome: string, removals: string[][]) {
  const file = rulesFile(codexHome);
  const text = await readText(file);
  if (text === null || removals.length === 0) return 0;
  const gone = new Set(removals.map((rule) => JSON.stringify(rule)));
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const rule = ruleOf(line);
    return !rule || !gone.has(JSON.stringify(rule));
  });
  if (kept.length === lines.length) return 0;
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, kept.join("\n"), { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return lines.length - kept.length;
}
