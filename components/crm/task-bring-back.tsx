"use client";

import { useId, useState, type ReactElement } from "react";
import Button from "@/components/_ui/button";
import { Input } from "@/components/_ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/_ui/popover";
import Switch from "@/components/_ui/switch";
import { TASK_CHIP } from "@/components/crm/task-fields";
import { bringBackChoices, canWatchReplies, isParked, whenRepliesLabel } from "@/lib/crm/task-parking";
import { taskDueDay } from "@/lib/crm/task-time";
import { taskDueLabel } from "@/lib/crm/task-views";
import type { Task } from "@/lib/crm/types";
import { dayKeyAt, shiftDay } from "@/lib/crm/working-days";
import { cn } from "@/lib/utils";
import CalendarIcon from "@/public/assets/images/_common/calendar.svg";
import MailIcon from "@/public/assets/images/mail/mail-open.svg";

export type Park = (input: { day: string; onReply: boolean }) => void;

const OPTION = "text-soft hover:text-foreground h-8 w-full justify-start gap-2.5 rounded-md px-2.5 text-[13px] font-normal [@media(pointer:coarse)]:h-11";

function PickDay({ start, min, onSave, onCancel }: { start: string; min: string; onSave: (day: string) => void; onCancel: () => void }) {
  const id = useId();
  const [day, setDay] = useState(start);
  const ready = /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= min;
  return (
    <form
      className="flex flex-col gap-2.5 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (ready) onSave(day);
      }}
    >
      <label htmlFor={id} className="ui-style font-medium">
        Pick a date
      </label>
      <Input id={id} type="date" autoFocus min={min} value={day} onChange={(event) => setDay(event.target.value)} className="h-8" />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" type="button" onClick={onCancel} className="[@media(pointer:coarse)]:h-11">
          Cancel
        </Button>
        <Button variant="primary" size="sm" type="submit" disabled={!ready} className="[@media(pointer:coarse)]:h-11">
          Save
        </Button>
      </div>
    </form>
  );
}

export function BringBackMenu({ task, viewerId, onPark, children }: { task: Task; viewerId: string; onPark: Park; children: ReactElement }) {
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const parked = isParked(task);
  const [onReply, setOnReply] = useState(true);
  const canWatch = canWatchReplies(task, viewerId);
  const day = taskDueDay(task.dueAt);
  const tomorrow = shiftDay(dayKeyAt(new Date(now)), 1);

  function change(next: boolean) {
    if (next) {
      setNow(Date.now());
      setOnReply(parked ? task.backOnReply : true);
    }
    setPicking(false);
    setOpen(next);
  }

  function choose(next: string) {
    setPicking(false);
    setOpen(false);
    onPark({ day: next, onReply: (canWatch || task.backOnReply) && onReply });
  }

  function watch(next: boolean) {
    setOnReply(next);
    if (parked && day) onPark({ day, onReply: next });
  }

  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" aria-label="Bring back" className="w-[min(17em,calc(100vw-2rem))] p-1">
        {picking ? (
          <PickDay start={day && day >= tomorrow ? day : tomorrow} min={tomorrow} onSave={choose} onCancel={() => setPicking(false)} />
        ) : (
          <>
            {bringBackChoices(new Date(now)).map((choice) => (
              <Button key={choice.id} variant="ghost" size="none" onClick={() => choose(choice.day)} aria-pressed={parked && day === choice.day} className={cn(OPTION, parked && day === choice.day && "text-foreground bg-white/[0.06]")}>
                <span className="min-w-0 flex-1 truncate text-left">{choice.label}</span>
                <span className="caption-style text-subtle shrink-0 tabular-nums">{choice.detail}</span>
              </Button>
            ))}
            <Button variant="ghost" size="none" onClick={() => setPicking(true)} className={OPTION}>
              <span className="min-w-0 flex-1 truncate text-left">Pick a date</span>
            </Button>
            {canWatch && (
              <>
                <div className="ui-style mt-1.5 flex items-center gap-2.5 px-2.5 py-1.5 [@media(pointer:coarse)]:min-h-11">
                  <span aria-hidden className="min-w-0 flex-1 truncate">
                    {whenRepliesLabel(task)}
                  </span>
                  <Switch checked={onReply} onChange={watch} label={whenRepliesLabel(task)} className="hit" />
                </div>
              </>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function BringBackChips({ task, viewerId, now, canChange, onPark }: { task: Task; viewerId: string; now: number; canChange: boolean; onPark: Park }) {
  const parked = isParked(task);
  const day = taskDueDay(task.dueAt);
  const label = parked ? taskDueLabel({ dueAt: task.dueAt }, now) : "Pick a date";
  return (
    <>
      {canChange ? (
        <BringBackMenu task={task} viewerId={viewerId} onPark={onPark}>
          <Button variant="chip" size="none" aria-label={parked ? `Bring back ${label}. Change` : "Pick a date to bring it back"} className={cn(TASK_CHIP, "hit")}>
            <CalendarIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
          </Button>
        </BringBackMenu>
      ) : (
        <span className="ui-style">{label}</span>
      )}
      {parked && day && (canWatchReplies(task, viewerId) || task.backOnReply) && (
        <Button
          variant="chip"
          size="none"
          aria-pressed={task.backOnReply}
          disabled={!canChange || !canWatchReplies(task, viewerId)}
          onClick={() => onPark({ day, onReply: !task.backOnReply })}
          className={cn(TASK_CHIP, "hit disabled:opacity-100", !task.backOnReply && "text-subtle bg-transparent")}
        >
          <MailIcon aria-hidden className="size-3.5 shrink-0" />
          {whenRepliesLabel(task)}
        </Button>
      )}
    </>
  );
}
