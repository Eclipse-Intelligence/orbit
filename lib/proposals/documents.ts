import { assertScope } from "@/lib/crm/scopes";
import { createHash, randomBytes } from "node:crypto";
import { readBusinessDetailsInDb } from "@/lib/crm/business-details";
import { getCompany, readCompanyInDb } from "@/lib/crm/companies";
import { getContact, readContactInDb } from "@/lib/crm/contacts";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { sendContactEmail } from "@/lib/crm/inbox";
import { assertOwner, isUuid, recordAudit } from "@/lib/crm/mutate";
import { moveToProposalStageInDb } from "@/lib/crm/opportunities";
import { stableStringify } from "@/lib/crm/normalize";
import type { Actor, Provenance, UserActor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secret";
import { unprintable } from "@/lib/docs/pdf";
import { assertDocsRead, loadPage } from "@/lib/docs/store";
import { getKnowledgeItem, readItem } from "@/lib/knowledge/store";
import { agreementWording, tooLong } from "@/lib/proposals/agreement";
import { getTemplate, parseBlocks, readBlocks, readSettings } from "@/lib/proposals/catalogue";
import {
  consentText,
  CURRENCIES,
  documentHref,
  firstYearValue,
  KIND_NOUNS,
  missingMessage,
  senderCompany,
  sendMessage,
  fieldValues,
  renderBlocks,
  totalLabel,
  totalsOf,
  type Block,
  type Content,
  type Currency,
  type DocumentKind,
  type DocumentStatus,
  type Item,
  type Step,
  type TemplateSettings,
  type Totals,
} from "@/lib/proposals/model";
import { readOriginal } from "@/lib/proposals/original";
import { renderPdf, type PdfEvent, type PdfSignature } from "@/lib/proposals/pdf";
import { signatureImage } from "@/lib/proposals/signature";
import { readSteps, seedSteps } from "@/lib/proposals/steps";
import { siteOrigin } from "@/lib/site-url";
import { appTimeZone, zonedParts } from "@/lib/time";

export type DocumentSummary = {
  id: string;
  kind: DocumentKind;
  title: string;
  status: DocumentStatus | "expired";
  companyId: string | null;
  companyName: string | null;
  contactId: string;
  contactName: string;
  opportunityId: string | null;
  ownerId: string;
  ownerName: string | null;
  currency: Currency;
  totals: Totals;
  totalLabel: string;
  validUntil: string | null;
  sentAt: string | null;
  lastViewedAt: string | null;
  viewCount: number;
  completedAt: string | null;
  updatedAt: string;
  href: string;
};

type DocumentEvent = { id: string; type: string; actor: string; name: string | null; email: string | null; ip: string | null; at: string; data: Record<string, unknown> };

export type SignatureRecord = PdfSignature & { id: string; versionId: string };

export type AgreementSource = { kind: "doc" | "pdf"; id: string; title: string; shared: boolean; editedAt: string | null };

export type DocumentDetail = DocumentSummary & {
  source: AgreementSource | null;
  sourceMissing: string | null;
  templateId: string | null;
  templateName: string | null;
  items: Item[];
  blocks: Block[];
  settings: TemplateSettings;
  declineReason: string | null;
  version: { id: string; number: number; content: Content; hash: string } | null;
  link: string | null;
  preview: Content;
  missing: string[];
  placeholders: string[];
  signatures: SignatureRecord[];
  events: DocumentEvent[];
  files: { issued: boolean; executed: boolean };
  contactEmail: string | null;
  canCountersign: boolean;
  steps: Step[];
};

type DocumentRow = {
  id: string;
  workspace_id: string;
  kind: DocumentKind;
  template_id: string | null;
  page_id: string | null;
  item_id: string | null;
  title: string;
  status: DocumentStatus;
  company_id: string | null;
  company_name: string | null;
  contact_id: string;
  contact_name: string | null;
  opportunity_id: string | null;
  owner_id: string;
  owner_name: string | null;
  currency: Currency;
  items: Item[];
  blocks: unknown;
  settings: unknown;
  valid_until: string | null;
  current_version_id: string | null;
  sent_at: Date | null;
  last_viewed_at: Date | null;
  view_count: number;
  completed_at: Date | null;
  decline_reason: string | null;
  updated_at: Date;
};

const COLUMNS = `d.id, d.workspace_id, d.kind, d.template_id, d.page_id, d.item_id, d.title, d.status, co.id as company_id, co.name as company_name, d.contact_id,
  nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), '') as contact_name, d.opportunity_id, d.owner_id, p.full_name as owner_name,
  d.currency, d.items, d.blocks, d.settings, to_char(d.valid_until, 'YYYY-MM-DD') as valid_until, d.current_version_id, d.sent_at,
  d.last_viewed_at, d.view_count, d.completed_at, d.decline_reason, d.updated_at`;
const FROM = `crm.documents d
  join crm.contacts ct on ct.id = d.contact_id
  left join crm.companies co on co.id = coalesce(d.company_id, case when d.status = 'draft' then ct.company_id end)
  left join crm.profiles p on p.id = d.owner_id`;

const OPEN = new Set<DocumentStatus>(["sent", "viewed"]);
const CERTIFICATE_EVENTS = new Set(["created", "sent", "resent", "viewed", "downloaded", "reopened", "declined", "withdrawn", "client_signed", "countersigned", "completed"]);
const PRICE_MAX = 9_999_999_999;
const CHANGED_WHILE_SENDING = "This changed while you were sending. Reload and try again.";

function publicUrl(token: string) {
  return `${siteOrigin() ?? ""}/p/${token}`;
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function todayKey() {
  const parts = zonedParts(new Date(), appTimeZone());
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function isExpired(status: DocumentStatus, validUntil: string | null) {
  return OPEN.has(status) && Boolean(validUntil) && validUntil! < todayKey();
}

function iso(value: Date | string | null) {
  return value ? new Date(value).toISOString() : null;
}

function toSummary(row: DocumentRow): DocumentSummary {
  const items = Array.isArray(row.items) ? row.items : [];
  const totals = totalsOf(items);
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    status: isExpired(row.status, row.valid_until) ? "expired" : row.status,
    companyId: row.company_id,
    companyName: row.company_name,
    contactId: row.contact_id,
    contactName: row.contact_name ?? "Contact",
    opportunityId: row.opportunity_id,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    currency: row.currency,
    totals,
    totalLabel: totalLabel(totals, row.currency),
    validUntil: row.valid_until,
    sentAt: iso(row.sent_at),
    lastViewedAt: iso(row.last_viewed_at),
    viewCount: row.view_count,
    completedAt: iso(row.completed_at),
    updatedAt: iso(row.updated_at)!,
    href: documentHref(row.id, row.kind),
  };
}

function invalid(message: string, field?: string) {
  return new CrmError("invalid_input", message, 400, field ? { field } : undefined);
}

function actorUser(actor: Actor) {
  return actor.type === "user" ? actor.userId : null;
}

async function readRow(db: Db, actor: Actor, id: string, lock = false) {
  if (!isUuid(id)) throw new CrmError("not_found", "Proposal or agreement not found.", 404);
  const result = await db.query<DocumentRow>(`select ${COLUMNS} from ${FROM} where d.id = $1 and d.workspace_id = $2${lock ? " for update of d" : ""}`, [id, actor.workspaceId]);
  const row = result.rows[0];
  if (!row) throw new CrmError("not_found", "Proposal or agreement not found.", 404);
  return row;
}

async function logEvent(
  db: Db,
  input: { workspaceId: string; documentId: string; versionId?: string | null; type: string; actor: "user" | "client" | "system" | "agent"; userId?: string | null; name?: string | null; email?: string | null; ip?: string | null; userAgent?: string | null; data?: Record<string, unknown> },
) {
  await db.query(
    `insert into crm.document_events (workspace_id, document_id, version_id, type, actor, actor_user_id, name, email, ip, user_agent, data)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
    [
      input.workspaceId,
      input.documentId,
      input.versionId ?? null,
      input.type,
      input.actor,
      input.userId ?? null,
      input.name?.slice(0, 200) ?? null,
      input.email?.slice(0, 320) ?? null,
      input.ip?.slice(0, 100) ?? null,
      input.userAgent?.slice(0, 400) ?? null,
      JSON.stringify(input.data ?? {}),
    ],
  );
}

export async function listDocuments(
  actor: Actor,
  filter: { companyId?: string; contactId?: string; opportunityIds?: string[]; status?: string; kinds?: DocumentKind[]; search?: string; includeArchived?: boolean; limit?: number } = {},
) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const values: unknown[] = [actor.workspaceId];
    const where = ["d.workspace_id = $1"];
    const add = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (!filter.includeArchived) where.push("d.archived_at is null");
    if (filter.companyId && isUuid(filter.companyId)) where.push(`co.id = ${add(filter.companyId)}`);
    if (filter.contactId && isUuid(filter.contactId)) where.push(`d.contact_id = ${add(filter.contactId)}`);
    if (filter.opportunityIds) where.push(`d.opportunity_id = any(${add(filter.opportunityIds.filter(isUuid))}::uuid[])`);
    if (filter.kinds) where.push(`d.kind = any(${add(filter.kinds)}::text[])`);
    if (filter.status === "open") where.push("d.status in ('sent', 'viewed', 'client_signed')");
    else if (filter.status === "expired") where.push(`d.status in ('sent', 'viewed') and d.valid_until < ${add(todayKey())}::date`);
    else if (filter.status && filter.status !== "all") where.push(`d.status = ${add(filter.status)}`);
    if (filter.search?.trim()) {
      const pattern = add(`%${filter.search.trim().replace(/[%_\\]/g, "\\$&")}%`);
      where.push(`(d.title ilike ${pattern} or co.name ilike ${pattern} or concat_ws(' ', ct.first_name, ct.last_name) ilike ${pattern})`);
    }
    const result = await db.query<DocumentRow>(
      `select ${COLUMNS} from ${FROM} where ${where.join(" and ")} order by d.updated_at desc limit ${add(Math.min(Math.max(filter.limit ?? 200, 1), 500))}`,
      values,
    );
    return result.rows.map(toSummary);
  });
}

async function partiesFor(db: Db, actor: Actor, row: { company_id: string | null; contact_id: string; owner_id: string }) {
  const company = row.company_id ? await readCompanyInDb(db, row.company_id, actor.workspaceId) : null;
  const contact = await readContactInDb(db, row.contact_id, actor.workspaceId);
  if (row.company_id && !company) throw new CrmError("not_found", "Company not found.", 404);
  if (!contact) throw new CrmError("not_found", "Contact not found.", 404);
  const owner = await db.query<{ full_name: string | null; email: string | null }>("select full_name, email from crm.profiles where id = $1", [row.owner_id]);
  const sender = { name: owner.rows[0]?.full_name || owner.rows[0]?.email || "Sender", email: owner.rows[0]?.email ?? "" };
  const business = await readBusinessDetailsInDb(db, actor.workspaceId);
  return { company, contact, sender, business, ourCompany: business.name.trim() || sender.name };
}

async function templateLogo(db: Db, templateId: string, fallback: string | null) {
  const result = await db.query<{ settings: unknown }>("select settings from crm.document_templates where id = $1", [templateId]);
  return result.rows[0] ? readSettings(result.rows[0].settings).logo : fallback;
}

async function withDocuments(db: Db, actor: Actor, blocks: Block[]): Promise<Block[]> {
  const ids = [...new Set(blocks.flatMap((block) => (block.type === "documents" ? block.items.map((item) => item.id) : [])))];
  if (ids.length === 0) return blocks;
  const found = await db.query<{ id: string; title: string; kind: string; source_url: string | null; fingerprint: string | null }>(
    `select id, title, kind, source_url, case when content is null then null else encode(sha256(convert_to(content, 'UTF8')), 'hex') end as fingerprint
     from crm.knowledge_items where workspace_id = $1 and id = any($2::uuid[]) and archived_at is null`,
    [actor.workspaceId, ids],
  );
  const byId = new Map(found.rows.map((item) => [item.id, item]));
  return blocks.map((block) => {
    if (block.type !== "documents") return block;
    const items = block.items.flatMap((item) => {
      const current = byId.get(item.id);
      return current ? [{ id: current.id, title: current.title, kind: current.kind, sourceUrl: current.source_url ?? "", fingerprint: current.fingerprint ?? "" }] : [];
    });
    return { ...block, items };
  });
}

async function sourceDoc(db: Db, actor: Actor, row: DocumentRow) {
  if (!row.page_id || row.status !== "draft") return null;
  try {
    assertDocsRead(actor);
    return await loadPage(db, actor, row.page_id);
  } catch (error) {
    if (error instanceof CrmError) return null;
    throw error;
  }
}

async function sourcePdf(db: Db, actor: Actor, row: DocumentRow) {
  if (!row.item_id || row.status !== "draft" || actor.type !== "user") return null;
  return readItem(db, actor.workspaceId, row.item_id);
}

function sourceMissing(actor: Actor, row: DocumentRow) {
  if (row.item_id) return actor.type === "user" ? "This PDF was removed from Knowledge" : "You can't open this PDF";
  return row.page_id ? "You can't open this doc" : "This doc was deleted";
}

async function buildContent(db: Db, actor: Actor, row: DocumentRow, issuedAt: string) {
  const parties = await partiesFor(db, actor, row);
  const items = Array.isArray(row.items) ? row.items : [];
  const settings = readSettings(row.settings);
  const logo = row.status === "draft" && row.template_id ? await templateLogo(db, row.template_id, settings.logo) : settings.logo;
  const values = fieldValues({
    company: parties.company,
    contact: {
      name: parties.contact.name,
      firstName: parties.contact.firstName,
      lastName: parties.contact.lastName,
      jobTitle: parties.contact.jobTitle,
      email: parties.contact.email,
    },
    sender: parties.sender,
    workspace: { name: parties.business.name.trim() },
    proposal: { title: row.title, currency: row.currency, validUntil: row.valid_until, items },
  });
  const doc = await sourceDoc(db, actor, row);
  const pdf = await sourcePdf(db, actor, row);
  const wording = doc ? agreementWording(doc.content, values) : null;
  const rendered = renderBlocks(readBlocks(row.blocks), values);
  const { missing, placeholders: leftOver } = wording ?? rendered;
  const symbols = doc || pdf ? await unprintable(`${row.title}\n${wording?.doc ?? ""}`) : [];
  const placeholders = [...leftOver, ...symbols.filter((symbol) => !leftOver.some((text) => text.includes(symbol)))];
  const blocks = await withDocuments(db, actor, rendered.blocks);
  const content: Content = {
    kind: row.kind,
    title: row.title,
    currency: row.currency,
    validUntil: row.valid_until,
    accent: settings.accent,
    logo,
    client: { name: parties.contact.name, email: parties.contact.email ?? "", title: parties.contact.jobTitle, company: parties.company?.name ?? "" },
    sender: { name: parties.sender.name, email: parties.sender.email, title: null, company: parties.ourCompany },
    business: parties.business,
    blocks,
    ...(wording ? { doc: wording.doc } : {}),
    ...(pdf ? { pdf: { itemId: pdf.id } } : {}),
    items,
    totals: totalsOf(items),
    consent: consentText(row.kind, parties.ourCompany, blocks.some((block) => block.type === "terms")),
    issuedAt,
  };
  const source: AgreementSource | null = doc
    ? { kind: "doc", id: doc.id, title: doc.title, shared: doc.effective_shared, editedAt: iso(doc.edited_at) }
    : pdf
      ? { kind: "pdf", id: pdf.id, title: pdf.title, shared: true, editedAt: null }
      : null;
  return { content, missing, placeholders, contactEmail: parties.contact.email, source };
}

type ItemInput = { productId?: unknown; quantity?: unknown; name?: unknown; description?: unknown; unitPrice?: unknown; billing?: unknown };

async function itemsFrom(db: Db, actor: Actor, input: unknown, currency: Currency): Promise<Item[]> {
  if (!Array.isArray(input)) return [];
  if (input.length > 50) throw invalid("Add up to 50 products.", "items");
  const ids = input.map((item: ItemInput) => item?.productId).filter((id): id is string => typeof id === "string" && isUuid(id));
  const products = ids.length
    ? await db.query<{ id: string; name: string; description: string | null; price_gbp: string | null; price_usd: string | null; billing: Item["billing"] }>(
        "select id, name, description, price_gbp, price_usd, billing from crm.products where workspace_id = $1 and id = any($2::uuid[])",
        [actor.workspaceId, ids],
      )
    : { rows: [] };
  const byId = new Map(products.rows.map((row) => [row.id, row]));
  return input.map((raw: ItemInput, index) => {
    const quantity = Math.max(1, Math.min(10_000, Math.trunc(Number(raw?.quantity ?? 1)) || 1));
    const product = typeof raw?.productId === "string" ? byId.get(raw.productId) : null;
    if (product) {
      const price = currency === "GBP" ? product.price_gbp : product.price_usd;
      if (price === null) throw invalid(`${product.name} has no ${currency === "GBP" ? "pound" : "dollar"} price. Add one in Products, or choose the other currency.`, "items");
      const custom = typeof raw.unitPrice === "number" && Number.isFinite(raw.unitPrice) && raw.unitPrice >= 0 && raw.unitPrice <= PRICE_MAX ? raw.unitPrice : null;
      return {
        productId: product.id,
        name: product.name,
        description: typeof raw.description === "string" ? raw.description.slice(0, 4000) : (product.description ?? ""),
        billing: product.billing,
        unitPrice: Math.round((custom ?? Number(price)) * 100) / 100,
        quantity,
      };
    }
    const name = typeof raw?.name === "string" ? raw.name.trim().slice(0, 120) : "";
    const unitPrice = Number(raw?.unitPrice);
    if (!name || !Number.isFinite(unitPrice) || unitPrice < 0) throw invalid(`Line ${index + 1} needs a product, or a name and a price.`, "items");
    if (unitPrice > PRICE_MAX) throw invalid(`Line ${index + 1} has a price over ${PRICE_MAX.toLocaleString("en-GB")}.`, "items");
    const billing = raw?.billing === "monthly" || raw?.billing === "yearly" ? raw.billing : "one_off";
    return { productId: null, name, description: typeof raw?.description === "string" ? raw.description.slice(0, 4000) : "", billing, unitPrice: Math.round(unitPrice * 100) / 100, quantity };
  });
}

function addDays(days: number) {
  const date = new Date(`${todayKey()}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function whoFor(actor: Actor, kind: DocumentKind, input: { companyId?: unknown; contactId?: unknown; ownerId?: unknown }) {
  const given = typeof input.companyId === "string" && isUuid(input.companyId) ? input.companyId : null;
  if (!given && (kind === "proposal" || input.companyId)) throw invalid("Choose a company.", "companyId");
  if (typeof input.contactId !== "string" || !isUuid(input.contactId)) throw invalid(given ? "Choose a contact at the company." : "Choose a contact.", "contactId");
  const contact = await getContact(actor, input.contactId);
  const companyId = given ?? contact.companyId;
  const company = companyId ? await getCompany(actor, companyId) : null;
  if (company && contact.companyId !== company.id) throw invalid(`${contact.name} isn't at ${company.name}. Choose someone from that company.`, "contactId");
  const ownerId =
    actor.type === "user" ? actor.userId : typeof input.ownerId === "string" && isUuid(input.ownerId) ? input.ownerId : ((company ?? contact).ownerId ?? null);
  if (!ownerId) throw invalid("Choose who sends and countersigns it (ownerId).", "ownerId");
  return { company, contact, ownerId };
}

function titleFrom(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

async function docToSign(db: Db, actor: Actor, id: string) {
  const doc = await loadPage(db, actor, id);
  if (doc.kind !== "note") throw invalid("Choose a doc, not a daily note.", "docId");
  if (doc.archived_at) throw invalid("This doc is archived. Restore it first.", "docId");
  if (tooLong(doc.content)) throw invalid("This doc is too long for an agreement.", "docId");
  return doc;
}

async function pdfToSign(actor: Actor, id: string, fetchImpl?: typeof fetch) {
  if (actor.type !== "user") throw new CrmError("forbidden", "Only a person can make an agreement from a PDF.", 403);
  const item = await getKnowledgeItem(actor, id);
  await readOriginal(item, fetchImpl);
  return item;
}

export async function createAgreement(
  actor: Actor,
  input: { docId?: unknown; itemId?: unknown; contactId?: unknown; title?: unknown; ownerId?: unknown },
  provenance: Provenance = { operation: "create_agreement" },
  fetchImpl?: typeof fetch,
) {
  assertScope(actor.scopes, "opportunities:write");
  if (input.docId && input.itemId) throw invalid("Choose a doc or a PDF, not both.", "docId");
  const fromPdf = Boolean(input.itemId);
  if (!fromPdf) assertDocsRead(actor);
  const sourceId = fromPdf ? input.itemId : input.docId;
  if (typeof sourceId !== "string" || !isUuid(sourceId)) throw invalid(fromPdf ? "Choose a PDF." : "Choose a doc.", fromPdf ? "itemId" : "docId");
  const { company, contact, ownerId } = await whoFor(actor, "agreement", input);
  const item = fromPdf ? await pdfToSign(actor, sourceId, fetchImpl) : null;
  return withActor(actor, async (db) => {
    await assertOwner(db, actor.workspaceId, ownerId);
    const source = item ?? (await docToSign(db, actor, sourceId));
    const title = titleFrom(input.title) || titleFrom(source.title) || `Agreement with ${company?.name ?? contact.name}`;
    const latest = await db.query<{ settings: unknown }>(
      "select settings from crm.document_templates where workspace_id = $1 and status = 'active' order by updated_at desc limit 1",
      [actor.workspaceId],
    );
    const settings = readSettings(latest.rows[0]?.settings ?? {});
    const result = await db.query<{ id: string }>(
      `insert into crm.documents (workspace_id, kind, page_id, item_id, title, company_id, contact_id, owner_id, settings, valid_until, created_by)
       values ($1, 'agreement', $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10) returning id`,
      [actor.workspaceId, fromPdf ? null : source.id, fromPdf ? source.id : null, title, company?.id ?? null, contact.id, ownerId, JSON.stringify(settings), addDays(settings.validDays), actorUser(actor)],
    );
    const id = result.rows[0].id;
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, type: "created", actor: actor.type === "agent" ? "agent" : "user", userId: actorUser(actor) });
    await recordAudit(db, actor, "document.created", "document", id, provenance, { after: { title, kind: "agreement", companyId: company?.id ?? null, contactId: contact.id } });
    return id;
  });
}

export async function createDocument(
  actor: Actor,
  input: { templateId?: unknown; companyId?: unknown; contactId?: unknown; opportunityId?: unknown; currency?: unknown; items?: unknown; title?: unknown; ownerId?: unknown },
  provenance: Provenance = { operation: "create_proposal" },
) {
  assertScope(actor.scopes, "opportunities:write");
  if (typeof input.templateId !== "string") throw invalid("Choose a template.", "templateId");
  const template = await getTemplate(actor, input.templateId);
  if (template.status !== "active") throw invalid("Make this template active first.", "templateId");
  const { company, contact, ownerId } = await whoFor(actor, template.kind, input);
  const currency = CURRENCIES.find((item) => item === input.currency) ?? "GBP";
  const title =
    titleFrom(input.title) ||
    (template.kind === "nda" ? `NDA with ${company?.name ?? contact.name}` : `Proposal for ${company?.name ?? contact.name}`);
  return withActor(actor, async (db) => {
    await assertOwner(db, actor.workspaceId, ownerId);
    const items = await itemsFrom(db, actor, input.items, currency);
    let opportunityId = typeof input.opportunityId === "string" && isUuid(input.opportunityId) ? input.opportunityId : null;
    if (!opportunityId && template.kind === "proposal" && company) {
      const open = await db.query<{ id: string }>(
        `select o.id from crm.opportunities o join crm.pipelines pl on pl.id = o.pipeline_id
         where o.workspace_id = $1 and o.company_id = $2 and o.status = 'open' and o.archived_at is null and pl.kind <> 'board'
         order by o.updated_at desc limit 2`,
        [actor.workspaceId, company.id],
      );
      if (open.rows.length === 1) opportunityId = open.rows[0].id;
    }
    const result = await db.query<{ id: string }>(
      `insert into crm.documents (workspace_id, kind, template_id, title, company_id, contact_id, opportunity_id, owner_id, currency, items, blocks, settings, valid_until, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13, $14) returning id`,
      [
        actor.workspaceId,
        template.kind,
        template.id,
        title,
        company?.id ?? null,
        contact.id,
        opportunityId,
        ownerId,
        currency,
        JSON.stringify(items),
        JSON.stringify(template.blocks),
        JSON.stringify(template.settings),
        addDays(template.settings.validDays),
        actorUser(actor),
      ],
    );
    const id = result.rows[0].id;
    const owner = await db.query<{ full_name: string | null; email: string | null }>("select full_name, email from crm.profiles where id = $1", [ownerId]);
    const sender = { name: owner.rows[0]?.full_name || owner.rows[0]?.email || "Sender", email: owner.rows[0]?.email ?? "" };
    const business = await readBusinessDetailsInDb(db, actor.workspaceId);
    const values = fieldValues({
      company,
      contact: { name: contact.name, firstName: contact.firstName, lastName: contact.lastName, jobTitle: contact.jobTitle, email: contact.email },
      sender,
      workspace: { name: business.name || sender.name },
      proposal: { title, currency, validUntil: addDays(template.settings.validDays), items },
    });
    await seedSteps(db, actor, id, renderBlocks(template.blocks, values).blocks);
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, type: "created", actor: actor.type === "agent" ? "agent" : "user", userId: actorUser(actor), data: { template: template.name } });
    await recordAudit(db, actor, "document.created", "document", id, provenance, { after: { title, kind: template.kind, companyId: company?.id ?? null, contactId: contact.id } });
    return id;
  });
}

export async function getDocument(actor: Actor, id: string): Promise<DocumentDetail> {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const row = await readRow(db, actor, id);
    const built = await buildContent(db, actor, row, new Date().toISOString());
    const version = row.current_version_id
      ? (
          await db.query<{ id: string; number: number; content: Content; content_hash: string }>(
            "select id, number, content, content_hash from crm.document_versions where id = $1",
            [row.current_version_id],
          )
        ).rows[0]
      : undefined;
    const link = row.current_version_id
      ? (
          await db.query<{ token_cipher: string }>(
            "select token_cipher from crm.document_links where document_id = $1 and revoked_at is null order by created_at desc limit 1",
            [row.id],
          )
        ).rows[0]
      : undefined;
    const signatures = await db.query<SignatureRow>(`select ${SIGNATURE_COLUMNS} from crm.document_signatures where document_id = $1 order by signed_at`, [row.id]);
    const events = await db.query<{ id: string; type: string; actor: string; name: string | null; email: string | null; ip: string | null; occurred_at: Date; data: Record<string, unknown> }>(
      "select id, type, actor, name, email, ip, occurred_at, data from crm.document_events where document_id = $1 order by occurred_at, id",
      [row.id],
    );
    const files = await db.query<{ kind: string }>("select kind from crm.document_files where document_id = $1 and version_id = $2", [row.id, row.current_version_id]);
    const template = row.template_id ? await db.query<{ name: string }>("select name from crm.document_templates where id = $1", [row.template_id]) : null;
    const role = actor.type === "user" ? actor.role : null;
    return {
      ...toSummary(row),
      source: built.source,
      sourceMissing: row.kind === "agreement" && row.status === "draft" && !built.source ? sourceMissing(actor, row) : null,
      templateId: row.template_id,
      templateName: template?.rows[0]?.name ?? null,
      items: Array.isArray(row.items) ? row.items : [],
      blocks: readBlocks(row.blocks),
      settings: readSettings(row.settings),
      declineReason: row.decline_reason,
      version: version ? { id: version.id, number: version.number, content: version.content, hash: version.content_hash } : null,
      link: link ? publicUrl(decryptSecret(link.token_cipher)) : null,
      preview: built.content,
      missing: built.missing,
      placeholders: built.placeholders,
      signatures: signatures.rows.filter((signature) => signature.version_id === row.current_version_id).map(toSignature),
      events: events.rows.map((event) => ({ id: event.id, type: event.type, actor: event.actor, name: event.name, email: event.email, ip: event.ip, at: iso(event.occurred_at)!, data: event.data ?? {} })),
      files: { issued: files.rows.some((file) => file.kind === "issued"), executed: files.rows.some((file) => file.kind === "executed") },
      contactEmail: built.contactEmail,
      canCountersign: row.status === "client_signed" && actor.type === "user" && (actor.userId === row.owner_id || role === "owner" || role === "admin"),
      steps: await readSteps(db, row.id),
    };
  });
}

