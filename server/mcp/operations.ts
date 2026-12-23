import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { archiveCompany } from "@/lib/crm/companies";
import { recordCommunication } from "@/lib/crm/communications";
import { archiveContact } from "@/lib/crm/contacts";
import { CrmError } from "@/lib/crm/errors";
import { bulkIngestLeads } from "@/lib/crm/leads";
import { mergeCompanies, mergeContacts } from "@/lib/crm/merge";
import { moveRecordsToWorkspace, previewMoveToWorkspace } from "@/lib/crm/move-workspace";
import { listAiFields } from "@/lib/ai-fields/fields";
import { aiFiltersFrom } from "@/lib/ai-fields/named-filters";
import { withOpportunityAnswers } from "@/lib/ai-fields/opportunities";
import { archiveOpportunity, listOpportunities } from "@/lib/crm/opportunities";
import { savePipelineStages } from "@/lib/crm/pipeline";
import { archiveTask } from "@/lib/crm/tasks";
import { updateTaskFromApi } from "@/lib/crm/task-series";
import { WEBHOOK_EVENTS, createWebhook, listWebhookDeliveries } from "@/lib/crm/webhooks";
import { OPPORTUNITY_STATUSES, TASK_PRIORITIES, TASK_STATUSES, type Actor } from "@/lib/crm/types";
import { CHECKLIST_ACTIONS, changeTaskChecklist, readChecklistChange } from "@/lib/crm/task-checklist";
import { agentSource, repeatSchema } from "@/lib/crm/validation";
import { withTaskWorkspaceHint } from "@/lib/crm/workspaces";
import { mcpIdempotencyKey } from "@/server/mcp/relationships";

function toolResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function toolFailure(error: unknown) {
  const message = error instanceof CrmError ? `${error.code}: ${error.message}` : "The CRM request failed.";
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

async function run(work: () => Promise<unknown>) {
  try {
    return toolResult(await work());
  } catch (error) {
    return toolFailure(error);
  }
}

const provenanceFields = {
  provenanceSource: z.string().nullable().optional(),
  provenanceUrl: z.string().nullable().optional(),
};

const IDEMPOTENCY_KEY = z
  .string()
  .max(200)
  .optional()
  .describe("Up to 200 printable characters with no spaces. Reuse it when retrying a call whose answer was lost: the same key and arguments change the task once and answer with it again. A key belongs to one request.");

function provenance(args: { provenanceSource?: string | null; provenanceUrl?: string | null }, operation: string) {
  return { operation, source: agentSource(args.provenanceSource), sourceUrl: args.provenanceUrl };
}

export function registerOperationTools(server: McpServer, actor: Actor) {
  server.registerTool(
    "search_opportunities",
    {
      description:
        "Search opportunities by name, company or stage. Results include board cards as well as deals; pipelineKind tells them apart. aiFields lists the workspace's AI fields on opportunities, and each result's aiFields has its answers by field name with the quote each came from. Filter by them with ai.",
      inputSchema: {
        query: z.string().optional(),
        company_id: z.uuid().optional(),
        status: z.enum(OPPORTUNITY_STATUSES).optional(),
        ai: z
          .array(
            z.object({
              field: z.string().describe("The AI field's name or id."),
              is: z.enum(["yes", "no", "unknown"]).optional(),
              anyOf: z.array(z.string()).optional().describe("Option names, for a pick from list field."),
              contains: z.string().optional().describe("For a short text field."),
              min: z.number().optional(),
              max: z.number().optional(),
              from: z.string().optional().describe("YYYY-MM-DD, for a date field."),
              to: z.string().optional().describe("YYYY-MM-DD, for a date field."),
              includeUnknown: z.boolean().optional(),
            }),
          )
          .max(10)
          .optional()
          .describe("AI field filters, all of which must match."),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args) =>
      run(async () => {
        const ai = args.ai?.length ? aiFiltersFrom(await listAiFields(actor, "opportunity"), args.ai) : [];
        const listed = await listOpportunities(actor, { query: args.query, companyId: args.company_id, status: args.status, ai, limit: args.limit });
        return { ...listed, ...(await withOpportunityAnswers(actor, listed.data)) };
      }),
  );

  server.registerTool(
    "archive_company",
    {
      description: "Archive a company. The row stays in the database and can still be retrieved.",
      inputSchema: { id: z.uuid(), ...provenanceFields },
    },
    async (args) =>
      run(async () =>
        (await archiveCompany(actor, args.id, { provenance: provenance(args, "archive_company") })).body,
      ),
  );

  server.registerTool(
    "archive_contact",
    {
      description: "Archive a contact.",
      inputSchema: { id: z.uuid(), ...provenanceFields },
    },
    async (args) =>
      run(async () =>
        (await archiveContact(actor, args.id, { provenance: provenance(args, "archive_contact") })).body,
      ),
  );

  server.registerTool(
    "merge_companies",
    {
      description:
        "Merge a duplicate company into the one to keep. Its contacts, opportunities, tasks, activity, emails, proposals and knowledge move to keep_id, empty fields on the kept company are filled from the duplicate, tags are combined, and the duplicate is archived. Returns both companies and how many rows moved per table.",
      inputSchema: { keep_id: z.uuid(), merge_id: z.uuid(), ...provenanceFields },
    },
    async (args) =>
      run(() => mergeCompanies(actor, args.keep_id, args.merge_id, provenance(args, "merge_companies"))),
  );

  server.registerTool(
    "merge_contacts",
    {
      description:
        "Merge a duplicate contact into the one to keep. Their activity, tasks, opportunities, emails and proposals move to keep_id, empty fields are filled from the duplicate, tags are combined, and the duplicate is archived. The kept contact's email stays; a different email from the duplicate is added to the notes.",
      inputSchema: { keep_id: z.uuid(), merge_id: z.uuid(), ...provenanceFields },
    },
    async (args) =>
      run(() => mergeContacts(actor, args.keep_id, args.merge_id, provenance(args, "merge_contacts"))),
  );

  server.registerTool(
    "archive_opportunity",
    {
      description: "Archive an opportunity.",
      inputSchema: { id: z.uuid(), ...provenanceFields },
    },
    async (args) =>
      run(async () =>
        (
          await archiveOpportunity(actor, args.id, { provenance: provenance(args, "archive_opportunity") })
        ).body,
      ),
  );

  server.registerTool(
    "update_next_action",
    {
      description: "Update a task. Omitted fields stay unchanged. dueDate makes it date only; dueAt gives it a time. completed true marks it done. status moves an open task between todo, doing and waiting (its column on the Tasks board), and column moves it to any column by name or id (list_task_columns); a done task needs completed false with the status or column to reopen into it (a status alone is refused), and reopening without one sets it back to To do. Only the assignee and the creator can change the column. ownerId reassigns it; the assignee can hand it on and stays tagged. companyId, contactId and opportunityId relink it (null takes a link off); look the record up first, and pass companyId too when the person or opportunity is at another company.",
      inputSchema: {
        id: z.uuid(),
        title: z.string().optional(),
        description: z.string().nullable().optional(),
        dueDate: z.string().nullable().optional().describe("Due day only, YYYY-MM-DD in London time. Use this unless the person gave a time."),
        dueAt: z.string().nullable().optional().describe("Due date and time, such as 2026-11-14T14:30 (London time) or an ISO instant. Only when the person gave a time. A bare date means date only. A time on a task owned by someone else (anyone, for an agent token) is saved as date only. Send dueDate or dueAt, not both."),
        deadline: z.string().nullable().optional().describe("The day it must be done by, YYYY-MM-DD in London time, when that differs from the day it's planned for (dueDate or dueAt). Moving the task never changes it. null removes it. Repeating tasks have none."),
        dueHasTime: z.boolean().optional().describe("Only true when the person asked for midnight (00:00) on a task due that day with no time. Without it, a dueAt at the same moment as a date-only task's own dueAt is read as unchanged and the task stays date only."),
        durationMinutes: z.number().int().min(5).max(480).optional().describe("How long the task takes in minutes, 5 to 480. New tasks take 15. Only the owner can change it on a timed task."),
        priority: z.enum(TASK_PRIORITIES).optional(),
        ownerId: z.uuid().nullable().optional(),
        completed: z.boolean().optional(),
        status: z.enum(TASK_STATUSES).optional().describe("todo, doing or waiting. Done is completed."),
        column: z.string().min(1).max(200).optional().describe("A column by name or id, from list_task_columns. Send status or column, not both."),
        companyId: z.uuid().nullable().optional(),
        contactId: z.uuid().nullable().optional(),
        opportunityId: z.uuid().nullable().optional(),
        mailThreadKey: z.string().max(500).nullable().optional().describe("Pins the task to an email thread: a thread key from mail_search, in your own mailbox. null unpins it. Agent tokens have no mailbox."),
        repeat: repeatSchema.nullable().optional().describe("Changes how it repeats, for this and every later one, as on create_next_action. null stops it repeating: this one stays and nothing comes after it."),
        repeatScope: z.enum(["this", "following", "all"]).optional().describe("Required when the task repeats and you change its time, title, description, priority, assignee, duration or reminder. Links on the open one apply to every later one without it; this keeps them to this one. this: only this one. following: this date and later (an upcoming date only). all: the open one and every later one. Moving the open one to another day needs no scope."),
        skip: z.boolean().optional().describe("true skips this date of a repeating task: the open one moves to its next date, or an upcoming date (occursOn) is left out. Send it on its own, with occursOn set to the date to skip (the open one's occursOn to skip it) or an idempotency_key, so a retried call never skips a second date."),
        occursOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "occursOn takes a day, such as 2027-03-04.").optional().describe("An upcoming date of this repeating task, YYYY-MM-DD, to change or skip just that date instead of the open one."),
        docIds: z.array(z.uuid()).max(20).nullable().optional().describe("Docs linked to the task: the whole list of doc ids from search_docs or list_docs, in this workspace. [] or null takes them all off. You can only link docs you can read; agent tokens only see shared docs. Docs can also mention a task with @[Title](task:id)."),
        idempotency_key: IDEMPOTENCY_KEY,
        ...provenanceFields,
      },
    },
    async (args) =>
      run(async () =>
        (
          await withTaskWorkspaceHint(actor, args.id, () => updateTaskFromApi(
            actor,
            { taskId: args.id, occursOn: args.occursOn },
            {
              repeat: args.repeat,
              repeatScope: args.repeatScope,
              skip: args.skip,
              title: args.title,
              description: args.description,
              dueAt: args.dueAt,
              dueHasTime: args.dueHasTime,
              dueDate: args.dueDate,
              deadline: args.deadline,
              durationMinutes: args.durationMinutes,
              priority: args.priority,
              ownerId: args.ownerId,
              completed: args.completed,
              status: args.status,
              column: args.column,
              companyId: args.companyId,
              contactId: args.contactId,
              opportunityId: args.opportunityId,
              mailThreadKey: args.mailThreadKey,
              docIds: args.docIds,
            },
            { provenance: provenance(args, "update_task"), idempotencyKey: mcpIdempotencyKey(args.idempotency_key) },
          ))
        ).body,
      ),
  );

  server.registerTool(
    "update_next_action_checklist",
    {
      description:
        "Change one task's checklist: add an item (body), edit its text (itemId and body), tick or untick it, or remove it (itemId). get_next_action lists the items with their ids under checklist. Only the assignee and the creator can change it; a ticked item records who ticked it, including the agent or token that did it. idempotency_key makes a retry safe.",
      inputSchema: {
        id: z.uuid(),
        action: z.enum(CHECKLIST_ACTIONS),
        itemId: z.uuid().optional().describe("The item to edit, tick, untick or remove."),
        body: z.string().max(500).optional().describe("The item's text, for add and edit. Up to 500 characters."),
        idempotency_key: IDEMPOTENCY_KEY,
        ...provenanceFields,
      },
    },
    async (args) =>
      run(async () =>
        (
          await withTaskWorkspaceHint(actor, args.id, () =>
            changeTaskChecklist(actor, args.id, readChecklistChange({ action: args.action, itemId: args.itemId, body: args.body }), {
              provenance: provenance(args, "change_task_checklist"),
              idempotencyKey: mcpIdempotencyKey(args.idempotency_key),
            }),
          )
        ).body,
      ),
  );

  server.registerTool(
    "archive_next_action",
    {
      description:
        "Archive a task without marking it complete. The open one of a repeating task isn't archived: that date is skipped and the task moves to its next one, and the answer gives skipped (the date skipped) with the task at its next date. Stop it repeating with update_next_action repeat null first to archive it.",
      inputSchema: {
        id: z.uuid(),
        occurs_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "occurs_on takes a day, such as 2027-03-04.").optional().describe("For a repeating task, the open one's occursOn you saw. If it has moved on since, nothing is skipped and the call is refused, so a retry never skips a second date."),
        idempotency_key: IDEMPOTENCY_KEY,
        ...provenanceFields,
      },
    },
    async (args) =>
      run(async () =>
        (
          await withTaskWorkspaceHint(actor, args.id, () =>
            archiveTask(actor, args.id, { provenance: provenance(args, "archive_task"), idempotencyKey: mcpIdempotencyKey(args.idempotency_key), ...(args.occurs_on ? { expect: args.occurs_on } : {}) }),
          )
        ).body,
      ),
  );

  server.registerTool(
    "record_email",
    {
      description:
        "File an email on the matching contact or company domain, and suggest a follow-up when that company has no open task.",
      inputSchema: communicationShape("email"),
    },
    async (args) =>
      run(() =>
        recordCommunication(actor, {
          kind: "email",
          title: args.title,
          body: args.body,
          occurredAt: args.occurredAt,
          participantEmails: args.participantEmails,
          companyId: args.companyId,
          contactId: args.contactId,
        }),
      ),
  );

  server.registerTool(
    "record_meeting",
    {
      description:
        "File a meeting on the matching contact or company, and suggest a follow-up when that company has no open task.",
      inputSchema: communicationShape("meeting"),
    },
    async (args) =>
      run(() =>
        recordCommunication(actor, {
          kind: "meeting",
          title: args.title,
          body: args.body,
          occurredAt: args.occurredAt,
          participantEmails: args.participantEmails,
          companyId: args.companyId,
          contactId: args.contactId,
        }),
      ),
  );

  server.registerTool(
    "bulk_add_leads",
    {
      description:
        "Ingest up to 50 leads. Each lead is saved on its own. The result reports which leads were created and which failed.",
      inputSchema: {
        leads: z
          .array(
            z.object({
              companyName: z.string().optional(),
              domain: z.string().nullable().optional(),
              contactEmail: z.string().nullable().optional(),
              contactFirstName: z.string().nullable().optional(),
              contactLastName: z.string().nullable().optional(),
              note: z.string().nullable().optional(),
            }),
          )
          .min(1)
          .max(50),
        ...provenanceFields,
      },
    },
    async (args) =>
      run(async () => {
        const result = await bulkIngestLeads(
          actor,
          args.leads.map((lead) => ({
            company:
              lead.companyName || lead.domain
                ? { name: lead.companyName, domain: lead.domain }
                : undefined,
            contact:
              lead.contactEmail || lead.contactFirstName || lead.contactLastName
                ? {
                    email: lead.contactEmail,
                    firstName: lead.contactFirstName,
                    lastName: lead.contactLastName,
                  }
                : undefined,
            note: lead.note,
          })),
          { provenance: provenance(args, "bulk_add_leads") },
        );
        return result.body;
      }),
  );

  server.registerTool(
    "create_webhook",
    {
      description:
        "Register an https endpoint for workspace events, or * for every event. Requires the admin scope. The signing secret is returned once.",
      inputSchema: {
        url: z.string(),
        events: z.array(z.union([z.literal("*"), z.enum(WEBHOOK_EVENTS)])).min(1),
        description: z.string().nullable().optional(),
      },
    },
    async (args) =>
      run(() => createWebhook(actor, { url: args.url, events: args.events, description: args.description })),
  );

  server.registerTool(
    "list_webhook_deliveries",
    {
      description: "List recent webhook deliveries, including failures and the last error.",
      inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    },
    async (args) => run(() => listWebhookDeliveries(actor, args.limit ?? 50)),
  );

  server.registerTool(
    "configure_pipeline",
    {
      description:
        "Replace the default pipeline stages. Include every stage you want to keep, with exactly one won stage and one lost stage. A stage that still has opportunities cannot be removed.",
      inputSchema: {
        stages: z
          .array(
            z.object({
              id: z.uuid().optional(),
              name: z.string(),
              probability: z.number().int().optional(),
              isWon: z.boolean().optional(),
              isLost: z.boolean().optional(),
            }),
          )
          .min(2)
          .max(20),
      },
    },
    async (args) => run(() => savePipelineStages(actor, args.stages)),
  );
}

