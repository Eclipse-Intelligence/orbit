"use client";

import {
  useActionState,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import FilterMenu from "@/components/_common/filter-menu";
import Button from "@/components/_ui/button";
import { DatePicker } from "@/components/_ui/date-picker";
import FilterChip from "@/components/_ui/filter-chip";
import { Input } from "@/components/_ui/input";
import { cn } from "@/lib/utils";
import ChevronRightIcon from "@/public/assets/images/_common/chevron-right.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import TaskIcon from "@/public/assets/images/docs/check-square.svg";
import ProposalIcon from "@/public/assets/images/docs/doc.svg";
import Tag from "@/components/_ui/tag";
import { MemberAvatar } from "@/components/crm/assignee-picker";
import { useListParams } from "@/components/crm/list-controls";
import { ANY_TAG, TagChip, tagFilterOptions } from "@/components/crm/tags";
import {
  activityAgo,
  addAmount,
  amountsLabel,
  dueLabel,
  dueTone,
  mergeAmounts,
  OPPORTUNITY_CLOSING_DAYS,
  wholeMoney,
  type DueTone,
  type LastActivity,
  type StageAmount,
  type StageTotal,
} from "@/lib/crm/board-format";
import { todayValue } from "@/lib/date-input";
import {
  Sheet,
  SheetCloseButton,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/_ui/sheet";
import { EntityChip, HealthDot, HealthMark, Monogram } from "@/components/beautifui/record-marks";
import Pager from "@/components/crm/pager";
import RecordTransfer from "@/components/crm/record-transfer";
import SectionHeader from "@/components/crm/section-header";
import KeyboardList from "@/components/shortcuts/keyboard-list";
import ListSearch from "@/components/shortcuts/list-search";
import { RecordList, RecordRow, RecordSelect } from "@/components/crm/record-form";
import type { Viewer } from "@/components/crm/viewer";
import BoardCardContext from "@/components/crm/board-card-context";
import CompanyContactFields from "@/components/crm/company-contact-fields";
import OpportunityComposer from "@/components/crm/opportunity-composer";
import type { PickedRecord } from "@/components/crm/record-picker";
import BoardSettings from "@/components/crm/board-settings";
import { removeCardAction, updateBoardAction } from "@/app/(crm)/boards";
import { moveOpportunityStageAction, saveOpportunityAction, type RecordActionState } from "@/app/(crm)/records";
import { saveStagesAction } from "@/app/(crm)/settings/actions";
import type { StageDraft } from "@/lib/crm/pipeline";
import { formatMoney } from "@/lib/companies";
import { formatDateLabel } from "@/lib/date-input";
import { startPointerGesture, type GestureResult } from "@/lib/pointer-gesture";
import { companyHref, dealHref } from "@/lib/crm/hrefs";
import type { Board, Opportunity, OpportunityStatus, PipelineStage, TagCount } from "@/lib/crm/types";
import Link from "next/link";
import { statusTag } from "@/components/proposals/status";
import type { DealProposal } from "@/lib/proposals/documents";
import HoldButton from "@/components/_ui/hold-button";

export default function OpportunitiesScreen({
  viewer,
  opportunities,
  total,
  page,
  query,
  stages,
  view,
  board,
  proposals = {},
  totals = [],
  taskCounts = {},
  lastActivities = {},
  tags = [],
  filters = { mine: false, tag: "", closing: false },
}: {
  viewer: Viewer;
  proposals?: Record<string, DealProposal>;
  totals?: StageTotal[];
  taskCounts?: Record<string, number>;
  lastActivities?: Record<string, LastActivity>;
  tags?: TagCount[];
  filters?: BoardFilters;
  opportunities: Opportunity[];
  total: number;
  page: number;
  query: string;
  stages: PipelineStage[];
  view: "list" | "board";
  board?: Board;
}) {
  const router = useRouter();
  const basePath = board ? `/boards/${board.id}` : "/opportunities";
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Opportunity | null>(null);
  const [session, setSession] = useState(0);
  const close = useCallback(() => setOpen(false), []);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [composerStage, setComposerStage] = useState<string | null>(null);
  const closeComposer = useCallback(() => setComposerStage(null), []);
  const [hovered, setHovered] = useState<number | null>(null);
  const [namingId, setNamingId] = useState<string | null>(null);
  const [ordered, setOrdered] = useState(stages);
  const [stageSource, setStageSource] = useState(stages);
  const [preview, setPreview] = useState<PipelineStage[] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [placed, setPlaced] = useState(opportunities);
  const [placedSource, setPlacedSource] = useState(opportunities);
  const [cardPreview, setCardPreview] = useState<Opportunity[] | null>(null);
  const [cardDragId, setCardDragId] = useState<string | null>(null);
  const [dropStageId, setDropStageId] = useState<string | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);
  const orderedRef = useRef(stages);
  const previewRef = useRef<PipelineStage[] | null>(null);
  const dragRef = useRef(false);
  const placedRef = useRef(opportunities);
  const cardPreviewRef = useRef<Opportunity[] | null>(null);
  const cardDragRef = useRef(false);
  const boardRef = useRef<HTMLDivElement>(null);
  const saveChain = useRef(Promise.resolve());
  const saveGen = useRef(0);
  if (stageSource !== stages && dragId === null) {
    setStageSource(stages);
    setOrdered(stages);
  }
  if (placedSource !== opportunities && cardDragId === null) {
    setPlacedSource(opportunities);
    setPlaced(opportunities);
  }
  const shown = preview ?? ordered;
  const boardCards = cardPreview ?? placed;
  const replaceParams = useListParams();
  const searchParams = useSearchParams();
  const viewHref = (next: "list" | "board") => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("page");
    if (next === "list") params.set("view", "list");
    else params.delete("view");
    const text = params.toString();
    return text ? `${basePath}?${text}` : basePath;
  };
  const wide = useWideBoard();
  const today = todayValue();
  const [expanded, setExpanded] = useState<string[]>([]);
  const [phoneStageId, setPhoneStageId] = useState<string | null>(null);
  const [moving, setMoving] = useState<Opportunity | null>(null);
  const phoneStage = shown.find((stage) => stage.id === phoneStageId) ?? shown.find((stage) => !stage.isWon && !stage.isLost) ?? shown[0];
  const figures = stageFigures(totals, opportunities, boardCards);
  const figureFor = (stageId: string) => figures.get(stageId) ?? { count: 0, amounts: [] };
  const tagOptions = tagFilterOptions(tags, "company", filters.tag || undefined);
  const summary = listSummary(view, board, total, shown, figureFor);

  useEffect(() => {
    if (!dragRef.current) orderedRef.current = ordered;
  }, [ordered]);

  useEffect(() => {
    if (!cardDragRef.current) placedRef.current = placed;
  }, [placed]);

  function enqueueStageSave(drafts: StageDraft[]) {
    const generation = ++saveGen.current;
    setSavingOrder(true);
    setBoardError(null);
    const run = saveChain.current.then(async () => {
      const result = await saveStagesAction(drafts, board?.id ?? null);
      if (generation !== saveGen.current) return { stale: true as const };
      setSavingOrder(false);
      if (result.error) {
        setBoardError(result.error);
        return result;
      }
      router.refresh();
      return result;
    });
    saveChain.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function commitOrder(next: PipelineStage[], previous: PipelineStage[]) {
    if (next.every((stage, index) => stage.id === previous[index]?.id)) return;
    orderedRef.current = next;
    setOrdered(next);
    void enqueueStageSave(next.map(stageDraft)).then((result) => {
      if (!result || !("error" in result) || !result.error) return;
      orderedRef.current = previous;
      setOrdered(previous);
    });
  }

  function beginDrag(event: ReactPointerEvent<HTMLElement>, stageId: string) {
    if (event.button !== 0 || namingId || cardDragRef.current) return;
    let lastX = event.clientX;
    let frame = 0;

    function columnNodes() {
      return [...document.querySelectorAll<HTMLElement>("[data-stage-column]")];
    }

    function indexAt(clientX: number) {
      const current = previewRef.current ?? orderedRef.current;
      const from = current.findIndex((stage) => stage.id === stageId);
      const nodes = columnNodes();
      let to = from;
      for (let index = 0; index < nodes.length; index += 1) {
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
      const nodes = columnNodes();
      const domMatches =
        nodes.length === current.length &&
        nodes.every((node, index) => node.dataset.stageId === current[index]?.id);
      if (!domMatches) return;
      const from = current.findIndex((stage) => stage.id === stageId);
      const to = indexAt(clientX);
      if (from < 0 || to === from) return;
      const next = reorderStages(current, from, to);
      previewRef.current = next;
      setPreview(next);
    }

    function tick() {
      if (!dragRef.current) return;
      const board = boardRef.current;
      if (board) {
        const rect = board.getBoundingClientRect();
        if (lastX > rect.right - 56) board.scrollLeft += 18;
        else if (lastX < rect.left + 56) board.scrollLeft -= 18;
      }
      applyIndex(lastX);
      frame = window.requestAnimationFrame(tick);
    }

    startPointerGesture(event, {
      start() {
        dragRef.current = true;
        previewRef.current = orderedRef.current.slice();
        setDragId(stageId);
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
        dragRef.current = false;
        setDragId(null);
        setPreview(null);
        if (result !== "drop" || !next) return;
        commitOrder(next, previous);
      },
    });
  }

  function stageAt(clientX: number, clientY: number) {
    const area = boardRef.current?.getBoundingClientRect();
    if (!area || clientX < area.left || clientX > area.right || clientY < area.top || clientY > area.bottom) {
      return null;
    }
    const nodes = [...document.querySelectorAll<HTMLElement>("[data-stage-drop]")];
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      const inside =
        rect.width > 0 &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom;
      if (inside) return node.dataset.stageDrop ?? null;
    }
    return null;
  }

  function beginCardDrag(event: ReactPointerEvent<HTMLElement>, opportunityId: string) {
    if (event.button !== 0 || dragRef.current || cardDragRef.current) return;
    let lastX = event.clientX;
    let lastY = event.clientY;
    let frame = 0;

    function applyPoint(clientX: number, clientY: number) {
      const target = stageAt(clientX, clientY);
      setDropStageId(target);
      if (!target) {
        if (cardPreviewRef.current === placedRef.current) return;
        cardPreviewRef.current = placedRef.current;
        setCardPreview(placedRef.current);
        return;
      }
      const current = cardPreviewRef.current ?? placedRef.current;
      const next = placeOpportunity(current, orderedRef.current, opportunityId, target);
      if (!next || next === current) return;
      cardPreviewRef.current = next;
      setCardPreview(next);
    }

    function tick() {
      if (!cardDragRef.current) return;
      const board = boardRef.current;
      if (board) {
        const rect = board.getBoundingClientRect();
        if (lastX > rect.right - 56) board.scrollLeft += 18;
        else if (lastX < rect.left + 56) board.scrollLeft -= 18;
      }
      applyPoint(lastX, lastY);
      frame = window.requestAnimationFrame(tick);
    }

    function finish(result: GestureResult) {
      window.cancelAnimationFrame(frame);
      const preview = cardPreviewRef.current;
      const previous = placedRef.current;
      cardPreviewRef.current = null;
      cardDragRef.current = false;
      setCardDragId(null);
      setDropStageId(null);
      setCardPreview(null);
      if (result === "tap") {
        const opportunity = previous.find((item) => item.id === opportunityId);
        if (opportunity) openCard(opportunity);
        return;
      }
      if (result !== "drop" || !stageAt(lastX, lastY)) return;
      const moved = preview?.find((item) => item.id === opportunityId);
      const before = previous.find((item) => item.id === opportunityId);
      if (!moved?.stageId || !before || moved.stageId === before.stageId || !preview) return;
      placedRef.current = preview;
      setPlaced(preview);
      void moveOpportunityStageAction(opportunityId, moved.stageId).then((result) => {
        if (!result.error) {
          router.refresh();
          return;
        }
        placedRef.current = previous;
        setPlaced(previous);
        setBoardError(result.error);
      });
    }

    startPointerGesture(event, {
      start() {
        cardDragRef.current = true;
        cardPreviewRef.current = placedRef.current.slice();
        setCardDragId(opportunityId);
        setCardPreview(cardPreviewRef.current);
        frame = window.requestAnimationFrame(tick);
      },
      move(clientX, clientY) {
        lastX = clientX;
        lastY = clientY;
        applyPoint(clientX, clientY);
      },
      end: finish,
    });
  }

  function moveCard(opportunityId: string, direction: -1 | 1) {
    const opportunity = placedRef.current.find((item) => item.id === opportunityId);
    if (!opportunity) return;
    const index = orderedRef.current.findIndex((stage) => stage.id === opportunity.stageId);
    const target = orderedRef.current[index + direction];
    if (target) moveCardTo(opportunityId, target.id);
  }

  function pressPhoneCard(event: ReactPointerEvent<HTMLElement>, opportunity: Opportunity) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    let held = false;
    startPointerGesture(
      event,
      {
        start() {
          held = true;
          setMoving(opportunity);
        },
        move() {},
        end(result) {
          if (result === "tap" && !held) openCard(opportunity);
        },
      },
      { touchTarget: event.target },
    );
  }

  function moveCardTo(opportunityId: string, stageId: string) {
    if (dragRef.current || cardDragRef.current) return;
    const current = placedRef.current;
    const next = placeOpportunity(current, orderedRef.current, opportunityId, stageId);
    if (!next || next === current) return;
    placedRef.current = next;
    setPlaced(next);
    setBoardError(null);
    void moveOpportunityStageAction(opportunityId, stageId).then((result) => {
      if (!result.error) {
        router.refresh();
        return;
      }
      placedRef.current = current;
      setPlaced(current);
      setBoardError(result.error);
    });
  }

  function moveStage(stageId: string, direction: -1 | 1) {
    if (dragRef.current) return;
    const current = orderedRef.current;
    const from = current.findIndex((stage) => stage.id === stageId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= current.length) return;
    commitOrder(reorderStages(current, from, to), current);
  }

  async function insertStage(index: number) {
    const current = orderedRef.current;
    if (adding || dragRef.current || current.length >= 20) return;
    setAdding(true);
    const name = unusedStageName(current);
    const drafts = current.map(stageDraft);
    drafts.splice(index, 0, {
      name,
      probability: probabilityAt(current, index),
      isWon: false,
      isLost: false,
    });
    const result = await enqueueStageSave(drafts);
    setAdding(false);
    if (!result || !("stages" in result)) return;
    const created = result.stages?.find((stage) => stage.name === name);
    setNamingId(created?.id ?? null);
  }

  async function renameStage(stage: PipelineStage, value: string) {
    const name = value.trim();
    setNamingId(null);
    if (!name || name === stage.name) return;
    await enqueueStageSave(
      orderedRef.current.map((item) => stageDraft({ ...item, name: item.id === stage.id ? name : item.name })),
    );
  }
  function startAdding() {
    if (view === "board") {
      const first = ordered.find((stage) => !stage.isWon && !stage.isLost) ?? ordered[0];
      if (!wide && phoneStage && !phoneStage.isWon && !phoneStage.isLost) {
        setComposerStage(phoneStage.id);
        return;
      }
      if (!first) return;
      if (!wide) setPhoneStageId(first.id);
      setComposerStage(first.id);
      return;
    }
    const input = document.getElementById("list-add-company");
    input?.scrollIntoView({ block: "center" });
    input?.focus();
  }

  function edit(opportunity: Opportunity) {
    setEditing(opportunity);
    setSession((current) => current + 1);
    setOpen(true);
  }

  function openCard(opportunity: Opportunity) {
    if (board) edit(opportunity);
    else router.push(dealHref(opportunity.id));
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SectionHeader
        title={board?.name ?? "Opportunities"}
        viewer={viewer}
        heading={board ? <BoardTitle key={board.name} board={board} /> : undefined}
        action={
          <div className="flex items-center gap-1">
            <Button
              variant={view === "list" ? "secondary" : "ghost"}
              size="sm"
              href={viewHref("list")}
              data-shortcut={view === "list" ? undefined : "toggle-view"}
              title="List (V)"
            >
              List
            </Button>
            <Button
              variant={view === "board" ? "secondary" : "ghost"}
              size="sm"
              href={viewHref("board")}
              data-shortcut={view === "board" ? undefined : "toggle-view"}
              title="Board (V)"
            >
              Board
            </Button>
            {board ? (
              <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)}>
                Settings
              </Button>
            ) : (
              <RecordTransfer resource="opportunities" />
            )}
            <Button
              variant="primary"
              size="sm"
              data-shortcut="add-record"
              shortcut={["C", "P"]}
              onClick={startAdding}
            >
              {board ? "Add company" : "Add opportunity"}
            </Button>
          </div>
        }
      />
      <div className="flex flex-wrap items-center gap-2 px-4 py-4 [@media(pointer:coarse)]:gap-y-3">
        <ListSearch noun={board ? "companies" : "opportunities"} />
        <div className="flex items-center gap-1">
          <FilterChip className="hit" active={!filters.mine} aria-pressed={!filters.mine} onClick={() => replaceParams({ owner: null })}>
            Everyone
          </FilterChip>
          <FilterChip className="hit" active={filters.mine} aria-pressed={filters.mine} onClick={() => replaceParams({ owner: "me" })}>
            Mine
          </FilterChip>
          {!board && (
            <FilterChip
              className="hit"
              active={filters.closing}
              aria-pressed={filters.closing}
              title={`Open, closing within ${OPPORTUNITY_CLOSING_DAYS} days or overdue`}
              onClick={() => replaceParams({ closing: filters.closing ? null : "true" })}
            >
              Closing
            </FilterChip>
          )}
        </div>
        {tagOptions.length > 1 && (
          <FilterMenu
            label="Tag"
            value={filters.tag || ANY_TAG}
            options={tagOptions}
            onChange={(value) => replaceParams({ tag: value === ANY_TAG ? null : value })}
          />
        )}
        <p className="caption-style text-subtle ml-auto">{summary}</p>
      </div>
      {boardError && view === "board" && (
        <p role="alert" className="caption-style text-danger px-4 pb-2">
          {boardError}
        </p>
      )}
      {view === "board" ? (
        <>
        <div className="flex min-h-0 flex-1 flex-col md:hidden">
          <div role="tablist" aria-label="Stages" className="flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain px-3 pt-1.5 pb-2.5">
            {shown.map((stage) => (
              <FilterChip
                key={stage.id}
                role="tab"
                aria-selected={stage.id === phoneStage?.id}
                active={stage.id === phoneStage?.id}
                count={figureFor(stage.id).count}
                onClick={() => setPhoneStageId(stage.id)}
                className="hit max-w-none shrink-0"
              >
                {stage.name}
              </FilterChip>
            ))}
          </div>
          {phoneStage && (
            <section
              role="tabpanel"
              aria-label={phoneStage.name}
              className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-y-contain px-3 pb-24"
            >
              <div className="flex items-baseline gap-2 px-1 pb-1">
                <h2 className="text-[14px] leading-5">{phoneStage.name}</h2>
                <span className="caption-style text-faint tabular-nums">{figureFor(phoneStage.id).count}</span>
                <span className="caption-style text-subtle ml-auto">{amountsLabel(figureFor(phoneStage.id).amounts)}</span>
              </div>
              {boardCards
                .filter((opportunity) => opportunity.stageId === phoneStage.id)
                .map((opportunity) => (
                  <BoardCard
                    key={opportunity.id}
                    opportunity={opportunity}
                    board={board}
                    proposal={proposals[opportunity.id]}
                    taskCount={taskCounts[opportunity.companyId] ?? 0}
                    lastActivity={lastActivities[opportunity.companyId]}
                    viewerId={viewer.id}
                    today={today}
                    label={`${opportunity.name}, ${phoneStage.name}. Hold to move.`}
                    onPointerDown={(event) => pressPhoneCard(event, opportunity)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      openCard(opportunity);
                    }}
                  />
                ))}
              {!wide && composerStage === phoneStage.id ? (
                <OpportunityComposer
                  key={phoneStage.id}
                  id={`compose-${phoneStage.id}`}
                  board={board ?? null}
                  stages={ordered}
                  stageId={phoneStage.id}
                  layout="card"
                  autoFocus
                  onClose={closeComposer}
                />
              ) : (
                !phoneStage.isWon &&
                !phoneStage.isLost && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setComposerStage(phoneStage.id)}
                    className="hit h-9 justify-start text-[13px] font-normal"
                  >
                    <PlusIcon aria-hidden className="size-3" />
                    {board ? "Add company" : "Add opportunity"}
                    <span className="sr-only"> to {phoneStage.name}</span>
                  </Button>
                )
              )}
            </section>
          )}
        </div>
        <div
          ref={boardRef}
          className="hidden min-h-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden overscroll-x-contain bg-[radial-gradient(rgb(255_255_255/0.06)_1px,transparent_1px)] bg-size-[16px_16px] bg-position-[8px_8px] px-4 pt-1 pb-4 md:flex"
          onMouseLeave={() => setHovered(null)}
        >
          {shown.map((stage, index) => {
            const cards = boardCards.filter((opportunity) => opportunity.stageId === stage.id);
            const closedStage = stage.isWon || stage.isLost;
            const collapsed = closedStage && !expanded.includes(stage.id);
            const figure = figureFor(stage.id);
            const amounts = amountsLabel(figure.amounts);
            return (
              <div
                key={stage.id}
                data-stage-drop={stage.id}
                className={cn(
                  "flex shrink-0 items-start rounded-xl transition-colors duration-150",
                  cardDragId && dropStageId === stage.id && "bg-white/[0.03]",
                )}
                onMouseEnter={() => setHovered(index)}
              >
                {index > 0 && (
                  <StageInsert
                    label={`Add a stage between ${shown[index - 1]?.name} and ${stage.name}`}
                    shown={dragId === null && (hovered === index - 1 || hovered === index)}
                    disabled={adding || savingOrder || shown.length >= 20}
                    onAdd={() => insertStage(index)}
                    onHover={() => setHovered(index)}
                  />
                )}
                <section
                  data-stage-column=""
                  data-stage-id={stage.id}
                  onPointerDown={(event) => {
                    const target = event.target;
                    if (!(target instanceof Element)) return;
                    if (target.closest("input, textarea, a, label, button[data-stage-toggle], [data-opportunity], [data-composer]")) return;
                    beginDrag(event, stage.id);
                  }}
                  className={cn(
                    "border-sidebar-border bg-sidebar-accent flex max-h-full min-h-0 cursor-grab flex-col gap-1.5 rounded-xl border p-1.5 select-none [-webkit-touch-callout:none]",
                    collapsed ? "w-40" : "w-64",
                    dragId === stage.id && "cursor-grabbing opacity-70 ring-1 ring-white/15",
                    cardDragId && dropStageId === stage.id && "ring-1 ring-white/25",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2 px-1.5 pt-1 pb-0.5">
                    {namingId === stage.id ? (
                      <Input
                        aria-label={`${stage.name} name`}
                        autoFocus
                        defaultValue={stage.name}
                        className="h-8"
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                          if (event.key === "Escape") setNamingId(null);
                        }}
                        onBlur={(event) => renameStage(stage, event.target.value)}
                      />
                    ) : (
                      <h2 className="min-w-0 truncate text-[14px] leading-5">
                        <button
                          type="button"
                          className="cursor-grab rounded-sm border-0 bg-transparent p-0 text-left font-normal text-inherit select-none focus-visible:ring-2 focus-visible:ring-ring/60"
                          aria-label={`Reorder ${stage.name}`}
                          aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
                          data-stage-button={stage.id}
                          title="Double-click to rename"
                          onDoubleClick={() => setNamingId(stage.id)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === "F2") {
                              event.preventDefault();
                              setNamingId(stage.id);
                              return;
                            }
                            if (event.key === "ArrowDown") {
                              event.preventDefault();
                              focusBoardCard(stage.id, 0);
                              return;
                            }
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            event.preventDefault();
                            const direction = event.key === "ArrowLeft" ? -1 : 1;
                            if (event.shiftKey) {
                              moveStage(stage.id, direction);
                              window.requestAnimationFrame(() => focusStageButton(stage.id));
                              return;
                            }
                            focusAdjacentStage(stage.id, direction);
                          }}
                        >
                          {stage.name}
                        </button>
                      </h2>
                    )}
                    {namingId !== stage.id && (
                      <>
                        <span className="caption-style text-faint shrink-0 tabular-nums">{figure.count}</span>
                        {amounts && !collapsed && (
                          <span className="caption-style text-subtle ml-auto min-w-0 truncate text-right" title={amounts}>
                            {amounts}
                          </span>
                        )}
                        {closedStage && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            data-stage-toggle=""
                            aria-expanded={!collapsed}
                            aria-label={collapsed ? `Show ${stage.name}` : `Hide ${stage.name}`}
                            onClick={() =>
                              setExpanded((current) =>
                                collapsed ? [...current, stage.id] : current.filter((id) => id !== stage.id),
                              )
                            }
                            className={cn("shrink-0", (!amounts || collapsed) && "ml-auto")}
                          >
                            <ChevronRightIcon
                              aria-hidden
                              className={cn("size-3 transition-transform duration-150 ease-power3-out", !collapsed && "rotate-90")}
                            />
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                  {collapsed ? (
                    amounts && <p className="caption-style text-subtle truncate px-1.5 pb-1" title={amounts}>{amounts}</p>
                  ) : (
                  <div
                    data-stage-cards=""
                    className="relative flex min-h-0 cursor-default flex-col gap-1.5 overflow-y-auto overscroll-y-contain"
                    onClick={(event) => {
                      if (event.target === event.currentTarget && !closedStage) setComposerStage(stage.id);
                    }}
                  >
                    {cards.map((opportunity) => (
                      <BoardCard
                        key={opportunity.id}
                        opportunity={opportunity}
                        board={board}
                        proposal={proposals[opportunity.id]}
                        taskCount={taskCounts[opportunity.companyId] ?? 0}
                        lastActivity={lastActivities[opportunity.companyId]}
                        viewerId={viewer.id}
                        today={today}
                        label={`${opportunity.name}, ${stage.name}`}
                        dragging={cardDragId === opportunity.id}
                        desktop
                        onPointerDown={(event) => beginCardDrag(event, opportunity.id)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            openCard(opportunity);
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
                            moveCard(opportunity.id, direction);
                            window.requestAnimationFrame(() =>
                              document.querySelector<HTMLElement>(`[data-opportunity-id="${opportunity.id}"]`)?.focus(),
                            );
                            return;
                          }
                          focusAdjacentColumnCard(event.currentTarget, direction);
                        }}
                      />
                    ))}
                    {wide && composerStage === stage.id ? (
                      <div data-composer="">
                        <OpportunityComposer
                          key={stage.id}
                          id={`compose-${stage.id}`}
                          board={board ?? null}
                          stages={ordered}
                          stageId={stage.id}
                          layout="card"
                          autoFocus
                          onClose={closeComposer}
                        />
                      </div>
                    ) : (
                      !closedStage && (
                        <button
                          type="button"
                          data-composer=""
                          onClick={() => setComposerStage(stage.id)}
                          className="text-subtle hover:text-foreground focus-visible:ring-ring/60 flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-[13px] leading-5 outline-none hover:bg-white/5 focus-visible:ring-2"
                        >
                          <PlusIcon aria-hidden className="size-3" />
                          {board ? "Add company" : "Add opportunity"}
                          <span className="sr-only"> to {stage.name}</span>
                        </button>
                      )
                    )}
                  </div>
                  )}
                </section>
              </div>
            );
          })}
          <div className="flex shrink-0" onMouseEnter={() => setHovered(shown.length)}>
            <StageInsert
              label="Add a stage at the end"
              shown={dragId === null && (hovered === shown.length - 1 || hovered === shown.length)}
              disabled={adding || savingOrder || shown.length >= 20}
              onAdd={() => insertStage(shown.length)}
              onHover={() => setHovered(shown.length)}
            />
          </div>
        </div>
        </>
      ) : (
      <KeyboardList className="flex min-h-0 flex-1 flex-col">
      <RecordList
        count={opportunities.length}
        footer={<OpportunityComposer id="list-add" board={board ?? null} stages={ordered} layout="row" />}
        empty={
          board
            ? query
              ? "No matches"
              : "No companies"
            : query
              ? "No matches"
              : "No opportunities"
        }
      >
        {opportunities.map((opportunity) =>
          board ? (
            <RecordRow
              key={opportunity.id}
              mark={<Monogram name={opportunity.companyName || opportunity.name} />}
              title={opportunity.companyName ?? opportunity.name}
              meta={[opportunity.stageName ?? "No stage", cardMeta(opportunity)].filter(Boolean).join(" · ")}
              onClick={() => edit(opportunity)}
              action={opportunity.companyHealth ? <HealthMark health={opportunity.companyHealth} /> : undefined}
            />
          ) : (
          <RecordRow
            key={opportunity.id}
            mark={<Monogram name={opportunity.companyName || opportunity.name} />}
            title={opportunity.name}
            meta={`${opportunity.stageName ?? "No stage"} · ${formatMoney(opportunity.value, opportunity.currency)}`}
            href={dealHref(opportunity.id)}
            action={
              <span className="flex items-center gap-2">
                {proposals[opportunity.id] ? (
                  <Link
                    href={proposals[opportunity.id].href}
                    onClick={(event) => event.stopPropagation()}
                    title={`Proposal: ${proposals[opportunity.id].title}`}
                    className="hidden rounded-full sm:inline-flex"
                  >
                    <Tag tone={statusTag(proposals[opportunity.id].status).tone}>Proposal {statusTag(proposals[opportunity.id].status).label.toLowerCase()}</Tag>
                  </Link>
                ) : null}
                {opportunity.companyName && opportunity.companyId ? (
                  <EntityChip name={opportunity.companyName} href={companyHref(opportunity.companyId)} />
                ) : null}
                <Tag tone={opportunity.status === "won" ? "green" : opportunity.status === "lost" ? "red" : "blue"}>
                  {opportunity.status === "won" ? "Won" : opportunity.status === "lost" ? "Lost" : "Open"}
                </Tag>
              </span>
            }
          />
          ),
        )}
      </RecordList>
      </KeyboardList>
      )}
      <Pager
        page={page}
        count={opportunities.length}
        total={total}
        noun={board ? ["company", "companies"] : ["opportunity", "opportunities"]}
      />
      <Sheet open={moving !== null} onOpenChange={(next) => !next && setMoving(null)}>
        <SheetContent side="bottom">
          <SheetHeader>
            <SheetTitle className="truncate">Move {moving ? (board ? (moving.companyName ?? moving.name) : moving.name) : ""}</SheetTitle>
            <SheetDescription className="sr-only">Pick a stage</SheetDescription>
            <SheetCloseButton />
          </SheetHeader>
          <div className="flex flex-col gap-0.5 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {ordered.map((stage) => {
              const current = moving?.stageId === stage.id;
              return (
                <Button
                  key={stage.id}
                  variant="item"
                  size="md"
                  disabled={current}
                  aria-current={current ? "true" : undefined}
                  onClick={() => {
                    if (moving) moveCardTo(moving.id, stage.id);
                    setMoving(null);
                  }}
                  className="hit h-11 items-center justify-between"
                >
                  <span>{stage.name}</span>
                  {current && <span className="caption-style text-subtle">Current</span>}
                </Button>
              );
            })}
          </div>
        </SheetContent>
      </Sheet>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="sm:w-[480px] sm:max-w-[480px]">
          <SheetHeader>
            <SheetTitle>
              {board ? (editing?.companyName ?? editing?.name) : "Edit opportunity"}
            </SheetTitle>
            <SheetDescription className="sr-only">{board ? "Card details" : "Opportunity details"}</SheetDescription>
            <SheetCloseButton />
          </SheetHeader>
          {board ? (
            <BoardCardEditor
              key={`${editing?.id ?? "new"}-${session}`}
              board={board}
              editing={editing}
              stages={ordered}
              onClose={close}
            />
          ) : (
            <OpportunityEditor
              key={`${editing?.id ?? "new"}-${session}`}
              editing={editing}
              stages={ordered}
              onClose={close}
            />
          )}
        </SheetContent>
      </Sheet>
      {board && (
        <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
          <SheetContent side="right" className="sm:w-[480px] sm:max-w-[480px]">
            <SheetHeader>
              <SheetTitle>Board settings</SheetTitle>
              <SheetDescription className="sr-only">Name, stages and automation for {board.name}</SheetDescription>
              <SheetCloseButton />
            </SheetHeader>
            {settingsOpen && (
              <BoardSettings
                board={{ ...board, stages: ordered }}
                count={total}
                onClose={() => setSettingsOpen(false)}
              />
            )}
          </SheetContent>
        </Sheet>
      )}
    </section>
  );
}