type SignatureRow = {
  id: string;
  version_id: string;
  role: "client" | "sender";
  name: string;
  email: string;
  title: string | null;
  company: string | null;
  signature_text: string;
  signature_image: string | null;
  method: string;
  ip: string | null;
  user_agent: string | null;
  consent: string | null;
  signed_at: Date;
};

const SIGNATURE_COLUMNS = "id, version_id, role, name, email, title, company, signature_text, signature_image, method, ip, user_agent, consent, signed_at";

function toSignature(row: SignatureRow): SignatureRecord {
  return {
    id: row.id,
    versionId: row.version_id,
    role: row.role,
    name: row.name,
    email: row.email,
    title: row.title,
    company: row.company,
    signatureText: row.signature_text,
    signatureImage: row.signature_image,
    signedAt: iso(row.signed_at)!,
    ip: row.ip,
    method: row.method,
    userAgent: row.user_agent,
    consent: row.consent,
  };
}

export async function updateDocument(
  actor: Actor,
  id: string,
  input: { title?: unknown; currency?: unknown; items?: unknown; blocks?: unknown; validUntil?: unknown; contactId?: unknown },
  provenance: Provenance = { operation: "update_proposal" },
) {
  assertScope(actor.scopes, "opportunities:write");
  return withActor(actor, async (db) => {
    const row = await readRow(db, actor, id);
    if (row.status !== "draft") throw invalid("This has been sent. Choose Make changes first.", "status");
    if (row.kind === "agreement") {
      if (input.blocks !== undefined) throw invalid(row.item_id ? "The wording is the PDF's own. Make a new agreement from a changed PDF." : "The wording comes from the doc. Change the doc instead.", "blocks");
      if (input.items !== undefined || input.currency !== undefined) throw invalid(`An agreement has no products or prices. Put them in the ${row.item_id ? "PDF" : "doc"}.`, "items");
    }
    const sets: string[] = [];
    const values: unknown[] = [id];
    const set = (column: string, value: unknown, cast = "") => {
      values.push(value);
      sets.push(`${column} = $${values.length}${cast}`);
    };
    if (input.title !== undefined) {
      const title = typeof input.title === "string" ? input.title.replace(/\s+/g, " ").trim() : "";
      if (!title || title.length > 200) throw invalid("Give it a title of up to 200 characters.", "title");
      set("title", title);
    }
    const currency = input.currency === undefined ? row.currency : CURRENCIES.find((item) => item === input.currency);
    if (!currency) throw invalid("Choose pounds or dollars.", "currency");
    if (input.currency !== undefined) set("currency", currency);
    if (input.items !== undefined) set("items", JSON.stringify(await itemsFrom(db, actor, input.items, currency)), "::jsonb");
    else if (input.currency !== undefined && currency !== row.currency) {
      set("items", JSON.stringify(await itemsFrom(db, actor, (row.items ?? []).map((item) => (item.productId ? { ...item, unitPrice: undefined } : item)), currency)), "::jsonb");
    }
    if (input.blocks !== undefined) set("blocks", JSON.stringify(parseBlocks(input.blocks)), "::jsonb");
    if (input.validUntil !== undefined) {
      const value = typeof input.validUntil === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.validUntil) ? input.validUntil : null;
      if (input.validUntil && !value) throw invalid("Choose a valid date.", "validUntil");
      set("valid_until", value);
    }
    if (input.contactId !== undefined) {
      if (typeof input.contactId !== "string" || !isUuid(input.contactId)) throw invalid("Choose a contact.", "contactId");
      const contact = await readContactInDb(db, input.contactId, actor.workspaceId);
      if (!contact) throw new CrmError("not_found", "Contact not found.", 404);
      if (row.kind === "proposal" && contact.companyId !== row.company_id) throw invalid(`${contact.name} isn't at ${row.company_name}.`, "contactId");
      set("contact_id", contact.id);
      set("company_id", contact.companyId);
    }
    if (sets.length === 0) return;
    await db.query(`update crm.documents set ${sets.join(", ")}, updated_at = now() where id = $1`, values);
    await recordAudit(db, actor, "document.updated", "document", id, provenance, { fields: Object.keys(input) });
  });
}

