import { getBookingPage } from "@/lib/booking/pages";
import { bookingPath } from "@/lib/booking/rules";
import { generateSlots, type BusyInterval, type SlotRules } from "@/lib/booking/slots";
import { withActor } from "@/lib/crm/context";
import type { UserActor } from "@/lib/crm/types";
import { mailOrigin } from "@/lib/mail/origin";
import { parseDateKey } from "@/lib/calendar-view";
import { zonedParts, zonedTimeToDate } from "@/lib/time";

export const TIMES_MARK = "[[times]]";

const DAY_MS = 86_400_000;
const LOOK_AHEAD_DAYS = 14;
const MIN_NOTICE_MINUTES = 240;
const OFFERED = 3;
const MAX_WINDOW_AHEAD_DAYS = 400;
const MAX_WINDOW_DAYS = 60;

export type MeetingWindow = { from: string; to: string | null };

async function ownBusy(actor: UserActor, from: number, to: number): Promise<BusyInterval[]> {
  return withActor(actor, async (db) => {
    const result = await db.query<{ starts_at: Date; ends_at: Date }>(
      `select e.starts_at, e.ends_at from crm.calendar_events e
       join crm.calendars c on c.id = e.calendar_id and c.user_id = e.user_id
       where e.user_id = $1 and not e.is_cancelled and e.task_id is null and e.reminder_id is null and coalesce(lower(e.show_as), 'busy') <> 'free'
         and e.starts_at < $3 and e.ends_at > $2
       union all
       select r.due_at, r.due_at + make_interval(mins => r.duration_minutes)
       from crm.reminders r
       where r.user_id = $1 and r.blocks_time and r.due_at is not null and r.completed_at is null
         and r.due_at < $3 and r.due_at + make_interval(mins => r.duration_minutes) > $2
       order by starts_at limit 2000`,
      [actor.userId, new Date(from).toISOString(), new Date(to).toISOString()],
    );
    return result.rows.map((row) => ({ start: new Date(row.starts_at).getTime(), end: new Date(row.ends_at).getTime() }));
  });
}

type SchedulingSetup = { rules: SlotRules; link: string | null };

async function schedulingSetup(actor: UserActor): Promise<SchedulingSetup> {
  const page = await getBookingPage(actor);
  const origin = mailOrigin();
  return {
    rules: {
      weeklyHours: page.weeklyHours,
      durationMinutes: page.durationMinutes,
      bufferMinutes: page.bufferMinutes,
      minNoticeMinutes: Math.max(page.minNoticeMinutes, MIN_NOTICE_MINUTES),
      horizonDays: Math.max(page.horizonDays, LOOK_AHEAD_DAYS),
      timeZone: page.timeZone,
    },
    link: page.exists && page.enabled && origin ? `${origin}${bookingPath(page.slug)}` : null,
  };
}

function dayOf(instant: number, timeZone: string) {
  const parts = zonedParts(new Date(instant), timeZone);
  return { key: `${parts.year}-${parts.month}-${parts.day}`, hour: parts.hour };
}

export function meetingWindow(value: { from?: string | null; to?: string | null } | null | undefined): MeetingWindow | null {
  const from = parseDateKey(value?.from);
  if (!from) return null;
  const to = parseDateKey(value?.to);
  return { from, to: to && to >= from ? to : null };
}

