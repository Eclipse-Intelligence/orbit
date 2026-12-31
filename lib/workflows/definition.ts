import { z } from "zod";

export const TRIGGER_TYPES = [
  "call_summary_ready",
  "record_created",
  "field_changed",
  "stage_changed",
  "added_to_board",
  "activity_logged",
  "task_completed",
  "manual",
  "schedule",
  "email_received",
  "proposal_event",
  "campaign_event",
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const STEP_TYPES = [
  "ai",
  "decide",
  "if",
  "filter",
  "loop",
  "delay",
  "approval",
  "create_task",
  "add_note",
  "update_record",
  "board",
  "notify",
  "post_to_chat",
  "send_email",
  "linear_issue",
  "find_records",
  "find_campaigns",
  "upsert_record",
  "find_email",
  "add_to_campaign",
  "webhook",
  "create_proposal",
] as const;
export type StepType = (typeof STEP_TYPES)[number];

const RECORD_OBJECTS = ["company", "contact"] as const;
const FIELD_OBJECTS = [...RECORD_OBJECTS, "opportunity"] as const;
export type FieldObject = (typeof FIELD_OBJECTS)[number];

export const CONDITION_OPS = [
  "is",
  "is_not",
  "contains",
  "not_contains",
  "is_empty",
  "is_not_empty",
  "greater_than",
  "less_than",
] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

export const EMAIL_KINDS = ["any", "reply", "bounce", "auto_reply"] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

export const EMAIL_KIND_LABELS: Record<EmailKind, string> = {
  any: "Any email from a contact",
  reply: "A reply to an email I sent",
  bounce: "A bounce",
  auto_reply: "An automatic reply",
};

export const PROPOSAL_EVENTS = ["sent", "viewed", "signed", "completed", "declined"] as const;
export type ProposalEvent = (typeof PROPOSAL_EVENTS)[number];

export const PROPOSAL_EVENT_LABELS: Record<ProposalEvent, string> = {
  sent: "Is sent",
  viewed: "Is opened for the first time",
  signed: "Is signed by the client",
  completed: "Is fully signed",
  declined: "Is declined",
};

export const CAMPAIGN_EVENTS = ["added", "step", "replied", "positive", "engaged", "bounced", "unsubscribed", "invite_accepted", "finished"] as const;
export type CampaignEvent = (typeof CAMPAIGN_EVENTS)[number];

export const CAMPAIGN_EVENT_LABELS: Record<CampaignEvent, string> = {
  added: "Added to a campaign",
  replied: "Replied",
  positive: "Positive reply",
  engaged: "Engaged",
  bounced: "Bounced",
  unsubscribed: "Unsubscribed",
  invite_accepted: "Invite accepted",
  step: "Reached a step",
  finished: "Finished",
};

export const LINKEDIN_ACTIONS = ["profile_viewed", "post_liked", "followed", "invite_sent", "invite_accepted", "message_sent", "inmail_sent"] as const;
export type LinkedinAction = (typeof LINKEDIN_ACTIONS)[number];

export const LINKEDIN_ACTION_LABELS: Record<LinkedinAction, string> = {
  profile_viewed: "Viewed profile",
  post_liked: "Liked post",
  followed: "Followed",
  invite_sent: "Connection request sent",
  invite_accepted: "Accepted",
  message_sent: "Message sent",
  inmail_sent: "InMail sent",
};

export const STEP_MAX = 50;

export const CAMPAIGN_EVENT_HINTS: Partial<Record<CampaignEvent, string>> = {
  engaged: "Opened twice, or clicked more than a minute after sending.",
  positive: "Interested, a meeting, or another positive category.",
  invite_accepted: "LinkedIn only.",
  finished: "Finished the sequence without replying.",
};

export const AI_OUTPUT_TYPES = ["text", "number", "boolean", "list", "choice"] as const;

export const AI_MODELS = [
  { id: "claude-haiku-5-5", label: "Haiku 5.5 (fast)" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-opus-5-6", label: "Opus 5.6 (strongest)" },
] as const;

const REPLACED_AI_MODELS: Partial<Record<string, string>> = { "claude-opus-5-5": "claude-opus-5-6" };

export function aiModelId(stored: string) {
  return REPLACED_AI_MODELS[stored] ?? stored;
}

export function pinnedModel(model: string) {
  const chosen = aiModelId(model.trim()) || AI_MODELS[0].id;
  return AI_MODELS.some((item) => item.id === chosen) ? `anthropic/${chosen}` : chosen;
}

export const FIELD_OPTIONS: Record<FieldObject, { key: string; label: string }[]> = {
  opportunity: [],
  company: [
    { key: "lifecycle", label: "Lifecycle" },
    { key: "health", label: "Health" },
    { key: "ownerId", label: "Owner" },
    { key: "industry", label: "Industry" },
    { key: "sizeCategory", label: "Size" },
    { key: "source", label: "Source" },
    { key: "description", label: "Description" },
    { key: "name", label: "Name" },
    { key: "domain", label: "Domain" },
    { key: "website", label: "Website" },
    { key: "linkedinUrl", label: "LinkedIn" },
    { key: "phone", label: "Phone" },
  ],
  contact: [
    { key: "ownerId", label: "Owner" },
    { key: "jobTitle", label: "Job title" },
    { key: "companyId", label: "Company" },
    { key: "source", label: "Source" },
    { key: "notes", label: "Notes" },
    { key: "firstName", label: "First name" },
    { key: "lastName", label: "Last name" },
    { key: "email", label: "Email" },
    { key: "phone", label: "Phone" },
    { key: "linkedinUrl", label: "LinkedIn" },
    { key: "location", label: "Location" },
    { key: "salesNavigatorUrl", label: "Sales Navigator" },
  ],
};

const triggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("call_summary_ready"), mine: z.boolean().optional() }),
  z.object({ type: z.literal("record_created"), object: z.enum(RECORD_OBJECTS), mine: z.boolean().optional() }),
  z.object({
    type: z.literal("field_changed"),
    object: z.enum(FIELD_OBJECTS),
    field: z.string().min(1).max(60),
    to: z.string().max(200).nullable().optional(),
    mine: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("stage_changed"),
    pipelineId: z.uuid().nullable().optional(),
    stageId: z.uuid().nullable().optional(),
    mine: z.boolean().optional(),
  }),
  z.object({ type: z.literal("added_to_board"), boardId: z.uuid(), mine: z.boolean().optional() }),
  z.object({
    type: z.literal("activity_logged"),
    activityType: z.enum(["call", "email", "meeting", "note"]).nullable().optional(),
    mine: z.boolean().optional(),
  }),
  z.object({ type: z.literal("task_completed"), mine: z.boolean().optional() }),
  z.object({ type: z.literal("manual"), object: z.enum(RECORD_OBJECTS) }),
  z.object({
    type: z.literal("schedule"),
    frequency: z.enum(["daily", "weekdays", "weekly", "monthly"]),
    weekday: z.number().int().min(0).max(6).nullable().optional(),
    dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
    time: z.string().regex(/^\d{2}:\d{2}$/),
  }),
  z.object({ type: z.literal("proposal_event"), event: z.enum(PROPOSAL_EVENTS), kind: z.enum(["proposal", "nda"]).nullable().optional() }),
  z.object({
    type: z.literal("email_received"),
    kind: z.enum(EMAIL_KINDS),
    fromContactsOnly: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("campaign_event"),
    event: z.enum(CAMPAIGN_EVENTS),
    channel: z.enum(["email", "linkedin"]).nullable().optional(),
    campaignId: z.uuid().nullable().optional(),
    campaignName: z.string().max(500).optional(),
    step: z.number().int().min(1).max(STEP_MAX).nullable().optional(),
    action: z.enum(LINKEDIN_ACTIONS).nullable().optional(),
    nth: z.number().int().min(1).max(STEP_MAX).nullable().optional(),
  }),
]);
export type Trigger = z.infer<typeof triggerSchema>;

