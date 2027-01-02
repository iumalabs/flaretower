// specs/029-findings-state-model — the one writer of known state and alerts (constitution
// Principle III). Every module's evaluation calls recordRun() once, after it has written the run's
// findings, for both POST /evaluate and the scheduled handler. It reads the run's rows back by
// run_id (indexed, one row per entity), applies transitions.ts, and writes the run record, the
// known state, the status changes and the alert operations in one batch.
//
// Overlapping runs of one module (a RE-SCAN during the hourly run) must not both apply transitions
// computed from the same old state. Each batch therefore first claims the module's row in
// state_versions (optimistic lock) and every other statement only takes effect if that claim
// succeeded; a run that lost the race reads the state again and recomputes.
import { AUDIT_SOURCES, type AuditSource, sourceId } from "../modules/audit/sources.ts";
import { reportJobFailure } from "../monitoring.ts";
import { alertKey, type Row } from "./keys.ts";
import {
  type AlertOp,
  computeTransitions,
  type EntityState,
  type KnownStatus,
  type SourceTransition,
} from "./transitions.ts";

export type RunOutcome = "complete" | "partial" | "failed";

export interface RecordRunInput {
  module: string;
  trigger: "interactive" | "scheduled";
  runId: string;
  evaluatedAt: string;
}

export interface RecordRunResult {
  /** null when the state tables are missing (code deployed before migration 0019). */
  outcome: RunOutcome | null;
  openedAlertCount: number;
  resolvedAlertCount: number;
}

const OPEN = "acknowledged_at IS NULL AND resolved_at IS NULL";
const MAX_ATTEMPTS = 5;
// Applied to every statement of a batch: true only when this run's claim in the same batch won.
const GUARD =
  "EXISTS (SELECT 1 FROM state_versions WHERE module = ? AND version = ? AND writer = ?)";

function sourcesOf(module: string): AuditSource[] {
  const sources = AUDIT_SOURCES.filter((s) => s.module === module);
  if (sources.length === 0) throw new Error(`no audit sources for module ${module}`);
  return sources;
}

// research.md §3: failed = no entity could be listed and at least one source's listing failed (a
// source with no rows next to failed ones — e.g. Pages domains when projects could not be listed —
// does not make it a success); partial = some listing failed or some entity could not be
// evaluated; complete otherwise. A module with no entities at all is complete.
export function runOutcome(transitions: readonly SourceTransition[]): RunOutcome {
  const anyFailed = transitions.some((t) => t.listingFailed);
  if (anyFailed && transitions.every((t) => t.entityCount === 0)) return "failed";
  if (anyFailed || transitions.some((t) => t.notEvaluatedCount > 0)) return "partial";
  return "complete";
}

async function readRun(
  db: D1DatabaseSession | D1Database,
  source: AuditSource,
  runId: string,
): Promise<{ rows: Row[]; known: EntityState[]; open: Map<string, KnownStatus> }> {
  const columns = [...new Set([...source.findingIdentityColumns, ...source.alertColumns])];
  const [rows, known, open] = await Promise.all([
    db.prepare(
      `SELECT ${columns.join(", ")}, status FROM ${source.findingsTable} WHERE run_id = ?`,
    ).bind(runId).all<Row>(),
    db.prepare(
      `SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
              previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id
       FROM entity_state WHERE source = ?`,
    ).bind(sourceId(source)).all<EntityState>(),
    // Open alerts only — a handful per source, bounded by the partial unique index.
    db.prepare(
      `SELECT ${source.alertKeyColumns.join(", ")}, current_status, new_status
       FROM ${source.alertsTable} WHERE ${OPEN}`,
    ).all<Row>(),
  ]);
  const openByKey = new Map<string, KnownStatus>();
  for (const a of open.results) {
    openByKey.set(alertKey(source, a), (a.current_status ?? a.new_status) as KnownStatus);
  }
  return { rows: rows.results, known: known.results, open: openByKey };
}

function keyWhere(source: AuditSource): string {
  return source.alertKeyColumns.map((c) => `${c} = ?`).join(" AND ");
}

function keyValues(source: AuditSource, op: AlertOp): (string | number | null)[] {
  return source.alertKeyColumns.map((c) => op.columns[c] ?? null);
}

