// specs/029-findings-state-model US4: history older than 90 days is pruned in small batches, and an
// entity no successful run has seen for 90 days is marked gone (worker/state/retention.ts).
import { assert, assertEquals } from "@std/assert";
import { markGone, PRUNE_BUDGET, pruneHistory } from "../../worker/state/retention.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { queryUnifiedAlerts } from "../../worker/modules/audit/inbox.ts";
import { computeTrend } from "../../worker/modules/audit/trend.ts";
import { changedSince } from "../../worker/state/reads.ts";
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

// --- Codex review of #592 ------------------------------------------------------------------------

Deno.test("gone: a source whose own listing failed for 90 days marks nothing, in a partial run", async () => {
  const db = createTestDb();
  await run(db, "storage", "r2_bucket", daysAgo(100), [{
    bucket_name: "uploads",
    status: "warning",
  }]);
  // Since then the R2 listing fails (marker only) while KV works: partial storage runs.
  const r = { runId: "storage-now", evaluatedAt: daysAgo(1) };
  insertFindings(db, "storage", "r2_bucket", r, [{
    bucket_name: "(unavailable)",
    status: "not_evaluated",
  }]);
  insertFindings(db, "storage", "kv_namespace", r, [{
    namespace_id: "n1",
    title: "cache",
    status: "safe",
  }]);
  const result = await recordRun(db.asD1(), { module: "storage", trigger: "scheduled", ...r });
  assertEquals(result.outcome, "partial");
  assertEquals(await markGone(db.asD1(), NOW), { gone: 0, closed: 0 });
  assertEquals(openAlerts(db, "r2_bucket_alerts").length, 1);
});

Deno.test("gone: marking claims the module's state version, so an overlapping run retries", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("warning")]);
  await run(db, "exposure", "hostname", daysAgo(1), [host("safe", "kept.example.com")]);
  const version = () => count(db, `SELECT version FROM state_versions WHERE module = 'exposure'`);
  const before = version();
  await markGone(db.asD1(), NOW);
  assert(version() > before);
});

Deno.test("gone: an entity back after being gone is new, also when first seen unevaluated", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("warning")]);
  db.sqlite.exec(`UPDATE exposure_alerts SET acknowledged_at = '${daysAgo(99)}'`);
  await run(db, "exposure", "hostname", daysAgo(2), [host("safe", "kept.example.com")]);
  await markGone(db.asD1(), NOW);
  await run(db, "exposure", "hostname", daysAgo(0.5), [host("not_evaluated")]);
  assertEquals(
    db.rows(
      `SELECT last_status, first_seen_at FROM entity_state WHERE entity_key = '["app.example.com"]'`,
    ),
    [{ last_status: null, first_seen_at: daysAgo(0.5) }],
  );
  await run(db, "exposure", "hostname", daysAgo(0.25), [host("critical")]);
  assertEquals(
    openAlerts(db, "exposure_alerts").map((a) => [a.previous_status, a.current_status]),
    [
      [null, "critical"],
    ],
  );
});

Deno.test("retention: the fallback reason must match the alert's current severity", async () => {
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
    { hostname: "app.example.com", status: "not_evaluated", reason: "could not list routes" },
  ]);
  await pruneHistory(db.asD1(), NOW);
  const { alerts } = await queryUnifiedAlerts(db.asD1());
  assertEquals(alerts.map((a) => a.reason), ["reason unavailable"]);
});

Deno.test("retention: nothing is pruned before migration 0020", async () => {
  const db = createTestDb({ until: "0020" });
  bulkDns(db, 10, daysAgo(120));
  let failed = false;
  await pruneHistory(db.asD1(), NOW).catch(() => failed = true);
  assertEquals(failed, true);
  assertEquals(count(db, `SELECT COUNT(*) FROM dns_findings`), 10);
});

Deno.test("gone: the trend does not count an entity between gone and its return", async () => {
  const db = createTestDb();
  const day = (d: number) => new Date(Date.UTC(2027, 0, d, 12));
  await run(
    db,
    "exposure",
    "hostname",
    new Date(day(10).getTime() - 100 * 86_400_000).toISOString(),
    [
      host("warning"),
    ],
  );
  await run(db, "exposure", "hostname", day(9).toISOString(), [host("safe", "kept.example.com")]);
  await markGone(db.asD1(), day(10)); // gone on Jan 10
  await run(db, "exposure", "hostname", day(13).toISOString(), [
    host("warning"),
    host("safe", "kept.example.com"),
  ]);
  const { days } = await computeTrend(db.asD1(), 6, day(14)); // Jan 9 .. Jan 14, midnights
  assertEquals(days.map((d) => [d.date, d.counts.warning]), [
    ["2027-01-09", 1], // stale, not gone yet
    ["2027-01-10", 1],
    ["2027-01-11", 0], // gone
    ["2027-01-12", 0],
    ["2027-01-13", 0],
    ["2027-01-14", 1], // back on Jan 13 at noon
  ]);
});

Deno.test("retention: a late run replays from the known status when its finding was pruned", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("warning")]);
  await run(db, "exposure", "hostname", daysAgo(1), [host("not_evaluated")]);
  await pruneHistory(db.asD1(), NOW);
  // Two warning runs, committed out of order.
  const a = { runId: "exposure-a", evaluatedAt: daysAgo(0.5) };
  const b = { runId: "exposure-b", evaluatedAt: daysAgo(0.25) };
  insertFindings(db, "exposure", "hostname", a, [host("warning")]);
  insertFindings(db, "exposure", "hostname", b, [host("warning")]);
  await recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...b });
  await recordRun(db.asD1(), { module: "exposure", trigger: "interactive", ...a });
  assertEquals(db.rows(`SELECT from_status, to_status FROM status_changes`), []);
});

