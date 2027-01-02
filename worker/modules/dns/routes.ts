import { Hono } from "hono";
import { queryAlertRows } from "../../state/legacy-alerts.ts";
import { requireRole } from "../../auth/access-jwt.ts";
import { buildDnsInventory, listDanglingInsights } from "./inventory.ts";
import { evaluateDnsInventory, isPlatformTargetDomain } from "./evaluate.ts";
import { type PageQuery, paginateArray, PaginationParamError } from "../../pagination.ts";
import type { ZoneEvaluation } from "./types.ts";
import { recordRun, type RunOutcome } from "../../state/record-run.ts";
import { inventoryState, type LastRun, staleOverlay } from "../../state/reads.ts";
import { findAuditSource } from "../audit/sources.ts";

const DNS_SOURCE = findAuditSource("dns", "record")!;

interface Env {
  DB: D1Database;
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
}

export const dnsRoutes = new Hono<{ Bindings: Env }>();

// Sentinel `record_type` for a zone that was successfully enumerated but has
// zero DNS records (a legitimate, valid state — buildDnsInventory correctly
// produces this). dns_findings only has per-record rows, so without this
// marker a zero-record zone contributes no rows to a run and GET /inventory
// (which groups strictly from dns_findings) would silently drop it —
// contradicting FR-003/US1-AC3/SC-002. One marker row per empty zone keeps
// the zone represented; the read path below strips markers back out of the
// `records` array it returns, so callers just see `records: []`.
const EMPTY_ZONE_RECORD_TYPE = "(empty)";

// Shared by POST /evaluate (interactive) and the scheduled handler —
// constitution Principle III.
export async function runDnsEvaluation(
  env: Env,
  trigger: "interactive" | "scheduled",
): Promise<
  {
    runId: string;
    evaluatedAt: string;
    results: ZoneEvaluation[];
    outcome: RunOutcome | null;
    newAlertCount: number;
    resolvedAlertCount: number;
  }
