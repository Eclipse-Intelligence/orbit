"use client";

import { useCallback, useEffect, useId, useRef, useState, useTransition, type Ref } from "react";
import CopyIconButton from "@/components/_ui/copy-icon-button";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { Textarea } from "@/components/_ui/textarea";
import { AgentCard } from "@/components/assistant/assistant-dock";
import Markdown from "@/components/assistant/markdown";
import { AgentMark } from "@/components/assistant/agent-mark";
import TypingDots from "@/components/chat/typing-dots";
import { useComposer } from "@/components/mail/compose-dock";
import {
  answerTaskRunCardAction,
  closeFromAgentOfferAction,
  dismissAgentOfferAction,
  dismissTaskRunAction,
  dismissTaskRunOutputAction,
  handTaskToAgentAction,
  postTaskRunOutputAction,
  postTaskRunSummaryAction,
  stopTaskRunAction,
  taskRunHistoryAction,
  taskRunAction,
} from "@/app/(crm)/tasks/agent";
import type { AgentAnswer } from "@/lib/assistant/agent";
import type { AssistantAction } from "@/lib/assistant/chat";
import type { TaskRunRecord, TaskRunView } from "@/lib/assistant/task-run";
import { RUN_OUTCOME_LABELS, RUN_VIA_LABELS, ORBIT_AGENT_FOR, SUMMARY_PART_MAX, SUMMARY_TEXT_MAX, SUMMARY_TOO_LONG, TASK_RUN_LABELS, agentLine, agentStateLabel, publicRunState, queuedNote, rowHandable, seesTaskRun, summaryParts, taskRunActive, taskRunLabel, workingFor } from "@/lib/assistant/task-run-labels";
import { TaskRunText } from "@/components/crm/task-run-chip";
import { formatTaskWhen } from "@/components/crm/task-fields";
import type { Task, TaskWithAgent } from "@/lib/crm/types";
import { cn } from "@/lib/utils";
import OrbitAgentIcon from "@/public/assets/images/assistant/orbit-agent.svg";
import StopIcon from "@/public/assets/images/assistant/stop.svg";
import ChevronDownIcon from "@/public/assets/images/_common/chevron-down.svg";

const POLL_MS = 4_000;
const HAND_FAILED = "Couldn't hand it to Orbit Agent. Try again.";
const STOP_FAILED = "Couldn't stop Orbit Agent. Try again.";

type Result = { run?: TaskRunView | null; error?: string };

export function useTaskRun(task: Task, viewerId: string) {
  const router = useRouter();
  const taskId = task.id;
  const enabled = seesTaskRun(task, viewerId);
  const [run, setRun] = useState<TaskRunView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  const perform = useCallback(
    async (work: () => Promise<Result>, fallback: string, refresh = false) => {
      setBusy(true);
      const ok = await act(work, fallback);
      setBusy(false);
      if (ok && refresh) router.refresh();
    },
    [act, router],
  );
  const hand = useCallback(() => void perform(() => handTaskToAgentAction(taskId), HAND_FAILED, true), [perform, taskId]);
  const stop = useCallback(() => void perform(() => stopTaskRunAction(taskId), STOP_FAILED, true), [perform, taskId]);
  const dismiss = useCallback(() => void perform(() => dismissTaskRunAction(taskId), "Couldn't dismiss it. Try again.", true), [perform, taskId]);
  return { run, loaded, error: actionError ?? loadError, setError, act, enabled, busy, perform, hand, stop, dismiss, reload: load };
}

export type TaskRunControl = ReturnType<typeof useTaskRun>;

export function agentOf(task: Task, control: TaskRunControl, viewer: { id: string; name: string }): TaskWithAgent | null {
  if (control.enabled && control.loaded) {
    const state = control.run ? publicRunState(control.run.state) : null;
    return state ? { state, since: control.run?.since ?? null, forUserId: viewer.id, forName: viewer.name } : null;
  }
  return task.withAgent && task.withAgent.state !== "done" ? task.withAgent : null;
}

export function handable(task: Task, done: boolean, control: TaskRunControl) {
  const { run, loaded, error, enabled } = control;
  return enabled && (loaded || Boolean(error)) && !done && !task.archivedAt && !(run && taskRunActive(run.state));
}

