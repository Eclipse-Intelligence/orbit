export const ORBIT_AGENT_NAME = "Orbit Agent";

export const AGENT_NAME_MAX = 80;

export type WriterKind = "assistant" | "token";

export type Writer = { kind: WriterKind; name: string };

export const ASSISTANT_WRITER: Writer = { kind: "assistant", name: ORBIT_AGENT_NAME };

export type ActorKind = "person" | "assistant" | "token" | "agent" | "system";

export function writerOf(kind: string | null | undefined, name: string | null | undefined): Writer | null {
  if (kind === "assistant") return { kind, name: ORBIT_AGENT_NAME };
  const label = typeof name === "string" ? name.trim() : "";
  if (kind === "token" && label) return { kind, name: label };
  return null;
}

export function tokenWriter(name: string | null | undefined): Writer | null {
  const label = typeof name === "string" ? name.trim().slice(0, AGENT_NAME_MAX) : "";
  return label ? { kind: "token", name: label } : null;
}

export function actorWriter(actor: { type: string; token?: { name: string } | null }): Writer | null {
  return actor.type === "user" ? tokenWriter(actor.token?.name) : null;
}

export function byline(author: string, writer: Writer | null | undefined) {
  return writer ? { name: writer.name, askedBy: author } : { name: author, askedBy: null };
}

export function bylineText(author: string, writer: Writer | null | undefined) {
  return writer ? `${writer.name} (asked by ${author})` : author;
}

export function askedByLine(person: string) {
  return `asked by ${person}`;
}