type LegacyStep = {
  id: string;
  type: StepType;
  label?: string;
  config: Record<string, unknown>;
  then?: LegacyStep[];
  else?: LegacyStep[];
  body?: LegacyStep[];
};

const STEP_ID = /^[a-z][a-z0-9_]{0,39}$/;

const legacyStepSchema: z.ZodType<LegacyStep> = z.lazy(() =>
  z.object({
    id: z.string().regex(STEP_ID),
    type: z.enum(STEP_TYPES),
    label: z.string().max(120).optional(),
    config: z.record(z.string(), z.unknown()),
    then: z.array(legacyStepSchema).max(50).optional(),
    else: z.array(legacyStepSchema).max(50).optional(),
    body: z.array(legacyStepSchema).max(50).optional(),
  }),
);

const legacySchema = z.object({ trigger: triggerSchema, steps: z.array(legacyStepSchema).max(50) });

const position = z.object({ x: z.number().finite(), y: z.number().finite() });

const nodeSchema = z.object({
  id: z.string().regex(STEP_ID),
  type: z.enum(STEP_TYPES),
  label: z.string().max(120).optional(),
  config: z.record(z.string(), z.unknown()),
  position,
});

const edgeSchema = z.object({
  source: z.string().max(40),
  handle: z.string().max(10),
  target: z.string().regex(STEP_ID),
});

