import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { AGENT_MENTION_TOKEN } from "@/lib/assistant/agent-mention";
import { companionSteers } from "@/lib/assistant/chat";
import { companionFiles, readChatFile, visibleDiscussionFiles } from "@/lib/assistant/files";
import { withActor } from "@/lib/crm/context";
import { readAttachmentText } from "@/lib/mail/attachment-text";
import { strToU8, zipSync } from "fflate";
import { handTaskToAgent, stopTaskRun } from "@/lib/assistant/task-run";
import { RUN_UPDATE_MODEL } from "@/lib/assistant/task-run-notes";
import { readTaskDiscussion } from "@/lib/chat/task-discussion";
import type { AuthenticatedCompanion } from "@/lib/companion/pairing";
import { prepareChatUpload } from "@/lib/crm/chat-attachments";
import { chatWorkSettled, openDiscussion, postFromWeb } from "@/lib/crm/chat";
import { CrmError } from "@/lib/crm/errors";
import { scopesForRole } from "@/lib/crm/scopes";
import { addTaskParticipants, createTask } from "@/lib/crm/tasks";
import type { UserActor, WorkspaceRole } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { setLiveTesting } from "@/lib/docs/live/broadcast";
import { resetStorageBucketCache } from "@/lib/storage";
import { claimJob, pairMac } from "./agent-helpers";
import { createUser, resetDatabase } from "./helpers";

const SUPABASE = "https://project.supabase.test";
const BUCKET = "email-attachments";
const PROVENANCE = { operation: "test", source: "web" } as const;

const objects = new Map<string, { bytes: Uint8Array; type: string }>();

const storageFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url === `${SUPABASE}/storage/v1/bucket`) return Response.json({ name: BUCKET });
  const uploadSign = url.match(/\/storage\/v1\/object\/upload\/sign\/email-attachments\/(.+)$/);
  if (uploadSign) return Response.json({ url: `/object/upload/sign/${BUCKET}/${uploadSign[1]}?token=up` });
  const sign = url.match(/\/storage\/v1\/object\/sign\/email-attachments\/(.+)$/);
  if (sign && method === "POST") return Response.json({ signedURL: `/object/sign/${BUCKET}/${sign[1]}?token=down` });
  const object = url.match(/\/storage\/v1\/object\/email-attachments\/(.+)$/);
  if (object && (method === "HEAD" || method === "GET")) {
    const stored = objects.get(decodeURIComponent(object[1]));
    if (!stored) return new Response(null, { status: 400 });
    return method === "HEAD"
      ? new Response(null, { status: 200, headers: { "content-length": String(stored.bytes.byteLength), "content-type": stored.type } })
      : new Response(Buffer.from(stored.bytes));
  }
  throw new Error(`Unexpected ${method} ${url}`);
};

async function sql<T extends Record<string, unknown>>(text: string, values: unknown[] = []) {
  return (await getAdminPool().query<T>(text, values)).rows;
}

