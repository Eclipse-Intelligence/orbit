"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { activeChatsAction } from "@/app/(crm)/assistant";
import WorkspaceTile from "@/components/workspaces/workspace-tile";
import type { ActiveChat, ActiveState } from "@/lib/assistant/active";
import { cn } from "@/lib/utils";
import CheckIcon from "@/public/assets/images/assistant/check.svg";

const QUICK_MS = 4_000;
const SLOW_MS = 30_000;

export const STATE_LABELS: Record<ActiveState, string> = { working: "Working", needs: "Needs you", done: "Done" };

function onVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}

export function usePageVisible() {
  return useSyncExternalStore(
    onVisibility,
    () => !document.hidden,
    () => true,
  );
}

export function useActiveChats(hot: boolean) {
  const [chats, setChats] = useState<ActiveChat[]>([]);
  const ticket = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++ticket.current;
    const next = await activeChatsAction().catch(() => null);
    if (next && mine === ticket.current) setChats(next);
  }, []);

  const quick = hot || chats.some((chat) => chat.state !== "done");

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let timer = 0;
    const every = quick ? QUICK_MS : SLOW_MS;
    const tick = () => {
      if (!document.hidden) void refresh();
      timer = window.setTimeout(tick, every);
    };
    timer = window.setTimeout(tick, quick ? 0 : every);
    const wake = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, [quick, refresh]);

  return { chats, setChats, refresh };
}

export function ActiveMark({ state }: { state: ActiveState }) {
  if (state === "working") {
    return <span aria-hidden className="border-t-soft size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-white/20 motion-reduce:animate-none" />;
  }
  if (state === "needs") return <span aria-hidden className="bg-primary mx-[3px] size-1.5 shrink-0 rounded-full" />;
  return <CheckIcon aria-hidden className="text-success size-3 shrink-0" />;
}

export function activeSummary(chats: ActiveChat[]) {
  const working = chats.filter((chat) => chat.state === "working").length;
  const done = chats.filter((chat) => chat.state === "done").length;
  const needs = chats.some((chat) => chat.state === "needs");
  if (working > 0) return { state: "working" as const, text: `${working} working`, needs };
  if (done > 0) return { state: "done" as const, text: `${done} done`, needs };
  return { state: null, text: null, needs };
}

export function ActiveCount({ chats }: { chats: ActiveChat[] }) {
  const summary = activeSummary(chats);
  if (!summary.state) return null;
  return (
    <span className="text-soft flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-white/[0.05] pr-2.5 pl-[7px] text-[12px] whitespace-nowrap">
      <ActiveMark state={summary.state} />
      {summary.text}
    </span>
  );
}

export function ActiveStrip({ chats, current, onPick }: { chats: ActiveChat[]; current: string | null; onPick: (chat: ActiveChat) => void }) {
  const strip = useRef<HTMLElement>(null);

  useEffect(() => {
    const node = strip.current?.querySelector<HTMLElement>('[aria-current="true"]');
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);

  if (chats.length === 0) return null;
  return (
    <nav ref={strip} aria-label="Active chats" className="flex shrink-0 gap-1.5 overflow-x-auto px-3 pb-2 [scrollbar-width:none] md:px-4 pointer-coarse:-mt-2 pointer-coarse:pb-0">
      {chats.map((chat) => {
        const on = chat.id === current;
        return (
          <button
            key={chat.id}
            type="button"
            aria-current={on ? "true" : undefined}
            title={chat.workspaceName ? `${chat.title} in ${chat.workspaceName}` : chat.title}
            onClick={() => onPick(chat)}
            className="group shrink-0 cursor-pointer outline-none pointer-coarse:py-2"
          >
            <span
              className={cn(
                "group-focus-visible:ring-ring/60 ease-power3-out flex h-7 max-w-[15rem] items-center gap-[7px] rounded-full pr-[11px] pl-[9px] text-[12.5px] whitespace-nowrap transition-colors duration-150 group-focus-visible:ring-2",
                on ? "text-foreground bg-white/10" : "text-soft group-hover:text-foreground bg-white/[0.05] group-hover:bg-white/[0.08]",
              )}
            >
              {chat.workspaceName && <WorkspaceTile id={chat.workspaceId} name={chat.workspaceName} className="size-4 rounded-full text-[9px]" />}
              <ActiveMark state={chat.state} />
              <span className="truncate">{chat.title}</span>
              <span className="sr-only">, {STATE_LABELS[chat.state]}</span>
            </span>
          </button>
        );
      })}
    </nav>
  );
}