export async function reviseDocument(actor: Actor, id: string, provenance: Provenance = { operation: "revise_proposal" }) {
  assertScope(actor.scopes, "opportunities:write");
  await withActor(actor, async (db) => {
    const row = await readRow(db, actor, id, true);
    if (!OPEN.has(row.status) && row.status !== "declined" && row.status !== "withdrawn") throw invalid(`Only a sent, declined or withdrawn ${KIND_NOUNS[row.kind]} can be changed.`, "status");
    await db.query("update crm.documents set status = 'draft', withdrawn_at = null, declined_at = null, decline_reason = null, updated_at = now() where id = $1", [id]);
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, versionId: row.current_version_id, type: "reopened", actor: actor.type === "agent" ? "agent" : "user", userId: actorUser(actor) });
    await recordAudit(db, actor, "document.reopened", "document", id, provenance, {});
  });
}

export async function withdrawDocument(actor: Actor, id: string, provenance: Provenance = { operation: "withdraw_proposal" }) {
  assertScope(actor.scopes, "opportunities:write");
  await withActor(actor, async (db) => {
    const row = await readRow(db, actor, id, true);
    if (!OPEN.has(row.status) && row.status !== "client_signed" && !(row.status === "draft" && row.current_version_id)) throw invalid(`Only a sent ${KIND_NOUNS[row.kind]} can be withdrawn.`, "status");
    await db.query("update crm.document_links set revoked_at = now() where document_id = $1 and revoked_at is null", [id]);
    await db.query("update crm.documents set status = 'withdrawn', withdrawn_at = now(), updated_at = now() where id = $1", [id]);
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, versionId: row.current_version_id, type: "withdrawn", actor: actor.type === "agent" ? "agent" : "user", userId: actorUser(actor) });
    await recordAudit(db, actor, "document.withdrawn", "document", id, provenance, {});
  });
}

