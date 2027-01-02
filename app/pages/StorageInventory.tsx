import { useEffect, useState } from "react";
import type { JSX } from "react";
import { type ExposureStatus } from "../components/ExposureStatusBadge.tsx";
import {
  FindingsTable,
  type FindingsTableColumn,
  type FindingsTablePagination,
  type FindingsTableRow,
} from "../components/FindingsTable.tsx";
import { AlertBanner } from "../components/AlertBanner.tsx";
import { type LastRun, LastRunNotice } from "../components/StaleState.tsx";
import { TabStrip } from "../components/TabStrip.tsx";
import { RescanButton } from "../components/RescanButton.tsx";
import { useRescan } from "../lib/use-rescan.ts";

interface BucketFinding {
  // specs/029: absent from older API versions.
  stale_since?: string | null;
  bucket_name: string;
  status: ExposureStatus;
  reason: string;
  custom_domain: string | null;
  bound_to: string;
}

interface KvFinding {
  // specs/029: absent from older API versions.
  stale_since?: string | null;
  namespace_id: string;
  title: string;
  status: ExposureStatus;
  reason: string;
  bound_to: string;
}

interface D1Finding {
  // specs/029: absent from older API versions.
  stale_since?: string | null;
  database_uuid: string;
  name: string;
  status: ExposureStatus;
  reason: string;
  bound_to: string;
  num_tables: number | null;
  file_size: number | null;
}

interface PaginationEnvelope {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
}

interface StorageInventoryResponse {
  run_id: string | null;
  evaluated_at: string | null;
  last_run?: LastRun | null;
  total_resources: number;
  total_exposed: number;
  critical_finding: { title: string; target: string; reason: string } | null;
  buckets: BucketFinding[];
  buckets_pagination: PaginationEnvelope;
  kv_namespaces: KvFinding[];
  kv_namespaces_pagination: PaginationEnvelope;
  d1_databases: D1Finding[];
  d1_databases_pagination: PaginationEnvelope;
}

// One independent page/sort state per collection — `prefix` matches the
// backend's bucket_*/kv_*/d1_* query param naming (worker/modules/storage/routes.ts).
interface CollectionPageState {
  page: number;
  sortKey: string | null;
  sortDir: 1 | -1;
}

function appendCollectionParams(
  query: URLSearchParams,
  prefix: string,
  state: CollectionPageState,
): void {
  query.set(`${prefix}_page`, String(state.page));
  if (state.sortKey) {
    query.set(`${prefix}_sort_key`, state.sortKey);
    query.set(`${prefix}_sort_dir`, state.sortDir === 1 ? "asc" : "desc");
  }
}

async function fetchStorageInventory(
  bucket: CollectionPageState,
  kv: CollectionPageState,
  d1: CollectionPageState,
): Promise<StorageInventoryResponse> {
  const query = new URLSearchParams();
  appendCollectionParams(query, "bucket", bucket);
  appendCollectionParams(query, "kv", kv);
  appendCollectionParams(query, "d1", d1);
  const res = await fetch(`/api/storage/inventory?${query}`);
  if (!res.ok) {
    throw new Error(`GET /api/storage/inventory failed: ${res.status}`);
  }
  return await res.json();
}

// specs/016-storage-dashboard research.md §1 — deliberately coarse (no
// fractional precision beyond one decimal), matching the mockup's own
// "840 MB"/"2.8 GB" style. null = the D1 detail fetch failed.
function formatBytes(bytes: number | null): string {
  if (bytes === null) return "not available";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function nameColumn<Row>(
  label: string,
  width: string,
  getName: (r: Row) => string,
  getMeta: (r: Row) => string,
): FindingsTableColumn<Row> {
  return {
    key: "name",
    label,
    width,
    sortValue: getName,
    render: (r) => (
      <span
        style={{
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-code-size)",
          color: "var(--fg-secondary)",
        }}
      >
        {getName(r)}
        <span style={{ color: "var(--fg-faint)" }}>· {getMeta(r)}</span>
      </span>
    ),
  };
}