async function join(user: UserActor, workspace: UserActor, role: WorkspaceRole): Promise<UserActor> {
  await sql("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [workspace.workspaceId, user.userId, role]);
  return { ...user, workspaceId: workspace.workspaceId, workspaceName: workspace.workspaceName, role, scopes: scopesForRole(role) };
}

async function attach(actor: UserActor, taskId: string, body: string, files: { name: string; type: string; bytes: Uint8Array }[]) {
  const { conversationId } = await openDiscussion(actor, { kind: "task", id: taskId });
  const prepared = await prepareChatUpload(
    actor,
    conversationId,
    files.map((file) => ({ name: file.name, size: file.bytes.byteLength, contentType: file.type, width: file.type.startsWith("image/") ? 800 : undefined, height: file.type.startsWith("image/") ? 600 : undefined })),
  );
  prepared.forEach((file, index) => objects.set(`team-chat/${conversationId}/${file.id}`, { bytes: files[index].bytes, type: files[index].type }));
  const post = await postFromWeb(actor, { conversationId, body, format: "markdown", clientKey: randomUUID(), attachmentIds: prepared.map((file) => file.id) });
  await chatWorkSettled();
  return { conversationId, ids: prepared.map((file) => file.id), post };
}

async function userRows(taskId: string) {
  return sql<{ content: string; page_context: string | null; files: { id: string; name: string; discussionId?: string }[] | null; model: string | null; steering: string | null }>(
    `select m.content, m.page_context, m.files, m.model, m.steering from crm.assistant_messages m
     join crm.assistant_conversations c on c.id = m.conversation_id where c.task_id = $1 and m.role = 'user' order by m.seq`,
    [taskId],
  );
}

const longText = Array.from({ length: 4_000 }, (_, index) => `Clause ${index}: the supplier keeps the pricing agreed in March.`).join("\n");

before(async () => {
  await resetDatabase();
});

after(async () => {
  await getPool().end();
});

describe("files in a task's discussion reach Orbit Agent whole", () => {
  let mark: UserActor;
  let sam: UserActor;
  let olly: UserActor;
  let auth: AuthenticatedCompanion;
  let original: typeof fetch;

  before(async () => {
    mark = await createUser("files-mark@orbit.test", "Mark Ridgeon");
    sam = await join(await createUser("files-sam@orbit.test", "Sam Taylor"), mark, "member");
    olly = await join(await createUser("files-olly@orbit.test", "Olly Other"), mark, "member");
    auth = (await pairMac(mark)).auth;
  });

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test";
    resetStorageBucketCache();
    original = globalThis.fetch;
    globalThis.fetch = storageFetch;
    setLiveTesting({ batch: async () => undefined });
  });

  afterEach(async () => {
    await chatWorkSettled();
    await sql("update crm.ai_companion_jobs set status = 'cancelled', finished_at = now() where status in ('queued', 'running')");
    globalThis.fetch = original;
    setLiveTesting(null);
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("starts a run with the files posted in the discussion: listed with ids, sent to the Mac whole, images as images", async () => {
    const created = (await createTask(mark, { title: "Check the Halden contract" }, { provenance: PROVENANCE })).body.task;
    await addTaskParticipants(mark, created.id, [sam.userId]);
    const contract = await attach(sam, created.id, "", [{ name: "Contract.txt", type: "text/plain", bytes: new TextEncoder().encode(longText) }]);
    const mention = await attach(mark, created.id, `${AGENT_MENTION_TOKEN} check this against the contract`, [{ name: "Screenshot.png", type: "image/png", bytes: new Uint8Array([1, 2, 3]) }]);
    const [request] = await userRows(created.id);
    assert.match(request.page_context ?? "", new RegExp(`Sam Taylor, [^\\n]*: \\n  File: Contract\\.txt \\(text/plain, chat file id ${contract.ids[0]}\\)`));
    assert.deepEqual(
      (request.files ?? []).map((file) => [file.id, file.discussionId]).sort(),
      [
        [contract.ids[0], contract.conversationId],
        [mention.ids[0], mention.conversationId],
      ].sort(),
    );

    const work = await claimJob(auth);
    const input = await work.open();
    const sent = input.messages.at(-1)!;
    assert.deepEqual(sent.images.map((image) => image.name), ["Screenshot.png"]);
    assert.deepEqual(sent.files?.map((file) => file.name), ["Contract.txt"]);
    assert.match(sent.files![0].url, new RegExp(`team-chat/${contract.conversationId}/${contract.ids[0]}\\?token=down$`));
    assert.match(input.messages.map((message) => message.text).join("\n"), /attached in the task's discussion\. Read all of its text with read_chat_file/);
    await stopTaskRun(mark, created.id);
  });

  it("reads every character of a discussion file, only for people who can see the task", async () => {
    const created = (await createTask(mark, { title: "Read the supplier terms" }, { provenance: PROVENANCE })).body.task;
    await addTaskParticipants(mark, created.id, [sam.userId]);
    const { ids } = await attach(sam, created.id, "Terms attached", [{ name: "Terms.txt", type: "text/plain", bytes: new TextEncoder().encode(longText) }]);
    let text = "";
    for (let offset: number | null = 0; offset !== null; ) {
      const part = await readChatFile(mark, ids[0], offset);
      text += part.text;
      offset = part.nextOffset;
    }
    assert.equal(text, longText);
    const listed = await readTaskDiscussion(mark, { taskId: created.id });
    assert.deepEqual(listed.messages?.[0].attachments, [{ id: ids[0], name: "Terms.txt", type: "text/plain", size: longText.length }]);
    await assert.rejects(readChatFile(olly, ids[0]), (error: unknown) => error instanceof CrmError && error.status === 404);
  });

  it("never stops a sparse spreadsheet short of what was asked for, so a partial read is never taken for the whole file", async () => {
    const empty = Array.from({ length: 60 }, (_, cell) => `<c r="B${cell}"/>`).join("");
    const rows = Array.from({ length: 3_000 }, (_, row) => `<row r="${row + 1}"><c r="A${row}" t="inlineStr"><is><t>Lead ${row}</t></is></c>${empty.replace(/<c r="B\d+"\/>/g, '<c r="B1" t="inlineStr"><is><t></t></is></c>')}<c r="Z${row}" t="inlineStr"><is><t>Owner ${row}</t></is></c></row>`).join("");
    const xlsx = zipSync({ "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Leads"/></sheets></workbook>'), "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`) });
    const type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const whole = await readAttachmentText(xlsx, "Leads.xlsx", type, 10_000_000);
    assert.ok(whole && whole.length > 30_000 && whole.endsWith("Owner 2999"));
    const part = await readAttachmentText(xlsx, "Leads.xlsx", type, 20_001);
    assert.equal(part?.length, 20_001);
    assert.ok(whole.startsWith(part!));
  });

  it("reads a file past two million characters to its last character", async () => {
    const created = (await createTask(mark, { title: "Read the full export" }, { provenance: PROVENANCE })).body.task;
    const huge = Array.from({ length: 40_000 }, (_, index) => `Row ${index}: lead, Halden Group, qualified, called back in March about pricing.`).join("\n");
    assert.ok(huge.length > 2_500_000);
    const { ids } = await attach(mark, created.id, "Export", [{ name: "Export.txt", type: "text/plain", bytes: new TextEncoder().encode(huge) }]);
    let text = "";
    for (let offset: number | null = 0; offset !== null; ) {
      const part = await readChatFile(mark, ids[0], offset);
      text += part.text;
      offset = part.nextOffset;
    }
    assert.equal(text, huge);
  });

  it("sends only files the person can still see, from where they really live, once each, and past the image budget as files", async () => {
    const created = (await createTask(mark, { title: "Sort the site photos" }, { provenance: PROVENANCE })).body.task;
    await addTaskParticipants(mark, created.id, [sam.userId]);
    const photos = await attach(sam, created.id, "Photos", Array.from({ length: 9 }, (_, index) => ({ name: `Site ${index}.png`, type: "image/png", bytes: new Uint8Array([index + 1]) })));
    const gone = await attach(sam, created.id, "Old plan", [{ name: "Plan.txt", type: "text/plain", bytes: new TextEncoder().encode("old") }]);
    await sql("update crm.chat_messages set deleted_at = now() where id = $1", [gone.post.message.id]);
    const listed = [
      ...photos.ids.map((id, index) => ({ id, name: `Site ${index}.png`, contentType: "image/png", size: 1, discussionId: photos.conversationId })),
      { id: photos.ids[0], name: "Site 0.png", contentType: "image/png", size: 1, discussionId: photos.conversationId },
      { id: gone.ids[0], name: "Plan.txt", contentType: "text/plain", size: 3, discussionId: gone.conversationId },
    ];
    const sent = await withActor(mark, (db) => companionFiles((ids) => visibleDiscussionFiles(db, ids), listed, 60));
    assert.equal(sent.images.length, 8);
    assert.deepEqual(sent.files.map((file) => file.name), ["Site 0.png"], "the newest images go inline");
    const forged = await withActor(mark, (db) => companionFiles((ids) => visibleDiscussionFiles(db, ids), [{ ...listed[1], discussionId: "../chat-files" }], 60));
    assert.match(forged.images[0].url, new RegExp(`team-chat/${photos.conversationId}/${photos.ids[1]}\\?token=down$`));
    assert.deepEqual(await withActor(olly, (db) => companionFiles((ids) => visibleDiscussionFiles(db, ids), listed, 60)), { images: [], files: [] });
  });

  it("passes a running agent the files on a mention, and file ids on other comments", async () => {
    const created = (await createTask(mark, { title: "Update the rate card" }, { provenance: PROVENANCE })).body.task;
    await addTaskParticipants(mark, created.id, [sam.userId]);
    await handTaskToAgent(mark, created.id);
    const work = await claimJob(auth);
    const input = await work.open();
    await work.post({ kind: "session", sessionId: `session-${created.id}`, through: input.through });
    const mentioned = await attach(mark, created.id, `${AGENT_MENTION_TOKEN} use these rates`, [{ name: "Rates.csv", type: "text/csv", bytes: new TextEncoder().encode("role,rate\nlead,900") }]);
    const noted = await attach(sam, created.id, "", [{ name: "Old rates.csv", type: "text/csv", bytes: new TextEncoder().encode("role,rate\nlead,800") }]);
    const rows = await userRows(created.id);
    const note = rows.find((row) => row.model === RUN_UPDATE_MODEL);
    assert.match(note?.page_context ?? "", new RegExp(`File: Old rates\\.csv \\(text/csv, chat file id ${noted.ids[0]}, read it with read_chat_file\\)`));
    const steers = await companionSteers(auth, work.job.id);
    const steer = steers.find((item) => item.text.includes("use these rates"));
    assert.deepEqual(steer?.files?.map((file) => file.name), ["Rates.csv"]);
    assert.match(steer?.text ?? "", new RegExp(`chat file id ${mentioned.ids[0]}`));
    await stopTaskRun(mark, created.id);
  });
});
