"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Dialog as DialogPrimitive } from "radix-ui";
import Button from "@/components/_ui/button";
import CopyButton from "@/components/_ui/copy-button";
import { DatePicker } from "@/components/_ui/date-picker";
import HoldButton from "@/components/_ui/hold-button";
import { Input } from "@/components/_ui/input";
import { NativeSelect } from "@/components/_ui/native-select";
import { Textarea } from "@/components/_ui/textarea";
import { HealthDot } from "@/components/beautifui/record-marks";
import ActivityPad from "@/components/crm/activity-pad";
import RecordPicker, { type PickedRecord } from "@/components/crm/record-picker";
import RecordTasks from "@/components/crm/record-tasks";
import { TagChip } from "@/components/crm/tags";
import TaskPad from "@/components/crm/task-pad";
import type { Viewer } from "@/components/crm/viewer";
import { cardContextAction, removeCardAction, saveCardAction } from "@/app/(crm)/boards";
import type { CardContext, CardPatch } from "@/lib/crm/board-cards";
import { activityDay, formatWhen } from "@/lib/companies";
import { ActorMark } from "@/components/assistant/agent-mark";
import { askedByLine, type ActorKind } from "@/lib/authorship";
import { fieldCommitValue } from "@/lib/crm/field-commit";
import { companyHref, dealHref } from "@/lib/crm/hrefs";
import type { StageStay } from "@/lib/crm/pipeline-history";
import type { Activity, Opportunity, PipelineStage } from "@/lib/crm/types";
import { cn } from "@/lib/utils";
import ChevronLeftIcon from "@/public/assets/images/_common/chevron-left.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import XIcon from "@/public/assets/images/companies/detail/x.svg";

const CURRENCIES = ["GBP", "USD", "EUR"];
const SAVED_MS = 2000;
const SAVE_FAILED = "Couldn't save. Try again.";

const ACTIVITY_LABELS: Partial<Record<Activity["type"], [string, string]>> = {
  call: ["Call", "logged a call"],
  email: ["Email", "logged an email"],
  meeting: ["Meeting", "logged a meeting"],
  note: ["Note", "added a note"],
  research: ["Research", "added research"],
  linkedin: ["LinkedIn", "logged a LinkedIn message"],
};

type SaveState = { kind: "saving" } | { kind: "saved"; at: number } | { kind: "error"; message: string } | null;

type FieldKey = "name" | "description" | "value" | "currency" | "stageId" | "expectedCloseDate" | "ownerId" | "company" | "contact";

type PendingFields = Partial<Record<FieldKey, { value: unknown; state: "saving" | "failed"; seq: number }>>;

export type KeptDrafts = Partial<Record<"name" | "description" | "value", string>>;

const TEXT_FIELDS = new Set<FieldKey>(["name", "description", "value"]);

function failedDrafts(fields: PendingFields): KeptDrafts | null {
  const drafts: KeptDrafts = {};
  for (const key of ["name", "description", "value"] as const) {
    const entry = fields[key];
    if (entry?.state === "failed") drafts[key] = String(entry.value ?? "");
  }
  return Object.keys(drafts).length > 0 ? drafts : null;
}

function seedPending(kept: KeptDrafts | null): PendingFields {
  const fields: PendingFields = {};
  for (const [key, value] of Object.entries(kept ?? {})) fields[key as FieldKey] = { value, state: "failed", seq: 0 };
  return fields;
}

type Loaded = { id: string; context: CardContext; error: string | null };

export function cardLink(opportunity: Pick<Opportunity, "id" | "pipelineId" | "pipelineKind">) {
  const base = opportunity.pipelineKind === "board" && opportunity.pipelineId ? `/boards/${encodeURIComponent(opportunity.pipelineId)}` : "/opportunities";
  return `${base}?card=${encodeURIComponent(opportunity.id)}`;
}

function newest(items: (Opportunity | null | undefined)[]) {
  let best: Opportunity | null = null;
  for (const item of items) {
    if (item && (!best || item.updatedAt > best.updatedAt)) best = item;
  }
  return best;
}

