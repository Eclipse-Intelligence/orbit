"use client";

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import HoldButton from "@/components/_ui/hold-button";
import { Input } from "@/components/_ui/input";
import { changeTaskChecklistAction, taskPanelExtrasAction } from "@/app/(crm)/tasks/board";
import { ActorMark } from "@/components/assistant/agent-mark";
import { askedByLine } from "@/lib/authorship";
import { activityDay, formatWhen } from "@/lib/companies";
import type { TaskActivityItem } from "@/lib/crm/task-activity";
import type { ChecklistChange } from "@/lib/crm/task-checklist";
import type { Task, TaskBoardColumn, TaskChecklistItem } from "@/lib/crm/types";
import { cn } from "@/lib/utils";
import CheckIcon from "@/public/assets/images/assistant/check.svg";
import CloseIcon from "@/public/assets/images/mail/close.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import ChevronDownIcon from "@/public/assets/images/_common/chevron-down.svg";

const SAVE_FAILED = "Couldn't save. Try again.";

export function useTaskExtras(taskId: string) {
  const [checklist, setChecklist] = useState<TaskChecklistItem[] | null>(null);
  const [activity, setActivity] = useState<TaskActivityItem[] | null>(null);
  const [columns, setColumns] = useState<TaskBoardColumn[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(0);
  const load = useCallback(() => {
    const ticket = ++loaded.current;
    void taskPanelExtrasAction(taskId)
      .catch(() => ({ error: "Couldn't load the task. Try again." }))
      .then((result: { checklist?: TaskChecklistItem[]; activity?: TaskActivityItem[]; columns?: TaskBoardColumn[]; error?: string }) => {
        if (ticket !== loaded.current) return;
        if (result.error) {
          setError(result.error);
          return;
        }
        setError(null);
        setChecklist(result.checklist ?? []);
        setActivity(result.activity ?? []);
        setColumns(result.columns ?? []);
      });
  }, [taskId]);
  useEffect(() => {
    load();
  }, [load]);
  return { checklist, setChecklist, activity, columns, error, setError, reload: load };
}

type Extras = ReturnType<typeof useTaskExtras>;

export function TaskChecklist({ task, canChange, extras }: { task: Task; canChange: boolean; extras: Extras }) {
  const router = useRouter();
  const { checklist, setChecklist } = extras;
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ id: string; value: string; saving: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const addRef = useRef<HTMLInputElement>(null);
  const items = checklist ?? [];
  const done = items.filter((item) => item.doneAt).length;

  async function send(change: ChecklistChange, optimistic: TaskChecklistItem[] | null) {
    const previous = checklist;
    if (optimistic) setChecklist(optimistic);
    setError(null);
    const result = await changeTaskChecklistAction(task.id, change).catch(() => ({ error: SAVE_FAILED }) as { checklist?: TaskChecklistItem[]; error?: string });
    if (result.error || !result.checklist) {
      setChecklist(previous);
      setError(result.error ?? SAVE_FAILED);
      return false;
    }
    setChecklist(result.checklist);
    extras.reload();
    router.refresh();
    return true;
  }

  function toggle(item: TaskChecklistItem) {
    if (!canChange) return;
    const next = items.map((entry) => (entry.id === item.id ? { ...entry, doneAt: item.doneAt ? null : new Date().toISOString(), doneByAgent: false, doneByWriter: null } : entry));
    void send({ action: item.doneAt ? "untick" : "tick", itemId: item.id }, next);
  }

  function remove(item: TaskChecklistItem) {
    void send({ action: "remove", itemId: item.id }, items.filter((entry) => entry.id !== item.id));
  }

  async function rename(item: TaskChecklistItem, value: string) {
    const body = value.replace(/\s+/g, " ").trim();
    if (!body || body === item.body) {
      setEditing(null);
      return;
    }
    setEditing({ id: item.id, value, saving: true });
    const saved = await send({ action: "edit", itemId: item.id, body }, null);
    setEditing((current) => (current?.id !== item.id ? current : saved ? null : { ...current, saving: false }));
  }

  async function add() {
    const body = draft.replace(/\s+/g, " ").trim();
    if (!body || adding) return;
    setAdding(true);
    const saved = await send({ action: "add", body }, null);
    setAdding(false);
    if (saved) {
      setDraft("");
      window.requestAnimationFrame(() => addRef.current?.focus());
    }
  }

  function onAddKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void add();
    }
  }

  const failed = extras.error ? (
    <p role="alert" className="caption-style text-danger">
      Couldn&apos;t load the checklist.{" "}
      <Button variant="link" size="none" onClick={extras.reload} className="hit text-danger caption-style">
        Try again.
      </Button>
    </p>
  ) : null;
  if (checklist === null) return failed;
  if (!canChange && items.length === 0) return failed;

  return (
    <section aria-label="Checklist" className="flex flex-col gap-2">
      <h3 className="eyebrow-style flex items-center gap-2">
        Checklist
        {items.length > 0 && (
          <span className="text-subtle tabular-nums">
            {done}/{items.length}
          </span>
        )}
      </h3>
      {items.length > 0 && (
        <ul className="flex flex-col">
          {items.map((item) => (
            <li key={item.id} className="group/item flex min-h-9 items-center [@media(pointer:coarse)]:min-h-11 gap-2.5 rounded-lg px-1">
              <button
                type="button"
                role="checkbox"
                aria-checked={Boolean(item.doneAt)}
                aria-label={item.body}
                disabled={!canChange}
                onClick={() => toggle(item)}
                className={cn(
                  "hit relative flex size-4 shrink-0 items-center justify-center rounded-[5px] transition-colors duration-150 enabled:cursor-pointer disabled:cursor-default",
                  item.doneAt ? "bg-success text-white" : "border-line-strong border enabled:hover:border-white/40",
                )}
              >
                {item.doneAt && <CheckIcon aria-hidden className="size-2.5" />}
              </button>
              {editing?.id === item.id ? (
                <Input
                  autoFocus
                  aria-label="Item"
                  value={editing.value}
                  readOnly={editing.saving}
                  maxLength={500}
                  className="h-8 flex-1"
                  onChange={(event) => setEditing({ id: item.id, value: event.target.value, saving: false })}
                  onBlur={(event) => {
                    if (!editing.saving) void rename(item, event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setEditing(null);
                    }
                  }}
                />
              ) : canChange ? (
                <button
                  type="button"
                  onClick={() => setEditing({ id: item.id, value: item.body, saving: false })}
                  aria-label={`Edit “${item.body}”`}
                  className={cn("min-w-0 flex-1 cursor-text py-1.5 text-left text-[14px] leading-5 break-words", item.doneAt && "text-subtle line-through")}
                >
                  {item.body}
                </button>
              ) : (
                <span className={cn("min-w-0 flex-1 py-1.5 text-[14px] leading-5 break-words", item.doneAt && "text-subtle line-through")}>{item.body}</span>
              )}
              {item.doneAt && item.doneByWriter && <ActorMark kind={item.doneByWriter.kind} name={`Ticked by ${item.doneByWriter.name}`} />}
              {canChange && editing?.id !== item.id && (
                <span className="flex shrink-0 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/item:opacity-100 [@media(hover:hover)]:group-hover/item:opacity-100">
                  <HoldButton
                    tone="neutral"
                    onConfirm={() => remove(item)}
                    holding={<CloseIcon aria-hidden className="size-3" />}
                    className="h-7 px-2 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:px-3"
                  >
                    <CloseIcon aria-hidden className="size-3" />
                    <span className="sr-only">Hold to remove “{item.body}”</span>
                  </HoldButton>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {canChange && (
        <div className="flex items-center gap-2.5 px-1">
          <PlusIcon aria-hidden className="text-subtle size-3 shrink-0" />
          <Input
            ref={addRef}
            aria-label="Add an item"
            placeholder="Add an item"
            value={draft}
            maxLength={500}
            disabled={adding}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onAddKey}
            className="h-8 flex-1"
          />
        </div>
      )}
      {error && (
        <p role="alert" className="caption-style text-danger">
          {error}
        </p>
      )}
      {failed}
    </section>
  );
}

export function TaskActivity({ extras, now }: { extras: Extras; now: number }) {
  const { activity } = extras;
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (!activity || activity.length === 0) return null;
  return (
    <section aria-label="Activity" className="flex flex-col gap-2">
      <Button variant="ghost" size="none" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen((value) => !value)} className="hit eyebrow-style text-foreground -mx-1 self-start px-1 py-0.5">
        <ChevronDownIcon aria-hidden className={cn("text-subtle ease-power3-out size-3 transition-transform duration-150", !open && "-rotate-90")} />
        Activity
        <span className="text-subtle tabular-nums">{activity.length}</span>
      </Button>
      {open && (
        <ol id={listId} className="flex flex-col gap-1.5">
          {activity.map((item) => (
            <li key={item.id} className="caption-style text-soft flex items-start gap-2">
              <ActorMark kind={item.kind} name={item.who} size="xs" decorative />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="text-foreground">{item.who}</span> {item.text.charAt(0).toLowerCase() + item.text.slice(1)}
                {item.askedBy && <span className="text-subtle"> · {askedByLine(item.askedBy)}</span>}
              </span>
              <time dateTime={item.at} title={formatWhen(item.at)} className="text-subtle shrink-0 tabular-nums">
                {activityDay(item.at, now)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
