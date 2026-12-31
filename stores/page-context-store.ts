import { useEffect } from "react";
import { create } from "zustand";
import type { AttachedPart } from "@/lib/assistant/attached";
import type { PageFocusKind, PageInput, PageSelectionKind } from "@/lib/assistant/page-context";

type Selection = { kind: PageSelectionKind; ids: string[]; path: string; leftOut?: boolean };
type Focus = { kind: PageFocusKind; id: string; path: string; closedAt: number | null; leftOut?: boolean };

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
  return focus.closedAt === null || Date.now() - focus.closedAt <= FOCUS_GRACE_MS;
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

export function askAbout(kind: PageFocusKind, id: string) {
  usePageContextStore.getState().setFocus({ kind, id, path: window.location.pathname, closedAt: null });
}

export function forgetAsked() {
  usePageContextStore.getState().setFocus(null);
}

export function assistantOpened() {
  const { focus, setFocus } = usePageContextStore.getState();
  if (focus) setFocus(isFresh(focus) ? { ...focus, closedAt: null } : null);
}

export function assistantClosed() {
  const { focus, setFocus } = usePageContextStore.getState();
  if (focus && focus.closedAt === null) setFocus({ ...focus, closedAt: Date.now() });
}

export function leaveOut(part: AttachedPart) {
  const { selection, focus, select, setFocus, leaveOutRecord } = usePageContextStore.getState();
  if (part === "page") leaveOutRecord(recordKey(window.location.pathname, window.location.search));
  if (part === "focus" && focus) setFocus({ ...focus, leftOut: true });
  if (part === "selection" && selection) select({ ...selection, leftOut: true });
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
