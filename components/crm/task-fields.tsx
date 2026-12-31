"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type SVGProps } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useComposer } from "@/components/mail/compose-dock";
import Button, { buttonVariants } from "@/components/_ui/button";
import { Kbd } from "@/components/_ui/command";
import { DatePicker, DueDatePicker } from "@/components/_ui/date-picker";
import { Textarea } from "@/components/_ui/textarea";
import { Monogram } from "@/components/beautifui/record-marks";
import AssigneePicker, { MemberAvatar, type AssignableMember } from "@/components/crm/assignee-picker";
import ReminderSelect from "@/components/crm/reminder-select";
import { DurationMenu, ReminderTimePrompt, ScheduleMenu } from "@/components/crm/task-timing";
import { isRepeating, ownsRepeat, RepeatField, runsSeries, SCOPE_LATER, SkipButton, useRepeatScope, type RepeatScope } from "@/components/crm/task-repeat";
import { keepsSeriesOwner, scopeChange, skipsBesideRepeat, waitsForScope } from "@/lib/task-repeat-menu";
import { AgentMark } from "@/components/assistant/agent-mark";
import TaskLinkChips from "@/components/crm/task-link-chips";
import { ORBIT_AGENT_MENTION_ID, isAgentMentionId } from "@/lib/assistant/agent-mention";
import { ORBIT_AGENT_FOR } from "@/lib/assistant/task-run-labels";
import { useDocMention } from "@/components/crm/task-doc-mention";
import { othersSeeTask, TaskDocChips } from "@/components/crm/task-docs";
import LinkedText from "@/components/_ui/linked-text";
import { descriptionParts, partsSourceOffset, showsDescriptionLinks, type DescriptionPart } from "@/lib/task-doc-picks";
import type { Viewer } from "@/components/crm/viewer";
import { assignTaskAction } from "@/app/(crm)/records";
import TaskTitle, { ColleagueLink } from "@/components/crm/task-title";
import { TaskRecordLink } from "@/components/crm/task-workspace";
import { saveTaskDetailsAction, type TaskDetails } from "@/app/(crm)/discussions";
import { companyHref, contactHref } from "@/lib/crm/hrefs";
import { reminderLabel } from "@/lib/crm/reminder-options";
import { deadlineState } from "@/lib/crm/task-deadline";
import { isParked } from "@/lib/crm/task-parking";
import { taskSnoozeChoices } from "@/lib/crm/task-snooze";
import type { TitleColleague, TitleHere } from "@/lib/crm/task-title";
import type { Task } from "@/lib/crm/types";
import { pageHref, recordHref } from "@/lib/docs/routes";
import { threadHref } from "@/lib/mail/view";
import { timingSaves, type TimingValues } from "@/lib/timing-saves";
import { draftAfterSave, draftCommit, taskDrafts, type DraftChange, type DraftField } from "@/lib/task-drafts";
import { applyDraftNews, clearFields, draftFields, failFields, fieldError, fieldsOf, saveFailedMessage, unsavedDraftError, type FieldErrors } from "@/lib/task-field-errors";
import { dayOnlyNote, ownerSetsTime, ownerTimeLine, padDueHasTime } from "@/lib/task-pad";
import { formatDateLabel, formatDateTimeLabel } from "@/lib/date-input";
import { durationLabel, localInstant } from "@/lib/crm/task-time";
import { taskDueLabel } from "@/lib/crm/task-views";
import { appTimeZone, dateTimeInputValue, toIsoInstant } from "@/lib/time";
import { cn } from "@/lib/utils";
import ChevronDownIcon from "@/public/assets/images/_common/chevron-down.svg";
import ChatIcon from "@/public/assets/images/chat/chat.svg";
import ContactIcon from "@/public/assets/images/companies/sidebar/book-closed.svg";
import OpportunityIcon from "@/public/assets/images/companies/sidebar/clipboard.svg";
import FlagIcon from "@/public/assets/images/mail/flag.svg";
import MailIcon from "@/public/assets/images/mail/mail-open.svg";
import XIcon from "@/public/assets/images/companies/detail/x.svg";

export const TASK_CHIP =
  "h-7 w-auto max-w-full min-w-0 gap-1.5 rounded-full border-transparent bg-white/[0.06] px-2.5 text-[12.5px] leading-none text-soft hover:bg-white/10 hover:text-foreground";

const TOUCH = "hit";

const FORMATS = new Map<string, Intl.DateTimeFormat>();

export function formatTaskWhen(options: Intl.DateTimeFormatOptions, iso: string) {
  const timeZone = appTimeZone();
  const key = `${timeZone}|${JSON.stringify(options)}`;
  let format = FORMATS.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", { timeZone, ...options });
    FORMATS.set(key, format);
  }
  return format.format(new Date(iso));
}

function fitHeight(field: HTMLTextAreaElement) {
  field.style.height = "auto";
  field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
}

