// specs/029-findings-state-model US3: the "what changed" digest reads the known state and the status
// changes after the cutoff (worker/state/reads.ts), on the real schema and SQL.
import { assertEquals } from "@std/assert";
import { computeChanges } from "../../worker/modules/audit/changes.ts";
import { effectiveSince } from "../../worker/state/reads.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings, type SeedRow } from "./helpers/seed-findings.ts";
import { legacyChanges } from "./helpers/legacy-audit-reads.ts";

async function run(db: SqliteD1, module: string, kind: string, h: number, rows: SeedRow[]) {
  const r = { runId: `${module}-${kind}-${h}`, evaluatedAt: hour(h) };
  insertFindings(db, module, kind, r, rows);
  await recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}
const ssl = (status: SeedRow["status"], zone = "example.com"): SeedRow => ({
  zone_id: `id-${zone}`,
  zone_name: zone,
  status,
});
const sorted = <T>(xs: T[]) =>
  [...xs].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

Deno.test("changes: an entity whose status changed since the cutoff", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 1, [ssl("safe"), ssl("safe", "other.com")]);
  await run(db, "security", "ssl_tls", 3, [ssl("critical"), ssl("safe", "other.com")]);
  const { changes, unavailableSources } = await computeChanges(db.asD1(), hour(2));
  assertEquals(unavailableSources, []);
  assertEquals(changes, [{
    module: "security",
    kind: "ssl_tls",
    entityLabel: "example.com",
    previousStatus: "safe",
    currentStatus: "critical",
  }]);
});

Deno.test("changes: a change undone before now is not a change; a new entity has no previous", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 1, [ssl("safe")]);
  await run(db, "security", "ssl_tls", 3, [ssl("critical"), ssl("warning", "new.com")]);
  await run(db, "security", "ssl_tls", 4, [ssl("safe"), ssl("warning", "new.com")]);
  const { changes } = await computeChanges(db.asD1(), hour(2));
  assertEquals(changes.map((c) => [c.entityLabel, c.previousStatus, c.currentStatus]), [
    ["new.com", null, "warning"],
  ]);
});

Deno.test("changes: a move into not_evaluated is not a change (owner decision)", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 1, [ssl("warning")]);
  await run(db, "security", "ssl_tls", 3, [ssl("not_evaluated"), ssl("not_evaluated", "new.com")]);
  const { changes } = await computeChanges(db.asD1(), hour(2));
  assertEquals(changes, []);
});

Deno.test("changes: equal to the pre-029 digest on gap-free history", async () => {
  const db = createTestDb();
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = (): SeedRow["status"] =>
    (["safe", "warning", "critical"] as const)[Math.floor(rand() * 3)];
  const zones = ["a.com", "b.com", "c.com", "d.com"];
  for (let h = 0; h < 48; h += 3) {
    const present = zones.slice(0, 2 + Math.floor(h / 16)); // entities appear over time
    await run(
      db,
      "security",
      "ssl_tls",
      h,
      present.map((z) => ssl(rand() < 0.3 ? pick() : "safe", z)),
    );
    await run(db, "exposure", "hostname", h, [
      { hostname: "app.example.com", status: rand() < 0.5 ? "warning" : "safe" },
      { hostname: "api.example.com", status: pick() },
    ]);
    await run(db, "dns", "record", h, [
      {
        zone_name: "example.com",
        record_name: "www",
        record_type: "A",
        content: "1.1.1.1",
        status: pick(),
      },
      {
        zone_name: "example.com",
        record_name: "www",
        record_type: "A",
        content: "2.2.2.2",
        status: "safe",
      },
    ]);
  }
  let compared = 0;
  for (const cutoff of [-1, 0, 1, 7, 20, 30, 44, 47]) {
    const { changes } = await computeChanges(db.asD1(), hour(cutoff));
    compared += changes.length;
    assertEquals(
      sorted(changes),
      sorted(await legacyChanges(db.asD1(), hour(cutoff))),
      `cutoff ${cutoff}`,
    );
  }
  assertEquals(compared > 10, true); // the history really has changes to compare
});

