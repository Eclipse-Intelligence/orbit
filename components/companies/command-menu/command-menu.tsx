"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import {
  Command,
  CommandDialog,
  CommandFooter,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Kbd,
} from "@/components/_ui/command";
import { shortcutTarget, useShortcuts } from "@/components/shortcuts/shortcuts-provider";
import { searchWorkspaceAction } from "@/app/(crm)/search";
import TypedCreateItems, { TYPED_TASK } from "@/components/companies/command-menu/typed-create";
import { useTypedCreate } from "@/components/companies/command-menu/use-typed-create";
import { taskPanelHref } from "@/lib/chat/discussions";
import { taskDueLabel, taskDueState } from "@/lib/crm/task-views";
import { instantDateLabel } from "@/lib/date-input";
import { companyHref, contactHref, opportunityHref } from "@/lib/crm/hrefs";
import { MULTI_WORKSPACE_SHORTCUTS, SHORTCUTS, paletteMatches, shortcutKeys, type ShortcutDef, type ShortcutGroup } from "@/lib/shortcuts";
import DocsPaletteGroups, { DocHits, type PaletteRecord } from "@/components/docs/docs-palette";
import { useDocsNavigate } from "@/components/docs/use-docs";
import type { SearchResults } from "@/lib/docs/client-types";
import { docsConnected, docsData } from "@/lib/docs/connection";
import { isDocsPath, pageHref } from "@/lib/docs/routes";
import { useDocsStore } from "@/stores/docs-store";
import { useCompaniesStore } from "@/stores/companies-store";
import { chatJumps, jumpLabel } from "@/lib/chat/jump";
import { roomHref } from "@/lib/chat/routes";

type Found = Awaited<ReturnType<typeof searchWorkspaceAction>>;

type Results = Found & { query: string; failed?: boolean };

const NOTHING_FOUND: Found = { companies: [], contacts: [], opportunities: [], tasks: [], taskLine: null };

const PAGE_GROUPS = new Set<ShortcutGroup>(["Lists", "Selection", "Tasks", "Opportunities", "Records", "Calendar", "Capture", "Mail", "Chat", "Docs"]);
const GENERAL_IDS = new Set(["assistant", "help", "settings", "notifications", "account"]);
const DOCS_PALETTE_IDS = new Set(["create-note", "docs-daily", "docs-search"]);

function taskDetail(task: Found["tasks"][number]) {
  if (task.completedAt) return `Done ${instantDateLabel(task.completedAt)}`;
  const due = taskDueState(task.dueAt, Date.now());
  if (due.kind === "none") return due.label;
  return due.kind === "overdue" ? `Overdue, ${taskDueLabel(task, Date.now())}` : `Due ${taskDueLabel(task, Date.now()).replace(/^Today/, "today")}`;
}

function Keys({ def, mac }: { def: ShortcutDef; mac: boolean }) {
  const keys = shortcutKeys(def, mac);
  if (keys.length === 0) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      {keys.map((key, index) => (
        <Kbd key={index} aria-hidden>
          {key}
        </Kbd>
      ))}
    </span>
  );
}

