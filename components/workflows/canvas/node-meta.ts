import type { ComponentType, SVGProps } from "react";
import { AI_MODELS, aiModelId, CAMPAIGN_EVENT_LABELS, EMAIL_KIND_LABELS, LINKEDIN_ACTION_LABELS, loopAtOnce, PROPOSAL_EVENT_LABELS, STEP_LABELS, TRIGGER_LABELS, type StepType, type Trigger, type WorkflowNode } from "@/lib/workflows/definition";
import type { Condition } from "@/lib/workflows/variables";
import SparkleIcon from "@/public/assets/images/assistant/sparkle.svg";
import GlobeIcon from "@/public/assets/images/assistant/globe.svg";
import CheckIcon from "@/public/assets/images/booking/check.svg";
import ClockIcon from "@/public/assets/images/booking/clock.svg";
import FilterIcon from "@/public/assets/images/_common/filter.svg";
import SearchIcon from "@/public/assets/images/_common/search.svg";
import BracesIcon from "@/public/assets/images/_common/braces.svg";
import BuildingIcon from "@/public/assets/images/companies/sidebar/building.svg";
import BellIcon from "@/public/assets/images/companies/header/bell.svg";
import ColumnsIcon from "@/public/assets/images/companies/sidebar/columns.svg";
import ZapIcon from "@/public/assets/images/companies/sidebar/zap.svg";
import CheckSquareIcon from "@/public/assets/images/companies/table/check-square.svg";
import EmailIcon from "@/public/assets/images/crm/activity/email.svg";
import NoteIcon from "@/public/assets/images/crm/activity/note.svg";
import BranchIcon from "@/public/assets/images/workflows/branch.svg";
import EditIcon from "@/public/assets/images/workflows/edit.svg";
import LinearIcon from "@/public/assets/images/workflows/linear.svg";
import RepeatIcon from "@/public/assets/images/workflows/repeat.svg";
import ChatIcon from "@/public/assets/images/chat/chat.svg";
import ProposalIcon from "@/public/assets/images/companies/sidebar/file-signature.svg";
import AtSignIcon from "@/public/assets/images/workflows/at-sign.svg";
import SendIcon from "@/public/assets/images/campaigns/send.svg";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

type NodeGroup = "trigger" | "ai" | "logic" | "action";

export const GROUP_STYLE: Record<NodeGroup, string> = {
  trigger: "bg-[var(--tag-amber-bg)] text-[var(--tag-amber-text)]",
  ai: "bg-[var(--tag-purple-bg)] text-[var(--tag-purple-text)]",
  logic: "bg-[var(--tag-blue-bg)] text-[var(--tag-blue-text)]",
  action: "bg-[var(--tag-green-bg)] text-[var(--tag-green-text)]",
};

export const STEP_META: Record<StepType, { icon: Icon; group: NodeGroup }> = {
  ai: { icon: SparkleIcon, group: "ai" },
  decide: { icon: GlobeIcon, group: "ai" },
  if: { icon: BranchIcon, group: "logic" },
  filter: { icon: FilterIcon, group: "logic" },
  loop: { icon: RepeatIcon, group: "logic" },
  delay: { icon: ClockIcon, group: "logic" },
  approval: { icon: CheckIcon, group: "logic" },
  create_task: { icon: CheckSquareIcon, group: "action" },
  add_note: { icon: NoteIcon, group: "action" },
  update_record: { icon: EditIcon, group: "action" },
  board: { icon: ColumnsIcon, group: "action" },
  notify: { icon: BellIcon, group: "action" },
  post_to_chat: { icon: ChatIcon, group: "action" },
  send_email: { icon: EmailIcon, group: "action" },
  linear_issue: { icon: LinearIcon, group: "action" },
  find_records: { icon: SearchIcon, group: "logic" },
  find_campaigns: { icon: SearchIcon, group: "logic" },
  upsert_record: { icon: BuildingIcon, group: "action" },
  find_email: { icon: AtSignIcon, group: "action" },
  add_to_campaign: { icon: SendIcon, group: "action" },
  webhook: { icon: BracesIcon, group: "action" },
  create_proposal: { icon: ProposalIcon, group: "action" },
};

export const TRIGGER_ICON = ZapIcon;

export const PALETTE: { label: string; types: StepType[] }[] = [
  { label: "AI", types: ["ai", "decide"] },
  { label: "Logic", types: ["if", "filter", "loop", "delay", "approval"] },
  { label: "Records", types: ["find_records", "find_campaigns", "upsert_record", "update_record", "find_email"] },
  { label: "Actions", types: ["create_task", "add_note", "board", "notify", "post_to_chat", "send_email", "add_to_campaign", "create_proposal", "linear_issue", "webhook"] },
];

function text(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function short(value: string, max = 48) {
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

function plain(value: string) {
  return value.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, path: string) => {
    const parts = path.split(".");
    return parts[0] === "steps" || parts[0] === "loop" ? parts[parts.length - 1] : parts.join(" ");
  });
}

const OPS: Record<string, string> = {
  is: "is",
  is_not: "is not",
  contains: "contains",
  not_contains: "doesn't contain",
  is_empty: "is empty",
  is_not_empty: "isn't empty",
  greater_than: ">",
  less_than: "<",
};

