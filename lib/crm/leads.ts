import { isReminderMinutes } from "@/lib/crm/reminder-options";
import { readDateTime } from "@/lib/time";
import { withActor } from "@/lib/crm/context";
import { upsertCompanyInDb } from "@/lib/crm/companies";
import { upsertContactInDb } from "@/lib/crm/contacts";
import { createActivityInDb } from "@/lib/crm/activities";
import { CrmError, itemFailure, tooMany } from "@/lib/crm/errors";
import {
  recordAudit,
  replayOrRun,
  requestHash,
  type MutationOptions,
  type MutationOutcome,
} from "@/lib/crm/mutate";
import { createOpportunityInDb } from "@/lib/crm/opportunities";
import { assertScope } from "@/lib/crm/scopes";
import { createTaskInDb } from "@/lib/crm/tasks";
import type { Actor, LeadInput, LeadResult, Provenance, TaskWrite } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { assertCalendarDate } from "@/lib/crm/validation";

function assertLeadScopes(actor: Actor, input: LeadInput) {
  assertScope(actor.scopes, "leads:write");
  if (input.company) assertScope(actor.scopes, "companies:write");
  if (input.contact) assertScope(actor.scopes, "contacts:write");
  if (input.activity || (input.note && input.note.trim())) {
    assertScope(actor.scopes, "activities:write");
  }
  if (input.opportunity) assertScope(actor.scopes, "opportunities:write");
  if (input.task) assertScope(actor.scopes, "tasks:write");
}

export async function ingestLead(
  actor: Actor,
  input: LeadInput,
  options: MutationOptions = {},
): Promise<MutationOutcome<LeadResult>> {
  assertLeadScopes(actor, input);
  const note = input.note?.trim() ?? "";
  if (!input.company && !input.contact && !input.activity && !input.opportunity && !input.task && !note) {
    throw new CrmError(
      "invalid_input",
      "A lead needs a company, contact, note, opportunity or task.",
      400,
    );
  }
  const provenance: Provenance = options.provenance ?? { operation: "ingest_lead" };
  const hash = requestHash("ingest_lead", { input, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, () =>
      ingestLeadInDb(db, actor, input, provenance, note),
    ),
  );
}

function leadTaskTimed(task: TaskWrite) {
  if (task.dueDate !== undefined || !task.dueAt) return false;
  const reading = readDateTime(task.dueAt);
  return reading.ok && !reading.dateOnly;
}

function leadReminderCanFire(task: TaskWrite) {
  if (!leadTaskTimed(task)) return false;
  const reading = readDateTime(task.dueAt!);
  return reading.ok && reading.date.getTime() > Date.now();
}

