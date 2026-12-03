import type { TagKind } from "@/lib/mentions";

export type ChipMark = "initials" | "icon" | "agent";

export type ChipSpec = {
  kind: TagKind;
  name: string;
  agent?: boolean;
  me?: boolean;
  unavailable?: boolean;
};

export const DOC_UNAVAILABLE = "Doc unavailable";

export const ME_SUFFIX = " (you)";

const KIND_LABELS: Record<TagKind, string> = { contact: "person", company: "company", task: "task", opportunity: "opportunity", proposal: "proposal", member: "teammate", doc: "doc" };

export function mentionInitials(name: string) {
  return name
    .split(/\s+/)
    .map((part) => part[0] ?? "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

export function chipMark(spec: Pick<ChipSpec, "kind" | "agent">): ChipMark {
  if (spec.agent) return "agent";
  return spec.kind === "contact" || spec.kind === "member" ? "initials" : "icon";
}

export function chipTitle(spec: Pick<ChipSpec, "kind" | "name" | "agent">) {
  return spec.agent ? spec.name : `${spec.name}, ${KIND_LABELS[spec.kind]}`;
}

export function chipClasses(spec: ChipSpec, extra?: string) {
  return {
    chip: ["mention-chip", `mention-chip-${spec.kind}`, spec.me ? "is-me" : "", spec.unavailable ? "is-unavailable" : "", extra?.trim() ?? ""].filter(Boolean).join(" "),
    initials: "mention-chip-initials",
    icon: "mention-chip-icon",
    agent: "mention-chip-agent",
    name: "mention-chip-name",
  };
}

function span(className: string, text?: string) {
  const node = document.createElement("span");
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mentionChipElement(spec: ChipSpec, options: { extra?: string; part?: (part: "initials" | "icon" | "name") => string } = {}) {
  const classes = chipClasses(spec, options.extra);
  const more = (part: "initials" | "icon" | "name") => (options.part ? ` ${options.part(part)}` : "");
  const chip = span(classes.chip);
  const mark = chipMark(spec);
  if (mark === "initials") {
    const badge = span(`${classes.initials}${more("initials")}`, mentionInitials(spec.name));
    badge.setAttribute("aria-hidden", "true");
    chip.append(badge);
  } else if (mark === "agent") {
    const badge = span(classes.agent);
    badge.setAttribute("aria-hidden", "true");
    chip.append(badge);
  } else {
    const icon = span(`${classes.icon}${more("icon")}`);
    icon.setAttribute("aria-hidden", "true");
    chip.append(icon);
  }
  chip.append(span(`${classes.name}${more("name")}`, spec.name));
  if (spec.me) chip.append(span("sr-only", ME_SUFFIX));
  return chip;
}
