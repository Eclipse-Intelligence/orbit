import { listAnalyticsMembersInDb } from "@/lib/analytics/pipeline";
import {
  averageOf,
  bucketKeyFor,
  buildTimeBuckets,
  medianOf,
  ratioOf,
  resolveAnalyticsScope,
} from "@/lib/analytics/scope";
import type {
  MoneyTotal,
  ProposalAnalytics,
  ProposalEngagementRow,
  ProposalTabDwell,
  ProposalTemplateRow,
  ProposalTrendPoint,
  ResolvedAnalyticsScope,
} from "@/lib/analytics/types";
import { withActor } from "@/lib/crm/context";
import { companyHref } from "@/lib/crm/hrefs";
import { assertScope } from "@/lib/crm/scopes";
import type { Actor } from "@/lib/crm/types";
import type { Db } from "@/lib/db/pool";
import { documentHref, isExpired } from "@/lib/proposals/documents";
import { readingTotals, totalLabel, totalsOf, type Currency, type DocumentKind, type DocumentStatus, type Item } from "@/lib/proposals/model";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function addMoney(map: Map<string, number>, currency: string | null | undefined, raw: number) {
  if (!Number.isFinite(raw) || raw <= 0) return;
  const code = (currency || "GBP").toUpperCase();
  map.set(code, (map.get(code) ?? 0) + raw);
}

function toMoneyTotals(map: Map<string, number>): MoneyTotal[] {
  return [...map.entries()]
    .map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100 }))
    .filter((item) => item.amount > 0)
    .sort((a, b) => {
      if (a.currency === "GBP" && b.currency !== "GBP") return -1;
      if (b.currency === "GBP" && a.currency !== "GBP") return 1;
      return b.amount - a.amount;
    });
}

type DocRow = {
  id: string;
  kind: DocumentKind;
  template_id: string | null;
  template_name: string | null;
  title: string;
  status: DocumentStatus;
  company_id: string;
  company_name: string;
  owner_id: string;
  owner_name: string | null;
  currency: Currency;
  items: Item[];
  valid_until: string | null;
  sent_at: Date | null;
  first_viewed_at: Date | null;
  last_viewed_at: Date | null;
  view_count: number;
  client_signed_at: Date | null;
  completed_at: Date | null;
  declined_at: Date | null;
  decline_reason: string | null;
  withdrawn_at: Date | null;
  updated_at: Date;
};

type DocEventRow = {
  document_id: string;
  type: string;
  data: Record<string, unknown> | null;
  occurred_at: Date;
};

type StepCountRow = {
  document_id: string;
  total: number;
  done: number;
};

