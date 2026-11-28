import { create } from "zustand";
import {
  DocsError,
  type CreateInput,
  type DocsNav,
  type DocsSeed,
  type Folder,
  type NoteTitle,
  type Page,
  type PageFilter,
  type PageSort,
  type PageSummary,
  type Participant,
  type PublicInput,
  type SaveResult,
  type ShareTarget,
  type Visibility,
} from "@/lib/docs/client-types";
import { docsData, refreshDocsActivity, resetDocsConnection } from "@/lib/docs/connection";
import { clearDraft, readDraft, setDraftScope, writeDraft } from "@/lib/docs/drafts";
import { entryCount, excerptFrom, parseTags, rewriteLinkTitle, wordCount } from "@/lib/docs/markdown";
import { memberTagCount } from "@/lib/docs/people-tags";
import type { LiveTransportKind } from "@/lib/docs/live/protocol";
import type { LiveStatus } from "@/lib/docs/live/session";
import { endOfDayInstant, isExpiryDay } from "@/lib/docs/public-expiry";
import { ENDING_CHECK_FAILED, type EndingAnswer } from "@/lib/docs/public-ending";
import { listKey } from "@/lib/docs/routes";
import { viewerParticipant } from "@/lib/docs/participants";

export type SaveStatus = "saved" | "pending" | "saving" | "offline" | "warning" | "error" | "conflict";
export type Rail = "details" | "history";
export type Notice = { id: number; message: string; tone: "status" | "alert"; undo?: () => void };
export type VisibilityPrompt = {
  kind: "page" | "folder";
  id: string;
  name: string;
  destination: string;
  after: Visibility;
  retry: () => Promise<void>;
};

const publicSeq = new Map<string, number>();

type PublicPatch = Pick<PageSummary, "public" | "allowDownload" | "allowComments" | "publicExpiresAt"> & Partial<Pick<PageSummary, "publicUrl" | "publicSlug" | "publicOldLinks">>;

function withEnding(url: string | null, slug: string) {
  return url ? url.replace(/\/d\/[^/]*$/, `/d/${slug}`) : url;
}

type DocsState = {
  ready: boolean;
  now: string;
  viewer: Participant | null;
  nav: DocsNav | null;
  summaries: Record<string, PageSummary>;
  pages: Record<string, Page>;
  lists: Record<string, string[]>;
  listMore: Record<string, boolean>;
  sort: PageSort;
  recent: string[];
  activity: Record<string, Participant[]>;
  titles: Record<string, string>;
  noteTitles: NoteTitle[];
  saves: Record<string, { status: SaveStatus; message?: string }>;
  epochs: Record<string, number>;
  fresh: string | null;
  rail: Rail | null;
  railChosen: boolean;
  focus: boolean;
  notice: Notice | null;
  conflicts: Record<string, Page>;
  visibilityPrompt: VisibilityPrompt | null;
  liveKind: LiveTransportKind | null;
  live: Record<string, LiveStatus>;
  remoteTitles: Record<string, string>;
  unavailable: Record<string, true>;
  init: (seed: DocsSeed, nav: DocsNav) => void;
  seed: (initial: { list: PageFilter; summaries: PageSummary[]; page: Page | null }) => void;
  loadList: (list: PageFilter, force?: boolean) => Promise<string[]>;
  loadPage: (id: string, force?: boolean) => Promise<Page | null>;
  refreshPage: (id: string) => Promise<boolean>;
  forget: (id: string) => void;
  setListMore: (key: string, more: boolean) => void;
  prefetch: (ids: string[]) => void;
  refreshNav: () => Promise<void>;
  refreshAfterAgent: () => void;
  refreshTitles: () => Promise<void>;
  editLocal: (id: string, title: string, body: string, by?: Participant | null) => void;
  setLive: (id: string, status: LiveStatus | null) => void;
  liveSaved: (id: string, summary: PageSummary, revision: number) => void;
  remoteTitle: (id: string, title: string) => void;
  clearRemoteTitle: (id: string) => void;
  setUnavailable: (id: string, value: boolean) => void;
  replaceBody: (page: Page, options?: { untracked?: boolean }) => void;
  setSave: (id: string, status: SaveStatus, message?: string) => void;
  visit: (id: string) => void;
  createNote: (input?: CreateInput) => Promise<Page | null>;
  openDaily: (date: string) => Promise<Page | null>;
  move: (id: string, folderId: string | null, allowVisibilityChange?: boolean) => Promise<void>;
  share: (target: ShareTarget, visibility: Visibility, onShared?: () => void) => Promise<string | null>;
  archive: (id: string) => Promise<void>;
  setAssistantCanEdit: (id: string, value: boolean) => Promise<void>;
  setPublic: (id: string, input: PublicInput) => Promise<string | null>;
  checkEnding: (id: string, value: string) => Promise<EndingAnswer>;
  publicSaving: Record<string, true>;
  listsVersion: number;
  createFolder: (name: string, parentId: string | null) => Promise<Folder | null>;
  renameFolder: (id: string, name: string) => Promise<string | null>;
  moveFolder: (id: string, parentId: string | null, position: number, allowVisibilityChange?: boolean) => Promise<void>;
  resolveConflict: (id: string, keep: "mine" | "theirs") => void;
  closeVisibilityPrompt: () => void;
  restoreVersion: (pageId: string, versionId: string) => Promise<string | null>;
  setSort: (sort: PageSort) => void;
  setRail: (rail: Rail | null) => void;
  setCommentCounts: (id: string, open: number, total: number) => void;
  setFocus: (focus: boolean) => void;
  notify: (message: string, options?: { tone?: "status" | "alert"; undo?: () => void }) => void;
  dismissNotice: () => void;
  clearFresh: () => void;
};

