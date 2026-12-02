"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { AgentCard } from "@/components/assistant/assistant-dock";
import Markdown from "@/components/assistant/markdown";
import { AgentMark } from "@/components/assistant/agent-mark";
import {
  answerTaskRunCardAction,
  closeFromAgentOfferAction,
  dismissAgentOfferAction,
  dismissTaskRunAction,
  dismissTaskRunOutputAction,
  handTaskToAgentAction,
  postTaskRunOutputAction,
  stopTaskRunAction,
  taskRunAction,
} from "@/app/(crm)/tasks/agent";
import type { AgentAnswer } from "@/lib/assistant/agent";
import type { AssistantAction } from "@/lib/assistant/chat";
import type { TaskRunView } from "@/lib/assistant/task-run";
import { MAC_NOT_RUNNING, ORBIT_AGENT_FOR, UPDATE_FOR_TASKS, agentStateLabel, publicRunState, seesTaskRun, taskRunActive, workingFor } from "@/lib/assistant/task-run-labels";
import { TaskRunChip } from "@/components/crm/task-run-chip";
import type { Task, TaskWithAgent } from "@/lib/crm/types";

const POLL_MS = 4_000;

type Result = { run?: TaskRunView | null; error?: string };

export function useTaskRun(task: Task, viewerId: string) {
  const taskId = task.id;
  const enabled = seesTaskRun(task, viewerId);
  const [run, setRun] = useState<TaskRunView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setError] = useState<string | null>(null);
  const ticket = useRef(0);
  const apply = useCallback((result: Result, acted: boolean) => {
    if (result.error) {
      if (acted) setError(result.error);
      else setLoadError(result.error);
      return false;
    }
    if (acted) setError(null);
    setLoadError(null);
    setRun(result.run ?? null);
    setLoaded(true);
    return true;
  }, []);
  const loading = useRef(0);
  const load = useCallback(() => {
    const mine = ++ticket.current;
    loading.current = mine;
    void taskRunAction(taskId)
      .catch((): Result => ({ error: "Couldn't load Orbit Agent. Try again." }))
      .then((result) => {
        if (mine === ticket.current) apply(result, false);
      })
      .finally(() => {
        if (loading.current === mine) loading.current = 0;
      });
  }, [taskId, apply]);
  useEffect(() => {
    if (enabled) load();
  }, [enabled, load]);
  const active = Boolean(run && taskRunActive(run.state));
  useEffect(() => {
    if (!enabled || !active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && loading.current === 0) load();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, active, load]);
  const act = useCallback(
    async (work: () => Promise<Result>, fallback: string) => {
      ticket.current += 1;
      const result = await work().catch((): Result => ({ error: fallback }));
      return apply(result, true);
    },
    [apply],
  );
  return { run, loaded, error: actionError ?? loadError, setError, act, enabled };
}

export type TaskRunControl = ReturnType<typeof useTaskRun>;

export function agentOf(task: Task, control: TaskRunControl, viewer: { id: string; name: string }): TaskWithAgent | null {
  if (control.enabled && control.loaded) {
    const state = control.run ? publicRunState(control.run.state) : null;
    return state ? { state, since: control.run?.since ?? null, forUserId: viewer.id, forName: viewer.name } : null;
  }
  return task.withAgent ?? null;
}

export function WithOrbitAgent({ agent, viewerId }: { agent: TaskWithAgent; viewerId: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <AgentMark size="sm" decorative />
      <span className="text-[13.5px]">{ORBIT_AGENT_FOR}</span>
      <TaskRunChip badge={{ state: agent.state, approvals: 0 }} label={agentStateLabel(agent, viewerId)} />
    </span>
  );
}

function StateLine({ run, now }: { run: TaskRunView; now: number }) {
  const label = run.state === "working" ? `Orbit Agent working${workingFor(run.since, now) ? ` · ${workingFor(run.since, now)}` : ""}` : undefined;
  return (
    <span role="status">
      <TaskRunChip badge={run} label={label} className="h-6 px-2 text-[12px]" />
    </span>
  );
}

