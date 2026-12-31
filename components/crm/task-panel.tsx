"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { AGENT_CANCEL_HINT, AGENT_CARRY_ON_HINT, panelHandsOver, taskRunActive } from "@/lib/assistant/task-run-labels";
import { addressesAgent } from "@/lib/assistant/agent-mention";
import { onToast, Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { DiscussionComposer, DiscussionMessages, DiscussionNotice, DiscussionProvider, DiscussionThread, holdEscape } from "@/components/chat/discussion";
import { useDiscussion } from "@/components/chat/use-discussion";
import { useKeyboardFit } from "@/components/chat/use-keyboard-fit";
import type { AssignableMember } from "@/components/crm/assignee-picker";
import { activateRow } from "@/components/shortcuts/keyboard-list";
import { useShortcut } from "@/components/shortcuts/shortcuts-provider";
import { TaskAct } from "@/components/crm/task-actions";
import TaskAskButton from "@/components/crm/task-ask";
import TaskAgent, { AgentAssignee, AgentAssigneeTrail, AgentNow, AgentRunState, TaskAgentRuns, agentOf, handable, useTaskRun } from "@/components/crm/task-agent";
import { TaskPrepare } from "@/components/crm/task-prepare";
import TaskSpamMenu from "@/components/crm/task-spam";
import { dayStartIso } from "@/lib/crm/task-time";
import { canMarkSpam } from "@/lib/crm/suggested-task";
import { TaskWorkspace } from "@/components/crm/task-workspace";
import TaskOutcomeForm, { type OutcomeHandlers } from "@/components/crm/task-outcome";
import { ClosedAfter, LooksDoneCard, type LooksDoneHandlers } from "@/components/crm/task-looks-done";
import type { TaskClosedAfter, TaskDoneOffer } from "@/lib/crm/task-done";
import TaskFields, { canChangeTaskAs, changersLine, firstName, formatTaskWhen, TaskSection, TaskTitleField, useTaskDetails } from "@/components/crm/task-fields";
import type { Viewer } from "@/components/crm/viewer";
import { isRepeating, RepeatEarlier, runsSeries, SkipButton } from "@/components/crm/task-repeat";
import TaskDocs, { othersSeeTask } from "@/components/crm/task-docs";
import { untagTaskAction } from "@/app/(crm)/discussions";
import { moveTaskToColumnAction, parkTaskAction, type MoveResult } from "@/app/(crm)/tasks/board";
import FilterChip from "@/components/_ui/filter-chip";
import { TaskActivity, TaskChecklist, useTaskExtras } from "@/components/crm/task-checklist";
import { moveError, moveFailed } from "@/components/crm/task-board";
import { BringBackChips, BringBackMenu, type Park } from "@/components/crm/task-bring-back";
import type { Task } from "@/lib/crm/types";
import { cn } from "@/lib/utils";
import { usePageFocus } from "@/stores/page-context-store";
import CheckIcon from "@/public/assets/images/assistant/check.svg";
import UsersIcon from "@/public/assets/images/companies/sidebar/users.svg";

type PanelProps = {
  task: Task;
  viewer: Viewer;
  members: AssignableMember[];
  tagged: string[];
  completed?: boolean;
  onComplete: (task: Task) => void;
  onReopen?: (task: Task) => void;
  onSpam?: (task: Task) => void;
  onClose: () => void;
  outcome?: { focus: boolean; saving: boolean; outcomeId: string } | null;
  outcomeHandlers?: OutcomeHandlers;
  looksDone?: TaskDoneOffer | null;
  closedAfter?: TaskClosedAfter | null;
  looksDoneHandlers?: LooksDoneHandlers;
  recordNotes?: boolean;
  returnTo?: HTMLElement | null;
};

export function TaskDoneCircle({ done, disabled, title, onClick, className }: { done: boolean; disabled: boolean; title: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      disabled={done || disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      aria-label={done ? "Done" : `Mark “${title}” done`}
      title={done ? "Done" : "Mark done"}
      className={cn(
        "group/done relative flex size-5 shrink-0 items-center justify-center rounded-full transition-colors duration-150 enabled:cursor-pointer disabled:cursor-default",
        "before:absolute before:-inset-3 before:content-[''] [@media(pointer:fine)]:before:-inset-1",
        done ? "bg-success text-white" : "border-line-strong text-subtle enabled:hover:bg-success border enabled:hover:border-transparent enabled:hover:text-white",
        className,
      )}
    >
      <CheckIcon aria-hidden className={cn("size-3", !done && "hidden group-enabled/done:group-hover/done:block")} />
    </button>
  );
}

const PANEL_IGNORED = new Set(["o", "j", "k", "1", "2", "3", "4", "5", "6", "7"]);
const FIELD = "input, textarea, select, [contenteditable='true'], [role='combobox'], [role='listbox'], [role='menu']";

function shown(element: HTMLElement) {
  return element.isConnected && element.getClientRects().length > 0;
}

function focusRow(row: HTMLElement) {
  if (row.hasAttribute("data-list-row")) {
    activateRow(row);
    return;
  }
  if (row instanceof HTMLButtonElement) {
    row.focus({ preventScroll: true });
    return;
  }
  row.querySelector<HTMLElement>("button[aria-expanded]")?.focus({ preventScroll: true });
}

function returnFocus(id: string, returnTo: HTMLElement | null, opener: HTMLElement | null) {
  if (returnTo && shown(returnTo)) {
    focusRow(returnTo);
    return;
  }
  if (opener && opener.matches(`[data-task-id="${id}"]`) && shown(opener)) {
    focusRow(opener);
    return;
  }
  const row = [...document.querySelectorAll<HTMLElement>(`[data-task-id="${id}"]`)].find(shown);
  if (row) {
    focusRow(row);
    return;
  }
  document.querySelector<HTMLElement>("[data-calendar-scroller]")?.focus({ preventScroll: true });
}

function focusedElement() {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

function TaskPanelBody({ task, viewer, members, tagged, completed = false, onComplete, onReopen, onSpam, onClose, instant, modal, outcome = null, outcomeHandlers, looksDone = null, closedAfter = null, looksDoneHandlers, recordNotes = true, returnTo = null, open }: PanelProps & { instant: boolean; modal: boolean; open: boolean }) {
  const router = useRouter();
  const sentToAgent = useRef<() => void>(() => undefined);
  const discussion = useDiscussion(
    "task",
    task.id,
    { id: viewer.id, name: viewer.name },
    {
      onSent: (message) => {
        if (message.mentions.length > 0) router.refresh();
        if (addressesAgent(message.body, message.format)) sentToAgent.current();
      },
    },
  );
  const canChange = canChangeTaskAs(viewer, task);
  const details = useTaskDetails(task, canChange, true, viewer.id);
  const team = members.length > 1;
  const named = (person: string | null) => (person ? (members.find((member) => member.id === person) ?? null) : null);
  const owner = named(task.ownerId) ?? (task.ownerId ? { id: task.ownerId, name: task.ownerName ?? "Former member" } : null);
  const creator = named(task.createdByUserId);
  const [opener] = useState(focusedElement);
  const asking = useRef(false);
  const done = completed || Boolean(task.completedAt);
  const [removed, setRemoved] = useState<string[]>([]);
  const taggedKey = tagged.join(",");
  const [seenTagged, setSeenTagged] = useState(taggedKey);
  if (seenTagged !== taggedKey) {
    setSeenTagged(taggedKey);
    setRemoved((current) => current.filter((person) => !tagged.includes(person)));
  }
  const isTagged = tagged.includes(viewer.id);
  const readOnly = !canChange;
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const sheetRef = useMemo(() => ({ current: sheet }), [sheet]);
  useKeyboardFit(sheetRef, Boolean(sheet));
  const { error, setError } = details;
  const extras = useTaskExtras(task.id);
  const agentRun = useTaskRun(task, viewer.id);
  const agent = done ? null : agentOf(task, agentRun, viewer);
  const agentHasIt = Boolean(agent && taskRunActive(agent.state));
  const agentMine = agentHasIt && agentRun.enabled;
  const agentAssigning = agentRun.enabled && !done && !task.archivedAt && (agentMine || !outcome) ? { hasIt: agentMine, busy: agentRun.busy, hand: agentRun.hand, stop: agentRun.stop } : undefined;
  const talksToAgent = !done && !outcome && (agentHasIt || handable(task, done, agentRun));
  const cardWaiting = agentRun.enabled && agentRun.run?.state === "needs_you";
  const onlyCheckIn = cardWaiting && (agentRun.run?.cards ?? []).filter((card) => card.status === "pending").every((card) => card.agent?.kind === "check");
  const runState = agentRun.run?.state ?? null;
  const lastRunState = useRef(runState);
  const reloadExtras = extras.reload;
  useEffect(() => {
    if (lastRunState.current === runState) return;
    lastRunState.current = runState;
    reloadExtras();
  }, [runState, reloadExtras]);
  useLayoutEffect(() => {
    sentToAgent.current = () => {
      agentRun.reload();
      extras.reload();
      router.refresh();
    };
  });
  const agentSection = useRef<HTMLElement>(null);
  function showAgent() {
    discussion.context.closeThread();
    window.requestAnimationFrame(() => {
      agentSection.current?.focus({ preventScroll: true });
      agentSection.current?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    });
  }
  const [openedAt] = useState(() => Date.now());
  const [columnId, setColumnId] = useState(task.columnId);
  const [seenColumn, setSeenColumn] = useState(task.columnId);
  if (seenColumn !== task.columnId) {
    setSeenColumn(task.columnId);
    setColumnId(task.columnId);
  }
  const columns = extras.columns && extras.columns.length > 0 ? extras.columns : [{ id: task.columnId, name: task.columnName, kind: task.status, position: 0 }];

  const moving = useRef<Promise<void>>(Promise.resolve());
  const waiting = columns.find((option) => option.kind === "waiting") ?? null;
  const isWaiting = Boolean(waiting && columnId === waiting.id);

  function changeColumn(next: string) {
    moving.current = moving.current.then(() => moveToColumn(next));
  }

  const [parking, setParking] = useState<{ day: string; onReply: boolean; from: string } | null>(null);
  const shownParked: Task =
    parking && parking.from === task.updatedAt ? { ...task, parkedAt: task.parkedAt ?? task.updatedAt, dueAt: dayStartIso(parking.day), dueHasTime: false, backOnReply: parking.onReply } : task;

  const park: Park = (input) => {
    setParking({ ...input, from: task.updatedAt });
    moving.current = moving.current.then(async () => {
      setError(null);
      const result = await parkTaskAction(task.id, input).catch((): MoveResult => ({ error: moveFailed(task.title) }));
      if (result.error) {
        setParking(null);
        setError(moveError(task.title, result));
      } else extras.reload();
      router.refresh();
    });
  };

  async function moveToColumn(next: string) {
    if (!canChange || next === columnId) return;
    const previous = columnId;
    setColumnId(next);
    setError(null);
    const result = await moveTaskToColumnAction(task.id, next).catch((): MoveResult => ({ error: moveFailed(task.title) }));
    if (result.error) {
      setColumnId(previous);
      setError(moveError(task.title, result));
      if (result.shown) extras.reload();
      return;
    }
    extras.reload();
    router.refresh();
  }

  function flush() {
    details.flush();
  }

  const settling = useRef(false);

  function afterSaving(then: () => void) {
    if (settling.current) return;
    settling.current = true;
    void details.settle().then((ok) => {
      settling.current = false;
      if (ok) then();
    });
  }

  function closeAfterSaving(event: { preventDefault: () => void }, closes = true) {
    if (!settling.current && !details.holding()) return false;
    event.preventDefault();
    afterSaving(closes ? onClose : () => undefined);
    return true;
  }

  function complete() {
    if (done || !canChange) return;
    afterSaving(() => onComplete(task));
  }

  async function untag(person: string) {
    setRemoved((current) => [...current, person]);
    setError(null);
    const result = await untagTaskAction(task.id, person).catch(() => ({ error: "Couldn't remove them. Try again." }));
    if (result.error) {
      setRemoved((current) => current.filter((item) => item !== person));
      setError(result.error);
      return;
    }
    if (person === viewer.id && !canChange) onClose();
    router.refresh();
  }

  function handOver() {
    if (!panelHandsOver({ open, busy: agentRun.busy, inThread: Boolean(discussion.threadId), concluding: Boolean(outcome), handable: handable(task, done, agentRun) })) return false;
    agentRun.hand();
  }

  useShortcut("task-hand", handOver, open);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    if (!event.currentTarget.contains(target) || target.closest(FIELD)) return;
    const key = event.key.toLowerCase();
    if (PANEL_IGNORED.has(key)) {
      event.preventDefault();
      return;
    }
    if (key === "a") {
      event.preventDefault();
      if (!event.repeat) handOver();
      return;
    }
    if (key !== "d" && key !== "e") return;
    event.preventDefault();
    if (!canChange || done) return;
    complete();
  }

  const madeBy = extras.activity?.find((item) => item.created && item.askedBy && (item.kind === "assistant" || item.kind === "token"));
  const created = [
    madeBy ? `Created by ${madeBy.who} (asked by ${firstName(madeBy.askedBy!)})` : creator ? `Created by ${firstName(creator.name)}` : task.createdByAgentId ? "Created by an agent" : null,
    formatTaskWhen({ day: "numeric", month: "short" }, task.createdAt),
  ]
    .filter(Boolean)
    .join(" · ");
  const changers = [owner, creator].flatMap((person) => (person && person.id !== viewer.id ? [firstName(person.name)] : []));
  const colleagues = members.map((member) => ({ id: member.id, name: member.name }));
  const thread = discussion.threadId;

  return (
    <SheetContent
      ref={setSheet}
      side="right"
      aria-label="Task"
      className={cn("w-full data-[keyboard]:pb-0 md:w-[min(640px,85vw)] md:max-w-[640px] xl:w-[480px]", instant && "data-[state=open]:animate-none")}
      onKeyDown={onKeyDown}
      onEscapeKeyDown={(event) => {
        if (event.isComposing) {
          event.preventDefault();
          return;
        }
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused.closest("[data-mention-open]")) {
          event.preventDefault();
          return;
        }
        if (focused instanceof HTMLElement && !sheet?.contains(focused) && focused.closest(FIELD)) {
          event.preventDefault();
          focused.blur();
          return;
        }
        if (holdEscape(discussion)) {
          event.preventDefault();
          return;
        }
        if (closeAfterSaving(event)) return;
        flush();
      }}
      onPointerDownOutside={(event) => {
        if (!onToast(event.target) && closeAfterSaving(event, modal)) return;
        flush();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        flush();
        if (asking.current) {
          asking.current = false;
          return;
        }
        returnFocus(task.id, returnTo, opener);
      }}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        const lost = !document.activeElement || document.activeElement === document.body;
        if (instant && !lost) return;
        const content = event.target as HTMLElement | null;
        const first = content?.querySelector<HTMLElement>('button[aria-label="Edit title"], textarea, input');
        (first ?? content)?.focus?.({ preventScroll: true });
      }}
    >
      <TaskWorkspace.Provider value={task.workspaceId}>
      <DiscussionProvider discussion={discussion}>
        <div className="flex min-h-0 flex-1 flex-col">
          <SheetHeader className="max-md:h-auto max-md:min-h-14 max-md:px-3.5 max-md:pt-[env(safe-area-inset-top)]">
            <div className="flex min-w-0 items-baseline gap-2">
              <SheetTitle>Task</SheetTitle>
              <span className="caption-style text-subtle truncate">{created}</span>
            </div>
            <SheetDescription className="sr-only">{task.title}</SheetDescription>
            <div className="flex shrink-0 items-center gap-2 [@media(pointer:coarse)]:gap-3">
              <TaskAskButton
                taskId={task.id}
                variant="secondary"
                onAsk={
                  modal
                    ? () => {
                        asking.current = true;
                        flush();
                        onClose();
                      }
                    : undefined
                }
              />
              <SheetCloseButton label="Close" className="hit" onClick={(event) => void closeAfterSaving(event)} />
            </div>
          </SheetHeader>
          <div data-chat-room-pane className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-5 pb-4 max-md:px-3.5">
              {thread ? (
                <DiscussionThread discussion={discussion} backLabel="Task" />
              ) : (
                <div className="flex flex-col gap-5">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-px flex">
                      <TaskDoneCircle done={done} disabled={!canChange} title={task.title} onClick={complete} />
                    </span>
                    <TaskTitleField details={details} colleagues={colleagues} viewerId={viewer.id} docWarn={othersSeeTask(task, viewer.id, tagged)} />
                  </div>
                  {!done && (
                    <div role="group" aria-label="Column" className="flex flex-wrap items-center gap-1">
                      {columns.map((option) => {
                        const chip = (
                          <FilterChip
                            key={option.id}
                            active={columnId === option.id}
                            aria-pressed={columnId === option.id}
                            disabled={!canChange && columnId !== option.id}
                            onClick={() => changeColumn(option.id)}
                            className="hit"
                          >
                            {option.name}
                          </FilterChip>
                        );
                        return option.kind === "waiting" && canChange ? (
                          <BringBackMenu key={option.id} task={shownParked} viewerId={viewer.id} onPark={park}>
                            {chip}
                          </BringBackMenu>
                        ) : (
                          chip
                        );
                      })}
                    </div>
                  )}
                  {done && canChange && onReopen && !outcome && (
                    <div className="flex">
                      <Button variant="secondary" size="sm" onClick={() => onReopen(task)} className="hit">
                        Reopen
                      </Button>
                    </div>
                  )}
                  {done && closedAfter && <ClosedAfter reason={closedAfter} />}
                  {!outcome && <TaskAgent task={task} done={done} control={agentRun} sectionRef={agentSection} />}
                  {looksDone && !done && !outcome && <LooksDoneCard task={task} offer={looksDone} handlers={looksDoneHandlers} canChange={canChange} />}
                  {outcome && outcomeHandlers ? (
                    <TaskOutcomeForm
                      key={outcome.outcomeId}
                      task={task}
                      outcomeId={outcome.outcomeId}
                      focusNote={outcome.focus}
                      keyboard={false}
                      saving={outcome.saving}
                      onSkip={() => outcomeHandlers.skip(task)}
                      onSave={() => outcomeHandlers.save(task)}
                      onLeave={() => outcomeHandlers.leave(task)}
                    />
                  ) : (
                    <>
                      <TaskAct task={task} canChange={canChange} />
                      <TaskPrepare task={task}>{(prepare) => (prepare ? <div className="flex">{prepare}</div> : null)}</TaskPrepare>
                      {onSpam && canChange && canMarkSpam(task) && (
                        <div className="flex">
                          <TaskSpamMenu task={task} onSpam={onSpam} />
                        </div>
                      )}
                    </>
                  )}
                  <TaskFields
                    details={details}
                    viewer={viewer}
                    members={members}
                    tagged={tagged}
                    layout="panel"
                    done={done}
                    onDeleted={onClose}
                    tagging={{ removed, remove: (person) => void untag(person) }}
                    bringBack={!done && isWaiting && (canChange || task.parkedAt) ? <BringBackChips task={shownParked} viewerId={viewer.id} now={openedAt} canChange={canChange} onPark={park} /> : undefined}
                    agent={agentAssigning}
                    assigneeExtra={
                      agent && agentMine ? (
                        <AgentRunState agent={agent} control={agentRun} viewerId={viewer.id} className="basis-full" />
                      ) : agent && agentHasIt ? (
                        <AgentAssignee agent={agent} control={agentRun} viewerId={viewer.id} />
                      ) : undefined
                    }
                    assigneeAfter={outcome ? undefined : <AgentAssigneeTrail done={done} agent={agent} control={agentRun} viewerId={viewer.id} stateShown={Boolean(agent && agentHasIt)} />}
                    assigneeFor={agent && agentHasIt && !task.ownerId ? agent.forName : null}
                    extra={
                      readOnly && isTagged ? (
                        <p role="note" className="caption-style text-soft flex items-start gap-2 rounded-xl bg-white/[0.04] px-3 py-2.5">
                          <UsersIcon aria-hidden className="mt-px size-3.5 shrink-0 text-(--tag-blue-text)" />
                          <span>You&apos;re tagged. You can read and discuss this task{runsSeries(task, viewer.id) ? ", and change how it repeats" : null}.{changers.length > 0 ? ` ${changersLine(changers)}` : null}</span>
                        </p>
                      ) : null
                    }
                  />
                  <TaskChecklist task={task} canChange={canChange} extras={extras} />
                  {(task.priority !== "normal" || task.clickupError) && (
                    <div className="caption-style text-subtle flex flex-col gap-1">
                      {task.priority !== "normal" && <p>Priority {task.priority}</p>}
                      {task.clickupError && <p className="text-danger">ClickUp: {task.clickupError}</p>}
                    </div>
                  )}
                  <RepeatEarlier task={task} section={(children) => <TaskSection label="Earlier">{children}</TaskSection>} />
                  {recordNotes && <TaskDocs task={task} canChange={canChange && !done && task.canLinkDocs} />}
                  <TaskSection label="Discussion" count={discussion.count}>
                    <DiscussionMessages discussion={discussion} />
                  </TaskSection>
                  <TaskAgentRuns task={task} control={agentRun} />
                  <TaskActivity extras={extras} now={openedAt} />
                </div>
              )}
            </div>
            <div className="before:from-background before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-4 before:bg-linear-to-t before:to-transparent relative flex shrink-0 flex-col gap-1.5 px-4 pt-3 pb-3 max-md:px-2 max-md:pb-2">
              {!thread && (canChange || runsSeries(task, viewer.id)) && !done && isRepeating(task) && (
                <div data-task-actions="" className="flex gap-2 pb-1 md:hidden">
                  <SkipButton task={task} variant="secondary" size="md" className="flex-1" />
                  {canChange && (
                    <Button variant="secondary" size="md" onMouseDown={(event) => event.preventDefault()} onClick={complete} className="hit flex-1">
                      <CheckIcon aria-hidden className="size-3.5" />
                      Done
                    </Button>
                  )}
                </div>
              )}
              {!outcome && !done && <AgentNow agent={agent} control={agentRun} viewerId={viewer.id} announce={Boolean(thread)} onShow={showAgent} />}
              <DiscussionNotice discussion={discussion} />
              {thread ? (
                <DiscussionComposer key={thread} discussion={discussion} parentId={thread} autoFocus onEscape={discussion.context.closeThread} agentMention={talksToAgent} />
              ) : (
                <DiscussionComposer discussion={discussion} agentMention={talksToAgent} />
              )}
              {cardWaiting && <p className="caption-style text-subtle px-1">{onlyCheckIn ? AGENT_CARRY_ON_HINT : AGENT_CANCEL_HINT}</p>}
              {team && !thread && !cardWaiting && <p className="caption-style text-subtle px-1">Tagging someone gives them access to this task and its discussion.</p>}
            </div>
          </div>
          {error && (
            <p role="alert" className="caption-style text-danger px-5 py-2 max-md:px-3.5">
              {error}
            </p>
          )}
        </div>
      </DiscussionProvider>
      </TaskWorkspace.Provider>
      {details.scopeDialog}
    </SheetContent>
  );
}

export default function TaskPanel({
  task,
  open,
  onOpenChange,
  modal = true,
  ...rest
}: Omit<PanelProps, "onClose" | "task"> & {
  task: Task | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modal?: boolean;
}) {
  const shown = open && task ? task.id : null;
  usePageFocus("task", task?.id ?? "", Boolean(shown));
  const [last, setLast] = useState<string | null>(shown);
  const [instant, setInstant] = useState(false);
  if (last !== shown) {
    setLast(shown);
    setInstant(Boolean(last && shown));
  }
  return (
    <Sheet open={open && Boolean(task)} onOpenChange={onOpenChange} modal={modal}>
      {task && <TaskPanelBody key={task.id} task={task} instant={instant} modal={modal} open={open} onClose={() => onOpenChange(false)} {...rest} />}
    </Sheet>
  );
}
