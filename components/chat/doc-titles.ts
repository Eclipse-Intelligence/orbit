"use client";

import { useEffect, useSyncExternalStore } from "react";
import { docMentionTitlesAction } from "@/app/(crm)/discussions";

export type DocTitle = { state: "loading" } | { state: "readable"; title: string } | { state: "unavailable" };

const BATCH = 100;
const answers = new Map<string, string | null>();
const known = new Map<string, string>();
const asked = new Set<string>();
const waiting = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
let version = 0;
let timer: number | null = null;

function keyOf(conversationId: string, id: string) {
  return `${conversationId}:${id.toLowerCase()}`;
}

function changed() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function ask(conversationId: string, ids: string[]) {
  for (let start = 0; start < ids.length; start += BATCH) {
    const chunk = ids.slice(start, start + BATCH);
    const result = await docMentionTitlesAction(conversationId, chunk).catch(() => ({ error: "failed" }) as { titles?: undefined; error: string });
    if (!result.titles) {
      for (const id of chunk) asked.delete(keyOf(conversationId, id));
      continue;
    }
    for (const id of chunk) {
      const title = result.titles[id.toLowerCase()] ?? null;
      answers.set(keyOf(conversationId, id), title);
      if (title !== null) known.set(id.toLowerCase(), title);
    }
  }
  changed();
}

function flush() {
  timer = null;
  const batches = [...waiting.entries()];
  waiting.clear();
  for (const [conversationId, ids] of batches) void ask(conversationId, [...ids]);
}

function request(conversationId: string, id: string) {
  const key = keyOf(conversationId, id);
  if (answers.has(key) || asked.has(key)) return;
  asked.add(key);
  const ids = waiting.get(conversationId) ?? new Set<string>();
  ids.add(id.toLowerCase());
  waiting.set(conversationId, ids);
  if (timer === null) timer = window.setTimeout(flush, 30);
}

export function rememberDocTitle(id: string, title: string) {
  known.set(id.toLowerCase(), title);
  changed();
}

export function knownDocTitle(id: string) {
  return known.get(id.toLowerCase()) ?? null;
}

function current(conversationId: string | null | undefined, id: string): DocTitle {
  if (conversationId) {
    const answer = answers.get(keyOf(conversationId, id));
    if (answer !== undefined) return answer === null ? { state: "unavailable" } : { state: "readable", title: answer };
  }
  const seen = known.get(id.toLowerCase());
  return seen ? { state: "readable", title: seen } : { state: "loading" };
}

export function useDocTitle(conversationId: string | null | undefined, id: string): DocTitle {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const usable = conversationId && /^[0-9a-f-]{36}$/i.test(conversationId) ? conversationId : null;
  useEffect(() => {
    if (usable) request(usable, id);
  }, [usable, id]);
  return current(usable, id);
}

export function useKnownDocTitles() {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return knownDocTitle;
}
