"use client";

import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import FilterChip from "@/components/_ui/filter-chip";
import { Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { MemberAvatar, type AssignableMember } from "@/components/crm/assignee-picker";
import { canChangeTaskAs } from "@/components/crm/task-fields";
import { TagChip } from "@/components/crm/tags";
import { TaskRunBadgeMark } from "@/components/crm/task-run-chip";
import type { TaskRunBadge } from "@/lib/assistant/task-run";
import type { Viewer } from "@/components/crm/viewer";
import { setTaskStatusAction, type MoveResult } from "@/app/(crm)/tasks/board";
import { TASK_COLUMNS, type TaskColumn } from "@/lib/crm/task-status";
import { taskDueLabel, taskDueState } from "@/lib/crm/task-views";
import type { Task, TaskStatus } from "@/lib/crm/types";
import { startPointerGesture, type GestureResult } from "@/lib/pointer-gesture";
import { cn } from "@/lib/utils";
import TaskIcon from "@/public/assets/images/docs/check-square.svg";
import UsersIcon from "@/public/assets/images/companies/sidebar/users.svg";

const DUE_CHIP = {
  overdue: "bg-danger/12 text-danger",
  today: "bg-warning/12 text-warning",
  later: "bg-surface-raised text-soft",
  none: "",
} as const;

export type TaskBoardHandlers = {
  open: (task: Task) => void;
  complete: (task: Task) => void;
  undoDone: (id: string) => boolean;
};

function naturalColumn(task: Task, done: Set<string>): TaskColumn {
  if (done.has(task.id) || task.completedAt) return "done";
  return task.status;
}

export function moveFailed(title: string) {
  return `Couldn't move ${title}. Try again.`;
}

export function moveError(title: string, result: { error?: string; shown?: boolean }) {
  return result.shown && result.error ? result.error : moveFailed(title);
}

export default function TaskBoard({
  tasks,
  done,
  viewer,
  members,
  companyTags,
  now,
  more,
  handlers,
  agentRuns = {},
}: {
  tasks: Task[];
  done: Set<string>;
  viewer: Viewer;
  members: AssignableMember[];
  companyTags: Record<string, string[]>;
  now: number;
  more: { open: boolean; done: boolean };
  handlers: TaskBoardHandlers;
  agentRuns?: Record<string, TaskRunBadge>;
}) {
  const router = useRouter();
  const [pending, setPending] = useState<Record<string, TaskColumn>>({});
  const [error, setError] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<TaskColumn | null>(null);
  const [phoneColumn, setPhoneColumn] = useState<TaskColumn>("todo");
  const [moving, setMoving] = useState<Task | null>(null);
  const dragging = useRef(false);
  const boardRef = useRef<HTMLDivElement>(null);

  const columnOf = (task: Task) => pending[task.id] ?? naturalColumn(task, done);
  const canChange = (task: Task) => canChangeTaskAs(viewer, task);
  const byColumn = new Map<TaskColumn, Task[]>(TASK_COLUMNS.map((column) => [column.id, []]));
  for (const task of tasks) byColumn.get(columnOf(task))?.push(task);
  byColumn.set("done", doneOrder(byColumn.get("done") ?? []));

  const [seen, setSeen] = useState({ tasks, done });
  if (seen.tasks !== tasks || seen.done !== done) {
    setSeen({ tasks, done });
    const kept = Object.entries(pending).filter(([id, column]) => {
      const task = tasks.find((item) => item.id === id);
      return task && naturalColumn(task, done) !== column;
    });
    if (kept.length !== Object.keys(pending).length) setPending(Object.fromEntries(kept));
  }

  function forget(id: string) {
    setPending((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  function saveStatus(task: Task, status: TaskStatus, reopen = false) {
    setPending((current) => ({ ...current, [task.id]: status }));
    void setTaskStatusAction(task.id, status, { reopen })
      .catch((): MoveResult => ({ error: moveFailed(task.title) }))
      .then((result: MoveResult) => {
        if (result.error) {
          forget(task.id);
          setError(moveError(task.title, result));
          if (result.shown) router.refresh();
          return;
        }
        router.refresh();
      });
  }

  function moveTo(task: Task, target: TaskColumn) {
    const from = columnOf(task);
    if (from === target || !canChange(task)) return;
    setError(null);
    if (target === "done") {
      forget(task.id);
      handlers.complete(task);
      return;
    }
    if (from === "done" && done.has(task.id) && !task.completedAt && handlers.undoDone(task.id)) {
      if (target !== task.status) saveStatus(task, target, true);
      return;
    }
    saveStatus(task, target, from === "done");
  }

  function columnAt(clientX: number, clientY: number): TaskColumn | null {
    const area = boardRef.current?.getBoundingClientRect();
    if (!area || clientX < area.left || clientX > area.right || clientY < area.top || clientY > area.bottom) return null;
    for (const node of document.querySelectorAll<HTMLElement>("[data-task-drop]")) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return (node.dataset.taskDrop as TaskColumn) ?? null;
      }
    }
    return null;
  }

  function beginDrag(event: ReactPointerEvent<HTMLElement>, task: Task) {
    if (event.button !== 0 || dragging.current) return;
    if (!canChange(task)) {
      const opening = task;
      startPointerGesture(event, {
        start() {},
        move() {},
        end(result) {
          if (result === "tap") handlers.open(opening);
        },
      });
      return;
    }
    let lastX = event.clientX;
    let lastY = event.clientY;
    let frame = 0;
    function tick() {
      if (!dragging.current) return;
      const board = boardRef.current;
      if (board) {
        const rect = board.getBoundingClientRect();
        if (lastX > rect.right - 56) board.scrollLeft += 18;
        else if (lastX < rect.left + 56) board.scrollLeft -= 18;
      }
      setDropColumn(columnAt(lastX, lastY));
      frame = window.requestAnimationFrame(tick);
    }
    function finish(result: GestureResult) {
      window.cancelAnimationFrame(frame);
      dragging.current = false;
      setDragId(null);
      setDropColumn(null);
      if (result === "tap") {
        handlers.open(task);
        return;
      }
      if (result !== "drop") return;
      const target = columnAt(lastX, lastY);
      if (target) moveTo(task, target);
    }
    startPointerGesture(event, {
      start() {
        dragging.current = true;
        setDragId(task.id);
        frame = window.requestAnimationFrame(tick);
      },
      move(clientX, clientY) {
        lastX = clientX;
        lastY = clientY;
      },
      end: finish,
    });
  }

  function pressPhoneCard(event: ReactPointerEvent<HTMLElement>, task: Task) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    let held = false;
    startPointerGesture(
      event,
      {
        start() {
          held = true;
          if (canChange(task)) setMoving(task);
        },
        move() {},
        end(result) {
          if (result === "tap" && !held) handlers.open(task);
        },
      },
      { touchTarget: event.target },
    );
  }

  function onCardKey(event: ReactKeyboardEvent<HTMLElement>, task: Task) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handlers.open(task);
      return;
    }
    const card = event.currentTarget;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusInColumn(card, event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const direction = event.key === "ArrowLeft" ? -1 : 1;
    if (!event.shiftKey) {
      focusAcross(card, direction);
      return;
    }
    const index = TASK_COLUMNS.findIndex((column) => column.id === columnOf(task));
    const target = TASK_COLUMNS[index + direction];
    if (!target) return;
    moveTo(task, target.id);
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-board-card][data-task-id="${task.id}"]`)?.focus());
  }

  const count = (column: TaskColumn) => byColumn.get(column)?.length ?? 0;
  const phoneLabel = TASK_COLUMNS.find((column) => column.id === phoneColumn)?.label ?? "";

  const card = (task: Task, column: TaskColumn, desktop: boolean) => (
    <BoardTaskCard
      key={task.id}
      task={task}
      column={column}
      desktop={desktop}
      viewer={viewer}
      members={members}
      tags={task.companyId ? (companyTags[task.companyId] ?? []) : []}
      now={now}
      readOnly={!canChange(task)}
      run={agentRuns[task.id] ?? null}
      dragging={dragId === task.id}
      onPointerDown={(event) => (desktop ? beginDrag(event, task) : pressPhoneCard(event, task))}
      onKeyDown={(event) => onCardKey(event, task)}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(error || more.open || more.done) && (
        <div className="flex flex-col gap-1 px-4 pt-3">
          {error && (
            <p role="alert" className="caption-style text-danger">
              {error}
            </p>
          )}
          {more.open && <p className="caption-style text-subtle">Showing your first 500 open tasks.</p>}
          {more.done && <p className="caption-style text-subtle">Showing the last 200 done.</p>}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col md:hidden">
        <div role="tablist" aria-label="Columns" className="flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain px-3 pt-3 pb-2.5">
          {TASK_COLUMNS.map((column) => (
            <FilterChip
              key={column.id}
              role="tab"
              aria-selected={column.id === phoneColumn}
              active={column.id === phoneColumn}
              count={count(column.id)}
              onClick={() => setPhoneColumn(column.id)}
              className="hit max-w-none shrink-0"
            >
              {column.label}
            </FilterChip>
          ))}
        </div>
        <section role="tabpanel" aria-label={phoneLabel} className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain px-3 pb-24">
          {(byColumn.get(phoneColumn) ?? []).map((task) => card(task, phoneColumn, false))}
          {count(phoneColumn) === 0 && <p className="caption-style text-subtle px-1 py-3">{phoneColumn === "done" ? "Nothing done in the last 14 days" : "No tasks"}</p>}
        </section>
      </div>
      <div
        ref={boardRef}
        className="hidden min-h-0 flex-1 items-stretch gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain bg-[radial-gradient(rgb(255_255_255/0.06)_1px,transparent_1px)] bg-size-[16px_16px] bg-position-[8px_8px] px-4 pt-3 pb-4 md:flex"
      >
        {TASK_COLUMNS.map((column) => {
          const cards = byColumn.get(column.id) ?? [];
          return (
            <section
              key={column.id}
              data-task-drop={column.id}
              data-task-column={column.id}
              aria-label={column.label}
              className={cn(
                "border-sidebar-border bg-sidebar-accent flex max-h-full min-h-0 max-w-80 min-w-56 flex-1 shrink-0 flex-col gap-1.5 rounded-xl border p-1.5 select-none transition-colors duration-150",
                dragId && dropColumn === column.id && "bg-white/[0.03] ring-1 ring-white/25",
              )}
            >
              <h2 className="flex min-w-0 items-center gap-2 px-1.5 pt-1 pb-0.5 text-[14px] leading-5">
                {column.label}
                <span className="caption-style text-faint tabular-nums">{cards.length}</span>
                {column.id === "done" && <span className="caption-style text-subtle ml-auto">Last 14 days</span>}
              </h2>
              <div className="flex min-h-8 flex-col gap-1.5 overflow-y-auto overscroll-y-contain">{cards.map((task) => card(task, column.id, true))}</div>
            </section>
          );
        })}
      </div>
      <Sheet open={moving !== null} onOpenChange={(next) => !next && setMoving(null)}>
        <SheetContent side="bottom">
          <SheetHeader>
            <SheetTitle className="truncate">Move {moving?.title ?? ""}</SheetTitle>
            <SheetDescription className="sr-only">Pick a column</SheetDescription>
            <SheetCloseButton />
          </SheetHeader>
          <div className="flex flex-col gap-0.5 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {TASK_COLUMNS.map((column) => {
              const current = moving ? columnOf(moving) === column.id : false;
              return (
                <Button
                  key={column.id}
                  variant="item"
                  size="md"
                  disabled={current}
                  aria-current={current ? "true" : undefined}
                  onClick={() => {
                    if (moving) moveTo(moving, column.id);
                    setMoving(null);
                  }}
                  className="hit h-11 items-center justify-between"
                >
                  <span>{column.label}</span>
                  {current && <span className="caption-style text-subtle">Current</span>}
                </Button>
              );
            })}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function doneOrder(tasks: Task[]) {
  const at = (task: Task) => (task.completedAt ? Date.parse(task.completedAt) : Number.MAX_SAFE_INTEGER);
  return [...tasks].sort((left, right) => at(right) - at(left) || left.id.localeCompare(right.id));
}

function boardCards(column: Element | null | undefined) {
  return column ? [...column.querySelectorAll<HTMLElement>("[data-board-card]")] : [];
}

function focusInColumn(card: HTMLElement, direction: -1 | 1) {
  const cards = boardCards(card.closest("[data-task-column]"));
  cards[cards.indexOf(card) + direction]?.focus();
}

function focusAcross(card: HTMLElement, direction: -1 | 1) {
  const columns = [...document.querySelectorAll<HTMLElement>("[data-task-column]")];
  const column = card.closest<HTMLElement>("[data-task-column]");
  const position = boardCards(column).indexOf(card);
  for (let index = columns.indexOf(column as HTMLElement) + direction; index >= 0 && index < columns.length; index += direction) {
    const cards = boardCards(columns[index]);
    if (cards.length === 0) continue;
    const next = cards[Math.min(position, cards.length - 1)];
    next.focus();
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
}

function BoardTaskCard({
  task,
  column,
  desktop,
  viewer,
  members,
  tags,
  now,
  readOnly,
  run,
  dragging,
  onPointerDown,
  onKeyDown,
}: {
  task: Task;
  column: TaskColumn;
  desktop: boolean;
  viewer: Viewer;
  members: AssignableMember[];
  tags: string[];
  now: number;
  readOnly: boolean;
  run: TaskRunBadge | null;
  dragging: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  const finished = column === "done";
  const due = task.dueAt && !finished ? taskDueState(task.dueAt, now) : null;
  const owner = task.ownerId ? (members.find((member) => member.id === task.ownerId) ?? { id: task.ownerId, name: task.ownerName ?? "Former member" }) : null;
  const shownTags = tags.slice(0, 3);
  const hidden = tags.length - shownTags.length;
  const meta = task.companyName ?? task.contactName ?? task.opportunityName;
  const label = [task.title, readOnly ? "read only" : null, desktop ? null : readOnly ? null : "Hold to move"].filter(Boolean).join(", ");
  return (
    <div
      data-board-card={desktop ? "" : undefined}
      data-task-id={task.id}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-keyshortcuts={desktop && !readOnly ? "Enter Shift+ArrowLeft Shift+ArrowRight" : "Enter"}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      className={cn(
        "border-border bg-card flex shrink-0 flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left select-none focus-visible:ring-2 focus-visible:ring-ring/60 [-webkit-touch-callout:none]",
        readOnly ? "cursor-pointer" : "cursor-grab",
        dragging && "cursor-grabbing opacity-70",
      )}
    >
      <span className={cn("text-[14px] leading-5 break-words", finished && "text-soft")}>{task.title}</span>
      {meta && <span className="caption-style text-subtle truncate">{meta}</span>}
      {shownTags.length > 0 && (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {shownTags.map((tag) => (
            <TagChip key={tag} name={tag} size="sm" />
          ))}
          {hidden > 0 && (
            <span className="text-faint text-[11px]" title={tags.slice(3).join(", ")}>
              +{hidden}
            </span>
          )}
        </span>
      )}
      <span className="text-subtle flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] leading-4">
        {due && due.kind !== "none" && task.dueAt && (
          <span className={cn("inline-flex h-5 items-center rounded-md px-1.5 whitespace-nowrap", DUE_CHIP[due.kind])} title={due.kind === "overdue" ? "Overdue" : "Due"}>
            {taskDueLabel(task, now)}
          </span>
        )}
        {task.checklist.total > 0 && (
          <span className="inline-flex items-center gap-1 tabular-nums" title="Checklist">
            <TaskIcon aria-hidden className="size-3" />
            {task.checklist.done}/{task.checklist.total}
            <span className="sr-only"> checklist items done</span>
          </span>
        )}
        {readOnly && (
          <span className="inline-flex items-center" title="You're tagged">
            <UsersIcon aria-hidden className="size-3 text-(--tag-blue-text)" />
          </span>
        )}
        {run && (
          <span className="ml-auto inline-flex">
            <TaskRunBadgeMark badge={run} />
          </span>
        )}
        {owner && (
          <span className={cn("inline-flex", !run && "ml-auto")} title={`Assignee: ${owner.name}`}>
            <MemberAvatar member={owner} viewerId={viewer.id} size="xs" />
            <span className="sr-only">Assignee: {owner.name}</span>
          </span>
        )}
      </span>
    </div>
  );
}