type NoteText = { title: string; body: string };
type Acknowledged = NoteText & { revision: number; daily: boolean };
type Queued = NoteText & { renamedFrom: string | null };
type Reader = () => NoteText;

export const LIST_PAGE_SIZE = 200;
const RECENT_KEY = "orbit-docs-recent";
const SAVE_DELAY_MS = 500;
const GONE = "Your unsaved text is kept on this device.";
const UNSAVED = "Your latest changes haven't saved yet. Try again once they have.";

let noticeId = 0;
let session = 0;
let scope: string | null = null;
let stopActivity: (() => void) | null = null;
let clock: ReturnType<typeof setInterval> | null = null;
const listRequests = new Map<string, Promise<string[]>>();
const pageRequests = new Map<string, Promise<Page | null>>();
const readers = new Map<string, Reader>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const queued = new Map<string, Queued>();
const inflight = new Set<string>();
const running = new Map<string, Promise<void>>();
const retries = new Map<string, number>();
const overwrites = new Set<string>();
const acked = new Map<string, Acknowledged>();
const uncertain = new Map<string, NoteText>();
const resetHandlers = new Set<() => void>();
const liveNotes = new Map<string, LiveHooks>();
const holds = new Map<string, Hold>();
const untracked = new Set<string>();

export function takeUntracked(id: string) {
  return untracked.delete(id);
}

type Hold = { owed: Reader | null; drafted: boolean };
type LiveHooks = { flush: (keepalive: boolean) => Promise<void>; leave: () => void };

export function docsScope(seed: Pick<DocsSeed, "workspaceId" | "viewer">) {
  return `${seed.workspaceId}:${seed.viewer.id}`;
}

function recentKey() {
  return scope ? `${RECENT_KEY}:${scope}` : null;
}

function readRecent() {
  const key = recentKey();
  if (!key) return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string").slice(0, 20) : [];
  } catch {
    return [];
  }
}

function summaryFrom(page: Page): PageSummary {
  return {
    id: page.id,
    kind: page.kind,
    title: page.title,
    snippet: page.snippet,
    folderId: page.folderId,
    dailyDate: page.dailyDate,
    visibility: page.visibility,
    shared: page.shared,
    owner: page.owner,
    tags: page.tags,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    updatedBy: page.updatedBy,
    wordCount: page.wordCount,
    entryCount: page.entryCount,
    public: page.public,
    allowDownload: page.allowDownload,
    allowComments: page.allowComments,
    openComments: page.openComments,
    commentCount: page.commentCount,
    publicUrl: page.publicUrl,
    publicSlug: page.publicSlug,
    publicOldLinks: page.publicOldLinks,
    publicExpiresAt: page.publicExpiresAt,
    canChangePublic: page.canChangePublic,
  };
}

function withoutKey<T>(record: Record<string, T>, key: string) {
  if (!(key in record)) return record;
  const rest = { ...record };
  delete rest[key];
  return rest;
}

function gone(error: unknown) {
  return error instanceof DocsError && (error.code === "not_found" || error.code === "forbidden");
}

function lookup(id: string) {
  return docsData()
    .getPage(id)
    .catch((error: unknown) => {
      if (gone(error)) return null;
      throw error;
    });
}

function replaceIfNewer(fresh: Page, held: Page | undefined) {
  if (held && fresh.revision > held.revision) useDocsStore.getState().replaceBody(fresh);
}

