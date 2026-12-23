"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { completeTaskAction, reopenTaskAction } from "@/app/(crm)/records";
import { moveTasksToDayAction, undoTaskDaysAction } from "@/app/(crm)/tasks/day";
import Button from "@/components/_ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/_ui/dropdown-menu";
import Tag from "@/components/_ui/tag";
import UndoToast from "@/components/_ui/undo-toast";
import TaskDeadline from "@/components/crm/task-deadline";
import { useToday } from "@/components/docs/use-docs";
import { ReminderTick } from "@/components/reminders/reminder-row";
import { taskPanelHref } from "@/lib/chat/discussions";
import { changedPlan, dayView, LEFT_FULL, LEFT_SHOWN, MOVE_DAY_LIMIT, nextDayChoice, type DayPlan as Plan, type DayRow, type DayTask, type MovedTask } from "@/lib/crm/day-view";
import { deadlineState, passesDeadline, type DeadlineState } from "@/lib/crm/task-deadline";
import { followUpLabel } from "@/lib/crm/task-parking";
import { dayStartIso, durationLabel, onDayKeepingKind } from "@/lib/crm/task-time";
import { docsData } from "@/lib/docs/connection";
import { shortDay } from "@/lib/docs/format";
import { cn } from "@/lib/utils";
import CalendarIcon from "@/public/assets/images/_common/calendar.svg";
import ChevronRightIcon from "@/public/assets/images/_common/chevron-right.svg";
import MoreIcon from "@/public/assets/images/_common/more.svg";
import { useCompaniesStore } from "@/stores/companies-store";

const FOLDED_KEY = "orbit:day-folded";
const FOLDED_EVENT = "orbit:day-folded";
const TOAST_MS = 5_000;
const CLOCK_MS = 30_000;
const TICK_FAILED = "Couldn't mark it done. Try again.";
const UNDO_FAILED = "Couldn't undo. Try again.";
const MOVE_FAILED = "Couldn't move the tasks. Try again.";

type Toast = { id: number; text: string; undo: () => void };

