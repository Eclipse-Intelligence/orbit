import { RANGE_LABELS } from "@/lib/analytics/format";
import {
  ANALYTICS_RANGES,
  ANALYTICS_TABS,
  type AnalyticsMemberOption,
  type AnalyticsRange,
  type AnalyticsTab,
  type ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { isUuid } from "@/lib/crm/mutate";
import type { Actor } from "@/lib/crm/types";
import { appTimeZone, zonedParts } from "@/lib/time";

const DAY_MS = 86_400_000;

export function parseAnalyticsTab(value: unknown): AnalyticsTab {
  if (typeof value === "string" && (ANALYTICS_TABS as readonly string[]).includes(value)) {
    return value as AnalyticsTab;
  }
  return "overview";
}

export function parseAnalyticsRange(value: unknown): AnalyticsRange {
  if (typeof value === "string" && (ANALYTICS_RANGES as readonly string[]).includes(value)) {
    return value as AnalyticsRange;
  }
  return "30d";
}

export function isAnalyticsAdmin(actor: Actor) {
  return actor.type === "user" && (actor.role === "owner" || actor.role === "admin");
}

function londonMidnight(year: number, month: number, day: number, timeZone: string) {
  let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    const parts = zonedParts(new Date(guess), timeZone);
    const actual = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const wanted = Date.UTC(year, month - 1, day, 0, 0, 0);
    const diff = wanted - actual;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export function rangeWindow(range: AnalyticsRange, now = new Date()) {
  const timeZone = appTimeZone();
  const until = now;
  let since: Date;
  if (range === "7d") {
    since = new Date(until.getTime() - 7 * DAY_MS);
  } else if (range === "30d") {
    since = new Date(until.getTime() - 30 * DAY_MS);
  } else if (range === "90d") {
    since = new Date(until.getTime() - 90 * DAY_MS);
  } else if (range === "quarter") {
    const parts = zonedParts(until, timeZone);
    const quarterStartMonth = Math.floor((parts.month - 1) / 3) * 3 + 1;
    since = londonMidnight(parts.year, quarterStartMonth, 1, timeZone);
  } else {
    const parts = zonedParts(until, timeZone);
    since = londonMidnight(parts.year, 1, 1, timeZone);
  }
  const span = Math.max(DAY_MS, until.getTime() - since.getTime());
  const previousUntil = since;
  const previousSince = new Date(since.getTime() - span);
  const bucket: "day" | "week" = range === "7d" || range === "30d" ? "day" : "week";
  return { since, until, previousSince, previousUntil, bucket };
}

export function resolveAnalyticsScope(
  actor: Actor,
  options: { range?: unknown; member?: unknown; now?: Date } = {},
  members: AnalyticsMemberOption[] = [],
): ResolvedAnalyticsScope {
  const range = parseAnalyticsRange(options.range);
  const now = options.now ?? new Date();
  const window = rangeWindow(range, now);
  const viewerId = actor.type === "user" ? actor.userId : null;
  const viewerName = actor.type === "user" ? actor.fullName || actor.email : actor.agentName;
  const admin = isAnalyticsAdmin(actor);
  const canFilterMembers = admin && members.length > 1;
  const rawMember = typeof options.member === "string" ? options.member.trim() : "";

  let ownerId: string | null = viewerId;
  let memberFilter: "me" | "all" | string = "me";
  let memberLabel = viewerName;

  if (canFilterMembers) {
    if (rawMember === "all") {
      ownerId = null;
      memberFilter = "all";
      memberLabel = "All workspace";
    } else if (rawMember && rawMember !== "me" && isUuid(rawMember)) {
      const matched = members.find((item) => item.id === rawMember);
      if (matched) {
        ownerId = matched.id;
        memberFilter = matched.id === viewerId ? "me" : matched.id;
        memberLabel = matched.id === viewerId ? viewerName : matched.name;
      }
    }
  } else if (actor.type !== "user") {
    ownerId = null;
    memberFilter = "all";
    memberLabel = "Workspace";
  }

  return {
    range,
    rangeLabel: RANGE_LABELS[range],
    since: window.since.toISOString(),
    until: window.until.toISOString(),
    previousSince: window.previousSince.toISOString(),
    previousUntil: window.previousUntil.toISOString(),
    bucket: window.bucket,
    ownerId,
    memberFilter,
    memberLabel,
    canFilterMembers,
  };
}

export function dayKey(date: Date, timeZone = appTimeZone()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function weekStartKey(date: Date, timeZone = appTimeZone()) {
  const parts = zonedParts(date, timeZone);
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const weekday = (utc.getUTCDay() + 6) % 7;
  utc.setUTCDate(utc.getUTCDate() - weekday);
  return utc.toISOString().slice(0, 10);
}

function shortDateLabel(isoDay: string) {
  const [year, month, day] = isoDay.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(date);
}

export type TimeBucket = {
  key: string;
  label: string;
};

export function buildTimeBuckets(sinceIso: string, untilIso: string, bucket: "day" | "week"): TimeBucket[] {
  const timeZone = appTimeZone();
  const since = new Date(sinceIso);
  const until = new Date(untilIso);
  const buckets: TimeBucket[] = [];
  const seen = new Set<string>();
  const stepMs = bucket === "day" ? DAY_MS : 7 * DAY_MS;

  for (let cursor = since.getTime(); cursor <= until.getTime(); cursor += stepMs) {
    const current = new Date(cursor);
    const key = bucket === "day" ? dayKey(current, timeZone) : weekStartKey(current, timeZone);
    if (!seen.has(key)) {
      seen.add(key);
      buckets.push({ key, label: shortDateLabel(key) });
    }
  }
  const endKey = bucket === "day" ? dayKey(until, timeZone) : weekStartKey(until, timeZone);
  if (!seen.has(endKey)) {
    buckets.push({ key: endKey, label: shortDateLabel(endKey) });
  }
  return buckets;
}

export function bucketKeyFor(date: Date, bucket: "day" | "week", timeZone = appTimeZone()) {
  return bucket === "day" ? dayKey(date, timeZone) : weekStartKey(date, timeZone);
}

export function medianOf(values: number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(value * 10) / 10;
}

export function averageOf(values: number[]) {
  if (values.length === 0) return null;
  const value = values.reduce((sum, item) => sum + item, 0) / values.length;
  return Math.round(value * 10) / 10;
}

export function ratioOf(part: number, whole: number) {
  if (!whole) return null;
  return Math.round((part / whole) * 1000) / 1000;
}