function message(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function sameText(left: NoteText, right: NoteText, daily: boolean) {
  return left.body === right.body && (daily || left.title === right.title);
}

function acknowledgedFrom(page: Page): Acknowledged {
  return { revision: page.revision, title: page.title, body: page.body, daily: page.kind === "daily" };
}

function blank() {
  return {
    ready: false,
    publicSaving: {},
    listsVersion: 0,
    now: new Date(0).toISOString(),
    viewer: null,
    nav: null,
    summaries: {},
    pages: {},
    lists: {},
    listMore: {},
    sort: "edited" as PageSort,
    recent: [],
    activity: {},
    titles: {},
    noteTitles: [],
    saves: {},
    epochs: {},
    fresh: null,
    rail: null,
    railChosen: false,
    focus: false,
    notice: null,
    conflicts: {},
    visibilityPrompt: null,
    liveKind: null,
    live: {},
    remoteTitles: {},
    unavailable: {},
  };
}

export const useDocsStore = create<DocsState>((set, get) => ({
  ...blank(),

  init(seed, nav) {
    prepareDocs(seed);
    if (get().ready) return;
    const current = session;
    set({ ready: true, now: seed.now, viewer: viewerParticipant(seed.viewer), nav, recent: readRecent(), liveKind: seed.live ?? null });
    const start = () => {
      if (current !== session) return;
      void get().refreshTitles();
      stopActivity = docsData().watchActivity((activity, revisions = {}) => {
        if (current !== session) return;
        set({ activity });
        const state = get();
        for (const [id, revision] of Object.entries(revisions)) {
          const page = state.pages[id];
          if (!page || page.revision >= revision || !idle(id)) continue;
          void lookup(id)
            .then((fresh) => {
              if (current !== session) return;
              if (!fresh) get().forget(id);
              else if (idle(id)) replaceIfNewer(fresh, get().pages[id]);
            })
            .catch(() => {});
        }
      });
    };
    if (window.location.pathname.startsWith("/docs")) start();
    else if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(start, { timeout: 3000 });
    else setTimeout(start, 1500);
    if (clock) clearInterval(clock);
    clock = setInterval(() => set({ now: new Date().toISOString() }), 30_000);
  },

  seed({ list, summaries, page }) {
    const state = get();
    const key = `${listKey(list)}|${state.sort}`;
    const nextSummaries = { ...state.summaries };
    for (const summary of summaries) if (!nextSummaries[summary.id]) nextSummaries[summary.id] = summary;
    const pages = page && !state.pages[page.id] ? { ...state.pages, [page.id]: page } : state.pages;
    if (page && !nextSummaries[page.id]) nextSummaries[page.id] = summaryFrom(page);
    set({
      summaries: nextSummaries,
      pages,
      lists: state.lists[key] ? state.lists : { ...state.lists, [key]: summaries.map((summary) => summary.id) },
      listMore: state.lists[key] ? state.listMore : { ...state.listMore, [key]: summaries.length >= LIST_PAGE_SIZE },
    });
  },

  async loadList(list, force = false) {
    const key = `${listKey(list)}|${get().sort}`;
    const cached = get().lists[key];
    if (cached && !force) return cached;
    const running = listRequests.get(key);
    if (running && !force) return running;
    const current = session;
    const request = docsData()
      .listPages(list, get().sort)
      .then((rows) => {
        const ids = rows.map((row) => row.id);
        if (current !== session || listRequests.get(key) !== request) return ids;
        set((state) => {
          const summaries = { ...state.summaries };
          for (const row of rows) summaries[row.id] = row;
          return { summaries, lists: { ...state.lists, [key]: ids }, listMore: { ...state.listMore, [key]: ids.length >= LIST_PAGE_SIZE } };
        });
        return ids;
      })
      .finally(() => {
        if (listRequests.get(key) === request) listRequests.delete(key);
      });
    listRequests.set(key, request);
    return request;
  },

  async loadPage(id, force = false) {
    const cached = get().pages[id];
    if (cached && !force) return cached;
    const running = pageRequests.get(id);
    if (running && !force) return running;
    const current = session;
    const request = lookup(id)
      .then((page) => {
        if (current !== session) return page;
        if (page) {
          clearGone(id);
          if (idle(id)) acked.delete(id);
          set((state) => ((state.pages[id]?.revision ?? 0) > page.revision ? state : { pages: { ...state.pages, [id]: page }, summaries: { ...state.summaries, [id]: summaryFrom(page) }, remoteTitles: withoutKey(state.remoteTitles, id) }));
        } else get().forget(id);
        return page;
      })
      .finally(() => {
        if (pageRequests.get(id) === request) pageRequests.delete(id);
      });
    pageRequests.set(id, request);
    return request;
  },

  async refreshPage(id) {
    const current = session;
    const fresh = await lookup(id);
    if (current !== session) return true;
    if (!fresh) {
      get().forget(id);
      return false;
    }
    clearGone(id);
    if (!idle(id)) return true;
    const held = get().pages[id];
    if (!held || fresh.revision > held.revision) get().replaceBody(fresh);
    return true;
  },

  forget(id) {
    if (dropPending(id)) get().setSave(id, "error", GONE);
    set((state) => {
      const lists: Record<string, string[]> = {};
      for (const [key, ids] of Object.entries(state.lists)) lists[key] = ids.filter((item) => item !== id);
      const pages = { ...state.pages };
      delete pages[id];
      const summaries = { ...state.summaries };
      delete summaries[id];
      return { pages, summaries, lists, recent: state.recent.filter((item) => item !== id) };
    });
    const key = recentKey();
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(get().recent));
    } catch {}
  },

  setListMore(key, more) {
    set((state) => (state.listMore[key] === more ? state : { listMore: { ...state.listMore, [key]: more } }));
  },

  prefetch(ids) {
    for (const id of ids) if (!get().pages[id] && !pageRequests.has(id)) void get().loadPage(id).catch(() => {});
  },

  async refreshNav() {
    const current = session;
    const nav = await docsData()
      .nav()
      .catch(() => null);
    if (!nav || current !== session) return;
    if (JSON.stringify(nav) !== JSON.stringify(get().nav)) set({ nav });
  },

  refreshAfterAgent() {
    if (!get().ready) return;
    set((state) => ({ listsVersion: state.listsVersion + 1 }));
    refreshDocsActivity();
    void get().refreshNav();
    void get().refreshTitles();
  },

  async refreshTitles() {
    const current = session;
    const [titles, noteTitles] = await Promise.all([
      docsData()
        .resolveTitles()
        .catch(() => null),
      docsData()
        .noteTitles()
        .catch(() => null),
    ]);
    if (current !== session) return;
    if (noteTitles && JSON.stringify(noteTitles) !== JSON.stringify(get().noteTitles)) set({ noteTitles });
    if (!titles) return;
    const known = get().titles;
    const keys = Object.keys(titles);
    if (keys.length === Object.keys(known).length && keys.every((key) => known[key] === titles[key])) return;
    set({ titles });
  },

  editLocal(id, title, body, by) {
    set((state) => {
      const page = state.pages[id];
      const summary = state.summaries[id] ?? (page ? summaryFrom(page) : null);
      if (!summary) return {};
      const updatedAt = by === null ? summary.updatedAt : new Date().toISOString();
      const nextSummary: PageSummary = {
        ...summary,
        title: summary.kind === "daily" ? summary.title : title,
        snippet: excerptFrom(body),
        tags: parseTags(body),
        wordCount: wordCount(body),
        entryCount: entryCount(body),
        updatedAt,
        updatedBy: by === null ? summary.updatedBy : (by ?? state.viewer ?? summary.updatedBy),
      };
      return {
        summaries: { ...state.summaries, [id]: nextSummary },
        pages: page ? { ...state.pages, [id]: { ...page, ...nextSummary, body } } : state.pages,
        now: updatedAt > state.now ? updatedAt : state.now,
      };
    });
  },

  replaceBody(page, options) {
    if (options?.untracked) untracked.add(page.id);
    else untracked.delete(page.id);
    acked.set(page.id, acknowledgedFrom(page));
    uncertain.delete(page.id);
    set((state) => ({
      pages: { ...state.pages, [page.id]: page },
      summaries: { ...state.summaries, [page.id]: summaryFrom(page) },
      epochs: { ...state.epochs, [page.id]: (state.epochs[page.id] ?? 0) + 1 },
      remoteTitles: withoutKey(state.remoteTitles, page.id),
    }));
  },

  setLive(id, status) {
    set((state) => {
      if (status === null) {
        if (!(id in state.live)) return {};
        const live = { ...state.live };
        delete live[id];
        return { live };
      }
      return state.live[id] === status ? {} : { live: { ...state.live, [id]: status } };
    });
  },

  liveSaved(id, summary, revision) {
    set((state) => {
      const page = state.pages[id];
      const known = state.summaries[id];
      return {
        pages: page ? { ...state.pages, [id]: { ...page, revision: Math.max(page.revision, revision), updatedAt: summary.updatedAt, updatedBy: summary.updatedBy, tags: summary.tags } } : state.pages,
        summaries: { ...state.summaries, [id]: known ? { ...known, updatedAt: summary.updatedAt, updatedBy: summary.updatedBy, tags: summary.tags, title: summary.title } : summary },
      };
    });
  },

  clearRemoteTitle(id) {
    set((state) => (id in state.remoteTitles ? { remoteTitles: withoutKey(state.remoteTitles, id) } : {}));
  },

  remoteTitle(id, title) {
    set((state) => {
      const page = state.pages[id];
      const summary = state.summaries[id];
      return {
        remoteTitles: { ...state.remoteTitles, [id]: title },
        pages: page && page.kind !== "daily" ? { ...state.pages, [id]: { ...page, title } } : state.pages,
        summaries: summary && summary.kind !== "daily" ? { ...state.summaries, [id]: { ...summary, title } } : state.summaries,
      };
    });
    void get().refreshTitles();
  },

  setUnavailable(id, value) {
    set((state) => {
      if (Boolean(state.unavailable[id]) === value) return {};
      const unavailable = { ...state.unavailable };
      if (value) unavailable[id] = true;
      else delete unavailable[id];
      if (!value) return { unavailable };
      const lists: Record<string, string[]> = {};
      for (const [key, ids] of Object.entries(state.lists)) lists[key] = ids.filter((item) => item !== id);
      const summaries = { ...state.summaries };
      delete summaries[id];
      return { unavailable, lists, summaries, recent: state.recent.filter((item) => item !== id) };
    });
  },

  setSave(id, status, text) {
    set((state) => (state.saves[id]?.status === status && state.saves[id]?.message === text ? {} : { saves: { ...state.saves, [id]: { status, message: text } } }));
  },

  visit(id) {
    const recent = [id, ...get().recent.filter((item) => item !== id)].slice(0, 20);
    set({ recent });
    const key = recentKey();
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(recent));
    } catch {}
  },

  async createNote(input = {}) {
    const current = session;
    try {
      const page = await docsData().createPage(input);
      if (current !== session) return null;
      set((state) => {
        const lists = { ...state.lists };
        for (const key of Object.keys(lists)) {
          const [list] = key.split("|");
          if (list === "all" || (input.folderId && list === `folder:${input.folderId}`)) lists[key] = [page.id, ...lists[key]];
        }
        return { pages: { ...state.pages, [page.id]: page }, summaries: { ...state.summaries, [page.id]: summaryFrom(page) }, lists, fresh: input.title ? state.fresh : page.id };
      });
      void get().refreshNav();
      void get().refreshTitles();
      return page;
    } catch (error) {
      get().notify(message(error, "Couldn't create the note. Try again."), { tone: "alert" });
      return null;
    }
  },

  async openDaily(date) {
    const current = session;
    try {
      const page = await docsData().dailyNote(date);
      if (current !== session) return null;
      set((state) => ({ pages: state.pages[page.id] ? state.pages : { ...state.pages, [page.id]: page }, summaries: { ...state.summaries, [page.id]: state.summaries[page.id] ?? summaryFrom(page) } }));
      return get().pages[page.id] ?? page;
    } catch (error) {
      get().notify(message(error, "Couldn't open the daily note. Try again."), { tone: "alert" });
      return null;
    }
  },

  async move(id, folderId, allowVisibilityChange = false) {
    try {
      const page = await docsData().movePage(id, folderId, { allowVisibilityChange });
      set((state) => ({ pages: { ...state.pages, [id]: { ...(state.pages[id] ?? page), folderId: page.folderId, shared: page.shared } }, summaries: { ...state.summaries, [id]: { ...summaryFrom(page), updatedAt: state.summaries[id]?.updatedAt ?? page.updatedAt } }, listsVersion: state.listsVersion + 1 }));
      await get().refreshNav();
      const folder = get().nav?.folders.find((item) => item.id === folderId);
      get().notify(folder ? `Moved to ${folder.name}.` : "Moved out of its folder.");
    } catch (error) {
      if (error instanceof DocsError && error.code === "visibility_change") {
        const folder = get().nav?.folders.find((item) => item.id === folderId);
        set({
          visibilityPrompt: {
            kind: "page",
            id,
            name: get().summaries[id]?.title || "Untitled",
            destination: folder?.name ?? "no folder",
            after: error.details?.after === "private" ? "private" : "shared",
            retry: () => get().move(id, folderId, true),
          },
        });
        return;
      }
      get().notify(message(error, "Couldn't move the note. Try again."), { tone: "alert" });
    }
  },

  async share(target, visibility, onShared) {
    const current = session;
    try {
      await docsData().share(target, visibility);
      try {
        onShared?.();
      } catch (error) {
        console.error("After sharing failed", error);
      }
      const ids = affectedBy(target);
      const reread = await Promise.all(
        ids.map((id) =>
          lookup(id)
            .then((page) => ({ id, page }))
            .catch(() => ({ id, page: undefined })),
        ),
      );
      if (current !== session) return null;
      const fresh = reread.map((item) => item.page);
      set((state) => {
        const pages = { ...state.pages };
        const summaries = { ...state.summaries };
        for (const page of fresh) {
          if (!page) continue;
          if (pages[page.id]) pages[page.id] = { ...pages[page.id], visibility: page.visibility, shared: page.shared };
          summaries[page.id] = { ...(summaries[page.id] ?? summaryFrom(page)), visibility: page.visibility, shared: page.shared };
        }
        return { pages, summaries, listsVersion: state.listsVersion + 1 };
      });
      for (const item of reread) {
        if (item.page === null) get().forget(item.id);
        else if (item.page) clearGone(item.id);
      }
      await get().refreshNav();
      return null;
    } catch (error) {
      return message(error, "Couldn't change who can see this. Try again.");
    }
  },

  async archive(id) {
    const title = get().summaries[id]?.title || "Untitled";
    await settleSaves(id);
    try {
      await docsData().archivePage(id);
      set((state) => {
        const lists: Record<string, string[]> = {};
        for (const [key, ids] of Object.entries(state.lists)) lists[key] = ids.filter((item) => item !== id);
        const summaries = { ...state.summaries };
        delete summaries[id];
        return { lists, summaries, recent: state.recent.filter((item) => item !== id) };
      });
      void get().refreshNav();
      void get().refreshTitles();
      get().notify(`Archived ${title}.`, {
        undo: () => {
          void docsData()
            .restorePage(id)
            .then((page) => {
              if (idle(id)) acked.delete(id);
              set((state) => ({ summaries: { ...state.summaries, [id]: summaryFrom(page) }, pages: { ...state.pages, [id]: page }, remoteTitles: withoutKey(state.remoteTitles, id), listsVersion: state.listsVersion + 1 }));
              void get().refreshNav();
              void get().refreshTitles();
              get().notify(`Restored ${title}.`);
            })
            .catch((error: unknown) => get().notify(message(error, `Couldn't restore ${title}. Try again.`), { tone: "alert" }));
        },
      });
    } catch (error) {
      get().notify(message(error, "Couldn't archive the note. Try again."), { tone: "alert" });
    }
  },

  async setAssistantCanEdit(id, value) {
    try {
      const page = await docsData().setAssistantCanEdit(id, value);
      set((state) => ({ pages: { ...state.pages, [id]: { ...(state.pages[id] ?? page), assistantCanEdit: page.assistantCanEdit } } }));
    } catch (error) {
      get().notify(message(error, "Couldn't change the setting. Try again."), { tone: "alert" });
    }
  },

  async checkEnding(id, value) {
    try {
      return await docsData().checkEnding(id, value);
    } catch (error) {
      return { status: "failed", message: message(error, ENDING_CHECK_FAILED) };
    }
  },

  async setPublic(id, input) {
    const current = session;
    const seq = (publicSeq.get(id) ?? 0) + 1;
    publicSeq.set(id, seq);
    const latest = () => current === session && publicSeq.get(id) === seq;
    set((state) => ({ publicSaving: { ...state.publicSaving, [id]: true } }));
    const settle = () =>
      set((state) => {
        const rest = { ...state.publicSaving };
        delete rest[id];
        return { publicSaving: rest };
      });
    const before = get().summaries[id] ?? get().pages[id];
    const patchPublic = (patch: PublicPatch) =>
      set((state) => ({
        pages: state.pages[id] ? { ...state.pages, [id]: { ...state.pages[id], ...patch } } : state.pages,
        summaries: state.summaries[id] ? { ...state.summaries, [id]: { ...state.summaries[id], ...patch } } : state.summaries,
      }));
    if (before) {
      const enabled = input.public ?? before.public;
      const publicExpiresAt =
        input.expiresAt === undefined
          ? enabled === before.public
            ? before.publicExpiresAt
            : null
          : isExpiryDay(input.expiresAt)
            ? endOfDayInstant(input.expiresAt).toISOString()
            : input.expiresAt === null
              ? null
              : before.publicExpiresAt;
      const endingChanged = input.slug !== undefined && input.slug !== before.publicSlug;
      patchPublic({
        public: enabled,
        allowDownload: input.allowDownload ?? before.allowDownload,
        allowComments: input.allowComments ?? before.allowComments,
        publicExpiresAt,
        ...(endingChanged
          ? {
              publicSlug: input.slug ?? null,
              publicUrl: input.slug ? withEnding(before.publicUrl, input.slug) : before.publicUrl,
              publicOldLinks: before.publicOldLinks || before.publicSlug !== null,
            }
          : {}),
      });
    }
    try {
      const page = await docsData().setPublic(id, input);
      if (latest()) {
        patchPublic({
          public: page.public,
          allowDownload: page.allowDownload,
          allowComments: page.allowComments,
          publicUrl: page.publicUrl,
          publicSlug: page.publicSlug,
          publicOldLinks: page.publicOldLinks,
          publicExpiresAt: page.publicExpiresAt,
        });
        settle();
      }
      return null;
    } catch (error) {
      if (latest()) {
        if (before) {
          patchPublic({
            public: before.public,
            allowDownload: before.allowDownload,
            allowComments: before.allowComments,
            publicUrl: before.publicUrl,
            publicSlug: before.publicSlug,
            publicOldLinks: before.publicOldLinks,
            publicExpiresAt: before.publicExpiresAt,
          });
        }
        settle();
      }
      return message(error, "Couldn't change the public link. Try again.");
    }
  },

  async createFolder(name, parentId) {
    try {
      const folder = await docsData().createFolder(name, parentId);
      await get().refreshNav();
      return folder;
    } catch (error) {
      get().notify(message(error, "Couldn't create the folder. Try again."), { tone: "alert" });
      return null;
    }
  },

  async renameFolder(id, name) {
    try {
      await docsData().renameFolder(id, name);
      await get().refreshNav();
      return null;
    } catch (error) {
      return message(error, "Couldn't rename the folder. Try again.");
    }
  },

  async moveFolder(id, parentId, position, allowVisibilityChange = false) {
    try {
      const folders = await docsData().moveFolder(id, parentId, position, { allowVisibilityChange });
      const nav = get().nav;
      if (nav) set({ nav: { ...nav, folders } });
      set((state) => ({ listsVersion: state.listsVersion + 1 }));
      if (allowVisibilityChange) await get().refreshNav();
    } catch (error) {
      if (error instanceof DocsError && error.code === "visibility_change") {
        const folders = get().nav?.folders ?? [];
        set({
          visibilityPrompt: {
            kind: "folder",
            id,
            name: folders.find((item) => item.id === id)?.name ?? "This folder",
            destination: folders.find((item) => item.id === parentId)?.name ?? "the top level",
            after: error.details?.after === "private" ? "private" : "shared",
            retry: () => get().moveFolder(id, parentId, position, true),
          },
        });
        return;
      }
      get().notify(message(error, "Couldn't move the folder. Try again."), { tone: "alert" });
    }
  },

  resolveConflict(id, keep) {
    const latest = get().conflicts[id];
    if (!latest) return;
    set((state) => {
      const conflicts = { ...state.conflicts };
      delete conflicts[id];
      return { conflicts };
    });
    if (keep === "theirs") {
      queued.delete(id);
      readers.delete(id);
      overwrites.delete(id);
      clearTimer(timers, id);
      clearTimer(retryTimers, id);
      clearDraft(id);
      get().replaceBody(latest);
      get().setSave(id, "saved");
      return;
    }
    acked.set(id, acknowledgedFrom(latest));
    overwrites.add(id);
    void flush(id);
  },

  closeVisibilityPrompt() {
    set({ visibilityPrompt: null });
  },

  async restoreVersion(pageId, versionId) {
    await settleSaves(pageId);
    if (unsaved(pageId)) return UNSAVED;
    try {
      const page = await docsData().restoreVersion(pageId, versionId);
      get().replaceBody(page);
      get().notify("Restored");
      return null;
    } catch (error) {
      return message(error, "Couldn't restore that version. Try again.");
    }
  },

  setSort(sort) {
    set({ sort });
  },

  setCommentCounts(id, open, total) {
    set((state) => {
      const patch = { openComments: open, commentCount: total };
      const summary = state.summaries[id];
      const page = state.pages[id];
      if ((!summary || (summary.openComments === open && summary.commentCount === total)) && (!page || (page.openComments === open && page.commentCount === total))) return state;
      return {
        summaries: summary ? { ...state.summaries, [id]: { ...summary, ...patch } } : state.summaries,
        pages: page ? { ...state.pages, [id]: { ...page, ...patch } } : state.pages,
      };
    });
  },

  setRail(rail) {
    set({ rail, railChosen: true });
  },

  setFocus(focus) {
    set({ focus });
  },

  notify(text, options = {}) {
    noticeId += 1;
    set({ notice: { id: noticeId, message: text, tone: options.tone ?? "status", undo: options.undo } });
  },

  dismissNotice() {
    set({ notice: null });
  },

  clearFresh() {
    set({ fresh: null });
  },
}));

