"use client";

import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { boardColumns } from "@/components/crm/board/board";
import { startPointerGesture, type GestureResult } from "@/lib/pointer-gesture";

const EDGE = 56;
const STEP = 18;

function scrollNearEdge(board: HTMLElement | null, clientX: number) {
  if (!board) return;
  const rect = board.getBoundingClientRect();
  if (clientX > rect.right - EDGE) board.scrollLeft += STEP;
  else if (clientX < rect.left + EDGE) board.scrollLeft -= STEP;
}

export function reorderColumns<T>(columns: T[], from: number, to: number) {
  const next = columns.slice();
  const [column] = next.splice(from, 1);
  next.splice(to, 0, column);
  return next;
}

export function useColumnReorder<T extends { id: string }>({
  boardRef,
  orderedRef,
  first = 0,
  canStart,
  onDrop,
}: {
  boardRef: RefObject<HTMLDivElement | null>;
  orderedRef: RefObject<T[]>;
  first?: number;
  canStart: () => boolean;
  onDrop: (next: T[], previous: T[], columnId: string) => void;
}) {
  const [preview, setPreview] = useState<T[] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const previewRef = useRef<T[] | null>(null);
  const activeRef = useRef(false);
  const active = useCallback(() => activeRef.current, []);

  function begin(event: ReactPointerEvent<HTMLElement>, columnId: string) {
    if (event.button !== 0 || !canStart()) return;
    let lastX = event.clientX;
    let frame = 0;

    function columnNodes(current: T[]) {
      const ids = new Set(current.map((column) => column.id));
      return boardColumns().filter((node) => ids.has(node.dataset.boardColumnId ?? ""));
    }

    function indexAt(current: T[], nodes: HTMLElement[], clientX: number) {
      const from = current.findIndex((column) => column.id === columnId);
      let to = from;
      for (let index = first; index < nodes.length; index += 1) {
        if (index === from) continue;
        const rect = nodes[index].getBoundingClientRect();
        const mid = rect.left + rect.width / 2;
        if (index < from && clientX < mid) return index;
        if (index > from && clientX > mid) to = index;
      }
      return to;
    }

    function applyIndex(clientX: number) {
      const current = previewRef.current ?? orderedRef.current;
      const nodes = columnNodes(current);
      const domMatches = nodes.length === current.length && nodes.every((node, index) => node.dataset.boardColumnId === current[index]?.id);
      if (!domMatches) return;
      const from = current.findIndex((column) => column.id === columnId);
      const to = indexAt(current, nodes, clientX);
      if (from < 0 || to === from) return;
      const next = reorderColumns(current, from, to);
      previewRef.current = next;
      setPreview(next);
    }

    function tick() {
      if (!activeRef.current) return;
      scrollNearEdge(boardRef.current, lastX);
      applyIndex(lastX);
      frame = window.requestAnimationFrame(tick);
    }

    startPointerGesture(event, {
      start() {
        activeRef.current = true;
        previewRef.current = orderedRef.current.slice();
        setDragId(columnId);
        setPreview(previewRef.current);
        frame = window.requestAnimationFrame(tick);
      },
      move(clientX) {
        lastX = clientX;
        applyIndex(clientX);
      },
      end(result) {
        window.cancelAnimationFrame(frame);
        const next = previewRef.current;
        const previous = orderedRef.current;
        previewRef.current = null;
        activeRef.current = false;
        setDragId(null);
        setPreview(null);
        if (result !== "drop" || !next) return;
        onDrop(next, previous, columnId);
      },
    });
  }

  function shift(columnId: string, direction: -1 | 1) {
    if (activeRef.current) return;
    const current = orderedRef.current;
    const from = current.findIndex((column) => column.id === columnId);
    const to = from + direction;
    if (from < first || to < first || to >= current.length) return;
    onDrop(reorderColumns(current, from, to), current, columnId);
  }

  return { preview, dragId, active, begin, shift };
}

export function columnAtPoint(board: HTMLElement | null, clientX: number, clientY: number) {
  const area = board?.getBoundingClientRect();
  if (!area || clientX < area.left || clientX > area.right || clientY < area.top || clientY > area.bottom) return null;
  for (const node of document.querySelectorAll<HTMLElement>("[data-board-drop]")) {
    const rect = node.getBoundingClientRect();
    const inside = rect.width > 0 && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
    if (inside) return node.dataset.boardDrop ?? null;
  }
  return null;
}

export function useCardDrag({
  boardRef,
  canStart,
  onTap,
  onDrop,
  holdTouchTarget = false,
}: {
  boardRef: RefObject<HTMLDivElement | null>;
  canStart: () => boolean;
  onTap: (cardId: string) => void;
  onDrop: (cardId: string, columnId: string) => void;
  holdTouchTarget?: boolean;
}) {
  const [cardId, setCardId] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const activeRef = useRef(false);
  const active = useCallback(() => activeRef.current, []);

  function begin(event: ReactPointerEvent<HTMLElement>, id: string) {
    if (event.button !== 0 || activeRef.current || !canStart()) return;
    let lastX = event.clientX;
    let lastY = event.clientY;
    let frame = 0;

    function tick() {
      if (!activeRef.current) return;
      scrollNearEdge(boardRef.current, lastX);
      setTarget(columnAtPoint(boardRef.current, lastX, lastY));
      frame = window.requestAnimationFrame(tick);
    }

    function finish(result: GestureResult) {
      window.cancelAnimationFrame(frame);
      activeRef.current = false;
      setCardId(null);
      setTarget(null);
      if (result === "tap") {
        onTap(id);
        return;
      }
      if (result !== "drop") return;
      const column = columnAtPoint(boardRef.current, lastX, lastY);
      if (column) onDrop(id, column);
    }

    startPointerGesture(
      event,
      {
        start() {
          activeRef.current = true;
          setCardId(id);
          frame = window.requestAnimationFrame(tick);
        },
        move(clientX, clientY) {
          lastX = clientX;
          lastY = clientY;
          setTarget(columnAtPoint(boardRef.current, clientX, clientY));
        },
        end: finish,
      },
      holdTouchTarget ? { touchTarget: event.target } : undefined,
    );
  }

  return { cardId, target: cardId ? target : null, active, begin };
}
