"use client";

import { useState, type ComponentType, type SVGProps } from "react";
import Button from "@/components/_ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/_ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/_ui/select";
import {
  DEFAULT_TIME,
  TIME_OPTIONS,
  WEEKDAY_LABELS,
  currentTimeValue,
  formatDateLabel,
  formatDateTimeLabel,
  joinDateTime,
  monthGrid,
  monthLabel,
  nextQuarterHour,
  parseDateValue,
  quickDates,
  splitDateTime,
  todayValue,
} from "@/lib/date-input";
import { cn } from "@/lib/utils";
import CalendarIcon from "@/public/assets/images/_common/calendar.svg";
import ChevronLeftIcon from "@/public/assets/images/_common/chevron-left.svg";
import ChevronRightIcon from "@/public/assets/images/_common/chevron-right.svg";

type PickerProps = {
  id: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  min?: string;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  "aria-label"?: string;
};

export function DatePicker(props: PickerProps) {
  return <PickerField {...props} withTime={false} />;
}

export function DateTimePicker(props: PickerProps) {
  return <PickerField {...props} withTime />;
}

export function DueDatePicker(props: PickerProps) {
  return <PickerField {...props} withTime optionalTime />;
}

const NO_TIME = "none";

function PickerField({
  id,
  name,
  value,
  defaultValue = "",
  onChange,
  placeholder,
  disabled,
  min,
  icon: Icon = CalendarIcon,
  onOpenChange,
  className,
  withTime,
  optionalTime = false,
  ...aria
}: PickerProps & { withTime: boolean; optionalTime?: boolean }) {
  const [inner, setInner] = useState(defaultValue);
  const current = value ?? inner;
  const [open, setOpen] = useState(false);
  const parts = withTime ? splitDateTime(current) : null;
  const dayOnly = optionalTime && !parts && parseDateValue(current) ? current : null;
  const selectedDate = withTime ? (parts?.date ?? dayOnly) : parseDateValue(current) ? current : null;
  const selectedTime = parts?.time ?? (optionalTime ? NO_TIME : DEFAULT_TIME);
  const [view, setView] = useState(() => monthOf(selectedDate));

  function commit(next: string) {
    if (value === undefined) setInner(next);
    onChange?.(next);
  }

  function pickDate(date: string) {
    if (!withTime || (optionalTime && !parts)) {
      commit(date);
      if (!withTime) setOpen(false);
      return;
    }
    const today = todayValue();
    const time =
      parts?.time ?? (date === today && DEFAULT_TIME <= currentTimeValue() ? (nextQuarterHour() ?? "23:45") : DEFAULT_TIME);
    commit(joinDateTime(date, time));
  }

  const label = selectedDate
    ? withTime && parts
      ? formatDateTimeLabel(current)
      : formatDateLabel(selectedDate)
    : (placeholder ?? (withTime ? "Pick a date and time" : "Pick a date"));
  const today = todayValue();

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setView(monthOf(selectedDate));
        setOpen(next);
        onOpenChange?.(next);
      }}
    >
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          data-invalid={aria["aria-invalid"] ? true : undefined}
          aria-describedby={aria["aria-describedby"]}
          aria-label={aria["aria-label"]}
          className={cn(
            "border-transparent bg-surface-field text-foreground hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-ring/60 ease-power3-out flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-3 text-left text-[14px] leading-none outline-none transition-[background-color,box-shadow] duration-150 disabled:cursor-not-allowed disabled:opacity-50 data-[invalid=true]:border-danger",
            className,
          )}
        >
          <Icon aria-hidden className="text-soft size-4 shrink-0" />
          <span className={cn("min-w-0 flex-1 truncate", !selectedDate && "text-subtle")}>{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[18.5em] p-3">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-1.5">
            {quickDates().map((quick) => (
              <Button
                key={quick.label}
                variant={selectedDate === quick.value ? "muted" : "subtle"}
                size="sm"
                type="button"
                disabled={min !== undefined && quick.value < min}
                onClick={() => pickDate(quick.value)}
              >
                {quick.label}
              </Button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              aria-label="Previous month"
              onClick={() => setView((month) => shiftMonth(month, -1))}
            >
              <ChevronLeftIcon aria-hidden className="size-3" />
            </Button>
            <span className="text-[14px] leading-5 font-medium" aria-live="polite">
              {monthLabel(view.year, view.month)}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              aria-label="Next month"
              onClick={() => setView((month) => shiftMonth(month, 1))}
            >
              <ChevronRightIcon aria-hidden className="size-3" />
            </Button>
          </div>
          <div className="grid grid-cols-7 gap-y-1 text-center">
            {WEEKDAY_LABELS.map((day) => (
              <span key={day} aria-hidden className="caption-style text-subtle py-1">
                {day}
              </span>
            ))}
            {monthGrid(view.year, view.month).flat().map((day) => {
              const selected = day.value === selectedDate;
              const blocked = min !== undefined && day.value < min;
              return (
                <button
                  key={day.value}
                  type="button"
                  aria-label={formatDateLabel(day.value)}
                  aria-pressed={selected}
                  disabled={blocked}
                  onClick={() => pickDate(day.value)}
                  className={cn(
                    "ease-power3-out mx-auto disabled:cursor-not-allowed disabled:opacity-30 flex size-8 cursor-pointer items-center justify-center rounded-full text-[13px] tabular-nums outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60",
                    selected
                      ? "bg-primary text-primary-foreground"
                      : day.inMonth
                        ? "text-foreground enabled:hover:bg-white/8"
                        : "text-faint enabled:hover:bg-white/6",
                    !selected && day.value === today && "shadow-[inset_0px_0px_0px_1px_var(--line-strong)]",
                  )}
                >
                  {day.day}
                </button>
              );
            })}
          </div>
          {withTime && (
            <div className="flex items-center gap-3">
              <span className="caption-style text-subtle shrink-0">Time</span>
              <Select
                value={selectedTime}
                disabled={!selectedDate}
                onValueChange={(time) => selectedDate && commit(time === NO_TIME ? selectedDate : joinDateTime(selectedDate, time))}
              >
                <SelectTrigger aria-label="Time" className="h-8">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="max-h-64">
                  {optionalTime && <SelectItem value={NO_TIME}>No time</SelectItem>}
                  {(TIME_OPTIONS.includes(selectedTime) || selectedTime === NO_TIME ? TIME_OPTIONS : [...TIME_OPTIONS, selectedTime].sort()).map(
                    (time) => (
                      <SelectItem key={time} value={time}>
                        {time}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={!current}
              onClick={() => {
                commit("");
                setOpen(false);
                onOpenChange?.(false);
              }}
            >
              Clear
            </Button>
            <Button variant="primary" size="sm" type="button" onClick={() => {
                setOpen(false);
                onOpenChange?.(false);
              }}
            >
              Done
            </Button>
          </div>
        </div>
      </PopoverContent>
      {name && <input type="hidden" name={name} value={current} />}
    </Popover>
  );
}

function monthOf(date: string | null) {
  const parsed = parseDateValue(date ?? todayValue()) ?? new Date();
  return { year: parsed.getFullYear(), month: parsed.getMonth() };
}

function shiftMonth(view: { year: number; month: number }, by: number) {
  const next = new Date(view.year, view.month + by, 1);
  return { year: next.getFullYear(), month: next.getMonth() };
}
