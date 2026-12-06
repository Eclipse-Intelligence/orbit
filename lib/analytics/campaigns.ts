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
import { waitingPeopleInDb } from "@/lib/campaigns/conversations";
import { campaignThreadPath, positiveCategory } from "@/lib/campaigns/format";
import { CAMPAIGN_CHANNELS, type CampaignChannel, type CampaignEventKind, type CampaignProviderId, type CampaignStatus } from "@/lib/campaigns/types";
import { withActor } from "@/lib/crm/context";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";

const WAITING_SHOWN = 8;

const OUTREACH_KINDS = new Set<CampaignEventKind>(["sent", "invite_sent", "message_sent", "inmail_sent"]);
const WARMUP_KINDS = new Set<CampaignEventKind>(["profile_viewed", "post_liked", "followed"]);
const TOUCH_KINDS: CampaignEventKind[] = [...OUTREACH_KINDS, "replied"];

type CampaignRow = {
  id: string;
  provider: CampaignProviderId;
  channel: CampaignChannel;
  name: string;
  status: CampaignStatus;
  sender_ids: string[];
};

type SenderRow = {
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
  prospect_id: string;
  kind: CampaignEventKind;
  occurred_at: Date;
};

type ProspectRow = {
  id: string;
  campaign_id: string;
  sender_id: string | null;
  category: string | null;
  added_by_user_id: string | null;
};

type OutboundRow = {
  prospect_id: string;
  from_address: string | null;
  sent_by_user_id: string | null;
};

type AttributedRow = {
  opportunity_id: string;
  status: "open" | "won" | "lost";
  value: string | null;
  currency: string;
  prospect_id: string;
};

type Outcome = {
  outreachEvents: number;
  contacted: boolean;
  invited: boolean;
  accepted: boolean;
  emailed: boolean;
  opened: boolean;
  replied: boolean;
  bounced: boolean;
  unsubscribed: boolean;
};

function outcomeOf(events: EventRow[]): Outcome {
  const outreach = events.filter((event) => OUTREACH_KINDS.has(event.kind));
  const contactedAt = outreach[0]?.occurred_at ?? null;
  const emailedAt = outreach.find((event) => event.kind === "sent")?.occurred_at ?? null;
  const invited = outreach.some((event) => event.kind === "invite_sent");
  const followed = (kind: CampaignEventKind, from: Date | null) =>
    from !== null && events.some((event) => event.kind === kind && event.occurred_at >= from);
  return {
    outreachEvents: outreach.length,
    contacted: contactedAt !== null,
    invited,
    accepted: invited && events.some((event) => event.kind === "invite_accepted"),
    emailed: emailedAt !== null,
    opened: followed("opened", emailedAt),
    replied: followed("replied", contactedAt),
    bounced: followed("bounced", emailedAt),
    unsubscribed: followed("unsubscribed", contactedAt),
  };
}

function emptyTally() {
  return { outreachEvents: 0, contacted: 0, invited: 0, accepted: 0, emailed: 0, opened: 0, replied: 0, positive: 0, bounced: 0, unsubscribed: 0 };
}

type Tally = ReturnType<typeof emptyTally>;

function addOutcome(tally: Tally, outcome: Outcome, category: string | null) {
  tally.outreachEvents += outcome.outreachEvents;
  for (const key of ["contacted", "invited", "accepted", "emailed", "opened", "replied", "bounced", "unsubscribed"] as const) {
    if (outcome[key]) tally[key] += 1;
  }
  if (outcome.replied && positiveCategory(category)) tally.positive += 1;
}

function tallyRow(tally: Tally, channel: CampaignChannel) {
  const acceptedOrOpened = channel === "linkedin" ? tally.accepted : tally.opened;
  return {
    contacted: tally.contacted,
    outreachEvents: tally.outreachEvents,
    acceptedOrOpened,
    acceptedOrOpenedRate: ratioOf(acceptedOrOpened, channel === "linkedin" ? tally.invited : tally.emailed),
    replied: tally.replied,
    replyRate: ratioOf(tally.replied, tally.contacted),
  };
}

