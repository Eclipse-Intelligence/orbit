import { useEffect } from "react";
import { create } from "zustand";
import type { AttachedPart } from "@/lib/assistant/attached";
import type { PageFocusKind, PageInput, PageSelectionKind } from "@/lib/assistant/page-context";

type Selection = { kind: PageSelectionKind; ids: string[]; path: string; leftOut?: boolean };
type Focus = { kind: PageFocusKind; id: string; path: string; closedAt: number | null; pinned?: boolean; pinnedByTyping?: boolean; leftOut?: boolean };

export const FOCUS_GRACE_MS = 60_000;

type PageContextState = {
  selection: Selection | null;
  focus: Focus | null;
  recordLeftOut: string | null;
  select: (selection: Selection | null) => void;
  setFocus: (focus: Focus | null) => void;
  leaveOutRecord: (key: string | null) => void;
};

export const usePageContextStore = create<PageContextState>((set) => ({
  selection: null,
  focus: null,
  recordLeftOut: null,
  select: (selection) => set({ selection }),
  setFocus: (focus) => set({ focus }),
  leaveOutRecord: (recordLeftOut) => set({ recordLeftOut }),
}));

export function recordKey(path: string, search: string) {
  if (path.startsWith("/mail")) {
    const thread = new URLSearchParams(search).get("thread");
    return thread ? `${path}?thread=${thread}` : null;
  }
  return path.split("/").filter(Boolean).length > 1 ? path : null;
}

function isFresh(focus: Focus) {
  if (focus.path !== window.location.pathname) return false;
  return Boolean(focus.pinned) || focus.closedAt === null || Date.now() - focus.closedAt <= FOCUS_GRACE_MS;
}

export function usePageSelection(kind: PageSelectionKind, ids: string[]) {
  const key = ids.join(",");
  useEffect(() => {
    const path = window.location.pathname;
    const { select } = usePageContextStore.getState();
    select(key ? { kind, ids: key.split(","), path } : null);
    return () => {
      if (usePageContextStore.getState().selection?.kind === kind) select(null);
    };
  }, [kind, key]);
}

export function focusOnPage(kind: PageFocusKind, id: string, options: { pinned?: boolean } = {}) {
  const { focus, setFocus } = usePageContextStore.getState();
  const path = window.location.pathname;
  const kept = focus?.kind === kind && focus.id === id && focus.path === path && focus.pinned ? focus : null;
  const pin = options.pinned ? { pinned: true } : kept ? { pinned: true, pinnedByTyping: kept.pinnedByTyping } : {};
  setFocus({ kind, id, path, closedAt: null, ...pin });
}

const holders = new Map<string, number>();

const holderKey = (kind: PageFocusKind, id: string) => `${kind}:${id}`;

export function holdPageFocus(kind: PageFocusKind, id: string) {
  const key = holderKey(kind, id);
  holders.set(key, (holders.get(key) ?? 0) + 1);
  focusOnPage(kind, id);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (holders.get(key) ?? 1) - 1;
    if (left > 0) {
      holders.set(key, left);
      return;
    }
    holders.delete(key);
    releasePageFocus(kind, id);
  };
}

export function focusTaskForAsk(id: string) {
  focusOnPage("task", id, { pinned: true });
}

export function focusEventForAsk(id: string) {
  focusOnPage("calendar_event", id, { pinned: true });
}

export function focusChatThreadForAsk(rootId: string) {
  usePageContextStore.getState().setFocus({ kind: "chat_thread", id: rootId, path: window.location.pathname, closedAt: Date.now(), pinned: true });
}

export function releasePageFocus(kind: PageFocusKind, id: string, options: { now?: boolean } = {}) {
  const { focus, setFocus } = usePageContextStore.getState();
  if (!focus || focus.kind !== kind || focus.id !== id || holders.has(holderKey(kind, id))) return;
  if (focus.pinned) setFocus({ ...focus, closedAt: Date.now() });
  else setFocus(options.now ? null : { ...focus, closedAt: Date.now() });
}

export function unpinPageFocus() {
  const { focus, setFocus } = usePageContextStore.getState();
  if (!focus?.pinned) return;
  setFocus({ ...focus, pinned: false, pinnedByTyping: false, closedAt: focus.closedAt === null ? null : Date.now() });
}

export function pinWhileTyping() {
  const { focus, setFocus } = usePageContextStore.getState();
  if (focus && !focus.pinned && isFresh(focus)) setFocus({ ...focus, pinned: true, pinnedByTyping: true });
}

export function unpinAfterTyping() {
  if (usePageContextStore.getState().focus?.pinnedByTyping) unpinPageFocus();
}

export function leaveOut(part: AttachedPart) {
  const { selection, focus, select, setFocus, leaveOutRecord } = usePageContextStore.getState();
  if (part === "page") leaveOutRecord(recordKey(window.location.pathname, window.location.search));
  if (part === "focus" && focus) setFocus({ ...focus, leftOut: true });
  if (part === "selection" && selection) select({ ...selection, leftOut: true });
}

export function usePageFocus(kind: PageFocusKind, id: string, active = true) {
  useEffect(() => {
    if (!active) return;
    return holdPageFocus(kind, id);
  }, [kind, id, active]);
}

export function useReleaseFocusOnUnmount(kind: PageFocusKind, id: string) {
  useEffect(() => () => releasePageFocus(kind, id, { now: true }), [kind, id]);
}

export function pageSnapshot(): PageInput {
  const path = window.location.pathname;
  const { selection, focus, recordLeftOut, setFocus } = usePageContextStore.getState();
  const fresh = focus && isFresh(focus) ? focus : null;
  if (focus && !fresh) setFocus(null);
  return {
    path,
    search: window.location.search,
    selection: selection && selection.path === path && !selection.leftOut ? { kind: selection.kind, ids: selection.ids } : null,
    focus: fresh && !fresh.leftOut ? { kind: fresh.kind, id: fresh.id } : null,
    ...(recordLeftOut !== null && recordLeftOut === recordKey(path, window.location.search) ? { recordLeftOut: true } : {}),
  };
}
