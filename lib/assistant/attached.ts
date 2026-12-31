export type AttachedPart = "page" | "focus" | "selection" | "tag";

export type AttachedKind =
  | "company"
  | "contact"
  | "opportunity"
  | "board"
  | "task"
  | "email"
  | "doc"
  | "daily_note"
  | "proposal"
  | "workflow"
  | "event"
  | "chat_thread"
  | "capture"
  | "selection";

export type AttachedItem = { part: AttachedPart; kind: AttachedKind; id: string; name: string; label: string };

export function attachedChips(items: AttachedItem[] | null | undefined) {
  return (items ?? []).filter((item) => item.part !== "tag");
}

export function taggedDocNames(items: AttachedItem[] | null | undefined): Record<string, string> {
  return Object.fromEntries((items ?? []).filter((item) => item.part === "tag").map((item) => [item.id, item.name]));
}

const chipsKey = (chips: AttachedItem[]) => JSON.stringify(chips.map((chip) => [chip.kind, chip.id]));

export function chipsToShow(messages: { id: string; role: string; attached?: AttachedItem[] }[]): Map<string, AttachedItem[]> {
  const shown = new Map<string, AttachedItem[]>();
  let before = chipsKey([]);
  for (const message of messages) {
    if (message.role !== "user") continue;
    const chips = attachedChips(message.attached);
    const key = chipsKey(chips);
    if (chips.length > 0 && key !== before) shown.set(message.id, chips);
    before = key;
  }
  return shown;
}
