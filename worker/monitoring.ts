import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions } from "@sentry/cloudflare";
import type { Context } from "hono";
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

export function monitoringOptions(release: string): CloudflareOptions {
  return {
    dsn: FLIGHTDECK_DSN,
    environment: "production",
    release,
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
