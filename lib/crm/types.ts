import type { Relationship } from "@/lib/crm/relationship-score";
import type { Scope } from "@/lib/crm/scopes";
import type { AiFilter } from "@/lib/ai-fields/params";
import type { AiCell } from "@/lib/ai-fields/types";
import type { RepeatEnds, RepeatRule } from "@/lib/task-repeat";

export const LIFECYCLES = ["lead", "prospect", "customer", "churned"] as const;
export type BuiltInLifecycle = (typeof LIFECYCLES)[number];
export type Lifecycle = string;
export type LifecycleCount = { value: string; label: string; companies: number; builtIn: boolean };
export const ACCOUNT_HEALTH = ["healthy", "watch", "at_risk"] as const;
export type AccountHealth = (typeof ACCOUNT_HEALTH)[number];

export const COMPANY_SORTS = ["name", "domain", "updated", "created", "interaction", "strength", "owner", "fit"] as const;
export type CompanySort = (typeof COMPANY_SORTS)[number];

export const COMPANY_PRESENCE = ["domain", "contacts", "interactions"] as const;
export type CompanyPresence = (typeof COMPANY_PRESENCE)[number];

export const CONTACT_SORTS = ["name", "company", "updated", "created"] as const;
export type ContactSort = (typeof CONTACT_SORTS)[number];

export const CONTACT_PRESENCE = ["email", "phone", "linkedin", "company"] as const;
export type ContactPresence = (typeof CONTACT_PRESENCE)[number];

export type WorkspaceRole = "owner" | "admin" | "member";

export type UserActor = {
  type: "user";
  userId: string;
  email: string;
  fullName: string | null;
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
  scopes: Scope[];
  token?: { id: string; name: string };
};

export type AgentActor = {
  type: "agent";
  agentId: string;
  agentName: string;
  credentialId: string;
  workspaceId: string;
  scopes: Scope[];
};

export type Actor = UserActor | AgentActor;

export type BrandLink = "careers" | "pricing" | "blog" | "contact" | "terms" | "privacy";

export type CompanyBrand = {
  slogan: string | null;
  socials: { type: string; url: string }[];
  links: Partial<Record<BrandLink, string>>;
  industries: { industry: string; subindustry: string | null }[];
  employees: { range: string | null; exact: number | null } | null;
  email: string | null;
  stock: { ticker: string; exchange: string | null } | null;
  colors: string[];
  backdropUrl: string | null;
  checkedAt: string;
};

export type Company = {
  id: string;
  workspaceId: string;
  name: string;
  normalizedName: string;
  domain: string | null;
  website: string | null;
  description: string | null;
  industry: string | null;
  sizeCategory: string | null;
  linkedinUrl: string | null;
  phone: string | null;
  address: string | null;
  logoUrl: string | null;
  enrichedAt: string | null;
  brand: CompanyBrand | null;
  lifecycle: Lifecycle;
  ownerId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  source: string | null;
  sourceReference: string | null;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastInteractionAt: string | null;
  relationship?: Relationship;
  openTaskCount: number;
  icpFit: number | null;
  aiFields?: Record<string, AiCell>;
  tags: string[];
  health: AccountHealth | null;
  healthReason: string | null;
  healthAt: string | null;
  healthActivityId: string | null;
  clickupFolderId: string | null;
  clickupFolderName: string | null;
};

export type CompanyWrite = {
  name?: string;
  domain?: string | null;
  website?: string | null;
  description?: string | null;
  industry?: string | null;
  sizeCategory?: string | null;
  linkedinUrl?: string | null;
  phone?: string | null;
  address?: string | null;
  logoUrl?: string | null;
  lifecycle?: Lifecycle;
  ownerId?: string | null;
  source?: string | null;
  sourceReference?: string | null;
  tags?: string[] | null;
  health?: AccountHealth | null;
  healthReason?: string | null;
};

export const NAMED_PROVENANCE_SOURCES = ["web", "mcp", "csv", "assistant", "email", "microsoft", "parallel", "linkedin_extension"] as const;

export type ProvenanceSource = (typeof NAMED_PROVENANCE_SOURCES)[number] | (string & {});

export type Provenance = {
  operation: string;
  source?: ProvenanceSource | null;
  sourceUrl?: string | null;
  workflowId?: string;
  depth?: number;
  catchUp?: boolean;
  automatic?: boolean;
  synced?: boolean;
  workflowStep?: string;
};

