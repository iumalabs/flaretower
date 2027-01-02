// specs/029-findings-state-model FR-003 / constitution Principle III: the interactive POST /evaluate
// path and the scheduled handler update known state and alerts identically, because both go
// through the module's one evaluation function and recordRun().
import { assertEquals, assertNotEquals } from "@std/assert";
import { Hono } from "hono";
import worker from "../../worker/index.ts";
import type { AccessIdentity } from "../../worker/auth/access-jwt.ts";
import { exposureRoutes } from "../../worker/modules/workers-access-exposure/routes.ts";
import { createTestDb, type SqliteD1 } from "./helpers/sqlite-d1.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const EXPOSURE_API: [string, () => Response][] = [
  ["/workers/scripts", () => json({ success: true, result: [{ id: "billing-api" }], errors: [] })],
  ["/workers/domains", () =>
    json({
      success: true,
      result: [{ hostname: "billing.example.com", service: "billing-api" }],
      errors: [],
    })],
  ["/workers/subdomain", () => json({ success: false, result: null, errors: [] }, 404)],
  ["/access/apps", () => json({ success: true, result: [], errors: [] })],
];

async function withExposureApi<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const originalError = console.error;
  const originalLog = console.log;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const handler = EXPOSURE_API.find(([suffix]) => new URL(url).pathname.endsWith(suffix));
    // Other modules' calls fail, as an outage would; only exposure is compared below.
    return handler ? Promise.resolve(handler[1]()) : Promise.reject(new Error("offline"));
  }) as typeof fetch;
  console.error = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
    console.error = originalError;
    console.log = originalLog;
  }
}

const exposureState = (db: SqliteD1) => ({
  state: db.rows(
    `SELECT entity_key, alert_key, identity_json, last_status, stale_since
     FROM entity_state WHERE source = 'exposure/hostname' ORDER BY entity_key`,
  ),
  alerts: db.rows(
    `SELECT hostname, previous_status, new_status, current_status, acknowledged_at, resolved_at
     FROM exposure_alerts ORDER BY hostname`,
  ),
  outcomes: db.rows(`SELECT outcome FROM audit_runs WHERE module = 'exposure'`),
});

// The real route as worker/index.ts mounts it, past accessAuth (tested in exposure-auth.test.ts).
const evaluateRoute = (env: never) => {
  const app = new Hono<{ Variables: { identity: AccessIdentity } }>();
  app.use("*", async (c, next) => {
    c.set("identity", { sub: "u1", email: "admin@example.com", role: "admin" });
    await next();
  });
  app.route("/api/exposure", exposureRoutes);
  return app.request("/api/exposure/evaluate", { method: "POST" }, env);
};

Deno.test("POST /evaluate and the scheduled handler produce the same state and alerts", async () => {
  const interactive = createTestDb();
  const scheduled = createTestDb();
  const env = (db: SqliteD1) =>
    ({
      DB: db.asD1(),
      CF_ACCOUNT_ID: "acct-1",
      CF_API_TOKEN: "token",
      ENVIRONMENT: "test",
    }) as never;

  await withExposureApi(async () => {
    const res = await evaluateRoute(env(interactive));
    assertEquals(res.status, 202);
    await worker.scheduled!(
      { cron: "0 * * * *", scheduledTime: 0, noRetry() {} },
      env(scheduled),
      { waitUntil() {}, passThroughOnException() {}, props: {} } as never,
    );
  });

  const a = exposureState(interactive);
  assertNotEquals(a.alerts.length, 0);
  assertEquals(exposureState(scheduled), a);
  const trigger = (db: SqliteD1) =>
    db.rows(`SELECT DISTINCT run_trigger FROM exposure_findings`).map((r) => r.run_trigger);
  assertEquals(trigger(interactive), ["interactive"]);
  assertEquals(trigger(scheduled), ["scheduled"]);
});
