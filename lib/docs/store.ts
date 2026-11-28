import * as Y from "yjs";
import { alertMembersAfterCommit } from "@/lib/alerts";
import { afterCommit } from "@/lib/crm/after-commit";
import { withActor } from "@/lib/crm/context";
import { memberActor } from "@/lib/crm/conversations";
import { CrmError, isPgError } from "@/lib/crm/errors";
import { iso, isUuid, recordAudit } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor, Provenance } from "@/lib/crm/types";
import { isAssistantSource } from "@/lib/assistant/source";
import { query, type Db } from "@/lib/db/pool";
import { changeCounts, lineDiff } from "@/lib/docs/diff";
import { appendText, applyDocEdit, editSummary } from "@/lib/docs/edits";
import { pageWatched, publishLiveChange, publishLiveChanges, type LiveChange } from "@/lib/docs/live/broadcast";
import {
  compactable,
  encodeState,
  fitLiveDoc,
  freshLiveDoc,
  liveChange,
  liveKeyFor,
  liveUserFor,
  loadLiveDoc,
  markWatching,
  rebuildLive,
  SERVER_ORIGIN,
  storeLiveDoc,
  usableLiveDoc,
  writeLiveText,
  type LiveCopy,
} from "@/lib/docs/live/persist";
import { liveText, pendingLiveDoc, plainLiveDoc, setLiveText } from "@/lib/docs/live/ydoc";
import { endOfDayInstant, expiryProblem } from "@/lib/docs/public-expiry";
import { checkSlug } from "@/lib/booking/rules";
import { ENDING_TAKEN, type EndingStatus } from "@/lib/docs/public-ending";
import { newPublicToken, publicUrlOf, sealPublicToken } from "@/lib/docs/public-link";
import { pageHref } from "@/lib/docs/routes";
import { cleanTitle, excerptFrom, lineAround, linkKey, maskCode, parseDoc, parseLinks, rewriteLinkTitle, wordCount } from "@/lib/docs/markdown";
import {
  DOC_CONTENT_MAX,
  DOC_READ_WINDOW,
  PERSON_VERSION_EVERY_MS,
  VERSION_DAYS_KEPT,
  VERSIONS_KEPT,
  type DocCreateInput,
  type DocDetail,
  type DocDiffLine,
  type DocEdit,
  type DocEditor,
  type DocEditorRef,
  type DocKind,
  type DocLink,
  type DocListQuery,
  type DocMention,
  type DocMoveResult,
  type DocPublicInput,
  type DocReference,
  type DocSaveInput,
  type DocSummary,
  type DocTag,
  type DocVersion,
  type DocVersionDetail,
  type DocVisibility,
  type VersionReason,
  type VisibilityChange,
} from "@/lib/docs/types";
import type { MentionKind } from "@/lib/mentions";

export type Stamp = { editor: DocEditor; userId: string | null; agentId: string | null };

export type PageRow = {
  id: string;
  workspace_id: string;
  kind: DocKind;
  title: string;
  daily_date: string | null;
  folder_id: string | null;
  user_id: string | null;
  owner_name: string | null;
  shared: boolean;
  effective_shared: boolean;
  assistant_can_edit: boolean;
  head: string;
  word_count: number;
  revision: number;
  created_at: Date;
  updated_at: Date;
  edited_at: Date;
  edited_by: DocEditor;
  edited_by_user_id: string | null;
  editor_name: string | null;
  edited_by_agent_id: string | null;
  agent_name: string | null;
  versioned_at: Date | null;
  archived_at: Date | null;
  created_by_agent_id: string | null;
  creator_agent_name: string | null;
  tags: string[];
  public_enabled: boolean;
  allow_download: boolean;
  allow_comments: boolean;
  open_comments: number;
  comment_count: number;
  public_token_enc: string | null;
  public_slug: string | null;
  public_slug_retired: boolean;
  public_expires_at: Date | null;
  public_stored: boolean;
};

export type FullPageRow = PageRow & { content: string };

const NOT_FOUND = "That note doesn't exist, or it's private to someone else.";
const DEFAULT_PROVENANCE: Provenance = { operation: "docs" };

const PAGE_FIELDS = `p.id, p.workspace_id, p.kind, p.title, p.daily_date::text as daily_date, p.folder_id, p.user_id,
  coalesce(nullif(owner.full_name, ''), owner.email) as owner_name, p.shared, p.effective_shared, p.assistant_can_edit,
  left(p.content, 800) as head, p.word_count, p.revision, p.created_at, p.updated_at, p.edited_at, p.edited_by,
  p.edited_by_user_id, coalesce(nullif(editor.full_name, ''), editor.email) as editor_name, p.edited_by_agent_id,
  agent.name as agent_name, p.versioned_at, p.archived_at, p.created_by_agent_id, creator.name as creator_agent_name,
  coalesce((select array_agg(t.tag order by t.tag) from crm.page_tags t where t.page_id = p.id), '{}') as tags,
  (p.public_enabled and (p.public_expires_at is null or p.public_expires_at > now())) as public_enabled, p.allow_download, p.allow_comments,
  (select count(*)::int from crm.page_comments c where c.page_id = p.id and c.parent_id is null and c.deleted_at is null and c.resolved_at is null) as open_comments,
  (select count(*)::int from crm.page_comments c where c.page_id = p.id and c.parent_id is null and c.deleted_at is null) as comment_count,
  p.public_token_enc, p.public_slug, p.public_slug_retired, p.public_enabled as public_stored,
  case when p.public_enabled then p.public_expires_at end as public_expires_at`;

const PAGE_JOINS = `crm.pages p
  left join crm.profiles owner on owner.id = p.user_id
  left join crm.profiles editor on editor.id = p.edited_by_user_id
  left join crm.agents agent on agent.id = p.edited_by_agent_id
  left join crm.agents creator on creator.id = p.created_by_agent_id`;

export function viewerId(actor: Actor) {
  return actor.type === "user" ? actor.userId : null;
}

export function pageInScope(alias: string, workspaceParam: number, userParam: number) {
  return `(${alias}.workspace_id = $${workspaceParam} or (${alias}.kind = 'daily' and ${alias}.user_id = $${userParam}::uuid))`;
}

export function pageSelect(withContent: boolean) {
  return `select ${PAGE_FIELDS}${withContent ? ", p.content" : ""} from ${PAGE_JOINS}`;
}

export function assertDocsRead(actor: Actor) {
  assertScope(actor.scopes, "docs:read");
}

export function assertDocsWrite(actor: Actor) {
  assertScope(actor.scopes, "docs:write");
}

export function stampFor(actor: Actor, provenance?: Provenance): Stamp {
  if (actor.type === "agent") return { editor: "agent", userId: null, agentId: actor.agentId };
  if (isAssistantSource(provenance?.source)) return { editor: "assistant", userId: actor.userId, agentId: null };
  if (provenance?.source === "mcp" || provenance?.source === "api") return { editor: "agent", userId: actor.userId, agentId: null };
  return { editor: "person", userId: actor.userId, agentId: null };
}

export function visibilityOf(shared: boolean, effectiveShared: boolean): DocVisibility {
  if (!effectiveShared) return "private";
  return shared ? "shared" : "shared_by_folder";
}

export function editorRef(editor: DocEditor, userId: string | null, personName: string | null, agentId: string | null, agentName: string | null): DocEditorRef {
  const name =
    editor === "assistant" ? "Orbit assistant" : editor === "agent" ? (agentId ? agentName ?? "Agent" : "MCP") : personName ?? "Someone";
  return { editor, name, userId, personName, agentId };
}

function ownedBy(actor: Actor, userId: string | null) {
  return actor.type === "user" && userId === actor.userId;
}

function controlsPublic(actor: Actor, row: { kind: DocKind; user_id: string | null; created_by_agent_id: string | null }) {
  if (row.kind !== "note") return false;
  if (actor.type === "agent") return row.created_by_agent_id === actor.agentId;
  if (row.user_id === null) return actor.role === "owner";
  return ownedBy(actor, row.user_id);
}

export function mapPage(actor: Actor, row: PageRow): DocSummary {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    dailyDate: row.daily_date,
    folderId: row.folder_id,
    owner: row.user_id ? { id: row.user_id, name: row.owner_name ?? "Former member" } : null,
    createdByAgent: row.created_by_agent_id ? { id: row.created_by_agent_id, name: row.creator_agent_name ?? "Agent" } : null,
    ownedByMe: ownedBy(actor, row.user_id),
    shared: row.shared,
    effectiveShared: row.effective_shared,
    visibility: visibilityOf(row.shared, row.effective_shared),
    assistantCanEdit: row.assistant_can_edit,
    public: row.public_enabled,
    allowDownload: row.allow_download,
    allowComments: row.allow_comments,
    openComments: row.open_comments,
    commentCount: row.comment_count,
    publicUrl: publicUrlOf(row),
    publicSlug: row.public_slug,
    publicOldLinks: row.public_slug_retired,
    publicExpiresAt: iso(row.public_expires_at),
    canChangePublic: controlsPublic(actor, row),
    excerpt: excerptFrom(row.head),
    tags: row.tags ?? [],
    wordCount: row.word_count,
    revision: row.revision,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
    editedAt: iso(row.edited_at)!,
    lastEditor: editorRef(row.edited_by, row.edited_by_user_id, row.editor_name, row.edited_by_agent_id, row.agent_name),
    archivedAt: iso(row.archived_at),
  };
}

