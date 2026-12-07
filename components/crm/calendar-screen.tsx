"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Button from "@/components/_ui/button";
import { Checkbox } from "@/components/_ui/checkbox";
import {
  Sheet,
  SheetCloseButton,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/_ui/sheet";
import CalendarAgenda from "@/components/crm/calendar-agenda";
import type { CalendarMeta } from "@/components/crm/calendar-event-details";
import CalendarGrid from "@/components/crm/calendar-grid";
import { useSyncSignal } from "@/components/crm/sync-signals";
import { CalendarTaskList, SectionToggle, TaskDropZone, useCalendarSections } from "@/components/crm/calendar-tasks";
import type { TaskBlockDrag, TaskBlockHandlers } from "@/components/crm/calendar-task-block";
import TaskKindIcon from "@/components/crm/task-kind-icon";
import { useGridDrag, useTaskDrag, type TaskDrag, type TaskPress } from "@/hooks/use-task-drag";
import TaskPanel from "@/components/crm/task-panel";
import UpcomingDialog, { useUpcomingMove } from "@/components/crm/calendar-upcoming";
import { HomeWorkspace } from "@/components/crm/task-workspace";
import { useTaskDone } from "@/components/crm/use-task-done";
import MeetingBriefPanel from "@/components/crm/meeting-brief-panel";
import InviteDialog, {
  InviteNotice,
  NoticeContext,
  type InvitePrefill,
} from "@/components/crm/invite-dialog";
import SectionHeader from "@/components/crm/section-header";
import KeyboardList from "@/components/shortcuts/keyboard-list";
import type { Viewer } from "@/components/crm/viewer";
import { setCalendarVisibleAction } from "@/app/(crm)/calendar/actions";
import { applyPlanAction, planAction } from "@/app/(crm)/calendar/plan-actions";
import PlanPanel, { type PlanPanelHandlers } from "@/components/crm/calendar-plan";
import { placeTaskAction } from "@/app/(crm)/records";
import { updateReminderAction } from "@/app/(crm)/reminders";
import { ReminderUndoToast, useReminderTicks } from "@/components/reminders/use-reminder-ticks";
import type { ReminderHandlers } from "@/components/reminders/calendar-reminders";
import type { Reminder } from "@/lib/crm/reminders";
import { isReminderTaskId, movedReminder, placeReminders, reminderBusy, reminderIdOf, withoutTicked } from "@/lib/reminder-calendar";
import { useCompaniesStore } from "@/stores/companies-store";
import { useMeetingBriefs } from "@/stores/meeting-brief-store";
import {
  dateKey,
  mergeDuplicateEvents,
  rangeDays,
  shiftDateKey,
  stepDays,
  type CalendarMode,
} from "@/lib/calendar-view";
import type { CalendarGroup, CalendarItem } from "@/lib/crm/calendars";
import type { InviteSetup } from "@/lib/crm/invites";
import type { Planner } from "@/lib/crm/task-blocks";
import { durationLabel, taskDueDay } from "@/lib/crm/task-time";
import type { Task } from "@/lib/crm/types";
import { LONG_PRESS_MS } from "@/lib/pointer-gesture";
import { clashWith, dropRefusal, isUpcomingTaskId, openDayChips, taskBlocks, upcomingBlocks, type TaskBlock } from "@/lib/task-blocks";
import { panelTaskFor } from "@/lib/task-done";
import { placedTask, placementLanded, slotDateLabel, type DropPlacement } from "@/lib/task-drag";
import {
  applyPayload,
  carryOver,
  chooseMiss,
  handPlaced,
  dragEntry,
  leaveOverdue,
  moveAllOverdue,
  moveOverdue,
  previewBlocks,
  previewRuns,
  previewTask,
  removeEntry,
  startPreview,
  undoMiss,
  undoOverdue,
  type PlanPreview,
} from "@/lib/plan-preview";
import { SETTINGS_PATHS } from "@/lib/settings-nav";
import { cn } from "@/lib/utils";
import CalendarIcon from "@/public/assets/images/_common/calendar.svg";
import ChevronLeftIcon from "@/public/assets/images/_common/chevron-left.svg";
import ChevronRightIcon from "@/public/assets/images/_common/chevron-right.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import SparkleIcon from "@/public/assets/images/assistant/sparkle.svg";

const MOVE_FAILED = "Couldn't move the task. Try again.";
const PLAN_FAILED = "Couldn't plan your tasks. Try again.";
const APPLY_FAILED = "Couldn't put the tasks on your calendar. Try again.";
const REMINDER_MOVE_FAILED = "Couldn't move the reminder. Try again.";

type Placed = Record<string, { task: Task; seq: number; saved: boolean }>;

function unsettled(placed: Placed, tasks: Task[]) {
  const kept: Placed = {};
  for (const [id, entry] of Object.entries(placed)) {
    const server = tasks.find((task) => task.id === id);
    if (server && !entry.saved && !placementLanded(server, entry.task)) kept[id] = entry;
  }
  return kept;
}

function LiftedTask({ drag }: { drag: TaskDrag }) {
  return (
    <div
      aria-hidden
      data-task-lifted-card=""
      className="pointer-events-none fixed z-[60] flex w-[200px] items-center gap-1.5 rounded-md bg-[color-mix(in_srgb,var(--violet)_15%,#1b1b1b)] px-2 py-1 shadow-[inset_0_0_0_1px_var(--violet),0_14px_30px_rgba(0,0,0,0.55)]"
      style={{ left: Math.max(8, Math.min(drag.x - 16, window.innerWidth - 208)), top: Math.min(drag.y + 12, window.innerHeight - 40) }}
    >
      <TaskKindIcon title={drag.task.title} className="text-violet size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-[12px] leading-[18px] font-medium">{drag.task.title}</span>
      <span className="text-soft shrink-0 text-[11px] leading-[18px] tabular-nums">{durationLabel(drag.durationMinutes)}</span>
    </div>
  );
}

function PressRing({ press }: { press: TaskPress }) {
  return (
    <svg aria-hidden viewBox="0 0 38 38" className="pointer-events-none fixed z-[60] size-[38px]" style={{ left: press.x - 19, top: press.y - 19 }}>
      <circle cx="19" cy="19" r="16" fill="rgb(255 255 255 / 0.12)" stroke="rgb(255 255 255 / 0.18)" strokeWidth="3" />
      <circle
        cx="19"
        cy="19"
        r="16"
        fill="none"
        stroke="var(--violet)"
        strokeWidth="3"
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray="100"
        transform="rotate(-90 19 19)"
        className="animate-press-fill"
        style={{ animationDuration: `${LONG_PRESS_MS}ms` }}
      />
    </svg>
  );
}

function calendarHref(date: string, mode: CalendarMode | null) {
  const params = new URLSearchParams({ date });
  if (mode) params.set("view", mode);
  return `/calendar?${params.toString()}`;
}

function keyDate(key: string) {
  return new Date(`${key}T12:00:00Z`);
}

function dayLabel(key: string) {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(keyDate(key));
}

function weekLabel(days: string[]) {
  const first = keyDate(days[0]);
  const last = keyDate(days[days.length - 1]);
  const sameMonth = first.getUTCMonth() === last.getUTCMonth();
  const sameYear = first.getUTCFullYear() === last.getUTCFullYear();
  const start = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    ...(sameMonth ? {} : { month: "short" }),
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(first);
  const end = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(last);
  return `${start} to ${end}`;
}

function CalendarList({
  groups,
  visible,
  onToggle,
}: {
  groups: CalendarGroup[];
  visible: (id: string, fallback: boolean) => boolean;
  onToggle: (id: string, value: boolean) => void;
}) {
  if (groups.length === 0) {
    return (
      <p className="caption-style text-subtle px-1">
        <Button variant="link" size="none" href="/settings/email">
          Connect Microsoft
        </Button>{" "}
        or{" "}
        <Button variant="link" size="none" href={SETTINGS_PATHS.calendars}>
          add a calendar
        </Button>
        .
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      {groups.map((group) => (
        <div key={`${group.kind}-${group.id}`} className="flex flex-col gap-2">
          <span
            className="caption-style text-subtle truncate px-1"
            title={group.label}
          >
            {group.label}
          </span>
          {group.calendars.length === 0 ? (
            <span className="caption-style text-subtle px-1">
              Not synced yet
            </span>
          ) : (
            <ul className="flex flex-col">
              {group.calendars.map((calendar) => {
                const checked = visible(calendar.id, calendar.isVisible);
                return (
                  <li key={calendar.id}>
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg px-1 py-1.5 hover:bg-white/4">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(next) =>
                          onToggle(calendar.id, next === true)
                        }
                        aria-label={`Show ${calendar.name}`}
                      />
                      <span
                        aria-hidden
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: calendar.color }}
                      />
                      <span
                        className={cn(
                          "truncate text-[14px] leading-5",
                          !checked && "text-subtle",
                        )}
                      >
                        {calendar.name}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ))}
      <Button
        variant="link"
        size="none"
        className="caption-style text-subtle self-start px-1"
        href={SETTINGS_PATHS.calendars}
      >
        Manage calendars
      </Button>
    </div>
  );
}

export default function CalendarScreen({
  viewer,
  today,
  date,
  mode,
  groups,
  items,
  now,
  invite,
  planner,
  reminders,
  remindersFailed = false,
}: {
  viewer: Viewer;
  today: string;
  date: string;
  mode: CalendarMode | null;
  groups: CalendarGroup[];
  items: CalendarItem[];
  now: number;
  invite: InviteSetup;
  planner: Planner;
  reminders: Reminder[];
  remindersFailed?: boolean;
}) {
  const router = useRouter();
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [source, setSource] = useState(groups);
  if (source !== groups) {
    setSource(groups);
    setOverrides({});
  }
  const [panelOpen, setPanelOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchParams = useSearchParams();
  const startNew = searchParams.get("new") === "1";
  const linkedBrief = searchParams.get("brief");
  const showBrief = useMeetingBriefs((state) => state.show);
  useEffect(() => {
    if (linkedBrief) showBrief({ id: linkedBrief, meeting: null });
  }, [linkedBrief, showBrief]);
  const forgetBrief = useCallback(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("brief")) return;
    url.searchParams.delete("brief");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}`);
  }, []);
  const [inviting, setInviting] = useState<{
    prefill: InvitePrefill;
    at: number;
  } | null>(() => (startNew ? { prefill: {}, at: now } : null));
  const [notice, setNotice] = useState<string | null>(null);
  const clearNotice = useCallback(() => setNotice(null), []);
  const startInvite = (prefill: InvitePrefill = {}) =>
    setInviting({ prefill, at: Date.now() });
  const desktopMode = mode ?? "week";
  const days = rangeDays(date, desktopMode);

  const calendars = useMemo(() => {
    const map = new Map<string, CalendarMeta & { visible: boolean }>();
    for (const group of groups) {
      for (const calendar of group.calendars) {
        map.set(calendar.id, {
          name: calendar.name,
          color: calendar.color,
          account: group.label,
          provider: group.provider,
          visible: calendar.isVisible,
        });
      }
    }
    return map;
  }, [groups]);

  const visible = (id: string, fallback: boolean) => overrides[id] ?? fallback;
  const shown = mergeDuplicateEvents(
    items.filter((item) => {
      const calendar = calendars.get(item.calendarId);
      return calendar ? visible(item.calendarId, calendar.visible) : false;
    }),
  );

  useSyncSignal("calendar", () => {
    if (document.visibilityState === "visible") router.refresh();
  });

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [router]);

  async function toggle(id: string, value: boolean) {
    setError(null);
    setOverrides((current) => ({ ...current, [id]: value }));
    const result = await setCalendarVisibleAction(id, value);
    if (result.error) {
      setError(result.error);
      setOverrides((current) => ({ ...current, [id]: !value }));
      return;
    }
    router.refresh();
  }

  const openReminder = useCompaniesStore((state) => state.openReminder);
  const touchReminders = useCompaniesStore((state) => state.touchReminders);
  const reminderStamp = useCompaniesStore((state) => state.remindersStamp);
  useEffect(() => {
    if (reminderStamp.count > 0 && reminderStamp.by !== "calendar") router.refresh();
  }, [reminderStamp, router]);
  const ticks = useReminderTicks({ by: "calendar", onChanged: () => router.refresh() });
  const { settle: settleTicks } = ticks;
  useEffect(() => {
    settleTicks(reminders);
  }, [reminders, settleTicks]);
  const [shifted, setShifted] = useState<Record<string, { reminder: Reminder; seq: number; pending: boolean }>>({});
  const [remindersSeen, setRemindersSeen] = useState(reminders);
  if (remindersSeen !== reminders) {
    setRemindersSeen(reminders);
    const stillMoving = Object.fromEntries(Object.entries(shifted).filter(([, entry]) => entry.pending));
    if (Object.keys(stillMoving).length !== Object.keys(shifted).length) setShifted(stillMoving);
  }
  const shiftSeq = useRef(0);
  const liveReminders = withoutTicked(
    reminders.map((reminder) => shifted[reminder.id]?.reminder ?? reminder),
    ticks.held,
  );
  const moveReminder = (task: Task, placement: DropPlacement) => {
    const id = reminderIdOf(task.id);
    const current = id ? liveReminders.find((reminder) => reminder.id === id) : null;
    if (!id || !current || placement.dateOnly === true) return;
    const seq = (shiftSeq.current += 1);
    setError(null);
    setShifted((list) => ({ ...list, [id]: { reminder: movedReminder(current, placement.at, placement.durationMinutes), seq, pending: true } }));
    void updateReminderAction(id, { dueAt: new Date(placement.at).toISOString(), durationMinutes: placement.durationMinutes })
      .catch(() => ({ error: REMINDER_MOVE_FAILED }))
      .then((result) => {
        if ("error" in result) {
          setShifted((list) => {
            if (list[id]?.seq !== seq) return list;
            const rest = { ...list };
            delete rest[id];
            return rest;
          });
          setError(result.error || REMINDER_MOVE_FAILED);
          return;
        }
        setShifted((list) => (list[id]?.seq === seq ? { ...list, [id]: { reminder: result.reminder, seq, pending: false } } : list));
        touchReminders("calendar");
        router.refresh();
      });
  };
  const reminderHandlers: ReminderHandlers = {
    onTick: (reminder) => ticks.tick(reminder),
    onOpen: (reminder) => openReminder(reminder.id),
  };
  const { sections, toggle: toggleSection } = useCalendarSections();
  const [placed, setPlaced] = useState<Placed>({});
  const [moved, setMoved] = useState<Record<string, { startsAt: string; endsAt: string; durationMinutes: number; pending: boolean }>>({});
  const [plannerSeen, setPlannerSeen] = useState(planner);
  if (plannerSeen !== planner) {
    setPlannerSeen(planner);
    const kept = unsettled(placed, planner.tasks);
    if (Object.keys(kept).length !== Object.keys(placed).length) setPlaced(kept);
    const stillSaving = Object.fromEntries(Object.entries(moved).filter(([, entry]) => entry.pending));
    if (Object.keys(stillSaving).length !== Object.keys(moved).length) setMoved(stillSaving);
  }
  const placeSeq = useRef(0);
  const latestPlace = useRef(new Map<string, number>());
  const tasks = useMemo(() => planner.tasks.map((task) => placed[task.id]?.task ?? task), [planner.tasks, placed]);
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planLoading, setPlanLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [replan, setReplan] = useState(false);
  const planSeq = useRef(0);
  const runPlan = (nextReplan: boolean) => {
    const seq = (planSeq.current += 1);
    setPlanning(true);
    setPlanLoading(true);
    setPlanError(null);
    setReplan(nextReplan);
    void planAction({ replan: nextReplan, ordering: preview?.proposal.ordering ?? null, keep: handPlaced(preview) })
      .catch(() => ({ error: PLAN_FAILED }))
      .then((result) => {
        if (planSeq.current !== seq) return;
        setPlanLoading(false);
        if ("error" in result) {
          setPlanError(result.error || PLAN_FAILED);
          setReplan(preview?.proposal.replan ?? false);
          return;
        }
        setPreview((current) => (current ? carryOver(current, result.plan) : startPreview(result.plan)));
      });
  };
  const cancelPlan = () => {
    planSeq.current += 1;
    setPlanning(false);
    setPlanLoading(false);
    setPreview(null);
    setPlanError(null);
    setReplan(false);
  };
  const applyPlan = () => {
    if (!preview || applying) return;
    const seq = (planSeq.current += 1);
    const applied = preview;
    setApplying(true);
    setPlanError(null);
    void applyPlanAction(applyPayload(applied))
      .catch(() => ({ error: APPLY_FAILED }))
      .then((result) => {
        setApplying(false);
        if (planSeq.current !== seq) return;
        if (result.error) {
          setPlanError(result.error);
          return;
        }
        const byId = new Map(tasks.map((task) => [task.id, task]));
        setPlaced((current) => {
          const next = { ...current };
          for (const entry of applied.entries) {
            const task = byId.get(entry.taskId);
            if (task) next[task.id] = { task: previewTask(task, entry), seq: (placeSeq.current += 1), saved: true };
          }
          return next;
        });
        cancelPlan();
        router.refresh();
      });
  };
  const planHandlers: PlanPanelHandlers = {
    onRemove: (taskId) => setPreview((current) => (current ? removeEntry(current, taskId) : current)),
    onMoveOverdue: (taskId) => setPreview((current) => (current ? moveOverdue(current, taskId) : current)),
    onMoveAll: () => setPreview((current) => (current ? moveAllOverdue(current) : current)),
    onLeaveOverdue: (taskId) => setPreview((current) => (current ? leaveOverdue(current, taskId) : current)),
    onUndoOverdue: (taskId) => setPreview((current) => (current ? undoOverdue(current, taskId) : current)),
    onMiss: (taskId, choice) => setPreview((current) => (current ? chooseMiss(current, taskId, choice) : current)),
    onUndoMiss: (taskId) => setPreview((current) => (current ? undoMiss(current, taskId) : current)),
    onReplan: (value) => runPlan(value),
    onCancel: cancelPlan,
    onApply: applyPlan,
  };
  const moveUpcoming = useUpcomingMove(today);
  const place = (task: Task, placement: DropPlacement) => {
    if (isReminderTaskId(task.id)) {
      moveReminder(task, placement);
      return;
    }
    if (isUpcomingTaskId(task.id)) {
      const block = upcoming.find((item) => item.task.id === task.id);
      if (!block || placement.dateOnly === true) return;
      setError(null);
      if (!dropRefusal(block, placement.at, today)) {
        const startsAt = new Date(placement.at).toISOString();
        const endsAt = new Date(Date.parse(placement.at) + placement.durationMinutes * 60_000).toISOString();
        setMoved((current) => ({ ...current, [task.id]: { startsAt, endsAt, durationMinutes: placement.durationMinutes, pending: true } }));
      }
      moveUpcoming(block, placement, (saved) =>
        setMoved((current) => {
          if (!current[task.id]) return current;
          if (saved) return { ...current, [task.id]: { ...current[task.id], pending: false } };
          const rest = { ...current };
          delete rest[task.id];
          return rest;
        }),
      );
      return;
    }
    if (preview?.entries.some((entry) => entry.taskId === task.id)) {
      const own = planner.tasks.find((item) => item.id === task.id) ?? task;
      setPreview((current) =>
        !current ? current : placement.dateOnly === true ? removeEntry(current, task.id) : dragEntry(current, own, placement.at, placement.durationMinutes),
      );
      return;
    }
    const seq = (placeSeq.current += 1);
    latestPlace.current.set(task.id, seq);
    setError(null);
    setPlaced((current) => ({ ...current, [task.id]: { task: placedTask(task, placement, viewer.id), seq, saved: false } }));
    void placeTaskAction(task.id, placement)
      .catch(() => ({ error: MOVE_FAILED }))
      .then((result) => {
        if (!result.error) {
          setPlaced((current) => (current[task.id]?.seq === seq ? { ...current, [task.id]: { ...current[task.id], saved: true } } : current));
          router.refresh();
          return;
        }
        if (latestPlace.current.get(task.id) !== seq) return;
        setPlaced((current) => {
          if (current[task.id]?.seq !== seq) return current;
          const rest = { ...current };
          delete rest[task.id];
          return rest;
        });
        setError(result.error || MOVE_FAILED);
      });
  };
  const gridDrag = useGridDrag();
  const { drag, press, pickUpFromList, pickUpBlock, resizeBlock } = useTaskDrag({
    onPlace: place,
    onCarry: () => setDrawerOpen(false),
    onOpen: (task, from) => {
      const reminderId = reminderIdOf(task.id);
      if (reminderId) {
        openReminder(reminderId);
        return;
      }
      const block = isUpcomingTaskId(task.id) ? upcoming.find((item) => item.task.id === task.id) : null;
      if (block) {
        setOpener(from);
        setUpcomingOpen(block);
        return;
      }
      openTask(task, from);
    },
  });
  const blockDrag: TaskBlockDrag | undefined = gridDrag && !planning ? { onPickUp: pickUpBlock, onResize: resizeBlock } : undefined;
  const proposalDrag: TaskBlockDrag | undefined = gridDrag && !planLoading && !applying ? { onPickUp: pickUpBlock, onResize: resizeBlock } : undefined;
  const heldFromList = drag?.source === "list" ? drag.task.id : null;
  const droppingBack = drag?.source === "block" && drag.mode === "move" && drag.armed && !planning && !isUpcomingTaskId(drag.task.id) && !isReminderTaskId(drag.task.id) ? drag : null;
  const { done, complete: markDone, reopen } = useTaskDone(tasks);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [keptTask, setKeptTask] = useState<Task | null>(null);
  const listedTask = openTaskId ? (tasks.find((task) => task.id === openTaskId) ?? planner.seriesTasks.find((task) => task.id === openTaskId) ?? null) : null;
  if (listedTask && listedTask !== keptTask) setKeptTask(listedTask);
  const [reopenedId, setReopenedId] = useState<string | null>(null);
  const panelTask = panelTaskFor(openTaskId, listedTask, keptTask, (id) => done.has(id) || id === reopenedId);
  if (openTaskId && !panelTask) setOpenTaskId(null);
  if (reopenedId && (reopenedId !== openTaskId || listedTask)) setReopenedId(null);
  const reopenInPanel = (task: Task) => {
    setReopenedId(task.id);
    return reopen(task);
  };
  const shownTask = panelTask ?? keptTask;
  const team = shownTask ? planner.teams.find((item) => item.id === shownTask.workspaceId) : null;
  const proposedIds = new Set(preview?.entries.map((entry) => entry.taskId) ?? []);
  const busy = [...shown, ...reminderBusy(liveReminders, today)];
  const blocks = taskBlocks(
    tasks.filter((task) => !proposedIds.has(task.id)),
    { viewerId: viewer.id, now, meetings: busy, workspaces: planner.workspaces, done },
  );
  const placedReminders = placeReminders(liveReminders, {
    days: days.includes(date) ? days : [...days, date],
    today,
    viewerId: viewer.id,
    workspaceId: viewer.workspaceId ?? "",
    meetings: shown,
  });
  const expanded = useMemo(() => {
    const range = rangeDays(date, desktopMode);
    const first = range[0] < date ? range[0] : date;
    const last = range[range.length - 1] > date ? range[range.length - 1] : date;
    return upcomingBlocks(planner.series, { viewerId: viewer.id, from: shiftDateKey(first, -1), to: last, today, workspaces: planner.workspaces });
  }, [planner.series, planner.workspaces, viewer.id, date, desktopMode, today]);
  const upcoming = expanded.map((block) => {
    const shift = moved[block.task.id];
    const placedBlock = shift
      ? { ...block, startsAt: shift.startsAt, endsAt: shift.endsAt, durationMinutes: shift.durationMinutes, task: { ...block.task, dueAt: shift.startsAt, dueDate: dateKey(shift.startsAt), durationMinutes: shift.durationMinutes } }
      : block;
    return placedBlock.task.dueHasTime ? { ...placedBlock, clash: clashWith(Date.parse(placedBlock.startsAt), Date.parse(placedBlock.endsAt), busy) } : placedBlock;
  });
  const upcomingTimed = upcoming.filter((block) => block.task.dueHasTime);
  const upcomingDays = [...openDayChips(tasks.filter((task) => !done.has(task.id)), viewer.id, planner.workspaces), ...upcoming.filter((block) => !block.task.dueHasTime)];
  const shownBlocks = [...blocks, ...upcomingTimed, ...placedReminders.blocks];
  const [upcomingOpen, setUpcomingOpen] = useState<TaskBlock | null>(null);
  const proposals =
    preview && planning
      ? previewBlocks(preview, tasks, {
          workspaces: planner.workspaces,
          meetings: shown,
          blocks: [...blocks.filter((block) => !block.done), ...upcomingTimed, ...placedReminders.blocks].map((block) => ({ title: block.title, startsAt: block.startsAt, endsAt: block.endsAt })),
        })
      : [];
  const clashes = Object.fromEntries(proposals.flatMap((block) => (block.clash ? [[block.task.id, block.clash]] : [])));
  const runs = preview && planning ? previewRuns(preview.entries) : [];
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const openTask = (task: Task, from: HTMLElement | null) => {
    setDrawerOpen(false);
    setOpener(from);
    setOpenTaskId(task.id);
  };
  const taskHandlers: TaskBlockHandlers = {
    onOpen: (block: TaskBlock, from: HTMLElement | null) => {
      if (block.reminder) {
        openReminder(block.reminder.id);
        return;
      }
      setOpener(from);
      if (block.upcoming) {
        setUpcomingOpen(block);
        return;
      }
      setOpenTaskId(block.task.id);
    },
    onComplete: (block: TaskBlock) => (block.reminder ? ticks.tick(block.reminder) : markDone(block.task)),
  };
  const calendarCount = groups.reduce((total, group) => total + group.calendars.length, 0);
  const openTaskCount = tasks.filter((task) => !task.completedAt && !done.has(task.id)).length;

  const step = stepDays(desktopMode);
  const menu = (large: boolean) => {
    const suffix = large ? "drawer" : "panel";
    return (
      <div className="flex flex-col gap-0.5">
        <SectionToggle
          label="Calendars"
          count={calendarCount}
          open={sections.calendars}
          controls={`calendar-list-${suffix}`}
          large={large}
          onToggle={() => toggleSection("calendars")}
        />
        {sections.calendars && (
          <div id={`calendar-list-${suffix}`} className="px-1.5 pt-1 pb-3">
            <CalendarList groups={groups} visible={visible} onToggle={toggle} />
          </div>
        )}
        <SectionToggle
          label="Tasks"
          count={openTaskCount}
          open={sections.tasks}
          controls={`calendar-tasks-${suffix}`}
          large={large}
          onToggle={() => toggleSection("tasks")}
        />
        {droppingBack && !large && <TaskDropZone day={slotDateLabel(taskDueDay(droppingBack.task.dueAt) ?? date)} active={droppingBack.overList} inOutlook={droppingBack.task.inOutlook} />}
        {sections.tasks && (
          <CalendarTaskList
            id={`calendar-tasks-${suffix}`}
            tasks={tasks}
            viewerId={viewer.id}
            now={now}
            workspaces={planner.workspaces}
            hidden={done}
            onOpen={openTask}
            onPickUp={gridDrag ? (event, task) => pickUpFromList(event, task, { carry: large }) : undefined}
            held={heldFromList}
          />
        )}
      </div>
    );
  };

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SectionHeader
        title="Calendar"
        viewer={viewer}
        action={
          <Button
            variant="primary"
            size="sm"
            data-shortcut="new-event"
            shortcut={["C", "E"]}
            onClick={() => startInvite()}
          >
            <PlusIcon aria-hidden className="size-3" />
            New event
          </Button>
        }
      />
      <div className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <Button
          variant="secondary"
          size="icon"
          className="lg:hidden"
          aria-label="Calendars and tasks"
          data-shortcut="calendars-panel"
          onClick={() => setDrawerOpen(true)}
        >
          <CalendarIcon aria-hidden className="size-3.5" />
        </Button>
        <Button
          variant="secondary"
          size="icon"
          className="hidden lg:inline-flex"
          aria-label={panelOpen ? "Hide calendars and tasks" : "Show calendars and tasks"}
          aria-expanded={panelOpen}
          aria-controls="calendar-panel"
          data-shortcut="calendars-panel"
          title={`${panelOpen ? "Hide" : "Show"} calendars and tasks (\\)`}
          onClick={() => setPanelOpen((current) => !current)}
        >
          <CalendarIcon aria-hidden className="size-3.5" />
        </Button>
        <Button
          variant="secondary"
          size="sm"
          href={calendarHref(today, mode)}
          data-shortcut="today"
          title="Today (T)"
        >
          Today
        </Button>
        <span className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="hidden md:inline-flex"
            aria-label={
              desktopMode === "week" ? "Previous week" : "Previous day"
            }
            href={calendarHref(shiftDateKey(date, -step), mode)}
            data-shortcut="calendar-prev"
            title={desktopMode === "week" ? "Previous week ([)" : "Previous day ([)"}
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="hidden md:inline-flex"
            aria-label={desktopMode === "week" ? "Next week" : "Next day"}
            href={calendarHref(shiftDateKey(date, step), mode)}
            data-shortcut="calendar-next"
            title={desktopMode === "week" ? "Next week (])" : "Next day (])"}
          >
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label="Previous day"
            href={calendarHref(shiftDateKey(date, -1), mode)}
            data-shortcut="calendar-prev"
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label="Next day"
            href={calendarHref(shiftDateKey(date, 1), mode)}
            data-shortcut="calendar-next"
          >
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Button>
        </span>
        <h2
          className="min-w-0 truncate text-[14px] leading-5 font-medium"
          aria-live="polite"
        >
          <span className="hidden md:inline">
            {desktopMode === "week" ? weekLabel(days) : dayLabel(date)}
          </span>
          <span className="md:hidden">{dayLabel(date)}</span>
        </h2>
        <Button
          variant="secondary"
          size="sm"
          className={cn("ml-auto hidden md:inline-flex", planning && "bg-muted")}
          aria-pressed={planning}
          title="Plan your tasks for today and the next 14 days"
          disabled={applying}
          onClick={() => (planning ? cancelPlan() : runPlan(false))}
        >
          <SparkleIcon aria-hidden className="size-3" />
          Plan
        </Button>
        <span
          role="group"
          aria-label="View"
          className="bg-secondary hidden items-center gap-0.5 rounded-full p-0.5 shadow-[0px_0px_0px_1px_rgba(0,0,0,0.4)] md:inline-flex"
        >
          {(["day", "week"] as const).map((option) => (
            <Button
              key={option}
              variant="nav"
              size="sm"
              className="w-auto rounded-full px-3"
              data-active={desktopMode === option}
              aria-current={desktopMode === option ? "page" : undefined}
              href={calendarHref(date, option)}
              data-shortcut={option === "day" ? "view-day" : "view-week"}
              title={option === "day" ? "Day view (D)" : "Week view (W)"}
            >
              {option === "day" ? "Day" : "Week"}
            </Button>
          ))}
        </span>
      </div>
      {(error || ticks.error) && (
        <p role="alert" className="caption-style text-danger px-4 pt-2">
          {error ?? ticks.error}
        </p>
      )}
      {remindersFailed && (
        <p role="alert" className="caption-style text-danger px-4 pt-2">
          {"Couldn't load reminders. Try again."}
        </p>
      )}
      <NoticeContext.Provider value={setNotice}>
        <KeyboardList className="flex min-h-0 flex-1">
          {panelOpen && !planning && (
            <aside
              id="calendar-panel"
              aria-label="Calendars and tasks"
              data-task-drop=""
              className="border-border hidden w-60 shrink-0 overflow-y-auto border-r px-2 pt-3 pb-8 lg:block"
            >
              {menu(false)}
            </aside>
          )}
          <div className="relative hidden min-h-0 min-w-0 flex-1 md:flex">
            {droppingBack && (
              <div data-task-drop="" className={cn("pointer-events-none absolute inset-x-0 top-0 z-30 h-11", panelOpen && "lg:hidden")}>
                <TaskDropZone bar day={slotDateLabel(taskDueDay(droppingBack.task.dueAt) ?? date)} active={droppingBack.overList} inOutlook={droppingBack.task.inOutlook} />
              </div>
            )}
            <CalendarGrid
              days={days}
              today={today}
              items={shown}
              calendars={calendars}
              now={now}
              onSlot={(day, time) => startInvite({ date: day, time })}
              blocks={shownBlocks}
              chips={upcomingDays}
              reminderChips={placedReminders.chips}
              markers={placedReminders.markers}
              reminderHandlers={reminderHandlers}
              dayHref={(day) => calendarHref(day, "day")}
              taskHandlers={taskHandlers}
              drag={drag}
              blockDrag={blockDrag}
              proposals={proposals}
              proposalDrag={proposalDrag}
              runs={runs}
            />
          </div>
          {planning && (
            <PlanPanel
              preview={preview}
              today={today}
              loading={planLoading}
              applying={applying}
              replan={planLoading ? replan : (preview?.proposal.replan ?? replan)}
              error={planError}
              clashes={clashes}
              handlers={planHandlers}
            />
          )}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col md:hidden">
            {planning && (
              <div className="border-border caption-style text-subtle flex items-center gap-3 border-b px-4 py-2.5">
                <span role="status" className="min-w-0 flex-1">
                  Plan needs a wider screen.
                </span>
                <Button variant="secondary" size="sm" className="hit" disabled={applying} onClick={cancelPlan}>
                  Cancel
                </Button>
              </div>
            )}
            <CalendarAgenda
              date={date}
              today={today}
              items={shown}
              calendars={calendars}
              now={now}
              onNew={() => startInvite(date === today ? {} : { date })}
              blocks={shownBlocks}
              chips={upcomingDays}
              taskHandlers={taskHandlers}
              reminderChips={placedReminders.chips}
              markers={placedReminders.markers}
              reminderHandlers={reminderHandlers}
            />
          </div>
        </KeyboardList>
      </NoticeContext.Provider>
      <InviteDialog
        open={inviting !== null}
        onOpenChange={(open) => !open && setInviting(null)}
        setup={invite}
        prefill={inviting?.prefill ?? {}}
        now={inviting?.at ?? now}
        onSent={setNotice}
      />
      <InviteNotice message={notice} onDone={clearNotice} />
      <MeetingBriefPanel onClosed={forgetBrief} />
      <ReminderUndoToast toast={ticks.toast} onUndo={(id) => void ticks.undo(id)} />
      {drag?.mode === "move" && <LiftedTask drag={drag} />}
      {press && <PressRing press={press} />}
      <UpcomingDialog
        block={upcomingOpen}
        onClose={() => setUpcomingOpen(null)}
        onOpenTask={(id) => setOpenTaskId(id)}
        canOpen={(id) => tasks.some((task) => task.id === id) || planner.seriesTasks.some((task) => task.id === id)}
      />
      <HomeWorkspace.Provider value={viewer.workspaceId ?? null}>
        <TaskPanel
          task={shownTask}
          open={Boolean(panelTask)}
          onOpenChange={(open) => {
            if (!open) setOpenTaskId(null);
          }}
          viewer={viewer}
          members={team?.members ?? []}
          tagged={shownTask ? (planner.tagged[shownTask.id] ?? []) : []}
          completed={shownTask ? done.has(shownTask.id) : false}
          onComplete={markDone}
          onReopen={reopenInPanel}
          returnTo={opener}
          recordNotes={!shownTask || shownTask.workspaceId === viewer.workspaceId}
        />
      </HomeWorkspace.Provider>
      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent side="left" className="w-[min(320px,86vw)]">
          <SheetHeader className="px-4">
            <SheetTitle className="sr-only">Calendars and tasks</SheetTitle>
            <SheetCloseButton className="ml-auto" />
          </SheetHeader>
          <SheetDescription className="sr-only">
            Choose which calendars to show and open your tasks
          </SheetDescription>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-8">{menu(true)}</div>
        </SheetContent>
      </Sheet>
    </section>
  );
}
