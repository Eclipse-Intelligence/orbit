"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { callChangeAction, closeFollowUpAction } from "@/app/(crm)/capture/actions";
import Button, { buttonVariants } from "@/components/_ui/button";
import { Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { askOrbit } from "@/components/assistant/ask-orbit";
import DetailSection from "@/components/companies/detail/detail-section";
import Source from "@/components/crm/brief-source";
import { useComposer } from "@/components/mail/compose-dock";
import { formatMeetingWhen } from "@/lib/companies";
import { changeName, dueDayLabel, preparedLabel, type BriefContent, type BriefMeeting, type CallChange, type FollowUpEmail, type MeetingAfter } from "@/lib/meeting-brief";
import { cn } from "@/lib/utils";
import { briefEntry, useMeetingBriefs, type ChangeMark, type OpenBrief } from "@/stores/meeting-brief-store";
import { focusEventForAsk, usePageFocus } from "@/stores/page-context-store";
import SparkleIcon from "@/public/assets/images/assistant/sparkle.svg";

function openersOf(button: HTMLElement, id: string) {
  const around = button.closest('[role="dialog"]')?.id;
  const trigger = around ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(around)}"]`) : null;
  const row = document.querySelector<HTMLElement>(`[data-brief-row="${CSS.escape(id)}"]`);
  return [button, trigger, row].filter((element): element is HTMLElement => element !== null);
}

export function BriefButton({ meeting }: { meeting: BriefMeeting }) {
  const show = useMeetingBriefs((state) => state.show);
  return (
    <Button variant="secondary" size="sm" className="hit" onClick={(event) => show({ id: meeting.id, meeting, openers: openersOf(event.currentTarget, meeting.id) })}>
      <SparkleIcon aria-hidden className="size-3.5 text-(--tag-purple-text)" />
      Brief
    </Button>
  );
}

function BriefSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <DetailSection title={title} className="gap-3 max-md:p-4">
      <ul className="flex flex-col gap-3 text-[14px] leading-5">{children}</ul>
    </DetailSection>
  );
}

function BriefItem({ children }: { children: ReactNode }) {
  return <li className="flex max-w-[47.5em] min-w-0 flex-col gap-0.5 [overflow-wrap:anywhere]">{children}</li>;
}

function BriefSections({ brief, onFollow }: { brief: BriefContent; onFollow: () => void }) {
  return (
    <>
      {brief.people.length > 0 && (
        <BriefSection title="Who's coming">
          {brief.people.map((person, index) => (
            <BriefItem key={index}>
              <span>
                {[person.name, person.role].filter(Boolean).join(", ")}
                {person.firstMeeting && <span className="caption-style text-(--tag-amber-text)"> · First meeting</span>}
              </span>
              {person.history && <span className="text-soft">{person.history}</span>}
              {person.note && <span className="text-soft">{person.note.text}</span>}
              {person.note && <Source source={person.note.source} onFollow={onFollow} />}
            </BriefItem>
          ))}
        </BriefSection>
      )}
      {brief.open.length > 0 && (
        <BriefSection title="Still open">
          {brief.open.map((item, index) => (
            <BriefItem key={index}>
              <span>
                {item.owes === "you" ? "You owe them" : "They owe you"}: {item.text}
              </span>
              <Source source={item.source} onFollow={onFollow} />
            </BriefItem>
          ))}
        </BriefSection>
      )}
      {brief.questions.length > 0 && (
        <BriefSection title="Find out">
          {brief.questions.map((item, index) => (
            <BriefItem key={index}>
              <span>{item.question}</span>
              <span className="caption-style text-subtle">{item.gap}</span>
            </BriefItem>
          ))}
        </BriefSection>
      )}
      {brief.concerns.length > 0 && (
        <BriefSection title="Concerns they've raised">
          {brief.concerns.map((item, index) => (
            <BriefItem key={index}>
              <span>“{item.quote}”</span>
              <Source source={item.source} who={item.who} onFollow={onFollow} />
            </BriefItem>
          ))}
        </BriefSection>
      )}
      {brief.mentions.length > 0 && (
        <BriefSection title="Worth mentioning">
          {brief.mentions.map((item, index) => (
            <BriefItem key={index}>
              <span>{item.text}</span>
              <Source source={item.source} onFollow={onFollow} />
            </BriefItem>
          ))}
        </BriefSection>
      )}
    </>
  );
}

function EmailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="min-w-0 [overflow-wrap:anywhere]">
      <span className="text-subtle">{label}</span> {children}
    </span>
  );
}

function ChangeItem({ change, mark, onAccept, onDismiss, onFollow }: { change: CallChange; mark?: ChangeMark; onAccept: () => void; onDismiss: () => void; onFollow: () => void }) {
  return (
    <li className="border-border flex flex-col gap-2 border-t py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {change.opportunity && <span className="caption-style text-subtle block">{change.opportunity}</span>}
          <span className="text-subtle">{change.field}</span> {change.from} → {change.to}
        </span>
        {mark === "saved" ? (
          <span role="status" className="caption-style text-subtle">
            Saved
          </span>
        ) : (
          <span className="flex items-center gap-2 [@media(pointer:coarse)]:gap-4">
            <Button variant="secondary" size="sm" className="hit" aria-label={`Accept ${changeName(change)}`} disabled={mark === "saving"} onClick={onAccept}>
              Accept
            </Button>
            <Button variant="ghost" size="sm" className="hit" aria-label={`Dismiss ${changeName(change)}`} disabled={mark === "saving"} onClick={onDismiss}>
              Dismiss
            </Button>
          </span>
        )}
      </div>
      <p className="text-soft max-w-[47.5em] [overflow-wrap:anywhere]">“{change.quote}”</p>
      <Source source={change.source} who={change.who} onFollow={onFollow} />
    </li>
  );
}

function AfterSections({
  after,
  onCompose,
  onDismiss,
  onAcceptChange,
  onDismissChange,
  onFollow,
}: {
  after: MeetingAfter;
  onCompose: (followUp: FollowUpEmail) => void;
  onDismiss: (followUp: FollowUpEmail) => void;
  onAcceptChange: (change: CallChange) => void;
  onDismissChange: (change: CallChange) => void;
  onFollow: () => void;
}) {
  const followUp = after.followUp;
  const marks = useMeetingBriefs((state) => state.changes);
  const changes = after.changes.filter((change) => marks[change.id] !== "dismissed");
  return (
    <>
      {followUp && (
        <DetailSection title="Follow-up email" className="gap-3 max-md:p-4">
          <div className="bg-surface-panel flex flex-col gap-2.5 rounded-[10px] p-3 text-[13.5px] leading-[21px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.05)]">
            <div className="caption-style flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
              <EmailField label="To">{followUp.to.map((person) => person.name || person.address).join(", ")}</EmailField>
              <EmailField label="Subject">{followUp.subject}</EmailField>
            </div>
            <p className="max-w-[47.5em] [overflow-wrap:anywhere] whitespace-pre-wrap">{followUp.body}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 [@media(pointer:coarse)]:gap-4">
            <Button variant="primary" size="sm" className="hit" onClick={() => onCompose(followUp)}>
              Open in compose
            </Button>
            <Button variant="ghost" size="sm" className="hit" onClick={() => onDismiss(followUp)}>
              Dismiss
            </Button>
          </div>
        </DetailSection>
      )}
      {changes.length > 0 && (
        <DetailSection title="Suggested changes" className="gap-3 max-md:p-4">
          <ul className="flex flex-col text-[14px] leading-5">
            {changes.map((change) => (
              <ChangeItem key={change.id} change={change} mark={marks[change.id]} onAccept={() => onAcceptChange(change)} onDismiss={() => onDismissChange(change)} onFollow={onFollow} />
            ))}
          </ul>
        </DetailSection>
      )}
      {after.tasks.length > 0 && (
        <BriefSection title="Added to your tasks">
          {after.tasks.map((task) => (
            <BriefItem key={task.id}>
              <span>{task.title}</span>
              {task.dueAt && <span className="caption-style text-subtle">{dueDayLabel(task.dueAt)}</span>}
            </BriefItem>
          ))}
        </BriefSection>
      )}
    </>
  );
}

