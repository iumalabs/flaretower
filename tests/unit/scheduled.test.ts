import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import worker from "../../worker/index.ts";
import { AUDIT_SOURCES } from "../../worker/modules/audit/sources.ts";

Deno.test("the scheduled handler finishes only when every audit has (issue #546)", async () => {
  const ended: string[] = [];
  const realFetch = globalThis.fetch;
  const realError = console.error;
  const realLog = console.log;
  // Every audit starts slowly and fails, which still has to be waited for and logged.
  const slowFailure = () =>
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("unavailable")), 50));
  globalThis.fetch = slowFailure;
  console.error = (line: string) => ended.push(String(line));
  console.log = (line: string) => ended.push(String(line));
  const statement = { bind: () => statement, all: slowFailure, first: slowFailure };
  const db = { prepare: () => statement, batch: slowFailure, withSession: () => db };
  const env = { DB: db, ENVIRONMENT: "preview" } as never;
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as never;
  try {
    await worker.scheduled!({ cron: "0 * * * *", scheduledTime: 0, noRetry() {} }, env, ctx);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    console.log = realLog;
  }
  const jobs = [
    "exposure scheduled run",
    "dns scheduled run",
    "zero-trust scheduled run",
    "pages scheduled run",
    "storage scheduled run",
    "security scheduled run",
    "audit digest",
    "entity retention",
    "history retention",
  ];
  assertEquals(jobs.filter((job) => !ended.some((line) => line.startsWith(job))), []);
  // specs/029 US4: retention runs after the digest, and its failures are reported like any job's
  // (reportJobFailure logs them) without stopping the audits of the same run.
  const last = (job: string) => ended.findLastIndex((line) => line.startsWith(job));
  assertEquals(last("audit digest") < last("entity retention"), true);
  assertEquals(last("entity retention") < last("history retention"), true);
  assertEquals(ended.at(-1)?.startsWith("history retention"), true);
});

Deno.test("reading the latest run never scans a findings table", () => {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../worker/db/migrations/", import.meta.url);
  const files = [...Deno.readDirSync(migrations)].map((entry) => entry.name).sort();
  for (const file of files) sqlite.exec(Deno.readTextFileSync(new URL(file, migrations)));
  for (const { findingsTable } of AUDIT_SOURCES) {
    const plan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM ${findingsTable}
       WHERE run_id = (SELECT run_id FROM ${findingsTable} ORDER BY evaluated_at DESC LIMIT 1)`,
    ).all().map((row) => String(row.detail));
    const unindexed = plan.filter((step) => /^SCAN/.test(step) && !step.includes("USING INDEX"));
    assertEquals(unindexed, [], `${findingsTable}: ${plan.join("; ")}`);
  }
  sqlite.close();
});
