import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { extractText, getDocumentProxy } from "unpdf";
import { getProposalAnalytics } from "@/lib/analytics/proposals";
import { needsEmailConfirm } from "@/lib/assistant/email-policy";
import { describeAction, recordNames, runTool } from "@/lib/assistant/tools";
import { saveBusinessDetails } from "@/lib/crm/business-details";
import { createCompany } from "@/lib/crm/companies";
import { createContact, updateContact } from "@/lib/crm/contacts";
import { searchMentions } from "@/lib/crm/mention-search";
import { createOpportunity, listOpportunities, listPipeline } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import type { Actor, UserActor } from "@/lib/crm/types";
import { createWorkspace } from "@/lib/crm/workspaces";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { openDailyNote } from "@/lib/docs/daily-notes";
import { staticLines } from "@/lib/docs/editor/static";
import { archiveDoc, createDoc, saveDoc, shareDoc } from "@/lib/docs/store";
import { AGREEMENT_BYTES_MAX, agreementWording } from "@/lib/proposals/agreement";
import { createTemplate, updateTemplate } from "@/lib/proposals/catalogue";
import {
  countersignDocument,
  createAgreement,
  createDocument,
  documentFile,
  getDocument,
  listDocuments,
  reviseDocument,
  sendDocument,
  updateDocument,
  withdrawDocument,
} from "@/lib/proposals/documents";
import { AGREEMENT_KINDS } from "@/lib/proposals/model";
import { encodePng } from "@/lib/proposals/png";
import { clientSign, openDocument, publicFile, recordReading } from "@/lib/proposals/public";
import { addStep } from "@/lib/proposals/steps";
import { runWorkflowTick } from "@/lib/workflows/engine";
import { createWorkflow, listNotifications, listRuns, saveWorkflow, setWorkflowStatus } from "@/lib/workflows/store";
import { createCrmMcpServer } from "@/server/mcp/server";
import { createAgent, createUser, resetDatabase, useServerlessPool } from "./helpers";

const WORDING = [
  "This agreement is between **{{workspace.name}}** and **{{company.name}}**, and is signed by {{contact.name}}.",
  "",
  "## 1. Services",
  "",
  "1. Eclipse provides the services below.",
  "   1. Monthly, from January.",
  "   2. In writing.",
  "2. Either side can ask for a change.",
  "",
  "| Service | Monthly fee |",
  "| :-- | --: |",
  "| Monthly strategy | £2,500 |",
  "| Content programme | £1,500 |",
  "",
  "Contact: @[Dana Whitfield](contact:11111111-2222-4333-8444-555555555555).",
].join("\n");

const CLAUSES = [
  WORDING,
  "2.1 The Supplier shall:\n\n    (a) provide the Services;\n    (b) comply with the law;\n\n    (c) keep records.",
  "2.2 The Client shall:\n\n\t(a) pay on time;\n\t(b) give notice.",
  "3. Term\n\n        (i) starts in January;\n        (ii) ends in June.",
  "- Bank details\n\n  ```\n  ACC 12345678\n  SORT 00-00-00\n  ```",
  "> Quoted *term*.\n> Carried on.\n>\n>     Indented one\n>     Indented two",
  "| Item | Setup | Monthly |\n| :-- | --: | --: |\n| Strategy |  | £2,500 |\n| Audit | £900 |  |",
  "|  | 2026 | 2027 |\n| - | - | - |\n| Fee | £1 | £2 |",
  "- [x] Agreed\n- [ ] To follow",
  "```\nPO 1234\nPO 5678\n```",
  "See [our terms](https://eclipse.test/terms) or <https://eclipse.test>. **£2,500** a month, if x < 5 and y > 3.",
].join("\n\n");

function tokenOf(url: string) {
  return url.split("/p/")[1];
}

async function read(buffer: Buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractText(pdf, { mergePages: false });
  return { pages: pdf.numPages, text: text.map((page) => page.replace(/\s+/g, " ")) };
}

