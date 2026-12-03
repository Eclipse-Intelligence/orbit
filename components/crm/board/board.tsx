"use client";

import { useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from "react";
import Button from "@/components/_ui/button";
import FilterChip from "@/components/_ui/filter-chip";
import { Input } from "@/components/_ui/input";
import { Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { startPointerGesture } from "@/lib/pointer-gesture";
import { cn } from "@/lib/utils";
import ChevronRightIcon from "@/public/assets/images/_common/chevron-right.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";

export const BOARD_COLUMN_LIMIT = 20;

type BoardItem = { id: string; name: string };

export function BoardCanvas<T extends BoardItem>({
  ref,
  columns,
  noun,
  dropId,
  reordering,
  insertDisabled,
  endInsert = true,
  onInsert,
  children,
}: {
  ref: Ref<HTMLDivElement>;
  columns: T[];
  noun: string;
  dropId: string | null;
  reordering: boolean;
  insertDisabled: boolean;
  endInsert?: boolean;
  onInsert: (index: number) => void;
  children: (column: T, index: number) => ReactNode;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  return (
    <div
      ref={ref}
      className="hidden min-h-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden overscroll-x-contain bg-[radial-gradient(rgb(255_255_255/0.06)_1px,transparent_1px)] bg-size-[16px_16px] bg-position-[8px_8px] px-4 pt-1 pb-4 md:flex"
      onMouseLeave={() => setHovered(null)}
    >
      {columns.map((column, index) => (
        <div
          key={column.id}
          data-board-drop={column.id}
          className={cn("flex shrink-0 items-start rounded-xl transition-colors duration-150", dropId === column.id && "bg-white/[0.03]")}
          onMouseEnter={() => setHovered(index)}
        >
          {index > 0 && (
            <BoardInsert
              label={`Add a ${noun} between ${columns[index - 1]?.name} and ${column.name}`}
              shown={!reordering && (hovered === index - 1 || hovered === index)}
              disabled={insertDisabled}
              onAdd={() => onInsert(index)}
              onHover={() => setHovered(index)}
            />
          )}
          {children(column, index)}
        </div>
      ))}
      {endInsert && (
        <div className="flex shrink-0" onMouseEnter={() => setHovered(columns.length)}>
          <BoardInsert
            label={`Add a ${noun} at the end`}
            shown={!reordering && (hovered === columns.length - 1 || hovered === columns.length)}
            disabled={insertDisabled}
            onAdd={() => onInsert(columns.length)}
            onHover={() => setHovered(columns.length)}
          />
        </div>
      )}
    </div>
  );
}

function BoardInsert({
  label,
  shown,
  disabled,
  onAdd,
  onHover,
}: {
  label: string;
  shown: boolean;
  disabled: boolean;
  onAdd: () => void;
  onHover: () => void;
}) {
  return (
    <div className="relative w-3 shrink-0" onMouseEnter={onHover}>
      <Button
        variant="secondary"
        size="icon-sm"
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onAdd}
        className={cn(
          "absolute top-2 left-1/2 z-10 -translate-x-1/2 transition-opacity duration-150",
          shown ? "opacity-100" : "pointer-events-none opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100",
        )}
      >
        <PlusIcon aria-hidden className="size-3" />
      </Button>
    </div>
  );
}

export function BoardColumn({
  id,
  collapsed = false,
  dragging,
  dropTarget,
  onReorderStart,
  className,
  children,
}: {
  id: string;
  collapsed?: boolean;
  dragging: boolean;
  dropTarget: boolean;
  onReorderStart?: (event: ReactPointerEvent<HTMLElement>) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      data-board-column=""
      data-board-column-id={id}
      onPointerDown={(event) => {
        if (!onReorderStart) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.closest("input, textarea, a, label, [data-board-control], [data-board-card], [data-composer]")) return;
        onReorderStart(event);
      }}
      className={cn(
        "border-sidebar-border bg-sidebar-accent flex max-h-full min-h-0 flex-col gap-1.5 rounded-xl border p-1.5 select-none [-webkit-touch-callout:none]",
        onReorderStart ? "cursor-grab" : "cursor-default",
        collapsed ? "w-40" : "w-64",
        dragging && "cursor-grabbing opacity-70 ring-1 ring-white/15",
        dropTarget && "ring-1 ring-white/25",
        className,
      )}
    >
      {children}
    </section>
  );
}

export function BoardColumnHeader({
  id,
  name,
  count,
  summary,
  collapse,
  extra,
  naming,
  maxLength,
  selectOnFocus = false,
  onStartNaming,
  onStopNaming,
  onRename,
  onReorder,
}: {
  id: string;
  name: string;
  count: number;
  summary?: string;
  collapse?: { collapsed: boolean; onToggle: () => void };
  extra?: (pushRight: boolean) => ReactNode;
  naming: boolean;
  maxLength?: number;
  selectOnFocus?: boolean;
  onStartNaming?: () => void;
  onStopNaming: () => void;
  onRename: (value: string) => void;
  onReorder?: (direction: -1 | 1) => void;
}) {
  const collapsed = collapse?.collapsed ?? false;
  const showSummary = Boolean(summary) && !collapsed;
  return (
    <div className="flex min-w-0 items-center gap-2 px-1.5 pt-1 pb-0.5">
      {naming ? (
        <Input
          aria-label={`${name} name`}
          autoFocus
          defaultValue={name}
          maxLength={maxLength}
          className="h-8"
          onFocus={selectOnFocus ? (event) => event.currentTarget.select() : undefined}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") onStopNaming();
          }}
          onBlur={(event) => onRename(event.target.value)}
        />
      ) : (
        <h2 className="min-w-0 truncate text-[14px] leading-5">
          <button
            type="button"
            className={cn(
              "rounded-sm border-0 bg-transparent p-0 text-left font-normal text-inherit select-none focus-visible:ring-2 focus-visible:ring-ring/60",
              onReorder ? "cursor-grab" : "cursor-default",
            )}
            aria-label={onReorder ? `Reorder ${name}` : undefined}
            aria-keyshortcuts={onReorder ? "Shift+ArrowLeft Shift+ArrowRight" : undefined}
            data-board-header={id}
            title={onStartNaming ? "Double-click to rename" : undefined}
            onDoubleClick={onStartNaming}
            onKeyDown={(event) => {
              if (onStartNaming && (event.key === "Enter" || event.key === "F2")) {
                event.preventDefault();
                onStartNaming();
                return;
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                focusBoardCard(id, 0);
                return;
              }
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const direction = event.key === "ArrowLeft" ? -1 : 1;
              if (event.shiftKey) {
                if (!onReorder) return;
                onReorder(direction);
                window.requestAnimationFrame(() => focusColumnHeader(id));
                return;
              }
              focusAdjacentColumn(id, direction);
            }}
          >
            {name}
          </button>
        </h2>
      )}
      {!naming && (
        <>
          <span className="caption-style text-faint shrink-0 tabular-nums">{count}</span>
          {showSummary && (
            <span className="caption-style text-subtle ml-auto min-w-0 truncate text-right" title={summary}>
              {summary}
            </span>
          )}
          {collapse && (
            <Button
              variant="ghost"
              size="icon-sm"
              data-board-control=""
              aria-expanded={!collapsed}
              aria-label={collapsed ? `Show ${name}` : `Hide ${name}`}
              onClick={collapse.onToggle}
              className={cn("hit shrink-0", !showSummary && "ml-auto")}
            >
              <ChevronRightIcon aria-hidden className={cn("size-3 transition-transform duration-150 ease-power3-out", !collapsed && "rotate-90")} />
            </Button>
          )}
          {extra?.(!showSummary && !collapse)}
        </>
      )}
    </div>
  );
}

