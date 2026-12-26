import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown, { nestedRuns, parseBlocks, type ListItem } from "@/components/assistant/markdown";

type List = { kind: "list"; ordered: boolean; start: number; items: ListItem[] };

function html(text: string) {
  return renderToStaticMarkup(createElement(Markdown, { text }));
}

function lists(text: string) {
  return parseBlocks(text).filter((block): block is List => block.kind === "list");
}

describe("assistant markdown lists", () => {
  it("keeps a loose numbered list as one list", () => {
    const blocks = parseBlocks("1. First\n\n2. Second\n\n3. Third");
    assert.equal(blocks.length, 1);
    const list = blocks[0] as List;
    assert.deepEqual(
      list.items.map((item) => item.text),
      ["First", "Second", "Third"],
    );
    assert.equal((html("1. First\n\n2. Second\n\n3. Third").match(/<ol/g) ?? []).length, 1);
  });

  it("carries the typed number when a list is split by other blocks", () => {
    const blocks = parseBlocks("1. First\n\nA note between steps.\n\n2. Second\n\n```\ncode\n```\n\n3. Third");
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["list", "paragraph", "list", "code", "list"],
    );
    assert.deepEqual(
      lists("1. First\n\nA note.\n\n2. Second\n\n```\ncode\n```\n\n3. Third").map((list) => list.start),
      [1, 2, 3],
    );
    assert.match(html("3. Third"), /<ol start="3"/);
    assert.doesNotMatch(html("1. First"), /start=/);
  });

  it("keeps an indented paragraph after a blank line inside its item", () => {
    const [list] = lists("1. Step one\n\n   More about step one.\n\n2. Step two");
    assert.deepEqual(
      list.items.map((item) => item.text),
      ["Step one\nMore about step one.", "Step two"],
    );
  });

  it("ends a list at a blank line followed by a list of the other kind", () => {
    const blocks = parseBlocks("- One\n- Two\n  - Nested\n\n1. First\n2. Second");
    assert.deepEqual(
      blocks.map((block) => (block.kind === "list" ? block.ordered : block.kind)),
      [false, true],
    );
  });

  it("renders bullets nested under numbered steps as their own list", () => {
    const [list] = lists("1. Step\n   - detail a\n   - detail b\n2. Next");
    assert.deepEqual(
      list.items.map((item) => [item.depth, item.ordered]),
      [
        [0, true],
        [1, false],
        [1, false],
        [0, true],
      ],
    );
    const entries = nestedRuns(list.items);
    assert.equal(entries.length, 2);
    assert.deepEqual(
      entries[0].children.map((run) => run.map((item) => item.text)),
      [["detail a", "detail b"]],
    );
    const out = html("1. Step\n   - detail a\n   - detail b\n2. Next");
    assert.match(out, /^<div[^>]*><ol class="[^"]*list-decimal[^"]*"><li[^>]*>Step<ul class="[^"]*list-disc[^"]*mt-1"><li[^>]*>detail a<\/li><li[^>]*>detail b<\/li><\/ul><\/li><li[^>]*>Next<\/li><\/ol><\/div>$/);
  });

  it("keeps numbered sub-steps under bullets numbered", () => {
    const out = html("- Setup\n  1. Install\n  2. Configure\n- Use");
    assert.match(out, /<ul class="[^"]*list-disc[^"]*"><li[^>]*>Setup<ol class="[^"]*list-decimal/);
  });

  it("keeps a list that starts indented at the top level", () => {
    const [list] = lists("  - One\n  - Two");
    assert.deepEqual(
      list.items.map((item) => item.depth),
      [0, 0],
    );
  });

  it("parses fenced code under a list item as a code block", () => {
    const blocks = parseBlocks("1. Run this:\n   ```bash\n   npm test\n   npm run build\n   ```\n2. Next");
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["list", "code", "list"],
    );
    assert.equal((blocks[0] as List).items[0].text, "Run this:");
    assert.equal((blocks[1] as { text: string }).text, "npm test\nnpm run build");
    assert.equal((blocks[2] as List).start, 2);
  });

  it("strips list indentation from fenced code after a blank line", () => {
    const blocks = parseBlocks("1. Run this:\n\n   ```\n   npm test\n     indented\n   ```\n\n2. Next");
    assert.equal((blocks[1] as { text: string }).text, "npm test\n  indented");
    assert.equal((blocks[2] as List).start, 2);
  });
});

describe("assistant markdown blocks", () => {
  it("parses headings, tables, code and paragraphs", () => {
    const blocks = parseBlocks("## Pipeline\n\n| Stage | Value |\n| --- | --- |\n| New | £1,000 |\n\n```\ncode\n```\n\nPlain text\nsecond line");
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["heading", "table", "code", "paragraph"],
    );
  });

  it("ends a paragraph where a table starts", () => {
    const blocks = parseBlocks("Summary:\n| a | b |\n|---|---|\n| 1 | 2 |");
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["paragraph", "table"],
    );
    const table = blocks[1] as { head: string[]; rows: string[][] };
    assert.deepEqual(table.head, ["a", "b"]);
    assert.deepEqual(table.rows, [["1", "2"]]);
  });

  it("ends a paragraph at a rule", () => {
    assert.deepEqual(
      parseBlocks("Above\n---\nBelow").map((block) => block.kind),
      ["paragraph", "rule", "paragraph"],
    );
  });

  it("keeps lines with pipes in a paragraph when no separator follows", () => {
    assert.deepEqual(
      parseBlocks("Either this | or that\nand more").map((block) => block.kind),
      ["paragraph"],
    );
  });
});

