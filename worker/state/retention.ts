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

// Findings are the evidence migrations 0019 and 0020 derive known state and status changes from, and
// 0020 rebuilds status_changes (dropping 'gone' rows): neither job runs before both are applied. The
// query throws on an older schema, and scheduled() reports it.
async function requireStateSchema(db: D1Database): Promise<void> {
  await db.prepare(`SELECT first_seen_at FROM entity_state LIMIT 0`).all();
}

const horizon = (now: Date) => new Date(now.getTime() - RETAINED_DAYS * DAY_MS).toISOString();

// Every history table and the time column its age is read from (each has an index on it).
// audit_runs is indexed on (module, evaluated_at), so it is pruned one module at a time.
const MODULES = [...new Set(AUDIT_SOURCES.map((s) => s.module))];
export const HISTORY_TABLES: { table: string; column: string; module?: string }[] = [
  ...AUDIT_SOURCES.map((s) => ({ table: s.findingsTable, column: "evaluated_at" })),
  { table: "status_changes", column: "changed_at" },
  ...MODULES.map((module) => ({ table: "audit_runs", column: "evaluated_at", module })),
  { table: "zt_evaluation_runs", column: "evaluated_at" },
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
  await requireStateSchema(db);
  const cutoff = horizon(now);
  const started = clock();
  let deleted = 0;
  for (const { table, column, module } of HISTORY_TABLES) {
    const byModule = module ? "module = ? AND " : "";
    const params = module ? [module] : [];
    while (true) {
      if (deleted >= PRUNE_BUDGET || clock() - started > PRUNE_TIME_MS) {
        return { deleted, more: true };
      }
      const limit = Math.min(PRUNE_BATCH, PRUNE_BUDGET - deleted);
      const result = await db.prepare(
        `DELETE FROM ${table} WHERE rowid IN (
           SELECT rowid FROM ${table} WHERE ${byModule}${column} < ? ORDER BY ${column} LIMIT ?)`,
      ).bind(...params, cutoff, limit).run();
      const changes = result.meta.changes ?? 0;
      deleted += changes;
      if (changes < limit) break;
    }
  }
  return { deleted, more: false };
}

// data-model.md: an entity absent from every successful listing of its source for 90 days is gone.
// Its known state is kept with gone_at, the change is logged (to_status 'gone'), and an open alert
// whose alert key has no entity left is closed as 'entity_gone'.
//
// The evidence is a complete listing of the source after the entity was last seen: a non-failed run
// of the module in the last 90 days in which no row of that source is not_evaluated. That excludes
// failure markers (keys.ts, such as DNS "(zone)" for a zone whose records could not be listed) and
// real entities whose check failed, which can hide a sibling (exposure omits a Worker's preview
// hostname when its subdomain lookup fails). An empty listing counts, so a source whose last entity
// was deleted still marks it. Coarse, but a data gap never closes an alert (FR-008). A gone entity
// that shows up again is a new entity: a new episode, a new first sighting (record-run.ts,
// transitions.ts).
//
// Not scheduled yet: inventories read only the first page of each Cloudflare listing (issue #593),
// and a truncated listing looks complete.
//
// Each source's writes claim the module's state version first, like recordRun(), so an overlapping
// run that read the state before them retries instead of committing over them.
export async function markGone(
  db: D1Database,
  now: Date,
): Promise<{ gone: number; closed: number }> {
  await requireStateSchema(db);
  const cutoff = horizon(now);
  const at = now.toISOString();
  const inFlight = new Date(now.getTime() - DAY_MS).toISOString();
  let gone = 0;
  let closed = 0;
  for (const source of AUDIT_SOURCES) {
    const src = sourceId(source);
    // A run that saw the entity may not have committed yet: its findings are written before
    // recordRun(). Any finding of the entity in the last day keeps it (evaluated_at index).
    const keyOf = `json_array(${source.findingIdentityColumns.map((c) => `f.${c}`).join(", ")})`;
    // The EXISTS is uncorrelated with the entity rows, so evaluated once per statement.
    const absent = `source = ? AND gone_at IS NULL AND last_seen_at < ?
      AND NOT EXISTS (
        SELECT 1 FROM ${source.findingsTable} f
        WHERE f.evaluated_at >= ? AND ${keyOf} = entity_state.entity_key)
      AND EXISTS (
        SELECT 1 FROM audit_runs r
        WHERE r.module = ? AND r.outcome <> 'failed' AND r.evaluated_at >= ?
          AND NOT EXISTS (
            SELECT 1 FROM ${source.findingsTable} f
            WHERE f.run_id = r.run_id AND f.status = 'not_evaluated'))`;
    // The alert key as entity_state stores it: JSON of the key columns (keys.ts), so the
    // (source, alert_key) index serves the lookup.
    const keyOpen = `e.alert_key = json_array(${
      source.alertKeyColumns.map((c) => `a.${c}`).join(", ")
    })`;
    const [, , marked, closing] = await db.batch([
      db.prepare(
        `UPDATE state_versions SET version = version + 1, writer = 'retention' WHERE module = ?`,
      ).bind(source.module),
      db.prepare(
        `INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
         SELECT lower(hex(randomblob(16))), source, entity_key, last_status, 'gone', ?, 'retention'
         FROM entity_state WHERE ${absent}`,
      ).bind(at, src, cutoff, inFlight, source.module, cutoff),
      db.prepare(`UPDATE entity_state SET gone_at = ? WHERE ${absent}`)
        .bind(at, src, cutoff, inFlight, source.module, cutoff),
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