function alertStatement(
  db: D1Database,
  source: AuditSource,
  op: AlertOp,
  input: RecordRunInput,
  guard: (string | number)[],
): D1PreparedStatement {
  const t = source.alertsTable;
  switch (op.kind) {
    case "open": {
      const cols = source.alertColumns;
      // The partial unique index makes a second open alert impossible; if another run opened one
      // meanwhile, this only brings its severity up to date (FR-005, overlapping runs).
      return db.prepare(
        `INSERT INTO ${t}
           (id, ${
          cols.join(", ")
        }, previous_status, new_status, current_status, run_id, detected_at)
         SELECT ?, ${cols.map(() => "?").join(", ")}, ?, ?, ?, ?, ? WHERE ${GUARD}
         ON CONFLICT (${source.alertKeyColumns.join(", ")}) WHERE ${OPEN}
         DO UPDATE SET
           status_changed_at = CASE WHEN current_status IS NOT excluded.current_status
                                    THEN excluded.detected_at ELSE status_changed_at END,
           current_status = excluded.current_status`,
      ).bind(
        crypto.randomUUID(),
        ...cols.map((c) => op.columns[c] ?? null),
        op.previousStatus,
        op.status,
        op.status,
        input.runId,
        input.evaluatedAt,
        ...guard,
      );
    }
    case "update_severity":
      return db.prepare(
        `UPDATE ${t} SET current_status = ?, status_changed_at = ?
         WHERE ${keyWhere(source)} AND ${OPEN} AND current_status IS NOT ? AND ${GUARD}`,
      ).bind(op.status, input.evaluatedAt, ...keyValues(source, op), op.status, ...guard);
    case "resolve":
      return db.prepare(
        `UPDATE ${t} SET resolved_at = ?, closed_reason = 'resolved'
         WHERE ${keyWhere(source)} AND ${OPEN} AND ${GUARD}`,
      ).bind(input.evaluatedAt, ...keyValues(source, op), ...guard);
  }
}

function isMissingStateTable(err: unknown): boolean {
  return err instanceof Error && /no such table: (entity_state|state_versions)/.test(err.message);
}

export async function recordRun(db: D1Database, input: RecordRunInput): Promise<RecordRunResult> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await attemptRecordRun(db, input);
    if (result !== "conflict") return result;
  }
  const err = new Error(
    `${input.module} run ${input.runId}: state changed during ${MAX_ATTEMPTS} attempts`,
  );
  reportJobFailure(`${input.module} state`, err);
  return { outcome: null, openedAlertCount: 0, resolvedAlertCount: 0 };
}

