import type { AnalyticsRange, MoneyTotal } from "@/lib/analytics/types";

const CURRENCY_SYMBOLS: Record<string, string> = {
  GBP: "£",
  USD: "$",
  EUR: "€",
};

export const RANGE_LABELS: Record<AnalyticsRange, string> = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  quarter: "This quarter",
  ytd: "Year to date",
};

export const RANGE_SHORT_LABELS: Record<AnalyticsRange, string> = {
  "7d": "7d",
  "30d": "30d",
  "90d": "90d",
  quarter: "Quarter",
  ytd: "YTD",
};

export function formatCurrencyAmount(amount: number, currency: string, compact = false) {
  const code = currency.toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code];
  const absolute = Math.abs(amount);
  const sign = amount < 0 ? "-" : "";
  if (compact && absolute >= 999_500) {
    const scaled = (absolute / 1_000_000).toFixed(absolute >= 10_000_000 ? 0 : 1).replace(/\.0$/, "");
    return symbol ? `${sign}${symbol}${scaled}m` : `${sign}${scaled}m ${code}`;
  }
  if (compact && absolute >= 1_000) {
    const scaled = (absolute / 1_000).toFixed(absolute >= 100_000 ? 0 : 1).replace(/\.0$/, "");
    return symbol ? `${sign}${symbol}${scaled}k` : `${sign}${scaled}k ${code}`;
  }
  const formatted = Math.round(absolute).toLocaleString("en-GB");
  return symbol ? `${sign}${symbol}${formatted}` : `${sign}${formatted} ${code}`;
}

export function formatMoneyTotals(totals: MoneyTotal[], compact = false) {
  const nonZero = totals.filter((item) => item.amount > 0);
  if (nonZero.length === 0) return "£0";
  return nonZero.map((item) => formatCurrencyAmount(item.amount, item.currency, compact)).join(" + ");
}

export function formatPercent(rate: number | null) {
  if (rate === null || !Number.isFinite(rate)) return "None";
  const value = rate * 100;
  if (value === 0) return "0%";
  if (value > 0 && value < 0.05) return "<0.1%";
  return value < 9.95 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

export function formatRateDelta(current: number | null, previous: number | null) {
  if (current === null || previous === null) return null;
  const pts = Math.round((current - previous) * 100);
  if (pts === 0) return { text: "Flat vs prior", tone: "neutral" as const };
  return {
    text: `${pts > 0 ? "+" : ""}${pts} pts vs prior`,
    tone: pts > 0 ? ("positive" as const) : ("negative" as const),
  };
}

export function formatCountDelta(current: number, previous: number) {
  if (previous <= 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return { text: "Flat vs prior", tone: "neutral" as const };
  return {
    text: `${pct > 0 ? "+" : ""}${pct}% vs prior`,
    tone: pct > 0 ? ("positive" as const) : ("negative" as const),
  };
}

export function formatDurationShort(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "0s";
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

export function formatHoursShort(hours: number | null) {
  if (hours === null || !Number.isFinite(hours)) return "None";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)}h`;
  const days = hours / 24;
  return `${days < 10 ? days.toFixed(1) : Math.round(days)}d`;
}

export function formatDaysShort(days: number | null) {
  if (days === null || !Number.isFinite(days)) return "None";
  if (days < 1) return "<1d";
  return `${days < 10 ? days.toFixed(1) : Math.round(days)}d`;
}

export function primaryCurrencyOf(totals: MoneyTotal[]) {
  if (totals.length === 0) return "GBP";
  return [...totals].sort((a, b) => b.amount - a.amount)[0].currency;
}

export function formatUsdSpend(amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 100) return `$${amount.toFixed(2)}`;
  return `$${Math.round(amount).toLocaleString("en-GB")}`;
}
