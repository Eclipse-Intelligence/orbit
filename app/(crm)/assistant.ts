"use server";

import { listActiveChats, markChatSeen } from "@/lib/assistant/active";
import type { ModelSource } from "@/lib/assistant/models";
import type { AgentAnswer } from "@/lib/assistant/agent";
import type { AttachedItem } from "@/lib/assistant/attached";
import { answerCard, attachedToPage, chatDefaults, deleteConversation, getConversation, listConversations, openBrief, stopConversation, stopReply, type AssistantAction } from "@/lib/assistant/chat";
import { discardChatFiles, prepareChatFile, type PreparedChatFile } from "@/lib/assistant/files";
import { getUserActor } from "@/lib/auth/user";
import { CrmError } from "@/lib/crm/errors";

export async function listConversationsAction() {
  const user = await getUserActor();
  if (!user) return [];
  return listConversations(user);
}

export async function activeChatsAction() {
  const user = await getUserActor();
  if (!user) return [];
  return listActiveChats(user);
}

export async function markChatSeenAction(id: string) {
  const user = await getUserActor();
  if (!user) return;
  await markChatSeen(user, id);
}

export async function getConversationAction(id: string) {
  const user = await getUserActor();
  if (!user) return null;
  try {
    return await getConversation(user, id);
  } catch (error) {
    if (error instanceof CrmError) return null;
    throw error;
  }
}

export async function attachedAction(page: unknown): Promise<AttachedItem[]> {
  const user = await getUserActor();
  if (!user) return [];
  try {
    return await attachedToPage(user, page);
  } catch (error) {
    console.error("Couldn't read what the page attaches", error instanceof Error ? error.message : error);
    return [];
  }
}

export async function openBriefAction(id: string, settings: { model?: string; reasoning?: string; webSearch: boolean }) {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    return { opened: await openBrief(user, id, settings) };
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't open your brief. Try again." };
  }
}

export async function deleteConversationAction(id: string) {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    await deleteConversation(user, id);
    return {};
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't delete that chat. Try again." };
  }
}

export async function stopReplyAction(id: string): Promise<{ error?: string; everything?: boolean }> {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    return await stopReply(user, id);
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't stop that reply. Try again." };
  }
}

export async function stopConversationAction(id: string) {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    await stopConversation(user, id);
    return {};
  } catch (error) {
    return { error: error instanceof CrmError ? error.message : "Couldn't stop that answer. Try again." };
  }
}

export async function answerCardAction(conversationId: string, id: string, answer: AgentAnswer): Promise<{ actions?: AssistantAction[]; error?: string }> {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    return await answerCard(user, {
      conversationId,
      id,
      approve: answer.approve === true,
      always: answer.always === true,
      answers: answer.answers && typeof answer.answers === "object" ? answer.answers : undefined,
      variant: answer.variant === "send" ? "send" : undefined,
    });
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message };
    console.error("Could not answer a card", error);
    return { error: "Couldn't send that. Try again." };
  }
}

export async function prepareChatFileAction(file: { name: string; size: number; contentType: string }): Promise<{ attachment?: PreparedChatFile; error?: string }> {
  const user = await getUserActor();
  if (!user) return { error: "Sign in again." };
  try {
    return { attachment: await prepareChatFile(user, file) };
  } catch (error) {
    if (error instanceof CrmError) return { error: error.message };
    console.error("Could not prepare a chat file", error);
    return { error: "Couldn't attach the file. Try again." };
  }
}

export async function discardChatFilesAction(ids: string[]) {
  const user = await getUserActor();
  if (!user) return;
  await discardChatFiles(user, ids).catch(() => undefined);
}

export async function chatDefaultsAction(): Promise<{ connected: ModelSource[] | null; paired: boolean | null; last: { model: string; reasoning: string } | null } | null> {
  const user = await getUserActor();
  if (!user) return null;
  try {
    const { connected, paired, last } = await chatDefaults(user);
    return { connected, paired, last };
  } catch (error) {
    console.error("Could not read the last chat settings", error);
    return null;
  }
}
