import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { fullContext, resolveScopeInDb, type ContextScope, type ContextSection } from "@/lib/crm/full-context";
import { meetingsInDb, type BriefableMeeting } from "@/lib/crm/meeting-brief-store";
import { taskPrepareSettings } from "@/lib/crm/task-prepare";
import type { UserActor } from "@/lib/crm/types";
import { mailFullWhen } from "@/lib/mail/format";

const UPCOMING_DAYS = 366;

export type RunRecords = { companyId: string | null; contactId: string | null; about?: string[] };

function scopeOf(records: RunRecords): ContextScope {
  return {
    companyIds: records.companyId ? [records.companyId] : [],
    contactIds: records.contactId ? [records.contactId] : [],
    opportunityIds: [],
  };
}

async function upcomingMeetings(actor: UserActor, scope: ContextScope, now: Date) {
  return withActor(actor, async (db) => {
    const resolved = await resolveScopeInDb(db, actor, scope);
    const addresses = new Set(resolved.addresses);
    const linked = new Set(
      (
        await db.query<{ id: string }>(
          `select id from crm.calendar_events
           where user_id = $1 and starts_at >= $2 and (contact_ids && $3::uuid[] or company_ids && $4::uuid[])`,
          [actor.userId, now.toISOString(), resolved.contactIds, resolved.companyIds],
        )
      ).rows.map((row) => row.id),
    );
    const found = await meetingsInDb(db, actor, { from: now, to: new Date(now.getTime() + UPCOMING_DAYS * 86_400_000) }, false);
    const chosen = new Map<string, BriefableMeeting>();
    for (const meeting of found) {
      if (!linked.has(meeting.id) && !meeting.guests.some((guest) => !guest.declined && addresses.has(guest.email.toLowerCase()))) continue;
      const known = chosen.get(meeting.key);
      if (!known || (meeting.ready && !known.ready)) chosen.set(meeting.key, meeting);
    }
    return [...chosen.values()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  });
}

async function briefsSection(actor: UserActor, scope: ContextScope, now: Date): Promise<ContextSection> {
  const meetings = await upcomingMeetings(actor, scope, now);
  if (meetings.length === 0) return { title: "", items: [] };
  const automatic = (await taskPrepareSettings(actor)).prepareEachMorning;
  const name = actor.fullName || actor.email;
  return {
    title: automatic
      ? `${name}'s upcoming meetings with them, and whether each has a meeting brief. Orbit writes a brief on its own in the 45 minutes before a meeting, so a later meeting with no brief yet is normal`
      : `${name}'s upcoming meetings with them, and whether each has a meeting brief. ${name} has turned off automatic briefs, so a meeting only gets one when they prepare it`,
    items: meetings.map((meeting) => {
      const guests = meeting.guests.filter((guest) => !guest.declined).map((guest) => guest.name || guest.email);
      return `${mailFullWhen(meeting.startsAt.toISOString())}: ${meeting.subject ?? "Untitled meeting"}${guests.length > 0 ? `, with ${guests.join(", ")}` : ""}. Brief: ${meeting.ready ? "ready" : "none yet"}`;
    }),
  };
}

export function retryWhenUnavailable(error: unknown) {
  return error instanceof CrmError && error.code === "unavailable" ? new CrmError(error.code, error.message, error.status, { ...error.details, retry: true }) : error;
}

export async function runRecordSections(actor: UserActor, records: RunRecords, options: { deadline: number; fetchImpl?: typeof fetch; now?: Date }): Promise<ContextSection[]> {
  if (!records.companyId && !records.contactId) return [];
  const scope = scopeOf(records);
  const sections = await fullContext(actor, scope, options).catch((error) => {
    throw retryWhenUnavailable(error);
  });
  const briefs = await briefsSection(actor, scope, options.now ?? new Date());
  const about = { title: "The record this run is about", items: records.about ?? [] };
  return [about, ...sections, briefs].filter((section) => section.items.length > 0);
}
