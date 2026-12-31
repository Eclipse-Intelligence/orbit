"use client";

import { useEffect, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { attachedAction } from "@/app/(crm)/assistant";
import type { AttachedItem } from "@/lib/assistant/attached";
import { pageSnapshot, recordKey, usePageContextStore } from "@/stores/page-context-store";

const SETTLE_MS = 80;

type Found = { record: string | null; focus: string | null; selection: string | null; items: AttachedItem[] };

export function useAttached(open: boolean): AttachedItem[] {
  const pathname = usePathname();
  const place = recordKey(pathname, useSearchParams().toString());
  const focused = usePageContextStore((state) => state.focus);
  const selected = usePageContextStore((state) => state.selection);
  const recordLeftOut = usePageContextStore((state) => state.recordLeftOut);
  const [found, setFound] = useState<Found>({ record: null, focus: null, selection: null, items: [] });
  const record = recordLeftOut === place ? null : place;
  const focus = focused && focused.path === pathname && !focused.leftOut ? `${focused.kind}:${focused.id}` : null;
  const selection = selected && selected.path === pathname && !selected.leftOut ? `${selected.kind}:${selected.ids.join(",")}` : null;

  useEffect(() => {
    const { recordLeftOut: left, leaveOutRecord } = usePageContextStore.getState();
    if (left !== null && left !== place) leaveOutRecord(null);
  }, [place]);

  useEffect(() => {
    if (!open || (record === null && focus === null && selection === null)) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void attachedAction(pageSnapshot()).then(
        (items) => {
          if (live) setFound({ record, focus, selection, items });
        },
        () => undefined,
      );
    }, SETTLE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, record, focus, selection]);

  return found.items.filter((item) => {
    if (item.part === "page") return record !== null && found.record === record;
    if (item.part === "focus") return focus !== null && found.focus === focus;
    return selection !== null && found.selection === selection;
  });
}
