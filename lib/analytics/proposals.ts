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
import { isExpired } from "@/lib/proposals/documents";
import {
  documentHref,
  firstYearValue,
  readingTotals,
  totalLabel,
  totalsOf,
  type Currency,
  type DocumentKind,
  type DocumentStatus,
  type Item,
} from "@/lib/proposals/model";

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
  company_id: string | null;
  company_name: string | null;
  contact_name: string | null;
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
  actor: string;
  data: Record<string, unknown> | null;
  occurred_at: Date;
};

type StepCountRow = {
  document_id: string;
  total: number;
  done: number;
};

function within(at: Date | null, from: Date, before: Date): at is Date {
  return at !== null && at >= from && at < before;
}

function firstOpenBetween(doc: DocRow, events: DocEventRow[], from: Date, before: Date) {
  const clientTimes = events.filter((item) => item.actor === "client").map((item) => item.occurred_at);
  const times = [doc.first_viewed_at, doc.client_signed_at, ...clientTimes]
    .filter((at) => within(at, from, before))
    .map((at) => at.getTime());
  return times.length > 0 ? new Date(Math.min(...times)) : null;
}

function sendAsAt(doc: DocRow, events: DocEventRow[], before: Date) {
  if (!doc.sent_at || doc.sent_at < before) return doc.sent_at;
  return events.findLast((item) => item.type === "sent" && item.occurred_at < before)?.occurred_at ?? null;
}

function signedAsAt(events: DocEventRow[], sentAt: Date, before: Date) {
  const last = events.findLast(
    (item) => (item.type === "client_signed" || item.type === "withdrawn") && within(item.occurred_at, sentAt, before),
  );
  return last?.type === "client_signed";
}

function readingOf(events: DocEventRow[]) {
  const tabs = Object.entries(readingTotals(events.map((item) => ({ type: item.type, data: item.data ?? {} })))).sort(
    (a, b) => b[1] - a[1],
  );
  return { tabs, seconds: tabs.reduce((sum, [, secs]) => sum + secs, 0) };
}

