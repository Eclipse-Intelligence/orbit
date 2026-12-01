import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tightenMentionPunctuation, type Mention } from "@/lib/mentions";

const sam: Mention = { kind: "member", id: "33333333-3333-4333-8333-333333333333", name: "Sam Smith" };
const acme: Mention = { kind: "company", id: "44444444-4444-4444-8444-444444444444", name: "Acme" };

describe("mention punctuation", () => {
  it("keeps the caret after the punctuation typed mid-sentence", () => {
    const typed = "hello @Sam Smith , world";
    const caret = "hello @Sam Smith ,".length;
    const result = tightenMentionPunctuation(typed, [sam], caret);
    assert.equal(result.text, "hello @Sam Smith, world");
    assert.equal(result.caret, "hello @Sam Smith,".length);
  });

  it("leaves the caret alone when the change is after it", () => {
    const typed = "x @Sam Smith , and @Acme .";
    const result = tightenMentionPunctuation(typed, [sam, acme], 1);
    assert.equal(result.text, "x @Sam Smith, and @Acme.");
    assert.equal(result.caret, 1);
  });

  it("shifts the caret once for each space removed before it", () => {
    const typed = "@Acme , @Sam Smith ; then";
    const result = tightenMentionPunctuation(typed, [sam, acme], typed.length);
    assert.equal(result.text, "@Acme, @Sam Smith; then");
    assert.equal(result.caret, result.text.length);
  });

  it("does nothing without punctuation after a mention", () => {
    const typed = "@Sam Smith and more";
    assert.deepEqual(tightenMentionPunctuation(typed, [sam], 4), { text: typed, caret: 4 });
  });
});