function useNow(ticking: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function stateLabel(agent: TaskWithAgent, control: TaskRunControl, viewerId: string, now: number) {
  const run = control.enabled && control.run?.state === agent.state ? control.run : null;
  const base = run ? taskRunLabel(run) : agentStateLabel(agent, viewerId);
  const model = agent.state === "working" ? run?.model : null;
  const time = agent.state === "working" ? workingFor(run?.since ?? agent.since, now) : null;
  return [base, model, time].filter(Boolean).join(" · ");
}

const TRAIL = "inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1.5 [@media(pointer:coarse)]:gap-x-4 [@media(pointer:coarse)]:gap-y-4 [@media(pointer:coarse)]:pl-2.5";

function RunLine({ text, tone = "subtle" }: { text: string; tone?: "subtle" | "danger" }) {
  return <span className={cn("caption-style basis-full [overflow-wrap:anywhere]", tone === "danger" ? "text-danger" : "text-subtle")}>{text}</span>;
}

export function AgentRunState({ agent, control, viewerId, className }: { agent: TaskWithAgent; control: TaskRunControl; viewerId: string; className?: string }) {
  const working = agent.state === "working";
  const now = useNow(working);
  const step = working && control.enabled ? control.run?.step : null;
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1.5 [@media(pointer:coarse)]:gap-x-3 [@media(pointer:coarse)]:gap-y-4", className)}>
      <span role="status" className="min-w-0">
        <TaskRunText state={agent.state} label={stateLabel(agent, control, viewerId, now)} />
      </span>
      {control.enabled && control.run && taskRunActive(control.run.state) && <StopButton busy={control.busy} onStop={control.stop} />}
      {step && <RunLine text={`${step}…`} />}
    </span>
  );
}

export function AgentAssignee({ agent, control, viewerId }: { agent: TaskWithAgent; control: TaskRunControl; viewerId: string }) {
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1.5 [@media(pointer:coarse)]:gap-x-4 [@media(pointer:coarse)]:gap-y-4">
      <span className="text-soft inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full bg-white/[0.06] pr-2.5 pl-1.5 text-[12.5px] leading-none">
        <AgentMark size="xs" decorative />
        <span className="truncate">{ORBIT_AGENT_FOR}</span>
      </span>
      <AgentRunState agent={agent} control={control} viewerId={viewerId} />
    </span>
  );
}

export function AgentNow({ agent, control, viewerId, announce, onShow }: { agent: TaskWithAgent | null; control: TaskRunControl; viewerId: string; announce: boolean; onShow: () => void }) {
  const run = control.enabled ? control.run : null;
  const line = agentLine(agent?.state ?? null, run);
  const working = line?.state === "working";
  const now = useNow(working);
  if (!line) return null;
  return (
    <div role="group" aria-label="Orbit Agent now" className="flex min-w-0 flex-col gap-1 px-1 pb-0.5">
      <div className="flex min-h-7 min-w-0 items-center gap-2 [@media(pointer:coarse)]:gap-3">
        <AgentMark size="xs" decorative />
        <span role={announce ? "status" : undefined} className="flex min-w-0 items-baseline gap-1.5">
          <span className="text-soft shrink-0 text-[12.5px] leading-none">{ORBIT_AGENT_FOR}</span>
          <TaskRunText state={line.state} label={agent ? stateLabel(agent, control, viewerId, now) : TASK_RUN_LABELS[line.state]} className="truncate leading-[1.3]" />
        </span>
        {working && <TypingDots />}
        {line.waits && (
          <Button variant="secondary" size="sm" onMouseDown={(event) => event.preventDefault()} onClick={onShow} className="hit">
            Show
          </Button>
        )}
        {run && taskRunActive(run.state) && <StopButton busy={control.busy} onStop={control.stop} />}
      </div>
      {line.note && <p className={cn("caption-style line-clamp-2 pl-6 [overflow-wrap:anywhere]", line.state === "failed" ? "text-danger" : "text-subtle")}>{line.note}</p>}
    </div>
  );
}

function StopButton({ busy, onStop }: { busy: boolean; onStop: () => void }) {
  return (
    <Button variant="ghost" size="none" disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={onStop} aria-label="Stop Orbit Agent" title="Stop Orbit Agent" className="hit size-7 shrink-0">
      <StopIcon aria-hidden className="size-3.5" />
    </Button>
  );
}

export function RowAgent({ task, viewerId, completed, className }: { task: Task; viewerId: string; completed: boolean; className?: string }) {
  const router = useRouter();
  const composer = useComposer();
  const [acting, setActing] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const agent = !completed && seesTaskRun(task, viewerId) && task.withAgent && taskRunActive(task.withAgent.state) ? task.withAgent : null;
  const working = agent?.state === "working";
  const now = useNow(working);
  const busy = acting || refreshing;

  async function act(work: () => Promise<Result>, fallback: string) {
    if (busy) return;
    setActing(true);
    const result = await work().catch((): Result => ({ error: fallback }));
    setActing(false);
    if (result.error) composer.showToast({ message: result.error, tone: "alert" });
    else startRefresh(() => router.refresh());
  }

  if (agent) {
    const time = working ? workingFor(agent.since, now) : null;
    return (
      <span className={cn("inline-flex h-[30px] min-w-0 items-center gap-1.5 px-1.5 [@media(pointer:coarse)]:gap-3", className)}>
        <AgentMark size="xs" decorative />
        <span className="text-[12.5px] leading-none whitespace-nowrap">{ORBIT_AGENT_FOR}</span>
        <span role="status" className="min-w-0">
          <TaskRunText state={agent.state} label={[agentStateLabel(agent, viewerId), time].filter(Boolean).join(" · ")} />
        </span>
        <StopButton busy={busy} onStop={() => void act(() => stopTaskRunAction(task.id), STOP_FAILED)} />
      </span>
    );
  }
  if (!rowHandable(task, viewerId, completed)) return null;
  return (
    <span className={cn("inline-flex", className)}>
      <Button variant="ghost" size="md" disabled={busy} onClick={() => void act(() => handTaskToAgentAction(task.id), HAND_FAILED)} className="hit">
        <OrbitAgentIcon aria-hidden className="size-3.5" />
        Hand to Orbit Agent
      </Button>
    </span>
  );
}

