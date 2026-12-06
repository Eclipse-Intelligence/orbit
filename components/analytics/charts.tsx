import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type KpiTone = "default" | "success" | "warning" | "danger" | "info";

const VALUE_TONES: Record<KpiTone, string> = {
  default: "text-foreground",
  success: "text-trend",
  warning: "text-warning",
  danger: "text-danger",
  info: "text-violet",
};

export function KpiCard({
  label,
  value,
  detail,
  delta,
  tone = "default",
}: {
  label: string;
  value: string;
  detail?: string;
  delta?: { text: string; tone: "positive" | "negative" | "neutral" } | null;
  tone?: KpiTone;
}) {
  return (
    <div className="border-border bg-surface-panel flex min-w-0 flex-col gap-1 rounded-lg border px-3.5 py-3">
      <span className="caption-style text-subtle wrap-anywhere">{label}</span>
      <span className={cn("text-[20px] leading-tight font-medium tracking-[-0.02em] tabular-nums", VALUE_TONES[tone])}>
        {value}
      </span>
      {(detail || delta) && (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {detail && <span className="caption-style text-subtle min-w-0 wrap-anywhere">{detail}</span>}
          {delta && (
            <span
              className={cn(
                "caption-style tabular-nums",
                delta.tone === "positive" ? "text-trend" : delta.tone === "negative" ? "text-danger" : "text-faint",
              )}
            >
              {delta.text}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function Panel({
  title,
  trailing,
  caption,
  children,
  className,
}: {
  title: string;
  trailing?: ReactNode;
  caption?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("border-border bg-surface-panel flex min-w-0 flex-col gap-3 rounded-lg border p-4", className)}>
      <div className="flex min-h-[24px] flex-wrap items-center justify-between gap-2">
        <h2 className="eyebrow-style">{title}</h2>
        {trailing}
      </div>
      {children}
      {caption && <p className="caption-style text-faint">{caption}</p>}
    </section>
  );
}

export type ColumnBarPoint = {
  key: string;
  label: string;
  primary: number;
  secondary?: number;
  title: string;
};

export function ColumnBarChart({
  points,
  primaryLabel,
  secondaryLabel,
  primaryClass = "bg-foreground/25",
  secondaryClass = "bg-primary",
  ariaLabel,
  emptyLabel = "No activity in this period.",
}: {
  points: ColumnBarPoint[];
  primaryLabel: string;
  secondaryLabel?: string;
  primaryClass?: string;
  secondaryClass?: string;
  ariaLabel: string;
  emptyLabel?: string;
}) {
  const maxVal = Math.max(
    0,
    ...points.map((point) => Math.max(point.primary, point.secondary ?? 0)),
  );
  const firstLabel = points[0]?.label ?? "";
  const midLabel = points.length > 2 ? points[Math.floor(points.length / 2)]?.label ?? "" : "";
  const lastLabel = points.length > 1 ? points[points.length - 1]?.label ?? "" : "";

  if (maxVal === 0) {
    return (
      <div className="flex h-32 items-center justify-center rounded-md border border-dashed border-border">
        <span className="caption-style text-subtle">{emptyLabel}</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <span className="caption-style text-subtle flex items-center gap-1.5">
          <span aria-hidden className={cn("size-2 rounded-[2px]", primaryClass)} />
          {primaryLabel}
        </span>
        {secondaryLabel && (
          <span className="caption-style text-subtle flex items-center gap-1.5">
            <span aria-hidden className={cn("size-2 rounded-[2px]", secondaryClass)} />
            {secondaryLabel}
          </span>
        )}
      </div>
      <div role="img" aria-label={ariaLabel} className="flex h-28 items-end gap-[2px] pt-1 sm:h-32 sm:gap-1">
        {points.map((point) => {
          const primaryPct = point.primary > 0 ? Math.max((point.primary / maxVal) * 100, 4) : 0;
          const secondaryPct = point.secondary && point.secondary > 0 ? Math.max((point.secondary / maxVal) * 100, 4) : 0;
          return (
            <span key={point.key} className="flex h-full min-w-0 flex-1 items-end" title={point.title}>
              <span className={cn("min-w-0 flex-1 rounded-t-[2px]", primaryClass)} style={{ height: `${primaryPct}%` }} />
              {secondaryLabel && (
                <span className={cn("min-w-0 flex-1 rounded-t-[2px]", secondaryClass)} style={{ height: `${secondaryPct}%` }} />
              )}
            </span>
          );
        })}
      </div>
      <div className="caption-style text-faint flex items-center justify-between tabular-nums">
        <span>{firstLabel}</span>
        {midLabel && <span>{midLabel}</span>}
        <span>{lastLabel}</span>
      </div>
      <details className="caption-style text-subtle">
        <summary className="hit w-fit cursor-pointer rounded-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/60">
          Values
        </summary>
        <ul
          tabIndex={0}
          aria-label={`${ariaLabel}, values`}
          className="mt-2 flex max-h-40 flex-col gap-1 overflow-y-auto rounded-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {points.map((point) => (
            <li key={point.key}>{point.title}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

export type HorizontalBarRow = {
  id: string;
  label: string;
  primary: number;
  primaryText: string;
  secondary?: number | null;
  secondaryText?: string;
  meta?: string;
};

export function HorizontalComparisonBars({
  rows,
  maxOverride,
  primaryLabel,
  secondaryLabel,
  primaryClass = "bg-primary",
  secondaryClass = "bg-foreground/25",
  marker,
  emptyLabel = "Nothing recorded in this period.",
}: {
  rows: HorizontalBarRow[];
  maxOverride?: number;
  primaryLabel?: string;
  secondaryLabel?: string;
  primaryClass?: string;
  secondaryClass?: string;
  marker?: { value: number; label: string };
  emptyLabel?: string;
}) {
  if (rows.length === 0) {
    return (
      <div className="flex h-24 items-center justify-center rounded-md border border-dashed border-border">
        <span className="caption-style text-subtle">{emptyLabel}</span>
      </div>
    );
  }

  const maxVal = Math.max(
    1,
    maxOverride ?? 0,
    marker?.value ?? 0,
    ...rows.map((row) => Math.max(row.primary, row.secondary ?? 0)),
  );
  const markerPct = marker ? Math.min(100, (marker.value / maxVal) * 100) : null;

  return (
    <div className="flex flex-col gap-3">
      {(primaryLabel || secondaryLabel || marker) && (
        <div className="flex flex-wrap items-center gap-3">
          {primaryLabel && (
            <span className="caption-style text-subtle flex items-center gap-1.5">
              <span aria-hidden className={cn("size-2 rounded-[2px]", primaryClass)} />
              {primaryLabel}
            </span>
          )}
          {secondaryLabel && (
            <span className="caption-style text-subtle flex items-center gap-1.5">
              <span aria-hidden className={cn("size-2 rounded-[2px]", secondaryClass)} />
              {secondaryLabel}
            </span>
          )}
          {marker && (
            <span className="caption-style text-danger flex items-center gap-1.5">
              <span aria-hidden className="bg-danger/70 h-2.5 w-[2px]" />
              {marker.label}
            </span>
          )}
        </div>
      )}
      <div className="flex flex-col gap-2.5">
        {rows.map((row) => {
          const primaryPct = row.primary > 0 ? Math.max((row.primary / maxVal) * 100, 2) : 0;
          const secondaryPct =
            row.secondary !== null && row.secondary !== undefined && row.secondary > 0
              ? Math.max((row.secondary / maxVal) * 100, 2)
              : 0;
          return (
            <div key={row.id} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="ui-style text-foreground truncate">{row.label}</span>
                <span className="caption-style text-subtle shrink-0 tabular-nums">
                  {row.primaryText}
                  {row.secondaryText ? ` · ${row.secondaryText}` : ""}
                  {row.meta ? ` · ${row.meta}` : ""}
                </span>
              </div>
              <div className="relative flex flex-col gap-1">
                {markerPct !== null && (
                  <span
                    aria-hidden
                    className="bg-danger/60 pointer-events-none absolute inset-y-0 z-10 w-[1.5px]"
                    style={{ left: `${markerPct}%` }}
                  />
                )}
                <div className="bg-track h-2 w-full overflow-hidden rounded-full">
                  {primaryPct > 0 && (
                    <div className={cn("h-full rounded-full", primaryClass)} style={{ width: `${Math.min(100, primaryPct)}%` }} />
                  )}
                </div>
                {row.secondary !== undefined && (
                  <div className="bg-track/60 h-1.5 w-full overflow-hidden rounded-full">
                    {secondaryPct > 0 && (
                      <div
                        className={cn("h-full rounded-full", secondaryClass)}
                        style={{ width: `${Math.min(100, secondaryPct)}%` }}
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export type OutcomeSegment = {
  id: string;
  label: string;
  value: number;
  colorClass: string;
};

export function OutcomeStrip({ segments }: { segments: OutcomeSegment[] }) {
  const total = segments.reduce((sum, item) => sum + item.value, 0);
  if (total === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="bg-track flex h-2 w-full overflow-hidden rounded-full">
        {segments.map((segment) =>
          segment.value > 0 ? (
            <div
              key={segment.id}
              className={cn("h-full", segment.colorClass)}
              style={{ width: `${(segment.value / total) * 100}%` }}
              title={`${segment.label}: ${segment.value}`}
            />
          ) : null,
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {segments.map((segment) => (
          <span key={segment.id} className="caption-style text-subtle flex items-center gap-1.5 tabular-nums">
            <span aria-hidden className={cn("size-2 rounded-full", segment.colorClass)} />
            {segment.label} {segment.value}
          </span>
        ))}
      </div>
    </div>
  );
}