export default function MeetingBriefPanel({ onClosed }: { onClosed?: () => void }) {
  const composer = useComposer();
  const open = useMeetingBriefs((state) => state.open);
  const entry = useMeetingBriefs((state) => briefEntry(state.entries, state.open?.id ?? ""));
  const close = useMeetingBriefs((state) => state.close);
  const load = useMeetingBriefs((state) => state.load);
  const prepare = useMeetingBriefs((state) => state.prepare);
  const setFollowUp = useMeetingBriefs((state) => state.setFollowUp);
  const clearFollowUp = useMeetingBriefs((state) => state.clearFollowUp);
  const markChange = useMeetingBriefs((state) => state.markChange);
  const router = useRouter();
  const [picked, setPicked] = useState<{ open: OpenBrief; side: "before" | "after" } | null>(null);
  const leaving = useRef(false);
  const openers = useRef<HTMLElement[]>([]);
  usePageFocus("calendar_event", open?.id ?? "", Boolean(open));
  useEffect(() => close, [close]);
  useEffect(() => {
    if (open) openers.current = open.openers ?? [];
  }, [open]);

  function dismiss() {
    close();
    onClosed?.();
  }

  function follow() {
    leaving.current = true;
    close();
  }

  function ask() {
    if (!open) return;
    focusEventForAsk(open.id);
    if (!askOrbit("")) {
      composer.showToast({ message: "Ask Orbit isn't available here.", tone: "alert" });
      return;
    }
    leaving.current = true;
    dismiss();
  }

  async function mark(followUp: FollowUpEmail, state: "used" | "dismissed" | "ready") {
    const result = await closeFollowUpAction(followUp.id, state).catch(() => ({ error: "Couldn't save. Try again." }));
    if (result.error) composer.showToast({ message: result.error, tone: "alert" });
    router.refresh();
    return !result.error;
  }

  function compose(followUp: FollowUpEmail) {
    composer.openComposer({
      to: followUp.to,
      subject: followUp.subject,
      body: followUp.body,
      onSent: () => {
        clearFollowUp(followUp.id);
        void mark(followUp, "used");
      },
    });
    leaving.current = true;
    dismiss();
  }

  async function dismissFollowUp(followUp: FollowUpEmail) {
    if (!open) return;
    const { id } = open;
    clearFollowUp(followUp.id);
    if (!(await mark(followUp, "dismissed"))) {
      setFollowUp(id, followUp);
      return;
    }
    composer.showToast({
      message: "Dismissed",
      action: {
        label: "Undo",
        run: () => {
          setFollowUp(id, followUp);
          void mark(followUp, "ready").then((saved) => !saved && setFollowUp(id, null));
        },
      },
    });
  }

  async function changeSaved(id: string, action: "accept" | "dismiss" | "undo") {
    const result = await callChangeAction(id, action).catch(() => ({ error: "Couldn't save. Try again." }));
    if (result.error) composer.showToast({ message: result.error, tone: "alert" });
    router.refresh();
    return !result.error;
  }

  async function settleChange(change: CallChange, action: "accept" | "dismiss") {
    if (!open) return;
    const { id } = open;
    markChange(change.id, action === "accept" ? "saving" : "dismissed");
    if (!(await changeSaved(change.id, action))) {
      markChange(change.id, null);
      void load(id);
      return;
    }
    if (action === "accept") markChange(change.id, "saved");
    composer.showToast({
      message: action === "accept" ? `${change.field} saved` : "Dismissed",
      action: {
        label: "Undo",
        run: () => {
          markChange(change.id, "saving");
          void changeSaved(change.id, "undo").then((undone) => {
            markChange(change.id, undone ? null : action === "accept" ? "saved" : "dismissed");
            if (undone) void load(id);
          });
        },
      },
    });
  }

  const view = entry.view;
  const meeting = view?.meeting ?? open?.meeting ?? null;
  const chosen = picked && picked.open === open ? picked.side : "after";
  const after = view?.after && (chosen === "after" || !view.brief) ? view.after : null;
  const brief = after ? null : (view?.brief ?? null);
  const both = Boolean(view?.brief && view.after);
  const title = meeting ? meeting.subject || "Untitled meeting" : "Meeting";
  const offer = !after && view?.canPrepare && (!brief || brief.stale || entry.preparing);

  return (
    <Sheet open={Boolean(open)} onOpenChange={(next) => !next && dismiss()}>
      <SheetContent
        side="right"
        className="w-full md:w-[min(640px,85vw)] md:max-w-[640px] xl:w-[480px]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!leaving.current) openers.current.find((element) => element.isConnected)?.focus({ preventScroll: true });
          leaving.current = false;
        }}
      >
        <SheetHeader className="px-5 max-md:h-auto max-md:min-h-14 max-md:px-4 max-md:pt-[env(safe-area-inset-top)]">
          <SheetTitle className={cn(both && "sr-only")}>Brief</SheetTitle>
          {both && open && (
            <div role="group" aria-label="Show" className="mr-auto flex items-center gap-1.5 [@media(pointer:coarse)]:gap-2">
              {(["before", "after"] as const).map((side) => (
                <Button key={side} variant="chip" size="chip" className="hit" data-active={(side === "after") === Boolean(after)} aria-pressed={(side === "after") === Boolean(after)} onClick={() => setPicked({ open, side })}>
                  {side === "after" ? "After" : "Before"}
                </Button>
              ))}
            </div>
          )}
          <SheetDescription className="sr-only">{title}</SheetDescription>
          <div className="flex shrink-0 items-center gap-2 [@media(pointer:coarse)]:gap-3">
            <Button variant="ghost" size="sm" className="hit" onClick={ask}>
              Ask Orbit
            </Button>
            {meeting?.joinUrl && !after && (
              <a href={meeting.joinUrl} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "primary", size: "sm" }), "hit")}>
                Join
              </a>
            )}
            <SheetCloseButton className="hit" />
          </div>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4">
          <section className="flex flex-col gap-3 p-5 shadow-[inset_0_-1px_0_var(--border)] max-md:p-4">
            {meeting && (
              <div>
                <h3 className="h1-style leading-[1.3] [overflow-wrap:anywhere]">{title}</h3>
                <p className="caption-style text-subtle">
                  {formatMeetingWhen(meeting.startsAt)}
                  {after && ` · Call notes ready ${preparedLabel(after.notesReadyAt, new Date(meeting.startsAt))}`}
                  {brief && ` · Prepared ${preparedLabel(brief.preparedAt)}`}
                  {brief?.stale && <span className="text-(--tag-amber-text)"> · out of date</span>}
                  {" · Only you see this"}
                </p>
              </div>
            )}
            {offer && (
              <div className="flex">
                <Button variant="secondary" size="sm" className="hit" disabled={entry.preparing} aria-busy={entry.preparing || undefined} onClick={() => open && void prepare(open.id)}>
                  <SparkleIcon aria-hidden className="size-3.5 text-(--tag-purple-text)" />
                  {entry.preparing ? "Preparing…" : brief ? "Prepare again" : "Prepare"}
                </Button>
              </div>
            )}
            {entry.error && (
              <p role="alert" className="caption-style text-danger">
                {entry.error}
              </p>
            )}
            {!view && entry.error && (
              <div className="flex">
                <Button variant="secondary" size="sm" className="hit" onClick={() => open && void load(open.id)}>
                  Try again
                </Button>
              </div>
            )}
            {!view && entry.loading && (
              <p role="status" className="caption-style text-subtle">
                Loading…
              </p>
            )}
            {brief?.content.summary && <p className="max-w-[47.5em] text-[14px] leading-5 [overflow-wrap:anywhere]">{brief.content.summary}</p>}
            {after?.summary && <p className="max-w-[47.5em] text-[14px] leading-5 [overflow-wrap:anywhere] whitespace-pre-line">{after.summary}</p>}
            {after?.notes.href && <Source source={after.notes} onFollow={follow} />}
          </section>
          {after && <AfterSections after={after} onCompose={compose} onDismiss={(followUp) => void dismissFollowUp(followUp)} onAcceptChange={(change) => void settleChange(change, "accept")} onDismissChange={(change) => void settleChange(change, "dismiss")} onFollow={follow} />}
          {brief && <BriefSections brief={brief.content} onFollow={follow} />}
        </div>
      </SheetContent>
    </Sheet>
  );
}
