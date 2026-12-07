import { createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Db } from "@/lib/db/pool";
import { getAdminPool } from "@/lib/db/pool";
import { CrmError, ShownError, notFound, errorText } from "@/lib/crm/errors";
import { assertScope } from "@/lib/crm/scopes";
import { markWebhooksQueued } from "@/lib/crm/webhook-queue";
import type { Actor } from "@/lib/crm/types";
import { privateAddress, publicFetch, WebPageError } from "@/lib/web-page";

function iso(value: Date | string | null) {
  if (!value) return null;
  return new Date(value).toISOString();
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export const WEBHOOK_EVENTS = [
  "company.created",
  "company.updated",
  "company.archived",
  "company.merged",
  "company.undone",
  "company.ai_field_changed",
  "company.moved_out",
  "company.moved_in",
  "company.copied",
  "contact.created",
  "contact.updated",
  "contact.archived",
  "contact.merged",
  "contact.undone",
  "contact.moved_out",
  "contact.moved_in",
  "contact.copied",
  "lead.created",
  "opportunity.created",
  "opportunity.updated",
  "opportunity.stage_changed",
  "opportunity.ai_field_changed",
  "opportunity.archived",
  "opportunity.undone",
  "activity.created",
  "activity.updated",
  "activity.archived",
  "activity.undone",
  "task.created",
  "task.completed",
  "task.reopened",
  "task.updated",
  "task.archived",
  "task.undone",
  "task.participant_added",
  "task.participant_removed",
  "task.checklist_changed",
  "task.orbit_agent",
  "task_column.created",
  "task_column.updated",
  "task_column.removed",
  "task_series.created",
  "task_series.updated",
  "task_series.ended",
  "task_series.deleted",
  "page.created",
  "page.updated",
  "page.moved",
  "page.shared",
  "page.public_changed",
  "page.archived",
  "page.restored",
  "page.comment_replied",
  "page.comment_resolved",
  "page.comment_reopened",
  "page.comment_deleted",
  "page_folder.created",
  "page_folder.updated",
  "page_folder.moved",
  "page_folder.shared",
  "page_folder.archived",
  "page_folder.restored",
  "campaign.connection_changed",
  "campaign.sender_linked",
  "campaign.started",
  "campaign.paused",
  "campaign.resumed",
  "campaign.prospect_paused",
  "campaign.prospect_resumed",
  "campaign.prospect_removed",
  "campaign.category_changed",
  "campaign.reply_sent",
  "campaign.do_not_contact_set",
  "campaign.do_not_contact_lifted",
  "campaign.unsubscribed",
  "campaign.bounced",
  "campaign.prospect_added",
  "campaign.variables_saved",
  "campaign.auto_add_changed",
  "campaign.goal_changed",
  "campaign.note_added",
  "campaign.note_deleted",
] as const;

const BACKOFF_SECONDS = [60, 300, 1800, 7200];

export type WebhookEndpoint = {
  id: string;
  url: string;
  description: string | null;
  events: string[];
  enabled: boolean;
  createdAt: string;
};

export type WebhookDelivery = {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
};

export type WebhookLookup = (hostname: string) => Promise<string[]>;

export type WebhookNetwork = { lookup?: WebhookLookup; fetchImpl?: typeof fetch };

export class WebhookTargetError extends ShownError {}

export class WebhookLookupError extends ShownError {}

const NOT_FOUND_CODES = new Set(["ENOTFOUND", "ENODATA"]);

export function privateWebhookTargetsAllowed() {
  return process.env.NODE_ENV !== "production" && process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS === "1";
}

async function systemLookup(hostname: string) {
  return (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);
}

function privateTarget(host: string) {
  return new WebhookTargetError(`${host} isn't a public address.`);
}

export async function assertPublicWebhookTarget(url: URL, lookup: WebhookLookup = systemLookup) {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/.test(host)) throw privateTarget(host);
  if (isIP(host)) {
    if (privateAddress(host)) throw privateTarget(host);
    return;
  }
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && NOT_FOUND_CODES.has(code)) {
      throw new WebhookTargetError(`${host} not found. Check the URL.`);
    }
    throw new WebhookLookupError(`Couldn't look up ${host}. Try again.`);
  }
  if (addresses.length === 0) throw new WebhookTargetError(`${host} not found. Check the URL.`);
  if (addresses.some(privateAddress)) throw privateTarget(host);
}