export const definitionSchema = z.object({
  version: z.literal(2),
  trigger: triggerSchema,
  triggerPosition: position,
  nodes: z.array(nodeSchema).max(60),
  edges: z.array(edgeSchema).max(200),
});

export type WorkflowNode = z.infer<typeof nodeSchema>;
export type WorkflowEdge = z.infer<typeof edgeSchema>;
export type WorkflowDefinition = z.infer<typeof definitionSchema>;
export type Step = WorkflowNode;

export const TRIGGER_NODE = "trigger";

export function outputHandles(type: StepType | typeof TRIGGER_NODE): string[] {
  if (type === "if") return ["true", "false"];
  if (type === "loop") return ["each", "done"];
  return ["out"];
}

export const HANDLE_LABELS: Record<string, string> = { true: "Yes", false: "No", each: "Each item", done: "Done" };

export const PARALLEL_ITEMS_MAX = 1000;
export const FIND_LIMIT = 100;
export const FIND_LIMIT_PARALLEL = 1000;
export const LOOP_ITEMS_MAX = 100;
export const AT_ONCE_DEFAULT = 50;
export const AT_ONCE_MAX = 500;

export function isParallelLoop(node: Pick<WorkflowNode, "type" | "config"> | undefined) {
  return node?.type === "loop" && node.config.parallel === true;
}

export function loopAtOnce(config: Record<string, unknown>) {
  const value = Number(config.atOnce);
  return Number.isFinite(value) && value >= 1 ? Math.min(Math.trunc(value), AT_ONCE_MAX) : AT_ONCE_DEFAULT;
}

export function loopBody(definition: WorkflowDefinition, loopId: string) {
  const found = new Set<string>();
  const start = nextNode(definition, loopId, "each");
  const queue = start ? [start] : [];
  while (queue.length) {
    const current = queue.shift()!;
    if (found.has(current)) continue;
    found.add(current);
    for (const edge of definition.edges) if (edge.source === current && !found.has(edge.target)) queue.push(edge.target);
  }
  return found;
}

export function feedsParallelLoop(definition: WorkflowDefinition, stepId: string) {
  const pattern = new RegExp(`\\{\\{\\s*steps\\.${stepId}\\.`);
  return definition.nodes.some((node) => isParallelLoop(node) && pattern.test(typeof node.config.items === "string" ? node.config.items : ""));
}

function parallelProblem(definition: WorkflowDefinition): string | null {
  const types = new Map(definition.nodes.map((node) => [node.id, node]));
  for (const node of definition.nodes) {
    if (!isParallelLoop(node)) continue;
    for (const id of loopBody(definition, node.id)) {
      const inner = types.get(id);
      if (inner?.type === "approval") return `${node.label || node.id}: items that run at the same time can't wait for approval. Move the Approval step out, or turn off Run items at the same time.`;
      if (isParallelLoop(inner)) return `${inner!.label || inner!.id}: only the outer For each item can run items at the same time. Turn it off here.`;
    }
  }
  return null;
}

export function triggerProblem(trigger: Trigger): string | null {
  if (trigger.type !== "campaign_event" || trigger.event !== "step") return null;
  if (trigger.channel === "email" && !trigger.step) return "Reached a step needs a step number.";
  if (trigger.channel === "linkedin" && !trigger.action) return "Reached a step needs a LinkedIn action.";
  if (!trigger.channel) return "Reached a step needs a channel: Email or LinkedIn.";
  return null;
}

