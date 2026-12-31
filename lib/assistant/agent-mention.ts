import { ORBIT_AGENT_NAME } from "@/lib/authorship";
import { directMentions, type ChatFormat } from "@/lib/chat/markdown";
import type { Mention } from "@/lib/mentions";

export const ORBIT_AGENT_MENTION_ID = "00000000-0000-0000-0000-0000000000a1";

export const AGENT_MENTION: Mention = { kind: "member", id: ORBIT_AGENT_MENTION_ID, name: ORBIT_AGENT_NAME };

export const AGENT_MENTION_TOKEN = `@[${ORBIT_AGENT_NAME}](member:${ORBIT_AGENT_MENTION_ID})`;

export const AGENT_OPTION_DETAIL = "Works on this";

export function isAgentMentionId(id: string) {
  return id.toLowerCase() === ORBIT_AGENT_MENTION_ID;
}

export function withoutAgent(ids: string[]) {
  return ids.filter((id) => !isAgentMentionId(id));
}

export function addressesAgent(body: string, format: ChatFormat = "markdown") {
  return directMentions(body, format).some((mention) => mention.kind === "member" && isAgentMentionId(mention.id));
}

export function agentOffered(query: string) {
  const typed = query.trim().toLowerCase();
  if (!typed) return true;
  return ORBIT_AGENT_NAME.toLowerCase().startsWith(typed) || "agent".startsWith(typed);
}

export function withAgentAssignee(members: { id: string; name: string }[], query: string) {
  return agentOffered(query) ? [...members, { id: ORBIT_AGENT_MENTION_ID, name: ORBIT_AGENT_NAME }] : members;
}

export function worksFor(ownerName: string | null | undefined) {
  const first = ownerName?.trim().split(/\s+/)[0];
  return first ? `${ORBIT_AGENT_NAME} works for ${first} on this task.` : `${ORBIT_AGENT_NAME} works for the task's assignee.`;
}
