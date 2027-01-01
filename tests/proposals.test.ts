import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { saveBusinessDetails } from "@/lib/crm/business-details";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { createOpportunity, listOpportunities, listPipeline } from "@/lib/crm/opportunities";
import { withActor } from "@/lib/crm/context";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createProduct, createTemplate, getTemplate, listProducts, updateProduct, updateTemplate } from "@/lib/proposals/catalogue";
import {
  countersignDocument,
  createDocument,
  documentFile,
  getDocument,
  listDocuments,
  reviseDocument,
  sendDocument,
  updateDocument,
} from "@/lib/proposals/documents";
import { fieldValues, renderBlocks, tabsOf, totalLabel, totalsOf } from "@/lib/proposals/model";
import { decodePng, encodePng } from "@/lib/proposals/png";
import { clientDecline, clientSign, clientStep, openDocument, publicFile, publicKnowledgeFile, recordReading } from "@/lib/proposals/public";
import { describeAction, recordNames, runTool } from "@/lib/assistant/tools";
import { copyProposalImage } from "@/lib/proposals/media";
import { addStep, moveStep, removeStep, updateStep } from "@/lib/proposals/steps";
import { addKnowledgeText } from "@/lib/knowledge/store";
import { saveBookingPage } from "@/lib/booking/pages";
import { DEFAULT_WEEKLY_HOURS } from "@/lib/booking/rules";
import { GET as getFile } from "@/app/api/p/[token]/files/[itemId]/route";
import { GET as getPdf } from "@/app/api/p/[token]/pdf/route";
import { POST as postReading } from "@/app/api/p/[token]/reading/route";
import { isLinkBot } from "@/lib/link-bots";
import { runWorkflowTick } from "@/lib/workflows/engine";
import { createWorkflow, listNotifications, listRuns, saveWorkflow, setWorkflowStatus } from "@/lib/workflows/store";
import { removeMember } from "@/lib/crm/team";
import { createUser, resetDatabase } from "./helpers";

function tokenOf(url: string) {
  return url.split("/p/")[1];
}

