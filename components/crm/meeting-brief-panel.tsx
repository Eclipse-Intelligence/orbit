"use client";

import { useEffect, useRef, type ReactNode } from "react";
import Button, { buttonVariants } from "@/components/_ui/button";
import { Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { askOrbit } from "@/components/assistant/ask-orbit";
import DetailSection from "@/components/companies/detail/detail-section";
import { useComposer } from "@/components/mail/compose-dock";
import { formatMeetingWhen } from "@/lib/companies";
import { preparedLabel, sourceLabel, type BriefContent, type BriefMeeting, type BriefSource } from "@/lib/meeting-brief";
import { cn } from "@/lib/utils";
import { briefEntry, useMeetingBriefs } from "@/stores/meeting-brief-store";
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

function Source({ source, who = null, onFollow }: { source: BriefSource; who?: string | null; onFollow: () => void }) {
  const label = sourceLabel(source, who);
  if (!source.href) return <span className="caption-style text-subtle">{label}</span>;
  const outside = /^https?:/.test(source.href);
  const style = "caption-style text-subtle hover:text-foreground hit self-start font-normal whitespace-normal decoration-white/25";
  if (source.href.startsWith("/open?")) {
    return (
      <a href={source.href} onClick={onFollow} className={cn(buttonVariants({ variant: "link", size: "none" }), style)}>
        {label}
      </a>
    );
  }
  return (
    <Button
      variant="link"
      size="none"
      href={source.href}
      target={outside ? "_blank" : undefined}
      onClick={outside ? undefined : onFollow}
      className={style}
    >
      {label}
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

export default function MeetingBriefPanel({ onClosed }: { onClosed?: () => void }) {
  const composer = useComposer();
  const open = useMeetingBriefs((state) => state.open);
  const entry = useMeetingBriefs((state) => briefEntry(state.entries, state.open?.id ?? ""));
  const close = useMeetingBriefs((state) => state.close);
  const load = useMeetingBriefs((state) => state.load);
  const prepare = useMeetingBriefs((state) => state.prepare);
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

  const view = entry.view;
  const meeting = view?.meeting ?? open?.meeting ?? null;
  const brief = view?.brief ?? null;
  const title = meeting ? meeting.subject || "Untitled meeting" : "Meeting";
  const offer = view?.canPrepare && (!brief || brief.stale || entry.preparing);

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
          <SheetTitle>Brief</SheetTitle>
          <SheetDescription className="sr-only">{title}</SheetDescription>
          <div className="flex shrink-0 items-center gap-2 [@media(pointer:coarse)]:gap-3">
            <Button variant="ghost" size="sm" className="hit" onClick={ask}>
              Ask Orbit
            </Button>
            {meeting?.joinUrl && (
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
          </section>
          {brief && <BriefSections brief={brief.content} onFollow={follow} />}
        </div>
      </SheetContent>
    </Sheet>
  );
}
