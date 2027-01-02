// specs/029-findings-state-model US5: migration 0019 derives the known state from history and
// closes duplicate open alerts once, without faking acknowledgements, and running its data steps
// again changes nothing.
import { assertEquals } from "@std/assert";
import { queryUnifiedAlerts } from "../../worker/modules/audit/inbox.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { applyMigration, createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { insertFindings, openAlerts, type SeedRow } from "./helpers/seed-findings.ts";

const MIGRATION = "0019_findings_state_model.sql";

// Times relative to the real clock: the migration keeps status changes of the last 90 days.
const DAY = 86_400_000;
const NOW = Date.now();
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

type Run = { runId: string; evaluatedAt: string; module: string; kind: string; rows: SeedRow[] };

const www = (status: SeedRow["status"], content = "gone.example.net"): SeedRow => ({
  zone_name: "example.com",
  record_name: "www",
  record_type: "CNAME",
  content,
  status,
});
const host = (status: SeedRow["status"], hostname = "app.example.com"): SeedRow => ({
  hostname,
  status,
});
const unavailable: SeedRow = {
  zone_name: "(unavailable)",
  record_name: "(unavailable)",
  record_type: "(zone)",
  content: "",
  status: "not_evaluated",
};

// The production shapes of research.md: a failed run between warnings, not_evaluated round trips,
// an entity that recovered, trailing not_evaluated rows, history older than 90 days.
const HISTORY: Run[] = [
  ["dns", "record", 120, [www("safe")]],
  ["dns", "record", 100, [www("warning")]],
  ["dns", "record", 5, [www("warning")]],
  ["dns", "record", 4, [unavailable]],
  ["dns", "record", 3, [www("warning")]],
  ["dns", "record", 2, [www("not_evaluated")]],
  ["dns", "record", 1, [www("warning")]],
  ["exposure", "hostname", 6, [host("warning"), host("warning", "stale.example.com")]],
  ["exposure", "hostname", 3, [host("safe"), host("not_evaluated", "stale.example.com")]],
  ["exposure", "hostname", 2, [host("safe"), host("not_evaluated", "stale.example.com")]],
].map(([module, kind, daysAgo, rows]) => ({
  module: module as string,
  kind: kind as string,
  runId: `${module}-${daysAgo}`,
  evaluatedAt: at(daysAgo as number),
  rows: rows as SeedRow[],
}));

function seedHistory(db: SqliteD1): void {
  for (const r of HISTORY) insertFindings(db, r.module, r.kind, r, r.rows);
  const alert = (
    table: string,
    id: string,
    cols: Record<string, string>,
    prev: string | null,
    detected: string,
    extra: Record<string, string> = {},
  ) => {
    const all: Record<string, string | null> = {
      id,
      ...cols,
      previous_status: prev,
      new_status: "warning",
      run_id: "seed",
      detected_at: detected,
      ...extra,
    };
    const names = Object.keys(all);
    db.sqlite.prepare(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ).run(...names.map((n) => all[n]));
  };
  const rec = { zone_name: "example.com", record_name: "www", record_type: "CNAME" };
  // Three open duplicates for one record, plus an acknowledged one and an older resolved one.
  alert("dns_alerts", "dns-oldest", rec, "safe", at(100));
  alert("dns_alerts", "dns-dup-1", rec, null, at(3));
  alert("dns_alerts", "dns-dup-2", rec, "not_evaluated", at(1));
  alert("dns_alerts", "dns-acked", rec, "safe", at(110), { acknowledged_at: at(109) });
  alert("dns_alerts", "dns-resolved", rec, "safe", at(115), { resolved_at: at(114) });
  // app.example.com recovered (safe) but its alert stayed open; stale.example.com is still warning.
  alert("exposure_alerts", "exp-recovered", { hostname: "app.example.com" }, null, at(6));
  alert("exposure_alerts", "exp-stale", { hostname: "stale.example.com" }, null, at(6));
}

const NEXT_MIGRATION = "0020_entity_first_seen.sql";

function migrated(): SqliteD1 {
  const db = createTestDb({ until: "0019" });
  seedHistory(db);
  applyMigration(db, MIGRATION);
  return db;
}

