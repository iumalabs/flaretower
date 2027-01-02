// specs/029-findings-state-model SC-005: the digest and the trend never scan a findings table; they
// read entity_state (one row per entity) and status_changes through its changed_at index.
import { assert, assertEquals } from "@std/assert";
import { computeChanges } from "../../worker/modules/audit/changes.ts";
import { computeTrend } from "../../worker/modules/audit/trend.ts";
import { createTestDb } from "./helpers/sqlite-d1.ts";

Deno.test("digest and trend queries use no findings table and the changed_at index", async () => {
  const db = createTestDb();
  await computeChanges(db.asD1(), "2027-01-01T00:00:00Z");
  await computeTrend(db.asD1(), 14, new Date("2027-01-15T00:00:00Z"));
  const sqls = db.prepared.filter((s) => /status_changes|entity_state|_findings/.test(s));
  assert(sqls.length >= 3);
  for (const sql of sqls) {
    assert(!/_findings\b/.test(sql), `reads a findings table: ${sql.slice(0, 80)}`);
    const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
      ...Array((sql.match(/\?/g) ?? []).length).fill("2027-01-01T00:00:00Z"),
    )
      .map((r) => String((r as { detail: string }).detail));
    const statusChanges = plan.filter((d) => /\bstatus_changes\b/.test(d));
    for (const d of statusChanges) {
      assert(/USING (COVERING )?INDEX idx_status_changes_changed_at/.test(d), `${d}\n${sql}`);
    }
  }
  assertEquals(
    db.prepared.some((s) => /ROW_NUMBER\(\) OVER \(\s*PARTITION BY zone/.test(s)),
    false,
  );
});
