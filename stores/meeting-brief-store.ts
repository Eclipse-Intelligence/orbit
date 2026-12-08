import { create } from "zustand";
import type { BriefMeeting, FollowUpEmail, MeetingBriefView } from "@/lib/meeting-brief";

const FAILED = { load: "Couldn't load the brief. Try again.", prepare: "Couldn't prepare it. Try again." };

type Entry = { view: MeetingBriefView | null; loading: boolean; preparing: boolean; error: string | null };

export type OpenBrief = { id: string; meeting: BriefMeeting | null; openers?: HTMLElement[] };

export type ChangeMark = "saving" | "saved" | "dismissed";

type ChangeMarks = Record<string, ChangeMark | undefined>;

type BriefState = {
  open: OpenBrief | null;
  entries: Record<string, Entry>;
  changes: ChangeMarks;
  show: (open: OpenBrief) => void;
  close: () => void;
  load: (id: string) => Promise<void>;
  prepare: (id: string) => Promise<void>;
  setFollowUp: (id: string, followUp: FollowUpEmail | null) => void;
  clearFollowUp: (followUpId: string) => void;
  markChange: (changeId: string, mark: ChangeMark | null) => void;
};

const EMPTY: Entry = { view: null, loading: false, preparing: false, error: null };

async function ask(url: string, init: RequestInit | undefined, failed: string) {
  try {
    const response = await fetch(url, init);
    const body = (await response.json()) as MeetingBriefView & { error?: string };
    return response.ok && body.meeting ? { view: body } : { error: body.error ?? failed };
  } catch {
    return { error: failed };
  }
}

export const useMeetingBriefs = create<BriefState>((set, get) => {
  const patch = (id: string, values: Partial<Entry>) => set(({ entries }) => ({ entries: { ...entries, [id]: { ...(entries[id] ?? EMPTY), ...values } } }));
  return {
    open: null,
    entries: {},
    changes: {},
    show: (open) => {
      set({ open });
      void get().load(open.id);
    },
    close: () => set({ open: null }),
    load: async (id) => {
      const entry = briefEntry(get().entries, id);
      if (entry.loading || entry.preparing) return;
      patch(id, { loading: true, error: null });
      const marks = get().changes;
      const result = await ask(`/api/calendar/brief?event=${encodeURIComponent(id)}`, undefined, FAILED.load);
      const now = briefEntry(get().entries, id);
      patch(id, now.preparing || now.view !== entry.view ? { loading: false } : { loading: false, ...result });
      for (const change of result.view?.after?.changes ?? []) if (get().changes[change.id] === marks[change.id] && marks[change.id] !== "saving") get().markChange(change.id, null);
    },
    prepare: async (id) => {
      if (briefEntry(get().entries, id).preparing) return;
      patch(id, { preparing: true, error: null });
      const result = await ask("/api/calendar/brief", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ eventId: id }) }, FAILED.prepare);
      patch(id, { preparing: false, ...result });
    },
    markChange: (changeId, mark) => set(({ changes }) => ({ changes: { ...changes, [changeId]: mark ?? undefined } })),
    setFollowUp: (id, followUp) => {
      const view = briefEntry(get().entries, id).view;
      if (view?.after) patch(id, { view: { ...view, after: { ...view.after, followUp } } });
    },
    clearFollowUp: (followUpId) => {
      for (const [id, entry] of Object.entries(get().entries)) {
        if (entry.view?.after?.followUp?.id === followUpId) get().setFollowUp(id, null);
      }
    },
  };
});

export function briefEntry(entries: Record<string, Entry>, id: string) {
  return entries[id] ?? EMPTY;
}