const snapshot = (db: SqliteD1) => ({
  dns: db.rows(`SELECT * FROM dns_alerts ORDER BY id`),
  exposure: db.rows(`SELECT * FROM exposure_alerts ORDER BY id`),
  state: db.rows(`SELECT * FROM entity_state ORDER BY source, entity_key`),
  changes: db.rows(
    `SELECT source, entity_key, from_status, to_status, changed_at FROM status_changes
     ORDER BY source, entity_key, changed_at`,
  ),
});

Deno.test("0019 US5.1: keeps the oldest open duplicate, closes the rest as duplicates", () => {
  const db = migrated();
  const open = openAlerts(db, "dns_alerts");
  assertEquals(open.map((a) => a.id), ["dns-oldest"]);
  const byId = new Map(
    db.rows<Record<string, string | null>>(`SELECT * FROM dns_alerts`).map((a) => [a.id, a]),
  );
  for (const id of ["dns-dup-1", "dns-dup-2"]) {
    assertEquals(byId.get(id)!.closed_reason, "duplicate");
    assertEquals(byId.get(id)!.acknowledged_at, null);
  }
  assertEquals(byId.get("dns-acked")!.closed_reason, null);
  assertEquals(byId.get("dns-resolved")!.closed_reason, null);
  assertEquals(db.rows(`SELECT * FROM audit_log`).length, 0);
});

Deno.test("0019 US5.2: known status is the last evaluated one, stale since the first gap", () => {
  const db = migrated();
  const [stale] = db.rows<Record<string, string | null>>(
    `SELECT * FROM entity_state WHERE entity_key = '["stale.example.com"]'`,
  );
  assertEquals(stale.last_status, "warning");
  assertEquals(stale.last_evaluated_at, at(6));
  assertEquals(stale.stale_since, at(3));
  assertEquals(stale.last_seen_at, at(2));
  const [dns] = db.rows<Record<string, string | null>>(
    `SELECT * FROM entity_state WHERE source = 'dns/record'`,
  );
  // The failed run at day 4 is not an observation of the record.
  assertEquals(dns.last_status, "warning");
  assertEquals(dns.last_seen_at, at(1));
  assertEquals(dns.stale_since, null);
  assertEquals(
    db.rows(`SELECT from_status, to_status FROM status_changes WHERE source = 'dns/record'`),
    [], // the only change (safe → warning, 100 days ago) is older than 90 days
  );
  assertEquals(
    db.rows(
      `SELECT entity_key, from_status, to_status FROM status_changes
       WHERE source = 'exposure/hostname' ORDER BY changed_at, entity_key`,
    ),
    [
      { entity_key: '["app.example.com"]', from_status: null, to_status: "warning" },
      { entity_key: '["stale.example.com"]', from_status: null, to_status: "warning" },
      { entity_key: '["app.example.com"]', from_status: "warning", to_status: "safe" },
    ],
  );
});

Deno.test("0019 US5.4: an open alert whose entity is known safe is resolved", () => {
  const db = migrated();
  assertEquals(openAlerts(db, "exposure_alerts").map((a) => a.id), ["exp-stale"]);
  const [recovered] = db.rows<{ closed_reason: string }>(
    `SELECT closed_reason FROM exposure_alerts WHERE id = 'exp-recovered'`,
  );
  assertEquals(recovered.closed_reason, "resolved");
});

Deno.test("0019 US5.3: running the data steps again changes nothing", () => {
  const db = migrated();
  const before = snapshot(db);
  const sql = Deno.readTextFileSync(
    new URL(`../../worker/db/migrations/${MIGRATION}`, import.meta.url),
  );
  const step = (n: number) => sql.indexOf(`-- Step ${n}:`);
  db.sqlite.exec(sql.slice(step(3), step(4)));
  db.sqlite.exec(sql.slice(step(5)));
  assertEquals(snapshot(db), before);
});

Deno.test("0019: the state it derives equals replaying the same history through recordRun", async () => {
  const fromMigration = migrated();
  applyMigration(fromMigration, NEXT_MIGRATION); // first_seen_at, backfilled from the findings
  const replayed = createTestDb();
  for (const r of [...HISTORY].sort((a, b) => a.evaluatedAt.localeCompare(b.evaluatedAt))) {
    insertFindings(replayed, r.module, r.kind, r, r.rows);
    await recordRun(replayed.asD1(), {
      module: r.module,
      trigger: "scheduled",
      runId: r.runId,
      evaluatedAt: r.evaluatedAt,
    });
  }
  assertEquals(snapshot(replayed).state, snapshot(fromMigration).state);
  const recent = (db: SqliteD1) =>
    snapshot(db).changes.filter((c) => (c.changed_at as string) >= at(90));
  assertEquals(recent(replayed), recent(fromMigration));
});

