"use client";

import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import ConfirmDialog from "@/components/_ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/_ui/dropdown-menu";
import FilterChip from "@/components/_ui/filter-chip";
import { Input } from "@/components/_ui/input";
import { Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { MemberAvatar, type AssignableMember } from "@/components/crm/assignee-picker";
import { canChangeTaskAs } from "@/components/crm/task-fields";
import { TagChip } from "@/components/crm/tags";
import { TaskRunBadgeMark } from "@/components/crm/task-run-chip";
import type { Viewer } from "@/components/crm/viewer";
import {
  addTaskColumnAction,
  moveTaskColumnAction,
  moveTaskToColumnAction,
  removeTaskColumnAction,
  renameTaskColumnAction,
  type ColumnsResult,
  type MoveResult,
} from "@/app/(crm)/tasks/board";
import { DONE_COLUMN } from "@/lib/crm/task-status";
import { taskDueLabel, taskDueState } from "@/lib/crm/task-views";
import type { Task, TaskBoardColumn } from "@/lib/crm/types";
import { startPointerGesture, type GestureResult } from "@/lib/pointer-gesture";
import { cn } from "@/lib/utils";
import TaskIcon from "@/public/assets/images/docs/check-square.svg";
import UsersIcon from "@/public/assets/images/companies/sidebar/users.svg";
import MoreIcon from "@/public/assets/images/_common/more.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";

const DUE_CHIP = {
  overdue: "bg-danger/12 text-danger",
  today: "bg-warning/12 text-warning",
  later: "bg-surface-raised text-soft",
  none: "",
} as const;

const COLUMN_LIMIT = 20;

export type TaskBoardHandlers = {
  open: (task: Task) => void;
  complete: (task: Task) => void;
  undoDone: (id: string) => boolean;
};

type BoardSlot = { id: string; name: string; column: TaskBoardColumn | null };

function naturalColumn(task: Task, done: Set<string>, known: Set<string>, todo: string): string {
  if (done.has(task.id) || task.completedAt) return DONE_COLUMN;
  return known.has(task.columnId) ? task.columnId : todo;
}

export function moveFailed(title: string) {
  return `Couldn't move ${title}. Try again.`;
}

export function moveError(title: string, result: { error?: string; shown?: boolean }) {
  return result.shown && result.error ? result.error : moveFailed(title);
}

function unusedColumnName(columns: TaskBoardColumn[]) {
  const names = new Set(columns.map((column) => column.name.trim().toLowerCase()));
  if (!names.has("new column")) return "New column";
  for (let count = 2; count < 50; count += 1) {
    const candidate = `New column ${count}`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
  return "New column";
}

export default function TaskBoard({
  tasks,
  columns: givenColumns,
  done,
  viewer,
  members,
  companyTags,
  now,
  more,
  handlers,
}: {
  tasks: Task[];
  columns: TaskBoardColumn[];
  done: Set<string>;
  viewer: Viewer;
  members: AssignableMember[];
  companyTags: Record<string, string[]>;
  now: number;
  more: { open: boolean; done: boolean };
  handlers: TaskBoardHandlers;
}) {
  const router = useRouter();
  const [columns, setColumns] = useState(givenColumns);
  const [seenColumns, setSeenColumns] = useState(givenColumns);
  if (seenColumns !== givenColumns) {
    setSeenColumns(givenColumns);
    setColumns(givenColumns);
  }
  const [pending, setPending] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<string | null>(null);
  const [phoneColumn, setPhoneColumn] = useState<string | null>(null);
  const [moving, setMoving] = useState<Task | null>(null);
  const [namingId, setNamingId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<TaskBoardColumn | null>(null);
  const [busy, setBusy] = useState(false);
  const dragging = useRef(false);
  const boardRef = useRef<HTMLDivElement>(null);

  const todo = columns.find((column) => column.kind === "todo") ?? columns[0];
  const todoId = todo?.id ?? "";
  const slots: BoardSlot[] = [...columns.map((column) => ({ id: column.id, name: column.name, column })), { id: DONE_COLUMN, name: "Done", column: null }];
  const known = new Set(columns.map((column) => column.id));
  const shownPhone = phoneColumn && slots.some((slot) => slot.id === phoneColumn) ? phoneColumn : todoId;

  const columnOf = (task: Task) => pending[task.id] ?? naturalColumn(task, done, known, todoId);
  const canChange = (task: Task) => canChangeTaskAs(viewer, task);
  const byColumn = new Map<string, Task[]>(slots.map((slot) => [slot.id, []]));
  for (const task of tasks) byColumn.get(columnOf(task))?.push(task);
  byColumn.set(DONE_COLUMN, doneOrder(byColumn.get(DONE_COLUMN) ?? []));

  const [seen, setSeen] = useState({ tasks, done });
  if (seen.tasks !== tasks || seen.done !== done) {
    setSeen({ tasks, done });
    const kept = Object.entries(pending).filter(([id, column]) => {
      const task = tasks.find((item) => item.id === id);
      return task && naturalColumn(task, done, known, todoId) !== column;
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

  function saveColumn(task: Task, columnId: string, reopen = false) {
    setPending((current) => ({ ...current, [task.id]: columnId }));
    void moveTaskToColumnAction(task.id, columnId, { reopen })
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

  function moveTo(task: Task, target: string) {
    const from = columnOf(task);
    if (from === target || !canChange(task)) return;
    setError(null);
    if (target === DONE_COLUMN) {
      forget(task.id);
      handlers.complete(task);
      return;
    }
    if (from === DONE_COLUMN && done.has(task.id) && !task.completedAt && handlers.undoDone(task.id)) {
      if (target !== task.columnId) saveColumn(task, target, true);
      return;
    }
    saveColumn(task, target, from === DONE_COLUMN);
  }

  async function changeColumns(run: () => Promise<ColumnsResult>, failed: string) {
    setBusy(true);
    setError(null);
    const result = await run().catch((): ColumnsResult => ({ error: failed }));
    setBusy(false);
    if (result.error || !result.columns) {
      setError(result.error ?? failed);
      router.refresh();
      return null;
    }
    setColumns(result.columns);
    router.refresh();
    return result.columns;
  }

  async function addColumn() {
    if (busy || columns.length >= COLUMN_LIMIT) return;
    const name = unusedColumnName(columns);
    const saved = await changeColumns(() => addTaskColumnAction(name), "Couldn't add the column. Try again.");
    const created = saved?.find((column) => column.name === name);
    if (created) {
      setPhoneColumn(created.id);
      setNamingId(created.id);
    }
  }

  function renameColumn(column: TaskBoardColumn, value: string) {
    setNamingId(null);
    const name = value.trim().replace(/\s+/g, " ");
    if (!name || name === column.name) return;
    setColumns((current) => current.map((item) => (item.id === column.id ? { ...item, name } : item)));
    void changeColumns(() => renameTaskColumnAction(column.id, name), "Couldn't rename the column. Try again.").then((saved) => {
      if (!saved) setColumns((current) => current.map((item) => (item.id === column.id ? { ...item, name: column.name } : item)));
    });
  }

  function shiftColumn(column: TaskBoardColumn, direction: -1 | 1) {
    const from = columns.findIndex((item) => item.id === column.id);
    const to = from + direction;
    if (column.kind === "todo" || from < 0 || to < 1 || to >= columns.length) return;
    const previous = columns;
    const next = columns.slice();
    [next[from], next[to]] = [next[to], next[from]];
    setColumns(next);
    void changeColumns(() => moveTaskColumnAction(column.id, to), "Couldn't move the column. Try again.").then((saved) => {
      if (!saved) setColumns(previous);
    });
  }

  function removeColumn(column: TaskBoardColumn) {
    const previous = columns;
    setColumns((current) => current.filter((item) => item.id !== column.id));
    if (shownPhone === column.id) setPhoneColumn(todoId);
    void changeColumns(() => removeTaskColumnAction(column.id), "Couldn't remove the column. Try again.").then((saved) => {
      if (!saved) setColumns(previous);
    });
  }

  function columnAt(clientX: number, clientY: number): string | null {
    const area = boardRef.current?.getBoundingClientRect();
    if (!area || clientX < area.left || clientX > area.right || clientY < area.top || clientY > area.bottom) return null;
    for (const node of document.querySelectorAll<HTMLElement>("[data-task-drop]")) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return node.dataset.taskDrop ?? null;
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
    const index = slots.findIndex((slot) => slot.id === columnOf(task));
    const target = slots[index + direction];
    if (!target) return;
    moveTo(task, target.id);
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-board-card][data-task-id="${task.id}"]`)?.focus());
  }

  const count = (column: string) => byColumn.get(column)?.length ?? 0;
  const phoneSlot = slots.find((slot) => slot.id === shownPhone) ?? null;

  const card = (task: Task, column: string, desktop: boolean) => (
    <BoardTaskCard
      key={task.id}
      task={task}
      finished={column === DONE_COLUMN}
      desktop={desktop}
      viewer={viewer}
      members={members}
      tags={task.companyId ? (companyTags[task.companyId] ?? []) : []}
      now={now}
      readOnly={!canChange(task)}
      dragging={dragId === task.id}
      onPointerDown={(event) => (desktop ? beginDrag(event, task) : pressPhoneCard(event, task))}
      onKeyDown={(event) => onCardKey(event, task)}
    />
  );

  const nameField = (column: TaskBoardColumn) => (
    <Input
      aria-label={`${column.name} name`}
      autoFocus
      defaultValue={column.name}
      maxLength={60}
      className="h-8"
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") setNamingId(null);
      }}
      onBlur={(event) => renameColumn(column, event.target.value)}
    />
  );

  const columnMenu = (column: TaskBoardColumn) => {
    const index = columns.findIndex((item) => item.id === column.id);
    return (
      <ColumnMenu
        column={column}
        disabled={busy}
        canMoveLeft={column.kind !== "todo" && index > 1}
        canMoveRight={column.kind !== "todo" && index < columns.length - 1}
        onRename={() => setNamingId(column.id)}
        onMove={(direction) => shiftColumn(column, direction)}
        onRemove={() => setRemoving(column)}
      />
    );
  };

  const addButton = (phone: boolean) => (
    <Button
      variant="ghost"
      size="sm"
      disabled={busy || columns.length >= COLUMN_LIMIT}
      onClick={() => void addColumn()}
      className={cn("hit shrink-0 gap-1.5 font-normal", phone ? "h-8 px-2.5 text-[13px]" : "h-9 self-start border border-dashed border-white/10 text-[13px]")}
    >
      <PlusIcon aria-hidden className="size-3" />
      Add column
    </Button>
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
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto overscroll-x-contain px-3 pt-3 pb-2.5">
          <div role="tablist" aria-label="Columns" className="flex shrink-0 gap-1">
            {slots.map((slot) => (
              <FilterChip
                key={slot.id}
                role="tab"
                aria-selected={slot.id === shownPhone}
                active={slot.id === shownPhone}
                count={count(slot.id)}
                onClick={() => setPhoneColumn(slot.id)}
                className="hit max-w-none shrink-0"
              >
                {slot.name}
              </FilterChip>
            ))}
          </div>
          {addButton(true)}
        </div>
        <section role="tabpanel" aria-label={phoneSlot?.name ?? ""} className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain px-3 pb-24">
          {phoneSlot?.column && (
            <div className="flex min-h-8 items-center gap-2 px-1">
              {namingId === phoneSlot.column.id ? (
                nameField(phoneSlot.column)
              ) : (
                <>
                  <h2 className="min-w-0 flex-1 truncate text-[14px] leading-5">{phoneSlot.name}</h2>
                  {columnMenu(phoneSlot.column)}
                </>
              )}
            </div>
          )}
          {(byColumn.get(shownPhone) ?? []).map((task) => card(task, shownPhone, false))}
          {count(shownPhone) === 0 && <p className="caption-style text-subtle px-1 py-3">{shownPhone === DONE_COLUMN ? "Nothing done in the last 14 days" : "No tasks"}</p>}
        </section>
      </div>
      <div
        ref={boardRef}
        className="hidden min-h-0 flex-1 items-stretch gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain bg-[radial-gradient(rgb(255_255_255/0.06)_1px,transparent_1px)] bg-size-[16px_16px] bg-position-[8px_8px] px-4 pt-3 pb-4 md:flex"
      >
        {slots.map((slot) => {
          const cards = byColumn.get(slot.id) ?? [];
          const column = slot.column;
          return (
            <section
              key={slot.id}
              data-task-drop={slot.id}
              data-task-column={slot.id}
              aria-label={slot.name}
              className={cn(
                "border-sidebar-border bg-sidebar-accent flex max-h-full min-h-0 max-w-80 min-w-56 flex-1 shrink-0 flex-col gap-1.5 rounded-xl border p-1.5 select-none transition-colors duration-150",
                dragId && dropColumn === slot.id && "bg-white/[0.03] ring-1 ring-white/25",
              )}
            >
              <div className="flex min-h-7 min-w-0 items-center gap-2 px-1.5 pt-1 pb-0.5">
                {column && namingId === column.id ? (
                  nameField(column)
                ) : (
                  <>
                    <h2 className="min-w-0 truncate text-[14px] leading-5">
                      {column ? (
                        <button
                          type="button"
                          className="max-w-full truncate rounded-sm border-0 bg-transparent p-0 text-left font-normal text-inherit focus-visible:ring-2 focus-visible:ring-ring/60"
                          title="Double-click to rename"
                          onDoubleClick={() => setNamingId(column.id)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === "F2") {
                              event.preventDefault();
                              setNamingId(column.id);
                            }
                          }}
                        >
                          {slot.name}
                        </button>
                      ) : (
                        slot.name
                      )}
                    </h2>
                    <span className="caption-style text-faint tabular-nums">{cards.length}</span>
                    {column ? <span className="ml-auto flex">{columnMenu(column)}</span> : <span className="caption-style text-subtle ml-auto">Last 14 days</span>}
                  </>
                )}
              </div>
              <div className="flex min-h-8 flex-col gap-1.5 overflow-y-auto overscroll-y-contain">{cards.map((task) => card(task, slot.id, true))}</div>
            </section>
          );
        })}
        {addButton(false)}
      </div>
      <Sheet open={moving !== null} onOpenChange={(next) => !next && setMoving(null)}>
        <SheetContent side="bottom">
          <SheetHeader>
            <SheetTitle className="truncate">Move {moving?.title ?? ""}</SheetTitle>
            <SheetDescription className="sr-only">Pick a column</SheetDescription>
            <SheetCloseButton />
          </SheetHeader>
          <div className="flex max-h-[70dvh] flex-col gap-0.5 overflow-y-auto p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {slots.map((slot) => {
              const current = moving ? columnOf(moving) === slot.id : false;
              return (
                <Button
                  key={slot.id}
                  variant="item"
                  size="md"
                  disabled={current}
                  aria-current={current ? "true" : undefined}
                  onClick={() => {
                    if (moving) moveTo(moving, slot.id);
                    setMoving(null);
                  }}
                  className="hit h-11 items-center justify-between"
                >
                  <span className="truncate">{slot.name}</span>
                  {current && <span className="caption-style text-subtle">Current</span>}
                </Button>
              );
            })}
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(next) => !next && setRemoving(null)}
        title={`Remove ${removing?.name ?? "this column"}?`}
        description={`Its tasks move to ${todo?.name ?? "To do"}, for everyone in this workspace.`}
        confirmLabel="Remove"
        onConfirm={() => {
          if (removing) removeColumn(removing);
        }}
      />
    </div>
  );
}

function ColumnMenu({
  column,
  disabled,
  canMoveLeft,
  canMoveRight,
  onRename,
  onMove,
  onRemove,
}: {
  column: TaskBoardColumn;
  disabled: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onRename: () => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}) {
  const fixedFirst = column.kind === "todo";
  const keeps = column.kind === "doing" || column.kind === "waiting";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" disabled={disabled} aria-label={`${column.name} options`} className="hit shrink-0 data-[state=open]:bg-white/6">
          <MoreIcon aria-hidden className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
        <DropdownMenuItem disabled={!canMoveLeft} disabledReason={fixedFirst ? "To do stays first." : undefined} onSelect={() => onMove(-1)}>
          Move left
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!canMoveRight} onSelect={() => onMove(1)}>
          Move right
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={column.kind !== "custom"}
          disabledReason={fixedFirst ? "New tasks start here." : keeps ? "Orbit Agent uses this column." : undefined}
          onSelect={onRemove}
          className="text-danger"
        >
          Remove
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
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
  finished,
  desktop,
  viewer,
  members,
  tags,
  now,
  readOnly,
  dragging,
  onPointerDown,
  onKeyDown,
}: {
  task: Task;
  finished: boolean;
  desktop: boolean;
  viewer: Viewer;
  members: AssignableMember[];
  tags: string[];
  now: number;
  readOnly: boolean;
  dragging: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  const agent = finished ? null : (task.withAgent ?? null);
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
        {agent && (
          <span className="ml-auto inline-flex">
            <TaskRunBadgeMark agent={agent} viewerId={viewer.id} />
          </span>
        )}
        {owner && (
          <span className={cn("inline-flex", !agent && "ml-auto")} title={agent ? `Orbit Agent for ${agent.forName ?? owner.name}` : `Assignee: ${owner.name}`}>
            <MemberAvatar member={owner} viewerId={viewer.id} size="xs" />
            <span className="sr-only">Assignee: {owner.name}</span>
          </span>
        )}
      </span>
    </div>
  );
}