export async function getProposalAnalyticsInDb(
  db: Db,
  actor: Actor,
  scope: ResolvedAnalyticsScope,
): Promise<ProposalAnalytics> {
  const since = new Date(scope.since);
  const until = new Date(scope.until);
  const previousSince = new Date(scope.previousSince);
  const previousUntil = new Date(scope.previousUntil);
  const buckets = buildTimeBuckets(scope.since, scope.until, scope.bucket);

  const docs = (
    await db.query<DocRow>(
      `select d.id, d.kind, d.template_id, t.name as template_name, d.title, d.status,
         d.company_id, co.name as company_name, d.owner_id,
         coalesce(nullif(btrim(p.full_name), ''), p.email) as owner_name,
         d.currency, d.items, to_char(d.valid_until, 'YYYY-MM-DD') as valid_until,
         d.sent_at, d.first_viewed_at, d.last_viewed_at, d.view_count,
         d.client_signed_at, d.completed_at, d.declined_at, d.decline_reason, d.withdrawn_at, d.updated_at
       from crm.documents d
       join crm.companies co on co.id = d.company_id
       left join crm.profiles p on p.id = d.owner_id
       left join crm.document_templates t on t.id = d.template_id
       where d.workspace_id = $1
         and d.archived_at is null
         and ($2::uuid is null or d.owner_id = $2::uuid)
       order by coalesce(d.last_viewed_at, d.sent_at, d.updated_at) desc`,
      [actor.workspaceId, scope.ownerId],
    )
  ).rows;

  const docIds = docs.map((doc) => doc.id);
  const eventsByDoc = new Map<string, DocEventRow[]>();
  const stepsByDoc = new Map<string, { total: number; done: number }>();

  if (docIds.length > 0) {
    const events = (
      await db.query<DocEventRow>(
        `select document_id, type, data, occurred_at
         from crm.document_events
         where workspace_id = $1
           and document_id = any($2::uuid[])
           and type in ('reading', 'document_opened', 'downloaded', 'downloaded_signed', 'viewed')
         order by occurred_at asc`,
        [actor.workspaceId, docIds],
      )
    ).rows;
    for (const event of events) {
      const list = eventsByDoc.get(event.document_id);
      if (list) list.push(event);
      else eventsByDoc.set(event.document_id, [event]);
    }

    const stepRows = (
      await db.query<StepCountRow>(
        `select document_id, count(*)::int as total, count(*) filter (where done_at is not null)::int as done
         from crm.document_steps
         where workspace_id = $1 and document_id = any($2::uuid[])
         group by document_id`,
        [actor.workspaceId, docIds],
      )
    ).rows;
    for (const row of stepRows) {
      stepsByDoc.set(row.document_id, { total: row.total, done: row.done });
    }
  }

  let sentCount = 0;
  let openedCount = 0;
  let engagedCount = 0;
  let clientSignedCount = 0;
  let completedCount = 0;
  let signedCount = 0;
  let declinedCount = 0;
  let expiredCount = 0;
  let withdrawnCount = 0;
  let draftCount = 0;

  let previousSentCount = 0;
  let previousOpenedCount = 0;
  let previousSignedCount = 0;

  const sentMoney = new Map<string, number>();
  const signedMoney = new Map<string, number>();
  const previousSignedMoney = new Map<string, number>();

  const hoursToOpen: number[] = [];
  const daysToSign: number[] = [];
  const allReadingDocs: number[] = [];
  const signedReadingDocs: number[] = [];
  const unsignedReadingDocs: number[] = [];

  let knowledgeFileOpens = 0;
  let pdfDownloads = 0;
  let stepsDone = 0;
  let stepsTotal = 0;

  type TabAcc = { totalSeconds: number; docs: number[]; signedDocs: number[]; unsignedDocs: number[] };
  const tabMap = new Map<string, TabAcc>();

  type TemplateAcc = {
    templateId: string | null;
    name: string;
    sent: number;
    opened: number;
    signed: number;
    signedMoney: Map<string, number>;
  };
  const templateMap = new Map<string, TemplateAcc>();

  const trendMap = new Map(
    buckets.map((b) => [b.key, { key: b.key, label: b.label, sent: 0, opened: 0, signed: 0 }]),
  );

  const engagementRows: ProposalEngagementRow[] = [];

  for (const doc of docs) {
    const status: DocumentStatus | "expired" = isExpired(doc.status, doc.valid_until) ? "expired" : doc.status;
    if (status === "draft") {
      draftCount += 1;
      continue;
    }

    const items = Array.isArray(doc.items) ? doc.items : [];
    const totals = totalsOf(items);
    const totalAmount = totals.one_off + totals.monthly + totals.yearly;
    const formattedTotal = doc.kind === "nda" && totalAmount === 0 ? "NDA" : totalLabel(totals, doc.currency);

    const docEvents = eventsByDoc.get(doc.id) ?? [];
    const tabSeconds = readingTotals(
      docEvents.map((item) => ({ type: item.type, data: item.data ?? {} })),
    );
    const sortedTabs = Object.entries(tabSeconds).sort((a, b) => b[1] - a[1]);
    const readingSeconds = sortedTabs.reduce((sum, [, secs]) => sum + secs, 0);
    const topTab = sortedTabs[0] ?? null;

    const docFileOpens = docEvents.filter((item) => item.type === "document_opened").length;
    const docDownloads = docEvents.filter((item) => item.type === "downloaded" || item.type === "downloaded_signed").length;
    const docSteps = stepsByDoc.get(doc.id) ?? { total: 0, done: 0 };

    const signedAt = doc.client_signed_at ?? doc.completed_at;
    const isSigned = status === "client_signed" || status === "completed";
    const isOpened = Boolean(doc.first_viewed_at) || doc.view_count > 0 || isSigned;

    const sentInPeriod = Boolean(doc.sent_at && doc.sent_at >= since && doc.sent_at <= until);
    const activeInPeriod =
      sentInPeriod ||
      Boolean(doc.last_viewed_at && doc.last_viewed_at >= since && doc.last_viewed_at <= until) ||
      Boolean(signedAt && signedAt >= since && signedAt <= until);

    if (doc.sent_at && doc.sent_at >= since && doc.sent_at <= until) {
      const point = trendMap.get(bucketKeyFor(doc.sent_at, scope.bucket));
      if (point) point.sent += 1;
    }
    if (doc.first_viewed_at && doc.first_viewed_at >= since && doc.first_viewed_at <= until) {
      const point = trendMap.get(bucketKeyFor(doc.first_viewed_at, scope.bucket));
      if (point) point.opened += 1;
    }
    if (signedAt && signedAt >= since && signedAt <= until) {
      const point = trendMap.get(bucketKeyFor(signedAt, scope.bucket));
      if (point) point.signed += 1;
    }

    if (sentInPeriod) {
      sentCount += 1;
      addMoney(sentMoney, doc.currency, totalAmount);
      if (isOpened) openedCount += 1;
      if (readingSeconds >= 30 || docFileOpens > 0 || docDownloads > 0) engagedCount += 1;
      if (status === "client_signed") clientSignedCount += 1;
      if (status === "completed") completedCount += 1;
      if (isSigned) {
        signedCount += 1;
        addMoney(signedMoney, doc.currency, totalAmount);
      }
      if (status === "declined") declinedCount += 1;
      if (status === "expired") expiredCount += 1;
      if (status === "withdrawn") withdrawnCount += 1;

      if (doc.sent_at && doc.first_viewed_at && doc.first_viewed_at >= doc.sent_at) {
        hoursToOpen.push((doc.first_viewed_at.getTime() - doc.sent_at.getTime()) / HOUR_MS);
      }
      if (doc.sent_at && signedAt && signedAt >= doc.sent_at) {
        daysToSign.push((signedAt.getTime() - doc.sent_at.getTime()) / DAY_MS);
      }

      const tplKey = doc.template_id ?? "__none__";
      const tpl = templateMap.get(tplKey) ?? {
        templateId: doc.template_id,
        name: doc.template_name?.trim() || "Custom proposal",
        sent: 0,
        opened: 0,
        signed: 0,
        signedMoney: new Map<string, number>(),
      };
      tpl.sent += 1;
      if (isOpened) tpl.opened += 1;
      if (isSigned) {
        tpl.signed += 1;
        addMoney(tpl.signedMoney, doc.currency, totalAmount);
      }
      templateMap.set(tplKey, tpl);
    } else if (doc.sent_at && doc.sent_at >= previousSince && doc.sent_at < previousUntil) {
      previousSentCount += 1;
      if (isOpened) previousOpenedCount += 1;
      if (isSigned) {
        previousSignedCount += 1;
        addMoney(previousSignedMoney, doc.currency, totalAmount);
      }
    }

    if (activeInPeriod) {
      knowledgeFileOpens += docEvents.filter(
        (item) => item.type === "document_opened" && item.occurred_at >= since && item.occurred_at <= until,
      ).length;
      pdfDownloads += docEvents.filter(
        (item) =>
          (item.type === "downloaded" || item.type === "downloaded_signed") &&
          item.occurred_at >= since &&
          item.occurred_at <= until,
      ).length;
      stepsDone += docSteps.done;
      stepsTotal += docSteps.total;

      if (readingSeconds > 0) {
        allReadingDocs.push(readingSeconds);
        if (isSigned) signedReadingDocs.push(readingSeconds);
        else unsignedReadingDocs.push(readingSeconds);

        for (const [label, secs] of sortedTabs) {
          const acc = tabMap.get(label) ?? { totalSeconds: 0, docs: [], signedDocs: [], unsignedDocs: [] };
          acc.totalSeconds += secs;
          acc.docs.push(secs);
          if (isSigned) acc.signedDocs.push(secs);
          else acc.unsignedDocs.push(secs);
          tabMap.set(label, acc);
        }
      }
    }

    const recentlyViewed = Boolean(doc.last_viewed_at && until.getTime() - doc.last_viewed_at.getTime() <= 14 * DAY_MS);
    const hot =
      (status === "viewed" && (doc.view_count >= 2 || readingSeconds >= 60) && recentlyViewed) ||
      status === "client_signed";

    if (activeInPeriod || hot) {
      engagementRows.push({
        id: doc.id,
        kind: doc.kind,
        title: doc.title,
        href: documentHref(doc.id),
        companyId: doc.company_id,
        companyName: doc.company_name,
        companyHref: companyHref(doc.company_id),
        status,
        ownerId: doc.owner_id,
        ownerName: doc.owner_name,
        currency: doc.currency,
        totalLabel: formattedTotal,
        totalAmount,
        sentAt: doc.sent_at?.toISOString() ?? null,
        firstViewedAt: doc.first_viewed_at?.toISOString() ?? null,
        lastViewedAt: doc.last_viewed_at?.toISOString() ?? null,
        completedAt: doc.completed_at?.toISOString() ?? null,
        viewCount: doc.view_count,
        readingSeconds,
        topTabLabel: topTab ? topTab[0] : null,
        topTabSeconds: topTab ? Math.round(topTab[1]) : 0,
        fileOpens: docFileOpens,
        downloads: docDownloads,
        stepsDone: docSteps.done,
        stepsTotal: docSteps.total,
        declineReason: doc.decline_reason,
        hot,
      });
    }
  }

  const tabDwell: ProposalTabDwell[] = [...tabMap.entries()]
    .map(([label, acc]) => ({
      label,
      totalSeconds: Math.round(acc.totalSeconds),
      documentCount: acc.docs.length,
      averageSeconds: Math.round(averageOf(acc.docs) ?? 0),
      signedAverageSeconds: acc.signedDocs.length > 0 ? Math.round(averageOf(acc.signedDocs) ?? 0) : null,
      unsignedAverageSeconds: acc.unsignedDocs.length > 0 ? Math.round(averageOf(acc.unsignedDocs) ?? 0) : null,
    }))
    .sort((a, b) => b.averageSeconds - a.averageSeconds || b.totalSeconds - a.totalSeconds)
    .slice(0, 10);

  const templates: ProposalTemplateRow[] = [...templateMap.values()]
    .map((item) => ({
      templateId: item.templateId,
      name: item.name,
      sent: item.sent,
      opened: item.opened,
      signed: item.signed,
      openRate: ratioOf(item.opened, item.sent),
      signRate: ratioOf(item.signed, item.sent),
      signedValue: toMoneyTotals(item.signedMoney),
    }))
    .sort((a, b) => b.signed - a.signed || b.sent - a.sent || a.name.localeCompare(b.name));

  engagementRows.sort((a, b) => {
    if (a.hot !== b.hot) return a.hot ? -1 : 1;
    const aTime = a.lastViewedAt ?? a.sentAt ?? "";
    const bTime = b.lastViewedAt ?? b.sentAt ?? "";
    if (aTime !== bTime) return bTime.localeCompare(aTime);
    return b.readingSeconds - a.readingSeconds;
  });

  const hotProposals = engagementRows.filter((row) => row.hot);
  const trend: ProposalTrendPoint[] = buckets.map((b) => trendMap.get(b.key)!);

  return {
    scope,
    sentCount,
    openedCount,
    engagedCount,
    clientSignedCount,
    completedCount,
    signedCount,
    declinedCount,
    expiredCount,
    withdrawnCount,
    draftCount,
    openRate: ratioOf(openedCount, sentCount),
    signRate: ratioOf(signedCount, sentCount),
    declineRate: ratioOf(declinedCount, sentCount),
    previousSentCount,
    previousOpenRate: ratioOf(previousOpenedCount, previousSentCount),
    previousSignRate: ratioOf(previousSignedCount, previousSentCount),
    sentValue: toMoneyTotals(sentMoney),
    signedValue: toMoneyTotals(signedMoney),
    previousSignedValue: toMoneyTotals(previousSignedMoney),
    medianHoursToOpen: medianOf(hoursToOpen),
    medianDaysToSign: medianOf(daysToSign),
    averageReadingSeconds: allReadingDocs.length > 0 ? Math.round(averageOf(allReadingDocs) ?? 0) : null,
    signedAverageReadingSeconds: signedReadingDocs.length > 0 ? Math.round(averageOf(signedReadingDocs) ?? 0) : null,
    unsignedAverageReadingSeconds: unsignedReadingDocs.length > 0 ? Math.round(averageOf(unsignedReadingDocs) ?? 0) : null,
    knowledgeFileOpens,
    pdfDownloads,
    stepsDone,
    stepsTotal,
    tabDwell,
    trend,
    templates,
    documents: engagementRows.slice(0, 40),
    hotProposals: hotProposals.slice(0, 10),
  };
}

export async function getProposalAnalytics(
  actor: Actor,
  options: { range?: unknown; member?: unknown; now?: Date } = {},
) {
  assertScope(actor.scopes, "crm:read");
  return withActor(actor, async (db) => {
    const members = await listAnalyticsMembersInDb(db, actor.workspaceId);
    const scope = resolveAnalyticsScope(actor, options, members);
    const data = await getProposalAnalyticsInDb(db, actor, scope);
    return { data, members };
  });
}
