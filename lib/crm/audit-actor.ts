import { isAssistantSource } from "@/lib/assistant/source";
import { ORBIT_AGENT_NAME, type ActorKind } from "@/lib/authorship";

export type AuditActorRow = {
  actor_type: string;
  source: string | null;
  actor_token_name?: string | null;
  user_name: string | null;
  agent_name: string | null;
};

export const BACKGROUND_SOURCE = "background";

export type AuditWho = { kind: ActorKind; who: string; askedBy: string | null };

export const AUDIT_ACTOR_COLUMNS = "e.actor_type, e.source, e.actor_token_name";

export function auditWho(row: AuditActorRow): AuditWho {
  if (row.actor_type === "agent") return { kind: "agent", who: row.agent_name?.trim() || "An agent", askedBy: null };
  if (row.actor_type === "system" || row.source === BACKGROUND_SOURCE) return { kind: "system", who: "Orbit", askedBy: null };
  const person = row.user_name?.trim() || "Someone";
  if (isAssistantSource(row.source)) return { kind: "assistant", who: ORBIT_AGENT_NAME, askedBy: person };
  const token = row.actor_token_name?.trim();
  if (token) return { kind: "token", who: token, askedBy: person };
  return { kind: "person", who: person, askedBy: null };
}