async function assertWebhookUrl(value: string, lookup?: WebhookLookup) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CrmError("invalid_input", "Enter a valid webhook URL.", 400, { field: "url" });
  }
  if (url.username || url.password) {
    throw new CrmError("invalid_input", "Remove the username and password from the URL.", 400, { field: "url" });
  }
  const unrestricted = privateWebhookTargetsAllowed();
  if (url.protocol !== "https:" && !(url.protocol === "http:" && unrestricted)) {
    throw new CrmError("invalid_input", "Use an https URL.", 400, { field: "url" });
  }
  if (!unrestricted) {
    try {
      await assertPublicWebhookTarget(url, lookup);
    } catch (error) {
      if (error instanceof WebhookTargetError || error instanceof WebhookLookupError) {
        throw new CrmError("invalid_input", error.message, 400, { field: "url" });
      }
      throw error;
    }
  }
  return url.toString();
}

function deliveryError(error: unknown) {
  for (let current = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    if (current instanceof WebPageError || current instanceof WebhookTargetError) {
      return { message: current.message, final: true };
    }
  }
  return { message: errorText(error, "Couldn't reach the endpoint."), final: false };
}

export async function enqueueWebhookDeliveries(
  db: Db,
  workspaceId: string,
  eventId: string,
  eventType: string,
  payload: Record<string, unknown>,
) {
  const inserted = await db.query(
    `insert into crm.webhook_deliveries (
      workspace_id, endpoint_id, event_id, event_type, payload
    )
    select $1, endpoint.id, $2, $3, $4::jsonb
    from crm.webhook_endpoints endpoint
    where endpoint.workspace_id = $1
      and endpoint.archived_at is null
      and endpoint.enabled
      and ($3 = any(endpoint.events) or '*' = any(endpoint.events))`,
    [workspaceId, eventId, eventType, JSON.stringify(payload)],
  );
  if ((inserted.rowCount ?? 0) > 0) markWebhooksQueued(db);
}

export async function createWebhook(
  actor: Actor,
  input: { url: string; events: string[]; description?: string | null },
  network: WebhookNetwork = {},
) {
  assertScope(actor.scopes, "admin");
  const url = await assertWebhookUrl(input.url.trim(), network.lookup);
  const events = [...new Set(input.events.map((event) => event.trim()).filter(Boolean))];
  if (events.length === 0) {
    throw new CrmError("invalid_input", "Choose at least one event.", 400, { field: "events" });
  }
  for (const event of events) {
    if (event !== "*" && !(WEBHOOK_EVENTS as readonly string[]).includes(event)) {
      throw new CrmError("invalid_input", `Unknown event ${event}.`, 400, { field: "events" });
    }
  }
  const secret = randomBytes(24).toString("base64url");
  const { withActor } = await import("@/lib/crm/context");
  const endpoint = await withActor(actor, async (db) => {
    const inserted = await db.query<{
      id: string;
      url: string;
      description: string | null;
      events: string[];
      enabled: boolean;
      created_at: Date;
    }>(
      `insert into crm.webhook_endpoints (workspace_id, url, secret, description, events, created_by_user_id, created_by_agent_id)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning id, url, description, events, enabled, created_at`,
      [
        actor.workspaceId,
        url,
        secret,
        input.description?.trim() || null,
        events,
        actor.type === "user" ? actor.userId : null,
        actor.type === "agent" ? actor.agentId : null,
      ],
    );
    return inserted.rows[0];
  });
  return {
    endpoint: mapEndpoint(endpoint),
    secret,
  };
}

export async function listWebhooks(actor: Actor): Promise<WebhookEndpoint[]> {
  assertScope(actor.scopes, "crm:read");
  const { withActor } = await import("@/lib/crm/context");
  return withActor(actor, async (db) => {
    const rows = await db.query<{
      id: string;
      url: string;
      description: string | null;
      events: string[];
      enabled: boolean;
      created_at: Date;
    }>(
      `select id, url, description, events, enabled, created_at
       from crm.webhook_endpoints
       where workspace_id = $1 and archived_at is null
       order by created_at desc`,
      [actor.workspaceId],
    );
    return rows.rows.map(mapEndpoint);
  });
}

export async function archiveWebhook(actor: Actor, id: string) {
  assertScope(actor.scopes, "admin");
  if (!isUuid(id)) throw notFound("webhook");
  const { withActor } = await import("@/lib/crm/context");
  await withActor(actor, async (db) => {
    const updated = await db.query(
      `update crm.webhook_endpoints
       set archived_at = now(), enabled = false
       where id = $1 and workspace_id = $2 and archived_at is null`,
      [id, actor.workspaceId],
    );
    if (updated.rowCount === 0) throw notFound("webhook");
  });
}

