import type { PadTaskInput } from "@/lib/crm/pad-task";
import type { PadDetection } from "@/lib/crm/task-pad";
import { DEFAULT_TASK_DURATION, localInstant } from "@/lib/crm/task-time";
import { readAddLine } from "@/lib/reminders-card";
import { padDueHasTime, padNeedsConfirm, padReading, padRepeatDue, padSaveIds, parseTaskWithDeadline, resolvePadLinks, type PadLinks, type PadRepeat } from "@/lib/task-pad";
import { repeatInputOf } from "@/lib/task-repeat";

export type TaskLineSetup = { found: PadDetection | null; clickup: { id: string; name: string } | null };

export type TaskLine = {
  title: string;
  due: string | null;
  deadline: string | null;
  repeat: PadRepeat | null;
  remindMinutes: number | null;
  durationMinutes: number;
  links: PadLinks;
  clickup: TaskLineSetup["clickup"];
  question: string | null;
  guessed: boolean;
  input: Omit<PadTaskInput, "key">;
};

const UNSET = { fixedCompany: null, contact: { set: false, value: null }, company: { set: false, value: null }, opportunity: { set: false, value: null } };

export function readTaskLine(text: string, setup: TaskLineSetup | null, now = new Date()): TaskLine | null {
  const parsed = parseTaskWithDeadline(text, now);
  const guess = parsed.unsure && parsed.guess ? readAddLine(text, { kept: [] }, now) : null;
  const guessed = guess?.due ? guess : null;
  const reading = guessed ? { title: guessed.title, due: guessed.due, repeat: guessed.repeat, remindMinutes: null, durationMinutes: guessed.durationMinutes } : padReading(text, parsed, null, []);
  const title = reading.title.trim();
  if (!title) return null;
  const repeat = reading.repeat ?? null;
  const due = repeat ? (padRepeatDue(repeat, reading.due, now) ?? reading.due) : reading.due;
  const deadline = repeat ? null : parsed.deadline;
  const timed = padDueHasTime(due);
  const remindMinutes = due ? reading.remindMinutes : null;
  const durationMinutes = (timed ? reading.durationMinutes : null) ?? DEFAULT_TASK_DURATION;
  const state = { ...UNSET, text, found: setup?.found ?? null, dismissed: [] };
  const links = resolvePadLinks(state);
  const question = links.ask ? `Which ${links.ask.word}?` : parsed.unsure && !guessed ? "When?" : due && !timed && remindMinutes !== null ? "What time?" : null;
  return {
    title,
    due,
    deadline,
    repeat,
    remindMinutes,
    durationMinutes,
    links,
    clickup: setup?.clickup ?? null,
    question,
    guessed: Boolean(guessed),
    input: {
      title,
      dueAt: due && timed ? localInstant(due) : due,
      deadline,
      ...(repeat ? { repeat: repeatInputOf(repeat.rule, repeat.ends) } : {}),
      remindMinutes,
      durationMinutes,
      ...padSaveIds(setup?.found ? links : null, UNSET),
      clickupListId: setup?.clickup?.id ?? null,
      ownerId: null,
      mailThreadKey: null,
    },
  };
}

export function lineNeedsLook(line: TaskLine, found: PadDetection | null) {
  if (line.question || line.guessed) return true;
  if (!found) return false;
  return padNeedsConfirm(
    { contactId: null, companyId: null, ask: null },
    {
      contactId: line.links.contact?.id ?? null,
      companyId: line.links.company?.id ?? null,
      ask: null,
      contactByName: line.links.fromText && found.matchedBy === "name",
      companyOneWord: Boolean(line.links.company && line.links.company.id === found.company?.id && !/\s/.test(found.company.name.trim()) && line.links.company.id !== line.links.contact?.company?.id),
    },
  );
}
