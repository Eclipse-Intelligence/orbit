import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emailHtml, emailText } from "@/lib/agent-mail/email-format";

const ORIGIN = "https://orbit.example.com";

describe("emailed reply lists", () => {
  it("numbers a list from its typed start", () => {
    const reply = "1. Install it:\n   ```\n   npm test\n   ```\n2. Configure\n3. Run";
    assert.match(emailHtml(reply, ORIGIN), /<ol><li>Install it:<\/li><\/ol>\n<pre[^>]*>npm test<\/pre>\n<ol start="2"><li>Configure<\/li><li>Run<\/li><\/ol>/);
    assert.equal(emailText(reply, ORIGIN), "1. Install it:\n\nnpm test\n\n2. Configure\n3. Run");
  });

  it("keeps a loose numbered list as one list", () => {
    const reply = "1. First\n\n2. Second\n\n3. Third";
    assert.match(emailHtml(reply, ORIGIN), /<ol><li>First<\/li><li>Second<\/li><li>Third<\/li><\/ol>/);
    assert.equal(emailText(reply, ORIGIN), "1. First\n2. Second\n3. Third");
  });

  it("nests bullets under numbered steps without renumbering", () => {
    const reply = "1. Step\n   - detail a\n   - detail b\n2. Next";
    assert.match(emailHtml(reply, ORIGIN), /<ol><li>Step<ul><li>detail a<\/li><li>detail b<\/li><\/ul><\/li><li>Next<\/li><\/ol>/);
    assert.equal(emailText(reply, ORIGIN), "1. Step\n  - detail a\n  - detail b\n2. Next");
  });

  it("keeps numbered sub-steps under bullets numbered", () => {
    const reply = "- Setup\n  1. Install\n  2. Configure\n- Use";
    assert.match(emailHtml(reply, ORIGIN), /<ul><li>Setup<ol><li>Install<\/li><li>Configure<\/li><\/ol><\/li><li>Use<\/li><\/ul>/);
    assert.equal(emailText(reply, ORIGIN), "- Setup\n  1. Install\n  2. Configure\n- Use");
  });
});

describe("emailed reply quotes", () => {
  it("sends a quote as a quote, with what is inside it formatted", () => {
    const reply = "Draft:\n\n> **Hi** Priya\n>\n> - One\n> - Two\n\nOK?";
    assert.match(
      emailHtml(reply, ORIGIN),
      /<p>Draft:<\/p>\n<blockquote style="[^"]*border-left[^"]*"><p><strong>Hi<\/strong> Priya<\/p>\n<ul><li>One<\/li><li>Two<\/li><\/ul><\/blockquote>\n<p>OK\?<\/p>/,
    );
    assert.equal(emailText(reply, ORIGIN), "Draft:\n\n> Hi Priya\n>\n> - One\n> - Two\n\nOK?");
  });

  it("escapes markup inside a quote", () => {
    assert.match(emailHtml("> <script>x</script>", ORIGIN), /<blockquote[^>]*><p>&lt;script&gt;x&lt;\/script&gt;<\/p><\/blockquote>/);
  });
});

describe("emailed reply inline text", () => {
  it("keeps underscores in identifiers and asterisks in globs", () => {
    const reply = "Updated lib_foo_bar.ts, mcp__orbit__create_task and *.ts and *.tsx";
    const html = emailHtml(reply, ORIGIN);
    assert.doesNotMatch(html, /<em>/);
    assert.match(html, /lib_foo_bar\.ts, mcp__orbit__create_task and \*\.ts and \*\.tsx/);
    assert.equal(emailText(reply, ORIGIN), reply);
  });

  it("still renders real emphasis", () => {
    assert.match(emailHtml("this is _really_ important", ORIGIN), /<em>really<\/em>/);
    assert.equal(emailText("this is _really_ important", ORIGIN), "this is really important");
  });

  it("links bare URLs without italicising their underscores", () => {
    const html = emailHtml("See https://example.com/a_b_c?x=1&y=2. Then stop.", ORIGIN);
    assert.match(html, /<a href="https:\/\/example\.com\/a_b_c\?x=1&amp;y=2">https:\/\/example\.com\/a_b_c\?x=1&amp;y=2<\/a>\. Then stop\./);
    assert.equal(emailText("See https://example.com/a_b_c. Then stop.", ORIGIN), "See https://example.com/a_b_c. Then stop.");
  });

  it("never nests a link inside a link whose label is a URL", () => {
    const html = emailHtml("[https://example.com/docs](https://example.com/docs)", ORIGIN);
    assert.equal(html.match(/<a /g)?.length, 1);
    assert.equal(emailText("[https://example.com/docs](https://example.com/docs)", ORIGIN), "https://example.com/docs");
  });
});