export default function CommandMenu({ multi }: { multi: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const navigateDocs = useDocsNavigate();
  const createNote = useDocsStore((state) => state.createNote);
  const { paletteOpen: open, setPaletteOpen: setOpen, paletteMode, listSearch, run, available, mac } = useShortcuts();
  const [query, setQuery] = useState("");
  const [remote, setRemote] = useState<Results | null>(null);
  const [notes, setNotes] = useState<SearchResults | null>(null);
  const [selected, setSelected] = useState("");
  const queued = useRef<string | null>(null);
  const [pageIds, setPageIds] = useState<string[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const actionRan = useRef(false);
  const creating = useRef(false);
  const listMode = paletteMode === "list" && listSearch !== null;

  const [seen, setSeen] = useState({ open, listMode });
  if (seen.open !== open || seen.listMode !== listMode) {
    setSeen({ open, listMode });
    if (open) {
      setQuery(listMode ? (listSearch?.value ?? "") : "");
      setSelected("");
    }
  }

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      setPageIds(
        SHORTCUTS.filter(
          (def) => def.palette && (PAGE_GROUPS.has(def.group) || GENERAL_IDS.has(def.id)) && available(def.id),
        ).map((def) => def.id),
      );
      const add = shortcutTarget("add-record");
      const shown = add?.cloneNode(true) as HTMLElement | undefined;
      shown?.querySelectorAll("[aria-hidden]").forEach((node) => node.remove());
      const text = shown?.textContent?.trim();
      setLabels(text && add?.tagName !== "INPUT" ? { "add-record": text } : {});
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, available]);

  const trimmed = query.trim();
  const chatSidebar = useCompaniesStore((store) => store.chat);
  const jumps = useMemo(() => (listMode ? [] : chatJumps(chatSidebar, query, multi)), [listMode, chatSidebar, query, multi]);
  const searching = Boolean(open && trimmed && remote?.query !== trimmed);
  const results = remote?.query === trimmed ? remote : null;

  useEffect(() => {
    if (!open || !trimmed) return;
    let cancelled = false;
    const handle = window.setTimeout(() => {
      searchWorkspaceAction(trimmed).then(
        (rows) => {
          if (!cancelled) setRemote({ query: trimmed, ...rows });
        },
        () => {
          if (!cancelled)
            setRemote({ query: trimmed, ...NOTHING_FOUND, failed: true });
        },
      );
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [trimmed, open]);

  const docs = isDocsPath(pathname) && !listMode;
  const findNotes = open && Boolean(trimmed) && !docs && !listMode;

  useEffect(() => {
    if (!findNotes) return;
    let live = true;
    const empty = { query: trimmed, titles: [], text: [] };
    const handle = window.setTimeout(() => {
      const search = docsConnected() ? docsData().search(trimmed) : Promise.resolve(empty);
      search.then(
        (value) => live && setNotes({ ...value, query: trimmed }),
        () => live && setNotes(empty),
      );
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(handle);
    };
  }, [trimmed, findNotes]);

  function go(action: () => void) {
    actionRan.current = true;
    setOpen(false);
    window.setTimeout(action, 60);
  }

  const shownByDocs = (def: ShortcutDef) => !docs || !DOCS_PALETTE_IDS.has(def.id);
  const commands = SHORTCUTS.filter((def) => def.palette);
  const pageCommands = commands.filter(
    (def) => pageIds.includes(def.id) && !GENERAL_IDS.has(def.id) && paletteMatches(def, query) && shownByDocs(def),
  );
  const generalCommands = commands.filter(
    (def) => pageIds.includes(def.id) && GENERAL_IDS.has(def.id) && paletteMatches(def, query),
  );
  const createCommands = commands.filter((def) => def.group === "Create" && paletteMatches(def, query) && shownByDocs(def));
  const goCommands = commands.filter((def) => def.group === "Go to" && paletteMatches(def, query));
  const settingsCommands = trimmed ? commands.filter((def) => def.group === "Settings" && def.href && (multi || !MULTI_WORKSPACE_SHORTCUTS.has(def.id)) && paletteMatches(def, query)) : [];

  const topRecord: PaletteRecord | null = results
    ? results.companies[0]
      ? { kind: "company", id: results.companies[0].id, name: results.companies[0].name }
      : results.contacts[0]
        ? { kind: "contact", id: results.contacts[0].id, name: results.contacts[0].name }
        : results.opportunities[0]
          ? { kind: "opportunity", id: results.opportunities[0].id, name: results.opportunities[0].name }
          : null
    : null;

  const noteHits = !docs && results && notes?.query === trimmed ? notes : null;
  const settled = Boolean(trimmed) && !listMode && results !== null && (docs || noteHits !== null);
  const create = useTypedCreate({ text: settled ? trimmed : "", setup: results?.taskLine ?? null, onAdded: () => setOpen(false), onCard: go });
  const others =
    (results ? results.companies.length + results.contacts.length + results.opportunities.length + results.tasks.length : 0) +
    (noteHits ? noteHits.titles.length + noteHits.text.length : 0) +
    jumps.length + pageCommands.length + createCommands.length + goCommands.length + settingsCommands.length + generalCommands.length;

  function newNote() {
    if (creating.current) return;
    creating.current = true;
    void createNote({ title: trimmed }).then((page) => {
      if (page) go(() => navigateDocs(pageHref(page.id)));
      else creating.current = false;
    });
  }

  const enterWaiting = useRef(() => {});
  useEffect(() => {
    enterWaiting.current = () => {
      if (queued.current !== trimmed) return;
      queued.current = null;
      if (!docs && others === 0 && !results?.failed && !create.needsLook) create.submitTask();
    };
  });
  useEffect(() => {
    if (settled) enterWaiting.current();
  }, [settled]);

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Command palette"
      description="Search records and run actions"
      className="max-w-[640px]"
      onCloseAutoFocus={(event) => {
        if (actionRan.current) event.preventDefault();
        actionRan.current = false;
        queued.current = null;
        creating.current = false;
        setQuery("");
        setRemote(null);
        setNotes(null);
      }}
    >
      <Command
        shouldFilter={false}
        loop
        value={selected}
        onValueChange={setSelected}
        onKeyDown={(event) => {
          if (!open) {
            event.preventDefault();
            return;
          }
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Tab" && !event.shiftKey && selected === TYPED_TASK && create.task) {
            event.preventDefault();
            create.editTask();
            return;
          }
          if (event.key !== "Enter" || !trimmed) return;
          if (docs && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            newNote();
            return;
          }
          if (!docs && !listMode && !settled && others === 0) queued.current = trimmed;
        }}
      >
        <CommandInput
          value={query}
          onValueChange={setQuery}
          placeholder={listMode ? `Search ${listSearch?.noun}…` : docs ? "Open or create a note" : "Type a command or search…"}
          trailing={
            <>
              <span aria-hidden={docs || undefined} className="caption-style text-faint flex items-center gap-1.5 max-md:hidden [@media(pointer:coarse)]:hidden">
                {docs && "Docs"}
                <Kbd>{docs ? "⌘K" : "Esc"}</Kbd>
              </span>
              <Button variant="ghost" size="sm" className="hit -mr-3 hidden max-md:inline-flex [@media(pointer:coarse)]:inline-flex" onClick={() => setOpen(false)}>
                Cancel
              </Button>
            </>
          }
        />
        <CommandList>
          {docs && <DocsPaletteGroups query={query} record={topRecord} open={open} go={(href) => go(() => navigateDocs(href))} />}
          {listMode && listSearch && (
            <CommandGroup heading={`Search ${listSearch.noun}`}>
              <CommandItem value="list-search" onSelect={() => go(() => router.push(listSearch.hrefFor(query)))}>
                {trimmed ? (
                  <span className="truncate">
                    Show {listSearch.noun} matching “{trimmed}”
                  </span>
                ) : (
                  <span>{listSearch.value ? "Clear search" : `Show all ${listSearch.noun}`}</span>
                )}
                <span className="ml-auto flex shrink-0 items-center">
                  <Kbd aria-hidden>Enter</Kbd>
                </span>
              </CommandItem>
            </CommandGroup>
          )}
          {pageCommands.length > 0 && (
            <CommandGroup heading="This page">
              {pageCommands.map((def) => (
                <CommandItem key={def.id} value={def.id} onSelect={() => go(() => run(def.id))}>
                  <span className="truncate">{labels[def.id] ?? def.label}</span>
                  <Keys def={def} mac={mac} />
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {jumps.length > 0 && (
            <CommandGroup heading="Chat">
              {jumps.map((jump) => (
                <CommandItem key={jump.id} value={`chat-${jump.id}`} onSelect={() => go(() => router.push(roomHref(jump.id)))}>
                  <span className="truncate">{jumpLabel(jump)}{multi && jump.workspaceName ? ` · ${jump.workspaceName}` : ""}</span>
                  {jump.archived && <span className="caption-style text-subtle shrink-0">Archived</span>}
                  {jump.unread > 0 && (
                    <span className="caption-style text-subtle ml-auto shrink-0 tabular-nums">
                      {jump.unread >= 100 ? "99+" : jump.unread} unread
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {trimmed && searching && <p className="caption-style text-subtle px-4 py-3">Searching…</p>}
          {!searching && results?.failed && (
            <p role="alert" className="caption-style text-danger px-4 py-3">
              Search failed. Try again.
            </p>
          )}
          {results && results.companies.length > 0 && (
            <CommandGroup heading="Companies">
              {results.companies.map((company) => (
                <CommandItem
                  key={company.id}
                  value={`company-${company.id}`}
                  onSelect={() => go(() => router.push(companyHref(company.id)))}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{company.name}</span>
                    <span className="caption-style text-subtle truncate">{company.domain ?? "No domain"}</span>
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {results && results.contacts.length > 0 && (
            <CommandGroup heading="Contacts">
              {results.contacts.map((contact) => (
                <CommandItem
                  key={contact.id}
                  value={`contact-${contact.id}`}
                  onSelect={() => go(() => router.push(contactHref(contact.id)))}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{contact.name}</span>
                    <span className="caption-style text-subtle truncate">
                      {[contact.jobTitle, contact.companyName].filter(Boolean).join(" · ") || "No company"}
                    </span>
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {results && results.opportunities.length > 0 && (
            <CommandGroup heading="Opportunities">
              {results.opportunities.map((opportunity) => (
                <CommandItem
                  key={opportunity.id}
                  value={`opportunity-${opportunity.id}`}
                  onSelect={() =>
                    go(() => router.push(opportunityHref(opportunity)))
                  }
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{opportunity.name}</span>
                    <span className="caption-style text-subtle truncate">
                      {opportunity.pipelineKind === "board"
                        ? [opportunity.pipelineName, opportunity.stageName].filter(Boolean).join(" · ")
                        : (opportunity.companyName ?? "No company")}
                    </span>
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {results && results.tasks.length > 0 && (
            <CommandGroup heading="Tasks">
              {results.tasks.map((task) => (
                <CommandItem key={task.id} value={`task-${task.id}`} onSelect={() => go(() => router.push(taskPanelHref(task.id, { tagged: task.tagged })))}>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{task.title}</span>
                    <span className="caption-style text-subtle truncate">{taskDetail(task)}</span>
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {noteHits && <DocHits results={noteHits} query={trimmed} go={(href) => go(() => navigateDocs(href))} />}
          {!listMode && (createCommands.length > 0 || settled) && (
            <CommandGroup heading="Create">
              {settled && <TypedCreateItems text={trimmed} create={create} onNote={docs || !docsConnected() ? null : newNote} />}
              {createCommands.map((def) => (
                <CommandItem key={def.id} value={def.id} onSelect={() => go(() => run(def.id))}>
                  <span className="truncate">{def.label}</span>
                  <Keys def={def} mac={mac} />
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!listMode && goCommands.length > 0 && (
            <CommandGroup heading="Go to">
              {goCommands.map((def) => (
                <CommandItem key={def.id} value={def.id} onSelect={() => go(() => run(def.id))}>
                  <span className="truncate">{def.label}</span>
                  <Keys def={def} mac={mac} />
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!listMode && settingsCommands.length > 0 && (
            <CommandGroup heading="Settings">
              {settingsCommands.map((def) => (
                <CommandItem key={def.id} value={def.id} onSelect={() => go(() => run(def.id))}>
                  <span className="truncate">{def.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!listMode && generalCommands.length > 0 && (
            <CommandGroup heading="General">
              {generalCommands.map((def) => (
                <CommandItem key={def.id} value={def.id} onSelect={() => go(() => run(def.id))}>
                  <span className="truncate">{def.label}</span>
                  <Keys def={def} mac={mac} />
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {create.error && (
            <p role="alert" className="caption-style text-danger px-4 py-3">
              {create.error}
            </p>
          )}
        </CommandList>
        {(docs || (settled && selected === TYPED_TASK)) && (
          <CommandFooter className="[@media(pointer:coarse)]:hidden">
            {settled && selected === TYPED_TASK ? (
              <>
                {!create.task?.question && (
                  <span className="flex items-center gap-1.5">
                    <Kbd>Enter</Kbd>
                    Add
                  </span>
                )}
                <span className="flex items-center gap-1.5">
                  <Kbd>Tab</Kbd>
                  Edit first
                </span>
              </>
            ) : (
              <span className="flex items-center gap-1.5">
                <Kbd>⌘</Kbd>
                <Kbd>Enter</Kbd>
                Create
              </span>
            )}
          </CommandFooter>
        )}
      </Command>
    </CommandDialog>
  );
}