export async function archiveDocument(actor: Actor, id: string, archived: boolean) {
  assertScope(actor.scopes, "opportunities:write");
  await withActor(actor, async (db) => {
    const row = await readRow(db, actor, id, true);
    if (archived && row.status === "draft" && !row.current_version_id) {
      const removed = await db.query("delete from crm.documents where id = $1 and status = 'draft' and current_version_id is null returning id", [id]);
      if ((removed.rowCount ?? 0) > 0) await recordAudit(db, actor, "document.deleted", "document", id, { operation: "delete_proposal" }, { title: row.title });
      return;
    }
    if (archived && (OPEN.has(row.status) || row.status === "client_signed" || row.status === "draft")) {
      throw invalid("Withdraw it first, so the client's link stops working.", "status");
    }
    await db.query("update crm.documents set archived_at = $2, updated_at = now() where id = $1", [id, archived ? new Date().toISOString() : null]);
    await recordAudit(db, actor, archived ? "document.archived" : "document.restored", "document", id, { operation: archived ? "archive_proposal" : "restore_proposal" }, { title: row.title });
  });
}

async function draftPdf(actor: UserActor, id: string, fetchImpl?: typeof fetch) {
  const item = await withActor(actor, async (db) => sourcePdf(db, actor, await readRow(db, actor, id)));
  return item ? readOriginal(item, fetchImpl) : null;
}

