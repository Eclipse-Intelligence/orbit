import { alertMembers } from "@/lib/alerts";
import { ORBIT_AGENT_NAME, type Writer } from "@/lib/authorship";
import { addressesAgent, isAgentMentionId, worksFor } from "@/lib/assistant/agent-mention";
import type { ChatFile } from "@/lib/assistant/files";
import { AGENT_BUSY, talkToTaskAgent } from "@/lib/assistant/task-run";
import { runOwnerId } from "@/lib/assistant/task-run-labels";
import { COMMENT_NOTE, noteToRun } from "@/lib/assistant/task-run-notes";
import { taskPanelHref } from "@/lib/chat/discussions";
import type { ChatFormat } from "@/lib/chat/markdown";
import type { ChatMessage } from "@/lib/chat/types";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { readTaskInDb } from "@/lib/crm/tasks";
import type { Actor, UserActor } from "@/lib/crm/types";
import { actorForTask } from "@/lib/crm/workspaces";
import { docMentionIds, plainMentions, replaceDocMentions } from "@/lib/mentions";
import { AGENT_DOC_UNAVAILABLE, describeDocMentions } from "@/lib/crm/chat-docs";
import { actorFor } from "@/lib/companion/pairing";

export type DiscussionPost = {
  taskId: string;
  message: ChatMessage;
  body: string;
  format: ChatFormat;
  writer: Writer | null;
  quoted: boolean;
  workflow: boolean;
};

const MEMBER_TOKEN = /@\[([^\]\n]{1,200})\]\(member:([0-9a-f-]{36})\)/gi;

export function saidToAgent(body: string) {
  return body.replace(MEMBER_TOKEN, (whole, _name: string, id: string) => (isAgentMentionId(id) ? `@${ORBIT_AGENT_NAME}` : whole)).trim();
}

function byPerson(actor: Actor, post: DiscussionPost): actor is UserActor {
  return actor.type === "user" && !actor.token && post.writer === null && !post.workflow;
}

function ownPost(actor: Actor, post: DiscussionPost, owner: string | null) {
  return actor.type === "user" && post.writer?.kind === "assistant" && actor.userId === owner;
}

function failed(error: unknown) {
  if (error instanceof CrmError) return error.message;
  console.error("Couldn't pass the comment to Orbit Agent", error instanceof Error ? error.message : error);
  return AGENT_BUSY;
}

async function askOwner(actor: UserActor, taskId: string, title: string, owner: string, messageId: string, workspaceId: string) {
  const name = actor.fullName?.trim() || actor.email || "A teammate";
  await alertMembers(actor, [owner], {
    source: "task",
    key: `task:agent-asked:${messageId}`,
    title: `${name} asked ${ORBIT_AGENT_NAME} on your task`.slice(0, 120),
    body: title,
    href: taskPanelHref(taskId),
    tag: `task:${taskId}`,
    workspaceId,
  }).catch((error) => console.error("Couldn't tell the owner about the mention", error instanceof Error ? error.message : error));
}

async function ownerHears(owner: string | null, workspaceId: string, text: string) {
  if (docMentionIds(text).length === 0) return text;
  const reader = owner ? await actorFor(owner, workspaceId).catch(() => null) : null;
  if (!reader) return replaceDocMentions(text, () => AGENT_DOC_UNAVAILABLE);
  return describeDocMentions(reader, workspaceId, text);
}

function postedFiles(post: DiscussionPost): ChatFile[] {
  return post.message.attachments.map((file) => ({ id: file.id, name: file.name, contentType: file.contentType, size: file.size, discussionId: post.message.conversationId }));
}

function fileList(post: DiscussionPost) {
  return post.message.attachments.map((file) => `\nFile: ${file.name.replace(/[[\]\r\n]+/g, " ")} (${file.contentType}, chat file id ${file.id}, read it with read_chat_file)`).join("");
}

async function noteComment(post: DiscussionPost, owner: string | null, workspaceId: string) {
  const author = post.writer ? `${post.writer.name} (asked by ${post.message.author.name})` : post.message.author.name;
  const where = post.message.parentId ? ` in the thread ${post.message.parentId}` : "";
  const said = plainMentions(await ownerHears(owner, workspaceId, saidToAgent(post.body)).catch(() => replaceDocMentions(saidToAgent(post.body), () => AGENT_DOC_UNAVAILABLE)));
  const text = `${said}${fileList(post)}`.trim();
  if (!text) return;
  await noteToRun(post.taskId, COMMENT_NOTE, `${author}, ${post.message.createdAt}${where}: ${text}`).catch((error) =>
    console.error("Couldn't pass the comment to Orbit Agent", error instanceof Error ? error.message : error),
  );
}

export async function taskDiscussionPosted(actor: Actor, post: DiscussionPost): Promise<string | null> {
  try {
    if (actor.type !== "user") return null;
    const home = await actorForTask(actor, post.taskId);
    const task = await withActor(home, (db) => readTaskInDb(db, home, post.taskId));
    if (!task) return null;
    const owner = runOwnerId(task);
    const addressed = !post.quoted && byPerson(actor, post) && addressesAgent(post.body, post.format);
    if (!addressed) {
      if (!ownPost(actor, post, owner)) await noteComment(post, owner, task.workspaceId);
      return null;
    }
    if (owner !== actor.userId) {
      const ownerName = owner ? await ownerNameOf(home, owner) : null;
      if (owner) await askOwner(home, post.taskId, task.title, owner, post.message.id, task.workspaceId);
      await noteComment(post, owner, task.workspaceId);
      return worksFor(ownerName);
    }
    await talkToTaskAgent(home, post.taskId, { text: saidToAgent(post.body), threadId: post.message.parentId, files: postedFiles(post) });
    return null;
  } catch (error) {
    return failed(error);
  }
}

async function ownerNameOf(home: UserActor, owner: string) {
  return withActor(home, async (db) => {
    const found = await db.query<{ name: string | null }>("select coalesce(nullif(btrim(full_name), ''), email) as name from crm.profiles where id = $1", [owner]);
    return found.rows[0]?.name ?? null;
  });
}

