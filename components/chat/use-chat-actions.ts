"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, type Dispatch } from "react";
import { deleteMessageAction, discardChatUploadsAction, editMessageAction, markAllReadAction, markUnreadAction, postMessageAction, reactAction, setNotifyAction } from "@/app/(crm)/chat/actions";
import { chatJoined, echoChatEvent, refreshChatSidebar } from "@/components/chat/chat-live";
import { chatApi, draftKey, readDraft, writeDraft } from "@/lib/chat/client";
import { isAgentMentionId } from "@/lib/assistant/agent-mention";
import { encodeChatMentions } from "@/lib/chat/compose";
import { formatMentions, type ChatFormat } from "@/lib/chat/markdown";
import { isLocal, newerCursor, oldestServerId, readNeeded, sidebarAllRead, sidebarNotify, sidebarRead, type ChatAction, type ChatState } from "@/lib/chat/timeline";
import type { ChatMessage, ChatNeedsShare, ChatNotifyInput } from "@/lib/chat/types";
import type { Mention } from "@/lib/mentions";
import { useCompaniesStore } from "@/stores/companies-store";

export const SEND_FAILED = "Couldn't send. Try again.";
const REACT_FAILED = "Couldn't react. Try again.";

export type ChatTimelineActions = {
  loadRoom: (conversationId: string) => void;
  loadMessages: (conversationId: string, mode: "latest" | "older" | "newer", around?: string | null) => void;
  loadThread: (rootId: string, mode: "latest" | "older" | "newer", around?: string | null) => void;
  deliver: (message: ChatMessage) => Promise<string | null>;
  retry: (message: ChatMessage) => void;
  edit: (message: ChatMessage, text: string, mentions: Mention[], removeAttachmentIds?: string[]) => Promise<boolean>;
  remove: (message: ChatMessage) => Promise<boolean>;
  react: (message: ChatMessage, emoji: string) => void;
  markRead: (conversationId: string, upTo: string | null) => void;
  markThreadRead: (rootId: string, upTo: string | null) => void;
  markUnread: (conversationId: string, messageId: string | null) => Promise<string | null>;
  markAllRead: () => void;
  setNotify: (conversationId: string, change: ChatNotifyInput) => void;
};

export function memberIds(body: string, format: ChatFormat = "markdown") {
  return [...new Set(formatMentions(body, format).filter((mention) => mention.kind === "member" && !isAgentMentionId(mention.id)).map((mention) => mention.id.toLowerCase()))];
}

export function messageBody(text: string, mentions: Mention[]) {
  return encodeChatMentions(text, mentions).trim();
}

