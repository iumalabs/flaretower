// specs/029-findings-state-model US3: the 14-day trend replays the window's status changes backwards
// from the known state (worker/modules/audit/trend.ts), on the real schema and SQL.
import { assertEquals } from "@std/assert";
import { computeTrend } from "../../worker/modules/audit/trend.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { insertFindings, type SeedRow } from "./helpers/seed-findings.ts";
import { legacyTrend } from "./helpers/legacy-audit-reads.ts";

const at = (day: number, h = 6) => new Date(Date.UTC(2027, 0, day, h)).toISOString();
const NOW = new Date(Date.UTC(2027, 0, 18, 0, 30)); // 3 days → boundaries Jan 16, 17, 18

async function run(db: SqliteD1, module: string, kind: string, time: string, rows: SeedRow[]) {
  const r = { runId: `${module}-${kind}-${time}`, evaluatedAt: time };
  insertFindings(db, module, kind, r, rows);
  await recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}
const ssl = (status: SeedRow["status"], zone = "example.com"): SeedRow => ({
  zone_id: `id-${zone}`,
  zone_name: zone,
  status,
});
const counts = (safe: number, warning: number, critical: number, not_evaluated = 0) => ({
  safe,
  warning,
  critical,
  not_evaluated,
});

Deno.test("trend: a change lands on the day boundary after it; one at midnight counts that day", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", at(10), [ssl("safe"), ssl("safe", "b.com")]);
  await run(db, "security", "ssl_tls", at(16, 12), [ssl("critical"), ssl("safe", "b.com")]);
  await run(db, "security", "ssl_tls", at(18, 0), [ssl("critical"), ssl("warning", "b.com")]);
  const { days, unavailableSources } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(unavailableSources, []);
  assertEquals(days.map((d) => [d.date, d.hasData, d.counts]), [
    ["2027-01-16", true, counts(2, 0, 0)],
    ["2027-01-17", true, counts(1, 0, 1)],
    ["2027-01-18", true, counts(0, 1, 1)],
  ]);
});

Deno.test("trend: days before any entity existed have no data", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", at(17), [ssl("warning")]);
  const { days } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(days.map((d) => d.hasData), [false, false, true]);
});

Deno.test("trend: a data gap keeps the known status; a never-evaluated entity is not_evaluated", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", at(10), [ssl("warning")]);
  await run(db, "security", "ssl_tls", at(17), [
    ssl("not_evaluated"),
    ssl("not_evaluated", "b.com"),
  ]);
  const { days } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(days[2].counts, counts(0, 1, 0, 1));
});

Deno.test("trend: equal to the pre-029 trend on 14 days of gap-free history", async () => {
  const db = createTestDb();
  let seed = 11;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = (): SeedRow["status"] =>
    (["safe", "warning", "critical"] as const)[Math.floor(rand() * 3)];
  for (let day = 1; day <= 18; day++) {
    for (const h of [0, 9, 18]) {
      await run(db, "security", "ssl_tls", at(day, h), [
        ssl(pick()),
        ...(day > 8 ? [ssl(pick(), "late.com")] : []),
      ]);
      await run(db, "exposure", "hostname", at(day, h), [
        { hostname: "app.example.com", status: rand() < 0.7 ? "safe" : "warning" },
      ]);
    }
  }
  const now = new Date(Date.UTC(2027, 0, 18, 20));
  const { days } = await computeTrend(db.asD1(), 14, now);
  assertEquals(days, await legacyTrend(db.asD1(), 14, now));
});

Deno.test("trend: a read failure makes every source unavailable", async () => {
  const db = createTestDb();
  db.failOn = /status_changes/;
  const { days, unavailableSources } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(unavailableSources.length, 17);
  assertEquals(days.every((d) => !d.hasData), true);
});

// --- Codex review of #590 ------------------------------------------------------------------------

Deno.test("trend: a never-evaluated entity seen today leaves the days before without data", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", at(17, 12), [ssl("not_evaluated")]);
  const { days } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(days.map((d) => [d.hasData, d.counts.not_evaluated]), [
    [false, 0],
    [false, 0],
    [true, 1],
  ]);
});

Deno.test("trend: an entity seen before its first successful evaluation is not_evaluated then", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", at(16, 12), [ssl("not_evaluated")]);
  await run(db, "security", "ssl_tls", at(17, 12), [ssl("warning")]);
  const { days } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(days.map((d) => d.counts), [counts(0, 0, 0), counts(0, 0, 0, 1), counts(0, 1, 0)]);
});

Deno.test("trend: a late evaluation across midnight is in the history", async () => {
  const db = createTestDb();
  const midnight = Date.UTC(2027, 0, 17);
  const t = (ms: number) => new Date(midnight + ms).toISOString();
  await run(db, "security", "ssl_tls", at(16, 6), [ssl("warning")]);
  await run(db, "security", "ssl_tls", t(1000), [ssl("warning")]); // commits first
  await run(db, "security", "ssl_tls", t(-1000), [ssl("safe")]); // older, commits later
  const { days } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(days, await legacyTrend(db.asD1(), 3, NOW));
  assertEquals(days[1].counts, counts(1, 0, 0));
});

Deno.test("trend: a late first sighting before midnight still counts on that midnight", async () => {
  const db = createTestDb();
  const midnight = Date.UTC(2027, 0, 17);
  const t = (ms: number) => new Date(midnight + ms).toISOString();
  await run(db, "security", "ssl_tls", t(1000), [ssl("safe")]); // commits first
  await run(db, "security", "ssl_tls", t(-1000), [ssl("not_evaluated")]); // older, commits later
  const { days } = await computeTrend(db.asD1(), 3, NOW);
  assertEquals(days.map((d) => [d.hasData, d.counts]), [
    [false, counts(0, 0, 0)],
    [true, counts(0, 0, 0, 1)],
    [true, counts(1, 0, 0)],
  ]);
});