function clearTimer(map: Map<string, ReturnType<typeof setTimeout>>, id: string) {
  const timer = map.get(id);
  if (timer) clearTimeout(timer);
  map.delete(id);
}

function idle(id: string) {
  const state = useDocsStore.getState();
  const status = state.saves[id]?.status;
  return !liveNotes.has(id) && !readers.has(id) && !queued.has(id) && !inflight.has(id) && !state.conflicts[id] && (!status || status === "saved");
}

function unsaved(id: string) {
  return readers.has(id) || queued.has(id) || inflight.has(id) || Boolean(useDocsStore.getState().conflicts[id]);
}

function affectedBy(target: ShareTarget) {
  const state = useDocsStore.getState();
  if (target.kind === "page") return [target.id];
  const folders = state.nav?.folders ?? [];
  const inside = new Set([target.id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of folders) {
      if (folder.parentId && inside.has(folder.parentId) && !inside.has(folder.id)) {
        inside.add(folder.id);
        grew = true;
      }
    }
  }
  return Object.values(state.pages)
    .filter((page) => page.folderId && inside.has(page.folderId))
    .map((page) => page.id);
}

function clearGone(id: string) {
  const save = useDocsStore.getState().saves[id];
  if (save?.status !== "error" || save.message !== GONE) return;
  useDocsStore.setState((state) => {
    const saves = { ...state.saves };
    delete saves[id];
    return { saves };
  });
}

