import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FOCUS_GRACE_MS, focusChatThreadForAsk, focusOnPage, focusTaskForAsk, holdPageFocus, leaveOut, pageSnapshot, pinWhileTyping, recordKey, releasePageFocus, unpinAfterTyping, unpinPageFocus, usePageContextStore } from "@/stores/page-context-store";

const place = { pathname: "/tasks", search: "" };
let now = 1_000_000;
const realNow = Date.now;

Object.assign(globalThis, { window: { location: place } });

const sent = () => pageSnapshot().focus;
const later = (ms: number) => {
  now += ms;
};

beforeEach(() => {
  now = 1_000_000;
  Date.now = () => now;
  place.pathname = "/tasks";
  place.search = "";
  usePageContextStore.setState({ focus: null, selection: null, recordLeftOut: null });
});

afterEach(() => {
  Date.now = realNow;
});

describe("the page focus a message is sent with", () => {
  it("sends an open task, keeps it a minute after it closes, then drops it", () => {
    focusOnPage("task", "a");
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    releasePageFocus("task", "a");
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    later(2);
    assert.equal(sent(), null);
    assert.equal(usePageContextStore.getState().focus, null);
  });

  it("counts a task opened again as open, and never one closed long ago", () => {
    focusOnPage("task", "a");
    releasePageFocus("task", "a");
    later(5 * 60_000);
    assert.equal(sent(), null);
    focusOnPage("task", "a");
    later(5 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
  });

  it("is only sent from the page it was opened on, and a newer focus replaces it", () => {
    focusOnPage("task", "a");
    place.pathname = "/mail";
    assert.equal(sent(), null);
    place.pathname = "/tasks";
    focusOnPage("task", "a");
    focusOnPage("task", "b");
    releasePageFocus("task", "a");
    assert.deepEqual(sent(), { kind: "task", id: "b" });
  });

  it("holds a task Ask Orbit was pressed on while the assistant is open, then gives it the usual minute", () => {
    focusOnPage("task", "a");
    focusOnPage("task", "a", { pinned: true });
    releasePageFocus("task", "a");
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    unpinPageFocus();
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    later(2);
    assert.equal(sent(), null);
  });

  it("keeps a task that is still open after the assistant closes, until it closes too", () => {
    focusOnPage("task", "a");
    focusOnPage("task", "a", { pinned: true });
    unpinPageFocus();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    focusOnPage("task", "a");
    assert.equal(usePageContextStore.getState().focus?.pinned, undefined);
    releasePageFocus("task", "a");
    later(FOCUS_GRACE_MS + 1);
    assert.equal(sent(), null);
  });

  it("keeps a task open in its row after the panel showing it closes", () => {
    const row = holdPageFocus("task", "a");
    const panel = holdPageFocus("task", "a");
    panel();
    panel();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    assert.equal(usePageContextStore.getState().focus?.closedAt, null);
    releasePageFocus("task", "a");
    assert.equal(usePageContextStore.getState().focus?.closedAt, null);
    row();
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    later(2);
    assert.equal(sent(), null);
  });

  it("gives the minute from whichever closes last, row or panel", () => {
    const panel = holdPageFocus("task", "a");
    const row = holdPageFocus("task", "a");
    row();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    panel();
    later(FOCUS_GRACE_MS + 1);
    assert.equal(sent(), null);
    const again = holdPageFocus("task", "a");
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    again();
  });

  it("keeps the task Ask Orbit was pressed on until the assistant closes, whether or not it stays open", () => {
    const beside = holdPageFocus("task", "a");
    focusTaskForAsk("a");
    unpinPageFocus();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    focusTaskForAsk("a");
    beside();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    unpinPageFocus();
    later(FOCUS_GRACE_MS + 1);
    assert.equal(sent(), null);
  });

  it("lets a closed item go a minute after the message about it is sent, unless Ask Orbit was pressed on it", () => {
    const row = holdPageFocus("task", "a");
    pinWhileTyping();
    row();
    later(10 * 60_000);
    unpinAfterTyping();
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    later(2);
    assert.equal(sent(), null);

    focusTaskForAsk("a");
    releasePageFocus("task", "a");
    pinWhileTyping();
    unpinAfterTyping();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    unpinPageFocus();

    focusOnPage("task", "b");
    pinWhileTyping();
    focusTaskForAsk("b");
    releasePageFocus("task", "b");
    unpinAfterTyping();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "b" });
  });

  it("keeps an open item once a message about it is being typed, but never brings an expired one back", () => {
    focusOnPage("task", "a");
    pinWhileTyping();
    releasePageFocus("task", "a");
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    focusOnPage("task", "b");
    releasePageFocus("task", "b");
    later(FOCUS_GRACE_MS + 1);
    pinWhileTyping();
    assert.equal(sent(), null);
  });

  it("lets another task replace a held one", () => {
    focusOnPage("task", "a", { pinned: true });
    focusOnPage("task", "b");
    assert.deepEqual(sent(), { kind: "task", id: "b" });
    assert.equal(usePageContextStore.getState().focus?.pinned, undefined);
  });

  it("sends the Chat thread asked about until the assistant closes, only from the page it was asked on", () => {
    place.pathname = "/chat/room";
    focusChatThreadForAsk("root");
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "chat_thread", id: "root" });
    place.pathname = "/tasks";
    assert.equal(sent(), null);
    place.pathname = "/chat/room";
    focusChatThreadForAsk("root");
    unpinPageFocus();
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "chat_thread", id: "root" });
    unpinPageFocus();
    later(FOCUS_GRACE_MS + 1);
    assert.equal(sent(), null);
  });

  it("starts the minute when the assistant closes, not when the thread was asked about", () => {
    place.pathname = "/chat/room";
    focusChatThreadForAsk("root");
    later(10 * 60_000);
    unpinPageFocus();
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "chat_thread", id: "root" });
    later(2);
    assert.equal(sent(), null);
  });
});

