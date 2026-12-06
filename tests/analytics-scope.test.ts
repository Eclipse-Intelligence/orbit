import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getOverviewAnalytics } from "@/lib/analytics/overview";
import { getPipelineAnalytics } from "@/lib/analytics/pipeline";
import { bucketKeyFor, buildTimeBuckets, rangeWindow } from "@/lib/analytics/scope";
import { createCompany } from "@/lib/crm/companies";
import { createOpportunity } from "@/lib/crm/opportunities";
import { scopesForRole } from "@/lib/crm/scopes";
import type { UserActor } from "@/lib/crm/types";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";

const HOUR = 3_600_000;

describe("analytics time buckets", () => {
  it("gives every hour of a range a bucket, whatever time the page loads and across both clock changes", () => {
    for (const day of ["2026-04-04", "2026-04-10", "2026-10-31", "2026-11-10", "2026-12-06"]) {
      for (const time of ["00:10", "12:00", "22:30", "23:10", "23:50"]) {
        for (const range of ["7d", "30d", "90d", "quarter", "ytd"] as const) {
          const window = rangeWindow(range, new Date(`${day}T${time}:00Z`));
          const keys = buildTimeBuckets(window.since.toISOString(), window.until.toISOString(), window.bucket).map((item) => item.key);
          assert.equal(new Set(keys).size, keys.length);
          assert.deepEqual([...keys].sort(), keys);
          const known = new Set(keys);
          for (let at = window.since.getTime(); at <= window.until.getTime(); at += HOUR) {
            const key = bucketKeyFor(new Date(at), window.bucket);
            assert.ok(known.has(key), `${range} at ${day} ${time} has no bucket for ${key}`);
          }
        }
      }
    }
  });
});

describe("analytics periods", () => {
  it("compares the first hours of a quarter with the same number of hours before it", () => {
    const window = rangeWindow("quarter", new Date("2027-01-01T09:00:00Z"));
    assert.equal(window.until.getTime() - window.since.getTime(), 9 * HOUR);
    assert.equal(window.previousUntil.getTime() - window.previousSince.getTime(), 9 * HOUR);
  });

  it("never labels a weekly chart with a date before the period", () => {
    const window = rangeWindow("ytd", new Date("2026-12-06T12:00:00Z"));
    const buckets = buildTimeBuckets(window.since.toISOString(), window.until.toISOString(), window.bucket);
    assert.deepEqual(buckets.slice(0, 2), [
      { key: "2025-12-29", label: "1 Jan" },
      { key: "2026-01-05", label: "5 Jan" },
    ]);
  });
});

describe("analytics for opportunities with no owner", () => {
  let owner: UserActor;
  let member: UserActor;
  let companyId: string;

  before(async () => {
    await resetDatabase();
    owner = await createUser("mark@scope.test", "Mark Ridgeon");
    companyId = (await createCompany(owner, { name: "Acme", domain: "acme.test" })).body.company.id;
    await createOpportunity(owner, { companyId, name: "Unowned", value: "5000", currency: "GBP" });
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  useServerlessPool();

  it("counts everything in a one-person workspace, including records an agent or a job created", async () => {
    await getAdminPool().query(
      "update crm.opportunities set created_by_user_id = null where workspace_id = $1 and name = 'Unowned'",
      [owner.workspaceId],
    );
    const { data } = await getPipelineAnalytics(owner);
    assert.equal(data.openCount, 1);
    assert.deepEqual(data.openValue, [{ currency: "GBP", amount: 5000 }]);
    assert.equal(data.stages.reduce((sum, stage) => sum + stage.inStageNow, 0), 1);
    assert.equal(data.scope.canFilterMembers, false);
    assert.equal((await getOverviewAnalytics(owner)).data.pipeline.openCount, 1);
    await getAdminPool().query(
      "update crm.opportunities set created_by_user_id = $2 where workspace_id = $1 and name = 'Unowned'",
      [owner.workspaceId, owner.userId],
    );
  });

  it("counts an unowned opportunity for whoever created it once there are more people", async () => {
    const admin = getAdminPool();
    const samId = (
      await admin.query<{ id: string }>("select private.create_local_user('sam@scope.test', 'password-123', 'Sam Patel') as id")
    ).rows[0].id;
    await admin.query("insert into crm.workspace_members (workspace_id, user_id, role) values ($1, $2, 'member')", [owner.workspaceId, samId]);
    member = { ...owner, userId: samId, email: "sam@scope.test", fullName: "Sam Patel", role: "member", scopes: scopesForRole("member") };
    await createOpportunity(member, { companyId, name: "Sam unowned", value: "700", currency: "GBP" });
    await createOpportunity(owner, { companyId, name: "Given to Sam", value: "90", currency: "GBP", ownerId: samId });

    const openValue = async (actor: UserActor, who?: string) =>
      (await getPipelineAnalytics(actor, { member: who })).data.openValue[0]?.amount;
    assert.equal(await openValue(owner), 5000);
    assert.equal(await openValue(owner, "all"), 5790);
    assert.equal(await openValue(owner, samId), 790);
    assert.equal(await openValue(member), 790);
    assert.equal(await openValue(member, "all"), 790);
  });
});
