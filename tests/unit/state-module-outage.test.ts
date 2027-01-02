// specs/029-findings-state-model SC-003 through the modules' real evaluation paths: when every
// Cloudflare call fails, each module records a failed run and leaves known state and alerts alone,
// whatever marker rows its inventory code writes for the failure.
import { assertEquals } from "@std/assert";
import { runEvaluation } from "../../worker/modules/workers-access-exposure/routes.ts";
import { runDnsEvaluation } from "../../worker/modules/dns/routes.ts";
import { runZeroTrustEvaluation } from "../../worker/modules/zero-trust/routes.ts";
import { runPagesEvaluation } from "../../worker/modules/pages/routes.ts";
import { runStorageEvaluation } from "../../worker/modules/storage/routes.ts";
import { runSecurityEvaluation } from "../../worker/modules/security/routes.ts";
import { createTestDb } from "./helpers/sqlite-d1.ts";

type Run = (env: never, trigger: "scheduled") => Promise<{ outcome: string | null }>;
const MODULES: [string, Run][] = [
  ["exposure", runEvaluation as Run],
  ["dns", runDnsEvaluation as Run],
  ["zero-trust", runZeroTrustEvaluation as Run],
  ["pages", runPagesEvaluation as Run],
  ["storage", runStorageEvaluation as Run],
  ["security", runSecurityEvaluation as Run],
];

for (const [module, evaluate] of MODULES) {
  Deno.test(`${module}: a total Cloudflare outage is a failed run that changes no state`, async () => {
    const db = createTestDb();
    const original = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new Error("Cloudflare API unavailable"));
    try {
      const env = { DB: db.asD1(), CF_ACCOUNT_ID: "acct", CF_API_TOKEN: "token" } as never;
      const { outcome } = await evaluate(env, "scheduled");
      assertEquals(outcome, "failed");
    } finally {
      globalThis.fetch = original;
    }
    assertEquals(db.rows(`SELECT * FROM entity_state`), []);
    assertEquals(db.rows(`SELECT outcome FROM audit_runs`), [{ outcome: "failed" }]);
  });
}