function dayStart(key: string, timeZone: string) {
  const [year, month, day] = key.split("-").map(Number);
  return zonedTimeToDate({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone).getTime();
}

function searchRange(rules: SlotRules, now: number, window: MeetingWindow | null) {
  const fallback = { from: now, to: now + LOOK_AHEAD_DAYS * DAY_MS };
  if (!window) return fallback;
  const start = dayStart(window.from, rules.timeZone);
  const from = Math.max(now, start);
  const asked = window.to ? dayStart(window.to, rules.timeZone) + DAY_MS : from + LOOK_AHEAD_DAYS * DAY_MS;
  const to = Math.min(asked, from + MAX_WINDOW_DAYS * DAY_MS);
  if (to <= now + rules.minNoticeMinutes * 60_000 || start > now + MAX_WINDOW_AHEAD_DAYS * DAY_MS) return fallback;
  return { from, to };
}

function endsSoon(range: { to: number }, now: number) {
  return range.to <= now + DAY_MS;
}

function freeSlots(rules: SlotRules, busy: BusyInterval[], now: number, window: MeetingWindow | null): number[] {
  const range = searchRange(rules, now, window);
  const horizonDays = Math.max(rules.horizonDays, Math.ceil((range.to - now) / DAY_MS) + 1);
  const slots = generateSlots({ ...rules, horizonDays }, { ...range, now, busy });
  return slots.length || !window || !endsSoon(range, now) ? slots : freeSlots(rules, busy, now, null);
}

export function pickTimes(rules: SlotRules, busy: BusyInterval[], now: number, window: MeetingWindow | null = null, count = OFFERED) {
  const slots = freeSlots(rules, busy, now, window);
  const byDay = new Map<string, number[]>();
  for (const slot of slots) {
    const { key } = dayOf(slot, rules.timeZone);
    byDay.set(key, [...(byDay.get(key) ?? []), slot]);
  }
  const picked: number[] = [];
  for (const daySlots of byDay.values()) {
    if (picked.length >= count) break;
    const comfortable = daySlots.filter((slot) => {
      const hour = dayOf(slot, rules.timeZone).hour;
      return hour >= 10 && hour < 16;
    });
    const pool = comfortable.length ? comfortable : daySlots;
    const position = [0, 0.5, 1][picked.length % 3];
    picked.push(pool[Math.round((pool.length - 1) * position)]);
  }
  return picked.sort((a, b) => a - b);
}

export function timesStillFree(rules: SlotRules, slots: number[], busy: BusyInterval[], now: number) {
  const duration = rules.durationMinutes * 60_000;
  const buffer = rules.bufferMinutes * 60_000;
  return slots.every(
    (slot) => slot > now + 60 * 60_000 && !busy.some((interval) => interval.start - buffer < slot + duration && interval.end + buffer > slot),
  );
}

function zoneName(timeZone: string) {
  return timeZone === "Europe/London" ? "UK time" : `${timeZone.split("/").pop()?.replace(/_/g, " ")} time`;
}

function timesText(slots: number[], rules: SlotRules, link: string | null) {
  const when = new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: rules.timeZone,
  });
  const lines = slots.map((slot) => when.format(new Date(slot)).replace(/ at /, ", "));
  const offer = lines.length
    ? `${lines.join("\n")}\n(${zoneName(rules.timeZone)}, ${rules.durationMinutes} minutes)`
    : "[suggest some times]";
  return link ? `${offer}\n\nOr pick any time that suits you here: ${link}` : offer;
}

export function renderTimes(template: string, slots: number[], rules: SlotRules, link: string | null) {
  return template.replace(TIMES_MARK, timesText(slots, rules, link));
}

async function busyFor(actor: UserActor, rules: SlotRules, now: number, window: MeetingWindow | null) {
  const range = searchRange(rules, now, window);
  const to = endsSoon(range, now) ? Math.max(range.to, now + LOOK_AHEAD_DAYS * DAY_MS) : range.to;
  return ownBusy(actor, range.from - DAY_MS, to + DAY_MS);
}

export async function offerTimes(actor: UserActor, template: string, window: MeetingWindow | null = null, now = Date.now()) {
  const setup = await schedulingSetup(actor);
  const busy = await busyFor(actor, setup.rules, now, window);
  const slots = pickTimes(setup.rules, busy, now, window);
  return { body: renderTimes(template, slots, setup.rules, setup.link), slots };
}

export async function refreshTimes(actor: UserActor, template: string, offered: number[], window: MeetingWindow | null = null, now = Date.now()) {
  const setup = await schedulingSetup(actor);
  const busy = await busyFor(actor, setup.rules, now, window);
  if (offered.length && timesStillFree(setup.rules, offered, busy, now)) return null;
  const slots = pickTimes(setup.rules, busy, now, window);
  return { body: renderTimes(template, slots, setup.rules, setup.link), slots };
}
