// specs/029-findings-state-model research.md §4 — bounded reads for the "what changed" digest and the
// trend. They read the known state (entity_state, one row per entity) and the status changes after a
// cutoff (status_changes, indexed by changed_at), never a window over the findings history, so their
// cost follows the number of entities and changes, not the length of history (FR-011, SC-005).
import { AUDIT_SOURCES, type AuditSource, sourceId } from "../modules/audit/sources.ts";
import { entityKey } from "./keys.ts";

/** Status changes are kept for this long (research.md §5); a cutoff before it is clamped. */
export const RETAINED_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** FR-013: the cutoff actually used — `since`, or the start of retained history if older. */
export function effectiveSince(since: string, now: Date): string {
  const horizon = new Date(now.getTime() - RETAINED_DAYS * DAY_MS).toISOString();
  return new Date(since).toISOString() < horizon ? horizon : new Date(since).toISOString();
}

export type KnownStatus = "safe" | "warning" | "critical";

export interface EntityChange {
  source: AuditSource;
  identity: Record<string, unknown>;
  /**
   * The known status at the cutoff: not_evaluated when the entity was seen by then but not yet
   * evaluated successfully, null when it was first seen after the cutoff.
   */
  previousStatus: KnownStatus | "not_evaluated" | null;
  currentStatus: KnownStatus;
}

const SOURCE_BY_ID = new Map(AUDIT_SOURCES.map((s) => [sourceId(s), s]));

// The state at a cutoff is the from_status of each entity's earliest change after it; an entity
// without a change after the cutoff still has its current status, so it did not change. Entities
// never evaluated (last_status NULL) have no change to report: a move into not_evaluated is not a
// change (owner decision, plan.md). An entity whose first change after the cutoff is 'gone' existed
// at the cutoff, even when it came back later as a new entity (first_seen_at after the cutoff).
export async function changedSince(db: D1Database, since: string): Promise<EntityChange[]> {
  const { results } = await db.prepare(
    // MATERIALIZED: select the changes after the cutoff through the changed_at index first; left to
    // itself the planner walks the whole table in (source, entity_key) order for the window.
    `WITH recent AS MATERIALIZED (
       SELECT rowid AS seq, source, entity_key, from_status, to_status, changed_at
       FROM status_changes WHERE changed_at > ?
     ), first AS (
       SELECT source, entity_key, from_status, to_status,
         ROW_NUMBER() OVER (PARTITION BY source, entity_key ORDER BY changed_at, seq) AS rn
       FROM recent
     )
     SELECT f.source, e.identity_json, e.last_status,
       CASE WHEN f.from_status IS NULL AND (e.first_seen_at <= ? OR f.to_status = 'gone')
            THEN 'not_evaluated' ELSE f.from_status END AS from_status
     FROM first f
     JOIN entity_state e ON e.source = f.source AND e.entity_key = f.entity_key
     WHERE f.rn = 1 AND e.last_status IS NOT NULL AND f.from_status IS NOT e.last_status`,
  ).bind(since, since).all<
    {
      source: string;
      identity_json: string;
      from_status: KnownStatus | "not_evaluated" | null;
      last_status: KnownStatus;
    }
  >();
  const changes: EntityChange[] = [];
  for (const r of results) {
    const source = SOURCE_BY_ID.get(r.source);
    if (!source) continue;
    changes.push({
      source,
      identity: JSON.parse(r.identity_json),
      previousStatus: r.from_status,
      currentStatus: r.last_status,
    });
  }
  return changes;
}

export interface StatusAtEntity {
  source: string;
  entity_key: string;
  last_status: KnownStatus | null;
  first_seen_at: string | null;
}

export interface WindowChange {
  source: string;
  entity_key: string;
  from_status: KnownStatus | null;
  to_status: KnownStatus | "gone";
  changed_at: string;
}

