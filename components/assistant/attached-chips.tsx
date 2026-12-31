import type { ComponentType, SVGProps } from "react";
import type { AttachedItem, AttachedKind, AttachedPart } from "@/lib/assistant/attached";
import { cn } from "@/lib/utils";
import ChatIcon from "@/public/assets/images/chat/chat.svg";
import XIcon from "@/public/assets/images/companies/detail/x.svg";
import BuildingIcon from "@/public/assets/images/companies/sidebar/building.svg";
import CalendarIcon from "@/public/assets/images/companies/sidebar/calendar.svg";
import OpportunityIcon from "@/public/assets/images/companies/sidebar/clipboard.svg";
import ColumnsIcon from "@/public/assets/images/companies/sidebar/columns.svg";
import FileSignatureIcon from "@/public/assets/images/companies/sidebar/file-signature.svg";
import MailIcon from "@/public/assets/images/companies/sidebar/mail.svg";
import TargetIcon from "@/public/assets/images/companies/sidebar/target-05.svg";
import UsersIcon from "@/public/assets/images/companies/sidebar/users.svg";
import ZapIcon from "@/public/assets/images/companies/sidebar/zap.svg";
import DocIcon from "@/public/assets/images/docs/doc.svg";
import SunIcon from "@/public/assets/images/docs/sun.svg";
import InboxIcon from "@/public/assets/images/mail/inbox.svg";
import UserIcon from "@/public/assets/images/tasks/user.svg";

const ICONS: Record<AttachedKind, ComponentType<SVGProps<SVGSVGElement>>> = {
  company: BuildingIcon,
  contact: UserIcon,
  opportunity: OpportunityIcon,
  board: ColumnsIcon,
  task: TargetIcon,
  email: MailIcon,
  doc: DocIcon,
  daily_note: SunIcon,
  proposal: FileSignatureIcon,
  workflow: ZapIcon,
  event: CalendarIcon,
  chat_thread: ChatIcon,
  capture: InboxIcon,
  selection: UsersIcon,
};

export default function AttachedChips({ items, onLeaveOut }: { items: AttachedItem[]; onLeaveOut?: (part: AttachedPart, byKeyboard: boolean) => void }) {
  if (items.length === 0) return null;
  return (
    <ul
      aria-label={onLeaveOut ? "Orbit has" : "Sent with"}
      className={cn("flex flex-wrap gap-1.5", onLeaveOut ? "[@media(pointer:coarse)]:gap-y-4" : "max-w-[85%] justify-end")}
    >
      {items.map((item) => {
        const Icon = ICONS[item.kind];
        return (
          <li
            key={`${item.part}:${item.kind}:${item.id}`}
            className={cn("flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-white/[0.07] pl-2.5 text-[13px] leading-5", onLeaveOut ? "pr-1" : "text-soft pr-2.5")}
          >
            <Icon aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{item.name}</span>
            <span className="caption-style text-subtle shrink-0">{item.label}</span>
            {onLeaveOut && (
              <button
                type="button"
                aria-label={`Leave out ${item.name}`}
                title="Leave out"
                onClick={(event) => onLeaveOut(item.part, event.detail === 0)}
                className="hit text-subtle hover:text-foreground focus-visible:ring-ring/60 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none hover:bg-white/6 focus-visible:ring-2"
              >
                <XIcon aria-hidden className="size-3" />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
