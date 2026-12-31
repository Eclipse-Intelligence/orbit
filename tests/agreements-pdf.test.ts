import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { degrees, PDFDocument, PDFName, PDFNumber, StandardFonts } from "pdf-lib";
import { extractText, getDocumentProxy } from "unpdf";
import { GET as getPublicPdf } from "@/app/api/p/[token]/pdf/route";
import { describeAction, recordNames, runTool } from "@/lib/assistant/tools";
import { saveBusinessDetails } from "@/lib/crm/business-details";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import type { UserActor } from "@/lib/crm/types";
import { createWorkspace } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createDoc } from "@/lib/docs/store";
import { addKnowledgeFile, archiveKnowledge, type KnowledgeTarget } from "@/lib/knowledge/store";
import { countersignDocument, createAgreement, documentFile, getDocument, reviseDocument, sendDocument, updateDocument, wordingFile } from "@/lib/proposals/documents";
import { agreementPdfs } from "@/lib/proposals/knowledge";
import { ORIGINAL_BYTES_MAX } from "@/lib/proposals/original";
import { clientSign, openDocument, publicFile } from "@/lib/proposals/public";
import { createAgent, createUser, resetDatabase, useServerlessPool } from "./helpers";

const BUCKET = "/storage/v1/object/knowledge/";
const objects = new Map<string, Buffer>();

