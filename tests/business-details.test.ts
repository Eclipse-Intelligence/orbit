import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { PDFDocument } from "pdf-lib";
import { getBusinessDetails, getBusinessLogo, saveBusinessDetails } from "@/lib/crm/business-details";
import { createCompany } from "@/lib/crm/companies";
import { createContact } from "@/lib/crm/contacts";
import { CrmError } from "@/lib/crm/errors";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createTemplate, updateTemplate } from "@/lib/proposals/catalogue";
import { countersignDocument, createDocument, documentFile, getDocument, sendDocument } from "@/lib/proposals/documents";
import { bandAccent, businessLines, missingMessage, senderCompany, type Content } from "@/lib/proposals/model";
import { renderPdf } from "@/lib/proposals/pdf";
import { bandLogo, decodePng, encodePng, isDarkLogo, logoForDarkBand } from "@/lib/proposals/png";
import { clientSign, openDocument } from "@/lib/proposals/public";
import { createAgent, createUser, queryAsUser, reapplyMigrationsFrom, resetDatabase, useServerlessPool } from "./helpers";

const WEB = { operation: "business_test", source: "web" };
const WORKSPACE_NAME = "Zeta Holdings Workspace";

function solidPng(width: number, height: number, rgba: [number, number, number, number]) {
  const pixels = new Uint8Array(width * height * 4);
  for (let index = 0; index < pixels.length; index += 4) pixels.set(rgba, index);
  return encodePng({ width, height, rgba: pixels });
}

function textLogo(ink: [number, number, number, number], paper: [number, number, number, number] = [0, 0, 0, 0]) {
  const width = 8;
  const height = 4;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) pixels.set(y === 1 || y === 2 ? ink : paper, (y * width + x) * 4);
  }
  return encodePng({ width, height, rgba: pixels });
}

function dataUri(png: Buffer) {
  return `data:image/png;base64,${png.toString("base64")}`;
}

function forbidden(error: unknown) {
  assert.ok(error instanceof CrmError);
  assert.equal(error.code, "forbidden");
  assert.match(error.message, /Only owners and admins can change the business details/);
  return true;
}

