import { Hono } from "hono";
import { queryAlertRows } from "../../state/legacy-alerts.ts";
import { requireRole } from "../../auth/access-jwt.ts";
import { buildStorageInventory } from "./inventory.ts";
import { evaluateBuckets, evaluateD1Databases, evaluateKvNamespaces } from "./evaluate.ts";
import { recordRun, type RunOutcome } from "../../state/record-run.ts";
import {
  type LastRun,
  latestNonFailedRun,
  readStaleEntities,
  staleOverlay,
} from "../../state/reads.ts";
import { findAuditSource } from "../audit/sources.ts";

const BUCKET_SOURCE = findAuditSource("storage", "r2_bucket")!;
const KV_SOURCE = findAuditSource("storage", "kv_namespace")!;
const D1_SOURCE = findAuditSource("storage", "d1_database")!;
import { type PageQuery, paginateArray, PaginationParamError } from "../../pagination.ts";
import type { BucketEvaluation, D1DatabaseEvaluation, KvNamespaceEvaluation } from "./types.ts";

interface Env {
  DB: D1Database;
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
}

export const storageRoutes = new Hono<{ Bindings: Env }>();

// Shared by POST /evaluate (interactive) and the scheduled handler —
// constitution Principle III.
export async function runStorageEvaluation(
  env: Env,
  trigger: "interactive" | "scheduled",
): Promise<
  {
    runId: string;
    evaluatedAt: string;
    bucketResults: BucketEvaluation[];
    kvResults: KvNamespaceEvaluation[];
    d1Results: D1DatabaseEvaluation[];
    outcome: RunOutcome | null;
    newAlertCount: number;
    resolvedAlertCount: number;
  }
