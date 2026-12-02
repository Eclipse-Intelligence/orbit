import assert from "node:assert/strict";
import { panelHandsOver } from "@/lib/assistant/task-run-labels";
import { describe, it } from "node:test";
import {
  SHORTCUTS,
  comboMatches,
  isSequencePrefix,
  isSingleKey,
  matchingShortcuts,
  paletteMatches,
  sequenceShortcut,
  shortcutHint,
  shortcutKeys,
  SHORTCUT_BY_ID,
  listSearchHref,
} from "@/lib/shortcuts";

function key(input: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) {
  return { key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...input };
}

describe("keyboard shortcuts", () => {
  it("gives every shortcut a unique id and a way to run it", () => {
    const ids = SHORTCUTS.map((shortcut) => shortcut.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const shortcut of SHORTCUTS) {
      assert.ok(shortcut.combos || shortcut.sequence || shortcut.palette, shortcut.id);
    }
  });

  it("uses ⌘ on a Mac and Ctrl elsewhere", () => {
    const [slash, backup] = SHORTCUT_BY_ID.get("palette")!.combos!;
    assert.equal(comboMatches(slash, key({ key: "/", metaKey: true }), true), true);
    assert.equal(comboMatches(slash, key({ key: "/", ctrlKey: true }), true), false);
    assert.equal(comboMatches(slash, key({ key: "/", ctrlKey: true }), false), true);
    assert.equal(comboMatches(slash, key({ key: "/" }), true), false);
    assert.equal(comboMatches(slash, key({ key: "?", metaKey: true, shiftKey: true }), true), false);
    assert.equal(comboMatches(backup, key({ key: "K", metaKey: true }), true), true);
    assert.ok(matchingShortcuts(key({ key: "/", metaKey: true }), true).some((shortcut) => shortcut.id === "palette"));
    assert.ok(!matchingShortcuts(key({ key: "/", metaKey: true }), true).some((shortcut) => shortcut.id === "search-list"));
  });

  it("keeps shifted letters apart from plain ones", () => {
    const ids = (input: Parameters<typeof key>[0]) => matchingShortcuts(key(input), true).map((shortcut) => shortcut.id);
    assert.ok(ids({ key: "j" }).includes("list-down"));
    assert.ok(!ids({ key: "J", shiftKey: true }).includes("list-down"));
    assert.ok(ids({ key: "J", shiftKey: true }).includes("list-extend-down"));
    assert.ok(ids({ key: "C", shiftKey: true }).includes("call"));
    assert.ok(ids({ key: "?", shiftKey: true }).includes("help"));
    assert.ok(ids({ key: "/" }).includes("search-list"));
    assert.deepEqual(ids({ key: "/", shiftKey: true }), []);
  });

  it("starts G and C sequences and resolves the second key", () => {
    assert.equal(isSequencePrefix(key({ key: "g" })), "g");
    assert.equal(isSequencePrefix(key({ key: "c" })), "c");
    assert.equal(isSequencePrefix(key({ key: "C", shiftKey: true })), null);
    assert.equal(isSequencePrefix(key({ key: "g", metaKey: true })), null);
    assert.equal(sequenceShortcut("g", "c")?.href, "/contacts");
    assert.equal(sequenceShortcut("g", "O")?.href, "/");
    assert.equal(sequenceShortcut("g", "l")?.href, "/calendar");
    assert.equal(sequenceShortcut("c", "t")?.id, "create-task");
    assert.equal(sequenceShortcut("c", "z"), null);
  });

  it("never lets a single key shadow a sequence prefix", () => {
    for (const shortcut of SHORTCUTS) {
      for (const combo of shortcut.combos ?? []) {
        if (combo.mod || combo.alt || combo.shift) continue;
        assert.ok(!["g", "c"].includes(combo.key.toLowerCase()), shortcut.id);
      }
    }
  });

  it("treats only ⌘ combos and Esc as always on", () => {
    assert.equal(isSingleKey(SHORTCUT_BY_ID.get("record-edit")!), true);
    assert.equal(isSingleKey(SHORTCUT_BY_ID.get("go-c")!), true);
    assert.equal(isSingleKey(SHORTCUT_BY_ID.get("palette")!), false);
    assert.equal(isSingleKey(SHORTCUT_BY_ID.get("submit")!), false);
    assert.equal(isSingleKey(SHORTCUT_BY_ID.get("back")!), false);
  });

  it("labels keys for people", () => {
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("palette")!, true), ["⌘", "/"]);
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("palette")!, false), ["Ctrl", "/"]);
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("go-p")!, true), ["G", "P"]);
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("help")!, true), ["?"]);
    assert.equal(shortcutHint("go-p", true), "G then P");
    assert.equal(shortcutHint("submit", false), "Ctrl+Enter");
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("record-archive")!, true), ["Delete"]);
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("record-archive")!, false), ["Backspace"]);
  });

  it("matches palette commands by label, group and keywords", () => {
    const contacts = SHORTCUT_BY_ID.get("go-c")!;
    assert.equal(paletteMatches(contacts, ""), true);
    assert.equal(paletteMatches(contacts, "cont"), true);
    assert.equal(paletteMatches(contacts, "people"), true);
    assert.equal(paletteMatches(contacts, "go people"), true);
    assert.equal(paletteMatches(contacts, "deals"), false);
  });

  it("gives the Tasks page its keys without taking record page keys", () => {
    const ids = (input: Parameters<typeof key>[0]) => matchingShortcuts(key(input), true).map((shortcut) => shortcut.id);
    assert.ok(ids({ key: "e" }).includes("task-done"));
    assert.ok(ids({ key: "d" }).includes("task-done"));
    assert.ok(ids({ key: "h" }).includes("task-remind"));
    assert.ok(ids({ key: "z" }).includes("task-undo"));
    assert.ok(ids({ key: " " }).includes("task-expand"));
    assert.ok(ids({ key: "Enter" }).includes("task-expand"));
    assert.ok(ids({ key: "Enter", shiftKey: true }).includes("task-open"));
    assert.ok(!ids({ key: "Enter" }).includes("task-open"));
    assert.equal(ids({ key: "o" })[0], "task-open");
    assert.ok(ids({ key: "o" }).includes("assistant"));
    assert.equal(ids({ key: "Escape" })[0], "task-collapse");
    assert.ok(ids({ key: "Escape" }).includes("back"));
    assert.ok(ids({ key: "e" }).indexOf("task-done") < ids({ key: "e" }).indexOf("record-edit"));
    assert.ok(ids({ key: "e" }).includes("record-edit"));
    assert.ok(ids({ key: "j" }).indexOf("list-down") < ids({ key: "j" }).indexOf("task-move"));
    assert.ok(ids({ key: "j" }).includes("record-next"));
    assert.ok(ids({ key: "k" }).includes("record-prev"));
    assert.equal(SHORTCUT_BY_ID.get("task-done")?.rowKey, undefined);
    assert.equal(SHORTCUT_BY_ID.get("task-expand")?.rowKey, "space");
    assert.deepEqual(shortcutKeys(SHORTCUT_BY_ID.get("task-open")!, true), ["⇧", "Enter"]);
    assert.equal(isSingleKey(SHORTCUT_BY_ID.get("task-collapse")!), false);
  });

  it("lets Tasks keys fall through on other pages", () => {
    for (const id of ["task-open", "task-done", "task-remind", "task-undo", "task-collapse", "task-move", "task-hand"]) {
      const shortcut = SHORTCUT_BY_ID.get(id)!;
      assert.equal(shortcut.rowKey, undefined, id);
      assert.equal(shortcut.target, undefined, id);
      assert.equal(shortcut.href, undefined, id);
    }
    const ids = (input: Parameters<typeof key>[0]) => matchingShortcuts(key(input), true).map((shortcut) => shortcut.id);
    assert.deepEqual(ids({ key: "o" }), ["task-open", "assistant"]);
    assert.ok(ids({ key: "e" }).includes("mail-archive"));
    assert.ok(ids({ key: "e" }).includes("capture-done"));
    assert.ok(ids({ key: "h" }).includes("mail-snooze"));
    assert.ok(ids({ key: "z" }).includes("mail-undo"));
    assert.ok(ids({ key: "z" }).includes("capture-undo"));
    assert.ok(ids({ key: "d" }).includes("calendar-day"));
    assert.ok(ids({ key: "E" }).includes("task-done"), "Caps Lock E still counts");
  });

  it("hands a task over with A only from an open panel that can take it", () => {
    const ready = { open: true, busy: false, inThread: false, concluding: false, handable: true };
    assert.equal(panelHandsOver(ready), true);
    for (const blocked of [{ open: false }, { busy: true }, { inThread: true }, { concluding: true }, { handable: false }]) {
      assert.equal(panelHandsOver({ ...ready, ...blocked }), false, JSON.stringify(blocked));
    }
    assert.ok(matchingShortcuts(key({ key: "a" }), true).some((shortcut) => shortcut.id === "add-person"), "a closed panel leaves A to the page");
  });

  it("builds list search links that keep filters and reset paging", () => {
    const params = new URLSearchParams("tag=vip&page=3&q=old");
    assert.equal(listSearchHref("/contacts", params, "q", " acme "), "/contacts?tag=vip&q=acme");
    assert.equal(listSearchHref("/contacts", params, "q", ""), "/contacts?tag=vip");
    assert.equal(listSearchHref("/opportunities", new URLSearchParams("view=board"), "q", "pilot"), "/opportunities?view=board&q=pilot");
  });
});
