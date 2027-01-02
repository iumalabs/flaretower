// specs/029-findings-state-model research.md §2–§3, data-model.md "State transitions" — the pure
// rules for one source in one run: how the known state of each entity changes, which status changes
// are logged, and which alert operations follow. No I/O here (record-run.ts reads and writes).
import type { AuditSource } from "../modules/audit/sources.ts";
import {
  alertKey,
  entityKey,
  identityJson,
  isFailureMarkerRow,
  isPlaceholderRow,
  type Row,
} from "./keys.ts";

export type KnownStatus = "safe" | "warning" | "critical";
export type FindingStatus = KnownStatus | "not_evaluated";

export interface EntityState {
  entity_key: string;
  alert_key: string;
  identity_json: string;
  last_status: KnownStatus | null;
  last_evaluated_at: string | null;
  /** The evaluation before last_evaluated_at (or a late one between them); see lateRecovery(). */
  previous_evaluated_at: string | null;
  last_seen_at: string;
  stale_since: string | null;
  gone_at: string | null;
  last_run_id: string;
}

export interface StatusChange {
  entity_key: string;
  from_status: KnownStatus | null;
  to_status: KnownStatus;
}

export type AlertOp =
  | {
    kind: "open";
    alertKey: string;
    columns: Row;
    previousStatus: KnownStatus | null;
    status: "warning" | "critical";
  }
  | { kind: "update_severity"; alertKey: string; columns: Row; status: "warning" | "critical" }
  | { kind: "resolve"; alertKey: string; columns: Row };

export interface SourceTransition {
  /** The source's whole listing failed: it wrote only failure markers. */
  listingFailed: boolean;
  entityCount: number;
  notEvaluatedCount: number;
  states: EntityState[];
  changes: StatusChange[];
  /**
   * Entities this run evaluated behind a newer evaluation: their status changes from this run's time
   * on are rebuilt from the findings (record-run.ts), so the history the digest and the trend read
   * has this evaluation in its place.
   */
  lateEvaluations: { entity_key: string; row: Row; until: string }[];
  alertOps: AlertOp[];
}

export interface RunInfo {
  runId: string;
  evaluatedAt: string;
}

const RANK: Record<KnownStatus, number> = { safe: 0, warning: 1, critical: 2 };

function isProblem(s: KnownStatus | null): s is "warning" | "critical" {
  return s === "warning" || s === "critical";
}

function worst(statuses: (KnownStatus | null)[]): KnownStatus | null {
  let result: KnownStatus | null = null;
  for (const s of statuses) {
    if (s && (result === null || RANK[s] > RANK[result])) result = s;
  }
  return result;
}

// The status of an alert key before this run: the worst known status of its entities evaluated by
// the latest run that evaluated any of them (they share that run's last_evaluated_at). Entities not
// evaluated since — e.g. a DNS record whose content changed, or one only seen in data gaps — no
// longer count, and a later run that evaluated nothing does not erase the key's last status.
function statusBefore(known: readonly EntityState[]): KnownStatus | null {
  const evaluated = known.filter((e) => e.gone_at === null && e.last_status !== null);
  if (evaluated.length === 0) return null;
  const at = (e: EntityState) => e.last_evaluated_at ?? "";
  const latest = evaluated.reduce((m, e) => (at(e) > m ? at(e) : m), "");
  return worst(evaluated.filter((e) => at(e) === latest).map((e) => e.last_status));
}

// The status of an alert key after this run, from what this run evaluated (FR-008): safe only when
// every entity of the key in this run was evaluated safe; a problem when any was evaluated as one
// (at the worst severity known for the key's present entities); otherwise unknown — a data gap,
// which neither opens nor resolves anything.
function statusAfter(
  present: readonly { status: FindingStatus; state: EntityState }[],
): KnownStatus | null {
  const evaluatedNow = present.filter((e) => e.status !== "not_evaluated");
  if (evaluatedNow.length === 0) return null;
  if (evaluatedNow.length === present.length && evaluatedNow.every((e) => e.status === "safe")) {
    return "safe";
  }
  if (!evaluatedNow.some((e) => isProblem(e.status as KnownStatus))) return null;
  return worst(present.map((e) => e.state.last_status).filter(isProblem));
}

function alertColumns(source: AuditSource, row: Row): Row {
  const cols: Row = {};
  for (const c of source.alertColumns) cols[c] = row[c] ?? null;
  return cols;
}

