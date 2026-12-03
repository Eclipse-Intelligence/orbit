import { withActor } from "@/lib/crm/context";
import { chatAttachmentKey } from "@/lib/crm/chat-attachments";
import { cleanName, cleanType, megabytes, storageFailure } from "@/lib/crm/email-attachments";
import { CrmError } from "@/lib/crm/errors";
import { isUuid } from "@/lib/crm/mutate";
import type { Provenance, UserActor } from "@/lib/crm/types";
import { appTransaction, type Db } from "@/lib/db/pool";
import { fileText, hasReadableText, isAudio } from "@/lib/knowledge/indexing";
import { CONTENT_LIMIT } from "@/lib/knowledge/limits";
import { addKnowledgeFile, READ_WINDOW, type KnowledgeTarget } from "@/lib/knowledge/store";
import type { CompanionImage } from "@/companion/src/protocol";
import { ATTACHMENT_MAX_BYTES, chatFileKey, putObject, readObject, REMOVE_IN_TRANSACTION_MS, removeObjects, signedDownloadUrl, signedUploadUrl, storageConfigured } from "@/lib/storage";

const CHAT_FILES_MAX = 10;

export type ChatFile = { id: string; name: string; contentType: string; size: number; discussionId?: string };
export type PreparedChatFile = { id: string; name: string; size: number; uploadUrl: string };

type FileRow = { id: string; name: string; content_type: string; size: number; message_id: string | null; content: string | null; discussion_id?: string | null };

const READABLE = "PDF, Word, PowerPoint, Excel, text, CSV and HTML files";

const POSTED_IMAGE_NOTE =
  "This is an image, so it has no text to read here. Orbit sends a task discussion's images when a run starts and with a message that mentions you. If you weren't sent this one, ask the user to mention you with it.";

const IMAGE_NOTE = "This is an image, so it has no text to read here. It came with the user's message as an image you can see. It can still be attached to an email.";

export function isChatImage(file: Pick<ChatFile, "name" | "contentType">) {
  return isImage(file.name, file.contentType);
}

function summary(row: Pick<FileRow, "id" | "name" | "content_type" | "size" | "discussion_id">): ChatFile {
  return { id: row.id, name: row.name, contentType: row.content_type, size: row.size, ...(row.discussion_id ? { discussionId: row.discussion_id } : {}) };
}

export function chatFileStorageKey(file: Pick<ChatFile, "id" | "discussionId">) {
  return file.discussionId ? chatAttachmentKey(file.discussionId, file.id) : chatFileKey(file.id);
}

function isImage(name: string, type: string | null) {
  return (type ?? "").startsWith("image/") || /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?|svg|avif)$/i.test(name);
}

function noStorage() {
  return new CrmError("invalid_input", "Attaching files needs SUPABASE_SERVICE_ROLE_KEY set on the server.", 400);
}

