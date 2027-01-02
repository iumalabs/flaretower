import { Hono } from "hono";
import { queryAlertRows } from "../../state/legacy-alerts.ts";
import { requireRole } from "../../auth/access-jwt.ts";
import { type PageQuery, paginateArray, PaginationParamError } from "../../pagination.ts";
import { buildPagesInventory } from "./inventory.ts";
import {
  evaluateCustomDomains,
  evaluateDeployments,
  evaluateDomainAccesses,
  evaluateSubdomainExposures,
} from "./evaluate.ts";
import { recordRun, type RunOutcome } from "../../state/record-run.ts";
import {
  type LastRun,
  latestNonFailedRun,
  readStaleEntities,
  staleOverlay,
} from "../../state/reads.ts";
import { findAuditSource } from "../audit/sources.ts";

const SUBDOMAIN_SOURCE = findAuditSource("pages", "subdomain")!;
const DEPLOYMENT_SOURCE = findAuditSource("pages", "deployment")!;
const DOMAIN_SOURCE = findAuditSource("pages", "domain")!;
import type {
  DeploymentEvaluation,
  DomainAccessEvaluation,
  DomainEvaluation,
  SubdomainEvaluation,
} from "./types.ts";

interface Env {
  DB: D1Database;
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
}

// Custom domain names aren't unique account-wide, so domains are keyed by project + domain.
function domainKey(projectName: string, domainName: string): string {
  return `${projectName}::${domainName}`;
}

export const pagesRoutes = new Hono<{ Bindings: Env }>();

// Shared by POST /evaluate (interactive) and the scheduled handler —
// constitution Principle III.
export async function runPagesEvaluation(
  env: Env,
  trigger: "interactive" | "scheduled",
): Promise<
  {
    runId: string;
    evaluatedAt: string;
    domainResults: DomainEvaluation[];
    domainAccessResults: DomainAccessEvaluation[];
    subdomainResults: SubdomainEvaluation[];
    deploymentResults: DeploymentEvaluation[];
    outcome: RunOutcome | null;
    newAlertCount: number;
    resolvedAlertCount: number;
  }
