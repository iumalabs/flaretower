// specs/029-findings-state-model US4, research.md §5 — history stays bounded. After the digest, the
// scheduled handler marks entities gone that no successful run has seen for 90 days, then removes
// history older than 90 days in small batches. Alerts, entity_state, users and audit_log are kept.
import { AUDIT_SOURCES, sourceId } from "../modules/audit/sources.ts";
import { RETAINED_DAYS } from "./reads.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows per DELETE; D1 has no DELETE … LIMIT, so each one goes through a rowid subquery. */
export const PRUNE_BATCH = 500;
/** Rows per scheduled run, so pruning never crowds out the audits sharing the database. */
export const PRUNE_BUDGET = 20_000;
/** Stop starting new batches after this long, whatever the budget left. */
const PRUNE_TIME_MS = 10_000;

const horizon = (now: Date) => new Date(now.getTime() - RETAINED_DAYS * DAY_MS).toISOString();

// Every history table and the time column its age is read from (each has an index on it).
export const HISTORY_TABLES: [table: string, column: string][] = [
  ...AUDIT_SOURCES.map((s) => [s.findingsTable, "evaluated_at"] as [string, string]),
  ["status_changes", "changed_at"],
  ["audit_runs", "evaluated_at"],
  ["zt_evaluation_runs", "evaluated_at"],
];

export interface PruneResult {
  deleted: number;
  /** True when rows older than the horizon may remain (budget or time ran out). */
  more: boolean;
}

export async function pruneHistory(
  db: D1Database,
  now: Date,
  clock: () => number = Date.now,
): Promise<PruneResult> {
  const cutoff = horizon(now);
  const started = clock();
  let deleted = 0;
  for (const [table, column] of HISTORY_TABLES) {
    while (true) {
      if (deleted >= PRUNE_BUDGET || clock() - started > PRUNE_TIME_MS) {
        return { deleted, more: true };
      }
      const limit = Math.min(PRUNE_BATCH, PRUNE_BUDGET - deleted);
      const result = await db.prepare(
        `DELETE FROM ${table} WHERE rowid IN (
           SELECT rowid FROM ${table} WHERE ${column} < ? ORDER BY ${column} LIMIT ?)`,
      ).bind(cutoff, limit).run();
      const changes = result.meta.changes ?? 0;
      deleted += changes;
      if (changes < limit) break;
    }
  }
  return { deleted, more: false };
}

// data-model.md: an entity absent from every successful run of its module for 90 days is gone. Its
// known state is kept with gone_at, the change is logged (to_status 'gone'), and an open alert whose
// alert key has no entity left is closed as 'entity_gone'. Only modules with a non-failed run in the
// last 90 days are considered, so an outage that fails every run never makes entities disappear.
// A gone entity that shows up again is a known entity again (recordRun clears gone_at).
export async function markGone(
  db: D1Database,
  now: Date,
): Promise<{ gone: number; closed: number }> {
  const cutoff = horizon(now);
  const at = now.toISOString();
  let gone = 0;
  let closed = 0;
  for (const source of AUDIT_SOURCES) {
    const src = sourceId(source);
    const absent = `source = ? AND gone_at IS NULL AND last_seen_at < ?
      AND EXISTS (SELECT 1 FROM audit_runs
                  WHERE module = ? AND outcome <> 'failed' AND evaluated_at >= ?)`;
    // The alert key as entity_state stores it: JSON of the key columns (keys.ts), so the
    // (source, alert_key) index serves the lookup.
    const keyOpen = `e.alert_key = json_array(${
      source.alertKeyColumns.map((c) => `a.${c}`).join(", ")
    })`;
    const [, marked, closing] = await db.batch([
      db.prepare(
        `INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
         SELECT lower(hex(randomblob(16))), source, entity_key, last_status, 'gone', ?, 'retention'
         FROM entity_state WHERE ${absent}`,
      ).bind(at, src, cutoff, source.module, cutoff),
      db.prepare(`UPDATE entity_state SET gone_at = ? WHERE ${absent}`)
        .bind(at, src, cutoff, source.module, cutoff),
      db.prepare(
        `UPDATE ${source.alertsTable} AS a SET resolved_at = ?, closed_reason = 'entity_gone'
         WHERE a.acknowledged_at IS NULL AND a.resolved_at IS NULL
           AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = ? AND ${keyOpen})
           AND NOT EXISTS (
             SELECT 1 FROM entity_state e
             WHERE e.source = ? AND e.gone_at IS NULL AND ${keyOpen})`,
      ).bind(at, src, src),
    ]);
    gone += marked.meta.changes ?? 0;
    closed += closing.meta.changes ?? 0;
  }
  return { gone, closed };
}
