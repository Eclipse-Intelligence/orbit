"use client";

import { useEffect, useSyncExternalStore } from "react";
import { docMentionTitlesAction } from "@/app/(crm)/discussions";

export type DocTitle = { state: "loading" } | { state: "readable"; title: string } | { state: "unavailable" };

const BATCH = 100;
const RETRIES = 4;
const UUID = /^[0-9a-f-]{36}$/i;

let viewer: string | null = null;
const answers = new Map<string, string | null>();
const known = new Map<string, string>();
const pending = new Set<string>();
const attempts = new Map<string, number>();
const waiting = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
let version = 0;
let timer: number | null = null;

function keyOf(viewerId: string, conversationId: string, id: string) {
  return `${viewerId}:${conversationId}:${id.toLowerCase()}`;
}

function knownKey(viewerId: string, id: string) {
  return `${viewerId}:${id.toLowerCase()}`;
}

function changed() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useStore() {
  useSyncExternalStore(subscribe, () => version, () => 0);
}

function forViewer(viewerId: string) {
  if (viewer === viewerId) return;
  viewer = viewerId;
  for (const store of [answers, known, attempts]) store.clear();
  pending.clear();
  waiting.clear();
  changed();
}

function enqueue(conversationId: string, id: string) {
  if (!viewer) return;
  const key = keyOf(viewer, conversationId, id);
  if (pending.has(key)) return;
  pending.add(key);
  const ids = waiting.get(conversationId) ?? new Set<string>();
  ids.add(id.toLowerCase());
  waiting.set(conversationId, ids);
  if (timer === null) timer = window.setTimeout(flush, 30);
}

function failed(owner: string, conversationId: string, ids: string[]) {
  for (const id of ids) {
    const key = keyOf(owner, conversationId, id);
    pending.delete(key);
    const tries = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, tries);
    if (tries < RETRIES) window.setTimeout(() => viewer === owner && !answers.has(key) && enqueue(conversationId, id), 1000 * 2 ** tries);
  }
}

async function ask(owner: string, conversationId: string, ids: string[]) {
  for (let start = 0; start < ids.length; start += BATCH) {
    const chunk = ids.slice(start, start + BATCH);
    const result = await docMentionTitlesAction(conversationId, chunk).catch(() => ({ titles: undefined }));
    if (viewer !== owner) return;
    if (!result.titles) {
      failed(owner, conversationId, chunk);
      continue;
    }
    for (const id of chunk) {
      const key = keyOf(owner, conversationId, id);
      const title = result.titles[id.toLowerCase()] ?? null;
      pending.delete(key);
      attempts.delete(key);
      answers.set(key, title);
      if (title !== null) known.set(knownKey(owner, id), title);
    }
  }
  changed();
}

function flush() {
  timer = null;
  const owner = viewer;
  const batches = [...waiting.entries()];
  waiting.clear();
  if (!owner) return;
  for (const [conversationId, ids] of batches) void ask(owner, conversationId, [...ids]);
}

function request(conversationId: string, id: string) {
  if (!viewer || answers.has(keyOf(viewer, conversationId, id))) return;
  if ((attempts.get(keyOf(viewer, conversationId, id)) ?? 0) >= RETRIES) return;
  enqueue(conversationId, id);
}

function refresh(conversationId: string) {
  if (!viewer) return;
  const prefix = `${viewer}:${conversationId}:`;
  for (const key of new Set([...answers.keys(), ...attempts.keys()])) {
    if (!key.startsWith(prefix)) continue;
    attempts.delete(key);
    enqueue(conversationId, key.slice(prefix.length));
  }
}

function usable(conversationId: string | null | undefined) {
  return conversationId && UUID.test(conversationId) ? conversationId : null;
}

export function rememberDocTitle(viewerId: string, id: string, title: string) {
  known.set(knownKey(viewerId, id), title);
  changed();
}

export function docTitleFor(viewerId: string | null | undefined, conversationId: string | null | undefined, id: string): DocTitle {
  if (!viewerId) return { state: "loading" };
  const conversation = usable(conversationId);
  if (conversation) {
    const answer = answers.get(keyOf(viewerId, conversation, id));
    if (answer !== undefined) return answer === null ? { state: "unavailable" } : { state: "readable", title: answer };
  }
  const seen = known.get(knownKey(viewerId, id));
  return seen ? { state: "readable", title: seen } : { state: "loading" };
}

export function useDocTitles(viewerId: string | null | undefined, conversationId: string | null | undefined, ids: string[]) {
  useStore();
  const conversation = usable(conversationId);
  const wanted = ids.map((id) => id.toLowerCase()).join(",");
  useEffect(() => {
    if (!viewerId) return;
    forViewer(viewerId);
    if (conversation) for (const id of wanted ? wanted.split(",") : []) request(conversation, id);
  }, [viewerId, conversation, wanted]);
  return (id: string) => docTitleFor(viewerId, conversation, id);
}

export function useDocTitle(viewerId: string | null | undefined, conversationId: string | null | undefined, id: string): DocTitle {
  return useDocTitles(viewerId, conversationId, [id])(id);
}

export function useFreshDocTitles(viewerId: string | null | undefined, conversationId: string | null | undefined) {
  const conversation = usable(conversationId);
  useEffect(() => {
    if (!viewerId || !conversation) return;
    forViewer(viewerId);
    refresh(conversation);
  }, [viewerId, conversation]);
}
