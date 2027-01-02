---

## description: "Task list for the findings state model (spec 029)"

# Tasks: Findings State Model

**Input**: Design documents from `specs/029-findings-state-model/`

**Prerequisites**: [plan.md](plan.md), [spec.md](spec.md), [research.md](research.md),
[data-model.md](data-model.md), [contracts/api.md](contracts/api.md), [quickstart.md](quickstart.md)

**Tests**: Required. Constitution Principle VI asks for tests written before or with the code, and
Playwright for user-facing flows. Test tasks come first in each phase and must fail before the code
that makes them pass.

**Organization**: Tasks are grouped by user story. The owner chose four pull requests, one per
delivery slice (plan review, 2027-01-02). Each phase names its PR:

| PR   | Phases                                          | Closes        |
| ---- | ----------------------------------------------- | ------------- |
| PR 1 | Setup, Foundational, US1, US2 (write path), US5 | #580, #581    |
| PR 2 | US3                                             | #582          |
| PR 3 | US2 (display)                                   | — (refs #585) |
| PR 4 | US4, Polish                                     | #583, #585    |

Owner decisions that the tasks follow: one migration (the deploy-order risk is accepted, research
§6); the "what changed" digest and the trend no longer report a move into `not_evaluated` as a
change (FR-012, research §4).

## Format: `[ID] [P?] [Story] Description`

- **[P]**: can run in parallel (different files, no dependency on an unfinished task)
- **[Story]**: the user story from spec.md (US1–US5)

---

## Phase 1: Setup (PR 1)

**Purpose**: a real-SQL test harness, needed by every later test.

- [x] T001 Create the D1 adapter over Deno's built-in `node:sqlite` in
      `tests/unit/helpers/sqlite-d1.ts`: `prepare().bind().first()/all()/run()`, `batch()` (one
      transaction, rolled back on error), `withSession()` returning itself, and `createTestDb()`
      that applies every file of `worker/db/migrations/` in name order to an in-memory database
      (research §7)
- [x] T002 [P] Add `tests/unit/sqlite-d1-harness.test.ts`: all migrations apply; `batch()` rolls
      back on a failing statement; `json_array('a','b"c','ü')` in SQL equals
      `JSON.stringify(["a",'b"c',"ü"])` (research §1)
- [x] T003 [P] Add seed helpers in `tests/unit/helpers/seed-findings.ts` that insert finding rows
      for any source from `worker/modules/audit/sources.ts` (entity identity, status, `run_id`,
      `evaluated_at`), including the failed-run marker rows each module writes today (e.g. DNS
      `zone_id = '(unavailable)'`)

---

## Phase 2: Foundational (PR 1)

**Purpose**: schema, source registry and the pure transition logic that every story uses.

**⚠️ CRITICAL**: no user story work starts before this phase is done.

- [x] T004 Add `alertKeyColumns` to every source in `worker/modules/audit/sources.ts` as listed in
      data-model.md ("Alert tables"), plus a `source` id `"<module>/<kind>"` if the registry has
      none; extend `tests/unit/audit-sources.test.ts` so every source has non-empty alert key
      columns that exist in its alert table and are a subset of its finding identity or label
      columns
- [x] T005 Write migration steps 1, 2 and 4 in `worker/db/migrations/0019_findings_state_model.sql`:
      create `entity_state`, `status_changes`, `audit_runs` with the columns and indexes of
      data-model.md; add `current_status`, `status_changed_at`, `closed_reason` to the 17 alert
      tables and set `current_status = new_status`; leave a marked place for step 3 (duplicates)
      before the partial unique indexes, filled in T028
- [x] T006 [P] Implement `worker/state/keys.ts`: `entityKey(source, row)` and
      `alertKey(source, row)` as `JSON.stringify` of the column values in registry order,
      `identityJson(source, row)`; unit tests in `tests/unit/state-keys.test.ts`, including that a
      DNS alert key drops `content`
- [x] T007 [P] Write `tests/unit/state-transitions.test.ts` first, covering the table in research §2
      and data-model.md "State transitions": evaluated → state set and stale cleared;
      `not_evaluated` → status kept, `stale_since` set once; absent → nothing; absent 90 days →
      gone; failed run → no change; out-of-order run time older than `last_seen_at` → ignored; DNS
      alert key status is the worst of its entities and resolves only when all are `safe`
- [x] T008 Implement the pure function `computeTransitions(known, evaluations, run)` in
      `worker/state/transitions.ts` returning new state rows, status change rows and alert
      operations (`open`, `update_severity`, `resolve`, `gone`) so that T007 passes; no I/O in this
      file

**Checkpoint**: schema and transition rules exist and are tested; modules are unchanged.

---

## Phase 3: User Story 1 — One alert per real problem (Priority: P1) 🎯 MVP (PR 1)

**Goal**: at most one open alert per entity and alert kind; opened, escalated and resolved only from
evaluated statuses.

**Independent Test**: run the sequences of spec US1 through both `POST /api/<module>/evaluate` and
`scheduled()` on the SQLite harness and count open alerts after each run.

### Tests for User Story 1

- [x] T009 [P] [US1] Write `tests/unit/state-record-run.test.ts` on the SQLite harness for one
      source per module shape (single-key exposure, multi-record DNS, multi-source security):
      scenarios 1–6 of spec US1, and two `recordRun` calls with the same old state in one test
      (overlapping runs) still leave one open alert
- [x] T010 [P] [US1] Add a partial unique index test to `tests/unit/state-record-run.test.ts`: a
      second open alert with the same alert key is rejected by the database, while one acknowledged
      or resolved plus one open is allowed

### Implementation for User Story 1

- [x] T011 [US1] Implement
      `recordRun(env, { module, trigger, runId, evaluatedAt, outcome, evaluations })` in
      `worker/state/record-run.ts`: read `entity_state` for the module's sources with
      `withSession("first-primary")`, call `computeTransitions`, then write `audit_runs`,
      `entity_state` (upsert guarded by `last_seen_at`), `status_changes` and alert operations in
      one `batch()`; alerts use
      `INSERT … ON CONFLICT (<alert key>) WHERE acknowledged_at IS NULL AND resolved_at IS NULL DO UPDATE SET current_status, status_changed_at`;
      resolve sets `resolved_at` and `closed_reason = 'resolved'`
- [x] T012 [US1] Add the migration guard to `worker/state/record-run.ts`: if `entity_state` does not
      exist, skip alert and state writes for this run and report with `reportJobFailure` (research
      §6, accepted deploy-order risk)
- [x] T013 [US1] Switch Workers & Access exposure to `recordRun()` in
      `worker/modules/workers-access-exposure/routes.ts` and remove its diff/resolve code from
      `worker/modules/workers-access-exposure/alerts.ts`; update `tests/unit/evaluate.test.ts`,
      `tests/unit/alerts.test.ts` and `tests/unit/routes.test.ts`
- [x] T014 [P] [US1] Switch DNS to `recordRun()` in `worker/modules/dns/routes.ts`, remove
      `diffForDnsAlerts`/`resolveForDnsAlerts` from `worker/modules/dns/alerts.ts`; update
      `tests/unit/dns-routes.test.ts`, `tests/unit/dns-alerts.test.ts`,
      `tests/unit/dns-evaluate.test.ts`
- [x] T015 [P] [US1] Switch Zero Trust (apps and tokens) to `recordRun()` in
      `worker/modules/zero-trust/routes.ts` and `worker/modules/zero-trust/alerts.ts`; keep
      `zt_evaluation_runs` written as today; update `tests/unit/zero-trust-*.test.ts`
- [x] T016 [P] [US1] Switch Pages (domain, subdomain, deployment) to `recordRun()` in
      `worker/modules/pages/routes.ts` and `worker/modules/pages/alerts.ts`; update
      `tests/unit/pages-*.test.ts`
- [x] T017 [P] [US1] Switch Storage (R2, KV, D1) to `recordRun()` in
      `worker/modules/storage/routes.ts` and `worker/modules/storage/alerts.ts`; update
      `tests/unit/storage-*.test.ts`
- [x] T018 [P] [US1] Switch Security Posture (7 settings) to `recordRun()` as one module run in
      `worker/modules/security/routes.ts` and `worker/modules/security/alerts.ts`, removing the
      `getPrevious*Statuses` readers; update `tests/unit/security-*.test.ts`
- [x] T019 [US1] Return `current_status` and `status_changed_at` from `GET /api/audit/alerts` in
      `worker/modules/audit/inbox.ts` and from every `GET /api/<module>/alerts` (contracts/api.md);
      extend `tests/unit/audit-inbox.test.ts`
- [x] T020 [US1] Add `tests/unit/scheduled-state.test.ts`: `scheduled()` in `worker/index.ts` and
      `POST /evaluate` of one module produce the same `entity_state` and alerts for the same
      Cloudflare responses (Principle III)

**Checkpoint**: every module writes through `worker/state/`; no duplicate alerts can be created.

---

## Phase 4: User Story 2 — A failed run changes nothing, write path (Priority: P1) (PR 1)

**Goal**: a failed or partial run keeps the known state and opens or resolves nothing.

**Independent Test**: spec US2 — success with warnings, failed inventory, success with the same
statuses: zero alerts opened by the third run, for every module.

### Tests for User Story 2

- [x] T021 [P] [US2] Add a per-module test table to `tests/unit/state-failed-run.test.ts`: for each
      of the 6 modules, mock the inventory call to fail in run 2 and check that run 3 opens and
      resolves nothing (SC-003); a partial run sets `stale_since` and keeps `last_status`

### Implementation for User Story 2

- [x] T022 [US2] Add `runOutcome(evaluations, inventoryFailed)` to `worker/state/record-run.ts`
      (`complete` / `partial` / `failed`, research §3) and derive a listing failure from the marker
      rows every module already writes (an alert key value in parentheses, e.g. `(unavailable)`), so
      modules need no extra flag; a failed run writes only its `audit_runs` row and its findings
- [x] T023 [US2] Treat a source whose own listing failed inside a successful module run as absent
      for that source only (data-model.md "audit_runs") in `worker/state/record-run.ts` and
      `worker/modules/security/routes.ts`
- [x] T024 [US2] Add the run outcome to the scheduled log line per module in `worker/index.ts`; keep
      `reportJobFailure` and `reportUnfinishedChecks` calls as they are (FR-021, research §8);
      extend `tests/unit/scheduled.test.ts`

**Checkpoint**: #580 is fixed in code; dashboards still show raw latest-run data until PR 3.

---

## Phase 5: User Story 5 — Existing data is cleaned up once (Priority: P2) (PR 1)

**Goal**: on first deployment the known state exists and the production duplicates are closed.

**Independent Test**: seed duplicates of both causes (failed-run re-open, `not_evaluated` round
trip) with acknowledged and resolved alerts mixed in, apply migration 0019, check spec US5.

### Tests for User Story 5

- [x] T025 [P] [US5] Write `tests/unit/migration-0019.test.ts`: apply migrations up to 0018, seed
      with `tests/unit/helpers/seed-findings.ts` (DNS: 3 open alerts for one zone+name+type, one
      acknowledged; exposure: open alert for an entity now `safe`; an entity ending in trailing
      `not_evaluated` rows; history older than 90 days), apply 0019, assert spec US5 scenarios 1, 2
      and 4
- [x] T026 [P] [US5] Add to `tests/unit/migration-0019.test.ts`: applying the body of 0019 a second
      time changes no row (scenario 3, FR-020); no row in `audit_log` is written; no alert gets
      `acknowledged_at`
- [x] T027 [P] [US5] Add to `tests/unit/migration-0019.test.ts`: the `entity_state` produced by the
      migration equals what `recordRun` produces when replaying the same history run by run

### Implementation for User Story 5

- [x] T028 [US5] Write step 3 in `worker/db/migrations/0019_findings_state_model.sql`: for each of
      the 17 alert tables keep the oldest open alert per alert key, set its `current_status` to the
      newest duplicate's status, close the others with
      `resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')` and `closed_reason = 'duplicate'`,
      guarded by `closed_reason IS NULL`
- [x] T029 [US5] Write step 5 in the same file: backfill `entity_state` per source with a window
      over history (`last_status` = last evaluated, `stale_since` = first trailing `not_evaluated`,
      `last_seen_at`, `identity_json`, keys via `json_array`) and `status_changes` for the last 90
      days, skipping failed-run marker rows; `INSERT … ON CONFLICT DO NOTHING`
- [x] T030 [US5] Write step 6 in the same file: resolve open alerts whose alert key is known `safe`
      with `closed_reason = 'resolved'`; then confirm the partial unique indexes of step 4 are
      created after step 3
- [x] T031 [US5] Dry-run the migration against a local copy of the production schema with the row
      counts from research (seed about 380 k DNS rows) in `tests/unit/migration-0019.test.ts` as a
      one-off script outside the test suite, and record the heaviest statement's time in the PR
      description

**Checkpoint**: PR 1 complete — open the PR (Closes #580, #581; Refs #585).

---

## Phase 6: User Story 3 — Audit views stay fast (Priority: P2) (PR 2)

**Goal**: digest, trend, summary and badge counts read `entity_state` and `status_changes` only.

**Independent Test**: seed one year of hourly history and one day; the digest, trend and summary
return the same answers as today's code on gap-free data and read at most ~10× the entity count.

### Tests for User Story 3

- [x] T032 [P] [US3] Add equivalence tests to `tests/unit/audit-changes.test.ts`: on gap-free seeded
      data the new digest equals today's `computeChanges`; with a gap, a move into `not_evaluated`
      is not a change (owner decision); a cutoff older than 90 days returns `effective_since`
- [x] T033 [P] [US3] Add equivalence tests to `tests/unit/audit-trend.test.ts`: backwards replay
      from `entity_state` equals today's forward replay on gap-free data for 14 days
- [x] T034 [P] [US3] (moved to PR 3, see note below) Add tests to `tests/unit/audit-summary.test.ts` and
      `tests/unit/module-badge-counts.test.ts`: counts come from `entity_state` and agree with the
      inbox total (FR-010)
- [x] T035 [P] [US3] Add `tests/unit/state-reads-bounded.test.ts`: run the new queries with
      `EXPLAIN QUERY PLAN` on the harness and fail if any of them scans a findings table

### Implementation for User Story 3

- [x] T036 [US3] Implement in `worker/state/reads.ts`: `knownState(db, sources)`,
      `stateAt(db, sources, cutoff)` from the earliest `status_changes` row after the cutoff,
      `oldestRetainedChange(db)`
- [x] T037 [US3] Rewrite `worker/modules/audit/changes.ts` on `stateAt` + `knownState`, removing
      `buildLatestPerEntityQuery`; add `effective_since` to `GET /api/audit/changes` in
      `worker/modules/audit/routes.ts`
- [x] T038 [US3] Rewrite `worker/modules/audit/trend.ts` to replay `status_changes` of the window
      backwards from `entity_state`
- [x] T039 [US3] (moved to PR 3, see note below) Rewrite `worker/modules/audit/summary.ts` and the module badge counts to count
      `entity_state` (skip `gone_at IS NOT NULL`)
- [x] T040 [US3] Check the digest in `scheduled()` (`worker/index.ts`) uses the new reads; extend
      `tests/unit/audit-digest.test.ts`

**Note (PR 2)**: the posture summary and the badge counts already read only the latest run through
an index, so they are not part of the cost #582 is about. Counting them from `entity_state` changes
what users see (known status instead of the latest run, entities missing since then) and needs the
"gone" rule of US4 to not count deleted resources; T034 and T039 therefore move to PR 3. T036 ships
as `changedSince`, `stateAndChangesSince` and `effectiveSince` (90 days, the retention horizon).

**Checkpoint**: PR 2 complete — open the PR (Closes #582; Refs #585).

---

## Phase 7: User Story 2 — Dashboards show known state (Priority: P1, display part) (PR 3)

**Goal**: module dashboards and the inbox show known statuses, stale marks and a failed last run.

**Independent Test**: spec US2 scenarios 3 and 4 in the API and in the browser.

### Tests for User Story 2 (display)

- [x] T041 [P] [US2] Add tests to `tests/unit/*-inventory.test.ts` (exposure, dns, zero-trust,
      pages, storage, security): inventory data comes from the latest non-failed run, response has
      `last_run`, `not_evaluated` rows with a known status show it with `stale_since`;
      never-evaluated rows stay `not_evaluated`
- [x] T042 [P] [US2] Add Playwright coverage in `tests/e2e/dns-inventory.spec.ts` and
      `tests/e2e/overview.spec.ts`: a stale row shows its known status and "stale since"; a failed
      last run shows a notice with the time of the data shown; the inbox shows `current_status` and
      the inbox and Overview counts agree

### Implementation for User Story 2 (display)

- [x] T043 [US2] Add `latestNonFailedRun(db, module)` and `staleOverlay(rows, knownState)` to
      `worker/state/reads.ts`
- [x] T044 [US2] Use them in every module's inventory code (`worker/modules/*/inventory.ts` and
      `routes.ts`) and add `last_run` and per-row `stale_since` (contracts/api.md)
- [x] T045 [P] [US2] Add a shared stale marker and a "last run failed" notice component in
      `app/components/` and use them in `app/pages/ExposureInventory.tsx`, `DnsInventory.tsx`,
      `ZeroTrustInventory.tsx`, `PagesInventory.tsx`, `StorageInventory.tsx`,
      `SecurityPostureInventory.tsx`
- [x] T046 [P] [US2] Show `current_status` (and `status_changed_at` when set) in the inbox in
      `app/pages/AuditInventory.tsx` and on `app/pages/OverviewPage.tsx`
- [x] T047 [US2] Update the e2e fixtures in `tests/e2e/fixtures.ts` for the new fields

**Checkpoint**: PR 3 complete — open the PR (Refs #585).

**Note (owner decision, 2027-01-02)**: PR 4 (#592) shipped first, with the "gone" rule built but not
scheduled until the inventories read every page (#593). Until then the summary and the module badges
count only entities seen in the last 90 days (T039); #593 replaces that window with `gone_at IS NULL`.
T043 ships `inventoryState()` as well, the two reads a route needs for one source. T046: the inbox
already showed `current_status` since PR 1; PR 3 adds the time of an in-place change to the Overview.
The worker detail page (`getWorkerHostnames`) still reads the table's latest run.

---

## Phase 8: User Story 4 — History stays bounded (Priority: P3) (PR 4)

**Goal**: history older than 90 days is pruned in small batches from the scheduled handler.

**Order (proposed during implementation, pending the owner's review of this PR)**: PR 4 ships
before PR 3, because PR 3's summary and badge counts (T034, T039) need the "gone" rule so that they
do not count deleted resources.

**Independent Test**: seed history older than 90 days, call the scheduled handler repeatedly, check
spec US4.

### Tests for User Story 4

- [x] T048 [P] [US4] Write `tests/unit/state-retention.test.ts`: rows older than 90 days in every
      findings table, `status_changes`, `audit_runs` and `zt_evaluation_runs` disappear over several
      calls, at most 500 per statement and 20,000 per call; nothing newer is removed; alerts,
      `entity_state`, `users`, `audit_log` are untouched (FR-016)
- [x] T049 [P] [US4] Add to `tests/unit/scheduled.test.ts`: a pruning error is reported with
      `reportJobFailure` and the audits of the same run still completed (US4 scenario 4)
- [x] T050 [P] [US4] Add to `tests/unit/state-retention.test.ts`: an entity absent from every
      non-failed run for 90 days gets `gone_at`, a `status_changes` row `to_status = 'gone'`, and
      its open alert `closed_reason = 'entity_gone'`

### Implementation for User Story 4

- [x] T051 [US4] Implement `pruneHistory(env, now)` in `worker/state/retention.ts` with
      `DELETE … WHERE id IN (SELECT id … WHERE evaluated_at < ? ORDER BY evaluated_at LIMIT 500)`
      per table up to the 20 k budget (research §5), and `markGone(env, now)`
- [x] T052 [US4] Call `markGone` and `pruneHistory` after the digest in `scheduled()` in
      `worker/index.ts`, each in its own try/catch reported with `reportJobFailure`. **Partly done**:
      only `pruneHistory` is scheduled. `markGone` is built and tested, and joins it once the
      inventories read every page of their listings (issue #593); a truncated listing would mark
      live resources gone.
- [x] T053 [US4] Document the 90-day retention, what is kept and the "gone" rule in `README.md`
      (FR-017)

---

## Phase 9: Polish & Cross-Cutting Concerns (PR 4)

- [x] T054 [P] Add a changelog note for the digest/trend semantic change (data gaps are no longer
      changes) in the PR description used by release-please
- [ ] T055 Run `deno fmt --check && deno lint && deno task test` and the Playwright suite, as in
      [quickstart.md](quickstart.md)
- [ ] T056 After each deploy, run the read-only production checks of [quickstart.md](quickstart.md)
      with `cf d1 query` (no entity with two open alerts; open alert count vs. distinct problem
      entities; digest rows read in `cf d1 insights`) and post the numbers on #585
- [ ] T057 Re-check #537 (Overview vs. inbox counts) after PR 3 and close it or comment with the
      remaining difference

---

## Dependencies & Execution Order

- **Setup (T001–T003)** → **Foundational (T004–T008)** → everything else.
- **US1 (T009–T020)** needs Foundational. T011 blocks T013–T018; T013 first (it proves the pattern),
  then T014–T018 in parallel.
- **US2 write path (T021–T024)** needs T011; can run alongside T014–T018.
- **US5 (T025–T031)** needs T005 and T011 (T027 compares with `recordRun`).
- **PR 1** = Phases 1–5. **PR 2** (US3) needs PR 1 merged (reads `entity_state`). **PR 3** (US2
  display) needs PR 1; independent of PR 2 but touches `worker/state/reads.ts`, so it goes after PR
  2 to avoid conflicts. **PR 4** (US4) needs PR 1; goes last.
- Each PR branches from a fresh `origin/main` after the previous one is merged.

### Parallel Opportunities

- T002, T003 together; T006 and T007 together.
- T014–T018: one module each, different files.
- T025–T027 are one test file, write them together before T028–T030.
- T032–T035: different test files.
- T045, T046: different UI files.
- T048–T050 before T051.

## Parallel Example: User Story 1

```text
After T011 and T013:
T014 DNS → worker/modules/dns/
T015 Zero Trust → worker/modules/zero-trust/
T016 Pages → worker/modules/pages/
T017 Storage → worker/modules/storage/
T018 Security → worker/modules/security/
```

## Implementation Strategy

- **MVP = PR 1** (Setup, Foundational, US1, US2 write path, US5). It fixes the duplicate alerts and
  the failed-run re-opens in production and cleans the existing ~500 duplicates.
- Then PR 2 (fast digest), PR 3 (stale display), PR 4 (retention). Each is reviewed, merged and
  checked in production (T056) before the next one starts.
