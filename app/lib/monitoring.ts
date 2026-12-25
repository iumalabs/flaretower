import * as Sentry from "@sentry/react";
import { FLIGHTDECK_DSN } from "../../worker/flightdeck-dsn.ts";

// Options of the browser SDK. FlightDeck speaks the Sentry protocol as version 10 of the SDK sent
// it, so the defaults that version 11 changed are set back here.
export function browserMonitoringOptions(release: string): Sentry.BrowserOptions {
  return {
    dsn: FLIGHTDECK_DSN,
    environment: "production",
    release,
    integrations: [
      Sentry.browserTracingIntegration(),
      // A session per navigation, as FlightDeck's release health has counted them so far.
      Sentry.browserSessionIntegration({ lifecycle: "route" }),
    ],
    tracesSampleRate: 0.2,
    // One "transaction" per trace. FlightDeck skips streamed spans without an error.
    traceLifecycle: "static",
    // Since version 11 the SDK collects all of this unless it is told not to.
    dataCollection: {
      userInfo: false,
      cookies: false,
      // The browser's name and the previous page, both without a query string.
      httpHeaders: { request: { allow: ["user-agent", "referer"] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      graphQL: { document: false, variables: false },
    },
  };
}
