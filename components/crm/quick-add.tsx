"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  type SVGProps,
} from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Dialog, DialogContent } from "@/components/_ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/_ui/dropdown-menu";
import { Kbd } from "@/components/_ui/command";
import { ADD_TASK_EVENT, ADDED_EVENT, type AddedNotice, type AddTaskSeed } from "@/components/crm/add-task-event";
import {
  QuickCompanyForm,
  QuickContactForm,
  QuickOpportunityForm,
  QuickTaskForm,
  type QuickAddNotice,
} from "@/components/crm/quick-add-forms";
import { quickAddSetupAction, quickAddThreadAction, type QuickAddSetup } from "@/app/(crm)/quick-add";
import type { PadThread } from "@/components/crm/task-pad";
import { useShortcut } from "@/components/shortcuts/shortcuts-provider";
import {
  QUICK_ADD_ITEMS,
  quickAddKindForKey,
  quickAddPrefill,
  type QuickAddKind,
  type QuickAddRecord,
} from "@/lib/crm/quick-add";
import { useComposer } from "@/components/mail/compose-dock";
import { useKeyboardLift } from "@/hooks/use-keyboard-lift";
import Button from "@/components/_ui/button";
import { cn } from "@/lib/utils";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import BookClosedIcon from "@/public/assets/images/companies/sidebar/book-closed.svg";
import BuildingIcon from "@/public/assets/images/companies/sidebar/building.svg";
import ClipboardIcon from "@/public/assets/images/companies/sidebar/clipboard.svg";
import TargetIcon from "@/public/assets/images/companies/sidebar/target-05.svg";
import MailIcon from "@/public/assets/images/companies/sidebar/mail.svg";
import RemindersIcon from "@/public/assets/images/reminders/list.svg";
import { useCompaniesStore } from "@/stores/companies-store";

const NOTICE_MS = 6_000;
const LIFT_GAP = 12;

const ICONS: Record<QuickAddKind, ComponentType<SVGProps<SVGSVGElement>>> = {
  task: TargetIcon,
  reminder: RemindersIcon,
  contact: BookClosedIcon,
  company: BuildingIcon,
  opportunity: ClipboardIcon,
  email: MailIcon,
};

type RecordSetter = Dispatch<SetStateAction<QuickAddRecord | null>>;

const RecordContext = createContext<{
  record: QuickAddRecord | null;
  setRecord: RecordSetter | null;
}>({ record: null, setRecord: null });

export function QuickAddProvider({ children }: { children: ReactNode }) {
  const [record, setRecord] = useState<QuickAddRecord | null>(null);
  return (
    <RecordContext.Provider value={{ record, setRecord }}>{children}</RecordContext.Provider>
  );
}

export function useQuickAddRecord(record: QuickAddRecord) {
  const { setRecord } = useContext(RecordContext);
  const key = JSON.stringify(record);
  useEffect(() => {
    if (!setRecord) return;
    setRecord(JSON.parse(key) as QuickAddRecord);
    return () =>
      setRecord((current) => (current && JSON.stringify(current) === key ? null : current));
  }, [key, setRecord]);
}