export async function loadPage(db: Db, actor: Actor, id: string, options: { lock?: boolean } = {}) {
  if (!isUuid(id)) throw new CrmError("not_found", NOT_FOUND, 404);
  const result = await db.query<FullPageRow>(
    `${pageSelect(true)} where p.id = $1 and ${pageInScope("p", 2, 3)}${options.lock ? " for no key update of p" : ""}`,
    [id, actor.workspaceId, viewerId(actor)],
  );
  const row = result.rows[0];
  if (!row) throw new CrmError("not_found", NOT_FOUND, 404);
  return row;
}

export function checkTitle(value: unknown, fallback = "") {
  const title = typeof value === "string" ? cleanTitle(value) : fallback;
  if (typeof value === "string" && value.replace(/\s+/g, " ").trim().length > 300) {
    throw new CrmError("invalid_input", "A title can be up to 300 characters.", 400, { field: "title" });
  }
  if (/[[\]|#]/.test(title)) {
    throw new CrmError("invalid_input", "A title can't contain #, [, ] or |.", 400, { field: "title" });
  }
  return title;
}

function normalised(value: string) {
  return value.replace(/\r\n?/g, "\n");
}

export function checkContent(value: unknown, code = "invalid_input", status = 400) {
  const content = typeof value === "string" ? normalised(value) : "";
  if (content.length > DOC_CONTENT_MAX) {
    throw new CrmError(
      code,
      `A note can hold up to ${DOC_CONTENT_MAX.toLocaleString("en-GB")} characters. This one has ${content.length.toLocaleString("en-GB")}. Split it into two notes.`,
      status,
      { field: "content", limit: DOC_CONTENT_MAX, characters: content.length },
    );
  }
  return content;
}

type LinkRow = { key: string; pageId: string | null; label: string; heading: string | null };

type LinkPlan = { content: string; links: LinkRow[]; tags: string[]; mentions: DocMention[] };

type LinkedPage = { id: string; workspace_id: string; user_id: string | null; kind: string; effective_shared: boolean };

const MERGE_HOPS = 5;

async function mergedMentionTargets(db: Db, mentions: DocMention[]) {
  const ids = [...new Set(mentions.filter((mention) => mention.kind === "company" || mention.kind === "contact").map((mention) => mention.id))];
  const keptFor = new Map<string, string>();
  let frontier = ids;
  for (let hop = 0; hop < MERGE_HOPS && frontier.length > 0; hop += 1) {
    const archived = await db.query<{ id: string }>(
      `select id::text from crm.companies where id = any($1::uuid[]) and archived_at is not null
       union all
       select id::text from crm.contacts where id = any($1::uuid[]) and archived_at is not null`,
      [frontier],
    );
    if (archived.rows.length === 0) break;
    const merged = await db.query<{ id: string; kept: string }>(
      `select distinct on (e.entity_id) e.entity_id::text as id, e.changes->>'mergedInto' as kept
       from crm.audit_events e
       where e.entity_id = any($1::uuid[]) and e.changes ? 'mergedInto'
         and e.event_type in ('company.archived', 'contact.archived')
         and not exists (
           select 1 from crm.audit_events later
           where later.workspace_id = e.workspace_id and later.entity_type = e.entity_type and later.entity_id = e.entity_id
             and later.created_at > e.created_at
             and (
               later.event_type like '%.restored' or later.event_type like '%.unarchived'
               or (later.changes -> 'after' ? 'archivedAt' and later.changes -> 'after' -> 'archivedAt' = 'null'::jsonb)
             )
         )
       order by e.entity_id, e.created_at desc`,
      [archived.rows.map((row) => row.id)],
    );
    frontier = [];
    for (const row of merged.rows) {
      if (!isUuid(row.kept) || keptFor.has(row.id)) continue;
      keptFor.set(row.id, row.kept);
      if (!keptFor.has(row.kept)) frontier.push(row.kept);
    }
  }
  const targets = new Map<string, string>();
  for (const id of ids) {
    let target = id;
    for (let hop = 0; hop < MERGE_HOPS && keptFor.has(target); hop += 1) target = keptFor.get(target)!;
    if (target !== id) targets.set(id, target);
  }
  return targets;
}

const RECORD_MENTION = /@\[[^[\]\n]{1,200}\]\((?:contact|company):([0-9a-f-]{36})\)/g;

async function repointMergedMentions(db: Db, content: string, mentions: DocMention[]) {
  const targets = await mergedMentionTargets(db, mentions);
  if (targets.size === 0) return content;
  let rewritten = "";
  let last = 0;
  for (const match of maskCode(content).matchAll(RECORD_MENTION)) {
    const kept = targets.get(match[1]);
    if (!kept) continue;
    const at = match.index + match[0].length - 1 - match[1].length;
    rewritten += content.slice(last, at) + kept;
    last = at + match[1].length;
  }
  return rewritten + content.slice(last);
}

const MEMBER_TAG = /@\[([^[\]\n]{1,200})\]\(member:([0-9a-f-]{36})\)/g;
const TAG_DAY_ZONE = "Europe/London";

export function tagsPeople(page: { kind: DocKind; effective_shared: boolean }) {
  return page.kind === "note" && page.effective_shared;
}

async function workspaceMembers(db: Db, workspaceId: string, ids: string[]) {
  const wanted = [...new Set(ids.filter((id) => isUuid(id)))];
  if (wanted.length === 0) return new Set<string>();
  const result = await db.query<{ user_id: string }>("select user_id::text from crm.workspace_members where workspace_id = $1 and user_id = any($2::uuid[])", [
    workspaceId,
    wanted,
  ]);
  return new Set(result.rows.map((row) => row.user_id));
}

export async function keepMemberTags(db: Db, page: { workspace_id: string; kind: DocKind; effective_shared: boolean }, content: string) {
  if (!content.includes("](member:")) return content;
  const found = [...maskCode(content).matchAll(MEMBER_TAG)];
  if (found.length === 0) return content;
  const members = tagsPeople(page) ? await workspaceMembers(db, page.workspace_id, found.map((match) => match[2])) : new Set<string>();
  let output = "";
  let last = 0;
  for (const match of found) {
    if (members.has(match[2])) continue;
    output += `${content.slice(last, match.index)}@${match[1].trim()}`;
    last = match.index + match[0].length;
  }
  return last === 0 ? content : output + content.slice(last);
}

async function newlyTagged(db: Db, page: { id: string; kind: DocKind; effective_shared: boolean }, plan: LinkPlan) {
  if (!tagsPeople(page)) return [];
  const tagged = plan.mentions.filter((mention) => mention.kind === "member").map((mention) => mention.id);
  if (tagged.length === 0) return [];
  const before = await db.query<{ id: string }>("select target_record_id::text as id from crm.page_links where page_id = $1 and target_kind = 'member'", [page.id]);
  const known = new Set(before.rows.map((row) => row.id));
  return tagged.filter((id) => !known.has(id));
}

function alertTagged(db: Db, actor: Actor, page: { id: string; workspace_id: string }, people: string[], now: Date) {
  if (people.length === 0) return;
  const name = actor.type === "user" ? (actor.fullName?.trim() || actor.email).split(/\s+/)[0] : actor.agentName;
  const day = now.toLocaleDateString("en-CA", { timeZone: TAG_DAY_ZONE });
  alertMembersAfterCommit(db, actor, people, {
    source: "doc",
    key: `doc-tag:${page.id}:${day}`,
    title: `${name} tagged you in a doc`,
    href: pageHref(page.id),
    tag: `doc:${page.id}`,
    workspaceId: page.workspace_id,
  });
}

async function planLinks(
  db: Db,
  page: LinkedPage,
  content: string,
  depth = 0,
  preferWorkspace = page.workspace_id,
  mentionsChecked = false,
): Promise<LinkPlan> {
  const parsed = parseDoc(content);
  if (!mentionsChecked && parsed.mentions.length > 0) {
    const repointed = await repointMergedMentions(db, content, parsed.mentions);
    if (repointed !== content) return planLinks(db, page, repointed, depth, preferWorkspace, true);
  }
  const raws = [...new Set(parsed.links.flatMap((link) => (link.heading !== null && link.title ? [link.target, link.title] : [link.target])))];
  const found = new Map<string, { key: string; id: string | null; title: string | null }>();
  if (raws.length > 0) {
    const result = await db.query<{ raw: string; key: string; id: string | null; title: string | null }>(
      `select k.raw, lower(k.raw) as key, c.id, c.title
       from unnest($1::text[]) as k(raw)
       left join lateral (
         select t.id, t.title from crm.pages t
         where (t.workspace_id = $2 or $5::boolean) and t.archived_at is null and t.id <> $3 and lower(t.title) = lower(k.raw)
           and (t.effective_shared or t.user_id = $4)
         order by (t.workspace_id = $6) desc, (t.user_id is not distinct from $4) desc, t.effective_shared desc, t.edited_at desc
         limit 1
       ) c on true`,
      [raws, page.workspace_id, page.id, page.user_id, page.kind === "daily" && page.user_id !== null, preferWorkspace],
    );
    for (const row of result.rows) found.set(row.raw, row);
  }
  const sticky = new Map<string, { id: string; title: string }>();
  const hidden = new Map<string, string>();
  const previous = await db.query<{ key: string; target_id: string; id: string | null; title: string | null; target_shared: boolean | null }>(
    `select l.target_key as key, l.target_page_id as target_id, t.id, t.title, t.effective_shared as target_shared from crm.page_links l
     left join crm.pages t on t.id = l.target_page_id
     where l.page_id = $1 and l.target_kind = 'page' and l.target_page_id is not null`,
    [page.id],
  );
  for (const row of previous.rows) {
    if (row.id === null || (page.effective_shared && !row.target_shared)) hidden.set(row.key, row.target_id);
    else if (row.title !== null) sticky.set(row.key, { id: row.id, title: row.title });
  }
  let rewritten = content;
  const renames: { from: string; to: string }[] = [];
  const rows = new Map<string, LinkRow>();
  for (const link of parsed.links) {
    const whole = found.get(link.target);
    const byTitle = link.heading !== null ? found.get(link.title) : undefined;
    const keptWhole = hidden.get(linkKey(link.target));
    const keptTitle = link.heading !== null ? hidden.get(linkKey(link.title)) : undefined;
    if (keptWhole || keptTitle) {
      const key = keptWhole ? linkKey(link.target) : linkKey(link.title);
      if (!rows.has(key)) rows.set(key, { key, pageId: keptWhole ?? keptTitle ?? null, label: link.target, heading: link.heading });
      continue;
    }
    if (whole?.id) {
      if (!rows.has(whole.key)) rows.set(whole.key, { key: whole.key, pageId: whole.id, label: link.target, heading: link.heading });
      continue;
    }
    if (byTitle?.id) {
      if (!rows.has(byTitle.key)) rows.set(byTitle.key, { key: byTitle.key, pageId: byTitle.id, label: link.target, heading: link.heading });
      continue;
    }
    const keyWhole = whole?.key ?? linkKey(link.target);
    const keyTitle = byTitle?.key ?? linkKey(link.title);
    const kept = sticky.get(keyWhole) ?? (link.heading !== null ? sticky.get(keyTitle) : undefined);
    if (kept) {
      const usedTitle = sticky.get(keyWhole) ? link.target : link.title;
      if (linkKey(kept.title) !== linkKey(usedTitle) && kept.title.trim()) renames.push({ from: usedTitle, to: kept.title });
      const key = sticky.get(keyWhole) ? keyWhole : keyTitle;
      if (!rows.has(key)) rows.set(key, { key, pageId: kept.id, label: link.target, heading: link.heading });
      continue;
    }
    const key = link.heading !== null && link.title ? keyTitle : keyWhole;
    if (!rows.has(key)) rows.set(key, { key, pageId: null, label: link.target, heading: link.heading });
  }
  if (renames.length > 0 && depth === 0) {
    for (const rename of renames) rewritten = rewriteLinkTitle(rewritten, rename.from, rename.to).content;
    if (rewritten !== content) return planLinks(db, page, rewritten, depth + 1, preferWorkspace, true);
  }
  return { content: rewritten, links: [...rows.values()], tags: parsed.tags, mentions: parsed.mentions };
}

async function writeIndex(db: Db, page: { id: string; workspace_id: string }, plan: LinkPlan) {
  await db.query("delete from crm.page_links where page_id = $1", [page.id]);
  await db.query("delete from crm.page_tags where page_id = $1", [page.id]);
  if (plan.links.length > 0) {
    await db.query(
      `insert into crm.page_links (workspace_id, page_id, target_kind, target_key, target_page_id, label, heading)
       select $1, $2, 'page', x.key, x.target, left(x.label, 400), left(x.heading, 400)
       from unnest($3::text[], $4::uuid[], $5::text[], $6::text[]) as x(key, target, label, heading)`,
      [page.workspace_id, page.id, plan.links.map((link) => link.key), plan.links.map((link) => link.pageId), plan.links.map((link) => link.label), plan.links.map((link) => link.heading)],
    );
  }
  if (plan.mentions.length > 0) {
    await db.query(
      `insert into crm.page_links (workspace_id, page_id, target_kind, target_record_id, label)
       select $1, $2, x.kind, x.id, left(x.name, 400)
       from unnest($3::text[], $4::uuid[], $5::text[]) as x(kind, id, name)`,
      [page.workspace_id, page.id, plan.mentions.map((mention) => mention.kind), plan.mentions.map((mention) => mention.id), plan.mentions.map((mention) => mention.name || mention.kind)],
    );
  }
  if (plan.tags.length > 0) {
    await db.query(
      `insert into crm.page_tags (page_id, workspace_id, tag) select $1, $2, x.tag from unnest($3::text[]) as x(tag) on conflict do nothing`,
      [page.id, page.workspace_id, plan.tags],
    );
  }
}

async function snapshot(
  db: Db,
  page: { id: string; workspace_id: string },
  state: { title: string; content: string },
  reason: VersionReason,
  stamp: Stamp,
  summary: string | null,
) {
  await db.query(
    `insert into crm.page_versions (workspace_id, page_id, title, content, word_count, reason, editor, user_id, agent_id, summary)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [page.workspace_id, page.id, state.title, state.content, wordCount(state.content), reason, stamp.editor, stamp.userId, stamp.agentId, summary ? summary.slice(0, 500) : null],
  );
}

async function pruneVersions(db: Db, pageId: string) {
  await db.query(
    `delete from crm.page_versions where id in (
       select v.id from (
         select id, created_at,
           row_number() over (order by created_at desc) as newest,
           row_number() over (partition by (created_at at time zone 'Europe/London')::date order by created_at desc) as in_day
         from crm.page_versions where page_id = $1
       ) v
       where v.newest > $2 and (v.in_day > 1 or v.created_at < now() - make_interval(days => $3))
     )`,
    [pageId, VERSIONS_KEPT, VERSION_DAYS_KEPT],
  );
}

export async function auditDoc(
  db: Db,
  actor: Actor,
  event: string,
  page: { id: string; title: string; effective_shared: boolean },
  provenance: Provenance | undefined,
  changes: Record<string, unknown>,
  wasShared = page.effective_shared,
) {
  if (!page.effective_shared && !wasShared) return;
  await recordAudit(db, actor, event, "page", page.id, provenance ?? DEFAULT_PROVENANCE, { title: page.title, ...changes });
}

export type CommitOptions = {
  stamp: Stamp;
  provenance?: Provenance;
  reason?: VersionReason;
  summary?: string | null;
  live?: LiveCopy;
  publish?: LiveChange[];
  baseRevision?: number;
  overwrite?: boolean;
  keepVersions?: boolean;
  keepEdited?: boolean;
  coalesceTitle?: boolean;
  now?: Date;
};

export async function commitPage(db: Db, actor: Actor, page: FullPageRow, next: { title: string; content: string }, options: CommitOptions) {
  if (options.baseRevision !== undefined && options.baseRevision !== page.revision) {
    throw new CrmError("conflict", "This note changed since you opened it. Reload and try again.", 409, {
      revision: page.revision,
    });
  }
  if (page.kind === "daily" && next.title !== page.title) {
    throw new CrmError("invalid_input", "A daily note is named after its date, so it can't be renamed.", 400, { field: "title" });
  }
  const cleaned = await keepMemberTags(db, page, next.content);
  const contentChanged = cleaned !== page.content;
  const plan = contentChanged ? await planLinks(db, page, cleaned, 0, actor.workspaceId) : null;
  const content = plan?.content ?? cleaned;
  const titleChanged = next.title !== page.title;
  if (!titleChanged && content === page.content && options.live === undefined) return { changed: false, versioned: false };
  const now = options.now ?? new Date();
  const thorough = options.stamp.editor !== "person" || options.reason === "restored" || options.reason === "link_renamed" || options.overwrite === true || options.keepVersions === true;
  if (thorough) {
    const latest = await db.query<{ title: string; content: string }>(
      "select title, content from crm.page_versions where page_id = $1 order by created_at desc limit 1",
      [page.id],
    );
    const last = latest.rows[0];
    if (!last || last.content !== page.content || last.title !== page.title) {
      await snapshot(
        db,
        page,
        page,
        (options.overwrite || options.keepVersions) && options.stamp.editor === "person" ? "edited" : "before_agent",
        { editor: page.edited_by, userId: page.edited_by_user_id, agentId: page.edited_by_agent_id },
        options.overwrite ? "Before it was replaced after an editing conflict" : null,
      );
    }
  }
  const titleForcesVersion = titleChanged && !(options.coalesceTitle && options.stamp.editor === "person");
  const takeVersion =
    (thorough || titleForcesVersion || !page.versioned_at || now.getTime() - new Date(page.versioned_at).getTime() >= PERSON_VERSION_EVERY_MS) &&
    (titleChanged || content !== page.content);
  const live = options.live ?? (content !== page.content ? await storedLiveCopy(db, page) : null);
  const agent = options.reason === "link_renamed" ? null : liveUserFor(actor, options.stamp.editor);
  const written = live ? writeLiveText(live.doc, content, agent) : null;
  const fitted = live ? fitLiveDoc(live, content) : null;
  await db.query(
    `update crm.pages set title = $2, content = $3, word_count = $4, revision = revision + 1,
       edited_by = case when $13 then edited_by else $5 end, edited_by_user_id = case when $13 then edited_by_user_id else $6 end,
       edited_by_agent_id = case when $13 then edited_by_agent_id else $7 end, edited_at = case when $13 then edited_at else $8 end,
       versioned_at = case when $9 then $8 else versioned_at end,
       ydoc = case when $10 then $11::bytea else ydoc end, ydoc_generation = case when $10 then $12::int else ydoc_generation end
     where id = $1`,
    [
      page.id,
      next.title,
      content,
      wordCount(content),
      options.stamp.editor,
      options.stamp.userId,
      options.stamp.agentId,
      now,
      takeVersion,
      fitted !== null,
      fitted ? encodeState(fitted.doc) : null,
      fitted?.generation ?? 0,
      options.keepEdited === true,
    ],
  );
  if (fitted && written && (fitted.rebuilt || written.steps.length > 0)) {
    const change = fitted.rebuilt
      ? { ...liveChange(page, page.revision + 1, fitted.generation, null, { steps: [], typed: 0 }), rebuilt: true }
      : liveChange(page, page.revision + 1, fitted.generation, agent, written);
    if (options.publish) options.publish.push(change);
    else afterCommit(db, () => publishLiveChange(change));
  }
  if (plan) {
    const tagged = await newlyTagged(db, page, plan);
    await writeIndex(db, page, plan);
    alertTagged(db, actor, page, tagged, now);
  }
  if (takeVersion) {
    const reason = options.reason ?? (titleChanged ? "renamed" : "edited");
    await snapshot(db, page, { title: next.title, content }, reason, options.stamp, options.summary ?? (titleChanged ? `Renamed from ${page.title || "Untitled"}` : null));
    await pruneVersions(db, page.id);
    await auditDoc(db, actor, "page.updated", { ...page, title: next.title }, options.provenance, {
      editor: options.stamp.editor,
      reason,
      ...(titleChanged ? { previousTitle: page.title } : {}),
      ...(options.summary ? { summary: options.summary } : {}),
    });
  }
  return { changed: true, versioned: takeVersion, live: fitted };
}

async function storedLiveCopy(db: Db, page: FullPageRow): Promise<LiveCopy | null> {
  const stored = await loadLiveDoc(db, page.id);
  if (usableLiveDoc(stored)) return { doc: stored.doc, generation: stored.generation, rebuilt: false };
  if (stored.bytes === 0) return null;
  return rebuildLive(stored, page.content);
}

async function staleLinks(db: Db, pageId: string, title: string) {
  const result = await db.query<{ id: string; keys: string[] }>(
    `select p.id, array_agg(distinct l.target_key) as keys from crm.page_links l join crm.pages p on p.id = l.page_id
     join crm.pages t on t.id = l.target_page_id
     where l.target_page_id = $1 and p.id <> $1 and p.archived_at is null and l.target_kind = 'page' and l.target_key <> $2
       and (t.effective_shared or not p.effective_shared)
     group by p.id`,
    [pageId, linkKey(title)],
  );
  return result.rows;
}

async function detail(db: Db, actor: Actor, row: FullPageRow): Promise<DocDetail> {
  const path = row.folder_id
    ? await db.query<{ id: string; name: string }>(
        `with recursive up as (
           select f.id, f.parent_id, f.name, 0 as depth from crm.page_folders f where f.id = $1
           union all
           select f.id, f.parent_id, f.name, up.depth + 1 from crm.page_folders f join up on f.id = up.parent_id where up.depth < 50
         )
         select id, name from up order by depth desc`,
        [row.folder_id],
      )
    : { rows: [] };
  const links = await db.query<{
    target_kind: string;
    target_key: string | null;
    label: string;
    heading: string | null;
    target_page_id: string | null;
    target_record_id: string | null;
    visible_id: string | null;
    visible_title: string | null;
    archived_at: Date | null;
  }>(
    `select l.target_kind, l.target_key, l.label, l.heading, l.target_page_id, l.target_record_id, t.id as visible_id, t.title as visible_title, t.archived_at
     from crm.page_links l left join crm.pages t on t.id = l.target_page_id
     where l.page_id = $1 order by l.created_at, l.label`,
    [row.id],
  );
  const pageLinks: DocLink[] = [];
  const mentions: DocMention[] = [];
  for (const link of links.rows) {
    if (link.target_kind === "page") {
      const target = link.label.includes("#") && link.heading ? link.label.slice(0, link.label.indexOf("#")).trim() : link.label;
      pageLinks.push({
        title: target,
        heading: link.heading,
        pageId: link.visible_id,
        pageTitle: link.visible_title,
        archived: Boolean(link.archived_at),
      });
    } else if (link.target_record_id) {
      mentions.push({ kind: link.target_kind as MentionKind, id: link.target_record_id, name: link.label });
    }
  }
  const order = new Map<string, number>();
  parseLinks(row.content).forEach((link, index) => {
    for (const key of [linkKey(link.target), linkKey(link.title)]) if (!order.has(key)) order.set(key, index);
  });
  pageLinks.sort((left, right) => (order.get(linkKey(left.title)) ?? Infinity) - (order.get(linkKey(right.title)) ?? Infinity));
  const owner = ownedBy(actor, row.user_id);
  return {
    ...mapPage(actor, row),
    content: row.content,
    path: path.rows,
    links: pageLinks,
    mentions,
    canChangeSharing: row.kind === "note" && (owner || (row.user_id === null && !row.shared)),
    canChangeAssistantEdit: owner,
  };
}

export async function docDetail(db: Db, actor: Actor, id: string) {
  return detail(db, actor, await loadPage(db, actor, id));
}

export async function getDoc(actor: Actor, id: string): Promise<DocDetail> {
  assertDocsRead(actor);
  return withActor(actor, (db) => docDetail(db, actor, id));
}

export function pagingNumber(value: unknown, fallback: number, min: number, max: number) {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

export async function readDoc(actor: Actor, id: string, offset: unknown = 0) {
  assertDocsRead(actor);
  const start = pagingNumber(offset, 0, 0, DOC_CONTENT_MAX);
  return withActor(actor, async (db) => {
    if (!isUuid(id)) throw new CrmError("not_found", NOT_FOUND, 404);
    const result = await db.query<FullPageRow & { characters: number; window_characters: number }>(
      `select x.*, char_length(x.content) as window_characters from (
         select ${PAGE_FIELDS}, substr(p.content, $3 + 1, $4) as content, char_length(p.content) as characters
         from ${PAGE_JOINS} where p.id = $1 and ${pageInScope("p", 2, 5)}
       ) x`,
      [id, actor.workspaceId, start, DOC_READ_WINDOW, viewerId(actor)],
    );
    const row = result.rows[0];
    if (!row) throw new CrmError("not_found", NOT_FOUND, 404);
    const end = Math.min(row.characters, start) + row.window_characters;
    return { doc: mapPage(actor, row), offset: start, text: row.content, characters: row.characters, nextOffset: end < row.characters ? end : null };
  });
}

export async function listDocs(actor: Actor, query: DocListQuery = {}, options: { newestArchivedFirst?: boolean } = {}): Promise<{ data: DocSummary[]; hasMore: boolean }> {
  assertDocsRead(actor);
  const limit = pagingNumber(query.limit, 50, 1, 200);
  const offset = pagingNumber(query.offset, 0, 0, 10_000);
  const values: unknown[] = [actor.workspaceId, viewerId(actor)];
  const where = [pageInScope("p", 1, 2), query.archived ? "p.archived_at is not null" : "p.archived_at is null"];
  if (query.folderId === null) {
    where.push("p.kind = 'note' and (p.folder_id is null or not exists (select 1 from crm.page_folders f where f.id = p.folder_id))");
  } else if (query.folderId) {
    if (!isUuid(query.folderId)) throw new CrmError("not_found", "That folder doesn't exist, or it's private to someone else.", 404);
    values.push(query.folderId);
    where.push(
      query.deep
        ? `p.folder_id in (with recursive tree as (select f.id from crm.page_folders f where f.id = $${values.length} union all select c.id from crm.page_folders c join tree t on c.parent_id = t.id) select id from tree)`
        : `p.folder_id = $${values.length}`,
    );
  } else if (query.kind === "daily" || query.kind === "note") {
    values.push(query.kind);
    where.push(`p.kind = $${values.length}`);
  } else if (!query.tag && query.kind !== "any") {
    where.push("p.kind = 'note'");
  }
  if (query.tag) {
    const tag = query.tag.trim().replace(/^#/, "").toLowerCase();
    values.push(tag, `${tag.replace(/[\\%_]/g, (match) => `\\${match}`)}/%`);
    where.push(`exists (select 1 from crm.page_tags t where t.page_id = p.id and (t.tag = $${values.length - 1} or t.tag like $${values.length} escape '\\'))`);
  }
  const fallback = options.newestArchivedFirst ? "p.archived_at desc" : "p.edited_at desc";
  const order = query.sort === "title" ? "lower(p.title) asc, p.edited_at desc" : query.sort === "created" ? "p.created_at desc" : fallback;
  values.push(limit + 1, offset);
  return withActor(actor, async (db) => {
    const result = await db.query<PageRow>(
      `${pageSelect(false)} where ${where.join(" and ")} order by ${order}, p.id limit $${values.length - 1} offset $${values.length}`,
      values,
    );
    return { data: result.rows.slice(0, limit).map((row) => mapPage(actor, row)), hasMore: result.rows.length > limit };
  });
}

export async function listDocTags(actor: Actor): Promise<DocTag[]> {
  assertDocsRead(actor);
  return withActor(actor, async (db) => {
    const result = await db.query<{ tag: string; count: number }>(
      `select t.tag, count(*)::int as count from crm.page_tags t join crm.pages p on p.id = t.page_id
       where ${pageInScope("p", 1, 2)} and p.archived_at is null group by t.tag order by t.tag`,
      [actor.workspaceId, viewerId(actor)],
    );
    return result.rows;
  });
}

type FolderRow = { id: string; user_id: string | null; effective_shared: boolean; archived_at: Date | null; name: string };

export async function lockFolderOrder(db: Db, actor: Actor) {
  try {
    await db.query("select pg_advisory_xact_lock(hashtextextended('page_folders:' || $1::text, 0))", [actor.workspaceId]);
  } catch (error) {
    if (isPgError(error) && error.code === "40P01") throw new CrmError("conflict", "Folders changed at the same time. Try again.", 409);
    throw error;
  }
}

export async function placeableFolder(db: Db, actor: Actor, folderId: string, ownerId: string | null) {
  if (!isUuid(folderId)) throw new CrmError("not_found", "That folder doesn't exist, or it's private to someone else.", 404, { field: "folderId" });
  const result = await db.query<FolderRow>(
    "select id, user_id, effective_shared, archived_at, name from crm.page_folders where id = $1 and workspace_id = $2",
    [folderId, actor.workspaceId],
  );
  const folder = result.rows[0];
  if (!folder) throw new CrmError("not_found", "That folder doesn't exist, or it's private to someone else.", 404, { field: "folderId" });
  if (folder.archived_at) throw new CrmError("invalid_input", `${folder.name} is archived. Restore it first, or choose another folder.`, 400, { field: "folderId" });
  if (!folder.effective_shared && folder.user_id !== ownerId) {
    throw new CrmError("forbidden", `${folder.name} is private to someone else, so only their own notes can go in it.`, 403, { field: "folderId" });
  }
  return folder;
}

export async function createDoc(actor: Actor, input: DocCreateInput, provenance?: Provenance): Promise<DocDetail> {
  assertDocsWrite(actor);
  const title = checkTitle(input.title);
  const content = checkContent(input.content);
  return withActor(actor, async (db) => {
    if (input.folderId) await lockFolderOrder(db, actor);
    const folder = input.folderId ? await placeableFolder(db, actor, input.folderId, actor.type === "user" ? actor.userId : null) : null;
    const owner = actor.type === "user" ? actor.userId : null;
    const shared = owner === null ? true : input.shared === true;
    const stamp = stampFor(actor, provenance);
    const inserted = await db.query<{ id: string }>(
      `insert into crm.pages (workspace_id, user_id, folder_id, kind, title, content, word_count, shared, created_by_agent_id, edited_by, edited_by_user_id, edited_by_agent_id, versioned_at)
       values ($1, $2, $3, 'note', $4, '', 0, $5, $6, $7, $8, $9, null) returning id`,
      [actor.workspaceId, owner, folder?.id ?? null, title, shared, actor.type === "agent" ? actor.agentId : null, stamp.editor, stamp.userId, stamp.agentId],
    );
    const row = await loadPage(db, actor, inserted.rows[0].id, { lock: true });
    if (content) {
      const plan = await planLinks(db, row, await keepMemberTags(db, row, content));
      await db.query("update crm.pages set content = $2, word_count = $3, versioned_at = now() where id = $1", [row.id, plan.content, wordCount(plan.content)]);
      const tagged = await newlyTagged(db, row, plan);
      await writeIndex(db, row, plan);
      alertTagged(db, actor, row, tagged, new Date());
      await snapshot(db, row, { title, content: plan.content }, "created", stamp, null);
    }
    await auditDoc(db, actor, "page.created", row, provenance, { folderId: row.folder_id, editor: stamp.editor });
    return docDetail(db, actor, row.id);
  });
}

export async function saveDoc(actor: Actor, id: string, input: DocSaveInput, provenance?: Provenance): Promise<DocDetail> {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id, { lock: true });
    if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
    checkRevision(page, input.baseRevision);
    const title = input.title === undefined ? page.title : checkTitle(input.title);
    const content = input.content === undefined ? page.content : checkContent(input.content);
    const overwrite = input.overwrite ? { overwrite: true, summary: "Kept this copy after an editing conflict" } : {};
    await commitPage(db, actor, page, { title, content }, { stamp: stampFor(actor, provenance), provenance, coalesceTitle: true, ...overwrite });
    return docDetail(db, actor, id);
  });
}

export type LiveSync = { update?: Uint8Array | null; vector?: Uint8Array | null; title?: string; generation?: number };

export type LiveSyncResult = { doc: DocSummary; vector: Uint8Array; missing: Uint8Array; saved: boolean; generation: number; rebuilt: boolean; key: string | null };

async function liveDocFor(db: Db, page: FullPageRow): Promise<LiveCopy & { stored: boolean }> {
  const stored = await loadLiveDoc(db, page.id);
  if (usableLiveDoc(stored)) {
    const repaired = setLiveText(stored.doc, page.content, SERVER_ORIGIN) !== null;
    return { doc: stored.doc, generation: stored.generation, rebuilt: false, stored: !repaired };
  }
  return { ...rebuildLive(stored, page.content), stored: false };
}

function unreadable() {
  return new CrmError("live_invalid", "That change wasn't saved. Reload the note and try again.", 400);
}

async function mergeLive(db: Db, actor: Actor, page: FullPageRow, input: LiveSync, provenance?: Provenance) {
  const live = await liveDocFor(db, page);
  let copy: LiveCopy = live;
  let stored = live.stored;
  let stale = (input.generation ?? 0) !== live.generation;
  const before = Y.encodeStateVector(copy.doc);
  if (!stale && input.update && input.update.length > 0) {
    try {
      Y.applyUpdate(copy.doc, input.update, "client");
    } catch {
      throw unreadable();
    }
    if (!plainLiveDoc(copy.doc)) throw unreadable();
    if (pendingLiveDoc(copy.doc)) {
      copy.doc.destroy();
      const again = await liveDocFor(db, page);
      copy = again;
      stored = again.stored;
      stale = true;
    }
  }
  const text = stale ? page.content : liveText(copy.doc).toString();
  const content = checkContent(text, "too_long", 413);
  if (content !== text) setLiveText(copy.doc, content, SERVER_ORIGIN);
  const title = input.title === undefined || page.kind === "daily" ? page.title : checkTitle(input.title);
  let saved = false;
  if (content !== page.content || title !== page.title) {
    if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
    const result = await commitPage(db, actor, page, { title, content }, { stamp: stampFor(actor, provenance), provenance, live: copy, coalesceTitle: true });
    copy = result.live ?? copy;
    saved = true;
  } else if (!stored || copy.rebuilt || !sameBytes(before, Y.encodeStateVector(copy.doc))) {
    copy = fitLiveDoc(copy, content);
    await storeLiveDoc(db, page.id, copy);
    saved = true;
  }
  return { copy, saved, stale: stale || copy.generation !== (input.generation ?? 0) };
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export async function openLiveDoc(actor: Actor, id: string) {
  assertDocsRead(actor);
  const watched = await pageWatched(id).catch(() => true);
  return withActor(actor, async (db) => {
    const first = await loadPage(db, actor, id);
    const current = await loadLiveDoc(db, first.id);
    const compact = current.doc !== null && compactable(current.bytes, first.content) && !watched;
    if (!compact && usableLiveDoc(current) && liveText(current.doc).toString() === first.content) {
      await markWatching(db, actor, first);
      const key = await liveKeyFor(db, first.id);
      return { state: Y.encodeStateAsUpdate(current.doc), generation: current.generation, doc: mapPage(actor, first), key };
    }
    current.doc?.destroy();
    const page = await loadPage(db, actor, id, { lock: true });
    let copy: LiveCopy = await liveDocFor(db, page);
    if (compact && !copy.rebuilt) {
      copy.doc.destroy();
      copy = { doc: freshLiveDoc(page.content), generation: copy.generation + 1, rebuilt: true };
    }
    copy = fitLiveDoc(copy, page.content);
    await storeLiveDoc(db, page.id, copy);
    if (copy.rebuilt) {
      const change = { ...liveChange(page, page.revision, copy.generation, null, { steps: [], typed: 0 }), rebuilt: true };
      afterCommit(db, () => publishLiveChange(change));
    }
    await markWatching(db, actor, page);
    const key = await liveKeyFor(db, page.id);
    return { state: Y.encodeStateAsUpdate(copy.doc), generation: copy.generation, doc: mapPage(actor, page), key };
  });
}

export async function syncLiveDoc(actor: Actor, id: string, input: LiveSync, provenance?: Provenance): Promise<LiveSyncResult> {
  const sending = Boolean(input.update && input.update.length > 2);
  if (sending || input.title !== undefined) assertDocsWrite(actor);
  else assertDocsRead(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id, { lock: true });
    const { copy, saved, stale } = await mergeLive(db, actor, page, input, provenance);
    await markWatching(db, actor, page, { refresh: !sending });
    const key = await liveKeyFor(db, page.id);
    const row = saved ? await loadPage(db, actor, id) : page;
    return {
      doc: mapPage(actor, row),
      vector: Y.encodeStateVector(copy.doc),
      missing: !stale && input.vector && input.vector.length > 0 ? Y.encodeStateAsUpdate(copy.doc, input.vector) : Y.encodeStateAsUpdate(copy.doc),
      saved,
      generation: copy.generation,
      rebuilt: stale,
      key,
    };
  });
}

function checkRevision(page: FullPageRow, baseRevision: number | undefined) {
  if (baseRevision !== undefined && baseRevision !== page.revision) {
    throw new CrmError("conflict", "This note changed since you opened it. Reload and try again.", 409, {
      revision: page.revision,
    });
  }
}

const UNTAG_SUMMARY = "Turned people tags into text because it's private";

async function untagPage(db: Db, actor: Actor, id: string, stamp: Stamp, provenance?: Provenance) {
  const page = await loadPage(db, actor, id, { lock: true });
  if (tagsPeople(page)) return false;
  const result = await commitPage(db, actor, page, { title: page.title, content: page.content }, {
    stamp,
    provenance,
    summary: UNTAG_SUMMARY,
    keepVersions: true,
    keepEdited: true,
  });
  return result.changed;
}

export async function untagPrivatePages(db: Db, actor: Actor, provenance?: Provenance) {
  if (actor.type !== "user") return 0;
  const hidden = await db.query<{ id: string }>(
    `select p.id from crm.pages p
     where ${pageInScope("p", 1, 2)} and not (p.effective_shared and p.kind = 'note')
       and exists (select 1 from crm.page_links l where l.page_id = p.id and l.target_kind = 'member')`,
    [actor.workspaceId, actor.userId],
  );
  let cleaned = 0;
  for (const row of hidden.rows) if (await untagPage(db, actor, row.id, stampFor(actor, provenance), provenance)) cleaned += 1;
  return cleaned;
}

type OwnerRow = { user_id: string; workspace_id: string; workspace_name: string; role: "owner" | "admin" | "member"; email: string | null; full_name: string | null };

export async function untagFolderPages(folderIds: string[], pageIds: string[] = []) {
  if (folderIds.length === 0 && pageIds.length === 0) return 0;
  const pages = await query<{ page_id: string; user_id: string; workspace_id: string }>(
    "select page_id::text, user_id::text, workspace_id::text from private.private_tagged_pages($1::uuid[], $2::uuid[])",
    [folderIds, pageIds],
  );
  const byOwner = new Map<string, { userId: string; workspaceId: string; ids: string[] }>();
  for (const row of pages.rows) {
    const key = `${row.user_id}:${row.workspace_id}`;
    const entry = byOwner.get(key) ?? { userId: row.user_id, workspaceId: row.workspace_id, ids: [] };
    entry.ids.push(row.page_id);
    byOwner.set(key, entry);
  }
  let cleaned = 0;
  for (const owner of byOwner.values()) {
    try {
      const membership = await query<OwnerRow>(
        `select $1::text as user_id, m.workspace_id::text, m.workspace_name, m.role, m.email, m.full_name
         from private.memberships_for($1) m where m.workspace_id = $2`,
        [owner.userId, owner.workspaceId],
      );
      if (!membership.rows[0]) {
        console.error("People tags left in a former member's private notes until someone takes them over", owner.userId, owner.ids);
        continue;
      }
      const actor = memberActor(membership.rows[0]);
      const stamp: Stamp = { editor: "person", userId: actor.userId, agentId: null };
      for (const id of owner.ids) {
        try {
          if (await withActor(actor, (db) => untagPage(db, actor, id, stamp))) cleaned += 1;
        } catch (error) {
          console.error("Couldn't turn people tags into text", id, error);
        }
      }
    } catch (error) {
      console.error("Couldn't turn people tags into text", owner.userId, error);
    }
  }
  return cleaned;
}

export function untagFolderPagesAfterCommit(db: Db, folderIds: string[], pageIds: string[] = []) {
  afterCommit(db, async () => {
    await untagFolderPages(folderIds, pageIds);
  });
}

async function rewriteLinksTo(db: Db, actor: Actor, pageId: string, title: string, stamp: Stamp, provenance?: Provenance) {
  if (!title.trim()) return 0;
  let updated = 0;
  const changes: LiveChange[] = [];
  for (const stale of await staleLinks(db, pageId, title)) {
    const linking = await loadPage(db, actor, stale.id, { lock: true });
    let content = linking.content;
    for (const key of stale.keys) content = rewriteLinkTitle(content, key, title).content;
    if (content === linking.content) continue;
    await commitPage(db, actor, linking, { title: linking.title, content }, {
      stamp,
      provenance,
      reason: "link_renamed",
      summary: `Updated links to ${title}`,
      publish: changes,
    });
    updated += 1;
  }
  if (changes.length > 0) afterCommit(db, () => publishLiveChanges(changes));
  return updated;
}

export async function countLinksToRewrite(actor: Actor, id: string, title: string) {
  assertDocsRead(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id);
    return (await staleLinks(db, page.id, title)).length;
  });
}

async function renameInside(db: Db, actor: Actor, page: FullPageRow, title: string, stamp: Stamp, provenance?: Provenance) {
  if (page.title !== title) await commitPage(db, actor, page, { title, content: page.content }, { stamp, provenance, reason: "renamed" });
  return rewriteLinksTo(db, actor, page.id, title, stamp, provenance);
}

async function renameIn(db: Db, actor: Actor, page: FullPageRow, title: string, provenance?: Provenance) {
  if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
  if (page.kind === "daily") {
    if (title === page.title) return 0;
    throw new CrmError("invalid_input", "A daily note is named after its date, so it can't be renamed.", 400, { field: "title" });
  }
  return renameInside(db, actor, page, title, stampFor(actor, provenance), provenance);
}

export async function renameDoc(actor: Actor, id: string, title: unknown, provenance?: Provenance) {
  assertDocsWrite(actor);
  const next = checkTitle(title);
  return withActor(actor, async (db) => {
    const linksUpdated = await renameIn(db, actor, await loadPage(db, actor, id, { lock: true }), next, provenance);
    return { doc: await docDetail(db, actor, id), linksUpdated };
  });
}

export async function changeDocContent(
  db: Db,
  actor: Actor,
  page: FullPageRow,
  content: string,
  options: { provenance?: Provenance; summary?: string | null; baseRevision?: number },
) {
  if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
  return commitPage(db, actor, page, { title: page.title, content: checkContent(content) }, {
    stamp: stampFor(actor, options.provenance),
    provenance: options.provenance,
    summary: options.summary,
    baseRevision: options.baseRevision,
  });
}

export async function appendToDoc(actor: Actor, id: string, text: string, provenance?: Provenance) {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id, { lock: true });
    await changeDocContent(db, actor, page, appendText(page.content, text), { provenance, summary: "Added to the end" });
    return docDetail(db, actor, id);
  });
}

async function editIn(db: Db, actor: Actor, page: FullPageRow, edit: DocEdit, provenance?: Provenance, plan?: (content: string) => string) {
  const before = page.content;
  const after = plan ? plan(page.content) : applyDocEdit(page.content, edit);
  await changeDocContent(db, actor, page, after, { provenance, summary: editSummary(edit) });
  return before;
}

export type DocEditResult = { doc: DocDetail; diff: DocDiffLine[]; changed: { added: number; removed: number } };

export async function editDoc(
  actor: Actor,
  id: string,
  edit: DocEdit,
  provenance?: Provenance,
  options: { assistantCanEdit?: boolean; baseRevision?: number; plan?: (content: string) => string } = {},
): Promise<DocEditResult> {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    const page = options.assistantCanEdit ? await lockForAssistant(db, actor, id) : await loadPage(db, actor, id, { lock: true });
    if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
    checkRevision(page, options.baseRevision);
    const before = await editIn(db, actor, page, edit, provenance, options.plan);
    const doc = await docDetail(db, actor, id);
    return { doc, diff: lineDiff(before, doc.content), changed: changeCounts(before, doc.content) };
  });
}

export type DocUpdateInput = {
  title?: string;
  edits?: DocEdit[];
  folderId?: string | null;
  allowVisibilityChange?: boolean;
  shared?: boolean;
  public?: boolean;
  allowDownload?: boolean;
  allowComments?: boolean;
  expiresAt?: string | null;
  slug?: string | null;
  baseRevision?: number;
};

export async function updateDoc(actor: Actor, id: string, input: DocUpdateInput, provenance?: Provenance) {
  assertDocsWrite(actor);
  const title = input.title === undefined ? undefined : checkTitle(input.title);
  return withActor(actor, async (db) => {
    if (input.folderId !== undefined || input.shared !== undefined) await lockFolderOrder(db, actor);
    const first = await loadPage(db, actor, id, { lock: true });
    if (first.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
    checkRevision(first, input.baseRevision);
    let linksUpdated = 0;
    let visibility: VisibilityChange | null = null;
    if (title !== undefined) linksUpdated = await renameIn(db, actor, first, title, provenance);
    for (const edit of input.edits ?? []) await editIn(db, actor, await loadPage(db, actor, id, { lock: true }), edit, provenance);
    if (input.folderId !== undefined) {
      visibility = (await moveIn(db, actor, await loadPage(db, actor, id, { lock: true }), { folderId: input.folderId, allowVisibilityChange: input.allowVisibilityChange }, provenance)).visibility;
    }
    if (input.shared !== undefined) visibility = (await shareIn(db, actor, await loadPage(db, actor, id, { lock: true }), input.shared, provenance)).visibility;
    if (input.public !== undefined || input.allowDownload !== undefined || input.allowComments !== undefined || input.expiresAt !== undefined || input.slug !== undefined) {
      await publicIn(db, actor, await loadPage(db, actor, id, { lock: true }), { public: input.public, allowDownload: input.allowDownload, allowComments: input.allowComments, expiresAt: input.expiresAt, slug: input.slug }, provenance);
    }
    return { doc: await docDetail(db, actor, id), visibility, linksUpdated };
  });
}

function visibilityChange(before: DocVisibility, after: DocVisibility): VisibilityChange {
  return { before, after, changed: (before === "private") !== (after === "private") };
}

export function visibilityError(after: DocVisibility, where: string) {
  return new CrmError(
    "visibility_change",
    after === "private"
      ? `Moving it to ${where} makes it private, so teammates and agents will no longer see it. Move it again with allowVisibilityChange set if that's what you want.`
      : `Moving it to ${where} shares it with everyone in the workspace, who can then read and edit it. Move it again with allowVisibilityChange set if that's what you want.`,
    409,
    { after },
  );
}

async function moveIn(db: Db, actor: Actor, page: FullPageRow, input: { folderId: string | null; allowVisibilityChange?: boolean }, provenance?: Provenance) {
  if (page.kind === "daily") throw new CrmError("invalid_input", "Daily notes stay in Daily notes and can't go in folders.", 400, { field: "folderId" });
  if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
  const folder = input.folderId ? await placeableFolder(db, actor, input.folderId, page.user_id) : null;
  const before = visibilityOf(page.shared, page.effective_shared);
  const afterShared = page.shared || Boolean(folder?.effective_shared);
  const after = visibilityOf(page.shared, afterShared);
  const change = visibilityChange(before, after);
  if (!afterShared && !ownedBy(actor, page.user_id)) {
    throw new CrmError("forbidden", `That would make it private to ${page.owner_name ?? "its owner"}, so only they can move it there.`, 403, { field: "folderId" });
  }
  if (change.changed && !input.allowVisibilityChange) throw visibilityError(after, folder ? folder.name : "no folder");
  if ((page.folder_id ?? null) !== (folder?.id ?? null)) {
    await db.query("update crm.pages set folder_id = $2 where id = $1", [page.id, folder?.id ?? null]);
    await auditDoc(db, actor, "page.moved", { ...page, effective_shared: afterShared }, provenance, { folderId: folder?.id ?? null, previousFolderId: page.folder_id, visibility: after }, page.effective_shared);
    if (!afterShared) await untagPrivatePages(db, actor, provenance);
  }
  return { visibility: change };
}

export async function moveDoc(
  actor: Actor,
  id: string,
  input: { folderId: string | null; allowVisibilityChange?: boolean },
  provenance?: Provenance,
): Promise<DocMoveResult> {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    await lockFolderOrder(db, actor);
    const { visibility } = await moveIn(db, actor, await loadPage(db, actor, id, { lock: true }), input, provenance);
    return { page: mapPage(actor, await loadPage(db, actor, id)), visibility };
  });
}

