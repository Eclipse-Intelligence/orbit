"use client";

import { claudeGrants, type BackgroundTask, type BackgroundWork, type GrantedPermission } from "@/companion/src/protocol";
import WorkspaceTile from "@/components/workspaces/workspace-tile";
import { useCallback, useEffect, useEffectEvent, useId, useRef, useState, type CSSProperties, type DragEvent, type FormEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import HoldButton from "@/components/_ui/hold-button";
import { Kbd } from "@/components/_ui/command";
import { Checkbox } from "@/components/_ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/_ui/dropdown-menu";
import { Input } from "@/components/_ui/input";
import { Radio } from "@/components/_ui/radio";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/_ui/popover";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/_ui/select";
import { ActiveCount, ActiveMark, ActiveStrip, activeSummary, STATE_LABELS, useActiveChats, usePageVisible } from "@/components/assistant/active-chats";
import AttachedChips from "@/components/assistant/attached-chips";
import { useAttached } from "@/components/assistant/use-attached";
import { ASK_ORBIT_EVENT, type AskOrbitDetail } from "@/components/assistant/ask-orbit";
import Markdown from "@/components/assistant/markdown";
import MentionInput from "@/components/assistant/mention-input";
import { AttachButton, AttachmentList, fileSize, useEmailAttachments } from "@/components/crm/email-attachments";
import { useScreenState } from "@/components/crm/quick-add";
import { useShortcut, useShortcuts } from "@/components/shortcuts/shortcuts-provider";
import {
  chatDefaultsAction,
  deleteConversationAction,
  discardChatFilesAction,
  getConversationAction,
  listConversationsAction,
  markChatSeenAction,
  answerCardAction,
  openBriefAction,
  prepareChatFileAction,
  stopConversationAction,
  stopReplyAction,
} from "@/app/(crm)/assistant";
import type { ActiveChat } from "@/lib/assistant/active";
import { chipsToShow, taggedDocNames, type AttachedItem } from "@/lib/assistant/attached";
import type { AgentAnswer, AgentQuestion } from "@/lib/assistant/agent";
import type { AssistantAction, AssistantEvent, ConversationSummary, DisplayMessage, Working } from "@/lib/assistant/chat";
import {
  ASSISTANT_MODELS,
  DEFAULT_MODEL,
  MODEL_SOURCES,
  DEFAULT_REASONING,
  PAIR_FIRST,
  REASONING_LABELS,
  assistantModel,
  availableModels,
  settingsFor,
  signInLine,
  sourceOf,
  startingSettings,
  type ModelSource,
  type ReasoningLevel,
  agentProvider,
} from "@/lib/assistant/models";
import { relativeWhen } from "@/lib/companies";
import { SETTINGS_PATHS } from "@/lib/settings-nav";
import { pageHref, TEAM_HREF } from "@/lib/docs/routes";
import type { DocDiffLine } from "@/lib/docs/types";
import type { UnreadBrief } from "@/lib/learning/nightly";
import { briefKey, offersCloseThose, offersCreateThose, offersDraftThose, opensBriefOnExpand, pendingBrief as unhandledBrief } from "@/lib/assistant/brief-dock";
import { CLOSE_THOSE, CREATE_THOSE, DRAFT_THOSE } from "@/lib/learning/brief-format";
import { companyHref, contactHref, dealHref } from "@/lib/crm/hrefs";
import { encodeMentions, liveMentions, splitMentions, type Mention } from "@/lib/mentions";
import { openLink } from "@/lib/open-link";
import { cn } from "@/lib/utils";
import { useDocsStore } from "@/stores/docs-store";
import { assistantClosed, assistantOpened, forgetAsked, leaveOut, pageSnapshot } from "@/stores/page-context-store";
import ArrowUpIcon from "@/public/assets/images/assistant/arrow-up.svg";
import CopyIconButton from "@/components/_ui/copy-icon-button";
import GlobeIcon from "@/public/assets/images/assistant/globe.svg";
import StopIcon from "@/public/assets/images/assistant/stop.svg";
import ChevronDownIcon from "@/public/assets/images/_common/chevron-down.svg";
import PaperclipIcon from "@/public/assets/images/_common/paperclip.svg";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import ClockIcon from "@/public/assets/images/companies/detail/clock.svg";

const SETTINGS_KEY = "orbit-assistant-settings";
const DOCK_MARGIN = 16;
const QUICK_ADD_SPACE = 72;
const COMPOSER_FOCUS_FRAMES = 90;
const PILL_WIDTH = 384;
const PILL_MIN = 224;
const OPEN_WIDTH = 736;
const OPEN_MIN = 432;
const CONVERSATION_KEY = "orbit-assistant-conversation";
const CHAT_PARAM = "chat";

type LiveTool = { id: string; label: string; status: "running" | "done" };

type Unsent = { typed: string; mentions: Mention[]; files: DisplayMessage["files"]; attached: AttachedItem[] };

const STARTERS: { match: RegExp; prompts: string[] }[] = [
  { match: /^\/mail/, prompts: ["What needs a reply from me today?", "Summarise what customers emailed this week", "Draft a follow-up to anyone who hasn't replied"] },
  { match: /^\/companies\/|^\/contacts\//, prompts: ["Summarise where we are with them", "What should my next step be?", "Draft a check-in email"] },
  { match: /^\/opportunities/, prompts: ["Which opportunities need attention this week?", "What's likely to close this month?", "Which opportunities have gone quiet?"] },
  { match: /^\/tasks/, prompts: ["What's overdue, and what should I do first?", "Plan my day from my tasks and meetings", "Which tasks can wait?"] },
  { match: /^\/calendar/, prompts: ["Prepare me for my next meeting", "Who am I meeting this week, and what do I need to know?", "Find time for a call next week"] },
  { match: /.*/, prompts: ["What should I focus on today?", "Which relationships are cooling?", "Summarise this morning's brief"] },
];

const CHAT_UPLOADS = { prepare: prepareChatFileAction, discard: discardChatFilesAction };

const FOLLOW_SLOW_AFTER_MS = 30 * 60_000;
const FOLLOW_EVERY_MS = 5_000;
const FOLLOW_SLOW_EVERY_MS = 30_000;
const NOT_SENT = "That message wasn't sent. It's back in the message box.";
const CONNECTION_LOST = "Connection lost.";
const MENU_LAYER = "z-[70]";

type StreamOutcome = { echoed: boolean; failure: string | null; following: Promise<DisplayMessage[] | null> | null; unsavedAfterStop: boolean };

type Opened = NonNullable<Awaited<ReturnType<typeof getConversationAction>>>;

function docTag(mention: Mention): AttachedItem[] {
  return mention.kind === "doc" ? [{ part: "tag", kind: "doc", id: mention.id, name: mention.name, label: "Doc" }] : [];
}

function placeholder(where: Working["where"]): Working {
  return { where, steps: 0, current: null, since: new Date().toISOString() };
}

function savedCopies(list: DisplayMessage[], message: string) {
  return list.filter((item) => item.role === "user" && !item.id.startsWith("local-") && item.content === message).length;
}

function activeLine(chat: ActiveChat) {
  if (chat.state === "working") return chat.steps > 0 ? `Working · ${chat.steps === 1 ? "1 step" : `${chat.steps} steps`}` : "Working";
  if (chat.state === "needs") return STATE_LABELS.needs;
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(chat.since).getTime()) / 60_000));
  if (minutes < 1) return "Done just now";
  if (minutes < 60) return `Done ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? "Done 1 hour ago" : `Done ${hours} hours ago`;
}

function workingText(working: Working) {
  const steps = working.steps === 1 ? "1 step" : `${working.steps} steps`;
  const now = working.current ? ` · ${working.current}` : "";
  return working.where === "mac" ? `Working on your Mac · ${steps}${now}` : "Working…";
}

function readSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown>;
    const settings = settingsFor(parsed.model, parsed.reasoning);
    return { ...settings, webSearch: parsed.webSearch === true, saved: { model: parsed.model, reasoning: parsed.reasoning } };
  } catch {
    return { model: DEFAULT_MODEL, reasoning: DEFAULT_REASONING, webSearch: false, saved: null };
  }
}

async function streamAssistant(body: Record<string, unknown>, onEvent: (event: AssistantEvent) => void, signal: AbortSignal) {
  const response = await fetch("/api/assistant", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok || !response.body) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? "The assistant is unavailable right now.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onEvent(JSON.parse(line) as AssistantEvent);
      newline = buffer.indexOf("\n");
    }
    if (done) break;
  }
}

const ACTION_STATUS: Record<AssistantAction["status"], string> = {
  pending: "Waiting for you",
  running: "Working…",
  done: "Done",
  failed: "Failed",
  declined: "Cancelled",
  expired: "Expired. Ask again.",
};

const GROUP_PREVIEW = 5;

export type Answer = (action: AssistantAction, answer: AgentAnswer) => Promise<void>;

function statusTone(status: AssistantAction["status"]) {
  return cn(
    status === "done" && "text-success",
    status === "failed" && "text-danger",
    status === "pending" && "text-warning",
    (status === "declined" || status === "running" || status === "expired") && "text-subtle",
  );
}

function groupStatus(actions: AssistantAction[]) {
  const count = (status: AssistantAction["status"]) => actions.filter((action) => action.status === status).length;
  const parts = [
    count("done") && `${count("done")} done`,
    count("failed") && `${count("failed")} failed`,
    count("declined") && `${count("declined")} cancelled`,
    count("expired") && `${count("expired")} expired`,
  ].filter(Boolean);
  const tone = count("failed") ? statusTone("failed") : count("done") ? statusTone("done") : statusTone("declined");
  return { label: parts.join(", "), tone };
}

function statusLabel(action: AssistantAction) {
  return action.status === "done" && action.chose === "send" ? "Sent" : ACTION_STATUS[action.status];
}

function DiffBlock({ lines }: { lines: DocDiffLine[] }) {
  const added = lines.filter((line) => line.kind === "add").length;
  const removed = lines.filter((line) => line.kind === "remove").length;
  const summary = [added && `${added} ${added === 1 ? "line" : "lines"} added`, removed && `${removed} removed`].filter(Boolean).join(", ") || "No text changes";
  return (
    <div className="flex flex-col">
      <ol
        aria-label={`Changes: ${summary}`}
        tabIndex={0}
        className="focus-visible:ring-ring/60 max-h-64 overflow-y-auto rounded-xl bg-black/25 py-1.5 text-[13px] leading-[1.55] outline-none focus-visible:ring-2"
      >
        {lines.map((line, index) => (
          <li
            key={index}
            className={cn(
              "grid grid-cols-[1.5rem_1fr] pr-3",
              line.kind === "add" && "bg-(--tag-green-bg)/70 text-(--tag-green-text)",
              line.kind === "remove" && "bg-(--tag-red-bg)/70 text-(--tag-red-text)",
              line.kind === "same" && "text-subtle",
              line.kind === "gap" && "text-faint",
            )}
          >
            <span aria-hidden className="text-center select-none">
              {line.kind === "add" ? "+" : line.kind === "remove" ? "−" : ""}
            </span>
            <span className="min-w-0 break-words whitespace-pre-wrap">
              {line.kind === "add" && <span className="sr-only">Added: </span>}
              {line.kind === "remove" && <span className="sr-only">Removed: </span>}
              {line.kind === "gap" ? line.text || "…" : line.text || " "}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function PlanBlock({ plan }: { plan: NonNullable<AssistantAction["plan"]> }) {
  return (
    <div className="@container flex flex-col gap-3.5 rounded-xl bg-black/25 p-3 text-[13px] leading-5">
      {plan.map((stage, index) => (
        <section key={index} aria-label={stage.name} className="flex flex-col gap-1">
          <span className="caption-style text-subtle break-words">{stage.name}</span>
          <ul className="flex flex-col gap-2 @md:gap-1">
            {stage.tasks.map((task, position) => (
              <li key={position} className="flex flex-col gap-0.5">
                <div className="flex flex-wrap gap-x-2.5 @md:flex-nowrap">
                  <span className="min-w-0 basis-full break-words @md:flex-1 @md:basis-0">{task.title}</span>
                  <span className="text-soft shrink-0 whitespace-nowrap @md:order-last @md:min-w-[6.6em] @md:text-right">{task.due}</span>
                  {task.client && <span className="shrink-0 text-(--tag-orange-text)">Client</span>}
                </div>
                {task.notes && <span className="caption-style text-subtle break-words">{task.notes}</span>}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function ActionLines({ action }: { action: AssistantAction }) {
  return (
    <>
      {action.diff && action.diff.length > 0 && <DiffBlock lines={action.diff} />}
      {action.lines.length > 0 && (
        <ul className="text-soft flex flex-col gap-0.5 text-[13px] leading-5">
          {action.lines.map((line, index) => (
            <li key={index} className="break-words whitespace-pre-wrap">
              {line}
            </li>
          ))}
        </ul>
      )}
      {action.plan && action.plan.length > 0 && <PlanBlock plan={action.plan} />}
      {action.status === "failed" && action.result && <p className="caption-style text-danger">{action.result}</p>}
    </>
  );
}

function ActionCard({ action }: { action: AssistantAction }) {
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-white/[0.04] p-3.5">
      <div className="flex items-start justify-between gap-3">
        <span className="text-foreground min-w-0 text-[13.5px] leading-5 font-medium">{action.title}</span>
        <span className="flex shrink-0 items-center gap-2">
          {action.unattended && <UnattendedMark />}
          <span className={cn("caption-style", statusTone(action.status))}>{statusLabel(action)}</span>
        </span>
      </div>
      <ActionLines action={action} />
      {action.status === "done" && action.docId && (
        <div className="flex pt-1">
          <Button variant="secondary" size="sm" href={pageHref(action.docId)}>
            Open in Docs
          </Button>
        </div>
      )}
    </div>
  );
}

function ruleOf(granted: GrantedPermission[] | undefined) {
  const rule = (granted ?? []).find((entry) => entry.type === "codexRule");
  return rule && rule.type === "codexRule" ? rule.command.join(" ") : null;
}

function agentStatus(action: AssistantAction) {
  if (action.agent?.kind === "check" && action.status === "declined") return "Stopped";
  if (action.agent?.kind === "check" && action.status === "done") return "Carried on";
  if (action.status === "declined") return action.agent?.kind === "plan" ? "Kept planning" : action.agent?.kind === "orbit" ? ACTION_STATUS.declined : "Declined";
  if (action.status === "done" && action.agent?.kind === "question") return "Answered";
  if (action.status === "done" && action.agent?.kind === "plan") return "Approved";
  if (action.status === "done" && action.agent?.kind === "tool") {
    const granted = action.agent.decision?.behavior === "allow" ? (action.agent.decision.granted ?? []) : [];
    if (granted.some((entry) => entry.type === "codexSession")) return "Allowed for this answer";
    return granted.length > 0 ? "Always allowed" : "Allowed";
  }
  return statusLabel(action);
}

type Picks = Record<string, { picked: string[]; other: string }>;

function answersOf(questions: AgentQuestion[], picks: Picks) {
  return Object.fromEntries(
    questions.map((question) => {
      const pick = picks[question.question] ?? { picked: [], other: "" };
      return [question.question, [...pick.picked, pick.other.trim()].filter(Boolean).join(", ")];
    }),
  );
}

function QuestionFields({ questions, picks, onChange, disabled }: { questions: AgentQuestion[]; picks: Picks; onChange: (question: string, pick: Picks[string]) => void; disabled: boolean }) {
  const base = useId();
  return (
    <div className="flex flex-col gap-3.5">
      {questions.map((question, index) => {
        const pick = picks[question.question] ?? { picked: [], other: "" };
        const choose = (label: string, on: boolean) => {
          if (!question.multiSelect) return onChange(question.question, { picked: [label], other: "" });
          const picked = question.options.map((option) => option.label).filter((value) => (value === label ? on : pick.picked.includes(value)));
          onChange(question.question, { ...pick, picked });
        };
        const typeOther = (other: string) => onChange(question.question, { picked: question.multiSelect || !other ? pick.picked : [], other });
        return (
          <fieldset key={question.question} className="flex flex-col gap-2" disabled={disabled}>
            <legend className="text-foreground mb-1.5 text-[13.5px] leading-5">
              {question.header && <span className="eyebrow-style text-subtle mr-2">{question.header}</span>}
              {question.question}
            </legend>
            {question.options.map((option, position) => {
              const id = `${base}-${index}-${position}`;
              const on = pick.picked.includes(option.label);
              return (
                <label key={option.label} htmlFor={id} className="flex cursor-pointer items-start gap-2.5 text-[13px] leading-5 pointer-coarse:min-h-11 pointer-coarse:items-center">
                  {question.multiSelect ? (
                    <Checkbox id={id} checked={on} onCheckedChange={(value) => choose(option.label, value === true)} className="mt-0.5 pointer-coarse:mt-0" />
                  ) : (
                    <Radio id={id} name={`${base}-${index}`} checked={on} onChange={() => choose(option.label, true)} className="mt-0.5 pointer-coarse:mt-0" />
                  )}
                  <span className="flex min-w-0 flex-col">
                    <span className="text-foreground">{option.label}</span>
                    {option.description && <span className="caption-style text-subtle">{option.description}</span>}
                  </span>
                </label>
              );
            })}
            <Input aria-label={`Other answer to: ${question.question}`} placeholder="Other" value={pick.other} onChange={(event) => typeOther(event.target.value)} className="h-8 text-[13px]" />
          </fieldset>
        );
      })}
    </div>
  );
}

export const REASON_PLACEHOLDER = "Tell Orbit Agent why";

export function AgentCard({ action, onAnswer, reasons = false }: { action: AssistantAction; onAnswer: Answer; reasons?: boolean }) {
  const agent = action.agent!;
  const [picks, setPicks] = useState<Picks>({});
  const [sending, setSending] = useState(false);
  const [reason, setReason] = useState("");
  const reasonId = useId();
  const pending = action.status === "pending";
  const questions = agent.questions ?? [];
  const answers = answersOf(questions, picks);
  const answered = questions.length > 0 && questions.every((question) => answers[question.question].trim());
  const answer = (value: AgentAnswer) => {
    setSending(true);
    void onAnswer(action, value).finally(() => setSending(false));
  };
  const busy = sending && pending;
  const decline = () => answer(reasons && reason.trim() ? { approve: false, message: reason.trim() } : { approve: false });
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-white/[0.04] p-3.5">
      <div className="flex items-start justify-between gap-3">
        <span className="text-foreground min-w-0 text-[13.5px] leading-5 font-medium break-words">{action.title}</span>
        <span className="flex shrink-0 items-center gap-2">
          {action.unattended && <UnattendedMark />}
          <span className={cn("caption-style", statusTone(action.status))}>{agentStatus(action)}</span>
        </span>
      </div>
      {agent.kind === "plan" && agent.plan && (
        <div className="max-h-80 overflow-y-auto rounded-xl bg-black/25 px-3 py-2">
          <Markdown text={agent.plan} />
        </div>
      )}
      {agent.kind === "question" && action.lines.length > 0 && <p className="text-soft text-[13px] leading-5 break-words whitespace-pre-wrap">{action.lines.join("\n")}</p>}
      {agent.kind === "question" && pending && <QuestionFields questions={questions} picks={picks} disabled={busy} onChange={(question, pick) => setPicks((current) => ({ ...current, [question]: pick }))} />}
      {agent.kind === "question" && !pending && agent.answers && (
        <ul className="text-soft flex flex-col gap-1 text-[13px] leading-5">
          {Object.entries(agent.answers).map(([question, value]) => (
            <li key={question} className="break-words">
              <span className="text-subtle">{question}</span> {value}
            </li>
          ))}
        </ul>
      )}
      {agent.kind === "tool" ? (
        action.lines.length > 0 && (
          <pre className="text-soft max-h-48 overflow-auto rounded-xl bg-black/25 px-3 py-2 font-mono text-[12px] leading-5 break-words whitespace-pre-wrap">{action.lines.join("\n")}</pre>
        )
      ) : (
        agent.kind === "orbit" && <ActionLines action={action} />
      )}
      {action.status === "failed" && agent.kind !== "orbit" && action.result && <p className="caption-style text-danger">{action.result}</p>}
      {pending && (
        <div className="flex flex-wrap items-center gap-2 pt-1 [@media(pointer:coarse)]:gap-3">
          {agent.kind === "orbit" && (
            <>
              <Button variant="primary" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: true })}>
                Confirm
              </Button>
              {action.alternative && (
                <Button variant="secondary" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: true, variant: action.alternative!.key })}>
                  {action.alternative.label}
                </Button>
              )}
              {action.docId && (
                <Button variant="secondary" size="sm" href={pageHref(action.docId)} className="hit">
                  Open in Docs
                </Button>
              )}
              <Button variant="ghost" size="sm" disabled={busy} className="hit" onClick={decline}>
                Cancel
              </Button>
            </>
          )}
          {agent.kind === "tool" && (
            <>
              <Button variant="primary" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: true })}>
                Allow
              </Button>
              {(agent.granted ?? []).length > 0 && (
                <Button variant="secondary" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: true, always: true })}>
                  {(agent.granted ?? []).some((entry) => entry.type === "codexSession") ? "Allow for this answer" : "Always allow"}
                </Button>
              )}
              <Button variant="ghost" size="sm" disabled={busy} className="hit" onClick={decline}>
                Decline
              </Button>
              {ruleOf(agent.granted) && <span className="caption-style text-subtle basis-full break-words">Always allow saves a rule for commands starting with “{ruleOf(agent.granted)}”, in every chat, emailed job and task run.</span>}
              {reasons && claudeGrants(agent.granted ?? []).length > 0 && <span className="caption-style text-subtle basis-full break-words">Always allow applies to all your task runs.</span>}
            </>
          )}
          {agent.kind === "question" && (
            <>
              <Button variant="primary" size="sm" disabled={busy || !answered} className="hit" onClick={() => answer({ approve: true, answers })}>
                Send
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} className="hit" onClick={decline}>
                Decline
              </Button>
            </>
          )}
          {agent.kind === "plan" && (
            <>
              <Button variant="primary" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: true })}>
                Approve plan
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} className="hit" onClick={decline}>
                Keep planning
              </Button>
            </>
          )}
          {agent.kind === "check" && (
            <>
              <Button variant="primary" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: true })}>
                Carry on
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} className="hit" onClick={() => answer({ approve: false })}>
                Stop
              </Button>
            </>
          )}
          {reasons && agent.kind !== "check" && (
            <form
              className="basis-full"
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy && reason.trim()) decline();
              }}
            >
              <label htmlFor={reasonId} className="sr-only">
                Reason, sent with {agent.kind === "orbit" ? "Cancel" : "Decline"}
              </label>
              <Input id={reasonId} value={reason} maxLength={4000} disabled={busy} placeholder={REASON_PLACEHOLDER} onChange={(event) => setReason(event.target.value)} className="h-8 text-[13px]" />
            </form>
          )}
        </div>
      )}
      {action.status === "done" && action.docId && (
        <div className="flex pt-1">
          <Button variant="secondary" size="sm" href={pageHref(action.docId)} className="hit">
            Open in Docs
          </Button>
        </div>
      )}
      {action.link && (
        <div className="flex pt-1">
          <Button variant="secondary" size="sm" href={action.link.href} target="_blank" className="hit">
            {action.link.label}
          </Button>
        </div>
      )}
    </div>
  );
}

const MARK_CLASS = "caption-style rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[#c9c2ff]";

function UnattendedMark() {
  return (
    <span className={MARK_CLASS}>
      Edited without asking
    </span>
  );
}

function ActionGroup({ actions }: { actions: AssistantAction[] }) {
  const [expanded, setExpanded] = useState(false);
  const status = groupStatus(actions);
  const shown = expanded ? actions : actions.slice(0, GROUP_PREVIEW);

  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-white/[0.04] p-3.5">
      <div className="flex items-start justify-between gap-3">
        <span className="text-foreground text-[13.5px] leading-5 font-medium">{actions.length} changes</span>
        <span className={cn("caption-style shrink-0", status.tone)}>{status.label}</span>
      </div>
      <ul className="flex flex-col gap-2.5">
        {shown.map((action) => (
          <li key={action.id} className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-start justify-between gap-3">
              <span className="text-foreground min-w-0 text-[13px] leading-5">{action.title}</span>
              <span className="flex shrink-0 items-center gap-2">
                {action.unattended && <UnattendedMark />}
                <span className={cn("caption-style", statusTone(action.status))}>{statusLabel(action)}</span>
              </span>
            </div>
            <ActionLines action={action} />
          </li>
        ))}
      </ul>
      {actions.length > GROUP_PREVIEW && (
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          className="caption-style text-subtle hover:text-foreground self-start transition-colors duration-150"
        >
          {expanded ? "Show fewer" : `Show all ${actions.length}`}
        </button>
      )}
    </div>
  );
}

type Shown = { key: string; message: DisplayMessage } | { key: string; tools: DisplayMessage["tools"] };

function visible(message: DisplayMessage) {
  return message.role === "user" || Boolean(message.content) || message.sources.length > 0 || message.actions.length > 0;
}

function shownItems(messages: DisplayMessage[], busy: boolean): Shown[] {
  const segments: DisplayMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user" || segments.length === 0) segments.push([message]);
    else segments[segments.length - 1].push(message);
  }
  return segments.flatMap((segment, index) => {
    const [first, ...rest] = segment;
    const lead = first.role === "user" ? [first] : [];
    const replies = first.role === "user" ? rest : segment;
    const tools = replies.flatMap((message) => message.tools);
    const live = busy && index === segments.length - 1;
    return [
      ...lead.map((message) => ({ key: message.id, message })),
      ...(tools.length > 0 && !live ? [{ key: `tools-${first.id}`, tools }] : []),
      ...replies.filter(visible).map((message) => ({ key: message.id, message })),
    ];
  });
}

function ToolTrail({ tools }: { tools: DisplayMessage["tools"] }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="flex flex-col items-start gap-1.5">
      <Button
        variant="ghost"
        size="none"
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((value) => !value)}
        className="caption-style -ml-1.5 gap-1 rounded-md px-1.5 py-1"
      >
        Tool use · {tools.length}
        <ChevronDownIcon aria-hidden className={cn("size-3 transition-transform duration-150 ease-power3-out", open && "rotate-180")} />
      </Button>
      {open && (
        <div id={panel} className="w-full rounded-xl border border-dashed border-white/15 px-3 py-2">
          <ol aria-label="Tool use" className="flex max-h-48 flex-col gap-1 overflow-y-auto overscroll-contain">
            {tools.map((tool, index) => (
              <li key={`${tool.id}-${index}`} className="text-subtle flex min-h-[18px] shrink-0 items-center gap-2 text-[12px] leading-[18px]">
                <span aria-hidden className="bg-faint size-1.5 shrink-0 rounded-full" />
                <span className="truncate">{tool.label}</span>
                <span className="text-faint shrink-0">✓</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

const BACKGROUND_LABELS: Record<BackgroundTask["type"], string> = { agent: "Helper agent", command: "Command", other: "Task" };

function elapsed(since: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function BackgroundList({ tasks }: { tasks: BackgroundTask[] }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <ul aria-label="Background work" className="mt-1.5 flex max-h-[150px] flex-col gap-1.5 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {tasks.map((task) => {
        const steps = task.type === "agent" && task.steps ? (task.steps === 1 ? "1 step" : `${task.steps} steps`) : null;
        const line = [task.status, steps].filter(Boolean).join(" · ");
        return (
          <li key={task.id} className="flex min-w-0 shrink-0 flex-col">
            <span className="text-soft flex min-h-[18px] items-center gap-2 text-[12px] leading-[18px]">
              <span aria-hidden className="bg-soft size-1.5 shrink-0 animate-pulse rounded-full motion-reduce:animate-none" />
              <span className="min-w-0 flex-1 truncate">
                {BACKGROUND_LABELS[task.type]}
                {task.description ? ` · ${task.description}` : ""}
              </span>
              <span className="text-faint shrink-0 tabular-nums">{elapsed(task.startedAt, now)}</span>
            </span>
            {line && <span className="text-subtle block truncate pl-3.5 text-[12px] leading-[18px]">{line}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function LiveSteps({
  tools,
  thinking,
  count = tools.length,
  background = [],
  replying = true,
}: {
  tools: LiveTool[];
  thinking: boolean;
  count?: number;
  background?: BackgroundTask[];
  replying?: boolean;
}) {
  const list = useRef<HTMLOListElement>(null);
  const rows = tools.length + (thinking ? 1 : 0);
  const showSteps = replying && (background.length === 0 || rows > 0);

  useEffect(() => {
    const node = list.current;
    if (!node) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollTo({ top: node.scrollHeight, behavior: reduce ? "auto" : "smooth" });
  }, [rows, tools]);

  if (!showSteps && background.length === 0) return null;

  return (
    <div className="rounded-xl border border-dashed border-white/15 px-3 py-2">
      {showSteps && (
        <div aria-live="polite">
          <span className="text-subtle font-mono text-[10.5px] leading-4 tracking-[0.08em] uppercase">
            Working{count > 0 ? ` · ${count}` : ""}
          </span>
          <ol
            ref={list}
            aria-label="Steps so far"
            className="mt-1.5 flex max-h-[62px] flex-col gap-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {rows > 3 && <li aria-hidden className="pointer-events-none sticky top-0 z-10 -mb-[18px] h-3.5 shrink-0 bg-gradient-to-b from-[#1c1c1c] to-transparent" />}
            {tools.map((tool) => (
              <li key={tool.id} className="text-subtle flex min-h-[18px] shrink-0 items-center gap-2 text-[12px] leading-[18px]">
                <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tool.status === "running" ? "bg-soft animate-pulse" : "bg-faint")} />
                <span className="truncate">{tool.label}</span>
                <span className="text-faint shrink-0">{tool.status === "done" ? "✓" : "…"}</span>
              </li>
            ))}
            {thinking && (
              <li className="text-subtle flex min-h-[18px] shrink-0 items-center gap-2 text-[12px] leading-[18px]">
                <span aria-hidden className="bg-soft size-1.5 shrink-0 animate-pulse rounded-full" />
                Thinking…
              </li>
            )}
          </ol>
        </div>
      )}
      {background.length > 0 && (
        <div className={cn(showSteps && "mt-2 border-t border-white/[0.08] pt-2")}>
          <span className="text-subtle font-mono text-[10.5px] leading-4 tracking-[0.08em] uppercase">Background · {background.length}</span>
          <BackgroundList tasks={background} />
        </div>
      )}
    </div>
  );
}

function CopyableReply({ text }: { text: string }) {
  const body = useRef<HTMLDivElement>(null);
  return (
    <div className="flex flex-col gap-1.5">
      <div ref={body}>
        <Markdown text={text} />
      </div>
      <CopyIconButton text={() => body.current?.innerText.trim() || text} label="Copy reply" className="-ml-1.5" />
    </div>
  );
}

function Message({ message, chips = [], onAnswer }: { message: DisplayMessage; chips?: AttachedItem[]; onAnswer: Answer }) {
  const agentCards = message.actions.filter((action) => action.agent);
  const cards = message.actions.filter((action) => !action.agent);
  if (message.role === "user") {
    return (
      <div className="flex flex-col items-end gap-1.5">
        <AttachedChips items={chips} />
        {message.files.length > 0 && (
          <ul aria-label="Attached files" className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
            {message.files.map((file) => (
              <li key={file.id} className="text-soft flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-white/[0.07] px-2.5 text-[13px] leading-5">
                <PaperclipIcon aria-hidden className="size-3 shrink-0" />
                <span className="min-w-0 truncate">{file.name}</span>
                <span className="caption-style text-subtle shrink-0">{fileSize(file.size)}</span>
              </li>
            ))}
          </ul>
        )}
        {message.content && (
          <div className="text-foreground max-w-[85%] min-w-0 rounded-2xl rounded-br-md bg-white/[0.07] px-3.5 py-2 text-[14px] leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {splitMentions(message.content, taggedDocNames(message.attached)).map((piece, index) =>
              "mention" in piece ? <MentionChip key={index} mention={piece.mention} /> : <span key={index}>{piece.text}</span>,
            )}
          </div>
        )}
        {message.seen && !message.waiting && <p className="caption-style text-subtle text-right">Seen</p>}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2.5">
      {message.content && <CopyableReply text={message.content} />}
      {message.sources.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {message.sources.map((source) => (
            <a
              key={source.url}
              href={source.url}
              target="_blank"
              rel="noreferrer"
              className="caption-style text-subtle hover:text-foreground max-w-[16rem] truncate rounded-full bg-white/[0.04] px-2 py-0.5"
            >
              {source.title || new URL(source.url).hostname}
            </a>
          ))}
        </div>
      )}
      {cards.length === 1 && <ActionCard action={cards[0]} />}
      {cards.length > 1 && <ActionGroup actions={cards} />}
      {agentCards.map((action) => (
        <AgentCard key={action.id} action={action} onAnswer={onAnswer} />
      ))}
    </div>
  );
}

function MentionChip({ mention }: { mention: Mention }) {
  const href =
    mention.kind === "contact"
      ? contactHref(mention.id)
      : mention.kind === "company"
        ? companyHref(mention.id)
        : mention.kind === "task"
          ? `/tasks?task=${mention.id}`
          : mention.kind === "proposal"
            ? `/proposals/${mention.id}`
            : mention.kind === "member"
              ? TEAM_HREF
              : mention.kind === "doc"
                ? pageHref(mention.id)
                : dealHref(mention.id);
  return (
    <a
      href={href}
      className="rounded-[4px] bg-[var(--tag-purple-bg)] text-[var(--tag-purple-text)] shadow-[0_0_0_2px_var(--tag-purple-bg)] hover:underline"
    >
      @{mention.name}
    </a>
  );
}

function WorkspaceChip({ id, name }: { id: string; name: string }) {
  return (
    <span title={`Working in ${name}`} className="text-soft flex h-[22px] max-w-[45%] shrink-0 items-center gap-1.5 rounded-full bg-white/[0.05] pr-2 pl-[3px] text-[12px] leading-none">
      <WorkspaceTile id={id} name={name} className="size-4 rounded-full text-[9px]" />
      <span className="truncate">
        <span className="sr-only">Working in </span>
        {name}
      </span>
    </span>
  );
}

export default function AssistantDock({ brief = null, workspaceName = "", workspaceId = "" }: { brief?: UnreadBrief | null; workspaceName?: string; workspaceId?: string }) {
  const where = workspaceName.trim();
  const askLabel = where ? `Ask Orbit in ${where}` : "Ask Orbit anything";
  const router = useRouter();
  const pathname = usePathname();
  const { mac } = useShortcuts();
  const { covered, lift, tucked, room } = useScreenState();
  const [open, setOpen] = useState(false);
  const composerWanted = useRef(false);
  const [asked, setAsked] = useState(0);
  const [draft, setDraft] = useState("");
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [reasoning, setReasoning] = useState<ReasoningLevel>(DEFAULT_REASONING);
  const [webSearch, setWebSearch] = useState(false);
  const [conversation, setConversation] = useState<ConversationSummary | null>(null);
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [live, setLive] = useState<LiveTool[]>([]);
  const [streamed, setStreamed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState<Working | null>(null);
  const [background, setBackground] = useState<BackgroundWork | null>(null);
  const [history, setHistory] = useState<ConversationSummary[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [handledBrief, setHandledBrief] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const changed = useRef(false);
  const conversationId = useRef<string | null>(null);
  const agentChat = useRef(false);
  const modelChosen = useRef(false);
  const defaultsLoaded = useRef(false);
  const settingsRead = useRef(false);
  const pinned = useRef(true);
  const waiting = useRef(false);
  const recovering = useRef(0);
  const view = useRef(0);
  const streams = useRef(new Set<AbortController>());
  const steerQueue = useRef<Promise<void>>(Promise.resolve());
  const pickedUp = useRef(new Set<string>());
  const seenUp = useRef(new Set<string>());
  const shownMessages = useRef<DisplayMessage[]>([]);
  const resumedFor = useRef<string | null>(null);
  const steerEpoch = useRef(0);
  const steerCount = useRef(0);
  const unsent = useRef(new Map<string, Unsent>());
  const restoreTried = useRef(false);
  const stopOnSave = useRef(new Map<AbortController, { id: string | null; view: number }>());
  const unsavedRuns = useRef(new Set<AbortController>());
  const opening = useRef(0);
  const wake = useRef(new Set<() => void>());
  const [connected, setConnected] = useState<ModelSource[] | null>(null);
  const [paired, setPaired] = useState<boolean | null>(null);
  const [dragging, setDragging] = useState(false);
  const files = useEmailAttachments([], CHAT_UPLOADS);
  const panel = useRef<HTMLElement>(null);
  const { chats: activeChats, setChats: setActiveChats, refresh: refreshActive } = useActiveChats(busy || Boolean(working));
  const pageVisible = usePageVisible();
  const [caughtUp, setCaughtUp] = useState<string | null>(null);
  const attached = useAttached(open);

  const applyDefaults = useCallback(async () => {
    const saved = readSettings().saved;
    const defaults = await chatDefaultsAction().catch(() => null);
    defaultsLoaded.current = true;
    if (defaults?.connected) setConnected(defaults.connected);
    if (typeof defaults?.paired === "boolean") setPaired(defaults.paired);
    if (modelChosen.current) return;
    const next = startingSettings([defaults?.last, saved], defaults?.connected ?? undefined);
    setModel(next.model);
    setReasoning(next.reasoning);
  }, []);

  const follow = useCallback(
    async (id: string, { now = false }: { now?: boolean } = {}): Promise<DisplayMessage[] | null> => {
      const token = ++recovering.current;
      const started = Date.now();
      let first = now;
      for (;;) {
        const every = first ? 0 : Date.now() - started < FOLLOW_SLOW_AFTER_MS ? FOLLOW_EVERY_MS : FOLLOW_SLOW_EVERY_MS;
        first = false;
        await new Promise<void>((resolve) => {
          const done = () => {
            window.clearTimeout(timer);
            wake.current.delete(done);
            resolve();
          };
          const timer = window.setTimeout(done, every);
          wake.current.add(done);
        });
        if (conversationId.current !== id || recovering.current !== token) return null;
        const result = await getConversationAction(id).catch(() => undefined);
        if (conversationId.current !== id || recovering.current !== token) return null;
        if (result === undefined) continue;
        if (result === null) {
          setWorking(null);
          setBackground(null);
          setNotice(null);
          return null;
        }
        setMessages(result.messages);
        setWorking(result.working);
        setBackground(result.working?.background ? { tasks: result.working.background, replying: result.working.replying ?? true } : null);
        setNotice(null);
        if (!result.working) {
          router.refresh();
          return result.messages;
        }
      }
    },
    [router],
  );

  useEffect(() => {
    if (!settingsRead.current) return;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ model, reasoning, webSearch }));
    } catch {}
  }, [model, reasoning, webSearch]);

  useEffect(() => {
    conversationId.current = conversation?.id ?? null;
    agentChat.current = agentProvider(conversation?.model) !== null;
    if (!restoreTried.current) return;
    try {
      if (conversation) sessionStorage.setItem(CONVERSATION_KEY, conversation.id);
      else sessionStorage.removeItem(CONVERSATION_KEY);
    } catch {}
  }, [conversation]);

  useEffect(() => {
    shownMessages.current = messages;
  }, [messages]);

  useEffect(() => {
    const sleepers = wake.current;
    const followers = recovering;
    function wakeFollowers() {
      if (document.hidden) return;
      for (const done of [...sleepers]) done();
    }
    document.addEventListener("visibilitychange", wakeFollowers);
    window.addEventListener("focus", wakeFollowers);
    return () => {
      document.removeEventListener("visibilitychange", wakeFollowers);
      window.removeEventListener("focus", wakeFollowers);
      followers.current += 1;
      for (const done of [...sleepers]) done();
    };
  }, []);

  useEffect(() => {
    if (!open || !settingsRead.current) return;
    void applyDefaults();
    const refresh = () => {
      if (!document.hidden) void applyDefaults();
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [open, pathname, applyDefaults]);

  useEffect(() => {
    const node = scroller.current;
    if (node && pinned.current) node.scrollTop = node.scrollHeight;
  }, [messages, live, busy, error, streamed]);

  useEffect(() => {
    const node = scroller.current;
    if (!node || !open) return;
    pinned.current = true;
    node.scrollTop = node.scrollHeight;
  }, [open]);

  useEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }, [draft, open]);

  useShortcut(
    "back",
    () => {
      setOpen(false);
      setHistoryOpen(false);
    },
    open,
  );

  const startAsked = useEffectEvent(() => newChat());

  useEffect(() => {
    function ask(event: Event) {
      const text = (event as CustomEvent<AskOrbitDetail>).detail?.text;
      if (typeof text !== "string") return;
      event.preventDefault();
      startAsked();
      if (text.trim()) setDraft((current) => (current.includes(text) ? current : current.trim() ? `${current.trimEnd()}\n\n${text}` : text));
      setOpen(true);
      composerWanted.current = true;
      setAsked((count) => count + 1);
    }
    window.addEventListener(ASK_ORBIT_EVENT, ask);
    return () => window.removeEventListener(ASK_ORBIT_EVENT, ask);
  }, []);

  useEffect(() => {
    if (!open || covered || !composerWanted.current) return;
    let frame = 0;
    let tries = 0;
    const settle = () => {
      tries += 1;
      const node = input.current;
      if (node && document.activeElement !== node) {
        node.focus();
        node.setSelectionRange(node.value.length, node.value.length);
      }
      const trapped = document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
      if ((node && document.activeElement === node && !trapped) || tries >= COMPOSER_FOCUS_FRAMES) {
        composerWanted.current = false;
        return;
      }
      frame = window.requestAnimationFrame(settle);
    };
    frame = window.requestAnimationFrame(settle);
    return () => window.cancelAnimationFrame(frame);
  }, [open, covered, asked]);

  useEffect(() => {
    if (open) assistantOpened();
    else assistantClosed();
  }, [open]);

  const onEvent = useCallback((event: AssistantEvent) => {
    if (event.type === "conversation") {
      conversationId.current = event.conversation.id;
      agentChat.current = agentProvider(event.conversation.model) !== null;
      setConversation(event.conversation);
    }
    if (event.type === "user") {
      const saved = pickedUp.current.has(event.message.id) ? { ...event.message, waiting: false, ...(seenUp.current.has(event.message.id) ? { seen: true } : {}) } : event.message;
      setMessages((current) => {
        if (current.some((message) => message.id === saved.id)) return current;
        if (!event.message.waiting) return [...current.filter((message) => !message.id.startsWith("local-") || message.waiting), saved];
        const local = current.findIndex((message) => message.id.startsWith("local-") && message.waiting);
        return [...current.filter((_, index) => index !== local), saved];
      });
    }
    if (event.type === "steered") {
      const ids = new Set(event.ids);
      for (const id of event.ids) {
        pickedUp.current.add(id);
        if (event.seen) seenUp.current.add(id);
      }
      setMessages((current) => {
        const moved = current.filter((message) => ids.has(message.id)).map((message) => ({ ...message, waiting: false, ...(event.seen ? { seen: true } : {}) }));
        return moved.length > 0 ? [...current.filter((message) => !ids.has(message.id)), ...moved] : current;
      });
    }
    if (event.type === "tool") {
      setLive((current) => {
        const others = current.filter((tool) => tool.id !== event.id);
        return [...others, { id: event.id, label: event.label, status: event.status }];
      });
    }
    if (event.type === "background") setBackground(event.background);
    if (event.type === "draft") setStreamed(event.text);
    if (event.type === "message" || event.type === "actions" || event.type === "error") setStreamed(null);
    if (event.type === "message") {
      if (!agentChat.current) setLive([]);
      setMessages((current) => {
        const index = current.findIndex((message) => message.id === event.message.id);
        if (index < 0) return [...current, event.message];
        const next = current.slice();
        next[index] = { ...event.message, tools: event.message.tools.length ? event.message.tools : next[index].tools };
        return next;
      });
    }
    if (event.type === "actions") {
      if (!agentChat.current) setLive([]);
      if (event.actions.some((action) => action.status === "done")) changed.current = true;
      if (event.actions.some((action) => action.status === "done" && action.name === "save_doc")) useDocsStore.getState().refreshAfterAgent();
      setMessages((current) => {
        const index = current.findIndex((message) => message.id === event.messageId);
        if (index < 0) {
          return [
            ...current,
            { id: event.messageId, role: "assistant", content: "", tools: [], actions: event.actions, sources: [], files: [], createdAt: new Date().toISOString() },
          ];
        }
        const next = current.slice();
        next[index] = { ...next[index], actions: event.actions };
        return next;
      });
    }
    if (event.type === "error") setError(event.message);
    if (event.type === "waiting") {
      waiting.current = true;
      setNotice(event.message);
    }
  }, []);

  function abortStreams() {
    for (const controller of streams.current) controller.abort();
    streams.current.clear();
  }

  function detach() {
    view.current += 1;
    abortStreams();
    recovering.current += 1;
    waiting.current = false;
    setBusy(false);
    setStreamed(null);
    setLive([]);
    setBackground(null);
    return view.current;
  }

  function resumeWaiting(list: DisplayMessage[], id: string | null) {
    const held = list.filter((message) => message.waiting && !message.id.startsWith("local-"));
    if (!id || held.length === 0 || list.some((message) => message.actions.some((action) => action.status === "pending" || action.status === "running"))) return;
    const key = held.map((message) => message.id).join(",");
    if (resumedFor.current === key) return;
    resumedFor.current = key;
    void run({ conversationId: id, resume: true });
  }

  async function stream(
    body: Record<string, unknown>,
    mine: number,
    kind: "run" | "steer",
    { onSaved, held = Boolean(onSaved) }: { onSaved?: (saved: boolean, reason?: string) => void; held?: boolean } = {},
  ): Promise<StreamOutcome> {
    const current = () => view.current === mine;
    const controller = new AbortController();
    streams.current.add(controller);
    if (kind === "run" && held) unsavedRuns.current.add(controller);
    setBusy(true);
    let clean = true;
    let echoed = false;
    let reason: string | undefined;
    let following: Promise<DisplayMessage[] | null> | null = null;
    let unsavedAfterStop = false;
    try {
      await streamAssistant(
        body,
        (event) => {
          if (event.type === "user") unsavedRuns.current.delete(controller);
          const stopping = stopOnSave.current.get(controller);
          if (stopping) {
            if (event.type === "conversation") {
              stopping.id = event.conversation.id;
              if (view.current === stopping.view && conversationId.current !== event.conversation.id) {
                conversationId.current = event.conversation.id;
                agentChat.current = agentProvider(event.conversation.model) !== null;
                setConversation(event.conversation);
              }
            }
            if (event.type === "user" && stopping.id) {
              echoed = true;
              stopOnSave.current.delete(controller);
              controller.abort();
              const movedOn = view.current !== stopping.view && conversationId.current === stopping.id;
              if (!movedOn) void finishStop(stopping.id, stopping.view);
            }
            return;
          }
          if (!current()) return;
          if (event.type === "error") clean = false;
          if (event.type === "error" && held && !echoed) {
            reason = event.message;
            return;
          }
          onEvent(event);
          if (event.type === "user") {
            echoed = true;
            onSaved?.(true);
          }
        },
        controller.signal,
      );
    } catch (caught) {
      clean = false;
      const aborted = caught instanceof Error && caught.name === "AbortError";
      const dropped = caught instanceof TypeError;
      const message = caught instanceof Error ? caught.message : "The assistant is unavailable right now.";
      if (held && !echoed && !aborted && !dropped) reason = message;
      if (current() && kind === "run" && !aborted) {
        if (dropped && conversationId.current) {
          setNotice("Connection lost. Still working.");
          setWorking((value) => value ?? placeholder("orbit"));
          const id = conversationId.current;
          following = follow(id);
          void following.then((list) => list && resumeWaiting(list, id));
        } else if (dropped && held && !echoed) {
          reason = CONNECTION_LOST;
        } else if (!held || echoed) {
          setError(dropped ? `${CONNECTION_LOST} Try again.` : message);
        }
      }
    } finally {
      unsavedAfterStop = stopOnSave.current.delete(controller);
      unsavedRuns.current.delete(controller);
      onSaved?.(false, reason);
      streams.current.delete(controller);
      if (!clean && body.resume) resumedFor.current = null;
      const last = streams.current.size === 0;
      if (current() && last) {
        setBusy(false);
        setLive([]);
        setStreamed(null);
      }
      if (current() && kind === "run" && !following && !waiting.current) setBackground(null);
      if (current() && last && kind === "run" && waiting.current && conversationId.current) {
        waiting.current = false;
        setWorking((value) => value ?? placeholder("mac"));
        const id = conversationId.current;
        void follow(id, { now: true }).then((list) => list && resumeWaiting(list, id));
      } else if (current() && last && kind === "run" && clean) {
        resumeWaiting(shownMessages.current, conversationId.current);
      }
      if (changed.current) {
        changed.current = false;
        router.refresh();
      }
    }
    return { echoed, failure: reason ?? null, following, unsavedAfterStop };
  }

  async function run(body: Record<string, unknown>, held = false) {
    const mine = ++view.current;
    setBusy(true);
    recovering.current += 1;
    setWorking(null);
    setError(null);
    setNotice(null);
    setLive([]);
    setStreamed(null);
    setBackground(null);
    return stream(body, mine, "run", { held });
  }

  function giveBack(local: string, entry: Unsent, reason: string | null) {
    setMessages((current) => current.filter((item) => item.id !== local));
    putBack([entry]);
    setError(`${reason ? `${reason} ` : ""}${NOT_SENT}`);
  }

  function runMessage(entry: Unsent, message: string, body: Record<string, unknown>) {
    opening.current += 1;
    const local = `local-${Date.now()}`;
    const before = savedCopies(shownMessages.current, message);
    setMessages((current) => [
      ...current,
      { id: local, role: "user", content: message, tools: [], actions: [], sources: [], files: entry.files, attached: entry.attached, createdAt: new Date().toISOString() },
    ]);
    void run(body, true).then(async (outcome) => {
      if (outcome.echoed) return;
      if (outcome.unsavedAfterStop) {
        giveBack(local, entry, null);
        return;
      }
      if (outcome.following) {
        const list = await outcome.following;
        if (list && savedCopies(list, message) <= before) giveBack(local, entry, CONNECTION_LOST);
        return;
      }
      if (outcome.failure !== null) giveBack(local, entry, outcome.failure);
    });
  }

  function putBack(entries: Unsent[]) {
    if (entries.length === 0) return;
    setDraft((current) => [...entries.map((entry) => entry.typed), current].filter((text) => text.trim()).join("\n\n"));
    setMentions((current) => [...entries.flatMap((entry) => entry.mentions), ...current]);
    files.restore(entries.flatMap((entry) => entry.files));
  }

  function steer(entry: Unsent, message: string) {
    const id = conversationId.current;
    if (!id) return;
    const mine = view.current;
    const epoch = steerEpoch.current;
    steerCount.current += 1;
    const local = `local-steer-${steerCount.current}`;
    unsent.current.set(local, entry);
    setMessages((current) => [
      ...current,
      { id: local, role: "user", content: message, tools: [], actions: [], sources: [], files: entry.files, attached: entry.attached, createdAt: new Date().toISOString(), waiting: true },
    ]);
    setBackground((value) => (value && !value.replying ? { ...value, replying: true } : value));
    const body = { conversationId: id, message, files: entry.files.map((file) => file.id), page: pageSnapshot(), steer: true };
    const dropLocal = () => setMessages((current) => current.filter((item) => item.id !== local));
    steerQueue.current = steerQueue.current.then(
      () =>
        new Promise<void>((resolve) => {
          if (view.current !== mine || steerEpoch.current !== epoch) {
            resolve();
            return;
          }
          let settled = false;
          void stream(body, mine, "steer", {
            onSaved: (saved, reason) => {
              if (settled) return;
              settled = true;
              const held = unsent.current.get(local);
              unsent.current.delete(local);
              if (saved) {
                setMessages((current) => {
                  const index = current.findIndex((item) => item.id === local);
                  return index < 0 ? current : current.filter((_, position) => position !== index);
                });
              } else if (view.current === mine && steerEpoch.current === epoch && held) {
                dropLocal();
                putBack([held]);
                setError(`${reason ? `${reason} ` : ""}${NOT_SENT}`);
              }
              resolve();
            },
          });
        }),
    );
  }

  function send(text: string) {
    const typed = text.trim();
    const attachedFiles = files.files;
    const steering = busy || Boolean(working);
    if ((!typed && attachedFiles.length === 0) || files.uploading || (steering && !conversationId.current)) return;
    const tagged = liveMentions(typed, mentions);
    const message = typed ? encodeMentions(typed, tagged) : "";
    const entry: Unsent = { typed, mentions: tagged, files: attachedFiles, attached: [...attached, ...tagged.flatMap(docTag)] };
    pinned.current = true;
    setDraft("");
    setMentions([]);
    files.clear();
    if (steering) {
      setError(null);
      steer(entry, message);
      return;
    }
    runMessage(entry, message, {
      conversationId: conversation?.id ?? null,
      message,
      model: active.model,
      reasoning: active.reasoning,
      webSearch,
      files: attachedFiles.map((file) => file.id),
      page: pageSnapshot(),
    });
  }

  function sendPrompt(text: string) {
    if (busy || working) return;
    pinned.current = true;
    runMessage({ typed: text, mentions: [], files: [], attached }, text, {
      conversationId: conversation?.id ?? null,
      message: text,
      model: active.model,
      reasoning: active.reasoning,
      webSearch,
      files: [],
      page: pageSnapshot(),
    });
  }

  const resumeOnLoad = useEffectEvent((list: DisplayMessage[], id: string) => resumeWaiting(list, id));

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const saved = readSettings();
      settingsRead.current = true;
      setModel(saved.model);
      setReasoning(saved.reasoning);
      setWebSearch(saved.webSearch);
      const url = new URL(window.location.href);
      const linked = url.searchParams.get(CHAT_PARAM);
      if (linked) {
        url.searchParams.delete(CHAT_PARAM);
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      }
      if (linked) modelChosen.current = true;
      void applyDefaults();
      let stored: string | null = null;
      try {
        stored = sessionStorage.getItem(CONVERSATION_KEY);
      } catch {}
      restoreTried.current = true;
      const last = linked ?? stored;
      if (last) {
        const mine = view.current;
        void getConversationAction(last).then((result) => {
          if (view.current !== mine) return;
          if (!result) {
            if (linked) {
              setOpen(true);
              setError("That chat couldn't be opened.");
            } else {
              try {
                sessionStorage.removeItem(CONVERSATION_KEY);
              } catch {}
            }
            return;
          }
          setConversation(result.conversation);
          setMessages(result.messages);
          setWorking(result.working);
          if (!result.working) resumeOnLoad(result.messages, result.conversation.id);
          const kept = result.conversation.agentProvider ?? agentProvider(result.conversation.model);
          if (!linked && kept && agentProvider(saved.model) !== kept) {
            const settings = settingsFor(result.conversation.model, result.conversation.reasoning, undefined, sourceOf(kept));
            modelChosen.current = true;
            setModel(settings.model);
            setReasoning(settings.reasoning);
          }
          if (linked) {
            const settings = settingsFor(result.conversation.model, result.conversation.reasoning, undefined, sourceOf(kept));
            setModel(settings.model);
            setReasoning(settings.reasoning);
            setWebSearch(result.conversation.webSearch);
            setOpen(true);
          }
          if (result.working) void follow(result.conversation.id).then((list) => list && resumeOnLoad(list, result.conversation.id));
        }, () => undefined);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [follow, applyDefaults]);

  function carriesFiles(event: DragEvent) {
    return Array.from(event.dataTransfer.types).includes("Files");
  }

  function dragOver(event: DragEvent) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  }

  function dragLeave(event: DragEvent) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  }

  function drop(event: DragEvent) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    const dropped = Array.from(event.dataTransfer.files);
    if (dropped.length > 0) void files.add(dropped);
  }

  async function answerCard(action: AssistantAction, answer: AgentAnswer) {
    const id = conversationId.current;
    if (!id) return;
    setError(null);
    const result = await answerCardAction(id, action.id, answer).catch(() => ({ error: "Couldn't send that. Try again.", actions: undefined }));
    if (conversationId.current !== id) return;
    const updated = result.actions;
    if (updated) {
      if (updated.some((entry) => entry.status === "done")) changed.current = true;
      setMessages((current) => current.map((message) => (message.actions.some((entry) => entry.id === action.id) ? { ...message, actions: updated } : message)));
    }
    if (result.error) {
      setError(result.error);
      const latest = await getConversationAction(id).catch(() => null);
      if (latest && conversationId.current === id) {
        setMessages(latest.messages);
        setWorking(latest.working);
      }
      return;
    }
    if (streams.current.size === 0) {
      setWorking((current) => current ?? { where: "mac", steps: 0, current: null, since: new Date().toISOString() });
      void follow(id).then((list) => list && resumeWaiting(list, id));
    }
  }

  async function finishStop(id: string, mine: number | null) {
    const result = await stopConversationAction(id).catch(() => ({ error: "Couldn't stop that answer. Try again." }));
    const latest = await getConversationAction(id).catch(() => undefined);
    const shown = mine === null ? conversationId.current === id : view.current === mine;
    if (!shown) return;
    if (result.error) setError(result.error);
    if (latest) {
      if (mine !== null) setConversation(latest.conversation);
      setMessages(latest.messages);
    }
    if (!result.error || latest === null) return;
    const stillWorking = latest === undefined ? placeholder("orbit") : latest.working;
    if (!stillWorking) return;
    setWorking(stillWorking);
    void follow(id).then((list) => list && resumeWaiting(list, id));
  }

  function stopTurn() {
    steerEpoch.current += 1;
    steerQueue.current = Promise.resolve();
    const stopped = conversationId.current;
    const unsaved = [...streams.current].filter((controller) => unsavedRuns.current.has(controller));
    if (unsaved.length > 0) {
      const mine = ++view.current;
      for (const controller of unsaved) {
        stopOnSave.current.set(controller, { id: stopped, view: mine });
        streams.current.delete(controller);
      }
      setBusy(false);
      setLive([]);
      setStreamed(null);
    }
    abortStreams();
    recovering.current += 1;
    waiting.current = false;
    setWorking(null);
    setBackground(null);
    setNotice(null);
    const queued = shownMessages.current.filter((message) => message.waiting && message.id.startsWith("local-"));
    putBack(queued.flatMap((message) => unsent.current.get(message.id) ?? []));
    unsent.current.clear();
    setMessages((current) =>
      current.filter((message) => !(message.waiting && message.id.startsWith("local-"))).map((message) => (message.waiting ? { ...message, waiting: false } : message)),
    );
    if (stopped && unsaved.length === 0) void finishStop(stopped, null);
  }

  async function stopReplyOnly() {
    const id = conversationId.current;
    if (!id) return;
    setError(null);
    const result = await stopReplyAction(id).catch(() => ({ error: "Couldn't stop that reply. Try again.", everything: false }));
    if (conversationId.current !== id) return;
    if (result.error) setError(result.error);
    else if (result.everything) stopTurn();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    send(draft);
  }

  function newChat() {
    opening.current += 1;
    detach();
    forgetAsked();
    if (conversation) {
      modelChosen.current = false;
      void applyDefaults();
    }
    setWorking(null);
    setConversation(null);
    setMessages([]);
    setLive([]);
    setError(null);
    setNotice(null);
    setHistoryOpen(false);
    window.requestAnimationFrame(() => input.current?.focus());
  }

  async function openHistory(next: boolean) {
    setHistoryOpen(next);
    if (next) setHistory(await listConversationsAction());
  }

  function attach(opened: Opened) {
    pinned.current = true;
    detach();
    const id = opened.conversation.id;
    setConversation(opened.conversation);
    setMessages(opened.messages);
    setWorking(opened.working);
    if (opened.working) void follow(id).then((list) => list && resumeWaiting(list, id));
    else {
      recovering.current += 1;
      resumeWaiting(opened.messages, id);
    }
    const settings = settingsFor(opened.conversation.model, opened.conversation.reasoning, undefined, sourceOf(opened.conversation.agentProvider ?? agentProvider(opened.conversation.model)));
    modelChosen.current = true;
    setModel(settings.model);
    setReasoning(settings.reasoning);
    setWebSearch(opened.conversation.webSearch);
    setError(null);
    setNotice(null);
  }

  async function load(id: string) {
    setHistoryOpen(false);
    const mine = ++opening.current;
    const result = await getConversationAction(id).catch(() => undefined);
    if (opening.current !== mine) return;
    if (!result) {
      setError(result === null ? "That chat couldn't be opened." : "Couldn't open that chat. Try again.");
      return;
    }
    if (conversationId.current !== id) forgetAsked();
    attach(result);
  }

  const activeShown = activeChats.filter((chat) => !(chat.state === "done" && open && chat.id === conversation?.id));
  const activeIds = new Set(activeChats.map((chat) => chat.id));
  const shownId = conversation?.id ?? null;
  const workingNow = Boolean(working);
  const idle = !busy && !workingNow;
  const shownActive = activeChats.find((chat) => chat.id === shownId) ?? null;
  const shownKey = shownActive ? `${shownActive.id}:${shownActive.state}:${shownActive.since}` : null;
  const behind = shownKey !== null && shownKey !== caughtUp;
  const seenFor = open && pageVisible && !covered && shownId && idle && !behind ? `${shownId}:${messages.length}` : null;

  useEffect(() => {
    void refreshActive();
  }, [shownId, busy, workingNow, refreshActive]);

  const catchUp = useEffectEvent((id: string, key: string) => {
    const mine = opening.current;
    void getConversationAction(id).then((result) => {
      if (!result || conversationId.current !== id || opening.current !== mine || streams.current.size > 0) return;
      const same = !result.working && result.messages.at(-1)?.id === shownMessages.current.at(-1)?.id && result.messages.length === shownMessages.current.length;
      if (!same) attach(result);
      setCaughtUp(key);
    }, () => undefined);
  });

  useEffect(() => {
    if (!open || !pageVisible || !idle || !shownId || !shownKey || !behind) return;
    catchUp(shownId, shownKey);
  }, [open, pageVisible, idle, shownId, shownKey, behind]);

  useEffect(() => {
    if (!seenFor) return;
    void markChatSeenAction(seenFor.slice(0, seenFor.indexOf(":"))).then(refreshActive, () => undefined);
  }, [seenFor, refreshActive]);

  function pickActive(chat: ActiveChat) {
    setHistoryOpen(false);
    if (chat.workspaceName) {
      window.location.assign(openLink(chat.workspaceId, `/?${CHAT_PARAM}=${chat.id}`));
      return;
    }
    if (chat.state === "done") setActiveChats((current) => current.filter((item) => !(item.id === chat.id && item.state === "done")));
    if (chat.id !== conversation?.id || idle) void load(chat.id);
    if (window.matchMedia("(pointer: fine)").matches) window.requestAnimationFrame(() => input.current?.focus());
  }

  function stepActive(by: number) {
    const here = activeShown.filter((chat) => !chat.workspaceName);
    if (here.length === 0 || !panel.current?.contains(document.activeElement)) return false;
    const at = here.findIndex((chat) => chat.id === conversation?.id);
    const next = here[at === -1 ? (by > 0 ? 0 : here.length - 1) : (at + by + here.length) % here.length];
    if (next.id === conversation?.id) return false;
    pickActive(next);
    return true;
  }

  useShortcut("assistant-next-chat", () => stepActive(1), open);
  useShortcut("assistant-prev-chat", () => stepActive(-1), open);

  const activeNow = activeSummary(activeShown);
  const chips = chipsToShow([...messages.filter((message) => !message.waiting), ...messages.filter((message) => message.waiting)]);
  const pendingBrief = unhandledBrief(brief, handledBrief);
  const canSend = Boolean(draft.trim() || files.ids.length > 0) && !files.uploading;

  function expand() {
    setOpen(true);
    if (pendingBrief && opensBriefOnExpand({ pending: true, busy, working: Boolean(working), messages: messages.length })) void showBrief(pendingBrief);
    else window.requestAnimationFrame(() => input.current?.focus());
  }

  async function showBrief(next: UnreadBrief) {
    setHandledBrief(briefKey(next));
    setHistoryOpen(false);
    const mine = ++opening.current;
    const chosen = defaultsLoaded.current || modelChosen.current ? { model: active.model, reasoning: active.reasoning } : {};
    const result: { opened?: Opened; error?: string } = await openBriefAction(next.id, { ...chosen, webSearch }).catch(() => ({ error: "Couldn't open your brief. Try again." }));
    if (opening.current !== mine) {
      setHandledBrief((current) => (current === briefKey(next) ? null : current));
      return;
    }
    if (!result.opened) {
      setHandledBrief(null);
      setError(result.error ?? "Couldn't open your brief. Try again.");
      return;
    }
    forgetAsked();
    attach(result.opened);
    window.requestAnimationFrame(() => input.current?.focus());
  }

  useShortcut("assistant", () => expand());

  async function remove(id: string) {
    const result = await deleteConversationAction(id).catch(() => ({ error: "Couldn't delete that chat. Try again." }));
    if (result.error) {
      setError(result.error);
      return;
    }
    setHistory((current) => current?.filter((item) => item.id !== id) ?? null);
    setActiveChats((current) => current.filter((item) => item.id !== id));
    if (conversation?.id === id) newChat();
  }

  const chatSource = conversation ? sourceOf(conversation.agentProvider ?? agentProvider(conversation.model)) : null;
  const active = connected ? settingsFor(model, reasoning, connected, chatSource) : { model, reasoning };
  const chosen = assistantModel(active.model) ?? ASSISTANT_MODELS[0];
  const offered = availableModels(connected ?? [chosen.source]).filter((option) => !chatSource || option.source === chatSource);
  const groups = MODEL_SOURCES.map((source) => ({ ...source, models: offered.filter((option) => option.source === source.id) })).filter(
    (group) => group.models.length > 0,
  );
  const noAgent = connected !== null && connected.length === 0;
  const following = !busy && working?.where === "mac" ? working : null;
  const backgroundNow = background ? background.tasks : (following?.background ?? []);
  const replyingNow = background ? background.replying : (following?.replying ?? true);
  const statusLine = error ? null : (notice ?? (working && !busy && !following ? workingText(working) : null));
  const signedOut = !noAgent && connected !== null && chatSource !== null && !connected.includes(chatSource) ? signInLine(chatSource) : null;
  const position = {
    "--assistant-lift": `${lift}px`,
  } as CSSProperties;
  const end = room ? room.end - QUICK_ADD_SPACE : 0;
  const gap = room ? end - room.start - DOCK_MARGIN * 2 : null;
  const centre = room ? (room.start + end) / 2 : 0;
  const pillWidth = gap === null ? null : Math.min(PILL_WIDTH, gap);
  const pillTucked = pillWidth !== null && pillWidth < PILL_MIN;
  const pillAt = pillWidth !== null && !pillTucked ? { left: `${centre}px` } : {};
  const panelWidth = gap === null ? null : Math.min(OPEN_WIDTH, gap);
  const panelBeside = panelWidth !== null && panelWidth >= OPEN_MIN;
  const panelAt = panelBeside ? { left: `${centre}px`, width: `${panelWidth}px` } : {};
  const placement =
    "fixed z-40 bottom-[max(calc(env(safe-area-inset-bottom)+1rem),var(--assistant-lift))] left-3 right-[4.75rem] md:right-auto md:left-1/2 md:-translate-x-1/2 lg:left-[calc(var(--sidebar-width)+(100vw-var(--sidebar-width))/2)] sidebar-collapsed:lg:left-1/2";

  if (!open) {
    return (
      <div style={{ ...position, ...pillAt }} className={cn(placement, "transition-[bottom] duration-200 ease-power3-out", (covered || tucked || pillTucked) && "invisible")}>
        <button
          style={pillWidth !== null && !pillTucked ? { width: `${pillWidth}px` } : undefined}
          type="button"
          onClick={expand}
          aria-keyshortcuts="o"
          className="group text-subtle hover:text-foreground focus-visible:ring-ring/60 ease-power3-out flex h-11 w-full cursor-text items-center gap-2.5 rounded-full bg-[#1f1f1f]/90 pr-2 pl-5 text-left text-[14px] shadow-[0_12px_40px_rgba(0,0,0,0.5)] backdrop-blur-xl transition-[color,background-color] duration-150 outline-none hover:bg-[#232323]/95 focus-visible:ring-2 md:w-[24rem]"
        >
          {(pendingBrief || activeNow.needs) && <span aria-hidden className="bg-primary -ml-1 size-2 shrink-0 rounded-full" />}
          <span className="min-w-0 flex-1 truncate">{messages.length > 0 ? conversation?.title ?? "Continue your chat" : askLabel}</span>
          {pendingBrief && <span className="sr-only">Your morning brief is ready</span>}
          {activeNow.needs && <span className="sr-only">A chat needs you</span>}
          <ActiveCount chats={activeShown} />
          <Kbd aria-hidden className="max-md:hidden">
            O
          </Kbd>
        </button>
      </div>
    );
  }

  return (
    <div
      style={{ ...position, ...panelAt }}
      className={cn(
        "fixed inset-x-2 top-16 bottom-[max(calc(env(safe-area-inset-bottom)+0.5rem),var(--assistant-lift))] md:inset-x-auto md:top-auto md:bottom-[max(calc(env(safe-area-inset-bottom)+1rem),var(--assistant-lift))] md:left-1/2 md:w-[min(46rem,calc(100vw-2rem))] md:-translate-x-1/2 lg:left-[calc(var(--sidebar-width)+(100vw-var(--sidebar-width))/2)] lg:w-[min(46rem,calc(100vw-var(--sidebar-width)-3rem))] sidebar-collapsed:lg:left-1/2",
        room && !panelBeside ? "z-[60]" : "z-40",
        covered && "invisible",
      )}
    >
      <section
        ref={panel}
        aria-label="Orbit assistant"
        onDragEnter={dragOver}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={drop}
        className="animate-in fade-in-0 slide-in-from-bottom-3 zoom-in-[0.98] ease-power3-out relative flex h-full max-h-full flex-col overflow-hidden rounded-3xl bg-[#1c1c1c]/95 shadow-[0_24px_80px_rgba(0,0,0,0.6)] backdrop-blur-xl duration-200 md:h-auto md:max-h-[min(44rem,calc(100dvh-6rem))]"
      >
        {dragging && (
          <div
            aria-hidden
            className="bg-background/80 pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-3xl border-2 border-dashed border-white/20"
          >
            <span className="text-soft flex items-center gap-2 text-[14px]">
              <PaperclipIcon aria-hidden className="size-3.5" />
              Drop files to attach
            </span>
          </div>
        )}
        <header className={cn("flex h-11 shrink-0 items-center gap-1 pt-1 pr-2", where ? "pl-4" : "pl-5")}>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {where && <WorkspaceChip id={workspaceId || where} name={where} />}
            <span className="text-subtle min-w-0 truncate text-[13px]">{conversation?.title ?? "New chat"}</span>
          </span>
          {pendingBrief && (
            <Button variant="secondary" size="sm" className="mr-1 shrink-0 gap-1.5" disabled={busy} onClick={() => void showBrief(pendingBrief)}>
              <span aria-hidden className="bg-primary size-1.5 rounded-full" />
              Brief
            </Button>
          )}
          <Popover open={historyOpen} onOpenChange={(next) => void openHistory(next)}>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Past chats" title="Past chats">
                <ClockIcon aria-hidden className="size-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className={cn(MENU_LAYER, "w-[min(22rem,calc(100vw-2rem))] p-1.5")}>
              {history === null ? (
                <p className="caption-style text-subtle px-2.5 py-3">Loading…</p>
              ) : history.length === 0 && activeChats.length === 0 ? (
                <p className="caption-style text-subtle px-2.5 py-3">No chats</p>
              ) : (
                <ul className="flex max-h-80 flex-col overflow-y-auto">
                  {activeChats.length > 0 && (
                    <li aria-hidden className="caption-style text-subtle px-2.5 pt-2 pb-1">
                      Active
                    </li>
                  )}
                  {activeChats.map((chat) => (
                    <li key={chat.id} className="group/item flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => pickActive(chat)}
                        className={cn(
                          "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-white/5 focus-visible:bg-white/5",
                          chat.id === conversation?.id && "bg-white/5",
                        )}
                      >
                        <ActiveMark state={chat.state} />
                        <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                          <span className="text-foreground w-full truncate text-[13.5px] leading-5">{chat.title}</span>
                          <span className="caption-style text-subtle flex items-center gap-1.5">
                            {chat.workspaceName && <WorkspaceTile id={chat.workspaceId} name={chat.workspaceName} className="size-4 rounded-full text-[9px]" />}
                            {chat.email && <span className={MARK_CLASS}>Email</span>}
                            {activeLine(chat)}
                          </span>
                        </span>
                      </button>
                      {!chat.workspaceName && (
                        <HoldButton
                          onConfirm={() => void remove(chat.id)}
                          className="shrink-0 px-2.5 py-1.5 focus-visible:opacity-100 pointer-coarse:h-11 pointer-fine:opacity-0 pointer-fine:group-hover/item:opacity-100"
                        >
                          Hold to delete<span className="sr-only"> {chat.title}</span>
                        </HoldButton>
                      )}
                    </li>
                  ))}
                  {activeChats.length > 0 && history.some((item) => !activeIds.has(item.id)) && <li aria-hidden className="mx-1 my-1.5 h-px bg-white/5" />}
                  {history.filter((item) => !activeIds.has(item.id)).map((item) => (
                    <li key={item.id} className="group/item flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void load(item.id)}
                        className={cn(
                          "flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-white/5 focus-visible:bg-white/5",
                          item.id === conversation?.id && "bg-white/5",
                        )}
                      >
                        <span className="text-foreground w-full truncate text-[13.5px] leading-5">{item.title}</span>
                        <span className="caption-style text-subtle flex items-center gap-1.5">
                          {item.email && (
                            <span className={MARK_CLASS}>Email</span>
                          )}
                          {relativeWhen(item.updatedAt)}
                        </span>
                      </button>
                      <HoldButton
                        onConfirm={() => void remove(item.id)}
                        className="shrink-0 px-2.5 py-1.5 focus-visible:opacity-100 pointer-coarse:h-11 pointer-fine:opacity-0 pointer-fine:group-hover/item:opacity-100"
                      >
                        Hold to delete<span className="sr-only"> {item.title}</span>
                      </HoldButton>
                    </li>
                  ))}
                </ul>
              )}
            </PopoverContent>
          </Popover>
          <Button variant="ghost" size="icon-sm" aria-label="New chat" title="New chat" onClick={newChat}>
            <PlusIcon aria-hidden className="size-3.5" />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Minimise" title="Minimise (Esc)" onClick={() => setOpen(false)}>
            <ChevronDownIcon aria-hidden className="size-3" />
          </Button>
        </header>
        <ActiveStrip chats={activeShown} current={shownId} onPick={pickActive} />

        <div
          ref={scroller}
          onScroll={(event) => {
            const node = event.currentTarget;
            pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
          }}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto overscroll-contain px-5",
            messages.length > 0 || busy ? "pt-3 md:min-h-[12rem]" : "pt-3 md:flex-none",
          )}
        >
          <div aria-hidden className="pointer-events-none sticky top-0 z-10 -mx-5 -mt-3 -mb-1 h-4 bg-gradient-to-b from-[#1c1c1c] to-transparent" />
          {messages.length > 0 || busy ? (
            <div className="flex flex-col gap-5">
              {shownItems(
                messages.filter((message) => !message.waiting),
                busy || Boolean(following && !error),
              ).map((item) =>
                "message" in item ? (
                  <Message key={item.key} message={item.message} chips={chips.get(item.message.id)} onAnswer={answerCard} />
                ) : (
                  <ToolTrail key={item.key} tools={item.tools} />
                ),
              )}
              {(offersCloseThose({ messages, busy, working: Boolean(working) }) || offersDraftThose({ messages, busy, working: Boolean(working) }) || offersCreateThose({ messages, busy, working: Boolean(working) })) && (
                <div className="flex flex-wrap gap-2">
                  {offersCloseThose({ messages, busy, working: Boolean(working) }) && (
                    <Button variant="secondary" size="sm" className="hit" onClick={() => sendPrompt(CLOSE_THOSE)}>
                      {CLOSE_THOSE}
                    </Button>
                  )}
                  {offersDraftThose({ messages, busy, working: Boolean(working) }) && (
                    <Button variant="secondary" size="sm" className="hit" onClick={() => sendPrompt(DRAFT_THOSE)}>
                      {DRAFT_THOSE}
                    </Button>
                  )}
                  {offersCreateThose({ messages, busy, working: Boolean(working) }) && (
                    <Button variant="secondary" size="sm" className="hit" onClick={() => sendPrompt(CREATE_THOSE)}>
                      {CREATE_THOSE}
                    </Button>
                  )}
                </div>
              )}
              {following && !error && <LiveSteps tools={following.recent ?? []} count={following.steps} thinking={!following.current} background={backgroundNow} replying={replyingNow} />}
              {busy && (live.length > 0 || !streamed || backgroundNow.length > 0) && (
                <LiveSteps tools={live} thinking={live.every((tool) => tool.status === "done") && !streamed} background={backgroundNow} replying={replyingNow} />
              )}
              {busy && streamed && (
                <div className="flex flex-col gap-2">
                  <div aria-busy="true">
                    <Markdown text={streamed} />
                  </div>
                  {live.every((tool) => tool.status === "done") && (
                    <p role="status" className="text-subtle flex items-center gap-2 text-[12px] leading-[18px]">
                      <span aria-hidden className="bg-soft size-1.5 shrink-0 animate-pulse rounded-full" />
                      Working…
                    </p>
                  )}
                </div>
              )}
              {messages
                .filter((message) => message.waiting)
                .map((message) => (
                  <div key={message.id} className="flex flex-col gap-1">
                    <Message message={message} chips={chips.get(message.id)} onAnswer={answerCard} />
                    <p className="caption-style text-subtle text-right">Sent while Orbit was working</p>
                  </div>
                ))}
            </div>
          ) : noAgent ? (
            <div className="flex flex-col items-start gap-2.5 pt-1 pb-2">
              <p className="text-soft text-[13.5px] leading-5">{paired === false ? PAIR_FIRST : "Sign in to Claude or ChatGPT on Orbit Agent to use the assistant."}</p>
              <Button variant="secondary" size="sm" href={SETTINGS_PATHS.connections}>
                {paired === false ? "Pair your Mac" : "Open Connections"}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-3 pt-1 pb-2">
              <ul className="flex flex-wrap gap-1.5" aria-label="Suggestions">
                {(STARTERS.find((starter) => starter.match.test(pathname))?.prompts ?? []).map((prompt) => (
                  <li key={prompt}>
                    <button
                      type="button"
                      onClick={() => send(prompt)}
                      className="text-soft hover:text-foreground focus-visible:ring-ring/60 rounded-full bg-white/[0.05] px-3 py-1.5 text-left text-[13px] leading-5 outline-none transition-colors duration-150 hover:bg-white/[0.09] focus-visible:ring-2"
                    >
                      {prompt}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {error && (
            <p role="alert" className="caption-style text-danger pt-3">
              {error}
            </p>
          )}
          {statusLine && (
            <p role="status" className="caption-style text-soft pt-3">
              {statusLine}
            </p>
          )}
          <div aria-hidden className="pointer-events-none sticky bottom-0 z-10 -mx-5 h-5 shrink-0 bg-gradient-to-t from-[#1c1c1c] to-transparent" />
        </div>

        <form onSubmit={submit} className="shrink-0 px-5 pt-1 pb-3">
          <div className="flex flex-col gap-2">
            {signedOut && (
              <p role="status" className="caption-style text-soft">
                {signedOut}
              </p>
            )}
            <AttachedChips
              items={attached}
              onLeaveOut={(part, byKeyboard) => {
                leaveOut(part);
                if (byKeyboard) input.current?.focus();
              }}
            />
            <AttachmentList items={files.items} onRemove={files.remove} chipClassName="bg-white/[0.07]" />
            <label htmlFor="assistant-input" className="sr-only">
              Message Orbit
            </label>
            <MentionInput
              id="assistant-input"
              inputRef={input}
              value={draft}
              mentions={mentions}
              onChange={(next, nextMentions) => {
                setDraft(next);
                setMentions(nextMentions);
              }}
              onSubmit={() => send(draft)}
              placeholder="Ask Orbit… @ to tag"
              docs
            />
            <div className="flex items-center gap-1.5">
              {!noAgent && groups.length > 0 && (
                <>
                  <Select
                    value={active.model}
                    onValueChange={(next) => {
                      modelChosen.current = true;
                      setModel(next);
                      setReasoning(settingsFor(next, reasoning).reasoning);
                    }}
                  >
                    <SelectTrigger aria-label="Model" className="-ml-2.5 h-7 w-auto min-w-0 gap-1.5 rounded-full border-transparent bg-transparent px-2.5 text-[12.5px] whitespace-nowrap hover:bg-white/5">
                      <SelectValue className="min-w-0 truncate">
                        {chosen.label}
                        <span className="text-subtle"> · {chosen.source === "claude" ? "Claude" : "ChatGPT"}</span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent side="top" align="start" className={MENU_LAYER}>
                      {groups.map((group) => (
                        <SelectGroup key={group.id}>
                          <SelectLabel>{group.label}</SelectLabel>
                          {group.models.map((option) => (
                            <SelectItem key={option.id} value={option.id}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    value={active.reasoning}
                    onValueChange={(next) => {
                      modelChosen.current = true;
                      setReasoning(next as ReasoningLevel);
                    }}
                  >
                    <SelectTrigger aria-label="Reasoning" className="h-7 w-auto min-w-0 gap-1.5 rounded-full border-transparent bg-transparent px-2.5 text-[12.5px] whitespace-nowrap hover:bg-white/5">
                      <SelectValue className="min-w-0 truncate">{REASONING_LABELS[active.reasoning]}</SelectValue>
                    </SelectTrigger>
                    <SelectContent side="top" align="start" className={MENU_LAYER}>
                      {chosen.reasoning.map((level) => (
                        <SelectItem key={level} value={level}>
                          {REASONING_LABELS[level]} reasoning
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </>
              )}
              <button
                type="button"
                aria-pressed={webSearch}
                onClick={() => setWebSearch((current) => !current)}
                title={webSearch ? "Web search on" : "Web search off"}
                className={cn(
                  "focus-visible:ring-ring/60 ease-power3-out flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12.5px] transition-colors duration-150 outline-none focus-visible:ring-2",
                  webSearch ? "bg-white/[0.08] text-foreground" : "text-subtle hover:text-foreground hover:bg-white/5",
                )}
              >
                <GlobeIcon aria-hidden className="size-3.5" />
                <span className="max-sm:sr-only">Web</span>
              </button>
              <AttachButton compact id="assistant-files" onFiles={(picked) => void files.add(picked)} />
              <span className="flex-1" />
              {(busy || Boolean(working)) &&
                (backgroundNow.length > 0 ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="secondary" size="icon" type="button" aria-label="Stop" className="shrink-0">
                        <StopIcon aria-hidden className="size-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent side="top" align="end" className={cn(MENU_LAYER, "w-60")}>
                      <DropdownMenuItem onSelect={() => void stopReplyOnly()} className="flex-col items-start gap-0">
                        Stop reply
                        <span className="caption-style text-subtle">Background work keeps running.</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={stopTurn}>Stop everything</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button variant="secondary" size="icon" type="button" aria-label="Stop" className="shrink-0" onClick={stopTurn}>
                    <StopIcon aria-hidden className="size-3.5" />
                  </Button>
                ))}
              <Button
                variant="primary"
                size="icon"
                type="submit"
                aria-label="Send"
                className="shrink-0"
                title={files.uploading ? "Wait for the files to upload" : busy || working ? "Send now. Orbit takes it into account as it works" : `Send (Enter). New line: ${mac ? "⇧" : "Shift"}+Enter`}
                disabled={!canSend || ((busy || Boolean(working)) && !conversation)}
              >
                <ArrowUpIcon aria-hidden className="size-3.5" />
              </Button>
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