function dropPending(id: string) {
  const typed = readers.get(id)?.() ?? queued.get(id) ?? null;
  if (typed) {
    const base = acked.get(id);
    writeDraft(id, { title: typed.title, body: typed.body, baseRevision: base?.revision ?? useDocsStore.getState().pages[id]?.revision ?? 0, at: Date.now() });
  }
  readers.delete(id);
  queued.delete(id);
  uncertain.delete(id);
  overwrites.delete(id);
  retries.delete(id);
  clearTimer(timers, id);
  clearTimer(retryTimers, id);
  return typed !== null;
}

function baseFor(id: string) {
  const known = acked.get(id);
  if (known) return known;
  const page = useDocsStore.getState().pages[id];
  if (!page) return null;
  const base = acknowledgedFrom(page);
  acked.set(id, base);
  return base;
}

function resetSession() {
  session += 1;
  stopActivity?.();
  stopActivity = null;
  if (clock) clearInterval(clock);
  clock = null;
  for (const timer of [...timers.values(), ...retryTimers.values()]) clearTimeout(timer);
  for (const map of [timers, retryTimers, readers, queued, running, retries, acked, uncertain, listRequests, pageRequests]) map.clear();
  inflight.clear();
  overwrites.clear();
  for (const handler of resetHandlers) handler();
  liveNotes.clear();
  holds.clear();
  resetDocsConnection();
  useDocsStore.setState(blank());
}

