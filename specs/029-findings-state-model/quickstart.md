# Quickstart: validating the Findings State Model

## Prerequisites

- Deno 2.9+ (the project's only toolchain). Nothing else: the state tests use Deno's built-in
  `node:sqlite`.
- For e2e: `deno task test:e2e:install` once.

## 1. Unit and integration tests

```bash
deno fmt --check && deno lint && deno task test
```

Look for the new suites (names indicative, see `tasks.md`):

- shared state transitions — every row of the transition table in [data-model.md](data-model.md),
  per source, through both `POST /evaluate` and the scheduled handler (Principle VI);
- failed-run sequence — success → failed listing → success opens **zero** alerts (SC-003);
- flapping sequence — `warning → not_evaluated → warning` keeps one open alert (US1);
- overlap — two runs of one module writing concurrently leave one open alert (FR-005);
- migration — a fixture with production-shaped duplicates: oldest open alert kept, others closed as
  `duplicate`, nothing acknowledged, re-run is a no-op (US5);
- digest and trend — same results as the old queries on a shared fixture without data gaps (FR-012),
  and bounded reads on one year of seeded history (SC-004/SC-005);
- retention — rows older than 90 days removed in batches, alerts and state untouched (US4).

## 2. Local end to end

```bash
deno task db:migrations:apply:local
deno task test:e2e
```

Playwright checks the inbox count equals open alerts per entity, the Overview counts agree, and a
module dashboard shows a stale marker and the "last run failed" notice when the fixture's latest run
failed.

## 3. After deploy (production, read-only)

Run with `cf d1 query` against the production database:

- No entity has two open alerts — for each alert table:
  `SELECT COUNT(*) FROM (SELECT 1 FROM <t> WHERE acknowledged_at IS NULL AND resolved_at IS NULL GROUP BY <alert key> HAVING COUNT(*) > 1)`
  → 0.
- Duplicates were closed, not acknowledged:
  `SELECT closed_reason, COUNT(*) FROM dns_alerts GROUP BY 1` shows `duplicate`, and no new
  `acknowledged_at` values.
- Retention is working: `SELECT MIN(evaluated_at) FROM dns_findings` moves to about 90 days ago
  within a day.
- D1 query insights: no query reads more than a few thousand rows per execution.
- FlightDeck: no burst of new alerts after the next failed run (#586 still open).
