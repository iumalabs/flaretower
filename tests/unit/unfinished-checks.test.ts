import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { AUDIT_SOURCES } from "../../worker/modules/audit/sources.ts";
import { findUnfinishedChecks } from "../../worker/modules/audit/unfinished.ts";

Deno.test("only the given run's unfinished checks are found, for every module (issue #551)", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../worker/db/migrations/", import.meta.url);
  const files = [...Deno.readDirSync(migrations)].map((entry) => entry.name).sort();
  for (const file of files) sqlite.exec(Deno.readTextFileSync(new URL(file, migrations)));
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: string[]) => () => ({ results: sqlite.prepare(sql).all(...args) }),
    }),
    batch: (statements: (() => unknown)[]) => Promise.resolve(statements.map((run) => run())),
  } as unknown as D1Database;

  const insert = (zone: string, status: string, run: string) =>
    sqlite.prepare(
      `INSERT INTO waf_findings (id, zone_id, zone_name, status, reason, evaluated_at, run_id, run_trigger)
       VALUES (?, ?, ?, ?, ?, '2026-12-20', ?, 'scheduled')`,
    ).run(crypto.randomUUID(), zone, zone, status, `${zone} refused`, run);
  insert("a", "not_evaluated", "now");
  insert("b", "not_evaluated", "now");
  insert("c", "safe", "now");
  insert("d", "not_evaluated", "before");

  assertEquals(await findUnfinishedChecks(db, "security", "now"), [
    { kind: "waf", count: 2, reason: "a refused" },
  ]);
  for (const module of new Set(AUDIT_SOURCES.map((source) => source.module))) {
    assertEquals(await findUnfinishedChecks(db, module, "other"), [], module);
  }
  sqlite.close();
});