export async function sendDocument(
  actor: UserActor,
  id: string,
  input: { subject?: unknown; message?: unknown; from?: unknown; email?: boolean } = {},
  options: { fetchImpl?: typeof fetch; provenance?: Provenance } = {},
) {
  const provenance = options.provenance ?? { operation: "send_proposal" };
  const original = await draftPdf(actor, id, options.fetchImpl);
  const prepared = await withActor(actor, async (db) => {
    const row = await readRow(db, actor, id, true);
    if (row.status === "completed" || row.status === "client_signed") throw invalid("This has already been signed.", "status");
    if (OPEN.has(row.status) && row.current_version_id) {
      if (isExpired(row.status, row.valid_until)) throw invalid("This has expired. Choose Make changes and set a later date.", "validUntil");
      const link = await db.query<{ token_cipher: string }>(
        "select token_cipher from crm.document_links where document_id = $1 and revoked_at is null order by created_at desc limit 1",
        [id],
      );
      if (link.rows[0]) return { row, token: decryptSecret(link.rows[0].token_cipher), versionId: row.current_version_id, resend: true };
    }
    if (row.status !== "draft") throw invalid("Choose Make changes first, then send it again.", "status");
    if (row.template_id) {
      const template = await db.query<{ status: string }>("select status from crm.document_templates where id = $1", [row.template_id]);
      if (template.rows[0] && template.rows[0].status !== "active") throw invalid("Make its template active to send this.", "template");
    }
    if (row.valid_until && row.valid_until < todayKey()) throw invalid("The valid-until date has passed. Choose a later date.", "validUntil");
    const issuedAt = new Date().toISOString();
    const built = await buildContent(db, actor, row, issuedAt);
    if (row.kind === "agreement" && !built.source) {
      throw invalid(row.page_id ? "You can't open this doc, so you can't send it." : `${sourceMissing(actor, row)}. Delete this draft and make a new one.`, "docId");
    }
    if (built.content.doc !== undefined) {
      if (!built.content.doc.trim()) throw invalid("This doc is empty.", "docId");
      if (tooLong(built.content.doc)) throw invalid("This doc is too long for an agreement.", "docId");
    }
    if (built.content.pdf) {
      if (!original) throw new CrmError("conflict", CHANGED_WHILE_SENDING, 409);
      built.content.pdf = { ...built.content.pdf, pages: original.pages, sha256: original.sha256 };
    }
    if (built.missing.length) throw invalid(missingMessage(built.missing), "blocks");
    if (built.placeholders.length) throw invalid(`Replace ${built.placeholders.join(", ")} with your own wording before sending.`, "blocks");
    if (!built.contactEmail) throw invalid(`${row.contact_name ?? "The contact"} has no email address.`, "contactId");
    if (row.kind === "proposal" && built.content.items.length === 0) throw invalid("Add at least one product before sending.", "items");
    const number = ((await db.query<{ number: number }>("select coalesce(max(number), 0) + 1 as number from crm.document_versions where document_id = $1", [id])).rows[0]?.number ?? 1);
    const hash = sha256(stableStringify(built.content));
    const version = await db.query<{ id: string }>(
      `insert into crm.document_versions (workspace_id, document_id, number, content, content_hash, created_by) values ($1, $2, $3, $4::jsonb, $5, $6) returning id`,
      [actor.workspaceId, id, number, JSON.stringify(built.content), hash, actor.userId],
    );
    const versionId = version.rows[0].id;
    const pdf = await renderPdf({ content: built.content, contentHash: hash, documentId: id, versionNumber: number, original: original?.data });
    await db.query(
      "insert into crm.document_files (workspace_id, document_id, version_id, kind, data, sha256) values ($1, $2, $3, 'issued', $4, $5)",
      [actor.workspaceId, id, versionId, pdf, sha256(pdf)],
    );
    const kept = await db.query<{ token_cipher: string; email: string }>(
      "select token_cipher, email from crm.document_links where document_id = $1 and revoked_at is null order by created_at desc limit 1",
      [id],
    );
    let token: string;
    if (kept.rows[0] && kept.rows[0].email === built.contactEmail.toLowerCase()) {
      token = decryptSecret(kept.rows[0].token_cipher);
    } else {
      token = randomBytes(24).toString("base64url");
      await db.query("update crm.document_links set revoked_at = now() where document_id = $1 and revoked_at is null", [id]);
      await db.query(
        "insert into crm.document_links (workspace_id, document_id, version_id, email, token_hash, token_cipher) values ($1, $2, $3, $4, $5, $6)",
        [actor.workspaceId, id, versionId, built.contactEmail.toLowerCase(), hashToken(token), encryptSecret(token)],
      );
    }
    if (row.kind === "proposal" && row.company_id && row.company_name) {
      const placed = await moveToProposalStageInDb(
        db,
        actor,
        {
          companyId: row.company_id,
          contactId: row.contact_id,
          companyName: row.company_name,
          opportunityId: row.opportunity_id,
          value: firstYearValue(totalsOf(row.items)),
          currency: row.currency,
          ownerId: row.owner_id,
        },
        { ...provenance, operation: "proposal_stage" },
      );
      if (placed.opportunityId && placed.opportunityId !== row.opportunity_id) {
        await db.query("update crm.documents set opportunity_id = $2 where id = $1", [id, placed.opportunityId]);
      }
    }
    const moved = await db.query(
      "update crm.documents set status = 'sent', current_version_id = $2, company_id = $3, sent_at = now(), withdrawn_at = null, declined_at = null, decline_reason = null, updated_at = now() where id = $1 and status = 'draft' returning id",
      [id, versionId, row.company_id],
    );
    if (moved.rowCount === 0) throw new CrmError("conflict", CHANGED_WHILE_SENDING, 409);
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, versionId, type: "sent", actor: "user", userId: actor.userId, email: built.contactEmail, data: { version: number, hash, emailRequested: input.email !== false } });
    await recordAudit(db, actor, "document.sent", "document", id, provenance, { version: number, title: row.title });
    return { row, token, versionId, resend: false };
  });
  const url = publicUrl(prepared.token);
  let warning: string | null = null;
  if (input.email !== false) {
    const message =
      typeof input.message === "string" && input.message.trim()
        ? input.message.trim().slice(0, 8000)
        : sendMessage(prepared.row.contact_name, prepared.row.kind, prepared.row.company_name);
    const subject = typeof input.subject === "string" && input.subject.trim() ? input.subject.trim().slice(0, 300) : prepared.row.title;
    let emailed = true;
    try {
      const sent = await sendContactEmail(
        actor,
        prepared.row.contact_id,
        { subject, body: `${message}\n\n${url}`, from: typeof input.from === "string" ? input.from : null, suppression: "warn" },
        options.fetchImpl,
      );
      warning = sent.warning;
    } catch (error) {
      emailed = false;
      warning = `The email didn't send: ${error instanceof Error ? error.message : "try again"}. Copy the link instead.`;
    }
    if (prepared.resend && emailed) {
      await withActor(actor, (db) =>
        logEvent(db, { workspaceId: actor.workspaceId, documentId: id, versionId: prepared.versionId, type: "resent", actor: "user", userId: actor.userId }),
      );
    }
  }
  return { url, warning };
}