// A result that arrives behind a newer one changes only what it alone knows: an evaluation between
// the entity's last two evaluations becomes its previous one (see lateRecovery), and a data gap
// after the last evaluation but before the known first gap becomes the start of staleness.
function lateUpdate(
  prev: EntityState,
  status: FindingStatus,
  at: string,
): EntityState | null {
  if (status !== "not_evaluated") {
    if (prev.previous_evaluated_at !== null && prev.previous_evaluated_at >= at) return null;
    return { ...prev, previous_evaluated_at: at };
  }
  const afterEvaluation = prev.last_evaluated_at !== null && prev.last_evaluated_at < at;
  const beforeFirstGap = prev.stale_since === null || prev.stale_since > at;
  if (prev.last_status === null || !afterEvaluation || !beforeFirstGap) return null;
  return { ...prev, stale_since: at };
}

// FR-009 with overlapping runs: when a run found the key a problem again, it opened no alert if the
// key was a problem before (an acknowledged episode). If an older run that committed later found
// the key `safe` in between — after the evaluation the newer run compared with — that episode had
// ended, and the current problem needs an alert. Returns its severity, or null.
function lateRecovery(
  knownOfKey: EntityState[],
  lateEntities: { status: FindingStatus }[],
  at: string,
): "warning" | "critical" | null {
  if (!lateEntities.every((e) => e.status === "safe")) return null;
  const current = statusBefore(knownOfKey);
  if (!isProblem(current)) return null;
  const newest = knownOfKey.reduce(
    (m, e) => ((e.last_evaluated_at ?? "") > m ? e.last_evaluated_at ?? "" : m),
    "",
  );
  const compared = knownOfKey.filter((e) => e.last_evaluated_at === newest);
  const between = compared.every((e) =>
    e.previous_evaluated_at !== null && e.previous_evaluated_at < at
  );
  return between ? current : null;
}

/**
 * `openAlerts` maps the alert key of each open alert of the source to its current severity. Whether
 * an alert is open decides resolving and escalating; the key's status before the run decides only
 * whether a new one opens (so an acknowledged problem stays quiet until it was safe, FR-009).
 */
