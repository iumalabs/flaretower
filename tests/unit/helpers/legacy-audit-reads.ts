// specs/029-findings-state-model FR-012 — the digest and the trend as they were before 029, kept only
// as the reference the equivalence tests compare the bounded reads with (gap-free data). Not used by
// the Worker. Copied from worker/modules/audit/changes.ts and trend.ts at 9c9294d, trimmed.
import { AUDIT_SOURCES, type AuditSource } from "../../../worker/modules/audit/sources.ts";

interface FindingRow {
  status: string;
  [column: string]: unknown;
}
const selectColumns = (s: AuditSource) =>
  Array.from(new Set([...s.findingIdentityColumns, ...s.alertLabelColumns]));
const entityKey = (row: FindingRow, s: AuditSource) =>
  s.findingIdentityColumns.map((c) => String(row[c])).join("::");
const label = (row: FindingRow, s: AuditSource) =>
  s.alertLabelColumns.map((c) => String(row[c])).join(" · ");

function latestPerEntity(s: AuditSource, beforeCutoff: boolean): string {
  const colList = selectColumns(s).map((c) => `t.${c}`).join(", ");
  return `SELECT ${colList}, t.status FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY ${s.findingIdentityColumns.join(", ")} ORDER BY evaluated_at DESC) AS rn
      FROM ${s.findingsTable} ${beforeCutoff ? "WHERE evaluated_at <= ?" : ""}) t
    WHERE t.rn = 1`;
}

export async function legacyChanges(db: D1Database, since: string) {
  const out: {
    module: string;
    kind: string;
    entityLabel: string;
    previousStatus: string | null;
    currentStatus: string;
  }[] = [];
  for (const s of AUDIT_SOURCES) {
    const latest = await db.prepare(latestPerEntity(s, false)).all<FindingRow>();
    const atCutoff = await db.prepare(latestPerEntity(s, true)).bind(since).all<FindingRow>();
    const before = new Map(atCutoff.results.map((r) => [entityKey(r, s), r.status]));
    for (const row of latest.results) {
      const previousStatus = before.get(entityKey(row, s)) ?? null;
      if (previousStatus === row.status) continue;
      out.push({
        module: s.module,
        kind: s.kind,
        entityLabel: label(row, s),
        previousStatus,
        currentStatus: row.status,
      });
    }
  }
  return out;
}

type Counts = { safe: number; warning: number; critical: number; not_evaluated: number };
const DAY = 86_400_000;

export async function legacyTrend(db: D1Database, days: number, now: Date) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const bounds = Array.from({ length: days }, (_, i) => new Date(midnight - (days - 1 - i) * DAY));
  const tallies: Map<string, Counts>[] = [];
  for (const s of AUDIT_SOURCES) {
    const seed = await db.prepare(latestPerEntity(s, true)).bind(bounds[0].toISOString()).all<
      FindingRow
    >();
    const win = await db.prepare(
      `SELECT ${selectColumns(s).join(", ")}, status, evaluated_at FROM ${s.findingsTable}
       WHERE evaluated_at >= ? ORDER BY evaluated_at ASC`,
    ).bind(bounds[0].toISOString()).all<FindingRow & { evaluated_at: string }>();
    const state = new Map(seed.results.map((r) => [entityKey(r, s), r.status]));
    const tally = new Map<string, Counts>();
    let i = 0;
    for (const b of bounds) {
      while (i < win.results.length && new Date(win.results[i].evaluated_at) <= b) {
        state.set(entityKey(win.results[i], s), win.results[i].status);
        i++;
      }
      const c: Counts = { safe: 0, warning: 0, critical: 0, not_evaluated: 0 };
      for (const st of state.values()) if (st in c) c[st as keyof Counts]++;
      tally.set(b.toISOString().slice(0, 10), c);
    }
    tallies.push(tally);
  }
  return bounds.map((b) => {
    const date = b.toISOString().slice(0, 10);
    const counts: Counts = { safe: 0, warning: 0, critical: 0, not_evaluated: 0 };
    let hasData = false;
    for (const t of tallies) {
      const d = t.get(date)!;
      if (d.safe + d.warning + d.critical + d.not_evaluated === 0) continue;
      hasData = true;
      for (const k of Object.keys(counts) as (keyof Counts)[]) counts[k] += d[k];
    }
    return { date, hasData, counts };
  });
}
