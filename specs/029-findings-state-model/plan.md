# Implementation Plan: Findings State Model

**Branch**: `FT-585-findings-state-model` | **Date**: 2027-01-02 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/029-findings-state-model/spec.md`

## Summary

Stop treating "the latest run" as the state of the account. Each audited entity gets an explicit
known state (last evaluated status, stale-since, last seen), written by one shared module that every
module's evaluation calls for both the interactive and the scheduled path. Alerts are opened,
escalated and resolved from transitions of that known state, with a partial unique index per alert
table that makes a second open alert per entity impossible. The digest, the trend and the summary
read the known state and a small append-only log of status changes instead of windowing the whole
history; history is pruned after 90 days in small batches. One SQL migration backfills the state and
closes the ~500 duplicate open alerts in production. Design decisions and evidence:
[research.md](research.md); schema: [data-model.md](data-model.md); API changes:
[contracts/api.md](contracts/api.md).

## Technical Context

**Language/Version**: TypeScript (strict), Deno 2.9 toolchain; Worker runtime with `nodejs_compat`

**Primary Dependencies**: Hono (API), React 19 (SPA), `@sentry/cloudflare` (FlightDeck). No new
dependency.

**Storage**: Cloudflare D1 (SQLite 3.x). New tables `entity_state`, `status_changes`, `audit_runs`;
3 new columns and a partial unique index on each of the 17 alert tables.

**Testing**: `deno test` (unit/integration) with a new D1 adapter over Deno's built-in `node:sqlite`
for real-SQL tests; existing mock-D1 tests kept where still valid; Playwright for the inbox,
Overview and dashboard stale display.

**Target Platform**: one Cloudflare Worker (fetch + hourly scheduled handler), Workers Builds
deploy, D1 migrations applied by `.github/workflows/d1-migrations.yml`.

**Project Type**: web service + SPA in one Worker (`worker/`, `app/`).

**Performance Goals**: digest, trend, summary and dashboards read at most ~10× the entity count of a
module per query (today up to 1.5 M rows); Overview and "what changed" under 2 s.

**Constraints**: hourly audits keep completing (24/day); pruning ≤ 20 k rows per scheduled run;
every migration statement well under D1's per-statement limit; no new Cloudflare token scope.

**Scale/Scope**: 17 audit sources in 6 modules; a few hundred entities; ~13 k finding rows/day; ~1.1
M rows / 530 MB today, ~1.2 M rows steady state at 90 days.

## Constitution Check

_Gate before Phase 0, re-checked after Phase 1._

| Principle                              | Status | Notes                                                                                                                                                                                                                                                        |
| -------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| I. Access is the only gate             | ✅     | No identity code touched.                                                                                                                                                                                                                                    |
| II. JWT validation, fail closed        | ✅     | No route added; existing middleware unchanged.                                                                                                                                                                                                               |
| III. Single Worker, shared audit logic | ✅     | The new `worker/state/` module is the single writer of known state and alerts, called by each module's one evaluation function used by both `POST /evaluate` and `scheduled()`. It replaces 6 per-module diff/resolve implementations, reducing duplication. |
| IV. Deno-only toolchain                | ✅     | Real-SQL tests use `node:sqlite`, built into Deno; no npm package, no `package.json`.                                                                                                                                                                        |
| V. One configuration file              | ✅     | No new config file.                                                                                                                                                                                                                                          |
| VI. Strict TS, test-first, Playwright  | ✅     | Tests written with each task; tests run the audits through both entry points; Playwright for inbox counts and stale display.                                                                                                                                 |
| VII. Never publicly reachable          | ✅     | `wrangler.jsonc` untouched.                                                                                                                                                                                                                                  |
| VIII. Least-privilege secrets          | ✅     | No new token scope; nothing new logged.                                                                                                                                                                                                                      |
| IX. Every mutation audited             | ✅     | No Cloudflare state is mutated. Closing duplicates and auto-resolving are FlareTower-local, like today's auto-resolve (#481); they must not impersonate an operator in `audit_log` (FR-020).                                                                 |
| X. English, Conventional Commits       | ✅     |                                                                                                                                                                                                                                                              |

Post-design re-check: no violations; Complexity Tracking not needed.

## Project Structure

### Documentation (this feature)

```text
specs/029-findings-state-model/
├── spec.md
├── plan.md              # this file
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/api.md
├── checklists/requirements.md
└── tasks.md             # /speckit-tasks
```

### Source Code (repository root)

```text
worker/
├── state/                          # NEW — shared known-state and alert lifecycle (Principle III)
│   ├── keys.ts                     # entity_key / alert_key from sources.ts columns
│   ├── transitions.ts              # pure: known state + evaluations → state, changes, alert ops
│   ├── record-run.ts               # writes audit_runs, entity_state, status_changes, alerts (one batch)
│   ├── reads.ts                    # known state, state-at-cutoff, latest non-failed run, stale overlay
│   └── retention.ts                # 90-day batched pruning
├── db/migrations/0019_findings_state_model.sql   # NEW
├── modules/audit/
│   ├── sources.ts                  # + alertKeyColumns per source
│   ├── changes.ts, trend.ts, summary.ts, inbox.ts, routes.ts   # read via worker/state/reads.ts
├── modules/{workers-access-exposure,dns,zero-trust,pages,storage,security}/
│   ├── routes.ts                   # run functions call recordRun(); inventory adds last_run/stale_since
│   └── alerts.ts                   # per-module diff/resolve removed (moved to worker/state/)
└── index.ts                        # scheduled(): + retention step after the digest

app/pages/                          # inbox current_status, stale marker, "last run failed" notice
tests/unit/helpers/sqlite-d1.ts     # NEW — D1 adapter over node:sqlite + migrations
tests/unit/state-*.test.ts          # NEW
tests/e2e/*.spec.ts                 # inbox/overview/dashboard stale coverage
```

**Structure Decision**: keep the existing single-Worker layout; add one shared `worker/state/`
directory next to `worker/modules/` because it serves all modules, as `worker/concurrency.ts` and
`worker/audit-log.ts` already do.

## Delivery slices

Ordered so each one is releasable and reviewable on its own. Owner decision (plan review,
2027-01-02): one PR per slice; one migration, deploy-order risk accepted:

1. **Harness + shared state + migration** (US1, US2 core, US5): SQLite test harness, `worker/state/`
   write path, migration 0019, all 6 modules switched to `recordRun()`. Fixes #580 and #581.
2. **Bounded reads** (US3): digest, trend, summary and badge counts from `entity_state` and
   `status_changes`; `effective_since`. Fixes #582.
3. **Dashboards show known state** (US2 acceptance 3, FR-004): `last_run`, `stale_since`, UI
   markers, inbox `current_status`; Playwright.
4. **Retention** (US4): batched pruning in `scheduled()`, README. Fixes #583.

## Risks

- **Deploy order** between the migration workflow and Workers Builds — see research §6; both orders
  fail visibly for at most one run and self-heal.
- **Semantic change of the digest/trend** around data gaps — intended (FR-012), called out in the PR
  and in the changelog.
- **Test rewrite effort**: module route tests that assert alert rows move to the shared harness;
  expect the largest diff in `tests/`.

## Complexity Tracking

No constitution violations to justify.
