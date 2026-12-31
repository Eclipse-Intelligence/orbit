import type { CampaignChannel, CampaignProviderId, CampaignStatus } from "@/lib/campaigns/types";
import type { BoardKind, Lifecycle, OpportunityStatus } from "@/lib/crm/types";
import type { StageReport, StalledDeal } from "@/lib/crm/pipeline-history";
import type { DocumentKind, DocumentStatus } from "@/lib/proposals/model";

export const ANALYTICS_TABS = ["overview", "pipeline", "proposals", "campaigns", "growth", "work", "systems"] as const;
export type AnalyticsTab = (typeof ANALYTICS_TABS)[number];

export const ANALYTICS_RANGES = ["7d", "30d", "90d", "quarter", "ytd"] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export type MoneyTotal = {
  currency: string;
  amount: number;
};

export type AnalyticsMemberOption = {
  id: string;
  name: string;
  email: string;
};

export type AnalyticsPipelineOption = {
  id: string;
  name: string;
  kind: BoardKind;
  isDefault: boolean;
};

export type ResolvedAnalyticsScope = {
  range: AnalyticsRange;
  rangeLabel: string;
  since: string;
  until: string;
  previousSince: string;
  previousUntil: string;
  bucket: "day" | "week";
  ownerId: string | null;
  memberFilter: "me" | "all" | string;
  memberLabel: string;
  canFilterMembers: boolean;
};

export type PipelineStageAnalytics = StageReport & {
  openValue: MoneyTotal[];
  weightedValue: MoneyTotal[];
};

export type PipelineTrendPoint = {
  key: string;
  label: string;
  wonCount: number;
  lostCount: number;
  wonValue: MoneyTotal[];
};

export type PipelineSourceRow = {
  source: string;
  created: number;
  open: number;
  won: number;
  lost: number;
  openValue: MoneyTotal[];
  wonValue: MoneyTotal[];
};

export type PipelineAnalytics = {
  scope: ResolvedAnalyticsScope;
  pipelines: AnalyticsPipelineOption[];
  selectedPipeline: AnalyticsPipelineOption | null;
  stalledDays: number;
  openCount: number;
  openValue: MoneyTotal[];
  weightedValue: MoneyTotal[];
  wonCount: number;
  lostCount: number;
  winRate: number | null;
  previousWonCount: number;
  previousLostCount: number;
  previousWinRate: number | null;
  wonValue: MoneyTotal[];
  previousWonValue: MoneyTotal[];
  medianCycleDays: number | null;
  averageCycleDays: number | null;
  stages: PipelineStageAnalytics[];
  trend: PipelineTrendPoint[];
  sources: PipelineSourceRow[];
  stalled: StalledDeal[];
  stalledCount: number;
};

export type ProposalTabDwell = {
  label: string;
  totalSeconds: number;
  documentCount: number;
  averageSeconds: number;
  signedAverageSeconds: number | null;
  unsignedAverageSeconds: number | null;
};

export type ProposalTrendPoint = {
  key: string;
  label: string;
  sent: number;
  opened: number;
  signed: number;
};

export type ProposalTemplateRow = {
  templateId: string | null;
  name: string;
  sent: number;
  opened: number;
  signed: number;
  openRate: number | null;
  signRate: number | null;
  signedValue: MoneyTotal[];
};

export type ProposalEngagementRow = {
  id: string;
  kind: DocumentKind;
  title: string;
  href: string;
  companyId: string | null;
  companyName: string;
  companyHref: string | null;
  status: DocumentStatus | "expired";
  ownerId: string;
  ownerName: string | null;
  currency: string;
  totalLabel: string;
  totalAmount: number;
  sentAt: string | null;
  firstViewedAt: string | null;
  lastViewedAt: string | null;
  completedAt: string | null;
  viewCount: number;
  readingSeconds: number;
  viewsSinceSent: number;
  readingSinceSent: number;
  topTabLabel: string | null;
  topTabSeconds: number;
  fileOpens: number;
  downloads: number;
  stepsDone: number;
  stepsTotal: number;
  declineReason: string | null;
  hot: boolean;
};

export type ProposalAnalytics = {
  scope: ResolvedAnalyticsScope;
  sentCount: number;
  openedCount: number;
  engagedCount: number;
  clientSignedCount: number;
  completedCount: number;
  signedCount: number;
  declinedCount: number;
  expiredCount: number;
  withdrawnCount: number;
  draftCount: number;
  openRate: number | null;
  signRate: number | null;
  declineRate: number | null;
  previousSentCount: number;
  previousOpenRate: number | null;
  previousSignRate: number | null;
  sentValue: MoneyTotal[];
  signedValue: MoneyTotal[];
  previousSignedValue: MoneyTotal[];
  medianHoursToOpen: number | null;
  medianDaysToSign: number | null;
  averageReadingSeconds: number | null;
  signedAverageReadingSeconds: number | null;
  unsignedAverageReadingSeconds: number | null;
  knowledgeFileOpens: number;
  pdfDownloads: number;
  stepsDone: number;
  stepsTotal: number;
  tabDwell: ProposalTabDwell[];
  trend: ProposalTrendPoint[];
  templates: ProposalTemplateRow[];
  documents: ProposalEngagementRow[];
  documentCount: number;
  hotCount: number;
  hotProposals: ProposalEngagementRow[];
};