export function graphProblem(definition: WorkflowDefinition): string | null {
  const triggerIssue = triggerProblem(definition.trigger);
  if (triggerIssue) return triggerIssue;
  const ids = new Set(definition.nodes.map((node) => node.id));
  if (ids.size !== definition.nodes.length) return "Two steps share the same id.";
  if (ids.has(TRIGGER_NODE)) return "A step can't be called trigger.";
  const types = new Map<string, StepType | typeof TRIGGER_NODE>(definition.nodes.map((node) => [node.id, node.type]));
  types.set(TRIGGER_NODE, TRIGGER_NODE);
  const used = new Set<string>();
  for (const edge of definition.edges) {
    const type = types.get(edge.source);
    if (!type) return "A connection starts from a step that doesn't exist.";
    if (!ids.has(edge.target)) return "A connection goes to a step that doesn't exist.";
    if (edge.source === edge.target) return "A step can't connect to itself.";
    if (!outputHandles(type).includes(edge.handle)) return "A connection uses an output the step doesn't have.";
    const key = `${edge.source}:${edge.handle}`;
    if (used.has(key)) return "An output can only connect to one step.";
    used.add(key);
  }
  const next = new Map<string, string[]>();
  for (const edge of definition.edges) next.set(edge.source, [...(next.get(edge.source) ?? []), edge.target]);
  const state = new Map<string, number>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 1) return true;
    if (state.get(id) === 2) return false;
    state.set(id, 1);
    for (const target of next.get(id) ?? []) if (visit(target)) return true;
    state.set(id, 2);
    return false;
  };
  for (const id of [TRIGGER_NODE, ...ids]) if (visit(id)) return "Connections can't loop back. Use For each item to repeat steps.";
  for (const node of definition.nodes) {
    const problem = node.type === "decide" ? webQuestionProblem(node.config.questions) : null;
    if (problem) return `${node.label || node.id}: ${problem}`;
  }
  return parallelProblem(definition);
}

export const WEB_QUESTION_TYPES = ["yes_no", "choice", "score"] as const;
const MAX_WEB_QUESTIONS = 20;
const WEB_QUESTION_KEY = /^[a-z][a-zA-Z0-9_]{0,39}$/;

export function webQuestionOptions(item: Record<string, unknown> | undefined) {
  return (Array.isArray(item?.options) ? item.options : []).map((option) => (typeof option === "string" ? option.trim() : "")).filter(Boolean);
}

export function webQuestionProblem(value: unknown): string | null {
  const raw = Array.isArray(value) ? (value as (Record<string, unknown> | undefined)[]) : [];
  if (raw.length === 0) return "Add a question to check.";
  if (raw.length > MAX_WEB_QUESTIONS) return `A web check can ask up to ${MAX_WEB_QUESTIONS} questions.`;
  const seen = new Set<string>(["sources"]);
  for (const [index, item] of raw.entries()) {
    const key = typeof item?.key === "string" ? item.key.trim() : "";
    const type = WEB_QUESTION_TYPES.find((entry) => entry === item?.type);
    const count = webQuestionOptions(item).length;
    if (!WEB_QUESTION_KEY.test(key)) return `${key || `Question ${index + 1}`}: use a lowercase letter first, then letters, numbers or underscores.`;
    if (seen.has(key) || seen.has(`${key}Confidence`)) return `${key}: use a different key, this one is already taken.`;
    if (!type) return `${key}: choose Yes or no, Pick one or Score.`;
    if (type === "choice" && (count < 2 || count > 50)) return `${key}: give 2 to 50 options.`;
    if (type === "score" && (count < 2 || count > 10)) return `${key}: give 2 to 10 levels.`;
    seen.add(key);
    if (type === "choice") seen.add(`${key}Confidence`);
  }
  return null;
}

export function nextNode(definition: WorkflowDefinition, source: string, handle: string) {
  return definition.edges.find((edge) => edge.source === source && edge.handle === handle)?.target ?? null;
}

export function ancestors(definition: WorkflowDefinition, nodeId: string) {
  const found = new Set<string>();
  const queue = [nodeId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const edge of definition.edges) {
      if (edge.target === current && edge.source !== TRIGGER_NODE && !found.has(edge.source)) {
        found.add(edge.source);
        queue.push(edge.source);
      }
    }
  }
  return found;
}

const COLUMN = 280;
const ROW = 140;

