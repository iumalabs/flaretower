// Migration 0020: entity_state.first_seen_at, backfilled from the earliest finding of each entity.
import { assertEquals } from "@std/assert";
import { applyMigration, createTestDb } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings } from "./helpers/seed-findings.ts";
import { recordRun } from "../../worker/state/record-run.ts";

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

Deno.test("0020: rows the 1.19.0 writer inserts without first_seen_at get their first sighting", () => {
  const db = createTestDb();
  db.sqlite.exec(
    `INSERT INTO entity_state (source, entity_key, alert_key, identity_json, last_status,
       last_evaluated_at, last_seen_at, last_run_id)
     VALUES ('exposure/hostname', '["a"]', '["a"]', '{"hostname":"a"}', 'safe', '${hour(3)}',
       '${hour(3)}', 'r3')`,
  );
  assertEquals(db.rows(`SELECT first_seen_at FROM entity_state`), [{ first_seen_at: hour(3) }]);
});

Deno.test("0020: status changes are rebuilt from the findings, late evaluations included", () => {
  const db = createTestDb({ until: "0019" });
  const now = Date.now();
  const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
  for (const [h, status] of [[5, "warning"], [4, "safe"], [3, "warning"]] as const) {
    insertFindings(db, "exposure", "hostname", { runId: `r${h}`, evaluatedAt: at(h) }, [
      { hostname: "app.example.com", status },
    ]);
  }
  applyMigration(db, "0019_findings_state_model.sql");
  // As the 1.19.0 writer leaves it when the safe run commits last: no change logged for it.
  db.sqlite.exec(`DELETE FROM status_changes WHERE changed_at > '${at(5)}'`);
  applyMigration(db, "0020_entity_first_seen.sql");
  assertEquals(
    db.rows(`SELECT from_status, to_status, changed_at FROM status_changes ORDER BY changed_at`),
    [
      { from_status: null, to_status: "warning", changed_at: at(5) },
      { from_status: "warning", to_status: "safe", changed_at: at(4) },
      { from_status: "safe", to_status: "warning", changed_at: at(3) },
    ],
  );
});

Deno.test("recordRun keeps working on schema 0019, before migration 0020", async () => {
  const db = createTestDb({ until: "0020" });
  const r = { runId: "r1", evaluatedAt: hour(1) };
  insertFindings(db, "exposure", "hostname", r, [{
    hostname: "app.example.com",
    status: "warning",
  }]);
  const result = await recordRun(db.asD1(), { module: "exposure", trigger: "scheduled", ...r });
  assertEquals([result.outcome, result.openedAlertCount], ["complete", 1]);
  applyMigration(db, "0020_entity_first_seen.sql");
  assertEquals(db.rows(`SELECT first_seen_at FROM entity_state`), [{ first_seen_at: hour(1) }]);
});

Deno.test("0020: the rebuild skips entities without state and keeps same-time runs apart", () => {
  const db = createTestDb({ until: "0019" });
  const now = Date.now();
  const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const seen = (runId: string, time: string, status: "safe" | "critical") =>
    insertFindings(db, "exposure", "hostname", { runId, evaluatedAt: time }, [
      { hostname: "app.example.com", status },
    ]);
  seen("a", at(5), "critical");
  seen("b", at(5), "safe"); // another run, same millisecond
  seen("c", at(4), "critical");
  applyMigration(db, "0019_findings_state_model.sql");
  // A finding whose state write failed: no entity_state row.
  insertFindings(db, "exposure", "hostname", { runId: "x", evaluatedAt: at(3) }, [
    { hostname: "orphan.example.com", status: "warning" },
  ]);
  applyMigration(db, "0020_entity_first_seen.sql");
  assertEquals(
    db.rows(
      `SELECT entity_key, from_status, to_status, run_id FROM status_changes ORDER BY changed_at, run_id`,
    ),
    [
      { entity_key: '["app.example.com"]', from_status: null, to_status: "critical", run_id: "a" },
      {
        entity_key: '["app.example.com"]',
        from_status: "critical",
        to_status: "safe",
        run_id: "b",
      },
      {
        entity_key: '["app.example.com"]',
        from_status: "safe",
        to_status: "critical",
        run_id: "c",
      },
    ],
  );
});
