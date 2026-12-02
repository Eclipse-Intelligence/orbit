import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { pasteAttaches } from "@/lib/chat/files";
import { dayLabel, shortWhen } from "@/lib/chat/format";
import { canSaveMessage } from "@/lib/chat/saved";
import { chatHistoryState, chatLocationHref, chatSegments, messageHref, parseChatLocation } from "@/lib/chat/routes";
import {
  appendCards,
  chatReducer,
  dropCards,
  dropThread,
  reloadNext,
  reloadCards,
  reloadLimit,
  loadsLatestFirst,
  needsCatchUp,
  newerCursor,
  EMPTY_CHAT,
  lastOwnMessage,
  localMessage,
  sidebarAllRead,
  sidebarBadge,
  sidebarNotify,
  sidebarRead,
  startsGroup,
  typingLine,
  upsertMessage,
  type ChatState,
} from "@/lib/chat/timeline";
import type { ChatConversation, ChatMessage, ChatPage, ChatSidebar } from "@/lib/chat/types";
import { orderedConversations } from "@/lib/chat/order";
import { matchingShortcuts, SHORTCUTS, sequenceShortcut } from "@/lib/shortcuts";

const ROOM = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const SAM = "33333333-3333-4333-8333-333333333333";

let sequence = 0;
function message(input: Partial<ChatMessage> & { at: string }): ChatMessage {
  sequence += 1;
  return {
    id: input.id ?? `aaaaaaaa-aaaa-4aaa-8aaa-${String(sequence).padStart(12, "0")}`,
    conversationId: ROOM,
    parentId: null,
    kind: "message",
    author: { id: SAM, name: "Sam Okafor" },
    via: null,
    agent: null,
    clientKey: null,
    body: "Hello",
    format: "plain",
    mentions: [],
    replyCount: 0,
    lastReplyAt: null,
    replyAuthors: [],
    editedAt: null,
    deletedAt: null,
    createdAt: input.at,
    hook: null,
    attachments: [],
    previews: [],
    quotedId: null,
    ...input,
    reactions: input.reactions ?? [],
  };
}

function page(messages: ChatMessage[], extra: Partial<ChatPage> = {}): ChatPage {
  return { messages, hasOlder: false, hasNewer: false, firstUnreadId: null, lastReadAt: "2026-11-11T09:00:00.000Z", ...extra };
}

function loaded(messages: ChatMessage[], extra: Partial<ChatPage> = {}): ChatState {
  return chatReducer(EMPTY_CHAT, { type: "page", conversationId: ROOM, page: page(messages, extra), mode: "replace" });
}

describe("chat routes", () => {
  it("reads rooms, threads and the home view from the path", () => {
    assert.deepEqual(chatSegments([]), { kind: "home" });
    assert.deepEqual(chatSegments(["threads"]), { kind: "threads" });
    assert.deepEqual(chatSegments([ROOM.toUpperCase()]), { kind: "room", id: ROOM });
    assert.equal(chatSegments(["nope"]), null);
    assert.equal(chatSegments([ROOM, "x"]), null);
  });

  it("keeps thread and message links and drops bad ids", () => {
    const thread = "44444444-4444-4444-8444-444444444444";
    assert.deepEqual(parseChatLocation(`/chat/${ROOM}`, `thread=${thread}`), { view: { kind: "room", id: ROOM }, thread, message: null });
    assert.deepEqual(parseChatLocation("/chat", `thread=${thread}`), { view: { kind: "home" }, thread: null, message: null });
    assert.deepEqual(parseChatLocation(`/chat/${ROOM}`, "message=bad"), { view: { kind: "room", id: ROOM }, thread: null, message: null });
    assert.equal(parseChatLocation("/mail"), null);
    assert.equal(chatLocationHref({ view: { kind: "threads" }, thread }), `/chat/threads?thread=${thread}`);
    assert.equal(chatLocationHref({ view: { kind: "home" }, thread }), "/chat");
    assert.equal(messageHref(ROOM, { id: thread, parentId: null }), `/chat/${ROOM}?message=${thread}`);
    assert.equal(messageHref(ROOM, { id: SAM, parentId: thread }), `/chat/${ROOM}?thread=${thread}&message=${SAM}`);
  });
});