Deno.test("gone: one zone's failed listing keeps its records, an empty listing does not", async () => {
  const db = createTestDb();
  const rec = (zone: string, status: SeedRow["status"], type = "A"): SeedRow => ({
    zone_name: zone,
    record_name: type === "(zone)" ? zone : `www.${zone}`,
    record_type: type,
    content: "1",
    status,
  });
  await run(db, "dns", "record", daysAgo(100), [rec("a.com", "warning"), rec("b.com", "safe")]);
  // Zone a.com cannot be listed since; b.com can.
  await run(db, "dns", "record", daysAgo(1), [
    rec("a.com", "not_evaluated", "(zone)"),
    rec("b.com", "safe"),
  ]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 0, closed: 0 });
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
  // Later every zone lists, a.com now empty: its record is gone.
  await run(db, "dns", "record", daysAgo(0.5), [
    {
      zone_name: "a.com",
      record_name: "a.com",
      record_type: "(empty)",
      content: "",
      status: "safe",
    },
    rec("b.com", "safe"),
  ]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 1, closed: 1 });
});

Deno.test("gone: nothing runs before migration 0020", async () => {
  const db = createTestDb({ until: "0020" });
  let failed = false;
  await markGone(db.asD1(), NOW).catch(() => failed = true);
  assertEquals(failed, true);
});

// --- Codex review of #592, round 3 ---------------------------------------------------------------

Deno.test("gone: a late run after a return replays only the new episode", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("warning")]);
  await run(db, "exposure", "hostname", daysAgo(2), [host("safe", "kept.example.com")]);
  await markGone(db.asD1(), new Date(NOW.getTime() - 1.5 * 86_400_000));
  const a = { runId: "exposure-a", evaluatedAt: daysAgo(0.5) };
  const b = { runId: "exposure-b", evaluatedAt: daysAgo(0.25) };
  insertFindings(db, "exposure", "hostname", a, [host("warning")]);
  insertFindings(db, "exposure", "hostname", b, [host("warning")]);
  await recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...b });
  await recordRun(db.asD1(), { module: "exposure", trigger: "interactive", ...a });
  assertEquals(
    db.rows(
      `SELECT from_status, to_status, changed_at FROM status_changes
       WHERE entity_key = '["app.example.com"]' ORDER BY changed_at`,
    ).slice(1),
    [
      { from_status: "warning", to_status: "gone", changed_at: daysAgo(1.5) },
      { from_status: null, to_status: "warning", changed_at: daysAgo(0.5) },
    ],
  );
});

Deno.test("gone: not while a run that saw the entity has not committed yet", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("warning")]);
  await run(db, "exposure", "hostname", daysAgo(2), [host("safe", "kept.example.com")]);
  // An interactive run wrote its findings and is still recording them.
  insertFindings(db, "exposure", "hostname", { runId: "in-flight", evaluatedAt: daysAgo(0.001) }, [
    host("warning"),
  ]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 0, closed: 0 });
});

Deno.test("gone: the digest keeps an unevaluated entity that left and came back", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [host("not_evaluated")]);
  await run(db, "exposure", "hostname", daysAgo(3), [host("safe", "kept.example.com")]);
  await markGone(db.asD1(), new Date(NOW.getTime() - 2 * 86_400_000));
  await run(db, "exposure", "hostname", daysAgo(1), [host("warning")]);
  const changes = await changedSince(db.asD1(), daysAgo(2.5));
  assertEquals(
    changes.map((c) => [c.identity.hostname, c.previousStatus, c.currentStatus]),
    [["app.example.com", "not_evaluated", "warning"]],
  );
});

Deno.test("retention: a late run reads every baseline of a source in one request", async () => {
  const db = createTestDb();
  const hosts = Array.from({ length: 30 }, (_, i) => host("warning", `h${i}.example.com`));
  await run(db, "exposure", "hostname", daysAgo(2), hosts);
  const a = { runId: "exposure-a", evaluatedAt: daysAgo(0.5) };
  const b = { runId: "exposure-b", evaluatedAt: daysAgo(0.25) };
  insertFindings(db, "exposure", "hostname", a, hosts);
  insertFindings(db, "exposure", "hostname", b, hosts);
  await recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...b });
  const before = db.prepared.length;
  await recordRun(db.asD1(), { module: "exposure", trigger: "interactive", ...a });
  const reads = db.prepared.slice(before).filter((s) => s.includes("json_each"));
  assertEquals(reads.length, 1);
});

Deno.test("gone: a listing with any unevaluated entity is not evidence of absence", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", daysAgo(100), [
    host("warning", "<version>-app.acme.workers.dev"),
  ]);
  // The Worker's subdomain lookup fails: its workers.dev hostname is unevaluated, its preview
  // hostname is not listed at all.
  await run(db, "exposure", "hostname", daysAgo(1), [
    host("not_evaluated", "app.acme.workers.dev"),
  ]);
  assertEquals(await markGone(db.asD1(), NOW), { gone: 0, closed: 0 });
});