export function autoLayout(definition: WorkflowDefinition): WorkflowDefinition {
  const depth = new Map<string, number>([[TRIGGER_NODE, 0]]);
  const order: string[] = [];
  const walk = (id: string, level: number) => {
    if ((depth.get(id) ?? -1) >= level && id !== TRIGGER_NODE) return;
    depth.set(id, level);
    if (!order.includes(id)) order.push(id);
    const type = id === TRIGGER_NODE ? TRIGGER_NODE : definition.nodes.find((node) => node.id === id)?.type;
    if (!type) return;
    for (const handle of outputHandles(type)) {
      const target = nextNode(definition, id, handle);
      if (target) walk(target, level + 1);
    }
  };
  walk(TRIGGER_NODE, 0);
  for (const node of definition.nodes) if (!depth.has(node.id)) {
    depth.set(node.id, 1);
    order.push(node.id);
  }
  const rows = new Map<number, number>();
  const place = new Map<string, { x: number; y: number }>();
  for (const id of order) {
    const level = depth.get(id) ?? 0;
    const row = rows.get(level) ?? 0;
    rows.set(level, row + 1);
    place.set(id, { x: row * COLUMN, y: level * ROW });
  }
  return {
    ...definition,
    triggerPosition: place.get(TRIGGER_NODE) ?? { x: 0, y: 0 },
    nodes: definition.nodes.map((node) => ({ ...node, position: place.get(node.id) ?? node.position })),
  };
}

function fromLegacy(legacy: z.infer<typeof legacySchema>): WorkflowDefinition {
  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];
  type Exit = { source: string; handle: string };
  const chain = (steps: LegacyStep[], entries: Exit[]): Exit[] => {
    let open = entries;
    for (const step of steps) {
      nodes.push({ id: step.id, type: step.type, ...(step.label ? { label: step.label } : {}), config: step.config, position: { x: 0, y: 0 } });
      for (const entry of open) edges.push({ ...entry, target: step.id });
      if (step.type === "if") {
        open = [...chain(step.then ?? [], [{ source: step.id, handle: "true" }]), ...chain(step.else ?? [], [{ source: step.id, handle: "false" }])];
      } else if (step.type === "loop") {
        chain(step.body ?? [], [{ source: step.id, handle: "each" }]);
        open = [{ source: step.id, handle: "done" }];
      } else {
        open = [{ source: step.id, handle: "out" }];
      }
    }
    return open;
  };
  chain(legacy.steps, [{ source: TRIGGER_NODE, handle: "out" }]);
  return autoLayout({ version: 2, trigger: legacy.trigger, triggerPosition: { x: 0, y: 0 }, nodes, edges });
}

export const TRIGGER_LABELS: Record<TriggerType, string> = {
  call_summary_ready: "A call summary is ready",
  record_created: "A record is created",
  field_changed: "A field changes",
  stage_changed: "An opportunity or card changes stage",
  added_to_board: "A company is added to a board",
  activity_logged: "An activity is logged",
  task_completed: "A task is completed",
  manual: "Run from a record",
  schedule: "On a schedule",
  email_received: "An email arrives",
  proposal_event: "A proposal or NDA changes",
  campaign_event: "Campaign event",
};

export const STEP_LABELS: Record<StepType, string> = {
  ai: "Ask AI",
  decide: "Check the web",
  if: "If",
  filter: "Continue only if",
  loop: "For each item",
  delay: "Wait",
  approval: "Wait for approval",
  create_task: "Create task",
  add_note: "Add note",
  update_record: "Update record",
  board: "Add to or move on a board",
  notify: "Notify someone",
  post_to_chat: "Post to Chat",
  send_email: "Send email",
  linear_issue: "Create Linear issue",
  find_records: "Find records",
  find_campaigns: "Find campaigns",
  upsert_record: "Find or create record",
  find_email: "Find and check email",
  add_to_campaign: "Add to campaign",
  webhook: "Send to a webhook",
  create_proposal: "New proposal",
};

export const STEP_HINTS: Partial<Record<StepType, string>> = {
  ai: "Returns named answers for later steps.",
  decide: "Answers questions from the live web.",
  filter: "Stops here unless a condition is true.",
  loop: "Repeats steps for each item in a list.",
  notify: "Sends an in-app notification.",
  post_to_chat: "Posts in a Chat room as you.",
  find_records: "Lists matching records for For each item.",
  find_campaigns: "Lists live campaigns for For each item.",
  find_email: "Ends the item when no valid email is found.",
  add_to_campaign: "Skips customers, open opportunities, people you've written to or met, and Do not contact.",
  webhook: "Posts the run's data to another app.",
  create_proposal: "Drafts a proposal. Nothing is sent.",
};