export type CompanyListQuery = {
  query?: string;
  lifecycle?: Lifecycle;
  health?: AccountHealth | "none";
  ownerId?: string | "unassigned";
  tag?: string;
  includeArchived?: boolean;
  sort?: CompanySort;
  order?: "asc" | "desc";
  has?: CompanyPresence[];
  missing?: CompanyPresence[];
  quiet?: boolean;
  ai?: AiFilter[];
  aiSort?: string;
  aiFields?: boolean;
  limit?: number;
  offset?: number;
  relationships?: boolean;
};

export type Member = {
  id: string;
  name: string;
  email: string | null;
  role: WorkspaceRole;
};

export type UpsertResult = {
  company: Company;
  created: boolean;
  matchedOn: CompanyMatchedOn | null;
};

export type CompanyMatchedOn = "domain" | "linkedin" | "name";

export type BulkItemResult = {
  index: number;
  status: "created" | "updated" | "matched" | "error";
  company?: Company;
  matchedOn?: CompanyMatchedOn | null;
  error?: { code: string; message: string };
};

export const ACTIVITY_TYPES = [
  "email",
  "meeting",
  "call",
  "note",
  "research",
  "linkedin",
  "agent_update",
  "other",
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export const OPPORTUNITY_STATUSES = ["open", "won", "lost"] as const;
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];

