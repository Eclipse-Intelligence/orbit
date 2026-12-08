import { formatMoneyWhole } from "@/lib/companies";
import { ACTIVITY_TYPE_LABELS } from "@/lib/crm/activity-log";
import { withActor } from "@/lib/crm/context";
import { CrmError } from "@/lib/crm/errors";
import { callTitle, CALL_FOLLOW_UP_LIMIT } from "@/lib/crm/follow-ups";
import { companyHref, dealHref } from "@/lib/crm/hrefs";
import { isUuid, lockNamespace } from "@/lib/crm/mutate";
import { updateOpportunityInDb } from "@/lib/crm/opportunities";
import { assertScope } from "@/lib/crm/scopes";
import type { OpportunityWrite, UserActor } from "@/lib/crm/types";
import { undoAuditEventInDb } from "@/lib/crm/undo";
import { actorForWorkspace } from "@/lib/crm/workspaces";
import type { Db } from "@/lib/db/pool";
import { closeDayLabel, type CallChange } from "@/lib/meeting-brief";

export type ChangeField = "value" | "close_date" | "stage";

export type CallChangeItem = CallChange & { title: string; type: "call" | "meeting"; callAt: string; opportunityId: string; opportunityName: string };

const LABELS: Record<ChangeField, CallChange["field"]> = { value: "Value", close_date: "Close date", stage: "Stage" };

const HOLDS = `(case c.field
  when 'value' then o.value is not distinct from c.from_value::numeric and o.currency = c.currency
  when 'close_date' then o.expected_close_date is not distinct from c.from_value::date
  else o.stage_id is not distinct from c.from_value::uuid
end)`;

const WAITING = `from crm.call_changes c
  join crm.call_change_checks k on k.id = c.check_id
  join crm.opportunities o on o.id = c.opportunity_id and o.archived_at is null
  join crm.companies co on co.id = o.company_id and co.archived_at is null
  join crm.activities a on a.id = k.activity_id and a.archived_at is null
  left join crm.contacts ct on ct.id = a.contact_id and ct.archived_at is null
  left join crm.pipeline_stages was on was.id = o.stage_id
  left join crm.pipeline_stages next on c.field = 'stage' and next.id::text = c.to_value and next.pipeline_id = o.pipeline_id
  where c.user_id = $1 and o.workspace_id = $2 and c.state = 'waiting' and coalesce(a.company_id, ct.company_id) = co.id
    and ${HOLDS} and (c.field <> 'stage' or next.id is not null)
    and (o.status = 'open' or (o.status = 'won' and exists (
      select 1 from crm.call_changes d where d.check_id = c.check_id and d.opportunity_id = c.opportunity_id and d.field = 'stage' and d.state = 'accepted' and d.to_value = o.stage_id::text
    )))`;

const ORDER = "c.created_at desc, lower(o.name), o.id, array_position(array['value', 'close_date', 'stage'], c.field)";

type Row = {
  id: string;
  field: ChangeField;
  from_value: string | null;
  to_value: string;
  currency: string | null;
  quote: string;
  speaker: string | null;
  opportunity_id: string;
  opportunity_name: string;
  named: boolean;
  company_name: string;
  type: "call" | "meeting";
  occurred_at: Date;
  from_stage: string | null;
  to_stage: string | null;
};

function shown(row: Row, value: string | null, stage: string | null) {
  if (row.field === "stage") return stage ?? "Blank";
  if (value === null) return "Blank";
  return row.field === "value" ? formatMoneyWhole(Number(value), row.currency!) : closeDayLabel(value);
}

export async function closeOvertakenChanges(actor: UserActor) {
  await withActor(actor, (db) =>
    db.query(
      `update crm.call_changes c set state = 'closed', updated_at = now() from crm.opportunities o
       where o.id = c.opportunity_id and o.workspace_id = $2 and c.user_id = $1 and c.state = 'waiting' and not ${HOLDS}`,
      [actor.userId, actor.workspaceId],
    ),
  );
}

export async function callChangesInDb(db: Db, actor: UserActor, only: { activityId?: string; id?: string } = {}, limit = CALL_FOLLOW_UP_LIMIT): Promise<CallChangeItem[]> {
  const result = await db.query<Row>(
    `select c.id, c.field, c.from_value, c.to_value, c.currency, c.quote, c.speaker, o.id as opportunity_id, o.name as opportunity_name, co.name as company_name,
       a.type, a.occurred_at, was.name as from_stage, next.name as to_stage,
       exists (
         select 1 from crm.opportunities n left join crm.pipelines p on p.id = n.pipeline_id
         where n.company_id = co.id and n.id <> o.id and n.archived_at is null and n.status = 'open' and coalesce(p.kind, 'sales') = 'sales'
       ) as named
     ${WAITING} and ($3::uuid is null or a.id = $3) and ($4::uuid is null or c.id = $4)
     order by ${ORDER}
     limit $5`,
    [actor.userId, actor.workspaceId, only.activityId ?? null, only.id ?? null, limit],
  );
  return result.rows.map((row) => ({
    id: row.id,
    field: LABELS[row.field],
    from: shown(row, row.from_value, row.from_stage),
    to: shown(row, row.to_value, row.to_stage),
    quote: row.quote,
    who: row.speaker,
    source: { label: ACTIVITY_TYPE_LABELS[row.type], at: row.occurred_at.toISOString(), href: `${dealHref(row.opportunity_id)}?said=${row.id}` },
    opportunity: row.named ? row.opportunity_name : null,
    title: callTitle(null, row.type, row.company_name),
    type: row.type,
    callAt: row.occurred_at.toISOString(),
    opportunityId: row.opportunity_id,
    opportunityName: row.opportunity_name,
  }));
}

