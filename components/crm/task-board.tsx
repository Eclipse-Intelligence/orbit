"use client";

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import ConfirmDialog from "@/components/_ui/confirm-dialog";
import { MemberAvatar, type AssignableMember } from "@/components/crm/assignee-picker";
import {
  BOARD_COLUMN_LIMIT,
  BoardCanvas,
  BoardCardList,
  BoardColumn,
  BoardColumnHeader,
  BoardMoveSheet,
  BoardPhone,
  boardCardKeys,
  pressBoardCard,
} from "@/components/crm/board/board";
import { useCardDrag, useColumnReorder } from "@/components/crm/board/use-board-drag";
import TaskDeadline, { OnDeadline } from "@/components/crm/task-deadline";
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
import { deadlineState } from "@/lib/crm/task-deadline";
import { DONE_COLUMN } from "@/lib/crm/task-status";
import { backLabel, followUpLabel } from "@/lib/crm/task-parking";
import { taskDueLabel, taskDueState } from "@/lib/crm/task-views";
import type { Task, TaskBoardColumn } from "@/lib/crm/types";
import { startPointerGesture } from "@/lib/pointer-gesture";
import { cn } from "@/lib/utils";
import TaskIcon from "@/public/assets/images/docs/check-square.svg";
import UsersIcon from "@/public/assets/images/companies/sidebar/users.svg";
import TrashIcon from "@/public/assets/images/mail/trash.svg";

const DUE_CHIP = {
  overdue: "bg-danger/12 text-danger",
  today: "bg-warning/12 text-warning",
  later: "bg-surface-raised text-soft",
  none: "",
} as const;

