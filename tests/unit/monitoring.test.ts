import { assertEquals, assertStringIncludes } from "@std/assert";
import { withSentry } from "@sentry/cloudflare";
import { Hono } from "hono";
import manifest from "../../.release-please-manifest.json" with { type: "json" };
import {
  monitoringOptions,
  reportApiError,
  reportJobFailure,
  reportUnfinishedChecks,
} from "../../worker/monitoring.ts";

const SECRETS = [
  "access-jwt",
  "session-cookie",
  "query-secret",
  "body-secret",
  "person@example.com",
];

// Runs a handler under the production options, with delivery replaced by a list.
async function collect(
  use: (worker: ExportedHandler, ctx: ExecutionContext) => Promise<void>,
  ENVIRONMENT = "production",
) {
  // The SDK keeps one client per isolate, with the options and transport of the first test.
  delete (globalThis as { __SENTRY_CLOUDFLARE_CLIENT__?: unknown }).__SENTRY_CLOUDFLARE_CLIENT__;
  const sent: string[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;

  const app = new Hono();
  app.onError(reportApiError);
  app.post("/api/boom", () => {
    throw new Error("database is gone");
  });
  app.get("/api/unfinished", (c) => {
    reportUnfinishedChecks("dns", []);
    reportUnfinishedChecks("security", [
      { kind: "waf", count: 8, reason: "returned HTTP 403" },
      { kind: "min_tls", count: 1, reason: "returned HTTP 500" },
    ]);
    return c.text("ok");
  });
  app.get("/api/ok", (c) => c.text("ok"));

  const worker = withSentry(
    () => ({
      ...monitoringOptions({ ENVIRONMENT }),
      transport: () => ({
        send: (envelope: unknown) => {
          sent.push(JSON.stringify(envelope));
          return Promise.resolve({});
        },
        flush: () => Promise.resolve(true),
      }),
    }),
    {
      fetch: (request: Request, env: unknown, context: ExecutionContext) =>
        app.fetch(request, env as object, context),
      scheduled(_controller: ScheduledController, _env: unknown, context: ExecutionContext) {
        context.waitUntil(
          Promise.reject(new Error("zone list unavailable"))
            .catch((err: unknown) => reportJobFailure("dns scheduled run", err)),
        );
      },
    } as ExportedHandler,
  );

  const realError = console.error;
  console.error = () => {};
  try {
    await use(worker, ctx);
    // Reporting itself adds to the list, so wait until it stops growing.
    for (let i = 0; i < pending.length; i++) await pending[i];
  } finally {
    console.error = realError;
  }
  return sent;
}

Deno.test("an API error is reported without credentials, body or query, and answers 500", async () => {
  const sent = await collect(async (worker, ctx) => {
    const request = new Request("https://flaretower.example/api/boom?key=query-secret", {
      method: "POST",
      headers: {
        "Cf-Access-Jwt-Assertion": "access-jwt",
        "Cf-Access-Authenticated-User-Email": "person@example.com",
        Cookie: "CF_Authorization=session-cookie",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ value: "body-secret" }),
    });
    const res = await worker.fetch!(request as never, {}, ctx);
    assertEquals(res.status, 500);
    assertEquals(await res.text(), "Internal Server Error");
  });
  assertEquals(sent.length, 1);
  assertStringIncludes(sent[0], "database is gone");
  assertStringIncludes(sent[0], "https://flaretower.example/api/boom");
  assertStringIncludes(sent[0], `"release":"${manifest["."]}"`);
  for (const secret of SECRETS) assertEquals(sent[0].includes(secret), false, secret);
});

Deno.test("a successful request reports nothing", async () => {
  const sent = await collect(async (worker, ctx) => {
    const res = await worker.fetch!(new Request("https://x.example/api/ok") as never, {}, ctx);
    assertEquals(await res.text(), "ok");
  });
  assertEquals(sent, []);
});

Deno.test("a failed scheduled audit is reported under its name", async () => {
  const sent = await collect(async (worker, ctx) => {
    const controller = { cron: "0 * * * *", scheduledTime: 0, noRetry: () => {} };
    await worker.scheduled!(controller, {}, ctx);
  });
  assertEquals(sent.length, 1);
  assertStringIncludes(sent[0], "zone list unavailable");
  assertStringIncludes(sent[0], "dns scheduled run");
});

Deno.test("nothing is reported outside production", async () => {
  const sent = await collect(async (worker, ctx) => {
    const request = new Request("https://x.example/api/boom", { method: "POST" });
    assertEquals((await worker.fetch!(request as never, {}, ctx)).status, 500);
  }, "preview");
  assertEquals(sent, []);
});

Deno.test("unfinished checks are reported once per module, grouped by the checks affected", async () => {
  const sent = await collect(async (worker, ctx) => {
    await worker.fetch!(new Request("https://x.example/api/unfinished") as never, {}, ctx);
  });
  assertEquals(sent.length, 1);
  assertStringIncludes(sent[0], "waf (8): returned HTTP 403; min_tls (1): returned HTTP 500");
  assertStringIncludes(sent[0], `"fingerprint":["unfinished-checks","security","waf","min_tls"]`);
});
