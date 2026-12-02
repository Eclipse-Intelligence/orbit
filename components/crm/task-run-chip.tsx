import { AgentMark } from "@/components/assistant/agent-mark";
import type { TaskRunBadge, TaskRunState } from "@/lib/assistant/task-run";
import type { TaskWithAgent } from "@/lib/crm/types";
import { agentStateLabel, taskRunLabel } from "@/lib/assistant/task-run-labels";
import { cn } from "@/lib/utils";

const TONE: Record<TaskRunState, string> = {
  queued: "bg-white/[0.06] text-soft",
  working: "bg-surface-selected text-(--tag-purple-text)",
  needs_you: "bg-(--tag-amber-bg) text-(--tag-amber-text)",
  failed: "bg-(--tag-red-bg) text-(--tag-red-text)",
  offline: "bg-white/[0.06] text-soft",
  stopped: "bg-white/[0.06] text-soft",
  done: "bg-white/[0.06] text-soft",
  looks_done: "bg-(--tag-green-bg) text-(--tag-green-text)",
};

export function TaskRunChip({ badge, label, className }: { badge: TaskRunBadge; label?: string; className?: string }) {
  return (
    <span className={cn("inline-flex h-5 items-center gap-1.5 rounded-md px-1.5 text-[11.5px] leading-none whitespace-nowrap", TONE[badge.state], className)}>
      {badge.state === "working" && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--tag-purple-text) motion-safe:animate-pulse" />}
      {label ?? taskRunLabel(badge)}
    </span>
  );
}

export function TaskRunBadgeMark({ agent, viewerId }: { agent: TaskWithAgent; viewerId: string }) {
  return (
    <span className="inline-flex items-center gap-1.5" title={agent.forName ? `Orbit Agent for ${agent.forName}` : "Orbit Agent"}>
      <TaskRunChip badge={{ state: agent.state, approvals: 0 }} label={agentStateLabel(agent, viewerId)} />
      <AgentMark size="xs" />
    </span>
  );
}
