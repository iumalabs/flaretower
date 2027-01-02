// The unified inbox on real SQL (specs/029): an alert that escalated in place shows its current
// severity and the reason from the run that set it.
import { assertEquals } from "@std/assert";
import { queryUnifiedAlerts } from "../../worker/modules/audit/inbox.ts";
import { dnsRoutes } from "../../worker/modules/dns/routes.ts";
import { recordRun } from "../../worker/state/record-run.ts";
import { createTestDb } from "./helpers/sqlite-d1.ts";
import { hour, insertFindings } from "./helpers/seed-findings.ts";

Deno.test("inbox: an escalated alert shows its current severity and current reason", async () => {
  const db = createTestDb();
  const token = (status: "warning" | "critical", reason: string) => ({
    token_id: "t1",
    token_name: "deploy bot",
    status,
    reason,
  });
  for (
    const [h, row] of [
      [1, token("warning", "expires within 14 days")],
      [2, token("critical", "expired")],
    ] as const
  ) {
    const run = { runId: `r${h}`, evaluatedAt: hour(h) };
    insertFindings(db, "zero-trust", "service_token", run, [row]);
    await recordRun(db.asD1(), { module: "zero-trust", trigger: "scheduled", ...run });
  }
  const { alerts } = await queryUnifiedAlerts(db.asD1());
  assertEquals(alerts.length, 1);
  assertEquals(alerts[0].newStatus, "warning");
  assertEquals(alerts[0].currentStatus, "critical");
  assertEquals(alerts[0].statusChangedAt, hour(2));
  assertEquals(alerts[0].reason, "expired");
});

// research.md §6: between a deploy of this code and migration 0019, alert reads still work.
Deno.test("inbox and module alert lists read the old schema before migration 0019", async () => {
  const db = createTestDb({ until: "0019" });
  db.sqlite.exec(
    `INSERT INTO dns_alerts (id, zone_name, record_name, record_type, new_status, run_id, detected_at)
     VALUES ('a1', 'example.com', 'www', 'CNAME', 'critical', 'r1', '${hour(1)}')`,
  );
  const { alerts, unavailableSources } = await queryUnifiedAlerts(db.asD1());
  assertEquals(unavailableSources, []);
  assertEquals(alerts.map((a) => [a.currentStatus, a.statusChangedAt]), [["critical", null]]);
  const res = await dnsRoutes.request("/alerts", {}, { DB: db.asD1() });
  assertEquals(res.status, 200);
  const body = await res.json() as { alerts: { current_status: string }[] };
  assertEquals(body.alerts.map((a) => a.current_status), ["critical"]);
});
