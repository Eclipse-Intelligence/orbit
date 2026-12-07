import type { ConditionOp, WorkflowDefinition } from "@/lib/workflows/definition";
import { ancestors } from "@/lib/workflows/definition";

export type Vars = Record<string, unknown>;

export type Condition = { left: string; op: ConditionOp; right?: string };

const TOKEN = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;
const SINGLE = /^\s*\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}\s*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function lookup(vars: Vars, path: string): unknown {
  let current: unknown = vars;
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      current = current[Number(part)];
      continue;
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

export function display(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => `- ${typeof item === "object" && item !== null ? JSON.stringify(item) : display(item)}`).join("\n");
  }
  return JSON.stringify(value);
}

export function render(template: unknown, vars: Vars): string {
  if (typeof template !== "string") return "";
  return template.replace(TOKEN, (_, path: string) => display(lookup(vars, path)));
}

export function resolve(template: unknown, vars: Vars): unknown {
  if (typeof template !== "string") return template;
  const single = SINGLE.exec(template);
  return single ? lookup(vars, single[1]) : render(template, vars);
}

function empty(value: unknown) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function blank(value: unknown) {
  return value === null || value === undefined || value === "";
}

function text(value: unknown) {
  return display(value).trim().toLowerCase();
}

export function check(condition: Condition, vars: Vars) {
  const left = resolve(condition.left, vars);
  const right = render(condition.right ?? "", vars).trim();
  switch (condition.op) {
    case "is_empty":
      return empty(left);
    case "is_not_empty":
      return !empty(left);
    case "is":
      return typeof left === "boolean" ? String(left) === right.toLowerCase() : text(left) === right.toLowerCase();
    case "is_not":
      return typeof left === "boolean" ? String(left) !== right.toLowerCase() : text(left) !== right.toLowerCase();
    case "contains":
      return Array.isArray(left) ? left.some((item) => text(item) === right.toLowerCase()) : text(left).includes(right.toLowerCase());
    case "not_contains":
      return Array.isArray(left) ? !left.some((item) => text(item) === right.toLowerCase()) : !text(left).includes(right.toLowerCase());
    case "greater_than":
      return !blank(left) && Number(display(left)) > Number(right);
    case "less_than":
      return !blank(left) && Number(display(left)) < Number(right);
    default:
      return false;
  }
}

export function conditionsPass(config: Record<string, unknown>, vars: Vars) {
  const conditions = Array.isArray(config.conditions) ? (config.conditions as Condition[]) : [];
  if (conditions.length === 0) return true;
  const results = conditions.map((condition) => check(condition, vars));
  return config.match === "any" ? results.some(Boolean) : results.every(Boolean);
}

export type VariableOption = { path: string; label: string; group: string };

export function mentionsOutreach(config: Record<string, unknown>) {
  return /contact\.outreach/.test(JSON.stringify(config));
}

const WEB_CHECK_FIELDS: Record<string, string[]> = {
  company: ["name", "domain", "website", "industry", "sizeCategory", "lifecycle"],
  contact: ["name", "firstName", "lastName", "jobTitle", "linkedinUrl"],
  loop: ["item", "index"],
  trigger: ["at"],
};

export function webCheckVars(vars: Vars): Vars {
  const allowed: Vars = { today: vars.today, steps: vars.steps };
  for (const [root, fields] of Object.entries(WEB_CHECK_FIELDS)) {
    const source = vars[root];
    if (!source || typeof source !== "object") continue;
    allowed[root] = Object.fromEntries(fields.map((field) => [field, (source as Record<string, unknown>)[field]]));
  }
  return allowed;
}

export function webCheckAllows(path: string) {
  const [root, field] = path.split(".");
  if (root === "today") return path === "today";
  if (root === "steps") return Boolean(field);
  return Boolean(field && WEB_CHECK_FIELDS[root]?.includes(field));
}

