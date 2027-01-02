// specs/029-findings-state-model — the one writer of known state and alerts (constitution
// Principle III). Every module's evaluation calls recordRun() once, after it has written the run's
// findings, for both POST /evaluate and the scheduled handler. It reads the run's rows back by
// run_id (indexed, one row per entity), applies transitions.ts, and writes the run record, the
// known state, the status changes and the alert operations in one batch.
import { AUDIT_SOURCES, type AuditSource, sourceId } from "../modules/audit/sources.ts";
import { reportJobFailure } from "../monitoring.ts";
import type { Row } from "./keys.ts";
import {
  type AlertOp,
  computeTransitions,
  type EntityState,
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

function sourcesOf(module: string): AuditSource[] {
  const sources = AUDIT_SOURCES.filter((s) => s.module === module);
  if (sources.length === 0) throw new Error(`no audit sources for module ${module}`);
  return sources;
}

// research.md §3: failed = no source could list its entities; partial = some source failed or some
// entity could not be evaluated; complete otherwise. A module with no entities at all is complete.
export function runOutcome(transitions: readonly SourceTransition[]): RunOutcome {
  if (transitions.length > 0 && transitions.every((t) => t.listingFailed)) return "failed";
  if (transitions.some((t) => t.listingFailed || t.notEvaluatedCount > 0)) return "partial";
  return "complete";
}

async function readRun(
  db: D1DatabaseSession | D1Database,
  source: AuditSource,
  runId: string,
): Promise<{ rows: Row[]; known: EntityState[] }> {
  const columns = [...new Set([...source.findingIdentityColumns, ...source.alertColumns])];
  const [rows, known] = await Promise.all([
    db.prepare(
      `SELECT ${columns.join(", ")}, status FROM ${source.findingsTable} WHERE run_id = ?`,
    ).bind(runId).all<Row>(),
    db.prepare(
      `SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at, last_seen_at,
              stale_since, gone_at, last_run_id
       FROM entity_state WHERE source = ?`,
    ).bind(sourceId(source)).all<EntityState>(),
  ]);
  return { rows: rows.results, known: known.results };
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
         VALUES (?, ${cols.map(() => "?").join(", ")}, ?, ?, ?, ?, ?)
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
      );
    }
    case "update_severity":
      return db.prepare(
        `UPDATE ${t} SET current_status = ?, status_changed_at = ?
         WHERE ${keyWhere(source)} AND ${OPEN} AND current_status IS NOT ?`,
      ).bind(op.status, input.evaluatedAt, ...keyValues(source, op), op.status);
    case "resolve":
      return db.prepare(
        `UPDATE ${t} SET resolved_at = ?, closed_reason = 'resolved'
         WHERE ${keyWhere(source)} AND ${OPEN}`,
      ).bind(input.evaluatedAt, ...keyValues(source, op));
  }
}

function isMissingStateTable(err: unknown): boolean {
  return err instanceof Error && /no such table: entity_state/.test(err.message);
}

export async function recordRun(db: D1Database, input: RecordRunInput): Promise<RecordRunResult> {
  const sources = sourcesOf(input.module);
  // Read from the primary: a lagging replica could miss the findings this run just wrote or the
  // state another run just updated (issue #470).
  const reader = db.withSession("first-primary");
  let reads: { rows: Row[]; known: EntityState[] }[];
  try {
    reads = await Promise.all(sources.map((s) => readRun(reader, s, input.runId)));
  } catch (err) {
    // research.md §6: the code can be deployed minutes before migration 0019 is applied. Skip the
    // state and alert writes of this run and say so; the next run after the migration catches up.
    if (!isMissingStateTable(err)) throw err;
    reportJobFailure(`${input.module} state`, err);
    return { outcome: null, openedAlertCount: 0, resolvedAlertCount: 0 };
  }

  const run = { runId: input.runId, evaluatedAt: input.evaluatedAt };
  const transitions = sources.map((s, i) =>
    computeTransitions(s, reads[i].known, reads[i].rows, run)
  );
  const outcome = runOutcome(transitions);

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO audit_runs
         (run_id, module, run_trigger, evaluated_at, outcome, entity_count, not_evaluated_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_id) DO NOTHING`,
    ).bind(
      input.runId,
      input.module,
      input.trigger,
      input.evaluatedAt,
      outcome,
      transitions.reduce((n, t) => n + t.entityCount, 0),
      transitions.reduce((n, t) => n + t.notEvaluatedCount, 0),
    ),
  ];

  let openedAlertCount = 0;
  let resolvedAlertCount = 0;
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
                last_seen_at, stale_since, gone_at, last_run_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (source, entity_key) DO UPDATE SET
               alert_key = excluded.alert_key,
               identity_json = excluded.identity_json,
               last_status = excluded.last_status,
               last_evaluated_at = excluded.last_evaluated_at,
               last_seen_at = excluded.last_seen_at,
               stale_since = excluded.stale_since,
               gone_at = excluded.gone_at,
               last_run_id = excluded.last_run_id
             WHERE excluded.last_seen_at >= entity_state.last_seen_at`,
          ).bind(
            src,
            s.entity_key,
            s.alert_key,
            s.identity_json,
            s.last_status,
            s.last_evaluated_at,
            s.last_seen_at,
            s.stale_since,
            s.gone_at,
            s.last_run_id,
          ),
        );
      }
      for (const c of t.changes) {
        statements.push(
          db.prepare(
            `INSERT INTO status_changes
               (id, source, entity_key, from_status, to_status, changed_at, run_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            crypto.randomUUID(),
            src,
            c.entity_key,
            c.from_status,
            c.to_status,
            input.evaluatedAt,
            input.runId,
          ),
        );
      }
      for (const op of t.alertOps) {
        statements.push(alertStatement(db, source, op, input));
        if (op.kind === "open") openedAlertCount++;
        if (op.kind === "resolve") resolvedAlertCount++;
      }
    });
  }

  await db.batch(statements);
  return { outcome, openedAlertCount, resolvedAlertCount };
}
