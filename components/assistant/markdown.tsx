import type { ReactNode } from "react";
import Link from "next/link";

const INTERNAL_HREF = /^\/(?![/\\])[\w\-./?=&%#~+:@]*$/;

export function isInternalHref(href: string) {
  return INTERNAL_HREF.test(href);
}

export const INLINE =
  /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>"]*[^\s<>".,;:!?)\]']|\*[^*\s](?:[^*]*[^*\s])?\*|(?<![\p{L}\p{N}_])_[^_\s](?:[^_]*[^_\s])?_(?![\p{L}\p{N}_]))/gu;

const LINK_CLASS = "text-foreground underline decoration-white/30 underline-offset-2 hover:decoration-white";

function inline(text: string, key: string, inLink = false): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    const id = `${key}-${index++}`;
    if (token.startsWith("**")) {
      parts.push(
        <strong key={id} className="text-foreground font-medium">
          {inline(token.slice(2, -2), id, inLink)}
        </strong>,
      );
    } else if (token.startsWith("`")) {
      parts.push(
        <code key={id} className="bg-muted rounded px-1 py-px font-mono text-[12.5px]">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const close = token.indexOf("](");
      const label = token.slice(1, close);
      const href = token.slice(close + 2, -1);
      if (isInternalHref(href)) {
        parts.push(
          <Link key={id} href={href} className={LINK_CLASS}>
            {inline(label, id, true)}
          </Link>,
        );
      } else if (/^https?:\/\//.test(href)) {
        parts.push(
          <a key={id} href={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>
            {inline(label, id, true)}
          </a>,
        );
      } else {
        parts.push(label);
      }
    } else if (/^https?:\/\//.test(token)) {
      parts.push(
        inLink ? (
          token
        ) : (
          <a key={id} href={token} target="_blank" rel="noreferrer" className={LINK_CLASS}>
            {token}
          </a>
        ),
      );
    } else {
      parts.push(
        <em key={id} className="italic">
          {inline(token.slice(1, -1), id, inLink)}
        </em>,
      );
    }
    last = start + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export type ListItem = { text: string; depth: number; ordered: boolean };

export type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "code"; text: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "rule" };

const LIST_ITEM = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const QUOTE = /^\s*>(?:[ \t]|(?=>)|$)/;
const MAX_QUOTE_DEPTH = 5;

function cells(line: string) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function indentOf(line: string) {
  return line.length - line.trimStart().length;
}

function isFence(line: string) {
  return line.trim().startsWith("```");
}

function startsTable(lines: string[], index: number) {
  return lines[index].includes("|") && index + 1 < lines.length && lines[index + 1].includes("|") && TABLE_RULE.test(lines[index + 1]);
}

function orderedMarker(marker: string) {
  return /\d/.test(marker);
}

function outdent(line: string, indent: number) {
  let cut = 0;
  while (cut < indent && cut < line.length && (line[cut] === " " || line[cut] === "\t")) cut += 1;
  return line.slice(cut);
}

export function parseBlocks(source: string, quoteDepth = 0): Block[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const isQuote = (line: string) => quoteDepth < MAX_QUOTE_DEPTH && QUOTE.test(line);
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (isFence(line)) {
      const indent = indentOf(line);
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !isFence(lines[index])) body.push(outdent(lines[index++], indent));
      index += 1;
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    if (isQuote(line)) {
      const body: string[] = [];
      while (index < lines.length && isQuote(lines[index])) body.push(lines[index++].replace(QUOTE, ""));
      const quoted = parseBlocks(body.join("\n"), quoteDepth + 1);
      if (quoted.length) blocks.push({ kind: "quote", blocks: quoted });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      index += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }
    if (startsTable(lines, index)) {
      const head = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) rows.push(cells(lines[index++]));
      blocks.push({ kind: "table", head, rows });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      const base = item[1].length;
      const ordered = orderedMarker(item[2]);
      const start = ordered ? Number.parseInt(item[2], 10) : 1;
      const items: ListItem[] = [];
      while (index < lines.length) {
        const current = lines[index];
        if (!current.trim()) {
          let ahead = index + 1;
          while (ahead < lines.length && !lines[ahead].trim()) ahead += 1;
          if (ahead >= lines.length) break;
          const following = lines[ahead];
          const nextItem = RULE.test(following) ? null : LIST_ITEM.exec(following);
          if (nextItem && (nextItem[1].length >= base + 2 || orderedMarker(nextItem[2]) === ordered)) {
            index = ahead;
            continue;
          }
          if (!nextItem && indentOf(following) >= base + 2 && !isFence(following) && !RULE.test(following) && !isQuote(following)) {
            items[items.length - 1].text += `\n${following.trim()}`;
            index = ahead + 1;
            continue;
          }
          break;
        }
        if (isFence(current) || RULE.test(current) || isQuote(current)) break;
        const next = LIST_ITEM.exec(current);
        if (next) {
          const depth = next[1].length >= base + 2 ? 1 : 0;
          if (depth === 0 && orderedMarker(next[2]) !== ordered) break;
          items.push({ text: next[3], depth, ordered: orderedMarker(next[2]) });
          index += 1;
          continue;
        }
        if (indentOf(current) >= base + 2) {
          items[items.length - 1].text += ` ${current.trim()}`;
          index += 1;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", ordered, start, items });
      continue;
    }
    const paragraph: string[] = [line.trim()];
    index += 1;
    while (
      index < lines.length &&
      lines[index].trim() &&
      !LIST_ITEM.test(lines[index]) &&
      !HEADING.test(lines[index]) &&
      !isFence(lines[index]) &&
      !RULE.test(lines[index]) &&
      !isQuote(lines[index]) &&
      !startsTable(lines, index)
    ) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
  }
  return blocks;
}

function withBreaks(text: string, key: string) {
  return text.split("\n").flatMap((line, index) => (index === 0 ? inline(line, `${key}-${index}`) : [<br key={`${key}-br-${index}`} />, ...inline(line, `${key}-${index}`)]));
}

function listClass(ordered: boolean) {
  return ordered ? "flex list-decimal flex-col gap-1 pl-5" : "flex list-disc flex-col gap-1 pl-5";
}

export function nestedRuns(items: ListItem[]) {
  const entries: { item: ListItem; children: ListItem[][] }[] = [];
  for (const item of items) {
    const parent = entries[entries.length - 1];
    if (item.depth === 0 || !parent) {
      entries.push({ item, children: [] });
      continue;
    }
    const run = parent.children[parent.children.length - 1];
    if (run && run[0].ordered === item.ordered) run.push(item);
    else parent.children.push([item]);
  }
  return entries;
}

function ListBlock({ block, id }: { block: Extract<Block, { kind: "list" }>; id: string }) {
  const List = block.ordered ? "ol" : "ul";
  return (
    <List start={block.ordered && block.start !== 1 ? block.start : undefined} className={listClass(block.ordered)}>
      {nestedRuns(block.items).map(({ item, children }, itemIndex) => (
        <li key={itemIndex} className="marker:text-faint">
          {withBreaks(item.text, `${id}-${itemIndex}`)}
          {children.map((run, runIndex) => {
            const Nested = run[0].ordered ? "ol" : "ul";
            return (
              <Nested key={runIndex} className={`${listClass(run[0].ordered)} mt-1`}>
                {run.map((child, childIndex) => (
                  <li key={childIndex} className="marker:text-faint">
                    {withBreaks(child.text, `${id}-${itemIndex}-${runIndex}-${childIndex}`)}
                  </li>
                ))}
              </Nested>
            );
          })}
        </li>
      ))}
    </List>
  );
}

function renderBlocks(blocks: Block[], prefix = ""): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${prefix}b${index}`;
    if (block.kind === "heading") {
      return (
        <p key={key} className="text-foreground pt-1 text-[14px] leading-6 font-medium">
          {inline(block.text, key)}
        </p>
      );
    }
    if (block.kind === "rule") return <hr key={key} className="border-white/[0.06]" />;
    if (block.kind === "code") {
      return (
        <pre key={key} className="bg-muted overflow-x-auto rounded-lg px-3 py-2 font-mono text-[12.5px] leading-5">
          {block.text}
        </pre>
      );
    }
    if (block.kind === "table") {
      return (
        <div key={key} className="overflow-x-auto rounded-xl bg-white/[0.03]">
          <table className="w-full border-collapse text-left text-[13px] leading-5">
            <thead>
              <tr>
                {block.head.map((cell, cellIndex) => (
                  <th key={cellIndex} className="text-subtle px-3 py-2 font-medium whitespace-nowrap">
                    {inline(cell, `${key}-h${cellIndex}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-t border-white/[0.05]">
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className="px-3 py-2 align-top">
                      {inline(cell, `${key}-${rowIndex}-${cellIndex}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    if (block.kind === "quote") {
      return (
        <blockquote key={key} className="border-line-strong flex min-w-0 flex-col gap-3 border-l-2 pl-3">
          {renderBlocks(block.blocks, `${key}-`)}
        </blockquote>
      );
    }
    if (block.kind === "list") return <ListBlock key={key} block={block} id={key} />;
    return <p key={key}>{withBreaks(block.text, key)}</p>;
  });
}

export default function Markdown({ text }: { text: string }) {
  return <div className="text-soft flex min-w-0 flex-col gap-3 text-[14px] leading-6 [overflow-wrap:anywhere]">{renderBlocks(parseBlocks(text))}</div>;
}