function pickedCompany(editing: Opportunity | null): PickedRecord | null {
  return editing?.companyId ? { id: editing.companyId, name: editing.companyName ?? editing.name } : null;
}

function pickedContact(editing: Opportunity | null): PickedRecord | null {
  if (!editing?.primaryContactId) return null;
  return { id: editing.primaryContactId, name: editing.primaryContactName ?? "Current contact", company: pickedCompany(editing) };
}

function OpportunityEditor({
  editing,
  stages,
  onClose,
}: {
  editing: Opportunity | null;
  stages: PipelineStage[];
  onClose: () => void;
}) {
  const [state, action, pending] = useActionState(saveOpportunityAction, {} as RecordActionState);
  const [hasCompany, setHasCompany] = useState(Boolean(editing?.companyId));
  useEffect(() => {
    if (state.ok) onClose();
  }, [state, onClose]);

  return (
    <form action={action} className="flex min-h-0 flex-1 flex-col">
      <input type="hidden" name="id" value={editing?.id ?? ""} />
      <div className="flex flex-col gap-4 overflow-auto p-5">
        {state.error && !state.ok && (
          <p role="alert" className="caption-style text-danger">
            {state.error}
          </p>
        )}
        <label className="flex flex-col gap-2" htmlFor="opp-name">
          <span className="caption-style text-subtle">Name</span>
          <Input id="opp-name" name="name" required defaultValue={editing?.name ?? ""} />
        </label>
        <CompanyContactFields
          idPrefix="opp"
          initialCompany={pickedCompany(editing)}
          initialContact={pickedContact(editing)}
          contactLabel="Contact"
          onCompanyChange={(company) => setHasCompany(Boolean(company))}
        >
          <RecordSelect
            id="opp-stage"
            name="stageId"
            label="Stage"
            defaultValue={editing?.stageId ?? stages[0]?.id ?? "none"}
          >
            <option value="none">Default stage</option>
            {stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.name}
              </option>
            ))}
          </RecordSelect>
        </CompanyContactFields>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-2" htmlFor="opp-value">
            <span className="caption-style text-subtle">Value</span>
            <Input id="opp-value" name="value" inputMode="decimal" defaultValue={editing?.value ?? ""} />
          </label>
          <label className="flex flex-col gap-2" htmlFor="opp-currency">
            <span className="caption-style text-subtle">Currency</span>
            <Input id="opp-currency" name="currency" defaultValue={editing?.currency ?? "GBP"} maxLength={3} />
          </label>
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <label className="caption-style text-subtle" htmlFor="opp-close">
            Close date
          </label>
          <DatePicker
            id="opp-close"
            name="expectedCloseDate"
            defaultValue={editing?.expectedCloseDate ?? ""}
          />
        </div>
        <label className="flex flex-col gap-2" htmlFor="opp-source">
          <span className="caption-style text-subtle">Source</span>
          <Input id="opp-source" name="source" defaultValue={editing?.source ?? ""} />
        </label>
      </div>
      <SheetFooter>
        <Button variant="subtle" size="sm" type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          type="submit"
          disabled={pending || !hasCompany}
          data-shortcut="save"
          title="Save (⌘S)"
        >
          {pending ? "Saving…" : "Save"}
        </Button>
      </SheetFooter>
    </form>
  );
}

