import { safeHref } from "@/lib/docs/editor/links";
import { MENTION_ID, parseLinks, withoutComments } from "@/lib/docs/markdown";
import { fill, TOKEN } from "@/lib/proposals/model";

export const AGREEMENT_BYTES_MAX = 250_000;

const MENTION = new RegExp(String.raw`@\[([^[\]\n]{1,200})\]\((?:contact|company|task|opportunity|proposal|member):${MENTION_ID}\)`, "g");
const LEFT_OVER = new RegExp(
  [
    String.raw`\{\{[^{}\n]{1,160}\}\}`,
    "<!--",
    String.raw`<(?!https?:|mailto:|www\.|[^\s<>@]+@)[A-Za-z/!?][^<>\n]{0,160}>`,
    String.raw`!\[[^\]\n]*\]\([^)\n]*\)`,
    String.raw`\[([^\]\n]{1,160})\](?:\(([^)\s]*)[^)\n]*\))?`,
  ].join("|"),
  "g",
);
const TICK_BOX = /^[\sxX]$/;
const TABLE_ROW = /^\s*\|/;

export function tooLong(text: string) {
  return Buffer.byteLength(text, "utf8") > AGREEMENT_BYTES_MAX;
}

function opensOutside(target: string) {
  const href = /\s/.test(target) ? null : safeHref(target);
  return href !== null && !href.startsWith("/");
}

export function agreementWording(content: string, values: Record<string, string>) {
  const missing = new Set<string>();
  const toReplace = new Set<string>();
  const source = withoutComments(content).replace(MENTION, (_, name: string) => name);
  const tidy = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(/\s+/g, " ").trim()]));

  let checked = "";
  let last = 0;
  for (const link of parseLinks(source)) {
    toReplace.add(source.slice(link.start, link.end));
    checked += source.slice(last, link.start);
    last = link.end;
  }
  checked += source.slice(last);
  for (const [text, bracketed, target] of checked.matchAll(LEFT_OVER)) {
    const field = text.replace(TOKEN, "") === "";
    const tick = bracketed !== undefined && TICK_BOX.test(bracketed) && target === undefined;
    if (!field && !tick && !opensOutside(fill(target ?? "", tidy, missing))) toReplace.add(text);
  }

  const inTable = Object.fromEntries(Object.entries(tidy).map(([key, value]) => [key, value.replace(/\|/g, "\\|")]));
  const doc = source
    .split("\n")
    .map((line) => fill(line, TABLE_ROW.test(line) ? inTable : tidy, missing))
    .join("\n");

  return { doc, missing: [...missing], placeholders: [...toReplace] };
}
