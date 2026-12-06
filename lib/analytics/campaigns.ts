import { listAnalyticsMembersInDb } from "@/lib/analytics/pipeline";
import { bucketKeyFor, buildTimeBuckets, ratioOf, resolveAnalyticsScope } from "@/lib/analytics/scope";
import type {
  CampaignAnalytics,
  CampaignBreakdownRow,
  CampaignSenderRow,
  CampaignWaitingReply,
  MoneyTotal,
  ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { campaignThreadPath, positiveCategory } from "@/lib/campaigns/format";
import { CAMPAIGN_CHANNELS, type CampaignChannel, type CampaignEventKind, type CampaignProviderId, type CampaignStatus } from "@/lib/campaigns/types";
import { withActor } from "@/lib/crm/context";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

const QUIET_CATEGORIES = new Set(["not interested", "out of office"]);

const OUTREACH_KINDS = new Set<CampaignEventKind>(["sent", "invite_sent", "message_sent", "inmail_sent"]);
const WARMUP_KINDS = new Set<CampaignEventKind>(["profile_viewed", "post_liked", "followed"]);

type CampaignRow = {
  id: string;
  provider: CampaignProviderId;
  channel: CampaignChannel;
  name: string;
  status: CampaignStatus;
  sender_ids: string[];
};

type SenderRow = {
  id: string;
  provider: CampaignProviderId;
  external_id: string;
  name: string;
  email: string | null;
  user_id: string | null;
  owner_name: string | null;
};

type ProfileEmailRow = {
  user_id: string;
  owner_name: string;
  email: string | null;
  other_emails: string[] | null;
};

type EventRow = {
  campaign_id: string;
  prospect_id: string;
  kind: CampaignEventKind;
  occurred_at: Date;
  from_email: string | null;
};

type ProspectRow = {
  id: string;
  campaign_id: string;
  contact_id: string | null;
  company_id: string | null;
  sender_id: string | null;
  category: string | null;
  replied_at: Date | null;
  name: string;
  company_name: string | null;
};

type OutboundSenderRow = {
  prospect_id: string;
  from_address: string | null;
  sent_by_user_id: string | null;
};

type WaitingRow = {
  prospect_id: string;
  campaign_id: string;
  campaign_name: string;
  channel: CampaignChannel;
  category: string | null;
  sender_id: string | null;
  name: string;
  company_name: string | null;
  last_in: Date;
};

type AttributedOpportunityRow = {
  id: string;
  company_id: string;
  primary_contact_id: string | null;
  status: "open" | "won" | "lost";
  value: string | null;
  currency: string;
  created_at: Date;
};

function extractAddress(raw: string | null | undefined) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bracketed = trimmed.match(/<([^<>]+)>/);
  const value = (bracketed?.[1] ?? trimmed).trim().toLowerCase();
  return value.includes("@") ? value : null;
}

function addMoney(target: Map<string, number>, currency: string, amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const code = currency.toUpperCase();
  target.set(code, Math.round(((target.get(code) ?? 0) + amount) * 100) / 100);
}

function toMoneyTotals(map: Map<string, number>): MoneyTotal[] {
  return [...map.entries()]
    .filter(([, amount]) => amount > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, amount]) => ({ currency, amount }));
}

export function parseCampaignChannelFilter(value: unknown): "all" | CampaignChannel {
  if (typeof value === "string" && (CAMPAIGN_CHANNELS as readonly string[]).includes(value)) {
    return value as CampaignChannel;
  }
  return "all";
}