const COMPANY: VariableOption[] = [
  { path: "company.name", label: "Name", group: "Company" },
  { path: "company.domain", label: "Domain", group: "Company" },
  { path: "company.lifecycle", label: "Lifecycle", group: "Company" },
  { path: "company.health", label: "Health", group: "Company" },
  { path: "company.healthReason", label: "Health reason", group: "Company" },
  { path: "company.industry", label: "Industry", group: "Company" },
  { path: "company.ownerName", label: "Owner", group: "Company" },
  { path: "company.website", label: "Website", group: "Company" },
  { path: "company.id", label: "Id", group: "Company" },
  { path: "company.url", label: "Link in Orbit", group: "Company" },
];

const CONTACT: VariableOption[] = [
  { path: "contact.name", label: "Name", group: "Contact" },
  { path: "contact.firstName", label: "First name", group: "Contact" },
  { path: "contact.email", label: "Email", group: "Contact" },
  { path: "contact.jobTitle", label: "Job title", group: "Contact" },
  { path: "contact.companyName", label: "Company name", group: "Contact" },
  { path: "contact.linkedinUrl", label: "LinkedIn", group: "Contact" },
  { path: "contact.id", label: "Id", group: "Contact" },
  { path: "contact.url", label: "Link in Orbit", group: "Contact" },
  { path: "contact.outreach.email", label: "Email outreach", group: "Contact" },
  { path: "contact.outreach.linkedin", label: "LinkedIn outreach", group: "Contact" },
  { path: "contact.outreach.replied", label: "Replied to a campaign", group: "Contact" },
];

const BASE: VariableOption[] = [
  { path: "trigger.at", label: "When it ran", group: "Run" },
  { path: "owner.name", label: "Your name", group: "Run" },
  { path: "owner.bookingUrl", label: "Your booking page link", group: "Run" },
  { path: "owner.meetingLink", label: "Your meeting link", group: "Run" },
  { path: "today", label: "Today's date", group: "Run" },
];

export type AiFieldOption = { id: string; label: string; object: "company" | "opportunity"; kind: string; options: string[]; multiple: boolean };

