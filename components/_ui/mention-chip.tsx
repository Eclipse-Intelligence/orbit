import Link from "next/link";
import { chipClasses, chipMark, ME_SUFFIX, mentionInitials, type ChipSpec } from "@/lib/mention-chip";

export default function MentionChip({
  spec,
  href,
  title,
  extra,
  part,
}: {
  spec: ChipSpec;
  href?: string | null;
  title?: string;
  extra?: string;
  part?: (part: "initials" | "icon" | "name") => string;
}) {
  const classes = chipClasses(spec, extra);
  const more = (name: "initials" | "icon" | "name") => (part ? ` ${part(name)}` : "");
  const mark = chipMark(spec);
  const content = (
    <>
      {mark === "initials" ? (
        <span aria-hidden className={`${classes.initials}${more("initials")}`}>
          {mentionInitials(spec.name)}
        </span>
      ) : mark === "agent" ? (
        <span aria-hidden className={classes.agent} />
      ) : (
        <span aria-hidden className={`${classes.icon}${more("icon")}`} />
      )}
      <span className={`${classes.name}${more("name")}`}>{spec.name}</span>
      {spec.me && <span className="sr-only">{ME_SUFFIX}</span>}
    </>
  );
  if (href) {
    return (
      <Link href={href} title={title} className={classes.chip}>
        {content}
      </Link>
    );
  }
  return (
    <span title={title} className={classes.chip}>
      {content}
    </span>
  );
}
