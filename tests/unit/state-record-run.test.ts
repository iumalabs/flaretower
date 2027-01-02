// specs/029-findings-state-model US1 and US2 on real SQL: one open alert per entity, opened,
// escalated and resolved only from evaluated statuses; a failed run changes nothing.
import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings, openAlerts, type SeedRow } from "./helpers/seed-findings.ts";

function run(
  db: SqliteD1,
  module: string,
  kind: string | Record<string, SeedRow[]>,
  h: number,
  rows: SeedRow[] = [],
) {
  const r = { runId: `r${h}`, evaluatedAt: hour(h) };
  const byKind = typeof kind === "string" ? { [kind]: rows } : kind;
  for (const [k, list] of Object.entries(byKind)) insertFindings(db, module, k, r, list);
  return recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}

const host = (status: SeedRow["status"], hostname = "app.example.com"): SeedRow => ({
  hostname,
  status,
});

function state(db: SqliteD1, source: string) {
  return db.rows<Record<string, string | null>>(
    `SELECT * FROM entity_state WHERE source = ? ORDER BY entity_key`,
    source,
  );
}

Deno.test("US1.1: warning → not_evaluated → warning keeps the one original alert", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("warning")]);
  await run(db, "exposure", "hostname", 2, [host("not_evaluated")]);
  await run(db, "exposure", "hostname", 3, [host("warning")]);
  const open = openAlerts(db, "exposure_alerts");
  assertEquals(open.length, 1);
  assertEquals(open[0].detected_at, hour(1));
  assertEquals(db.rows(`SELECT id FROM exposure_alerts`).length, 1);
});

Deno.test("US1.2: warning → critical escalates the open alert in place", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", 1, [{
    zone_name: "example.com",
    record_name: "www",
    record_type: "CNAME",
    content: "gone.example.net",
    status: "warning",
  }]);
  await run(db, "dns", "record", 2, [{
    zone_name: "example.com",
    record_name: "www",
    record_type: "CNAME",
    content: "gone.example.net",
    status: "critical",
  }]);
  const open = openAlerts(db, "dns_alerts");
  assertEquals(open.length, 1);
  assertEquals(open[0].new_status, "warning");
  assertEquals(open[0].current_status, "critical");
  assertEquals(open[0].status_changed_at, hour(2));
});

Deno.test("US1.3: an evaluated safe resolves the alert", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("warning")]);
  const result = await run(db, "exposure", "hostname", 2, [host("safe")]);
  assertEquals(result.resolvedAlertCount, 1);
  assertEquals(openAlerts(db, "exposure_alerts").length, 0);
  const [alert] = db.rows<{ resolved_at: string; closed_reason: string }>(
    `SELECT resolved_at, closed_reason FROM exposure_alerts`,
  );
  assertEquals(alert, { resolved_at: hour(2), closed_reason: "resolved" });
});

Deno.test("US1.4: not_evaluated or absence neither resolves nor duplicates", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("warning")]);
  await run(db, "exposure", "hostname", 2, [host("safe", "other.example.com")]);
  await run(db, "exposure", "hostname", 3, [host("not_evaluated")]);
  await run(db, "exposure", "hostname", 4, [host("warning")]);
  assertEquals(openAlerts(db, "exposure_alerts").length, 1);
  assertEquals(db.rows(`SELECT id FROM exposure_alerts`).length, 1);
});

Deno.test("US1.5: an acknowledged alert suppresses repeats until the entity was safe", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("warning")]);
  db.sqlite.exec(`UPDATE exposure_alerts SET acknowledged_at = '${hour(1)}'`);
  await run(db, "exposure", "hostname", 2, [host("warning")]);
  await run(db, "exposure", "hostname", 3, [host("critical")]);
  assertEquals(openAlerts(db, "exposure_alerts").length, 0);
  await run(db, "exposure", "hostname", 4, [host("safe")]);
  await run(db, "exposure", "hostname", 5, [host("warning")]);
  const open = openAlerts(db, "exposure_alerts");
  assertEquals(open.length, 1);
  assertEquals(open[0].previous_status, "safe");
});

Deno.test("US1.6: a first evaluation as warning opens one alert", async () => {
  const db = createTestDb();
  const result = await run(db, "exposure", "hostname", 1, [host("warning")]);
  assertEquals(result.openedAlertCount, 1);
  const open = openAlerts(db, "exposure_alerts");
  assertEquals(open.length, 1);
  assertEquals(open[0].previous_status, null);
  assertEquals(open[0].current_status, "warning");
});

