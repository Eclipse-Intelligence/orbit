"use client";

import type { ReactNode } from "react";
import Button from "@/components/_ui/button";
import { CommandItem } from "@/components/_ui/command";
import type { useTypedCreate } from "@/components/companies/command-menu/use-typed-create";
import { chipClass } from "@/components/crm/task-pad";
import { RepeatIcon } from "@/components/crm/task-repeat";
import { DEFAULT_TASK_DURATION, durationLabel } from "@/lib/crm/task-time";
import { formatDateLabel, formatDateTimeLabel } from "@/lib/date-input";
import type { TaskLine } from "@/lib/task-line";
import { padDueHasTime, reminderClock } from "@/lib/task-pad";
import { repeatPhrase } from "@/lib/task-repeat";
import { cn } from "@/lib/utils";
import CalendarIcon from "@/public/assets/images/_common/calendar.svg";
import BuildingIcon from "@/public/assets/images/companies/sidebar/building.svg";
import ClipboardIcon from "@/public/assets/images/companies/sidebar/clipboard.svg";
import ListIcon from "@/public/assets/images/companies/sidebar/list.svg";
import FlagIcon from "@/public/assets/images/mail/flag.svg";
import ClockIcon from "@/public/assets/images/tasks/clock.svg";
import UserIcon from "@/public/assets/images/tasks/user.svg";

export const TYPED_TASK = "typed-task";

function whenLabel(due: string) {
  return padDueHasTime(due) ? formatDateTimeLabel(due) : formatDateLabel(due);
}

function Chip({ icon, ask, children }: { icon?: ReactNode; ask?: boolean; children: ReactNode }) {
  return (
    <span className={cn(chipClass(ask ? "ask" : "on", "inline"), "pointer-events-none max-md:order-none")}>
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

function TaskChips({ line }: { line: TaskLine }) {
  const { due, repeat, links, clickup } = line;
  const clock = due && line.remindMinutes !== null ? reminderClock(due, line.remindMinutes) : null;
  const chips = [
    line.question && <Chip key="ask" ask>{line.question}</Chip>,
    due && <Chip key="due" icon={<CalendarIcon aria-hidden />}>{whenLabel(due)}</Chip>,
    line.deadline && <Chip key="deadline" icon={<FlagIcon aria-hidden />}><span className="sr-only">Deadline </span>{formatDateLabel(line.deadline)}</Chip>,
    due && repeat && (
      <Chip key="repeat" icon={<RepeatIcon aria-hidden />}>
        {repeatPhrase({ startsOn: due.slice(0, 10), at: padDueHasTime(due) ? due.slice(11, 16) : null, rule: repeat.rule, ends: repeat.ends })}
      </Chip>
    ),
    clock && <Chip key="reminder" icon={<ClockIcon aria-hidden />}>Remind me {clock}</Chip>,
    line.durationMinutes !== DEFAULT_TASK_DURATION && <Chip key="duration">{durationLabel(line.durationMinutes)}</Chip>,
    links.contact && <Chip key="person" icon={<UserIcon aria-hidden />}>{links.contact.name}</Chip>,
    links.company && <Chip key="company" icon={<BuildingIcon aria-hidden />}>{links.company.name}</Chip>,
    links.opportunity && <Chip key="opportunity" icon={<ClipboardIcon aria-hidden />}>{links.opportunity.name}</Chip>,
    clickup && <Chip key="clickup" icon={<ListIcon aria-hidden />}>{clickup.name}</Chip>,
  ].filter(Boolean);
  return chips.length > 0 ? <span className="flex min-w-0 flex-wrap gap-1.5">{chips}</span> : null;
}

export default function TypedCreateItems({ text, create, onNote }: { text: string; create: ReturnType<typeof useTypedCreate>; onNote: (() => void) | null }) {
  const { task, reminder, busy } = create;
  return (
    <>
      {task && (
        <CommandItem value={TYPED_TASK} onSelect={create.submitTask} className="h-auto min-h-10 py-2">
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="truncate leading-4">Add task “{task.title}”</span>
            <TaskChips line={task} />
          </span>
          {busy === "task" ? (
            <span className="caption-style text-subtle shrink-0">Adding…</span>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              tabIndex={-1}
              className="hit hidden [@media(pointer:coarse)]:inline-flex"
              onClick={(event) => {
                event.stopPropagation();
                create.editTask();
              }}
            >
              Edit
            </Button>
          )}
        </CommandItem>
      )}
      {reminder && (
        <CommandItem value="typed-reminder" onSelect={create.submitReminder}>
          <span className="truncate leading-4">Add reminder “{reminder.title}”</span>
          <span className="caption-style text-subtle ml-auto shrink-0">{busy === "reminder" ? "Adding…" : reminder.due ? whenLabel(reminder.due) : null}</span>
        </CommandItem>
      )}
      {onNote && (
        <CommandItem value="typed-note" onSelect={onNote}>
          <span className="truncate leading-4">New note “{text}”</span>
        </CommandItem>
      )}
    </>
  );
}
