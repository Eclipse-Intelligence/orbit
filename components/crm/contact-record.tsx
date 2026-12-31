"use client";

import RecordTasks from "@/components/crm/record-tasks";
import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import Button, { buttonVariants } from "@/components/_ui/button";
import { ConnectionMark, EntityChip, Monogram } from "@/components/beautifui/record-marks";
import DetailSection from "@/components/companies/detail/detail-section";
import ContactActivities from "@/components/crm/contact-activities";
import ContactEditor from "@/components/crm/contact-editor";
import FindDetailButton, { FindNote } from "@/components/crm/find-detail";
import CheckEmailButton from "@/components/crm/check-email";
import { contactRecipient } from "@/lib/crm/personalise";
import InviteDialog, { InviteNotice } from "@/components/crm/invite-dialog";
import MeetingsCard from "@/components/crm/meetings-card";
import CompanyColleagues from "@/components/crm/company-colleagues";
import ProposalsCard from "@/components/proposals/proposals-card";
import type { DocumentSummary } from "@/lib/proposals/documents";
import type { Relationship } from "@/lib/crm/relationship-score";
import { useQuickAddRecord } from "@/components/crm/quick-add";
import MergeRecordMenu from "@/components/crm/merge-record";
import type { WorkspaceRef } from "@/lib/crm/workspaces";
import RecordLayout from "@/components/crm/record-layout";
import { CallLink, DetailList } from "@/components/crm/record-form";
import SectionHeader from "@/components/crm/section-header";
import RecordNotes from "@/components/docs/record-notes";
import RunWorkflowButton from "@/components/workflows/run-workflow-button";
import RecordSequence from "@/components/shortcuts/record-sequence";
import InlineField from "@/components/crm/inline-field";
import { RelationshipError, RelationshipSelect, RelationshipSource, useRelationshipPicker } from "@/components/crm/relationship-picker";
import { patchContactAction } from "@/app/(crm)/records";
import ExternalIcon from "@/public/assets/images/booking/external.svg";
import RecordTags from "@/components/crm/tags";
import type { Viewer } from "@/components/crm/viewer";
import type { MeetingsSummary } from "@/lib/crm/calendar";
import type { InviteSetup } from "@/lib/crm/invites";
import type { ContactLookups } from "@/lib/enrichment/contacts";
import type { EmailCheck } from "@/lib/enrichment/email-check";
import type { EnrichmentAvailability } from "@/lib/enrichment/settings";
import { companyHref } from "@/lib/crm/hrefs";
import type {
  Activity,
  CallInsight,
  Company,
  Contact,
  ContactWrite,
  EmailRead,
  Member,
  TagCount,
  Task,
} from "@/lib/crm/types";
import { teamsCallUrl } from "@/lib/phone";
import CampaignLines from "@/components/campaigns/campaign-lines";
import { DoNotContactDialog, DoNotContactStatus } from "@/components/campaigns/do-not-contact";
import { DropdownMenuItem } from "@/components/_ui/dropdown-menu";
import type { DoNotContact } from "@/lib/campaigns/suppression";
import type { CampaignLine, CampaignTimelineRow } from "@/lib/campaigns/threads";
import type { MetaTrailStep } from "@/lib/crm/meta-outcomes";
import CalendarIcon from "@/public/assets/images/_common/calendar.svg";
import PhoneIcon from "@/public/assets/images/_common/phone.svg";