const DONE_SUMMARY = "Last 14 days";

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
  const [pending, setPending] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [phoneColumn, setPhoneColumn] = useState<string | null>(null);
  const [moving, setMoving] = useState<Task | null>(null);
  const [namingId, setNamingId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<TaskBoardColumn | null>(null);
  const [busy, setBusy] = useState(false);
  const boardRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef(givenColumns);
  const reorder = useColumnReorder({
    boardRef,
    orderedRef: columnsRef,
    first: 1,
    canStart: () => !namingId && !cardDrag.active(),
    onDrop: commitOrder,
  });
  const cardDrag = useCardDrag({
    boardRef,
    canStart: () => !reorder.active(),
    onTap: (id) => {
      const task = tasks.find((item) => item.id === id);
      if (task) handlers.open(task);
    },
    onDrop: (id, target) => {
      const task = tasks.find((item) => item.id === id);
      if (task) moveTo(task, target);
    },
    holdTouchTarget: true,
  });
  const reordering = reorder.active;
  if (seenColumns !== givenColumns && reorder.dragId === null && !busy) {
    setSeenColumns(givenColumns);
    setColumns(givenColumns);
  }

  useEffect(() => {
    if (!reordering()) columnsRef.current = columns;
  }, [columns, reordering]);

  const shownColumns = reorder.preview ?? columns;
  const todo = columns.find((column) => column.kind === "todo") ?? columns[0];
  const todoId = todo?.id ?? "";
  const slots: BoardSlot[] = [...shownColumns.map((column) => ({ id: column.id, name: column.name, column })), { id: DONE_COLUMN, name: "Done", column: null }];
  const known = new Set(columns.map((column) => column.id));
  const shownPhone = phoneColumn && slots.some((slot) => slot.id === phoneColumn) ? phoneColumn : todoId;

  const naturalOf = (task: Task) => pending[task.id] ?? naturalColumn(task, done, known, todoId);
  const columnOf = (task: Task) => (cardDrag.cardId === task.id && cardDrag.target ? cardDrag.target : naturalOf(task));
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
    const from = naturalOf(task);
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
    columnsRef.current = result.columns;
    setColumns(result.columns);
    router.refresh();
    return result.columns;
  }

  async function insertColumn(index: number) {
    const current = columnsRef.current;
    if (busy || reorder.active() || current.length >= BOARD_COLUMN_LIMIT) return;
    const name = unusedColumnName(current);
    const saved = await changeColumns(() => addTaskColumnAction(name, index), "Couldn't add the column. Try again.");
    const created = saved?.find((column) => column.name === name);
    if (created) setNamingId(created.id);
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

  function commitOrder(next: TaskBoardColumn[], previous: TaskBoardColumn[], columnId: string) {
    const from = previous.findIndex((column) => column.id === columnId);
    const to = next.findIndex((column) => column.id === columnId);
    if (from < 1 || to < 1 || from === to) return;
    columnsRef.current = next;
    setColumns(next);
    void changeColumns(() => moveTaskColumnAction(columnId, to), "Couldn't move the column. Try again.").then((saved) => {
      if (saved) return;
      columnsRef.current = previous;
      setColumns(previous);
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

  function beginDrag(event: ReactPointerEvent<HTMLElement>, task: Task) {
    if (canChange(task)) {
      cardDrag.begin(event, task.id);
      return;
    }
    if (event.button !== 0 || cardDrag.active()) return;
    startPointerGesture(event, {
      start() {},
      move() {},
      end(result) {
        if (result === "tap") handlers.open(task);
      },
    });
  }

  function shiftCard(task: Task, direction: -1 | 1) {
    const index = slots.findIndex((slot) => slot.id === naturalOf(task));
    const target = slots[index + direction];
    if (target) moveTo(task, target.id);
  }

  const count = (column: string) => byColumn.get(column)?.length ?? 0;
  const phoneSlot = slots.find((slot) => slot.id === shownPhone) ?? null;

  const card = (task: Task, column: string, desktop: boolean) => (
    <BoardTaskCard
      key={task.id}
      task={task}
      finished={column === DONE_COLUMN}
      leaving={Boolean(pending[task.id]) && pending[task.id] !== task.columnId}
      desktop={desktop}
      viewer={viewer}
      members={members}
      tags={task.companyId ? (companyTags[task.companyId] ?? []) : []}
      now={now}
      readOnly={!canChange(task)}
      dragging={cardDrag.cardId === task.id}
      onPointerDown={(event) =>
        desktop
          ? beginDrag(event, task)
          : pressBoardCard(event, {
              hold: () => {
                if (canChange(task)) setMoving(task);
              },
              tap: () => handlers.open(task),
            })
      }
      onKeyDown={(event) =>
        desktop
          ? boardCardKeys(event, task.id, { open: () => handlers.open(task), move: (direction) => shiftCard(task, direction) })
          : phoneCardKeys(event, () => handlers.open(task))
      }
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
      <BoardPhone
        label="Columns"
        tabs={slots.map((slot) => ({ id: slot.id, name: slot.name, count: count(slot.id) }))}
        current={phoneSlot && { id: phoneSlot.id, name: phoneSlot.name, count: count(phoneSlot.id) }}
        onPick={setPhoneColumn}
        summary={shownPhone === DONE_COLUMN ? DONE_SUMMARY : undefined}
      >
        {(byColumn.get(shownPhone) ?? []).map((task) => card(task, shownPhone, false))}
        {count(shownPhone) === 0 && <p className="caption-style text-subtle px-1 py-3">{shownPhone === DONE_COLUMN ? "Nothing done in the last 14 days" : "No tasks"}</p>}
      </BoardPhone>
      <BoardCanvas
        ref={boardRef}
        columns={slots}
        noun="column"
        dropId={cardDrag.target}
        reordering={reorder.dragId !== null}
        insertDisabled={busy || columns.length >= BOARD_COLUMN_LIMIT}
        endInsert={false}
        onInsert={(index) => void insertColumn(index)}
      >
        {(slot) => {
          const cards = byColumn.get(slot.id) ?? [];
          const column = slot.column;
          const movable = column !== null && column.kind !== "todo";
          return (
            <BoardColumn
              id={slot.id}
              dragging={reorder.dragId === slot.id}
              dropTarget={cardDrag.target === slot.id}
              className="group/column"
              onReorderStart={movable ? (event) => reorder.begin(event, slot.id) : undefined}
            >
              <BoardColumnHeader
                id={slot.id}
                name={slot.name}
                count={cards.length}
                summary={column ? undefined : DONE_SUMMARY}
                naming={column !== null && namingId === column.id}
                maxLength={60}
                selectOnFocus
                onStartNaming={column ? () => setNamingId(column.id) : undefined}
                onStopNaming={() => setNamingId(null)}
                onRename={(value) => {
                  if (column) renameColumn(column, value);
                }}
                onReorder={movable ? (direction) => reorder.shift(slot.id, direction) : undefined}
                extra={
                  column?.kind === "custom"
                    ? (pushRight) => (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          data-board-control=""
                          aria-label={`Remove ${column.name}`}
                          title="Remove"
                          disabled={busy}
                          onClick={() => setRemoving(column)}
                          className={cn(
                            "hit shrink-0 opacity-0 transition-opacity duration-150 group-hover/column:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100",
                            pushRight && "ml-auto",
                          )}
                        >
                          <TrashIcon aria-hidden className="size-3.5" />
                        </Button>
                      )
                    : undefined
                }
              />
              <BoardCardList>{cards.map((task) => card(task, slot.id, true))}</BoardCardList>
            </BoardColumn>
          );
        }}
      </BoardCanvas>
      <BoardMoveSheet
        open={moving !== null}
        onClose={() => setMoving(null)}
        title={`Move ${moving?.title ?? ""}`}
        description="Pick a column"
        columns={slots}
        currentId={moving ? naturalOf(moving) : null}
        onPick={(id) => {
          if (moving) moveTo(moving, id);
        }}
        scrollList
        truncateNames
      />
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

function phoneCardKeys(event: ReactKeyboardEvent<HTMLElement>, open: () => void) {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  open();
}

function doneOrder(tasks: Task[]) {
  const at = (task: Task) => (task.completedAt ? Date.parse(task.completedAt) : Number.MAX_SAFE_INTEGER);
  return [...tasks].sort((left, right) => at(right) - at(left) || left.id.localeCompare(right.id));
}

function BoardTaskCard({
  task,
  finished,
  leaving,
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
  leaving: boolean;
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
  const back = finished || leaving ? null : backLabel(task, now);
  const followUp = finished ? null : followUpLabel(task);
  const deadline = finished ? null : deadlineState(task, now);
  const onDate = Boolean(deadline?.onWhen && due && !back);
  const shownTags = tags.slice(0, 3);
  const hidden = tags.length - shownTags.length;
  const meta = task.companyName ?? task.contactName ?? task.opportunityName;
  const label = [task.title, readOnly ? "read only" : null, desktop ? null : readOnly ? null : "Hold to move"].filter(Boolean).join(", ");
  return (
    <div
      data-board-card={desktop ? "" : undefined}
      data-board-card-id={desktop ? task.id : undefined}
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
        {followUp && <span className="inline-flex h-5 items-center rounded-md bg-white/[0.06] px-1.5 whitespace-nowrap">{followUp}</span>}
        {back && <span className="whitespace-nowrap">{back}</span>}
        {!back && due && due.kind !== "none" && task.dueAt && (
          <span className={cn("inline-flex h-5 items-center gap-1 rounded-md px-1.5 whitespace-nowrap", DUE_CHIP[due.kind])} title={due.kind === "overdue" ? "Overdue" : "Due"}>
            {onDate && <OnDeadline />}
            {taskDueLabel(task, now)}
          </span>
        )}
        {deadline && !onDate && <TaskDeadline deadline={deadline} />}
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