type Quote = { kind: "quote"; blocks: { kind: string; text?: string }[] };

describe("assistant markdown quotes", () => {
  it("shows a quoted draft without its markers", () => {
    const draft = ">\n> Where we beat them:\n> Reviews. They have 24.\n>\n> One thing to watch.";
    const blocks = parseBlocks(`Here it is:\n${draft}\nWant changes?`);
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["paragraph", "quote", "paragraph"],
    );
    assert.deepEqual((blocks[1] as Quote).blocks, [
      { kind: "paragraph", text: "Where we beat them:\nReviews. They have 24." },
      { kind: "paragraph", text: "One thing to watch." },
    ]);
    const out = html(draft);
    assert.match(out, /<blockquote class="[^"]*border-l-2[^"]*"><p>Where we beat them:<br\/>Reviews\. They have 24\.<\/p><p>One thing to watch\.<\/p><\/blockquote>/);
    assert.doesNotMatch(out, /&gt;/);
  });

  it("formats what is inside a quote", () => {
    const [quote] = parseBlocks("> ## Title\n> - One\n>   - Nested\n>\n> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n>\n> ```\n> a\n>   b\n> ```") as Quote[];
    assert.deepEqual(
      quote.blocks.map((block) => block.kind),
      ["heading", "list", "table", "code"],
    );
    assert.equal(quote.blocks[3].text, "a\n  b");
    assert.match(html("> **Bold** and [Acme](/companies/1)"), /<blockquote[^>]*><p><strong[^>]*>Bold<\/strong> and <a [^>]*href="\/companies\/1"/);
  });

  it("shows a quote under a numbered step and carries on numbering", () => {
    for (const gap of ["\n", "\n\n"]) {
      const blocks = parseBlocks(`1. Reply to Priya:${gap}   > Hi Priya\n   > Thanks${gap}2. Next`);
      assert.deepEqual(
        blocks.map((block) => block.kind),
        ["list", "quote", "list"],
      );
      assert.deepEqual((blocks[1] as Quote).blocks, [{ kind: "paragraph", text: "Hi Priya\nThanks" }]);
      assert.equal((blocks[2] as List).start, 2);
    }
  });

  it("nests quotes and stops at a sensible depth", () => {
    const [quote] = parseBlocks("> Outer\n>> Inner") as Quote[];
    assert.deepEqual(
      quote.blocks.map((block) => block.kind),
      ["paragraph", "quote"],
    );
    const deep = html(`${">".repeat(20000)} text`);
    assert.equal((deep.match(/<blockquote/g) ?? []).length, 5);
  });

  it("leaves a greater-than sign alone", () => {
    assert.match(html(">50% of leads replied"), /<p>&gt;50% of leads replied<\/p>/);
    assert.match(html("Total > 5"), /<p>Total &gt; 5<\/p>/);
    assert.match(html("```\n> not a quote\n```"), /<pre[^>]*>&gt; not a quote<\/pre>/);
  });

  it("shows nothing for a quote with no text yet", () => {
    assert.deepEqual(parseBlocks(">"), []);
    assert.deepEqual(parseBlocks("> \n>"), []);
  });
});

describe("assistant markdown inline", () => {
  it("keeps underscores inside words, identifiers and URLs", () => {
    assert.doesNotMatch(html("updated lib_foo_bar.ts"), /<em/);
    assert.match(html("updated lib_foo_bar.ts"), /lib_foo_bar\.ts/);
    assert.match(html("mcp__orbit__create_task"), /mcp__orbit__create_task/);
    assert.match(html("my_var and other_var"), /my_var and other_var/);
  });

  it("keeps asterisks in globs", () => {
    const out = html("*.ts and *.tsx");
    assert.doesNotMatch(out, /<em/);
    assert.match(out, /\*\.ts and \*\.tsx/);
  });

  it("still renders real emphasis", () => {
    assert.match(html("this is _really_ important"), /<em class="italic">really<\/em>/);
    assert.match(html("this is *really* important"), /<em class="italic">really<\/em>/);
    assert.match(html("(_aside_)"), /<em class="italic">aside<\/em>/);
    assert.match(html("**bold** text"), /<strong[^>]*>bold<\/strong>/);
  });

  it("links bare URLs without italicising their underscores", () => {
    const out = html("See https://example.com/a_b_c. Then stop.");
    assert.match(out, /<a href="https:\/\/example\.com\/a_b_c" target="_blank" rel="noreferrer"[^>]*>https:\/\/example\.com\/a_b_c<\/a>\. Then stop\./);
    assert.doesNotMatch(out, /<em/);
  });

  it("never nests a link inside a link whose label is a URL", () => {
    const out = html("[https://example.com/docs](https://example.com/docs) and [**https://x.test/a**](/companies)");
    assert.equal((out.match(/<a /g) ?? []).length, 2);
    assert.doesNotMatch(out, /<a [^>]*>[^<]*<a /);
    assert.doesNotMatch(out, /<a [^>]*><strong[^>]*><a /);
  });

  it("keeps markdown links and code spans ahead of bare URLs", () => {
    assert.match(html("[Docs](https://example.com/x_y)"), /<a href="https:\/\/example\.com\/x_y"[^>]*>Docs<\/a>/);
    assert.match(html("`https://example.com/_a_`"), /<code[^>]*>https:\/\/example\.com\/_a_<\/code>/);
  });
});
