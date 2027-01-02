// specs/029-findings-state-model research.md §2–§3, data-model.md "State transitions" — the pure
// rules for one source in one run: how the known state of each entity changes, which status changes
// are logged, and which alert operations follow. No I/O here (record-run.ts reads and writes).
import type { AuditSource } from "../modules/audit/sources.ts";
import {
  alertKey,
  entityKey,
  identityJson,
  isListingFailureRow,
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
  listingFailed: boolean;
  entityCount: number;
  notEvaluatedCount: number;
  states: EntityState[];
  changes: StatusChange[];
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

// The status of an alert key before this run: the worst known status of its entities that the
// latest run listing the key saw (all share that run's last_seen_at). Entities absent since then —
// e.g. a DNS record whose content changed — no longer count.
function statusBefore(known: readonly EntityState[]): KnownStatus | null {
  const live = known.filter((e) => e.gone_at === null);
  if (live.length === 0) return null;
  const latest = live.reduce((m, e) => (e.last_seen_at > m ? e.last_seen_at : m), "");
  return worst(live.filter((e) => e.last_seen_at === latest).map((e) => e.last_status));
}

function alertColumns(source: AuditSource, row: Row): Row {
  const cols: Row = {};
  for (const c of source.alertColumns) cols[c] = row[c] ?? null;
  return cols;
}

export function computeTransitions(
  source: AuditSource,
  known: readonly EntityState[],
  rows: readonly Row[],
  run: RunInfo,
): SourceTransition {
  const real = rows.filter((r) => !isPlaceholderRow(source, r));
  const listingFailed = rows.length > 0 && real.length === 0 &&
    rows.some((r) => isListingFailureRow(source, r));
  const empty: SourceTransition = {
    listingFailed,
    entityCount: 0,
    notEvaluatedCount: 0,
    states: [],
    changes: [],
    alertOps: [],
  };
  if (listingFailed) return empty;

  const knownByEntity = new Map(known.map((e) => [e.entity_key, e]));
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
  const present = new Map<string, { state: EntityState; row: Row }[]>();
  let notEvaluatedCount = 0;

  for (const [key, row] of byEntity) {
    const status = row.status as FindingStatus;
    if (status === "not_evaluated") notEvaluatedCount++;
    const prev = knownByEntity.get(key);
    // Out-of-order completion: an older run never overwrites a newer known state.
    if (prev && run.evaluatedAt < prev.last_seen_at) continue;

    const base = {
      entity_key: key,
      alert_key: alertKey(source, row),
      identity_json: identityJson(source, row),
      last_seen_at: run.evaluatedAt,
      gone_at: null,
      last_run_id: run.runId,
    };
    let state: EntityState;
    if (status === "not_evaluated") {
      const lastStatus = prev?.last_status ?? null;
      state = {
        ...base,
        last_status: lastStatus,
        last_evaluated_at: prev?.last_evaluated_at ?? null,
        stale_since: lastStatus === null ? null : (prev?.stale_since ?? run.evaluatedAt),
      };
    } else {
      state = {
        ...base,
        last_status: status,
        last_evaluated_at: run.evaluatedAt,
        stale_since: null,
      };
      const from = prev?.last_status ?? null;
      if (from !== status) changes.push({ entity_key: key, from_status: from, to_status: status });
    }
    states.push(state);
    const list = present.get(state.alert_key) ?? [];
    list.push({ state, row });
    present.set(state.alert_key, list);
  }

  const alertOps: AlertOp[] = [];
  for (const [key, entities] of present) {
    const after = worst(entities.map((e) => e.state.last_status));
    if (after === null) continue; // nothing known yet: a data gap opens and resolves nothing
    const before = statusBefore(knownByAlertKey.get(key) ?? []);
    const worstEntity = entities.find((e) => e.state.last_status === after)!;
    const columns = alertColumns(source, worstEntity.row);
    if (isProblem(after)) {
      if (!isProblem(before)) {
        alertOps.push({
          kind: "open",
          alertKey: key,
          columns,
          previousStatus: before,
          status: after,
        });
      } else if (after !== before) {
        alertOps.push({ kind: "update_severity", alertKey: key, columns, status: after });
      }
    } else if (isProblem(before)) {
      alertOps.push({ kind: "resolve", alertKey: key, columns });
    }
  }

  return {
    listingFailed: false,
    entityCount: byEntity.size,
    notEvaluatedCount,
    states,
    changes,
    alertOps,
  };
}