Deno.test("US2.1–2: a failed run changes nothing and the next run opens nothing", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", 1, [{
    zone_name: "example.com",
    record_name: "www",
    record_type: "A",
    content: "192.0.2.1",
    status: "warning",
  }]);
  const before = state(db, "dns/record");
  const failed = await run(db, "dns", "record", 2, [{
    zone_name: "(unavailable)",
    record_name: "(unavailable)",
    record_type: "(zone)",
    content: "",
    status: "not_evaluated",
  }]);
  assertEquals(failed.outcome, "failed");
  assertEquals(state(db, "dns/record"), before);
  const next = await run(db, "dns", "record", 3, [{
    zone_name: "example.com",
    record_name: "www",
    record_type: "A",
    content: "192.0.2.1",
    status: "warning",
  }]);
  assertEquals(next.outcome, "complete");
  assertEquals(next.openedAlertCount, 0);
  assertEquals(db.rows(`SELECT id FROM dns_alerts`).length, 1);
  assertEquals(
    db.rows(`SELECT run_id, outcome FROM audit_runs ORDER BY evaluated_at`),
    [
      { run_id: "r1", outcome: "complete" },
      { run_id: "r2", outcome: "failed" },
      { run_id: "r3", outcome: "complete" },
    ],
  );
});

Deno.test("US2.3: a partial run keeps the known status and marks it stale once", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("warning")]);
  const partial = await run(db, "exposure", "hostname", 2, [host("not_evaluated")]);
  assertEquals(partial.outcome, "partial");
  await run(db, "exposure", "hostname", 3, [host("not_evaluated")]);
  let [s] = state(db, "exposure/hostname");
  assertEquals(s.last_status, "warning");
  assertEquals(s.last_evaluated_at, hour(1));
  assertEquals(s.stale_since, hour(2));
  assertEquals(s.last_seen_at, hour(3));
  await run(db, "exposure", "hostname", 4, [host("warning")]);
  [s] = state(db, "exposure/hostname");
  assertEquals(s.stale_since, null);
  assertEquals(db.rows(`SELECT from_status, to_status FROM status_changes`), [
    { from_status: null, to_status: "warning" },
  ]);
});

Deno.test("US2.4: an entity never evaluated stays unknown and opens nothing", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("not_evaluated")]);
  const [s] = state(db, "exposure/hostname");
  assertEquals(s.last_status, null);
  assertEquals(s.stale_since, null);
  assertEquals(db.rows(`SELECT id FROM exposure_alerts`).length, 0);
  assertEquals(db.rows(`SELECT id FROM status_changes`).length, 0);
});

Deno.test("edge: markers and per-zone failures are not entities", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("safe", "(no public hostnames)")]);
  await run(db, "dns", "record", 1, [
    {
      zone_name: "a.com",
      record_name: "a.com",
      record_type: "(empty)",
      content: "",
      status: "safe",
    },
    {
      zone_name: "b.com",
      record_name: "(unavailable)",
      record_type: "(zone)",
      content: "",
      status: "not_evaluated",
    },
    { zone_name: "c.com", record_name: "c.com", record_type: "A", content: "x", status: "safe" },
  ]);
  assertEquals(state(db, "exposure/hostname").length, 0);
  assertEquals(state(db, "dns/record").map((s) => s.entity_key), ['["c.com","c.com","A","x"]']);
});

