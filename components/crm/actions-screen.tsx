"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Button from "@/components/_ui/button";
import ChipStrip from "@/components/_ui/chip-strip";
import { Kbd } from "@/components/_ui/command";
import { requestSchedule } from "@/components/crm/task-timing";
import { activeRow, useShortcut, useShortcuts } from "@/components/shortcuts/shortcuts-provider";
import RecordTransfer from "@/components/crm/record-transfer";
import SectionHeader from "@/components/crm/section-header";
import KeyboardList, { activateRow } from "@/components/shortcuts/keyboard-list";
import ActionTask from "@/components/beautifui/action-task";
import type { AssignableMember } from "@/components/crm/assignee-picker";
import TaskPad from "@/components/crm/task-pad";
import TaskPanel from "@/components/crm/task-panel";
import { canChangeTaskAs } from "@/components/crm/task-fields";
import { finePointer, hasOutcome, useTaskOutcome, type OutcomeHandlers, type OutcomePlace } from "@/components/crm/task-outcome";
import { ConnectionMark, Monogram } from "@/components/beautifui/record-marks";
import { RecordList, RecordRow } from "@/components/crm/record-form";
import type { Viewer } from "@/components/crm/viewer";
import { assignTaskAction } from "@/app/(crm)/records";
import { dismissTaskDoneOfferAction, markTaskSpamAction } from "@/app/(crm)/task-act";
import type { LooksDoneHandlers } from "@/components/crm/task-looks-done";
import type { TaskClosedAfter, TaskDoneOffer } from "@/lib/crm/task-done";
import { useTaskDone } from "@/components/crm/use-task-done";
import { claimUndoKey, undoLinkChange } from "@/lib/task-link-undo";
import { taskWindowAction, type TaskWindow } from "@/app/(crm)/tasks/actions";
import { setTaskLayoutAction } from "@/app/(crm)/tasks/board";
import TaskBoard, { type TaskBoardHandlers } from "@/components/crm/task-board";
import { relativeWhen } from "@/lib/companies";
import type { ClickUpPicker } from "@/lib/crm/clickup";
import { TASK_PARAM } from "@/lib/chat/discussions";
import { companyHref } from "@/lib/crm/hrefs";
import { groupTasksByDue, tasksHref } from "@/lib/crm/task-views";
import type { Company, Task, TaskBoardColumn, TaskLayout, TaskView } from "@/lib/crm/types";
import { useTaskAgentRefresh } from "@/hooks/use-task-agent-refresh";
import { cn } from "@/lib/utils";

const MAX_WINDOW_PAGES = 20;
const DESKTOP = "(min-width: 64rem) and (hover: hover)";

function subscribeDesktop(onChange: () => void) {
  const media = window.matchMedia(DESKTOP);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function useDesktop() {
  return useSyncExternalStore<boolean | null>(subscribeDesktop, () => window.matchMedia(DESKTOP).matches, () => null);
}

function inPanel() {
  return Boolean(document.activeElement?.closest("[data-nonmodal]"));
}

function inField() {
  return Boolean(document.activeElement?.closest("input, textarea, select, [contenteditable='true']"));
}

const NO_TAGS: string[] = [];
const FOLLOW_MS = 160;

const STRIP: { keys: string[][]; label: string; changes?: boolean }[] = [
  { keys: [["J"], ["K"]], label: "Move" },
  { keys: [["↵"], ["Space"]], label: "Expand" },
  { keys: [["⇧↵"], ["O"]], label: "Open" },
  { keys: [["E"]], label: "Done", changes: true },
  { keys: [["H"]], label: "Remind me", changes: true },
  { keys: [["S"]], label: "Schedule", changes: true },
  { keys: [["Z"]], label: "Undo", changes: true },
  { keys: [["Esc"]], label: "Close" },
];

function KeyStrip({ completed }: { completed: boolean }) {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-[4.5rem] z-10 hidden justify-center px-4 lg:flex [@media(hover:none)]:hidden">
      <div className="bg-popover border-line-strong shadow-overlay caption-style text-soft flex flex-wrap items-center gap-x-4 gap-y-1 rounded-full border px-4 py-2">
        {STRIP.filter((item) => !(completed && item.changes)).map((item) => (
          <span key={item.label} className="flex items-center gap-1.5">
            {item.keys.map((keys, index) => (
              <Fragment key={index}>
                {index > 0 && <span className="text-subtle">or</span>}
                {keys.map((key) => (
                  <Kbd key={key}>{key}</Kbd>
                ))}
              </Fragment>
            ))}
            {item.label}
          </span>
        ))}
      </div>
    </div>
  );
}