export default function BoardCardDialog({
  cardId,
  listed,
  stages,
  viewer,
  kept,
  onClose,
  onSaved,
  onRemoved,
  onBusyChange,
  onKeep,
}: {
  cardId: string | null;
  listed: Opportunity | null;
  stages: PipelineStage[];
  viewer: Viewer;
  kept: KeptDrafts | null;
  onClose: () => void;
  onSaved: (opportunity: Opportunity) => void;
  onRemoved: (id: string) => void;
  onBusyChange: (busy: boolean) => void;
  onKeep: (cardId: string, drafts: KeptDrafts | null, message: string | null, saved?: string[]) => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  return (
    <DialogPrimitive.Root open={cardId !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:ease-power3-out fixed inset-0 z-50 bg-black/60 duration-200 max-md:hidden" />
        <DialogPrimitive.Content
          ref={content}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            content.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            const active = document.activeElement;
            if (active instanceof HTMLElement && active.matches("input, textarea") && content.current?.contains(active)) {
              event.preventDefault();
              active.blur();
            }
          }}
          className={cn(
            "bg-popover text-popover-foreground fixed z-50 flex flex-col overflow-hidden outline-none",
            "inset-0 h-dvh w-full",
            "md:inset-auto md:top-[6vh] md:left-1/2 md:h-auto md:max-h-[88vh] md:w-[min(760px,calc(100%-2rem))] md:-translate-x-1/2 md:rounded-lg md:border md:border-line-subtle md:shadow-overlay",
            "data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:ease-power3-out duration-200",
          )}
        >
          {cardId && (
            <CardBody
              key={cardId}
              cardId={cardId}
              listed={listed}
              stages={stages}
              viewer={viewer}
              kept={kept}
              onSaved={onSaved}
              onRemoved={onRemoved}
              onBusyChange={onBusyChange}
              onKeep={onKeep}
            />
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function CardBody({
  cardId,
  listed,
  stages,
  viewer,
  kept,
  onSaved,
  onRemoved,
  onBusyChange,
  onKeep,
}: {
  cardId: string;
  listed: Opportunity | null;
  stages: PipelineStage[];
  viewer: Viewer;
  kept: KeptDrafts | null;
  onSaved: (opportunity: Opportunity) => void;
  onRemoved: (id: string) => void;
  onBusyChange: (busy: boolean) => void;
  onKeep: (cardId: string, drafts: KeptDrafts | null, message: string | null, saved?: string[]) => void;
}) {
  const router = useRouter();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [saved, setSaved] = useState<Opportunity | null>(null);
  const [initialKept] = useState(kept);
  const [save, setSave] = useState<SaveState>(() => (initialKept ? { kind: "error", message: SAVE_FAILED } : null));
  const [pendingFields, setPendingFields] = useState<PendingFields>(() => seedPending(initialKept));
  const [focused, setFocused] = useState(false);
  const [inFlight, setInFlight] = useState(0);
  const [changing, setChanging] = useState<"company" | "contact" | null>(null);
  const [addingTask, setAddingTask] = useState(false);
  const [taskNote, setTaskNote] = useState<{ warning?: string; reminderError?: string } | null>(null);
  const [added, setAdded] = useState<Activity[]>([]);
  const [removing, setRemoving] = useState(false);
  const [now] = useState(() => Date.now());
  const chain = useRef(Promise.resolve());
  const generation = useRef(0);
  const sequence = useRef(0);
  const mounted = useRef(true);
  const pendingRef = useRef(pendingFields);
  const keepRef = useRef(onKeep);

  useEffect(() => {
    pendingRef.current = pendingFields;
    keepRef.current = onKeep;
  });

  useEffect(() => {
    mounted.current = true;
    if (initialKept) keepRef.current(cardId, null, null);
    return () => {
      mounted.current = false;
      const failed = failedDrafts(pendingRef.current);
      if (failed) keepRef.current(cardId, failed, null);
    };
  }, [cardId, initialKept]);

  const reload = useCallback(() => {
    const ask = ++generation.current;
    void cardContextAction(cardId).then((result) => {
      if (ask !== generation.current) return;
      const { error, ...context } = result;
      setLoaded({ id: cardId, context, error: error ?? null });
    });
  }, [cardId]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    onBusyChange(focused || inFlight > 0);
  }, [focused, inFlight, onBusyChange]);

  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  useEffect(() => {
    if (save?.kind !== "saved") return;
    const timer = window.setTimeout(() => setSave(null), SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [save]);

  const context = loaded?.id === cardId ? loaded.context : null;
  const opportunity = newest([listed, context?.card?.opportunity, saved]);
  const cardStages = context?.card ? context.card.stages : opportunity && stages.some((stage) => stage.pipelineId === opportunity.pipelineId) ? stages : [];

  function commit(fields: Partial<Record<FieldKey, unknown>>, patch: CardPatch, options: { reloadContext?: boolean } = {}) {
    if (!opportunity) return;
    const id = opportunity.id;
    const title = opportunity.pipelineKind === "board" ? (opportunity.companyName ?? opportunity.name) : opportunity.name;
    const seq = ++sequence.current;
    const keys = Object.keys(fields) as FieldKey[];
    const mark = (current: PendingFields) => {
      const next = { ...current };
      for (const key of keys) next[key] = { value: fields[key], state: "saving" as const, seq };
      return next;
    };
    pendingRef.current = mark(pendingRef.current);
    setPendingFields(mark);
    if (!mounted.current) keepRef.current(id, failedDrafts(pendingRef.current), null);
    setInFlight((count) => count + 1);
    setSave({ kind: "saving" });
    const run = chain.current.then(async () => {
      const result = await saveCardAction(id, patch).catch(() => ({ error: SAVE_FAILED, opportunity: undefined }));
      setInFlight((count) => count - 1);
      const ok = !result.error && Boolean(result.opportunity);
      const settle = (current: PendingFields) => {
        const next = { ...current };
        for (const key of keys) {
          const entry = next[key];
          if (entry?.seq !== seq) continue;
          if (!ok && TEXT_FIELDS.has(key)) next[key] = { ...entry, state: "failed" };
          else delete next[key];
        }
        return next;
      };
      pendingRef.current = settle(pendingRef.current);
      setPendingFields(settle);
      if (!mounted.current) keepRef.current(id, failedDrafts(pendingRef.current), ok ? null : `Couldn't save ${title}. Try again.`);
      if (!ok || !result.opportunity) {
        if (mounted.current) setSave({ kind: "error", message: result.error ?? SAVE_FAILED });
        return;
      }
      if (mounted.current) keepRef.current(id, null, null, keys);
      setSaved(result.opportunity);
      setSave({ kind: "saved", at: Date.now() });
      onSaved(result.opportunity);
      if (options.reloadContext && mounted.current) reload();
      router.refresh();
    });
    chain.current = run.catch(() => undefined);
  }

  async function remove() {
    if (!opportunity) return;
    setRemoving(true);
    const result = await removeCardAction(opportunity.id);
    setRemoving(false);
    if (result.error) {
      setSave({ kind: "error", message: result.error });
      return;
    }
    onRemoved(opportunity.id);
  }

  if (!opportunity) {
    const missing = Boolean(loaded) && !context?.card;
    return (
      <div className="flex flex-col gap-3 p-5 pt-[max(1.25rem,env(safe-area-inset-top))] md:pt-5">
        <div className="flex items-center gap-2">
          <DialogPrimitive.Title className="ui-style text-subtle mr-auto">
            {missing ? (loaded?.error ?? "Card not found") : "Loading…"}
          </DialogPrimitive.Title>
          <CloseButton />
        </div>
      </div>
    );
  }

  const board = opportunity.pipelineKind === "board";
  const pick = <T,>(key: FieldKey, server: T): T => (key in pendingFields ? (pendingFields[key]?.value as T) : server);
  const serverCompany: PickedRecord = { id: opportunity.companyId, name: opportunity.companyName ?? opportunity.name };
  const company = pick<PickedRecord>("company", serverCompany);
  const contact = pick<PickedRecord | null>(
    "contact",
    opportunity.primaryContactId ? { id: opportunity.primaryContactId, name: opportunity.primaryContactName ?? "Current contact", company: serverCompany } : null,
  );
  const stageId = pick<string>("stageId", opportunity.stageId ?? "");
  const closeDate = pick<string>("expectedCloseDate", opportunity.expectedCloseDate ?? "");
  const members = context?.members ?? [];
  const ownerOptions = opportunity.ownerId && !members.some((member) => member.id === opportunity.ownerId)
    ? [{ id: opportunity.ownerId, name: opportunity.ownerName ?? "Former member" }, ...members]
    : members;
  const title = board ? company.name : pick<string>("name", opportunity.name);
  const tasks = context?.tasks ?? [];
  const feed = feedItems([...added.filter((item) => item.companyId === opportunity.companyId), ...(context?.activities ?? [])], context?.stays ?? []);
  const fieldId = (name: string) => `card-${opportunity.id}-${name}`;
  const textPending = (key: FieldKey) => {
    const entry = pendingFields[key];
    return entry ? { value: String(entry.value ?? ""), failed: entry.state === "failed" } : null;
  };

  function chooseCompany(next: PickedRecord | null) {
    setChanging(null);
    if (!next || next.id === company.id) return;
    const clearContact = contact !== null;
    commit(clearContact ? { company: next, contact: null } : { company: next }, { companyId: next.id, ...(clearContact ? { primaryContactId: null } : {}) });
  }

  function chooseContact(next: PickedRecord | null) {
    setChanging(null);
    if ((next?.id ?? null) === (contact?.id ?? null)) return;
    const moved = next?.company && next.company.id !== company.id ? next.company : null;
    commit(moved ? { contact: next, company: moved } : { contact: next }, { primaryContactId: next?.id ?? null, ...(moved ? { companyId: moved.id } : {}) });
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) setFocused(true);
      }}
      onBlurCapture={(event) => {
        if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) setFocused(false);
      }}
    >
      <div className="flex shrink-0 items-center gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2 md:px-5 md:pt-4">
        <DialogPrimitive.Close asChild>
          <Button variant="ghost" size="icon" aria-label="Back to board" className="hit md:hidden">
            <ChevronLeftIcon aria-hidden className="size-4" />
          </Button>
        </DialogPrimitive.Close>
        <span className="caption-style text-subtle min-w-0 flex-1 truncate">
          {[board ? (opportunity.pipelineName ?? "Board") : "Opportunities", cardStages.find((item) => item.id === stageId)?.name ?? opportunity.stageName ?? "No stage"].join(" › ")}
        </span>
        <span role="status" className="caption-style text-subtle shrink-0">
          {save?.kind === "saving" ? "Saving…" : save?.kind === "saved" ? "Saved" : ""}
        </span>
        <CopyButton
          variant="ghost"
          label="Copy link"
          className="hit shrink-0"
          text={() => `${window.location.origin}${cardLink(opportunity)}`}
        />
        <span className="max-md:hidden">
          <CloseButton />
        </span>
      </div>
      {save?.kind === "error" && (
        <p role="alert" className="caption-style text-danger shrink-0 px-4 pb-2 break-words md:px-5">
          {save.message}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="grid grid-cols-1 gap-5 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:grid-cols-[minmax(0,1fr)_15rem] md:grid-rows-[auto_1fr] md:gap-x-6 md:px-5 md:pb-5">
          <div className="flex min-w-0 flex-col gap-3 md:col-start-1 md:row-start-1">
            <div className="flex min-w-0 items-center gap-2.5">
              {opportunity.companyHealth && <HealthDot health={opportunity.companyHealth} />}
              {board ? (
                <DialogPrimitive.Title className="min-w-0 break-words">{title}</DialogPrimitive.Title>
              ) : (
                <>
                  <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
                  <TextField
                    id={fieldId("name")}
                    label="Name"
                    hideLabel
                    value={opportunity.name}
                    pending={textPending("name")}
                    className="h-10 text-[16px] font-medium"
                    required
                    onCommit={(name) => commit({ name }, { name })}
                  />
                </>
              )}
            </div>
            {opportunity.companyTags.length > 0 && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1" aria-label="Company tags">
                {opportunity.companyTags.map((tag) => (
                  <TagChip key={tag} name={tag} size="sm" />
                ))}
              </div>
            )}
            {opportunity.archivedAt && (
              <p className="caption-style text-subtle">{board ? "Removed from the board" : "Archived"}</p>
            )}
          </div>
          <aside
            aria-label="Details"
            className="grid min-w-0 grid-cols-2 content-start gap-3 md:col-start-2 md:row-span-2 md:row-start-1 md:grid-cols-1"
          >
            <Field label="Stage" htmlFor={fieldId("stage")}>
              <NativeSelect
                id={fieldId("stage")}
                className="h-9"
                value={stageId}
                disabled={cardStages.length === 0}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next && next !== stageId) commit({ stageId: next }, { stageId: next }, { reloadContext: true });
                }}
              >
                {cardStages.length === 0 && <option value={stageId}>{opportunity.stageName ?? "No stage"}</option>}
                {cardStages.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label={board ? "Due" : "Close date"} htmlFor={fieldId("close")}>
              <DatePicker
                id={fieldId("close")}
                value={closeDate}
                onChange={(value) => {
                  if (value !== closeDate) commit({ expectedCloseDate: value }, { expectedCloseDate: value || null });
                }}
              />
            </Field>
            {!board && (
              <div className="col-span-2 grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2 md:col-span-1">
                <Field label="Value" htmlFor={fieldId("value")}>
                  <TextField
                    id={fieldId("value")}
                    label="Value"
                    value={opportunity.value ?? ""}
                    pending={textPending("value")}
                    inputMode="decimal"
                    onCommit={(value) => commit({ value }, { value: value || null })}
                  />
                </Field>
                <Field label="Currency" htmlFor={fieldId("currency")}>
                  <NativeSelect
                    id={fieldId("currency")}
                    className="h-9"
                    value={pick<string>("currency", opportunity.currency)}
                    onChange={(event) => commit({ currency: event.target.value }, { currency: event.target.value })}
                  >
                    {[...new Set([...CURRENCIES, opportunity.currency])].map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
              </div>
            )}
            <Field label="Owner" htmlFor={fieldId("owner")}>
              <NativeSelect
                id={fieldId("owner")}
                className="h-9"
                value={pick<string>("ownerId", opportunity.ownerId ?? "")}
                onChange={(event) => commit({ ownerId: event.target.value }, { ownerId: event.target.value || null })}
              >
                <option value="">Unassigned</option>
                {ownerOptions.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.id === viewer.id ? `${member.name} (you)` : member.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Company" htmlFor={fieldId("company")} wide>
              <RecordPicker
                key={changing === "company" ? "changing" : "chosen"}
                id={fieldId("company")}
                chipId={fieldId("company")}
                kind="company"
                value={changing === "company" ? null : company}
                removeLabel={`Change company from ${company.name}`}
                defaultOpen={changing === "company"}
                placeholder="Choose a company"
                onDismiss={() => setChanging(null)}
                onChange={(next) => {
                  if (next === null && changing !== "company") setChanging("company");
                  else chooseCompany(next);
                }}
              />
            </Field>
            <Field label="Contact" htmlFor={fieldId("contact")} wide>
              <RecordPicker
                key={changing === "contact" ? "changing" : "chosen"}
                id={fieldId("contact")}
                chipId={fieldId("contact")}
                kind="contact"
                value={changing === "contact" ? null : contact}
                removeLabel={contact ? `Change contact from ${contact.name}` : undefined}
                defaultOpen={changing === "contact"}
                companyId={company.id}
                placeholder={`Choose someone at ${company.name}`}
                onDismiss={() => {
                  if (changing === "contact") chooseContact(null);
                }}
                onChange={(next) => {
                  if (next === null && changing !== "contact") setChanging("contact");
                  else chooseContact(next);
                }}
              />
            </Field>
            <div className="col-span-2 flex flex-col gap-2 pt-1 md:col-span-1">
              {board ? (
                <Button variant="secondary" size="sm" href={companyHref(company.id)} className="hit min-w-0" title={`Open ${company.name}`}>
                  <span className="min-w-0 truncate">Open {company.name}</span>
                </Button>
              ) : (
                <Button variant="secondary" size="sm" href={dealHref(opportunity.id)} className="hit">
                  Open opportunity
                </Button>
              )}
              {board && !opportunity.archivedAt && (
                <HoldButton disabled={removing} onConfirm={() => void remove()}>
                  Hold to remove from board
                </HoldButton>
              )}
            </div>
          </aside>
          <div className="flex min-w-0 flex-col gap-6 md:col-start-1 md:row-start-2">
            <TextField
              id={fieldId("description")}
              label="Description"
              hideLabel
              multiline
              value={opportunity.description ?? ""}
              pending={textPending("description")}
              placeholder="Add a description"
              onCommit={(description) => commit({ description }, { description: description || null })}
            />
            <section className="flex flex-col gap-2" aria-labelledby={fieldId("tasks")}>
              <div className="flex items-center gap-2">
                <span id={fieldId("tasks")} className="caption-style text-subtle">
                  {tasks.length > 0 ? `Your open tasks · ${tasks.length}` : "Your open tasks"}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="hit ml-auto"
                  aria-expanded={addingTask}
                  onClick={() => setAddingTask((open) => !open)}
                >
                  <PlusIcon aria-hidden className="size-3" />
                  Add task
                </Button>
              </div>
              {addingTask && (
                <TaskPad
                  clickup={null}
                  company={{ id: company.id, name: company.name }}
                  placeholder={`Next thing to do with ${company.name}`}
                  members={members}
                  viewerId={viewer.id}
                  autoFocus
                  onAdded={(result) => {
                    setAddingTask(false);
                    setTaskNote(result.warning || result.reminderError ? result : null);
                    reload();
                  }}
                />
              )}
              {taskNote?.reminderError && (
                <p role="alert" className="caption-style text-danger">
                  {taskNote.reminderError}
                </p>
              )}
              {taskNote?.warning && (
                <p role="status" className="caption-style text-subtle">
                  {taskNote.warning}
                </p>
              )}
              {context ? (
                <RecordTasks
                  key={tasks.map((task) => task.id).join()}
                  tasks={tasks}
                  viewer={viewer}
                  members={members}
                  here={{ kind: "company", id: opportunity.companyId }}
                  empty="No open tasks"
                />
              ) : (
                <p className="caption-style text-subtle">Loading…</p>
              )}
            </section>
            <section className="flex flex-col gap-3" aria-labelledby={fieldId("activity")}>
              <span id={fieldId("activity")} className="caption-style text-subtle">
                Activity
              </span>
              <ActivityPad
                fixedCompany={{ id: opportunity.companyId, name: serverCompany.name }}
                onAdded={(activity) => setAdded((list) => [activity, ...list])}
              />
              {!context && added.length === 0 ? (
                <p className="caption-style text-subtle">Loading…</p>
              ) : feed.length === 0 ? (
                <p className="caption-style text-subtle">No activity</p>
              ) : (
                <ul className="flex flex-col gap-2.5">
                  {feed.map((item) => (
                    <li key={item.key} className="flex items-baseline gap-3">
                      <span className="ui-style min-w-0 flex-1 break-words">
                        {item.mark && <ActorMark kind={item.mark.kind} name={item.mark.name} size="xs" decorative className="mr-1.5 align-[-3px]" />}
                        {item.text}
                      </span>
                      <time dateTime={item.at} className="caption-style text-faint shrink-0 whitespace-nowrap" title={formatWhen(item.at)}>
                        {activityDay(item.at, now)}
                      </time>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

function CloseButton() {
  return (
    <DialogPrimitive.Close asChild>
      <Button variant="ghost" size="icon" aria-label="Close" className="hit">
        <XIcon aria-hidden className="size-4" />
      </Button>
    </DialogPrimitive.Close>
  );
}

function Field({ label, htmlFor, wide = false, children }: { label: string; htmlFor: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", wide && "col-span-2 md:col-span-1")}>
      <label htmlFor={htmlFor} className="caption-style text-subtle">
        {label}
      </label>
      {children}
    </div>
  );
}

function TextField({
  id,
  label,
  hideLabel = false,
  value,
  pending,
  multiline = false,
  required = false,
  placeholder,
  inputMode,
  className,
  onCommit,
}: {
  id: string;
  label: string;
  hideLabel?: boolean;
  value: string;
  pending: { value: string; failed: boolean } | null;
  multiline?: boolean;
  required?: boolean;
  placeholder?: string;
  inputMode?: "decimal";
  className?: string;
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const focusedRef = useRef("");
  const finishRef = useRef<(next: string) => void>(() => undefined);
  const base = pending?.value ?? value;
  const shown = draft ?? base;

  function change(next: string | null) {
    draftRef.current = next;
    setDraft(next);
  }

  function finish(next: string) {
    if (draftRef.current === null) return;
    change(null);
    const cleaned = fieldCommitValue({ draft: next, shownAtFocus: focusedRef.current, base, required, failed: pending?.failed });
    if (cleaned !== null) onCommit(cleaned);
  }

  useEffect(() => {
    finishRef.current = finish;
  });

  useEffect(
    () => () => {
      const left = draftRef.current;
      if (left !== null) finishRef.current(left);
    },
    [],
  );

  const shared = {
    id,
    value: shown,
    placeholder,
    "aria-label": hideLabel ? label : undefined,
    "aria-invalid": pending?.failed ? true : undefined,
    onFocus: () => {
      focusedRef.current = base;
      change(base);
    },
    onChange: (event: { target: { value: string } }) => change(event.target.value),
    onBlur: (event: { target: { value: string } }) => finish(event.target.value),
  };

  if (multiline) {
    return (
      <Textarea
        {...shared}
        rows={3}
        className={cn("min-h-20 resize-none [field-sizing:content]", className)}
        onKeyDown={(event) => {
          if (composing(event)) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.currentTarget.blur();
        }}
      />
    );
  }
  return (
    <Input
      {...shared}
      inputMode={inputMode}
      className={cn("h-9", className)}
      onKeyDown={(event) => {
        if (composing(event)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function composing(event: { nativeEvent: KeyboardEvent }) {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

type FeedItem = { key: string; at: string; text: ReactNode; mark: { kind: ActorKind; name: string } | null };

function feedItems(activities: Activity[], stays: StageStay[]): FeedItem[] {
  const items: FeedItem[] = [];
  const seen = new Set<string>();
  for (const activity of activities) {
    if (seen.has(activity.id)) continue;
    seen.add(activity.id);
    const [kind, logged] = ACTIVITY_LABELS[activity.type] ?? ["Activity", "logged activity"];
    const who = activity.actorName;
    items.push({
      key: `activity-${activity.id}`,
      at: activity.occurredAt,
      mark: activity.actorAgentId ? { kind: "agent", name: who ?? "An agent" } : null,
      text: (
        <>
          {who && <span className="text-soft font-medium">{who} </span>}
          <span className="text-subtle">{who ? logged : kind}</span>
          {activity.title && <span className="text-foreground">: {activity.title}</span>}
        </>
      ),
    });
  }
  stays.forEach((stay, index) => {
    const who = stay.by.name ?? "Someone";
    items.push({
      key: `stay-${index}-${stay.enteredAt}`,
      at: stay.enteredAt,
      mark: stay.by.kind && stay.by.kind !== "person" && stay.by.kind !== "system" ? { kind: stay.by.kind, name: who } : null,
      text: (
        <>
          <span className="text-soft font-medium">{who} </span>
          <span className="text-subtle">
            {stay.fromStageId === null && index === 0
              ? `added this to ${stay.stageName ?? "the board"}`
              : `moved this from ${stay.fromStageName ?? "no stage"} to ${stay.stageName ?? "no stage"}`}
            {stay.by.askedBy && ` · ${askedByLine(stay.by.askedBy)}`}
          </span>
        </>
      ),
    });
  });
  return items.sort((a, b) => b.at.localeCompare(a.at));
}