export async function countersignDocument(
  actor: UserActor,
  id: string,
  input: { signatureText?: unknown; title?: unknown; signatureImage?: unknown },
  meta: { ip?: string | null; userAgent?: string | null } = {},
) {
  const signatureText = typeof input.signatureText === "string" ? input.signatureText.replace(/\s+/g, " ").trim() : "";
  if (signatureText.length < 2 || signatureText.length > 200) throw invalid("Type your full name to sign.", "signatureText");
  const image = input.signatureImage === undefined || input.signatureImage === null ? null : signatureImage(input.signatureImage);
  if (input.signatureImage && !image) throw invalid("That signature couldn't be read. Clear it and draw it again.", "signatureImage");
  await withActor(actor, async (db) => {
    const row = await readRow(db, actor, id, true);
    if (row.status !== "client_signed" || !row.current_version_id) throw invalid("It can be countersigned once the client has signed.", "status");
    const clientSigned = await db.query("select 1 from crm.document_signatures where version_id = $1 and role = 'client'", [row.current_version_id]);
    if (clientSigned.rowCount === 0) throw invalid("The client hasn't signed this version.", "status");
    if (actor.userId !== row.owner_id && actor.role !== "owner" && actor.role !== "admin") throw new CrmError("forbidden", `Only the ${KIND_NOUNS[row.kind]}'s owner or an admin can countersign.`, 403);
    const version = await db.query<{ content: Content }>("select content from crm.document_versions where id = $1", [row.current_version_id]);
    const content = version.rows[0].content;
    await db.query(
      `insert into crm.document_signatures (workspace_id, document_id, version_id, role, name, email, title, company, signature_text, signature_image, consent, method, user_id, ip, user_agent)
       values ($1, $2, $3, 'sender', $4, $5, $6, $7, $8, $9, $10, 'orbit_login', $11, $12, $13)`,
      [
        actor.workspaceId,
        id,
        row.current_version_id,
        actor.fullName || actor.email,
        actor.email,
        typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 200) : null,
        senderCompany(content),
        signatureText,
        image,
        content.consent,
        actor.userId,
        meta.ip?.slice(0, 100) ?? null,
        meta.userAgent?.slice(0, 400) ?? null,
      ],
    );
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, versionId: row.current_version_id, type: "countersigned", actor: "user", userId: actor.userId, name: actor.fullName, email: actor.email, ip: meta.ip, userAgent: meta.userAgent });
    const moved = await db.query("update crm.documents set status = 'completed', completed_at = now(), updated_at = now() where id = $1 and status = 'client_signed' returning id", [id]);
    if (moved.rowCount === 0) throw new CrmError("conflict", "This changed while you were signing. Reload and try again.", 409);
    await logEvent(db, { workspaceId: actor.workspaceId, documentId: id, versionId: row.current_version_id, type: "completed", actor: "system" });
    await storeExecuted(db, actor.workspaceId, id, row.current_version_id);
    await recordAudit(db, actor, "document.completed", "document", id, { operation: "countersign_proposal" }, { title: row.title });
  });
  const detail = await getDocument(actor, id);
  let emailed = false;
  if (detail.link) {
    const first = detail.contactName.split(/\s+/)[0] || "there";
    emailed = await sendContactEmail(actor, detail.contactId, {
      subject: `Signed: ${detail.title}`,
      body: `Hi ${first},\n\nWe've countersigned ${detail.title}, so it's now fully signed. You can download the signed copy here:\n\n${detail.link}`,
      suppression: "warn",
    }).then(
      () => true,
      (error) => {
        console.error("Signed copy email failed", error);
        return false;
      },
    );
  }
  return { ...detail, emailed };
}

