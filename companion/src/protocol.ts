export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const AGENT_VERSION_HEADER = "x-orbit-agent-version";

export const MINIMUM_AGENT_VERSION = "2.8.0";

export const TASK_RUN_AGENT_VERSION = "2.4.0";

export const BACKGROUND_AGENT_VERSION = "2.9.0";

export type AgentProvider = "claude" | "codex";

export type AgentAccounts = { claude?: boolean; codex?: boolean; codexApiKey?: boolean };

export type AccountsReport = Partial<AgentAccounts> & { rules?: string[][] };

export type CompanionTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  write: boolean;
};

export type PermissionRule = { toolName: string; ruleContent?: string };

export type ClaudeGrant =
  | { type: "addRules"; rules: PermissionRule[]; behavior: "allow" }
  | { type: "addDirectories"; directories: string[] }
  | { type: "setMode"; mode: "acceptEdits" };

export type CodexGrant = { type: "codexRule"; command: string[] } | { type: "codexSession" };

export type GrantedPermission = ClaudeGrant | CodexGrant;

export function claudeGrants(granted: GrantedPermission[]): ClaudeGrant[] {
  return granted.filter((entry): entry is ClaudeGrant => entry.type === "addRules" || entry.type === "addDirectories" || entry.type === "setMode");
}

export type CompanionRequest = {
  provider?: AgentProvider;
  steady?: boolean;
  model: string;
  effort: Effort;
  webSearch: boolean;
  system: string;
  tools: CompanionTool[];
  granted: GrantedPermission[];
  checkInAfterMs?: number;
  yolo?: true;
};

export type CompanionJob = { id: string; conversationId: string; sessionId: string | null; sessionPending?: boolean; clearsThread?: boolean; taskRun?: true; request: CompanionRequest };

export type CompanionImage = { fileId: string; name: string; mediaType: string; url: string };

export type CompanionMessage = { id: string; text: string; images: CompanionImage[]; files?: CompanionImage[]; composed: boolean; query?: false };

export type CompanionInput = { messages: CompanionMessage[]; through: number; fresh: boolean };

export type CompanionCall = { id: string; name: string; arguments: string };

export type CompanionToolResult = { content: string; isError: boolean };

export type CompanionSource = { url: string; title: string | null };

export type CompanionSteer = CompanionMessage;

export type StepCall = { id: string; name: string; input: Record<string, unknown> };

export type BackgroundTaskType = "agent" | "command" | "other";

export type BackgroundTask = { id: string; type: BackgroundTaskType; description: string; status: string | null; steps: number | null; startedAt: string };

export type BackgroundWork = { tasks: BackgroundTask[]; replying: boolean };

export const BACKGROUND_TASKS_MAX = 20;
export const BACKGROUND_TEXT_MAX = 300;
export const BACKGROUND_STATUS_MAX = 160;

export type CompanionPoll = { messages: CompanionSteer[]; interruptAt?: string | null };

export type CompanionPost =
  | { seq: number; kind: "session"; sessionId: string; through: number; pending?: boolean; promptHash?: string }
  | { seq: number; kind: "step"; key: string; text: string; calls: StepCall[] }
  | { seq: number; kind: "result"; key: string; name: string; content: string; isError: boolean; part: number; parts: number; length: number }
  | { seq: number; kind: "steered"; id: string }
  | ({ seq: number; kind: "background" } & BackgroundWork);

export type CompanionPermission = {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
  granted: GrantedPermission[];
  orbit: boolean;
  subagent: boolean;
  callId?: string;
};

export type CompanionDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; granted?: GrantedPermission[] }
  | { behavior: "deny"; message: string };

export type CompanionWait = { decision: CompanionDecision | null };

export type CompanionEnding = {
  model: string | null;
  usage: Record<string, unknown> | null;
  sources: CompanionSource[];
  cutOff: boolean;
};

export type PairResponse = { token: string; companionId: string; email: string | null; workspace: string | null };

export const DECLINED = "The user declined this.";
export const DECLINED_FOR_MESSAGE = "The user declined this and sent a new message instead.";
export const EXPIRED = "Expired. Ask again.";

export const MAX_POSTS = 500;

export const QUESTION_TOOLS = ["AskUserQuestion", "request_user_input"];

export const CHECK_IN_TOOL = "orbit_check_in";

const STILL_ASKS_IN_YOLO = new Set([...QUESTION_TOOLS, "ExitPlanMode", "open_url", "mcp_confirm", "mcp_tool", CHECK_IN_TOOL]);

export function yoloAllows(request: Pick<CompanionRequest, "yolo">, permission: { toolName: string; orbit: boolean }) {
  return request.yolo === true && !permission.orbit && !STILL_ASKS_IN_YOLO.has(permission.toolName);
}

export const CHECK_IN_STOP = "The user chose Stop.";

export const STOPPED_ON_MAC = "Orbit Agent was stopped on the Mac before it finished.";

export const NOTHING_TO_DO = "Orbit sent this task run nothing to work on.";

export function failureReply(message: string) {
  const reason = message.trim();
  return `Couldn't finish: ${/[.!?]$/.test(reason) ? reason : `${reason}.`} Say "try again".`;
}