Deno.test("edge: DNS round robin has one alert per name and type", async () => {
  const db = createTestDb();
  const rec = (content: string, status: SeedRow["status"]): SeedRow => ({
    zone_name: "example.com",
    record_name: "api",
    record_type: "A",
    content,
    status,
  });
  await run(db, "dns", "record", 1, [rec("192.0.2.1", "warning"), rec("192.0.2.2", "safe")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
  // One record is fixed while another still warns: the alert stays.
  await run(db, "dns", "record", 2, [rec("192.0.2.1", "warning"), rec("192.0.2.2", "warning")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
  // The content changes: the old record is gone from the listing, the new one still warns.
  await run(db, "dns", "record", 3, [rec("192.0.2.9", "warning")]);
  assertEquals(db.rows(`SELECT id FROM dns_alerts`).length, 1);
  // The new record is fixed: the alert resolves although the old record's last status was warning.
  await run(db, "dns", "record", 4, [rec("192.0.2.9", "safe")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 0);
});

Deno.test("edge: an older run never overwrites a newer known state", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 5, [host("safe")]);
  await run(db, "exposure", "hostname", 4, [host("warning")]);
  const [s] = state(db, "exposure/hostname");
  assertEquals(s.last_status, "safe");
  assertEquals(s.last_seen_at, hour(5));
  assertEquals(openAlerts(db, "exposure_alerts").length, 0);
});

Deno.test("edge: overlapping runs on the same old state leave one open alert", async () => {
  const db = createTestDb();
  const r1 = { runId: "a", evaluatedAt: hour(1) };
  const r2 = { runId: "b", evaluatedAt: hour(1) };
  insertFindings(db, "exposure", "hostname", r1, [host("warning")]);
  insertFindings(db, "exposure", "hostname", r2, [host("warning")]);
  await Promise.all([
    recordRun(db.asD1(), { module: "exposure", trigger: "interactive", ...r1 }),
    recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...r2 }),
  ]);
  assertEquals(openAlerts(db, "exposure_alerts").length, 1);
  assertEquals(db.rows(`SELECT id FROM exposure_alerts`).length, 1);
});

Deno.test("FR-005: the database rejects a second open alert for one entity", () => {
  const db = createTestDb();
  const insert = (id: string, extra = "") =>
    db.sqlite.exec(
      `INSERT INTO exposure_alerts (id, hostname, new_status, run_id, detected_at${
        extra ? ", acknowledged_at" : ""
      })
       VALUES ('${id}', 'x.example.com', 'warning', 'r', '${hour(1)}'${
        extra ? `, '${extra}'` : ""
      })`,
    );
  insert("a1", hour(1)); // acknowledged
  insert("a2"); // open
  assertThrows(() => insert("a3"), Error, "UNIQUE");
});

Deno.test("security: one source's failed listing makes the run partial, others still count", async () => {
  const db = createTestDb();
  const zone = (status: SeedRow["status"], id = "z1"): SeedRow => ({
    zone_id: id,
    zone_name: `${id}.com`,
    status,
  });
  const result = await run(db, "security", {
    ssl_tls: [zone("warning")],
    dnssec: [zone("not_evaluated", "(unavailable)")],
  }, 1);
  assertEquals(result.outcome, "partial");
  assertEquals(openAlerts(db, "ssl_tls_alerts").length, 1);
  assertEquals(state(db, "security/dnssec").length, 0);
  const [r] = db.rows<{ entity_count: number }>(`SELECT entity_count FROM audit_runs`);
  assert(r.entity_count === 1);
});

Deno.test("a module with no entities completes and is not stale", async () => {
  const db = createTestDb();
  const result = await run(db, "storage", "r2_bucket", 1, []);
  assertEquals(result.outcome, "complete");
});

Deno.test("missing state tables (code before migration) skip state writes without throwing", async () => {
  const db = createTestDb({ until: "0019" });
  insertFindings(db, "exposure", "hostname", { runId: "r1", evaluatedAt: hour(1) }, [
    host("warning"),
  ]);
  const result = await recordRun(db.asD1(), {
    module: "exposure",
    trigger: "scheduled",
    runId: "r1",
    evaluatedAt: hour(1),
  });
  assertEquals(result.outcome, null);
  assertEquals(db.rows(`SELECT id FROM exposure_alerts`).length, 0);
});

// issue #470: the run's findings and the known state are read from the primary, never from a
// replica that may lag behind the write this run just made.
Deno.test("recordRun reads through a first-primary session", async () => {
  const db = createTestDb();
  let constraint: string | undefined;
  const d1 = db.asD1();
  const spy = Object.assign(Object.create(d1), {
    withSession(c: string) {
      constraint = c;
      return d1;
    },
    prepare: (sql: string) => d1.prepare(sql),
    batch: (s: D1PreparedStatement[]) => d1.batch(s),
  }) as D1Database;
  await recordRun(spy, {
    module: "exposure",
    trigger: "scheduled",
    runId: "r1",
    evaluatedAt: hour(1),
  });
  assertEquals(constraint, "first-primary");
});

// --- Regressions from the review of #587 ---------------------------------------------------------

const rec = (content: string, status: SeedRow["status"]): SeedRow => ({
  zone_name: "example.com",
  record_name: "api",
  record_type: "A",
  content,
  status,
});

Deno.test("review: overlapping warning and safe runs end consistent", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("safe")]);
  const r2 = { runId: "r2", evaluatedAt: hour(2) };
  const r3 = { runId: "r3", evaluatedAt: hour(3) };
  insertFindings(db, "exposure", "hostname", r2, [host("warning")]);
  insertFindings(db, "exposure", "hostname", r3, [host("safe")]);
  await Promise.all([
    recordRun(db.asD1(), { module: "exposure", trigger: "interactive", ...r2 }),
    recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...r3 }),
  ]);
  const [s] = state(db, "exposure/hostname");
  assertEquals(s.last_status, "safe");
  assertEquals(openAlerts(db, "exposure_alerts").length, 0);
});

