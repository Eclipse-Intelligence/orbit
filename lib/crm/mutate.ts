import { createHash } from "node:crypto";
import { actorWriter } from "@/lib/authorship";
import type { Db } from "@/lib/db/pool";
import { actorKey, withActor } from "@/lib/crm/context";
import { CrmError, isPgError, pgFailure } from "@/lib/crm/errors";
import { stableStringify } from "@/lib/crm/normalize";
import { enqueueTaskDone } from "@/lib/crm/task-done";
import { noteTaskChangeAfterCommit } from "@/lib/assistant/task-run-notes";
import { enqueueWebhookDeliveries } from "@/lib/crm/webhooks";
import { enqueueWorkflowEvent } from "@/lib/workflows/events";
import type { Actor, Provenance } from "@/lib/crm/types";

export type MutationOutcome<T> = {
  status: number;
  body: T;
  replayed: boolean;
};

export type MutationOptions = {
  idempotencyKey?: string | null;
  provenance?: Provenance;
};

export function iso(value: Date | string | null) {
  if (!value) return null;
  return new Date(value).toISOString();
}

export function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export function requestHash(operation: string, payload: unknown) {
  return createHash("sha256")
    .update(stableStringify({ operation, payload }))
    .digest("hex");
}

export function pageWindow(limit?: number, offset?: number, max = 100) {
  return {
    limit: Math.min(max, Math.max(1, limit ?? 50)),
    offset: Math.min(10_000, Math.max(0, offset ?? 0)),
  };
}

export async function assertOwner(
  db: Db,
  workspaceId: string,
  ownerId: string | null | undefined,
) {
  if (!ownerId) return;
  const result = await db.query(
    "select 1 from crm.workspace_members where workspace_id = $1 and user_id = $2",
    [workspaceId, ownerId],
  );
  if (result.rowCount === 0) {
    throw new CrmError(
      "invalid_input",
      "Choose an owner in this workspace.",
      400,
      { field: "ownerId" },
    );
  }
}

export async function recordAudit(
  db: Db,
  actor: Actor,
  eventType: string,
  entityType: string,
  entityId: string,
  provenance: Provenance | undefined,
  changes: Record<string, unknown>,
) {
  const inserted = await db.query<{ id: string }>(
    `insert into crm.audit_events (
      workspace_id, event_type, entity_type, entity_id, actor_type,
      actor_user_id, actor_agent_id, credential_id, source, source_url,
      operation, changes, actor_token_name
    ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)
    returning id`,
    [
      actor.workspaceId,
      eventType,
      entityType,
      entityId,
      actor.type,
      actor.type === "user" ? actor.userId : null,
      actor.type === "agent" ? actor.agentId : null,
      actor.type === "agent" ? actor.credentialId : null,
      provenance?.source ?? null,
      provenance?.sourceUrl ?? null,
      provenance?.operation ?? eventType,
      JSON.stringify(provenance?.workflowStep ? { ...changes, workflowStep: provenance.workflowStep } : changes),
      actorWriter(actor)?.name ?? null,
    ],
  );
  const eventId = inserted.rows[0]?.id;
  if (!eventId) return;
  await enqueueWorkflowEvent(db, actor, eventType, entityType, entityId, provenance, changes);
  await enqueueTaskDone(db, eventType, entityType, entityId, changes);
  if (entityType === "task") noteTaskChangeAfterCommit(db, eventType, entityId, provenance, changes);
  await enqueueWebhookDeliveries(db, actor.workspaceId, eventId, eventType, {
    id: eventId,
    type: eventType,
    createdAt: new Date().toISOString(),
    workspaceId: actor.workspaceId,
    entity: { type: entityType, id: entityId },
    actor: {
      type: actor.type,
      userId: actor.type === "user" ? actor.userId : null,
      agentId: actor.type === "agent" ? actor.agentId : null,
    },
    source: provenance?.source ?? null,
    sourceUrl: provenance?.sourceUrl ?? null,
    data: changes,
  });
}