async function shareIn(db: Db, actor: Actor, page: FullPageRow, shared: boolean, provenance?: Provenance) {
  if (page.kind === "daily") throw new CrmError("forbidden", "Daily notes are always private, so they can't be shared.", 403);
  const before = visibilityOf(page.shared, page.effective_shared);
  if (page.shared === shared) return { after: page, visibility: visibilityChange(before, before) };
  if (!ownedBy(actor, page.user_id) && !(page.user_id === null && shared)) {
    throw new CrmError(
      "forbidden",
      page.user_id
        ? `Only ${page.owner_name ?? "its owner"} can ${shared ? "share this note" : "make this note private"}.`
        : "This note has no owner, so it can't be made private. A member can copy it into a private note instead.",
      403,
    );
  }
  await db.query("update crm.pages set shared = $2 where id = $1", [page.id, shared]);
  let after = await loadPage(db, actor, page.id);
  await auditDoc(db, actor, "page.shared", after, provenance, { shared, visibility: visibilityOf(after.shared, after.effective_shared) }, page.effective_shared);
  if (!after.effective_shared && (await untagPrivatePages(db, actor, provenance)) > 0) after = await loadPage(db, actor, page.id);
  return { after, visibility: visibilityChange(before, visibilityOf(after.shared, after.effective_shared)) };
}

