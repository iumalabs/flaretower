import { assertEquals } from "@std/assert";
import { Hono } from "hono";
import { dnsRoutes, runDnsEvaluation } from "../../worker/modules/dns/routes.ts";

import { createTestDb } from "./helpers/sqlite-d1.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// runDnsEvaluation calls buildDnsInventory/listDanglingInsights without an
// injected fetchImpl, so it always goes through the ambient global fetch —
// this test stubs that directly and restores it afterwards.
function withMockFetch<T>(handlers: Array<[string, () => Response]>, fn: () => Promise<T>) {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(url).pathname;
    for (const [suffix, handler] of handlers) {
      if (pathname.endsWith(suffix)) return Promise.resolve(handler());
    }
    return Promise.reject(new Error(`Unhandled mock fetch call: ${url}`));
  }) as typeof fetch;

  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

Deno.test("GET /inventory - a zone with zero DNS records still appears, with an empty record list (T026)", async () => {
  const db = createTestDb().asD1();
  const env = { DB: db, CF_ACCOUNT_ID: "acct-1", CF_API_TOKEN: "fake-token" };

  await withMockFetch(
    [
      ["/zones", () =>
        jsonResponse({
          success: true,
          result: [
            { id: "zone-1", name: "full.example.com" },
            { id: "zone-2", name: "empty.example.com" },
          ],
          errors: [],
        })],
      ["/zones/zone-1/dns_records", () =>
        jsonResponse({
          success: true,
          result: [
            {
              name: "www.full.example.com",
              type: "A",
              content: "203.0.113.1",
              proxiable: true,
              proxied: true,
            },
          ],
          errors: [],
        })],
      ["/zones/zone-2/dns_records", () => jsonResponse({ success: true, result: [], errors: [] })],
      [
        "/security-center/insights",
        () => jsonResponse({ success: true, result: { issues: [] }, errors: [] }),
      ],
    ],
    () => runDnsEvaluation(env, "interactive"),
  );

  const app = new Hono<{ Bindings: { DB: D1Database } }>();
  app.route("/", dnsRoutes);
  const res = await app.request("/inventory", {}, { DB: db });

  assertEquals(res.status, 200);
  const body = await res.json() as {
    zone_summaries: { zone_name: string; record_count: number }[];
    selected_zone: string;
    records: unknown[];
  };

  // Exact-equality membership checks, not substring matching — phrased as
  // `.some((name) => name === ...)` rather than `Array.includes(...)` so
  // CodeQL's js/incomplete-url-substring-sanitization heuristic (tuned for
  // `someUrl.includes("host")`-style checks, which this isn't) doesn't
  // flag a domain-shaped string literal as a false positive.
  const zoneNames = body.zone_summaries.map((z) => z.zone_name);
  assertEquals(zoneNames.some((name) => name === "full.example.com"), true);
  // This is the bug T026 fixes: previously an empty zone contributed zero
  // dns_findings rows, so it was entirely absent here rather than present
  // with record_count: 0.
  assertEquals(zoneNames.some((name) => name === "empty.example.com"), true);

  const emptySummary = body.zone_summaries.find((z) => z.zone_name === "empty.example.com");
  assertEquals(emptySummary?.record_count, 0);

  const fullSummary = body.zone_summaries.find((z) => z.zone_name === "full.example.com");
  assertEquals(fullSummary?.record_count, 1);

  // Default selection is alphabetically first ("empty.example.com" < "full...").
  assertEquals(body.selected_zone, "empty.example.com");
  assertEquals(body.records, []);
});

Deno.test("GET /inventory - the zone query param selects which zone's records are returned/paginated", async () => {
  const db = createTestDb().asD1();
  const env = { DB: db, CF_ACCOUNT_ID: "acct-1", CF_API_TOKEN: "fake-token" };

  await withMockFetch(
    [
      ["/zones", () =>
        jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "full.example.com" }],
          errors: [],
        })],
      ["/zones/zone-1/dns_records", () =>
        jsonResponse({
          success: true,
          result: [
            {
              name: "a.full.example.com",
              type: "A",
              content: "1.1.1.1",
              proxiable: true,
              proxied: true,
            },
            {
              name: "b.full.example.com",
              type: "A",
              content: "2.2.2.2",
              proxiable: true,
              proxied: false,
            },
          ],
          errors: [],
        })],
      [
        "/security-center/insights",
        () => jsonResponse({ success: true, result: { issues: [] }, errors: [] }),
      ],
    ],
    () => runDnsEvaluation(env, "interactive"),
  );

  const app = new Hono<{ Bindings: { DB: D1Database } }>();
  app.route("/", dnsRoutes);
  const res = await app.request("/inventory?zone=full.example.com&sort_key=name&page_size=1", {}, {
    DB: db,
  });

  assertEquals(res.status, 200);
  const body = await res.json() as {
    total_records: number;
    selected_zone: string;
    records: Array<{ record_name: string }>;
    records_pagination: { page: number; page_size: number; total: number; total_pages: number };
  };

  assertEquals(body.total_records, 2);
  assertEquals(body.selected_zone, "full.example.com");
  assertEquals(body.records.length, 1);
  assertEquals(body.records[0].record_name, "a.full.example.com");
  assertEquals(body.records_pagination, { page: 1, page_size: 1, total: 2, total_pages: 2 });
});