function storageServer() {
  return createServer((request, response) => {
    const url = request.url ?? "";
    if (url === "/storage/v1/bucket") return response.writeHead(200, { "content-type": "application/json" }).end("{}");
    const path = url.startsWith(BUCKET) ? url.slice(BUCKET.length) : null;
    if (!path) return response.writeHead(404).end();
    if (request.method === "GET") {
      const found = objects.get(path);
      return found ? response.writeHead(200).end(found) : response.writeHead(404).end("Object not found");
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      objects.set(path, Buffer.concat(chunks));
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
}

async function makePdf(lines: string[], shape: (pdf: PDFDocument) => void = () => undefined) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const line of lines) pdf.addPage([612, 792]).drawText(line, { x: 60, y: 700, size: 12, font });
  shape(pdf);
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

async function read(data: Uint8Array) {
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { text } = await extractText(pdf, { mergePages: false });
  return { pages: pdf.numPages, text: text.map((page) => page.replace(/\s+/g, " ")) };
}

const tokenOf = (url: string) => url.split("/p/")[1];

describe("agreements from a PDF", () => {
  let server: Server;
  let owner: UserActor;
  let companyId: string;
  let danaId: string;
  let soloId: string;

  async function keep(name: string, bytes: Uint8Array, target: KnowledgeTarget = { eclipse: true }, contentType = "application/pdf") {
    const { item } = await addKnowledgeFile(owner, target, { name, contentType, bytes, sourceRef: `test:${name}` }, { operation: "agreement_pdf_test" });
    await getAdminPool().query("update crm.knowledge_items set status = 'ready' where id = $1", [item.id]);
    return item.id;
  }

  const pathOf = async (itemId: string) => (await getAdminPool().query<{ file_path: string }>("select file_path from crm.knowledge_items where id = $1", [itemId])).rows[0].file_path;

  before(async () => {
    server = storageServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test";
    process.env.SITE_URL = "https://orbit.test";
    await resetDatabase();
    owner = await createUser("mark@pdf.test", "Mark Ridgeon");
    await saveBusinessDetails(owner, { name: "Eclipse" }, { operation: "agreement_pdf_test", source: "web" });
    companyId = (await createCompany(owner, { name: "Northwind", domain: "northwind.test" })).body.company.id;
    danaId = (await createContact(owner, { firstName: "Dana", lastName: "Whitfield", email: "dana@northwind.test", companyId })).body.contact.id;
    soloId = (await createContact(owner, { firstName: "Riley", lastName: "Solo", email: "riley@solo.test" })).body.contact.id;
  });

  after(async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    await new Promise((resolve) => server.close(resolve));
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("is signed on its own pages, even once the file has gone from Knowledge", async () => {
    const original = await makePdf(["Supplier terms, clause one.", "Clause two, sideways."], (pdf) => pdf.getPage(1).setRotation(degrees(90)));
    const itemId = await keep("Supplier terms.pdf", original);
    const id = await createAgreement(owner, { itemId, contactId: soloId });
    const draft = await getDocument(owner, id);
    assert.deepEqual([draft.title, draft.companyId, draft.missing, draft.placeholders, draft.sourceMissing], ["Supplier terms", null, [], [], null]);
    assert.deepEqual(draft.source, { kind: "pdf", id: itemId, title: "Supplier terms", shared: true, editedAt: null });
    assert.deepEqual([draft.preview.pdf, draft.preview.doc], [{ itemId }, undefined]);
    assert.deepEqual(Buffer.from((await wordingFile(owner, id)).data), original);
    await assert.rejects(() => updateDocument(owner, id, { blocks: [] }), /The wording is the PDF's own/);

    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    objects.delete(await pathOf(itemId));
    await archiveKnowledge(owner, itemId);
    const view = (await openDocument(token, { track: false }))!;
    assert.deepEqual(view.content.pdf, { itemId, pages: 2, sha256: createHash("sha256").update(original).digest("hex") });

    const issued = (await documentFile(owner, id, "issued")).data;
    assert.deepEqual(Buffer.from((await wordingFile(owner, id)).data), issued);
    const shown = await read(issued);
    assert.equal(shown.pages, 3);
    assert.deepEqual(shown.text.slice(0, 2), ["Supplier terms, clause one.", "Clause two, sideways."]);
    assert.match(shown.text[2], /Signatures.*you agree to this agreement with Eclipse.*For Riley Solo.*Supplier terms · Page 3 of 3/);
    const pages = (await PDFDocument.load(issued)).getPages();
    assert.deepEqual(pages.map((page) => [page.getRotation().angle, Math.round(page.getWidth())]), [[0, 612], [90, 612], [0, 595]]);

    await clientSign(token, { name: "Riley Solo", signatureText: "Riley Solo", agree: true, hash: view.hash });
    await countersignDocument(owner, id, { signatureText: "Mark Ridgeon" });
    const executed = await read((await publicFile(token, "executed")).data);
    assert.equal(executed.pages, 4);
    assert.deepEqual(executed.text.slice(0, 2), shown.text.slice(0, 2));
    assert.match(executed.text[2], /Signed .*Page 3 of 4/);
    assert.match(executed.text[3], new RegExp(`Signing certificate.*${view.hash}.*Page 4 of 4`));
  });

  it("shows the client the pages without counting it as a download", async () => {
    const id = await createAgreement(owner, { itemId: await keep("Shown.pdf", await makePdf(["Shown."])), contactId: danaId });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const get = (search: string) => getPublicPdf(new Request(`https://orbit.test/api/p/${token}/pdf${search}`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605.1.15" } }), { params: Promise.resolve({ token }) });
    const downloads = async () => (await getDocument(owner, id)).events.filter((event) => event.type === "downloaded").length;
    const response = await get("?view=1");
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.match((await read(new Uint8Array(await response.arrayBuffer()))).text[0], /Shown\./);
    assert.equal(await downloads(), 0);
    await (await get("")).arrayBuffer();
    assert.equal(await downloads(), 1);
  });

  it("refuses a file it can't sign, and says what to do", async () => {
    const pdf = await makePdf(["Fine."]);
    const locked = await makePdf(["Locked."], (file) => {
      file.context.trailerInfo.Encrypt = file.context.obj({ Filter: "Standard", V: 1, R: 2 });
    });
    const make = (itemId: string) => createAgreement(owner, { itemId, contactId: danaId });
    await assert.rejects(async () => make(await keep("Locked.pdf", locked)), /password-protected/);
    await assert.rejects(async () => make(await keep("Terms.docx", Buffer.from("PK word file"), { eclipse: true }, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")), /Save a Word file as a PDF first/);
    await assert.rejects(async () => make(await keep("Broken.pdf", Buffer.from("%PDF-1.7\nnothing here"))), /Couldn't read this PDF/);
    const short = await makePdf(["Shown.", "Hidden.", "Hidden too."], (file) => file.catalog.Pages().set(PDFName.of("Count"), PDFNumber.of(1)));
    await assert.rejects(async () => make(await keep("Short.pdf", short)), /Couldn't read this PDF/);
    await assert.rejects(async () => make(await keep("Huge.pdf", Buffer.concat([pdf, Buffer.alloc(ORIGINAL_BYTES_MAX)]))), /over 8 MB/);
    const swapped = await keep("Swapped.pdf", pdf);
    const draft = await make(swapped);
    objects.set(await pathOf(swapped), locked);
    assert.deepEqual(Buffer.from((await wordingFile(owner, draft)).data), locked);
    await assert.rejects(() => sendDocument(owner, draft, { email: false }), /password-protected/);

    const gone = await keep("Gone.pdf", pdf);
    objects.delete(await pathOf(gone));
    await assert.rejects(() => make(gone), /Couldn't open Gone from Knowledge/);
    const textOnly = await keep("Text only.pdf", pdf);
    await getAdminPool().query("update crm.knowledge_items set file_path = null where id = $1", [textOnly]);
    await assert.rejects(() => make(textOnly), /Knowledge has no PDF for Text only\. Add the file again/);

    const fine = await keep("Fine.pdf", pdf);
    const doc = await createDoc(owner, { title: "Doc", content: "Text" });
    await assert.rejects(() => createAgreement(owner, { itemId: fine, docId: doc.id, contactId: danaId }), /not both/);
    const agent = (await createAgent(owner.workspaceId, ["crm:read", "docs:read", "opportunities:write"], "Bot")).actor;
    await assert.rejects(() => createAgreement(agent, { itemId: fine, contactId: danaId, ownerId: owner.userId }), /Only a person/);
    const elsewhere = { ...owner, workspaceId: (await createWorkspace(owner, { name: "Mark Ridgeon" })).id };
    const theirs = (await createContact(elsewhere, { firstName: "Ana", email: "ana@elsewhere.test" })).body.contact.id;
    await assert.rejects(() => createAgreement(elsewhere, { itemId: fine, contactId: theirs }), { status: 404 });
  });

  it("can't be sent once its PDF is removed, and is sent again from the same PDF after changes", async () => {
    const itemId = await keep("Retainer.pdf", await makePdf(["Retainer."]));
    const id = await createAgreement(owner, { itemId, contactId: danaId, title: "Retainer, 2027" });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    await reviseDocument(owner, id);
    await updateDocument(owner, id, { title: "Retainer, 2028" });
    assert.equal(tokenOf((await sendDocument(owner, id, { email: false })).url), token);
    assert.deepEqual([(await openDocument(token, { track: false }))!.versionNumber, (await openDocument(token, { track: false }))!.content.title], [2, "Retainer, 2028"]);

    await reviseDocument(owner, id);
    await archiveKnowledge(owner, itemId);
    const draft = await getDocument(owner, id);
    assert.deepEqual([draft.source, draft.sourceMissing, draft.preview.pdf], [null, "This PDF was removed from Knowledge", undefined]);
    await assert.rejects(() => sendDocument(owner, id, { email: false }), /This PDF was removed from Knowledge\. Delete this draft and make a new one/);
  });

  it("is offered from the contact's company, then the business, and never from another company", async () => {
    const pdf = await makePdf(["List."]);
    const other = (await createCompany(owner, { name: "Other", domain: "other.test" })).body.company.id;
    await keep("Listed business.pdf", pdf);
    await keep("Listed Northwind.pdf", pdf, { companyId });
    await keep("Listed other.pdf", pdf, { companyId: other });
    await keep("Listed notes.txt", Buffer.from("Notes"), { eclipse: true }, "text/plain");
    const uploading = await keep("Listed uploading.pdf", pdf);
    await getAdminPool().query("update crm.knowledge_items set status = 'pending' where id = $1", [uploading]);
    const scan = await keep("Listed scan.pdf", pdf);
    await getAdminPool().query("update crm.knowledge_items set status = 'failed' where id = $1", [scan]);
    const names = async (input: { query: string; companyId: string | null }) => (await agreementPdfs(owner, input)).map((item) => `${item.title}, ${item.place}`);
    assert.deepEqual(await names({ query: "listed", companyId }), ["Listed Northwind, Northwind", `Listed scan, ${owner.workspaceName}`, `Listed business, ${owner.workspaceName}`]);
    assert.deepEqual(await names({ query: "listed", companyId: null }), [`Listed scan, ${owner.workspaceName}`, `Listed business, ${owner.workspaceName}`]);
    assert.deepEqual(await names({ query: "100%", companyId }), []);
  });

  it("is made and read by the assistant", async () => {
    const itemId = await keep("Referral terms.pdf", await makePdf(["Referral."]));
    const args = { itemId, contactId: soloId };
    assert.deepEqual(describeAction("create_agreement", args, await recordNames(owner, [args], ["create_agreement"])), {
      title: "New agreement: Referral terms",
      lines: ["For Riley Solo", "From the PDF: Referral terms"],
    });
    const made = (await runTool(owner, "create_agreement", args)) as { id: string; href: string; missing: string[] };
    assert.deepEqual([made.href, made.missing], [`/agreements/${made.id}`, []]);
    const seen = (await runTool(owner, "get_proposal", { id: made.id })) as { pdf: { itemId: string }; source: { kind: string }; wording?: string };
    assert.deepEqual([seen.pdf.itemId, seen.source.kind, seen.wording], [itemId, "pdf", undefined]);
    assert.deepEqual(describeAction("send_proposal", { id: made.id }, await recordNames(owner, [{ id: made.id }], ["send_proposal"])).lines, ["To Riley Solo (riley@solo.test)"]);
  });
});