export async function shareDoc(actor: Actor, id: string, shared: boolean, provenance?: Provenance) {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    await lockFolderOrder(db, actor);
    const { after, visibility } = await shareIn(db, actor, await loadPage(db, actor, id, { lock: true }), shared, provenance);
    return { doc: await detail(db, actor, after), visibility };
  });
}

export async function setAssistantCanEdit(actor: Actor, id: string, allowed: boolean) {
  assertDocsWrite(actor);
  if (actor.type !== "user") throw new CrmError("forbidden", "Only a person can change whether the assistant edits without asking.", 403);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id, { lock: true });
    if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
    if (!ownedBy(actor, page.user_id)) {
      throw new CrmError(
        "forbidden",
        page.user_id
          ? `Only ${page.owner_name ?? "its owner"} can let the assistant edit this note without asking.`
          : "This note has no owner, so the assistant always asks before editing it.",
        403,
      );
    }
    await db.query("update crm.pages set assistant_can_edit = $2 where id = $1", [page.id, allowed]);
    return docDetail(db, actor, id);
  });
}

async function publicIn(db: Db, actor: Actor, page: FullPageRow, input: DocPublicInput, provenance?: Provenance) {
  if (page.kind === "daily") throw new CrmError("forbidden", "Daily notes are private, so they can't have a public link.", 403);
  if (!controlsPublic(actor, page)) {
    throw new CrmError(
      "forbidden",
      page.user_id
        ? `Only ${page.owner_name ?? "its owner"} can change this note's public link.`
        : page.created_by_agent_id
          ? `Only ${page.creator_agent_name ?? "the agent that made it"} or the workspace owner can change this note's public link.`
          : "Only the workspace owner can change this note's public link.",
      403,
    );
  }
  if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
  const enabled = input.public ?? page.public_enabled;
  const allowDownload = input.allowDownload ?? page.allow_download;
  const allowComments = input.allowComments ?? page.allow_comments;
  const ranOut = page.public_stored && !page.public_enabled;
  let expiresAt: Date | null = page.public_expires_at;
  if (typeof input.expiresAt === "string") {
    const problem = expiryProblem(input.expiresAt);
    if (problem) throw new CrmError("invalid_input", problem, 400, { field: "expiresAt" });
    if (!enabled) throw new CrmError("invalid_input", "Turn the public link on to set a timer.", 400, { field: "expiresAt" });
    expiresAt = endOfDayInstant(input.expiresAt);
  } else if ((input.expiresAt === null && !ranOut) || enabled !== page.public_enabled) {
    expiresAt = null;
  }
  const timerChanged = (expiresAt?.getTime() ?? null) !== (page.public_expires_at?.getTime() ?? null);
  let slug: string | null = page.public_slug;
  if (typeof input.slug === "string") {
    const checked = checkSlug(input.slug);
    if (!checked.ok) throw new CrmError("invalid_input", checked.error, 400, { field: "slug" });
    slug = checked.value;
  } else if (input.slug === null) {
    slug = null;
  }
  const slugChanged = slug !== page.public_slug;
  if (slugChanged && !enabled) throw new CrmError("invalid_input", "Turn the public link on to change its ending.", 400, { field: "slug" });
  if (enabled === page.public_enabled && allowDownload === page.allow_download && allowComments === page.allow_comments && !timerChanged && !slugChanged) return page;
  if (ranOut && enabled === page.public_enabled && !timerChanged) {
    await db.query("update crm.pages set allow_download = $2, allow_comments = $3 where id = $1", [page.id, allowDownload, allowComments]);
    return loadPage(db, actor, page.id);
  }
  try {
    if (enabled && !page.public_token_enc) {
      const sealed = sealPublicToken(newPublicToken());
      await db.query(
        "update crm.pages set public_enabled = true, allow_download = $2, allow_comments = $7, public_token_hash = $3, public_token_enc = $4, public_expires_at = $5, public_slug = $6 where id = $1",
        [page.id, allowDownload, sealed.hash, sealed.sealed, expiresAt, slug, allowComments],
      );
    } else {
      await db.query("update crm.pages set public_enabled = $2, allow_download = $3, allow_comments = $6, public_expires_at = $4, public_slug = $5 where id = $1", [page.id, enabled, allowDownload, expiresAt, slug, allowComments]);
    }
  } catch (error) {
    if (isPgError(error) && error.code === "23505") throw new CrmError("conflict", ENDING_TAKEN, 409, { field: "slug" });
    throw error;
  }
  const after = await loadPage(db, actor, page.id);
  await auditDoc(db, actor, "page.public_changed", after, provenance, { public: after.public_enabled, allowDownload: after.allow_download, allowComments: after.allow_comments, expiresAt: iso(after.public_expires_at), slug: after.public_slug });
  return after;
}