export default function TaskAgent({ task, done, control }: { task: Task; done: boolean; control: TaskRunControl }) {
  const router = useRouter();
  const { run, loaded, error, setError, act, enabled: owner } = control;
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const working = run?.state === "working";
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [working]);
  if (!owner || (!loaded && !error)) return null;

  async function perform(work: () => Promise<Result>, fallback: string, refresh = false) {
    setBusy(true);
    const ok = await act(work, fallback);
    setBusy(false);
    setNow(Date.now());
    if (ok && refresh) router.refresh();
  }

  const hand = () => void perform(() => handTaskToAgentAction(task.id), "Couldn't hand it to Orbit Agent. Try again.", true);
  const stop = () => void perform(() => stopTaskRunAction(task.id), "Couldn't stop Orbit Agent. Try again.", true);
  const answer = async (action: AssistantAction, value: AgentAnswer) => {
    setError(null);
    await act(() => answerTaskRunCardAction(task.id, action.id, value), "Couldn't send that. Try again.");
    router.refresh();
  };

  const active = run ? taskRunActive(run.state) : false;
  const retry = run && (run.state === "failed" || run.state === "offline");
  const ended = run && (run.state === "failed" || run.state === "offline" || run.state === "stopped");
  const canHand = !done && !task.archivedAt && !active;

  return (
    <section aria-label="Orbit Agent" className="flex flex-col gap-3">
      {(run || canHand) && (
        <div className="flex flex-wrap items-center gap-2 [@media(pointer:coarse)]:gap-3">
          {run && run.state !== "done" && run.state !== "looks_done" && <StateLine run={run} now={now} />}
          {active && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={stop} className="hit">
              Stop
            </Button>
          )}
          {canHand && retry && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={hand} className="hit">
              Try again
            </Button>
          )}
          {ended && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform(() => dismissTaskRunAction(task.id), "Couldn't dismiss it. Try again.", true)} className="hit">
              Dismiss
            </Button>
          )}
          {canHand && !retry && (
            <Button variant="secondary" size="sm" disabled={busy} onClick={hand} className="hit">
              <AgentMark size="xs" decorative />
              Hand to Orbit Agent
            </Button>
          )}
        </div>
      )}
      {run?.state === "queued" && run.agentOutdated && <p className="caption-style text-subtle">{UPDATE_FOR_TASKS}</p>}
      {run?.state === "queued" && !run.agentOutdated && !run.macRunning && <p className="caption-style text-subtle">{MAC_NOT_RUNNING}</p>}
      {run?.cards.map((card) => (
        <AgentCard key={card.id} action={card} onAnswer={answer} />
      ))}
      {run?.state === "looks_done" && run.offerId && !done && (
        <div role="group" aria-label="Looks done" className="bg-success/[0.08] flex flex-col gap-2 rounded-xl p-3">
          <p className="flex items-center gap-1.5 text-[13px] font-medium text-(--tag-green-text)">
            <span aria-hidden className="bg-success size-1.5 rounded-full" />
            Looks done <span className="text-soft font-normal">· Orbit Agent finished this task.</span>
          </p>
          <div className="flex flex-wrap gap-1.5 [@media(pointer:coarse)]:gap-3">
            <Button variant="primary" size="md" disabled={busy} onClick={() => void perform(() => closeFromAgentOfferAction(task.id), "Couldn't close the task. Try again.", true)} className="hit">
              Close
            </Button>
            <Button variant="ghost" size="md" disabled={busy} onClick={() => void perform(() => dismissAgentOfferAction(task.id), "Couldn't save. Try again.", true)} className="hit">
              Not yet
            </Button>
          </div>
        </div>
      )}
      {run?.output && (
        <div className="flex flex-col gap-2 rounded-xl bg-white/[0.04] p-3">
          <h3 className="eyebrow-style text-subtle">Only you can see this</h3>
          <div className="max-h-80 overflow-y-auto text-[13.5px]">
            <Markdown text={run.output.text} />
          </div>
          <div className="flex flex-wrap gap-1.5 [@media(pointer:coarse)]:gap-3">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void perform(() => postTaskRunOutputAction(task.id, run.output!.id), "Couldn't post it. Try again.", true)} className="hit">
              Post to discussion
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform(() => dismissTaskRunOutputAction(task.id, run.output!.id), "Couldn't dismiss it. Try again.")} className="hit">
              Dismiss
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="caption-style text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
