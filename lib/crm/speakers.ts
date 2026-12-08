import { quoteRange } from "@/lib/ai-fields/quotes";

export function firstWord(name: string) {
  return name.trim().split(/\s+/)[0];
}

export function nameKey(name: string) {
  const plain = name.replace(/\([^)]*\)/g, " ").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "");
  return (plain.match(/[\p{L}\p{N}-]+/gu) ?? []).sort().join(" ");
}

export function speakerAt(text: string, at: number) {
  const before = text.slice(0, at).split("\n");
  for (let index = before.length - 1; index >= 0; index -= 1) {
    const label = /^(?:\[[^\]\n]*\]\s*)?([^:\n]{1,80}):(?:\s|$)/.exec(before[index])?.[1].trim();
    if (label) return label;
  }
  return null;
}

export function oneMicrophone(text: string) {
  const labels = [...text.matchAll(/^(?:\[[^\]\n]*\]\s*)?([^:\n]{1,80}):(?:\s|$)/gm)].map((match) => match[1].trim().toLowerCase());
  return new Set(labels).size <= 1;
}

export function sameName(left: string, right: string) {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  return a === b || firstWord(a) === b || a === firstWord(b);
}

export function mayBeOurs(label: string, voices: { names: string[]; own: string[] }) {
  const key = nameKey(label);
  if (/^(me|you)$/i.test(label.trim()) || voices.own.some((name) => nameKey(name) === key)) return true;
  return !voices.names.some((name) => nameKey(name) === key) && voices.own.some((name) => key.split(" ").includes(nameKey(firstWord(name))));
}

const LEADING_LABEL = /^["“]?[^:\n]{1,80}:\s+/;
const LINE_LABEL = /^(?:\[[^\]\n]*\]\s*)?[^:\n]{1,80}:[^\S\n]+/;
const LABEL_INSIDE = /\n(?:\[[^\]\n]*\]\s*)?[^:\n]{1,80}:\s/;

export function theirWords(transcript: string, quote: string, voices: { names: string[]; own: string[] }) {
  const label = LEADING_LABEL.exec(quote.trim())?.[0] ?? "";
  const spoken = label && [...voices.names, ...voices.own].some((name) => sameName(name, label.replace(/^["“]|:\s+$/g, ""))) ? quote.trim().slice(label.length) : quote;
  const unlabelled = quoteRange(transcript, spoken) ? spoken : quote.trim().replace(LEADING_LABEL, "");
  const untold = oneMicrophone(transcript);
  for (let from = 0, range = quoteRange(transcript, unlabelled); range; range = quoteRange(transcript.slice(from), unlabelled)) {
    const found = from + range.start;
    const line = transcript.lastIndexOf("\n", found - 1) + 1;
    const end = from + range.end;
    const spokenFrom = untold ? found : line + (LINE_LABEL.exec(transcript.slice(line))?.[0].length ?? 0);
    const start = spokenFrom < end ? Math.max(found, spokenFrom) : found;
    from = end;
    const said = transcript.slice(start, end + (/^[.?!…]+/.exec(transcript.slice(end))?.[0].length ?? 0)).replace(/\s+/g, " ");
    if (untold) return { quote: said, at: start, who: null };
    const speaker = speakerAt(transcript, end);
    if (LABEL_INSIDE.test(transcript.slice(start, end)) || (speaker && mayBeOurs(speaker, voices))) continue;
    const name = speaker && voices.names.find((item) => sameName(item, speaker));
    return { quote: said, at: start, who: name ? firstWord(name) : null };
  }
  return null;
}