function unique<T extends { id: string }>(items: T[]) {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
}

const VIEWS: { id: TaskView; label: string }[] = [
  { id: "all", label: "All" },
  { id: "overdue", label: "Overdue" },
  { id: "today", label: "Today" },
  { id: "upcoming", label: "Upcoming" },
  { id: "waiting", label: "Waiting" },
  { id: "completed", label: "Completed" },
  { id: "none", label: "Without tasks" },
  { id: "agent", label: "With Orbit Agent" },
];

export default function ActionsScreen({
  viewer,
  view,
  counts,
  tasks,
  companies,
  clickup,
  now,
  who = "mine",
  members = [],
  tagged = {},
  taggedCount = 0,
  discussions = {},
  looksDone = {},
  closedAfter = {},
  openTask = null,
  switchTo = null,
  total = 0,
  layout = "list",
  board = null,
}: {
  viewer: Viewer;
  view: TaskView;
  counts: Record<TaskView, number>;
  tasks: Task[];
  companies: Company[];
  clickup: ClickUpPicker | null;
  now: number;
  who?: "mine" | "tagged";
  members?: AssignableMember[];
  tagged?: Record<string, string[]>;
  taggedCount?: number;
  discussions?: Record<string, number>;
  looksDone?: Record<string, TaskDoneOffer>;
  closedAfter?: Record<string, TaskClosedAfter>;
  openTask?: Task | null;
  switchTo?: string | null;
  total?: number;
  layout?: TaskLayout;
  board?: { columns: TaskBoardColumn[]; companyTags: Record<string, string[]>; more: { open: boolean; done: boolean } } | null;
}) {
  const team = members.length > 1;
  const onBoard = layout === "board" && board !== null;
  const withParams = (base: string, params: Record<string, string | null>) => {
    const extra = Object.entries(params).flatMap(([key, value]) => (value ? [`${key}=${value}`] : []));
    return extra.length === 0 ? base : `${base}${base.includes("?") ? "&" : "?"}${extra.join("&")}`;
  };
  const href = (target: TaskView, person = who) =>
    withParams(tasksHref(target), { who: person === "mine" || !team ? null : person, layout: onBoard ? "board" : "list" });
  const layoutHref = (next: TaskLayout) => withParams(tasksHref(onBoard ? "all" : view), { who: who === "mine" || !team ? null : who, layout: next });
  const views = who === "tagged" ? VIEWS.filter((item) => item.id !== "none") : VIEWS;
  const router = useRouter();
  const pageKey = `${view}|${who}|${onBoard ? "board" : "list"}`;
  const [windowed, setWindowed] = useState<{ key: string; data: TaskWindow } | null>(null);
  const [loading, startLoading] = useTransition();
  const [moreError, setMoreError] = useState<string | null>(null);
  const [shownKey, setShownKey] = useState(pageKey);
  if (shownKey !== pageKey) {
    setShownKey(pageKey);
    setWindowed(null);
    setMoreError(null);
  }
  const current = windowed && !onBoard && windowed.key === pageKey && windowed.data.pages > 1 ? windowed.data : null;
  const allTasks = unique(current ? current.tasks : tasks);
  const allCompanies = unique(current ? current.companies : companies);
  const allTagged = current ? { ...tagged, ...current.tagged } : tagged;
  const allDiscussions = current ? { ...discussions, ...current.discussions } : discussions;
  const allLooksDone = current ? { ...looksDone, ...current.looksDone } : looksDone;
  const allClosedAfter = current ? { ...closedAfter, ...current.closedAfter } : closedAfter;
  const pages = current?.pages ?? 1;
  const latestTotal = current?.total ?? total;
  const shown = view === "none" ? allCompanies.length : allTasks.length;
  const canLoadMore = shown < latestTotal && pages < MAX_WINDOW_PAGES;
  const freshness = useRef({ tasks, companies });
  useEffect(() => {
    if (freshness.current.tasks === tasks && freshness.current.companies === companies) return;
    freshness.current = { tasks, companies };
    if (!current) return;
    let cancelled = false;
    const key = pageKey;
    void taskWindowAction({ view, who, pages: current.pages })
      .catch(() => ({ error: "Couldn't load more. Try again." }))
      .then((result) => {
        if (cancelled) return;
        if ("error" in result) {
          setWindowed(null);
          setMoreError(`${result.error} Showing the first 100.`);
          return;
        }
        setWindowed({ key, data: result });
      });
    return () => {
      cancelled = true;
    };
  }, [tasks, companies, current, pageKey, view, who]);
  function loadMore() {
    setMoreError(null);
    const key = pageKey;
    startLoading(async () => {
      const result = await taskWindowAction({ view, who, pages: pages + 1 }).catch(() => ({ error: "Couldn't load more. Try again." }));
      if ("error" in result) {
        setMoreError(result.error);
        return;
      }
      setWindowed({ key, data: result });
    });
  }
  const more =
    canLoadMore || moreError ? (
      <div className="flex flex-wrap items-center gap-3 px-4 py-4">
        {canLoadMore && (
          <Button variant="secondary" size="md" onClick={loadMore} disabled={loading} aria-busy={loading || undefined} className="hit">
            {loading ? "Loading…" : "Show more"}
          </Button>
        )}
        <span role="status" className="caption-style text-subtle tabular-nums">
          {shown} of {latestTotal}
        </span>
        {moreError && (
          <span role="alert" className="caption-style text-danger">
            {moreError}
          </span>
        )}
      </div>
    ) : undefined;
  const colleagues = useMemo(() => members.map((member) => ({ id: member.id, name: member.name })), [members]);
  const { done, message, setMessage, complete: markDone, release, settle, abandon, undo, undoLast, remind, reopen } = useTaskDone(allTasks);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [selected, setSelected] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const { singleKeys } = useShortcuts();
  const desktop = useDesktop();
  const [assigningIds, setAssigningIds] = useState<Set<string>>(() => new Set());
  const [spammed, setSpammed] = useState<Set<string>>(() => new Set());
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const search = useSearchParams();
  const panelId = search.get(TASK_PARAM);
  const listed = panelId ? (allTasks.find((task) => task.id === panelId) ?? (openTask?.id === panelId ? openTask : null)) : null;
  const [kept, setKept] = useState<Task | null>(null);
  if (listed && listed !== kept) setKept(listed);
  const panelTask = listed ?? (kept && kept.id === panelId ? kept : null);
  const missing = Boolean(panelId) && !panelTask && !switchTo;
  useTaskAgentRefresh([...allTasks, openTask]);

  useEffect(() => {
    if (switchTo) window.location.replace(switchTo);
  }, [switchTo]);
  const openedHere = useRef(false);

  const openPanel = useCallback((id: string) => {
    const params = new URLSearchParams(window.location.search);
    const switching = params.has(TASK_PARAM);
    params.set(TASK_PARAM, id);
    const url = `${window.location.pathname}?${params.toString()}${window.location.hash}`;
    if (switching) {
      window.history.replaceState(null, "", url);
      return;
    }
    openedHere.current = true;
    window.history.pushState(null, "", url);
  }, []);

  const dropParam = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    params.delete(TASK_PARAM);
    const query = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
  }, []);

  const follow = useRef(0);
  const outcomeAfterOpen = useRef<Task | null>(null);
  const cancelFollow = useCallback(() => window.clearTimeout(follow.current), []);

  const closePanel = useCallback(() => {
    window.clearTimeout(follow.current);
    if (openedHere.current) {
      openedHere.current = false;
      window.history.back();
      return;
    }
    dropParam();
  }, [dropParam]);

  const shownPanel = useRef(panelId);
  useEffect(() => {
    if (!panelId) openedHere.current = false;
    if (shownPanel.current && !panelId) router.refresh();
    shownPanel.current = panelId;
  }, [panelId, router]);

  useEffect(() => {
    if (!missing) return;
    dropParam();
  }, [missing, dropParam]);
  const [notFound, setNotFound] = useState(false);
  if (missing && !notFound) setNotFound(true);

  function rowOf(id: string) {
    return listRef.current?.querySelector<HTMLElement>(`[data-task-id="${id}"]`) ?? null;
  }

  function followingRow(id: string) {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-task-id]") ?? [])];
    const index = rows.findIndex((row) => row.dataset.taskId === id);
    return index >= 0 ? (rows[index + 1] ?? rows[index - 1] ?? null) : null;
  }

  function moveOn(id: string, wasActive: boolean) {
    const following = followingRow(id);
    setExpandedId((current) => (current === id ? null : current));
    if (!wasActive) return;
    window.requestAnimationFrame(() => {
      if (following) activateRow(following);
      else listRef.current?.focus({ preventScroll: true });
    });
  }

  function concluded(task: Task, place: OutcomePlace) {
    if (place === "panel") {
      afterPanelDone(task);
      return;
    }
    const row = rowOf(task.id);
    moveOn(task.id, Boolean(row && (row.dataset.kbActive === "true" || row.contains(document.activeElement))));
  }

  const concluding = useTaskOutcome({ done, complete: markDone, release, settle, abandon, restore: true, onClosed: concluded, onFailed: restoreOutcome });

  function restoreOutcome(task: Task, place: OutcomePlace) {
    if (place === "row") setExpandedId(task.id);
    else openPanel(task.id);
  }
  const outcome = concluding.outcome;

  function complete(task: Task, via?: "swipe" | "key") {
    if (concluding.saving === task.id) return;
    if (outcome?.task.id === task.id) {
      concluding.leave(task);
      return;
    }
    if (done.has(task.id)) return;
    if (via !== "swipe" && view !== "completed" && hasOutcome(task)) {
      concluding.start(task, via === "key" || finePointer(), "row");
      setExpandedId(task.id);
      return;
    }
    if (outcome) concluding.leave(outcome.task, true);
    finish(task);
  }

  function finish(task: Task) {
    if (done.has(task.id)) return;
    const row = rowOf(task.id);
    const wasActive = row?.dataset.kbActive === "true";
    markDone(task);
    moveOn(task.id, wasActive);
  }

  function completeFromPanel(task: Task) {
    if (concluding.saving === task.id || done.has(task.id)) return;
    if (hasOutcome(task)) {
      setExpandedId((current) => (current === task.id ? null : current));
      concluding.start(task, finePointer(), "panel");
      return;
    }
    if (outcome) concluding.leave(outcome.task, true);
    markDone(task);
    afterPanelDone(task);
  }

  function boardComplete(task: Task) {
    if (concluding.saving === task.id || done.has(task.id)) return;
    if (hasOutcome(task)) {
      if (panelId === task.id) {
        concluding.start(task, finePointer(), "panel");
        return;
      }
      outcomeAfterOpen.current = task;
      openPanel(task.id);
      return;
    }
    if (outcome) concluding.leave(outcome.task, true);
    markDone(task);
  }

  function afterPanelDone(task: Task) {
    const following = followingRow(task.id);
    setExpandedId((current) => (current === task.id ? null : current));
    cancelFollow();
    const next = following?.dataset.taskId;
    if (panelModal || !following || !next || panelId !== task.id) {
      if (panelId === task.id) closePanel();
      return;
    }
    activeRow()?.removeAttribute("data-kb-active");
    following.setAttribute("data-kb-active", "true");
    openPanel(next);
  }

  async function spam(task: Task) {
    if (spammed.has(task.id)) return;
    setMessage(null);
    setSpammed((current) => new Set(current).add(task.id));
    setExpandedId((current) => (current === task.id ? null : current));
    if (panelId === task.id) closePanel();
    const result = await markTaskSpamAction(task.id).catch(() => ({ error: "Couldn't mark it as spam. Try again." }));
    if (result.error) {
      setSpammed((current) => {
        const next = new Set(current);
        next.delete(task.id);
        return next;
      });
      setMessage(result.error);
      return;
    }
    router.refresh();
  }

  function offerOf(id: string) {
    const offer = allLooksDone[id];
    return offer && !dismissed.has(offer.id) ? offer : null;
  }

  function closeOffer(task: Task, offer: TaskDoneOffer, place: "row" | "panel") {
    if (concluding.saving === task.id || done.has(task.id) || outcome?.task.id === task.id) return;
    if (place === "panel") {
      setExpandedId((current) => (current === task.id ? null : current));
      concluding.start(task, finePointer(), "panel", offer);
      return;
    }
    concluding.start(task, false, "row", offer);
    setExpandedId(task.id);
  }

  async function dismissOffer(task: Task, offer: TaskDoneOffer) {
    if (dismissed.has(offer.id) || task.completedAt) return;
    setMessage(null);
    setDismissed((current) => new Set(current).add(offer.id));
    const result = await dismissTaskDoneOfferAction(offer.id).catch(() => ({ error: "Couldn't save. Try again." }));
    if (result.error) {
      setDismissed((current) => {
        const next = new Set(current);
        next.delete(offer.id);
        return next;
      });
      setMessage(result.error);
      return;
    }
    router.refresh();
  }

  async function assign(id: string, ownerId: string) {
    if (assigningIds.has(id)) return;
    setMessage(null);
    setAssigningIds((current) => new Set(current).add(id));
    const result = await assignTaskAction(id, ownerId).catch(() => ({ error: "Couldn't assign the task. Try again." }));
    setAssigningIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    if (result.error) {
      setMessage(result.error);
      return;
    }
    router.refresh();
  }

  const canChange = (task: Task) => canChangeTaskAs(viewer, task);
  const rowOutcome = outcome?.place === "row" ? outcome.task : null;
  const visibleTasks = allTasks.filter((task) => !spammed.has(task.id));
  const listedTasks = view === "completed" ? visibleTasks : visibleTasks.filter((task) => !done.has(task.id) || task.id === rowOutcome?.id);
  const shownTasks = rowOutcome && !listedTasks.some((task) => task.id === rowOutcome.id) ? [rowOutcome, ...listedTasks] : listedTasks;
  const entries =
    view === "all"
      ? groupTasksByDue(shownTasks, now).flatMap((group) => [
          { kind: "heading" as const, key: `heading:${group.kind}`, group: group.kind, label: group.label, count: group.tasks.length },
          ...group.tasks.map((task) => ({ kind: "task" as const, key: task.id, task })),
        ])
      : shownTasks.map((task) => ({ kind: "task" as const, key: task.id, task }));
  const panelVisible = Boolean(panelTask) && desktop !== null;
  const [panelModal, setPanelModal] = useState(true);
  const [latchedOpen, setLatchedOpen] = useState(false);
  if (latchedOpen !== panelVisible) {
    setLatchedOpen(panelVisible);
    if (panelVisible) setPanelModal(desktop !== true);
  }
  const panelBeside = panelVisible && !panelModal;

  function activeTask() {
    if (inPanel()) return null;
    const row = activeRow();
    if (!row || !listRef.current?.contains(row)) return null;
    return shownTasks.find((task) => task.id === row.dataset.taskId) ?? null;
  }

  function leaveOutcome(next: string | null) {
    if (!outcome || outcome.place !== "row" || outcome.task.id === next) return;
    concluding.leave(outcome.task, true);
  }

  function toggle(task: Task) {
    if (panelBeside) {
      openPanel(task.id);
      return;
    }
    const next = expandedId === task.id ? null : task.id;
    leaveOutcome(next);
    setExpandedId(next);
  }

  const latest = useRef({ toggle, complete, completeFromPanel, boardComplete, undo, remind, reopen, openPanel, assign, spam, concluding, closeOffer, dismissOffer });
  useEffect(() => {
    latest.current = { toggle, complete, completeFromPanel, boardComplete, undo, remind, reopen, openPanel, assign, spam, concluding, closeOffer, dismissOffer };
  });
  const boardHandlers = useMemo<TaskBoardHandlers>(
    () => ({
      open: (task) => latest.current.openPanel(task.id),
      complete: (task) => latest.current.boardComplete(task),
      undoDone: (id) => latest.current.undo(id),
    }),
    [],
  );
  const looksDoneHandlers = useMemo<LooksDoneHandlers>(
    () => ({
      close: (task, offer, place) => latest.current.closeOffer(task, offer, place),
      dismiss: (task, offer) => void latest.current.dismissOffer(task, offer),
    }),
    [],
  );
  const onToggle = useCallback((task: Task) => latest.current.toggle(task), []);
  const onComplete = useCallback((task: Task, via?: "swipe") => latest.current.complete(task, via), []);
  const outcomeHandlers = useMemo<OutcomeHandlers>(
    () => ({
      skip: (task) => latest.current.concluding.skip(task),
      save: (task) => latest.current.concluding.save(task),
      leave: (task, quiet) => latest.current.concluding.leave(task, quiet),
    }),
    [],
  );
  const onRemind = useCallback((task: Task) => latest.current.remind(task), []);
  const onReopen = useCallback((task: Task) => void latest.current.reopen(task), []);
  const onOpen = useCallback((task: Task) => latest.current.openPanel(task.id), []);
  const onAssign = useCallback((task: Task, ownerId: string) => void latest.current.assign(task.id, ownerId), []);
  const onSpam = useCallback((task: Task) => void latest.current.spam(task), []);
  const onPanelComplete = useCallback((task: Task) => latest.current.completeFromPanel(task), []);

  useEffect(() => () => window.clearTimeout(follow.current), []);
  useEffect(() => {
    const task = outcomeAfterOpen.current;
    if (!task || task.id !== panelId) return;
    outcomeAfterOpen.current = null;
    latest.current.concluding.start(task, finePointer(), "panel");
  }, [panelId]);
  useEffect(() => {
    if (outcome?.place === "panel" && outcome.task.id !== panelId) latest.current.concluding.leave(outcome.task, true);
  }, [outcome, panelId]);
  function followRow(row: HTMLElement) {
    const id = row.dataset.taskId;
    if (!id) return;
    window.clearTimeout(follow.current);
    follow.current = window.setTimeout(() => {
      if (panelBeside) openPanel(id);
      else if (expandedId) {
        leaveOutcome(id);
        setExpandedId(id);
      }
    }, FOLLOW_MS);
  }

  useShortcut("task-open", () => {
    const task = activeTask();
    if (!task) return false;
    openPanel(task.id);
  });
  useShortcut("task-done", () => {
    const task = activeTask();
    if (!task || view === "completed" || !canChange(task)) return false;
    complete(task, "key");
  });
  useShortcut("task-remind", () => {
    const task = activeTask();
    if (!task || view === "completed" || !canChange(task)) return false;
    remind(task);
  });
  useShortcut("task-schedule", () => {
    const task = activeTask();
    if (!task || view === "completed" || !canChange(task)) return false;
    if (requestSchedule(task.id)) return;
    leaveOutcome(task.id);
    setExpandedId(task.id);
    let tries = 0;
    const retry = () => {
      tries += 1;
      if (!requestSchedule(task.id) && tries < 20) window.requestAnimationFrame(retry);
    };
    window.requestAnimationFrame(retry);
  });
  useEffect(() => claimUndoKey(() => inPanel() || inField()), []);
  useShortcut("task-undo", () => {
    if (inPanel() || inField()) return false;
    return undoLinkChange() || undoLast();
  });
  useShortcut("task-collapse", () => {
    if (!expandedId || inPanel()) return false;
    cancelFollow();
    if (outcome?.place === "row" && outcome.task.id === expandedId) {
      concluding.leave(outcome.task);
      return;
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-task-id="${expandedId}"]`);
    setExpandedId(null);
    if (row && row.contains(document.activeElement) && document.activeElement !== row) activateRow(row);
  });

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SectionHeader
        title="Tasks"
        viewer={viewer}
        action={
          <span className="flex items-center gap-1">
            {team && (
              <>
                <Button variant={who === "mine" ? "secondary" : "ghost"} size="sm" href={href(view, "mine")} aria-current={who === "mine" ? "page" : undefined}>
                  Mine
                </Button>
                <Button
                  variant={who === "tagged" ? "secondary" : "ghost"}
                  size="sm"
                  href={href(view === "none" ? "all" : view, "tagged")}
                  aria-current={who === "tagged" ? "page" : undefined}
                >
                  Tagged
                  {taggedCount > 0 && <span className="text-subtle tabular-nums">{taggedCount}</span>}
                </Button>
              </>
            )}
            <span role="group" aria-label="Layout" className="flex items-center gap-1">
              {(["list", "board"] as const).map((option) => (
                <Button
                  key={option}
                  variant={(onBoard ? "board" : "list") === option ? "secondary" : "ghost"}
                  size="sm"
                  href={layoutHref(option)}
                  aria-current={(onBoard ? "board" : "list") === option ? "page" : undefined}
                  onClick={() => void setTaskLayoutAction(option).catch(() => undefined)}
                >
                  {option === "list" ? "List" : "Board"}
                </Button>
              ))}
            </span>
            <RecordTransfer resource="tasks" />
          </span>
        }
      />
      {!onBoard && (
      <div className="px-4 pt-4">
        <ChipStrip label="Task views" role="navigation" className="gap-2">
        {views.map((item, index) => (
          <Button
            key={item.id}
            variant={item.id === view ? "secondary" : "ghost"}
            size="sm"
            href={href(item.id)}
            aria-current={item.id === view ? "page" : undefined}
            data-shortcut={`tab-${index + 1}`}
            title={`${item.label} (${index + 1})`}
          >
            {item.label}
            <span className="text-subtle tabular-nums">{counts[item.id]}</span>
          </Button>
        ))}
        </ChipStrip>
      </div>
      )}
      <TaskPad clickup={clickup} members={members} viewerId={viewer.id} className="border-border border-b px-4 py-3" />
      {message && (
        <p role="alert" className="caption-style text-danger px-4 pt-3">
          {message}
        </p>
      )}
      {notFound && !message && (
        <p role="status" className="caption-style text-soft flex items-center gap-2 px-4 pt-3">
          Task not found.
          <Button variant="ghost" size="sm" onClick={() => setNotFound(false)} className="hit">
            Dismiss
          </Button>
        </p>
      )}
      {onBoard && board ? (
        <TaskBoard
          tasks={visibleTasks}
          columns={board.columns}
          done={done}
          viewer={viewer}
          members={members}
          companyTags={board.companyTags}
          now={now}
          more={board.more}
          handlers={boardHandlers}
        />
      ) : (
      <div
        ref={listRef}
        tabIndex={-1}
        role="group"
        aria-label="Tasks"
        className="relative flex min-h-0 flex-1 flex-col outline-none"
        onFocus={(event) => setSelected(Boolean((event.target as HTMLElement).closest("[data-task-id]")))}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setSelected(false);
        }}
      >
      <KeyboardList
        className="flex min-h-0 flex-1 flex-col"
        onMove={followRow}
      >
      {view === "none" ? (
        <RecordList
          count={allCompanies.length}
          empty="No companies without tasks"
          footer={more}
        >
          {allCompanies.map((company) => (
            <RecordRow
              key={company.id}
              mark={<Monogram name={company.name} />}
              title={company.name}
              meta={[relativeWhen(company.lastInteractionAt, now), company.domain].filter(Boolean).join(" · ")}
              action={
                <span className="flex items-center gap-3">
                  <ConnectionMark relationship={company.relationship} />
                  <Button variant="ghost" size="sm" href={companyHref(company.id)}>
                    Open
                  </Button>
                </span>
              }
            />
          ))}
        </RecordList>
      ) : (
        <RecordList count={shownTasks.length} empty={view === "agent" ? "Nothing with Orbit Agent" : who === "tagged" ? "No tasks you're tagged in" : "No tasks"} footer={more}>
          {entries.map((entry) =>
            entry.kind === "heading" ? (
              <li key={entry.key}>
                <h2 className={cn("eyebrow-style flex items-center gap-2 px-4 pt-4 pb-1.5", entry.group === "overdue" ? "text-danger" : "text-subtle")}>
                  {entry.label}
                  <span className="text-subtle tabular-nums">{entry.count}</span>
                </h2>
              </li>
            ) : (
              <ActionTask
                key={entry.key}
                task={entry.task}
                completed={view === "completed" || done.has(entry.task.id)}
                dueBadge={view === "all" || view === "waiting"}
                now={now}
                viewer={viewer}
                members={members}
                tagged={allTagged[entry.task.id] ?? NO_TAGS}
                expanded={expandedId === entry.task.id || rowOutcome?.id === entry.task.id}
                onToggle={onToggle}
                onComplete={onComplete}
                onRemind={onRemind}
                onReopen={onReopen}
                onSpam={onSpam}
                canComplete={view !== "completed" && canChange(entry.task)}
                onOpen={onOpen}
                comments={allDiscussions[entry.task.id] ?? 0}
                onAssign={team ? onAssign : undefined}
                canAssign={canChange(entry.task)}
                assignPending={assigningIds.has(entry.task.id)}
                colleagues={colleagues}
                canLink={canChange(entry.task)}
                keyboard
                outcome={outcome?.place === "row" && outcome.task.id === entry.task.id ? { focus: outcome.focus, saving: concluding.saving === entry.task.id, outcomeId: outcome.outcomeId } : null}
                outcomeHandlers={outcomeHandlers}
                looksDone={offerOf(entry.task.id)}
                closedAfter={allClosedAfter[entry.task.id] ?? null}
                looksDoneHandlers={looksDoneHandlers}
                agentInline={view === "agent"}
                handOver
              />
            ),
          )}
        </RecordList>
      )}
      </KeyboardList>
      {selected && singleKeys && view !== "none" && <KeyStrip completed={view === "completed"} />}
      </div>
      )}
      <TaskPanel
        task={panelTask ?? kept}
        open={panelVisible}
        onOpenChange={(open) => {
          if (!open) closePanel();
        }}
        viewer={viewer}
        members={members}
        tagged={allTagged[(panelTask ?? kept)?.id ?? ""] ?? []}
        modal={panelModal}
        completed={done.has((panelTask ?? kept)?.id ?? "")}
        onComplete={onPanelComplete}
        onReopen={onReopen}
        onSpam={onSpam}
        outcome={outcome?.place === "panel" && outcome.task.id === (panelTask ?? kept)?.id ? { focus: outcome.focus, saving: concluding.saving === outcome.task.id, outcomeId: outcome.outcomeId } : null}
        outcomeHandlers={outcomeHandlers}
        looksDone={panelTask ? offerOf(panelTask.id) : null}
        closedAfter={panelTask ? (allClosedAfter[panelTask.id] ?? null) : null}
        looksDoneHandlers={looksDoneHandlers}
      />
    </section>
  );
}