export type AttentionItem = {
  id: string;
  kind: "proposal" | "opportunity" | "campaign";
  title: string;
  href: string;
  companyName: string;
  companyHref: string | null;
  signal: string;
  valueLabel: string;
  ownerName: string | null;
  urgency: "high" | "medium";
  status?: DocumentStatus | "expired" | OpportunityStatus | CampaignStatus;
};

export type CampaignTrendPoint = {
  key: string;
  label: string;
  outreach: number;
  accepted: number;
  replied: number;
};

export type CampaignBreakdownRow = {
  id: string;
  name: string;
  href: string;
  provider: CampaignProviderId;
  channel: CampaignChannel;
  status: CampaignStatus;
  contacted: number;
  outreachEvents: number;
  acceptedOrOpened: number;
  acceptedOrOpenedRate: number | null;
  replied: number;
  replyRate: number | null;
  positive: number;
  opportunities: number;
  lostOpportunities: number;
  opportunityValue: MoneyTotal[];
};

export type CampaignSenderRow = {
  key: string;
  name: string;
  detail: string | null;
  channel: CampaignChannel;
  ownerName: string | null;
  contacted: number;
  outreachEvents: number;
  acceptedOrOpened: number;
  acceptedOrOpenedRate: number | null;
  replied: number;
  replyRate: number | null;
};

export type CampaignWaitingReply = {
  prospectId: string;
  name: string;
  companyName: string | null;
  campaignName: string;
  channel: CampaignChannel;
  category: string | null;
  lastInboundAt: string;
  href: string;
};

export type CampaignAnalytics = {
  scope: ResolvedAnalyticsScope;
  channelFilter: "all" | CampaignChannel;
  hasEmail: boolean;
  hasLinkedin: boolean;
  activeCampaigns: number;
  totalCampaigns: number;
  outreachEvents: number;
  previousOutreachEvents: number;
  warmupEvents: number;
  emailSent: number;
  linkedinInvites: number;
  linkedinMessages: number;
  contactedCount: number;
  previousContactedCount: number;
  inviteSentProspects: number;
  inviteAcceptedProspects: number;
  acceptanceRate: number | null;
  previousAcceptanceRate: number | null;
  emailSentProspects: number;
  emailOpenedProspects: number;
  emailOpenRate: number | null;
  repliedCount: number;
  previousRepliedCount: number;
  replyRate: number | null;
  previousReplyRate: number | null;
  positiveCount: number;
  bouncedCount: number;
  unsubscribedCount: number;
  attributedOpportunityCount: number;
  attributedWonCount: number;
  attributedLostCount: number;
  attributedPipelineValue: MoneyTotal[];
  attributedWonValue: MoneyTotal[];
  needsReplyCount: number;
  waitingReplies: CampaignWaitingReply[];
  trend: CampaignTrendPoint[];
  campaigns: CampaignBreakdownRow[];
  senders: CampaignSenderRow[];
};

export type GrowthTrendPoint = {
  key: string;
  label: string;
  companies: number;
  contacts: number;
};

export type GrowthLifecycleRow = {
  lifecycle: Lifecycle;
  label: string;
  count: number;
  addedInPeriod: number;
};

export type GrowthHealthSummary = {
  healthy: number;
  watch: number;
  atRisk: number;
  unset: number;
};

export type GrowthSourceRow = {
  source: string;
  addedInPeriod: number;
  total: number;
  prospectsAndCustomers: number;
  enrichedCount: number;
  enrichedRate: number | null;
  openOpportunities: number;
};

export type GrowthActivityTypeRow = {
  type: "meeting" | "note" | "research" | "call" | "linkedin" | "agent_update" | "other";
  label: string;
  count: number;
  previousCount: number;
};

export type GrowthAnalytics = {
  scope: ResolvedAnalyticsScope;
  companiesAdded: number;
  previousCompaniesAdded: number;
  totalCompanies: number;
  contactsAdded: number;
  previousContactsAdded: number;
  totalContacts: number;
  enrichableCompanies: number;
  enrichedCompanies: number;
  enrichedRate: number | null;
  activityCount: number;
  previousActivityCount: number;
  trend: GrowthTrendPoint[];
  lifecycles: GrowthLifecycleRow[];
  health: GrowthHealthSummary;
  sources: GrowthSourceRow[];
  activities: GrowthActivityTypeRow[];
};