async function storeExecuted(db: Db, workspaceId: string, documentId: string, versionId: string) {
  const version = await db.query<{ number: number; content: Content; content_hash: string }>("select number, content, content_hash from crm.document_versions where id = $1", [versionId]);
  const signatures = await db.query<SignatureRow>(`select ${SIGNATURE_COLUMNS} from crm.document_signatures where version_id = $1 order by signed_at`, [versionId]);
  const events = await db.query<{ type: string; occurred_at: Date; name: string | null; email: string | null; ip: string | null }>(
    "select type, occurred_at, name, email, ip from crm.document_events where document_id = $1 and (version_id = $2 or version_id is null) order by occurred_at, id",
    [documentId, versionId],
  );
  const pdfEvents: PdfEvent[] = events.rows
    .filter((event) => CERTIFICATE_EVENTS.has(event.type))
    .map((event) => ({ type: event.type, at: new Date(event.occurred_at).toISOString(), who: event.name ?? event.email, ip: event.ip }));
  const { content } = version.rows[0];
  const issued = content.pdf ? await db.query<{ data: Buffer }>("select data from crm.document_files where version_id = $1 and kind = 'issued'", [versionId]) : null;
  const pdf = await renderPdf({
    content,
    original: issued?.rows[0]?.data,
    contentHash: version.rows[0].content_hash,
    documentId,
    versionNumber: version.rows[0].number,
    signatures: signatures.rows.map(toSignature),
    events: pdfEvents,
  });
  await db.query(
    `insert into crm.document_files (workspace_id, document_id, version_id, kind, data, sha256) values ($1, $2, $3, 'executed', $4, $5)
     on conflict (version_id, kind) do nothing`,
    [workspaceId, documentId, versionId, pdf, sha256(pdf)],
  );
}

