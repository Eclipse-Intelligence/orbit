export const MENTION_KINDS = ["contact", "company", "task", "opportunity", "proposal", "member"] as const;
export type MentionKind = (typeof MENTION_KINDS)[number];

export type TagKind = MentionKind | "doc";

export type Mention = { kind: TagKind; id: string; name: string };

export type RecordMention = Mention & { kind: MentionKind };

export const DOC_MENTION_NAME = "Doc";

type MentionPiece = { text: string } | { mention: Mention };

const TOKEN = /@\[([^\]\n]{1,200})\]\((contact|company|task|opportunity|proposal|member|doc):([0-9a-f-]{36})\)/g;

const DOC_TOKEN = /@\[[^\]\n]{1,200}\]\(doc:([0-9a-f-]{36})\)/gi;

const LABELS: Record<TagKind, string> = { contact: "person", company: "company", task: "task", opportunity: "opportunity", proposal: "proposal", member: "teammate", doc: "doc" };

function mentionToken(mention: Mention) {
  const name = mention.kind === "doc" ? DOC_MENTION_NAME : mention.name.replace(/[[\]\n]/g, " ").trim();
  return `@[${name}](${mention.kind}:${mention.id})`;
}

export function docMentionIds(text: string) {
  return [...new Set([...text.matchAll(DOC_TOKEN)].map((match) => match[1].toLowerCase()))];
}

export function replaceDocMentions(text: string, replace: (id: string) => string) {
  return text.replace(DOC_TOKEN, (_whole, id: string) => replace(id.toLowerCase()));
}

export function editableMentions(body: string, docTitle: (id: string) => string | null | undefined = () => null) {
  const taken = new Set<string>();
  const mentions: Mention[] = [];
  let text = "";
  for (const piece of splitMentions(body)) {
    if ("text" in piece) {
      text += piece.text;
      continue;
    }
    const mention = piece.mention;
    if (mention.kind !== "doc") {
      taken.add(mention.name);
      mentions.push(mention);
      text += `@${mention.name}`;
      continue;
    }
    const base = docTitle(mention.id.toLowerCase())?.replace(/[[\]\n]/g, " ").trim() || DOC_MENTION_NAME;
    let name = base;
    for (let count = 2; taken.has(name); count += 1) name = `${base} ${count}`;
    taken.add(name);
    mentions.push({ ...mention, name });
    text += `@${name}`;
  }
  return { text, mentions };
}

export function splitMentions(text: string): MentionPiece[] {
  const pieces: MentionPiece[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index ?? 0;
    if (start > last) pieces.push({ text: text.slice(last, start) });
    pieces.push({ mention: { name: match[1], kind: match[2] as MentionKind, id: match[3] } });
    last = start + match[0].length;
  }
  if (last < text.length) pieces.push({ text: text.slice(last) });
  return pieces;
}

export function mentionsIn(text: string) {
  return splitMentions(text).flatMap((piece) => ("mention" in piece ? [piece.mention] : []));
}

export function plainMentions(text: string) {
  return text.replace(TOKEN, (_whole, name: string) => `@${name}`);
}

export function namedMentions(text: string) {
  return text.replace(TOKEN, (_whole, name: string) => name);
}

export function expandMentions(text: string) {
  return text.replace(TOKEN, (_whole, name: string, kind: MentionKind, id: string) => `${name} [${LABELS[kind]} id ${id}]`);
}

export function encodeMentions(text: string, mentions: Mention[]) {
  let output = text;
  const used = new Set<string>();
  for (const mention of [...mentions].sort((left, right) => right.name.length - left.name.length)) {
    const key = `${mention.kind}:${mention.id}`;
    if (used.has(key)) continue;
    const label = `@${mention.name}`;
    const index = output.indexOf(label);
    if (index < 0) continue;
    output = `${output.slice(0, index)}${mentionToken(mention)}${output.slice(index + label.length)}`;
    used.add(key);
  }
  return output;
}

export function liveMentions(text: string, mentions: Mention[]) {
  return mentions.filter((mention) => text.includes(`@${mention.name}`));
}

export function tightenMentionPunctuation(text: string, mentions: Mention[], caret: number) {
  let output = text;
  let at = caret;
  for (const mention of mentions) {
    const label = `@${mention.name}`;
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let removedBefore = 0;
    output = output.replace(new RegExp(`${escaped} (?=[,.;:!?])`, "g"), (_match, offset: number) => {
      if (offset + label.length < at) removedBefore += 1;
      return label;
    });
    at -= removedBefore;
  }
  return { text: output, caret: at };
}

export const ROOM_MENTION = "@room";
export const ROOM_MENTION_MAX_MEMBERS = 50;
export const ROOM_SENTINEL = "00000000-0000-0000-0000-000000000000";

const ROOM_TOKEN = /(^|[ \t\n\r\f\v(*_~"'])@room(?![A-Za-z0-9-])/i;
const ROOM_TOKENS = /(^|[ \t\n\r\f\v(*_~"'])@(room)(?![A-Za-z0-9-])/gi;

export function mentionsRoom(text: string) {
  return ROOM_TOKEN.test(text);
}

export function stripRoomMention(text: string) {
  return text.replace(ROOM_TOKENS, "$1$2");
}

export function roomMentionRanges(text: string) {
  const ranges: { start: number; end: number }[] = [];
  for (const match of text.matchAll(ROOM_TOKENS)) {
    const start = (match.index ?? 0) + match[1].length;
    ranges.push({ start, end: start + ROOM_MENTION.length });
  }
  return ranges;
}

export function roomOfferPlace(query: string, searched: boolean): "first" | "last" | null {
  const typed = query.toLowerCase();
  if (typed === "room") return "first";
  return searched && "room".startsWith(typed) ? "last" : null;
}

export function peopleMentioned(ids: string[]) {
  return ids.filter((id) => id !== ROOM_SENTINEL);
}
