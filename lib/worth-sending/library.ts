import { createHash } from "node:crypto";
import { brandOrEmpty } from "@/lib/crm/brand";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import type { UserActor } from "@/lib/crm/types";
import { workspaceActors } from "@/lib/crm/workspaces";
import { chunkText } from "@/lib/knowledge/chunk";
import { readYouTube, youtubeId } from "@/lib/knowledge/media";
import { mapSite } from "@/lib/knowledge/site";
import { searchKnowledge } from "@/lib/knowledge/search";
import { embedTexts } from "@/lib/llm";
import { researchMail } from "@/lib/mail/subscriptions";
import { readerClient, ReadwiseError } from "@/lib/readwise";
import { decryptToken, readReadwiseKey } from "@/lib/readwise/keys";
import { readRecallKey } from "@/lib/recall/keys";
import { recallSearch } from "@/lib/recall/live";
import type { Renderer } from "@/lib/browserbase";
import { readWebPage, type Lookup } from "@/lib/web-page";

export type SourceKind = "readwise" | "recall" | "knowledge" | "newsletter" | "website";

export type Passage = { kind: SourceKind; key: string; ref: string; title: string; url: string | null; at: Date | null; text: string; finding: string };

export type LibraryOptions = { deadline: number; now: Date; fetchImpl?: typeof fetch; lookup?: Lookup; render?: Renderer | null };

export type Library = {
  passages: { passage: Passage; vector: number[] }[];
  connectedAt: { readwise: Date | null; recall: Date | null };
  complete: boolean;
};

const HIGHLIGHTS_MAX = 6_000;
const EMBED_BATCH = 256;
const EMBED_PARALLEL = 3;
const NEWSLETTER_DAYS = 30;
const NEWSLETTERS_MAX = 200;
const ARTICLES_MAX = 60;
const READ_PARALLEL = 6;
const NEAR_ENOUGH = 0.3;
const NEAREST = 8;
const RECALL_CARDS = 5;
const RECALL_PASSAGES = 3;
const KNOWLEDGE_HITS = 6;
const PASSAGE_CHARS = 1_500;
const PRIVATE_HOSTS = /(^|\.)(readwise\.io|getrecall\.ai|recall\.it|mail\.google\.com|outlook\.(office|live)\.com|notion\.so|notion\.site|dropbox\.com|loom\.com|onedrive\.live\.com|1drv\.ms|box\.com|wetransfer\.com|docs\.google\.com|drive\.google\.com|sharepoint\.com)$/i;
const ARTICLE_PATH = /^\/(articles?|blog|notes|insights?|guides?|posts?|resources|news|learn)\/[^/]+/i;
const TRACKING = /^(utm_|fbclid$|gclid$|mc_|ref$|_hs)/i;

export function publicUrl(value: string | null | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || PRIVATE_HOSTS.test(url.hostname)) return null;
    for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
    url.hash = "";
    return url.href.length <= 2_000 ? url.href : null;
  } catch {
    return null;
  }
}

export function sourceKey(url: string | null, title: string) {
  const page = url ? new URL(url) : null;
  const identity = page
    ? `${page.hostname.toLowerCase().replace(/^www\./, "")}${page.pathname.replace(/\/+$/, "")}${page.search}`
    : `title:${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()}`;
  return createHash("sha256").update(identity).digest("hex").slice(0, 40);
}

function dated(value: string | null | undefined) {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? new Date(time) : null;
}

function plain(text: string) {
  return text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
}

function passage(kind: SourceKind, ref: string, rawTitle: string | null, rawUrl: string | null, at: Date | null, text: string, extra = ""): Passage {
  const url = publicUrl(rawUrl);
  const title = (rawTitle ?? "").replace(/\s+/g, " ").trim().slice(0, 300) || "Untitled";
  const words = plain(text).slice(0, PASSAGE_CHARS);
  return { kind, ref, title, url, key: sourceKey(url, title), at, text: words, finding: `${title}\n${words}${extra ? `\n${extra}` : ""}`.slice(0, 4_000) };
}

