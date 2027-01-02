// specs/029-findings-state-model US4: history older than 90 days is pruned in small batches, and an
// entity no successful run has seen for 90 days is marked gone (worker/state/retention.ts).
import { assert, assertEquals } from "@std/assert";
import { markGone, PRUNE_BUDGET, pruneHistory } from "../../worker/state/retention.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { queryUnifiedAlerts } from "../../worker/modules/audit/inbox.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { insertFindings, openAlerts, type SeedRow } from "./helpers/seed-findings.ts";

const NOW = new Date();
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

async function run(db: SqliteD1, module: string, kind: string, when: string, rows: SeedRow[]) {
  const r = { runId: `${module}-${when}`, evaluatedAt: when };
  insertFindings(db, module, kind, r, rows);
  return await recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}

// Bulk rows straight into a findings table, for volume.
function bulkDns(db: SqliteD1, count: number, when: string) {
  db.sqlite.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
     INSERT INTO dns_findings (id, zone_name, record_name, record_type, content, proxy_capable,
       status, reason, evaluated_at, run_id, run_trigger)
     SELECT 'old-' || i, 'example.com', 'r' || i, 'A', '192.0.2.1', 1, 'safe', 'x', '${when}',
       'old', 'scheduled' FROM n`,
  );
}
const count = (db: SqliteD1, sql: string) => Number(Object.values(db.rows(sql)[0])[0]);

Deno.test("retention: old rows go in batches of 500 within the budget; newer rows stay", async () => {
  const db = createTestDb();
  bulkDns(db, PRUNE_BUDGET + 1000, daysAgo(120));
  await run(db, "dns", "record", daysAgo(1), [
    {
      zone_name: "example.com",
      record_name: "www",
      record_type: "A",
      content: "1",
      status: "safe",
    },
  ]);
  db.sqlite.exec(
    `INSERT INTO zt_evaluation_runs (run_id, evaluated_at, run_trigger, app_count, token_count)
     VALUES ('zt-old', '${daysAgo(91)}', 'scheduled', 0, 0), ('zt-new', '${
      daysAgo(89)
    }', 'scheduled', 0, 0)`,
  );
  db.sqlite.exec(
    `INSERT INTO audit_runs (run_id, module, run_trigger, evaluated_at, outcome, entity_count,
       not_evaluated_count) VALUES ('ar-old', 'dns', 'scheduled', '${
      daysAgo(95)
    }', 'complete', 0, 0)`,
  );
  db.sqlite.exec(
    `INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
     VALUES ('sc-old', 'dns/record', '["x"]', NULL, 'safe', '${daysAgo(100)}', 'old')`,
  );
  const before = db.prepared.length;
  const first = await pruneHistory(db.asD1(), NOW);
  const deletes = db.prepared.slice(before).filter((s) => s.startsWith("DELETE"));
  assertEquals(first, { deleted: PRUNE_BUDGET, more: true });
  assertEquals(deletes.filter((d) => d.includes("dns_findings")).length, PRUNE_BUDGET / 500);
  const second = await pruneHistory(db.asD1(), NOW);
  assertEquals(second, { deleted: 1000 + 3, more: false });
  assertEquals(count(db, `SELECT COUNT(*) FROM dns_findings WHERE run_id = 'old'`), 0);
  assertEquals(count(db, `SELECT COUNT(*) FROM dns_findings`), 1);
  assertEquals(db.rows(`SELECT run_id FROM zt_evaluation_runs`), [{ run_id: "zt-new" }]);
  assertEquals(count(db, `SELECT COUNT(*) FROM audit_runs WHERE run_id = 'ar-old'`), 0);
  assertEquals(count(db, `SELECT COUNT(*) FROM status_changes WHERE id = 'sc-old'`), 0);
  assertEquals(count(db, `SELECT COUNT(*) FROM entity_state`), 1);
  assertEquals(await pruneHistory(db.asD1(), NOW), { deleted: 0, more: false });
});

Deno.test("retention: it stops starting batches after its time budget", async () => {
  const db = createTestDb();
  bulkDns(db, 2000, daysAgo(120));
  let t = 0;
  const clock = () => (t += 6_000); // every check looks 6 s later
  const result = await pruneHistory(db.asD1(), NOW, clock);
  assertEquals(result.more, true);
  assert(result.deleted <= 1000);
});