describe("chat timeline", () => {
  it("replaces an optimistic message with the server copy without duplicating it", () => {
    const first = message({ at: "2026-11-11T09:00:00.000Z" });
    let state = loaded([first]);
    const local = localMessage({ clientKey: "key-1", conversationId: ROOM, parentId: null, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at: "2026-11-11T09:05:00.000Z" });
    state = chatReducer(state, { type: "pending", message: local });
    assert.deepEqual(
      state.timelines[ROOM].messages.map((item) => item.id),
      [first.id, local.id],
    );
    const server = message({ at: "2026-11-11T09:04:59.000Z", author: { id: ME, name: "Mark" }, clientKey: "key-1", body: "Hi" });
    state = chatReducer(state, { type: "incoming", message: server, root: null });
    state = chatReducer(state, { type: "incoming", message: server, root: null });
    assert.deepEqual(
      state.timelines[ROOM].messages.map((item) => item.id),
      [first.id, server.id],
    );
  });

  it("keeps a failed send until it is retried and clears the failure when it lands", () => {
    const local = localMessage({ clientKey: "key-2", conversationId: ROOM, parentId: null, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at: "2026-11-11T09:05:00.000Z" });
    let state = chatReducer(loaded([]), { type: "pending", message: local });
    state = chatReducer(state, { type: "failed", clientKey: "key-2", error: "Couldn't send. Try again." });
    assert.equal(state.failed["key-2"], "Couldn't send. Try again.");
    state = chatReducer(state, { type: "incoming", message: message({ at: "2026-11-11T09:05:01.000Z", clientKey: "key-2", author: { id: ME, name: "Mark" } }), root: null });
    assert.equal(state.failed["key-2"], undefined);
    assert.equal(state.timelines[ROOM].messages.length, 1);
  });

  it("keeps messages in order when older and newer pages arrive", () => {
    const a = message({ at: "2026-11-11T08:00:00.000Z" });
    const b = message({ at: "2026-11-11T09:00:00.000Z" });
    const c = message({ at: "2026-11-11T10:00:00.000Z" });
    let state = loaded([b], { hasOlder: true, hasNewer: true });
    state = chatReducer(state, { type: "page", conversationId: ROOM, page: page([a], { hasOlder: false, hasNewer: true }), mode: "older" });
    state = chatReducer(state, { type: "page", conversationId: ROOM, page: page([c], { hasOlder: true, hasNewer: false }), mode: "newer" });
    const timeline = state.timelines[ROOM];
    assert.deepEqual(
      timeline.messages.map((item) => item.id),
      [a.id, b.id, c.id],
    );
    assert.equal(timeline.hasOlder, false);
    assert.equal(timeline.hasNewer, false);
  });

  it("ignores live messages while a later page is still unloaded", () => {
    const state = loaded([message({ at: "2026-11-11T08:00:00.000Z" })], { hasNewer: true });
    const next = chatReducer(state, { type: "incoming", message: message({ at: "2026-11-11T11:00:00.000Z" }), root: null });
    assert.equal(next.timelines[ROOM].messages.length, 1);
  });

  it("updates the root's reply count when a reply arrives and keeps a deleted root with replies", () => {
    const root = message({ at: "2026-11-11T08:00:00.000Z" });
    let state = loaded([root]);
    const reply = message({ at: "2026-11-11T08:10:00.000Z", parentId: root.id });
    state = chatReducer(state, { type: "incoming", message: reply, root: { id: root.id, replyCount: 1, lastReplyAt: reply.createdAt, replyAuthors: [{ id: SAM, name: "Sam Okafor" }] } });
    assert.equal(state.timelines[ROOM].messages[0].replyCount, 1);
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: root.id, parentId: null, root: null });
    assert.equal(state.timelines[ROOM].messages.length, 1);
    assert.ok(state.timelines[ROOM].messages[0].deletedAt);
    assert.equal(state.timelines[ROOM].messages[0].body, "");
    const lone = message({ at: "2026-11-11T09:00:00.000Z" });
    state = chatReducer(state, { type: "incoming", message: lone, root: null });
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: lone.id, parentId: null, root: null });
    assert.equal(state.timelines[ROOM].messages.length, 1);
  });

  it("clears a deleted hook message's card in the room and its open thread", () => {
    const hook = { title: "Weekly traffic", url: "https://analytics.example/", block: false };
    const root = message({ at: "2026-11-11T08:00:00.000Z", author: { id: null, name: "Google Analytics" }, hook, replyCount: 1 });
    let state = chatReducer(loaded([root]), {
      type: "thread",
      thread: { conversation: null as never, root, replies: [], hasOlder: false, hasNewer: false, following: true, lastReadAt: null },
      mode: "replace",
    });
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: root.id, parentId: null, root: null });
    const empty = { title: null, url: null, block: false };
    assert.deepEqual(state.timelines[ROOM].messages[0].hook, empty);
    assert.ok(state.timelines[ROOM].messages[0].deletedAt);
    assert.deepEqual(state.threads[root.id].root?.hook, empty);
    assert.equal(state.threads[root.id].root?.body, "");
  });

  it("adds replies to an open thread and leaves other threads alone", () => {
    const root = message({ at: "2026-11-11T08:00:00.000Z", replyCount: 0 });
    let state = chatReducer(loaded([root]), {
      type: "thread",
      thread: { conversation: null as never, root, replies: [], hasOlder: false, hasNewer: false, following: true, lastReadAt: null },
      mode: "replace",
    });
    const reply = message({ at: "2026-11-11T08:10:00.000Z", parentId: root.id });
    state = chatReducer(state, { type: "incoming", message: reply, root: { id: root.id, replyCount: 1, lastReplyAt: reply.createdAt, replyAuthors: [] } });
    assert.deepEqual(
      state.threads[root.id].timeline.messages.map((item) => item.id),
      [reply.id],
    );
    assert.equal(state.threads[root.id].root?.replyCount, 1);
  });

  it("groups messages from one person within five minutes", () => {
    const a = message({ at: "2026-11-11T09:00:00.000Z" });
    const b = message({ at: "2026-11-11T09:04:00.000Z" });
    const c = message({ at: "2026-11-11T09:20:00.000Z" });
    assert.equal(startsGroup(null, a, false), true);
    assert.equal(startsGroup(a, b, true), false);
    assert.equal(startsGroup(b, c, true), true);
    assert.equal(startsGroup(a, { ...b, author: { id: ME, name: "Mark" } }, true), true);
    assert.equal(startsGroup(a, b, false), true);
    const viaFlow = { ...b, via: { workflowId: null, name: "Won deals" } };
    assert.equal(startsGroup(a, viaFlow, true), true);
    assert.equal(startsGroup(viaFlow, { ...c, createdAt: b.createdAt, via: { workflowId: null, name: "Won deals" } }, true), false);
  });

  it("finds your last message for Up arrow editing", () => {
    const mine = message({ at: "2026-11-11T09:00:00.000Z", author: { id: ME, name: "Mark" } });
    const theirs = message({ at: "2026-11-11T09:01:00.000Z" });
    assert.equal(lastOwnMessage([mine, theirs], ME)?.id, mine.id);
    assert.equal(lastOwnMessage([theirs], ME), null);
    const posted = message({ at: "2026-11-11T09:02:00.000Z", author: { id: ME, name: "Mark" }, via: { workflowId: null, name: "Won deals" } });
    assert.equal(lastOwnMessage([mine, theirs, posted], ME)?.id, mine.id);
  });

  it("upserts by id in time order", () => {
    const a = message({ at: "2026-11-11T09:00:00.000Z" });
    const b = message({ at: "2026-11-11T09:01:00.000Z" });
    assert.deepEqual(
      upsertMessage([b], a).map((item) => item.id),
      [a.id, b.id],
    );
  });

  it("words typing for one, two and more people", () => {
    assert.equal(typingLine([]), "");
    assert.equal(typingLine(["Sam"]), "Sam is typing…");
    assert.equal(typingLine(["Sam", "Priya"]), "Sam and Priya are typing…");
    assert.equal(typingLine(["Sam", "Priya", "John"]), "Several people are typing…");
  });
});