> {
  const creds = { accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_API_TOKEN };
  const [
    { buckets, kvNamespaces, d1Databases, accessApplications, bindingReferences },
  ] = await Promise.all([
    buildStorageInventory(creds),
  ]);

  const bucketResults = evaluateBuckets(
    buckets,
    accessApplications,
    bindingReferences.r2BucketBoundTo,
  );
  const kvResults = evaluateKvNamespaces(
    kvNamespaces,
    bindingReferences.kvNamespaceIds,
    bindingReferences.allBindingsConfirmed,
    bindingReferences.kvNamespaceBoundTo,
  );
  const d1Results = evaluateD1Databases(
    d1Databases,
    bindingReferences.d1DatabaseIds,
    bindingReferences.allBindingsConfirmed,
    bindingReferences.d1DatabaseBoundTo,
  );

  const runId = crypto.randomUUID();
  const evaluatedAt = new Date().toISOString();

  const bucketStatements = bucketResults.map((b) =>
    env.DB.prepare(
      `INSERT INTO r2_bucket_findings (id, bucket_name, status, reason, evaluated_at, run_id, run_trigger, custom_domain, bound_to_workers)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      b.bucketName,
      b.status,
      b.reason,
      evaluatedAt,
      runId,
      trigger,
      b.customDomain,
      JSON.stringify(b.boundToWorkers),
    )
  );

  const kvStatements = kvResults.map((k) =>
    env.DB.prepare(
      `INSERT INTO kv_namespace_findings (id, namespace_id, title, status, reason, evaluated_at, run_id, run_trigger, bound_to_workers)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      k.namespaceId,
      k.title,
      k.status,
      k.reason,
      evaluatedAt,
      runId,
      trigger,
      JSON.stringify(k.boundToWorkers),
    )
  );

  const d1Statements = d1Results.map((d) =>
    env.DB.prepare(
      `INSERT INTO d1_database_findings (id, database_uuid, name, status, reason, evaluated_at, run_id, run_trigger, bound_to_workers, num_tables, file_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      d.databaseUuid,
      d.name,
      d.status,
      d.reason,
      evaluatedAt,
      runId,
      trigger,
      JSON.stringify(d.boundToWorkers),
      d.numTables,
      d.fileSizeBytes,
    )
  );

  const statements = [...bucketStatements, ...kvStatements, ...d1Statements];
  if (statements.length > 0) {
    await env.DB.batch(statements);
  }

  // specs/029-findings-state-model: known state and alerts come from the shared state module;
  // only evaluated statuses open, escalate or resolve an alert.
  const { outcome, openedAlertCount, resolvedAlertCount } = await recordRun(env.DB, {
    module: "storage",
    trigger,
    runId,
    evaluatedAt,
  });

  return {
    runId,
    evaluatedAt,
    bucketResults,
    kvResults,
    d1Results,
    outcome,
    newAlertCount: openedAlertCount,
    resolvedAlertCount,
  };
}

storageRoutes.post("/evaluate", async (c) => {
  const { runId } = await runStorageEvaluation(c.env, "interactive");
  return c.json({ run_id: runId }, 202);
});

interface BucketFindingRow {
  bucket_name: string;
  status: string;
  reason: string;
  stale_since?: string | null;
  custom_domain: string | null;
  bound_to_workers: string | null;
}

interface KvFindingRow {
  namespace_id: string;
  title: string;
  status: string;
  reason: string;
  stale_since?: string | null;
  bound_to_workers: string | null;
}

interface D1FindingRow {
  database_uuid: string;
  name: string;
  status: string;
  reason: string;
  stale_since?: string | null;
  bound_to_workers: string | null;
  num_tables: number | null;
  file_size: number | null;
}

// specs/016-storage-dashboard data-model.md — "none" for zero referencing
// Workers, the single name for exactly one, a count for more than one
// (never a truncated name list).
export function boundToLabel(workers: readonly string[]): string {
  if (workers.length === 0) return "none";
  if (workers.length === 1) return workers[0];
  return `${workers.length} workers`;
}

// bound_to_workers predates this migration for rows written before it, so
// the column can be NULL — treated the same as "confirmed zero" (`[]`)
// rather than a parse error.
function parseBoundToWorkers(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Unlike Modules 1-4, buckets/namespaces/databases are three fully
// independent counts — zero buckets doesn't imply zero namespaces or
// databases — so "did a run happen" is determined by taking the latest
// evaluated_at across all three finding tables, not by assuming any one
// of them always has at least one row.
//
// specs/029 US2: of each table, the latest run not recorded as failed.
async function getLatestRun(
  env: Env,
): Promise<{ data: { run_id: string; evaluated_at: string } | null; last_run: LastRun | null }> {
  const runs = await Promise.all(
    [BUCKET_SOURCE, KV_SOURCE, D1_SOURCE].map((s) =>
      latestNonFailedRun(env.DB, "storage", s.findingsTable)
    ),
  );
  const candidates = runs.map((r) => r.data).filter((c) => c !== null);
  candidates.sort((a, b) => b.evaluated_at.localeCompare(a.evaluated_at));
  return { data: candidates[0] ?? null, last_run: runs[0].last_run };
}

interface BucketOut {
  bucket_name: string;
  status: string;
  reason: string;
  /** specs/029 FR-009: set when the status shown is the known one of a not-evaluated row. */
  stale_since?: string | null;
  custom_domain: string | null;
  bound_to_workers: string[];
  bound_to: string;
}
interface KvOut {
  namespace_id: string;
  title: string;
  status: string;
  reason: string;
  /** specs/029 FR-009: set when the status shown is the known one of a not-evaluated row. */
  stale_since?: string | null;
  bound_to_workers: string[];
  bound_to: string;
}
interface D1Out {
  database_uuid: string;
  name: string;
  status: string;
  reason: string;
  /** specs/029 FR-009: set when the status shown is the known one of a not-evaluated row. */
  stale_since?: string | null;
  bound_to_workers: string[];
  bound_to: string;
  num_tables: number | null;
  file_size: number | null;
}

const BUCKET_SORT: Record<string, (r: BucketOut) => string | number> = {
  name: (r) => r.bucket_name,
  custom_domain: (r) => r.custom_domain ?? "",
  bound_to: (r) => r.bound_to,
};
const KV_SORT: Record<string, (r: KvOut) => string | number> = {
  name: (r) => r.title,
  bound_to: (r) => r.bound_to,
};
const D1_SORT: Record<string, (r: D1Out) => string | number> = {
  name: (r) => r.name,
  num_tables: (r) => r.num_tables ?? -1,
  file_size: (r) => r.file_size ?? -1,
  bound_to: (r) => r.bound_to,
};

export interface StorageInventoryQuery {
  bucket?: PageQuery;
  kv?: PageQuery;
  d1?: PageQuery;
}

// Pure — extracted for the same reason DNS/Workers' pagination logic was:
// three independent collections, each needing its own page/sort, plus
// account-wide totals and a single cross-collection critical_finding that
// must reflect all three collections' full data, not just whichever page
// happens to be showing (research.md §2's Storage note; same
// pagination-must-not-hide-a-critical-row fix as DNS's critical_finding).
export function buildStorageInventoryResponse(
  bucketRows: BucketFindingRow[],
  kvRows: KvFindingRow[],
  d1Rows: D1FindingRow[],
  runId: string | null,
  evaluatedAt: string | null,
  query: StorageInventoryQuery,
  lastRun: LastRun | null = null,
) {
  const buckets: BucketOut[] = bucketRows.map((b) => {
    const boundToWorkers = parseBoundToWorkers(b.bound_to_workers);
    return {
      bucket_name: b.bucket_name,
      status: b.status,
      reason: b.reason,
      stale_since: b.stale_since ?? null,
      custom_domain: b.custom_domain,
      bound_to_workers: boundToWorkers,
      bound_to: boundToLabel(boundToWorkers),
    };
  });
  const kvNamespaces: KvOut[] = kvRows.map((k) => {
    const boundToWorkers = parseBoundToWorkers(k.bound_to_workers);
    return {
      namespace_id: k.namespace_id,
      title: k.title,
      status: k.status,
      reason: k.reason,
      stale_since: k.stale_since ?? null,
      bound_to_workers: boundToWorkers,
      bound_to: boundToLabel(boundToWorkers),
    };
  });
  const d1Databases: D1Out[] = d1Rows.map((d) => {
    const boundToWorkers = parseBoundToWorkers(d.bound_to_workers);
    return {
      database_uuid: d.database_uuid,
      name: d.name,
      status: d.status,
      reason: d.reason,
      stale_since: d.stale_since ?? null,
      bound_to_workers: boundToWorkers,
      bound_to: boundToLabel(boundToWorkers),
      num_tables: d.num_tables,
      file_size: d.file_size,
    };
  });

  const totalResources = buckets.length + kvNamespaces.length + d1Databases.length;
  const totalExposed =
    [...buckets, ...kvNamespaces, ...d1Databases].filter((r) => r.status === "critical").length;

  // Same priority order as the frontend previously computed client-side:
  // bucket > kv > d1, first critical row wins within each.
  const criticalBucket = buckets.find((r) => r.status === "critical");
  const criticalKv = kvNamespaces.find((r) => r.status === "critical");
  const criticalD1 = d1Databases.find((r) => r.status === "critical");
  const criticalFinding = criticalBucket
    ? {
      title: "An R2 bucket is publicly exposed",
      target: criticalBucket.bucket_name,
      reason: criticalBucket.reason,
    }
    : criticalKv
    ? {
      title: "A KV namespace needs attention",
      target: criticalKv.title,
      reason: criticalKv.reason,
    }
    : criticalD1
    ? { title: "A D1 database needs attention", target: criticalD1.name, reason: criticalD1.reason }
    : null;

  const bucketPage = paginateArray(buckets, query.bucket ?? {}, BUCKET_SORT, "name");
  const kvPage = paginateArray(kvNamespaces, query.kv ?? {}, KV_SORT, "name");
  const d1Page = paginateArray(d1Databases, query.d1 ?? {}, D1_SORT, "name");

  return {
    run_id: runId,
    evaluated_at: evaluatedAt,
    last_run: lastRun,
    total_resources: totalResources,
    total_exposed: totalExposed,
    critical_finding: criticalFinding,
    buckets: bucketPage.items,
    buckets_pagination: bucketPage.pagination,
    kv_namespaces: kvPage.items,
    kv_namespaces_pagination: kvPage.pagination,
    d1_databases: d1Page.items,
    d1_databases_pagination: d1Page.pagination,
  };
}

storageRoutes.get("/inventory", async (c) => {
  const query: StorageInventoryQuery = {
    bucket: {
      page: c.req.query("bucket_page"),
      page_size: c.req.query("bucket_page_size"),
      sort_key: c.req.query("bucket_sort_key"),
      sort_dir: c.req.query("bucket_sort_dir"),
    },
    kv: {
      page: c.req.query("kv_page"),
      page_size: c.req.query("kv_page_size"),
      sort_key: c.req.query("kv_sort_key"),
      sort_dir: c.req.query("kv_sort_dir"),
    },
    d1: {
      page: c.req.query("d1_page"),
      page_size: c.req.query("d1_page_size"),
      sort_key: c.req.query("d1_sort_key"),
      sort_dir: c.req.query("d1_sort_dir"),
    },
  };

  const [{ data: latest, last_run }, staleBuckets, staleKv, staleD1] = await Promise.all([
    getLatestRun(c.env),
    readStaleEntities(c.env.DB, BUCKET_SOURCE),
    readStaleEntities(c.env.DB, KV_SOURCE),
    readStaleEntities(c.env.DB, D1_SOURCE),
  ]);

  try {
    if (!latest) {
      return c.json(buildStorageInventoryResponse([], [], [], null, null, query, last_run));
    }

    const [bucketResult, kvResult, d1Result] = await Promise.all([
      c.env.DB.prepare(
        `SELECT bucket_name, status, reason, custom_domain, bound_to_workers FROM r2_bucket_findings WHERE run_id = ? ORDER BY bucket_name`,
      ).bind(latest.run_id).all<BucketFindingRow & Record<string, unknown>>(),
      c.env.DB.prepare(
        `SELECT namespace_id, title, status, reason, bound_to_workers FROM kv_namespace_findings WHERE run_id = ? ORDER BY title`,
      ).bind(latest.run_id).all<KvFindingRow & Record<string, unknown>>(),
      c.env.DB.prepare(
        `SELECT database_uuid, name, status, reason, bound_to_workers, num_tables, file_size FROM d1_database_findings WHERE run_id = ? ORDER BY name`,
      ).bind(latest.run_id).all<D1FindingRow & Record<string, unknown>>(),
    ]);
    const bucketRows = staleOverlay(BUCKET_SOURCE, bucketResult.results, staleBuckets);
    const kvRows = staleOverlay(KV_SOURCE, kvResult.results, staleKv);
    const d1Rows = staleOverlay(D1_SOURCE, d1Result.results, staleD1);

    return c.json(
      buildStorageInventoryResponse(
        bucketRows,
        kvRows,
        d1Rows,
        latest.run_id,
        latest.evaluated_at,
        query,
        last_run,
      ),
    );
  } catch (err) {
    if (err instanceof PaginationParamError) {
      return c.json({ error: err.message }, 400);
    }
    throw err;
  }
});

interface BucketAlertRow {
  id: string;
  bucket_name: string;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

interface KvAlertRow {
  id: string;
  namespace_id: string;
  title: string;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

interface D1AlertRow {
  id: string;
  database_uuid: string;
  name: string;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

// Merges all three alert tables at the API layer with a `kind`
// discriminator (contracts/api.md) — the tables stay separate in D1
// (data-model.md §5's rationale), combined only for this response.
storageRoutes.get("/alerts", async (c) => {
  const [{ results: bucketRows }, { results: kvRows }, { results: d1Rows }] = await Promise.all([
    queryAlertRows<BucketAlertRow>(
      c.env.DB,
      `SELECT id, bucket_name, previous_status, new_status, current_status, status_changed_at, detected_at, acknowledged_at
       FROM r2_bucket_alerts WHERE acknowledged_at IS NULL AND resolved_at IS NULL ORDER BY detected_at DESC`,
    ),
    queryAlertRows<KvAlertRow>(
      c.env.DB,
      `SELECT id, namespace_id, title, previous_status, new_status, current_status, status_changed_at, detected_at, acknowledged_at
       FROM kv_namespace_alerts WHERE acknowledged_at IS NULL AND resolved_at IS NULL ORDER BY detected_at DESC`,
    ),
    queryAlertRows<D1AlertRow>(
      c.env.DB,
      `SELECT id, database_uuid, name, previous_status, new_status, current_status, status_changed_at, detected_at, acknowledged_at
       FROM d1_database_alerts WHERE acknowledged_at IS NULL AND resolved_at IS NULL ORDER BY detected_at DESC`,
    ),
  ]);

  return c.json({
    alerts: [
      ...bucketRows.map((r) => ({
        id: r.id,
        kind: "bucket" as const,
        bucket_name: r.bucket_name,
        previous_status: r.previous_status,
        new_status: r.new_status,
        current_status: r.current_status ?? r.new_status,
        status_changed_at: r.status_changed_at,
        detected_at: r.detected_at,
        acknowledged_at: r.acknowledged_at,
      })),
      ...kvRows.map((r) => ({
        id: r.id,
        kind: "kv_namespace" as const,
        namespace_id: r.namespace_id,
        title: r.title,
        previous_status: r.previous_status,
        new_status: r.new_status,
        current_status: r.current_status ?? r.new_status,
        status_changed_at: r.status_changed_at,
        detected_at: r.detected_at,
        acknowledged_at: r.acknowledged_at,
      })),
      ...d1Rows.map((r) => ({
        id: r.id,
        kind: "d1_database" as const,
        database_uuid: r.database_uuid,
        name: r.name,
        previous_status: r.previous_status,
        new_status: r.new_status,
        current_status: r.current_status ?? r.new_status,
        status_changed_at: r.status_changed_at,
        detected_at: r.detected_at,
        acknowledged_at: r.acknowledged_at,
      })),
    ],
  });
});

const ALERT_TABLE_BY_KIND: Record<string, string> = {
  bucket: "r2_bucket_alerts",
  kv_namespace: "kv_namespace_alerts",
  d1_database: "d1_database_alerts",
};

// Not a Cloudflare account mutation (FR-015 scope boundary) — not written
// to audit_log, same as every prior module's equivalent endpoint.
storageRoutes.post("/alerts/:kind/:id/acknowledge", requireRole("admin"), async (c) => {
  const kind = c.req.param("kind");
  const id = c.req.param("id");
  const table = ALERT_TABLE_BY_KIND[kind];

  if (!table) {
    return c.json({ error: `unknown alert kind: ${kind}` }, 404);
  }

  const existing = await c.env.DB.prepare(
    `SELECT acknowledged_at FROM ${table} WHERE id = ?`,
  ).bind(id).first<{ acknowledged_at: string | null }>();

  if (!existing) {
    return c.json({ error: "alert not found" }, 404);
  }

  if (existing.acknowledged_at) {
    return c.json({ id, acknowledged_at: existing.acknowledged_at });
  }

  const acknowledgedAt = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE ${table} SET acknowledged_at = ? WHERE id = ?`,
  ).bind(acknowledgedAt, id).run();

  return c.json({ id, acknowledged_at: acknowledgedAt });
});