async function pool<T, R>(items: T[], size: number, work: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
}

async function highlights(token: string, since: Date | null, options: LibraryOptions) {
  const api = readerClient({ token, fetchImpl: options.fetchImpl, deadline: options.deadline });
  const found = await api.highlights(since ? { updatedAfter: since.toISOString() } : {});
  return found
    .map((item) => passage("readwise", item.id, item.title, item.sourceUrl, dated(item.addedAt), item.text, item.note ?? ""))
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
    .slice(0, HIGHLIGHTS_MAX);
}

async function newsletters(actor: UserActor, since: Date | null, options: LibraryOptions) {
  const hours = since ? Math.ceil((options.now.getTime() - since.getTime()) / 3_600_000) + 1 : NEWSLETTER_DAYS * 24;
  const workspaceIds = (await workspaceActors(actor)).map((item) => item.workspaceId);
  const found = await researchMail(actor, { hours, limit: NEWSLETTERS_MAX, workspaceIds });
  return found.flatMap((email) =>
    chunkText(email.text).map((text) => ({
      ...passage("newsletter", email.id, email.subject || email.name || email.from, null, dated(email.receivedAt), text),
      key: sourceKey(null, `newsletter ${email.id}`),
    })),
  );
}

async function articles(actor: UserActor, options: LibraryOptions) {
  const { website } = await brandOrEmpty(actor);
  if (!website) return [];
  const web = { fetchImpl: options.fetchImpl, lookup: options.lookup, render: options.render };
  const site = await mapSite(website, { ...web, deadline: options.deadline });
  const pages = site.pages
    .filter((page) => ARTICLE_PATH.test(page.path))
    .sort((a, b) => (dated(b.lastModified)?.getTime() ?? 0) - (dated(a.lastModified)?.getTime() ?? 0))
    .slice(0, ARTICLES_MAX);
  const read = await pool(pages, READ_PARALLEL, async (page) => {
    if (Date.now() > options.deadline) return [];
    const opened = await readWebPage(page.url, web).catch(() => null);
    return opened ? chunkText(opened.text).map((text) => passage("website", page.url, opened.title, page.url, dated(page.lastModified), text)) : [];
  });
  return read.flat();
}

export async function loadLibrary(actor: UserActor, since: Date | null, options: LibraryOptions): Promise<Library> {
  const [readwise, recall] = [await readReadwiseKey(actor), await readRecallKey(actor)];
  const token = readwise ? decryptToken(readwise) : null;
  const readwiseSince = since && readwise && readwise.connected_at < since ? since : null;
  let complete = true;
  const tolerate = (what: string, blocking: boolean) => (error: unknown) => {
    console.error(`Reading ${what} for Worth sending failed`, error instanceof Error ? error.message : error);
    const refused = error instanceof ReadwiseError && (error.status === 401 || error.status === 403);
    if (blocking && !refused) complete = false;
    return [] as Passage[];
  };
  const found = await Promise.all([
    token ? highlights(token, readwiseSince, options).catch(tolerate("Readwise", true)) : [],
    newsletters(actor, since, options).catch(tolerate("newsletters", true)),
    articles(actor, options).catch(tolerate("the website", false)),
  ]);
  const passages = found
    .flat()
    .filter((item) => item.text.length >= 40)
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0));
  const embedded: Library["passages"] = [];
  while (embedded.length < passages.length && Date.now() < options.deadline) {
    const batches = Array.from({ length: EMBED_PARALLEL }, (_, index) => passages.slice(embedded.length + index * EMBED_BATCH, embedded.length + (index + 1) * EMBED_BATCH)).filter((batch) => batch.length);
    const vectors = await Promise.all(batches.map((batch) => embedTexts(batch.map((item) => item.finding), { fetchImpl: options.fetchImpl })));
    embedded.push(...batches.flatMap((batch, index) => batch.map((item, position) => ({ passage: item, vector: vectors[index][position] }))));
  }
  if (embedded.length < passages.length) {
    complete = false;
    console.error(`Worth sending ran out of time after the newest ${embedded.length} of ${passages.length} passages`);
  }
  return {
    passages: embedded,
    connectedAt: { readwise: readwise?.connected_at ?? null, recall: recall?.connected_at ?? null },
    complete,
  };
}

