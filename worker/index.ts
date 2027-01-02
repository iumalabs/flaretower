import { Hono } from "hono";
import { withSentry } from "@sentry/cloudflare";
import { accessAuth, type AccessIdentity } from "./auth/access-jwt.ts";
import { exposureRoutes, runEvaluation } from "./modules/workers-access-exposure/routes.ts";
import { workersDashboardRoutes } from "./modules/workers-dashboard/routes.ts";
import { dnsRoutes, runDnsEvaluation } from "./modules/dns/routes.ts";
import { runZeroTrustEvaluation, zeroTrustRoutes } from "./modules/zero-trust/routes.ts";
import { pagesRoutes, runPagesEvaluation } from "./modules/pages/routes.ts";
import { runStorageEvaluation, storageRoutes } from "./modules/storage/routes.ts";
import { runSecurityEvaluation, securityRoutes } from "./modules/security/routes.ts";
import { auditRoutes, runAuditDigest } from "./modules/audit/routes.ts";
import { identityRoutes } from "./modules/identity/routes.ts";
import { findUnfinishedChecks } from "./modules/audit/unfinished.ts";
import { markGone, pruneHistory } from "./state/retention.ts";
import {
  monitoringOptions,
  reportApiError,
  reportJobFailure,
  reportUnfinishedChecks,
} from "./monitoring.ts";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
  CF_ACCOUNT_ID: string;
  ENVIRONMENT: string;
  CF_API_TOKEN: string;
}

const app = new Hono<{ Bindings: Env; Variables: { identity: AccessIdentity } }>();

app.onError(reportApiError);

// Every /api/* route is gated by Access JWT validation (constitution
// Principle II) before it reaches any module's router.
app.use("/api/*", accessAuth);
app.route("/api/exposure", exposureRoutes);
// No evaluate/scheduled entry point (plan.md's Storage decision — this
// module is a live read on every request, not an evaluate-then-persist
// module like every module above/below it), so no waitUntil() call in
// scheduled() below.
app.route("/api/workers", workersDashboardRoutes);
app.route("/api/dns", dnsRoutes);
app.route("/api/zero-trust", zeroTrustRoutes);
app.route("/api/pages", pagesRoutes);
app.route("/api/storage", storageRoutes);
app.route("/api/security", securityRoutes);
app.route("/api/audit", auditRoutes);
app.route("/api/identity", identityRoutes);

const handler: ExportedHandler<Env> = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return app.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },

  // One shared Cron Trigger entry point drives every module's scheduled audit (constitution
  // Principle III): each job calls the same evaluation function its module's interactive
  // POST /evaluate route does. The handler waits for them itself rather than passing them to
  // ctx.waitUntil() (issue #546): the Sentry SDK closes 2 seconds after the handler returns, so a
  // later failure would never be reported, and Cloudflare cancels what is left after 30 seconds.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    // Failures are caught per job, so one module's Cloudflare API trouble doesn't stop another's.
    const run = async (job: string, evaluate: () => Promise<string>): Promise<void> => {
      try {
        console.log(`${job} (cron ${controller.cron}): ${await evaluate()}`);
      } catch (err) {
        reportJobFailure(job, err);
      }
    };
    const audit = (
      module: string,
      evaluate: (
        env: Env,
        trigger: "scheduled",
      ) => Promise<
        { runId: string; outcome: string | null; newAlertCount: number; resolvedAlertCount: number }
      >,
    ) =>
      run(`${module} scheduled run`, async () => {
        const { runId, outcome, newAlertCount, resolvedAlertCount } = await evaluate(
          env,
          "scheduled",
        );
        reportUnfinishedChecks(module, await findUnfinishedChecks(env.DB, module, runId));
        // specs/029 research.md §8: the run outcome (complete/partial/failed) in the log line.
        return `${runId} ${
          outcome ?? "state skipped"
        }, ${newAlertCount} new alert(s), ${resolvedAlertCount} resolved`;
      });

    await Promise.all([
      audit("exposure", runEvaluation),
      audit("dns", runDnsEvaluation),
      audit("zero-trust", runZeroTrustEvaluation),
      audit("pages", runPagesEvaluation),
      audit("storage", runStorageEvaluation),
      audit("security", runSecurityEvaluation),
    ]);
    // After the audits, which share one database with it.
    await run("audit digest", async () => {
      const { changeCount } = await runAuditDigest(env, "scheduled");
      return `${changeCount} change(s) in the last 24h`;
    });
    // specs/029 US4: after the digest, each on its own so a failure is reported and stops nothing
    // else. Entities are marked gone before their history is pruned.
    await run("entity retention", async () => {
      const { gone, closed } = await markGone(env.DB, new Date());
      return `${gone} entit(ies) gone, ${closed} alert(s) closed`;
    });
    await run("history retention", async () => {
      const { deleted, more } = await pruneHistory(env.DB, new Date());
      return `${deleted} row(s) older than 90 days removed${more ? ", more left" : ""}`;
    });
  },
};

export default withSentry(monitoringOptions, handler);