export function prepareDocs(seed: Pick<DocsSeed, "workspaceId" | "viewer">) {
  if (typeof window === "undefined") return;
  const next = docsScope(seed);
  if (scope === next) return;
  if (scope !== null) resetSession();
  scope = next;
  setDraftScope(next);
}

export function onDocsReset(handler: () => void) {
  resetHandlers.add(handler);
  return () => {
    resetHandlers.delete(handler);
  };
}

export function adoptLiveBase(id: string, base: { revision: number; title: string; body: string }) {
  const page = useDocsStore.getState().pages[id];
  acked.set(id, { revision: base.revision, title: base.title, body: base.body, daily: page?.kind === "daily" });
  uncertain.delete(id);
}

export function adoptDraft(page: Page, draft: { baseRevision: number }) {
  acked.set(page.id, { ...acknowledgedFrom(page), revision: draft.baseRevision });
}

export function scheduleSave(id: string, read: Reader, delay = SAVE_DELAY_MS) {
  const store = useDocsStore.getState();
  const hold = holds.get(id);
  if (hold) {
    hold.owed = read;
    if (store.saves[id]?.status !== "pending") store.setSave(id, "pending");
    return;
  }
  readers.set(id, read);
  if (store.saves[id]?.status !== "pending") store.setSave(id, "pending");
  clearTimer(timers, id);
  timers.set(
    id,
    setTimeout(() => void commitNow(id), delay),
  );
}