export type OverviewAnalytics = {
  scope: ResolvedAnalyticsScope;
  pipeline: {
    name: string | null;
    openCount: number;
    openValue: MoneyTotal[];
    weightedValue: MoneyTotal[];
    wonCount: number;
    lostCount: number;
    winRate: number | null;
    previousWinRate: number | null;
    wonValue: MoneyTotal[];
    previousWonValue: MoneyTotal[];
    medianCycleDays: number | null;
    stalledCount: number;
    trend: PipelineTrendPoint[];
  };
  proposals: {
    sentCount: number;
    openedCount: number;
    signedCount: number;
    openRate: number | null;
    signRate: number | null;
    previousOpenRate: number | null;
    previousSignRate: number | null;
    signedValue: MoneyTotal[];
    hotCount: number;
    averageReadingSeconds: number | null;
    trend: ProposalTrendPoint[];
    topTabs: ProposalTabDwell[];
  };
  campaigns: {
    activeCampaigns: number;
    outreachEvents: number;
    contactedCount: number;
    repliedCount: number;
    replyRate: number | null;
    previousReplyRate: number | null;
    acceptanceRate: number | null;
    needsReplyCount: number;
    attributedOpportunityCount: number;
  };
  attention: AttentionItem[];
};

export type WorkTrendPoint = {
  key: string;
  label: string;
  tasksCompleted: number;
  meetings: number;
};

export type WorkTaskPriorityRow = {
  priority: "high" | "normal" | "low";
  label: string;
  open: number;
  overdue: number;
  completedInPeriod: number;
};

export type WorkMeetingSourceRow = {
  source: "calendar" | "booking" | "orbit" | "granola" | "logged";
  label: string;
  count: number;
};

export type WorkBookingPageSummary = {
  exists: boolean;
  slug: string | null;
  title: string | null;
  enabled: boolean;
  views: number;
  previousViews: number;
  uniqueVisitors: number;
  bookings: number;
  previousBookings: number;
  conversionRate: number | null;
  viewsSince: string | null;
};

export type WorkAnalytics = {
  scope: ResolvedAnalyticsScope;
  tasks: {
    completedInPeriod: number;
    previousCompleted: number;
    createdInPeriod: number;
    openCount: number;
    overdueCount: number;
    onTimeCount: number;
    dueTrackedCompleted: number;
    onTimeRate: number | null;
    priorities: WorkTaskPriorityRow[];
  };
  meetings: {
    count: number;
    previousCount: number | null;
    lastThirtyDaysOnly: boolean;
    totalHours: number;
    crmLinkedCount: number;
    sources: WorkMeetingSourceRow[];
  };
  booking: WorkBookingPageSummary;
  trend: WorkTrendPoint[];
};

export type SystemsWorkflowTrendPoint = {
  key: string;
  label: string;
  succeeded: number;
  failed: number;
};

export type SystemsWorkflowRow = {
  id: string;
  name: string;
  href: string | null;
  status: "active" | "paused" | "draft" | "deleted";
  triggerType: string;
  runs: number;
  succeeded: number;
  failed: number;
  waiting: number;
  successRate: number | null;
  lastRunAt: string | null;
};

export type SystemsSpendTrendPoint = {
  key: string;
  label: string;
  spendUsd: number;
  lookups: number;
};

export type SystemsUsageProviderRow = {
  provider: string;
  agent: string;
  calls: number;
  rows: number;
  spendUsd: number;
};

export type SystemsEnrichmentProviderRow = {
  provider: string;
  lookups: number;
  found: number;
  failed: number;
  hitRate: number | null;
};

export type SystemsEnrichmentFieldRow = {
  field: string;
  label: string;
  lookups: number;
  found: number;
  hitRate: number | null;
};

export type SystemsAnalytics = {
  scope: ResolvedAnalyticsScope;
  workflows: {
    scopedToViewerOnly: boolean;
    activeCount: number;
    pausedCount: number;
    draftCount: number;
    runsInPeriod: number;
    previousRuns: number;
    succeededCount: number;
    failedCount: number;
    waitingCount: number;
    skippedCount: number;
    cancelledCount: number;
    successRate: number | null;
    previousSuccessRate: number | null;
    medianDurationSeconds: number | null;
    trend: SystemsWorkflowTrendPoint[];
    rows: SystemsWorkflowRow[];
  };
  usage: {
    totalSpendUsd: number;
    previousSpendUsd: number;
    totalCalls: number;
    totalRows: number;
    providers: SystemsUsageProviderRow[];
  };
  enrichment: {
    totalLookups: number;
    previousLookups: number;
    foundCount: number;
    failedCount: number;
    hitRate: number | null;
    previousHitRate: number | null;
    fields: SystemsEnrichmentFieldRow[];
    providers: SystemsEnrichmentProviderRow[];
  };
  aiFields: {
    decisions: number;
    tasks: number;
  };
  spendTrend: SystemsSpendTrendPoint[];
};