> {
  const creds = { accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_API_TOKEN };
  const [zones, danglingInsights] = await Promise.all([
    buildDnsInventory(creds),
    listDanglingInsights(creds),
  ]);
  const results = evaluateDnsInventory(zones, danglingInsights);

  const runId = crypto.randomUUID();
  const evaluatedAt = new Date().toISOString();

  const findingStatements = results.flatMap((zone) => {
    // Zero records is a legitimate, successfully-enumerated state — write
    // one marker row so the zone still shows up in GET /inventory, rather
    // than contributing nothing to this run at all.
    if (zone.records.length === 0) {
      return [
        env.DB.prepare(
          `INSERT INTO dns_findings
             (id, zone_name, record_name, record_type, content, proxy_capable, proxied, ttl, status, reason, evaluated_at, run_id, run_trigger)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          zone.zoneName,
          "",
          EMPTY_ZONE_RECORD_TYPE,
          "",
          0,
          null,
          null,
          "safe",
          "zone has no DNS records",
          evaluatedAt,
          runId,
          trigger,
        ),
      ];
    }

    return zone.records.map((r) =>
      env.DB.prepare(
        `INSERT INTO dns_findings
           (id, zone_name, record_name, record_type, content, proxy_capable, proxied, ttl, status, reason, evaluated_at, run_id, run_trigger)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        zone.zoneName,
        r.recordName,
        r.recordType,
        r.content,
        r.proxyCapable ? 1 : 0,
        r.proxied === null ? null : (r.proxied ? 1 : 0),
        r.ttl,
        r.status,
        r.reason,
        evaluatedAt,
        runId,
        trigger,
      )
    );
  });

  if (findingStatements.length > 0) {
    await env.DB.batch(findingStatements);
  }

  // specs/029-findings-state-model: known state and alerts (one per zone + name + type) come from
  // the shared state module; only evaluated statuses open, escalate or resolve an alert.
  const { outcome, openedAlertCount, resolvedAlertCount } = await recordRun(env.DB, {
    module: "dns",
    trigger,
    runId,
    evaluatedAt,
  });

  return {
    runId,
    evaluatedAt,
    results,
    outcome,
    newAlertCount: openedAlertCount,
    resolvedAlertCount,
  };
}

dnsRoutes.post("/evaluate", async (c) => {
  const { runId } = await runDnsEvaluation(c.env, "interactive");
  return c.json({ run_id: runId }, 202);
});

interface FindingRow {
  zone_name: string;
  record_name: string;
  record_type: string;
  content: string;
  proxy_capable: number;
  proxied: number | null;
  ttl: number | null;
  status: string;
  reason: string;
  // specs/029 FR-009: set when the row was not evaluated and shows the entity's known status.
  stale_since?: string | null;
}

interface DnsRecordOut {
  record_name: string;
  type: string;
  content: string;
  proxy_capable: boolean;
  proxied: boolean | null;
  ttl: number | null;
  is_platform_target: boolean;
  status: string;
  reason: string;
  stale_since: string | null;
}

export interface DnsInventoryQuery extends PageQuery {
  zone?: string;
}

// Only the 3 columns the frontend actually renders as sortable
// (DnsInventory.tsx's COLUMNS) — content/proxy/reason have no sortValue
// there today, so there's nothing to whitelist for them.
const DNS_RECORD_SORT: Record<string, (r: DnsRecordOut) => string | number> = {
  type: (r) => r.type,
  name: (r) => r.record_name,
  ttl: (r) => r.ttl ?? -1,
};

// Pure — extracted so the zone-summary/pagination logic is testable without
// a D1 mock (GET /inventory's own single unfiltered-by-zone SELECT is
// unchanged, so the existing mock-D1 test harness for that query still
// applies unmodified). Takes every row for the run (across all zones, as
// today) and does the per-zone grouping, account-wide totals, zone
// selection, and pagination/sort in plain JS.
export function buildDnsInventoryResponse(
  rows: FindingRow[],
  runId: string | null,
  evaluatedAt: string | null,
  query: DnsInventoryQuery,
  lastRun: LastRun | null = null,
) {
  const byZone = new Map<string, FindingRow[]>();
  for (const row of rows) {
    // Ensures the zone key exists even when its only row is the empty-zone
    // marker — the marker itself is never surfaced as a "record".
    const list = byZone.get(row.zone_name) ?? [];
    byZone.set(row.zone_name, list);
    if (row.record_type === EMPTY_ZONE_RECORD_TYPE) continue;
    list.push(row);
  }

  const zoneSummaries = Array.from(byZone.entries()).map(([zone_name, records]) => ({
    zone_name,
    record_count: records.length,
  }));
  const totalRecords = zoneSummaries.reduce((sum, z) => sum + z.record_count, 0);
  const totalDangling =
    rows.filter((r) => r.record_type !== EMPTY_ZONE_RECORD_TYPE && r.status === "critical").length;

  // Defaults to the first zone (query order == `ORDER BY zone_name` below,
  // same "first zone" convention DnsInventory.tsx used to pick client-side)
  // when no `zone` is requested. An unrecognized `zone` name is treated as
  // lenient-empty (0 records) rather than a 400 — the frontend only ever
  // sends a name it already got from zone_summaries, so this only matters
  // for a stale/manual query, and "no records" is a safe, honest answer.
  const selectedZone = query.zone ?? zoneSummaries[0]?.zone_name ?? null;
  const zoneRecords = selectedZone ? (byZone.get(selectedZone) ?? []) : [];

  const outRecords: DnsRecordOut[] = zoneRecords.map((r) => ({
    record_name: r.record_name,
    type: r.record_type,
    content: r.content,
    proxy_capable: r.proxy_capable === 1,
    proxied: r.proxied === null ? null : r.proxied === 1,
    ttl: r.ttl,
    is_platform_target: isPlatformTargetDomain(r.content),
    status: r.status,
    reason: r.reason,
    stale_since: r.stale_since ?? null,
  }));

  const { items: records, pagination } = paginateArray(outRecords, query, DNS_RECORD_SORT, "name");

  // Scoped to the whole selected zone, not just the current page — the
  // frontend's alert banner surfaces the zone's worst finding regardless of
  // which page happens to be showing (pagination must not hide a critical
  // record that's simply on a different page).
  const criticalFinding = outRecords.find((r) => r.status === "critical") ?? null;

  // issue #504 — the frontend's own status-count badge row (FindingsTable's
  // chips) only ever sums the current page's rows, so it's deliberately
  // hidden once a zone is paginated (a chip reading "12 critical" would be
  // wrong the moment there's a second page). Computed here across the whole
  // selected zone instead, the same way criticalFinding already is, so the
  // frontend has an accurate count to show even when paginated.
  const statusCounts = { critical: 0, warning: 0, safe: 0, not_evaluated: 0 };
  for (const r of outRecords) {
    statusCounts[r.status as keyof typeof statusCounts]++;
  }

  return {
    run_id: runId,
    evaluated_at: evaluatedAt,
    last_run: lastRun,
    total_records: totalRecords,
    total_dangling: totalDangling,
    zone_summaries: zoneSummaries,
    selected_zone: selectedZone,
    critical_finding: criticalFinding
      ? { record_name: criticalFinding.record_name, reason: criticalFinding.reason }
      : null,
    status_counts: statusCounts,
    records,
    records_pagination: pagination,
  };
}

dnsRoutes.get("/inventory", async (c) => {
  const query: DnsInventoryQuery = {
    zone: c.req.query("zone"),
    page: c.req.query("page"),
    page_size: c.req.query("page_size"),
    sort_key: c.req.query("sort_key"),
    sort_dir: c.req.query("sort_dir"),
  };

  // specs/029 US2: the latest run not recorded as failed, with stale rows showing their known status.
  const { data: latest, last_run, stale } = await inventoryState(c.env.DB, DNS_SOURCE);

  try {
    if (!latest) {
      return c.json(buildDnsInventoryResponse([], null, null, query, last_run));
    }

    const { results } = await c.env.DB.prepare(
      `SELECT zone_name, record_name, record_type, content, proxy_capable, proxied, ttl, status, reason
       FROM dns_findings WHERE run_id = ?
       ORDER BY zone_name, record_name, record_type`,
    ).bind(latest.run_id).all<FindingRow>();
    const rows = staleOverlay(
      DNS_SOURCE,
      results as (FindingRow & Record<string, unknown>)[],
      stale,
    );

    return c.json(
      buildDnsInventoryResponse(rows, latest.run_id, latest.evaluated_at, query, last_run),
    );
  } catch (err) {
    if (err instanceof PaginationParamError) {
      return c.json({ error: err.message }, 400);
    }
    throw err;
  }
});

interface AlertRow {
  id: string;
  zone_name: string;
  record_name: string;
  record_type: string;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

dnsRoutes.get("/alerts", async (c) => {
  const { results: rows } = await queryAlertRows<AlertRow>(
    c.env.DB,
    `SELECT id, zone_name, record_name, record_type, previous_status, new_status, current_status,
            status_changed_at, detected_at, acknowledged_at
     FROM dns_alerts
     WHERE acknowledged_at IS NULL AND resolved_at IS NULL
     ORDER BY detected_at DESC`,
  );

  return c.json({
    alerts: rows.map((r) => ({
      id: r.id,
      zone_name: r.zone_name,
      record_name: r.record_name,
      record_type: r.record_type,
      previous_status: r.previous_status,
      new_status: r.new_status,
      current_status: r.current_status ?? r.new_status,
      status_changed_at: r.status_changed_at,
      detected_at: r.detected_at,
      acknowledged_at: r.acknowledged_at,
    })),
  });
});

// Not a Cloudflare account mutation (FR-012 scope boundary) — not written
// to audit_log, same as Module 1's equivalent endpoint.
dnsRoutes.post("/alerts/:id/acknowledge", requireRole("admin"), async (c) => {
  const id = c.req.param("id");

  const existing = await c.env.DB.prepare(
    `SELECT acknowledged_at FROM dns_alerts WHERE id = ?`,
  ).bind(id).first<{ acknowledged_at: string | null }>();

  if (!existing) {
    return c.json({ error: "alert not found" }, 404);
  }

  if (existing.acknowledged_at) {
    return c.json({ id, acknowledged_at: existing.acknowledged_at });
  }

  const acknowledgedAt = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE dns_alerts SET acknowledged_at = ? WHERE id = ?`,
  ).bind(acknowledgedAt, id).run();

  return c.json({ id, acknowledged_at: acknowledgedAt });
});