export async function setDocPublic(actor: Actor, id: string, input: DocPublicInput, provenance?: Provenance) {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    await publicIn(db, actor, await loadPage(db, actor, id, { lock: true }), input, provenance);
    return docDetail(db, actor, id);
  });
}

const ENDING_CHECKS_PER_MINUTE = 60;

export async function checkPublicEnding(actor: Actor, id: string, raw: string): Promise<EndingStatus> {
  assertDocsWrite(actor);
  const checked = checkSlug(raw);
  if (!checked.ok) return { status: "invalid", message: checked.error };
  const page = await withActor(actor, async (db) => loadPage(db, actor, id));
  if (!controlsPublic(actor, page)) throw new CrmError("forbidden", "Only the person who can change this note's public link can check an ending.", 403);
  const who = actor.type === "agent" ? actor.agentId : actor.userId;
  const allowed = await query<{ allowed: boolean }>("select private.consume_rate_limit($1, $2, $3) as allowed", [`doc-ending:${who}`, ENDING_CHECKS_PER_MINUTE, 60]);
  if (allowed.rows[0]?.allowed !== true) throw new CrmError("rate_limited", "Couldn't check the ending. Wait a minute and try again.", 429);
  const taken = await query<{ taken: boolean }>("select private.public_slug_taken($1, $2) as taken", [checked.value, page.id]);
  return taken.rows[0]?.taken ? { status: "taken" } : { status: "available" };
}

