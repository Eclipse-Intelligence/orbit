import { campaignResults } from "@/lib/campaigns/format";
import { CAMPAIGN_AUDIT_EVENTS } from "@/lib/campaigns/manage";
import { GOAL_MAX } from "@/lib/campaigns/types";
import { getCampaign } from "@/lib/crm/campaigns";
import { scheduleWebhooks, withActor } from "@/lib/crm/context";
import { CrmError, notFound } from "@/lib/crm/errors";
import { isUuid, recordAudit } from "@/lib/crm/mutate";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor, Provenance, UserActor } from "@/lib/crm/types";

const TITLE_MAX = 200;
const BODY_MAX = 20_000;

export async function setCampaignGoal(actor: Actor, campaignId: string, value: unknown, options: { provenance?: Provenance } = {}): Promise<string> {
  assertScope(actor.scopes, "campaigns:write");
  if (actor.type !== "user") throw new CrmError("forbidden", "Only people can change this.", 403);
  if (typeof value !== "string") throw new CrmError("invalid_input", "Enter a goal.", 400);
  const goal = value.replace(/\u0000/g, "").trim();
  if (goal.length > GOAL_MAX) throw new CrmError("invalid_input", `Keep the goal to ${GOAL_MAX.toLocaleString("en-GB")} characters.`, 400);
  if (!isUuid(campaignId)) throw notFound("campaign");
  const provenance = options.provenance ?? { operation: "set_campaign_goal", source: "web" };
  const changed = await withActor(actor, async (db) => {
    const found = await db.query<{ goal: string; name: string; channel: string }>("select goal, name, channel from crm.campaigns where id = $1 and workspace_id = $2 for update", [
      campaignId,
      actor.workspaceId,
    ]);
    const campaign = found.rows[0];
    if (!campaign) throw notFound("campaign");
    if (campaign.goal === goal) return false;
    await db.query("update crm.campaigns set goal = $3 where id = $1 and workspace_id = $2", [campaignId, actor.workspaceId, goal]);
    await recordAudit(db, actor, CAMPAIGN_AUDIT_EVENTS.goalChanged, "campaign", campaignId, provenance, {
      campaign: campaign.name,
      channel: campaign.channel,
      before: { goal: campaign.goal },
      after: { goal },
    });
    return true;
  });
  if (changed) scheduleWebhooks();
  return goal;
}

export function campaignNoteProblem(body: string) {
  const length = body.replace(/\u0000/g, "").trim().length;
  if (length === 0) return "The note is empty.";
  return length > BODY_MAX ? `Keep the note to ${BODY_MAX.toLocaleString("en-GB")} characters.` : null;
}

export async function addCampaignNote(
  actor: UserActor,
  campaignId: string,
  input: { title: string; body: string; workflowId: string; dedupeKey: string },
  provenance: Provenance,
): Promise<{ id: string; added: boolean }> {
  assertScope(actor.scopes, "campaigns:write");
  const title = input.title.replace(/\u0000/g, "").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
  const body = input.body.replace(/\u0000/g, "").trim();
  const problem = campaignNoteProblem(body);
  if (problem) throw new CrmError("invalid_input", problem, 400);
  const campaign = await getCampaign(actor, campaignId);
  const saved = await withActor(actor, async (db) => {
    const created = await db.query<{ id: string }>(
      `insert into crm.campaign_notes (workspace_id, campaign_id, title, body, workflow_id, workflow_name, steps, results, dedupe_key, created_by)
       select $1, $2, $3, $4, w.id, w.name, $6::jsonb, $7::jsonb, $8, $9
       from crm.workflows w where w.id = $5 and w.workspace_id = $1
       on conflict (campaign_id, dedupe_key) do nothing
       returning id`,
      [actor.workspaceId, campaign.id, title, body, input.workflowId, JSON.stringify(campaign.sequence), JSON.stringify(campaignResults(campaign)), input.dedupeKey, actor.userId],
    );
    const id = created.rows[0]?.id;
    if (!id) {
      const earlier = await db.query<{ id: string }>("select id from crm.campaign_notes where campaign_id = $1 and dedupe_key = $2", [campaign.id, input.dedupeKey]);
      if (!earlier.rows[0]) throw notFound("workflow");
      return { id: earlier.rows[0].id, added: false };
    }
    await recordAudit(db, actor, CAMPAIGN_AUDIT_EVENTS.noteAdded, "campaign", campaign.id, provenance, {
      campaign: campaign.name,
      channel: campaign.channel,
      noteId: id,
      title,
    });
    return { id, added: true };
  });
  if (saved.added) scheduleWebhooks();
  return saved;
}

export async function deleteCampaignNote(actor: Actor, campaignId: string, noteId: string, options: { provenance?: Provenance } = {}): Promise<void> {
  assertScope(actor.scopes, "campaigns:write");
  if (actor.type !== "user") throw new CrmError("forbidden", "Only people can delete this.", 403);
  if (!isUuid(campaignId)) throw notFound("campaign");
  if (!isUuid(noteId)) throw notFound("note");
  const provenance = options.provenance ?? { operation: "delete_campaign_note", source: "web" };
  const deleted = await withActor(actor, async (db) => {
    const found = await db.query<{ name: string; channel: string }>("select name, channel from crm.campaigns where id = $1 and workspace_id = $2", [campaignId, actor.workspaceId]);
    const campaign = found.rows[0];
    if (!campaign) throw notFound("campaign");
    const removed = await db.query<{ title: string }>("delete from crm.campaign_notes where id = $1 and campaign_id = $2 and workspace_id = $3 returning title", [noteId, campaignId, actor.workspaceId]);
    const note = removed.rows[0];
    if (!note) return false;
    await recordAudit(db, actor, CAMPAIGN_AUDIT_EVENTS.noteDeleted, "campaign", campaignId, provenance, {
      campaign: campaign.name,
      channel: campaign.channel,
      noteId,
      title: note.title,
    });
    return true;
  });
  if (deleted) scheduleWebhooks();
}
