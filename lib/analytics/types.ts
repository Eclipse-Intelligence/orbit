import type { BoardKind, OpportunityStatus } from "@/lib/crm/types";
import type { StageReport, StalledDeal } from "@/lib/crm/pipeline-history";
import type { DocumentKind, DocumentStatus } from "@/lib/proposals/model";

export const ANALYTICS_TABS = ["overview", "pipeline", "proposals"] as const;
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
  companyId: string;
  companyName: string;
  companyHref: string;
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
  hotProposals: ProposalEngagementRow[];
};

export type AttentionItem = {
  id: string;
  kind: "proposal" | "opportunity";
  title: string;
  href: string;
  companyName: string;
  companyHref: string;
  signal: string;
  valueLabel: string;
  ownerName: string | null;
  urgency: "high" | "medium";
  status?: DocumentStatus | "expired" | OpportunityStatus;
};

export type OverviewAnalytics = {
  scope: ResolvedAnalyticsScope;
  pipeline: {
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
  attention: AttentionItem[];
};