describe("business details", () => {
  let owner: UserActor;
  let member: UserActor;
  let admin: UserActor;
  let stranger: UserActor;

  before(async () => {
    process.env.SITE_URL = "https://orbit.test";
    await resetDatabase();
    owner = await createUser("mark@business.test", "Mark Ridgeon");
    await getAdminPool().query("update crm.workspaces set name = $2 where id = $1", [owner.workspaceId, WORKSPACE_NAME]);
    owner = { ...owner, workspaceName: WORKSPACE_NAME };
    stranger = await createUser("olly@elsewhere.test", "Olly Other");
    const pool = getAdminPool();
    const join = async (email: string, name: string, role: "member" | "admin") => {
      const id = (await pool.query<{ id: string }>("select private.create_local_user($1, 'password-123', $2) as id", [email, name])).rows[0].id;
      await pool.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, $3)", [owner.workspaceId, id, role]);
      return { ...owner, userId: id, email, fullName: name, role, scopes: scopesForRole(role) } satisfies UserActor;
    };
    member = await join("sam@business.test", "Sam Member", "member");
    admin = await join("ada@business.test", "Ada Admin", "admin");
  });

  after(async () => {
    await getPool().end();
  });

  useServerlessPool();

  it("starts empty, and lets owners and admins save while members only read", async () => {
    assert.deepEqual(await getBusinessDetails(member), { name: "", address: "", phone: "", email: "", website: "" });
    const saved = await saveBusinessDetails(
      owner,
      { name: "  Ridgeon   Consultancy ", address: "  1 High Street \r\n\r\n  Leeds   LS1 1AA ", phone: "+44 113 496 0000", email: "hello@ridgeon.test", website: "ridgeon.test" },
      WEB,
    );
    assert.deepEqual(saved, {
      name: "Ridgeon Consultancy",
      address: "1 High Street\nLeeds LS1 1AA",
      phone: "+44 113 496 0000",
      email: "hello@ridgeon.test",
      website: "https://ridgeon.test",
    });
    assert.deepEqual(await getBusinessDetails(member), saved);
    await assert.rejects(() => saveBusinessDetails(member, { name: "Hijack" }, WEB), forbidden);
    const rows = await queryAsUser<{ business_name: string }>(
      member.userId,
      "update crm.workspace_brands set business_name = 'Hijack' where workspace_id = $1 returning business_name",
      [owner.workspaceId],
    );
    assert.equal(rows.length, 0);
    const byAdmin = await saveBusinessDetails(admin, { ...saved, phone: "0113 496 0001" }, WEB);
    assert.equal(byAdmin.phone, "0113 496 0001");
    const audit = await getAdminPool().query<{ event_type: string }>(
      "select event_type from crm.audit_events where workspace_id = $1 and event_type = 'workspace_brand.business_updated'",
      [owner.workspaceId],
    );
    assert.equal(audit.rows.length, 2);
  });

  it("checks lengths, and email and website loosely", async () => {
    const reject = (input: Record<string, string>, field: string) =>
      assert.rejects(
        () => saveBusinessDetails(owner, input, WEB),
        (error: unknown) => error instanceof CrmError && error.code === "invalid_input" && error.details?.field === field,
      );
    await reject({ name: "x".repeat(201) }, "name");
    await reject({ address: "x".repeat(501) }, "address");
    await reject({ phone: "1".repeat(51) }, "phone");
    await reject({ email: "not an email" }, "email");
    await reject({ website: "not a website" }, "website");
    await reject({ name: 42 as unknown as string }, "name");
    const cleared = await saveBusinessDetails(owner, { name: "Ridgeon Consultancy", email: "", website: "" }, WEB);
    assert.deepEqual(cleared, { name: "Ridgeon Consultancy", address: "", phone: "", email: "", website: "" });
  });

  it("never shows one workspace's details in another", async () => {
    assert.deepEqual(await getBusinessDetails(stranger), { name: "", address: "", phone: "", email: "", website: "" });
    await saveBusinessDetails(stranger, { name: "Other Ltd" }, WEB);
    assert.equal((await getBusinessDetails(owner)).name, "Ridgeon Consultancy");
    assert.equal((await getBusinessDetails(stranger)).name, "Other Ltd");
    const seen = await queryAsUser<{ business_name: string }>(stranger.userId, "select business_name from crm.workspace_brands");
    assert.deepEqual(
      seen.map((row) => row.business_name),
      ["Other Ltd"],
    );
    const agent = await createAgent(owner.workspaceId, ["crm:read"]);
    assert.equal((await getBusinessDetails(agent.actor)).name, "Ridgeon Consultancy");
    const strangerAgent = await createAgent(stranger.workspaceId, ["crm:read"]);
    assert.equal((await getBusinessDetails(strangerAgent.actor)).name, "Other Ltd");
  });

  it("keeps one logo per workspace, set by owners and admins and left alone when only the details change", async () => {
    const logo = dataUri(textLogo([0, 0, 0, 255]));
    const details = await getBusinessDetails(owner);
    assert.equal(await getBusinessLogo(owner), null);
    await assert.rejects(() => saveBusinessDetails(member, { ...details, logo }, WEB), forbidden);
    assert.deepEqual(await saveBusinessDetails(admin, { ...details, logo }, WEB), details);
    assert.equal(await getBusinessLogo(member), logo);
    await saveBusinessDetails(owner, details, WEB);
    assert.equal(await getBusinessLogo(member), logo);
    assert.equal(await getBusinessLogo(stranger), null);
    const agent = await createAgent(owner.workspaceId, ["crm:read"]);
    assert.equal(await getBusinessLogo(agent.actor), logo);

    for (const bad of ["data:image/svg+xml;base64,PHN2Zz4=", "https://ridgeon.test/logo.png", dataUri(Buffer.from("not a png")), `data:image/png;base64,${"A".repeat(300_001)}`, 42]) {
      await assert.rejects(
        () => saveBusinessDetails(owner, { ...details, logo: bad }, WEB),
        (error: unknown) => error instanceof CrmError && error.details?.field === "logo" && /must be a PNG/.test(error.message),
      );
    }
    assert.equal(await getBusinessLogo(owner), logo);

    const audit = await getAdminPool().query<{ changes: Record<"before" | "after", { logo?: string | null }> }>(
      `select changes from crm.audit_events where workspace_id = $1 and event_type = 'workspace_brand.business_updated' order by created_at desc limit 2`,
      [owner.workspaceId],
    );
    assert.equal("logo" in audit.rows[0].changes.after, false);
    assert.deepEqual([audit.rows[1].changes.before.logo, audit.rows[1].changes.after.logo], [null, "set"]);

    await saveBusinessDetails(owner, { ...details, logo: null }, WEB);
    assert.equal(await getBusinessLogo(owner), null);
  });

  it("moves the logo from the templates to the workspace once, preferring an active template", async () => {
    const pool = getAdminPool();
    const migration = "20270423100000_workspace_logo.sql";
    const active = dataUri(textLogo([0, 0, 0, 255]));
    const draft = dataUri(textLogo([0, 0, 90, 255]));
    const withLogo = async (actor: UserActor, logo: string | null, status: "active" | "draft", updatedAt: string) => {
      const template = await createTemplate(actor, { starter: "proposal" });
      await pool.query("update crm.document_templates set status = $2, settings = settings || jsonb_build_object('logo', $3::text), updated_at = $4 where id = $1", [template.id, status, logo, updatedAt]);
      return template.id;
    };
    const ids = [
      await withLogo(owner, active, "active", "2026-10-01"),
      await withLogo(owner, null, "active", "2026-12-01"),
      await withLogo(owner, draft, "draft", "2026-12-15"),
      await withLogo(stranger, draft, "draft", "2026-10-01"),
    ];
    await pool.query("delete from crm.workspace_brands where workspace_id = $1", [stranger.workspaceId]);
    await pool.query("alter table crm.workspace_brands drop column logo");
    await reapplyMigrationsFrom(migration);
    assert.equal(await getBusinessLogo(owner), active);
    assert.equal((await getBusinessDetails(owner)).name, "Ridgeon Consultancy");
    assert.equal(await getBusinessLogo(stranger), draft);

    await saveBusinessDetails(owner, { ...(await getBusinessDetails(owner)), logo: null }, WEB);
    await reapplyMigrationsFrom(migration);
    assert.equal(await getBusinessLogo(owner), null);
    await pool.query("delete from crm.document_templates where id = any($1::uuid[])", [ids]);
    await saveBusinessDetails(stranger, { name: "Other Ltd", logo: null }, WEB);
  });

  it("prints the sender's name in From, never the workspace name, and uses the business name where a company is needed", async () => {
    await saveBusinessDetails(owner, { name: "" }, WEB);
    const companyId = (await createCompany(owner, { name: "Isothermal Services", domain: "isothermal.test" })).body.company.id;
    const contactId = (await createContact(owner, { firstName: "Ashley", lastName: "Stone", email: "ashley@isothermal.test", companyId })).body.contact.id;
    const template = await createTemplate(owner, { starter: "mutual-nda" });
    await updateTemplate(owner, template.id, { status: "active" });

    const plain = await createDocument(owner, { templateId: template.id, companyId, contactId });
    const draft = (await getDocument(owner, plain)).preview;
    assert.equal(draft.sender.company, "Mark Ridgeon");
    assert.equal(senderCompany(draft), "Mark Ridgeon");
    assert.ok(!JSON.stringify(draft).includes(WORKSPACE_NAME));
    assert.match(draft.consent, /with Mark Ridgeon,/);
    assert.deepEqual((await getDocument(owner, plain)).missing, ["workspace.name"]);
    await assert.rejects(() => sendDocument(owner, plain, { email: false }), /Add a business name in Settings › Brand before sending/);

    const custom = await createTemplate(owner, { starter: "mutual-nda" });
    await updateTemplate(owner, custom.id, {
      status: "active",
      blocks: [
        { id: "b1", type: "cover", title: "Confidentiality", subtitle: "From {{sender.name}} to {{company.name}}.", image: "" },
        { id: "b2", type: "section", heading: "Terms", body: "We keep what you share private." },
      ],
    });
    const unnamed = await createDocument(owner, { templateId: custom.id, companyId, contactId });
    const unnamedToken = (await sendDocument(owner, unnamed, { email: false })).url.split("/p/")[1];
    const unnamedContent = (await openDocument(unnamedToken, { track: false }))!.content;
    assert.equal(senderCompany(unnamedContent), "Mark Ridgeon");
    assert.match(unnamedContent.consent, /with Mark Ridgeon,/);
    assert.ok(!JSON.stringify(unnamedContent).includes(WORKSPACE_NAME));

    await saveBusinessDetails(
      owner,
      { name: "Ridgeon Consultancy", address: "1 High Street\nLeeds", phone: "0113 496 0000", email: "hello@ridgeon.test", website: "ridgeon.test" },
      WEB,
    );
    const id = await createDocument(owner, { templateId: template.id, companyId, contactId });
    const agent = await createAgent(owner.workspaceId, ["crm:read"]);
    assert.equal((await getDocument(agent.actor, id)).preview.business?.name, "Ridgeon Consultancy");
    const token = (await sendDocument(owner, id, { email: false })).url.split("/p/")[1];
    const view = (await openDocument(token, { track: false }))!;
    const content = view.content;
    assert.equal(content.sender.name, "Mark Ridgeon");
    assert.equal(content.sender.company, "Ridgeon Consultancy");
    assert.deepEqual(content.business, {
      name: "Ridgeon Consultancy",
      address: "1 High Street\nLeeds",
      phone: "0113 496 0000",
      email: "hello@ridgeon.test",
      website: "https://ridgeon.test",
    });
    assert.match(content.consent, /with Ridgeon Consultancy,/);
    assert.ok(!JSON.stringify(content).includes(WORKSPACE_NAME));
    assert.match(JSON.stringify(content.blocks), /Between Ridgeon Consultancy and Isothermal Services/);
    assert.deepEqual(
      businessLines(content.business).map((line) => [line.key, line.text, line.href]),
      [
        ["name", "Ridgeon Consultancy", null],
        ["address", "1 High Street\nLeeds", null],
        ["phone", "0113 496 0000", "tel:01134960000"],
        ["email", "hello@ridgeon.test", "mailto:hello@ridgeon.test"],
        ["website", "ridgeon.test", "https://ridgeon.test/"],
      ],
    );

    await saveBusinessDetails(owner, { name: "Renamed Ltd" }, WEB);
    assert.equal((await openDocument(token, { track: false }))!.content.business?.name, "Ridgeon Consultancy");

    await clientSign(token, { name: "Ashley Stone", signatureText: "Ashley Stone", agree: true, hash: view.hash });
    await countersignDocument(owner, id, { signatureText: "Mark Ridgeon" });
    const signatures = await getAdminPool().query<{ role: string; company: string | null }>("select role, company from crm.document_signatures where document_id = $1", [id]);
    assert.equal(signatures.rows.find((row) => row.role === "sender")?.company, "Ridgeon Consultancy");
    const executed = await documentFile(owner, id, "executed");
    assert.equal(executed.data.subarray(0, 5).toString(), "%PDF-");

    const old = await createDocument(owner, { templateId: template.id, companyId, contactId });
    const oldToken = (await sendDocument(owner, old, { email: false })).url.split("/p/")[1];
    await getAdminPool().query(`update crm.document_versions set content = jsonb_set(content - 'business', '{sender,company}', '"Eclipse"') where document_id = $1`, [old]);
    const oldView = (await openDocument(oldToken, { track: false }))!;
    assert.equal(oldView.content.business, undefined);
    assert.equal(senderCompany(oldView.content), "Eclipse");
    await clientSign(oldToken, { name: "Ashley Stone", signatureText: "Ashley Stone", agree: true, hash: oldView.hash });
    await countersignDocument(owner, old, { signatureText: "Mark Ridgeon" });
    const oldSignatures = await getAdminPool().query<{ role: string; company: string | null }>("select role, company from crm.document_signatures where document_id = $1", [old]);
    assert.equal(oldSignatures.rows.find((row) => row.role === "sender")?.company, "Eclipse");
    const oldDetail = await getDocument(owner, old);
    assert.equal(senderCompany(oldDetail.version?.content ?? oldDetail.preview), "Eclipse");
    assert.equal(senderCompany(oldDetail.preview), "Renamed Ltd");
  });

  it("removes the starter's company suffix from templates and drafts, and leaves sent and edited text alone", async () => {
    const OLD = "Prepared for {{contact.name}} at {{company.name}} by {{sender.name}}, {{workspace.name}}.";
    const NEW = "Prepared for {{contact.name}} at {{company.name}} by {{sender.name}}.";
    const EDITED = "Prepared for {{contact.name}} by {{sender.name}}, {{workspace.name}}. With thanks.";
    const pool = getAdminPool();
    const companyId = (await createCompany(owner, { name: "Suffix Ltd", domain: "suffix.test" })).body.company.id;
    const contactId = (await createContact(owner, { firstName: "Sue", email: "sue@suffix.test", companyId })).body.contact.id;
    const setSubtitle = (table: string, id: string, subtitle: string) =>
      pool.query(
        `update crm.${table} set blocks = (select jsonb_agg(case when b->>'type' = 'cover' then jsonb_set(b, '{subtitle}', to_jsonb($2::text)) else b end order by i) from jsonb_array_elements(blocks) with ordinality as e(b, i)) where id = $1`,
        [id, subtitle],
      );
    const starter = await createTemplate(owner, { starter: "proposal" });
    const edited = await createTemplate(owner, { starter: "proposal" });
    await setSubtitle("document_templates", starter.id, OLD);
    await setSubtitle("document_templates", edited.id, EDITED);
    await updateTemplate(owner, starter.id, { status: "active" });
    const draft = await createDocument(owner, { templateId: starter.id, companyId, contactId });
    const sent = await createDocument(owner, { templateId: starter.id, companyId, contactId });
    await pool.query("update crm.documents set status = 'sent' where id = $1", [sent]);
    const subtitles = async (table: string, id: string) =>
      (await pool.query<{ subtitle: string }>(`select b->>'subtitle' as subtitle from crm.${table}, jsonb_array_elements(blocks) b where id = $1 and b->>'type' = 'cover'`, [id])).rows.map(
        (row) => row.subtitle,
      );
    const before = await pool.query<{ blocks: unknown }>("select blocks from crm.document_templates where id = $1", [starter.id]);
    assert.deepEqual(await subtitles("documents", draft), [OLD]);
    for (let run = 0; run < 2; run += 1) {
      await reapplyMigrationsFrom("20270226100000_business_details.sql");
      assert.deepEqual(await subtitles("document_templates", starter.id), [NEW]);
      assert.deepEqual(await subtitles("documents", draft), [NEW]);
      assert.deepEqual(await subtitles("document_templates", edited.id), [EDITED]);
      assert.deepEqual(await subtitles("documents", sent), [OLD]);
    }
    const after = await pool.query<{ blocks: { id: string; type: string }[] }>("select blocks from crm.document_templates where id = $1", [starter.id]);
    assert.deepEqual(
      after.rows[0].blocks.map((block) => [block.id, block.type]),
      (before.rows[0].blocks as { id: string; type: string }[]).map((block) => [block.id, block.type]),
    );
  });

  it("shows a sent version with the party it was sent with, and new versions with the business name or the sender", async () => {
    const stored = {
      sender: { name: "Mark Ridgeon", email: "mark@business.test", title: null, company: "Eclipse" },
    } as Pick<Content, "sender" | "business">;
    assert.equal(senderCompany(stored), "Eclipse");
    assert.equal(senderCompany({ ...stored, business: { name: "  ", address: "", phone: "", email: "", website: "" } }), "Mark Ridgeon");
    assert.equal(senderCompany({ ...stored, business: { name: "Ridgeon Consultancy", address: "", phone: "", email: "", website: "" } }), "Ridgeon Consultancy");
    assert.deepEqual(businessLines(undefined), []);
    assert.equal(missingMessage(["workspace.name"]), "Add a business name in Settings › Brand before sending.");
    assert.equal(missingMessage(["contact.jobTitle", "workspace.name"]), "Fill in {{contact.jobTitle}} and add a business name in Settings › Brand before sending.");
    assert.equal(missingMessage(["contact.jobTitle"]), "Fill in {{contact.jobTitle}} before sending.");
  });

  it("keeps the band accent visible on a dark band", () => {
    assert.equal(bandAccent("#4124fb"), "#4124fb");
    assert.equal(bandAccent("#0a0a0a"), "#ffffff");
    assert.equal(bandAccent("#101820"), "#ffffff");
    assert.equal(bandAccent("nonsense"), "#ffffff");
  });

  it("whitens a dark logo for the band and leaves a light one alone", async () => {
    const black = textLogo([10, 10, 10, 255]);
    const white = textLogo([250, 250, 250, 255]);
    const transparent = solidPng(4, 4, [0, 0, 0, 0]);
    const navyTile = textLogo([255, 255, 255, 255], [16, 24, 64, 255]);
    const blackTile = solidPng(8, 4, [10, 10, 10, 255]);
    const dark = (png: Buffer) => isDarkLogo(decodePng(png)!.rgba);
    assert.equal(dark(black), true);
    assert.equal(dark(navyTile), false);
    assert.equal(dark(blackTile), false);
    assert.ok(logoForDarkBand(dataUri(navyTile))!.equals(navyTile));
    assert.ok(logoForDarkBand(dataUri(blackTile))!.equals(blackTile));
    assert.equal(dark(white), false);
    assert.equal(dark(transparent), false);
    assert.equal(bandLogo(null), null);
    assert.equal(bandLogo(dataUri(white)), dataUri(white));
    const whitened = decodePng(logoForDarkBand(dataUri(black))!)!;
    assert.deepEqual([...whitened.rgba.subarray(0, 4)], [255, 255, 255, 0]);
    assert.deepEqual([...whitened.rgba.subarray(36, 40)], [255, 255, 255, 255]);
    assert.ok(logoForDarkBand(dataUri(white))!.equals(white));
    const palette = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 3, 0, 0, 0])),
      chunk("PLTE", Buffer.from([0, 0, 0, 255, 255, 255])),
      chunk("tRNS", Buffer.from([255, 0])),
      chunk("IDAT", deflateSync(Buffer.from([0, 0, 1]))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    const decoded = decodePng(palette)!;
    assert.deepEqual([...decoded.rgba], [0, 0, 0, 255, 255, 255, 255, 0]);
    assert.equal(isDarkLogo(decoded.rgba), true);
    assert.equal(decodePng(Buffer.from("not a png")), null);
  });

  it("keeps the white parts inside a dark logo visible by cutting them out of the white version", () => {
    const clear = [0, 0, 0, 0];
    const ink = [0, 0, 0, 255];
    const paper = [255, 255, 255, 255];
    const grey = [200, 200, 200, 255];
    const edge = [225, 225, 225, 255];
    const yellow = [255, 215, 0, 255];
    const badge = encodePng({ width: 9, height: 1, rgba: new Uint8Array([clear, ink, ink, grey, paper, edge, yellow, ink, clear].flat()) });
    const once = bandLogo(dataUri(badge))!;
    const pixels = decodePng(Buffer.from(once.split(",")[1], "base64"))!.rgba;
    const alphas = Array.from({ length: 9 }, (_, index) => pixels[index * 4 + 3]);
    assert.deepEqual([...alphas.slice(0, 5), ...alphas.slice(6)], [0, 255, 255, 255, 0, 255, 255, 0]);
    assert.ok(alphas[5] > 110 && alphas[5] < 145);
    for (let index = 0; index < 9; index += 1) assert.deepEqual([...pixels.subarray(index * 4, index * 4 + 3)], [255, 255, 255]);
    assert.equal(bandLogo(once), once);
  });

  it("renders the PDF band with a whitened logo and the business details", async () => {
    const content: Content = {
      kind: "proposal",
      title: "Your new website",
      currency: "GBP",
      validUntil: "2026-12-20",
      accent: "#4124fb",
      logo: dataUri(textLogo([0, 0, 0, 255])),
      client: { name: "Ashley Stone", email: "ashley@isothermal.test", title: null, company: "Isothermal Services" },
      sender: { name: "Mark Ridgeon", email: "mark@business.test", title: null, company: "Ridgeon Consultancy" },
      business: { name: "Ridgeon Consultancy", address: "1 High Street\nLeeds", phone: "0113 496 0000", email: "hello@ridgeon.test", website: "https://ridgeon.test" },
      blocks: [{ id: "b1", type: "cover", title: "Your new website", subtitle: "For Ashley at Isothermal Services", image: "" }],
      items: [],
      totals: { one_off: 0, monthly: 0, yearly: 0 },
      consent: "By typing your name you agree.",
      issuedAt: "2026-11-20T10:00:00.000Z",
    };
    const pdf = await renderPdf({ content, contentHash: "0".repeat(64), documentId: "00000000-0000-0000-0000-000000000000", versionNumber: 1 });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.equal((await PDFDocument.load(pdf)).getAuthor(), "Ridgeon Consultancy");
    const old = await renderPdf({
      content: { ...content, business: undefined, sender: { ...content.sender, company: "Eclipse" }, logo: null },
      contentHash: "0".repeat(64),
      documentId: "00000000-0000-0000-0000-000000000000",
      versionNumber: 1,
    });
    assert.equal((await PDFDocument.load(old)).getAuthor(), "Eclipse");
  });
});

function chunk(type: string, body: Buffer) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body, Buffer.alloc(4)]);
}