export const TASK_PRIORITIES = ["low", "normal", "high"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_STATUSES = ["todo", "doing", "waiting"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_COLUMN_KINDS = ["todo", "doing", "waiting", "custom"] as const;
export type TaskColumnKind = (typeof TASK_COLUMN_KINDS)[number];

export type TaskBoardColumn = {
  id: string;
  name: string;
  kind: TaskColumnKind;
  position: number;
};

export const TASK_LAYOUTS = ["list", "board"] as const;
export type TaskLayout = (typeof TASK_LAYOUTS)[number];

export const TASK_VIEWS = ["all", "overdue", "today", "upcoming", "waiting", "completed", "none", "agent"] as const;
export type TaskView = (typeof TASK_VIEWS)[number];

export type Contact = {
  id: string;
  workspaceId: string;
  companyId: string | null;
  companyName: string | null;
  firstName: string | null;
  lastName: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  jobTitle: string | null;
  linkedinUrl: string | null;
  location: string | null;
  salesNavigatorUrl: string | null;
  ownerId: string | null;
  ownerName: string | null;
  source: string | null;
  sourceReference: string | null;
  notes: string | null;
  tags: string[];
  createdByUserId: string | null;
  createdByAgentId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ContactWrite = {
  companyId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  jobTitle?: string | null;
  linkedinUrl?: string | null;
  location?: string | null;
  salesNavigatorUrl?: string | null;
  ownerId?: string | null;
  source?: string | null;
  sourceReference?: string | null;
  notes?: string | null;
  tags?: string[] | null;
};

export type ContactMatch = "email" | "linkedin" | "sales_navigator" | "name";

export type ContactListQuery = {
  query?: string;
  companyId?: string;
  ownerId?: string | "unassigned";
  tag?: string;
  includeArchived?: boolean;
  sort?: ContactSort;
  order?: "asc" | "desc";
  has?: ContactPresence[];
  missing?: ContactPresence[];
  limit?: number;
  offset?: number;
};

export type PipelineStage = {
  id: string;
  pipelineId: string;
  name: string;
  position: number;
  probability: number;
  isWon: boolean;
  isLost: boolean;
};

export type BoardKind = "sales" | "board";

export type Board = {
  id: string;
  name: string;
  kind: BoardKind;
  addOnWon: boolean;
  position: number;
  stages: PipelineStage[];
};

export type BoardSummary = Omit<Board, "stages"> & { count: number };

export type Opportunity = {
  id: string;
  workspaceId: string;
  companyId: string;
  companyName: string | null;
  companyHealth: AccountHealth | null;
  companyTags: string[];
  primaryContactId: string | null;
  primaryContactName: string | null;
  pipelineId: string | null;
  pipelineName: string | null;
  pipelineKind: BoardKind | null;
  stageId: string | null;
  stageName: string | null;
  name: string;
  description: string | null;
  value: string | null;
  currency: string;
  probability: number | null;
  expectedCloseDate: string | null;
  ownerId: string | null;
  ownerName: string | null;
  status: OpportunityStatus;
  source: string | null;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OpportunityWrite = {
  companyId?: string;
  pipelineId?: string | null;
  primaryContactId?: string | null;
  stageId?: string | null;
  name?: string;
  value?: string | number | null;
  currency?: string | null;
  probability?: number | null;
  expectedCloseDate?: string | null;
  ownerId?: string | null;
  status?: OpportunityStatus;
  source?: string | null;
  description?: string | null;
};

export const OPPORTUNITY_SORTS = ["name", "stage", "company", "value", "close", "owner"] as const;
export type OpportunitySort = (typeof OPPORTUNITY_SORTS)[number];

export type OpportunityListQuery = {
  query?: string;
  companyId?: string;
  pipelineId?: string;
  status?: OpportunityStatus;
  ownerId?: string;
  mine?: boolean;
  tag?: string;
  closing?: boolean;
  needsDetails?: boolean;
  includeArchived?: boolean;
  order?: "recent" | "board";
  sort?: OpportunitySort;
  aiSort?: string;
  direction?: "asc" | "desc";
  ai?: AiFilter[];
  limit?: number;
  offset?: number;
};

export type Activity = {
  id: string;
  workspaceId: string;
  type: ActivityType;
  title: string | null;
  body: string | null;
  occurredAt: string;
  companyId: string | null;
  companyName: string | null;
  contactId: string | null;
  contactName: string | null;
  contactIds: string[];
  contacts: ActivityPerson[];
  opportunityId: string | null;
  opportunityName: string | null;
  actorUserId: string | null;
  actorAgentId: string | null;
  actorName: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type ActivityPerson = { id: string; name: string };

export type ActivityWrite = {
  type?: ActivityType;
  title?: string | null;
  body?: string | null;
  occurredAt?: string | null;
  companyId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type ActivityListQuery = {
  query?: string;
  companyId?: string;
  contactId?: string;
  opportunityId?: string;
  type?: ActivityType;
  actorUserId?: string;
  actorAgentId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
};

export type Task = {
  id: string;
  workspaceId: string;
  title: string;
  description: string | null;
  dueAt: string | null;
  dueDate: string | null;
  dueHasTime: boolean;
  deadline: string | null;
  durationMinutes: number;
  scheduledBy: TaskScheduledBy | null;
  remindMinutes: number | null;
  completedAt: string | null;
  parkedAt: string | null;
  backOnReply: boolean;
  followUps: number;
  returnedAt: string | null;
  returnedOnReply: boolean;
  status: TaskColumnKind;
  columnId: string;
  columnName: string;
  checklist: TaskChecklistCount;
  withAgent?: TaskWithAgent | null;
  priority: TaskPriority;
  ownerId: string | null;
  ownerName: string | null;
  companyId: string | null;
  companyName: string | null;
  companyPhone: string | null;
  contactId: string | null;
  contactCompanyId: string | null;
  contactName: string | null;
  contactFirstName: string | null;
  contactLastName: string | null;
  contactJobTitle: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  opportunityId: string | null;
  opportunityName: string | null;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  archivedAt: string | null;
  clickupTaskId: string | null;
  clickupListId: string | null;
  clickupUrl: string | null;
  clickupError: string | null;
  inOutlook: boolean;
  mailThreadKey: string | null;
  mailThread: TaskMailThread | null;
  seriesId: string | null;
  occursOn: string | null;
  repeat: TaskRepeat | null;
  docIds: string[];
  docs: TaskDoc[];
  canLinkDocs: boolean;
  createdAt: string;
  updatedAt: string;
};

export type TaskRepeat = {
  seriesId: string;
  ownerId: string | null;
  creatorId: string | null;
  startsOn: string;
  at: string | null;
  rule: RepeatRule;
  ends: RepeatEnds;
  current: boolean;
  stopped: boolean;
  ended: boolean;
  next: { occursOn: string; dueAt: string; dueHasTime: boolean } | null;
  text: string;
  phrase: string;
  short: string;
  end: string;
  rrule: string;
  changedDates: number;
  skippedDates: string[];
  changeDays: string[];
  movedDays: string[];
  laterFrom: string | null;
};

export type TaskChecklistCount = { done: number; total: number };

export const TASK_AGENT_STATES = ["queued", "working", "needs_you", "failed", "offline", "stopped", "looks_done", "done"] as const;

export type TaskAgentState = (typeof TASK_AGENT_STATES)[number];

export type TaskWithAgent = { state: TaskAgentState; since: string | null; forUserId: string | null; forName: string | null };

export type TaskChecklistItem = {
  id: string;
  taskId: string;
  body: string;
  doneAt: string | null;
  doneByUserId: string | null;
  doneByName: string | null;
  doneByAgent: boolean;
  doneByWriter: { kind: "assistant" | "token" | "agent"; name: string } | null;
  position: number;
  createdAt: string;
};

export type TaskMailThread = { subject: string | null; readable: boolean };

export type TaskDoc = { id: string; title: string | null; readable: boolean };

export const TASK_SCHEDULED_BY = ["person", "planner"] as const;
export type TaskScheduledBy = (typeof TASK_SCHEDULED_BY)[number];

export type TaskWrite = {
  title?: string;
  description?: string | null;
  dueAt?: string | null;
  dueDate?: string | null;
  dueHasTime?: boolean;
  deadline?: string | null;
  durationMinutes?: number;
  scheduledBy?: TaskScheduledBy | null;
  remindMinutes?: number | null;
  priority?: TaskPriority;
  ownerId?: string | null;
  companyId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
  mailThreadKey?: string | null;
  docIds?: string[] | null;
  completed?: boolean;
  status?: TaskStatus;
  column?: string;
};

export type TaskListQuery = {
  query?: string;
  view?: TaskView;
  status?: TaskStatus;
  column?: string;
  mine?: boolean;
  tagged?: boolean;
  companyId?: string;
  contactId?: string;
  ownerId?: string | "unassigned";
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
};

export type LeadInput = {
  company?: CompanyWrite;
  contact?: ContactWrite;
  note?: string | null;
  activity?: ActivityWrite;
  opportunity?: OpportunityWrite;
  task?: TaskWrite;
};

export type LeadResult = {
  company: Company | null;
  contact: Contact | null;
  activity: Activity | null;
  opportunity: Opportunity | null;
  task: Task | null;
  companyCreated: boolean;
  contactCreated: boolean;
  companyMatchedOn: CompanyMatchedOn | null;
  contactMatchedOn: ContactMatch | null;
};

export type RelationshipStatus = "new" | "active" | "quiet" | "needs_action";

export const QUIET_DAYS = 21;

export type EmailRead = {
  opens: { at: string; agent: string | null }[];
  recipients: { name: string | null; address: string }[];
  sentAt: string | null;
};

export const CALL_INSIGHT_SOURCES = ["teams", "manual", "granola"] as const;
export type CallInsightSource = (typeof CALL_INSIGHT_SOURCES)[number];
export type CallInsightStatus = "pending" | "ready" | "failed";
export const CALL_INSIGHT_STALE_MS = 3 * 60 * 1000;
export type CallActionOwner = "me" | "them";
export type CallActionStatus = "suggested" | "accepted" | "dismissed";

export type CallActionItem = {
  id: string;
  title: string;
  owner: CallActionOwner | null;
  dueDate: string | null;
  status: CallActionStatus;
  taskId: string | null;
};

export type CallInsight = {
  id: string;
  workspaceId: string;
  activityId: string;
  contactId: string | null;
  companyId: string | null;
  source: CallInsightSource;
  summary: string | null;
  keyPoints: string[];
  actionItems: CallActionItem[];
  model: string | null;
  status: CallInsightStatus;
  error: string | null;
  sentiment: AccountHealth | null;
  sentimentReason: string | null;
  transcriptLength: number;
  createdAt: string;
  updatedAt: string;
};

export type CompanyContext = {
  company: Company;
  contacts: Contact[];
  opportunities: Opportunity[];
  activities: Activity[];
  timeline: Activity[];
  insights: Record<string, CallInsight>;
  tasks: Task[];
  lastInteraction: Activity | null;
  openTaskCount: number;
  relationshipStatus: RelationshipStatus;
  relationship: Relationship;
};

export type StaleRelationship = {
  company: Company;
  lastActivityAt: string | null;
  openTaskCount: number;
  daysSinceActivity: number | null;
};

export type TagKind = "contact" | "company";

export type TagCount = {
  name: string;
  contacts: number;
  companies: number;
};

export type DueActions = {
  view: TaskView;
  tasks: Task[];
  companies: Company[];
  total: number;
};