export function holdClassicSaves(id: string) {
  const hold: Hold = { owed: null, drafted: false };
  holds.set(id, hold);
  return (resume: boolean) => {
    if (holds.get(id) !== hold) return;
    holds.delete(id);
    if (resume && hold.owed) scheduleSave(id, hold.owed);
    else if (hold.drafted) clearDraft(id);
  };
}

function draftHeld(id: string, hold: Hold) {
  if (!hold.owed) return;
  const base = baseFor(id);
  if (!base) return;
  const { title, body } = hold.owed();
  if (sameText(base, { title, body }, base.daily)) return;
  hold.drafted = writeDraft(id, { title, body, baseRevision: base.revision, at: Date.now() }) || hold.drafted;
}

export function registerLiveNote(id: string, hooks: LiveHooks) {
  liveNotes.set(id, hooks);
  clearTimer(timers, id);
  readers.delete(id);
  return () => {
    if (liveNotes.get(id) === hooks) liveNotes.delete(id);
  };
}

export function isLiveNote(id: string) {
  return liveNotes.has(id);
}

export async function settleForLive(id: string): Promise<{ base: string; revision: number } | null> {
  await settleSaves(id);
  if (useDocsStore.getState().conflicts[id] || unsaved(id)) return null;
  const base = baseFor(id);
  return base ? { base: base.body, revision: base.revision } : null;
}

export function commitNow(id: string, keepalive = false): Promise<void> {
  const live = liveNotes.get(id);
  if (live) return live.flush(keepalive);
  clearTimer(timers, id);
  const read = readers.get(id);
  if (!read) return inflight.has(id) ? (running.get(id) ?? Promise.resolve()) : Promise.resolve();
  const store = useDocsStore.getState();
  const base = baseFor(id);
  if (!base) {
    const current = session;
    void store
      .loadPage(id)
      .then((page) => {
        if (page && current === session && readers.get(id) === read) void commitNow(id, keepalive);
      })
      .catch(() => store.setSave(id, "offline", "Offline. Your changes are kept on this device."));
    return Promise.resolve();
  }
  readers.delete(id);
  const { title, body } = read();
  if (sameText(base, { title, body }, base.daily) && !queued.has(id) && !inflight.has(id)) {
    if (!store.conflicts[id]) {
      clearDraft(id);
      store.setSave(id, "saved");
    }
    return Promise.resolve();
  }
  const earlier = queued.get(id)?.renamedFrom ?? null;
  const renamedFrom = earlier ?? (!base.daily && base.title.trim() && base.title !== title ? base.title : null);
  writeDraft(id, { title, body, baseRevision: base.revision, at: Date.now() });
  store.editLocal(id, title, body);
  queued.set(id, { title, body, renamedFrom });
  return flush(id, keepalive);
}