export async function listCallChanges(actor: UserActor) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, (db) => callChangesInDb(db, actor));
}

export async function callChangeCountsInDb(db: Db, actor: UserActor, seenAt: string | null) {
  const result = await db.query<{ waiting: number; fresh: number; newest: Date | null }>(
    `select count(*)::int as waiting, count(*) filter (where $3::timestamptz is null or found.created_at > $3)::int as fresh, max(found.created_at) as newest
     from (select c.created_at ${WAITING} order by ${ORDER} limit $4) found`,
    [actor.userId, actor.workspaceId, seenAt, CALL_FOLLOW_UP_LIMIT],
  );
  return result.rows[0];
}

export async function callChangeFocus(actor: UserActor, id: string | null | undefined) {
  if (!id || !isUuid(id)) return null;
  const result = await withActor(actor, (db) =>
    db.query<{ activity_id: string; quote: string; quote_at: number }>(
      "select k.activity_id, c.quote, c.quote_at from crm.call_changes c join crm.call_change_checks k on k.id = c.check_id where c.id = $1 and c.user_id = $2",
      [id, actor.userId],
    ),
  );
  const row = result.rows[0];
  return row ? { activityId: row.activity_id, quote: row.quote, at: row.quote_at, fieldId: id } : null;
}

const gone = () => new CrmError("not_found", "That suggestion has gone.", 404);

async function ownerOf(signedIn: UserActor, id: string) {
  assertScope(signedIn.scopes, "opportunities:write");
  if (!isUuid(id)) throw gone();
  const found = await withActor(signedIn, (db) =>
    db.query<{ workspace_id: string }>("select o.workspace_id from crm.call_changes c join crm.opportunities o on o.id = c.opportunity_id where c.id = $1 and c.user_id = $2", [id, signedIn.userId]),
  );
  if (!found.rows[0]) throw gone();
  const actor = await actorForWorkspace(signedIn, found.rows[0].workspace_id);
  assertScope(actor.scopes, "opportunities:write");
  return actor;
}

type Locked = { state: string; field: ChangeField; to_value: string; opportunity_id: string; activity_id: string; company_id: string; audit_event_id: string | null; holds: boolean };

async function lockInDb(db: Db, actor: UserActor, id: string) {
  await lockNamespace(db, actor.workspaceId, "opportunities");
  const result = await db.query<Locked>(
    `select c.state, c.field, c.to_value, c.opportunity_id, k.activity_id, o.company_id, c.audit_event_id, ${HOLDS} as holds
     from crm.call_changes c join crm.call_change_checks k on k.id = c.check_id join crm.opportunities o on o.id = c.opportunity_id
     where c.id = $1 and c.user_id = $2 and o.workspace_id = $3
     for update of c, o`,
    [id, actor.userId, actor.workspaceId],
  );
  if (!result.rows[0]) throw gone();
  return result.rows[0];
}

function writeFor(change: Locked): OpportunityWrite {
  if (change.field === "value") return { value: change.to_value };
  return change.field === "stage" ? { stageId: change.to_value } : { expectedCloseDate: change.to_value };
}

export async function acceptCallChange(signedIn: UserActor, id: string) {
  const actor = await ownerOf(signedIn, id);
  const refused = await withActor(actor, async (db) => {
    const change = await lockInDb(db, actor, id);
    if (change.state === "accepted") return null;
    if (change.state !== "waiting") return gone();
    if ((await callChangesInDb(db, actor, { id })).length === 0) {
      await db.query("update crm.call_changes set state = 'closed', updated_at = now() where id = $1", [id]);
      return change.holds ? gone() : new CrmError("conflict", `The ${LABELS[change.field].toLowerCase()} has changed since.`, 409);
    }
    await updateOpportunityInDb(db, actor, change.opportunity_id, writeFor(change), {
      operation: "accept_call_change",
      source: "call",
      sourceUrl: `${companyHref(change.company_id)}#activity-${change.activity_id}`,
    });
    await db.query(
      `update crm.call_changes set state = 'accepted', updated_at = now(), audit_event_id = (
         select e.id from crm.audit_events e
         where e.workspace_id = $2 and e.entity_type = 'opportunity' and e.entity_id = $3 and e.operation = 'accept_call_change' and e.created_at = now()
         limit 1
       ) where id = $1`,
      [id, actor.workspaceId, change.opportunity_id],
    );
    return null;
  });
  if (refused) throw refused;
}

export async function dismissCallChange(actor: UserActor, id: string) {
  assertScope(actor.scopes, "crm:read");
  if (!isUuid(id)) throw gone();
  await withActor(actor, (db) => db.query("update crm.call_changes set state = 'dismissed', updated_at = now() where id = $1 and user_id = $2 and state = 'waiting'", [id, actor.userId]));
}

export async function undoCallChange(signedIn: UserActor, id: string) {
  const actor = await ownerOf(signedIn, id);
  await withActor(actor, async (db) => {
    const change = await lockInDb(db, actor, id);
    if (change.state !== "accepted" && change.state !== "dismissed") return;
    if (change.state === "accepted" && change.audit_event_id) await undoAuditEventInDb(db, actor, change.audit_event_id, { operation: "undo_change", source: "web" });
    await db.query(
      `update crm.call_changes c set state = case when exists (
         select 1 from crm.call_changes d where d.user_id = c.user_id and d.opportunity_id = c.opportunity_id and d.field = c.field and d.state = 'waiting'
       ) then 'closed' else 'waiting' end, audit_event_id = null, updated_at = now()
       where c.id = $1`,
      [id],
    );
  });
}
