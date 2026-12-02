"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { taskAgentStatesAction } from "@/app/(crm)/tasks/agent";
import { activeAgentKey, agentStatesChanged, type AgentWatched } from "@/lib/crm/task-agent-watch";

export const AGENT_REFRESH_MS = 5_000;

export function useTaskAgentRefresh(tasks: readonly AgentWatched[]) {
  const router = useRouter();
  const key = activeAgentKey(tasks);
  useEffect(() => {
    if (!key) return;
    const ids = key.split("|").map((entry) => entry.split(":")[0]);
    let stopped = false;
    let running = false;
    let refreshedFor: string | null = null;
    const check = () => {
      if (stopped || running || document.visibilityState !== "visible") return;
      running = true;
      void taskAgentStatesAction(ids)
        .then((result) => {
          if (stopped || !result.states || !agentStatesChanged(key, result.states)) return;
          const seen = ids.map((id) => `${id}:${result.states?.[id] ?? ""}`).join("|");
          if (seen === refreshedFor) return;
          refreshedFor = seen;
          router.refresh();
        })
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    };
    const timer = window.setInterval(check, AGENT_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, router]);
}
