// Account-wide posture summary (data-model.md's PostureSummaryEntry): one entry per source.
// specs/029-findings-state-model (FR-010, T039): counted from the known state of each entity
// (entity_state), the same state the alerts follow, not from the latest run's findings — so a data
// gap or a failed run does not empty the counts, and an entity counts once. A stale entity counts as
// its known status; not_evaluated counts entities never evaluated successfully.
//
// Only entities seen in the last 90 days count. The "gone" rule (worker/state/retention.ts) that
// would mark deleted resources is off until every inventory reads all pages (issue #593); until
// then the window keeps resources deleted long ago out (owner decision, 2027-01-02).
import { RETAINED_DAYS } from "../../state/reads.ts";
import { AUDIT_SOURCES, errorMessage, sourceId, type UnavailableSource } from "./sources.ts";

export interface PostureCounts {
  safe: number;
  warning: number;
  critical: number;
  not_evaluated: number;
}

export interface PostureSummaryEntry {
  module: string;
  kind: string;
  hasData: boolean;
  counts: PostureCounts;
  // specs/027-overview-dashboard-redesign — null when hasData is false.
  // Used to derive the account-wide "last scan" time (research.md §1).
  evaluatedAt: string | null;
}

function zeroCounts(): PostureCounts {
  return { safe: 0, warning: 0, critical: 0, not_evaluated: 0 };
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function computeSourceEntries(db: D1Database, now: Date): Promise<PostureSummaryEntry[]> {
  const since = new Date(now.getTime() - RETAINED_DAYS * DAY_MS).toISOString();
  const [counts, seen, runs] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT source, COALESCE(last_status, 'not_evaluated') AS status, COUNT(*) AS n
       FROM entity_state WHERE gone_at IS NULL AND last_seen_at >= ?
       GROUP BY source, COALESCE(last_status, 'not_evaluated')`,
    ).bind(since),
    db.prepare(
      `SELECT source, MAX(last_seen_at) AS at FROM entity_state
       WHERE gone_at IS NULL AND last_seen_at >= ? GROUP BY source`,
    ).bind(since),
    // A module that ran and found nothing has data too: an empty, confirmed listing.
    db.prepare(
      `SELECT module, MAX(evaluated_at) AS at FROM audit_runs
       WHERE outcome <> 'failed' AND evaluated_at >= ? GROUP BY module`,
    ).bind(since),
  ]);
  const countsBySource = new Map<string, PostureCounts>();
  for (const r of counts.results as { source: string; status: string; n: number }[]) {
    const c = countsBySource.get(r.source) ?? zeroCounts();
    if (r.status in c) c[r.status as keyof PostureCounts] = r.n;
    countsBySource.set(r.source, c);
  }
  const seenBySource = new Map(
    (seen.results as { source: string; at: string }[]).map((r) => [r.source, r.at]),
  );
  const runByModule = new Map(
    (runs.results as { module: string; at: string }[]).map((r) => [r.module, r.at]),
  );
  return AUDIT_SOURCES.map((source) => {
    const id = sourceId(source);
    const times = [seenBySource.get(id), runByModule.get(source.module)]
      .filter((t): t is string => typeof t === "string").sort();
    const evaluatedAt = times.at(-1) ?? null;
    return {
      module: source.module,
      kind: source.kind,
      hasData: evaluatedAt !== null,
      counts: countsBySource.get(id) ?? zeroCounts(),
      evaluatedAt,
    };
  });
}

export interface PostureSummaryResult {
  // One entry per source, always — a per-source read failure still
  // reports hasData: false (a safe default, never fabricated "confirmed
  // clean" counts) rather than dropping that source from the response
  // entirely; `unavailableSources` below is what lets a caller tell that
  // apart from a source that's simply never been evaluated (FR-010).
  modules: PostureSummaryEntry[];
  unavailableSources: UnavailableSource[];
  // specs/027-overview-dashboard-redesign — the header's "N zones · N
  // workers" context, derived from already-persisted data (research.md §1).
  accountScope: { zoneCount: number; workerCount: number };
}

export async function computePostureSummary(
  db: D1Database,
  now: Date = new Date(),
): Promise<PostureSummaryResult> {
  let modules: PostureSummaryEntry[];
  const unavailableSources: UnavailableSource[] = [];
  try {
    modules = await computeSourceEntries(db, now);
  } catch (err) {
    // One read for every source: if it fails, every source is unavailable (hasData false is the
    // safe default, never fabricated "confirmed clean" counts).
    modules = AUDIT_SOURCES.map((source) => ({
      module: source.module,
      kind: source.kind,
      hasData: false,
      counts: zeroCounts(),
      evaluatedAt: null,
    }));
    for (const source of AUDIT_SOURCES) {
      unavailableSources.push({
        module: source.module,
        kind: source.kind,
        error: `could not read the known state: ${errorMessage(err)}`,
      });
    }
  }

  const accountScope = await computeAccountScope(db);

  return { modules, unavailableSources, accountScope };
}

// specs/027-overview-dashboard-redesign (research.md §1) — "zone" and
// "Worker" aren't generic properties every AUDIT_SOURCES entry has, so
// these two counts are targeted reads against the two specific tables
// that do carry that concept, not a loop over the registry. Table/column
// names here are fixed literals, never request input, matching this
// file's existing allowlist discipline (sources.ts).
async function computeDistinctCount(
  db: D1Database,
  table: "dns_findings" | "exposure_findings",
  column: "zone_name" | "worker_name",
): Promise<number> {
  const latest = await db
    .prepare(`SELECT run_id FROM ${table} ORDER BY evaluated_at DESC LIMIT 1`)
    .first<{ run_id: string }>();
  if (!latest) return 0;

  const row = await db
    .prepare(`SELECT COUNT(DISTINCT ${column}) AS count FROM ${table} WHERE run_id = ?`)
    .bind(latest.run_id)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function computeAccountScope(
  db: D1Database,
): Promise<{ zoneCount: number; workerCount: number }> {
  const [zoneResult, workerResult] = await Promise.allSettled([
    computeDistinctCount(db, "dns_findings", "zone_name"),
    computeDistinctCount(db, "exposure_findings", "worker_name"),
  ]);
  return {
    zoneCount: zoneResult.status === "fulfilled" ? zoneResult.value : 0,
    workerCount: workerResult.status === "fulfilled" ? workerResult.value : 0,
  };
}
