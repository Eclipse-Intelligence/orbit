import type { AssistantAction } from "@/lib/assistant/chat";

export const RUN_RESUME_MODEL = "orbit-resume";

export const CHECK_IN_MINUTES = 30;

export const CHECK_IN_AFTER_MS = CHECK_IN_MINUTES * 60_000;

export const CHECK_IN_TITLE = `Orbit Agent has been working for ${CHECK_IN_MINUTES} minutes. Carry on?`;

export const RUN_RESUMED =
  "You stopped working on this task because my Mac slept, restarted or lost Orbit Agent. Carry on from where you stopped. Check what you had already done before doing anything again.";

export const ANSWERED_WHILE_AWAY = "While you were stopped, I answered these requests:";

function oneLine(text: string | null | undefined) {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function answerOf(card: AssistantAction) {
  const agent = card.agent;
  if (!agent) return null;
  if (card.status === "declined") {
    const said = agent.decision?.behavior === "deny" ? oneLine(agent.decision.message) : "";
    return said ? `declined (${said})` : "declined";
  }
  if (agent.kind === "orbit") return null;
  if (card.status !== "done") return null;
  if (agent.kind === "question") {
    const answers = Object.entries(agent.answers ?? {}).map(([question, answer]) => `${oneLine(question)} ${oneLine(answer)}`);
    return answers.length > 0 ? `answered: ${answers.join("; ")}` : "answered";
  }
  if (agent.kind === "plan") return "approved the plan";
  return "allowed";
}

export function resumeNote(cards: AssistantAction[], jobId: string) {
  const told = new Set<string>();
  const reusable = new Set<string>();
  const lines: string[] = [];
  for (const card of cards) {
    if (!card.agent || card.agent.jobId !== jobId || card.agent.delivered || card.agent.kind === "check") continue;
    const answer = answerOf(card);
    if (!answer) continue;
    told.add(card.id);
    if (card.agent.kind === "tool" && card.status === "done" && card.agent.decision?.behavior === "allow") reusable.add(card.id);
    lines.push(`- ${oneLine(card.title)}: ${answer}`);
  }
  return { text: lines.length > 0 ? `${RUN_RESUMED}\n\n${ANSWERED_WHILE_AWAY}\n${lines.join("\n")}` : RUN_RESUMED, told, reusable };
}