export async function documentFile(actor: Actor, id: string, kind: "issued" | "executed") {
  return withActor(actor, async (db) => {
    const row = await readRow(db, actor, id);
    if (!row.current_version_id) throw new CrmError("not_found", "There's no PDF until it's sent.", 404);
    const file = await db.query<{ data: Buffer }>("select data from crm.document_files where version_id = $1 and kind = $2", [row.current_version_id, kind]);
    if (!file.rows[0]) throw new CrmError("not_found", kind === "executed" ? "The signed PDF is ready once both parties have signed." : "PDF not found.", 404);
    return { data: file.rows[0].data, filename: `${row.title.replace(/[^\w\s.-]+/g, "").trim().slice(0, 80) || KIND_NOUNS[row.kind]}${kind === "executed" ? " (signed)" : ""}.pdf` };
  });
}

export async function wordingFile(actor: UserActor, id: string, fetchImpl?: typeof fetch) {
  const draft = await draftPdf(actor, id, fetchImpl);
  return draft ? { data: draft.data, filename: "agreement.pdf" } : documentFile(actor, id, "issued");
}

export { logEvent, readRow, toSignature, SIGNATURE_COLUMNS, type SignatureRow };

export type DealProposal = { id: string; title: string; status: DocumentSummary["status"]; href: string };

export async function proposalsForDeals(actor: Actor, deals: { id: string; companyId: string | null }[]) {
  const companies = [...new Set(deals.map((deal) => deal.companyId).filter((id): id is string => Boolean(id)))];
  if (companies.length === 0) return {} as Record<string, DealProposal>;
  const rows = await withActor(actor, async (db) => {
    const result = await db.query<{ id: string; title: string; status: DocumentStatus; valid_until: string | null; company_id: string; opportunity_id: string | null }>(
      `select id, title, status, to_char(valid_until, 'YYYY-MM-DD') as valid_until, company_id, opportunity_id from crm.documents
       where workspace_id = $1 and kind = 'proposal' and archived_at is null and company_id = any($2::uuid[])
       order by updated_at desc`,
      [actor.workspaceId, companies],
    );
    return result.rows;
  });
  const map: Record<string, DealProposal> = {};
  for (const deal of deals) {
    const linked = rows.find((row) => row.opportunity_id === deal.id) ?? rows.find((row) => !row.opportunity_id && row.company_id === deal.companyId);
    if (linked) map[deal.id] = { id: linked.id, title: linked.title, status: isExpired(linked.status, linked.valid_until) ? "expired" : linked.status, href: documentHref(linked.id, "proposal") };
  }
  return map;
}
