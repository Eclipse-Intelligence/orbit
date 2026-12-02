import { formatMentions, type ChatFormat } from "@/lib/chat/markdown";
import type { ChatSubject } from "@/lib/chat/types";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import { hasScope } from "@/lib/crm/scopes";
import type { Actor, UserActor } from "@/lib/crm/types";
import { actorForWorkspace, taskActorOrError } from "@/lib/crm/workspaces";
import type { Db } from "@/lib/db/pool";
import type { DocPick } from "@/lib/docs/client-types";
import { docMentionIds, replaceDocMentions } from "@/lib/mentions";

export const DOC_REFERENCE_MAX = 20;
export const DOC_TITLES_MAX = 100;
export const DOC_ELSEWHERE = "Docs can only be referenced in task and doc discussions.";
export const DOC_NOT_FOUND = "Couldn't find that doc in this workspace.";
export const DOC_TOO_MANY = `Reference up to ${DOC_REFERENCE_MAX} docs in one message.`;
export const AGENT_DOC_UNAVAILABLE = "[a doc you can't read]";

type ConversationScope = { kind: string; subject_workspace_id?: string | null };

function cleanIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && isUuid(id)).map((id) => id.toLowerCase()))].slice(0, DOC_TITLES_MAX);
}

export async function readableDocsInDb(db: Db, actor: Actor, workspaceId: string | null | undefined, ids: string[]) {
  const titles = new Map<string, string>();
  if (!workspaceId || ids.length === 0 || !hasScope(actor.scopes, "docs:read")) return titles;
  const found = await db.query<{ id: string; title: string | null }>(
    `select p.id, p.title from crm.pages p
     where p.id = any($1::uuid[]) and p.workspace_id = $2 and p.kind = 'note' and p.archived_at is null`,
    [ids, workspaceId],
  );
  for (const row of found.rows) titles.set(row.id, row.title?.trim() || "Untitled");
  return titles;
}

async function discussionWorkspaceInDb(db: Db, conversationId: string) {
  const found = await db.query<{ workspace_id: string | null }>(
    `select coalesce(t.workspace_id, p.workspace_id) as workspace_id
     from crm.chat_conversations c
     left join crm.tasks t on c.kind = 'task' and t.id = c.task_id
     left join crm.pages p on c.kind = 'doc' and p.id = c.page_id
     where c.id = $1 and c.kind in ('task', 'doc')`,
    [conversationId],
  );
  return found.rows[0]?.workspace_id ?? null;
}

export async function docMentionTitles(actor: UserActor, conversationId: unknown, ids: unknown): Promise<Record<string, string | null>> {
  const wanted = cleanIds(ids);
  const result: Record<string, string | null> = Object.fromEntries(wanted.map((id) => [id, null]));
  if (wanted.length === 0 || typeof conversationId !== "string" || !isUuid(conversationId)) return result;
  const titles = await withActor(actor, async (db) => readableDocsInDb(db, actor, await discussionWorkspaceInDb(db, conversationId.toLowerCase()), wanted));
  for (const [id, title] of titles) result[id] = title;
  return result;
}

export async function checkDocMentionsInDb(db: Db, actor: UserActor, conversation: ConversationScope, body: string, format: ChatFormat, before: string[] = []) {
  const ids = docIdsIn(body, format);
  if (ids.length > DOC_REFERENCE_MAX) throw new CrmError("invalid_input", DOC_TOO_MANY, 400, { field: "body" });
  const kept = new Set(before.map((id) => id.toLowerCase()));
  const fresh = ids.filter((id) => !kept.has(id));
  if (fresh.length === 0) return;
  if (conversation.kind !== "task" && conversation.kind !== "doc") throw new CrmError("invalid_input", DOC_ELSEWHERE, 400, { field: "body" });
  const found = await readableDocsInDb(db, actor, conversation.subject_workspace_id, fresh);
  if (found.size < fresh.length) throw new CrmError("invalid_input", DOC_NOT_FOUND, 400, { field: "body" });
}

export function docIdsIn(body: string, format: ChatFormat) {
  return [...new Set(formatMentions(body, format).flatMap((mention) => (mention.kind === "doc" && isUuid(mention.id) ? [mention.id.toLowerCase()] : [])))];
}

export function agentDocText(title: string, id: string) {
  return `doc "${title.replace(/["\n]/g, " ").trim()}" [docId ${id}]`;
}

export async function describeDocMentionsInDb(db: Db, actor: Actor, workspaceId: string | null | undefined, texts: string[]) {
  const ids = [...new Set(texts.flatMap((text) => docMentionIds(text)))];
  if (ids.length === 0) return texts;
  const titles = await readableDocsInDb(db, actor, workspaceId, ids);
  return texts.map((text) => replaceDocMentions(text, (id) => {
    const title = titles.get(id);
    return title === undefined ? AGENT_DOC_UNAVAILABLE : agentDocText(title, id);
  }));
}

export async function describeDocMentions(actor: UserActor, workspaceId: string | null | undefined, text: string) {
  if (docMentionIds(text).length === 0) return text;
  const [described] = await withActor(actor, (db) => describeDocMentionsInDb(db, actor, workspaceId, [text]));
  return described;
}

export async function discussionDocActor(actor: UserActor, subject: ChatSubject): Promise<UserActor | null> {
  if (!isUuid(subject.id)) return null;
  if (subject.kind === "task") {
    const resolved = await taskActorOrError(actor, subject.id);
    return resolved.actor ?? null;
  }
  if (subject.kind !== "doc") return null;
  const workspaceId = await withActor(actor, async (db) => {
    const found = await db.query<{ workspace_id: string }>("select workspace_id from crm.pages where id = $1 and kind = 'note' and effective_shared", [subject.id]);
    return found.rows[0]?.workspace_id ?? null;
  });
  return workspaceId ? ((await actorForWorkspace(actor, workspaceId)) ?? null) : null;
}

export async function discussionDocPicks(actor: UserActor, subject: ChatSubject, query: string): Promise<DocPick[]> {
  const home = await discussionDocActor(actor, subject);
  if (!home || !hasScope(home.scopes, "docs:read")) return [];
  const { docPickTargets } = await import("@/lib/docs/view");
  return docPickTargets(home, query);
}