export async function getCampaignAnalyticsInDb(
  db: Db,
  actor: Actor,
  scope: ResolvedAnalyticsScope,
  options: { channel?: unknown } = {},
): Promise<CampaignAnalytics> {
  const channelFilter = parseCampaignChannelFilter(options.channel);
  const since = new Date(scope.since);
  const until = new Date(scope.until);
  const previousSince = new Date(scope.previousSince);
  const previousUntil = new Date(scope.previousUntil);

  const [campaignRes, senderRes, profileRes] = [
    await db.query<CampaignRow>(
      `select id, provider, channel, name, status, sender_ids
       from crm.campaigns
       where workspace_id = $1
       order by case status when 'active' then 0 when 'paused' then 1 when 'drafted' then 2 else 3 end, lower(name), id`,
      [actor.workspaceId],
    ),
    await db.query<SenderRow>(
      `select s.id, s.provider, s.external_id, s.name, s.email, s.user_id,
              coalesce(nullif(btrim(p.full_name), ''), p.email) as owner_name
       from crm.campaign_senders s
       left join crm.profiles p on p.id = s.user_id
       where s.workspace_id = $1
       order by lower(s.name), s.external_id`,
      [actor.workspaceId],
    ),
    await db.query<ProfileEmailRow>(
      `select m.user_id,
              coalesce(nullif(btrim(p.full_name), ''), p.email, 'Unnamed') as owner_name,
              p.email,
              p.other_emails
       from crm.workspace_members m
       join crm.profiles p on p.id = m.user_id
       where m.workspace_id = $1`,
      [actor.workspaceId],
    ),
  ];

  const allCampaigns = campaignRes.rows;
  const campaignById = new Map(allCampaigns.map((item) => [item.id, item]));
  const senders = senderRes.rows;
  const senderByKey = new Map(senders.map((item) => [`${item.provider}:${item.external_id}`, item]));

  const emailToOwner = new Map<string, { userId: string; name: string }>();
  const ownerEmails = new Set<string>();
  for (const row of profileRes.rows) {
    const candidates = [row.email, ...(row.other_emails ?? [])];
    for (const candidate of candidates) {
      const addr = extractAddress(candidate);
      if (!addr) continue;
      if (!emailToOwner.has(addr)) emailToOwner.set(addr, { userId: row.user_id, name: row.owner_name });
      if (scope.ownerId && row.user_id === scope.ownerId) ownerEmails.add(addr);
    }
  }

  const ownerLinkedinSenderIds = new Set<string>();
  if (scope.ownerId) {
    for (const sender of senders) {
      if (sender.user_id === scope.ownerId) ownerLinkedinSenderIds.add(sender.external_id);
    }
  }

  const eventsRes = await db.query<EventRow>(
    `select campaign_id, prospect_id, kind, occurred_at,
            nullif(btrim(coalesce(payload->>'fromEmail', payload->>'from_email', '')), '') as from_email
     from crm.campaign_events
     where workspace_id = $1
       and occurred_at >= $2
       and occurred_at <= $3
     order by occurred_at, id`,
    [actor.workspaceId, scope.previousSince, scope.until],
  );

  const waitingRes = await db.query<WaitingRow>(
    `with talked as (
       select m.prospect_id,
              max(m.sent_at) filter (where m.direction = 'inbound' and not m.automatic) as last_in,
              max(m.sent_at) filter (where m.direction = 'outbound' and coalesce(m.send_state, 'sent') <> 'failed') as last_out
       from crm.campaign_messages m
       where m.workspace_id = $1
       group by m.prospect_id
     )
     select p.id as prospect_id,
            p.campaign_id,
            k.name as campaign_name,
            k.channel,
            p.category,
            p.sender_id,
            coalesce(
              nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), ''),
              nullif(btrim(concat_ws(' ', p.lead->>'firstName', p.lead->>'lastName')), ''),
              c.email, p.email, p.linkedin, 'Unnamed'
            ) as name,
            coalesce(co.name, nullif(p.lead->>'companyName', '')) as company_name,
            t.last_in
     from talked t
     join crm.campaign_prospects p on p.id = t.prospect_id and p.workspace_id = $1
     join crm.campaigns k on k.id = p.campaign_id
     left join crm.contacts c on c.id = p.contact_id
     left join crm.companies co on co.id = coalesce(p.company_id, c.company_id)
     where t.last_in is not null
       and (t.last_out is null or t.last_in > t.last_out)
     order by t.last_in desc
     limit 50`,
    [actor.workspaceId],
  );

  const relevantProspectIds = new Set<string>();
  for (const ev of eventsRes.rows) relevantProspectIds.add(ev.prospect_id);
  for (const row of waitingRes.rows) relevantProspectIds.add(row.prospect_id);

  const prospectIdList = [...relevantProspectIds];
  const prospectById = new Map<string, ProspectRow>();
  const outboundByProspect = new Map<string, { addresses: Set<string>; userIds: Set<string>; latestAddress: string | null }>();

  if (prospectIdList.length > 0) {
    const prospectsRes = await db.query<ProspectRow>(
      `select p.id, p.campaign_id, p.contact_id, coalesce(p.company_id, c.company_id) as company_id,
              p.sender_id, p.category, p.replied_at,
              coalesce(
                nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), ''),
                nullif(btrim(concat_ws(' ', p.lead->>'firstName', p.lead->>'lastName')), ''),
                c.email, p.email, p.linkedin, 'Unnamed'
              ) as name,
              coalesce(co.name, nullif(p.lead->>'companyName', '')) as company_name
       from crm.campaign_prospects p
       left join crm.contacts c on c.id = p.contact_id
       left join crm.companies co on co.id = coalesce(p.company_id, c.company_id)
       where p.workspace_id = $1 and p.id = any($2::uuid[])`,
      [actor.workspaceId, prospectIdList],
    );
    for (const row of prospectsRes.rows) prospectById.set(row.id, row);

    const outboundRes = await db.query<OutboundSenderRow>(
      `select prospect_id, from_address, sent_by_user_id
       from crm.campaign_messages
       where workspace_id = $1
         and prospect_id = any($2::uuid[])
         and direction = 'outbound'
         and coalesce(send_state, 'sent') <> 'failed'
       order by sent_at desc, id`,
      [actor.workspaceId, prospectIdList],
    );
    for (const row of outboundRes.rows) {
      const entry = outboundByProspect.get(row.prospect_id) ?? {
        addresses: new Set<string>(),
        userIds: new Set<string>(),
        latestAddress: null,
      };
      const addr = extractAddress(row.from_address);
      if (addr) {
        entry.addresses.add(addr);
        if (!entry.latestAddress) entry.latestAddress = addr;
      }
      if (row.sent_by_user_id) entry.userIds.add(row.sent_by_user_id);
      outboundByProspect.set(row.prospect_id, entry);
    }
  }

  const eventFromEmailsByProspect = new Map<string, Set<string>>();
  for (const ev of eventsRes.rows) {
    const addr = extractAddress(ev.from_email);
    if (!addr) continue;
    const set = eventFromEmailsByProspect.get(ev.prospect_id) ?? new Set<string>();
    set.add(addr);
    eventFromEmailsByProspect.set(ev.prospect_id, set);
  }

  function prospectMatchesOwner(prospectId: string, campaign: CampaignRow) {
    if (!scope.ownerId) return true;
    const prospect = prospectById.get(prospectId);
    if (campaign.channel === "linkedin") {
      if (prospect?.sender_id) return ownerLinkedinSenderIds.has(prospect.sender_id);
      return campaign.sender_ids.length > 0 && campaign.sender_ids.every((id) => ownerLinkedinSenderIds.has(id));
    }
    const outbound = outboundByProspect.get(prospectId);
    if (outbound) {
      if (outbound.userIds.has(scope.ownerId)) return true;
      for (const addr of outbound.addresses) {
        if (ownerEmails.has(addr)) return true;
      }
    }
    const evEmails = eventFromEmailsByProspect.get(prospectId);
    if (evEmails) {
      for (const addr of evEmails) {
        if (ownerEmails.has(addr)) return true;
      }
    }
    return false;
  }

  const ownerCampaignIds = new Set<string>();
  for (const campaign of allCampaigns) {
    if (!scope.ownerId) {
      ownerCampaignIds.add(campaign.id);
      continue;
    }
    if (campaign.channel === "linkedin" && campaign.sender_ids.some((id) => ownerLinkedinSenderIds.has(id))) {
      ownerCampaignIds.add(campaign.id);
    }
  }
  for (const ev of eventsRes.rows) {
    const campaign = campaignById.get(ev.campaign_id);
    if (campaign && prospectMatchesOwner(ev.prospect_id, campaign)) {
      ownerCampaignIds.add(campaign.id);
    }
  }
  for (const row of waitingRes.rows) {
    const campaign = campaignById.get(row.campaign_id);
    if (campaign && prospectMatchesOwner(row.prospect_id, campaign)) {
      ownerCampaignIds.add(campaign.id);
    }
  }

  const scopedCampaignsAllChannels = allCampaigns.filter((item) => ownerCampaignIds.has(item.id));
  const hasEmail = scopedCampaignsAllChannels.some((item) => item.channel === "email");
  const hasLinkedin = scopedCampaignsAllChannels.some((item) => item.channel === "linkedin");

  const scopedCampaigns = scopedCampaignsAllChannels.filter(
    (item) => channelFilter === "all" || item.channel === channelFilter,
  );
  const allowedCampaignIds = new Set(scopedCampaigns.map((item) => item.id));

  const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
  const trendMap = new Map(
    buckets.map((b) => [b.key, { key: b.key, label: b.label, outreach: 0, accepted: 0, replied: 0 }]),
  );

  let outreachEvents = 0;
  let previousOutreachEvents = 0;
  let warmupEvents = 0;
  let emailSent = 0;
  let linkedinInvites = 0;
  let linkedinMessages = 0;

  const contactedSet = new Set<string>();
  const previousContactedSet = new Set<string>();
  const inviteSentSet = new Set<string>();
  const previousInviteSentSet = new Set<string>();
  const inviteAcceptedSet = new Set<string>();
  const previousInviteAcceptedSet = new Set<string>();
  const emailSentSet = new Set<string>();
  const emailOpenedSet = new Set<string>();
  const repliedSet = new Set<string>();
  const previousRepliedSet = new Set<string>();
  const bouncedSet = new Set<string>();
  const unsubscribedSet = new Set<string>();

  type CampaignAcc = {
    campaign: CampaignRow;
    contacted: Set<string>;
    outreachEvents: number;
    inviteSent: Set<string>;
    inviteAccepted: Set<string>;
    emailSent: Set<string>;
    emailOpened: Set<string>;
    replied: Set<string>;
    positive: Set<string>;
    opportunities: Set<string>;
    opportunityValue: Map<string, number>;
  };

  const campaignAccMap = new Map<string, CampaignAcc>(
    scopedCampaigns.map((campaign) => [
      campaign.id,
      {
        campaign,
        contacted: new Set(),
        outreachEvents: 0,
        inviteSent: new Set(),
        inviteAccepted: new Set(),
        emailSent: new Set(),
        emailOpened: new Set(),
        replied: new Set(),
        positive: new Set(),
        opportunities: new Set(),
        opportunityValue: new Map(),
      },
    ]),
  );

  type SenderAcc = {
    key: string;
    name: string;
    detail: string | null;
    channel: CampaignChannel;
    ownerName: string | null;
    contacted: Set<string>;
    outreachEvents: number;
    inviteSent: Set<string>;
    inviteAccepted: Set<string>;
    emailSent: Set<string>;
    emailOpened: Set<string>;
    replied: Set<string>;
  };

  const senderAccMap = new Map<string, SenderAcc>();

  function senderAccFor(prospectId: string, campaign: CampaignRow) {
    const prospect = prospectById.get(prospectId);
    if (campaign.channel === "linkedin") {
      const externalId =
        prospect?.sender_id ?? (campaign.sender_ids.length === 1 ? campaign.sender_ids[0] : null);
      if (!externalId) return null;
      const meta = senderByKey.get(`${campaign.provider}:${externalId}`);
      const key = `linkedin:${externalId}`;
      const existing = senderAccMap.get(key);
      if (existing) return existing;
      const created: SenderAcc = {
        key,
        name: meta?.name?.trim() || meta?.owner_name || `LinkedIn ${externalId}`,
        detail: meta?.email ?? null,
        channel: "linkedin",
        ownerName: meta?.owner_name ?? null,
        contacted: new Set(),
        outreachEvents: 0,
        inviteSent: new Set(),
        inviteAccepted: new Set(),
        emailSent: new Set(),
        emailOpened: new Set(),
        replied: new Set(),
      };
      senderAccMap.set(key, created);
      return created;
    }
    const outbound = outboundByProspect.get(prospectId);
    const evEmails = eventFromEmailsByProspect.get(prospectId);
    const addr = outbound?.latestAddress ?? (evEmails ? [...evEmails][0] : null);
    if (!addr) return null;
    const key = `email:${addr}`;
    const existing = senderAccMap.get(key);
    if (existing) return existing;
    const owner = emailToOwner.get(addr);
    const created: SenderAcc = {
      key,
      name: addr,
      detail: null,
      channel: "email",
      ownerName: owner?.name ?? null,
      contacted: new Set(),
      outreachEvents: 0,
      inviteSent: new Set(),
      inviteAccepted: new Set(),
      emailSent: new Set(),
      emailOpened: new Set(),
      replied: new Set(),
    };
    senderAccMap.set(key, created);
    return created;
  }

  const earliestTouchByContact = new Map<string, { at: Date; campaignIds: Set<string> }>();
  const earliestTouchByCompany = new Map<string, { at: Date; campaignIds: Set<string> }>();

  function recordTouch(prospectId: string, campaignId: string, occurredAt: Date) {
    const prospect = prospectById.get(prospectId);
    if (!prospect) return;
    if (prospect.contact_id) {
      const prev = earliestTouchByContact.get(prospect.contact_id);
      if (!prev) {
        earliestTouchByContact.set(prospect.contact_id, { at: occurredAt, campaignIds: new Set([campaignId]) });
      } else {
        if (occurredAt < prev.at) prev.at = occurredAt;
        prev.campaignIds.add(campaignId);
      }
    }
    if (prospect.company_id) {
      const prev = earliestTouchByCompany.get(prospect.company_id);
      if (!prev) {
        earliestTouchByCompany.set(prospect.company_id, { at: occurredAt, campaignIds: new Set([campaignId]) });
      } else {
        if (occurredAt < prev.at) prev.at = occurredAt;
        prev.campaignIds.add(campaignId);
      }
    }
  }

  for (const ev of eventsRes.rows) {
    if (!allowedCampaignIds.has(ev.campaign_id)) continue;
    const campaign = campaignById.get(ev.campaign_id);
    if (!campaign) continue;
    if (!prospectMatchesOwner(ev.prospect_id, campaign)) continue;

    const inCurrent = ev.occurred_at >= since && ev.occurred_at <= until;
    const inPrevious = ev.occurred_at >= previousSince && ev.occurred_at < previousUntil;
    if (!inCurrent && !inPrevious) continue;

    if (inCurrent) {
      const campAcc = campaignAccMap.get(campaign.id);
      const sendAcc = senderAccFor(ev.prospect_id, campaign);
      const point = trendMap.get(bucketKeyFor(ev.occurred_at, scope.bucket));

      if (OUTREACH_KINDS.has(ev.kind)) {
        outreachEvents += 1;
        contactedSet.add(ev.prospect_id);
        recordTouch(ev.prospect_id, campaign.id, ev.occurred_at);
        if (ev.kind === "sent") {
          emailSent += 1;
          emailSentSet.add(ev.prospect_id);
        } else if (ev.kind === "invite_sent") {
          linkedinInvites += 1;
          inviteSentSet.add(ev.prospect_id);
        } else {
          linkedinMessages += 1;
        }
        if (point) point.outreach += 1;
        if (campAcc) {
          campAcc.outreachEvents += 1;
          campAcc.contacted.add(ev.prospect_id);
          if (ev.kind === "sent") campAcc.emailSent.add(ev.prospect_id);
          if (ev.kind === "invite_sent") campAcc.inviteSent.add(ev.prospect_id);
        }
        if (sendAcc) {
          sendAcc.outreachEvents += 1;
          sendAcc.contacted.add(ev.prospect_id);
          if (ev.kind === "sent") sendAcc.emailSent.add(ev.prospect_id);
          if (ev.kind === "invite_sent") sendAcc.inviteSent.add(ev.prospect_id);
        }
      } else if (WARMUP_KINDS.has(ev.kind)) {
        warmupEvents += 1;
      } else if (ev.kind === "invite_accepted") {
        inviteAcceptedSet.add(ev.prospect_id);
        if (point) point.accepted += 1;
        if (campAcc) campAcc.inviteAccepted.add(ev.prospect_id);
        if (sendAcc) sendAcc.inviteAccepted.add(ev.prospect_id);
      } else if (ev.kind === "opened") {
        emailOpenedSet.add(ev.prospect_id);
        if (campAcc) campAcc.emailOpened.add(ev.prospect_id);
        if (sendAcc) sendAcc.emailOpened.add(ev.prospect_id);
      } else if (ev.kind === "replied") {
        repliedSet.add(ev.prospect_id);
        contactedSet.add(ev.prospect_id);
        recordTouch(ev.prospect_id, campaign.id, ev.occurred_at);
        if (point) point.replied += 1;
        if (campAcc) {
          campAcc.replied.add(ev.prospect_id);
          campAcc.contacted.add(ev.prospect_id);
          const prospect = prospectById.get(ev.prospect_id);
          if (positiveCategory(prospect?.category)) campAcc.positive.add(ev.prospect_id);
        }
        if (sendAcc) {
          sendAcc.replied.add(ev.prospect_id);
          sendAcc.contacted.add(ev.prospect_id);
        }
      } else if (ev.kind === "bounced") {
        bouncedSet.add(ev.prospect_id);
      } else if (ev.kind === "unsubscribed") {
        unsubscribedSet.add(ev.prospect_id);
      }
    } else if (inPrevious) {
      if (OUTREACH_KINDS.has(ev.kind)) {
        previousOutreachEvents += 1;
        previousContactedSet.add(ev.prospect_id);
        if (ev.kind === "invite_sent") previousInviteSentSet.add(ev.prospect_id);
      } else if (ev.kind === "invite_accepted") {
        previousInviteAcceptedSet.add(ev.prospect_id);
      } else if (ev.kind === "replied") {
        previousRepliedSet.add(ev.prospect_id);
        previousContactedSet.add(ev.prospect_id);
      }
    }
  }

  let positiveCount = 0;
  for (const prospectId of repliedSet) {
    const prospect = prospectById.get(prospectId);
    if (positiveCategory(prospect?.category)) positiveCount += 1;
  }

  const attributedPipelineMap = new Map<string, number>();
  const attributedWonMap = new Map<string, number>();
  let attributedOpportunityCount = 0;
  let attributedWonCount = 0;

  const touchContactIds = [...earliestTouchByContact.keys()];
  const touchCompanyIds = [...earliestTouchByCompany.keys()];

  if (touchContactIds.length > 0 || touchCompanyIds.length > 0) {
    const oppRes = await db.query<AttributedOpportunityRow>(
      `select id, company_id, primary_contact_id, status, value, currency, created_at
       from crm.opportunities
       where workspace_id = $1
         and archived_at is null
         and ($2::uuid is null or coalesce(owner_id, created_by_user_id) = $2::uuid)
         and (
           (cardinality($3::uuid[]) > 0 and primary_contact_id = any($3::uuid[]))
           or (cardinality($4::uuid[]) > 0 and company_id = any($4::uuid[]))
         )`,
      [actor.workspaceId, scope.ownerId, touchContactIds, touchCompanyIds],
    );

    for (const opp of oppRes.rows) {
      const contactTouch = opp.primary_contact_id ? earliestTouchByContact.get(opp.primary_contact_id) : undefined;
      const companyTouch = earliestTouchByCompany.get(opp.company_id);
      const matchedCampaigns = new Set<string>();
      if (contactTouch && opp.created_at >= contactTouch.at) {
        for (const id of contactTouch.campaignIds) matchedCampaigns.add(id);
      }
      if (companyTouch && opp.created_at >= companyTouch.at) {
        for (const id of companyTouch.campaignIds) matchedCampaigns.add(id);
      }
      if (matchedCampaigns.size === 0) continue;

      attributedOpportunityCount += 1;
      const amount = opp.value ? Number(opp.value) : 0;
      addMoney(attributedPipelineMap, opp.currency, amount);
      if (opp.status === "won") {
        attributedWonCount += 1;
        addMoney(attributedWonMap, opp.currency, amount);
      }
      for (const campaignId of matchedCampaigns) {
        const acc = campaignAccMap.get(campaignId);
        if (acc && !acc.opportunities.has(opp.id)) {
          acc.opportunities.add(opp.id);
          addMoney(acc.opportunityValue, opp.currency, amount);
        }
      }
    }
  }

  const waitingReplies: CampaignWaitingReply[] = [];
  for (const row of waitingRes.rows) {
    if (!allowedCampaignIds.has(row.campaign_id)) continue;
    const campaign = campaignById.get(row.campaign_id);
    if (!campaign) continue;
    if (!prospectMatchesOwner(row.prospect_id, campaign)) continue;
    if (QUIET_CATEGORIES.has((row.category ?? "").trim().toLowerCase())) continue;
    waitingReplies.push({
      prospectId: row.prospect_id,
      name: row.name,
      companyName: row.company_name,
      campaignName: row.campaign_name,
      channel: row.channel,
      category: row.category,
      lastInboundAt: row.last_in.toISOString(),
      href: campaignThreadPath(row.prospect_id),
    });
  }

  const campaignRows: CampaignBreakdownRow[] = [...campaignAccMap.values()]
    .map((acc) => {
      const isLinkedin = acc.campaign.channel === "linkedin";
      const acceptedOrOpened = isLinkedin ? acc.inviteAccepted.size : acc.emailOpened.size;
      const denom = isLinkedin ? acc.inviteSent.size : acc.emailSent.size;
      return {
        id: acc.campaign.id,
        name: acc.campaign.name || "Untitled campaign",
        href: `/campaigns/${acc.campaign.id}`,
        provider: acc.campaign.provider,
        channel: acc.campaign.channel,
        status: acc.campaign.status,
        contacted: acc.contacted.size,
        outreachEvents: acc.outreachEvents,
        acceptedOrOpened,
        acceptedOrOpenedRate: ratioOf(acceptedOrOpened, denom),
        replied: acc.replied.size,
        replyRate: ratioOf(acc.replied.size, acc.contacted.size),
        positive: acc.positive.size,
        opportunities: acc.opportunities.size,
        opportunityValue: toMoneyTotals(acc.opportunityValue),
      };
    })
    .sort((a, b) => b.replied - a.replied || b.contacted - a.contacted || a.name.localeCompare(b.name));

  const senderRows: CampaignSenderRow[] = [...senderAccMap.values()]
    .map((acc) => {
      const isLinkedin = acc.channel === "linkedin";
      const acceptedOrOpened = isLinkedin ? acc.inviteAccepted.size : acc.emailOpened.size;
      const denom = isLinkedin ? acc.inviteSent.size : acc.emailSent.size;
      return {
        key: acc.key,
        name: acc.name,
        detail: acc.detail,
        channel: acc.channel,
        ownerName: acc.ownerName,
        contacted: acc.contacted.size,
        outreachEvents: acc.outreachEvents,
        acceptedOrOpened,
        acceptedOrOpenedRate: ratioOf(acceptedOrOpened, denom),
        replied: acc.replied.size,
        replyRate: ratioOf(acc.replied.size, acc.contacted.size),
      };
    })
    .sort((a, b) => b.replied - a.replied || b.contacted - a.contacted || a.name.localeCompare(b.name));

  return {
    scope,
    channelFilter,
    hasEmail,
    hasLinkedin,
    activeCampaigns: scopedCampaigns.filter((item) => item.status === "active").length,
    totalCampaigns: scopedCampaigns.length,
    outreachEvents,
    previousOutreachEvents,
    warmupEvents,
    emailSent,
    linkedinInvites,
    linkedinMessages,
    contactedCount: contactedSet.size,
    previousContactedCount: previousContactedSet.size,
    inviteSentProspects: inviteSentSet.size,
    inviteAcceptedProspects: inviteAcceptedSet.size,
    acceptanceRate: ratioOf(inviteAcceptedSet.size, inviteSentSet.size),
    previousAcceptanceRate: ratioOf(previousInviteAcceptedSet.size, previousInviteSentSet.size),
    emailSentProspects: emailSentSet.size,
    emailOpenedProspects: emailOpenedSet.size,
    emailOpenRate: ratioOf(emailOpenedSet.size, emailSentSet.size),
    repliedCount: repliedSet.size,
    previousRepliedCount: previousRepliedSet.size,
    replyRate: ratioOf(repliedSet.size, contactedSet.size),
    previousReplyRate: ratioOf(previousRepliedSet.size, previousContactedSet.size),
    positiveCount,
    bouncedCount: bouncedSet.size,
    unsubscribedCount: unsubscribedSet.size,
    attributedOpportunityCount,
    attributedWonCount,
    attributedPipelineValue: toMoneyTotals(attributedPipelineMap),
    attributedWonValue: toMoneyTotals(attributedWonMap),
    needsReplyCount: waitingReplies.length,
    waitingReplies,
    trend: buckets.map((b) => trendMap.get(b.key)!),
    campaigns: campaignRows,
    senders: senderRows,
  };
}

export async function getCampaignAnalytics(
  actor: Actor,
  options: { range?: unknown; member?: unknown; channel?: unknown; now?: Date } = {},
) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    const scope = resolveAnalyticsScope(actor, options, members);
    const data = await getCampaignAnalyticsInDb(db, actor, scope, { channel: options.channel });
    return { data, members };
  });
}