export async function replayOrRun<T>(
  db: Db,
  actor: Actor,
  key: string | null | undefined,
  hash: string,
  status: number,
  run: () => Promise<T>,
): Promise<MutationOutcome<T>> {
  if (!key) {
    return { status, body: await run(), replayed: false };
  }
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `${actor.workspaceId}:${actorKey(actor)}:${key}`,
  ]);
  const existing = await db.query<{
    status_code: number;
    request_hash: string;
    response: T;
  }>(
    `select status_code, request_hash, response
     from crm.idempotency_keys
     where workspace_id = $1 and actor_key = $2 and idempotency_key = $3`,
    [actor.workspaceId, actorKey(actor), key],
  );
  const row = existing.rows[0];
  if (row) {
    if (row.request_hash !== hash) {
      throw new CrmError(
        "idempotency_conflict",
        "This idempotency key was already used for a different request.",
        409,
      );
    }
    return { status: row.status_code, body: row.response, replayed: true };
  }
  const body = await run();
  await db.query(
    `insert into crm.idempotency_keys (
      workspace_id, actor_key, idempotency_key, request_hash, status_code, response
    ) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [actor.workspaceId, actorKey(actor), key, hash, status, JSON.stringify(body)],
  );
  return { status, body, replayed: false };
}

const PENDING = 0;
const STALE_CLAIM_SECONDS = 300;

export const REQUEST_IN_PROGRESS = "A request with this idempotency key is still running. Try again in a minute.";

type StoredKey<T> = { id: string; status_code: number; request_hash: string; response: T; stale: boolean };

function inProgress() {
  return new CrmError("idempotency_in_progress", REQUEST_IN_PROGRESS, 409);
}

async function claimKey<T>(db: Db, actor: Actor, key: string, hash: string): Promise<{ claimed: string } | MutationOutcome<T>> {
  const inserted = await db.query<{ id: string }>(
    `insert into crm.idempotency_keys (workspace_id, actor_key, idempotency_key, request_hash, status_code, response)
     values ($1, $2, $3, $4, $5, '{"pending":true}'::jsonb)
     on conflict (workspace_id, actor_key, idempotency_key) do nothing
     returning id`,
    [actor.workspaceId, actorKey(actor), key, hash, PENDING],
  );
  if (inserted.rows[0]) return { claimed: inserted.rows[0].id };
  const existing = await db.query<StoredKey<T>>(
    `select id, status_code, request_hash, response, created_at < now() - make_interval(secs => $4) as stale
     from crm.idempotency_keys
     where workspace_id = $1 and actor_key = $2 and idempotency_key = $3`,
    [actor.workspaceId, actorKey(actor), key, STALE_CLAIM_SECONDS],
  );
  const row = existing.rows[0];
  if (!row) throw inProgress();
  if (row.request_hash !== hash) {
    throw new CrmError("idempotency_conflict", "This idempotency key was already used for a different request.", 409);
  }
  if (row.status_code !== PENDING) return { status: row.status_code, body: row.response, replayed: true };
  if (!row.stale) throw inProgress();
  const taken = await db.query<{ id: string }>(
    `update crm.idempotency_keys set created_at = now()
     where id = $1 and status_code = $2 and created_at < now() - make_interval(secs => $3)
     returning id`,
    [row.id, PENDING, STALE_CLAIM_SECONDS],
  );
  if (!taken.rows[0]) throw inProgress();
  return { claimed: row.id };
}

export async function replayOrRunOutside<T>(
  actor: Actor,
  key: string | null | undefined,
  hash: string,
  status: number,
  run: () => Promise<T>,
): Promise<MutationOutcome<T>> {
  if (!key) return { status, body: await run(), replayed: false };
  const claim = await withActor(actor, (db) => claimKey<T>(db, actor, key, hash));
  if (!("claimed" in claim)) return claim;
  let body: T;
  try {
    body = await run();
  } catch (error) {
    await withActor(actor, (db) =>
      db.query("update crm.idempotency_keys set created_at = now() - make_interval(secs => $3) where id = $1 and status_code = $2", [
        claim.claimed,
        PENDING,
        STALE_CLAIM_SECONDS * 2,
      ]),
    ).catch(() => undefined);
    throw error;
  }
  await withActor(actor, (db) =>
    db.query("update crm.idempotency_keys set status_code = $2, response = $3::jsonb where id = $1 and status_code = $4", [claim.claimed, status, JSON.stringify(body), PENDING]),
  );
  return { status, body, replayed: false };
}

export function constraintError(
  error: unknown,
  duplicateCode: string,
  duplicateMessage: string,
): never {
  if (error instanceof CrmError) throw error;
  if (isPgError(error) && error.code === "23505") {
    const failure = pgFailure(error, { "23505": duplicateMessage });
    throw new CrmError(duplicateCode, error.constraint ? duplicateMessage : failure?.message ?? duplicateMessage, 409);
  }
  if (isPgError(error) && (error.code === "23514" || error.code === "23503")) {
    throw pgFailure(error, { "23514": "That record isn't in this workspace.", "23503": "That record isn't in this workspace." }) ?? error;
  }
  throw error;
}

export function assignColumns(
  pairs: Array<[boolean, string, string, unknown]>,
) {
  const sets: string[] = [];
  const values: unknown[] = [];
  const fields: string[] = [];
  for (const [include, column, field, value] of pairs) {
    if (!include) continue;
    values.push(value);
    sets.push(`${column} = $${values.length}`);
    fields.push(field);
  }
  return { sets, values, fields };
}

export function changedFields<T extends Record<string, unknown>>(
  before: T,
  after: T,
  fields: string[],
) {
  const previous: Record<string, unknown> = {};
  const next: Record<string, unknown> = {};
  for (const field of fields) {
    previous[field] = before[field];
    next[field] = after[field];
  }
  return { fields, before: previous, after: next };
}

export function actorIds(actor: Actor) {
  return {
    userId: actor.type === "user" ? actor.userId : null,
    agentId: actor.type === "agent" ? actor.agentId : null,
  };
}

export async function lockNamespace(db: Db, workspaceId: string, name: string) {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `${workspaceId}:${name}`,
  ]);
}
