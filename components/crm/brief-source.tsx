import Button, { buttonVariants } from "@/components/_ui/button";
import { sourceLabel, type BriefSource } from "@/lib/meeting-brief";
import { cn } from "@/lib/utils";

export default function Source({ source, who = null, onFollow }: { source: BriefSource; who?: string | null; onFollow?: () => void }) {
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