export function BoardCardList({ onEmptyClick, children }: { onEmptyClick?: () => void; children: ReactNode }) {
  return (
    <div
      data-board-cards=""
      className="relative flex min-h-0 cursor-default flex-col gap-1.5 overflow-y-auto overscroll-y-contain"
      onClick={(event) => {
        if (onEmptyClick && event.target === event.currentTarget) onEmptyClick();
      }}
    >
      {children}
    </div>
  );
}

export function BoardPhone({
  label,
  tabs,
  current,
  onPick,
  summary,
  children,
}: {
  label: string;
  tabs: (BoardItem & { count: number })[];
  current: (BoardItem & { count: number }) | null | undefined;
  onPick: (id: string) => void;
  summary?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col md:hidden">
      <div role="tablist" aria-label={label} className="flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain px-3 pt-1.5 pb-2.5">
        {tabs.map((tab) => (
          <FilterChip
            key={tab.id}
            role="tab"
            aria-selected={tab.id === current?.id}
            active={tab.id === current?.id}
            count={tab.count}
            onClick={() => onPick(tab.id)}
            className="hit max-w-none shrink-0"
          >
            {tab.name}
          </FilterChip>
        ))}
      </div>
      {current && (
        <section
          role="tabpanel"
          aria-label={current.name}
          className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain px-3 pb-24"
        >
          <div className="flex items-baseline gap-2 px-1 pb-1">
            <h2 className="text-[14px] leading-5">{current.name}</h2>
            <span className="caption-style text-faint tabular-nums">{current.count}</span>
            <span className="caption-style text-subtle ml-auto">{summary}</span>
          </div>
          {children}
        </section>
      )}
    </div>
  );
}