Deno.test("0019: a critical duplicate's severity survives a second run of the data steps", () => {
  const db = createTestDb({ until: "0019" });
  const insert = (id: string, status: string, detected: string) =>
    db.sqlite.prepare(
      `INSERT INTO exposure_alerts (id, hostname, new_status, run_id, detected_at)
       VALUES (?, 'x.example.com', ?, 'seed', ?)`,
    ).run(id, status, detected);
  insert("old", "warning", at(3));
  insert("new", "critical", at(1));
  applyMigration(db, MIGRATION);
  const keeper = () =>
    db.rows<{ id: string; current_status: string; status_changed_at: string | null }>(
      `SELECT id, current_status, status_changed_at FROM exposure_alerts
       WHERE acknowledged_at IS NULL AND resolved_at IS NULL`,
    );
  assertEquals(keeper(), [{ id: "old", current_status: "critical", status_changed_at: at(1) }]);
  const sql = Deno.readTextFileSync(
    new URL(`../../worker/db/migrations/${MIGRATION}`, import.meta.url),
  );
  db.sqlite.exec(sql.slice(sql.indexOf("-- Step 3:"), sql.indexOf("-- Step 4:")));
  assertEquals(keeper(), [{ id: "old", current_status: "critical", status_changed_at: at(1) }]);
});

// research.md §6: if the Worker is deployed before the migration, its runs record findings but skip
// alerts; the migration opens the alert a problem should have, unless it was acknowledged.
Deno.test("0019: opens the alert a run skipped while the migration was pending", async () => {
  const db = createTestDb({ until: "0019" });
  const r = { runId: "early", evaluatedAt: at(1) };
  insertFindings(db, "exposure", "hostname", r, [
    host("critical"),
    host("warning", "acked.example.com"),
  ]);
  db.sqlite.prepare(
    `INSERT INTO exposure_alerts (id, hostname, new_status, run_id, detected_at, acknowledged_at)
     VALUES ('ack', 'acked.example.com', 'warning', 'seed', ?, ?)`,
  ).run(at(5), at(4));
  const skipped = await recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...r });
  assertEquals(skipped.outcome, null);
  applyMigration(db, MIGRATION);
  applyMigration(db, NEXT_MIGRATION); // the code after this one needs 0020 too
  const open = openAlerts(db, "exposure_alerts");
  assertEquals(open.map((a) => [a.hostname, a.current_status]), [["app.example.com", "critical"]]);
  // The next run sees the open alert and opens nothing more.
  const next = { runId: "next", evaluatedAt: at(0) };
  insertFindings(db, "exposure", "hostname", next, [host("critical")]);
  const result = await recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...next });
  assertEquals(result.openedAlertCount, 0);
  assertEquals(openAlerts(db, "exposure_alerts").length, 1);
});

// --- Second review of #587 -----------------------------------------------------------------------

function alertRow(
  db: SqliteD1,
  table: string,
  values: Record<string, string | null>,
): void {
  const all = { run_id: "seed", new_status: "warning", ...values };
  const names = Object.keys(all);
  db.sqlite.prepare(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...names.map((n) => all[n as keyof typeof all]));
}

Deno.test("0019: an acknowledgement stops recovery only until the entity was safe", () => {
  const db = createTestDb({ until: "0019" });
  const seen = (d: number, status: SeedRow["status"]) =>
    insertFindings(db, "exposure", "hostname", { runId: `r${d}`, evaluatedAt: at(d) }, [
      host(status),
    ]);
  seen(6, "warning");
  alertRow(db, "exposure_alerts", {
    id: "ack",
    hostname: "app.example.com",
    detected_at: at(6),
    acknowledged_at: at(5),
  });
  seen(4, "safe");
  seen(3, "critical"); // a run that skipped its alert while the migration was pending
  applyMigration(db, MIGRATION);
  const open = openAlerts(db, "exposure_alerts");
  assertEquals(open.map((a) => [a.current_status, a.detected_at]), [["critical", at(3)]]);
});

