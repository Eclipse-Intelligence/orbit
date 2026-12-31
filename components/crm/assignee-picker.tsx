"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Input } from "@/components/_ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/_ui/popover";
import { AgentMark } from "@/components/assistant/agent-mark";
import { ParticipantAvatar } from "@/components/docs/presence";
import { AGENT_OPTION_DETAIL, isAgentMentionId, withAgentAssignee } from "@/lib/assistant/agent-mention";
import { personParticipant } from "@/lib/docs/participants";
import { cn } from "@/lib/utils";
import CheckIcon from "@/public/assets/images/assistant/check.svg";

export type AssignableMember = { id: string; name: string };

export function MemberAvatar({ member, viewerId, size = "md", className }: { member: AssignableMember | null; viewerId: string; size?: "xs" | "sm" | "md" | "lg"; className?: string }) {
  return <ParticipantAvatar participant={personParticipant(member, viewerId)} size={size} className={className} />;
}

export default function AssigneePicker({
  members,
  value,
  viewerId,
  tagged = [],
  onPick,
  trigger,
  label,
  disabled = false,
  align = "start",
  handOnNote = false,
  offersAgent = false,
  triggerClassName,
}: {
  members: AssignableMember[];
  value: string | null;
  viewerId: string;
  tagged?: string[];
  onPick: (id: string) => void;
  trigger: ReactNode;
  label: string;
  disabled?: boolean;
  align?: "start" | "end";
  handOnNote?: boolean;
  offersAgent?: boolean;
  triggerClassName?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [highlight, setHighlight] = useState(0);
  const needle = search.trim().toLowerCase();
  const matching = needle ? members.filter((member) => member.name.toLowerCase().includes(needle)) : members;
  const shown = offersAgent ? withAgentAssignee(matching, search) : matching;
  const searchable = members.length > 1;
  const active = shown.length > 0 ? Math.min(highlight, shown.length - 1) : -1;
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open || active < 0) return;
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  function close() {
    setOpen(false);
    setSearch("");
    setHighlight(0);
  }

  function choose(memberId: string) {
    close();
    if (memberId !== value) onPick(memberId);
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (shown.length === 0) return;
      setHighlight((active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
    } else if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      choose(shown[active].id);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          if (disabled) return;
          setOpen(true);
          setHighlight(Math.max(0, (offersAgent ? withAgentAssignee(members, "") : members).findIndex((member) => member.id === value)));
        } else close();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          aria-disabled={disabled || undefined}
          aria-busy={disabled || undefined}
          className={cn("inline-flex max-w-full min-w-0 shrink-0 cursor-pointer items-center aria-disabled:cursor-default aria-disabled:opacity-60", triggerClassName)}
        >
          {trigger}
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-[min(17rem,calc(100vw-2rem))] p-1">
        {searchable && (
          <div className="p-1">
            <label htmlFor={`${id}-search`} className="sr-only">
              Assign to
            </label>
            <Input
              id={`${id}-search`}
              role="combobox"
              aria-expanded
              aria-controls={`${id}-list`}
              aria-activedescendant={active >= 0 ? `${id}-option-${active}` : undefined}
              aria-autocomplete="list"
              value={search}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="Assign to…"
              onChange={(event) => {
                setSearch(event.target.value);
                setHighlight(0);
              }}
              onKeyDown={onKeyDown}
              className="h-8 text-[13px]"
            />
          </div>
        )}
        <ul
          ref={list}
          id={`${id}-list`}
          role="listbox"
          aria-label={searchable ? "Workspace members" : "Assign to"}
          tabIndex={searchable ? undefined : 0}
          aria-activedescendant={!searchable && active >= 0 ? `${id}-option-${active}` : undefined}
          onKeyDown={searchable ? undefined : onKeyDown}
          className="flex max-h-64 flex-col overflow-y-auto outline-none"
        >
          {shown.map((member, index) => {
            const selected = member.id === value;
            const agent = isAgentMentionId(member.id);
            return (
              <li
                key={member.id}
                id={`${id}-option-${index}`}
                data-index={index}
                role="option"
                aria-selected={selected}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => choose(member.id)}
                className={cn(
                  "ui-style text-soft flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left [@media(pointer:coarse)]:min-h-11",
                  index === active && "text-foreground bg-white/5",
                  selected && "text-foreground",
                )}
              >
                {agent ? <AgentMark size="md" decorative /> : <MemberAvatar member={member} viewerId={viewerId} />}
                <span className="min-w-0 flex-1 truncate">
                  {member.name}
                  {agent && <span className="caption-style text-subtle block truncate">{AGENT_OPTION_DETAIL}</span>}
                </span>
                {selected ? (
                  <CheckIcon aria-hidden className="text-subtle size-3.5 shrink-0" />
                ) : (
                  tagged.includes(member.id) && <span className="caption-style text-subtle shrink-0">Tagged</span>
                )}
              </li>
            );
          })}
        </ul>
        {shown.length === 0 && <p className="caption-style text-subtle px-2.5 py-2">No one matches</p>}
        {handOnNote && (
          <p className="caption-style text-subtle border-line-strong mt-1 border-t px-2.5 pt-1.5 pb-2">
            {value === viewerId ? "Handing it on keeps you tagged, so you can still follow it." : "Reassigning it keeps you tagged, so you can still follow it."}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