Deno.test("changes: a read failure makes every source unavailable, never 'nothing changed'", async () => {
  const db = createTestDb();
  db.failOn = /status_changes/;
  const { changes, unavailableSources } = await computeChanges(db.asD1(), hour(0));
  assertEquals(changes, []);
  assertEquals(unavailableSources.length, 17);
});

Deno.test("effectiveSince: a cutoff older than 90 days is clamped to the retained history", () => {
  const now = new Date("2027-04-01T00:00:00Z");
  assertEquals(effectiveSince("2027-03-31T00:00:00Z", now), "2027-03-31T00:00:00.000Z");
  assertEquals(effectiveSince("2026-01-01T00:00:00Z", now), "2027-01-01T00:00:00.000Z");
});

// Codex review of #590: an overlapping run that commits behind a newer one still has its place in
// the history the digest and the trend read.
Deno.test("changes: a late evaluation across the cutoff is in the history", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 0, [ssl("warning")]);
  await run(db, "security", "ssl_tls", 3, [ssl("warning")]); // commits first
  await run(db, "security", "ssl_tls", 1, [ssl("safe")]); // older, commits later
  const legacy = await legacyChanges(db.asD1(), hour(2));
  const { changes } = await computeChanges(db.asD1(), hour(2));
  assertEquals(changes, legacy);
  assertEquals(changes.map((c) => [c.previousStatus, c.currentStatus]), [["safe", "warning"]]);
  assertEquals(
    db.rows(`SELECT from_status, to_status, changed_at FROM status_changes ORDER BY changed_at`),
    [
      { from_status: null, to_status: "warning", changed_at: hour(0) },
      { from_status: "warning", to_status: "safe", changed_at: hour(1) },
      { from_status: "safe", to_status: "warning", changed_at: hour(3) },
    ],
  );
});

Deno.test("changes: a late evaluation leaves changes of runs still being recorded to them", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 0, [ssl("warning")]);
  await run(db, "security", "ssl_tls", 3, [ssl("warning")]);
  // Run 5's findings are written, its recordRun() not yet; run 1 commits late meanwhile.
  insertFindings(db, "security", "ssl_tls", { runId: "r5", evaluatedAt: hour(5) }, [
    ssl("critical"),
  ]);
  await run(db, "security", "ssl_tls", 1, [ssl("safe")]);
  await recordRun(db.asD1(), {
    module: "security",
    trigger: "scheduled",
    runId: "r5",
    evaluatedAt: hour(5),
  });
  assertEquals(
    db.rows(`SELECT to_status, changed_at FROM status_changes ORDER BY changed_at`).map((r) =>
      r.to_status
    ),
    ["warning", "safe", "warning", "critical"],
  );
});

Deno.test("changes: an entity seen before the cutoff but first evaluated after it is not new", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 1, [ssl("not_evaluated")]);
  await run(db, "security", "ssl_tls", 3, [ssl("warning"), ssl("warning", "new.com")]);
  const { changes } = await computeChanges(db.asD1(), hour(2));
  assertEquals(sorted(changes.map((c) => [c.entityLabel, c.previousStatus, c.currentStatus])), [
    ["example.com", "not_evaluated", "warning"],
    ["new.com", null, "warning"],
  ]);
  assertEquals(sorted(changes), sorted(await legacyChanges(db.asD1(), hour(2))));
});

Deno.test("changes: a late rebuild ignores findings of a run that never recorded its state", async () => {
  const db = createTestDb();
  await run(db, "security", "ssl_tls", 0, [ssl("safe")]);
  // Run 1 wrote findings, then its recordRun() failed.
  insertFindings(db, "security", "ssl_tls", { runId: "lost", evaluatedAt: hour(1) }, [
    ssl("critical"),
  ]);
  await run(db, "security", "ssl_tls", 3, [ssl("critical")]);
  await run(db, "security", "ssl_tls", 2, [ssl("safe")]); // late
  const { changes } = await computeChanges(db.asD1(), hour(0));
  assertEquals(changes.map((c) => [c.previousStatus, c.currentStatus]), [["safe", "critical"]]);
});
