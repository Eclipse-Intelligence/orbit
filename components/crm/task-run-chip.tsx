import { AgentMark } from "@/components/assistant/agent-mark";
import type { TaskRunState } from "@/lib/assistant/task-run";
import type { TaskWithAgent } from "@/lib/crm/types";
import { agentStateLabel } from "@/lib/assistant/task-run-labels";
import { cn } from "@/lib/utils";

const TONE: Record<TaskRunState, string> = {
  queued: "text-subtle",
  working: "text-subtle",
  needs_you: "text-(--tag-amber-text)",
  failed: "text-(--tag-red-text)",
  offline: "text-subtle",
  stopped: "text-subtle",
  done: "text-subtle",
  looks_done: "text-(--tag-green-text)",
};

export function TaskRunText({ state, label, className }: { state: TaskRunState; label: string; className?: string }) {
  return <span className={cn("text-[12.5px] leading-none whitespace-nowrap", TONE[state], className)}>{label}</span>;
}

export function TaskRunBadgeMark({ agent, viewerId }: { agent: TaskWithAgent; viewerId: string }) {
  return (
    <span className="inline-flex items-center gap-1.5" title={agent.forName ? `Orbit Agent for ${agent.forName}` : "Orbit Agent"}>
      <AgentMark size="xs" />
      <TaskRunText state={agent.state} label={agentStateLabel(agent, viewerId)} className="text-[12px]" />
    </span>
  );
}