export default function ContactRecord({
  viewer,
  contact,
  companies,
  members,
  mailboxConnected,
  activities,
  insights,
  reads = {},
  metaTrails = {},
  campaignLines = [],
  campaignRows = [],
  doNotContact = null,
  blockLine = null,
  sendCaution = null,
  canSetDoNotContact = false,
  meetings,
  tasks,
  tags,
  invite,
  enrichment,
  workflows = [],
  proposals = [],
  relationship,
  moveTargets = [],
  colleagues = [],
}: {
  viewer: Viewer;
  contact: Contact;
  companies: Pick<Company, "id" | "name">[];
  members: Member[];
  mailboxConnected: boolean;
  activities: Activity[];
  insights: Record<string, CallInsight>;
  reads?: Record<string, EmailRead>;
  metaTrails?: Record<string, MetaTrailStep[]>;
  campaignLines?: CampaignLine[];
  campaignRows?: CampaignTimelineRow[];
  doNotContact?: DoNotContact | null;
  blockLine?: string | null;
  sendCaution?: string | null;
  canSetDoNotContact?: boolean;
  meetings: MeetingsSummary | null;
  tasks: Task[];
  tags: TagCount[];
  invite: InviteSetup;
  enrichment: {
    available: EnrichmentAvailability;
    lookups: ContactLookups[string];
    canCheckEmail?: boolean;
    emailCheck?: EmailCheck | null;
  };
  workflows?: { id: string; name: string }[];
  proposals?: DocumentSummary[];
  relationship?: Relationship;
  moveTargets?: WorkspaceRef[];
  colleagues?: Pick<Contact, "id" | "name" | "jobTitle" | "email">[];
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [fresh, setFresh] = useState<Contact | null>(null);
  const [invitingAt, setInvitingAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [blocking, setBlocking] = useState(false);
  const clearNotice = useCallback(() => setNotice(null), []);
  const shown =
    fresh && fresh.id === contact.id && fresh.updatedAt > contact.updatedAt
      ? fresh
      : contact;
  const callUrl = teamsCallUrl(shown.phone);
  const owner = members.find((member) => member.id === shown.ownerId);
  const picker = useRelationshipPicker("contact", contact.id);

  async function patch(input: ContactWrite) {
    const result = await patchContactAction(shown.id, input);
    if (result.error || !result.contact) return result.error ?? "That didn't save. Try again.";
    setFresh(result.contact);
    router.refresh();
    return null;
  }
  useQuickAddRecord({
    type: "contact",
    id: shown.id,
    name: shown.name,
    company:
      shown.companyId && shown.companyName
        ? { id: shown.companyId, name: shown.companyName }
        : null,
  });

  const saved = useCallback(
    (next: Contact | undefined) => {
      if (next) setFresh(next);
      setEditing(false);
      router.refresh();
    },
    [router],
  );

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <RecordSequence />
      <SectionHeader
        title={shown.name}
        viewer={viewer}
        list="contacts"
        action={
          <div className="flex items-center gap-1">
            <RunWorkflowButton object="contact" recordId={shown.id} workflows={workflows} />
            {!shown.archivedAt && (
              <MergeRecordMenu
                kind="contact"
                id={shown.id}
                name={shown.name}
                moveTargets={moveTargets}
                workspaceName={viewer.workspaceName}
                extraItems={
                  canSetDoNotContact && !doNotContact && (shown.email || shown.linkedinUrl) ? (
                    <DropdownMenuItem onSelect={() => setBlocking(true)} className="text-danger">
                      Do not contact…
                    </DropdownMenuItem>
                  ) : null
                }
              />
            )}
            <span
              title={
                shown.email
                  ? undefined
                  : "Add an email address to invite"
              }
            >
              <Button
                variant="secondary"
                size="icon"
                aria-label="Invite to a meeting"
                title={shown.email ? "Invite to a meeting (I)" : undefined}
                disabled={!shown.email}
                data-shortcut="invite"
                onClick={() => setInvitingAt(Date.now())}
              >
                <CalendarIcon aria-hidden className="size-3.5" />
              </Button>
            </span>
            {callUrl && (
              <a
                href={callUrl}
                data-shortcut="call"
                title="Call in Teams (⇧C)"
                className={buttonVariants({ variant: "secondary", size: "sm" })}
              >
                <PhoneIcon aria-hidden className="size-3" />
                Call in Teams
              </a>
            )}
            {!editing && (
              <Button
                variant="primary"
                size="sm"
                data-shortcut="edit"
                title="Edit (E)"
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
            )}
          </div>
        }
      />
      {shown.email && (
        <InviteDialog
          open={invitingAt !== null}
          onOpenChange={(open) => !open && setInvitingAt(null)}
          setup={invite}
          prefill={{
            guests: [
              {
                email: shown.email,
                name: shown.name,
                contactId: shown.id,
                company: shown.companyName,
              },
            ],
          }}
          now={invitingAt ?? 0}
          onSent={setNotice}
        />
      )}
      <InviteNotice message={notice} onDone={clearNotice} />
      <RecordLayout
        activityCount={activities.length}
        summary={
            <div className="flex items-start gap-3 p-5 shadow-[inset_0_-1px_0_var(--border)]">
              <Monogram
                name={shown.name}
                className="size-[50px] rounded-full text-[18px]"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
                <h2 className="truncate leading-6">{shown.name}</h2>
                {(shown.jobTitle || shown.companyName) && (
                  <div className="caption-style text-subtle flex flex-wrap items-center gap-1.5">
                    {shown.jobTitle && <span>{shown.jobTitle}</span>}
                    {shown.jobTitle && shown.companyName && <span>at</span>}
                    {shown.companyName && (
                      <EntityChip
                        name={shown.companyName}
                        href={
                          shown.companyId
                            ? companyHref(shown.companyId)
                            : undefined
                        }
                      />
                    )}
                  </div>
                )}
                <CampaignLines lines={campaignLines} />
                {doNotContact && <DoNotContactStatus status={doNotContact} target={{ contactId: shown.id }} canLift={canSetDoNotContact} />}
                {!doNotContact && blockLine && <span className="caption-style text-subtle">{blockLine}</span>}
                {relationship && (
                  <span className="flex flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <ConnectionMark relationship={relationship} className="text-soft" />
                      <RelationshipSelect
                        relationship={relationship}
                        pending={picker.pending}
                        disabled={Boolean(shown.archivedAt)}
                        onChange={picker.change}
                        className="h-7"
                      />
                    </span>
                    {(!relationship.override || relationship.override.reason) && (
                      <span className="caption-style text-subtle leading-[1.45]">{relationship.reason}</span>
                    )}
                    <RelationshipSource relationship={relationship} viewerId={viewer.id} />
                    <RelationshipError error={picker.error} />
                  </span>
                )}
                <RecordTags
                  kind="contact"
                  id={shown.id}
                  tags={shown.tags}
                  suggestions={tags}
                />
              </div>
            </div>
        }
        details={
          <>
            {editing ? (
              <ContactEditor
                key={shown.id}
                editing={shown}
                companies={companies}
                members={members}
                onSaved={saved}
                onCancel={() => setEditing(false)}
              />
            ) : (
              <DetailSection title="Details" className="gap-5 shadow-none">
                <DetailList>
                  <InlineField
                    label="Phone"
                    value={shown.phone ?? ""}
                    accessory={
                      shown.phone ? (
                        <CallLink phone={shown.phone} />
                      ) : enrichment.available.phone ? (
                        <FindDetailButton contactId={shown.id} field="phone" lookup={enrichment.lookups?.phone} variant="text" />
                      ) : null
                    }
                    note={<FindNote contactId={shown.id} field="phone" />}
                    onSave={(value) => patch({ phone: value || null })}
                  />
                  <InlineField
                    label="Email"
                    value={shown.email ?? ""}
                    accessory={
                      shown.email ? (
                        enrichment.canCheckEmail ? (
                          <CheckEmailButton contactId={shown.id} email={shown.email} check={enrichment.emailCheck ?? null} />
                        ) : null
                      ) : enrichment.available.email ? (
                        <FindDetailButton contactId={shown.id} field="email" lookup={enrichment.lookups?.email} variant="text" />
                      ) : null
                    }
                    note={<FindNote contactId={shown.id} field="email" />}
                    onSave={(value) => patch({ email: value || null })}
                  />
                  <InlineField
                    label="LinkedIn"
                    value={shown.linkedinUrl ?? ""}
                    display={shown.linkedinUrl ? shown.linkedinUrl.replace(/^https?:\/\/(www\.)?/, "") : undefined}
                    accessory={
                      shown.linkedinUrl ? (
                        <a
                          href={shown.linkedinUrl}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Open LinkedIn"
                          title="Open LinkedIn"
                          className="text-subtle hover:text-foreground focus-visible:ring-ring/60 inline-flex size-7 shrink-0 items-center justify-center rounded-full outline-none transition-colors duration-150 hover:bg-white/6 focus-visible:ring-2"
                        >
                          <ExternalIcon aria-hidden className="size-3.5" />
                        </a>
                      ) : enrichment.available.linkedin ? (
                        <FindDetailButton contactId={shown.id} field="linkedin" lookup={enrichment.lookups?.linkedin} variant="text" />
                      ) : null
                    }
                    note={<FindNote contactId={shown.id} field="linkedin" />}
                    onSave={(value) => patch({ linkedinUrl: value || null })}
                  />
                  <InlineField label="Location" value={shown.location ?? ""} onSave={(value) => patch({ location: value || null })} />
                  <InlineField
                    label="Sales Navigator"
                    value={shown.salesNavigatorUrl ?? ""}
                    display={shown.salesNavigatorUrl ? shown.salesNavigatorUrl.replace(/^https?:\/\/(www\.)?/, "") : undefined}
                    accessory={
                      shown.salesNavigatorUrl ? (
                        <a
                          href={shown.salesNavigatorUrl}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Open Sales Navigator"
                          title="Open Sales Navigator"
                          className="text-subtle hover:text-foreground focus-visible:ring-ring/60 inline-flex size-7 shrink-0 items-center justify-center rounded-full outline-none transition-colors duration-150 hover:bg-white/6 focus-visible:ring-2"
                        >
                          <ExternalIcon aria-hidden className="size-3.5" />
                        </a>
                      ) : null
                    }
                    onSave={(value) => patch({ salesNavigatorUrl: value || null })}
                  />
                  <InlineField
                    label="Owner"
                    type="select"
                    value={shown.ownerId ?? ""}
                    display={owner?.name ?? shown.ownerName ?? undefined}
                    options={[{ value: "", label: "Unassigned" }, ...members.map((member) => ({ value: member.id, label: member.name }))]}
                    emptyLabel="Unassigned"
                    onSave={(value) => patch({ ownerId: value || null })}
                  />
                  <InlineField label="Source" value={shown.source ?? ""} onSave={(value) => patch({ source: value || null })} />
                </DetailList>
                {shown.notes && (
                  <div className="flex flex-col gap-2">
                    <span className="caption-style text-subtle">Notes</span>
                    <p className="text-[14px] leading-5 whitespace-pre-wrap">
                      {shown.notes}
                    </p>
                  </div>
                )}
              </DetailSection>
            )}
            {shown.companyName && (
              <CompanyColleagues
                companyName={shown.companyName}
                colleagues={colleagues}
                className="shadow-[inset_0_1px_0_var(--border)]"
              />
            )}
            <DetailSection title="Tasks" className="shadow-[inset_0_1px_0_var(--border)]">
              <RecordTasks tasks={tasks} viewer={viewer} members={members} here={{ kind: "contact", id: contact.id }} />
            </DetailSection>
            <MeetingsCard meetings={meetings} className="shadow-[inset_0_1px_0_var(--border)]" />
            <ProposalsCard
              documents={proposals}
              company={shown.companyId ? { id: shown.companyId, name: shown.companyName ?? "Company" } : null}
              contact={{ id: shown.id, name: shown.name }}
            />
            <RecordNotes record={{ kind: "contact", id: shown.id, name: shown.name }} />
          </>
        }
        activity={
          <ContactActivities
            contactId={shown.id}
            email={shown.email}
            recipient={contactRecipient(shown)}
            mailboxConnected={mailboxConnected}
            viewerId={viewer.id}
            viewerRole={viewer.role}
            activities={activities}
            campaignRows={campaignRows}
            insights={insights}
            reads={reads}
            metaTrails={metaTrails}
            caution={sendCaution}
          />
        }
      />
      <DoNotContactDialog open={blocking} onOpenChange={setBlocking} name={shown.name} target={{ contactId: shown.id }} />
    </section>
  );
}
