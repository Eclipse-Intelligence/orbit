import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { deleteConversation, getConversation, type AssistantEvent } from "@/lib/assistant/chat";
import { discardChatFiles, prepareChatFile, readChatFile, sweepChatFiles } from "@/lib/assistant/files";
import { describeAction, recordNames, runTool } from "@/lib/assistant/tools";
import { createCompany } from "@/lib/crm/companies";
import { loadAttachments, sweepEmailAttachments } from "@/lib/crm/email-attachments";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { REMOVE_IN_TRANSACTION_MS, resetStorageBucketCache } from "@/lib/storage";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { createUser, queryAsUser, resetDatabase } from "./helpers";
import { chatTurn, pairMac } from "./agent-helpers";

const SUPABASE = "https://project.supabase.test";

type Call = { method: string; url: string };

function storage() {
  const objects = new Map<string, Uint8Array>();
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url });
    if (url === `${SUPABASE}/storage/v1/bucket`) return Response.json({ name: "bucket" });
    const download = url.match(/\/storage\/v1\/object\/sign\/(email-attachments|knowledge)\/(.+)$/);
    if (download && method === "POST") return Response.json({ signedURL: `/object/sign/${download[1]}/${download[2]}?token=read` });
    const sign = url.match(/\/storage\/v1\/object\/upload\/sign\/(email-attachments|knowledge)\/(.+)$/);
    if (sign) return Response.json({ url: `/object/upload/sign/${sign[1]}/${sign[2]}?token=signed` });
    const object = url.match(/\/storage\/v1\/object\/(email-attachments|knowledge)\/(.+)$/);
    if (object && method === "GET") {
      const bytes = objects.get(`${object[1]}/${decodeURIComponent(object[2])}`);
      return bytes ? new Response(Buffer.from(bytes)) : Response.json({ message: "Object not found" }, { status: 404 });
    }
    if (object && method === "POST") {
      objects.set(`${object[1]}/${decodeURIComponent(object[2])}`, new Uint8Array(await (init?.body as Blob).arrayBuffer()));
      return Response.json({ Key: object[2] });
    }
    const bucket = url.match(/\/storage\/v1\/object\/(email-attachments|knowledge)$/);
    if (bucket && method === "DELETE") {
      for (const path of (JSON.parse(String(init?.body)) as { prefixes: string[] }).prefixes) objects.delete(`${bucket[1]}/${path}`);
      return Response.json([]);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };
  return { fetchImpl, calls, objects };
}

async function withFetch<T>(fetchImpl: typeof fetch, run: () => Promise<T>) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

