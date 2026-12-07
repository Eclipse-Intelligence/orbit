import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { parseAnalyticsTab } from "@/lib/analytics/scope";
import { getSystemsAnalytics } from "@/lib/analytics/systems";
import { deduplicateMeetings, getWorkAnalytics } from "@/lib/analytics/work";
import { bookingVisitorHash, recordBookingPageView } from "@/lib/booking/pages";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { isLinkBot } from "@/lib/link-bots";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe("analytics phase 3 (my work and systems)", () => {
  let owner: UserActor;
  let member: UserActor;
  const now = new Date("2026-12-06T12:00:00Z");

  function agoDays(days: number) {
    return new Date(now.getTime() - days * DAY);
  }

  before(async () => {
    await resetDatabase();
    owner = await createUser("mark@analytics3.test", "Mark Ridgeon");
    const admin = getAdminPool();
    const samId = (
      await admin.query<{ id: string }>(
        "select private.create_local_user('sam@analytics3.test', 'password-123', 'Sam Patel') as id",
      )
    ).rows[0].id;
    await admin.query(
      "insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')",
      [owner.workspaceId, samId],
    );
    member = {
      ...owner,
      userId: samId,
      email: "sam@analytics3.test",
      fullName: "Sam Patel",
      role: "member",
      scopes: scopesForRole("member"),
    };

    const companyId = (
      await admin.query<{ id: string }>(
        `insert into crm.companies (workspace_id, name, normalized_name, owner_id, created_by_user_id)
         values ($1, 'Northwind Health', 'northwind health', $2, $2)
         returning id`,
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;

    const contactId = (
      await admin.query<{ id: string }>(
        `insert into crm.contacts (workspace_id, company_id, first_name, last_name, email, owner_id, created_by_user_id)
         values ($1, $2, 'Clara', 'Davies', 'clara@northwind.test', $3, $3)
         returning id`,
        [owner.workspaceId, companyId, owner.userId],
      )
    ).rows[0].id;

    await admin.query(
      `insert into crm.tasks (workspace_id, title, priority, due_at, due_has_time, completed_at, owner_id, created_by_user_id, created_at)
       values
         ($1, 'Follow up proposal', 'high', $4, true, $5, $2, $2, $6),
         ($1, 'Send pricing sheet', 'normal', $7, false, $8, $2, $2, $6),
         ($1, 'Late task', 'low', $9, true, $10, $2, $2, $6),
         ($1, 'Overdue open task', 'high', $11, true, null, $2, $2, $12),
         ($1, 'Future open task', 'normal', $13, false, null, $2, $2, $12),
         ($1, 'Prior period task', 'normal', $14, true, $14, $2, $2, $14),
         ($1, 'Sam private task', 'high', $11, true, $5, $3, $3, $6)`,
      [
        owner.workspaceId,
        owner.userId,
        member.userId,
        new Date(agoDays(5).getTime() + 2 * HOUR).toISOString(),
        agoDays(5).toISOString(),
        agoDays(10).toISOString(),
        "2026-12-03T09:00:00Z",
        "2026-12-03T16:30:00Z",
        agoDays(8).toISOString(),
        agoDays(6).toISOString(),
        agoDays(2).toISOString(),
        agoDays(4).toISOString(),
        new Date(now.getTime() + 4 * DAY).toISOString(),
        agoDays(40).toISOString(),
      ],
    );

    const connId = (
      await admin.query<{ id: string }>(
        `insert into crm.mailbox_connections (workspace_id, user_id, provider, email, status, refresh_token)
         values ($1, $2, 'microsoft', 'mark@analytics3.test', 'connected', 'enc-ref')
         returning id`,
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;

    const samConnId = (
      await admin.query<{ id: string }>(
        `insert into crm.mailbox_connections (workspace_id, user_id, provider, email, status, refresh_token)
         values ($1, $2, 'microsoft', 'sam@analytics3.test', 'connected', 'enc-ref')
         returning id`,
        [owner.workspaceId, member.userId],
      )
    ).rows[0].id;

    const calId = (
      await admin.query<{ id: string }>(
        `insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color)
         values ($1, $2, $3, 'cal-mark', 'Calendar', '#4124fb')
         returning id`,
        [owner.workspaceId, owner.userId, connId],
      )
    ).rows[0].id;

    const samCalId = (
      await admin.query<{ id: string }>(
        `insert into crm.calendars (workspace_id, user_id, connection_id, provider_calendar_id, name, color)
         values ($1, $2, $3, 'cal-sam', 'Calendar', '#4124fb')
         returning id`,
        [owner.workspaceId, member.userId, samConnId],
      )
    ).rows[0].id;

    const bookedEventId = (
      await admin.query<{ id: string }>(
        `insert into crm.calendar_events (
           workspace_id, connection_id, calendar_id, user_id, provider_event_id, ical_uid, subject,
           starts_at, ends_at, is_all_day, is_cancelled, contact_ids, company_ids, created_by_orbit
         ) values ($1, $2, $3, $4, 'prov-booked-1', 'uid-booked-1', 'Intro call', $5, $6, false, false, array[$7::uuid], array[$8::uuid], true)
         returning id`,
        [
          owner.workspaceId,
          connId,
          calId,
          owner.userId,
          agoDays(3).toISOString(),
          new Date(agoDays(3).getTime() + 30 * 60_000).toISOString(),
          contactId,
          companyId,
        ],
      )
    ).rows[0].id;

    await admin.query(
      `insert into crm.calendar_events (
         workspace_id, connection_id, calendar_id, user_id, provider_event_id, ical_uid, subject,
         starts_at, ends_at, is_all_day, is_cancelled, response_status, contact_ids, company_ids, task_id
       ) values
         ($1, $2, $13, $3, 'prov-dup-a', 'uid-shared-sync', 'Discovery', $5, $6, false, false, 'accepted', '{}', '{}', null),
         ($1, $2, $13, $3, 'prov-dup-b', 'uid-shared-sync', 'Discovery', $5, $6, false, false, 'accepted', array[$11::uuid], '{}', null),
         ($1, $2, $13, $3, 'prov-cancel', 'uid-cancel', 'Cancelled call', $7, $8, false, true, 'accepted', '{}', '{}', null),
         ($1, $2, $13, $3, 'prov-allday', 'uid-allday', 'Bank holiday', $7, $8, true, false, 'accepted', '{}', '{}', null),
         ($1, $2, $13, $3, 'prov-declined', 'uid-declined', 'Declined call', $7, $8, false, false, 'declined', '{}', '{}', null),
         ($1, $2, $13, $3, 'prov-prior', 'uid-prior', 'Last month call', $9, $10, false, false, 'accepted', '{}', '{}', null),
         ($1, $4, $14, $12, 'prov-sam', 'uid-sam', 'Sam private call', $5, $6, false, false, 'accepted', '{}', '{}', null)`,
      [
        owner.workspaceId,
        connId,
        owner.userId,
        samConnId,
        agoDays(6).toISOString(),
        new Date(agoDays(6).getTime() + 60 * 60_000).toISOString(),
        agoDays(4).toISOString(),
        new Date(agoDays(4).getTime() + 30 * 60_000).toISOString(),
        agoDays(40).toISOString(),
        new Date(agoDays(40).getTime() + 30 * 60_000).toISOString(),
        contactId,
        member.userId,
        calId,
        samCalId,
      ],
    );

    const taskIdForBlock = (
      await admin.query<{ id: string }>(
        "select id from crm.tasks where workspace_id = $1 and owner_id = $2 limit 1",
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;

    await admin.query(
      `insert into crm.calendar_events (
         workspace_id, connection_id, calendar_id, user_id, provider_event_id, ical_uid, subject,
         starts_at, ends_at, is_all_day, is_cancelled, task_id
       ) values ($1, $2, $3, $4, 'prov-taskblock', 'uid-taskblock', 'Focus block', $5, $6, false, false, $7)`,
      [
        owner.workspaceId,
        connId,
        calId,
        owner.userId,
        agoDays(2).toISOString(),
        new Date(agoDays(2).getTime() + 45 * 60_000).toISOString(),
        taskIdForBlock,
      ],
    );

    await admin.query(
      `update crm.calendar_events set attendees = '[{"email":"guest@client.test"}]'::jsonb where provider_event_id = 'prov-sam'`,
    );

    await admin.query(
      `insert into crm.activities (
         workspace_id, company_id, contact_id, type, title, occurred_at, created_at, actor_user_id, metadata
       ) values
         ($1, $2, $3, 'meeting', 'Booked via your booking page', $5, $6, $4, $7::jsonb),
         ($1, $2, $3, 'meeting', 'Granola sync', $8, $8, $4, '{"source":"granola"}'::jsonb),
         ($1, $2, $3, 'meeting', 'Standalone Granola call', $9, $9, $4, '{"source":"granola"}'::jsonb),
         ($1, $2, $3, 'meeting', 'Invited guest 1', $10, $10, $4, '{"source":"orbit","kind":"invite","eventId":"orbit-grp-1"}'::jsonb),
         ($1, $2, $3, 'meeting', 'Invited guest 2', $10, $10, $4, '{"source":"orbit","kind":"invite","eventId":"orbit-grp-1"}'::jsonb),
         ($1, $2, $3, 'meeting', 'Cancelled invite', $10, $10, $4, '{"source":"orbit","kind":"cancel","eventId":"orbit-grp-1"}'::jsonb),
         ($1, $2, $3, 'meeting', 'RSVP update', $10, $10, $4, '{"source":"orbit","kind":"response","eventId":"orbit-grp-1"}'::jsonb)`,
      [
        owner.workspaceId,
        companyId,
        contactId,
        owner.userId,
        agoDays(3).toISOString(),
        agoDays(5).toISOString(),
        JSON.stringify({
          source: "booking",
          kind: "booking",
          eventId: bookedEventId,
          providerEventId: "prov-booked-1",
          startsAt: agoDays(3).toISOString(),
          page: "/book/mark",
        }),
        new Date(agoDays(6).getTime() + 5 * 60_000).toISOString(),
        agoDays(9).toISOString(),
        agoDays(7).toISOString(),
      ],
    );

    const markPageId = (
      await admin.query<{ id: string }>(
        `insert into crm.booking_pages (workspace_id, user_id, slug, enabled, title, duration_minutes)
         values ($1, $2, 'mark', true, '30 min with Mark', 30)
         returning id`,
        [owner.workspaceId, owner.userId],
      )
    ).rows[0].id;

    const samPageId = (
      await admin.query<{ id: string }>(
        `insert into crm.booking_pages (workspace_id, user_id, slug, enabled, title, duration_minutes)
         values ($1, $2, 'sam-paused', false, 'Sam chat', 30)
         returning id`,
        [owner.workspaceId, member.userId],
      )
    ).rows[0].id;

    await recordBookingPageView(markPageId, "visitor-a");
    await recordBookingPageView(markPageId, "visitor-a");
    await recordBookingPageView(markPageId, "visitor-b");
    await recordBookingPageView(samPageId, "visitor-ignored");

    await admin.query(
      `update crm.booking_page_views set viewed_at = $2 where booking_page_id = $1`,
      [markPageId, agoDays(4).toISOString()],
    );
    await admin.query(
      `insert into crm.booking_page_views (booking_page_id, workspace_id, user_id, slug, visitor_hash, viewed_at)
       values ($1, $2, $3, 'mark', 'visitor-prior', $4)`,
      [markPageId, owner.workspaceId, owner.userId, agoDays(40).toISOString()],
    );

    const wfActiveId = (
      await admin.query<{ id: string }>(
        `insert into crm.workflows (workspace_id, owner_id, name, status, trigger_type, definition, is_template, last_run_at)
         values ($1, $2, 'Inbound triage', 'active', 'record.created', '{}'::jsonb, false, $3)
         returning id`,
        [owner.workspaceId, owner.userId, agoDays(1).toISOString()],
      )
    ).rows[0].id;

    await admin.query(
      `insert into crm.workflows (workspace_id, owner_id, name, status, trigger_type, definition, is_template)
       values
         ($1, $2, 'Paused helper', 'paused', 'manual', '{}'::jsonb, false),
         ($1, $2, 'Starter template', 'active', 'manual', '{}'::jsonb, true)`,
      [owner.workspaceId, owner.userId],
    );

    const samWfId = (
      await admin.query<{ id: string }>(
        `insert into crm.workflows (workspace_id, owner_id, name, status, trigger_type, definition, is_template)
         values ($1, $2, 'Sam workflow', 'active', 'manual', '{}'::jsonb, false)
         returning id`,
        [owner.workspaceId, member.userId],
      )
    ).rows[0].id;

    const parentRunId = (
      await admin.query<{ id: string }>(
        `insert into crm.workflow_runs (workspace_id, workflow_id, owner_id, status, test, definition, started_at, finished_at, created_at)
         values ($1, $2, $3, 'succeeded', false, '{}'::jsonb, $4, $5, $4)
         returning id`,
        [
          owner.workspaceId,
          wfActiveId,
          owner.userId,
          agoDays(2).toISOString(),
          new Date(agoDays(2).getTime() + 12_000).toISOString(),
        ],
      )
    ).rows[0].id;

    await admin.query(
      `insert into crm.workflow_runs (workspace_id, workflow_id, owner_id, status, test, definition, parent_run_id, loop_step_id, item_index, started_at, finished_at, created_at)
       values
         ($1, $2, $3, 'succeeded', false, '{}'::jsonb, null, null, null, $5, $6, $5),
         ($1, $2, $3, 'failed', false, '{}'::jsonb, null, null, null, $7, $8, $7),
         ($1, $2, $3, 'waiting', false, '{}'::jsonb, null, null, null, $9, null, $9),
         ($1, $2, $3, 'succeeded', true, '{}'::jsonb, null, null, null, $5, $6, $5),
         ($1, $2, $3, 'succeeded', false, '{}'::jsonb, $10, 'loop-1', 0, $5, $6, $5),
         ($1, $2, $3, 'succeeded', false, '{}'::jsonb, null, null, null, $11, $12, $11),
         ($1, $4, $13, 'failed', false, '{}'::jsonb, null, null, null, $5, $6, $5)`,
      [
        owner.workspaceId,
        wfActiveId,
        owner.userId,
        samWfId,
        agoDays(3).toISOString(),
        new Date(agoDays(3).getTime() + 20_000).toISOString(),
        agoDays(4).toISOString(),
        new Date(agoDays(4).getTime() + 8_000).toISOString(),
        agoDays(1).toISOString(),
        parentRunId,
        agoDays(40).toISOString(),
        new Date(agoDays(40).getTime() + 15_000).toISOString(),
        member.userId,
      ],
    );

    await admin.query(
      `insert into crm.workflow_run_steps (workspace_id, run_id, owner_id, step_id, step_type, status, started_at, finished_at)
       select workspace_id, id, owner_id, 'note', 'add_note', 'succeeded', started_at, finished_at
       from crm.workflow_runs where finished_at is not null and parent_run_id is null`,
    );

    await admin.query(
      `insert into crm.data_usage (workspace_id, provider, agent, rows, cost_usd, user_id, source, created_at)
       values
         ($1, 'mindcase', 'linkedin/posts', 20, 0.04000, $2, 'workflow', $4),
         ($1, 'mindcase', 'linkedin/profiles', 5, 0.02000, $2, 'assistant', $5),
         ($1, 'mindcase', 'linkedin/posts', 10, 0.02000, $3, 'workflow', $4),
         ($1, 'mindcase', 'linkedin/posts', 15, 0.03000, $2, 'workflow', $6)`,
      [
        owner.workspaceId,
        owner.userId,
        member.userId,
        agoDays(3).toISOString(),
        agoDays(5).toISOString(),
        agoDays(40).toISOString(),
      ],
    );

    await admin.query(
      `insert into crm.enrichment_lookups (workspace_id, record_type, record_id, field, status, provider, created_by_user_id, created_at)
       values
         ($1, 'company', $2, 'company', 'found', 'parallel', $4, $6),
         ($1, 'contact', $3, 'email', 'found', 'hunter', $4, $6),
         ($1, 'contact', $3, 'email', 'not_found', null, $4, $6),
         ($1, 'contact', $3, 'email_check', 'valid', 'icypeas', $5, $6),
         ($1, 'contact', $3, 'phone', 'failed', null, $5, $6),
         ($1, 'company', $2, 'company', 'found', 'parallel', $4, $7)`,
      [
        owner.workspaceId,
        companyId,
        contactId,
        owner.userId,
        member.userId,
        agoDays(4).toISOString(),
        agoDays(40).toISOString(),
      ],
    );

    await admin.query(
      `insert into crm.ai_field_spend (workspace_id, month, decisions, tasks)
       values ($1, date_trunc('month', now())::date, 14, 3)`,
      [owner.workspaceId],
    );
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("parses phase 3 tab slugs", () => {
    assert.equal(parseAnalyticsTab("work"), "work");
    assert.equal(parseAnalyticsTab("systems"), "systems");
  });

  it("identifies booking bots and hashes real visitors without storing raw IPs", () => {
    const botHeaders = new Headers({ "user-agent": "LinkedInBot/1.0" });
    assert.equal(isLinkBot(botHeaders), true);

    const prefetchHeaders = new Headers({
      "user-agent": "Mozilla/5.0",
      "sec-purpose": "prefetch",
    });
    assert.equal(isLinkBot(prefetchHeaders), true);

    const realHeaders = new Headers({
      "user-agent": "Mozilla/5.0 (Macintosh)",
      "x-forwarded-for": "203.0.113.10, 10.0.0.1",
    });
    assert.equal(isLinkBot(realHeaders), false);
    const hash1 = bookingVisitorHash(realHeaders, now);
    const hash2 = bookingVisitorHash(realHeaders, now);
    assert.ok(hash1);
    assert.equal(hash1, hash2);
    assert.equal(hash1.includes("203.0.113.10"), false);
  });

  it("deduplicates calendar events, booking activities, Orbit invites, and Granola notes", () => {
    const t0 = "2026-12-03T10:00:00Z";
    const t1 = "2026-12-03T10:30:00Z";
    const result = deduplicateMeetings(
      [
        {
          id: "cal-1",
          ical_uid: "same-uid",
          provider_event_id: "p1",
          starts_at: t0,
          ends_at: t1,
          contact_ids: [],
          company_ids: [],
          created_by_orbit: false,
          organizer: null,
          attendees: [],
          has_join_link: false,
          in_workspace: true,
        },
        {
          id: "cal-2",
          ical_uid: "same-uid",
          provider_event_id: "p2",
          starts_at: t0,
          ends_at: t1,
          contact_ids: ["c1"],
          company_ids: [],
          created_by_orbit: false,
          organizer: null,
          attendees: [],
          has_join_link: false,
          in_workspace: true,
        },
      ],
      [
        {
          id: "act-booking",
          occurred_at: t0,
          created_at: t0,
          contact_id: "c1",
          company_id: null,
          metadata: { source: "booking", kind: "booking", eventId: "cal-1" },
        },
        {
          id: "act-cancel",
          occurred_at: t0,
          created_at: t0,
          contact_id: "c1",
          company_id: null,
          metadata: { source: "orbit", kind: "cancel", eventId: "cal-1" },
        },
      ],
    );
    assert.equal(result.length, 1);
    assert.equal(result[0].source, "booking");
    assert.equal(result[0].crmLinked, true);
  });

  it("computes private My work analytics with strict owner isolation under serverless pool", async () => {
    const { data } = await getWorkAnalytics(owner, { range: "30d", now });
    assert.equal(data.scope.canFilterMembers, false);
    assert.equal(data.scope.memberFilter, "me");

    assert.equal(data.tasks.completedInPeriod, 3);
    assert.equal(data.tasks.previousCompleted, 1);
    assert.equal(data.tasks.openCount, 2);
    assert.equal(data.tasks.overdueCount, 1);
    assert.equal(data.tasks.onTimeCount, 2);
    assert.equal(data.tasks.dueTrackedCompleted, 3);
    assert.equal(data.tasks.onTimeRate, 0.667);

    assert.equal(data.meetings.count, 3);
    assert.equal(data.meetings.previousCount, null);
    assert.equal(data.meetings.crmLinkedCount, 3);
    const sourceCounts = new Map(data.meetings.sources.map((row) => [row.source, row.count]));
    assert.equal(sourceCounts.get("booking"), 1);
    assert.equal(sourceCounts.get("calendar"), 1);
    assert.equal(sourceCounts.get("granola"), 1);
    assert.equal(sourceCounts.get("orbit"), undefined);

    assert.equal(data.booking.exists, true);
    assert.equal(data.booking.enabled, true);
    assert.equal(data.booking.views, 3);
    assert.equal(data.booking.previousViews, 1);
    assert.equal(data.booking.uniqueVisitors, 2);
    assert.equal(data.booking.bookings, 1);
    assert.equal(data.booking.conversionRate, 0.5);

    const samWork = (await getWorkAnalytics(member, { range: "30d", now })).data;
    assert.equal(samWork.tasks.completedInPeriod, 1);
    assert.equal(samWork.meetings.count, 1);
    assert.equal(samWork.booking.exists, true);
    assert.equal(samWork.booking.enabled, false);
    assert.equal(samWork.booking.views, 0);
    assert.equal(samWork.booking.bookings, 0);
  });

  it("computes Systems analytics with private workflows and member/workspace spend scoping", async () => {
    const own = (await getSystemsAnalytics(owner, { range: "30d", member: "me", now })).data;
    assert.equal(own.workflows.scopedToViewerOnly, false);
    assert.equal(own.workflows.activeCount, 2);
    assert.equal(own.workflows.pausedCount, 1);
    assert.equal(own.workflows.runsInPeriod, 4);
    assert.equal(own.workflows.previousRuns, 1);
    assert.equal(own.workflows.succeededCount, 2);
    assert.equal(own.workflows.failedCount, 1);
    assert.equal(own.workflows.waitingCount, 1);
    assert.equal(own.workflows.successRate, 0.667);
    assert.equal(own.workflows.medianDurationSeconds, 12);

    assert.equal(own.usage.totalCalls, 2);
    assert.equal(own.usage.totalRows, 25);
    assert.equal(own.usage.totalSpendUsd, 0.06);
    assert.equal(own.usage.previousSpendUsd, 0.03);

    assert.equal(own.enrichment.totalLookups, 3);
    assert.equal(own.enrichment.foundCount, 2);
    assert.equal(own.enrichment.hitRate, 0.667);

    assert.equal(own.aiFields.decisions, 14);
    assert.equal(own.aiFields.tasks, 3);

    const allWorkspace = (await getSystemsAnalytics(owner, { range: "30d", member: "all", now })).data;
    assert.equal(allWorkspace.workflows.scopedToViewerOnly, true);
    assert.equal(allWorkspace.workflows.runsInPeriod, 4);
    assert.equal(allWorkspace.usage.totalCalls, 3);
    assert.equal(allWorkspace.usage.totalSpendUsd, 0.08);
    assert.equal(allWorkspace.enrichment.totalLookups, 5);
    assert.equal(allWorkspace.enrichment.foundCount, 3);
    assert.equal(allWorkspace.enrichment.failedCount, 1);

    const samScoped = (await getSystemsAnalytics(member, { range: "30d", member: "all", now })).data;
    assert.equal(samScoped.scope.canFilterMembers, false);
    assert.equal(samScoped.workflows.runsInPeriod, 1);
    assert.equal(samScoped.workflows.failedCount, 1);
    assert.equal(samScoped.usage.totalCalls, 1);
    assert.equal(samScoped.usage.totalSpendUsd, 0.02);
    assert.equal(samScoped.enrichment.totalLookups, 2);
    assert.equal(samScoped.enrichment.foundCount, 1);
  });
});
