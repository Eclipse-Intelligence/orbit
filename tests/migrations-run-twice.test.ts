import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { applyMigrationSql } from "@/lib/db/migration-sql";
import { getAdminPool, getPool } from "@/lib/db/pool";
import { resetDatabase } from "./helpers";

const FIRST_DAY = "20261005190000";

describe("migrations", () => {
  before(async () => {
    await resetDatabase();
  });

  after(async () => {
    await getPool().end();
    await getAdminPool().end();
  });

  it("run a second time over a database that already has every later migration", async () => {
    const files = readdirSync("supabase/migrations")
      .filter((name) => name.endsWith(".sql") && name >= FIRST_DAY)
      .sort();
    const failed: string[] = [];
    for (const name of files) {
      try {
        await applyMigrationSql(getAdminPool(), readFileSync(`supabase/migrations/${name}`, "utf8"));
      } catch (error) {
        failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    assert.deepEqual(failed, []);
  });
});