async function attemptRecordRun(
  db: D1Database,
  input: RecordRunInput,
): Promise<RecordRunResult | "conflict"> {
  const sources = sourcesOf(input.module);
  // Read from the primary: a lagging replica could miss the findings this run just wrote or the
  // state another run just updated (issue #470).
  const reader = db.withSession("first-primary");
  let version: number;
  let reads: Awaited<ReturnType<typeof readRun>>[];
  let hasFirstSeen: boolean;
  try {
    const row = await reader.prepare(`SELECT version FROM state_versions WHERE module = ?`)
      .bind(input.module).first<{ version: number }>();
    if (!row) throw new Error(`no such table: state_versions row for ${input.module}`);
    version = row.version;
    reads = await Promise.all(sources.map((s) => readRun(reader, s, input.runId)));
    hasFirstSeen = await hasFirstSeenColumn(reader);
  } catch (err) {
    // research.md §6: the code can be deployed minutes before migration 0019 is applied. Skip the
    // state and alert writes of this run and say so; the migration opens any alert this skipped.
    if (!isMissingStateTable(err)) throw err;
    reportJobFailure(`${input.module} state`, err);
    return { outcome: null, openedAlertCount: 0, resolvedAlertCount: 0 };
  }

  const run = { runId: input.runId, evaluatedAt: input.evaluatedAt };
  const transitions = sources.map((s, i) =>
    computeTransitions(s, reads[i].known, reads[i].rows, run, reads[i].open)
  );
  const outcome = runOutcome(transitions);
  const guard = [input.module, version + 1, input.runId];
  // Read after the version, so the guard covers it like the reads above.
  const baselines = outcome === "failed" ? [] : await Promise.all(
    sources.map((s, i) =>
      lateBaselines(
        reader,
        s,
        transitions[i].lateEvaluations.map((late) => late.entity_key),
        input.evaluatedAt,
        hasFirstSeen,
      )
    ),
  );

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE state_versions SET version = version + 1, writer = ? WHERE module = ? AND version = ?`,
    ).bind(input.runId, input.module, version),
    db.prepare(
      `INSERT INTO audit_runs
         (run_id, module, run_trigger, evaluated_at, outcome, entity_count, not_evaluated_count)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${GUARD}
       ON CONFLICT (run_id) DO NOTHING`,
    ).bind(
      input.runId,
      input.module,
      input.trigger,
      input.evaluatedAt,
      outcome,
      transitions.reduce((n, t) => n + t.entityCount, 0),
      transitions.reduce((n, t) => n + t.notEvaluatedCount, 0),
      ...guard,
    ),
  ];
  const resolveIndexes: number[] = [];
  const openedTables = new Set<string>();

  // A failed run changes no known state and no alert (FR-002, US2).
  if (outcome !== "failed") {
    sources.forEach((source, i) => {
      const src = sourceId(source);
      const t = transitions[i];
      for (const s of t.states) {
        statements.push(
          db.prepare(
            `INSERT INTO entity_state
               (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
                previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id
                ${hasFirstSeen ? ", first_seen_at" : ""})
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${hasFirstSeen ? ", ?" : ""} WHERE ${GUARD}
             ON CONFLICT (source, entity_key) DO UPDATE SET
               alert_key = excluded.alert_key,
               identity_json = excluded.identity_json,
               last_status = excluded.last_status,
               last_evaluated_at = excluded.last_evaluated_at,
               previous_evaluated_at = excluded.previous_evaluated_at,
               last_seen_at = excluded.last_seen_at,
               stale_since = excluded.stale_since,
               gone_at = excluded.gone_at,
               last_run_id = excluded.last_run_id
               ${hasFirstSeen ? FIRST_SEEN_UPDATE : ""}`,
          ).bind(
            src,
            s.entity_key,
            s.alert_key,
            s.identity_json,
            s.last_status,
            s.last_evaluated_at,
            s.previous_evaluated_at,
            s.last_seen_at,
            s.stale_since,
            s.gone_at,
            s.last_run_id,
            ...(hasFirstSeen ? [input.evaluatedAt] : []),
            ...guard,
          ),
        );
      }
      for (const c of t.changes) {
        statements.push(
          db.prepare(
            `INSERT INTO status_changes
               (id, source, entity_key, from_status, to_status, changed_at, run_id)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${GUARD}`,
          ).bind(
            crypto.randomUUID(),
            src,
            c.entity_key,
            c.from_status,
            c.to_status,
            input.evaluatedAt,
            input.runId,
            ...guard,
          ),
        );
      }
      for (const late of t.lateEvaluations) {
        const baseline = baselines[i].get(late.entity_key) ?? { status: null, episodeStart: "" };
        statements.push(...lateHistoryStatements(db, source, late, baseline, input, guard));
      }
      for (const op of t.alertOps) {
        if (op.kind === "resolve") resolveIndexes.push(statements.length);
        if (op.kind === "open") openedTables.add(source.alertsTable);
        statements.push(alertStatement(db, source, op, input, guard));
      }
    });
  }

  // Counted inside the same transaction from what was written: an open that met an alert another
  // run had just opened updates it instead, and a resolve of an acknowledged alert changes nothing.
  const countIndex = statements.length;
  const tables = [...openedTables];
  if (tables.length > 0) {
    statements.push(
      db.prepare(
        `SELECT ${
          tables.map((t) => `(SELECT COUNT(*) FROM ${t} WHERE run_id = ?)`).join(" + ")
        } AS n`,
      ).bind(...tables.map(() => input.runId)),
    );
  }

  const results = await db.batch(statements);
  if ((results[0].meta?.changes ?? 0) !== 1) return "conflict";
  const changes = (i: number) => results[i].meta?.changes ?? 0;
  return {
    outcome,
    openedAlertCount: tables.length > 0
      ? Number((results[countIndex].results[0] as { n: number }).n)
      : 0,
    resolvedAlertCount: resolveIndexes.reduce((n, i) => n + changes(i), 0),
  };
}

// A late evaluation (an overlapping run that committed behind a newer one) belongs before changes
// already logged. Its entity's changes from this run's time on are rebuilt from the findings, as
// migration 0019 derived them: one row per run (the worse status if listed twice), not_evaluated
// skipped, a change wherever the status differs from the evaluation before (runs with the same time
// in run_id order). Only this entity's
// history after its last evaluation before the late run is read.
// The earliest sighting, also when a late run saw the entity before the known one; a gone entity
// that shows up again is first seen again.
const FIRST_SEEN_UPDATE = `, first_seen_at = CASE
                 WHEN entity_state.gone_at IS NOT NULL OR entity_state.first_seen_at IS NULL
                   OR excluded.first_seen_at < entity_state.first_seen_at
                 THEN excluded.first_seen_at ELSE entity_state.first_seen_at END`;

// Migration 0020 adds entity_state.first_seen_at. Migrations run on the push to main and the Worker
// deploys with the release, but the writer stays compatible with schema 0019 in case the order ever
// differs; 0020's trigger then fills first_seen_at for rows inserted without it.
async function hasFirstSeenColumn(db: D1DatabaseSession | D1Database): Promise<boolean> {
  try {
    await db.prepare(`SELECT first_seen_at FROM entity_state LIMIT 0`).all();
    return true;
  } catch (err) {
    if (err instanceof Error && /no such column: first_seen_at/.test(err.message)) return false;
    throw err;
  }
}

export interface LateBaseline {
  /** The known status just before the late run, when no retained finding says it. */
  status: KnownStatus | null;
  /** The entity's latest 'gone' change before the late run: its episode starts after it. */
  episodeStart: string;
}

// For each late evaluation, in one request per source: the status the change log reached before the
// late run, else the status its first later change moved from, else (no change retained at all) the
// known status, which then held all along — for when the finding that set it is older than the
// retained history (retention.ts prunes findings after 90 days). null for an entity first seen
// after that time, or back after being gone; findings before a 'gone' change belong to an earlier
// episode and are left out of the replay.
async function lateBaselines(
  db: D1DatabaseSession,
  source: AuditSource,
  entityKeys: string[],
  at: string,
  hasFirstSeen: boolean,
): Promise<Map<string, LateBaseline>> {
  const byKey = new Map<string, LateBaseline>();
  if (entityKeys.length === 0) return byKey;
  const changes = `FROM status_changes WHERE source = ?1 AND entity_key = k.value`;
  const { results } = await db.prepare(
    `SELECT k.value AS entity_key,
       (SELECT to_status ${changes} AND changed_at < ?2
        ORDER BY changed_at DESC LIMIT 1) AS before_status,
       (SELECT COALESCE(from_status, '') ${changes} AND changed_at >= ?2
        ORDER BY changed_at LIMIT 1) AS after_from,
       (SELECT MAX(changed_at) ${changes} AND to_status = 'gone' AND changed_at < ?2) AS gone_at,
       e.last_status, ${hasFirstSeen ? "e.first_seen_at" : "NULL"} AS first_seen_at
     FROM json_each(?3) k
     LEFT JOIN entity_state e ON e.source = ?1 AND e.entity_key = k.value`,
  ).bind(sourceId(source), at, JSON.stringify(entityKeys)).all<{
    entity_key: string;
    before_status: KnownStatus | "gone" | null;
    after_from: KnownStatus | "" | null;
    gone_at: string | null;
    last_status: KnownStatus | null;
    first_seen_at: string | null;
  }>();
  for (const r of results) {
    let status: KnownStatus | null;
    if (r.before_status !== null) status = r.before_status === "gone" ? null : r.before_status;
    else if (r.after_from !== null) status = r.after_from === "" ? null : r.after_from;
    else status = r.first_seen_at !== null && r.first_seen_at < at ? r.last_status : null;
    byKey.set(r.entity_key, { status, episodeStart: r.gone_at ?? "" });
  }
  return byKey;
}

function lateHistoryStatements(
  db: D1Database,
  source: AuditSource,
  late: { entity_key: string; row: Row; until: string },
  baseline: LateBaseline,
  input: { evaluatedAt: string },
  guard: unknown[],
): D1PreparedStatement[] {
  const src = sourceId(source);
  const id = source.findingIdentityColumns;
  const idEq = id.map((c) => `${c} = ?`).join(" AND ");
  const idValues = id.map((c) => late.row[c] ?? null);
  const rank = `CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END`;
  // Only committed history: findings of a run whose recordRun() wrote its audit_runs row (this run's
  // row is written earlier in the same batch), or from before the first recorded run (history that
  // migrations 0019/0020 derived the changes from).
  const committed = `(run_id IN (SELECT run_id FROM audit_runs)
    OR evaluated_at < (SELECT MIN(evaluated_at) FROM audit_runs))`;
  return [
    db.prepare(
      `DELETE FROM status_changes
       WHERE source = ? AND entity_key = ? AND changed_at >= ? AND changed_at <= ? AND ${GUARD}`,
    ).bind(src, late.entity_key, input.evaluatedAt, late.until, ...guard),
    db.prepare(
      `WITH runs AS (
         SELECT evaluated_at, run_id,
           CASE MAX(${rank}) WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
         FROM ${source.findingsTable}
         WHERE ${idEq} AND status <> 'not_evaluated' AND evaluated_at <= ? AND ${committed}
           AND evaluated_at > ?
           AND evaluated_at >= COALESCE(
             (SELECT MAX(evaluated_at) FROM ${source.findingsTable}
              WHERE ${idEq} AND status <> 'not_evaluated' AND evaluated_at < ? AND ${committed}
                AND evaluated_at > ?), ?)
         GROUP BY evaluated_at, run_id
       ), c AS (
         SELECT evaluated_at, run_id, status,
           LAG(status, 1, ?) OVER (ORDER BY evaluated_at, run_id) AS prev
         FROM runs
       )
       INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
       SELECT lower(hex(randomblob(16))), ?, ?, c.prev, c.status, c.evaluated_at, c.run_id
       FROM c
       WHERE c.evaluated_at >= ? AND c.prev IS NOT c.status AND ${GUARD}`,
    ).bind(
      ...idValues,
      late.until,
      baseline.episodeStart,
      ...idValues,
      input.evaluatedAt,
      baseline.episodeStart,
      input.evaluatedAt,
      baseline.status,
      src,
      late.entity_key,
      input.evaluatedAt,
      ...guard,
    ),
  ];
}
