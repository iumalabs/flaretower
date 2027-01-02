// specs/029-findings-state-model T041 (US2, contracts/api.md "Module inventory routes"): every
// module inventory shows the latest run not recorded as failed, reports the module's latest run as
// `last_run`, and shows a not-evaluated row with a known status as that status with `stale_since`.
// Never-evaluated rows stay not_evaluated. On the real schema (tests/unit/helpers/sqlite-d1.ts).
import { assertEquals } from "@std/assert";
import { Hono } from "hono";
import { dnsRoutes } from "../../worker/modules/dns/routes.ts";
import { exposureRoutes } from "../../worker/modules/workers-access-exposure/routes.ts";
import { zeroTrustRoutes } from "../../worker/modules/zero-trust/routes.ts";
import { pagesRoutes } from "../../worker/modules/pages/routes.ts";
import { storageRoutes } from "../../worker/modules/storage/routes.ts";
import { securityRoutes } from "../../worker/modules/security/routes.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings, type SeedRow } from "./helpers/seed-findings.ts";

// Zero Trust and Security also fetch live panels; a failed fetch degrades them to null.
globalThis.fetch =
  (() => Promise.reject(new Error("network disabled in this unit test"))) as typeof fetch;

type Seed = [kind: string, rows: SeedRow[]][];

async function run(db: SqliteD1, module: string, n: number, seed: Seed) {
  const r = { runId: `${module}-${n}`, evaluatedAt: hour(n) };
  for (const [kind, rows] of seed) insertFindings(db, module, kind, r, rows);
  if (module === "zero-trust") {
    db.sqlite.prepare(
      `INSERT INTO zt_evaluation_runs (run_id, evaluated_at, run_trigger, app_count, token_count)
       VALUES (?, ?, 'scheduled', 0, 0)`,
    ).run(r.runId, r.evaluatedAt);
  }
  return await recordRun(db.asD1(), { module, trigger: "scheduled", ...r });
}

// deno-lint-ignore no-explicit-any
async function get(routes: Hono<any>, db: SqliteD1, path = "/inventory"): Promise<any> {
  const app = new Hono();
  app.route("/", routes);
  const res = await app.request(path, undefined, {
    DB: db.asD1(),
    CF_ACCOUNT_ID: "acct-1",
    CF_API_TOKEN: "tok",
  });
  assertEquals(res.status, 200);
  return await res.json();
}

// Three runs per module: X evaluated, then X not evaluated (Y never evaluated), then a failed run
// with only a failure marker. The inventory shows run 2, with X at its known status.
async function seedThreeRuns(
  db: SqliteD1,
  module: string,
  x: (status: SeedRow["status"]) => Seed,
  y: Seed,
  marker: Seed,
) {
  await run(db, module, 1, x("warning"));
  const second = await run(db, module, 2, [...x("not_evaluated"), ...y]);
  const third = await run(db, module, 3, marker);
  assertEquals([second.outcome, third.outcome], ["partial", "failed"]);
}

const LAST_RUN = (module: string) => ({
  run_id: `${module}-3`,
  evaluated_at: hour(3),
  outcome: "failed",
});

Deno.test("inventory: DNS", async () => {
  const db = createTestDb();
  const rec = (name: string, status: SeedRow["status"]): SeedRow => ({
    zone_name: "a.com",
    record_name: name,
    record_type: "A",
    content: "1",
    status,
  });
  await seedThreeRuns(db, "dns", (s) => [["record", [rec("x.a.com", s)]]], [[
    "record",
    [rec("y.a.com", "not_evaluated")],
  ]], [["record", [{
    zone_name: "(unavailable)",
    record_name: "(unavailable)",
    record_type: "(zone)",
    content: "",
    status: "not_evaluated",
  }]]]);
  const body = await get(dnsRoutes, db);
  assertEquals([body.run_id, body.evaluated_at], ["dns-2", hour(2)]);
  assertEquals(body.last_run, LAST_RUN("dns"));
  assertEquals(
    body.records.map((r: Record<string, unknown>) => [r.record_name, r.status, r.stale_since]),
    [["x.a.com", "warning", hour(2)], ["y.a.com", "not_evaluated", null]],
  );
  assertEquals(body.status_counts, { critical: 0, warning: 1, safe: 0, not_evaluated: 1 });
});

