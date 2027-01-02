// 14-day exposure trend from persisted state, no snapshot table and no scheduled job
// (specs/027-overview-dashboard-redesign). Since specs/029-findings-state-model (research.md §4) it
// replays the window's status changes backwards from the current known state: one bounded read of
// entity_state and of status_changes after the window's start, for all sources at once, instead of
// two full-history queries per source.
import { stateAndChangesSince } from "../../state/reads.ts";
import { AUDIT_SOURCES, errorMessage, sourceId, type UnavailableSource } from "./sources.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PostureCounts {
  safe: number;
  warning: number;
  critical: number;
  not_evaluated: number;
}

export interface TrendDayPoint {
  date: string; // "YYYY-MM-DD", UTC
  hasData: boolean;
  counts: PostureCounts;
}

export interface TrendResult {
  days: TrendDayPoint[]; // oldest first
  unavailableSources: UnavailableSource[];
}

function zeroCounts(): PostureCounts {
  return { safe: 0, warning: 0, critical: 0, not_evaluated: 0 };
}

// UTC-midnight boundaries for the last `days` calendar days, oldest first
// — e.g. for days=14 and "now" on Aug 18, returns Aug 5 .. Aug 18.
function dayBoundaries(now: Date, days: number): Date[] {
  const todayMidnight = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  return Array.from(
    { length: days },
    (_, i) => new Date(todayMidnight.getTime() - (days - 1 - i) * DAY_MS),
  );
}

function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Day by day from the newest boundary back: the state at a boundary is the current state with every
// change after the boundary undone (its from_status restored). A change exactly at midnight counts as
// that day's state, as before. An entity first seen after a boundary is not counted on it, so days
// before the first scan keep their "no data" mark; seen but not evaluated successfully yet, it counts
// as not_evaluated. A data gap no longer does (contracts/api.md).
function tallyBySource(
  entities: {
    source: string;
    entity_key: string;
    last_status: string | null;
    first_seen_at: string | null;
  }[],
  changes: {
    source: string;
    entity_key: string;
    from_status: string | null;
    to_status: string;
    changed_at: string;
  }[],
  boundaries: Date[],
): Map<string, Map<string, PostureCounts>> {
  // Entity status by source; null = not seen yet at the boundary being built.
  const state = new Map<string, Map<string, string | null>>();
  const firstSeen = new Map<string, string | null>();
  for (const e of entities) {
    const bySource = state.get(e.source) ?? new Map<string, string | null>();
    bySource.set(e.entity_key, e.last_status ?? "not_evaluated");
    state.set(e.source, bySource);
    firstSeen.set(`${e.source}\n${e.entity_key}`, e.first_seen_at);
  }
  // Entities whose 'gone' change was undone: before it they existed (seen at least 90 days before
  // being marked gone), whatever first_seen_at says after a return (retention.ts: a returning
  // entity is first seen again).
  const beforeGone = new Set<string>();
  const seenBy = (source: string, key: string, at: string) => {
    if (beforeGone.has(`${source}\n${key}`)) return true;
    const first = firstSeen.get(`${source}\n${key}`);
    return first === undefined || first === null || first <= at;
  };
  const tallies = new Map<string, Map<string, PostureCounts>>();
  let i = 0; // changes are newest first
  for (const boundary of [...boundaries].reverse()) {
    const at = boundary.toISOString();
    for (; i < changes.length && changes[i].changed_at > at; i++) {
      const c = changes[i];
      const bySource = state.get(c.source) ?? new Map<string, string | null>();
      bySource.set(c.entity_key, c.from_status ?? "not_evaluated");
      if (c.to_status === "gone") beforeGone.add(`${c.source}\n${c.entity_key}`);
      state.set(c.source, bySource);
    }
    for (const [source, bySource] of state) {
      const counts = zeroCounts();
      for (const [key, status] of bySource) {
        if (status === null || !seenBy(source, key, at)) continue;
        if (status in counts) counts[status as keyof PostureCounts]++;
      }
      const tally = tallies.get(source) ?? new Map<string, PostureCounts>();
      tally.set(dateKey(boundary), counts);
      tallies.set(source, tally);
    }
  }
  return tallies;
}

// `now` is injectable (defaults to the real current time) so tests can
// pin the window's day boundaries deterministically without depending on
// wall-clock time at test-run time.
export async function computeTrend(
  db: D1Database,
  days: number = 14,
  now: Date = new Date(),
): Promise<TrendResult> {
  const boundaries = dayBoundaries(now, days);
  const unavailableSources: UnavailableSource[] = [];
  let perSourceTallies: Map<string, PostureCounts>[] = [];
  try {
    const { entities, changes } = await stateAndChangesSince(db, boundaries[0].toISOString());
    const bySource = tallyBySource(entities, changes, boundaries);
    perSourceTallies = AUDIT_SOURCES.map((source) => bySource.get(sourceId(source)))
      .filter((t): t is Map<string, PostureCounts> => t !== undefined);
  } catch (err) {
    for (const source of AUDIT_SOURCES) {
      unavailableSources.push({
        module: source.module,
        kind: source.kind,
        error: `could not read entity_state/status_changes: ${errorMessage(err)}`,
      });
    }
  }

  // A day is "no data" only when every source has nothing for it — a
  // source with a shorter history than another shouldn't blank a day
  // other sources do have data for (FR-010).
  const days_: TrendDayPoint[] = boundaries.map((boundary) => {
    const key = dateKey(boundary);
    const merged = zeroCounts();
    let hasData = false;
    for (const tally of perSourceTallies) {
      const dayTally = tally.get(key);
      if (!dayTally) continue;
      const total = dayTally.safe + dayTally.warning + dayTally.critical + dayTally.not_evaluated;
      if (total === 0) continue;
      hasData = true;
      merged.safe += dayTally.safe;
      merged.warning += dayTally.warning;
      merged.critical += dayTally.critical;
      merged.not_evaluated += dayTally.not_evaluated;
    }
    return { date: key, hasData, counts: merged };
  });

  return { days: days_, unavailableSources };
}
