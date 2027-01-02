// The scheduled digest reuses computeChanges(): since specs/029 it counts changes of known status in
// the last 24 hours, from entity_state and status_changes.
import { assertEquals, assertRejects } from "@std/assert";
import { runAuditDigest } from "../../worker/modules/audit/routes.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { insertFindings, type SeedRow } from "./helpers/seed-findings.ts";

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const env = (db: SqliteD1) => ({ DB: db.asD1(), CF_ACCOUNT_ID: "acct-1", CF_API_TOKEN: "tok" });

async function run(db: SqliteD1, module: string, kind: string, hoursAgo: number, rows: SeedRow[]) {
  const r = { runId: `${kind}-${hoursAgo}`, evaluatedAt: ago(hoursAgo) };
  insertFindings(db, module, kind, r, rows);
  await recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}
const ssl = (status: SeedRow["status"]): SeedRow => ({
  zone_id: "z1",
  zone_name: "example.com",
  status,
});

Deno.test("runAuditDigest - counts the entities whose known status changed in 24 hours", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 30, [ssl("safe")]);
  await run(db, "security", "ssl_tls", 2, [ssl("critical")]);
  await run(db, "storage", "r2_bucket", 2, [{ bucket_name: "uploads", status: "warning" }]);
  const { changeCount } = await runAuditDigest(env(db), "scheduled");
  assertEquals(changeCount, 2);
});

Deno.test("runAuditDigest - returns zero when nothing changed, or only data gaps", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 30, [ssl("safe")]);
  await run(db, "security", "ssl_tls", 3, [ssl("not_evaluated")]);
  await run(db, "security", "ssl_tls", 2, [ssl("safe")]);
  const { changeCount } = await runAuditDigest(env(db), "scheduled");
  assertEquals(changeCount, 0);
});

Deno.test("runAuditDigest - a failed read rejects, so the scheduled handler reports it", async () => {
  const db = createTestDb();
  db.failOn = /status_changes/;
  await assertRejects(() => runAuditDigest(env(db), "scheduled"), Error, "status_changes");
});