// Shared across all 3 tables (the mockup's "one grammar" — research.md
// §2): which deployed Worker(s) reference this resource.
function boundToColumn<Row extends { bound_to: string }>(): FindingsTableColumn<Row> {
  return {
    key: "bound_to",
    label: "Bound to",
    width: "16%",
    sortValue: (r) => r.bound_to,
    render: (r) => (
      <span
        style={{
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-code-size)",
          color: r.bound_to === "none" ? "var(--fg-faint)" : "var(--fg-secondary)",
        }}
      >
        {r.bound_to}
      </span>
    ),
  };
}

function reasonColumn<Row extends { reason: string }>(): FindingsTableColumn<Row> {
  return {
    key: "reason",
    label: "Reason",
    render: (r) => (
      <span style={{ fontSize: "var(--text-body-size)", color: "var(--fg-muted)" }}>
        {r.reason}
      </span>
    ),
  };
}

// issue #436 — the design's EXPOSURE vocabulary, derived from worker/
// modules/storage/evaluate.ts's real status+reason. R2 buckets and KV/D1
// resources sit on entirely disjoint signal axes — a bucket's exposure is
// about public reachability (r2.dev / an uncovered or weakly-covered
// custom domain), while a namespace/database's is about whether a
// deployed Worker still references it — so each gets its own vocabulary.
// Both are fully determined by status alone: each evaluate.ts function has
// exactly one branch per status (bucket: one critical branch — r2.dev or
// an uncovered custom domain, both real public reachability; one warning
// branch — a custom domain covered by a policy that doesn't meaningfully
// restrict, distinct from a hard-open critical case; two safe branches
// that both mean "not exposed"), so no reason-text matching is needed.
function bucketExposureLabel(bucket: BucketFinding): string {
  switch (bucket.status) {
    case "critical":
      return "PUBLIC READ";
    case "warning":
      return "WEAK POLICY";
    case "safe":
      return "PRIVATE";
    case "not_evaluated":
      return "N/A";
  }
}

// KV/D1 usage evaluation never produces "critical" (evaluateKvNamespace
// Usage/evaluateD1DatabaseUsage only ever return safe/warning/not_evaluated)
// — the fallback below is unreachable today, kept only so this stays total
// against ExposureStatus's full union rather than assuming that never
// changes.
function bindingExposureLabel(resource: { status: ExposureStatus }): string {
  switch (resource.status) {
    case "safe":
      return "INTERNAL";
    case "warning":
      return "ORPHANED";
    case "not_evaluated":
      return "N/A";
    default:
      return resource.status.toUpperCase();
  }
}

const BUCKET_COLUMNS: FindingsTableColumn<BucketFinding>[] = [
  nameColumn<BucketFinding>("Bucket", "22%", (r) => r.bucket_name, () => "bucket"),
  {
    key: "custom_domain",
    label: "Custom domain",
    width: "18%",
    sortValue: (r) => r.custom_domain ?? "",
    render: (r) => (
      <span
        style={{
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-code-size)",
          color: r.custom_domain ? "var(--fg-secondary)" : "var(--fg-faint)",
        }}
      >
        {r.custom_domain ?? "none"}
      </span>
    ),
  },
  boundToColumn<BucketFinding>(),
  reasonColumn<BucketFinding>(),
];

const KV_COLUMNS: FindingsTableColumn<KvFinding>[] = [
  nameColumn<KvFinding>("Namespace", "26%", (r) => r.title, (r) => r.namespace_id),
  boundToColumn<KvFinding>(),
  reasonColumn<KvFinding>(),
];

