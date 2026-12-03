import { formatMentions } from "@/lib/chat/markdown";
import { chatMessage, cleanChatKey } from "@/lib/chat/tools";
import { CHAT_PAGE_MAX, CHAT_PAGE_SIZE } from "@/lib/chat/types";
import { checkChatPost, getDiscussion, listThread, openDiscussion, postMessage } from "@/lib/crm/chat";
import { withActor } from "@/lib/crm/context";
import { CrmError, notFoundMessage } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import type { UserActor } from "@/lib/crm/types";
import { actorWriter, type Writer } from "@/lib/authorship";
import { TASK_LOOKUP_FAILED, taskActorOrError } from "@/lib/crm/workspaces";
import { docMentionIds, ROOM_SENTINEL } from "@/lib/mentions";
import { describeDocMentionsInDb } from "@/lib/crm/chat-docs";
import { isAgentMentionId } from "@/lib/assistant/agent-mention";

export type TaskMentionMode = "tag" | "plain";

export type TaskPerson = { id: string; name: string };

export type TaskDiscussionReadInput = { taskId: unknown; threadId?: string | null; before?: string | null; limit?: number };

export type TaskDiscussionPostInput = { taskId: unknown; text: unknown; threadId?: string | null; key?: unknown };

const NO_TASK = () => new CrmError("not_found", TASK_LOOKUP_FAILED, 404, { field: "taskId" });

const NO_THREAD = () => new CrmError("not_found", "Couldn't find that thread on this task.", 404, { field: "threadId" });

const MEMBER_TOKEN = /@\[([^\]\n]{1,200})\]\(member:([0-9a-f-]{36})\)/g;

function given(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function taskIdOf(value: unknown) {
  if (!given(value) || !isUuid(value.trim())) throw NO_TASK();
  return value.trim().toLowerCase();
}

async function lookup<T>(work: () => Promise<T>, missing: () => CrmError = NO_TASK): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CrmError && error.status === 404 && error.message !== notFoundMessage("message")) throw missing();
    throw error;
  }
}

async function taskHome(actor: UserActor, taskId: string) {
  const resolved = await taskActorOrError(actor, taskId);
  if (!resolved.actor) throw NO_TASK();
  return resolved.actor;
}

async function taskAudience(home: UserActor, taskId: string): Promise<{ title: string; people: TaskPerson[] }> {
  const found = await withActor(home, (db) =>
    db.query<{ title: string; people: TaskPerson[] | null }>(
      `select t.title,
         (select json_agg(json_build_object('id', p.id, 'name', coalesce(nullif(btrim(p.full_name), ''), p.email, 'Someone')) order by p.full_name, p.id)
            from crm.workspace_members wm
            join crm.profiles p on p.id = wm.user_id
            where wm.workspace_id = t.workspace_id
              and (
                wm.user_id = t.owner_id
                or wm.user_id = t.created_by_user_id
                or exists (select 1 from crm.task_participants tp where tp.task_id = t.id and tp.user_id = wm.user_id)
              )) as people
       from crm.tasks t where t.id = $1`,
      [taskId],
    ),
  );
  const row = found.rows[0];
  if (!row) throw NO_TASK();
  return { title: row.title, people: row.people ?? [] };
}

function mentionedMembers(body: string) {
  const named = new Map<string, string>();
  for (const mention of formatMentions(body, "markdown")) {
    const id = mention.id.toLowerCase();
    if (mention.kind !== "member" || !isUuid(id) || id === ROOM_SENTINEL || isAgentMentionId(id) || named.has(id)) continue;
    named.set(id, mention.name.trim() || "Someone");
  }
  return named;
}

function newcomers(home: UserActor, body: string, people: TaskPerson[]): TaskPerson[] {
  const inside = new Set(people.map((person) => person.id));
  return [...mentionedMembers(body)].filter(([id]) => id !== home.userId && !inside.has(id)).map(([id, name]) => ({ id, name }));
}

function withoutTags(body: string, people: TaskPerson[]) {
  const dropped = new Set(people.map((person) => person.id));
  return body.replace(MEMBER_TOKEN, (whole, name: string, id: string) => (dropped.has(id.toLowerCase()) ? `@${name}` : whole));
}

function plainBody(home: UserActor, text: string, people: TaskPerson[]) {
  const dropped = new Map<string, TaskPerson>();
  let body = text;
  for (let outside = newcomers(home, body, people); outside.length > 0; outside = newcomers(home, body, people)) {
    for (const person of outside) if (!dropped.has(person.id)) dropped.set(person.id, person);
    const next = withoutTags(body, outside);
    if (next === body) throw new CrmError("invalid_input", "Couldn't post that message. Mention only people who can see the task.", 400, { field: "text" });
    body = next;
  }
  return { body, untagged: [...dropped.values()] };
}