describe("chat files", () => {
  let owner: UserActor;
  let other: UserActor;
  let macs: Map<string, AuthenticatedCompanion>;

  before(async () => {
    await resetDatabase();
    owner = await createUser("chatfiles@orbit.test", "Mark Ridgeon");
    other = await createUser("chatfiles-other@orbit.test", "Jane Doe");
    macs = new Map([
      [owner.userId, (await pairMac(owner)).auth],
      [other.userId, (await pairMac(other)).auth],
    ]);
  });

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test";
    resetStorageBucketCache();
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  after(async () => {
    await getPool().end();
  });

  async function upload(env: ReturnType<typeof storage>, name: string, bytes: Uint8Array, contentType: string, actor = owner) {
    const prepared = await prepareChatFile(actor, { name, size: bytes.byteLength, contentType }, env.fetchImpl);
    env.objects.set(`email-attachments/chat/${prepared.id}`, bytes);
    return prepared.id;
  }

  async function sendWith(actor: UserActor, message: string, files: string[], fetchImpl?: typeof fetch) {
    const turn = await chatTurn(actor, macs.get(actor.userId)!, { message, files }, [{ text: "Got it." }], { fetchImpl });
    const conversation = (await getConversation(actor, turn.conversationId)).conversation;
    return { conversation, input: turn.input, events: turn.events };
  }

  it("prepares a signed upload in private storage and refuses empty and oversized files", async () => {
    const env = storage();
    const prepared = await prepareChatFile(owner, { name: "Brief.pdf", size: 2048, contentType: "application/pdf" }, env.fetchImpl);
    assert.match(prepared.uploadUrl, new RegExp(`^${SUPABASE}/storage/v1/object/upload/sign/email-attachments/chat/${prepared.id}\\?token=signed$`));
    const row = (await getAdminPool().query("select user_id, name, content_type, size, message_id from crm.chat_files where id = $1", [prepared.id])).rows[0];
    assert.deepEqual(row, { user_id: owner.userId, name: "Brief.pdf", content_type: "application/pdf", size: 2048, message_id: null });
    await assert.rejects(prepareChatFile(owner, { name: "Huge.zip", size: 26 * 1024 * 1024 }, env.fetchImpl), /Huge\.zip is 26 MB\. Files can be up to 25 MB/);
    await assert.rejects(prepareChatFile(owner, { name: "Blank.txt", size: 0 }, env.fetchImpl), /Blank\.txt is empty/);
    await discardChatFiles(owner, [prepared.id], env.fetchImpl);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [prepared.id])).rowCount, 0);
  });

  it("puts the files on the message, tells the model about them and keeps them in the history", async () => {
    const env = storage();
    const brief = await upload(env, "Brief.txt", new TextEncoder().encode("The pilot covers three markets."), "text/plain");
    const photo = await upload(env, "Whiteboard.png", new Uint8Array([137, 80, 78, 71]), "image/png");
    const { conversation, input, events } = await sendWith(owner, "What does the brief say?", [brief, photo], env.fetchImpl);
    const [notes, typed] = input.messages;
    assert.equal(input.messages.length, 2);
    assert.match(notes.text, /^\[Orbit note: the user attached these files/);
    assert.ok(notes.text.includes(`- Brief.txt (text/plain, 1 KB, chat file id ${brief})`), notes.text);
    assert.ok(notes.text.includes(`- Whiteboard.png (image/png, 1 KB, chat file id ${photo}, an image sent with this message)`), notes.text);
    assert.deepEqual([typed.text, typed.composed], ["What does the brief say?", false]);
    assert.deepEqual(typed.images.map((image) => [image.fileId, image.mediaType]), [[photo, "image/png"]]);
    assert.match(typed.images[0].url, new RegExp(`^${SUPABASE}/storage/v1/object/sign/email-attachments/chat/${photo}\\?token=read$`));
    const user = (events.find((event) => event.type === "user") as Extract<AssistantEvent, { type: "user" }>).message;
    assert.deepEqual(user.files.map((file) => file.name), ["Brief.txt", "Whiteboard.png"]);
    const saved = await getConversation(owner, conversation.id);
    assert.equal(saved.messages[0].content, "What does the brief say?");
    assert.deepEqual(saved.messages[0].files.map((file) => file.id), [brief, photo]);
    const rows = await getAdminPool().query<{ conversation_id: string; message_id: string }>("select conversation_id, message_id from crm.chat_files where id = any($1::uuid[])", [[brief, photo]]);
    assert.ok(rows.rows.every((row) => row.conversation_id === conversation.id && row.message_id === saved.messages[0].id));

    await assert.rejects(sendWith(owner, "Again", [brief]), /A file has expired\. Attach it again\./);

    const only = await upload(env, "Notes.md", new TextEncoder().encode("# Notes"), "text/markdown");
    const alone = await sendWith(owner, "", [only], env.fetchImpl);
    assert.equal(alone.conversation.title, "Notes.md");
    assert.equal(alone.input.messages.length, 1);
    assert.match(alone.input.messages[0].text, /^\[Orbit note: the user attached this file/);
  });

  it("reads a long file in parts and keeps the text so it's only extracted once", async () => {
    const env = storage();
    const text = Array.from({ length: 3_000 }, (_, index) => `Line ${index}: the rollout plan covers pricing, markets and the launch date.`).join("\n");
    assert.ok(text.length > 200_000);
    const id = await upload(env, "Plan.txt", new TextEncoder().encode(text), "text/plain");
    const first = await readChatFile(owner, id, 0, env.fetchImpl);
    assert.equal(first.offset, 0);
    assert.equal(first.characters, text.length);
    assert.equal(first.text, text.slice(0, 100_000));
    assert.equal(first.nextOffset, 100_000);
    const reads = env.calls.filter((call) => call.method === "GET").length;
    const second = await readChatFile(owner, id, first.nextOffset!, env.fetchImpl);
    const third = await readChatFile(owner, id, second.nextOffset!, env.fetchImpl);
    assert.equal(first.text + second.text + third.text, text);
    assert.equal(third.nextOffset, null);
    assert.equal(env.calls.filter((call) => call.method === "GET").length, reads);

    const tool = (await withFetch(env.fetchImpl, () => runTool(owner, "read_chat_file", { fileId: id, offset: 200_000 }))) as { notice: string; text: string; nextOffset: number | null };
    assert.match(tool.notice, /outside Orbit/);
    assert.equal(tool.text, text.slice(200_000));

    const photo = await upload(env, "Logo.png", new Uint8Array([1, 2, 3]), "image/png");
    const image = (await withFetch(env.fetchImpl, () => runTool(owner, "read_chat_file", { fileId: photo }))) as { image: boolean; text: null; note: string };
    assert.equal(image.image, true);
    assert.equal(image.text, null);
    assert.match(image.note, /came with the user's message as an image you can see/);
    const zip = await upload(env, "Bundle.zip", new Uint8Array([80, 75, 3, 4]), "application/zip");
    const unreadable = (await withFetch(env.fetchImpl, () => runTool(owner, "read_chat_file", { fileId: zip }))) as { error: string };
    assert.match(unreadable.error, /Can't read text from Bundle\.zip\. Use PDF, Word/);
  });

  it("keeps another person's chat files out of reach", async () => {
    const env = storage();
    const id = await upload(env, "Private.txt", new TextEncoder().encode("Salary notes."), "text/plain");
    assert.deepEqual(await queryAsUser(other.userId, "select id from crm.chat_files"), []);
    assert.equal((await queryAsUser(owner.userId, "select id from crm.chat_files where id = $1", [id])).length, 1);
    const read = (await withFetch(env.fetchImpl, () => runTool(other, "read_chat_file", { fileId: id }))) as { error: string };
    assert.match(read.error, /That file isn't in your chats/);
    const email = (await withFetch(env.fetchImpl, () => runTool(other, "send_email", { to: ["x@acme.test"], subject: "Hi", body: "Hi", attachmentIds: [id] }))) as { error: string };
    assert.equal(email.error, "One of the files isn't in Knowledge, on the draft or in your chats.");
    const filed = (await withFetch(env.fetchImpl, () => runTool(other, "add_to_knowledge", { chatFileId: id, eclipse: true }))) as { error: string };
    assert.match(filed.error, /That file isn't in your chats/);
    await assert.rejects(sendWith(other, "Read this", [id]), /A file has expired/);
    const names = await recordNames(other, [{ fileId: id }]);
    assert.equal(names.get(id), undefined);
    await discardChatFiles(other, [id], env.fetchImpl);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [id])).rowCount, 1);
  });

  it("adds a chat file to Knowledge as a file, once, with a card that names it", async () => {
    const env = storage();
    const company = (await createCompany(owner, { name: "Acme", domain: "acme-chat.test" })).body.company;
    const bytes = new TextEncoder().encode("Acme's pricing is £40,000 a year.");
    const id = await upload(env, "Acme pricing.txt", bytes, "text/plain");
    const args = { chatFileId: id, companyId: company.id };
    assert.deepEqual(describeAction("add_to_knowledge", args, await recordNames(owner, [args])), {
      title: "Add to Knowledge for Acme",
      lines: ["File: Acme pricing.txt", "Everyone in the workspace can see Knowledge."],
    });
    const added = (await withFetch(env.fetchImpl, () => runTool(owner, "add_to_knowledge", args))) as { added: boolean; item: { id: string; title: string; kind: string; companyId: string } };
    assert.equal(added.added, true);
    assert.equal(added.item.title, "Acme pricing");
    assert.equal(added.item.kind, "file");
    assert.equal(added.item.companyId, company.id);
    const item = (await getAdminPool().query<{ file_path: string; status: string; mime_type: string }>("select file_path, status, mime_type from crm.knowledge_items where id = $1", [added.item.id])).rows[0];
    assert.equal(item.status, "pending");
    assert.equal(item.mime_type, "text/plain");
    assert.deepEqual(env.objects.get(`knowledge/${item.file_path}`), bytes);
    const audit = await getAdminPool().query<{ source: string }>("select source from crm.audit_events where event_type = 'knowledge.added' and entity_id = $1", [added.item.id]);
    assert.equal(audit.rows[0].source, "assistant");
    const again = (await withFetch(env.fetchImpl, () => runTool(owner, "add_to_knowledge", args))) as { added: boolean; alreadyThere: boolean; item: { id: string } };
    assert.equal(again.alreadyThere, true);
    assert.equal(again.item.id, added.item.id);
    assert.ok(env.objects.has(`email-attachments/chat/${id}`));

    const photo = await upload(env, "Logo.png", new Uint8Array([1, 2, 3]), "image/png");
    const refused = (await withFetch(env.fetchImpl, () => runTool(owner, "add_to_knowledge", { chatFileId: photo, eclipse: true }))) as { error: string };
    assert.match(refused.error, /Knowledge can't read Logo\.png/);
    const missing = describeAction("add_to_knowledge", { chatFileId: "00000000-0000-4000-8000-000000000009", eclipse: true }, new Map());
    const both = (await withFetch(env.fetchImpl, () => runTool(owner, "add_to_knowledge", { chatFileId: id, urls: ["https://acme-chat.test"], companyId: company.id }))) as { error: string };
    assert.match(both.error, /one at a time/);
    assert.deepEqual(missing.lines[0], "File: A file Orbit can't find");
  });

  it("sweeps unsent files after a day but keeps files a conversation still has", async () => {
    const env = storage();
    const kept = await upload(env, "Kept.txt", new TextEncoder().encode("Keep me."), "text/plain");
    const unsent = await upload(env, "Unsent.txt", new TextEncoder().encode("Forget me."), "text/plain");
    const fresh = await upload(env, "Fresh.txt", new TextEncoder().encode("Too new."), "text/plain");
    await sendWith(owner, "Here you go", [kept], env.fetchImpl);
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '3 days' where id = any($1::uuid[])", [[kept, unsent]]);
    assert.equal(await sweepEmailAttachments(env.fetchImpl), 0);
    assert.ok(await sweepChatFiles(env.fetchImpl) >= 1);
    const left = (await getAdminPool().query<{ id: string }>("select id from crm.chat_files where id = any($1::uuid[])", [[kept, unsent, fresh]])).rows.map((row) => row.id);
    assert.deepEqual(left.sort(), [kept, fresh].sort());
    assert.ok(env.objects.has(`email-attachments/chat/${kept}`));
    assert.ok(!env.objects.has(`email-attachments/chat/${unsent}`));
  });

  it("never forgets a file whose stored copy couldn't be removed: every clean-up removes storage first and keeps the row for the sweep", async () => {
    const env = storage();
    let storageDown = true;
    const flaky: typeof fetch = async (input, init) => {
      if (storageDown && (init?.method ?? "GET") === "DELETE") return Response.json({ message: "Storage is down" }, { status: 503 });
      return env.fetchImpl(input, init);
    };
    const stale = await upload(env, "Stale.txt", new TextEncoder().encode("Stale."), "text/plain");
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '3 days' where id = $1", [stale]);
    const attachment = (
      await getAdminPool().query<{ id: string }>(
        "insert into crm.email_attachments (workspace_id, user_id, name, size, created_at) values ($1, $2, 'Old.pdf', 10, now() - interval '3 days') returning id",
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;
    env.objects.set(`email-attachments/${attachment}`, new Uint8Array([1]));
    await assert.rejects(sweepChatFiles(flaky));
    await assert.rejects(sweepEmailAttachments(flaky));
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [stale])).rowCount, 1, "a failed sweep keeps the chat file row");
    assert.equal((await getAdminPool().query("select 1 from crm.email_attachments where id = $1", [attachment])).rowCount, 1, "a failed sweep keeps the attachment row");

    const discarded = await upload(env, "Discard.txt", new TextEncoder().encode("Discard."), "text/plain");
    await discardChatFiles(owner, [discarded], flaky);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [discarded])).rowCount, 1, "a failed discard keeps the row");

    const sent = await upload(env, "Sent.txt", new TextEncoder().encode("Sent."), "text/plain");
    const { conversation } = await sendWith(owner, "With a file", [sent], env.fetchImpl);
    await deleteConversation(owner, conversation.id, flaky);
    assert.equal((await getAdminPool().query("select 1 from crm.assistant_conversations where id = $1", [conversation.id])).rowCount, 0, "the chat is still deleted");
    const orphan = (await getAdminPool().query("select conversation_id, message_id from crm.chat_files where id = $1", [sent])).rows[0];
    assert.deepEqual(orphan, { conversation_id: null, message_id: null }, "its file waits for the sweep");

    storageDown = false;
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '3 days' where id = any($1::uuid[])", [[discarded, sent]]);
    for (let swept = 1; swept > 0; ) swept = await sweepChatFiles(flaky);
    assert.ok((await sweepEmailAttachments(flaky)) >= 1);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = any($1::uuid[])", [[stale, discarded, sent]])).rowCount, 0);
    assert.equal((await getAdminPool().query("select 1 from crm.email_attachments where id = $1", [attachment])).rowCount, 0);
    for (const id of [stale, discarded, sent]) assert.ok(!env.objects.has(`email-attachments/chat/${id}`));
    assert.ok(!env.objects.has(`email-attachments/${attachment}`));
  });

  it("tells a send that lands while the sweep is removing its file that the file expired, never sending a file with no stored copy", async () => {
    const env = storage();
    const id = await upload(env, "Racing.txt", new TextEncoder().encode("Racing."), "text/plain");
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '3 days' where id = $1", [id]);
    let sending: Promise<unknown> | null = null;
    const midDelete: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "DELETE" && !sending) {
        sending = sendWith(owner, "Here it is", [id], env.fetchImpl).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return env.fetchImpl(input, init);
    };
    assert.ok((await sweepChatFiles(midDelete)) >= 1);
    const outcome: unknown = await (sending as Promise<unknown> | null);
    assert.ok(outcome instanceof Error, "the send fails");
    assert.match((outcome as Error).message, /A file has expired\. Attach it again\./);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [id])).rowCount, 0);

    const kept = await upload(env, "Kept racing.txt", new TextEncoder().encode("Kept."), "text/plain");
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '3 days' where id = $1", [kept]);
    let racing: Promise<unknown> | null = null;
    const failing: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "DELETE") {
        racing ??= sendWith(owner, "Kept one", [kept], env.fetchImpl);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return Response.json({ message: "Storage is down" }, { status: 503 });
      }
      return env.fetchImpl(input, init);
    };
    await assert.rejects(sweepChatFiles(failing));
    await (racing as Promise<unknown> | null);
    const row = (await getAdminPool().query<{ message_id: string | null }>("select message_id from crm.chat_files where id = $1", [kept])).rows[0];
    assert.ok(row.message_id, "when storage fails the send goes ahead with the file");
    assert.ok(env.objects.has(`email-attachments/chat/${kept}`));
  });

  it("tells an email send during the sweep that its attachment expired, and still says a missing upload didn't finish", async () => {
    const env = storage();
    const insert = async (name: string, age: string) => {
      const id = (
        await getAdminPool().query<{ id: string }>(
          `insert into crm.email_attachments (workspace_id, user_id, name, size, created_at) values ($1, $2, $3, 3, now() - $4::interval) returning id`,
          [owner.workspaceId, owner.userId, name, age],
        )
      ).rows[0].id;
      return id;
    };
    const stale = await insert("Stale.pdf", "3 days");
    env.objects.set(`email-attachments/${stale}`, new Uint8Array([1, 2, 3]));
    let sending: Promise<unknown> | null = null;
    const midDelete: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "DELETE" && !sending) {
        const response = await env.fetchImpl(input, init);
        sending = loadAttachments(owner, [stale], env.fetchImpl).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return response;
      }
      return env.fetchImpl(input, init);
    };
    assert.ok((await sweepEmailAttachments(midDelete)) >= 1);
    const outcome: unknown = await (sending as Promise<unknown> | null);
    assert.ok(outcome instanceof Error);
    assert.equal((outcome as Error).message, "An attachment has expired. Attach it again.");

    const fresh = await insert("Fresh.pdf", "0 seconds");
    await assert.rejects(loadAttachments(owner, [fresh], env.fetchImpl), /Fresh\.pdf didn't finish uploading/);
    env.objects.set(`email-attachments/${fresh}`, new Uint8Array([1, 2, 3]));
    assert.equal((await loadAttachments(owner, [fresh], env.fetchImpl)).files[0].name, "Fresh.pdf");
  });

  it("gives up on stalled storage after a few seconds when a clean-up holds a database connection", async () => {
    const env = storage();
    const stalled: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") !== "DELETE") return env.fetchImpl(input, init);
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
    };
    const id = await upload(env, "Stalled.txt", new TextEncoder().encode("Stalled."), "text/plain");
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '3 days' where id = $1", [id]);
    for (const clean of [() => sweepChatFiles(stalled), () => sweepEmailAttachments(stalled), () => discardChatFiles(owner, [id], stalled)]) {
      const started = Date.now();
      await clean().catch(() => undefined);
      const took = Date.now() - started;
      assert.ok(took < REMOVE_IN_TRANSACTION_MS + 2_000, `took ${took}ms`);
    }
    assert.ok(REMOVE_IN_TRANSACTION_MS <= 5_000);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [id])).rowCount, 1);
  });

  it("reads text files saved as UTF-16 and text with null characters in it", async () => {
    const env = storage();
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Quarterly plan: three markets.", "utf16le")]);
    const id = await upload(env, "Export.txt", new Uint8Array(utf16), "text/plain");
    const read = await readChatFile(owner, id, 0, env.fetchImpl);
    assert.equal(read.text, "Quarterly plan: three markets.");
    const nulls = await upload(env, "Nulls.csv", new TextEncoder().encode("name,amount\u0000\nAcme,40\u0000"), "text/csv");
    const again = await readChatFile(owner, nulls, 0, env.fetchImpl);
    assert.ok(!again.text!.includes("\u0000"));
    assert.match(again.text!, /Acme,40/);
    const stored = (await getAdminPool().query<{ content: string }>("select content from crm.chat_files where id = $1", [nulls])).rows[0];
    assert.equal(stored.content, again.text);
  });

  it("deletes a conversation's files with it, and the sweep catches files whose conversation went another way", async () => {
    const env = storage();
    const first = await upload(env, "One.txt", new TextEncoder().encode("One."), "text/plain");
    const second = await upload(env, "Two.txt", new TextEncoder().encode("Two."), "text/plain");
    const { conversation } = await sendWith(owner, "Two files", [first, second], env.fetchImpl);
    await assert.rejects(deleteConversation(other, conversation.id, env.fetchImpl), /Conversation not found/);
    await deleteConversation(owner, conversation.id, env.fetchImpl);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = any($1::uuid[])", [[first, second]])).rowCount, 0);
    assert.ok(!env.objects.has(`email-attachments/chat/${first}`));
    assert.ok(!env.objects.has(`email-attachments/chat/${second}`));

    const orphan = await upload(env, "Orphan.txt", new TextEncoder().encode("Orphan."), "text/plain");
    const cascade = await sendWith(owner, "One more", [orphan], env.fetchImpl);
    await getAdminPool().query("delete from crm.assistant_conversations where id = $1", [cascade.conversation.id]);
    const row = (await getAdminPool().query<{ conversation_id: string | null; message_id: string | null }>("select conversation_id, message_id from crm.chat_files where id = $1", [orphan])).rows[0];
    assert.deepEqual(row, { conversation_id: null, message_id: null });
    await getAdminPool().query("update crm.chat_files set created_at = now() - interval '2 days' where id = $1", [orphan]);
    await sweepChatFiles(env.fetchImpl);
    assert.equal((await getAdminPool().query("select 1 from crm.chat_files where id = $1", [orphan])).rowCount, 0);
  });
});