export async function assistantMayEdit(actor: Actor, id: string) {
  if (actor.type !== "user" || !isUuid(id)) return false;
  return withActor(actor, async (db) => {
    const result = await db.query<{ ok: boolean }>(
      `select assistant_can_edit and archived_at is null and user_id = $3 as ok from crm.pages p where id = $1 and ${pageInScope("p", 2, 3)}`,
      [id, actor.workspaceId, actor.userId],
    );
    return result.rows[0]?.ok === true;
  });
}

export async function lockForAssistant(db: Db, actor: Actor, id: string) {
  const page = await loadPage(db, actor, id, { lock: true });
  if (!page.assistant_can_edit || page.archived_at || !ownedBy(actor, page.user_id)) {
    throw new CrmError("forbidden", "The assistant isn't allowed to edit this doc without asking any more. Propose the change for approval instead.", 403);
  }
  return page;
}

export async function archiveDoc(actor: Actor, id: string, provenance?: Provenance) {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id, { lock: true });
    if (page.kind === "daily") throw new CrmError("invalid_input", "Daily notes can't be archived. Clear the text instead.", 400);
    if (!page.archived_at) {
      await db.query("update crm.pages set archived_at = now() where id = $1", [page.id]);
      await auditDoc(db, actor, "page.archived", page, provenance, {});
    }
    return docDetail(db, actor, id);
  });
}

