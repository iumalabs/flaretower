import { assertEquals, assertRejects } from "@std/assert";
import { createTestDb, migrationFiles } from "./helpers/sqlite-d1.ts";

Deno.test("sqlite-d1: every migration applies to an empty database", () => {
  const db = createTestDb();
  const tables = db.rows<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%_alerts'`,
  );
  assertEquals(tables.length, 17);
  assertEquals(migrationFiles()[0], "0001_baseline.sql");
});

Deno.test("sqlite-d1: batch rolls back every statement when one fails", async () => {
  const db = createTestDb();
  const d1 = db.asD1();
  await assertRejects(() =>
    d1.batch([
      d1.prepare(
        `INSERT INTO exposure_alerts (id, hostname, new_status, run_id, detected_at)
         VALUES ('a1', 'x.example.com', 'warning', 'r1', '2027-01-01T00:00:00Z')`,
      ),
      d1.prepare(`INSERT INTO no_such_table VALUES (1)`),
    ])
  );
  assertEquals(db.rows(`SELECT id FROM exposure_alerts`).length, 0);
});

Deno.test("sqlite-d1: first, all and run behave like D1", async () => {
  const d1 = createTestDb().asD1();
  await d1.prepare(
    `INSERT INTO exposure_alerts (id, hostname, new_status, run_id, detected_at)
     VALUES (?, ?, 'warning', 'r1', '2027-01-01T00:00:00Z')`,
  ).bind("a1", "x.example.com").run();
  assertEquals(await d1.prepare(`SELECT id FROM exposure_alerts WHERE id = 'zz'`).first(), null);
  assertEquals(
    await d1.prepare(`SELECT hostname FROM exposure_alerts`).first("hostname"),
    "x.example.com",
  );
  const { results } = await d1.prepare(`SELECT id FROM exposure_alerts`).all<{ id: string }>();
  assertEquals(results, [{ id: "a1" }]);
});

// research.md §1: the migration backfill builds entity keys with SQL's json_array() and the runtime
// with JSON.stringify(); both must produce the same text or state rows would not match.
Deno.test("sqlite-d1: json_array() in SQL equals JSON.stringify() for identity values", () => {
  const db = createTestDb();
  const values = ["example.com", 'say "hi"', "ünïcode ✓", "back\\slash", "tab\there"];
  const [row] = db.rows<{ k: string }>(`SELECT json_array(?, ?, ?, ?, ?) AS k`, ...values);
  assertEquals(row.k, JSON.stringify(values));
});
