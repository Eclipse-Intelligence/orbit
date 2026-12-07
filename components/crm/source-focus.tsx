"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { quoteRange } from "@/lib/ai-fields/quotes";

export type SourceFocus = { activityId: string; quote: string; fieldId: string };

type SourceFocusValue = { focus: SourceFocus | null; open: (focus: SourceFocus) => void; has: (activityId: string) => boolean };

const SourceFocusContext = createContext<SourceFocusValue>({ focus: null, open: () => undefined, has: () => false });

export function SourceFocusProvider({ initial, listed, children }: { initial: SourceFocus | null; listed: { id: string }[]; children: ReactNode }) {
  const [focus, setFocus] = useState<SourceFocus | null>(initial);
  const value = useMemo(
    () => ({ focus, open: (next: SourceFocus) => setFocus({ ...next }), has: (activityId: string) => listed.some((activity) => activity.id === activityId) }),
    [focus, listed],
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

export function QuotedText({ text, focus }: { text: string; focus: SourceFocus | null }) {
  const mark = useRef<HTMLElement>(null);
  const range = useMemo(() => (focus ? quoteRange(text, focus.quote) : null), [text, focus]);

  useEffect(() => {
    if (!focus || !mark.current) return;
    mark.current.scrollIntoView({ block: "center" });
    mark.current.focus({ preventScroll: true });
  }, [focus, range]);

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