export async function restoreDoc(actor: Actor, id: string, provenance?: Provenance) {
  assertDocsWrite(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id, { lock: true });
    if (!page.archived_at) return docDetail(db, actor, id);
    if (page.folder_id) {
      const folder = await db.query<{ name: string; archived_at: Date | null }>("select name, archived_at from crm.page_folders where id = $1", [page.folder_id]);
      if (folder.rows[0]?.archived_at) throw new CrmError("invalid_input", `It's in ${folder.rows[0].name}, which is archived. Restore that folder first.`, 400);
    }
    await db.query("update crm.pages set archived_at = null where id = $1", [page.id]);
    await auditDoc(db, actor, "page.restored", page, provenance, {});
    return docDetail(db, actor, id);
  });
}

type ReferenceRow = {
  id: string;
  kind: DocKind;
  title: string;
  daily_date: string | null;
  folder_id: string | null;
  folder_name: string | null;
  shared: boolean;
  effective_shared: boolean;
  user_id: string | null;
  edited_at: Date;
  content: string;
};

const REFERENCE_FIELDS = `p.id, p.kind, p.title, p.daily_date::text as daily_date, p.folder_id, f.name as folder_name, p.shared, p.effective_shared,
  p.user_id, p.edited_at, left(p.content, 200000) as content`;

