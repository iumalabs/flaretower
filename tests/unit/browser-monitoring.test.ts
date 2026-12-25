import { assertEquals } from "@std/assert";
import * as Sentry from "@sentry/react";
import { browserMonitoringOptions } from "../../app/lib/monitoring.ts";

const options = browserMonitoringOptions("1.2.3");

// The types of the envelope items that one trace produces, with delivery replaced by a list.
async function sentItemTypes(overrides: Partial<Sentry.BrowserOptions> = {}): Promise<string[]> {
  const types: string[] = [];
  Sentry.init({
    ...options,
    // The page integrations need a real browser.
    defaultIntegrations: false,
    integrations: [],
    tracesSampleRate: 1,
    ...overrides,
    transport: () => ({
      send: (envelope) => {
        for (const [header] of envelope[1]) types.push(header.type);
        return Promise.resolve({});
      },
      flush: () => Promise.resolve(true),
    }),
  });
  Sentry.startSpan({ name: "page" }, () => Sentry.startSpan({ name: "child" }, () => {}));
  await Sentry.close(1000);
  return types;
}

Deno.test("a trace is sent as a transaction, the only form FlightDeck reads", async () => {
  assertEquals(await sentItemTypes(), ["transaction"]);
});

Deno.test("the SDK's own default would send streamed spans", async () => {
  assertEquals(await sentItemTypes({ traceLifecycle: "stream" }), ["span"]);
});

Deno.test("nothing about the user or the content of requests is collected", () => {
  assertEquals(options.dataCollection, {
    userInfo: false,
    cookies: false,
    httpHeaders: { request: { allow: ["user-agent", "referer"] }, response: false },
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    queues: false,
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    graphQL: { document: false, variables: false },
  });
});
