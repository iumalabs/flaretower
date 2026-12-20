import { AUDIT_SOURCES } from "./sources.ts";

export interface UnfinishedCheck {
  kind: string;
  count: number;
  /** One of the stored reasons; they usually differ only in the resource they name. */
  reason: string;
}

// The checks of one run that ended as not_evaluated, mostly because the Cloudflare API refused a
// read. The run itself succeeds then, so nothing else reports it (issue #551).
export async function findUnfinishedChecks(
  db: D1Database,
  module: string,
  runId: string,
): Promise<UnfinishedCheck[]> {
  const sources = AUDIT_SOURCES.filter((source) => source.module === module);
  const results = await db.batch<{ count: number; reason: string | null }>(
    sources.map(({ findingsTable }) =>
      db.prepare(
        `SELECT COUNT(*) AS count, MIN(reason) AS reason FROM ${findingsTable}
         WHERE run_id = ? AND status = 'not_evaluated'`,
      ).bind(runId)
    ),
  );
  return sources.flatMap(({ kind }, i) => {
    const { count, reason } = results[i].results[0];
    return count > 0 ? [{ kind, count, reason: reason ?? "" }] : [];
  });
}