function reference(actor: Actor, row: ReferenceRow, index: number): DocReference {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    dailyDate: row.daily_date,
    folderId: row.folder_id,
    folderName: row.folder_name,
    visibility: visibilityOf(row.shared, row.effective_shared),
    ownedByMe: ownedBy(actor, row.user_id),
    editedAt: iso(row.edited_at)!,
    snippet: index >= 0 ? lineAround(row.content, index) : excerptFrom(row.content),
  };
}

export async function listBacklinks(actor: Actor, id: string): Promise<DocReference[]> {
  assertDocsRead(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id);
    const result = await db.query<ReferenceRow & { target_key: string }>(
      `select ${REFERENCE_FIELDS}, l.target_key from crm.page_links l
       join crm.pages p on p.id = l.page_id
       left join crm.page_folders f on f.id = p.folder_id
       where l.target_page_id = $1 and p.id <> $1 and p.archived_at is null
       order by p.edited_at desc limit 100`,
      [page.id],
    );
    return result.rows.map((row) => {
      const link = parseLinks(row.content).find((entry) => linkKey(entry.target) === row.target_key || linkKey(entry.title) === row.target_key);
      return reference(actor, row, link?.start ?? -1);
    });
  });
}

export async function listUnlinkedMentions(actor: Actor, id: string): Promise<DocReference[]> {
  assertDocsRead(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, id);
    const title = page.title.trim();
    if (title.length < 3) return [];
    const result = await db.query<ReferenceRow>(
      `select ${REFERENCE_FIELDS} from crm.pages p
       left join crm.page_folders f on f.id = p.folder_id
       where ${pageInScope("p", 1, 4)} and p.id <> $2 and p.archived_at is null
         and p.search @@ phraseto_tsquery('english', $3)
         and strpos(lower(p.content), lower($3)) > 0
         and not exists (select 1 from crm.page_links l where l.page_id = p.id and l.target_page_id = $2)
       order by p.edited_at desc limit 50`,
      [actor.workspaceId, page.id, title, viewerId(actor)],
    );
    return result.rows.map((row) => reference(actor, row, row.content.toLowerCase().indexOf(title.toLowerCase())));
  });
}

export async function docsMentioning(actor: Actor, target: { kind: MentionKind; id: string }): Promise<DocReference[]> {
  assertDocsRead(actor);
  if (!isUuid(target.id)) return [];
  return withActor(actor, async (db) => {
    const result = await db.query<ReferenceRow>(
      `select ${REFERENCE_FIELDS} from crm.page_links l
       join crm.pages p on p.id = l.page_id
       left join crm.page_folders f on f.id = p.folder_id
       where (l.workspace_id = $1 or (p.kind = 'daily' and p.user_id = $4::uuid)) and l.target_kind = $2 and l.target_record_id = $3 and p.archived_at is null
       order by p.edited_at desc limit 100`,
      [actor.workspaceId, target.kind, target.id, viewerId(actor)],
    );
    return result.rows.map((row) => reference(actor, row, row.content.indexOf(`](${target.kind}:${target.id})`)));
  });
}

type VersionRow = {
  id: string;
  page_id: string;
  created_at: Date;
  reason: VersionReason;
  editor: DocEditor;
  user_id: string | null;
  user_name: string | null;
  agent_id: string | null;
  agent_name: string | null;
  title: string;
  summary: string | null;
  word_count: number;
  content?: string;
};

const VERSION_FIELDS = `v.id, v.page_id, v.created_at, v.reason, v.editor, v.user_id, coalesce(nullif(u.full_name, ''), u.email) as user_name,
  v.agent_id, a.name as agent_name, v.title, v.summary, v.word_count`;

const VERSION_JOINS = `crm.page_versions v left join crm.profiles u on u.id = v.user_id left join crm.agents a on a.id = v.agent_id`;

function mapVersion(row: VersionRow): DocVersion {
  return {
    id: row.id,
    pageId: row.page_id,
    createdAt: iso(row.created_at)!,
    reason: row.reason,
    by: editorRef(row.editor, row.user_id, row.user_name, row.agent_id, row.agent_name),
    title: row.title,
    summary: row.summary,
    wordCount: row.word_count,
  };
}

export async function listVersions(actor: Actor, pageId: string, limit = 100): Promise<DocVersion[]> {
  assertDocsRead(actor);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, pageId);
    const result = await db.query<VersionRow>(
      `select ${VERSION_FIELDS} from ${VERSION_JOINS} where v.page_id = $1 order by v.created_at desc limit $2`,
      [page.id, pagingNumber(limit, 100, 1, 500)],
    );
    return result.rows.map(mapVersion);
  });
}

export async function getVersion(actor: Actor, versionId: string): Promise<DocVersionDetail> {
  assertDocsRead(actor);
  if (!isUuid(versionId)) throw new CrmError("not_found", "That version doesn't exist.", 404);
  return withActor(actor, async (db) => {
    const result = await db.query<VersionRow & { content: string }>(
      `select ${VERSION_FIELDS}, v.content from ${VERSION_JOINS} join crm.pages p on p.id = v.page_id where v.id = $1 and ${pageInScope("p", 2, 3)}`,
      [versionId, actor.workspaceId, viewerId(actor)],
    );
    const row = result.rows[0];
    if (!row) throw new CrmError("not_found", "That version doesn't exist.", 404);
    return { ...mapVersion(row), content: row.content };
  });
}

export async function restoreVersion(actor: Actor, pageId: string, versionId: string, provenance?: Provenance) {
  assertDocsWrite(actor);
  if (!isUuid(versionId)) throw new CrmError("not_found", "That version doesn't exist.", 404);
  return withActor(actor, async (db) => {
    const page = await loadPage(db, actor, pageId, { lock: true });
    if (page.archived_at) throw new CrmError("invalid_input", "This note is archived. Restore it first.", 400);
    const version = await db.query<{ title: string; content: string; created_at: Date }>(
      "select title, content, created_at from crm.page_versions where id = $1 and page_id = $2",
      [versionId, page.id],
    );
    const chosen = version.rows[0];
    if (!chosen) throw new CrmError("not_found", "That version isn't one of this note's versions.", 404);
    const title = page.kind === "daily" ? page.title : chosen.title;
    const summary = `Restored the version from ${new Date(chosen.created_at).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
    if (title !== page.title) {
      await renameInside(db, actor, page, title, stampFor(actor, provenance), provenance);
      const renamed = await loadPage(db, actor, pageId, { lock: true });
      await commitPage(db, actor, renamed, { title, content: chosen.content }, { stamp: stampFor(actor, provenance), provenance, reason: "restored", summary });
    } else {
      await commitPage(db, actor, page, { title, content: chosen.content }, { stamp: stampFor(actor, provenance), provenance, reason: "restored", summary });
    }
    return docDetail(db, actor, pageId);
  });
}