Deno.test("0019: stale DNS record content does not reopen a resolved alert", () => {
  const db = createTestDb({ until: "0019" });
  const seen = (d: number, rows: SeedRow[]) =>
    insertFindings(db, "dns", "record", { runId: `r${d}`, evaluatedAt: at(d) }, rows);
  seen(5, [www("warning", "A")]);
  seen(4, [www("safe", "B")]);
  seen(3, [www("not_evaluated", "A")]);
  alertRow(db, "dns_alerts", {
    id: "resolved",
    zone_name: "example.com",
    record_name: "www",
    record_type: "CNAME",
    detected_at: at(5),
    resolved_at: at(4),
  });
  applyMigration(db, MIGRATION);
  assertEquals(openAlerts(db, "dns_alerts"), []);
});

Deno.test("0019: an open alert takes the severity of the backfilled state", () => {
  const db = createTestDb({ until: "0019" });
  insertFindings(db, "exposure", "hostname", { runId: "r5", evaluatedAt: at(5) }, [
    host("warning"),
  ]);
  insertFindings(db, "exposure", "hostname", { runId: "r2", evaluatedAt: at(2) }, [
    host("critical"),
  ]);
  alertRow(db, "exposure_alerts", { id: "open", hostname: "app.example.com", detected_at: at(5) });
  applyMigration(db, MIGRATION);
  const [a] = openAlerts(db, "exposure_alerts");
  assertEquals([a.id, a.current_status, a.status_changed_at], ["open", "critical", at(2)]);
});

Deno.test("0019: a recovered alert keeps the reason and time of its finding", async () => {
  const db = createTestDb({ until: "0019" });
  insertFindings(db, "exposure", "hostname", { runId: "r2", evaluatedAt: at(2) }, [
    { hostname: "app.example.com", status: "critical", reason: "no Access application" },
  ]);
  applyMigration(db, MIGRATION);
  const { alerts } = await queryUnifiedAlerts(db.asD1());
  assertEquals(alerts.map((a) => [a.detectedAt, a.reason]), [[at(2), "no Access application"]]);
});

// --- Third review of #587 ------------------------------------------------------------------------

Deno.test("0019: a DNS acknowledgement ends only with a run where every record is safe", () => {
  const db = createTestDb({ until: "0019" });
  const seen = (d: number, rows: SeedRow[]) =>
    insertFindings(db, "dns", "record", { runId: `r${d}`, evaluatedAt: at(d) }, rows);
  seen(5, [www("warning", "A")]);
  alertRow(db, "dns_alerts", {
    id: "ack",
    zone_name: "example.com",
    record_name: "www",
    record_type: "CNAME",
    detected_at: at(5),
    acknowledged_at: at(4.5),
  });
  seen(4, [www("warning", "A"), www("safe", "B")]); // a safe record added, A unchanged
  applyMigration(db, MIGRATION);
  assertEquals(openAlerts(db, "dns_alerts"), []);
});

Deno.test("0019: content switching back to a known-safe value still ends the episode", () => {
  const db = createTestDb({ until: "0019" });
  const seen = (d: number, rows: SeedRow[]) =>
    insertFindings(db, "dns", "record", { runId: `r${d}`, evaluatedAt: at(d) }, rows);
  seen(6, [www("safe", "B")]);
  seen(5, [www("warning", "A")]);
  alertRow(db, "dns_alerts", {
    id: "ack",
    zone_name: "example.com",
    record_name: "www",
    record_type: "CNAME",
    detected_at: at(5),
    acknowledged_at: at(4.5),
  });
  seen(4, [www("safe", "B")]); // no per-content status change: B was already safe
  seen(3, [www("critical", "A")]);
  applyMigration(db, MIGRATION);
  assertEquals(openAlerts(db, "dns_alerts").map((a) => a.current_status), ["critical"]);
});

Deno.test("0019: a recovered alert keeps its opening transition and later escalation", () => {
  const db = createTestDb({ until: "0019" });
  const seen = (d: number, status: SeedRow["status"]) =>
    insertFindings(db, "exposure", "hostname", { runId: `r${d}`, evaluatedAt: at(d) }, [
      host(status),
    ]);
  seen(4, "safe");
  seen(3, "warning");
  seen(2, "critical");
  applyMigration(db, MIGRATION);
  const [a] = openAlerts(db, "exposure_alerts");
  assertEquals(
    [a.previous_status, a.new_status, a.detected_at, a.current_status, a.status_changed_at],
    ["safe", "warning", at(3), "critical", at(2)],
  );
});