Deno.test("review: a DNS content change during an outage does not orphan the alert", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", 1, [rec("A", "warning")]);
  await run(db, "dns", "record", 2, [rec("B", "not_evaluated")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
  await run(db, "dns", "record", 3, [rec("B", "safe")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 0);
});

Deno.test("review: a DNS alert does not resolve without an evaluated safe", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", 1, [rec("A", "safe")]);
  await run(db, "dns", "record", 2, [rec("B", "warning")]);
  await run(db, "dns", "record", 3, [rec("A", "not_evaluated")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
  // One record fixed, another unknown: still not resolved.
  await run(db, "dns", "record", 4, [rec("B", "safe"), rec("C", "not_evaluated")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
  await run(db, "dns", "record", 5, [rec("B", "safe"), rec("C", "safe")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 0);
});

Deno.test("review: an older DNS result never resolves a newer alert of the same name", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", 2, [rec("B", "critical")]);
  await run(db, "dns", "record", 1, [rec("A", "safe")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 1);
});

Deno.test("review: a per-zone record listing failure makes the run partial", async () => {
  const db = createTestDb();
  const result = await run(db, "dns", "record", 1, [
    {
      zone_name: "a.com",
      record_name: "(unavailable)",
      record_type: "(zone)",
      content: "",
      status: "not_evaluated",
    },
    rec("A", "safe"),
  ]);
  assertEquals(result.outcome, "partial");
});

Deno.test("review: an unknown workers.dev hostname is not an entity", async () => {
  const db = createTestDb();
  const result = await run(db, "exposure", "hostname", 1, [
    host("not_evaluated", "billing-api.<unknown>.workers.dev"),
    host("safe"),
  ]);
  assertEquals(state(db, "exposure/hostname").map((s) => s.entity_key), ['["app.example.com"]']);
  assertEquals(result.outcome, "partial");
});

Deno.test("review: counts report what was written, not what was attempted", async () => {
  const db = createTestDb();
  const opened = await run(db, "exposure", "hostname", 1, [host("warning")]);
  assertEquals(opened.openedAlertCount, 1);
  db.sqlite.exec(`UPDATE exposure_alerts SET acknowledged_at = '${hour(1)}'`);
  const resolved = await run(db, "exposure", "hostname", 2, [host("safe")]);
  assertEquals(resolved.resolvedAlertCount, 0);
});

Deno.test("review 2: the previous DNS status comes from evaluations, not sightings", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", 1, [rec("A", "warning")]);
  await run(db, "dns", "record", 2, [rec("B", "safe")]);
  assertEquals(openAlerts(db, "dns_alerts").length, 0);
  await run(db, "dns", "record", 3, [rec("A", "not_evaluated")]);
  await run(db, "dns", "record", 4, [rec("A", "critical")]);
  assertEquals(openAlerts(db, "dns_alerts").map((a) => a.current_status), ["critical"]);
});

Deno.test("review 2: an evaluation that commits after a newer data gap still counts", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("safe")]);
  await run(db, "exposure", "hostname", 3, [host("not_evaluated")]);
  await run(db, "exposure", "hostname", 2, [host("critical")]);
  const [s] = state(db, "exposure/hostname");
  assertEquals(
    [s.last_status, s.last_evaluated_at, s.last_seen_at, s.stale_since],
    ["critical", hour(2), hour(3), hour(3)],
  );
  assertEquals(openAlerts(db, "exposure_alerts").length, 1);
});

// --- Third review of #587 ------------------------------------------------------------------------

Deno.test("review 3: a late safe run ends an acknowledged episode the newer run kept quiet", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("warning")]);
  db.sqlite.exec(`UPDATE exposure_alerts SET acknowledged_at = '${hour(1)}'`);
  await run(db, "exposure", "hostname", 3, [host("critical")]); // commits first
  assertEquals(openAlerts(db, "exposure_alerts").length, 0);
  await run(db, "exposure", "hostname", 2, [host("safe")]); // older run, committed later
  const open = openAlerts(db, "exposure_alerts");
  assertEquals(open.map((a) => [a.previous_status, a.current_status]), [["safe", "critical"]]);
  const [s] = state(db, "exposure/hostname");
  assertEquals([s.last_status, s.last_evaluated_at], ["critical", hour(3)]);
  // A later unchanged critical run opens nothing more.
  await run(db, "exposure", "hostname", 4, [host("critical")]);
  assertEquals(openAlerts(db, "exposure_alerts").length, 1);
});

Deno.test("review 3: a late safe run older than the compared evaluation changes nothing", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 2, [host("warning")]);
  db.sqlite.exec(`UPDATE exposure_alerts SET acknowledged_at = '${hour(2)}'`);
  await run(db, "exposure", "hostname", 3, [host("critical")]);
  await run(db, "exposure", "hostname", 1, [host("safe")]); // before the acknowledged warning
  assertEquals(openAlerts(db, "exposure_alerts").length, 0);
});

Deno.test("review 3: gaps committed in reverse order keep the first gap", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", 1, [host("safe")]);
  await run(db, "exposure", "hostname", 3, [host("not_evaluated")]);
  await run(db, "exposure", "hostname", 2, [host("not_evaluated")]);
  const [s] = state(db, "exposure/hostname");
  assertEquals(
    [s.last_status, s.stale_since, s.last_seen_at, s.last_run_id],
    ["safe", hour(2), hour(3), "r3"],
  );
});
