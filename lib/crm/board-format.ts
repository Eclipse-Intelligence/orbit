import { formatMoneyWhole } from "@/lib/companies";
import { formatDateLabel, parseDateValue, todayValue } from "@/lib/date-input";
import type { ActivityType } from "@/lib/crm/types";

export type DueTone = "overdue" | "soon" | "later";

export type StageAmount = { currency: string; amount: number };

export type StageTotal = { stageId: string | null; count: number; amounts: StageAmount[] };

export type LastActivity = { type: ActivityType; occurredAt: string };

const DAY_MS = 86_400_000;
const SOON_DAYS = 7;

export const OPPORTUNITY_CLOSING_DAYS = 30;

const ACTIVITY_NAMES: Record<ActivityType, string> = {
  email: "Email",
  meeting: "Meeting",
  call: "Call",
  note: "Note",
  research: "Research",
  linkedin: "LinkedIn",
  agent_update: "Agent update",
  other: "Activity",
};

function dayNumber(value: string) {
  const date = parseDateValue(value);
  return date ? Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS) : null;
}

export function dueTone(closeDate: string, today = todayValue()): DueTone {
  const due = dayNumber(closeDate);
  const now = dayNumber(today);
  if (due === null || now === null) return "later";
  if (due < now) return "overdue";
  return due - now <= SOON_DAYS ? "soon" : "later";
}

export function dueLabel(closeDate: string, today = todayValue()) {
  const due = dayNumber(closeDate);
  const now = dayNumber(today);
  if (due !== null && now !== null) {
    if (due === now) return "Today";
    if (due === now + 1) return "Tomorrow";
    if (due === now - 1) return "Yesterday";
  }
  return formatDateLabel(closeDate);
}

export function wholeMoney(value: string | null, currency: string) {
  if (!value) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  return formatMoneyWhole(Math.round(amount), currency);
}

export function shortMoney(amount: number, currency: string) {
  const rounded = Math.round(amount);
  if (Math.abs(rounded) < 1000) return formatMoneyWhole(rounded, currency);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      notation: "compact",
      minimumFractionDigits: 0,
      maximumFractionDigits: 1,
    })
      .format(rounded)
      .replace(/K$/, "k");
  } catch {
    return formatMoneyWhole(rounded, currency);
  }
}

export function amountsLabel(amounts: StageAmount[]) {
  return amounts
    .filter((item) => item.amount > 0)
    .map((item) => shortMoney(item.amount, item.currency))
    .join(" · ");
}

export function activityAgo(type: ActivityType, occurredAt: string, now = Date.now()) {
  const name = ACTIVITY_NAMES[type] ?? "Activity";
  const elapsed = now - new Date(occurredAt).getTime();
  if (!Number.isFinite(elapsed)) return name;
  const hours = Math.floor(elapsed / 3_600_000);
  const days = Math.floor(elapsed / DAY_MS);
  if (hours < 1) return `${name} just now`;
  if (hours < 24) return `${name} ${hours}h ago`;
  if (days < 7) return `${name} ${days}d ago`;
  if (days < 60) return `${name} ${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${name} ${Math.floor(days / 30)}mo ago`;
  return `${name} ${Math.floor(days / 365)}y ago`;
}

export function addAmount(amounts: StageAmount[], currency: string, amount: number) {
  if (!Number.isFinite(amount) || amount === 0) return amounts;
  const found = amounts.find((item) => item.currency === currency);
  if (found) {
    return amounts.map((item) => (item.currency === currency ? { ...item, amount: item.amount + amount } : item));
  }
  return [...amounts, { currency, amount }];
}

export function mergeAmounts(lists: StageAmount[][]) {
  let merged: StageAmount[] = [];
  for (const list of lists) for (const item of list) merged = addAmount(merged, item.currency, item.amount);
  return merged.sort((a, b) => b.amount - a.amount);
}