function useAutoSize(value: string) {
  const node = useRef<HTMLTextAreaElement | null>(null);
  const [attached, setAttached] = useState(0);
  const attach = useCallback((field: HTMLTextAreaElement | null) => {
    node.current = field;
    if (field) setAttached((count) => count + 1);
  }, []);
  useLayoutEffect(() => {
    const field = node.current;
    if (!field) return;
    fitHeight(field);
    let width = field.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (field.offsetWidth === width) return;
      width = field.offsetWidth;
      fitHeight(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [attached, value]);
  return attach;
}

export function canChangeTaskAs(viewer: Pick<Viewer, "id">, task: Pick<Task, "ownerId" | "createdByUserId">) {
  return task.ownerId === viewer.id || task.createdByUserId === viewer.id;
}

export function canRemoveTag(viewer: Pick<Viewer, "id">, task: Pick<Task, "ownerId" | "createdByUserId" | "repeat" | "completedAt">, person: string) {
  return !keepsSeriesOwner(task, person) && (person === viewer.id || canChangeTaskAs(viewer, task));
}

export function changersLine(names: string[]) {
  const people = [...new Set(names.filter(Boolean))];
  if (people.length === 0) return "";
  if (people.length === 1) return `${people[0]} can change it.`;
  return `${people.slice(0, -1).join(", ")} and ${people[people.length - 1]} can change it.`;
}

export function firstName(name: string | null | undefined) {
  return name?.trim().split(/\s+/)[0] ?? "";
}

function caretAt(heading: HTMLElement, x: number, y: number) {
  const point = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const position = point.caretPositionFromPoint?.(x, y);
  const range = position ? { node: position.offsetNode, offset: position.offset } : (() => {
    const found = point.caretRangeFromPoint?.(x, y);
    return found ? { node: found.startContainer, offset: found.startOffset } : null;
  })();
  if (!range || !heading.contains(range.node)) return null;
  const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node === range.node) return total + range.offset;
    total += node.textContent?.length ?? 0;
  }
  return null;
}

type Source = { title: string; text: string; due: string; deadline: string; reminder: number | null; duration: number; ownerId: string | null };

export function dueValue(task: Pick<Task, "dueAt" | "dueDate" | "dueHasTime">) {
  if (!task.dueAt) return "";
  return task.dueHasTime ? dateTimeInputValue(task.dueAt) : (task.dueDate ?? dateTimeInputValue(task.dueAt).slice(0, 10));
}

function asksForTime(write: TaskDetails) {
  return Boolean(write.dueAt) || (write.remindMinutes !== undefined && write.remindMinutes !== null);
}

function touchesTiming(write: TaskDetails) {
  return write.dueAt !== undefined || write.dueDate !== undefined || write.deadline !== undefined || write.remindMinutes !== undefined || write.durationMinutes !== undefined;
}

function sourceOf(task: Task): Source {
  return {
    title: task.title,
    text: task.description?.trim() ?? "",
    due: dueValue(task),
    deadline: task.deadline ?? "",
    reminder: task.remindMinutes,
    duration: task.durationMinutes,
    ownerId: task.ownerId,
  };
}

function dueWrite(value: string): TaskDetails {
  if (!value) return { dueAt: null, remindMinutes: null };
  return padDueHasTime(value) ? { dueAt: localInstant(value), dueHasTime: true } : { dueDate: value };
}

const drafts = taskDrafts();
const DRAFT_FIELDS: DraftField[] = ["title", "text"];