Deno.test("inventory: exposure", async () => {
  const db = createTestDb();
  const h = (hostname: string, status: SeedRow["status"]): SeedRow => ({
    hostname,
    worker_name: "w",
    status,
  });
  await seedThreeRuns(db, "exposure", (s) => [["hostname", [h("x.example.com", s)]]], [[
    "hostname",
    [h("y.example.com", "not_evaluated")],
  ]], [["hostname", [{
    hostname: "(unavailable)",
    worker_name: "(unavailable)",
    status: "not_evaluated",
  }]]]);
  const body = await get(exposureRoutes, db);
  assertEquals(body.run_id, "exposure-2");
  assertEquals(body.last_run, LAST_RUN("exposure"));
  assertEquals(
    body.workers[0].hostnames.map((
      r: Record<string, unknown>,
    ) => [r.hostname, r.status, r.stale_since]),
    [["x.example.com", "warning", hour(2)], ["y.example.com", "not_evaluated", null]],
  );
});

Deno.test("inventory: Zero Trust", async () => {
  const db = createTestDb();
  const a = (id: string, status: SeedRow["status"]): SeedRow => ({
    app_id: id,
    app_domain: `${id}.example.com`,
    status,
  });
  await seedThreeRuns(db, "zero-trust", (s) => [["application", [a("x", s)]]], [[
    "application",
    [a("y", "not_evaluated")],
  ]], [["application", [{
    app_id: "(unavailable)",
    app_domain: "(unavailable)",
    status: "not_evaluated",
  }]]]);
  const body = await get(zeroTrustRoutes, db);
  assertEquals(body.run_id, "zero-trust-2");
  assertEquals(body.last_run, LAST_RUN("zero-trust"));
  assertEquals(
    body.applications.map((r: Record<string, unknown>) => [r.app_id, r.status, r.stale_since]),
    [["x", "warning", hour(2)], ["y", "not_evaluated", null]],
  );
});

Deno.test("inventory: Pages", async () => {
  const db = createTestDb();
  const p = (name: string, status: SeedRow["status"]): SeedRow => ({
    project_name: name,
    subdomain: `${name}.pages.dev`,
    status,
  });
  await seedThreeRuns(db, "pages", (s) => [["subdomain", [p("x", s)]]], [[
    "subdomain",
    [p("y", "not_evaluated")],
  ]], [["subdomain", [p("(unavailable)", "not_evaluated")]]]);
  const body = await get(pagesRoutes, db);
  assertEquals(body.run_id, "pages-2");
  assertEquals(body.last_run, LAST_RUN("pages"));
  assertEquals(
    body.projects.map((r: Record<string, Record<string, unknown>>) => [
      r.project_name,
      r.health_status,
      r.subdomain.stale_since,
    ]),
    [["x", "warning", hour(2)], ["y", "not_evaluated", null]],
  );
});

Deno.test("inventory: Storage", async () => {
  const db = createTestDb();
  const b = (name: string, status: SeedRow["status"]): SeedRow => ({ bucket_name: name, status });
  await seedThreeRuns(db, "storage", (s) => [["r2_bucket", [b("x", s)]]], [[
    "r2_bucket",
    [b("y", "not_evaluated")],
  ]], [["r2_bucket", [b("(unavailable)", "not_evaluated")]]]);
  const body = await get(storageRoutes, db);
  assertEquals(body.run_id, "storage-2");
  assertEquals(body.last_run, LAST_RUN("storage"));
  assertEquals(
    body.buckets.map((r: Record<string, unknown>) => [r.bucket_name, r.status, r.stale_since]),
    [["x", "warning", hour(2)], ["y", "not_evaluated", null]],
  );
});

Deno.test("inventory: Security", async () => {
  const db = createTestDb();
  const z = (id: string, status: SeedRow["status"]): SeedRow => ({
    zone_id: id,
    zone_name: `${id}.com`,
    status,
  });
  await seedThreeRuns(db, "security", (s) => [["ssl_tls", [z("x", s)]], ["waf", [z("x", s)]]], [
    ["ssl_tls", [z("y", "not_evaluated")]],
  ], [["ssl_tls", [z("(unavailable)", "not_evaluated")]]]);
  const body = await get(securityRoutes, db);
  assertEquals(body.run_id, "security-2");
  assertEquals(body.last_run, LAST_RUN("security"));
  assertEquals(
    body.zones.map((r: Record<string, Record<string, unknown>>) => [
      r.zone_id,
      r.overall_status,
      r.ssl_tls.stale_since,
      r.waf?.status,
    ]),
    [["x", "warning", hour(2), "warning"], ["y", "not_evaluated", null, undefined]],
  );
});

Deno.test("inventory: before any recorded run, last_run is null and the latest findings show", async () => {
  const db = createTestDb();
  insertFindings(db, "dns", "record", { runId: "legacy", evaluatedAt: hour(1) }, [{
    zone_name: "a.com",
    record_name: "x.a.com",
    record_type: "A",
    content: "1",
    status: "safe",
  }]);
  const body = await get(dnsRoutes, db);
  assertEquals([body.run_id, body.last_run], ["legacy", null]);
  assertEquals(body.records[0].stale_since, null);
});