export async function prepareChatFile(
  actor: UserActor,
  input: { name: unknown; size: unknown; contentType?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<PreparedChatFile> {
  if (!storageConfigured()) throw noStorage();
  const name = cleanName(input.name);
  const size = typeof input.size === "number" && Number.isInteger(input.size) ? input.size : 0;
  if (size < 1) throw new CrmError("invalid_input", `${name} is empty.`, 400, { field: "files" });
  if (size > ATTACHMENT_MAX_BYTES) {
    throw new CrmError("invalid_input", `${name} is ${megabytes(size)}. Files can be up to ${megabytes(ATTACHMENT_MAX_BYTES)} in total.`, 400, { field: "files" });
  }
  const row = await withActor(actor, async (db) => {
    const inserted = await db.query<{ id: string }>(
      `insert into crm.chat_files (workspace_id, user_id, name, content_type, size)
       values ($1, $2, $3, $4, $5) returning id`,
      [actor.workspaceId, actor.userId, name, cleanType(input.contentType), size],
    );
    return inserted.rows[0];
  });
  try {
    return { id: row.id, name, size, uploadUrl: await signedUploadUrl(chatFileKey(row.id), fetchImpl) };
  } catch (error) {
    await withActor(actor, (db) => db.query("delete from crm.chat_files where id = $1", [row.id])).catch(() => undefined);
    throw storageFailure(error);
  }
}

export async function importChatFile(
  actor: UserActor,
  input: { name: unknown; contentType?: unknown; bytes: Uint8Array },
  fetchImpl: typeof fetch = fetch,
): Promise<ChatFile> {
  if (!storageConfigured()) throw noStorage();
  const name = cleanName(input.name);
  const size = input.bytes.byteLength;
  if (size < 1) throw new CrmError("invalid_input", `${name} is empty.`, 400, { field: "files" });
  if (size > ATTACHMENT_MAX_BYTES) {
    throw new CrmError("invalid_input", `${name} is ${megabytes(size)}. Files can be up to ${megabytes(ATTACHMENT_MAX_BYTES)} in total.`, 400, { field: "files" });
  }
  const contentType = cleanType(input.contentType);
  const row = await withActor(actor, async (db) => {
    const inserted = await db.query<{ id: string }>(
      `insert into crm.chat_files (workspace_id, user_id, name, content_type, size)
       values ($1, $2, $3, $4, $5) returning id`,
      [actor.workspaceId, actor.userId, name, contentType, size],
    );
    return inserted.rows[0];
  });
  try {
    await putObject(chatFileKey(row.id), input.bytes, contentType, fetchImpl);
  } catch (error) {
    await withActor(actor, (db) => db.query("delete from crm.chat_files where id = $1", [row.id])).catch(() => undefined);
    throw storageFailure(error);
  }
  return { id: row.id, name, contentType, size };
}

function fileIds(ids: unknown) {
  const list = Array.isArray(ids) ? ids : [];
  if (list.length > CHAT_FILES_MAX) throw new CrmError("invalid_input", `Attach up to ${CHAT_FILES_MAX} files to a message.`, 400, { field: "files" });
  if (!list.every((id) => typeof id === "string" && isUuid(id))) throw new CrmError("not_found", "A file has expired. Attach it again.", 404, { field: "files" });
  return [...new Set(list as string[])];
}

export class KeptForSweep extends Error {}

export async function discardChatFiles(actor: UserActor, ids: unknown, fetchImpl: typeof fetch = fetch) {
  const wanted = fileIds(ids);
  if (wanted.length === 0) return;
  await withActor(actor, async (db) => {
    const result = await db.query<{ id: string }>("delete from crm.chat_files where id = any($1::uuid[]) and message_id is null returning id", [wanted]);
    if (!(await removeChatObjects(result.rows.map((row) => row.id), fetchImpl))) throw new KeptForSweep();
  }).catch((error) => {
    if (!(error instanceof KeptForSweep)) throw error;
  });
}

export async function removeChatObjects(ids: string[], fetchImpl: typeof fetch = fetch) {
  if (ids.length === 0 || !storageConfigured()) return true;
  try {
    await removeObjects(ids.map(chatFileKey), fetchImpl, "attachments", { timeoutMs: REMOVE_IN_TRANSACTION_MS });
    return true;
  } catch (error) {
    console.error("Chat file cleanup failed", error);
    return false;
  }
}

export async function chatFilesFor(actor: UserActor, ids: unknown): Promise<ChatFile[]> {
  const wanted = fileIds(ids);
  if (wanted.length === 0) return [];
  const rows = await withActor(actor, async (db) => {
    const result = await db.query<FileRow>("select id, name, content_type, size, message_id, null as content from crm.chat_files where id = any($1::uuid[])", [wanted]);
    return result.rows;
  });
  if (rows.length !== wanted.length || rows.some((row) => row.message_id)) throw new CrmError("not_found", "A file has expired. Attach it again.", 404, { field: "files" });
  const total = rows.reduce((sum, row) => sum + row.size, 0);
  if (total > ATTACHMENT_MAX_BYTES) {
    throw new CrmError("invalid_input", `The files add up to ${megabytes(total)}. The limit is ${megabytes(ATTACHMENT_MAX_BYTES)} a message.`, 400, { field: "files" });
  }
  return wanted.map((id) => summary(rows.find((row) => row.id === id)!));
}

function shownSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shownName(name: string) {
  return name.replace(/[[\]\r\n]+/g, " ").trim() || "file";
}

function fileLine(file: ChatFile) {
  return `- ${shownName(file.name)} (${file.contentType}, ${shownSize(file.size)}, chat file id ${file.id}${isImage(file.name, file.contentType) ? ", an image sent with this message" : ""})`;
}

export function chatFileNote(files: ChatFile[]) {
  const attached = files.filter((file) => !file.discussionId);
  const discussed = files.filter((file) => file.discussionId);
  const notes: string[] = [];
  if (attached.length > 0) {
    notes.push(
      `[Orbit note: the user attached ${attached.length === 1 ? "this file" : "these files"} to the message. Read all of its text with read_chat_file, add one to Knowledge with add_to_knowledge and chatFileId, or attach one to an email by putting its id in attachmentIds.]\n${attached.map(fileLine).join("\n")}`,
    );
  }
  if (discussed.length > 0) {
    notes.push(`[Orbit note: ${discussed.length === 1 ? "this file was" : "these files were"} attached in the task's discussion. Read all of its text with read_chat_file and its chat file id.]\n${discussed.map(fileLine).join("\n")}`);
  }
  return notes.join("\n\n");
}

const NOT_IN_CHATS = () => new CrmError("not_found", "That file isn't in your chats. Ask the user to attach it again.", 404);

async function ownFile(actor: UserActor, id: string) {
  if (!isUuid(id)) throw NOT_IN_CHATS();
  const row = await withActor(actor, async (db) => {
    const result = await db.query<FileRow>("select id, name, content_type, size, message_id, content from crm.chat_files where id = $1", [id]);
    return result.rows[0];
  });
  if (!row) throw NOT_IN_CHATS();
  return row;
}

async function readableFile(actor: UserActor, id: string) {
  if (!isUuid(id)) throw NOT_IN_CHATS();
  const row = await withActor(actor, async (db) => {
    const own = await db.query<FileRow>("select id, name, content_type, size, message_id, content from crm.chat_files where id = $1", [id]);
    if (own.rows[0]) return own.rows[0];
    const posted = await db.query<FileRow>(
      `select id, name, content_type, size, message_id, null as content, conversation_id as discussion_id
       from crm.chat_attachments where id = $1 and message_id is not null`,
      [id.toLowerCase()],
    );
    return posted.rows[0];
  });
  if (!row) throw NOT_IN_CHATS();
  return row;
}

async function fileBytes(row: FileRow, fetchImpl: typeof fetch) {
  if (!storageConfigured()) throw noStorage();
  let bytes: Uint8Array;
  try {
    bytes = await readObject(chatFileStorageKey({ id: row.id, discussionId: row.discussion_id ?? undefined }), fetchImpl);
  } catch (error) {
    throw new CrmError("invalid_input", `${row.name} didn't finish uploading. Ask the user to attach it again.`, 400, { cause: storageFailure(error).message });
  }
  if (bytes.byteLength !== row.size) throw new CrmError("invalid_input", `${row.name} didn't finish uploading. Ask the user to attach it again.`, 400);
  return bytes;
}

export async function readChatFile(actor: UserActor, id: string, offset = 0, fetchImpl: typeof fetch = fetch) {
  const row = await readableFile(actor, id);
  const file = summary(row);
  if (isImage(row.name, row.content_type)) return { file, image: true, text: null, nextOffset: null, note: row.discussion_id ? POSTED_IMAGE_NOTE : IMAGE_NOTE };
  const cached = row.content !== null && row.content.length < CONTENT_LIMIT ? row.content : null;
  const start = Math.max(0, Math.floor(offset));
  let content = cached;
  let complete = cached !== null;
  if (content === null) {
    if (isAudio(row.name, row.content_type)) {
      throw new CrmError("invalid_input", `${row.name} is a recording. Orbit can't transcribe it in the chat, but adding it to Knowledge does.`, 400);
    }
    if (!hasReadableText(row.name, row.content_type)) throw new CrmError("invalid_input", `Can't read text from ${row.name}. Use ${READABLE}.`, 400);
    const wanted = Math.max(CONTENT_LIMIT, start + READ_WINDOW) + 1;
    const extracted = (await fileText(await fileBytes(row, fetchImpl), row.name, row.content_type, wanted))?.replace(/\u0000/g, "") ?? "";
    const text = extracted.length >= wanted ? extracted : extracted.trim();
    if (!text.trim()) throw new CrmError("invalid_input", `Orbit found no text in ${row.name}. It may be a scan or a picture of text, or too long to read in time.`, 400);
    content = text;
    complete = text.length < CONTENT_LIMIT;
    if (!row.discussion_id && complete) {
      await withActor(actor, (db) => db.query("update crm.chat_files set content = $2 where id = $1", [row.id, content])).catch((error) =>
        console.error("Couldn't keep a chat file's text", error),
      );
    }
  }
  const from = Math.min(start, content.length);
  const text = content.slice(from, from + READ_WINDOW);
  const end = from + text.length;
  const more = end < content.length;
  return { file, offset: from, characters: complete ? content.length : null, text, nextOffset: more ? end : null };
}

const INLINE_IMAGES_MAX = 8;
const INLINE_IMAGE_BYTES_MAX = 12 * 1024 * 1024;

export async function visibleDiscussionFiles(db: Db, ids: string[]) {
  if (ids.length === 0) return new Map<string, string>();
  const found = await db.query<{ id: string; conversation_id: string }>(
    "select id, conversation_id from crm.chat_attachments where id = any($1::uuid[]) and message_id is not null",
    [ids],
  );
  return new Map(found.rows.map((row) => [row.id, row.conversation_id]));
}

type VisibleLookup = (ids: string[]) => Promise<Map<string, string>>;

export async function companionFiles(visibleIn: VisibleLookup, files: ChatFile[], expiresIn: number, fetchImpl: typeof fetch = fetch) {
  const images: CompanionImage[] = [];
  const others: CompanionImage[] = [];
  if (!storageConfigured()) return { images, files: others };
  const unique = [...new Map(files.filter((file) => isUuid(file.id)).map((file) => [file.id.toLowerCase(), file])).values()];
  const wanted = unique.filter((file) => file.discussionId).map((file) => file.id.toLowerCase());
  const visible = wanted.length > 0 ? await visibleIn(wanted) : new Map<string, string>();
  const shown = unique.filter((file) => !file.discussionId || visible.has(file.id.toLowerCase()));
  const inline = new Set<string>();
  let imageBytes = 0;
  for (const file of [...shown].reverse()) {
    if (!isImage(file.name, file.contentType) || inline.size >= INLINE_IMAGES_MAX || imageBytes + file.size > INLINE_IMAGE_BYTES_MAX) continue;
    inline.add(file.id);
    imageBytes += file.size;
  }
  for (const file of shown) {
    const discussionId = file.discussionId ? visible.get(file.id.toLowerCase()) : undefined;
    const url = await signedDownloadUrl(chatFileStorageKey({ id: file.id, discussionId }), { expiresIn }, fetchImpl).catch(() => null);
    if (!url) continue;
    (inline.has(file.id) ? images : others).push({ fileId: file.id, name: file.name, mediaType: file.contentType, url });
  }
  return { images, files: others };
}

export async function addChatFileToKnowledge(
  actor: UserActor,
  id: string,
  target: KnowledgeTarget,
  provenance: Provenance,
  fetchImpl: typeof fetch = fetch,
) {
  const row = await ownFile(actor, id);
  if (!isAudio(row.name, row.content_type) && !hasReadableText(row.name, row.content_type)) {
    throw new CrmError("invalid_input", `Knowledge can't read ${row.name}. ${READABLE}, and recordings, work.`, 400);
  }
  const place = "companyId" in target ? target.companyId : "eclipse";
  return addKnowledgeFile(
    actor,
    target,
    { name: row.name, contentType: row.content_type, bytes: await fileBytes(row, fetchImpl), sourceRef: `chat:${row.id}:${place}` },
    provenance,
    fetchImpl,
  );
}

export async function sweepChatFiles(fetchImpl: typeof fetch = fetch) {
  if (!storageConfigured()) return 0;
  return appTransaction(async (db) => {
    const claimed = await db.query<{ id: string }>("select * from private.claim_stale_chat_files($1)", [200]);
    const ids = claimed.rows.map((row) => row.id);
    await removeObjects(ids.map(chatFileKey), fetchImpl, "attachments", { timeoutMs: REMOVE_IN_TRANSACTION_MS });
    return ids.length;
  });
}