export function safeDefinition(value: unknown): WorkflowDefinition | null {
  const parsed = definitionSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const legacy = legacySchema.safeParse(value);
  return legacy.success ? fromLegacy(legacy.data) : null;
}

export function eventTriggerTypes(eventType: string, entityType: string, changes: Record<string, unknown>): TriggerType[] {
  if (eventType === "call_summary.ready") return ["call_summary_ready"];
  if (eventType === "company.created" || eventType === "contact.created") return ["record_created"];
  if (eventType === "company.updated" || eventType === "contact.updated" || eventType === "company.ai_field_changed" || eventType === "opportunity.ai_field_changed") return ["field_changed"];
  if (eventType === "opportunity.stage_changed") return ["stage_changed"];
  if (eventType === "opportunity.created") {
    const after = (changes.after ?? {}) as { pipelineKind?: string };
    return after.pipelineKind === "board" ? ["added_to_board"] : [];
  }
  if (eventType === "activity.created" && entityType === "activity") return ["activity_logged"];
  if (eventType === "task.completed") return ["task_completed"];
  if (eventType === "email.received") return ["email_received"];
  if (["document.sent", "document.viewed", "document.signed", "document.completed", "document.declined"].includes(eventType)) return ["proposal_event"];
  return [];
}

export function nextScheduleRun(trigger: Extract<Trigger, { type: "schedule" }>, after: Date, timeZone: string) {
  const [hour, minute] = trigger.time.split(":").map(Number);
  for (let offset = 0; offset < 64; offset += 1) {
    const day = new Date(after.getTime() + offset * 86_400_000);
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "short",
      })
        .formatToParts(day)
        .map((part) => [part.type, part.value]),
    );
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
    if (trigger.frequency === "weekly" && weekday !== (trigger.weekday ?? 1)) continue;
    if (trigger.frequency === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    if (trigger.frequency === "monthly" && Number(parts.day) !== (trigger.dayOfMonth ?? 1)) continue;
    const candidate = zonedTime(Number(parts.year), Number(parts.month), Number(parts.day), hour, minute, timeZone);
    if (candidate > after) return candidate;
  }
  return new Date(after.getTime() + 86_400_000);
}

function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const guess = new Date(Date.UTC(year, month - 1, day, hour, minute));
  const shown = new Date(guess.toLocaleString("en-US", { timeZone }));
  const utc = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() - (shown.getTime() - utc.getTime()));
}

export function newStepId(type: StepType, existing: string[]) {
  const base = type;
  for (let index = 1; index < 500; index += 1) {
    const id = `${base}_${index}`;
    if (!existing.includes(id)) return id;
  }
  return `${base}_${Date.now()}`;
}

export function definitionFromInput(value: unknown): { definition: WorkflowDefinition } | { error: string } {
  if (!value || typeof value !== "object") return { error: "Send a definition with a trigger and steps." };
  const input = value as { nodes?: unknown; steps?: unknown; triggerPosition?: unknown; edges?: unknown };
  if (Array.isArray(input.nodes)) {
    const nodes = input.nodes as Record<string, unknown>[];
    const placed = {
      ...input,
      version: 2,
      triggerPosition: input.triggerPosition ?? { x: 0, y: 0 },
      edges: Array.isArray(input.edges) ? input.edges : [],
      nodes: nodes.map((node) => ({ config: {}, ...node, position: node.position ?? { x: 0, y: 0 } })),
    };
    const parsed = definitionSchema.safeParse(placed);
    if (!parsed.success) return { error: describeIssue(parsed.error) };
    const laidOut = nodes.some((node) => !node.position) ? autoLayout(parsed.data) : parsed.data;
    const problem = graphProblem(laidOut);
    return problem ? { error: problem } : { definition: laidOut };
  }
  if (Array.isArray(input.steps)) {
    const parsed = legacySchema.safeParse(value);
    if (!parsed.success) return { error: describeIssue(parsed.error) };
    const converted = fromLegacy(parsed.data);
    const problem = graphProblem(converted);
    return problem ? { error: problem } : { definition: converted };
  }
  return { error: "Send either steps (a list, with then and else on If and body on For each item) or nodes and edges." };
}

function describeIssue(error: z.ZodError) {
  const issue = error.issues[0];
  return issue ? `The definition isn't valid at ${issue.path.join(".") || "the top"}: ${issue.message}` : "The definition isn't valid.";
}