const D1_COLUMNS: FindingsTableColumn<D1Finding>[] = [
  nameColumn<D1Finding>("Database", "22%", (r) => r.name, (r) => r.database_uuid),
  {
    key: "num_tables",
    label: "Tables",
    width: "10%",
    sortValue: (r) => r.num_tables ?? -1,
    render: (r) => (
      <span
        style={{
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-code-size)",
          color: r.num_tables === null ? "var(--fg-faint)" : "var(--fg-secondary)",
        }}
      >
        {r.num_tables === null ? "not available" : r.num_tables}
      </span>
    ),
  },
  {
    key: "file_size",
    label: "Size",
    width: "12%",
    sortValue: (r) => r.file_size ?? -1,
    render: (r) => (
      <span
        style={{
          fontFamily: "var(--font-mono)",
          fontSize: "var(--text-code-size)",
          color: r.file_size === null ? "var(--fg-faint)" : "var(--fg-secondary)",
        }}
      >
        {formatBytes(r.file_size)}
      </span>
    ),
  },
  boundToColumn<D1Finding>(),
  reasonColumn<D1Finding>(),
];

const INITIAL_COLLECTION_STATE: CollectionPageState = { page: 1, sortKey: null, sortDir: 1 };

export function StorageInventory(): JSX.Element {
  const [data, setData] = useState<StorageInventoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bucketState, setBucketState] = useState<CollectionPageState>(INITIAL_COLLECTION_STATE);
  const [kvState, setKvState] = useState<CollectionPageState>(INITIAL_COLLECTION_STATE);
  const [d1State, setD1State] = useState<CollectionPageState>(INITIAL_COLLECTION_STATE);

  function refetch() {
    fetchStorageInventory(bucketState, kvState, d1State)
      .then((res) => {
        // Any one of the three collections' requested page can independently
        // fall out of range (its own result set shrank between loads) while
        // genuinely having records — recover that collection to its true
        // last page rather than showing it as empty (FR-008).
        let needsRecovery = false;
        if (
          res.buckets.length === 0 && res.buckets_pagination.total > 0 &&
          bucketState.page > res.buckets_pagination.total_pages
        ) {
          setBucketState((s) => ({ ...s, page: res.buckets_pagination.total_pages }));
          needsRecovery = true;
        }
        if (
          res.kv_namespaces.length === 0 && res.kv_namespaces_pagination.total > 0 &&
          kvState.page > res.kv_namespaces_pagination.total_pages
        ) {
          setKvState((s) => ({ ...s, page: res.kv_namespaces_pagination.total_pages }));
          needsRecovery = true;
        }
        if (
          res.d1_databases.length === 0 && res.d1_databases_pagination.total > 0 &&
          d1State.page > res.d1_databases_pagination.total_pages
        ) {
          setD1State((s) => ({ ...s, page: res.d1_databases_pagination.total_pages }));
          needsRecovery = true;
        }
        if (needsRecovery) return;
        setData(res);
      })
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "failed to load storage inventory")
      );
  }

  useEffect(() => {
    refetch();
  }, [bucketState, kvState, d1State]);

  const rescan = useRescan("/api/storage/evaluate", refetch);

  if (error) {
    return <p style={{ color: "var(--status-critical-fg)" }}>{error}</p>;
  }

  const bucketRows: FindingsTableRow<BucketFinding>[] | null = data
    ? data.buckets.map((b) => ({
      id: b.bucket_name,
      status: b.status,
      staleSince: b.stale_since,
      data: b,
    }))
    : null;
  const kvRows: FindingsTableRow<KvFinding>[] | null = data
    ? data.kv_namespaces.map((k) => ({
      id: k.namespace_id,
      status: k.status,
      staleSince: k.stale_since,
      data: k,
    }))
    : null;
  const d1Rows: FindingsTableRow<D1Finding>[] | null = data
    ? data.d1_databases.map((d) => ({
      id: d.database_uuid,
      status: d.status,
      staleSince: d.stale_since,
      data: d,
    }))
    : null;

  // FR-013's single most urgent finding across all three sections is now
  // computed server-side (worker/modules/storage/routes.ts), across each
  // collection's whole result set — not just whichever page happens to be
  // loaded — so pagination can't hide it.
  const criticalFinding = data?.critical_finding ?? null;

  function makeSortHandler(
    setState: (updater: (s: CollectionPageState) => CollectionPageState) => void,
  ) {
    return (key: string) => {
      setState((s) => ({
        page: 1,
        sortKey: key,
        sortDir: s.sortKey === key ? (s.sortDir === 1 ? -1 : 1) : 1,
      }));
    };
  }

  function makePagination(
    envelope: PaginationEnvelope | undefined,
    state: CollectionPageState,
    setState: (updater: (s: CollectionPageState) => CollectionPageState) => void,
  ): FindingsTablePagination | undefined {
    if (!envelope) return undefined;
    return {
      page: envelope.page,
      pageSize: envelope.page_size,
      total: envelope.total,
      onPageChange: (page) => setState((s) => ({ ...s, page })),
      sortKey: state.sortKey,
      sortDir: state.sortDir,
      onSortChange: makeSortHandler(setState),
    };
  }

  const bucketPagination = makePagination(data?.buckets_pagination, bucketState, setBucketState);
  const kvPagination = makePagination(data?.kv_namespaces_pagination, kvState, setKvState);
  const d1Pagination = makePagination(data?.d1_databases_pagination, d1State, setD1State);

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <h1
          style={{
            fontFamily: "var(--font-sans)",
            fontSize: "var(--text-display-size)",
            fontWeight: "var(--text-display-weight)" as unknown as number,
            letterSpacing: "var(--text-display-ls)",
            margin: "0 0 8px",
          }}
        >
          Storage
        </h1>
        <RescanButton pending={rescan.pending} error={rescan.error} onClick={rescan.trigger} />
      </div>
      {data && (
        <p style={{ color: "var(--fg-faint)", fontSize: "var(--text-meta-size)", marginTop: 0 }}>
          {data.total_resources} resource{data.total_resources === 1 ? "" : "s"} ·{" "}
          {data.total_exposed} publicly exposed · run {data.run_id}
        </p>
      )}
      {data && <LastRunNotice lastRun={data.last_run} evaluatedAt={data.evaluated_at} />}

      {criticalFinding && (
        <AlertBanner
          scope="module"
          finding={{
            severity: "critical",
            title: criticalFinding.title,
            target: criticalFinding.target,
            description: criticalFinding.reason,
          }}
        />
      )}

      <TabStrip
        tabs={[
          {
            key: "buckets",
            label: "R2 buckets",
            content: (
              <FindingsTable
                columns={BUCKET_COLUMNS}
                rows={bucketRows}
                loadingLabel="Loading R2 buckets…"
                emptyState={{
                  heading: "No R2 buckets",
                  description: "This account has no R2 buckets.",
                }}
                pagination={bucketPagination}
                statusLabel="Exposure"
                statusBadgeLabel={bucketExposureLabel}
              />
            ),
          },
          {
            key: "kv",
            label: "KV namespaces",
            content: (
              <FindingsTable
                columns={KV_COLUMNS}
                rows={kvRows}
                loadingLabel="Loading KV namespaces…"
                emptyState={{
                  heading: "No KV namespaces",
                  description: "This account has no KV namespaces.",
                }}
                pagination={kvPagination}
                statusLabel="Exposure"
                statusBadgeLabel={bindingExposureLabel}
              />
            ),
          },
          {
            key: "d1",
            label: "D1 databases",
            content: (
              <FindingsTable
                columns={D1_COLUMNS}
                rows={d1Rows}
                loadingLabel="Loading D1 databases…"
                emptyState={{
                  heading: "No D1 databases",
                  description: "This account has no D1 databases.",
                }}
                pagination={d1Pagination}
                statusLabel="Exposure"
                statusBadgeLabel={bindingExposureLabel}
              />
            ),
          },
        ]}
      />
    </div>
  );
}
