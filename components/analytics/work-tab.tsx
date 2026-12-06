import Link from "next/link";
import {
  ColumnBarChart,
  HorizontalComparisonBars,
  KpiCard,
  Panel,
} from "@/components/analytics/charts";
import { formatCountDelta, formatPercent } from "@/lib/analytics/format";
import type { WorkAnalytics } from "@/lib/analytics/types";
import { appTimeZone } from "@/lib/time";
import { cn } from "@/lib/utils";

export default function WorkTab({ data }: { data: WorkAnalytics }) {
  const tasksDelta = formatCountDelta(data.tasks.completedInPeriod, data.tasks.previousCompleted);
  const meetingsDelta =
    data.meetings.previousCount === null ? null : formatCountDelta(data.meetings.count, data.meetings.previousCount);
  const meetingsNote = data.meetings.lastThirtyDaysOnly ? " Meetings cover the last 30 days only." : "";
  const viewsNote = data.booking.viewsSince
    ? ` Views and conversion start on ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: appTimeZone() }).format(new Date(data.booking.viewsSince))}.`
    : "";
  const bookingsDelta = formatCountDelta(data.booking.bookings, data.booking.previousBookings);

  const trendPoints = data.trend.map((point) => ({
    key: point.key,
    label: point.label,
    primary: point.tasksCompleted,
    secondary: point.meetings,
    title: `${point.label}: ${point.tasksCompleted} ${point.tasksCompleted === 1 ? "task" : "tasks"} completed, ${point.meetings} ${point.meetings === 1 ? "meeting" : "meetings"}`,
  }));

  const meetingSourceRows = data.meetings.sources.map((row) => ({
    id: row.source,
    label: row.label,
    primary: row.count,
    primaryText: row.count.toLocaleString("en-GB"),
  }));

  const hoursLabel =
    data.meetings.totalHours === 0
      ? "0h scheduled"
      : `${data.meetings.totalHours < 10 ? data.meetings.totalHours.toFixed(1) : Math.round(data.meetings.totalHours)}h total`;

  const crmLinkedDetail =
    data.meetings.crmLinkedCount > 0
      ? `${hoursLabel} · ${data.meetings.crmLinkedCount} linked to CRM`
      : hoursLabel;

  const taskDetail =
    data.tasks.overdueCount > 0
      ? `${data.tasks.openCount} open · ${data.tasks.overdueCount} overdue`
      : `${data.tasks.openCount} open`;

  const onTimeDetail =
    data.tasks.dueTrackedCompleted > 0
      ? `${data.tasks.onTimeCount} of ${data.tasks.dueTrackedCompleted} with a due date`
      : "No completed tasks had due dates";

  const bookingDetail = !data.booking.exists
    ? "No booking page set up"
    : !data.booking.enabled
      ? "Booking page paused"
      : `${data.booking.views.toLocaleString("en-GB")} ${data.booking.views === 1 ? "view" : "views"} · ${data.booking.uniqueVisitors.toLocaleString("en-GB")} unique`;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={`Tasks completed (${data.scope.rangeLabel.toLowerCase()})`}
          value={data.tasks.completedInPeriod.toLocaleString("en-GB")}
          detail={taskDetail}
          delta={tasksDelta}
          tone={data.tasks.overdueCount > 0 ? "warning" : "default"}
        />
        <KpiCard
          label="On-time rate"
          value={formatPercent(data.tasks.onTimeRate)}
          detail={onTimeDetail}
          tone={
            data.tasks.onTimeRate !== null
              ? data.tasks.onTimeRate >= 0.8
                ? "success"
                : data.tasks.onTimeRate < 0.5
                  ? "danger"
                  : "default"
              : "default"
          }
        />
        <KpiCard
          label={data.meetings.lastThirtyDaysOnly ? "Meetings (last 30 days)" : "Meetings"}
          value={data.meetings.count.toLocaleString("en-GB")}
          detail={crmLinkedDetail}
          delta={meetingsDelta}
        />
        <KpiCard
          label="Booking page bookings"
          value={data.booking.bookings.toLocaleString("en-GB")}
          detail={
            data.booking.conversionRate !== null
              ? `${formatPercent(data.booking.conversionRate)} conversion · ${bookingDetail}`
              : bookingDetail
          }
          delta={bookingsDelta}
          tone={data.booking.bookings > 0 ? "success" : "default"}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Tasks and meetings over time"
          caption={`Private to you. Completed tasks and meetings in ${data.scope.rangeLabel.toLowerCase()}.${meetingsNote}`}
          trailing={
            <div className="flex items-center gap-3">
              <Link href="/tasks" className="caption-style text-subtle hover:text-foreground transition-colors">
                Open tasks
              </Link>
              <Link href="/calendar" className="caption-style text-subtle hover:text-foreground transition-colors">
                Calendar
              </Link>
            </div>
          }
        >
          <ColumnBarChart
            points={trendPoints}
            primaryLabel="Tasks completed"
            secondaryLabel="Meetings"
            primaryClass="bg-primary"
            secondaryClass="bg-trend"
            ariaLabel="Tasks completed and meetings over time"
            emptyLabel="No completed tasks or meetings in this period."
          />
        </Panel>

        <Panel
          title="Meetings by source"
          caption={`Each meeting counts once. Hidden calendars and events that list nobody else are left out.${meetingsNote}`}
        >
          <HorizontalComparisonBars
            rows={meetingSourceRows}
            primaryLabel="Meetings"
            primaryClass="bg-trend"
            emptyLabel="No meetings recorded in this period."
          />
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Tasks by priority"
          caption={`${data.tasks.createdInPeriod.toLocaleString("en-GB")} ${data.tasks.createdInPeriod === 1 ? "task" : "tasks"} created in ${data.scope.rangeLabel.toLowerCase()}.`}
        >
          {data.tasks.priorities.length === 0 ? (
            <p className="caption-style text-subtle py-4 text-center">No tasks in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-border border-b">
                    <th className="caption-style text-subtle py-2 pr-3 font-medium">Priority</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Open</th>
                    <th className="caption-style text-subtle px-2 py-2 text-right font-medium">Overdue</th>
                    <th className="caption-style text-subtle py-2 pl-2 text-right font-medium">Completed</th>
                  </tr>
                </thead>
                <tbody className="divide-border divide-y">
                  {data.tasks.priorities.map((row) => (
                    <tr key={row.priority}>
                      <td className="ui-style text-foreground py-2 pr-3 font-medium">{row.label}</td>
                      <td className="ui-style text-subtle px-2 py-2 text-right tabular-nums">
                        {row.open.toLocaleString("en-GB")}
                      </td>
                      <td
                        className={cn(
                          "ui-style px-2 py-2 text-right tabular-nums",
                          row.overdue > 0 ? "text-danger font-medium" : "text-faint",
                        )}
                      >
                        {row.overdue.toLocaleString("en-GB")}
                      </td>
                      <td className="ui-style text-foreground py-2 pl-2 text-right tabular-nums">
                        {row.completedInPeriod.toLocaleString("en-GB")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title="Booking page"
          trailing={
            <Link
              href="/settings/booking-page"
              className="caption-style text-subtle hover:text-foreground transition-colors"
            >
              {data.booking.exists ? "Settings" : "Set up"}
            </Link>
          }
          caption={`Views leave out bots and anyone signed in to Orbit. Conversion is bookings made on the page, not in proposals, per unique daily visitor.${viewsNote}`}
        >
          {!data.booking.exists ? (
            <p className="caption-style text-subtle py-4 text-center">
              Set up a booking page to track public views and booking conversion.
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="ui-style text-foreground truncate font-medium">
                    {data.booking.title || `/${data.booking.slug}`}
                  </p>
                  {data.booking.slug && (
                    <Link
                      href={`/book/${data.booking.slug}`}
                      className="caption-style text-subtle hover:text-foreground transition-colors"
                    >
                      /book/{data.booking.slug}
                    </Link>
                  )}
                </div>
                <span
                  className={cn(
                    "caption-style rounded-full px-2 py-0.5 font-medium",
                    data.booking.enabled ? "bg-trend/15 text-trend" : "bg-surface-hover text-subtle",
                  )}
                >
                  {data.booking.enabled ? "Live" : "Paused"}
                </span>
              </div>

              <div className="border-border grid grid-cols-2 gap-3 border-t pt-3 sm:grid-cols-4">
                <div className="flex flex-col gap-0.5">
                  <span className="caption-style text-subtle">Views</span>
                  <span className="ui-style text-foreground font-medium tabular-nums">
                    {data.booking.views.toLocaleString("en-GB")}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="caption-style text-subtle">Unique visitors</span>
                  <span className="ui-style text-foreground font-medium tabular-nums">
                    {data.booking.uniqueVisitors.toLocaleString("en-GB")}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="caption-style text-subtle">Bookings</span>
                  <span className="ui-style text-foreground font-medium tabular-nums">
                    {data.booking.bookings.toLocaleString("en-GB")}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="caption-style text-subtle">Conversion</span>
                  <span className="ui-style text-foreground font-medium tabular-nums">
                    {formatPercent(data.booking.conversionRate)}
                  </span>
                </div>
              </div>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
