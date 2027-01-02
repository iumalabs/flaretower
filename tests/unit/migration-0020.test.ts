// Migration 0020: entity_state.first_seen_at, backfilled from the earliest finding of each entity.
import { assertEquals } from "@std/assert";
import { applyMigration, createTestDb } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings } from "./helpers/seed-findings.ts";

Deno.test("0020: first_seen_at is each entity's earliest finding, placeholders aside", () => {
  const db = createTestDb({ until: "0019" });
  const seen = (h: number, rows: { hostname: string; status: "safe" | "not_evaluated" }[]) =>
    insertFindings(db, "exposure", "hostname", { runId: `r${h}`, evaluatedAt: hour(h) }, rows);
  seen(1, [{ hostname: "app.example.com", status: "not_evaluated" }]);
  seen(2, [{ hostname: "app.example.com", status: "safe" }, {
    hostname: "new.example.com",
    status: "safe",
  }]);
  applyMigration(db, "0019_findings_state_model.sql");
  applyMigration(db, "0020_entity_first_seen.sql");
  assertEquals(
    db.rows(`SELECT entity_key, first_seen_at FROM entity_state ORDER BY entity_key`),
    [
      { entity_key: '["app.example.com"]', first_seen_at: hour(1) },
      { entity_key: '["new.example.com"]', first_seen_at: hour(2) },
    ],
  );
});