export function useTaskDetails(task: Task, canChange: boolean, shown = true, viewerId: string | null = null) {
  const router = useRouter();
  const composer = useComposer();
  const source = sourceOf(task);
  const [draft] = useState(() => drafts.get(task.id));
  const latestDraftChange = useRef<(change: DraftChange) => void>(() => undefined);
  const [self] = useState(() => (change: DraftChange) => latestDraftChange.current(change));
  const [seen, setSeen] = useState(source);
  const [title, setTitle] = useState(draft?.title ?? source.title);
  const [text, setText] = useState(draft?.text ?? source.text);
  const [due, setDue] = useState(source.due);
  const [deadline, setDeadline] = useState(source.deadline);
  const [reminder, setReminder] = useState<number | null>(source.reminder);
  const [duration, setDuration] = useState(source.duration);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>(() => {
    const message = unsavedDraftError(draft);
    return message ? failFields([], draftFields(draft), message) : [];
  });
  const error = fieldError(errors);
  const setError = useCallback((message: string | null) => {
    setErrors((current) => (message ? failFields(current, ["other"], message) : clearFields(current, ["other"])));
  }, []);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const sent = useRef({ title: source.title, text: source.text });
  const [timing] = useState(() => timingSaves({ due: source.due, deadline: source.deadline, reminder: source.reminder, duration: source.duration }));
  const repeatScope = useRepeatScope(task);
  const declined = useRef<{ title?: string; text?: string }>({});
  const inflight = useRef<Partial<Record<DraftField, { value: string; done: Promise<boolean>; scoped: boolean }>>>({});
  const visible = useRef(shown);
  useEffect(() => {
    visible.current = shown;
    return () => {
      visible.current = false;
    };
  }, [shown]);
  if (
    seen.title !== source.title ||
    seen.text !== source.text ||
    seen.due !== source.due ||
    seen.deadline !== source.deadline ||
    seen.reminder !== source.reminder ||
    seen.duration !== source.duration ||
    seen.ownerId !== source.ownerId
  ) {
    setSeen(source);
    if (title.trim() === seen.title) setTitle(source.title);
    if (text.trim() === seen.text) setText(source.text);
    if (!timing.pending()) {
      if (due === seen.due) setDue(source.due);
      if (deadline === seen.deadline) setDeadline(source.deadline);
      if (reminder === seen.reminder) setReminder(source.reminder);
      if (duration === seen.duration) setDuration(source.duration);
    }
  }
  useEffect(() => {
    timing.observe({ due: source.due, deadline: source.deadline, reminder: source.reminder, duration: source.duration });
  }, [timing, source.due, source.deadline, source.reminder, source.duration]);
  useEffect(() => {
    sent.current = { title: source.title, text: source.text };
  }, [source.title, source.text]);

  function show(values: TimingValues) {
    setDue(values.due);
    setDeadline(values.deadline);
    setReminder(values.reminder);
    setDuration(values.duration);
  }

  async function save(write: TaskDetails, ask = true) {
    const timed = touchesTiming(write);
    const ticket = timed ? timing.start() : 0;
    const fields = fieldsOf(write);
    setNotice(null);
    if (!ask && waitsForScope(task, viewerId, write)) {
      setErrors((current) => failFields(current, fields, saveFailedMessage(fields)));
      return false;
    }
    const change = ask && ownsRepeat(task, viewerId) ? scopeChange(task, write) : null;
    let scope: RepeatScope | undefined = task.repeat?.current && !task.completedAt ? "this" : undefined;
    if (change) {
      const picked = await repeatScope.ask(change);
      if (picked === SCOPE_LATER) {
        const restore = timed ? timing.fail(ticket) : null;
        if (restore) show(restore);
        return false;
      }
      if (!picked) {
        const restore = timed ? timing.fail(ticket) : null;
        if (restore) show(restore);
        if (write.title !== undefined) declined.current.title = write.title;
        if (write.description !== undefined) declined.current.text = write.description ?? "";
        return false;
      }
      scope = picked;
    }
    let result: Awaited<ReturnType<typeof saveTaskDetailsAction>>;
    try {
      result = await saveTaskDetailsAction(task.id, write, scope);
    } catch {
      result = { error: saveFailedMessage(fields) };
    }
    if (result.error) {
      const restore = timed ? timing.fail(ticket) : null;
      if (restore) show(restore);
      const message = result.error;
      setErrors((current) => failFields(current, fields, message));
      if (!visible.current) composer.showToast({ message: result.error, tone: "alert" });
      return false;
    }
    setErrors((current) => clearFields(current, [...fields, "other"]));
    const applied = timed && result.saved ? timing.succeed(ticket, { due: dueValue(result.saved), deadline: result.saved.deadline ?? "", reminder: result.saved.remindMinutes, duration: result.saved.durationMinutes }) : null;
    if (timed && !result.saved) timing.fail(ticket);
    if (applied && result.saved) {
      show(applied);
      if (asksForTime(write) && result.saved.dueAt && !result.saved.dueHasTime) {
        const note = dayOnlyNote(task.ownerName);
        setNotice(note);
        if (!visible.current) composer.showToast({ message: note });
      }
    }
    setSaved(true);
    window.setTimeout(() => setSaved(false), 2000);
    router.refresh();
    return true;
  }

  function draftWrite(field: DraftField, value: string): TaskDetails {
    return field === "title" ? { title: value } : { description: value || null };
  }

  function saveDraft(field: DraftField, ask = true): Promise<boolean> {
    if (!canChange) return Promise.resolve(true);
    const previous = sent.current[field];
    const commit = draftCommit(field, field === "title" ? title : text, previous);
    const running = inflight.current[field];
    if (running && running.value === commit.value) return running.done;
    if (!ask && declined.current[field] === commit.value) return Promise.resolve(false);
    if (ask) delete declined.current[field];
    if (!commit.save) {
      if (field === "title" && commit.value !== title) setTitle(commit.value);
      setErrors((current) => clearFields(current, [field]));
      drafts.drop(self, task.id, field, previous);
      return Promise.resolve(true);
    }
    const next = commit.value;
    const write = draftWrite(field, next);
    sent.current[field] = next;
    const done: Promise<boolean> = save(write, ask).then((ok) => {
      if (inflight.current[field]?.done === done) delete inflight.current[field];
      if (!ok && sent.current[field] === next) sent.current[field] = previous;
      if (!ok && declined.current[field] === next) setErrors((current) => clearFields(current, [field]));
      if (draftAfterSave(ok) === "drop") drafts.drop(self, task.id, field, next);
      else drafts.keep(self, task.id, field, next, sent.current[field]);
      return ok;
    });
    inflight.current[field] = { value: next, done, scoped: ask && waitsForScope(task, viewerId, write) };
    return done;
  }

  function unsaved(field: DraftField) {
    return draftCommit(field, field === "title" ? title : text, sent.current[field]).save;
  }

  function waiting(field: DraftField) {
    const commit = draftCommit(field, field === "title" ? title : text, sent.current[field]);
    return commit.save && waitsForScope(task, viewerId, draftWrite(field, commit.value));
  }

  function holding() {
    if (!canChange) return false;
    return DRAFT_FIELDS.some((field) => inflight.current[field]?.scoped || waiting(field));
  }

  async function settle() {
    for (const field of DRAFT_FIELDS) {
      const running = inflight.current[field];
      if (running && !(await running.done)) return false;
    }
    for (const field of DRAFT_FIELDS) {
      if (!unsaved(field)) continue;
      if (!(await saveDraft(field, true))) return false;
    }
    return true;
  }

  function saveTitle(ask = true) {
    void saveDraft("title", ask);
  }

  function saveText(ask = true) {
    void saveDraft("text", ask);
  }

  function flush() {
    saveTitle(false);
    saveText(false);
  }

  const textToSave = useRef(false);
  const latestSaveText = useRef(saveText);
  useEffect(() => {
    latestSaveText.current = saveText;
  });
  useEffect(() => {
    if (!textToSave.current) return;
    textToSave.current = false;
    latestSaveText.current();
  }, [text]);

  function writeText(update: (current: string) => string) {
    textToSave.current = true;
    setText((current) => {
      const next = update(current);
      if (next === current) textToSave.current = false;
      return next;
    });
  }

  function onDraftChange(change: DraftChange) {
    if (change.id !== task.id) return;
    const field = change.field;
    const next = applyDraftNews(change, field === "title" ? title.trim() : text.trim(), sent.current[field]);
    sent.current[field] = next.sent;
    if (next.show !== null) {
      if (field === "title") setTitle(next.show);
      else setText(next.show);
    }
    if (next.error === "fail") setErrors((current) => failFields(current, [field], saveFailedMessage([field])));
    if (next.error === "clear") setErrors((current) => clearFields(current, [field]));
  }

  useEffect(() => {
    latestDraftChange.current = onDraftChange;
  });
  useEffect(() => drafts.watch(self), [self]);

  const latestFlush = useRef(flush);
  useEffect(() => {
    latestFlush.current = flush;
  });
  useEffect(() => {
    const leave = () => latestFlush.current();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      latestFlush.current();
    };
  }, []);

  function writeDue(value: string, write: TaskDetails, nextReminder: number | null) {
    setDue(value);
    setReminder(nextReminder);
    void save(write);
  }

  function changeDue(value: string) {
    writeDue(value || deadline, dueWrite(value), value && padDueHasTime(value) ? reminder : null);
  }

  function changeDeadline(value: string) {
    setDeadline(value);
    if (value && !due) setDue(value);
    void save({ deadline: value || null });
  }

  function removeTime() {
    if (!due) return;
    const day = due.slice(0, 10);
    writeDue(day, { dueDate: day }, null);
  }

  function remindAt(time: string, minutes = 0) {
    const day = due ? due.slice(0, 10) : null;
    if (!day) return;
    const value = `${day}T${time}`;
    writeDue(value, { dueAt: localInstant(value), dueHasTime: true, remindMinutes: minutes }, minutes);
  }

  function changeDuration(minutes: number) {
    setDuration(minutes);
    void save({ durationMinutes: minutes });
  }

  function changeReminder(minutes: number | null) {
    setReminder(minutes);
    void save({ remindMinutes: minutes });
  }

  async function assign(ownerId: string) {
    const scope = isRepeating(task) && ownsRepeat(task, viewerId) ? await repeatScope.ask({ kind: "assignee" }) : undefined;
    if (scope === null || scope === SCOPE_LATER) return;
    setBusy(true);
    setError(null);
    const result = await assignTaskAction(task.id, ownerId, scope).catch(() => ({ error: "Couldn't assign the task. Try again." }));
    setBusy(false);
    if (result.error) {
      setError(result.error);
      if (!visible.current) composer.showToast({ message: result.error, tone: "alert" });
    } else router.refresh();
  }

  return {
    task,
    canChange,
    ownerSetsTime: ownerSetsTime(viewerId, task.ownerId) && !task.dueHasTime,
    notice,
    title,
    setTitle,
    text,
    setText,
    due,
    deadline,
    reminder,
    duration,
    busy,
    error,
    setError,
    saved,
    saveTitle,
    saveText,
    flush,
    holding,
    settle,
    changeDue,
    changeDeadline,
    removeTime,
    remindAt,
    changeDuration,
    changeReminder,
    assign,
    scopeDialog: repeatScope.dialog,
    writeText,
  };
}

