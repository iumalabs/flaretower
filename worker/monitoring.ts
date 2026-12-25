import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions } from "@sentry/cloudflare";
import type { Context } from "hono";
import manifest from "../.release-please-manifest.json" with { type: "json" };
import type { UnfinishedCheck } from "./modules/audit/unfinished.ts";
import { FLIGHTDECK_DSN } from "./flightdeck-dsn.ts";

type MonitoringEvent = Parameters<NonNullable<CloudflareOptions["beforeSend"]>>[0];

// Requests to this Worker carry Access tokens, and its own calls to Cloudflare carry an
// account-wide one (constitution Principle VIII). An event therefore keeps only the error, and the
// method and path of the request that caused it.
export function stripRequestData(event: MonitoringEvent): MonitoringEvent {
  const { method, url } = event.request ?? {};
  event.request = url ? { method, url: url.split(/[?#]/)[0] } : undefined;
  delete event.user;
  delete event.breadcrumbs;
  delete event.contexts?.culture;
  return event;
}

// Wrangler bundles the deployed Worker itself, so Vite's __APP_VERSION__ does not exist here: the
// environment comes from wrangler.jsonc and the version from the release manifest.
export function monitoringOptions(env: { ENVIRONMENT: string }): CloudflareOptions {
  return {
    dsn: FLIGHTDECK_DSN,
    enabled: env.ENVIRONMENT === "production",
    environment: "production",
    release: manifest["."],
    // Replaces the SDK's defaults, which also read headers, bodies, console output and outgoing
    // requests. Errors only: no tracing.
    defaultIntegrations: [
      Sentry.dedupeIntegration(),
      Sentry.functionToStringIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.requestDataIntegration({
        include: { cookies: false, data: false, headers: false, ip: false, query_string: false },
      }),
    ],
    maxBreadcrumbs: 0,
    // Since version 11 the SDK collects all of this unless it is told not to.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      graphQL: { document: false, variables: false },
    },
    // Keeps the events of reportUnfinishedChecks() as they were: a message, not an error.
    attachStacktrace: false,
    beforeSend: stripRequestData,
  };
}

// Hono turns exceptions into responses, so they never reach the SDK's own handler. The response is
// the one Hono gives by default.
export function reportApiError(err: Error, c: Context): Response {
  if ("getResponse" in err && typeof err.getResponse === "function") return err.getResponse();
  console.error(err);
  Sentry.captureException(err, { mechanism: { handled: false, type: "hono" } });
  return c.text("Internal Server Error", 500);
}

/** `job` names the audit, e.g. "dns scheduled run". */
export function reportJobFailure(job: string, err: unknown): void {
  console.error(`${job} failed: ${err instanceof Error ? err.message : String(err)}`);
  Sentry.captureException(err, { tags: { job } });
}

// Grouped by module and the kinds of check affected: the same trouble stays one issue however often
// it repeats, and another check failing in that module opens a new one.
export function reportUnfinishedChecks(module: string, checks: readonly UnfinishedCheck[]): void {
  if (checks.length === 0) return;
  const details = checks.map(({ kind, count, reason }) => `${kind} (${count}): ${reason}`);
  const message = `${module} audit could not complete some checks. ${details.join("; ")}`;
  console.error(message);
  Sentry.captureMessage(message, {
    level: "warning",
    fingerprint: ["unfinished-checks", module, ...checks.map(({ kind }) => kind)],
    tags: { job: `${module} scheduled run` },
  });
}
