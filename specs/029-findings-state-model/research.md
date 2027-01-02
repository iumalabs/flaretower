# Research: Findings State Model

Evidence comes from the production D1 database (read-only queries, 2027-01-02) and the code on
`main` at `3bf1ed8`.

## §1 Where the state lives

**Decision**: one generic `entity_state` table for all 17 audit sources, keyed by
`(source, entity_key)`, plus a generic `status_changes` table and a generic `audit_runs` table.

**Rationale**: the 17 sources differ only in their identity columns, which
`worker/modules/audit/sources.ts` already lists. A generic table needs one migration instead of 17,
and one shared writer (constitution Principle III). It holds one row per entity (a few hundred in
production), so every read of it is bounded by the number of entities, not by history.

`entity_key` is the JSON array of the finding identity columns in `findingIdentityColumns` order
(`["example.com","www","CNAME","target.example.net"]`). SQLite's `json_array()` and JavaScript's
`JSON.stringify()` produce the same text for strings, so the migration backfill (SQL) and the
runtime (TypeScript) agree; a test asserts it for non-ASCII and quote characters.

**Alternatives considered**:

- _Add state columns to each findings table_ (e.g. `is_latest`): keeps history and state mixed,
  still needs a per-table rewrite on each run, and does not survive retention.
- _Per-source state tables_: 17 tables with identical logic, 17 migrations, no benefit.
- _Keep "latest run" and only fix the diff_: fixes #581 but not #580 (a failed run still erases the
  previous state) and not #582.

## §2 How alerts decide to open, escalate and resolve

**Decision**: alert operations are derived from transitions of an entity's **last evaluated status**
(never `not_evaluated`), aggregated per **alert key**:

| last evaluated (before) | evaluated now                         | alert operation                                       |
| ----------------------- | ------------------------------------- | ----------------------------------------------------- |
| none or `safe`          | `warning`/`critical`                  | open (or, if one is already open, update severity)    |
| `warning`               | `critical` (or back)                  | update severity of the open alert, if any             |
| `warning`/`critical`    | `safe`                                | resolve the open alert (`closed_reason = 'resolved'`) |
| any                     | `not_evaluated` / absent / run failed | nothing                                               |