Deno.test("GET /inventory - issue #504: status_counts reflects the whole zone, not just the current page", async () => {
  const db = createTestDb().asD1();
  const env = { DB: db, CF_ACCOUNT_ID: "acct-1", CF_API_TOKEN: "fake-token" };

  await withMockFetch(
    [
      ["/zones", () =>
        jsonResponse({
          success: true,
          result: [{ id: "zone-1", name: "full.example.com" }],
          errors: [],
        })],
      ["/zones/zone-1/dns_records", () =>
        jsonResponse({
          success: true,
          result: [
            {
              name: "safe.full.example.com",
              type: "A",
              content: "1.1.1.1",
              proxiable: true,
              proxied: true,
            },
            {
              name: "warning.full.example.com",
              type: "A",
              content: "2.2.2.2",
              proxiable: true,
              proxied: false,
            },
          ],
          errors: [],
        })],
      [
        "/security-center/insights",
        () => jsonResponse({ success: true, result: { issues: [] }, errors: [] }),
      ],
    ],
    () => runDnsEvaluation(env, "interactive"),
  );

  const app = new Hono<{ Bindings: { DB: D1Database } }>();
  app.route("/", dnsRoutes);
  // page_size=1 forces pagination — `records` on this page is just 1 row,
  // but status_counts must still reflect both of the zone's real records.
  const res = await app.request("/inventory?zone=full.example.com&sort_key=name&page_size=1", {}, {
    DB: db,
  });

  assertEquals(res.status, 200);
  const body = await res.json() as {
    records: unknown[];
    status_counts: Record<string, number>;
  };

  assertEquals(body.records.length, 1);
  assertEquals(body.status_counts, { critical: 0, warning: 1, safe: 1, not_evaluated: 0 });
});

Deno.test("GET /inventory - an invalid page_size returns 400, not a silent fallback", async () => {
  const db = createTestDb().asD1();
  const app = new Hono<{ Bindings: { DB: D1Database } }>();
  app.route("/", dnsRoutes);
  const res = await app.request("/inventory?page_size=0", {}, { DB: db });
  assertEquals(res.status, 400);
});

// A separate, minimal mock focused only on dns_alerts' SELECT/UPDATE shape
// (POST /alerts/:id/acknowledge) — the mock above is purpose-built for
// GET /inventory's dns_findings queries. Mirrors tests/unit/routes.test.ts's
// (workers-access-exposure) equivalent addition and
// tests/unit/audit-inbox.test.ts's fixed mock: bind()'s arg order differs
// between the SELECT (.bind(id)) and the UPDATE (.bind(acknowledgedAt, id)).
interface AlertRow {
  id: string;
  acknowledged_at: string | null;
}

function createAlertMockD1(alerts: AlertRow[]): D1Database {
  return {
    prepare(_sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...args: unknown[]) {
          bound = args;
          return statement;
        },
        first<T>() {
          const id = bound[0] as string;
          const row = alerts.find((a) => a.id === id);
          return Promise.resolve((row ?? null) as T | null);
        },
        run() {
          const [acknowledgedAt, id] = bound as [string, string];
          const row = alerts.find((a) => a.id === id);
          if (row) row.acknowledged_at = acknowledgedAt;
          return Promise.resolve({} as D1Result);
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

function appAsAdmin(db: D1Database) {
  const app = new Hono<
    { Bindings: { DB: D1Database }; Variables: { identity: { role: "admin" | "member" } } }
  >();
  app.use("*", async (c, next) => {
    c.set("identity", { role: "admin" });
    await next();
  });
  app.route("/", dnsRoutes);
  return (path: string, init?: RequestInit) => app.request(path, init, { DB: db });
}

Deno.test("POST /alerts/:id/acknowledge - acknowledges an unacknowledged alert and persists it", async () => {
  const alerts: AlertRow[] = [{ id: "a1", acknowledged_at: null }];
  const request = appAsAdmin(createAlertMockD1(alerts));

  const res = await request("/alerts/a1/acknowledge", { method: "POST" });

  assertEquals(res.status, 200);
  const body = await res.json() as { id: string; acknowledged_at: string };
  assertEquals(body.id, "a1");
  assertEquals(alerts[0].acknowledged_at, body.acknowledged_at);
});

Deno.test("POST /alerts/:id/acknowledge - idempotent on an already-acknowledged alert", async () => {
  const alerts: AlertRow[] = [{ id: "a1", acknowledged_at: "2026-08-09T00:00:00Z" }];
  const request = appAsAdmin(createAlertMockD1(alerts));

  const res = await request("/alerts/a1/acknowledge", { method: "POST" });

  assertEquals(res.status, 200);
  const body = await res.json() as { acknowledged_at: string };
  assertEquals(body.acknowledged_at, "2026-08-09T00:00:00Z");
});

Deno.test("POST /alerts/:id/acknowledge - 404 on an unknown id", async () => {
  const request = appAsAdmin(createAlertMockD1([]));
  const res = await request("/alerts/missing/acknowledge", { method: "POST" });
  assertEquals(res.status, 404);
});