export function computeTransitions(
  source: AuditSource,
  known: readonly EntityState[],
  rows: readonly Row[],
  run: RunInfo,
  openAlerts: ReadonlyMap<string, KnownStatus> = new Map(),
): SourceTransition {
  const real = rows.filter((r) => !isPlaceholderRow(source, r));
  const failureMarkers = rows.filter((r) => isFailureMarkerRow(source, r)).length;
  const listingFailed = real.length === 0 && failureMarkers > 0;
  const empty: SourceTransition = {
    listingFailed,
    entityCount: 0,
    notEvaluatedCount: 0,
    states: [],
    changes: [],
    lateEvaluations: [],
    alertOps: [],
  };
  if (listingFailed) return empty;

  // A gone entity that shows up again is a new entity (retention.ts): its old state is not its
  // previous state, so a problem now opens a new alert.
  const knownByEntity = new Map(
    known.filter((e) => e.gone_at === null).map((e) => [e.entity_key, e]),
  );
  const knownByAlertKey = new Map<string, EntityState[]>();
  for (const e of known) {
    const list = knownByAlertKey.get(e.alert_key) ?? [];
    list.push(e);
    knownByAlertKey.set(e.alert_key, list);
  }

  // One row per entity; if a run ever lists an entity twice, the worse status wins.
  const byEntity = new Map<string, Row>();
  for (const row of real) {
    const key = entityKey(source, row);
    const seen = byEntity.get(key);
    const status = row.status as FindingStatus;
    if (
      !seen || (status !== "not_evaluated" &&
        (seen.status === "not_evaluated" ||
          RANK[status] > RANK[seen.status as KnownStatus]))
    ) {
      byEntity.set(key, row);
    }
  }

  const states: EntityState[] = [];
  const changes: StatusChange[] = [];
  const present = new Map<string, { status: FindingStatus; state: EntityState; row: Row }[]>();
  // A failure scoped to part of the listing (e.g. one DNS zone's records) leaves those entities
  // unevaluated too: it counts toward a partial run.
  let notEvaluatedCount = failureMarkers;

  // Alert keys this run evaluated only behind a newer evaluation (overlapping runs committed out
  // of order): they change no state, but a late `safe` can end an acknowledged episode.
  const late = new Map<string, { status: FindingStatus; row: Row }[]>();
  const lateEvaluations: { entity_key: string; row: Row; until: string }[] = [];

  for (const [key, row] of byEntity) {
    const status = row.status as FindingStatus;
    if (status === "not_evaluated") notEvaluatedCount++;
    const prev = knownByEntity.get(key);
    // Out-of-order completion (overlapping runs commit in either order): a result never replaces a
    // newer one of its kind. An evaluation is compared with the last evaluation, a gap with the last
    // sighting, so a newer data gap cannot hide an older but still most recent evaluation.
    const newerSighting = prev !== undefined && prev.last_seen_at > run.evaluatedAt;
    const newerEvaluation = prev?.last_evaluated_at != null &&
      prev.last_evaluated_at > run.evaluatedAt;
    if (status === "not_evaluated" ? newerSighting : newerEvaluation) {
      const alertKeyOfRow = alertKey(source, row);
      const list = late.get(alertKeyOfRow) ?? [];
      list.push({ status, row });
      late.set(alertKeyOfRow, list);
      // Written even when nothing else changes: the upsert keeps the earliest sighting.
      states.push(lateUpdate(prev!, status, run.evaluatedAt) ?? prev!);
      // Up to the newest evaluation already recorded: findings of runs still being recorded are
      // logged by their own recordRun().
      if (status !== "not_evaluated") {
        lateEvaluations.push({ entity_key: key, row, until: prev!.last_evaluated_at! });
      }
      continue;
    }

    const base = {
      entity_key: key,
      alert_key: alertKey(source, row),
      identity_json: newerSighting ? prev!.identity_json : identityJson(source, row),
      last_seen_at: newerSighting ? prev!.last_seen_at : run.evaluatedAt,
      gone_at: null,
      last_run_id: newerSighting ? prev!.last_run_id : run.runId,
    };
    let state: EntityState;
    if (status === "not_evaluated") {
      const lastStatus = prev?.last_status ?? null;
      state = {
        ...base,
        last_status: lastStatus,
        last_evaluated_at: prev?.last_evaluated_at ?? null,
        previous_evaluated_at: prev?.previous_evaluated_at ?? null,
        stale_since: lastStatus === null ? null : (prev?.stale_since ?? run.evaluatedAt),
      };
    } else {
      // A newer sighting was a data gap: the entity is stale since that gap (or the first gap of it
      // after this evaluation, if that one is known), not fresh.
      const staleSince = !newerSighting ? null : prev!.stale_since !== null &&
          prev!.stale_since > run.evaluatedAt
        ? prev!.stale_since
        : prev!.last_seen_at;
      state = {
        ...base,
        last_status: status,
        last_evaluated_at: run.evaluatedAt,
        previous_evaluated_at: prev?.last_evaluated_at ?? null,
        stale_since: staleSince,
      };
      const from = prev?.last_status ?? null;
      if (from !== status) changes.push({ entity_key: key, from_status: from, to_status: status });
    }
    states.push(state);
    const list = present.get(state.alert_key) ?? [];
    list.push({ status, state, row });
    present.set(state.alert_key, list);
  }

  const alertOps: AlertOp[] = [];
  for (const [key, entities] of present) {
    const knownOfKey = (knownByAlertKey.get(key) ?? []).filter((e) => e.gone_at === null);
    // Out-of-order completion at the alert key level: a DNS key's newest evaluation may be of
    // another record content than this run saw, so the entity-level guard above is not enough.
    if (knownOfKey.some((e) => (e.last_evaluated_at ?? "") > run.evaluatedAt)) {
      late.set(key, [...(late.get(key) ?? []), ...entities]);
      continue;
    }
    const after = statusAfter(entities);
    if (after === null) continue;
    const worstEntity = entities.find((e) => e.state.last_status === after) ?? entities[0];
    const columns = alertColumns(source, worstEntity.row);
    const openStatus = openAlerts.get(key);
    if (isProblem(after)) {
      if (openStatus !== undefined) {
        if (openStatus !== after) {
          alertOps.push({ kind: "update_severity", alertKey: key, columns, status: after });
        }
      } else {
        const before = statusBefore(knownOfKey);
        if (!isProblem(before)) {
          alertOps.push({
            kind: "open",
            alertKey: key,
            columns,
            previousStatus: before,
            status: after,
          });
        }
      }
    } else if (openStatus !== undefined) {
      alertOps.push({ kind: "resolve", alertKey: key, columns });
    }
  }

  for (const [key, entities] of late) {
    if (openAlerts.has(key)) continue;
    const knownOfKey = (knownByAlertKey.get(key) ?? []).filter((e) => e.gone_at === null);
    const current = lateRecovery(knownOfKey, entities, run.evaluatedAt);
    if (current === null) continue;
    alertOps.push({
      kind: "open",
      alertKey: key,
      columns: alertColumns(source, entities[0].row),
      previousStatus: "safe",
      status: current,
    });
  }

  return {
    listingFailed: false,
    entityCount: byEntity.size,
    notEvaluatedCount,
    states,
    changes,
    lateEvaluations,
    alertOps,
  };
}