async function profileNames(home: UserActor, people: TaskPerson[]) {
  if (people.length === 0) return people;
  const found = await withActor(home, (db) =>
    db.query<{ id: string; name: string | null }>("select id, nullif(btrim(full_name), '') as name from crm.profiles where id = any($1::uuid[])", [people.map((person) => person.id)]),
  );
  const names = new Map(found.rows.map((row) => [row.id, row.name]));
  return people.map((person) => ({ id: person.id, name: names.get(person.id) || person.name }));
}

export async function taskDiscussionTags(actor: UserActor, input: { taskId: unknown; text: unknown }): Promise<TaskPerson[]> {
  const taskId = taskIdOf(input.taskId);
  const body = typeof input.text === "string" ? input.text : "";
  if (!body.trim()) return [];
  const home = await taskHome(actor, taskId);
  const audience = await taskAudience(home, taskId);
  return profileNames(home, newcomers(home, body, audience.people));
}

type ReadMessage = ReturnType<typeof chatMessage>;

async function withDocsNamed(home: UserActor, messages: ReadMessage[]): Promise<ReadMessage[]> {
  const texts = messages.map((message) => message.text ?? "");
  if (!texts.some((text) => docMentionIds(text).length > 0)) return messages;
  const described = await withActor(home, (db) => describeDocMentionsInDb(db, home, home.workspaceId, texts));
  return messages.map((message, index) => (message.text === null ? message : { ...message, text: described[index] }));
}

export async function readTaskDiscussion(actor: UserActor, input: TaskDiscussionReadInput) {
  const taskId = taskIdOf(input.taskId);
  const home = await taskHome(actor, taskId);
  const limit = Math.min(CHAT_PAGE_MAX, Math.max(1, Math.floor(input.limit ?? CHAT_PAGE_SIZE)));
  if (given(input.threadId)) {
    const found = await lookup(() => getDiscussion(home, { kind: "task", id: taskId }, { limit: 1 }));
    const audience = await taskAudience(home, taskId);
    const thread = await lookup(() => listThread(home, input.threadId!.trim(), { before: input.before, limit }), NO_THREAD);
    if (!found.conversationId || thread.root.conversationId !== found.conversationId) throw NO_THREAD();
    const [root, ...replies] = await withDocsNamed(home, [chatMessage(thread.root), ...thread.replies.map(chatMessage)]);
    return {
      task: { id: taskId, title: audience.title },
      people: audience.people,
      conversationId: found.conversationId,
      root,
      replies,
      hasOlder: thread.hasOlder,
    };
  }
  const found = await lookup(() => getDiscussion(home, { kind: "task", id: taskId }, { before: input.before, limit }));
  const audience = await taskAudience(home, taskId);
  return {
    task: { id: taskId, title: audience.title },
    people: audience.people,
    conversationId: found.conversationId,
    count: found.count,
    messages: await withDocsNamed(home, (found.page?.messages ?? []).map(chatMessage)),
    hasOlder: found.page?.hasOlder ?? false,
  };
}

export async function postTaskDiscussion(actor: UserActor, input: TaskDiscussionPostInput, options: { mentions: TaskMentionMode; charge?: () => Promise<void>; writer?: Writer | null }) {
  const taskId = taskIdOf(input.taskId);
  const text = checkChatPost(input.text, "markdown");
  const key = cleanChatKey(input.key);
  const home = await taskHome(actor, taskId);
  const { conversationId } = await lookup(() => openDiscussion(home, { kind: "task", id: taskId }));
  let parentId: string | null = null;
  if (given(input.threadId)) {
    const thread = await lookup(() => listThread(home, input.threadId!.trim(), { limit: 1 }), NO_THREAD);
    if (thread.root.conversationId !== conversationId) throw NO_THREAD();
    parentId = thread.root.id;
  }
  const audience = await taskAudience(home, taskId);
  const { body, untagged } = options.mentions === "plain" ? plainBody(home, text, audience.people) : { body: text, untagged: [] };
  const posted = await postMessage(
    home,
    { conversationId, parentId, body, format: "markdown", clientKey: key ?? undefined },
    { charge: options.charge, writer: options.writer !== undefined ? options.writer : actorWriter(actor) },
  );
  return {
    posted: !posted.duplicate,
    duplicate: posted.duplicate,
    task: { id: taskId, title: audience.title },
    conversationId: posted.message.conversationId,
    message: chatMessage(posted.message),
    ...(untagged.length > 0 ? { notTagged: (await profileNames(home, untagged)).map((person) => person.name) } : {}),
  };
}