function isDownload(event: DocEventRow) {
  return event.type === "downloaded" || event.type === "downloaded_signed";
}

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
         d.company_id, co.name as company_name, coalesce(nullif(trim(concat_ws(' ', ct.first_name, ct.last_name)), ''), ct.email) as contact_name, d.owner_id,
         coalesce(nullif(btrim(p.full_name), ''), p.email) as owner_name,
         coalesce(v.content->>'currency', d.currency) as currency, coalesce(v.content->'items', d.items) as items,
         to_char(d.valid_until, 'YYYY-MM-DD') as valid_until,
         d.sent_at, d.first_viewed_at, d.last_viewed_at, d.view_count,
         d.client_signed_at, d.completed_at, d.declined_at, d.decline_reason, d.withdrawn_at, d.updated_at
       from crm.documents d
       left join crm.companies co on co.id = d.company_id
       left join crm.contacts ct on ct.id = d.contact_id
       left join crm.profiles p on p.id = d.owner_id
       left join crm.document_templates t on t.id = d.template_id
       left join crm.document_versions v on v.id = d.current_version_id
       where d.workspace_id = $1
         and d.kind <> 'agreement'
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
        `select document_id, type, actor, data, occurred_at
         from crm.document_events
         where workspace_id = $1
           and document_id = any($2::uuid[])
           and (actor = 'client' or type in ('sent', 'withdrawn'))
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
    if (doc.status === "draft") draftCount += 1;
    if (!doc.sent_at) continue;

    const items = Array.isArray(doc.items) ? doc.items : [];
    const totals = totalsOf(items);
    const totalAmount = firstYearValue(totals);
    const formattedTotal = doc.kind === "nda" && totalAmount === 0 ? "NDA" : totalLabel(totals, doc.currency);

    const docEvents = eventsByDoc.get(doc.id) ?? [];
    const { tabs: allTabs, seconds: readingSeconds } = readingOf(docEvents);
    const topTab = allTabs[0] ?? null;
    const sentAt = doc.sent_at;
    const sinceSent = docEvents.filter((item) => item.occurred_at >= sentAt);
    const viewsSinceSent = sinceSent.filter((item) => item.type === "viewed").length;
    const readingSinceSent = readingOf(sinceSent).seconds;

    const docFileOpens = docEvents.filter((item) => item.type === "document_opened").length;
    const docDownloads = docEvents.filter(isDownload).length;
    const docSteps = stepsByDoc.get(doc.id) ?? { total: 0, done: 0 };

    const periodEvents = docEvents.filter((item) => item.occurred_at >= since && item.occurred_at <= until);
    const isSigned = status === "client_signed" || status === "completed";
    const signedAt = isSigned ? (doc.client_signed_at ?? doc.completed_at) : null;
    const openedAt = firstOpenBetween(doc, docEvents, doc.sent_at, until);

    const sentInPeriod = doc.sent_at >= since && doc.sent_at <= until;
    const activeInPeriod = sentInPeriod || periodEvents.some((item) => item.actor === "client");

    if (sentInPeriod) {
      const point = trendMap.get(bucketKeyFor(doc.sent_at, scope.bucket));
      if (point) point.sent += 1;
    }
    if (openedAt && openedAt >= since) {
      const point = trendMap.get(bucketKeyFor(openedAt, scope.bucket));
      if (point) point.opened += 1;
    }
    if (signedAt && signedAt >= since && signedAt <= until) {
      const point = trendMap.get(bucketKeyFor(signedAt, scope.bucket));
      if (point) point.signed += 1;
    }

    if (sentInPeriod) {
      sentCount += 1;
      addMoney(sentMoney, doc.currency, totalAmount);
      if (openedAt) openedCount += 1;
      if (readingSinceSent >= 30 || sinceSent.some((item) => item.type === "document_opened" || isDownload(item))) {
        engagedCount += 1;
      }
      if (status === "client_signed") clientSignedCount += 1;
      if (status === "completed") completedCount += 1;
      if (isSigned) {
        signedCount += 1;
        addMoney(signedMoney, doc.currency, totalAmount);
      }
      if (status === "declined") declinedCount += 1;
      if (status === "expired") expiredCount += 1;
      if (status === "withdrawn") withdrawnCount += 1;

      if (openedAt) hoursToOpen.push((openedAt.getTime() - doc.sent_at.getTime()) / HOUR_MS);
      if (signedAt) daysToSign.push((signedAt.getTime() - doc.sent_at.getTime()) / DAY_MS);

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
      if (openedAt) tpl.opened += 1;
      if (isSigned) {
        tpl.signed += 1;
        addMoney(tpl.signedMoney, doc.currency, totalAmount);
      }
      templateMap.set(tplKey, tpl);
    }

    const previousSentAt = sendAsAt(doc, docEvents, previousUntil);
    if (previousSentAt && previousSentAt >= previousSince) {
      previousSentCount += 1;
      if (firstOpenBetween(doc, docEvents, previousSentAt, previousUntil)) previousOpenedCount += 1;
      if (signedAsAt(docEvents, previousSentAt, previousUntil)) {
        previousSignedCount += 1;
        addMoney(previousSignedMoney, doc.currency, totalAmount);
      }
    }

    if (activeInPeriod) {
      knowledgeFileOpens += periodEvents.filter((item) => item.type === "document_opened").length;
      pdfDownloads += periodEvents.filter(isDownload).length;
      stepsDone += docSteps.done;
      stepsTotal += docSteps.total;

      const periodReading = readingOf(periodEvents);
      if (periodReading.seconds > 0) {
        allReadingDocs.push(periodReading.seconds);
        if (isSigned) signedReadingDocs.push(periodReading.seconds);
        else unsignedReadingDocs.push(periodReading.seconds);

        for (const [label, secs] of periodReading.tabs) {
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
      (status === "viewed" && (viewsSinceSent >= 2 || readingSinceSent >= 60) && recentlyViewed) ||
      status === "client_signed";

    if (activeInPeriod || hot) {
      engagementRows.push({
        id: doc.id,
        kind: doc.kind,
        title: doc.title,
        href: documentHref(doc.id, doc.kind),
        companyId: doc.company_id,
        companyName: doc.company_name ?? doc.contact_name ?? "",
        companyHref: doc.company_id ? companyHref(doc.company_id) : null,
        status,
        ownerId: doc.owner_id,
        ownerName: doc.owner_name,
        currency: doc.currency,
        totalLabel: formattedTotal,
        totalAmount,
        sentAt: doc.sent_at.toISOString(),
        firstViewedAt: doc.first_viewed_at?.toISOString() ?? null,
        lastViewedAt: doc.last_viewed_at?.toISOString() ?? null,
        completedAt: doc.completed_at?.toISOString() ?? null,
        viewCount: doc.view_count,
        readingSeconds,
        viewsSinceSent,
        readingSinceSent,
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
    documentCount: engagementRows.length,
    hotCount: hotProposals.length,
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
