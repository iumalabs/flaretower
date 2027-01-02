// The unified inbox on real SQL (specs/029): an alert that escalated in place shows its current
// severity and the reason from the run that set it.
import { assertEquals } from "@std/assert";
import { queryUnifiedAlerts } from "../../worker/modules/audit/inbox.ts";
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
