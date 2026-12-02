import { ORBIT_AGENT_NAME, type ActorKind } from "@/lib/authorship";
import { cn } from "@/lib/utils";
import OrbitAgentIcon from "@/public/assets/images/assistant/orbit-agent.svg";
import PlugIcon from "@/public/assets/images/settings/plug.svg";

const MARK_SIZES = { xs: "size-4 text-[8px]", sm: "size-5 text-[9px]", md: "size-6 text-[10px]", lg: "size-7 text-[10.5px]" } as const;
const ICON_SIZES = { xs: "size-2.5", sm: "size-3", md: "size-3", lg: "size-3.5" } as const;

type MarkSize = keyof typeof MARK_SIZES;

export function AgentMark({ className, size = "sm", decorative = false }: { className?: string; size?: MarkSize; decorative?: boolean }) {
  return (
    <span
      role={decorative ? undefined : "img"}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : ORBIT_AGENT_NAME}
      title={decorative ? undefined : ORBIT_AGENT_NAME}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full bg-foreground text-background",
        MARK_SIZES[size],
        className,
      )}
    >
      <OrbitAgentIcon aria-hidden className="size-[68%]" />
    </span>
  );
}

export function ConnectedMark({ className, size = "sm", label }: { className?: string; size?: MarkSize; label?: string }) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      title={label}
      className={cn(
        "bg-muted text-soft inline-flex shrink-0 items-center justify-center rounded-[30%] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08)]",
        MARK_SIZES[size],
        className,
      )}
    >
      <PlugIcon className={ICON_SIZES[size]} />
    </span>
  );
}

export function ActorMark({ kind, name, size = "sm", className, decorative = false }: { kind: ActorKind; name: string; size?: MarkSize; className?: string; decorative?: boolean }) {
  if (kind === "assistant") return <AgentMark size={size} className={className} decorative={decorative} />;
  if (kind === "token" || kind === "agent") return <ConnectedMark size={size} className={className} label={decorative ? undefined : name} />;
  return null;
}