function modalOpen() {
  return [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some(
    (node) =>
      node.getAttribute("data-state") === "open" &&
      !node.hasAttribute("data-nonmodal") &&
      !node.closest("[data-radix-popper-content-wrapper]"),
  );
}

function bottomLift() {
  let lift = 0;
  for (const node of document.querySelectorAll<HTMLElement>("[data-quick-add-avoid]")) {
    if (node.dataset.quickAddAvoid === "mobile" && window.matchMedia("(min-width: 48rem)").matches) {
      continue;
    }
    const rect = node.getBoundingClientRect();
    if (rect.height === 0 || rect.width === 0) continue;
    lift = Math.max(lift, window.innerHeight - rect.top + LIFT_GAP);
  }
  return Math.round(lift);
}

export function useScreenState() {
  const [covered, setCovered] = useState(false);
  const [lift, setLift] = useState(0);
  const [tucked, setTucked] = useState(false);
  const [beside, setBeside] = useState(0);
  const [room, setRoom] = useState<{ start: number; end: number } | null>(null);

  useEffect(() => {
    let frame = 0;
    const resize = new ResizeObserver(() => schedule());
    let watched: HTMLElement[] = [];

    function measure() {
      frame = 0;
      setCovered(modalOpen());
      setTucked(document.querySelector("[data-quick-add-hide]") !== null);
      const panels = [...document.querySelectorAll<HTMLElement>('[data-nonmodal][data-state="open"]')].map((node) => node.getBoundingClientRect());
      const wide = window.matchMedia("(min-width: 64rem)").matches;
      const width = wide ? Math.round(Math.max(0, ...panels.map((rect) => rect.width))) : 0;
      setBeside(width);
      if (width === 0) setRoom(null);
      else {
        const root = document.documentElement;
        const sidebar = !("sidebarCollapsed" in root.dataset) ? parseFloat(getComputedStyle(root).getPropertyValue("--sidebar-width")) || 0 : 0;
        const end = Math.round(root.clientWidth - width);
        setRoom((current) => (current && current.start === sidebar && current.end === end ? current : { start: sidebar, end }));
      }
      const nodes = [...document.querySelectorAll<HTMLElement>("[data-quick-add-avoid]")];
      if (nodes.length !== watched.length || nodes.some((node, index) => node !== watched[index])) {
        resize.disconnect();
        for (const node of nodes) resize.observe(node);
        watched = nodes;
      }
      setLift(bottomLift());
    }

    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(measure);
    }

    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "data-quick-add-avoid", "data-quick-add-hide"],
    });
    mutations.observe(document.documentElement, { attributes: true, attributeFilter: ["data-sidebar-collapsed"] });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      mutations.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return { covered, lift, tucked, beside, room };
}

function SheetGrab() {
  const grab = useRef<HTMLDivElement>(null);
  useKeyboardLift(grab);
  return <div ref={grab} aria-hidden className="mx-auto mt-2 mb-0.5 h-[5px] w-9 rounded-full bg-white/18 md:hidden" />;
}

export function TaskSheet({ children }: { children: ReactNode }) {
  return (
    <DialogContent
      closeButton={false}
      aria-describedby={undefined}
      onEscapeKeyDown={(event) => {
        if (document.activeElement instanceof HTMLElement && document.activeElement.dataset.mentionOpen !== undefined) event.preventDefault();
      }}
      className="max-md:max-h-[var(--sheet-max,100dvh)] max-md:[&_[data-slot=scroll-area-viewport]]:max-h-[calc(var(--sheet-max,100dvh)-1.25rem)] top-[14vh] max-w-[664px] translate-y-0 rounded-2xl max-md:top-auto max-md:bottom-0 max-md:left-0 max-md:w-full max-md:max-w-none max-md:translate-x-0 max-md:rounded-t-[20px] max-md:rounded-b-none max-md:border-x-0 max-md:border-b-0 max-md:pb-[env(safe-area-inset-bottom)] max-md:data-[keyboard]:pb-0 max-md:data-[state=closed]:slide-out-to-bottom max-md:data-[state=closed]:zoom-out-100 max-md:data-[state=open]:slide-in-from-bottom max-md:data-[state=open]:zoom-in-100"
    >
      <SheetGrab />
      {children}
    </DialogContent>
  );
}

