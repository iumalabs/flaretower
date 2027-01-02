// specs/029-findings-state-model SC-003, for every audit source: a run whose listing fails (each
// module then writes "(unavailable)" in the entity's key columns, see the modules' inventory.ts),
// followed by a successful run with unchanged statuses, opens no alert and resolves none.
import { assertEquals } from "@std/assert";
import { AUDIT_SOURCES } from "../../worker/modules/audit/sources.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings, openAlerts, type SeedRow } from "./helpers/seed-findings.ts";

for (const source of AUDIT_SOURCES) {
  Deno.test(`${source.module}/${source.kind}: a failed run between two warnings opens nothing`, async () => {
    const db = createTestDb();
    const entity: SeedRow = { status: "warning" };
    const marker: SeedRow = { status: "not_evaluated" };
    for (const c of new Set([...source.findingIdentityColumns, ...source.alertColumns])) {
      entity[c] = `${c}-1`;
      marker[c] = source.alertKeyColumns.includes(c) ? "(unavailable)" : "";
    }
    const runs: [number, SeedRow][] = [[1, entity], [2, marker], [3, entity]];
    const outcomes: (string | null)[] = [];
    for (const [h, row] of runs) {
      const run = { runId: `r${h}`, evaluatedAt: hour(h) };
      insertFindings(db, source.module, source.kind, run, [row]);
      const result = await recordRun(db.asD1(), {
        module: source.module,
        trigger: "scheduled",
        ...run,
      });
      outcomes.push(result.outcome);
    }
    // In a module with several sources only this one failed here; the others listed nothing,
    // which a module with no entities of that kind legitimately does, so the run is partial.
    const single = AUDIT_SOURCES.filter((s) => s.module === source.module).length === 1;
    assertEquals(outcomes, ["complete", single ? "failed" : "partial", "complete"]);
    const open = openAlerts(db, source.alertsTable);
    assertEquals(open.length, 1);
    assertEquals(open[0].detected_at, hour(1));
    assertEquals(db.rows(`SELECT id FROM ${source.alertsTable}`).length, 1);
    const [state] = db.rows<{ last_status: string; last_seen_at: string }>(
      `SELECT last_status, last_seen_at FROM entity_state`,
    );
    assertEquals(state, { last_status: "warning", last_seen_at: hour(3) });
  });
}