function onlyOne<T>(values: Iterable<T>): T | null {
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : null;
}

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
  const previousUntil = new Date(scope.previousUntil);

  const allCampaigns = (
    await db.query<CampaignRow>(
      `select id, provider, channel, name, status, sender_ids
       from crm.campaigns
       where workspace_id = $1
       order by case status when 'active' then 0 when 'paused' then 1 when 'drafted' then 2 else 3 end, lower(name), id`,
      [actor.workspaceId],
    )
  ).rows;
  const senders = (
    await db.query<SenderRow>(
      `select s.provider, s.external_id, s.name, s.email, s.user_id,
              coalesce(nullif(btrim(p.full_name), ''), p.email) as owner_name
       from crm.campaign_senders s
       left join crm.profiles p on p.id = s.user_id
       where s.workspace_id = $1`,
      [actor.workspaceId],
    )
  ).rows;
  const profiles = (
    await db.query<ProfileEmailRow>(
      `select m.user_id,
              coalesce(nullif(btrim(p.full_name), ''), p.email, 'Unnamed') as owner_name,
              p.email,
              p.other_emails
       from crm.workspace_members m
       join crm.profiles p on p.id = m.user_id
       where m.workspace_id = $1
       order by p.id`,
      [actor.workspaceId],
    )
  ).rows;
  const mailboxes = (
    await db.query<{ campaign_id: string; from_address: string }>(
      `select distinct campaign_id, from_address
       from crm.campaign_messages
       where workspace_id = $1
         and channel = 'email'
         and direction = 'outbound'
         and from_address is not null
         and coalesce(send_state, 'sent') <> 'failed'`,
      [actor.workspaceId],
    )
  ).rows;
  const events = (
    await db.query<EventRow>(
      `select prospect_id, kind, occurred_at
       from crm.campaign_events
       where workspace_id = $1
         and occurred_at >= $2
         and occurred_at <= $3
       order by occurred_at, id`,
      [actor.workspaceId, scope.previousSince, scope.until],
    )
  ).rows;
  const attributed = (
    await db.query<AttributedRow>(
      `with created as (
         select id, company_id, primary_contact_id, status, value, currency, created_at
         from crm.opportunities
         where workspace_id = $1
           and archived_at is null
           and created_at >= $2
           and created_at <= $3
           and ($4::uuid is null or coalesce(owner_id, created_by_user_id) = $4::uuid)
       ),
       people as (
         select p.id, p.contact_id, coalesce(p.company_id, c.company_id) as company_id
         from crm.campaign_prospects p
         left join crm.contacts c on c.id = p.contact_id
         where p.workspace_id = $1
       ),
       matched as (
         select o.id as opportunity_id, p.id as prospect_id from created o join people p on p.contact_id = o.primary_contact_id
         union
         select o.id, p.id from created o join people p on p.company_id = o.company_id
       )
       select o.id as opportunity_id, o.status, o.value, o.currency, m.prospect_id
       from matched m
       join created o on o.id = m.opportunity_id
       where exists (
         select 1 from crm.campaign_events e
         where e.prospect_id = m.prospect_id and e.kind = any($5::text[]) and e.occurred_at <= o.created_at
       )`,
      [actor.workspaceId, scope.since, scope.until, scope.ownerId, TOUCH_KINDS],
    )
  ).rows;
  const waiting = await waitingPeopleInDb(db, actor.workspaceId);

  const prospectIds = [...new Set([...events, ...attributed].map((row) => row.prospect_id).concat(waiting.map((person) => person.prospectId)))];
  const prospects = (
    await db.query<ProspectRow>(
      `select p.id, p.campaign_id, p.category, p.added_by_user_id,
              case when k.channel = 'linkedin' then coalesce(p.sender_id, (
                select e.payload->>'senderId'
                from crm.campaign_events e
                where e.prospect_id = p.id and nullif(e.payload->>'senderId', '') is not null
                order by e.occurred_at desc, e.id
                limit 1
              )) end as sender_id
       from crm.campaign_prospects p
       join crm.campaigns k on k.id = p.campaign_id
       where p.workspace_id = $1 and p.id = any($2::uuid[])`,
      [actor.workspaceId, prospectIds],
    )
  ).rows;
  const outbound = (
    await db.query<OutboundRow>(
      `select prospect_id, from_address, sent_by_user_id
       from crm.campaign_messages
       where workspace_id = $1
         and prospect_id = any($2::uuid[])
         and channel = 'email'
         and direction = 'outbound'
         and coalesce(send_state, 'sent') <> 'failed'
       order by sent_at desc, id`,
      [actor.workspaceId, prospectIds],
    )
  ).rows;

  const campaignById = new Map(allCampaigns.map((item) => [item.id, item]));
  const senderByKey = new Map(senders.map((item) => [`${item.provider}:${item.external_id}`, item]));
  const ownerByAddress = new Map<string, { userId: string; name: string }>();
  for (const row of profiles) {
    for (const candidate of [row.email, ...(row.other_emails ?? [])]) {
      const address = extractAddress(candidate);
      if (address && !ownerByAddress.has(address)) ownerByAddress.set(address, { userId: row.user_id, name: row.owner_name });
    }
  }
  const campaignMailboxes = new Map<string, Set<string>>();
  for (const row of mailboxes) {
    const address = extractAddress(row.from_address);
    if (address) campaignMailboxes.set(row.campaign_id, (campaignMailboxes.get(row.campaign_id) ?? new Set()).add(address));
  }
  const outboundByProspect = new Map<string, OutboundRow[]>();
  for (const row of outbound) {
    outboundByProspect.set(row.prospect_id, [...(outboundByProspect.get(row.prospect_id) ?? []), row]);
  }

  function mailboxOwner(address: string | null) {
    return address ? (ownerByAddress.get(address)?.userId ?? null) : null;
  }

  function linkedinOwner(campaign: CampaignRow, senderId: string) {
    return senderByKey.get(`${campaign.provider}:${senderId}`)?.user_id ?? null;
  }

  function campaignOwner(campaign: CampaignRow) {
    return campaign.channel === "linkedin"
      ? onlyOne(campaign.sender_ids.map((id) => linkedinOwner(campaign, id)))
      : onlyOne([...(campaignMailboxes.get(campaign.id) ?? [])].map(mailboxOwner));
  }

  function ownersOf(prospect: ProspectRow, campaign: CampaignRow): (string | null)[] {
    if (campaign.channel === "linkedin") {
      return [prospect.sender_id ? linkedinOwner(campaign, prospect.sender_id) : campaignOwner(campaign)];
    }
    const sentBy = (outboundByProspect.get(prospect.id) ?? [])
      .map((row) => row.sent_by_user_id ?? mailboxOwner(extractAddress(row.from_address)))
      .filter((id) => id !== null);
    return sentBy.length > 0 ? sentBy : [campaignOwner(campaign) ?? prospect.added_by_user_id];
  }

  const ownedProspects = new Map<string, { prospect: ProspectRow; campaign: CampaignRow }>();
  for (const prospect of prospects) {
    const campaign = campaignById.get(prospect.campaign_id);
    if (!campaign) continue;
    if (scope.ownerId && !ownersOf(prospect, campaign).includes(scope.ownerId)) continue;
    ownedProspects.set(prospect.id, { prospect, campaign });
  }

  const ownedCampaignIds = new Set([...ownedProspects.values()].map((item) => item.campaign.id));
  const scopedCampaignsAllChannels = allCampaigns.filter(
    (item) =>
      !scope.ownerId ||
      ownedCampaignIds.has(item.id) ||
      campaignOwner(item) === scope.ownerId ||
      (item.channel === "linkedin" && item.sender_ids.some((id) => linkedinOwner(item, id) === scope.ownerId)),
  );
  const hasEmail = scopedCampaignsAllChannels.some((item) => item.channel === "email");
  const hasLinkedin = scopedCampaignsAllChannels.some((item) => item.channel === "linkedin");
  const scopedCampaigns = scopedCampaignsAllChannels.filter((item) => channelFilter === "all" || item.channel === channelFilter);

  function inView(prospectId: string) {
    const owned = ownedProspects.get(prospectId);
    return owned && (channelFilter === "all" || owned.campaign.channel === channelFilter) ? owned : null;
  }

  const campaignAccs = new Map(
    scopedCampaigns.map((campaign) => [
      campaign.id,
      { campaign, tally: emptyTally(), opportunities: new Set<string>(), lost: new Set<string>(), value: new Map<string, number>() },
    ]),
  );

  type SenderAcc = Pick<CampaignSenderRow, "key" | "name" | "detail" | "channel" | "ownerName"> & { tally: Tally };
  const senderAccs = new Map<string, SenderAcc>();

  function senderOf(prospect: ProspectRow, campaign: CampaignRow): Omit<SenderAcc, "tally"> {
    if (campaign.channel === "linkedin") {
      const id = prospect.sender_id ?? onlyOne(campaign.sender_ids);
      if (!id) return { key: "linkedin:unknown", name: "Unknown sender", detail: null, channel: "linkedin", ownerName: null };
      const sender = senderByKey.get(`${campaign.provider}:${id}`);
      return {
        key: `linkedin:${id}`,
        name: sender?.name.trim() || sender?.owner_name || `LinkedIn ${id}`,
        detail: sender?.email ?? null,
        channel: "linkedin",
        ownerName: sender?.owner_name ?? null,
      };
    }
    const own = (outboundByProspect.get(prospect.id) ?? []).map((row) => extractAddress(row.from_address)).find((address) => address !== null);
    const address = own ?? onlyOne(campaignMailboxes.get(campaign.id) ?? []);
    if (!address) return { key: "email:unknown", name: "Unknown mailbox", detail: null, channel: "email", ownerName: null };
    return { key: `email:${address}`, name: address, detail: null, channel: "email", ownerName: ownerByAddress.get(address)?.name ?? null };
  }

  function senderTally(prospect: ProspectRow, campaign: CampaignRow) {
    const sender = senderOf(prospect, campaign);
    const acc = senderAccs.get(sender.key) ?? { ...sender, tally: emptyTally() };
    senderAccs.set(sender.key, acc);
    return acc.tally;
  }

  const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);
  const trendMap = new Map(buckets.map((b) => [b.key, { key: b.key, label: b.label, outreach: 0, accepted: 0, replied: 0 }]));

  const eventsByProspect = new Map<string, { current: EventRow[]; previous: EventRow[] }>();
  for (const event of events) {
    if (!inView(event.prospect_id)) continue;
    const entry = eventsByProspect.get(event.prospect_id) ?? { current: [], previous: [] };
    if (event.occurred_at >= since) entry.current.push(event);
    else if (event.occurred_at < previousUntil) entry.previous.push(event);
    eventsByProspect.set(event.prospect_id, entry);
  }

  const total = emptyTally();
  const previous = emptyTally();
  let warmupEvents = 0;
  let emailSent = 0;
  let linkedinInvites = 0;
  let linkedinMessages = 0;

  for (const [prospectId, entry] of eventsByProspect) {
    const { prospect, campaign } = ownedProspects.get(prospectId)!;
    addOutcome(previous, outcomeOf(entry.previous), prospect.category);

    const outcome = outcomeOf(entry.current);
    if (outcome.contacted) {
      for (const tally of [total, campaignAccs.get(campaign.id)!.tally, senderTally(prospect, campaign)]) {
        addOutcome(tally, outcome, prospect.category);
      }
    }

    for (const event of entry.current) {
      const point = trendMap.get(bucketKeyFor(event.occurred_at, scope.bucket));
      if (OUTREACH_KINDS.has(event.kind)) {
        if (point) point.outreach += 1;
        if (event.kind === "sent") emailSent += 1;
        else if (event.kind === "invite_sent") linkedinInvites += 1;
        else linkedinMessages += 1;
      } else if (WARMUP_KINDS.has(event.kind)) {
        warmupEvents += 1;
      } else if (event.kind === "invite_accepted" && point) {
        point.accepted += 1;
      }
    }
    const firstReply = entry.current.find((event) => event.kind === "replied");
    const replyPoint = firstReply && trendMap.get(bucketKeyFor(firstReply.occurred_at, scope.bucket));
    if (replyPoint) replyPoint.replied += 1;
  }

  const pipelineValue = new Map<string, number>();
  const wonValue = new Map<string, number>();
  const attributedByStatus = { open: new Set<string>(), won: new Set<string>(), lost: new Set<string>() };

  for (const row of attributed) {
    const owned = inView(row.prospect_id);
    if (!owned) continue;
    const amount = row.value ? Number(row.value) : 0;
    const seen = attributedByStatus[row.status];
    if (!seen.has(row.opportunity_id)) {
      seen.add(row.opportunity_id);
      if (row.status !== "lost") addMoney(pipelineValue, row.currency, amount);
      if (row.status === "won") addMoney(wonValue, row.currency, amount);
    }
    const acc = campaignAccs.get(owned.campaign.id)!;
    if (!acc.opportunities.has(row.opportunity_id)) {
      acc.opportunities.add(row.opportunity_id);
      if (row.status === "lost") acc.lost.add(row.opportunity_id);
      else addMoney(acc.value, row.currency, amount);
    }
  }

  const waitingReplies: CampaignWaitingReply[] = waiting
    .flatMap((person) => {
      const owned = inView(person.prospectId);
      if (!owned) return [];
      return [
        {
          prospectId: person.prospectId,
          name: person.name,
          companyName: person.companyName,
          campaignName: owned.campaign.name,
          channel: owned.campaign.channel,
          category: person.category,
          lastInboundAt: person.lastIn.toISOString(),
          href: campaignThreadPath(person.prospectId),
        },
      ];
    })
    .sort((a, b) => b.lastInboundAt.localeCompare(a.lastInboundAt) || a.name.localeCompare(b.name));

  const campaignRows: CampaignBreakdownRow[] = [...campaignAccs.values()]
    .map((acc) => ({
      id: acc.campaign.id,
      name: acc.campaign.name || "Untitled campaign",
      href: `/campaigns/${acc.campaign.id}`,
      provider: acc.campaign.provider,
      channel: acc.campaign.channel,
      status: acc.campaign.status,
      ...tallyRow(acc.tally, acc.campaign.channel),
      positive: acc.tally.positive,
      opportunities: acc.opportunities.size,
      lostOpportunities: acc.lost.size,
      opportunityValue: toMoneyTotals(acc.value),
    }))
    .sort((a, b) => b.replied - a.replied || b.contacted - a.contacted || a.name.localeCompare(b.name));

  const senderRows: CampaignSenderRow[] = [...senderAccs.values()]
    .map(({ tally, ...sender }) => ({ ...sender, ...tallyRow(tally, sender.channel) }))
    .sort((a, b) => b.replied - a.replied || b.contacted - a.contacted || a.name.localeCompare(b.name));

  return {
    scope,
    channelFilter,
    hasEmail,
    hasLinkedin,
    activeCampaigns: scopedCampaigns.filter((item) => item.status === "active").length,
    totalCampaigns: scopedCampaigns.length,
    outreachEvents: total.outreachEvents,
    previousOutreachEvents: previous.outreachEvents,
    warmupEvents,
    emailSent,
    linkedinInvites,
    linkedinMessages,
    contactedCount: total.contacted,
    previousContactedCount: previous.contacted,
    inviteSentProspects: total.invited,
    inviteAcceptedProspects: total.accepted,
    acceptanceRate: ratioOf(total.accepted, total.invited),
    previousAcceptanceRate: ratioOf(previous.accepted, previous.invited),
    emailSentProspects: total.emailed,
    emailOpenedProspects: total.opened,
    emailOpenRate: ratioOf(total.opened, total.emailed),
    repliedCount: total.replied,
    previousRepliedCount: previous.replied,
    replyRate: ratioOf(total.replied, total.contacted),
    previousReplyRate: ratioOf(previous.replied, previous.contacted),
    positiveCount: total.positive,
    bouncedCount: total.bounced,
    unsubscribedCount: total.unsubscribed,
    attributedOpportunityCount: attributedByStatus.open.size + attributedByStatus.won.size + attributedByStatus.lost.size,
    attributedWonCount: attributedByStatus.won.size,
    attributedLostCount: attributedByStatus.lost.size,
    attributedPipelineValue: toMoneyTotals(pipelineValue),
    attributedWonValue: toMoneyTotals(wonValue),
    needsReplyCount: waitingReplies.length,
    waitingReplies: waitingReplies.slice(0, WAITING_SHOWN),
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