describe("group messages in the sidebar", () => {
  const GROUP = "33333333-3333-4333-8333-333333333333";
  const entry = (id: string, kind: ChatConversation["kind"], unread: number, starred = false): ChatConversation => ({
    id, kind, name: kind === "room" ? "sales" : "Ana and Ben", workspaceId: null, workspaceName: null, dmUser: null, people: [], topic: null, archivedAt: null, createdAt: "", lastMessageAt: null, lastReadAt: "", unread, mentions: 0, notify: "default", muteMentions: false, starred,
  });
  const sidebar: ChatSidebar = { conversations: [entry(ROOM, "room", 1), entry(GROUP, "group_dm", 2)], archived: [], threads: { unread: 0, mentions: 0 }, unreadConversations: 2, scheduled: 0, mentioned: true };

  it("lists a group under direct messages, and starred ones after starred rooms", () => {
    const listed = orderedConversations(sidebar);
    assert.deepEqual(listed.dms.map((item) => item.id), [GROUP]);
    assert.deepEqual(listed.rooms.map((item) => item.id), [ROOM]);
    const starred = orderedConversations({ ...sidebar, conversations: [entry(GROUP, "group_dm", 0, true), entry(ROOM, "room", 0, true)] });
    assert.deepEqual(starred.starred.map((item) => item.id), [ROOM, GROUP]);
    assert.deepEqual(starred.dms, []);
  });

  it("keeps the badge purple for an unread group, as for a direct message", () => {
    const read = sidebarRead(sidebar, ROOM);
    assert.equal(read.unreadConversations, 1);
    assert.equal(read.mentioned, true);
    assert.equal(sidebarRead(read, GROUP).mentioned, false);
  });
});