describe("proposals", () => {
  let owner: UserActor;
  let member: UserActor;
  let pulseId: string;
  let andrewId: string;
  let outsiderId: string;
  let pilotId: string;
  let proId: string;
  let proposalTemplateId: string;
  let ndaTemplateId: string;

  before(async () => {
    process.env.SITE_URL = "https://orbit.test";
    await resetDatabase();
    owner = await createUser("mark@props.test", "Mark Ridgeon");
    await saveBusinessDetails(owner, { name: "Eclipse" }, { operation: "proposal_test", source: "web" });
    pulseId = (await createCompany(owner, { name: "Pulse", domain: "pulse.test" })).body.company.id;
    andrewId = (await createContact(owner, { firstName: "Andrew", lastName: "Sanaghan", email: "andrew@pulse.test", jobTitle: "MD", companyId: pulseId })).body.contact.id;
    const other = (await createCompany(owner, { name: "Other", domain: "other.test" })).body.company.id;
    outsiderId = (await createContact(owner, { firstName: "Olly", email: "olly@other.test", companyId: other })).body.contact.id;
    const admin = getAdminPool();
    const sam = (await admin.query<{ id: string }>("select private.create_local_user('sam@props.test', 'password-123', 'Sam Colleague') as id")).rows[0].id;
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, sam]);
    member = { ...owner, userId: sam, email: "sam@props.test", fullName: "Sam Colleague", role: "member", scopes: scopesForRole("member") };
  });

  after(async () => {
    await getPool().end();
  });

  it("keeps products with prices in pounds and dollars", async () => {
    await assert.rejects(() => createProduct(owner, { name: "Nothing", billing: "monthly" }), /Add a price/);
    pilotId = (await createProduct(owner, { name: "Agency Pilot", description: "Three months of AI visibility work.", priceGbp: "2,500", priceUsd: 3200, billing: "one_off" })).id;
    proId = (await createProduct(owner, { name: "Pro", description: "Monthly plan.", priceGbp: 900, billing: "monthly" })).id;
    const updated = await updateProduct(owner, proId, { description: "Monthly plan with reporting." });
    assert.equal(updated.priceGbp, 900);
    assert.deepEqual((await listProducts(owner)).map((product) => product.name), ["Agency Pilot", "Pro"]);
  });

  it("fills fields and totals", () => {
    const items = [
      { productId: null, name: "A", description: "", billing: "one_off" as const, unitPrice: 2500, quantity: 1 },
      { productId: null, name: "B", description: "", billing: "monthly" as const, unitPrice: 900, quantity: 2 },
    ];
    assert.equal(totalLabel(totalsOf(items), "GBP"), "£2,500 one-off and £1,800 a month");
    const values = fieldValues({
      company: { name: "Pulse", domain: null, website: null },
      contact: { name: "Andrew Sanaghan", firstName: "Andrew", lastName: "Sanaghan", jobTitle: null, email: "a@p.test" },
      sender: { name: "Mark", email: "m@e.test" },
      workspace: { name: "Eclipse" },
      proposal: { title: "Pilot", currency: "GBP", validUntil: "2026-11-20", items },
    });
    const rendered = renderBlocks([{ id: "b1", type: "section", heading: "Hi {{contact.firstName}}", body: "{{contact.jobTitle}} at {{company.name}}, until {{proposal.validUntil}}" }], values);
    assert.equal((rendered.blocks[0] as { heading: string }).heading, "Hi Andrew");
    assert.deepEqual(rendered.missing, ["contact.jobTitle"]);
    const prototype = renderBlocks([{ id: "b2", type: "section", heading: "{{constructor}}", body: "{{__proto__}} {{toString}} {{hasOwnProperty}}" }], values);
    assert.equal((prototype.blocks[0] as { heading: string }).heading, "[constructor]");
    assert.equal((prototype.blocks[0] as { body: string }).body, "[__proto__] [toString] [hasOwnProperty]");
    assert.deepEqual(prototype.missing, ["constructor", "__proto__", "toString", "hasOwnProperty"]);
  });

  it("only uses active templates, and needs a company and someone from it", async () => {
    const template = await createTemplate(owner, { starter: "proposal" });
    proposalTemplateId = template.id;
    await assert.rejects(
      () => createDocument(owner, { templateId: template.id, companyId: pulseId, contactId: andrewId, items: [{ productId: pilotId }] }),
      /Make this template active first/,
    );
    await updateTemplate(owner, template.id, { status: "active" });
    await assert.rejects(() => createDocument(owner, { templateId: template.id, companyId: pulseId, contactId: outsiderId }), /isn't at Pulse/);
    await assert.rejects(
      () => createDocument(owner, { templateId: template.id, companyId: pulseId, contactId: andrewId, currency: "USD", items: [{ productId: proId }] }),
      /Pro has no dollar price/,
    );
    ndaTemplateId = (await createTemplate(owner, { starter: "mutual-nda" })).id;
    await updateTemplate(owner, ndaTemplateId, { status: "active" });
  });

  it("sends a locked copy, tracks opens, and needs both signatures before it is signed", async () => {
    const id = await createDocument(owner, {
      templateId: proposalTemplateId,
      companyId: pulseId,
      contactId: andrewId,
      currency: "GBP",
      items: [{ productId: pilotId }, { productId: proId, quantity: 2 }],
      title: "AI visibility pilot",
    });
    const draft = await getDocument(owner, id);
    assert.equal(draft.status, "draft");
    assert.equal(draft.totalLabel, "£2,500 one-off and £1,800 a month");
    assert.deepEqual(draft.missing, []);
    assert.equal(draft.placeholders.length, 3);
    await assert.rejects(() => sendDocument(owner, id, { email: false }), /Replace \[Describe the first deliverable\]/);
    const written = (await getTemplate(owner, proposalTemplateId)).blocks.map((block) =>
      block.type === "section" && block.heading === "What we'll do" ? { ...block, body: "- A baseline across ten assistants\n- Weekly reporting" } : block,
    );
    await updateTemplate(owner, proposalTemplateId, { blocks: written });
    await updateDocument(owner, id, { blocks: written });
    assert.deepEqual((await getDocument(owner, id)).placeholders, []);

    const sent = await sendDocument(owner, id, { email: false });
    assert.match(sent.url, /^https:\/\/orbit\.test\/p\/[A-Za-z0-9_-]{32}$/);
    const token = tokenOf(sent.url);
    await updateProduct(owner, pilotId, { priceGbp: 9999 });
    await assert.rejects(() => updateDocument(owner, id, { title: "Changed" }), /Make changes first/);

    const issued = await documentFile(owner, id, "issued");
    assert.equal(issued.data.subarray(0, 5).toString(), "%PDF-");

    const view = (await openDocument(token, { track: true, ip: "203.0.113.5", userAgent: "Safari" }))!;
    assert.equal(view.state, "open");
    assert.equal(view.content.items[0].unitPrice, 2500);
    assert.equal(view.content.client.name, "Andrew Sanaghan");
    await openDocument(token, { track: true });
    const notes = (await listNotifications(owner)).filter((note) => note.title.includes("AI visibility pilot"));
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /Andrew Sanaghan opened AI visibility pilot/);
    const tracked = await getDocument(owner, id);
    assert.equal(tracked.status, "viewed");
    assert.equal(tracked.viewCount, 2);

    await assert.rejects(() => clientSign(token, { name: "Andrew Sanaghan", signatureText: "Andrew Sanaghan" }), /Tick the box/);
    await assert.rejects(() => clientSign(token, { name: "Andrew Sanaghan", signatureText: "Andrew Sanaghan", agree: true, hash: "0".repeat(64) }), /changed since you opened it/);
    await assert.rejects(() => clientSign(token, { name: "Andrew Sanaghan", signatureText: "Andrew Sanaghan", agree: true, hash: view.hash, signatureImage: "data:image/png;base64,AAAA" }), /couldn't be read/);
    const signed = await clientSign(token, { name: "Andrew Sanaghan", title: "MD", signatureText: "Andrew Sanaghan", agree: true, hash: view.hash }, { ip: "203.0.113.5", userAgent: "Safari" });
    assert.equal(signed.state, "client_signed");
    await assert.rejects(() => clientSign(token, { name: "Andrew", signatureText: "Andrew", agree: true }), /already signed/);
    assert.ok((await listNotifications(owner)).some((note) => /Andrew Sanaghan signed AI visibility pilot/.test(note.title)));
    await assert.rejects(() => publicFile(token, "executed"), /ready once both sides/);

    await assert.rejects(() => countersignDocument(member, id, { signatureText: "Sam Colleague" }), /owner or an admin/);
    const drawn = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const done = await countersignDocument(owner, id, { signatureText: "Mark Ridgeon", title: "Founder", signatureImage: drawn });
    assert.equal(done.status, "completed");
    assert.equal(done.signatures.find((signature) => signature.role === "sender")?.signatureImage, drawn);
    assert.deepEqual(done.signatures.map((signature) => [signature.role, signature.method]), [
      ["client", "email_link"],
      ["sender", "orbit_login"],
    ]);
    const executed = await publicFile(token, "executed");
    assert.equal(executed.data.subarray(0, 5).toString(), "%PDF-");
    assert.ok(executed.data.length > issued.data.length);
    const finalView = (await openDocument(token, { track: false }))!;
    assert.equal(finalView.state, "completed");
    assert.ok(finalView.hasExecuted);
    const events = (await getDocument(owner, id)).events.map((event) => event.type);
    assert.deepEqual(events.filter((type) => type !== "downloaded" && type !== "downloaded_signed"), ["created", "sent", "viewed", "viewed", "client_signed", "countersigned", "completed"]);

    await assert.rejects(() => withActor(owner, (db) => db.query("update crm.document_signatures set name = 'x'")), /permission denied/);
    await assert.rejects(() => withActor(owner, (db) => db.query("delete from crm.document_versions")), /permission denied/);
  });

  it("starts workflows when a proposal is signed", async () => {
    await runWorkflowTick({ budgetMs: 10_000 });
    const workflow = await createWorkflow(owner, { name: "Signed" });
    await saveWorkflow(owner, workflow.id, {
      definition: {
        ...workflow.definition,
        trigger: { type: "proposal_event", event: "signed", kind: "proposal" },
        nodes: [{ id: "notify_1", type: "notify", config: { to: "owner", title: "{{proposal.signedBy}} signed {{proposal.title}} for {{company.name}} ({{proposal.total}})" }, position: { x: 0, y: 0 } }],
        edges: [{ source: "trigger", handle: "out", target: "notify_1" }],
      },
    });
    await setWorkflowStatus(owner, workflow.id, "active");
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, items: [{ productId: proId }], title: "Pro plan" });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    await clientSign(token, { name: "Andrew Sanaghan", signatureText: "Andrew Sanaghan", agree: true, hash: (await openDocument(token, { track: false }))!.hash });
    await runWorkflowTick({ budgetMs: 20_000 });
    const runs = await listRuns(owner, workflow.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "succeeded");
    assert.ok((await listNotifications(owner)).some((note) => note.title === "Andrew Sanaghan signed Pro plan for Pulse (£900 a month)"));
  });

  it("keeps the same link when a sent proposal is changed, shows the newest version, and records a decline", async () => {
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, items: [{ productId: pilotId }] });
    const first = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const before = (await openDocument(first, { track: false }))!;
    await reviseDocument(owner, id);
    const during = (await openDocument(first, { track: false }))!;
    assert.equal(during.state, "updating");
    assert.equal(during.versionNumber, 1);
    await assert.rejects(() => clientSign(first, { name: "Andrew", signatureText: "Andrew", agree: true, hash: before.hash }), /being updated/);
    await assert.rejects(() => clientDecline(first, { hash: before.hash }), /being updated/);
    assert.equal((await getDocument(owner, id)).link?.endsWith(first), true);
    await updateDocument(owner, id, { title: "Pilot, revised" });
    const second = tokenOf((await sendDocument(owner, id, { email: false })).url);
    assert.equal(second, first);
    const latest = (await openDocument(first, { track: false }))!;
    assert.equal(latest.versionNumber, 2);
    assert.equal(latest.content.title, "Pilot, revised");
    await assert.rejects(() => clientSign(first, { name: "Andrew", signatureText: "Andrew", agree: true, hash: before.hash }), /changed since you opened it/);
    const declined = await clientDecline(first, { reason: "Budget is on hold until Q1.", hash: latest.hash });
    assert.equal(declined.state, "declined");
    const detail = await getDocument(owner, id);
    assert.equal(detail.status, "declined");
    assert.equal(detail.declineReason, "Budget is on hold until Q1.");
    assert.equal(detail.version?.number, 2);
  });

  it("splits a proposal into tabs and leaves tab markers out of the PDF", () => {
    const tabs = tabsOf([
      { id: "c", type: "cover", title: "Hi", subtitle: "", image: "" },
      { id: "t1", type: "tab", label: "Proposal" },
      { id: "s", type: "section", heading: "Scope", body: "Work" },
      { id: "t2", type: "tab", label: "Proposal" },
      { id: "t3", type: "tab", label: "Sign" },
    ])!;
    assert.deepEqual(
      tabs.map((tab) => [tab.label, tab.slug, tab.blocks.map((block) => block.id)]),
      [
        ["Overview", "overview", ["c"]],
        ["Proposal", "proposal", ["s"]],
        ["Proposal", "proposal-2", []],
        ["Sign", "sign-2", []],
      ],
    );
    assert.equal(tabsOf([{ id: "s", type: "section", heading: "Scope", body: "Work" }]), null);
  });

  it("sends an NDA without products, and stops signing once it expires", async () => {
    const id = await createDocument(owner, { templateId: ndaTemplateId, companyId: pulseId, contactId: andrewId });
    const detail = await getDocument(owner, id);
    assert.equal(detail.kind, "nda");
    assert.equal(detail.title, "NDA with Pulse");
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    assert.match((await openDocument(token, { track: false }))!.content.consent, /agree to this agreement with/);
    await getAdminPool().query("update crm.documents set valid_until = current_date - 1 where id = $1", [id]);
    assert.equal((await openDocument(token, { track: false }))!.state, "expired");
    await assert.rejects(() => clientSign(token, { name: "Andrew", signatureText: "Andrew", agree: true }), /expired/);
    assert.equal((await listDocuments(owner, { status: "expired" })).length, 1);
    assert.equal(await openDocument("not-a-real-token-at-all-xxxxxx", { track: false }), null);
  });

  it("puts the workspace's logo on drafts, the sent copy and the PDF, in white when it is dark", async () => {
    const setLogo = (logo: string | null) => saveBusinessDetails(owner, { name: "Eclipse", logo }, { operation: "proposal_test", source: "web" });
    const logoOf = (ink: number[]) => `data:image/png;base64,${encodePng({ width: 2, height: 1, rgba: new Uint8Array([0, 0, 0, 0, ...ink]) }).toString("base64")}`;
    const dark = logoOf([17, 17, 17, 255]);
    const inkIn = (logo: string | null | undefined) => [...decodePng(Buffer.from(logo!.split(",")[1], "base64"))!.rgba.subarray(4)];
    const id = await createDocument(owner, { templateId: ndaTemplateId, companyId: pulseId, contactId: andrewId });
    assert.equal((await getDocument(owner, id)).preview.logo, null);
    await setLogo(dark);
    assert.deepEqual(inkIn((await getDocument(owner, id)).preview.logo), [255, 255, 255, 255]);
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const stored = await getAdminPool().query<{ logo: string }>("select content->>'logo' as logo from crm.document_versions where document_id = $1", [id]);
    assert.equal(stored.rows[0].logo, dark);
    const issued = await documentFile(owner, id, "issued");
    assert.ok(issued && issued.data.subarray(0, 5).toString() === "%PDF-");
    await setLogo(null);
    assert.equal((await getDocument(owner, id)).preview.logo, null);
    assert.deepEqual(inkIn((await getDocument(owner, id)).version!.content.logo), [255, 255, 255, 255]);
    assert.deepEqual(inkIn((await openDocument(token, { track: false }))!.content.logo), [255, 255, 255, 255]);
  });

  it("puts the company's deal in the Proposal stage, or adds one there, only once the proposal is sent", async () => {
    const stages = (await listPipeline(owner)).stages;
    const newStage = stages.find((stage) => stage.name === "New")!;
    const make = async (name: string) => {
      const companyId = (await createCompany(owner, { name, domain: `${name.toLowerCase()}.test` })).body.company.id;
      const contactId = (await createContact(owner, { firstName: name, email: `ceo@${name.toLowerCase()}.test`, companyId })).body.contact.id;
      return { companyId, contactId };
    };

    const fresh = await make("Freshco");
    const added = await createDocument(owner, { templateId: proposalTemplateId, companyId: fresh.companyId, contactId: fresh.contactId, items: [{ productId: pilotId }, { productId: proId }] });
    assert.equal((await listOpportunities(owner, { companyId: fresh.companyId })).data.length, 0);
    assert.equal((await getDocument(owner, added)).opportunityId, null);
    await sendDocument(owner, added, { email: false });
    const deals = (await listOpportunities(owner, { companyId: fresh.companyId })).data;
    assert.equal(deals.length, 1);
    assert.equal(deals[0].stageName, "Proposal");
    assert.equal(deals[0].name, "Freshco");
    const detail = await getDocument(owner, added);
    assert.equal(Number(deals[0].value), detail.totals.one_off + detail.totals.monthly * 12 + detail.totals.yearly);
    assert.ok(detail.totals.one_off > 0 && detail.totals.monthly > 0);
    assert.equal(detail.opportunityId, deals[0].id);

    const early = await make("Earlyco");
    const deal = (await createOpportunity(owner, { companyId: early.companyId, name: "Earlyco pilot", stageId: newStage.id })).body.opportunity;
    const earlyDraft = await createDocument(owner, { templateId: proposalTemplateId, companyId: early.companyId, contactId: early.contactId, items: [{ productId: pilotId }] });
    const waiting = (await listOpportunities(owner, { companyId: early.companyId })).data;
    assert.equal(waiting[0].stageName, "New");
    assert.equal((await getDocument(owner, earlyDraft)).opportunityId, deal.id);
    await sendDocument(owner, earlyDraft, { email: false });
    const moved = (await listOpportunities(owner, { companyId: early.companyId })).data;
    assert.equal(moved.length, 1);
    assert.equal(moved[0].id, deal.id);
    assert.equal(moved[0].stageName, "Proposal");

    const nda = await make("Ndaco");
    await createDocument(owner, { templateId: ndaTemplateId, companyId: nda.companyId, contactId: nda.contactId });
    assert.equal((await listOpportunities(owner, { companyId: nda.companyId })).data.length, 0);
  });

  it("leaves link previews and bots out of what the client did", async () => {
    const messages = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0";
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1";
    for (const agent of [messages, "WhatsApp/2.24", "LinkedInBot/1.0", "Slackbot-LinkExpanding 1.0", ""]) assert.equal(isLinkBot(new Headers({ "user-agent": agent })), true, agent);
    const people = [
      iphone,
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/500.0]",
      "Mozilla/5.0 (Linux; Android 13; CUBOT X70) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
    ];
    for (const agent of people) assert.equal(isLinkBot(new Headers({ "user-agent": agent })), false, agent);

    const deck = await addKnowledgeText(owner, { companyId: pulseId }, { kind: "attachment", title: "Preview deck", content: "A deck.", sourceRef: "test:preview" }, { operation: "test" });
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, items: [{ productId: pilotId }] });
    const detail = await getDocument(owner, id);
    await updateDocument(owner, id, {
      blocks: [...detail.blocks, { id: "d1", type: "documents", heading: "Reading", intro: "", items: [{ id: deck.item.id, title: "", kind: "", sourceUrl: "", fingerprint: "" }] }],
    });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const label = tabsOf((await openDocument(token, { track: false }))!.content.blocks)?.[0].label ?? "Proposal";
    const visit = async (agent: string) => {
      const request = (path: string, init: RequestInit = {}) => new Request(`https://orbit.test/api/p/${token}/${path}`, { ...init, headers: { "user-agent": agent, "x-forwarded-for": "203.0.113.77" } });
      assert.equal((await getPdf(request("pdf"), { params: Promise.resolve({ token }) })).status, 200);
      assert.equal((await getFile(request(`files/${deck.item.id}`), { params: Promise.resolve({ token, itemId: deck.item.id }) })).status, 200);
      assert.equal((await postReading(request("reading", { method: "POST", body: JSON.stringify({ tabs: { [label]: 30 } }) }), { params: Promise.resolve({ token }) })).status, 204);
      return (await getDocument(owner, id)).events.filter((event) => event.actor === "client").map((event) => event.type).sort();
    };
    assert.deepEqual(await visit(messages), []);
    assert.deepEqual(await visit(iphone), ["document_opened", "downloaded", "reading"]);
  });

  it("shares Knowledge documents with fingerprints, serves only listed ones, and embeds the owner's booking page", async () => {
    const deck = await addKnowledgeText(owner, { companyId: pulseId }, { kind: "attachment", title: "Pulse case study", content: "Pulse grew organic leads by 40% in six months.", sourceRef: "test:deck" }, { operation: "test" });
    const other = await addKnowledgeText(owner, { companyId: pulseId }, { kind: "attachment", title: "Not shared", content: "Private notes.", sourceRef: "test:other" }, { operation: "test" });
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, items: [{ productId: pilotId }] });
    const detail = await getDocument(owner, id);
    await updateDocument(owner, id, {
      blocks: [
        ...detail.blocks,
        { id: "d1", type: "documents", heading: "Reading for {{contact.firstName}}", intro: "", items: [{ id: deck.item.id, title: "[old title]", kind: "", sourceUrl: "", fingerprint: "" }] },
        { id: "k1", type: "booking", heading: "Book a call", intro: "" },
        { id: "f1", type: "faq", heading: "Questions", items: [{ question: "When can {{company.name}} start?", answer: "Next week." }] },
      ],
    });
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const opened = (await openDocument(token, { track: false }))!;
    const documents = opened.content.blocks.find((block) => block.id === "d1");
    assert.ok(documents && documents.type === "documents");
    assert.equal(documents.heading, "Reading for Andrew");
    assert.deepEqual(documents.items.map((item) => item.title), ["Pulse case study"]);
    assert.equal(documents.items[0].fingerprint.length, 64);
    const faq = opened.content.blocks.find((block) => block.type === "faq");
    assert.ok(faq && faq.type === "faq" && faq.items[0].question === "When can Pulse start?");
    assert.equal(opened.booking, null);

    const file = await publicKnowledgeFile(token, deck.item.id, { track: true });
    assert.equal(file.kind, "file");
    assert.equal(file.kind === "file" && new TextDecoder().decode(file.data), "Pulse grew organic leads by 40% in six months.");
    await assert.rejects(() => publicKnowledgeFile(token, other.item.id, { track: true }), /isn't part of this proposal/);
    const events = (await getDocument(owner, id)).events.filter((event) => event.type === "document_opened");
    assert.equal(events.length, 1);
    assert.equal(events[0].data.title, "Pulse case study");

    await saveBookingPage(owner, { slug: "mark-props", enabled: true, title: null, intro: "", durationMinutes: 30, bufferMinutes: 0, minNoticeMinutes: 0, horizonDays: 14, weeklyHours: DEFAULT_WEEKLY_HOURS, videoUrl: "" });
    assert.equal((await openDocument(token, { track: false }))!.booking?.slug, "mark-props");
  });

  it("keeps a shared plan the client ticks off, with alerts, separate from the signed version", async () => {
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, items: [{ productId: pilotId }] });
    const seeded = (await getDocument(owner, id)).steps;
    assert.deepEqual(seeded.map((step) => [step.title, step.side]), [
      ["Review the proposal", "client"],
      ["Sign the proposal", "client"],
      ["Kick-off call", "us"],
      ["Share access to your website and analytics", "client"],
    ]);
    assert.ok(seeded.every((step) => step.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(step.dueDate)));
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const added = await addStep(owner, id, { title: "Security review", side: "client", dueDate: "2026-12-01" });
    const security = added.find((step) => step.title === "Security review")!;
    assert.equal((await openDocument(token, { track: false }))!.steps.length, 5);

    const ticked = await clientStep(token, security.id, { done: true });
    const after = ticked.steps.find((step) => step.id === security.id)!;
    assert.equal(after.doneBy, "client");
    assert.equal(after.doneName, "Andrew Sanaghan");
    const kickoff = ticked.steps.find((step) => step.side === "us")!;
    await assert.rejects(() => clientStep(token, kickoff.id, { done: true }), /ticks off its own steps/);
    await assert.rejects(() => clientStep(token, "00000000-0000-4000-8000-000000000000", { done: true }), /isn't on this plan/);
    const ours = await updateStep(owner, kickoff.id, { done: true });
    assert.equal(ours.find((step) => step.id === kickoff.id)?.doneBy, "user");
    const moved = await moveStep(owner, security.id, -1);
    assert.equal(moved.at(-2)?.id, security.id);
    const events = (await getDocument(owner, id)).events.map((event) => event.type);
    assert.ok(events.includes("step_done"));
    const notifications = await listNotifications(owner);
    assert.ok(notifications.some((item) => item.title === "Andrew Sanaghan completed Security review"));
    assert.equal((await getDocument(owner, id)).version?.number, 1);
    await removeStep(owner, security.id);
    assert.equal((await openDocument(token, { track: false }))!.steps.length, 4);
  });

  it("records reading time per tab, and lets the assistant build sections and change the plan", async () => {
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, items: [{ productId: pilotId }] });
    const deck = await addKnowledgeText(owner, { companyId: pulseId }, { kind: "attachment", title: "Pulse onboarding plan", content: "Week one: access and kick-off.", sourceRef: "test:plan" }, { operation: "test" });
    const detail = await getDocument(owner, id);
    const built = (await runTool(owner, "update_proposal", {
      id,
      blocks: [
        ...detail.blocks,
        { id: "b90", type: "tab", label: "Onboarding" },
        { id: "b91", type: "documents", heading: "How we'll start", items: [{ id: deck.item.id }] },
        { id: "b92", type: "quote", quote: "They shipped in week one.", name: "Jo", role: "COO" },
      ],
    })) as { error?: string };
    assert.equal(built.error, undefined);
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const page = (await openDocument(token, { track: false }))!;
    assert.ok(page.content.blocks.some((block) => block.type === "documents" && block.items[0]?.title === "Pulse onboarding plan"));

    assert.deepEqual(await recordReading(token, { tabs: { Overview: 1 } }), { recorded: false });
    assert.deepEqual(await recordReading(token, { tabs: { Overview: 40.4, Proposal: 95, "": 9, Terms: 99999 } }), { recorded: true });
    await recordReading(token, { tabs: { Proposal: 30 } });
    await assert.rejects(() => recordReading(token, { tabs: "nope" }), /Nothing to record/);
    const read = (await runTool(owner, "get_proposal", { id })) as { readingSecondsByTab: Record<string, number>; events: { type: string }[] };
    assert.deepEqual(read.readingSecondsByTab, { Overview: 40, Proposal: 125, Terms: 7200 });
    assert.ok(!read.events.some((event) => event.type === "reading"));

    const added = (await runTool(owner, "update_proposal_steps", { id, action: "add", title: "Legal review", side: "client", dueDate: "2026-12-10" })) as { steps: { id: string; title: string }[] };
    const legal = added.steps.find((step) => step.title === "Legal review")!;
    const ticked = (await runTool(owner, "update_proposal_steps", { id, action: "done", stepId: legal.id })) as { steps: { id: string; doneBy: string | null }[] };
    assert.equal(ticked.steps.find((step) => step.id === legal.id)?.doneBy, "user");
    assert.match(((await runTool(owner, "update_proposal_steps", { id, action: "explode" })) as { error: string }).error, /Choose add, done, undone or remove/);
  });

  it("lets the assistant withdraw a sent proposal, with a card showing the client and status, and refuses ones it can't", async () => {
    const id = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, currency: "GBP", items: [{ productId: pilotId }], title: "Pulse renewal" });
    assert.equal(((await runTool(owner, "withdraw_proposal", { id })) as { error: string }).error, "This proposal hasn't been sent, so there's nothing to withdraw. Archive the draft instead.");
    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    const card = describeAction("withdraw_proposal", { id }, await recordNames(owner, [{ id }], ["withdraw_proposal"]));
    assert.equal(card.title, "Withdraw proposal: Pulse renewal");
    assert.equal(card.lines[0], "Client: Andrew Sanaghan at Pulse");
    assert.match(card.lines[1], /^Status: Sent, sent \w{3} \d{1,2} \w{3}( \d{4})?$/);
    assert.match(card.lines[2], /^Value: £[\d,]+ one-off$/);
    assert.equal(card.lines[3], "The client's link stops working and it can't be signed.");
    const withdrawn = (await runTool(owner, "withdraw_proposal", { id })) as { withdrawn: boolean; status: string; href: string };
    assert.deepEqual([withdrawn.withdrawn, withdrawn.status, withdrawn.href], [true, "withdrawn", `/proposals/${id}`]);
    assert.equal((await openDocument(token, { track: false }))?.state, "withdrawn");
    const audit = await getAdminPool().query<{ source: string; operation: string }>("select source, operation from crm.audit_events where entity_id = $1 and event_type = 'document.withdrawn'", [id]);
    assert.deepEqual(audit.rows, [{ source: "assistant", operation: "withdraw_proposal" }]);
    assert.equal(((await runTool(owner, "withdraw_proposal", { id })) as { error: string }).error, "This proposal is already withdrawn.");
    const again = describeAction("withdraw_proposal", { id }, await recordNames(owner, [{ id }], ["withdraw_proposal"]));
    assert.equal(again.lines.at(-1), "This will be refused: This proposal is already withdrawn.");

    const signed = await createDocument(owner, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, currency: "GBP", items: [{ productId: pilotId }] });
    await sendDocument(owner, signed, { email: false });
    await getAdminPool().query("update crm.documents set status = 'client_signed' where id = $1", [signed]);
    const signedCard = describeAction("withdraw_proposal", { id: signed }, await recordNames(owner, [{ id: signed }], ["withdraw_proposal"]));
    assert.equal(signedCard.lines.at(-1), "The client has signed it. Withdrawing means you can't countersign it, and their link stops working.");
    await getAdminPool().query("update crm.documents set status = 'completed' where id = $1", [signed]);
    assert.equal(((await runTool(owner, "withdraw_proposal", { id: signed })) as { error: string }).error, "This proposal has been signed by both sides, so it can't be withdrawn.");
    assert.equal((await getDocument(owner, signed)).status, "completed");
  });

  it("lets the assistant change a sent proposal, build templates and copy images", async () => {
    const created = (await runTool(owner, "create_proposal", { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, currency: "GBP", items: [{ productId: pilotId, quantity: 1 }] })) as { id: string };
    const id = created.id;
    const swap = (await runTool(owner, "update_proposal", { id, contactId: outsiderId, title: "Pulse pilot" })) as { error?: string };
    assert.equal(swap.error, undefined);
    assert.equal((await getDocument(owner, id)).contactId, andrewId);
    const card = describeAction("update_proposal", { id, blocks: [{ id: "e1", type: "embed", url: "https://www.figma.com/file/abc" }, { id: "s1", type: "section", body: "See [our deck](https://deck.test/x)." }] });
    assert.ok(card.lines.includes("Link: https://www.figma.com/file/abc"));
    assert.ok(card.lines.includes("Link: https://deck.test/x"));

    const token = tokenOf((await sendDocument(owner, id, { email: false })).url);
    assert.match(((await runTool(owner, "update_proposal", { id, title: "Pulse pilot v2" })) as { error: string }).error, /Make changes/);
    const reopened = (await runTool(owner, "revise_proposal", { id })) as { status: string };
    assert.equal(reopened.status, "draft");
    assert.equal((await openDocument(token, { track: false }))?.state, "updating");
    assert.equal(((await runTool(owner, "update_proposal", { id, title: "Pulse pilot v2" })) as { error?: string }).error, undefined);

    const listed = (await runTool(owner, "list_proposal_templates", {})) as { starters: { key: string }[] };
    assert.ok(listed.starters.some((starter) => starter.key === "one-way-nda"));
    const made = (await runTool(owner, "create_proposal_template", { name: "Agency pilot", starter: "proposal", accent: "#123456", status: "active" })) as { template: { id: string; status: string; blocks: { id: string; type: string }[]; settings: { accent: string; logo: unknown } } };
    assert.equal(made.template.status, "active");
    assert.equal(made.template.settings.accent, "#123456");
    const steps = { id: "z1", type: "steps", heading: "Next steps", intro: "", items: [{ title: "Kick-off call", side: "us", dueInDays: 3 }] };
    const edited = (await runTool(owner, "update_proposal_template", { id: made.template.id, validDays: 14, blocks: [...made.template.blocks, steps] })) as {
      template: { blocks: { type: string; items?: { title: string }[] }[]; settings: { accent: string; validDays: number } };
    };
    assert.equal(edited.template.settings.accent, "#123456");
    assert.equal(edited.template.settings.validDays, 14);
    assert.ok(edited.template.blocks.some((block) => block.type === "steps" && block.items?.some((item) => item.title === "Kick-off call")));
    const long = (await runTool(owner, "update_proposal_template", { id: made.template.id, blocks: [{ id: "t1", type: "tab", label: "x".repeat(50) }] })) as { error: string };
    assert.match(long.error, /too long/);
    const read = (await runTool(owner, "get_proposal_template", { id: made.template.id })) as { template: { name: string } };
    assert.equal(read.template.name, "Agency pilot");

    const leaver = (await getAdminPool().query<{ id: string }>("select private.create_local_user('lee@props.test', 'password-123', 'Lee Leaver') as id")).rows[0].id;
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, leaver]);
    const lee: UserActor = { ...member, userId: leaver, email: "lee@props.test", fullName: "Lee Leaver" };
    const theirs = await createDocument(lee, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, currency: "GBP", items: [{ productId: pilotId, quantity: 1 }] });
    const theirToken = tokenOf((await sendDocument(lee, theirs, { email: false })).url);
    await removeMember(owner, leaver);
    assert.equal((await getDocument(owner, theirs)).ownerId, owner.userId);
    assert.equal((await openDocument(theirToken, { track: false }))?.state, "open");
    const kim = (await getAdminPool().query<{ id: string }>("select private.create_local_user('kim@props.test', 'password-123', 'Kim Gone') as id")).rows[0].id;
    await getAdminPool().query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, kim]);
    const kims = await createDocument({ ...member, userId: kim, email: "kim@props.test", fullName: "Kim Gone" }, { templateId: proposalTemplateId, companyId: pulseId, contactId: andrewId, currency: "GBP", items: [{ productId: pilotId, quantity: 1 }] });
    const kimToken = tokenOf((await sendDocument({ ...member, userId: kim, email: "kim@props.test", fullName: "Kim Gone" }, kims, { email: false })).url);
    await getAdminPool().query("delete from crm.workspace_members where user_id = $1", [kim]);
    assert.equal((await openDocument(kimToken, { track: false }))?.state, "open");

    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://project.supabase.test";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test";
    try {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
      const stored: string[] = [];
      const storageFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/storage/v1/bucket")) return Response.json({ name: "proposal-media" });
        stored.push(`${init?.method} ${url} ${(init?.headers as Record<string, string>)["content-type"]}`);
        return Response.json({ Key: "ok" });
      }) as typeof fetch;
      const remote = (body: Uint8Array, type: string) => (async () => new Response(body as BodyInit, { headers: { "content-type": type } })) as typeof fetch;
      const lookup = async () => ["93.184.216.34"];
      const copied = await copyProposalImage(owner, "https://images.test/team.png", { fetchImpl: remote(png, "application/octet-stream"), storageFetch, lookup });
      assert.match(copied.url, /^https:\/\/project\.supabase\.test\/storage\/v1\/object\/public\/proposal-media\/.+\.png$/);
      assert.match(stored[0], /^POST .*\/object\/proposal-media\/.+\.png image\/png$/);
      await assert.rejects(copyProposalImage(owner, "https://images.test/page.html", { fetchImpl: remote(new TextEncoder().encode("<html>"), "image/png"), storageFetch, lookup }), /isn't a JPEG/);
      await assert.rejects(copyProposalImage(owner, "https://internal.test/a.png", { fetchImpl: remote(png, "image/png"), storageFetch, lookup: async () => ["10.0.0.5"] }), /Private and local/);
    } finally {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });
});