export function commitAll(keepalive = false, leaving = false) {
  for (const [id, hold] of holds) draftHeld(id, hold);
  for (const hooks of liveNotes.values()) {
    if (leaving) hooks.leave();
    else void hooks.flush(keepalive).catch(() => {});
  }
  for (const id of [...readers.keys()]) void commitNow(id, keepalive);
}

export async function settleSaves(id: string) {
  await commitNow(id);
  while (inflight.has(id)) {
    const task = running.get(id);
    if (!task) break;
    await task;
  }
}

function flush(id: string, keepalive = false): Promise<void> {
  if (inflight.has(id)) return running.get(id) ?? Promise.resolve();
  if (useDocsStore.getState().conflicts[id]) return Promise.resolve();
  const next = queued.get(id);
  if (!next) return Promise.resolve();
  const base = baseFor(id);
  if (!base) return Promise.resolve();
  clearTimer(retryTimers, id);
  queued.delete(id);
  inflight.add(id);
  const task = send(id, next, base, keepalive);
  running.set(id, task);
  return task;
}

function settled(id: string) {
  inflight.delete(id);
  running.delete(id);
}

async function send(id: string, next: Queued, base: Acknowledged, keepalive: boolean): Promise<void> {
  const current = session;
  useDocsStore.getState().setSave(id, "saving");
  let result: SaveResult;
  try {
    result = await docsData().savePage(
      id,
      { ...(base.daily ? {} : { title: next.title }), body: next.body, baseRevision: base.revision, ...(overwrites.has(id) ? { overwrite: true } : {}) },
      { keepalive },
    );
  } catch {
    if (current !== session) return;
    settled(id);
    if (!queued.has(id)) queued.set(id, next);
    uncertain.set(id, next);
    const attempt = (retries.get(id) ?? 0) + 1;
    retries.set(id, attempt);
    useDocsStore.getState().setSave(id, "offline", "Offline. Your changes are kept on this device.");
    retryTimers.set(
      id,
      setTimeout(() => void flush(id), Math.min(30_000, 1_000 * 2 ** attempt)),
    );
    return;
  }
  if (current !== session) return;
  settled(id);
  retries.delete(id);
  if (result.ok) return acknowledge(id, next, base, result.page);
  const latest = result.conflict;
  if (latest) {
    const attempt = uncertain.get(id);
    uncertain.delete(id);
    if (sameText(next, latest, base.daily)) return acknowledge(id, next, base, latest);
    if (attempt && sameText(attempt, latest, base.daily)) {
      acked.set(id, { ...acknowledgedFrom(latest), daily: base.daily });
      if (!queued.has(id)) queued.set(id, next);
      return flush(id);
    }
    if (!queued.has(id)) queued.set(id, next);
    overwrites.delete(id);
    useDocsStore.setState((state) => ({ conflicts: { ...state.conflicts, [id]: latest } }));
    useDocsStore.getState().setSave(id, "conflict", result.error);
    return;
  }
  uncertain.delete(id);
  const newer = queued.has(id);
  if (!newer) queued.set(id, next);
  useDocsStore.getState().setSave(id, "error", result.error);
  if (newer) return flush(id);
  void lookup(id)
    .then((found) => {
      if (current === session && !found) useDocsStore.getState().forget(id);
    })
    .catch(() => {});
}

function acknowledge(id: string, sent: Queued, previous: Acknowledged, saved: Page): Promise<void> {
  overwrites.delete(id);
  uncertain.delete(id);
  acked.set(id, { revision: saved.revision, title: sent.title, body: sent.body, daily: previous.daily });
  const draft = readDraft(id);
  if (draft && (draft.body !== sent.body || draft.title !== sent.title)) writeDraft(id, { ...draft, baseRevision: saved.revision });
  else clearDraft(id);
  const navChanged = parseTags(previous.body).join(" ") !== saved.tags.join(" ");
  const titleChanged = previous.title !== saved.title;
  const renamedFrom = sent.renamedFrom && sent.renamedFrom !== saved.title ? sent.renamedFrom : null;
  useDocsStore.setState((state) => {
    const current = state.pages[id];
    const page = current ? { ...current, revision: saved.revision, updatedAt: saved.updatedAt, shared: saved.shared } : saved;
    return { pages: { ...state.pages, [id]: page }, summaries: { ...state.summaries, [id]: { ...summaryFrom(page), snippet: saved.snippet, tags: saved.tags, title: saved.title } } };
  });
  const store = useDocsStore.getState();
  if (titleChanged) void store.refreshTitles();
  if (renamedFrom) refreshLinked(id, renamedFrom, saved.title);
  if (navChanged || saved.kind === "daily") void store.refreshNav();
  if (queued.has(id)) return flush(id);
  if (saved.body !== sent.body && memberTagCount(saved.body) < memberTagCount(sent.body) && !liveNotes.has(id) && !readers.has(id) && !inflight.has(id) && !holds.has(id)) {
    store.replaceBody(saved, { untracked: true });
  }
  if (!readers.has(id)) store.setSave(id, "saved");
  return Promise.resolve();
}

function refreshLinked(renamedId: string, from: string, to: string) {
  const current = session;
  for (const page of Object.values(useDocsStore.getState().pages)) {
    if (page.id === renamedId || !idle(page.id) || rewriteLinkTitle(page.body, from, to).count === 0) continue;
    void lookup(page.id)
      .then((fresh) => {
        if (current !== session) return;
        if (!fresh) useDocsStore.getState().forget(page.id);
        else if (idle(page.id)) replaceIfNewer(fresh, useDocsStore.getState().pages[page.id]);
      })
      .catch(() => {});
  }
}

export function retryOfflineSaves() {
  for (const id of [...queued.keys()]) void flush(id);
}