describe("chat sidebar badge", () => {
  const sidebar: ChatSidebar = {
    conversations: [
      { id: ROOM, kind: "room", name: "sales", workspaceId: null, workspaceName: null, dmUser: null, people: [], topic: null, archivedAt: null, createdAt: "", lastMessageAt: null, lastReadAt: "", unread: 3, mentions: 1, notify: "default", muteMentions: false, starred: false },
      { id: SAM, kind: "dm", name: "Sam", workspaceId: null, workspaceName: null, dmUser: { id: SAM, name: "Sam" }, people: [], topic: null, archivedAt: null, createdAt: "", lastMessageAt: null, lastReadAt: "", unread: 0, mentions: 0, notify: "default", muteMentions: false, starred: false },
    ],
    archived: [],
    threads: { unread: 0, mentions: 0 },
    unreadConversations: 1,
    scheduled: 0,
    mentioned: true,
  };

  it("counts unread conversations and turns purple for mentions", () => {
    assert.deepEqual(sidebarBadge(sidebar), { count: 1, mentioned: true });
    assert.deepEqual(sidebarBadge(null), { count: 0, mentioned: false });
  });

  it("clears a conversation when it is read", () => {
    const read = sidebarRead(sidebar, ROOM);
    assert.equal(read.unreadConversations, 0);
    assert.equal(read.mentioned, false);
    assert.deepEqual(sidebarBadge(read), { count: 0, mentioned: false });
    assert.equal(sidebarRead(read, ROOM), read);
  });

  it("falls back to unread threads when no conversation is unread", () => {
    assert.deepEqual(sidebarBadge({ ...sidebar, conversations: [], unreadConversations: 0, threads: { unread: 2, mentions: 1 }, mentioned: true }), { count: 2, mentioned: true });
  });
});

describe("chat dates and shortcuts", () => {
  it("labels days and times in London time", () => {
    const now = Date.parse("2026-11-11T12:00:00.000Z");
    assert.equal(dayLabel("2026-11-11T08:00:00.000Z", now), "Today");
    assert.equal(dayLabel("2026-11-10T08:00:00.000Z", now), "Yesterday");
    assert.equal(dayLabel("2026-11-09T08:00:00.000Z", now), "Monday");
    assert.equal(dayLabel("2026-10-01T08:00:00.000Z", now), "1 October");
    assert.equal(dayLabel("2025-10-01T08:00:00.000Z", now), "1 October 2025");
    assert.equal(shortWhen("2026-11-11T08:05:00.000Z", now), "08:05");
    assert.equal(shortWhen("2026-11-10T08:05:00.000Z", now), "Yesterday");
  });

  it("opens Chat with G then H and lists its keys", () => {
    assert.equal(sequenceShortcut("g", "h")?.href, "/chat");
    assert.equal(sequenceShortcut("g", "c")?.href, "/contacts");
    const ids = SHORTCUTS.filter((shortcut) => shortcut.group === "Chat").map((shortcut) => shortcut.id);
    for (const id of ["chat-edit-last", "chat-reply", "chat-close-thread", "chat-prev", "chat-next", "chat-new-room", "chat-room-settings"]) assert.ok(ids.includes(id), id);
    assert.equal(sequenceShortcut("c", "h")?.id, "chat-new-message");
  });
});

