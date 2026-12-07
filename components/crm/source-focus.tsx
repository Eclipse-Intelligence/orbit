"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { quoteRange } from "@/lib/ai-fields/quotes";

export type SourceFocus = { activityId: string; quote: string; fieldId: string; at?: number };

type SourceFocusValue = { focus: SourceFocus | null; open: (focus: SourceFocus) => void; has: (activityId: string) => boolean; markShown: (focus: SourceFocus) => void; wasShown: (focus: SourceFocus) => boolean };

const SourceFocusContext = createContext<SourceFocusValue>({ focus: null, open: () => undefined, has: () => false, markShown: () => undefined, wasShown: () => false });

export function SourceFocusProvider({ initial, listed, children }: { initial: SourceFocus | null; listed: { id: string }[]; children: ReactNode }) {
  const [focus, setFocus] = useState<SourceFocus | null>(initial);
  const shown = useRef<SourceFocus | null>(null);
  const markShown = useCallback((next: SourceFocus) => {
    shown.current = next;
  }, []);
  const wasShown = useCallback((next: SourceFocus) => shown.current === next, []);
  const value = useMemo(
    () => ({ focus, markShown, wasShown, open: (next: SourceFocus) => setFocus({ ...next }), has: (activityId: string) => listed.some((activity) => activity.id === activityId) }),
    [focus, listed, markShown, wasShown],
  );
  return <SourceFocusContext value={value}>{children}</SourceFocusContext>;
}

export function useSourceFocus() {
  return useContext(SourceFocusContext);
}

export function useOnSourceFocus(run: (focus: SourceFocus) => void) {
  const { focus } = useSourceFocus();
  const [seen, setSeen] = useState<SourceFocus | null>(null);
  if (focus === seen) return;
  setSeen(focus);
  if (focus) run(focus);
}

function focusRange(text: string, { quote, at = 0 }: SourceFocus) {
  const range = quoteRange(text.slice(at), quote);
  return range ? { start: at + range.start, end: at + range.end } : quoteRange(text, quote);
}

export function QuotedText({ text, focus }: { text: string; focus: SourceFocus | null }) {
  const { markShown, wasShown } = useSourceFocus();
  const mark = useRef<HTMLElement>(null);
  const range = useMemo(() => (focus ? focusRange(text, focus) : null), [text, focus]);

  useEffect(() => {
    if (!focus || !mark.current || wasShown(focus)) return;
    markShown(focus);
    mark.current.scrollIntoView({ block: "center" });
    mark.current.focus({ preventScroll: true });
  }, [focus, range, markShown, wasShown]);

  if (!range) return text;
  return (
    <>
      {text.slice(0, range.start)}
      <mark ref={mark} tabIndex={-1} className="text-foreground rounded-sm bg-white/15 outline-none">
        {text.slice(range.start, range.end)}
      </mark>
      {text.slice(range.end)}
    </>
  );
}