export function BoardMoveSheet({
  title,
  description,
  columns,
  currentId,
  open,
  onClose,
  onPick,
  scrollList = false,
  truncateNames = false,
}: {
  title: string;
  description: string;
  columns: BoardItem[];
  currentId: string | null;
  open: boolean;
  onClose: () => void;
  onPick: (id: string) => void;
  scrollList?: boolean;
  truncateNames?: boolean;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle className="truncate">{title}</SheetTitle>
          <SheetDescription className="sr-only">{description}</SheetDescription>
          <SheetCloseButton />
        </SheetHeader>
        <div className={cn("flex flex-col gap-0.5 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]", scrollList && "max-h-[70dvh] overflow-y-auto")}>
          {columns.map((column) => {
            const current = currentId === column.id;
            return (
              <Button
                key={column.id}
                variant="item"
                size="md"
                disabled={current}
                aria-current={current ? "true" : undefined}
                onClick={() => {
                  onPick(column.id);
                  onClose();
                }}
                className="hit h-11 items-center justify-between"
              >
                <span className={truncateNames ? "truncate" : undefined}>{column.name}</span>
                {current && <span className="caption-style text-subtle">Current</span>}
              </Button>
            );
          })}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function pressBoardCard(event: ReactPointerEvent<HTMLElement>, { hold, tap }: { hold: () => void; tap: () => void }) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  let held = false;
  startPointerGesture(
    event,
    {
      start() {
        held = true;
        hold();
      },
      move() {},
      end(result) {
        if (result === "tap" && !held) tap();
      },
    },
    { touchTarget: event.target },
  );
}

export function boardCardKeys(event: ReactKeyboardEvent<HTMLElement>, id: string, { open, move }: { open: () => void; move?: (direction: -1 | 1) => void }) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    open();
    return;
  }
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    event.preventDefault();
    focusCardInColumn(event.currentTarget, event.key === "ArrowUp" ? -1 : 1);
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const direction = event.key === "ArrowLeft" ? -1 : 1;
  if (event.shiftKey) {
    if (!move) return;
    move(direction);
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-board-card-id="${id}"]`)?.focus());
    return;
  }
  focusAdjacentColumnCard(event.currentTarget, direction);
}

export function boardColumns() {
  return [...document.querySelectorAll<HTMLElement>("[data-board-column]")];
}

function columnCards(column: Element | null | undefined) {
  return column ? [...column.querySelectorAll<HTMLElement>("[data-board-card]")] : [];
}

function focusBoardCard(columnId: string, index: number) {
  const column = document.querySelector(`[data-board-column][data-board-column-id="${columnId}"]`);
  const cards = columnCards(column);
  cards[Math.min(index, cards.length - 1)]?.focus();
}

function focusColumnHeader(columnId: string) {
  document.querySelector<HTMLElement>(`[data-board-header="${columnId}"]`)?.focus();
}

function focusAdjacentColumn(columnId: string, direction: -1 | 1) {
  const columns = boardColumns();
  const index = columns.findIndex((column) => column.dataset.boardColumnId === columnId);
  const next = columns[index + direction]?.dataset.boardColumnId;
  if (next) focusColumnHeader(next);
}

function focusCardInColumn(card: HTMLElement, direction: -1 | 1) {
  const cards = columnCards(card.closest("[data-board-column]"));
  const index = cards.indexOf(card);
  const next = cards[index + direction];
  if (next) {
    next.focus();
    return;
  }
  if (direction < 0) {
    const columnId = card.closest<HTMLElement>("[data-board-column]")?.dataset.boardColumnId;
    if (columnId) focusColumnHeader(columnId);
  }
}

function focusAdjacentColumnCard(card: HTMLElement, direction: -1 | 1) {
  const columns = boardColumns();
  const column = card.closest<HTMLElement>("[data-board-column]");
  const position = columnCards(column).indexOf(card);
  for (let index = columns.indexOf(column as HTMLElement) + direction; index >= 0 && index < columns.length; index += direction) {
    const cards = columnCards(columns[index]);
    if (cards.length > 0) {
      const next = cards[Math.min(position, cards.length - 1)];
      next.focus();
      next.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
  }
}