describe("chat review fixes", () => {
  const mine = (key: string, at: string) => localMessage({ clientKey: key, conversationId: ROOM, parentId: null, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at });

  it("swaps a message sent while the room loads and asks for newer messages after", () => {
    let state = chatReducer(EMPTY_CHAT, { type: "loading", conversationId: ROOM });
    state = chatReducer(state, { type: "pending", message: mine("load-1", "2026-11-11T09:05:00.000Z") });
    const echo = message({ at: "2026-11-11T09:05:00.100Z", author: { id: ME, name: "Mark" }, clientKey: "load-1" });
    state = chatReducer(state, { type: "incoming", message: echo, root: null });
    assert.deepEqual(
      state.timelines[ROOM].messages.map((item) => item.id),
      [echo.id],
    );

    const other = message({ at: "2026-11-11T09:06:00.000Z" });
    let loading = chatReducer(chatReducer(EMPTY_CHAT, { type: "loading", conversationId: ROOM }), { type: "pending", message: mine("load-2", "2026-11-11T09:07:00.000Z") });
    loading = chatReducer(loading, { type: "incoming", message: other, root: null });
    const landed = message({ at: "2026-11-11T09:07:00.100Z", author: { id: ME, name: "Mark" }, clientKey: "load-2" });
    loading = chatReducer(loading, { type: "page", conversationId: ROOM, page: page([landed]), mode: "replace" });
    assert.deepEqual(
      loading.timelines[ROOM].messages.map((item) => item.id),
      [landed.id],
    );
    assert.equal(loading.timelines[ROOM].stale, true);
    loading = chatReducer(loading, { type: "page", conversationId: ROOM, page: page([other]), mode: "newer" });
    assert.equal(loading.timelines[ROOM].stale, true);
    assert.equal(loading.timelines[ROOM].messages.length, 2);
    loading = chatReducer(loading, { type: "page", conversationId: ROOM, page: page([]), mode: "newer" });
    assert.equal(loading.timelines[ROOM].stale, false);
  });

  it("keeps your copy until the latest page loads when later messages are still unloaded", () => {
    let state = loaded([message({ at: "2026-11-11T08:00:00.000Z" })], { hasNewer: true });
    const local = mine("gap-1", "2026-11-11T09:00:00.000Z");
    state = chatReducer(state, { type: "pending", message: local });
    const echo = message({ at: "2026-11-11T09:00:00.100Z", author: { id: ME, name: "Mark" }, clientKey: "gap-1" });
    state = chatReducer(state, { type: "incoming", message: echo, root: null });
    assert.ok(state.timelines[ROOM].messages.some((item) => item.id === local.id));
    assert.ok(!state.timelines[ROOM].messages.some((item) => item.id === echo.id));
    assert.equal(state.timelines[ROOM].stale, true);
  });

  it("keeps a reply sent from a Threads card so its failure can show", () => {
    const root = "55555555-5555-4555-8555-555555555555";
    const reply = localMessage({ clientKey: "card-1", conversationId: ROOM, parentId: root, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at: "2026-11-11T09:00:00.000Z" });
    let state = chatReducer(EMPTY_CHAT, { type: "pending", message: reply });
    assert.deepEqual(
      state.threads[root].timeline.messages.map((item) => item.id),
      [reply.id],
    );
    state = chatReducer(state, { type: "failed", clientKey: "card-1", error: "Couldn't send. Try again." });
    assert.equal(state.failed["card-1"], "Couldn't send. Try again.");
  });

  it("never marks a delivered message as failed", () => {
    let state = chatReducer(loaded([]), { type: "pending", message: mine("done-1", "2026-11-11T09:00:00.000Z") });
    state = chatReducer(state, { type: "incoming", message: message({ at: "2026-11-11T09:00:01.000Z", author: { id: ME, name: "Mark" }, clientKey: "done-1" }), root: null });
    state = chatReducer(state, { type: "failed", clientKey: "done-1", error: "Couldn't send. Try again." });
    assert.equal(state.failed["done-1"], undefined);
  });

  it("clears the New divider once the room is read or newer pages load", () => {
    const unread = message({ at: "2026-11-11T09:30:00.000Z" });
    let state = loaded([unread], { firstUnreadId: unread.id });
    assert.equal(state.timelines[ROOM].firstUnreadId, unread.id);
    state = chatReducer(state, { type: "read", conversationId: ROOM, lastReadAt: "2026-11-11T09:31:00.000Z" });
    assert.equal(state.timelines[ROOM].firstUnreadId, null);
    let paged = loaded([unread], { firstUnreadId: unread.id });
    paged = chatReducer(paged, { type: "page", conversationId: ROOM, page: page([message({ at: "2026-11-11T09:40:00.000Z" })], { firstUnreadId: unread.id }), mode: "newer" });
    assert.equal(paged.timelines[ROOM].firstUnreadId, null);
  });

  it("ignores a stale reply count that arrives after a newer one", () => {
    const root = message({ at: "2026-11-11T08:00:00.000Z" });
    let state = loaded([root]);
    const late = { id: root.id, replyCount: 2, lastReplyAt: "2026-11-11T08:20:00.000Z", replyAuthors: [] };
    state = chatReducer(state, { type: "incoming", message: message({ at: "2026-11-11T08:20:00.000Z", parentId: root.id }), root: late });
    state = chatReducer(state, { type: "incoming", message: message({ at: "2026-11-11T08:10:00.000Z", parentId: root.id }), root: { ...late, replyCount: 1, lastReplyAt: "2026-11-11T08:10:00.000Z" } });
    assert.equal(state.timelines[ROOM].messages[0].replyCount, 2);
  });

  it("keeps Next's history markers out of Chat's history state and survives bad paths", () => {
    assert.deepEqual(chatHistoryState(true), { chatPushed: true });
    assert.equal(parseChatLocation("/chat/%E0%A4%A"), null);
    for (const file of readdirSync("components/chat")) {
      assert.doesNotMatch(readFileSync(`components/chat/${file}`, "utf8"), /\.\.\.\s*(window\.)?history\.state|\.\.\.current,\s*chatPushed/, file);
    }
  });

  it("reloads thread cards without losing the loaded pages, and drops cards of a conversation you left", () => {
    const card = (id: string, unread: number, conversationId = ROOM) => ({ conversation: { id: conversationId, kind: "room" as const, name: "sales", people: [] }, root: message({ id, at: "2026-11-11T08:00:00.000Z" }), latest: [], earlier: 0, unread, mentions: 0, lastReadAt: "" });
    const other = "55555555-5555-4555-8555-555555555555";
    const a = card("aaaaaaaa-aaaa-4aaa-8aaa-00000000000a", 0);
    const b = card("aaaaaaaa-aaaa-4aaa-8aaa-00000000000b", 0);
    const c = card("aaaaaaaa-aaaa-4aaa-8aaa-00000000000c", 0, other);
    assert.deepEqual(
      reloadCards([a, b, c], [{ ...c, unread: 1 }, a], 3).map((item) => [item.root.id, item.unread]),
      [
        [c.root.id, 1],
        [a.root.id, 0],
      ],
    );
    assert.deepEqual(reloadCards([a, b], [], 20), []);
    assert.deepEqual(
      reloadCards([a, b, c], [{ ...c, unread: 1 }], 1).map((item) => [item.root.id, item.unread]),
      [
        [c.root.id, 1],
        [a.root.id, 0],
        [b.root.id, 0],
      ],
    );
    assert.equal(reloadLimit(0), 20);
    assert.equal(reloadLimit(35), 35);
    assert.equal(reloadLimit(120), 50);
    assert.deepEqual(
      appendCards([a], [a, b]).map((item) => item.root.id),
      [a.root.id, b.root.id],
    );
    assert.deepEqual(
      dropCards([a, b, c], ROOM).map((item) => item.root.id),
      [c.root.id],
    );
    const unchanged = [a, b];
    assert.equal(dropCards(unchanged, other), unchanged);
    const older = Array.from({ length: 60 }, (_, index) => card(`aaaaaaaa-aaaa-4aaa-8aaa-0000000001${String(index).padStart(2, "0")}`, 0));
    const emptied = dropThread(older, older[55].root.id);
    assert.equal(emptied.length, 59);
    assert.ok(!emptied.some((item) => item.root.id === older[55].root.id));
    assert.deepEqual(
      reloadCards(emptied, older.slice(0, 50), 50).map((item) => item.root.id),
      emptied.map((item) => item.root.id),
    );
    assert.equal(dropThread(older, "missing"), older);
    assert.equal(reloadNext(20, 20, 20, "old", "fresh"), "fresh");
    assert.equal(reloadNext(20, 40, 20, "newer", "fresh"), "newer");
    assert.equal(reloadNext(60, 60, 50, "kept", "fresh"), "kept");
    assert.equal(reloadNext(0, 0, 20, null, null), null);
  });

  it("ignores an edit that arrives after the message was deleted", () => {
    const root = message({ at: "2026-11-11T08:00:00.000Z", replyCount: 1, body: "Secret" });
    const lone = message({ at: "2026-11-11T08:05:00.000Z", body: "Gone" });
    const reply = message({ at: "2026-11-11T08:10:00.000Z", parentId: root.id, body: "Reply" });
    let state = chatReducer(loaded([root, lone]), {
      type: "thread",
      thread: { conversation: null as never, root, replies: [reply], hasOlder: false, hasNewer: false, following: true, lastReadAt: null },
      mode: "replace",
    });
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: root.id, parentId: null, root: null });
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: lone.id, parentId: null, root: null });
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: reply.id, parentId: root.id, root: { id: root.id, replyCount: 0, lastReplyAt: null, replyAuthors: [] } });
    for (const edited of [root, lone, reply]) state = chatReducer(state, { type: "edited", message: { ...edited, body: "Edited after delete", editedAt: "2026-11-11T08:20:00.000Z" } });
    assert.equal(state.timelines[ROOM].messages.length, 1);
    assert.equal(state.timelines[ROOM].messages[0].body, "");
    assert.ok(state.timelines[ROOM].messages[0].deletedAt);
    assert.equal(state.threads[root.id].root?.body, "");
    assert.ok(state.threads[root.id].root?.deletedAt);
    assert.deepEqual(state.threads[root.id].timeline.messages, []);
    const live = message({ at: "2026-11-11T09:00:00.000Z", body: "Before" });
    const edited = chatReducer(loaded([live]), { type: "edited", message: { ...live, body: "After", editedAt: "2026-11-11T09:01:00.000Z" } });
    assert.equal(edited.timelines[ROOM].messages[0].body, "After");
  });

  it("catches up from before your own send when it lands without a live connection", () => {
    const m1 = message({ at: "2026-11-11T09:01:00.000Z" });
    const m2 = message({ at: "2026-11-11T09:02:00.000Z" });
    let state = loaded([m1, m2]);
    state = chatReducer(state, { type: "pending", message: mine("sync-1", "2026-11-11T09:05:00.000Z") });
    const echo = message({ at: "2026-11-11T09:05:00.000Z", author: { id: ME, name: "Mark" }, clientKey: "sync-1" });
    state = chatReducer(state, { type: "incoming", message: echo, root: null, unsynced: true });
    assert.equal(state.timelines[ROOM].stale, true);
    assert.equal(newerCursor(state.timelines[ROOM]), m2.id);
    const missed = message({ at: "2026-11-11T09:03:00.000Z" });
    state = chatReducer(state, { type: "page", conversationId: ROOM, page: page([missed, echo]), mode: "newer" });
    assert.deepEqual(
      state.timelines[ROOM].messages.map((item) => item.id),
      [m1.id, m2.id, missed.id, echo.id],
    );
    assert.equal(newerCursor(state.timelines[ROOM]), echo.id);
  });

  it("refetches a live message that arrives while later pages are loading, and never resurrects a deleted one", () => {
    const m1 = message({ at: "2026-11-11T09:01:00.000Z" });
    let state = loaded([m1], { hasNewer: true });
    const live = message({ at: "2026-11-11T09:30:00.000Z" });
    state = chatReducer(state, { type: "incoming", message: live, root: null });
    assert.equal(state.timelines[ROOM].stale, true);
    const ghost = message({ at: "2026-11-11T09:10:00.000Z" });
    state = chatReducer(state, { type: "deleted", conversationId: ROOM, messageId: ghost.id, parentId: null, root: null });
    state = chatReducer(state, { type: "page", conversationId: ROOM, page: page([ghost], { hasNewer: false }), mode: "newer" });
    assert.ok(!state.timelines[ROOM].messages.some((item) => item.id === ghost.id));
    state = chatReducer(state, { type: "incoming", message: ghost, root: null });
    assert.ok(!state.timelines[ROOM].messages.some((item) => item.id === ghost.id));
  });

  it("drops a failed Threads card reply once its text is back in the composer", () => {
    const root = "66666666-6666-4666-8666-666666666666";
    const reply = localMessage({ clientKey: "card-2", conversationId: ROOM, parentId: root, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at: "2026-11-11T09:00:00.000Z" });
    let state = chatReducer(EMPTY_CHAT, { type: "pending", message: reply });
    state = chatReducer(state, { type: "failed", clientKey: "card-2", error: "Couldn't send. Try again." });
    state = chatReducer(state, { type: "discard", message: reply });
    assert.equal(state.threads[root].timeline.messages.length, 0);
    assert.equal(state.failed["card-2"], undefined);
  });

  it("leaves the page you are reading alone when someone posts, and catches up once you reach the end", () => {
    const old = message({ at: "2026-11-11T08:00:00.000Z" });
    let state = loaded([old], { hasNewer: true });
    const before = state.timelines[ROOM].messages;
    state = chatReducer(state, { type: "incoming", message: message({ at: "2026-11-11T10:00:00.000Z" }), root: null });
    assert.equal(state.timelines[ROOM].messages, before);
    assert.equal(state.timelines[ROOM].stale, true);
    assert.equal(needsCatchUp(state.timelines[ROOM]), false);
    state = chatReducer(state, { type: "page", conversationId: ROOM, page: page([message({ at: "2026-11-11T09:00:00.000Z" })], { hasNewer: false }), mode: "newer" });
    assert.equal(needsCatchUp(state.timelines[ROOM]), true);
  });

  it("folds your thread reply into the latest thread page when the thread was behind", () => {
    const root = message({ at: "2026-11-11T08:00:00.000Z" });
    const old = message({ at: "2026-11-11T08:05:00.000Z", parentId: root.id });
    let state = chatReducer(EMPTY_CHAT, { type: "thread", thread: { conversation: null as never, root, replies: [old], hasOlder: false, hasNewer: true, following: true, lastReadAt: null }, mode: "replace" });
    const local = localMessage({ clientKey: "thread-gap", conversationId: ROOM, parentId: root.id, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at: "2026-11-11T09:00:00.000Z" });
    state = chatReducer(state, { type: "pending", message: local });
    const echo = message({ at: "2026-11-11T09:00:00.000Z", parentId: root.id, author: { id: ME, name: "Mark" }, clientKey: "thread-gap" });
    const newest = message({ at: "2026-11-11T08:50:00.000Z", parentId: root.id });
    state = chatReducer(state, { type: "thread-loading", rootId: root.id });
    state = chatReducer(state, { type: "thread", thread: { conversation: null as never, root, replies: [newest, echo], hasOlder: true, hasNewer: false, following: true, lastReadAt: null }, mode: "replace" });
    assert.deepEqual(
      state.threads[root.id].timeline.messages.map((item) => item.id),
      [newest.id, echo.id],
    );
    assert.equal(state.threads[root.id].timeline.hasNewer, false);
  });

  it("loads the latest page before taking your own message only when later messages are unloaded", () => {
    assert.equal(loadsLatestFirst(undefined), false);
    assert.equal(loadsLatestFirst(loaded([message({ at: "2026-11-11T08:00:00.000Z" })]).timelines[ROOM]), false);
    assert.equal(loadsLatestFirst(loaded([message({ at: "2026-11-11T08:00:00.000Z" })], { hasNewer: true }).timelines[ROOM]), true);
    assert.equal(loadsLatestFirst(chatReducer(EMPTY_CHAT, { type: "loading", conversationId: ROOM }).timelines[ROOM]), false);
  });
});


