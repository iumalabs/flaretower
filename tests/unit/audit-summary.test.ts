// specs/029-findings-state-model T034: the posture summary counts the known state of each entity
// (entity_state), on the real schema. The Overview's module badges sum its critical counts
// (app/lib/module-badge-counts.ts, module-badge-counts.test.ts).
import { assertEquals } from "@std/assert";
import { computePostureSummary } from "../../worker/modules/audit/summary.ts";
import { queryUnifiedAlerts } from "../../worker/modules/audit/inbox.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings, type SeedRow } from "./helpers/seed-findings.ts";

const NOW = new Date(hour(24 * 100));

async function run(db: SqliteD1, module: string, kind: string, at: string, rows: SeedRow[]) {
  const r = { runId: `${module}-${at}`, evaluatedAt: at };
  insertFindings(db, module, kind, r, rows);
  await recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}
const host = (hostname: string, status: SeedRow["status"]): SeedRow => ({ hostname, status });
const entry = async (db: SqliteD1, module: string, kind: string) =>
  (await computePostureSummary(db.asD1(), NOW)).modules.find((m) =>
    m.module === module && m.kind === kind
  );

Deno.test("summary: counts the known status of each entity, once", async () => {
  const db = createTestDb();
  const at = hour(24 * 100 - 2);
  await run(db, "exposure", "hostname", at, [
    host("a.example.com", "critical"),
    host("b.example.com", "warning"),
    host("c.example.com", "safe"),
    host("d.example.com", "not_evaluated"),
  ]);
  assertEquals(await entry(db, "exposure", "hostname"), {
    module: "exposure",
    kind: "hostname",
    hasData: true,
    counts: { safe: 1, warning: 1, critical: 1, not_evaluated: 1 },
    evaluatedAt: at,
  });
});

Deno.test("summary: a data gap keeps the known status; a failed run changes nothing", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", hour(24 * 100 - 3), [
    host("a.example.com", "critical"),
    host("b.example.com", "safe"),
  ]);
  // The next run could not evaluate a.example.com, then a run failed outright.
  await run(db, "exposure", "hostname", hour(24 * 100 - 2), [
    host("a.example.com", "not_evaluated"),
    host("b.example.com", "safe"),
  ]);
  await run(db, "exposure", "hostname", hour(24 * 100 - 1), [
    host("(unavailable)", "not_evaluated"),
  ]);
  const e = await entry(db, "exposure", "hostname");
  assertEquals(e?.counts, { safe: 1, warning: 0, critical: 1, not_evaluated: 0 });
  assertEquals(e?.evaluatedAt, hour(24 * 100 - 2));
});

Deno.test("summary: an entity not seen for 90 days does not count (gone rule off, #593)", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", hour(24 * 5), [host("old.example.com", "critical")]);
  await run(db, "exposure", "hostname", hour(24 * 99), [host("new.example.com", "warning")]);
  assertEquals((await entry(db, "exposure", "hostname"))?.counts, {
    safe: 0,
    warning: 1,
    critical: 0,
    not_evaluated: 0,
  });
});

Deno.test("summary: an empty listing has data with zero counts; a source that never ran has none", async () => {
  const db = createTestDb();
  await run(db, "dns", "record", hour(24 * 99), [
    {
      zone_name: "a.com",
      record_name: "a.com",
      record_type: "(empty)",
      content: "",
      status: "safe",
    },
  ]);
  const dns = await entry(db, "dns", "record");
  assertEquals(dns?.hasData, true);
  assertEquals(dns?.counts, { safe: 0, warning: 0, critical: 0, not_evaluated: 0 });
  const pages = await entry(db, "pages", "domain");
  assertEquals(pages?.hasData, false);
  assertEquals(pages?.evaluatedAt, null);
});

Deno.test("summary: critical counts agree with the inbox while nothing is acknowledged (FR-010)", async () => {
  const db = createTestDb();
  await run(db, "exposure", "hostname", hour(24 * 99), [
    host("a.example.com", "critical"),
    host("b.example.com", "critical"),
    host("c.example.com", "warning"),
  ]);
  // b escalates back and forth: still one open alert, one entity.
  await run(db, "exposure", "hostname", hour(24 * 99 + 1), [
    host("a.example.com", "critical"),
    host("b.example.com", "warning"),
    host("c.example.com", "warning"),
  ]);
  await run(db, "exposure", "hostname", hour(24 * 99 + 2), [
    host("a.example.com", "critical"),
    host("b.example.com", "critical"),
    host("c.example.com", "warning"),
  ]);
  const counts = (await entry(db, "exposure", "hostname"))!.counts;
  const { alerts } = await queryUnifiedAlerts(db.asD1());
  const bySeverity = (s: string) => alerts.filter((a) => a.currentStatus === s).length;
  assertEquals([counts.critical, counts.warning], [bySeverity("critical"), bySeverity("warning")]);
  assertEquals([counts.critical, counts.warning], [2, 1]);
});

Deno.test("summary: a failed read reports all 17 sources unavailable, never confirmed clean", async () => {
  const db = createTestDb();
  db.failOn = /FROM entity_state/;
  const { modules, unavailableSources } = await computePostureSummary(db.asD1(), NOW);
  assertEquals(modules.length, 17);
  assertEquals(modules.every((m) => !m.hasData), true);
  assertEquals(unavailableSources.length, 17);
});

Deno.test("summary: accountScope counts zones and Workers of the latest run", async () => {
  const db = createTestDb();
  assertEquals((await computePostureSummary(db.asD1(), NOW)).accountScope, {
    zoneCount: 0,
    workerCount: 0,
  });
  await run(db, "dns", "record", hour(24 * 99), [
    {
      zone_name: "a.com",
      record_name: "www.a.com",
      record_type: "A",
      content: "1",
      status: "safe",
    },
    {
      zone_name: "b.com",
      record_name: "www.b.com",
      record_type: "A",
      content: "1",
      status: "safe",
    },
  ]);
  await run(db, "exposure", "hostname", hour(24 * 99), [
    { hostname: "a.example.com", worker_name: "w1", status: "safe" },
    { hostname: "b.example.com", worker_name: "w1", status: "safe" },
    { hostname: "c.example.com", worker_name: "w2", status: "safe" },
  ]);
  assertEquals((await computePostureSummary(db.asD1(), NOW)).accountScope, {
    zoneCount: 2,
    workerCount: 2,
  });
});
