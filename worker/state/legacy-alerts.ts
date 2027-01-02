// specs/029-findings-state-model research.md §6 — the Worker can be deployed minutes before
// migration 0019 adds current_status and status_changed_at to the alert tables. Alert reads fall
// back to the old columns then, instead of failing: the current severity is the opening one.

export function legacyAlertSql(sql: string): string {
  return sql
    .replace(
      /\b(\w+\.)?current_status,\s+(\w+\.)?status_changed_at\b/g,
      (_m, prefix = "") => `${prefix}new_status AS current_status, NULL AS status_changed_at`,
    )
    .replace(/COALESCE\((\w+)\.status_changed_at, \1\.detected_at\)/g, "$1.detected_at")
    .replace(/COALESCE\((\w+)\.current_status, \1\.new_status\)/g, "$1.new_status");
}

function isMissingAlertColumn(err: unknown): boolean {
  return err instanceof Error &&
    /no such column: .*(current_status|status_changed_at)/.test(err.message);
}

export async function queryAlertRows<T>(db: D1Database, sql: string): Promise<D1Result<T>> {
  try {
    return await db.prepare(sql).all<T>();
  } catch (err) {
    if (!isMissingAlertColumn(err)) throw err;
    return await db.prepare(legacyAlertSql(sql)).all<T>();
  }
}