export function triggerSummary(trigger: Trigger) {
  if (trigger.type === "schedule") {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    if (trigger.frequency === "monthly") return `Day ${trigger.dayOfMonth ?? 1} of each month at ${trigger.time}`;
    if (trigger.frequency === "weekdays") return `Weekdays at ${trigger.time}`;
    return trigger.frequency === "daily" ? `Every day at ${trigger.time}` : `${days[trigger.weekday ?? 1]}s at ${trigger.time}`;
  }
  if (trigger.type === "email_received") return EMAIL_KIND_LABELS[trigger.kind];
  if (trigger.type === "campaign_event") {
    const where = trigger.campaignName ? ` in ${trigger.campaignName}` : trigger.channel === "email" ? " on email" : trigger.channel === "linkedin" ? " on LinkedIn" : "";
    if (trigger.event === "step" && trigger.channel === "email") return `Step ${trigger.step ?? 1} sent${where}`;
    if (trigger.event === "step" && trigger.action) {
      const counted = (trigger.action === "message_sent" || trigger.action === "inmail_sent") && (trigger.nth ?? 1) > 1;
      return `${LINKEDIN_ACTION_LABELS[trigger.action]}${counted ? ` (${trigger.nth})` : ""}${where}`;
    }
    return `${CAMPAIGN_EVENT_LABELS[trigger.event]}${where}`;
  }
  if (trigger.type === "proposal_event") return `${trigger.kind === "nda" ? "An NDA" : trigger.kind === "proposal" ? "A proposal" : "A proposal or NDA"} ${PROPOSAL_EVENT_LABELS[trigger.event].toLowerCase()}`;
  if (trigger.type === "manual" || trigger.type === "record_created") return trigger.object === "company" ? "Companies" : "Contacts";
  return TRIGGER_LABELS[trigger.type];
}

export function nodeSummary(node: WorkflowNode) {
  const c = node.config;
  switch (node.type) {
    case "ai": {
      const model = AI_MODELS.find((item) => item.id === aiModelId(text(c.model)))?.label.split(" (")[0] ?? "AI";
      const prompt = short(plain(text(c.prompt)), 40);
      const label = c.webSearch === true ? `${model} with web` : model;
      return prompt ? `${label}: ${prompt}` : "Write a prompt";
    }
    case "decide": {
      const questions = Array.isArray(c.questions) ? (c.questions as { question?: unknown }[]) : [];
      if (questions.length > 1) return `${questions.length} questions`;
      return short(text(questions[0]?.question)) || "Write a question";
    }
    case "find_records": {
      const what = c.object === "company" ? "companies" : "contacts";
      const quiet = Number(c.quietDays) > 0 ? `, quiet ${Number(c.quietDays)}+ days` : "";
      return `Up to ${Number(c.limit) || 25} ${what}${quiet}`;
    }
    case "find_campaigns": {
      const chosen = Array.isArray(c.campaignIds) ? c.campaignIds.length : 0;
      const channel = c.channel === "email" ? "email " : c.channel === "linkedin" ? "LinkedIn " : "";
      return chosen > 0 ? `${chosen} ${channel}${chosen === 1 ? "campaign" : "campaigns"}` : `All live ${channel}campaigns`;
    }
    case "upsert_record": {
      const tags = plain(text(c.tags));
      if (tags) return short(`Tag ${tags}`);
      const target = c.object === "contact" ? plain(text(c.email)) : plain(text(c.domain) || text(c.name));
      return target ? short(`${c.create === false ? "Find" : "Find or create"} ${target}`) : "Say what to find";
    }
    case "find_email":
      return "Skip if not valid";
    case "add_to_campaign":
      return text(c.campaignName) ? short(text(c.campaignName)) : "Choose a campaign";
    case "webhook": {
      const url = text(c.url);
      try {
        return url ? `Post to ${new URL(url).hostname}` : "Add an address";
      } catch {
        return url ? short(plain(url)) : "Add an address";
      }
    }
    case "if":
    case "filter": {
      const first = (Array.isArray(c.conditions) ? (c.conditions as Condition[]) : [])[0];
      if (!first?.left) return "Set a condition";
      const value = first.op === "is_empty" || first.op === "is_not_empty" ? "" : ` ${first.right ?? ""}`;
      return short(`${plain(first.left)} ${OPS[first.op] ?? first.op}${value}`);
    }
    case "loop": {
      const each = text(c.items) ? `Each of ${plain(text(c.items))}` : "Choose a list";
      if (c.parallel !== true) return each;
      return short(text(c.items) ? `${loopAtOnce(c)} at once: ${plain(text(c.items))}` : `${loopAtOnce(c)} at once`);
    }
    case "delay":
      return `${Number(c.amount) || 1} ${text(c.unit) || "hours"}`;
    case "approval":
      return short(plain(text(c.title))) || "Ask me first";
    case "create_task":
    case "linear_issue":
      return short(plain(text(c.title))) || "Set a title";
    case "add_note":
      return short(plain(text(c.title) || text(c.body))) || "Write the note";
    case "update_record":
      if (text(c.field) === "tags") return short(`${c.tagAction === "remove" ? "Untag" : "Tag"} ${plain(text(c.value))}`.trim());
      return text(c.field) ? `Set ${text(c.field)}` : "Choose a field";
    case "board":
      return text(c.boardId) ? "Add or move the card" : "Choose a board";
    case "notify":
      return short(plain(text(c.title))) || "Write a message";
    case "send_email":
      return short(plain(text(c.subject))) || "Write the email";
    case "post_to_chat": {
      const room = text(c.roomName).replace(/^#+/, "");
      if (!room) return "Choose a room";
      const body = plain(text(c.body));
      return short(body ? `#${room}: ${body}` : `#${room}`);
    }
    case "create_proposal":
      return !text(c.templateId) ? "Choose a template" : text(c.products) === "fixed" ? "Draft with chosen products" : "Draft with products from the call";
    default:
      return STEP_LABELS[node.type];
  }
}