Deno.test("retention: alerts, users and audit_log are never touched", async () => {
  const db = createTestDb();
  db.sqlite.exec(
    `INSERT INTO exposure_alerts (id, hostname, new_status, run_id, detected_at)
     VALUES ('a-old', 'app.example.com', 'warning', 'r', '${daysAgo(200)}')`,
  );
  await pruneHistory(db.asD1(), NOW);
  assertEquals(count(db, `SELECT COUNT(*) FROM exposure_alerts`), 1);
  const tables = db.prepared.filter((s) => s.startsWith("DELETE")).map((s) =>
    s.match(/DELETE FROM (\w+)/)![1]
  );
  for (const kept of ["users", "audit_log", "entity_state"]) assert(!tables.includes(kept));
  assert(tables.every((t) => !t.endsWith("_alerts")));
});

const host = (status: SeedRow["status"], hostname = "app.example.com"): SeedRow => ({
  hostname,
  status,
});

Deno.test("gone: an entity unseen by successful runs for 90 days is gone, its alert closed", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [
    host("warning"),
    host("safe", "kept.example.com"),
  ]);
  assertEquals(openAlerts(db, "exposure_alerts").length, 1);
  await run(db, "exposure", "hostname", daysAgo(1), [host("safe", "kept.example.com")]);
  const result = await markGone(db.asD1(), NOW);
  assertEquals(result, { gone: 1, closed: 1 });
  assertEquals(
    db.rows(`SELECT entity_key, gone_at IS NOT NULL AS gone FROM entity_state ORDER BY entity_key`),
    [{ entity_key: '["app.example.com"]', gone: 1 }, {
      entity_key: '["kept.example.com"]',
      gone: 0,
    }],
  );
  assertEquals(
    db.rows(`SELECT from_status, to_status FROM status_changes WHERE to_status = 'gone'`),
    [{ from_status: "warning", to_status: "gone" }],
  );
  assertEquals(db.rows(`SELECT closed_reason FROM exposure_alerts`), [{
    closed_reason: "entity_gone",
  }]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 0, closed: 0 });
  // It comes back: a known entity again, and a problem opens a new alert.
  await run(db, "exposure", "hostname", NOW.toISOString(), [host("critical")]);
  assertEquals(
    db.rows(`SELECT gone_at FROM entity_state WHERE entity_key = '["app.example.com"]'`),
    [{
      gone_at: null,
    }],
  );
  assertEquals(openAlerts(db, "exposure_alerts").map((a) => a.current_status), ["critical"]);
});

Deno.test("gone: not while every run of the module failed, nor while the alert key has records", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("warning")]);
  // Only failed runs since: the listing failed (marker rows only).
  await run(db, "exposure", "hostname", daysAgo(1), [
    { hostname: "(unavailable)", status: "not_evaluated" },
  ]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 0, closed: 0 });

  const dns = (content: string, status: SeedRow["status"]): SeedRow => ({
    zone_name: "example.com",
    record_name: "www",
    record_type: "A",
    content,
    status,
  });
  await run(db, "dns", "record", daysAgo(100), [dns("1", "warning"), dns("2", "warning")]);
  await run(db, "dns", "record", daysAgo(1), [dns("2", "warning")]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 1, closed: 0 });
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
});

Deno.test("retention: an alert whose opening finding was pruned still shows a reason", async () => {
  const db = createTestDb();
  insertFindings(db, "exposure", "hostname", { runId: "r-old", evaluatedAt: daysAgo(120) }, [
    { hostname: "app.example.com", status: "warning", reason: "opened long ago" },
  ]);
  await recordRun(db.asD1(), {
    module: "exposure",
    trigger: "scheduled",
    runId: "r-old",
    evaluatedAt: daysAgo(120),
  });
  insertFindings(db, "exposure", "hostname", { runId: "r-new", evaluatedAt: daysAgo(0.1) }, [
    { hostname: "app.example.com", status: "warning", reason: "still exposed" },
  ]);
  await pruneHistory(db.asD1(), NOW);
  const { alerts } = await queryUnifiedAlerts(db.asD1());
  assertEquals(alerts.map((a) => a.reason), ["still exposed"]);
});