describe("leaving something out of a chat", () => {
  it("leaves out an open item until it is opened again or Ask Orbit is pressed on it", () => {
    focusOnPage("task", "a");
    leaveOut("focus");
    assert.equal(sent(), null);
    pinWhileTyping();
    unpinPageFocus();
    releasePageFocus("task", "a");
    assert.equal(sent(), null);
    focusOnPage("task", "a");
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    leaveOut("focus");
    focusTaskForAsk("a");
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    leaveOut("focus");
    focusOnPage("task", "b");
    assert.deepEqual(sent(), { kind: "task", id: "b" });
  });

  it("leaves out the page's own record only while that record is open", () => {
    place.pathname = "/companies/a";
    leaveOut("page");
    assert.equal(pageSnapshot().recordLeftOut, true);
    place.pathname = "/companies/b";
    assert.equal(pageSnapshot().recordLeftOut, undefined);

    place.pathname = "/mail";
    place.search = "?view=inbox&thread=one";
    leaveOut("page");
    place.search = "?view=inbox&q=terms&thread=one";
    assert.equal(pageSnapshot().recordLeftOut, true);
    place.search = "?view=inbox&thread=two";
    assert.equal(pageSnapshot().recordLeftOut, undefined);
  });

  it("leaves out ticked rows until the ticks change", () => {
    const { select } = usePageContextStore.getState();
    select({ kind: "contacts", ids: ["a", "b"], path: "/tasks" });
    leaveOut("selection");
    assert.equal(pageSnapshot().selection, null);
    select({ kind: "contacts", ids: ["a", "b", "c"], path: "/tasks" });
    assert.deepEqual(pageSnapshot().selection, { kind: "contacts", ids: ["a", "b", "c"] });
  });

  it("leaves each part out on its own", () => {
    place.pathname = "/companies/a";
    focusOnPage("task", "a");
    leaveOut("page");
    assert.equal(pageSnapshot().recordLeftOut, true);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
  });

  it("knows which pages show one record", () => {
    assert.equal(recordKey("/", ""), null);
    assert.equal(recordKey("/tasks", "?view=overdue"), null);
    assert.equal(recordKey("/mail", "?view=inbox"), null);
    assert.equal(recordKey("/contacts/a", ""), "/contacts/a");
  });
});
