// "What changed since a point in time" digest: each entity's known status now against its known
// status at a requested cutoff (specs/029-findings-state-model research.md §4).
import { changedSince } from "../../state/reads.ts";
import {
  AUDIT_SOURCES,
  type AuditSource,
  errorMessage,
  type UnavailableSource,
} from "./sources.ts";

export interface ChangeEntry {
  module: string;
  kind: string;
  entityLabel: string;
  previousStatus: string | null;
  currentStatus: string;
}

// Exported for reuse by trend.ts (specs/027-overview-dashboard-redesign,
// research.md §5) — same finding-row shape and entity-identity concept.
export interface FindingRow {
  status: string;
  [column: string]: unknown;
}

function entityLabel(identity: Record<string, unknown>, source: AuditSource): string {
  return source.alertLabelColumns.map((c) => String(identity[c])).join(" · ");
}

export interface ChangesResult {
  changes: ChangeEntry[];
  // Sources whose findings-table read rejected outright — kept separate
  // from `changes` so a genuine read failure never gets folded into
  // "nothing changed for this source" (FR-010).
  unavailableSources: UnavailableSource[];
}

// specs/029-findings-state-model research.md §4: one bounded read of the known state and the status
// changes after the cutoff for all seventeen sources (worker/state/reads.ts), instead of two
// full-history window queries per source. A read failure leaves every source unavailable — never
// "nothing changed" (FR-010).
export async function computeChanges(db: D1Database, since: string): Promise<ChangesResult> {
  try {
    const rows = await changedSince(db, since);
    return {
      changes: rows.map((r) => ({
        module: r.source.module,
        kind: r.source.kind,
        entityLabel: entityLabel(r.identity, r.source),
        previousStatus: r.previousStatus,
        currentStatus: r.currentStatus,
      })),
      unavailableSources: [],
    };
  } catch (err) {
    return {
      changes: [],
      unavailableSources: AUDIT_SOURCES.map((source) => ({
        module: source.module,
        kind: source.kind,
        error: `could not read status_changes: ${errorMessage(err)}`,
      })),
    };
  }
}