function communicationShape(kind: "email" | "meeting") {
  return {
    title: z.string().nullable().optional(),
    body: z.string().nullable().optional(),
    occurredAt: z.string().nullable().optional(),
    participantEmails: z.array(z.string()).max(20).optional(),
    companyId: z.uuid().nullable().optional(),
    contactId: z.uuid().nullable().optional(),
    kind: z.literal(kind).optional(),
  };
}

export function registerMoveTool(server: McpServer, actor: Actor, workspaces: { id: string; name: string }[]) {
  const others = workspaces.filter((item) => item.id !== actor.workspaceId);
  if (actor.type !== "user" || others.length === 0) return;
  server.registerTool(
    "move_records_to_workspace",
    {
      description: `Move companies or contacts from this workspace to another of your workspaces (${others.map((item) => item.name).join(", ")}), or copy them there with copy. A company takes its contacts, deals, tasks, activity, emails, proposals and knowledge, and comes off this workspace's boards. With include_contacts false a company moves without its contacts, who stay here without a company with their own activity and tasks; its deals still go and lose a primary contact who stays. A contact brings their company and its other contacts (include_company, true by default); with include_company false a contact moves alone and brings their company only when nobody else works there, is linked to the company the other workspace already has, or gets a copy of it when colleagues stay behind. Records the other workspace already has (same domain or LinkedIn, or same email, LinkedIn or Sales Navigator) are merged into, filling only empty fields. Deals go on the other workspace's pipeline, in the stage with the same name, unless pipeline_id and stage_id say otherwise. A copy keeps everything here, copies activity, and copies deals only with copy_deals. AI field answers and web signals don't travel, so the other workspace's AI fields fill in on their own schedule. Moving needs owner or admin here; any member of both workspaces can copy. A move records moved_out and moved_in audit events, never created ones; a copy records created events in the other workspace.`,
      inputSchema: {
        to_workspace: z.string().min(1).describe("The other workspace's name or id."),
        company_ids: z.array(z.uuid()).max(100).optional(),
        contact_ids: z.array(z.uuid()).max(100).optional(),
        copy: z.boolean().optional(),
        copy_deals: z.boolean().optional(),
        include_company: z.boolean().optional().describe("For contacts: also move their company and its other contacts. Defaults to true."),
        include_contacts: z.boolean().optional().describe("For companies: also move their contacts. Defaults to true; false leaves them here without a company."),
        pipeline_id: z.uuid().optional().describe("Pipeline or board in the other workspace for the deals."),
        stage_id: z.uuid().optional().describe("Stage on that pipeline or board."),
        dry_run: z.boolean().optional().describe("Return what would move, merge and stay behind (leftBehind), without changing anything."),
        ...provenanceFields,
      },
    },
    async (args) =>
      run(() => {
        const request = {
          workspaceId: args.to_workspace,
          companyIds: args.company_ids ?? [],
          contactIds: args.contact_ids ?? [],
          copy: args.copy === true,
          copyDeals: args.copy_deals === true,
          includeCompany: args.include_company !== false,
          includeContacts: args.include_contacts !== false,
          pipelineId: args.pipeline_id ?? null,
          stageId: args.stage_id ?? null,
        };
        return args.dry_run === true
          ? previewMoveToWorkspace(actor, request)
          : moveRecordsToWorkspace(actor, request, provenance(args, "move_records_to_workspace"));
      }),
  );
}