The alert key is the alert table's identity: the finding identity for 16 sources, and
`(zone_name, record_name, record_type)` for DNS, whose findings are per record content. An alert
key's status is the worst last evaluated status of its entities; it resolves only when all of them
are evaluated `safe` (today's #481 rule).

Only the entities the latest run listing the key saw count (implementation finding): before a run
they are the key's entities sharing the newest `last_seen_at`, after it the entities present in the
run. A DNS record whose content changed leaves its old entity behind with its last status; without
this rule that stale entity would keep the alert open until it is marked gone.

After review (#587), the decision per alert key in a run is:

- _after_ = `safe` only if every entity of the key in this run was evaluated `safe`; a problem if
  any was evaluated as one; otherwise unknown (nothing happens);
- resolve and escalate depend on whether the key has an **open alert** (read per source with the
  state, bounded by the partial unique index), not on a derived "status before";
- open happens only when there is no open alert and the key's status before the run (its entities in
  the latest run that evaluated any of them) was none or `safe`;
- a run older than the key's newest evaluation changes no alert (DNS keys span several records);
- per entity, an evaluation is compared with the last evaluation and a data gap with the last
  sighting, so a newer gap never hides an older but still most recent evaluation; the key's status
  before a run comes from evaluations (`last_evaluated_at`), never from sightings.
- a result that commits behind a newer one changes only what it alone knows: a data gap after the
  last evaluation moves `stale_since` back to it, and an evaluation between the entity's last two
  becomes `previous_evaluated_at`. A late `safe` of every entity of a key, after the evaluation the
  newer run compared with, ends an acknowledged episode: if the key is a problem now and has no open
  alert, one is opened (FR-009 under overlapping runs).

Acknowledgement needs no extra state: an acknowledged alert is not open, and a new alert opens only
on a transition from none/`safe`, so repeated `warning` runs after an acknowledgement open nothing
(FR-009). This is also today's behaviour when no data gap happens.

**Defence in depth**: each alert table gets a partial unique index on its alert key
`WHERE acknowledged_at IS NULL AND resolved_at IS NULL`, and alerts are written with
`INSERT … ON CONFLICT (…) WHERE … DO UPDATE SET current_status = excluded.current_status, …`. Two
overlapping runs (interactive + scheduled) therefore cannot create two open alerts (FR-005), even if
both read the same old state. Verified with SQLite 3.53 (`node:sqlite` in Deno 2.9); D1 is SQLite
and supports partial indexes and upserts.

**Alternatives considered**: checking open alerts in JavaScript only (today's pattern for resolve,
#481) — racy between overlapping runs and easy to forget in one module; a trigger in SQLite — hides
logic from the shared module and from tests.

## §3 What a failed or partial run does

**Decision**: every module run records one `audit_runs` row with an outcome:

- `complete` — inventory listed and no entity `not_evaluated`;
- `partial` — inventory listed, some entities `not_evaluated`;
- `failed` — the inventory could not be listed (today's account-level marker rows such as
  `zone_id = '(unavailable)'`).

A `failed` run writes its marker findings as today (dashboards and `findUnfinishedChecks` keep
working) but does not touch `entity_state` or alerts. In a `partial` run, `not_evaluated` entities
get `last_seen_at` and `stale_since` (if not already set) and keep their last evaluated status.

Dashboards read the latest run whose outcome is not `failed`, and return the latest run's time and
outcome so the UI can say "last run failed at 20:00, showing 19:00". Rows that are `not_evaluated`
but have a known status are shown with the known status and `stale_since` (FR-004).

**Root cause of the failed runs seen so far** (2026-10-20 03:00 and 04:00, 2027-01-01 20:00):
`could not list zones: Timed out after 15000ms waiting for a global fetch slot`, i.e. the six
scheduled audits starving each other on `worker/concurrency.ts`'s isolate-wide limit. Tracked
separately in #586; this feature makes such failures harmless, #586 makes them rarer.

## §4 Bounded reads for the digest, the trend and the summary

**Decision**:

- _Current state_: `entity_state` for the source (one row per entity).
- _State at a cutoff_: for each entity, the `from_status` of its earliest `status_changes` row after
  the cutoff; an entity with no change after the cutoff had its current status; an entity whose
  first change after the cutoff is its first observation (`from_status IS NULL`) did not exist yet.
  This reads only the changes after the cutoff — a few hundred rows a month in production — and
  never needs history before the cutoff.
- _Trend_: replay the changes of the 14-day window backwards from the current state; same result as
  today's forward replay, bounded by the number of changes in the window.
  An entity counts from its `first_seen_at` (migration 0020), so the days before it existed keep
  their "no data" mark, also for an entity never evaluated successfully.
- _Late evaluations_: an overlapping run that commits behind a newer one has its changes rebuilt for
  that entity from the findings between its time and the newest recorded evaluation
  (`record-run.ts`), so the history the digest and the trend read keeps it in its place.
  Migration 0020 rebuilds the last 90 days of `status_changes` the same way, for late evaluations
  the 1.19.0 writer did not log, and adds a trigger that fills `first_seen_at` for rows that writer
  inserts until this release deploys. The writer also works on schema 0019.
- _Digest, previous status_: an entity seen by the cutoff but not yet evaluated successfully is
  reported as `not_evaluated → …`, not as new (`null`).
- _Posture summary and badge counts_: counts over `entity_state`, so they agree with the inbox (#537
  to be re-checked).
- A cutoff older than the oldest retained change is clamped to it and returned as `effective_since`
  (FR-013).

Semantic difference from today, allowed by FR-012: today's digest and trend treat `not_evaluated` as
a status, so a data gap shows up as a "change" and in the trend's `not_evaluated` band. Now only
entities never evaluated successfully count as `not_evaluated`.

**Evidence of today's cost** (D1 query insights, 2026-12-27 → 2027-01-02): the
`ROW_NUMBER() OVER (PARTITION BY …)` query over `dns_findings` ran 97 times, read 143.6 M rows,
averaging 3.3–4.4 s; all digest queries together read well over 250 M rows in six days.

**Alternatives considered**: covering indexes on `(identity…, evaluated_at)` — still a scan per
entity of its full history; materialised daily snapshots — more writes and a second source of truth.

## §5 Retention

**Decision**: 90 days (owner, 2027-01-02, #583), for every findings table, `status_changes`,
`audit_runs` and `zt_evaluation_runs`. Pruning runs at the end of the scheduled handler, after the
digest, as
`DELETE FROM t WHERE id IN (SELECT id FROM t WHERE evaluated_at < ? ORDER BY evaluated_at
LIMIT 500)`,
repeated up to a total budget of 20,000 rows per scheduled run, using the `evaluated_at` indexes
from migration 0018. D1 does not offer `DELETE … LIMIT`.

Backlog at rollout: history older than 90 days (2026-08-11 → about 2026-10-04) is roughly 300–400 k
rows, cleared in about a day at 20 k rows per hour. Alerts, `entity_state`, `users` and `audit_log`
are never pruned (FR-016). A pruning failure is reported with `reportJobFailure` and does not affect
the audits, which already finished.

Entities absent from every non-failed run for 90 days are marked gone and their open alert is closed
with `closed_reason = 'entity_gone'` (spec Edge Cases). The same period keeps the rule
understandable and needs no setting.

D1 frees pages of deleted rows for reuse; the file size may not shrink, but it stops growing
(SC-006).

## §6 One-time migration

**Decision**: one SQL migration (`0019_findings_state_model.sql`) that, in order:

1. creates `entity_state`, `status_changes`, `audit_runs`;
2. adds `current_status`, `status_changed_at`, `closed_reason` to all 17 alert tables and sets
   `current_status = new_status`;
3. closes duplicate open alerts — keeps the oldest open alert per alert key, sets its
   `current_status` to the newest duplicate's status, and closes the others with
   `resolved_at = <migration time>, closed_reason = 'duplicate'` (never `acknowledged_at`);
4. creates the partial unique indexes (only possible after step 3);
5. backfills `entity_state` from history (last evaluated status, `stale_since` from the first
   trailing `not_evaluated` row, `last_seen_at`) and `status_changes` for the last 90 days;
6. resolves open alerts whose alert key's latest entities are all known `safe` and fresh
   (`closed_reason = 'resolved'`);
7. makes alerts match the backfilled state. A key's status is the worst known status of its entities
   evaluated by the latest run that evaluated any of them. An open alert takes that status when it
   is a problem of another severity. A problem key without an open alert gets one, opened as the
   start of its episode (the latest change from none/`safe` into a problem, from `status_changes`)
   with a later change of severity as `current_status`, unless its newest alert was acknowledged and
   no run after the acknowledgement evaluated every record of the key `safe`. This recovers alerts a
   run skipped when the Worker was deployed before the migration (see the deploy-order risk below);
8. creates `state_versions` (one row per module) for the optimistic lock.

Every statement is idempotent (`INSERT … ON CONFLICT DO NOTHING`, `WHERE closed_reason IS NULL`
guards), so a re-run changes nothing (FR-020). The heaviest statement is the window backfill over
`dns_findings` (378 k rows), about the cost of one of today's digest queries (~4 s), below D1's
per-statement limit.

**Deploy order risk**: `.github/workflows/d1-migrations.yml` applies migrations on merge while
Workers Builds deploys in parallel. If the migration lands first, the old code may hit the new
unique index when it inserts a duplicate alert; that module's alert batch fails for that run
(findings are already written in their own batch) and is reported to FlightDeck. If the code lands
first, new code finds no `entity_state` table — so the new code checks for the migration (a cheap
`SELECT` on `entity_state`) and falls back to skipping alert writes for that run with a reported
error; step 7 of the migration then opens any alert those runs skipped. Alert reads fall back to the
old columns (`new_status` as the current severity) while the new ones are missing
(`worker/state/legacy-alerts.ts`). The window is minutes; both outcomes are visible and self-heal.

**Alternatives considered**: seeding state lazily in code on the first run — two code paths for the
same rule and harder to verify; a separate manual script — not reproducible and not reviewed like a
migration.

## §7 Test harness

**Decision**: add a D1 adapter over Deno's built-in `node:sqlite`
(`tests/unit/helpers/sqlite-d1.ts`) that applies every file in `worker/db/migrations/` to an
in-memory database. New tests for the shared state module, the migration, the digest, the trend and
retention use real SQL.

**Rationale**: the existing unit tests pattern-match SQL strings in hand-written D1 mocks (e.g.
`tests/unit/dns-routes.test.ts`). Generic SQL built from `sources.ts`, upserts with partial indexes
and the migration itself cannot be tested that way. `node:sqlite` is part of Deno, so no npm package
or `package.json` is involved (Principle IV). Existing mock-based tests stay where they still pass;
tests of removed per-module diff functions move to the shared module's tests.

## §8 Observability

The scheduled log line per module gains the run outcome; `failed` and `partial` runs keep being
reported through `reportJobFailure` / `reportUnfinishedChecks` as today (FR-021). Workers Logs stay
as they are (#584 is a separate decision).
