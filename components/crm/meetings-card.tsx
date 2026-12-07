import { buttonVariants } from "@/components/_ui/button";
import MeetingBriefPanel, { BriefButton } from "@/components/crm/meeting-brief-panel";
import DetailSection from "@/components/companies/detail/detail-section";
import { formatMeetingWhen } from "@/lib/companies";
import type { Meeting, MeetingsSummary } from "@/lib/crm/calendar";
import { cn } from "@/lib/utils";

const LINK = "underline decoration-white/35 underline-offset-[3px] hover:decoration-current";

function meetingTitle(meeting: Meeting) {
  return meeting.subject || "Untitled meeting";
}

function peopleLine(meeting: Meeting) {
  const parts = [];
  if (meeting.organizer) parts.push(`Organised by ${meeting.organizer.name ?? meeting.organizer.email}`);
  if (meeting.attendeeCount > 0) {
    parts.push(`${meeting.attendeeCount} ${meeting.attendeeCount === 1 ? "guest" : "guests"}`);
  }
  return parts.join(" · ");
}

function MeetingLinks({ meeting, upcoming }: { meeting: Meeting; upcoming: boolean }) {
  const join = upcoming ? meeting.joinUrl : null;
  if (!join && !meeting.webLink && !meeting.granolaActivityId) return null;
  return (
    <span className="caption-style text-soft flex flex-wrap items-center gap-x-3 gap-y-1">
      {join && (
        <a href={join} target="_blank" rel="noreferrer" className={LINK}>
          Join
        </a>
      )}
      {meeting.webLink && (
        <a href={meeting.webLink} target="_blank" rel="noreferrer" className={LINK}>
          Open in Outlook
        </a>
      )}
      {meeting.granolaActivityId && (
        <a href={`#activity-${meeting.granolaActivityId}`} className={LINK}>
          Notes
        </a>
      )}
    </span>
  );
}

function MeetingItem({ meeting, upcoming }: { meeting: Meeting; upcoming: boolean }) {
  const people = peopleLine(meeting);
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <span className="truncate text-[14px] leading-5">{meetingTitle(meeting)}</span>
      <span className="caption-style text-subtle">
        {formatMeetingWhen(meeting.startsAt, meeting.isAllDay)}
        {people ? ` · ${people}` : ""}
      </span>
      {meeting.brief && (
        <div className="flex py-1">
          <BriefButton meeting={{ id: meeting.brief.id, subject: meeting.subject, startsAt: meeting.startsAt, joinUrl: null }} />
        </div>
      )}
      <MeetingLinks meeting={meeting} upcoming={upcoming} />
    </li>
  );
}

function MeetingGroup({
  label,
  meetings,
  upcoming,
}: {
  label: string;
  meetings: Meeting[];
  upcoming: boolean;
}) {
  if (meetings.length === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      <span className="caption-style text-subtle">{label}</span>
      <ul className="flex flex-col gap-3">
        {meetings.map((meeting) => (
          <MeetingItem key={meeting.id} meeting={meeting} upcoming={upcoming} />
        ))}
      </ul>
    </div>
  );
}

export default function MeetingsCard({
  meetings,
  className,
}: {
  meetings: MeetingsSummary | null;
  className?: string;
}) {
  if (!meetings) return null;
  const [next, ...later] = meetings.upcoming;
  const brief = meetings.nextBrief ?? null;
  if (!next && meetings.recent.length === 0 && !meetings.scopeMissing) return null;

  return (
    <DetailSection title="Meetings" className={className}>
      {meetings.scopeMissing && (
        <p className="caption-style text-subtle flex flex-wrap items-center gap-2">
          <a
            href="/api/microsoft/connect"
            className={buttonVariants({ variant: "secondary", size: "sm" })}
          >
            Reconnect Microsoft to see meetings
          </a>
        </p>
      )}
      {next && (
        <div className={cn("flex flex-col", brief ? "gap-3.5" : "gap-1")}>
          <div className="flex flex-col gap-1">
            <p className="text-[14px] leading-5">
              <span className="text-subtle">Next: </span>
              {formatMeetingWhen(next.startsAt, next.isAllDay)} · {meetingTitle(next)}
              {next.joinUrl && !brief && (
                <>
                  {" ("}
                  <a href={next.joinUrl} target="_blank" rel="noreferrer" className={LINK}>
                    Join
                  </a>
                  {")"}
                </>
              )}
            </p>
            {peopleLine(next) && (
              <span className="caption-style text-subtle">{peopleLine(next)}</span>
            )}
          </div>
          {brief && (
            <div className="flex flex-wrap items-center gap-2 [@media(pointer:coarse)]:gap-4">
              <BriefButton meeting={{ id: brief.id, subject: next.subject, startsAt: next.startsAt, joinUrl: next.joinUrl }} />
              {next.joinUrl && (
                <a href={next.joinUrl} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "hit")}>
                  Join
                </a>
              )}
            </div>
          )}
          <MeetingLinks meeting={{ ...next, joinUrl: null }} upcoming={false} />
        </div>
      )}
      <MeetingGroup label="Upcoming" meetings={later} upcoming />
      <MeetingGroup label="Recent" meetings={meetings.recent} upcoming={false} />
      {(brief || meetings.recent.some((meeting) => meeting.brief)) && <MeetingBriefPanel />}
    </DetailSection>
  );
}