async function connect(actor: Actor) {
  const server = createCrmMcpServer(actor);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "agreements-check", version: "1.0.0" });
  await client.connect(clientSide);
  return {
    names: async () => (await client.listTools()).tools.map((tool) => tool.name),
    call: async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      const text = result.content[0]?.text ?? "";
      return { error: result.isError ? text : null, value: result.isError ? null : (JSON.parse(text) as Record<string, unknown>) };
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("agreement wording", () => {
  const values = { "contact.name": "Dana Whitfield", "contact.jobTitle": "Founder | Speaker", "company.name": "Northwind", "contact.email": "" };

  it("keeps the doc's text, filling fields and turning mentions into names", () => {
    const { doc, missing, placeholders } = agreementWording("# Terms\n\n{{contact.name}} of {{ company.name }}, with @[Sam Okoro](member:11111111-2222-4333-8444-555555555555).\n\n- [ ] One\n- [x] Two\n\n[A link](https://example.com)", values);
    assert.equal(doc, "# Terms\n\nDana Whitfield of Northwind, with Sam Okoro.\n\n- [ ] One\n- [x] Two\n\n[A link](https://example.com)");
    assert.deepEqual(missing, []);
    assert.deepEqual(placeholders, []);
  });

  it("finds everything still to replace", () => {
    const { missing, placeholders } = agreementWording("Fee: [●] for [the services], see [[Rate card]] and [[Rate card]], {{contact.email}}, {{Client Name}}, {{client-ref}} and [1] month.", values);
    assert.deepEqual(missing, ["contact.email"]);
    assert.deepEqual(placeholders, ["[[Rate card]]", "[●]", "[the services]", "{{Client Name}}", "{{client-ref}}", "[1]"]);
  });

  it("stops at anything the client's page and the PDF would show differently", () => {
    const leftOver = (content: string) => agreementWording(content, values).placeholders;
    assert.deepEqual(leftOver("One.\n\n<!-- cut clause two\n\nTwo."), ["<!--"]);
    assert.deepEqual(leftOver("<Date>\n\n<Client name> pays."), ["<Date>", "<Client name>"]);
    assert.deepEqual(leftOver("![Logo](https://example.com/logo.png)"), ["![Logo](https://example.com/logo.png)"]);
    assert.deepEqual(leftOver("[Acme Ltd](“Acme”) and [clause 2](#clause-2)"), ["[Acme Ltd](“Acme”)", "[clause 2](#clause-2)"]);
    assert.deepEqual(leftOver("[{{company.name}}](“Client”), [{{contact.name}}] and [terms](https://exam%ple.com)"), ["[{{company.name}}](“Client”)", "[{{contact.name}}]", "[terms](https://exam%ple.com)"]);
    assert.deepEqual(leftOver("[site](https://{{contact.name}}) and [mail](mailto:{{contact.name}})"), ["[site](https://{{contact.name}})", "[mail](mailto:{{contact.name}})"]);
    assert.deepEqual(agreementWording("[our site]({{company.website}})", { "company.website": "https://northwind.test" }).placeholders, []);
    assert.deepEqual(leftOver("If x < 5 and y > 3, within <30 days, see <https://example.com>, <dana@northwind.test>, [us](mailto:hi@example.com) and [terms](https://example.com)."), []);
  });

  it("drops hidden comments and keeps a value from breaking a table", () => {
    const { doc, placeholders } = agreementWording("Before <!-- ask Sam about [this] --> after\n\n| Title |\n| - |\n| {{contact.jobTitle}} |\n\n{{contact.jobTitle}}", values);
    assert.equal(doc, "Before  after\n\n| Title |\n| - |\n| Founder \\| Speaker |\n\nFounder | Speaker");
    assert.deepEqual(placeholders, []);
  });
});

describe("agreements", () => {
  let owner: UserActor;
  let member: UserActor;
  let companyId: string;
  let danaId: string;
  let outsiderId: string;
  let ndaTemplateId: string;
  let proposalTemplateId: string;

  async function draftFrom(content: string, input: { title?: string; shared?: boolean; contactId?: string } = {}) {
    const doc = await createDoc(owner, { title: input.title ?? "Consultancy agreement", content, shared: input.shared });
    return { doc, id: await createAgreement(owner, { docId: doc.id, contactId: input.contactId ?? danaId }) };
  }

  async function personOnTheirOwn(firstName: string) {
    return (await createContact(owner, { firstName, lastName: "Solo", email: `${firstName.toLowerCase()}@solo.test` })).body.contact.id;
  }

  before(async () => {
    process.env.SITE_URL = "https://orbit.test";
    await resetDatabase();
    owner = await createUser("mark@agree.test", "Mark Ridgeon");
    await saveBusinessDetails(owner, { name: "Eclipse" }, { operation: "agreement_test", source: "web" });
    companyId = (await createCompany(owner, { name: "Northwind", domain: "northwind.test" })).body.company.id;
    danaId = (await createContact(owner, { firstName: "Dana", lastName: "Whitfield", email: "dana@northwind.test", jobTitle: "Procurement", companyId })).body.contact.id;
    const other = (await createCompany(owner, { name: "Other", domain: "other.test" })).body.company.id;
    outsiderId = (await createContact(owner, { firstName: "Olly", email: "olly@other.test", companyId: other })).body.contact.id;
    const admin = getAdminPool();
    const sam = (await admin.query<{ id: string }>("select private.create_local_user('sam@agree.test', 'password-123', 'Sam Colleague') as id")).rows[0].id;
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, sam]);
    member = { ...owner, userId: sam, email: "sam@agree.test", fullName: "Sam Colleague", role: "member", scopes: scopesForRole("member") };
    const proposalTemplate = await createTemplate(owner, { starter: "proposal" });
    await updateTemplate(owner, proposalTemplate.id, { status: "active" });
    proposalTemplateId = proposalTemplate.id;
    const template = await createTemplate(owner, { starter: "mutual-nda" });
    await updateTemplate(owner, template.id, { status: "active", settings: { ...template.settings, accent: "#123456", validDays: 14 } });
    ndaTemplateId = template.id;
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("carries the workspace's logo whichever template was edited last", async () => {
    const logo = `data:image/png;base64,${encodePng({ width: 2, height: 1, rgba: new Uint8Array([0, 0, 0, 0, 250, 250, 250, 255]) }).toString("base64")}`;
    const { id } = await draftFrom("Between {{workspace.name}} and {{contact.name}}.");
    assert.equal((await getDocument(owner, id)).preview.logo, null);
    await saveBusinessDetails(owner, { name: "Eclipse", logo }, { operation: "agreement_test", source: "web" });
    for (const templateId of [proposalTemplateId, ndaTemplateId]) {
      await updateTemplate(owner, templateId, { status: "active" });
      assert.equal((await getDocument(owner, (await draftFrom("Between {{workspace.name}} and {{contact.name}}.")).id)).preview.logo, logo);
    }
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    assert.equal((await openDocument(token, { track: false }))!.content.logo, logo);
    await saveBusinessDetails(owner, { name: "Eclipse", logo: null }, { operation: "agreement_test", source: "web" });
  });

  it("is signed by someone with no company, in their own name", async () => {
    const riley = await personOnTheirOwn("Riley");
    const { id } = await draftFrom("Between {{workspace.name}} and {{contact.name}}.", { contactId: riley });
    const draft = await getDocument(owner, id);
    assert.deepEqual([draft.companyId, draft.companyName, draft.contactName, draft.missing], [null, null, "Riley Solo", []]);
    assert.ok((await listDocuments(owner, { contactId: riley })).some((item) => item.id === id && item.companyName === null));
    assert.ok((await listDocuments(owner, { kinds: AGREEMENT_KINDS, search: "Riley" })).some((item) => item.id === id));

    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const view = (await openDocument(token, { track: true, ip: "203.0.113.9", userAgent: "Safari" }))!;
    assert.deepEqual([view.content.client.name, view.content.client.company], ["Riley Solo", ""]);
    assert.match((await read((await documentFile(owner, id, "issued")).data)).text.at(-1)!, /For Riley Solo/);
    await clientSign(token, { name: "Riley Solo", signatureText: "Riley Solo", agree: true, hash: view.hash });
    await countersignDocument(owner, id, { signatureText: "Mark Ridgeon" });
    const signed = await getDocument(owner, id);
    assert.deepEqual([signed.status, signed.companyId, signed.signatures.find((item) => item.role === "client")?.company], ["completed", null, null]);
    const executed = (await read((await publicFile(token, "executed")).data)).text.join(" ");
    assert.match(executed, /For Riley Solo/);
    const alerts = (await listNotifications(owner)).filter((note) => note.href === `/agreements/${id}`);
    assert.deepEqual(alerts.map((note) => note.body).sort(), ["Agreement, for the first time.", "Agreement. Ready to countersign."]);
  });

  it("heads the signature with the company they type when Orbit has none", async () => {
    const { id } = await draftFrom("Plain terms.", { contactId: await personOnTheirOwn("Toni") });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    await clientSign(token, { name: "Toni Solo", company: "Toni Solo Studio", signatureText: "Toni Solo", agree: true, hash: (await openDocument(token, { track: false }))!.hash });
    await countersignDocument(owner, id, { signatureText: "Mark Ridgeon" });
    assert.match((await read((await publicFile(token, "executed")).data)).text.join(" "), /For Toni Solo Studio/);
  });

  it("takes the contact's own company, and a draft picks up one added later", async () => {
    const { id: withCompany } = await draftFrom("Terms.");
    assert.equal((await getDocument(owner, withCompany)).companyId, companyId);
    await updateDocument(owner, withCompany, { contactId: outsiderId });
    assert.equal((await getDocument(owner, withCompany)).companyName, "Other");

    const casey = await personOnTheirOwn("Casey");
    const { id } = await draftFrom("Between {{workspace.name}} and {{company.name}}.", { contactId: casey });
    const alone = await getDocument(owner, id);
    assert.deepEqual([alone.missing, alone.preview.doc], [[], "Between Eclipse and Casey Solo."]);
    const unnamed = (await createContact(owner, { email: "unnamed@solo.test" })).body.contact.id;
    assert.deepEqual((await getDocument(owner, (await draftFrom("For {{company.name}}.", { contactId: unnamed })).id)).missing, ["company.name"]);
    const { id: needsMore } = await draftFrom("See {{company.website}}.", { contactId: casey });
    await assert.rejects(() => sendDocument(owner, needsMore, { email: false }), /Fill in \{\{company\.website\}\}/);
    await updateContact(owner, casey, { companyId });
    const joined = await getDocument(owner, id);
    assert.deepEqual([joined.companyId, joined.missing, joined.preview.doc], [companyId, [], "Between Eclipse and Northwind."]);
    assert.ok((await listDocuments(owner, { companyId })).some((item) => item.id === id));
    await sendDocument(owner, id, { email: false });
    await updateContact(owner, casey, { companyId: null });
    assert.equal((await getDocument(owner, id)).companyId, companyId);

    const jo = await personOnTheirOwn("Jo");
    const { id: sentAlone } = await draftFrom("Plain terms.", { contactId: jo });
    await sendDocument(owner, sentAlone, { email: false });
    await updateContact(owner, jo, { companyId });
    assert.equal((await getDocument(owner, sentAlone)).companyId, null);
  });

  it("works the same for an NDA, while a proposal still needs a company", async () => {
    const lee = await personOnTheirOwn("Lee");
    const nda = await createDocument(owner, { templateId: ndaTemplateId, contactId: lee });
    const draft = await getDocument(owner, nda);
    assert.deepEqual([draft.title, draft.companyId], ["NDA with Lee Solo", null]);
    assert.deepEqual(draft.missing, []);
    assert.match(JSON.stringify(draft.preview.blocks), /Lee Solo/);
    assert.match((await sendDocument(owner, nda, { email: false })).url, /\/p\//);
    assert.equal((await getDocument(owner, await createDocument(owner, { templateId: ndaTemplateId, contactId: danaId }))).companyId, companyId);
    await assert.rejects(() => createDocument(owner, { templateId: ndaTemplateId, companyId, contactId: outsiderId }), /isn't at Northwind/);
    await assert.rejects(() => createDocument(owner, { templateId: proposalTemplateId, contactId: lee }), /Choose a company/);
    await assert.rejects(() => createDocument(owner, { templateId: proposalTemplateId, companyId, contactId: lee }), /isn't at Northwind/);
    await assert.rejects(
      () => getAdminPool().query("insert into crm.documents (workspace_id, kind, title, contact_id, owner_id) values ($1, 'proposal', 'No company', $2, $3)", [owner.workspaceId, lee, owner.userId]),
      /documents_company/,
    );
  });

  it("is made from a doc, with the brand and days valid of the latest template and no products", async () => {
    const { doc, id } = await draftFrom(WORDING);
    const draft = await getDocument(owner, id);
    assert.equal(draft.kind, "agreement");
    assert.equal(draft.title, "Consultancy agreement");
    assert.equal(draft.href, `/agreements/${id}`);
    assert.equal(draft.settings.accent, "#123456");
    assert.equal(draft.settings.validDays, 14);
    assert.deepEqual([draft.items, draft.blocks, draft.steps, draft.templateId, draft.opportunityId, draft.missing, draft.placeholders], [[], [], [], null, null, [], []]);
    assert.deepEqual([draft.source?.id, draft.source?.title, draft.source?.shared], [doc.id, "Consultancy agreement", false]);
    assert.equal(
      draft.preview.doc,
      WORDING.replace("{{workspace.name}}", "Eclipse").replace("{{company.name}}", "Northwind").replace("{{contact.name}}", "Dana Whitfield").replace(/@\[Dana Whitfield\]\([^)]+\)/, "Dana Whitfield"),
    );
    assert.match(draft.preview.consent, /you agree to this agreement with Eclipse/);
    await updateDocument(owner, id, { title: "Consultancy, 2027", validUntil: "2099-01-31" });
    assert.deepEqual([(await getDocument(owner, id)).title, (await getDocument(owner, id)).validUntil], ["Consultancy, 2027", "2099-01-31"]);
    await assert.rejects(() => updateDocument(owner, id, { blocks: [] }), /The wording comes from the doc/);
    await assert.rejects(() => updateDocument(owner, id, { items: [] }), /no products or prices/);
    await assert.rejects(() => addStep(owner, id, { title: "Kick off" }), /no next steps/);
  });

  it("needs a doc the person can open, and a contact", async () => {
    const doc = await createDoc(owner, { title: "Mine", content: "Text" });
    await assert.rejects(() => createAgreement(owner, { contactId: danaId }), /Choose a doc/);
    await assert.rejects(() => createAgreement(owner, { docId: doc.id }), /Choose a contact/);
    await assert.rejects(() => createAgreement(member, { docId: doc.id, contactId: danaId }), /private to someone else/);
    const daily = (await openDailyNote(owner, "2026-12-31")).page;
    await assert.rejects(() => createAgreement(owner, { docId: daily.id, contactId: danaId }), /not a daily note/);
    const long = await createDoc(owner, { title: "Long", content: "x".repeat(AGREEMENT_BYTES_MAX + 1) });
    await assert.rejects(() => createAgreement(owner, { docId: long.id, contactId: danaId }), /too long/);
    await archiveDoc(owner, doc.id);
    await assert.rejects(() => createAgreement(owner, { docId: doc.id, contactId: danaId }), /archived/);
  });

  it("follows the doc until it's sent, then never changes", async () => {
    const { doc, id } = await draftFrom("First wording.", { shared: true });
    await saveDoc(owner, doc.id, { content: "Second wording for {{company.name}}." });
    assert.equal((await getDocument(owner, id)).preview.doc, "Second wording for Northwind.");
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const sent = (await openDocument(token, { track: false }))!;
    assert.equal(sent.content.doc, "Second wording for Northwind.");

    await saveDoc(owner, doc.id, { content: "Third wording." });
    await shareDoc(owner, doc.id, false);
    await archiveDoc(owner, doc.id);
    const later = (await openDocument(token, { track: false }))!;
    assert.equal(later.content.doc, "Second wording for Northwind.");
    assert.equal(later.hash, sent.hash);
    assert.equal((await getDocument(member, id)).version?.content.doc, "Second wording for Northwind.");

    await reviseDocument(owner, id);
    assert.equal((await openDocument(token, { track: false }))!.content.doc, "Second wording for Northwind.");
    assert.equal((await getDocument(owner, id)).preview.doc, "Third wording.");
    assert.equal(tokenOf((await sendDocument(owner, id, { email: false })).url), token);
    assert.equal((await openDocument(token, { track: false }))!.content.doc, "Third wording.");

    await withdrawDocument(owner, id);
    const closed = (await openDocument(token, { track: false }))!;
    assert.equal(closed.state, "withdrawn");
    assert.equal(closed.content.doc, undefined);
    assert.ok(!JSON.stringify(closed).includes("wording"));
  });

  it("shows none of a private doc to anyone else until it's sent", async () => {
    const secret = "The secret day rate is 1,234.";
    const { doc, id } = await draftFrom(secret);
    const seen = await getDocument(member, id);
    assert.equal(seen.source, null);
    assert.equal(seen.preview.doc, undefined);
    const told = await runTool(member, "get_proposal", { id });
    assert.ok(!JSON.stringify(told).includes("day rate"));
    const agent = (await createAgent(owner.workspaceId, ["crm:read", "docs:read", "opportunities:write"], "Bot")).actor;
    assert.ok(!JSON.stringify(await getDocument(agent, id)).includes("day rate"));
    await assert.rejects(() => sendDocument(member, id, { email: false }), /can't open this doc/);

    await shareDoc(owner, doc.id, true);
    assert.equal((await getDocument(member, id)).preview.doc, secret);
    const noDocs = (await createAgent(owner.workspaceId, ["crm:read", "opportunities:write"], "No docs")).actor;
    assert.equal((await getDocument(noDocs, id)).source, null);
    await assert.rejects(() => createAgreement(noDocs, { docId: doc.id, contactId: danaId, ownerId: owner.userId }), /docs:read/);
  });

  it("won't send with anything left to replace, or nothing to sign", async () => {
    for (const [content, message] of [
      ["Fee: [●]", /Replace \[●\] with/],
      ["For [client name]", /Replace \[client name\]/],
      ["See [[Rate card]]", /Replace \[\[Rate card\]\]/],
      ["Until {{contact.phone}}", /Fill in \{\{contact\.phone\}\}/],
      ["Keep this.\n\n<!-- and this", /Replace <!--/],
      ["Uptime ≥ 99.9%, 良い", /Replace ≥, 良, い/],
      ["  \n", /This doc is empty/],
    ] as const) {
      const { id } = await draftFrom(content);
      await assert.rejects(() => sendDocument(owner, id, { email: false }), message);
      assert.equal((await getDocument(owner, id)).status, "draft");
    }
  });

  it("says when its doc is gone", async () => {
    const { doc, id } = await draftFrom("Short terms.");
    assert.equal((await getDocument(owner, id)).sourceMissing, null);
    await getAdminPool().query("delete from crm.pages where id = $1", [doc.id]);
    const draft = await getDocument(owner, id);
    assert.deepEqual([draft.source, draft.sourceMissing, draft.preview.doc], [null, "This doc was deleted", undefined]);
    await assert.rejects(() => sendDocument(owner, id, { email: false }), /doc was deleted/);
  });

  it("shows the client the same words as the PDF, and nothing on a link that was replaced", async () => {
    const { id } = await draftFrom(CLAUSES, { title: "Zebra" });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const shown = (await openDocument(token, { track: false }))!.content.doc!;
    const page = staticLines(shown, { maxLines: Number.MAX_SAFE_INTEGER })
      .flatMap((line) => (line.table ? [...line.table.header, ...line.table.rows.flat()].map((cell) => cell.segments) : [line.segments]))
      .map((segments) => segments.map((segment) => ("text" in segment ? segment.text : segment.widget.kind === "bullet" ? `${segment.widget.label ?? ""} ` : "")).join(""))
      .join(" ");
    const pages = (await read((await documentFile(owner, id, "issued")).data)).text;
    const pdf = pages.slice(0, -1).join(" ").replace(/Zebra · Page \d+ of \d+/g, "").replace("Zebra", "");
    const words = (text: string) => text.match(/[\p{L}\p{N}£,.]*[\p{L}\p{N}]/gu) ?? [];
    assert.deepEqual(words(pdf), words(page));

    await reviseDocument(owner, id);
    await updateContact(owner, danaId, { email: "dana.w@northwind.test" });
    const next = tokenOf((await sendDocument(owner, id, { email: false })).url);
    await updateContact(owner, danaId, { email: "dana@northwind.test" });
    assert.notEqual(next, token);
    assert.ok(!JSON.stringify(await openDocument(token, { track: false })).includes("Monthly strategy"));
  });

  it("is signed by the client, countersigned, and kept as one numbered PDF", async () => {
    const long = `${WORDING}\n\n${Array.from({ length: 120 }, (_, index) => `${index + 3}. Clause ${index + 3} says what happens next, at some length, so this runs to several pages.`).join("\n")}\n\nLast line of the wording.`;
    const { id } = await draftFrom(long);
    const url = (await sendDocument(owner, id, { email: false })).url;
    const token = tokenOf(url);
    const view = (await openDocument(token, { track: true, ip: "203.0.113.9", userAgent: "Safari" }))!;
    const notes = await listNotifications(owner);
    assert.ok(notes.some((note) => note.title === "Dana Whitfield opened Consultancy agreement" && note.href === `/agreements/${id}`));
    assert.deepEqual(await recordReading(token, { tabs: { Agreement: 40, Proposal: 50 } }), { recorded: true });

    const issued = await read((await documentFile(owner, id, "issued")).data);
    assert.ok(issued.pages > 2);
    assert.match(issued.text[0], /^Consultancy agreement This agreement is between Eclipse and Northwind, and is signed by Dana Whitfield\./);
    assert.match(issued.text[0], /Service Monthly fee Monthly strategy £2,500 Content programme £1,500/);
    assert.ok(!issued.text.join(" ").includes("Updated"));
    assert.match(issued.text.at(-2)!, /Last line of the wording\./);
    assert.match(issued.text.at(-1)!, /Signatures.*you agree to this agreement with Eclipse.*Not signed yet/);
    issued.text.forEach((page, index) => assert.match(page, new RegExp(`Page ${index + 1} of ${issued.pages}`)));

    await clientSign(token, { name: "Dana Whitfield", title: "Procurement", signatureText: "Dana Whitfield", agree: true, hash: view.hash }, { ip: "203.0.113.9" });
    await assert.rejects(() => countersignDocument(member, id, { signatureText: "Sam Colleague" }), /Only the agreement's owner or an admin/);
    assert.equal((await countersignDocument(owner, id, { signatureText: "Mark Ridgeon" })).status, "completed");
    const executed = await read((await publicFile(token, "executed")).data);
    assert.equal(executed.pages, issued.pages + 1);
    assert.deepEqual(
      executed.text.slice(0, issued.pages - 1).map((page) => page.replace(/Page \d+ of \d+/, "")),
      issued.text.slice(0, issued.pages - 1).map((page) => page.replace(/Page \d+ of \d+/, "")),
    );
    assert.match(executed.text.at(-1)!, /Signing certificate.*Client: Dana Whitfield/);
    assert.match(executed.text.at(-1)!, new RegExp(view.hash));
  });

  it("stays out of opportunities, proposal analytics and proposal workflows", async () => {
    const pipeline = await listPipeline(owner);
    const opportunity = await createOpportunity(owner, { name: "Northwind retainer", companyId, stageId: pipeline.stages[0].id });
    const opportunityId = opportunity.body.opportunity.id;
    const analytics = async () => ({ ...(await getProposalAnalytics(owner, { range: "30d" })).data, scope: null });
    const before = await analytics();
    await runWorkflowTick({ budgetMs: 10_000 });
    const workflow = await createWorkflow(owner, { name: "Any signed" });
    await saveWorkflow(owner, workflow.id, {
      definition: {
        ...workflow.definition,
        trigger: { type: "proposal_event", event: "signed" },
        nodes: [{ id: "notify_1", type: "notify", config: { to: "owner", title: "Signed {{proposal.title}}" }, position: { x: 0, y: 0 } }],
        edges: [{ source: "trigger", handle: "out", target: "notify_1" }],
      },
    });
    await setWorkflowStatus(owner, workflow.id, "active");

    const { id } = await draftFrom("Plain terms.");
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    await clientSign(token, { name: "Dana Whitfield", signatureText: "Dana Whitfield", agree: true, hash: (await openDocument(token, { track: false }))!.hash });
    await runWorkflowTick({ budgetMs: 20_000 });

    assert.equal((await listRuns(owner, workflow.id)).length, 0);
    assert.deepEqual(await analytics(), before);
    const after = (await listOpportunities(owner, { companyId })).data;
    assert.deepEqual(after.map((item) => [item.id, item.stageId]), [[opportunityId, pipeline.stages[0].id]]);
    assert.equal((await getDocument(owner, id)).opportunityId, null);
  });

  it("is listed with NDAs and apart from proposals", async () => {
    const nda = await createDocument(owner, { templateId: ndaTemplateId, companyId, contactId: danaId });
    const together = await listDocuments(owner, { kinds: AGREEMENT_KINDS });
    assert.ok(together.some((item) => item.id === nda && item.href === `/agreements/${nda}`));
    assert.ok(together.some((item) => item.kind === "agreement"));
    assert.equal((await listDocuments(owner, { kinds: ["proposal"] })).length, 0);
    const found = await searchMentions(owner, "Consultancy, 2027");
    assert.match(found.find((item) => item.kind === "proposal")?.detail ?? "", /^Agreement · Northwind/);
  });

  it("is made and sent by the assistant, whose card says who will be able to read it", async () => {
    const doc = await createDoc(owner, { title: "Referral agreement", content: "Terms for {{contact.firstName}}, see [our site](https://eclipse.test/terms)." });
    const args = { docId: doc.id, contactId: danaId };
    assert.equal(needsEmailConfirm("create_agreement", args, { requester: ["mark@agree.test"] }), false);
    assert.deepEqual(describeAction("create_agreement", args, await recordNames(owner, [args], ["create_agreement"])), {
      title: "New agreement: Referral agreement",
      lines: ["For Dana Whitfield at Northwind", "From the doc: Referral agreement"],
    });
    const alone = { docId: doc.id, contactId: await personOnTheirOwn("Robin") };
    assert.deepEqual(describeAction("create_agreement", alone, await recordNames(owner, [alone], ["create_agreement"])).lines, ["For Robin Solo", "From the doc: Referral agreement"]);
    const forRobin = (await runTool(owner, "create_agreement", alone)) as { id: string };
    await sendDocument(owner, forRobin.id, { email: false });
    const withdraw = describeAction("withdraw_proposal", { id: forRobin.id }, await recordNames(owner, [{ id: forRobin.id }], ["withdraw_proposal"]));
    assert.ok(withdraw.lines.includes("Client: Robin Solo"));
    const made = (await runTool(owner, "create_agreement", args)) as { id: string; href: string; missing: string[]; placeholders: string[] };
    const id = made.id;
    assert.deepEqual([made.href, made.missing, made.placeholders], [`/agreements/${id}`, [], []]);
    const read = JSON.stringify(await runTool(owner, "get_proposal", { id }));
    assert.match(read, /Terms for Dana, see/);
    const fenced = (await runTool(owner, "get_proposal", { id }, { fence: "0123456789ab" })) as { wording: string };
    assert.match(fenced.wording, /0123456789ab[\s\S]*Terms for Dana, see[\s\S]*0123456789ab/);

    const lines = async () => describeAction("send_proposal", { id }, await recordNames(owner, [{ id }], ["send_proposal"])).lines;
    assert.deepEqual(await lines(), ["To Dana Whitfield (dana@northwind.test)", "Links in it: https://eclipse.test/terms", "Everyone in the workspace will be able to read this."]);
    await shareDoc(owner, doc.id, true);
    assert.deepEqual(await lines(), ["To Dana Whitfield (dana@northwind.test)", "Links in it: https://eclipse.test/terms"]);
  });

  it("is made over MCP from a doc the token can open, and never sent there", async () => {
    const shared = await createDoc(owner, { title: "Shared terms", content: "Shared terms.", shared: true });
    const hidden = await createDoc(owner, { title: "Hidden terms", content: "Hidden terms." });
    const agent = (await createAgent(owner.workspaceId, ["crm:read", "docs:read", "opportunities:write"], "Claude Code")).actor;
    const mcp = await connect(agent);
    try {
      const names = await mcp.names();
      assert.ok(names.includes("create_agreement"));
      assert.ok(!names.includes("send_proposal"));
      const args = { contact_id: danaId, owner_id: owner.userId };
      assert.match((await mcp.call("create_agreement", { ...args, doc_id: hidden.id })).error ?? "", /not_found/);
      const made = await mcp.call("create_agreement", { ...args, doc_id: shared.id });
      const id = made.value?.id as string;
      assert.equal(made.value?.title, "Shared terms");
      const alone = await mcp.call("create_agreement", { doc_id: shared.id, contact_id: await personOnTheirOwn("Ash"), owner_id: owner.userId });
      assert.equal((await mcp.call("get_proposal", { id: alone.value?.id })).value?.companyId, null);
      assert.equal((await mcp.call("get_proposal", { id })).value?.wording, "Shared terms.");
      assert.match((await mcp.call("update_proposal", { id, blocks: [] })).error ?? "", /The wording comes from the doc/);
      const listed = (await mcp.call("list_proposals", { kind: "agreement" })).value?.proposals as { id: string; kind: string }[];
      assert.ok(listed.some((item) => item.id === id) && listed.every((item) => item.kind === "agreement"));
    } finally {
      await mcp.close();
    }
  });

  it("can't take a doc from the person's other workspace", async () => {
    const elsewhere = { ...owner, workspaceId: (await createWorkspace(owner, { name: "Mark Ridgeon" })).id };
    const other = await createDoc(elsewhere, { title: "Other workspace", content: "Other terms.", shared: true });
    await assert.rejects(() => createAgreement(owner, { docId: other.id, contactId: danaId }), { status: 404 });
  });
});