export function AgentAssigneeTrail({ done, agent, control, viewerId, stateShown = false }: { done: boolean; agent: TaskWithAgent | null; control: TaskRunControl; viewerId: string; stateShown?: boolean }) {
  const ended = !done && control.enabled && agent && (agent.state === "failed" || agent.state === "offline" || agent.state === "stopped");
  const reason = ended && control.run && control.run.state === agent.state ? control.run.reason : null;
  if (!agent) return null;
  return (
    <span className={TRAIL}>
      {!stateShown && (
        <span role="status" className="inline-flex items-center gap-1.5">
          {agent.state === "failed" ? (
            <TaskRunText state="failed" label="Orbit Agent couldn't finish" />
          ) : (
            <>
              <AgentMark size="xs" />
              <TaskRunText state={agent.state} label={stateLabel(agent, control, viewerId, 0)} />
            </>
          )}
        </span>
      )}
      {ended && (
        <Button variant="ghost" size="sm" disabled={control.busy} onClick={control.dismiss} className="hit">
          Dismiss
        </Button>
      )}
      {reason && <RunLine text={reason} tone={agent?.state === "failed" ? "danger" : "subtle"} />}
    </span>
  );
}

function RunSummary({ taskId, output, busy, perform }: { taskId: string; output: { id: string; text: string }; busy: boolean; perform: TaskRunControl["perform"] }) {
  const [draft, setDraft] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const fieldId = useId();
  const text = draft ?? output.text;
  const tooLong = text.trim().length > SUMMARY_TEXT_MAX;
  const parts = text.trim() && !tooLong ? summaryParts(text).length : 0;
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-white/[0.04] p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="eyebrow-style text-subtle">Only you can see this</h3>
        {draft === null && <CopyIconButton text={() => body.current?.innerText.trim() || output.text} label="Copy summary" className="-my-1.5 -mr-1.5" />}
      </div>
      {draft === null ? (
        <div ref={body} className="max-h-80 overflow-y-auto text-[13.5px]">
          <Markdown text={output.text} />
        </div>
      ) : (
        <>
          <label htmlFor={fieldId} className="sr-only">
            Summary
          </label>
          <Textarea id={fieldId} value={draft} disabled={busy} autoFocus onChange={(event) => setDraft(event.target.value)} className="max-h-80 min-h-32 text-[13.5px]" />
        </>
      )}
      {tooLong && (
        <p role="alert" className="caption-style text-danger">
          {SUMMARY_TOO_LONG}
        </p>
      )}
      {parts > 1 && <p className="caption-style text-subtle">Over {SUMMARY_PART_MAX.toLocaleString("en-GB")} characters, so it posts as {parts} comments.</p>}
      <div className="flex flex-wrap gap-1.5 [@media(pointer:coarse)]:gap-3">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || parts === 0}
          onClick={() => void perform(() => postTaskRunOutputAction(taskId, output.id, draft), "Couldn't post it. Try again.", true)}
          className="hit"
        >
          Post to discussion
        </Button>
        {draft === null ? (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setDraft(output.text)} className="hit">
            Edit
          </Button>
        ) : (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setDraft(null)} className="hit">
            Cancel
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform(() => dismissTaskRunOutputAction(taskId, output.id), "Couldn't dismiss it. Try again.")} className="hit">
          Dismiss
        </Button>
      </div>
    </div>
  );
}

