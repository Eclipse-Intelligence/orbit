import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FOCUS_GRACE_MS, askAbout, assistantClosed, assistantOpened, forgetAsked, leaveOut, pageSnapshot, recordKey, usePageContextStore } from "@/stores/page-context-store";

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

describe("the item Ask Orbit was pressed on", () => {
  it("is sent for as long as the assistant is open, then for a minute", () => {
    askAbout("task", "a");
    assistantOpened();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    assistantClosed();
    later(FOCUS_GRACE_MS - 1);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    later(2);
    assert.equal(sent(), null);
    assert.equal(usePageContextStore.getState().focus, null);
  });

  it("is kept when the assistant opens again within the minute, and not after it", () => {
    askAbout("task", "a");
    assistantClosed();
    later(FOCUS_GRACE_MS - 1);
    assistantOpened();
    later(10 * 60_000);
    assert.deepEqual(sent(), { kind: "task", id: "a" });
    assistantClosed();
    later(FOCUS_GRACE_MS + 1);
    assistantOpened();
    assert.equal(sent(), null);
  });

  it("is only sent from the page it was asked on, and the next one asked about replaces it", () => {
    askAbout("task", "a");
    askAbout("task", "b");
    assert.deepEqual(sent(), { kind: "task", id: "b" });
    place.pathname = "/chat/room";
    assert.equal(sent(), null);
    askAbout("chat_thread", "root");
    assert.deepEqual(sent(), { kind: "chat_thread", id: "root" });
  });

  it("stays behind when another chat is opened", () => {
    askAbout("task", "a");
    forgetAsked();
    assert.equal(sent(), null);
  });
});

describe("leaving something out of a chat", () => {
  it("leaves out an item until Ask Orbit is pressed on it again", () => {
    askAbout("task", "a");
    leaveOut("focus");
    assert.equal(sent(), null);
    assistantClosed();
    assistantOpened();
    assert.equal(sent(), null);
    askAbout("task", "a");
    assert.deepEqual(sent(), { kind: "task", id: "a" });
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
    askAbout("task", "a");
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