function placeOpportunity(
  opportunities: Opportunity[],
  stages: PipelineStage[],
  id: string,
  stageId: string,
) {
  const stage = stages.find((item) => item.id === stageId);
  const current = opportunities.find((item) => item.id === id);
  if (!stage || !current || current.stageId === stageId) return opportunities;
  const status: OpportunityStatus = stage.isWon ? "won" : stage.isLost ? "lost" : "open";
  return opportunities.map((item) =>
    item.id === id
      ? {
          ...item,
          stageId,
          stageName: stage.name,
          pipelineId: stage.pipelineId,
          status,
        }
      : item,
  );
}

function reorderStages(stages: PipelineStage[], from: number, to: number) {
  const next = stages.slice();
  const [stage] = next.splice(from, 1);
  next.splice(to, 0, stage);
  return next;
}

function stageDraft(stage: PipelineStage): StageDraft {
  return {
    id: stage.id,
    name: stage.name,
    probability: stage.probability,
    isWon: stage.isWon,
    isLost: stage.isLost,
  };
}

function unusedStageName(stages: PipelineStage[]) {
  const names = new Set(stages.map((stage) => stage.name.toLowerCase()));
  if (!names.has("new stage")) return "New stage";
  for (let count = 2; count < 50; count += 1) {
    const candidate = `New stage ${count}`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
  return "New stage";
}

function probabilityAt(stages: PipelineStage[], index: number) {
  const left = stages[index - 1];
  const right = stages[index];
  if (left && right && !left.isWon && !left.isLost && !right.isWon && !right.isLost) {
    return Math.round((left.probability + right.probability) / 2);
  }
  if (left && !left.isWon && !left.isLost) return left.probability;
  return 20;
}

function StageInsert({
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

function boardColumns() {
  return [...document.querySelectorAll<HTMLElement>("[data-stage-column]")];
}

function columnCards(column: Element | null | undefined) {
  return column ? [...column.querySelectorAll<HTMLElement>("[data-opportunity]")] : [];
}

function focusBoardCard(stageId: string, index: number) {
  const column = document.querySelector(`[data-stage-column][data-stage-id="${stageId}"]`);
  const cards = columnCards(column);
  cards[Math.min(index, cards.length - 1)]?.focus();
}

function focusStageButton(stageId: string) {
  document.querySelector<HTMLElement>(`[data-stage-button="${stageId}"]`)?.focus();
}

function focusAdjacentStage(stageId: string, direction: -1 | 1) {
  const columns = boardColumns();
  const index = columns.findIndex((column) => column.dataset.stageId === stageId);
  const next = columns[index + direction]?.dataset.stageId;
  if (next) focusStageButton(next);
}

function focusCardInColumn(card: HTMLElement, direction: -1 | 1) {
  const cards = columnCards(card.closest("[data-stage-column]"));
  const index = cards.indexOf(card);
  const next = cards[index + direction];
  if (next) {
    next.focus();
    return;
  }
  if (direction < 0) {
    const stageId = card.closest<HTMLElement>("[data-stage-column]")?.dataset.stageId;
    if (stageId) focusStageButton(stageId);
  }
}

function focusAdjacentColumnCard(card: HTMLElement, direction: -1 | 1) {
  const columns = boardColumns();
  const column = card.closest<HTMLElement>("[data-stage-column]");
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

function cardMeta(opportunity: Opportunity) {
  return [
    opportunity.primaryContactName,
    opportunity.expectedCloseDate ? `Due ${formatDateLabel(opportunity.expectedCloseDate)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function BoardTitle({ board }: { board: Board }) {
  const router = useRouter();
  const [naming, setNaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);

  async function save(value: string) {
    setNaming(false);
    const name = value.trim();
    if (cancelled.current || !name || name === board.name) {
      cancelled.current = false;
      return;
    }
    const result = await updateBoardAction(board.id, { name });
    if (result.error) {
      setError(result.error);
      return;
    }
    setError(null);
    router.refresh();
  }

  return (
    <div className="flex min-w-0 flex-col">
      {naming ? (
        <Input
          autoFocus
          aria-label="Board name"
          defaultValue={board.name}
          maxLength={120}
          className="h-8 max-w-xs"
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              cancelled.current = true;
              event.currentTarget.blur();
            }
          }}
          onBlur={(event) => save(event.currentTarget.value)}
        />
      ) : (
        <h1 className="truncate">
          <button
            type="button"
            title="Rename board"
            onClick={() => setNaming(true)}
            className="focus-visible:ring-ring/60 max-w-full cursor-text truncate rounded-sm border-0 bg-transparent p-0 text-left font-[inherit] text-inherit outline-none focus-visible:ring-2"
          >
            {board.name}
          </button>
        </h1>
      )}
      {error && (
        <span role="alert" className="caption-style text-danger truncate">
          {error}
        </span>
      )}
    </div>
  );
}

function BoardCardEditor({
  board,
  editing,
  stages,
  onClose,
}: {
  board: Board;
  editing: Opportunity | null;
  stages: PipelineStage[];
  onClose: () => void;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(saveOpportunityAction, {} as RecordActionState);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  useEffect(() => {
    if (state.ok) onClose();
  }, [state, onClose]);

  const [hasCompany, setHasCompany] = useState(Boolean(editing?.companyId));
  const formId = `board-card-${editing?.id ?? "new"}`;
  const error = removeError ?? (state.error && !state.ok ? state.error : null);

  async function remove() {
    if (!editing) return;
    setRemoving(true);
    const result = await removeCardAction(editing.id);
    setRemoving(false);
    if (result.error) {
      setRemoveError(result.error);
      return;
    }
    onClose();
    router.refresh();
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-6 overflow-auto p-5">
        <form id={formId} action={action} className="flex flex-col gap-4">
          <input type="hidden" name="id" value={editing?.id ?? ""} />
          <input type="hidden" name="pipelineId" value={board.id} />
          {editing && <input type="hidden" name="name" value={editing.name} />}
          {error && (
            <p role="alert" className="caption-style text-danger">
              {error}
            </p>
          )}
          <CompanyContactFields
            idPrefix="card"
            initialCompany={pickedCompany(editing)}
            initialContact={pickedContact(editing)}
            contactLabel="Contact"
            onCompanyChange={(company) => setHasCompany(Boolean(company))}
          >
            <RecordSelect id="card-stage" name="stageId" label="Stage" defaultValue={editing?.stageId ?? stages[0]?.id ?? ""}>
              {stages.map((stage) => (
                <option key={stage.id} value={stage.id}>
                  {stage.name}
                </option>
              ))}
            </RecordSelect>
          </CompanyContactFields>
          <div className="flex min-w-0 flex-col gap-2">
            <label className="caption-style text-subtle" htmlFor="card-due">
              Due
            </label>
            <DatePicker id="card-due" name="expectedCloseDate" defaultValue={editing?.expectedCloseDate ?? ""} />
          </div>
        </form>
        {editing && <BoardCardContext companyId={editing.companyId} companyName={editing.companyName ?? editing.name} />}
      </div>
      <SheetFooter>
        {editing ? (
          <HoldButton disabled={removing} onConfirm={() => void remove()}>
            Hold to remove from board
          </HoldButton>
        ) : (
          <span />
        )}
        <span className="flex items-center gap-2">
          <Button variant="subtle" size="sm" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="submit"
            form={formId}
            disabled={pending || !hasCompany}
            data-shortcut="save"
            title="Save (⌘S)"
          >
            {pending ? "Saving…" : "Save"}
          </Button>
        </span>
      </SheetFooter>
    </div>
  );
}

type BoardFilters = { mine: boolean; tag: string; closing: boolean };

type StageFigure = { count: number; amounts: StageAmount[] };

const WIDE_QUERY = "(min-width: 768px)";

function subscribeWide(onChange: () => void) {
  const media = window.matchMedia(WIDE_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function useWideBoard() {
  return useSyncExternalStore(
    subscribeWide,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => true,
  );
}

function stageFigures(totals: StageTotal[], loaded: Opportunity[], current: Opportunity[]) {
  const figures = new Map<string, StageFigure>();
  for (const total of totals) {
    if (total.stageId) figures.set(total.stageId, { count: total.count, amounts: total.amounts });
  }
  const before = new Map(loaded.map((item) => [item.id, item]));
  function shift(stageId: string | null, item: Opportunity, sign: 1 | -1) {
    if (!stageId) return;
    const figure = figures.get(stageId) ?? { count: 0, amounts: [] };
    const amount = Number(item.value ?? 0);
    figures.set(stageId, {
      count: Math.max(0, figure.count + sign),
      amounts: addAmount(figure.amounts, item.currency, Number.isFinite(amount) ? sign * amount : 0).filter(
        (entry) => entry.amount > 0.004,
      ),
    });
  }
  for (const item of current) {
    const previous = before.get(item.id);
    if (!previous || previous.stageId === item.stageId) continue;
    shift(previous.stageId, previous, -1);
    shift(item.stageId, item, 1);
  }
  return figures;
}

function listSummary(
  view: "list" | "board",
  board: Board | undefined,
  total: number,
  stages: PipelineStage[],
  figureFor: (stageId: string) => StageFigure,
) {
  if (view === "board" && !board) {
    const open = stages.filter((stage) => !stage.isWon && !stage.isLost).map((stage) => figureFor(stage.id));
    const count = open.reduce((sum, figure) => sum + figure.count, 0);
    const amounts = amountsLabel(mergeAmounts(open.map((figure) => figure.amounts)));
    return amounts ? `${count} open · ${amounts}` : `${count} open`;
  }
  if (board) return `${total} ${total === 1 ? "company" : "companies"}`;
  return `${total} ${total === 1 ? "opportunity" : "opportunities"}`;
}

const DUE_CHIP: Record<DueTone, string> = {
  overdue: "bg-danger/12 text-danger",
  soon: "bg-warning/12 text-warning",
  later: "bg-surface-raised text-soft",
};

function BoardCard({
  opportunity,
  board,
  proposal,
  taskCount,
  lastActivity,
  viewerId,
  today,
  label,
  dragging = false,
  desktop = false,
  onPointerDown,
  onKeyDown,
}: {
  opportunity: Opportunity;
  board: Board | undefined;
  proposal: DealProposal | undefined;
  taskCount: number;
  lastActivity: LastActivity | undefined;
  viewerId: string;
  today: string;
  label: string;
  dragging?: boolean;
  desktop?: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  const title = board ? (opportunity.companyName ?? opportunity.name) : opportunity.name;
  const value = wholeMoney(opportunity.value, opportunity.currency);
  const meta = board
    ? opportunity.primaryContactName
    : [opportunity.companyName ?? "No company", value].filter(Boolean).join(" · ");
  const close = opportunity.expectedCloseDate;
  const tone: DueTone = close && opportunity.status === "open" ? dueTone(close, today) : "later";
  const shownTags = opportunity.companyTags.slice(0, 3);
  const hiddenTags = opportunity.companyTags.length - shownTags.length;
  return (
    <div
      data-opportunity={desktop ? "" : undefined}
      data-opportunity-id={desktop ? opportunity.id : undefined}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-keyshortcuts={desktop ? "Enter Shift+ArrowLeft Shift+ArrowRight" : "Enter"}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      className={cn(
        "border-border bg-card flex shrink-0 cursor-grab flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left select-none focus-visible:ring-2 focus-visible:ring-ring/60 [-webkit-touch-callout:none]",
        dragging && "cursor-grabbing opacity-70",
      )}
    >
      <span className="flex items-start gap-2">
        {opportunity.companyHealth && <HealthDot health={opportunity.companyHealth} className="mt-1.5" />}
        <span className="min-w-0 flex-1 text-[14px] leading-5 break-words">{title}</span>
      </span>
      {meta && <span className="caption-style text-subtle truncate">{meta}</span>}
      {shownTags.length > 0 && (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {shownTags.map((tag) => (
            <TagChip key={tag} name={tag} size="sm" />
          ))}
          {hiddenTags > 0 && (
            <span className="text-faint text-[11px]" title={opportunity.companyTags.slice(3).join(", ")}>
              +{hiddenTags}
            </span>
          )}
        </span>
      )}
      <span className="text-subtle flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] leading-4">
        {close && (
          <span
            className={cn("inline-flex h-5 items-center rounded-md px-1.5 whitespace-nowrap", DUE_CHIP[tone])}
            title={tone === "overdue" ? "Overdue" : board ? "Due" : "Close date"}
          >
            {dueLabel(close, today)}
          </span>
        )}
        {taskCount > 0 && (
          <span className="inline-flex items-center gap-1" title="Your open tasks">
            <TaskIcon aria-hidden className="size-3" />
            {taskCount}
            <span className="sr-only">{taskCount === 1 ? " open task" : " open tasks"}</span>
          </span>
        )}
        {!board && proposal && (
          <span className="inline-flex items-center gap-1" title={`Proposal: ${proposal.title}`}>
            <ProposalIcon aria-hidden className="size-3" />
            {statusTag(proposal.status).label}
          </span>
        )}
        {board && lastActivity && (
          <span className="text-faint whitespace-nowrap" title="Last activity">
            {activityAgo(lastActivity.type, lastActivity.occurredAt)}
          </span>
        )}
        {opportunity.ownerId && (
          <span className="ml-auto inline-flex" title={`Owner: ${opportunity.ownerName ?? "Former member"}`}>
            <MemberAvatar
              member={opportunity.ownerName ? { id: opportunity.ownerId, name: opportunity.ownerName } : null}
              viewerId={viewerId}
              size="xs"
            />
            <span className="sr-only">Owner: {opportunity.ownerName ?? "Former member"}</span>
          </span>
        )}
      </span>
    </div>
  );
}