export type TaskDetailsState = ReturnType<typeof useTaskDetails>;

export function TaskTitleField({
  details,
  colleagues,
  viewerId,
  here,
  size = "panel",
  docWarn = false,
}: {
  details: TaskDetailsState;
  colleagues: TitleColleague[];
  viewerId: string;
  here?: TitleHere;
  size?: "panel" | "row";
  docWarn?: boolean;
}) {
  const id = useId();
  const [editing, setEditing] = useState<number | null>(null);
  const autoSize = useAutoSize(details.title);
  const task = details.task;
  const mention = useDocMention({
    task,
    enabled: details.canChange && task.canLinkDocs && !task.completedAt,
    warn: docWarn,
    mode: "title",
    value: details.title,
    onChange: details.setTitle,
  });
  const attachMention = mention.attach;
  const field = useCallback(
    (node: HTMLTextAreaElement | null) => {
      attachMention(node);
      autoSize(node);
    },
    [autoSize, attachMention],
  );
  const text = size === "panel" ? "leading-[1.3]" : "text-[15px] leading-[1.35] font-medium";
  if (!details.canChange) {
    const Heading = size === "panel" ? "h2" : "span";
    return (
      <Heading className={cn("min-w-0 flex-1 break-words", text)}>
        <TaskTitle task={task} colleagues={colleagues} viewerId={viewerId} here={here} />
      </Heading>
    );
  }
  if (editing === null) {
    const Heading = size === "panel" ? "h2" : "span";
    const heading = (
      <div className="relative min-w-0 flex-1">
        <button
          type="button"
          aria-label="Edit title"
          onClick={() => setEditing(details.title.length)}
          className="pointer-events-none absolute inset-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-(--primary)"
        />
        <Heading
          onClick={(event) => {
            if (window.getSelection()?.toString()) return;
            setEditing(caretAt(event.currentTarget, event.clientX, event.clientY) ?? details.title.length);
          }}
          className={cn("relative block cursor-text break-words", text)}
        >
          <TaskTitle task={{ ...task, title: details.title }} colleagues={colleagues} viewerId={viewerId} here={here} />
        </Heading>
      </div>
    );
    if (!mention.status) return heading;
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {heading}
        {mention.status}
      </div>
    );
  }
  return (
    <div className="relative flex min-w-0 flex-1 flex-col gap-1">
      <Textarea
        ref={field}
        id={`${id}-title`}
        aria-label="Title"
        rows={1}
        value={details.title}
        maxLength={200}
        autoFocus
        {...mention.fieldProps}
        onFocus={(event) => {
          mention.keepOpen();
          event.currentTarget.setSelectionRange(editing, editing);
        }}
        onChange={(event) => {
          const value = event.target.value.replace(/\n/g, " ");
          details.setTitle(value);
          mention.refresh(value, event.target.selectionStart ?? value.length);
        }}
        onSelect={(event) => mention.refresh(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
        onBlur={() => {
          mention.close();
          details.saveTitle();
          setEditing(null);
        }}
        onKeyDown={(event) => {
          if (mention.onKeyDown(event)) return;
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        className={cn(
          "min-h-0 min-w-0 flex-1 resize-none overflow-hidden rounded-none border-0 bg-transparent p-0 shadow-none focus-visible:ring-0",
          size === "panel" ? "h2-style leading-[1.3]" : text,
        )}
      />
      {mention.menu}
      {mention.status}
    </div>
  );
}

const LINK_CHIP = "bg-secondary text-foreground inline-flex max-w-full items-center gap-1.5 rounded-full py-px pr-2 pl-1.5 text-[12px] leading-5 hit [@media(pointer:coarse)]:h-7 [@media(pointer:coarse)]:pr-2.5 [@media(pointer:coarse)]:pl-2";

function LinkChip({ href, label, icon: Icon, mark, record }: { href: string; label: string; icon?: ComponentType<SVGProps<SVGSVGElement>>; mark?: ReactNode; record?: boolean }) {
  const content = (
    <>
      {mark ?? (Icon && <Icon aria-hidden className="text-subtle size-3 shrink-0" />)}
      <span className="truncate">{label}</span>
    </>
  );
  return record ? (
    <TaskRecordLink href={href} className={LINK_CHIP}>
      {content}
    </TaskRecordLink>
  ) : (
    <Link href={href} className={LINK_CHIP}>
      {content}
    </Link>
  );
}

export function taskIsLinked(task: Task) {
  return Boolean(task.companyId || task.contactId || task.opportunityId || task.mailThreadKey || task.docs.length > 0);
}

function LinkedReadOnly({ task, label }: { task: Task; label: boolean }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 [@media(pointer:coarse)]:gap-y-4">
      {label && <span className="caption-style text-subtle mr-1">Linked</span>}
      <TaskLinks task={task} />
    </div>
  );
}

function MailChip({ task }: { task: Task }) {
  if (!task.mailThreadKey) return null;
  const thread = task.mailThread;
  if (!thread?.readable) {
    return (
      <span className={LINK_CHIP}>
        <MailIcon aria-hidden className="text-subtle size-3 shrink-0" />
        <span className="truncate">Email</span>
      </span>
    );
  }
  return <LinkChip href={threadHref(task.mailThreadKey)} label={thread.subject || "Email"} icon={MailIcon} />;
}

export function TaskLinks({ task }: { task: Task }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 [@media(pointer:coarse)]:gap-y-4">
      {task.contactId && task.contactName && <LinkChip record href={contactHref(task.contactId)} label={task.contactName} icon={ContactIcon} />}
      {task.companyId && task.companyName && (
        <LinkChip record href={companyHref(task.companyId)} label={task.companyName} mark={<Monogram name={task.companyName} className="size-4 rounded-full text-[9px]" />} />
      )}
      {task.opportunityId && task.opportunityName && <LinkChip record href={recordHref("opportunity", task.opportunityId)} label={task.opportunityName} icon={OpportunityIcon} />}
      <MailChip task={task} />
      <TaskDocChips task={task} />
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="caption-style text-subtle pt-1.5">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-1.5 [@media(pointer:coarse)]:gap-y-4">{children}</dd>
    </>
  );
}

function Section({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="eyebrow-style flex items-center gap-2">
        {label}
        {count !== undefined && count > 0 && <span className="text-subtle tabular-nums">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

export { Section as TaskSection };

function dueState(details: TaskDetailsState) {
  const timed = padDueHasTime(details.due);
  const dueAt = details.due ? (padDueHasTime(details.due) ? localInstant(details.due) : toIsoInstant(details.due)) : null;
  return { timed, dueAt };
}

function scheduleTask(details: TaskDetailsState) {
  const { timed, dueAt } = dueState(details);
  return { id: details.task.id, title: details.task.title, dueAt, dueHasTime: timed, durationMinutes: details.duration };
}

function ReminderChip({ details, id }: { details: TaskDetailsState; id: string }) {
  const { timed } = dueState(details);
  if (!details.due) return null;
  if (!timed && details.ownerSetsTime) return <span className="caption-style text-subtle">{ownerTimeLine(details.task.ownerName)}</span>;
  if (!timed) {
    return <ReminderTimePrompt title={details.task.title} day={details.due.slice(0, 10)} repeats={Boolean(details.task.seriesId)} onSave={(time) => details.remindAt(time)} className={cn(TASK_CHIP, TOUCH, "text-subtle")} />;
  }
  return (
    <ReminderSelect
      id={`${id}-reminder`}
      value={details.reminder === null ? "none" : String(details.reminder)}
      onChange={(value) => details.changeReminder(value === "none" ? null : Number(value))}
      className={cn(TASK_CHIP, TOUCH, details.reminder === null && "text-subtle")}
    />
  );
}

function ReadOnlyDue({ details }: { details: TaskDetailsState }) {
  const [now] = useState(() => Date.now());
  const task = details.task;
  if (!task.dueAt) return <span className="ui-style text-soft">No date</span>;
  const reminder = task.dueHasTime ? reminderLabel(task.remindMinutes)?.toLowerCase() : null;
  return (
    <span className="ui-style text-soft">
      {[taskDueLabel(task, now), durationLabel(task.durationMinutes)].join(" · ")}
      {reminder ? ` · reminder ${reminder}` : ""}
    </span>
  );
}

function DueChips({ details, layout }: { details: TaskDetailsState; layout: "panel" | "row" }) {
  const id = useId();
  if (!details.canChange) return <ReadOnlyDue details={details} />;
  const label = details.due ? (padDueHasTime(details.due) ? formatDateTimeLabel(details.due) : formatDateLabel(details.due)) : null;
  return (
    <>
      <DueDatePicker
        id={`${id}-due`}
        aria-label={label ? `When: ${label}. Change` : "When"}
        placeholder={layout === "row" ? "When" : "No date"}
        value={details.due}
        onChange={details.changeDue}
        className={cn(TASK_CHIP, TOUCH, "[&_svg]:size-3.5", !details.due && "text-subtle")}
      />
      {layout === "panel" && <ScheduleChip details={details} />}
      {layout === "row" && (
        <>
          <DurationMenu value={details.duration} onChange={details.changeDuration} className={cn(TASK_CHIP, TOUCH)} />
          <ReminderChip details={details} id={id} />
        </>
      )}
    </>
  );
}

function DeadlineChip({ details, layout }: { details: TaskDetailsState; layout: "panel" | "row" }) {
  const id = useId();
  const [now] = useState(() => Date.now());
  if (!details.canChange) return <span className="ui-style text-soft">{deadlineState(details.task, now)?.short}</span>;
  return (
    <DatePicker
      id={`${id}-deadline`}
      icon={FlagIcon}
      aria-label={details.deadline ? `Deadline: ${formatDateLabel(details.deadline)}. Change` : "Deadline"}
      placeholder={layout === "row" ? "Deadline" : "No deadline"}
      value={details.deadline}
      onChange={details.changeDeadline}
      className={cn(TASK_CHIP, TOUCH, "[&_svg]:size-3.5", !details.deadline && "text-subtle")}
    />
  );
}

function ScheduleChip({ details }: { details: TaskDetailsState }) {
  return (
    <ScheduleMenu
      task={scheduleTask(details)}
      onSchedule={details.changeDue}
      onRemoveTime={details.removeTime}
      onDuration={details.changeDuration}
      className={cn(TASK_CHIP, TOUCH)}
    />
  );
}

export type AgentAssigning = { hasIt: boolean; busy: boolean; hand: () => void; stop: () => void };

function AssigneeChip({ details, viewer, members, tagged, agent }: { details: TaskDetailsState; viewer: Pick<Viewer, "id" | "name">; members: AssignableMember[]; tagged: string[]; agent?: AgentAssigning }) {
  const task = details.task;
  const owner = members.find((member) => member.id === task.ownerId) ?? (task.ownerId ? { id: task.ownerId, name: task.ownerName ?? "Former member" } : null);
  const colleague = owner && owner.id !== viewer.id && members.some((member) => member.id === owner.id) ? owner : null;
  const team = members.length > 1;
  const name = agent?.hasIt ? ORBIT_AGENT_FOR : (owner?.name ?? "No one");

  function pick(id: string) {
    if (isAgentMentionId(id)) return agent?.hand();
    if (agent?.hasIt && id === viewer.id) agent.stop();
    if (id !== task.ownerId) void details.assign(id);
  }

  return (
    <>
      {(team || agent) && details.canChange ? (
        <AssigneePicker
          members={team ? members : [{ id: viewer.id, name: viewer.name }]}
          value={agent?.hasIt ? ORBIT_AGENT_MENTION_ID : task.ownerId}
          viewerId={viewer.id}
          tagged={tagged}
          onPick={pick}
          label={`Assignee: ${name}. Change`}
          disabled={details.busy || agent?.busy}
          handOnNote={team}
          offersAgent={Boolean(agent)}
          trigger={
            <span className={cn("inline-flex items-center", TOUCH, TASK_CHIP)}>
              {agent?.hasIt ? <AgentMark size="xs" decorative /> : <MemberAvatar member={owner} viewerId={viewer.id} size="xs" />}
              <span className="truncate">{name}</span>
              <ChevronDownIcon aria-hidden className="text-subtle size-3 shrink-0" />
            </span>
          }
        />
      ) : (
        <span className="ui-style flex min-w-0 items-center gap-2">
          {owner && <MemberAvatar member={owner} viewerId={viewer.id} size="xs" />}
          <span className="truncate">{owner?.name ?? "No one"}</span>
        </span>
      )}
      {colleague && (
        <ColleagueLink colleague={colleague} className="text-subtle hover:text-foreground inline-flex size-7 items-center justify-center rounded-full no-underline hover:bg-white/10 hit [@media(pointer:coarse)]:mx-1">
          <ChatIcon aria-hidden className="size-3.5" />
        </ColleagueLink>
      )}
    </>
  );
}

function QuickDates({ details }: { details: TaskDetailsState }) {
  const [now] = useState(() => Date.now());
  const { timed, dueAt } = dueState(details);
  const choices = taskSnoozeChoices({ dueAt, dueHasTime: timed }, new Date(now));
  return (
    <>
      <ScheduleMenu
        task={scheduleTask(details)}
        onSchedule={details.changeDue}
        onRemoveTime={details.removeTime}
        onDuration={details.changeDuration}
        className={cn(buttonVariants({ variant: "ghost", size: "sm" }), TOUCH)}
      >
        Schedule
        <Kbd aria-hidden className="ml-0.5 hidden h-4 min-w-4 px-1 lg:inline-flex [@media(pointer:coarse)]:hidden">
          S
        </Kbd>
      </ScheduleMenu>
      {choices.map((choice) => (
        <Button
          key={choice.id}
          variant="ghost"
          size="sm"
          title={choice.detail}
          onClick={() => details.changeDue(timed ? dateTimeInputValue(choice.at) : dateTimeInputValue(choice.at).slice(0, 10))}
          className={TOUCH}
        >
          {choice.label}
        </Button>
      ))}
    </>
  );
}

const DOC_LINK = "text-soft underline decoration-white/35 underline-offset-[3px] [overflow-wrap:anywhere] hover:text-foreground hover:decoration-current";

function DescriptionText({ parts }: { parts: DescriptionPart[] }) {
  return parts.map((part) =>
    part.kind === "text" ? (
      <LinkedText key={part.start} text={part.text} />
    ) : (
      <Link key={part.start} href={part.kind === "doc" ? pageHref(part.id) : part.href} className={DOC_LINK}>
        {part.label}
      </Link>
    ),
  );
}

function Description({ details, layout, warn }: { details: TaskDetailsState; layout: "panel" | "row"; warn: boolean }) {
  const task = details.task;
  const autoSize = useAutoSize(details.text);
  const own = useRef<HTMLTextAreaElement | null>(null);
  const mention = useDocMention({
    task,
    enabled: details.canChange && task.canLinkDocs && !task.completedAt,
    warn,
    mode: "description",
    value: details.text,
    onChange: details.setText,
    onWrite: (update) => latestDetails.current.writeText(update),
  });
  const latestDetails = useRef(details);
  useEffect(() => {
    latestDetails.current = details;
  });
  const attachMention = mention.attach;
  const attach = useCallback(
    (node: HTMLTextAreaElement | null) => {
      own.current = node;
      attachMention(node);
      autoSize(node);
    },
    [autoSize, attachMention],
  );
  const [editing, setEditing] = useState<number | null>(null);
  useEffect(() => {
    if (editing === null) return;
    const settle = () => {
      if (document.activeElement !== own.current) setEditing(null);
    };
    const later = () => window.setTimeout(settle, 0);
    window.addEventListener("focus", later);
    return () => window.removeEventListener("focus", later);
  }, [editing]);
  const parts = descriptionParts(details.text, task.docs);
  if (!details.canChange) {
    if (layout === "row" && !details.text) return null;
    return (
      <p className={cn("text-soft break-words whitespace-pre-wrap", layout === "row" && "text-[13.5px] leading-[1.5]")}>
        {details.text ? <DescriptionText parts={parts} /> : "No description"}
      </p>
    );
  }
  if (showsDescriptionLinks(details.text, layout, editing !== null)) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <div className="relative min-w-0">
          <button
            type="button"
            aria-label="Edit description"
            onClick={() => setEditing(details.text.length)}
            className="pointer-events-none absolute inset-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-(--primary)"
          />
          <p
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("a")) return;
              const selection = window.getSelection();
              if (selection && !selection.isCollapsed && selection.anchorNode && event.currentTarget.contains(selection.anchorNode)) return;
              const shown = caretAt(event.currentTarget, event.clientX, event.clientY);
              setEditing(shown === null ? details.text.length : partsSourceOffset(details.text, parts, shown));
            }}
            className={cn(
              "relative cursor-text break-words whitespace-pre-wrap",
              layout === "panel"
                ? "border-line-strong bg-surface-panel text-foreground min-h-16 rounded-lg border px-3 py-2 text-[14px] leading-5"
                : "-mx-2 rounded-lg px-2 py-1.5 text-[13.5px] leading-[1.5] hover:bg-white/[0.04]",
            )}
          >
            <DescriptionText parts={parts} />
          </p>
        </div>
        {mention.status}
      </div>
    );
  }
  return (
    <div className="relative flex min-w-0 flex-col gap-1">
      <Textarea
        ref={attach}
        aria-label="Description"
        value={details.text}
        placeholder="Add a description"
        autoFocus={editing !== null}
        {...mention.fieldProps}
        onFocus={(event) => {
          mention.keepOpen();
          if (editing !== null) event.currentTarget.setSelectionRange(editing, editing);
          else setEditing(event.currentTarget.selectionStart ?? details.text.length);
        }}
        onChange={(event) => {
          details.setText(event.target.value);
          mention.refresh(event.target.value, event.target.selectionStart ?? event.target.value.length);
        }}
        onSelect={(event) => mention.refresh(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
        onKeyDown={(event) => {
          mention.onKeyDown(event);
        }}
        onBlur={() => {
          mention.close();
          details.saveText();
          if (document.hasFocus()) setEditing(null);
        }}
        className={cn(
          "resize-none overflow-hidden",
          layout === "panel" ? "min-h-16" : "min-h-0 rounded-lg border-transparent bg-transparent px-2 py-1.5 text-[13.5px] leading-[1.5] shadow-none hover:bg-white/[0.04] focus-visible:bg-white/[0.04] -mx-2",
        )}
        rows={layout === "row" ? 1 : undefined}
      />
      {mention.menu}
      {mention.status}
    </div>
  );
}

function SavedNote({ details }: { details: TaskDetailsState }) {
  return (
    <span role="status" className="caption-style text-subtle empty:hidden">
      {details.notice ?? (details.saved ? "Saved" : "")}
    </span>
  );
}

export default function TaskFields({
  details,
  viewer,
  members,
  tagged,
  layout,
  extra,
  agent,
  assigneeExtra,
  assigneeAfter,
  assigneeFor = null,
  bringBack,
  tagging,
  done = false,
  onDeleted,
}: {
  details: TaskDetailsState;
  viewer: Pick<Viewer, "id" | "name">;
  members: AssignableMember[];
  tagged: string[];
  layout: "panel" | "row";
  extra?: ReactNode;
  agent?: AgentAssigning;
  assigneeExtra?: ReactNode;
  assigneeAfter?: ReactNode;
  assigneeFor?: string | null;
  bringBack?: ReactNode;
  tagging?: TaskTagging;
  done?: boolean;
  onDeleted?: () => void;
}) {
  const task = details.task;
  const editLinks = details.canChange && !done;
  const warn = othersSeeTask(task, viewer.id, tagged);
  const people = tagged.filter((person) => person !== task.ownerId);
  const team = members.length > 1;
  const deadline = (!task.seriesId || (!done && task.repeat?.stopped)) && (details.canChange || Boolean(task.deadline));
  const seriesOnly = !details.canChange && !done && runsSeries(task, viewer.id);

  if (layout === "row") {
    return (
      <div className="flex flex-col gap-3 [@media(pointer:coarse)]:gap-4">
        <div className="flex flex-wrap items-center gap-1.5 [@media(pointer:coarse)]:gap-y-4">
          <DueChips details={details} layout="row" />
          {deadline && <DeadlineChip details={details} layout="row" />}
          {!done && (details.canChange || (task.repeat?.current && !task.repeat.ended)) && <RepeatField task={task} canChange={(details.canChange || seriesOnly) && ownsRepeat(task, viewer.id)} layout="row" onDeleted={onDeleted} />}
          {(team || (task.ownerId && task.ownerId !== viewer.id)) && <AssigneeChip details={details} viewer={viewer} members={members} tagged={people} />}
          {details.canChange && !done && (
            <>
              <span aria-hidden className="w-2 shrink-0" />
              <QuickDates details={details} />
              <SkipButton task={task} />
            </>
          )}
          {seriesOnly && <SkipButton task={task} />}
        </div>
        {editLinks ? <TaskLinkChips task={task} warn={warn} /> : taskIsLinked(task) && <LinkedReadOnly task={task} label />}
        <Description details={details} layout="row" warn={warn} />
        {details.error && (
          <p role="alert" className="caption-style text-danger">
            {details.error}
          </p>
        )}
        <SavedNote details={details} />
      </div>
    );
  }

  return (
    <>
      {extra}
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2.5 max-md:grid-cols-[5.5rem_minmax(0,1fr)] [@media(pointer:coarse)]:gap-y-4">
        <Field label="Assignee">
          {agent?.hasIt ? (
            <>
              <AssigneeChip details={details} viewer={viewer} members={members} tagged={people} agent={agent} />
              <span className="caption-style text-subtle">for you</span>
              {assigneeExtra}
            </>
          ) : assigneeExtra ? (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 [@media(pointer:coarse)]:gap-y-4">
              {assigneeExtra}
              {assigneeFor ? (
                <>
                  <span className="caption-style text-subtle">
                    for {assigneeFor}
                    {team ? " ·" : ""}
                  </span>
                  {team && <AssigneeChip details={details} viewer={viewer} members={members} tagged={people} />}
                </>
              ) : (
                <>
                  <span className="caption-style text-subtle">for</span>
                  <AssigneeChip details={details} viewer={viewer} members={members} tagged={people} />
                </>
              )}
            </span>
          ) : (
            <>
              <AssigneeChip details={details} viewer={viewer} members={members} tagged={people} agent={agent} />
              {assigneeAfter}
            </>
          )}
        </Field>
        {bringBack && <Field label="Bring back">{bringBack}</Field>}
        {!(bringBack && isParked(task)) && (
          <Field label="When">
            <DueChips details={details} layout="panel" />
          </Field>
        )}
        {deadline && (
          <Field label="Deadline">
            <DeadlineChip details={details} layout="panel" />
          </Field>
        )}
        {!done && (details.canChange || (task.repeat?.current && !task.repeat.ended)) && (
          <Field label="Repeat">
            <RepeatField task={task} canChange={(details.canChange || seriesOnly) && ownsRepeat(task, viewer.id)} layout="panel" onDeleted={onDeleted} />
            {skipsBesideRepeat(task, viewer.id, details.canChange && !done) && <SkipButton task={task} className="max-md:hidden" />}
          </Field>
        )}
        {details.canChange && (
          <Field label="Duration">
            <DurationMenu value={details.duration} onChange={details.changeDuration} className={cn(TASK_CHIP, TOUCH)} />
          </Field>
        )}
        {details.canChange && details.due && (
          <Field label="Remind me">
            <ReminderChip details={details} id={task.id} />
          </Field>
        )}
        {(editLinks || taskIsLinked(task)) && (
          <Field label="Linked">{editLinks ? <TaskLinkChips task={task} warn={warn} /> : <TaskLinks task={task} />}</Field>
        )}
        {team && <TaggedField details={details} viewer={viewer} members={members} people={people} tagging={tagging} />}
      </dl>
      <Section label="Description">
        <Description details={details} layout="panel" warn={warn} />
      </Section>
      <SavedNote details={details} />
    </>
  );
}

export type TaskTagging = { removed: string[]; remove: (person: string) => void };

function TaggedField({ details, viewer, members, people, tagging }: { details: TaskDetailsState; viewer: Pick<Viewer, "id">; members: AssignableMember[]; people: string[]; tagging?: TaskTagging }) {
  const task = details.task;
  const shown = people.filter((person) => !tagging?.removed.includes(person));
  return (
    <Field label="Tagged">
      {shown.map((person) => {
        const member = members.find((item) => item.id === person) ?? { id: person, name: "Former member" };
        const removable = canRemoveTag(viewer, task, person);
        const colleague = member.id !== viewer.id && members.some((item) => item.id === member.id);
        return (
          <span key={person} className={cn("inline-flex items-center", TASK_CHIP, removable && "pr-0.5 [@media(pointer:coarse)]:pr-1")}>
            <MemberAvatar member={member} viewerId={viewer.id} size="xs" />
            {colleague ? <ColleagueLink colleague={member} className="truncate no-underline hover:underline" /> : <span className="truncate">{member.name}</span>}
            {removable && tagging && (
              <Button
                variant="ghost"
                size="none"
                aria-label={person === viewer.id ? "Remove yourself" : `Remove ${member.name}`}
                title="Remove"
                onClick={() => tagging.remove(person)}
                className="hit size-6 rounded-full [@media(pointer:coarse)]:ml-1"
              >
                <XIcon aria-hidden className="size-3" />
              </Button>
            )}
          </span>
        );
      })}
      <span className="caption-style text-subtle">Tag people with @ below.</span>
    </Field>
  );
}