export function variableOptions(definition: WorkflowDefinition | null, nodeId?: string, aiFields: AiFieldOption[] = []): VariableOption[] {
  const options = [...BASE];
  const type = definition?.trigger.type;
  const findsRecords = Boolean(definition?.nodes.some((node) => node.type === "find_records" || node.type === "upsert_record"));
  if (type && (type !== "schedule" || findsRecords)) options.push(...COMPANY, ...CONTACT);
  if (type === "proposal_event") {
    options.push(
      { path: "proposal.title", label: "Title", group: "Proposal" },
      { path: "proposal.status", label: "Status", group: "Proposal" },
      { path: "proposal.total", label: "Value", group: "Proposal" },
      { path: "proposal.signedBy", label: "Signed by", group: "Proposal" },
      { path: "proposal.declineReason", label: "Decline reason", group: "Proposal" },
      { path: "proposal.url", label: "Link in Orbit", group: "Proposal" },
      { path: "proposal.clientUrl", label: "Client's link", group: "Proposal" },
    );
  }
  if (type !== "campaign_event" && definition?.nodes.some((node) => node.type === "find_campaigns")) {
    options.push(
      { path: "campaign.name", label: "Campaign", group: "Campaign" },
      { path: "campaign.channel", label: "Channel", group: "Campaign" },
      { path: "campaign.url", label: "Link to the campaign", group: "Campaign" },
    );
  }
  if (definition?.nodes.some((node) => node.type === "find_campaigns")) {
    options.push(
      { path: "campaign.goal", label: "Goal", group: "Campaign" },
      { path: "campaign.details", label: "Goal, steps, results, replies, settings and notes", group: "Campaign" },
    );
  }
  if (type === "campaign_event") {
    options.push(
      { path: "campaign.name", label: "Campaign", group: "Campaign" },
      { path: "campaign.channel", label: "Channel", group: "Campaign" },
      { path: "campaign.category", label: "Category", group: "Campaign" },
      { path: "campaign.step", label: "Step", group: "Campaign" },
      { path: "campaign.action", label: "Event", group: "Campaign" },
      { path: "campaign.replied", label: "Replied to a campaign", group: "Campaign" },
      { path: "campaign.prospect.name", label: "Prospect name", group: "Campaign" },
      { path: "campaign.prospect.firstName", label: "Prospect first name", group: "Campaign" },
      { path: "campaign.prospect.lastName", label: "Prospect last name", group: "Campaign" },
      { path: "campaign.prospect.email", label: "Prospect email", group: "Campaign" },
      { path: "campaign.prospect.linkedinUrl", label: "Prospect LinkedIn", group: "Campaign" },
      { path: "campaign.prospect.companyName", label: "Prospect company", group: "Campaign" },
      { path: "campaign.prospect.jobTitle", label: "Prospect job title", group: "Campaign" },
      { path: "campaign.prospect.website", label: "Prospect website", group: "Campaign" },
      { path: "campaign.url", label: "Link to the campaign", group: "Campaign" },
      { path: "campaign.threadUrl", label: "Link to the conversation", group: "Campaign" },
    );
  }
  if (type === "email_received") {
    options.push(
      { path: "email.subject", label: "Subject", group: "Email" },
      { path: "email.fromName", label: "From", group: "Email" },
      { path: "email.from", label: "From address", group: "Email" },
      { path: "email.text", label: "Text", group: "Email" },
      { path: "email.kind", label: "Kind", group: "Email" },
      { path: "email.failedRecipient", label: "Address that bounced", group: "Email" },
      { path: "email.receivedAt", label: "Received", group: "Email" },
      { path: "email.url", label: "Link in Mail", group: "Email" },
    );
  }
  if (type === "call_summary_ready" || type === "activity_logged") {
    options.push(
      { path: "activity.type", label: "Type", group: "Activity" },
      { path: "activity.title", label: "Title", group: "Activity" },
      { path: "activity.body", label: "Notes", group: "Activity" },
    );
  }
  if (type === "call_summary_ready") {
    options.push(
      { path: "call.summary", label: "Summary", group: "Call" },
      { path: "call.sentiment", label: "Sentiment", group: "Call" },
      { path: "call.sentimentReason", label: "Sentiment reason", group: "Call" },
      { path: "call.keyPoints", label: "Key points", group: "Call" },
      { path: "call.actionItems", label: "Action items", group: "Call" },
      { path: "call.transcript", label: "Transcript", group: "Call" },
    );
  }
  const trigger = definition?.trigger;
  const answered = trigger?.type === "field_changed" && trigger.object === "opportunity";
  if (type === "stage_changed" || type === "added_to_board" || answered) {
    const group = answered ? "Opportunity" : "Opportunity or card";
    options.push(
      { path: "deal.name", label: "Name", group },
      { path: "deal.stage", label: "Stage", group },
      ...(answered ? [] : [{ path: "deal.previousStage", label: "Previous stage", group }, { path: "deal.board", label: "Board", group }]),
      { path: "deal.value", label: "Value", group },
      { path: "deal.url", label: "Link in Orbit", group },
    );
  }
  if (answered || (trigger?.type === "stage_changed" && !trigger.pipelineId)) {
    for (const field of aiFields) {
      if (field.object === "opportunity") options.push({ path: `deal.ai.${field.id.replaceAll("-", "")}`, label: field.label, group: "Opportunity AI fields" });
    }
  }
  if (type === "field_changed") {
    options.push(
      { path: "change.field", label: "Field", group: "Change" },
      { path: "change.from", label: "Old value", group: "Change" },
      { path: "change.to", label: "New value", group: "Change" },
    );
  }
  if (type === "task_completed") {
    options.push(
      { path: "task.title", label: "Title", group: "Task" },
      { path: "task.notes", label: "Notes", group: "Task" },
      { path: "task.opportunityName", label: "Opportunity", group: "Task" },
      { path: "task.openTasks", label: "Open tasks on the same records", group: "Task" },
      { path: "task.completedAt", label: "Completed", group: "Task" },
      { path: "task.dueDate", label: "Due day", group: "Task" },
      { path: "task.dueHasTime", label: "Has a due time", group: "Task" },
      { path: "task.durationMinutes", label: "Duration", group: "Task" },
      { path: "task.repeats", label: "Repeats", group: "Task" },
      { path: "task.repeat", label: "How it repeats", group: "Task" },
      { path: "task.seriesId", label: "Repeating task", group: "Task" },
    );
  }
  const upstream = definition && nodeId ? ancestors(definition, nodeId) : null;
  for (const step of (definition?.nodes ?? []).filter((node) => !upstream || upstream.has(node.id))) {
    const group = step.label || step.id;
    if (step.type === "ai") {
      const outputs = Array.isArray(step.config.outputs) ? (step.config.outputs as { key?: string }[]) : [];
      for (const output of outputs) {
        if (output.key) options.push({ path: `steps.${step.id}.${output.key}`, label: output.key, group });
      }
      if (step.config.webSearch === true && !outputs.some((output) => output.key === "sources")) {
        options.push({ path: `steps.${step.id}.sources`, label: "sources", group });
      }
    }
    if (step.type === "decide") {
      const questions = Array.isArray(step.config.questions) ? (step.config.questions as { key?: string; type?: string }[]) : [];
      for (const question of questions) {
        if (!question.key) continue;
        options.push({ path: `steps.${step.id}.${question.key}`, label: question.key, group });
        if (question.type === "choice") options.push({ path: `steps.${step.id}.${question.key}Confidence`, label: `${question.key}Confidence`, group });
      }
      options.push({ path: `steps.${step.id}.sources`, label: "sources", group });
    }
    if (step.type === "find_records") {
      options.push({ path: `steps.${step.id}.records`, label: "Records found", group }, { path: `steps.${step.id}.count`, label: "How many", group });
    }
    if (step.type === "find_campaigns") {
      options.push({ path: `steps.${step.id}.campaigns`, label: "Campaigns found", group }, { path: `steps.${step.id}.count`, label: "How many", group });
    }
    if (step.type === "upsert_record") {
      options.push(
        { path: `steps.${step.id}.id`, label: "Id", group },
        { path: `steps.${step.id}.name`, label: "Name", group },
        { path: `steps.${step.id}.created`, label: "Was created", group },
        { path: `steps.${step.id}.found`, label: "Was found", group },
        { path: `steps.${step.id}.url`, label: "Link in Orbit", group },
      );
    }
    if (step.type === "find_email") {
      options.push({ path: `steps.${step.id}.status`, label: "Check result", group }, { path: `steps.${step.id}.address`, label: "Email address", group });
    }
    if (step.type === "add_to_campaign") {
      options.push(
        { path: `steps.${step.id}.state`, label: "Result", group },
        { path: `steps.${step.id}.campaign`, label: "Campaign", group },
        { path: `steps.${step.id}.threadUrl`, label: "Link to the conversation", group },
      );
    }
    if (step.type === "webhook") {
      options.push({ path: `steps.${step.id}.status`, label: "Status", group }, { path: `steps.${step.id}.response`, label: "Response", group });
    }
    if (step.type === "loop") {
      options.push({ path: "loop.item", label: "Current item", group }, { path: "loop.index", label: "Item number", group });
      if (step.config.parallel === true) {
        options.push(
          { path: `steps.${step.id}.succeeded`, label: "Items succeeded", group },
          { path: `steps.${step.id}.skipped`, label: "Items skipped", group },
          { path: `steps.${step.id}.failed`, label: "Items failed", group },
          { path: `steps.${step.id}.skipReasons`, label: "Why items were skipped", group },
        );
      }
    }
    if (step.type === "create_task") options.push({ path: `steps.${step.id}.title`, label: "Task title", group });
    if (step.type === "linear_issue") {
      options.push({ path: `steps.${step.id}.identifier`, label: "Issue", group }, { path: `steps.${step.id}.url`, label: "Issue link", group });
    }
    if (step.type === "post_to_chat") options.push({ path: `steps.${step.id}.url`, label: "Message link", group });
    if (step.type === "approval") options.push({ path: `steps.${step.id}.note`, label: "Approval note", group });
    if (step.type === "create_proposal") {
      options.push(
        { path: `steps.${step.id}.url`, label: "Proposal link", group },
        { path: `steps.${step.id}.title`, label: "Proposal title", group },
        { path: `steps.${step.id}.total`, label: "Total", group },
        { path: `steps.${step.id}.products`, label: "Products", group },
        { path: `steps.${step.id}.reason`, label: "Why these products", group },
      );
    }
  }
  return definition?.nodes.find((node) => node.id === nodeId)?.type === "decide" ? options.filter((option) => webCheckAllows(option.path)) : options;
}
