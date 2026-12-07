import { appTimeZone, dayKeyIn } from "@/lib/time";

export type BriefRef = { id: string; ready: boolean; after: boolean };

export type BriefSource = { label: string; at: string | null; href: string | null };

export type BriefPerson = { name: string; role: string | null; firstMeeting: boolean; history: string | null; note: { text: string; source: BriefSource } | null };

export type BriefContent = {
  summary: string;
  people: BriefPerson[];
  open: { owes: "you" | "them"; text: string; source: BriefSource }[];
  questions: { question: string; gap: string }[];
  concerns: { quote: string; who: string | null; source: BriefSource }[];
  mentions: { text: string; source: BriefSource }[];
};

export type MeetingBrief = { content: BriefContent; preparedAt: string; stale: boolean };

export type BriefMeeting = { id: string; subject: string | null; startsAt: string; joinUrl: string | null };

export type FollowUpEmail = { id: string; to: { name: string | null; address: string }[]; subject: string; body: string };

export type CallChange = {
  id: string;
  field: "Value" | "Close date" | "Stage";
  from: string;
  to: string;
  quote: string;
  who: string | null;
  source: BriefSource;
  opportunity: string | null;
};

export type MeetingAfter = {
  notesReadyAt: string;
  summary: string | null;
  notes: BriefSource;
  followUp: FollowUpEmail | null;
  changes: CallChange[];
  tasks: { id: string; title: string; dueAt: string | null }[];
};

export type MeetingBriefView = { meeting: BriefMeeting; canPrepare: boolean; brief: MeetingBrief | null; after: MeetingAfter | null };

function formatted(value: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: appTimeZone(), ...options }).format(new Date(value));
}

export function sourceLabel(source: BriefSource, who: string | null = null, now = new Date()) {
  const thisYear = source.at && dayKeyIn(new Date(source.at)).slice(0, 4) === dayKeyIn(now).slice(0, 4);
  const day = source.at ? formatted(source.at, { day: "numeric", month: "short", ...(thisYear ? {} : { year: "numeric" }) }) : null;
  return [who, source.label, day].filter(Boolean).join(" · ");
}

export function closeDayLabel(day: string, now = new Date()) {
  const at = new Date(`${day}T12:00:00Z`);
  const thisYear = day.slice(0, 4) === dayKeyIn(now).slice(0, 4);
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", ...(thisYear ? {} : { year: "numeric" }) }).format(at);
}

export function changeLabel(change: Pick<CallChange, "field" | "from" | "to">) {
  return `${change.field} ${change.from} → ${change.to}`;
}

export function changeName(change: Pick<CallChange, "field" | "from" | "to" | "opportunity">) {
  return `${change.field} from ${change.from} to ${change.to}${change.opportunity ? ` on ${change.opportunity}` : ""}`;
}

export function preparedLabel(value: string, now = new Date()) {
  const today = dayKeyIn(new Date(value)) === dayKeyIn(now);
  return formatted(value, today ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : { day: "numeric", month: "short" });
}

export function dueDayLabel(value: string) {
  return formatted(value, { weekday: "short", day: "numeric", month: "short" });
}

export function briefHref(eventId: string, startsAt: string | Date) {
  return `/calendar?date=${dayKeyIn(new Date(startsAt))}&brief=${encodeURIComponent(eventId)}`;
}