function similarity(a: number[], b: number[]) {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    left += a[index] * a[index];
    right += b[index] * b[index];
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
}

function newSince(checkedAt: Date | null, at: Date | null, connectedAt: Date | null) {
  if (!checkedAt || (connectedAt && connectedAt > checkedAt)) return true;
  return at !== null && at > checkedAt;
}

async function fromRecall(actor: UserActor, query: string, checkedAt: Date | null, options: LibraryOptions) {
  const result = await recallSearch(actor, { query, ...(checkedAt ? { from: checkedAt.toISOString() } : {}) }, { fetchImpl: options.fetchImpl, deadline: options.deadline });
  if (!("totalCards" in result)) return [];
  return result.cards
    .slice(0, RECALL_CARDS)
    .flatMap((card) => (card.passages ?? []).slice(0, RECALL_PASSAGES).map((item) => passage("recall", card.cardId, card.title, card.sourceUrl, dated(card.createdAt), item.text)));
}

async function fromKnowledge(actor: UserActor, query: string, checkedAt: Date | null, options: LibraryOptions) {
  const { hits } = await searchKnowledge(actor, { query, scope: "eclipse", limit: KNOWLEDGE_HITS }, { fetchImpl: options.fetchImpl });
  const linked = hits.filter((hit) => publicUrl(hit.sourceUrl));
  if (!linked.length) return [];
  const added = await withActor(actor, (db) =>
    db.query<{ id: string; created_at: Date }>("select id, created_at from crm.knowledge_items where id = any($1::uuid[])", [[...new Set(linked.map((hit) => hit.itemId))]]),
  );
  const times = new Map(added.rows.map((row) => [row.id, row.created_at]));
  return linked
    .map((hit) => passage("knowledge", hit.itemId, hit.title, hit.sourceUrl, times.get(hit.itemId) ?? null, hit.text))
    .filter((item) => newSince(checkedAt, item.at, null));
}

export async function findPassages(actor: UserActor, library: Library, query: string, checkedAt: Date | null, options: LibraryOptions) {
  const [vector] = await embedTexts([query], { fetchImpl: options.fetchImpl });
  const near = library.passages
    .filter(({ passage: item }) => newSince(checkedAt, item.at, item.kind === "readwise" ? library.connectedAt.readwise : null))
    .map((item) => ({ passage: item.passage, score: similarity(vector, item.vector) }))
    .filter((item) => item.score >= NEAR_ENOUGH)
    .sort((a, b) => b.score - a.score)
    .slice(0, NEAREST)
    .map((item) => item.passage);
  let complete = true;
  const { recall } = library.connectedAt;
  const saved = recall
    ? await fromRecall(actor, query, checkedAt && recall < checkedAt ? checkedAt : null, options).catch((error) => {
        const refused = error instanceof CrmError && (error.code === "upstream_unauthorized" || error.code === "not_connected");
        if (!refused) complete = false;
        console.error("Searching Recall for Worth sending failed", error instanceof Error ? error.message : error);
        return [];
      })
    : [];
  const known = await fromKnowledge(actor, query, checkedAt, options);
  const passages = new Map<string, Passage>();
  for (const item of [...near, ...saved, ...known]) passages.set(`${item.key}|${item.text}`, item);
  return { passages: [...passages.values()], complete };
}

export async function openSource(item: Passage, options: LibraryOptions) {
  if (!item.url) return item.kind === "newsletter" || item.kind === "readwise" ? item.text : null;
  if (youtubeId(item.url)) {
    const video = await readYouTube(item.url, { fetchImpl: options.fetchImpl, lookup: options.lookup, deadline: options.deadline }).catch(() => null);
    return video?.text ?? null;
  }
  const page = await readWebPage(item.url, { fetchImpl: options.fetchImpl, lookup: options.lookup, render: options.render, textMax: 150_000 }).catch(() => null);
  return page?.text ?? null;
}