/** The current known state of every entity that is not gone, and the changes after `since`. */
export async function stateAndChangesSince(
  db: D1Database,
  since: string,
): Promise<{ entities: StatusAtEntity[]; changes: WindowChange[] }> {
  const [entities, changes] = await db.batch([
    db.prepare(
      `SELECT source, entity_key, last_status, first_seen_at FROM entity_state
       WHERE gone_at IS NULL`,
    ),
    db.prepare(
      `SELECT source, entity_key, from_status, to_status, changed_at FROM status_changes
       WHERE changed_at > ? ORDER BY changed_at DESC, rowid DESC`,
    ).bind(since),
  ]);
  return {
    entities: entities.results as StatusAtEntity[],
    changes: changes.results as WindowChange[],
  };
}

// --- Module inventories (US2, contracts/api.md "Module inventory routes") -----------------------

export interface RunRef {
  run_id: string;
  evaluated_at: string;
}

export interface LastRun extends RunRef {
  outcome: "complete" | "partial" | "failed";
}

export interface InventoryRuns {
  /** The run whose findings the inventory shows: the latest one not recorded as failed. */
  data: RunRef | null;
  /** The module's latest recorded run, whatever its outcome; null before any was recorded. */
  last_run: LastRun | null;
}

// A failed run (only failure markers, FR-002) no longer replaces the inventory: the latest run of
// the table not recorded as failed is shown instead, which includes runs from before audit_runs
// existed. The walk down the evaluated_at index skips only failed runs' few marker rows.
export async function latestNonFailedRun(
  db: D1Database,
  module: string,
  table: string,
): Promise<InventoryRuns> {
  const [data, last] = await db.batch<RunRef | LastRun>([
    db.prepare(
      `SELECT run_id, evaluated_at FROM ${table}
       WHERE run_id NOT IN (SELECT run_id FROM audit_runs WHERE module = ? AND outcome = 'failed')
       ORDER BY evaluated_at DESC LIMIT 1`,
    ).bind(module),
    db.prepare(
      `SELECT run_id, evaluated_at, outcome FROM audit_runs
       WHERE module = ? ORDER BY evaluated_at DESC LIMIT 1`,
    ).bind(module),
  ]);
  return {
    data: (data.results[0] as RunRef | undefined) ?? null,
    last_run: (last.results[0] as LastRun | undefined) ?? null,
  };
}

export interface StaleEntity {
  last_status: KnownStatus;
  stale_since: string;
}

/** Entities of a source that have a known status but whose latest sighting was not evaluated. */
export async function readStaleEntities(
  db: D1Database,
  source: AuditSource,
): Promise<Map<string, StaleEntity>> {
  const { results } = await db.prepare(
    `SELECT entity_key, last_status, stale_since FROM entity_state
     WHERE source = ? AND gone_at IS NULL AND last_status IS NOT NULL AND stale_since IS NOT NULL`,
  ).bind(sourceId(source)).all<StaleEntity & { entity_key: string }>();
  return new Map(results.map((r) => [r.entity_key, r]));
}

// FR-009: a row not evaluated in the shown run, whose entity has a known status, shows that status
// and since when it is stale; its reason stays the failure reason. Never-evaluated rows keep
// not_evaluated and stale_since null.
export function staleOverlay<T extends Record<string, unknown> & { status: string }>(
  source: AuditSource,
  rows: T[],
  stale: Map<string, StaleEntity>,
): (T & { stale_since: string | null })[] {
  return rows.map((row) => {
    const known = row.status === "not_evaluated"
      ? stale.get(entityKey(source, row as Parameters<typeof entityKey>[1]))
      : undefined;
    return known
      ? { ...row, status: known.last_status, stale_since: known.stale_since }
      : { ...row, stale_since: null };
  });
}

/** Both reads an inventory route needs, for one source. */
export async function inventoryState(
  db: D1Database,
  source: AuditSource,
): Promise<InventoryRuns & { stale: Map<string, StaleEntity> }> {
  const [runs, stale] = await Promise.all([
    latestNonFailedRun(db, source.module, source.findingsTable),
    readStaleEntities(db, source),
  ]);
  return { ...runs, stale };
}