function subscribeFolded(listener: () => void) {
  window.addEventListener(FOLDED_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(FOLDED_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

function readFolded() {
  try {
    return window.localStorage.getItem(FOLDED_KEY) === "1";
  } catch {
    return false;
  }
}

function saveFolded(folded: boolean) {
  try {
    window.localStorage.setItem(FOLDED_KEY, folded ? "1" : "0");
  } catch {}
  window.dispatchEvent(new Event(FOLDED_EVENT));
}

function meetingLength(start: string, end: string) {
  const minutes = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000);
  return minutes > 0 ? durationLabel(minutes) : null;
}

function movedLocally(plan: Plan, ids: Set<string>, from: string, to: string): Plan {
  const kept = (task: DayTask) => !ids.has(task.id);
  if (from !== to) return { ...plan, tasks: plan.tasks.filter(kept), left: plan.left.filter(kept) };
  const landed = plan.left
    .filter((task) => ids.has(task.id))
    .map((task) => {
      const due = onDayKeepingKind(task, to);
      const past = due.dueAt && new Date(due.dueAt).getTime() <= Date.now();
      return due.dueAt && !past ? { ...task, dueAt: due.dueAt } : { ...task, dueAt: dayStartIso(to), dueHasTime: false };
    });
  return { ...plan, tasks: [...plan.tasks, ...landed], left: plan.left.filter(kept) };
}

function movedText(tasks: DayTask[], day: string, today: string) {
  const count = tasks.length;
  const late = tasks.filter((task) => passesDeadline(task.deadline, day)).length;
  const next = nextDayChoice(today);
  const where = day === today ? "today" : day === next.day ? next.inSentence : shortDay(day);
  if (count === 1) return `Moved to ${where}${late ? ", after its deadline" : ""}`;
  return `Moved ${count} tasks to ${where}${late ? `, ${late} after ${late === 1 ? "its deadline" : "their deadlines"}` : ""}`;
}

function TaskName({ task, className }: { task: DayTask; className?: string }) {
  return (
    <Link
      href={taskPanelHref(task.id)}
      className={cn(
        "ease-power3-out focus-visible:ring-ring/60 min-w-0 truncate rounded-[3px] transition-colors duration-150 outline-none focus-visible:ring-2",
        task.completedAt ? "text-subtle line-through decoration-white/25" : "text-foreground hover:text-soft",
        className,
      )}
    >
      {task.title}
    </Link>
  );
}

function DayDeadline({ deadline }: { deadline: DeadlineState }) {
  return (
    <>
      <TaskDeadline deadline={deadline} words="always" className="text-[12px] max-md:hidden" />
      <TaskDeadline deadline={deadline} className="text-[12px] md:hidden" />
    </>
  );
}

function PlanRow({ row, now, onToggle }: { row: DayRow; now: number; onToggle: (task: DayTask) => void }) {
  const followUp = row.task ? followUpLabel(row.task) : null;
  const deadline = row.task && !row.task.completedAt ? deadlineState(row.task, now) : null;
  const meta = row.meeting
    ? meetingLength(row.meeting.start, row.meeting.end)
    : row.task.completedAt
      ? null
      : [followUp ? null : row.task.companyName, row.task.workspaceName].filter(Boolean).join(" · ");
  return (
    <li className="border-border grid min-h-9 grid-cols-[calc(4.75rem-26px)_16px_minmax(0,1fr)_auto] items-center gap-x-2.5 border-t text-[14px] leading-[1.3] [@media(pointer:coarse)]:min-h-11">
      <span className="text-subtle text-[13px] tabular-nums">{row.clock}</span>
      {row.meeting ? (
        <>
          <CalendarIcon aria-hidden className="text-subtle size-3.5 justify-self-center" />
          <Link
            href={row.meeting.href}
            className={cn("ease-power3-out hover:text-soft focus-visible:ring-ring/60 min-w-0 truncate rounded-[3px] transition-colors duration-150 outline-none focus-visible:ring-2", row.past ? "text-subtle" : "text-foreground")}
          >
            {row.meeting.title}
          </Link>
        </>
      ) : (
        <>
          <ReminderTick reminder={row.task} done={Boolean(row.task.completedAt)} large={false} className="mt-0" disabled={!row.task.canChange} onToggle={() => onToggle(row.task)} />
          <TaskName task={row.task} />
        </>
      )}
      <span className="flex items-center gap-2">
        {deadline && <DayDeadline deadline={deadline} />}
        {meta && <span className="caption-style text-subtle max-w-[12em] truncate max-md:hidden">{meta}</span>}
        {followUp && (
          <Tag size="sm" tone="neutral" className="text-[12px] max-md:hidden">
            {followUp}
          </Tag>
        )}
      </span>
    </li>
  );
}

function LeftRow({ task, now, choices, onToggle, onMove }: { task: DayTask; now: number; choices: { day: string; label: string }[]; onToggle: (task: DayTask) => void; onMove: (day: string) => void }) {
  const deadline = deadlineState(task, now);
  return (
    <li className="border-border flex min-h-[38px] items-center gap-2.5 border-t text-[14px] leading-[1.3] [@media(pointer:coarse)]:min-h-11">
      <ReminderTick reminder={task} done={false} large={false} className="mt-0" disabled={!task.canChange} onToggle={() => onToggle(task)} />
      <TaskName task={task} className="flex-1" />
      {deadline && <DayDeadline deadline={deadline} />}
      {task.canChange && (
        <>
          <span className="flex max-md:hidden [@media(pointer:coarse)]:gap-1">
            {choices.map((choice) => (
              <Button key={choice.day} variant="ghost" size="sm" className="h-7 px-2 py-0 [@media(pointer:coarse)]:h-11" aria-label={`Move “${task.title}” to ${choice.label}`} onClick={() => onMove(choice.day)}>
                {choice.label}
              </Button>
            ))}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="hit md:hidden" aria-label={`Move “${task.title}”`}>
                <MoreIcon aria-hidden className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {choices.map((choice) => (
                <DropdownMenuItem key={choice.day} onSelect={() => onMove(choice.day)}>
                  {choice.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
    </li>
  );
}

export default function DayPlan({ day, showTasks, active, aside }: { day: string; showTasks: boolean; active: boolean; aside: ReactNode }) {
  const name = useId();
  const today = useToday();
  const isToday = today === day;
  const [plan, setPlan] = useState<Plan | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [all, setAll] = useState(false);
  const loads = useRef(0);
  const writing = useRef(0);
  const folded = useSyncExternalStore(subscribeFolded, readFolded, () => false);
  const stamp = useCompaniesStore((state) => state.daysStamp);
  const touch = useCompaniesStore((state) => state.touchDays);

  const load = useCallback(() => {
    const id = (loads.current += 1);
    const settle = (found: Plan | null) => {
      if (id !== loads.current || writing.current > 0) return;
      setUnread(!found);
      if (!found) return;
      setPlan(found);
      setNow(Date.now());
    };
    docsData()
      .dayOn(day)
      .then(settle, () => settle(null));
  }, [day]);

  useEffect(() => {
    load();
  }, [load, isToday]);

  useEffect(() => {
    if (stamp.count > 0 && stamp.by !== name) load();
  }, [stamp, load, name]);

  useEffect(() => {
    if (!isToday && !active) return;
    const seen = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("focus", seen);
    return () => {
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("focus", seen);
    };
  }, [isToday, active, load]);

  useEffect(() => {
    if (!isToday) return;
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => window.clearInterval(timer);
  }, [isToday]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast((current) => (current?.id === toast.id ? null : current)), TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

  async function write<T>(run: () => Promise<T>): Promise<T | null> {
    writing.current += 1;
    loads.current += 1;
    setError(null);
    const result = await run().catch(() => null);
    writing.current -= 1;
    touch(name);
    if (writing.current === 0) load();
    return result;
  }

  async function toggle(task: DayTask) {
    const done = !task.completedAt;
    const completedAt = done ? new Date().toISOString() : null;
    setPlan((current) => current && changedPlan(current, (item) => (item.id === task.id ? { ...item, completedAt } : item), day, isToday));
    const work = write(() => (done ? completeTaskAction(task.id) : reopenTaskAction(task.id)));
    if (done) {
      const id = Date.now();
      setToast({
        id,
        text: "Marked done",
        undo: () => {
          setToast(null);
          void work.then((result) => {
            if (result && !result.error) void toggle({ ...task, completedAt });
          });
        },
      });
    } else setToast(null);
    const result = await work;
    if (!result || result.error) {
      setError(result?.error ?? (done ? TICK_FAILED : UNDO_FAILED));
      setToast(null);
    }
  }

  async function undoMove(work: Promise<MovedTask[]>) {
    setToast(null);
    const moved = await work;
    if (moved.length === 0) return;
    const result = await write(() => undoTaskDaysAction(moved));
    if (!result || result.error) setError(result?.error ?? UNDO_FAILED);
  }

  async function move(tasks: DayTask[], to: string) {
    const moving = tasks.filter((task) => task.canChange).slice(0, MOVE_DAY_LIMIT);
    const ids = moving.map((task) => task.id);
    if (ids.length === 0) return;
    setPlan((current) => current && movedLocally(current, new Set(ids), day, to));
    const asked = write(() => moveTasksToDayAction(ids, to));
    const work = asked.then((result) => (result && !result.error && "moved" in result ? result.moved : []));
    const id = Date.now();
    const drop = () => setToast((current) => (current?.id === id ? null : current));
    setToast({ id, text: movedText(moving, to, today), undo: () => void undoMove(work) });
    const result = await asked;
    if (!result || "error" in result) {
      drop();
      setError((result && "error" in result && result.error) || MOVE_FAILED);
      return;
    }
    if (result.moved.length === 0) drop();
    if (result.failed === 0) return;
    setError(result.reason ?? `Couldn't move ${result.failed === 1 ? "1 task" : `${result.failed} tasks`}. Try again.`);
  }

  function act(event: MouseEvent) {
    event.stopPropagation();
  }

  const view = plan ? dayView({ day, meetings: plan.meetings, tasks: showTasks ? plan.tasks : [], left: showTasks ? plan.left : [], now }) : null;
  const empty = !view || (view.rows.length === 0 && !view.left);
  const next = nextDayChoice(today || day);
  const open = !folded;
  const long = Boolean(view?.left && view.left.tasks.length > LEFT_FULL);
  const listed = view?.left ? (long && !all ? view.left.tasks.slice(0, LEFT_SHOWN) : view.left.tasks) : [];

  return (
    <div className="mt-3 mb-7 flex flex-col" onClick={act} data-day-plan={day}>
      <div className="text-subtle flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-5">
        {!empty && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => saveFolded(open)}
            className="hit ease-power3-out hover:text-foreground focus-visible:ring-ring/60 relative -mx-1 flex cursor-pointer items-center gap-2 rounded-md px-1 transition-colors duration-150 outline-none focus-visible:ring-2"
          >
            {view.heading}
            <ChevronRightIcon aria-hidden className={cn("ease-power3-out size-3 transition-transform duration-150", open && "rotate-90")} />
          </button>
        )}
        {unread && !plan && (
          <span role="alert" className="flex items-center gap-2">
            Couldn&apos;t load your day.
            <Button variant="secondary" size="sm" className="hit h-6 py-0" onClick={() => load()}>
              Try again
            </Button>
          </span>
        )}
        {aside}
      </div>
      {error && (
        <p role="alert" className="caption-style text-danger pb-2">
          {error}
        </p>
      )}
      {open && view?.left && (
        <section aria-label={view.left.heading} className="mb-3 rounded-[10px] bg-white/[0.03] py-1 pr-1.5 pl-3">
          <div className="flex min-h-[38px] items-center gap-2.5 [@media(pointer:coarse)]:min-h-11">
            <span className="text-soft min-w-0 flex-1 text-[13px]">{view.left.heading}</span>
            {view.left.tasks.some((task) => task.canChange) && (
              <Button variant="secondary" size="sm" className="hit h-7 py-0" onClick={() => void move(view.left!.tasks, view.left!.moveTo.day)}>
                {view.left.moveTo.label}
              </Button>
            )}
          </div>
          <ul className="flex flex-col">
            {listed.map((task) => (
              <LeftRow
                key={task.id}
                task={task}
                now={now}
                choices={[{ day: today, label: "Today" }, { day: next.day, label: next.label }].filter((choice) => plan?.left.some((item) => item.id === task.id) || choice.day !== today)}
                onToggle={(item) => void toggle(item)}
                onMove={(to) => void move([task], to)}
              />
            ))}
          </ul>
          {long && (
            <div className="border-border border-t py-1">
              <Button variant="ghost" size="sm" className="hit -ml-2 h-7 px-2 py-0" aria-expanded={all} onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show all ${view.left.tasks.length}`}
              </Button>
            </div>
          )}
        </section>
      )}
      {open && view && view.rows.length > 0 && (
        <ul className="flex flex-col">
          {view.rows.map((row) => (
            <PlanRow key={row.key} row={row} now={now} onToggle={(task) => void toggle(task)} />
          ))}
        </ul>
      )}
      {toast && <UndoToast text={toast.text} onUndo={toast.undo} />}
    </div>
  );
}
