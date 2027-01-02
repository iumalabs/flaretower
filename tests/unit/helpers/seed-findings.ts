// Inserts finding rows for any audit source into a SqliteD1 database, filling the NOT NULL columns a
// test does not care about. Used by the state, migration and audit-read tests (specs/029).
import { findAuditSource } from "../../../worker/modules/audit/sources.ts";
import type { SqliteD1 } from "./sqlite-d1.ts";

type Value = string | number | null;

// Columns with a CHECK constraint need a value the constraint accepts.
const DEFAULTS: Record<string, Value> = {
  hostname_kind: "custom_domain",
  run_trigger: "scheduled",
  reason: "seeded",
  proxy_capable: 1,
};

export interface SeedRow {
  status: "safe" | "warning" | "critical" | "not_evaluated";
  [column: string]: Value;
}

export function insertFindings(
  db: SqliteD1,
  module: string,
  kind: string,
  run: { runId: string; evaluatedAt: string },
  rows: SeedRow[],
): void {
  const source = findAuditSource(module, kind);
  if (!source) throw new Error(`unknown source ${module}/${kind}`);
  const info = db.rows<{ name: string; type: string; notnull: number }>(
    `SELECT name, type, "notnull" FROM pragma_table_info(?)`,
    source.findingsTable,
  );
  for (const row of rows) {
    const values: Record<string, Value> = {
      id: crypto.randomUUID(),
      evaluated_at: run.evaluatedAt,
      run_id: run.runId,
    };
    for (const col of info) {
      if (col.name in values) continue;
      if (col.name in row) values[col.name] = row[col.name];
      else if (col.name in DEFAULTS) values[col.name] = DEFAULTS[col.name];
      else if (col.notnull) values[col.name] = col.type === "INTEGER" ? 0 : "";
    }
    const cols = Object.keys(values);
    db.sqlite.prepare(
      `INSERT INTO ${source.findingsTable} (${cols.join(", ")}) VALUES (${
        cols.map(() => "?").join(", ")
      })`,
    ).run(...cols.map((c) => values[c]));
  }
}

/** Open alerts of an alert table, oldest first. */
export function openAlerts(db: SqliteD1, table: string): Record<string, Value>[] {
  return db.rows(
    `SELECT * FROM ${table} WHERE acknowledged_at IS NULL AND resolved_at IS NULL
     ORDER BY detected_at, id`,
  );
}

/** ISO time `hours` hours after 2027-01-01T00:00:00.000Z. */
export function hour(hours: number): string {
  return new Date(Date.UTC(2027, 0, 1) + hours * 3_600_000).toISOString();
}
