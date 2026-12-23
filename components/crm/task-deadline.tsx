import type { DeadlineState } from "@/lib/crm/task-deadline";
import { cn } from "@/lib/utils";
import FlagIcon from "@/public/assets/images/mail/flag.svg";

const TONES = { neutral: "text-subtle", amber: "text-(--tag-amber-text)", red: "text-(--tag-red-text)" } as const;

export default function TaskDeadline({ deadline, words = "never", className }: { deadline: DeadlineState; words?: "never" | "wide" | "always"; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums", TONES[deadline.tone], className)} title={deadline.label}>
      <FlagIcon aria-hidden className="size-3 shrink-0" />
      <span className="sr-only">{deadline.label}</span>
      {words !== "always" && (
        <span aria-hidden className={cn(words === "wide" && "@xl:hidden")}>
          {deadline.short}
        </span>
      )}
      {words !== "never" && (
        <span aria-hidden className={cn(words === "wide" && "hidden @xl:inline")}>
          {deadline.label}
        </span>
      )}
    </span>
  );
}

export function OnDeadline() {
  return (
    <>
      <FlagIcon aria-hidden className="size-3 shrink-0" />
      <span className="sr-only">Deadline</span>
    </>
  );
}