export default function TaskAgent({ task, done, control, sectionRef }: { task: Task; done: boolean; control: TaskRunControl; sectionRef?: Ref<HTMLElement> }) {
  const router = useRouter();
  const { run, loaded, error, setError, act, enabled: owner, busy, perform } = control;
  if (!owner || (!loaded && !error)) return null;

  const answer = async (action: AssistantAction, value: AgentAnswer) => {
    setError(null);
    await act(() => answerTaskRunCardAction(task.id, action.id, value), "Couldn't send that. Try again.");
    router.refresh();
  };

  const queued = run ? queuedNote(run) : null;
  const offer = run?.state === "looks_done" && run.offerId && !done;
  if (!queued && !run?.cards.length && !offer && !run?.output && !error) return null;

  return (
    <section ref={sectionRef} tabIndex={sectionRef ? -1 : undefined} aria-label="Orbit Agent" className="flex scroll-mt-5 flex-col gap-3 outline-none">
      {queued && <p className="caption-style text-subtle">{queued}</p>}
      {run?.cards.map((card) => (
        <AgentCard key={card.id} action={card} onAnswer={answer} reasons />
      ))}
      {offer && (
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
      {run?.output && <RunSummary key={run.output.id} taskId={task.id} output={run.output} busy={busy} perform={perform} />}
      {error && (
        <p role="alert" className="caption-style text-danger">
          {error}
        </p>
      )}
    </section>
  );
}

export function RowTaskAgent({ task, viewerId }: { task: Task; viewerId: string }) {
  const control = useTaskRun(task, viewerId);
  return <TaskAgent task={task} done={false} control={control} />;
}

const HISTORY_FAILED = "Couldn't load Orbit Agent's runs. Try again.";

const RUN_WHEN: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };

function runLine(run: TaskRunRecord) {
  return [
    `${formatTaskWhen(RUN_WHEN, run.startedAt)}${run.endedAt ? ` to ${formatTaskWhen(RUN_WHEN, run.endedAt)}` : ""}`,
    run.outcome ? RUN_OUTCOME_LABELS[run.outcome] : null,
    run.model,
    run.via ? RUN_VIA_LABELS[run.via] : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function TaskAgentRuns({ task, control }: { task: Task; control: TaskRunControl }) {
  const router = useRouter();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<TaskRunRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [posting, setPosting] = useState<string | null>(null);
  const taskId = task.id;
  const owner = control.enabled;
  const state = control.run?.state ?? null;
  const outputId = control.run?.output?.id ?? null;
  useEffect(() => {
    if (!owner) return;
    let cancelled = false;
    void taskRunHistoryAction(taskId)
      .catch((): { runs?: TaskRunRecord[]; error?: string } => ({ error: HISTORY_FAILED }))
      .then((result) => {
        if (cancelled) return;
        if (result.runs) {
          setRuns(result.runs);
          setLoadError(null);
        } else setLoadError(result.error ?? HISTORY_FAILED);
      });
    return () => {
      cancelled = true;
    };
  }, [owner, taskId, state, outputId]);
  if (!owner) return null;
  if (!runs?.length) {
    return loadError ? (
      <p role="alert" className="caption-style text-danger">
        {loadError}
      </p>
    ) : null;
  }

  async function post(run: TaskRunRecord) {
    if (posting) return;
    setPosting(run.jobId);
    setError(null);
    const result: { runs?: TaskRunRecord[]; error?: string } = await postTaskRunSummaryAction(taskId, run.jobId).catch(() => ({ error: "Couldn't post it. Try again." }));
    setPosting(null);
    if (result.error) {
      setError(result.error);
      return;
    }
    if (result.runs) setRuns(result.runs);
    control.reload();
    router.refresh();
  }

  return (
    <section aria-label="Orbit Agent runs" className="flex flex-col gap-2">
      <Button variant="ghost" size="none" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((value) => !value)} className="hit eyebrow-style text-foreground -mx-1 self-start px-1 py-0.5">
        <ChevronDownIcon aria-hidden className={cn("text-subtle ease-power3-out size-3 transition-transform duration-150", !open && "-rotate-90")} />
        Orbit Agent runs
        <span className="text-subtle tabular-nums">{runs.length}</span>
      </Button>
      {open && (
        <ol id={listId} className="flex flex-col gap-3">
          {runs.map((run) => (
            <li key={run.jobId} className="flex flex-col gap-2 rounded-xl bg-white/[0.04] p-3">
              <p className="caption-style text-subtle [overflow-wrap:anywhere]">{runLine(run)}</p>
              {run.error && <p className="caption-style text-danger [overflow-wrap:anywhere]">{run.error}</p>}
              {run.summary ? (
                <div className="max-h-60 overflow-y-auto text-[13.5px]">
                  <Markdown text={run.summary.text} />
                </div>
              ) : (
                <p className="caption-style text-subtle">No summary.</p>
              )}
              {run.summary && !run.posted && (
                <div className="flex">
                  <Button variant="secondary" size="sm" disabled={posting !== null} onClick={() => void post(run)} className="hit">
                    {posting === run.jobId ? "Posting…" : "Post to discussion"}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {(error ?? loadError) && (
        <p role="alert" className="caption-style text-danger">
          {error ?? loadError}
        </p>
      )}
    </section>
  );
}