export default function QuickAdd({ viewerId }: { viewerId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const { record } = useContext(RecordContext);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [kind, setKind] = useState<QuickAddKind>("task");
  const [setup, setSetup] = useState<QuickAddSetup | null>(null);
  const [notice, setNotice] = useState<(QuickAddNotice & { id: number }) | null>(null);
  const [opening, setOpening] = useState(0);
  const [thread, setThread] = useState<PadThread | null>(null);
  const [seed, setSeed] = useState<AddTaskSeed | null>(null);
  const threadAsked = useRef(0);
  const choosing = useRef(false);
  const returnTo = useRef<HTMLElement | null>(null);
  const { covered, lift, tucked, beside } = useScreenState();

  const loadSetup = useCallback(() => {
    quickAddSetupAction().then(setSetup, () => undefined);
  }, []);

  const { openComposer } = useComposer();
  const openReminders = useCompaniesStore((state) => state.openReminders);

  const start = useCallback(
    (next: QuickAddKind, seeded: AddTaskSeed | null = null) => {
      if (next === "email") {
        setMenuOpen(false);
        const contact = quickAddPrefill(pathname, record, "email").contact;
        openComposer({ contactId: contact?.id ?? null });
        return;
      }
      if (next === "reminder") {
        choosing.current = true;
        setMenuOpen(false);
        openReminders();
        return;
      }
      choosing.current = true;
      setMenuOpen(false);
      setNotice(null);
      setOpening((count) => count + 1);
      const asked = (threadAsked.current += 1);
      const key = next === "task" && pathname === "/mail" ? new URL(window.location.href).searchParams.get("thread") : null;
      setThread(key ? { key, subject: null } : null);
      if (key) {
        quickAddThreadAction(key).then(
          (found) => asked === threadAsked.current && setThread(found),
          () => asked === threadAsked.current && setThread(null),
        );
      }
      setSeed(seeded);
      setKind(next);
      setDialogOpen(true);
      loadSetup();
    },
    [loadSetup, openComposer, openReminders, pathname, record],
  );

  const starting = useRef(start);
  useEffect(() => {
    starting.current = start;
  });

  useEffect(() => {
    function add(event: Event) {
      const detail = (event as CustomEvent<AddTaskSeed>).detail;
      if (!detail || typeof detail.title !== "string") return;
      event.preventDefault();
      starting.current("task", detail);
    }
    function added(event: Event) {
      setNotice({ ...(event as CustomEvent<AddedNotice>).detail, id: Date.now() });
    }
    window.addEventListener(ADD_TASK_EVENT, add);
    window.addEventListener(ADDED_EVENT, added);
    return () => {
      window.removeEventListener(ADD_TASK_EVENT, add);
      window.removeEventListener(ADDED_EVENT, added);
    };
  }, []);

  useShortcut("quick-add", () => changeMenu(!menuOpen));
  useShortcut("create-task", () => start("task"));
  useShortcut("create-contact", () => start("contact"));
  useShortcut("create-company", () => start("company"));
  useShortcut("create-opportunity", () => start("opportunity"));
  useShortcut("create-email", () => start("email"));

  useEffect(() => {
    if (menuOpen) loadSetup();
  }, [menuOpen, loadSetup]);

  function changeMenu(open: boolean) {
    if (open) returnTo.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    setMenuOpen(open);
  }

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function done(next: QuickAddNotice) {
    setDialogOpen(false);
    setNotice({ ...next, id: Date.now() });
    router.refresh();
  }

  async function undoNotice(undo: () => Promise<string | null>) {
    setNotice(null);
    const failed = await undo();
    if (failed) setNotice({ message: failed, undo, id: Date.now() });
  }

  const prefill = quickAddPrefill(pathname, record, kind);
  const formProps = { prefill, setup, viewerId, onDone: done };

  return (
    <>
      <div
        style={{ "--quick-add-lift": `${lift}px`, "--quick-add-beside": `${beside}px` } as CSSProperties}
        className={cn(
          "pointer-events-none fixed right-[calc(env(safe-area-inset-right)+1rem+var(--quick-add-beside))] bottom-[max(calc(env(safe-area-inset-bottom)+1rem),var(--quick-add-lift))] z-40 flex flex-col items-end gap-2 transition-[bottom] duration-200 ease-power3-out",
          covered && "invisible",
        )}
      >
        {notice && (
          <div
            key={notice.id}
            role="status"
            className="border-line-strong bg-popover shadow-overlay caption-style animate-in fade-in-0 slide-in-from-bottom-1 ease-power3-out pointer-events-auto flex max-w-[min(22em,calc(100vw-2rem))] items-center gap-2 rounded-xl border py-2 pr-2 pl-3 duration-200"
          >
            <span className="text-foreground min-w-0">{notice.message}</span>
            {notice.href && (
              <>
                <span aria-hidden className="text-faint">
                  ·
                </span>
                <Link
                  href={notice.href}
                  onClick={() => setNotice(null)}
                  className="text-foreground shrink-0 underline underline-offset-2 hover:text-soft"
                >
                  {notice.link ?? "Open"}
                </Link>
              </>
            )}
            {notice.undo && (
              <Button variant="secondary" size="sm" className="hit h-7 py-0" onClick={() => void undoNotice(notice.undo!)}>
                Undo
              </Button>
            )}
          </div>
        )}
        <div data-quick-add-slot="" className="contents" />
        <DropdownMenu open={menuOpen} onOpenChange={changeMenu}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Quick add"
              aria-keyshortcuts="q"
              title="Quick add (Q)"
              className={cn(
                "bg-primary text-primary-foreground focus-visible:ring-ring/60 ease-power3-out pointer-events-auto flex size-12 cursor-pointer items-center justify-center rounded-full shadow-[0px_8px_24px_0px_rgba(0,0,0,0.45),0px_0px_0px_1px_#0e0e0e,inset_0px_4px_6px_0px_rgba(255,255,255,0.2),inset_0px_0px_0px_1px_rgba(255,255,255,0.15),inset_0px_-8px_14px_0px_rgba(0,0,0,0.15)] transition-[background-color,transform] duration-150 outline-none hover:bg-[#4b30ff] focus-visible:ring-2 active:scale-95 data-[state=open]:rotate-45",
                tucked && !menuOpen && "invisible",
              )}
            >
              <PlusIcon aria-hidden className="size-5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="end"
            sideOffset={8}
            collisionPadding={16}
            className="min-w-[200px]"
            onKeyDown={(event) => {
              if (event.metaKey || event.ctrlKey || event.altKey) return;
              const next = quickAddKindForKey(event.key);
              if (!next) return;
              event.preventDefault();
              start(next);
            }}
            onCloseAutoFocus={(event) => {
              if (choosing.current) event.preventDefault();
              else if (tucked) {
                event.preventDefault();
                const target = returnTo.current?.isConnected ? returnTo.current : document.querySelector<HTMLElement>("[data-chat-composer] [data-chat-input]");
                target?.focus({ preventScroll: true });
              }
              returnTo.current = null;
              choosing.current = false;
            }}
          >
            {QUICK_ADD_ITEMS.map((item) => {
              const Icon = ICONS[item.kind];
              return (
                <DropdownMenuItem
                  key={item.kind}
                  aria-keyshortcuts={item.key}
                  onSelect={() => start(item.kind)}
                >
                  <Icon aria-hidden className="text-subtle size-3.5 shrink-0" />
                  <span className="flex-1">{item.label}</span>
                  <Kbd aria-hidden className="uppercase">
                    {item.key}
                  </Kbd>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        {kind === "task" ? (
          <TaskSheet>
            <QuickTaskForm key={opening} {...formProps} thread={thread} seed={seed} />
          </TaskSheet>
        ) : (
          <DialogContent className="max-w-[440px]" aria-describedby={undefined}>
            {kind === "contact" && <QuickContactForm key={opening} {...formProps} />}
            {kind === "company" && <QuickCompanyForm key={opening} {...formProps} />}
            {kind === "opportunity" && <QuickOpportunityForm key={opening} {...formProps} />}
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