export async function listWebhookDeliveries(actor: Actor, limit = 50): Promise<WebhookDelivery[]> {
  assertScope(actor.scopes, "crm:read");
  const { withActor } = await import("@/lib/crm/context");
  return withActor(actor, async (db) => {
    const rows = await db.query<{
      id: string;
      endpoint_id: string;
      event_id: string;
      event_type: string;
      status: string;
      attempts: number;
      next_attempt_at: Date | null;
      last_status_code: number | null;
      last_error: string | null;
      delivered_at: Date | null;
      created_at: Date;
    }>(
      `select id, endpoint_id, event_id, event_type, status, attempts, next_attempt_at,
              last_status_code, last_error, delivered_at, created_at
       from crm.webhook_deliveries
       where workspace_id = $1
       order by created_at desc
       limit $2`,
      [actor.workspaceId, Math.min(100, Math.max(1, limit))],
    );
    return rows.rows.map((row) => ({
      id: row.id,
      endpointId: row.endpoint_id,
      eventId: row.event_id,
      eventType: row.event_type,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: iso(row.next_attempt_at),
      lastStatusCode: row.last_status_code,
      lastError: row.last_error,
      deliveredAt: iso(row.delivered_at),
      createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    }));
  });
}

type ClaimedDelivery = {
  id: string;
  secret: string;
  url: string;
  event_type: string;
  event_id: string;
  payload: Record<string, unknown>;
  attempts: number;
};

export async function deliverDueWebhooks(limit = 20, network: WebhookNetwork = {}) {
  const admin = getAdminPool();
  const claimed = await admin.query<ClaimedDelivery>(
    `update crm.webhook_deliveries delivery
     set attempts = delivery.attempts + 1,
         next_attempt_at = now() + interval '5 minutes'
     where delivery.id in (
       select pending.id
       from crm.webhook_deliveries pending
       join crm.webhook_endpoints endpoint on endpoint.id = pending.endpoint_id
       where pending.status = 'pending' and pending.next_attempt_at <= now()
         and endpoint.archived_at is null and endpoint.enabled
       order by pending.created_at
       limit $1
       for update of pending skip locked
     )
     returning delivery.id, delivery.event_type, delivery.event_id, delivery.payload, delivery.attempts,
       (select secret from crm.webhook_endpoints endpoint where endpoint.id = delivery.endpoint_id) as secret,
       (select url from crm.webhook_endpoints endpoint where endpoint.id = delivery.endpoint_id) as url`,
    [limit],
  );

  for (const row of claimed.rows) {
    const body = JSON.stringify(row.payload);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const unrestricted = privateWebhookTargetsAllowed();
    const send = network.fetchImpl ?? (unrestricted ? fetch : publicFetch);
    try {
      if (!unrestricted) await assertPublicWebhookTarget(new URL(row.url), network.lookup);
      const signature = createHmac("sha256", row.secret).update(`${timestamp}.${body}`).digest("hex");
      const response = await send(row.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-crm-event": row.event_type,
          "x-crm-event-id": row.event_id,
          "x-crm-timestamp": timestamp,
          "x-crm-signature": `v1=${signature}`,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        await admin.query(
          `update crm.webhook_deliveries
           set status = 'delivered', delivered_at = now(), last_status_code = $2, last_error = null
           where id = $1`,
          [row.id, response.status],
        );
        continue;
      }
      if (response.status >= 300 && response.status < 400) {
        await markAttempt(
          row,
          response.status,
          `Redirected (HTTP ${response.status}). Use the final URL.`,
        );
        continue;
      }
      await markAttempt(row, response.status, `HTTP ${response.status}`);
    } catch (error) {
      const failure = deliveryError(error);
      await markAttempt(row, null, failure.message.slice(0, 300), failure.final);
    }
  }
  return claimed.rowCount ?? 0;
}

async function markAttempt(row: ClaimedDelivery, statusCode: number | null, message: string, final = false) {
  const admin = getAdminPool();
  const failed = final || row.attempts >= 5;
  const delay = BACKOFF_SECONDS[Math.min(row.attempts - 1, BACKOFF_SECONDS.length - 1)] ?? 7200;
  await admin.query(
    `update crm.webhook_deliveries
     set status = $2,
         last_status_code = $3,
         last_error = $4,
         next_attempt_at = now() + make_interval(secs => $5)
     where id = $1`,
    [row.id, failed ? "failed" : "pending", statusCode, message, failed ? 0 : delay],
  );
}

function mapEndpoint(row: {
  id: string;
  url: string;
  description: string | null;
  events: string[];
  enabled: boolean;
  created_at: Date;
}): WebhookEndpoint {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    events: row.events,
    enabled: row.enabled,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  };
}
