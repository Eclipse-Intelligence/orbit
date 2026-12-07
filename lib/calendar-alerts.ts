import { sendAlert } from "@/lib/alerts";
import { memberActor } from "@/lib/crm/conversations";
import { withActor } from "@/lib/crm/context";
import { readyBriefsInDb } from "@/lib/crm/meeting-brief-store";
import type { UserActor } from "@/lib/crm/types";
import { alertLink } from "@/lib/crm/workspaces";
import { query } from "@/lib/db/pool";
import { briefHref } from "@/lib/meeting-brief";
import type { PushSender } from "@/lib/push";
import { appTimeZone } from "@/lib/time";

type EventRow = {
  subject: string | null;
  starts_at: Date | string;
  ends_at: Date | string | null;
  location: string | null;
  online_meeting_url: string | null;
  ical_uid: string | null;
  provider_event_id: string | null;
  id: string;
  workspace_id: string;
};

function time(value: Date | string) {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: appTimeZone() }).format(new Date(value));
}

function eventAlertKey(event: { ical_uid: string | null; provider_event_id: string | null; starts_at: Date | string }) {
  return `cal:${event.ical_uid ?? event.provider_event_id ?? "event"}:${new Date(event.starts_at).toISOString().slice(0, 16)}`;
}

export function startsIn(start: Date | string, now: number) {
  const minutes = Math.round((new Date(start).getTime() - now) / 60_000);
  if (minutes <= 0) return "is starting now";
  return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export async function calendarAlerts(actor: UserActor, options: { now?: number; send?: PushSender } = {}) {
  const now = options.now ?? Date.now();
  const { minutes, events, briefs } = await withActor(actor, async (db) => {
    const pref = await db.query<{ notify_calendar_minutes: number | null }>(
      "select notify_calendar_minutes from crm.mail_preferences where user_id = $1 order by updated_at desc limit 1",
      [actor.userId],
    );
    const minutes = pref.rows.length ? pref.rows[0].notify_calendar_minutes : 10;
    if (minutes === null) return { minutes, events: [] as EventRow[], briefs: new Set<string>() };
    const result = await db.query<EventRow>(
      `select e.id, e.workspace_id, e.subject, e.starts_at, e.ends_at, e.location, coalesce(e.online_meeting_url, l.join_url) as online_meeting_url,
              e.ical_uid, e.provider_event_id
       from crm.calendar_events e
       left join crm.calendar_event_links l on l.event_id = e.id
       where e.user_id = $1 and not e.is_cancelled and not e.is_all_day and e.task_id is null and e.reminder_id is null
         and e.starts_at > $2::timestamptz - interval '2 minutes'
         and e.starts_at <= $2::timestamptz + make_interval(mins => $3)
       order by e.starts_at
       limit 20`,
      [actor.userId, new Date(now).toISOString(), minutes],
    );
    return { minutes, events: result.rows, briefs: await readyBriefsInDb(db, actor, result.rows.map((row) => row.id)) };
  });
  if (minutes === null) return { sent: 0 };
  const seen = new Set<string>();
  let sent = 0;
  for (const event of [...events].sort((a, b) => Number(briefs.has(b.id)) - Number(briefs.has(a.id)))) {
    const key = eventAlertKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    const hasBrief = briefs.has(event.id);
    const place = hasBrief ? "Tap for the brief" : event.online_meeting_url ? "Tap to join" : event.location?.trim() || null;
    const result = await sendAlert(
      actor,
      {
        key,
        title: `${event.subject?.trim() || "Meeting"} ${startsIn(event.starts_at, now)}`,
        body: [`${time(event.starts_at)}${event.ends_at ? ` to ${time(event.ends_at)}` : ""}`, place].filter(Boolean).join(" · "),
        url: hasBrief ? await alertLink({ ...actor, workspaceId: event.workspace_id }, briefHref(event.id, event.starts_at)) : (event.online_meeting_url ?? "/calendar"),
        tag: key,
      },
      { send: options.send },
    );
    sent += result.sent;
  }
  return { sent };
}

export async function processAllCalendarAlerts(deadline: number) {
  const members = await query<Parameters<typeof memberActor>[0]>("select * from private.calendar_alert_members()");
  let sent = 0;
  const done = new Set<string>();
  for (const row of members.rows) {
    if (Date.now() > deadline) break;
    if (done.has(row.user_id)) continue;
    done.add(row.user_id);
    sent += (await calendarAlerts(memberActor(row)).catch((error) => {
      console.error("Calendar alert failed", error);
      return { sent: 0 };
    })).sent;
  }
  return { users: done.size, sent };
}