export function useChatActions(
  dispatch: Dispatch<ChatAction>,
  state: ChatState,
  userId: string,
  onError: (message: string, options?: { sticky?: boolean }) => void,
  onNeedsShare?: (clientKey: string, needs: ChatNeedsShare) => void,
  onDelivered?: (message: ChatMessage) => void,
): ChatTimelineActions {
  const latest = useRef(state);
  const errorRef = useRef(onError);
  const needsRef = useRef(onNeedsShare);
  const deliveredRef = useRef(onDelivered);
  useLayoutEffect(() => {
    latest.current = state;
    errorRef.current = onError;
    needsRef.current = onNeedsShare;
    deliveredRef.current = onDelivered;
  });
  const inflight = useRef(new Set<string>());
  const reads = useRef(new Map<string, string | null>());

  const repeat = useRef(new Set<string>());
  const once = useCallback((key: string, work: () => Promise<void>) => {
    if (inflight.current.has(key)) {
      if (key.includes(":newer")) repeat.current.add(key);
      return;
    }
    inflight.current.add(key);
    const run = (): Promise<void> =>
      work().finally(() => {
        if (!repeat.current.delete(key)) return;
        return run();
      });
    void run().finally(() => inflight.current.delete(key));
  }, []);

  const loadRoom = useCallback(
    (conversationId: string) =>
      once(`room:${conversationId}`, async () => {
        try {
          dispatch({ type: "room", room: await chatApi.room(conversationId) });
        } catch (error) {
          dispatch({ type: "room-error", conversationId, error: (error as Error).message });
        }
      }),
    [dispatch, once],
  );

  const loadMessages = useCallback(
    (conversationId: string, mode: "latest" | "older" | "newer", around?: string | null) =>
      once(`messages:${conversationId}:${mode}:${mode === "latest" ? (around ?? "") : ""}`, async () => {
        const timeline = latest.current.timelines[conversationId];
        const before = mode === "older" ? oldestServerId(timeline?.messages ?? []) : null;
        const after = mode === "newer" ? newerCursor(timeline) : null;
        if (mode === "older" && !before) return;
        if (mode === "newer" && !after && timeline?.status !== "ready") return;
        const effective = mode === "newer" && !after ? "latest" : mode;
        if (effective === "latest") dispatch({ type: "loading", conversationId });
        try {
          const page = await chatApi.messages(conversationId, { before, after, around: effective === "latest" ? around : null });
          dispatch({ type: "page", conversationId, page, mode: effective === "latest" ? "replace" : effective });
        } catch (error) {
          dispatch({ type: "page-error", conversationId, error: (error as Error).message });
        }
      }),
    [dispatch, once],
  );

  const loadThread = useCallback(
    (rootId: string, mode: "latest" | "older" | "newer", around?: string | null) =>
      once(`thread:${rootId}:${mode}:${mode === "latest" ? (around ?? "") : ""}`, async () => {
        const thread = latest.current.threads[rootId];
        const messages = thread?.timeline.messages ?? [];
        const before = mode === "older" ? oldestServerId(messages) : null;
        const after = mode === "newer" ? newerCursor(thread?.timeline) : null;
        if (mode === "older" && !before) return;
        const effective = mode === "newer" && (!after || !thread?.root) ? "latest" : mode;
        if (mode === "newer" && effective === "latest" && [...inflight.current].some((key) => key.startsWith(`thread:${rootId}:latest:`))) return;
        if (effective === "latest") dispatch({ type: "thread-loading", rootId });
        try {
          const loaded = await chatApi.thread(rootId, effective === "latest" ? { around } : { before, after });
          dispatch({ type: "thread", thread: loaded, mode: effective === "latest" ? "replace" : effective });
        } catch (error) {
          dispatch({ type: "thread-error", rootId, error: (error as Error).message });
        }
      }),
    [dispatch, once],
  );

  const deliver = useCallback(
    async (message: ChatMessage) => {
      const clientKey = message.clientKey ?? "";
      const result = await postMessageAction({
        conversationId: message.conversationId,
        parentId: message.parentId,
        body: message.body,
        format: message.format,
        clientKey,
        attachmentIds: message.attachments.map((file) => file.id),
      }).catch(() => ({
        error: SEND_FAILED,
      }));
      if ("ok" in result && result.ok) {
        dispatch({ type: "incoming", message: result.message, root: result.root, unsynced: !chatJoined() });
        const key = draftKey(userId, message.conversationId, message.parentId);
        const draft = readDraft(key);
        if (draft.text && messageBody(draft.text, draft.mentions) === message.body) writeDraft(key, { text: "", mentions: [] });
        if (result.agentNotice) errorRef.current(result.agentNotice, { sticky: true });
        deliveredRef.current?.(message);
        return null;
      }
      const error = "error" in result ? result.error : SEND_FAILED;
      if ("needsShare" in result && result.needsShare) needsRef.current?.(clientKey, result.needsShare);
      dispatch({ type: "failed", clientKey, error });
      return error;
    },
    [dispatch, userId],
  );

  const retry = useCallback(
    (message: ChatMessage) => {
      if (!message.clientKey) return;
      dispatch({ type: "retrying", clientKey: message.clientKey });
      void deliver(message);
    },
    [deliver, dispatch],
  );

  const edit = useCallback(
    async (message: ChatMessage, text: string, mentions: Mention[], removeAttachmentIds: string[] = []) => {
      const body = messageBody(text, mentions);
      const removing = new Set(removeAttachmentIds);
      const attachments = message.attachments.filter((file) => !removing.has(file.id));
      if (!body && attachments.length === 0 && !message.quotedId) return false;
      if (body === message.body && attachments.length === message.attachments.length) return true;
      dispatch({ type: "edited", message: { ...message, body, format: "markdown", mentions: memberIds(body), attachments, editedAt: new Date().toISOString() } });
      const result = await editMessageAction(message.id, body, "markdown", [...removing]).catch(() => ({ error: "Couldn't save the message. Try again." }));
      if ("ok" in result && result.ok) {
        dispatch({ type: "edited", message: result.message });
        return true;
      }
      dispatch({ type: "edited", message });
      errorRef.current("error" in result ? result.error : "Couldn't save the message. Try again.");
      return false;
    },
    [dispatch],
  );

  const remove = useCallback(
    async (message: ChatMessage) => {
      if (isLocal(message)) {
        dispatch({ type: "discard", message });
        if (message.attachments.length > 0) void discardChatUploadsAction(message.attachments.map((file) => file.id)).catch(() => undefined);
        return true;
      }
      const thread = message.parentId ? latest.current.threads[message.parentId]?.root : null;
      const root = thread ? { id: thread.id, replyCount: Math.max(0, thread.replyCount - 1), lastReplyAt: thread.lastReplyAt, replyAuthors: thread.replyAuthors } : null;
      dispatch({ type: "deleted", conversationId: message.conversationId, messageId: message.id, parentId: message.parentId, root });
      const result = await deleteMessageAction(message.id).catch(() => ({ error: "Couldn't delete the message. Try again." }));
      if ("ok" in result && result.ok) return true;
      errorRef.current("error" in result ? result.error : "Couldn't delete the message. Try again.");
      if (message.parentId) loadThread(message.parentId, "latest");
      loadMessages(message.conversationId, "latest");
      return false;
    },
    [dispatch, loadMessages, loadThread],
  );

  const react = useCallback(
    (message: ChatMessage, emoji: string) => {
      if (isLocal(message) || message.deletedAt) return;
      const place = { conversationId: message.conversationId, messageId: message.id, parentId: message.parentId };
      const viewer = { id: userId, name: "" };
      const mine = !message.reactions.some((reaction) => reaction.emoji === emoji && reaction.mine);
      dispatch({ type: "my-reaction", ...place, emoji, viewer, mine });
      void reactAction(message.id, emoji, mine)
        .catch(() => ({ error: REACT_FAILED }))
        .then((result) => {
          if ("ok" in result && result.ok) {
            echoChatEvent({ type: "reaction", conversationId: result.conversationId, messageId: result.messageId, parentId: result.parentId, reactions: result.reactions, at: result.at });
            return;
          }
          dispatch({ type: "my-reaction", ...place, emoji, viewer, mine: !mine });
          errorRef.current("error" in result ? result.error : REACT_FAILED);
        });
    },
    [dispatch, userId],
  );

  const markRead = useCallback(
    (conversationId: string, upTo: string | null) => {
      const key = conversationId;
      if (!readNeeded(reads.current, key, upTo)) return;
      reads.current.set(key, upTo);
      useCompaniesStore.getState().setChat((current) => (current ? sidebarRead(current, conversationId) : current));
      void chatApi
        .markRead(conversationId, upTo)
        .then((result) => dispatch({ type: "read", conversationId, lastReadAt: result.lastReadAt }))
        .catch(() => {
          reads.current.delete(key);
          refreshChatSidebar();
        });
    },
    [dispatch],
  );

  const markThreadRead = useCallback(
    (rootId: string, upTo: string | null) => {
      const key = `thread:${rootId}`;
      if (reads.current.has(key) && reads.current.get(key) === upTo) return;
      reads.current.set(key, upTo);
      void chatApi
        .markThreadRead(rootId, upTo)
        .then((result) => {
          if (result.lastReadAt) dispatch({ type: "thread-read", rootId, lastReadAt: result.lastReadAt });
          refreshChatSidebar();
        })
        .catch(() => reads.current.delete(key));
    },
    [dispatch],
  );

  const markUnread = useCallback(
    async (conversationId: string, messageId: string | null) => {
      reads.current.delete(conversationId);
      const result = await markUnreadAction(conversationId, messageId).catch(() => ({ error: "Couldn't mark it unread. Try again." }));
      if ("ok" in result && result.ok) {
        dispatch({ type: "unread", conversationId, messageId: result.messageId, lastReadAt: result.lastReadAt });
        refreshChatSidebar();
        return result.messageId;
      }
      errorRef.current("error" in result ? result.error : "Couldn't mark it unread. Try again.");
      return null;
    },
    [dispatch],
  );

  const markAllRead = useCallback(() => {
    reads.current.clear();
    useCompaniesStore.getState().setChat((current) => (current ? sidebarAllRead(current) : current));
    void markAllReadAction()
      .catch(() => ({ error: "Couldn't mark everything read. Try again." }))
      .then((result) => {
        if ("error" in result) errorRef.current(result.error);
        refreshChatSidebar();
      });
  }, []);

  const setNotify = useCallback((conversationId: string, change: ChatNotifyInput) => {
    useCompaniesStore.getState().setChat((current) => (current ? sidebarNotify(current, conversationId, change) : current));
    void setNotifyAction(conversationId, change)
      .catch(() => ({ error: "Couldn't save. Try again." }))
      .then((result) => {
        if ("error" in result) {
          errorRef.current(result.error);
          refreshChatSidebar();
        }
      });
  }, []);

  return useMemo(
    () => ({ loadRoom, loadMessages, loadThread, deliver, retry, edit, remove, react, markRead, markThreadRead, markUnread, markAllRead, setNotify }),
    [loadRoom, loadMessages, loadThread, deliver, retry, edit, remove, react, markRead, markThreadRead, markUnread, markAllRead, setNotify],
  );
}