> {
  const creds = { accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_API_TOKEN };
  const [
    { projects, accessApplications },
  ] = await Promise.all([
    buildPagesInventory(creds),
  ]);

  const domainResults = evaluateCustomDomains(projects);
  const domainAccessResults = evaluateDomainAccesses(projects, accessApplications);
  const subdomainResults = evaluateSubdomainExposures(projects, accessApplications);
  const deploymentResults = evaluateDeployments(projects);

  const runId = crypto.randomUUID();
  const evaluatedAt = new Date().toISOString();

  // Merged into the same pages_domain_findings row rather than a separate
  // table (issue #457) — same (project_name, domain_name) identity as
  // domainResults, just two independent findings about the same domain.
  const domainAccessByKey = new Map(
    domainAccessResults.map((a) => [domainKey(a.projectName, a.domainName), a]),
  );

  const domainStatements = domainResults.map((d) => {
    const access = domainAccessByKey.get(domainKey(d.projectName, d.domainName));
    return env.DB.prepare(
      `INSERT INTO pages_domain_findings
         (id, project_name, domain_name, status, reason, evaluated_at, run_id, run_trigger,
          access_status, access_reason, covering_app_id, covering_app_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      d.projectName,
      d.domainName,
      d.status,
      d.reason,
      evaluatedAt,
      runId,
      trigger,
      access?.status ?? null,
      access?.reason ?? null,
      access?.coveringAppId ?? null,
      access?.coveringAppName ?? null,
    );
  });

  const subdomainStatements = subdomainResults.map((s) =>
    env.DB.prepare(
      `INSERT INTO pages_subdomain_findings (id, project_name, subdomain, status, reason, evaluated_at, run_id, run_trigger, production_branch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      s.projectName,
      s.subdomain,
      s.status,
      s.reason,
      evaluatedAt,
      runId,
      trigger,
      s.productionBranch,
    )
  );

  const deploymentStatements = deploymentResults.map((d) =>
    env.DB.prepare(
      `INSERT INTO pages_deployment_findings (id, project_name, deployment_id, status, reason, evaluated_at, run_id, run_trigger, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      d.projectName,
      d.deploymentId,
      d.status,
      d.reason,
      evaluatedAt,
      runId,
      trigger,
      d.createdAt,
    )
  );

  const statements = [...domainStatements, ...subdomainStatements, ...deploymentStatements];
  if (statements.length > 0) {
    await env.DB.batch(statements);
  }

  // specs/029-findings-state-model: known state and alerts come from the shared state module;
  // only evaluated statuses open, escalate or resolve an alert.
  const { outcome, openedAlertCount, resolvedAlertCount } = await recordRun(env.DB, {
    module: "pages",
    trigger,
    runId,
    evaluatedAt,
  });

  return {
    runId,
    evaluatedAt,
    domainResults,
    domainAccessResults,
    subdomainResults,
    deploymentResults,
    outcome,
    newAlertCount: openedAlertCount,
    resolvedAlertCount,
  };
}

pagesRoutes.post("/evaluate", async (c) => {
  const { runId } = await runPagesEvaluation(c.env, "interactive");
  return c.json({ run_id: runId }, 202);
});

interface DomainFindingRow {
  project_name: string;
  domain_name: string;
  status: string;
  reason: string;
  // issue #457 — nullable: rows written before migration 0015 have none.
  access_status: string | null;
  access_reason: string | null;
  covering_app_id: string | null;
  // issue #466 — nullable: rows written before migration 0016 have none.
  covering_app_name: string | null;
}

interface SubdomainFindingRow {
  project_name: string;
  subdomain: string;
  status: string;
  reason: string;
  production_branch: string | null;
}

interface DeploymentFindingRow {
  project_name: string;
  deployment_id: string | null;
  status: string;
  reason: string;
  created_at: string | null;
}

// specs/015-pages-dashboard research.md §2 — the first *active* (safe)
// domain among a project's already-evaluated custom domains, or null
// ("none") if it has zero active domains. A project can have more than
// one; the table shows exactly one, this is a display simplification, not
// a claim it's the project's only domain (spec.md Edge Cases).
export function deriveProductionDomain(domains: readonly DomainFindingRow[]): string | null {
  return domains.find((d) => d.status === "safe")?.domain_name ?? null;
}

// issue #457 — the same domain deriveProductionDomain picks, so the
// header's "Production domain" and this Access status always describe
// the identical hostname, never two different domains from the same
// project.
export function deriveProductionDomainAccess(
  domains: readonly DomainFindingRow[],
): {
  status: string | null;
  reason: string | null;
  covering_app_id: string | null;
  covering_app_name: string | null;
} | null {
  const production = domains.find((d) => d.status === "safe");
  if (!production) return null;
  return {
    status: production.access_status,
    reason: production.access_reason,
    covering_app_id: production.covering_app_id,
    covering_app_name: production.covering_app_name,
  };
}

interface ProjectRowOut {
  project_name: string;
  production_domain: string | null;
  production_domain_access: {
    status: string | null;
    reason: string | null;
    covering_app_id: string | null;
    covering_app_name: string | null;
  } | null;
  production_branch: string | null;
  last_build_status: string | null;
  last_build_reason: string | null;
  last_build_created_at: string | null;
  health_status: string;
  health_reason: string;
  // specs/029 FR-009: stale_since is set where the status shown is the known one of a row the
  // shown run could not evaluate.
  subdomain: { subdomain: string; status: string; reason: string; stale_since?: string | null };
  deployment: {
    deployment_id: string | null;
    status: string;
    reason: string;
    stale_since?: string | null;
  } | null;
  domains: Array<
    {
      domain_name: string;
      status: string;
      reason: string;
      stale_since?: string | null;
      access_status: string | null;
      access_reason: string | null;
      covering_app_id: string | null;
      covering_app_name: string | null;
    }
  >;
}

const PROJECT_SORT: Record<string, (r: ProjectRowOut) => string | number> = {
  project: (r) => r.project_name,
  domain: (r) => r.production_domain ?? "",
  branch: (r) => r.production_branch ?? "",
};

// Pure — same extraction rationale as every other paginated module.
export function buildPagesInventoryResponse(
  projects: ProjectRowOut[],
  runId: string | null,
  evaluatedAt: string | null,
  query: PageQuery,
  lastRun: LastRun | null = null,
) {
  const page = paginateArray(projects, query, PROJECT_SORT, "project");
  // Computed across the whole list, not just the paginated page — same
  // pagination-must-not-hide-a-critical-row fix as every prior module.
  const criticalProject = projects.find((p) => p.health_status === "critical") ?? null;

  return {
    run_id: runId,
    evaluated_at: evaluatedAt,
    last_run: lastRun,
    critical_finding: criticalProject
      ? { project_name: criticalProject.project_name, reason: criticalProject.health_reason }
      : null,
    projects: page.items,
    projects_pagination: page.pagination,
  };
}

// Every project always produces exactly one pages_subdomain_findings row
// per run (data-model.md), even a project with zero custom domains — the
// most reliable table to source "did a run happen" from.
pagesRoutes.get("/inventory", async (c) => {
  const query: PageQuery = {
    page: c.req.query("page"),
    page_size: c.req.query("page_size"),
    sort_key: c.req.query("sort_key"),
    sort_dir: c.req.query("sort_dir"),
  };

  // specs/029 US2: the latest run not recorded as failed, with stale rows showing their known status.
  const [{ data: latest, last_run }, staleSubdomains, staleDeployments, staleDomains] =
    await Promise
      .all([
        latestNonFailedRun(c.env.DB, "pages", SUBDOMAIN_SOURCE.findingsTable),
        readStaleEntities(c.env.DB, SUBDOMAIN_SOURCE),
        readStaleEntities(c.env.DB, DEPLOYMENT_SOURCE),
        readStaleEntities(c.env.DB, DOMAIN_SOURCE),
      ]);

  try {
    if (!latest) {
      return c.json(buildPagesInventoryResponse([], null, null, query, last_run));
    }

    const [subdomainResult, deploymentResult, domainResult] = await Promise.all([
      c.env.DB.prepare(
        `SELECT project_name, subdomain, status, reason, production_branch FROM pages_subdomain_findings WHERE run_id = ? ORDER BY project_name`,
      ).bind(latest.run_id).all<SubdomainFindingRow & Record<string, unknown>>(),
      c.env.DB.prepare(
        `SELECT project_name, deployment_id, status, reason, created_at FROM pages_deployment_findings WHERE run_id = ?`,
      ).bind(latest.run_id).all<DeploymentFindingRow & Record<string, unknown>>(),
      c.env.DB.prepare(
        `SELECT project_name, domain_name, status, reason, access_status, access_reason, covering_app_id, covering_app_name
           FROM pages_domain_findings WHERE run_id = ? ORDER BY domain_name`,
      ).bind(latest.run_id).all<DomainFindingRow & Record<string, unknown>>(),
    ]);
    const subdomainRows = staleOverlay(SUBDOMAIN_SOURCE, subdomainResult.results, staleSubdomains);
    const deploymentRows = staleOverlay(
      DEPLOYMENT_SOURCE,
      deploymentResult.results,
      staleDeployments,
    );
    const domainRows = staleOverlay(DOMAIN_SOURCE, domainResult.results, staleDomains);

    const deploymentByProject = new Map(deploymentRows.map((d) => [d.project_name, d]));
    const domainsByProject = new Map<string, typeof domainRows>();
    for (const row of domainRows) {
      const existing = domainsByProject.get(row.project_name) ?? [];
      existing.push(row);
      domainsByProject.set(row.project_name, existing);
    }

    const projects: ProjectRowOut[] = subdomainRows.map((s) => {
      const deployment = deploymentByProject.get(s.project_name) ?? null;
      const domains = domainsByProject.get(s.project_name) ?? [];
      return {
        project_name: s.project_name,
        // New top-level convenience fields (contracts/api.md,
        // data-model.md's PagesProjectRow) — additive alongside the
        // existing subdomain/deployment/domains objects below, unchanged.
        production_domain: deriveProductionDomain(domains),
        production_domain_access: deriveProductionDomainAccess(domains),
        production_branch: s.production_branch,
        last_build_status: deployment?.status ?? null,
        last_build_reason: deployment?.reason ?? null,
        last_build_created_at: deployment?.created_at ?? null,
        health_status: s.status,
        health_reason: s.reason,
        subdomain: {
          subdomain: s.subdomain,
          status: s.status,
          reason: s.reason,
          stale_since: s.stale_since,
        },
        deployment: deployment && {
          deployment_id: deployment.deployment_id,
          status: deployment.status,
          reason: deployment.reason,
          stale_since: deployment.stale_since,
        },
        domains: domains.map((d) => ({
          domain_name: d.domain_name,
          status: d.status,
          reason: d.reason,
          stale_since: d.stale_since,
          access_status: d.access_status,
          access_reason: d.access_reason,
          covering_app_id: d.covering_app_id,
          covering_app_name: d.covering_app_name,
        })),
      };
    });

    return c.json(
      buildPagesInventoryResponse(projects, latest.run_id, latest.evaluated_at, query, last_run),
    );
  } catch (err) {
    if (err instanceof PaginationParamError) {
      return c.json({ error: err.message }, 400);
    }
    throw err;
  }
});

interface DomainAlertRow {
  id: string;
  project_name: string;
  domain_name: string;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

interface SubdomainAlertRow {
  id: string;
  project_name: string;
  subdomain: string;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

interface DeploymentAlertRow {
  id: string;
  project_name: string;
  deployment_id: string | null;
  previous_status: string | null;
  new_status: string;
  current_status: string | null;
  status_changed_at: string | null;
  detected_at: string;
  acknowledged_at: string | null;
}

// Merges all three alert tables at the API layer with a `kind`
// discriminator (contracts/api.md) — the tables stay separate in D1
// (data-model.md §3's rationale), combined only for this response.
pagesRoutes.get("/alerts", async (c) => {
  const [{ results: domainRows }, { results: subdomainRows }, { results: deploymentRows }] =
    await Promise.all([
      queryAlertRows<DomainAlertRow>(
        c.env.DB,
        `SELECT id, project_name, domain_name, previous_status, new_status, current_status, status_changed_at, detected_at, acknowledged_at
         FROM pages_domain_alerts WHERE acknowledged_at IS NULL AND resolved_at IS NULL ORDER BY detected_at DESC`,
      ),
      queryAlertRows<SubdomainAlertRow>(
        c.env.DB,
        `SELECT id, project_name, subdomain, previous_status, new_status, current_status, status_changed_at, detected_at, acknowledged_at
         FROM pages_subdomain_alerts WHERE acknowledged_at IS NULL AND resolved_at IS NULL ORDER BY detected_at DESC`,
      ),
      queryAlertRows<DeploymentAlertRow>(
        c.env.DB,
        `SELECT id, project_name, deployment_id, previous_status, new_status, current_status, status_changed_at, detected_at, acknowledged_at
         FROM pages_deployment_alerts WHERE acknowledged_at IS NULL AND resolved_at IS NULL ORDER BY detected_at DESC`,
      ),
    ]);

  return c.json({
    alerts: [
      ...domainRows.map((r) => ({
        id: r.id,
        kind: "domain" as const,
        project_name: r.project_name,
        domain_name: r.domain_name,
        previous_status: r.previous_status,
        new_status: r.new_status,
        current_status: r.current_status ?? r.new_status,
        status_changed_at: r.status_changed_at,
        detected_at: r.detected_at,
        acknowledged_at: r.acknowledged_at,
      })),
      ...subdomainRows.map((r) => ({
        id: r.id,
        kind: "subdomain" as const,
        project_name: r.project_name,
        subdomain: r.subdomain,
        previous_status: r.previous_status,
        new_status: r.new_status,
        current_status: r.current_status ?? r.new_status,
        status_changed_at: r.status_changed_at,
        detected_at: r.detected_at,
        acknowledged_at: r.acknowledged_at,
      })),
      ...deploymentRows.map((r) => ({
        id: r.id,
        kind: "deployment" as const,
        project_name: r.project_name,
        deployment_id: r.deployment_id,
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
  domain: "pages_domain_alerts",
  subdomain: "pages_subdomain_alerts",
  deployment: "pages_deployment_alerts",
};

// Not a Cloudflare account mutation (FR-014 scope boundary) — not written
// to audit_log, same as every prior module's equivalent endpoint.
pagesRoutes.post("/alerts/:kind/:id/acknowledge", requireRole("admin"), async (c) => {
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
