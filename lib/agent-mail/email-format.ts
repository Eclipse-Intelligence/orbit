import { INLINE, isInternalHref, nestedRuns, parseBlocks, type Block, type ListItem } from "@/components/assistant/markdown";
import { siteOrigin } from "@/lib/site-url";

const LEAD_IN = /(:|^\*\*[^*]+\*\*)$/;
const CELL = 'style="padding:4px 10px;border-bottom:1px solid #e5e5e5;text-align:left;vertical-align:top"';
const QUOTE = 'style="margin:0;padding-left:12px;border-left:2px solid #d6d6d2"';
const NESTED_INDENT = "  ";

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function absoluteHref(href: string, origin: string | null) {
  if (/^https?:\/\//i.test(href)) return href;
  if (origin && isInternalHref(href)) return `${origin}${href}`;
  return null;
}

function linkParts(token: string) {
  const close = token.indexOf("](");
  return { label: token.slice(1, close), href: token.slice(close + 2, -1) };
}

function isBareUrl(token: string) {
  return /^https?:\/\//.test(token);
}

function inlineHtml(text: string, origin: string | null, inLink = false): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    const start = match.index ?? 0;
    out += escapeHtml(text.slice(last, start));
    if (token.startsWith("**")) out += `<strong>${inlineHtml(token.slice(2, -2), origin, inLink)}</strong>`;
    else if (token.startsWith("`")) out += `<code>${escapeHtml(token.slice(1, -1))}</code>`;
    else if (token.startsWith("[")) {
      const { label, href } = linkParts(token);
      const url = absoluteHref(href, origin);
      out += url ? `<a href="${escapeHtml(url)}">${inlineHtml(label, origin, true)}</a>` : inlineHtml(label, origin, inLink);
    } else if (isBareUrl(token)) out += inLink ? escapeHtml(token) : `<a href="${escapeHtml(token)}">${escapeHtml(token)}</a>`;
    else out += `<em>${inlineHtml(token.slice(1, -1), origin, inLink)}</em>`;
    last = start + token.length;
  }
  return out + escapeHtml(text.slice(last));
}

function inlineText(text: string, origin: string | null): string {
  return text.replace(INLINE, (token) => {
    if (token.startsWith("**")) return inlineText(token.slice(2, -2), origin);
    if (token.startsWith("`")) return token.slice(1, -1);
    if (token.startsWith("[")) {
      const { label, href } = linkParts(token);
      const url = absoluteHref(href, origin);
      const plainLabel = inlineText(label, origin);
      return url && url !== plainLabel ? `${plainLabel} (${url})` : plainLabel;
    }
    if (isBareUrl(token)) return token;
    return inlineText(token.slice(1, -1), origin);
  });
}

function linesHtml(text: string, origin: string | null) {
  return text
    .split("\n")
    .map((line) => inlineHtml(line, origin))
    .join("<br>");
}

function listHtml(ordered: boolean, start: number, items: string[]) {
  const tag = ordered ? "ol" : "ul";
  const from = ordered && start !== 1 ? ` start="${start}"` : "";
  return `<${tag}${from}>${items.map((item) => `<li>${item}</li>`).join("")}</${tag}>`;
}

function nestedHtml(ordered: boolean, start: number, items: ListItem[], origin: string | null) {
  return listHtml(
    ordered,
    start,
    nestedRuns(items).map(({ item, children }) => `${linesHtml(item.text, origin)}${children.map((run) => listHtml(run[0].ordered, 1, run.map((child) => linesHtml(child.text, origin)))).join("")}`),
  );
}

function itemText(marker: string, text: string, indent: string, origin: string | null) {
  return `${indent}${marker} ${inlineText(text, origin).split("\n").join(`\n${indent}${" ".repeat(marker.length + 1)}`)}`;
}

function nestedText(ordered: boolean, start: number, items: ListItem[], origin: string | null) {
  return nestedRuns(items)
    .flatMap(({ item, children }, index) => [
      itemText(ordered ? `${start + index}.` : "-", item.text, "", origin),
      ...children.flatMap((run) => run.map((child, childIndex) => itemText(child.ordered ? `${childIndex + 1}.` : "-", child.text, NESTED_INDENT, origin))),
    ])
    .join("\n");
}

function blocksHtml(blocks: Block[], origin: string | null): string {
  const parts = blocks.map((block) => {
    if (block.kind === "heading") return `<p><strong>${inlineHtml(block.text, origin)}</strong></p>`;
    if (block.kind === "rule") return "<hr>";
    if (block.kind === "code") return `<pre style="white-space:pre-wrap">${escapeHtml(block.text)}</pre>`;
    if (block.kind === "table") {
      const head = block.head.map((cell) => `<th ${CELL}>${inlineHtml(cell, origin)}</th>`).join("");
      const rows = block.rows.map((row) => `<tr>${row.map((cell) => `<td ${CELL}>${inlineHtml(cell, origin)}</td>`).join("")}</tr>`).join("");
      return `<table style="border-collapse:collapse"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
    }
    if (block.kind === "quote") return `<blockquote ${QUOTE}>${blocksHtml(block.blocks, origin)}</blockquote>`;
    if (block.kind === "list") return nestedHtml(block.ordered, block.start, block.items, origin);
    return `<p>${linesHtml(block.text, origin)}</p>`;
  });
  return parts.join("\n");
}

export function emailHtml(markdown: string, origin: string | null = siteOrigin()) {
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5">${blocksHtml(parseBlocks(markdown.trim()), origin)}</div>`;
}

function quoteText(text: string) {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function blocksText(blocks: Block[], origin: string | null): string {
  const parts = blocks.map((block) => {
    if (block.kind === "heading") return inlineText(block.text, origin);
    if (block.kind === "rule") return "***";
    if (block.kind === "code") return block.text;
    if (block.kind === "table") return [block.head, ...block.rows].map((row) => row.map((cell) => inlineText(cell, origin)).join(" | ")).join("\n");
    if (block.kind === "quote") return quoteText(blocksText(block.blocks, origin));
    if (block.kind === "list") return nestedText(block.ordered, block.start, block.items, origin);
    return block.text
      .split("\n")
      .map((line) => inlineText(line, origin))
      .join("\n");
  });
  return parts.reduce((text, part, index) => {
    if (index === 0) return part;
    const previous = blocks[index - 1];
    const leadIn = blocks[index].kind === "list" && (previous.kind === "paragraph" || previous.kind === "heading") && LEAD_IN.test(previous.text.trim());
    return `${text}${leadIn ? "\n" : "\n\n"}${part}`;
  }, "");
}

export function emailText(markdown: string, origin: string | null = siteOrigin()) {
  return blocksText(parseBlocks(markdown.trim()), origin);
}