describe("pasting files", () => {
  it("attaches files unless the clipboard holds rich text from an app like Office", () => {
    assert.equal(pasteAttaches(["Files", "text/plain"], 1), true);
    assert.equal(pasteAttaches(["Files"], 2), true);
    assert.equal(pasteAttaches(["text/plain", "text/html", "Files"], 1), false);
    assert.equal(pasteAttaches(["text/plain", "text/rtf", "Files"], 1), false);
    assert.equal(pasteAttaches(["text/plain"], 0), false);
  });
});

describe("chat notify and unread state", () => {
  it("moves the divider back on mark unread and forward again on read", () => {
    const first = message({ at: "2026-11-11T08:00:00.000Z" });
    const second = message({ at: "2026-11-11T08:01:00.000Z" });
    let state = loaded([first, second], { lastReadAt: "2026-11-11T08:02:00.000Z", firstUnreadId: null });
    state = chatReducer(state, { type: "unread", conversationId: ROOM, messageId: second.id, lastReadAt: "2026-11-11T08:00:59.999Z" });
    assert.equal(state.timelines[ROOM].firstUnreadId, second.id);
    assert.equal(state.timelines[ROOM].lastReadAt, "2026-11-11T08:00:59.999Z");
    state = chatReducer(state, { type: "read", conversationId: ROOM, lastReadAt: "2026-11-11T08:02:00.000Z" });
    assert.equal(state.timelines[ROOM].firstUnreadId, null);
    assert.equal(state.timelines[ROOM].lastReadAt, "2026-11-11T08:02:00.000Z");
  });

  it("updates one conversation's settings and clears every unread count", () => {
    const sidebar: ChatSidebar = {
      conversations: [
        { id: ROOM, kind: "room", name: "sales", workspaceId: null, workspaceName: null, dmUser: null, people: [], topic: null, archivedAt: null, createdAt: "", lastMessageAt: null, lastReadAt: "", unread: 3, mentions: 1, notify: "default", muteMentions: false, starred: false },
        { id: SAM, kind: "dm", name: "Sam", workspaceId: null, workspaceName: null, dmUser: { id: SAM, name: "Sam" }, people: [], topic: null, archivedAt: null, createdAt: "", lastMessageAt: null, lastReadAt: "", unread: 2, mentions: 0, notify: "default", muteMentions: false, starred: false },
      ],
      archived: [],
      threads: { unread: 1, mentions: 1 },
      unreadConversations: 2,
      scheduled: 0,
      mentioned: true,
    };
    const muted = sidebarNotify(sidebar, ROOM, { notify: "mute", starred: true });
    assert.deepEqual([muted.conversations[0].notify, muted.conversations[0].starred, muted.conversations[1].notify], ["mute", true, "default"]);
    const read = sidebarAllRead(sidebar);
    assert.deepEqual(read.conversations.map((conversation) => [conversation.unread, conversation.mentions]), [[0, 0], [0, 0]]);
    assert.deepEqual([read.unreadConversations, read.mentioned, read.threads], [0, false, { unread: 0, mentions: 0 }]);
  });

  it("routes All unreads", () => {
    assert.deepEqual(chatSegments(["unreads"]), { kind: "unreads" });
    assert.equal(chatLocationHref({ view: { kind: "unreads" } }), "/chat/unreads");
    assert.deepEqual(parseChatLocation("/chat/unreads", `?thread=${ROOM}`), { view: { kind: "unreads" }, thread: ROOM, message: null });
  });

  it("closes a thread before Esc marks the room read, and Shift Esc marks everything read", () => {
    const esc = matchingShortcuts({ key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, true).map((shortcut) => shortcut.id);
    assert.ok(esc.indexOf("chat-close-thread") >= 0 && esc.indexOf("chat-close-thread") < esc.indexOf("chat-mark-read"));
    const shifted = matchingShortcuts({ key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }, true).map((shortcut) => shortcut.id);
    assert.deepEqual(shifted, ["chat-mark-all-read"]);
  });
});

describe("saved messages", () => {
  it("only a sent, undeleted, non-event message can be saved or marked saved", () => {
    assert.equal(canSaveMessage(message({ at: "2026-11-11T09:00:00.000Z" })), true);
    assert.equal(canSaveMessage(message({ at: "2026-11-11T09:00:00.000Z", deletedAt: "2026-11-11T09:05:00.000Z" })), false);
    assert.equal(canSaveMessage(message({ at: "2026-11-11T09:00:00.000Z", kind: "event" })), false);
    const local = localMessage({ clientKey: "key-3", conversationId: ROOM, parentId: null, author: { id: ME, name: "Mark" }, body: "Hi", mentions: [], at: "2026-11-11T09:06:00.000Z" });
    assert.equal(canSaveMessage(local), false);
  });
});