async function ingestLeadInDb(
  db: Db,
  actor: Actor,
  input: LeadInput,
  provenance: Provenance,
  note = input.note?.trim() ?? "",
) {
  assertCalendarDate(input.activity?.occurredAt, "activity.occurredAt");
  assertCalendarDate(input.opportunity?.expectedCloseDate, "opportunity.expectedCloseDate");
  assertCalendarDate(input.task?.dueAt, "task.dueAt");
  assertCalendarDate(input.task?.dueDate, "task.dueDate");
  assertCalendarDate(input.task?.deadline, "task.deadline");
  if (input.task?.remindMinutes !== undefined && input.task.remindMinutes !== null && !isReminderMinutes(input.task.remindMinutes)) {
    throw new CrmError("invalid_input", "task.remindMinutes: choose a reminder, such as 15 or 60 minutes.", 400, { field: "task.remindMinutes" });
  }
  if (!input.company && !input.contact && !input.activity && !input.opportunity && !input.task && !note) {
    throw new CrmError(
      "invalid_input",
      "A lead needs a company, contact, note, opportunity or task.",
      400,
    );
  }
      const result: LeadResult = {
        company: null,
        contact: null,
        activity: null,
        opportunity: null,
        task: null,
        companyCreated: false,
        contactCreated: false,
        companyMatchedOn: null,
        contactMatchedOn: null,
      };

      if (input.company) {
        const company = await upsertCompanyInDb(db, actor, input.company, provenance);
        result.company = company.company;
        result.companyCreated = company.created;
        result.companyMatchedOn = company.matchedOn;
      }

      if (input.contact) {
        const companyId =
          input.contact.companyId === undefined
            ? result.company?.id
            : input.contact.companyId;
        if (
          input.contact.companyId &&
          result.company &&
          input.contact.companyId !== result.company.id
        ) {
          throw new CrmError(
            "invalid_input",
            "The contact's company doesn't match the lead's.",
            400,
            { field: "companyId" },
          );
        }
        const contact = await upsertContactInDb(
          db,
          actor,
          { ...input.contact, companyId },
          provenance,
        );
        result.contact = contact.contact;
        result.contactCreated = contact.created;
        result.contactMatchedOn = contact.matchedOn;
      }

      if (input.opportunity) {
        const companyId = input.opportunity.companyId ?? result.company?.id ?? result.contact?.companyId;
        if (!companyId) {
          throw new CrmError("invalid_input", "An opportunity needs a company.", 400, {
            field: "companyId",
          });
        }
        const primaryContactId =
          input.opportunity.primaryContactId === undefined
            ? (result.contact?.id ?? null)
            : input.opportunity.primaryContactId;
        result.opportunity = await createOpportunityInDb(
          db,
          actor,
          { ...input.opportunity, companyId, primaryContactId: primaryContactId ?? undefined },
          provenance,
          result.company?.name,
        );
      }

      const activityInput =
        input.activity ??
        (note
          ? { type: "research" as const, title: "Lead", body: note }
          : undefined);
      if (activityInput) {
        result.activity = await createActivityInDb(
          db,
          actor,
          {
            ...activityInput,
            companyId:
              activityInput.companyId === undefined
                ? (result.company?.id ?? result.contact?.companyId ?? undefined)
                : activityInput.companyId,
            contactId:
              activityInput.contactId === undefined
                ? (result.contact?.id ?? null)
                : activityInput.contactId,
            opportunityId:
              activityInput.opportunityId === undefined
                ? (result.opportunity?.id ?? null)
                : activityInput.opportunityId,
          },
          provenance,
        );
      }

      if (input.task) {
        result.task = await createTaskInDb(
          db,
          actor,
          {
            ...input.task,
            ...(leadReminderCanFire(input.task) ? {} : { remindMinutes: null }),
            companyId:
              input.task.companyId === undefined
                ? (result.company?.id ?? result.contact?.companyId ?? undefined)
                : input.task.companyId,
            contactId:
              input.task.contactId === undefined
                ? (result.contact?.id ?? undefined)
                : input.task.contactId,
            opportunityId:
              input.task.opportunityId === undefined
                ? (result.opportunity?.id ?? undefined)
                : input.task.opportunityId,
          },
          provenance,
        );
      }

      const entityId =
        result.company?.id ??
        result.contact?.id ??
        result.opportunity?.id ??
        result.activity?.id ??
        result.task?.id;
      if (entityId) {
        await recordAudit(db, actor, "lead.created", "lead", entityId, provenance, {
          companyId: result.company?.id ?? null,
          contactId: result.contact?.id ?? null,
          companyCreated: result.companyCreated,
          contactCreated: result.contactCreated,
          opportunityId: result.opportunity?.id ?? null,
          activityId: result.activity?.id ?? null,
          taskId: result.task?.id ?? null,
        });
      }

      return result;
}

export async function bulkIngestLeads(
  actor: Actor,
  items: LeadInput[],
  options: MutationOptions = {},
): Promise<MutationOutcome<{ results: { index: number; status: "created" | "error"; lead?: LeadResult; error?: { code: string; message: string } }[] }>> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new CrmError("invalid_input", "Enter at least one lead.", 400);
  }
  if (items.length > 50) {
    throw new CrmError("invalid_input", tooMany(50, "leads at a time"), 400);
  }
  for (const item of items) assertLeadScopes(actor, item);
  const provenance = options.provenance ?? { operation: "bulk_ingest_leads" };
  const hash = requestHash("bulk_ingest_leads", { items, provenance });
  return withActor(actor, (db) =>
    replayOrRun(db, actor, options.idempotencyKey, hash, 200, async () => {
      const results: {
        index: number;
        status: "created" | "error";
        lead?: LeadResult;
        error?: { code: string; message: string };
      }[] = [];
      for (let index = 0; index < items.length; index += 1) {
        await db.query("savepoint bulk_lead");
        try {
          const lead = await ingestLeadInDb(db, actor, items[index], provenance);
          await db.query("release savepoint bulk_lead");
          results.push({ index, status: "created", lead });
        } catch (error) {
          await db.query("rollback to savepoint bulk_lead");
          await db.query("release savepoint bulk_lead");
          const failure = itemFailure(error);
          if (!failure) throw error;
          results.push({ index, status: "error", error: failure });
        }
      }
      return { results };
    }),
  );
}
