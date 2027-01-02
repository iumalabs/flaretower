# Feature Specification: Findings State Model

**Feature Branch**: `FT-585-findings-state-model`

**Created**: 2027-01-02

**Status**: Draft

**Input**: User description: "Findings state model (issue #585, covering #580, #581, #582, #583).
Replace 'the latest run is the state' with: (1) per-entity known state (last evaluated status, last
seen, stale-since when not_evaluated) maintained by the shared audit logic for interactive and
scheduled runs; not_evaluated never overwrites a known status; (2) alert lifecycle: at most one open
alert per entity and alert kind, opens when known status becomes warning/critical with no open
alert, escalates warning→critical, resolves only on an evaluated safe, data gaps (not_evaluated,
failed inventory run, missing entity) neither open nor resolve; (3) dashboards, 'what changed'
digest and 14-day trend read bounded data, never a window over full history; (4) retention of
findings history pruned in small batches from the scheduled handler, keeping status changes —
retention period is an open question for the owner; (5) one-time data migration: backfill state from
history and close existing duplicate open alerts (keep oldest) without faking acknowledgements."

## Background

Every audit run of every module appends one finding row per entity (a Worker hostname, a DNS record,
an Access application, a zone setting, …) and then decides which alerts to open by comparing the new
statuses with **the statuses of the latest run only**. That rule produces three failures observed in
production on 2027-01-02:

- **A failed run erases what FlareTower knows.** When a run cannot list its entities at all, it
  stores a single account-level `not_evaluated` marker. The next successful run finds no previous
  status for any entity, treats all of them as first seen and opens a new alert for each one that is
  still warning or critical. This happened at 2027-01-01 21:00 UTC in every module, and before that
  at 2026-10-20 05:00 UTC (#580).
- **A data gap reopens an alert that is still open.** An entity that goes
  `warning → not_evaluated → warning` gets a second alert while the first is still open.
  `dns_alerts` holds 307 open alerts for 13 records, 275 of them of this kind. Across all modules
  about 710 alerts are open for well under 200 entities (#581).
- **Cost grows with history.** The "what changed" digest and the 14-day trend compute each entity's
  latest state by reading a table's whole history: up to 1.5 million rows and 4.4 s per query, 34
  such queries per digest request (#582). The history itself is never pruned: about 1.1 million
  finding rows and 530 MB, growing by about 13,000 rows a day (#583).

This feature makes "what FlareTower currently knows about each entity" and "which alerts are open"
explicit, so that neither depends on whether the last run succeeded or on how long the history is.

## Clarifications

### Session 2027-01-02

- Q: How long is finding history kept? → A: 90 days of every run; older history, status changes
  included, is removed (#583).

## User Scenarios & Testing _(mandatory)_

### User Story 1 - One alert per real problem (Priority: P1)

An operator opens the Unified Alerts Inbox or the Overview and sees exactly one open alert for each
entity that currently has a problem. A DNS record that has been dangling for a month shows one alert
from the day it was first detected, not twenty-four copies from every time an upstream check failed
in between.

**Why this priority**: The inbox is the product's main signal. With about 710 open alerts for under
200 real problems, operators cannot tell new problems from noise, and counts on the Overview are
inflated several times over. Fixing this alone makes the alerting usable again.

**Independent Test**: Feed one module the status sequences below through both the interactive and
the scheduled path and check the alerts table after each run; then check the inbox count against the
number of distinct entities with a problem.

**Acceptance Scenarios**:

1. **Given** an entity with an open warning alert, **When** a run evaluates it as `not_evaluated`
   and the following run as `warning` again, **Then** no new alert is opened and the original alert
   stays open with its original detection time.
2. **Given** an entity with an open warning alert, **When** a run evaluates it as `critical`,
   **Then** the alert escalates to critical (the inbox shows critical, and when it became critical)
   and there is still exactly one open alert for that entity.
3. **Given** an entity with an open alert, **When** a run evaluates it as `safe`, **Then** the alert
   is resolved automatically.
4. **Given** an entity with an open alert, **When** a run evaluates it as `not_evaluated`, or the
   entity is absent from the run, **Then** the alert is neither resolved nor duplicated.
5. **Given** an entity whose alert was acknowledged by an operator, **When** later runs keep
   evaluating it as the same problem, **Then** no new alert is opened; **When** it becomes safe and
   later fails again, **Then** a new alert is opened.
6. **Given** an entity evaluated for the first time as warning or critical, **When** the run
   completes, **Then** one alert is opened (the existing "no grace period on first run" rule).

---

### User Story 2 - A failed run changes nothing (Priority: P1)

The hourly audit of a module fails at 20:00 because Cloudflare's API is briefly unavailable. At
21:00 the audit succeeds. The operator sees no new alerts for problems that were already known, the
dashboards keep showing the last known status of each entity, and it is visible that the 20:00 run
did not complete.

**Why this priority**: This is the failure that re-opened alerts in every module at once. It is the
same P1 as Story 1 because either one alone keeps the inbox flooded.

**Independent Test**: Run a module three times: success with some warning entities, a run whose
inventory call fails, success with the same statuses. Verify that the third run opens no alerts and
that the module dashboard shows the last known statuses throughout, with an indication that data is
stale during the gap.

**Acceptance Scenarios**:

1. **Given** known statuses for every entity of a module, **When** a run fails before it can list
   the entities, **Then** every entity keeps its last known status and no alert is opened or
   resolved.
2. **Given** the run after a failed run succeeds with unchanged statuses, **When** it completes,
   **Then** no alert is opened or resolved.
3. **Given** a run that evaluated only some entities (others `not_evaluated`), **When** a dashboard,
   the Overview or the posture summary shows those entities, **Then** they show their last known
   status marked as stale since the time evaluation started failing, not as a new status.
4. **Given** an entity that no run has ever evaluated successfully, **When** it appears as
   `not_evaluated`, **Then** it is shown as not evaluated, exactly as today.

---

### User Story 3 - Audit views stay fast however long FlareTower has been running (Priority: P2)

An operator opens the Overview (with its 14-day trend) and the Audit & Drift "what changed" feed.
They load in about the same time on the first day of a deployment and after years of hourly runs,
and they never slow down or block the hourly audits.

**Why this priority**: Today's views work but are slow (several seconds per query) and compete with
the hourly audits for the same database, which is how the overload in #546 began. It gets worse
every day, but it does not produce wrong results, so it follows the two correctness stories.

**Independent Test**: Seed one year of hourly history for every module and compare the work done by
the digest, the trend and each module dashboard with the same requests on one day of history.

**Acceptance Scenarios**:

1. **Given** any amount of retained history, **When** the operator opens the "what changed" feed for
   the default 24-hour window, **Then** the result is the same as today's for the same data and the
   work done does not grow with the length of the history.
2. **Given** any amount of retained history, **When** the operator opens the Overview, **Then** the
   14-day trend shows the same numbers as today's for the same data.
3. **Given** a "what changed since" cutoff older than the retained history, **When** the digest is
   requested, **Then** it compares against the oldest retained state and says so in the response,
   rather than failing or silently reporting everything as new.

---

### User Story 4 - History stays bounded (Priority: P3)

The operator does not have to think about database size. Old finding history is removed
automatically; every status change inside the retention period is still available to the digest and
the trend, and open or acknowledged alerts and the operator audit log are never removed.

**Why this priority**: Storage is not close to any limit today (530 MB of 10 GB), but unbounded
growth makes every history read slower and is the root of Story 3's cost.

**Independent Test**: Seed history older than the retention period, run the scheduled handler
repeatedly, and check that old rows disappear in small batches, the hourly audits still complete in
the same runs, and the digest and trend for windows inside the retention period are unchanged.

**Acceptance Scenarios**:

1. **Given** finding history older than the retention period, **When** scheduled runs execute,
   **Then** that history is removed over one or more runs in batches small enough that every audit
   of the same run still completes.
2. **Given** history inside the retention period, **When** pruning runs, **Then** nothing inside the
   period is removed.
3. **Given** any alert or operator audit-log entry, **When** pruning runs, **Then** it is not
   removed.
4. **Given** pruning fails in one run, **When** the same scheduled run continues, **Then** the
   audits themselves are not affected and the failure is reported to error monitoring.

---

### User Story 5 - Existing data is cleaned up once (Priority: P2)

On the first deployment of this feature, the known state of every entity is derived from the
existing history and the duplicate open alerts already in production are closed, so the inbox shows
real numbers from the first page load, without an operator acknowledging hundreds of alerts by hand.

**Why this priority**: Without it the benefit of Stories 1 and 2 only shows for new alerts, and the
existing ~500 duplicates stay in the inbox until someone clears them manually.

**Independent Test**: Load a copy of the production shape of data (duplicates from both causes,
acknowledged and resolved alerts mixed in), run the migration, and check the results below.

**Acceptance Scenarios**:

1. **Given** several open alerts for the same entity and alert kind, **When** the migration runs,
   **Then** the oldest one stays open, the others are closed as duplicates, and none of them is
   marked as acknowledged by an operator.
2. **Given** an entity whose latest history rows are `not_evaluated` after earlier evaluated rows,
   **When** the migration runs, **Then** its known status is the last evaluated status and it is
   marked stale since the first of those `not_evaluated` rows.
3. **Given** the migration has already run, **When** it runs again, **Then** nothing changes.
4. **Given** an open alert whose entity is currently `safe`, **When** the migration runs, **Then**
   the alert is resolved, the same way a run would resolve it.

### Edge Cases

- A DNS name with several records (round-robin `A` records) has one alert per (zone, name, type)
  today while findings are per record content. The alert's entity keeps today's alert granularity;
  the alert resolves only when every record behind it is evaluated safe.
- An entity disappears from Cloudflare (a deleted Worker or record). It is absent from successful
  runs. Its alert is not resolved by absence alone; after it has been absent from every successful
  run for the retention period, its known state is marked as gone and its open alert is resolved as
  "entity no longer exists".
- An entity is renamed in Cloudflare. It appears as a new entity; the old one follows the
  disappearance rule above.
- A status moves `critical → warning`. The open alert is not resolved and no new one is opened; the
  alert shows the current severity.
- An interactive re-scan and a scheduled run of the same module overlap. The outcome is the same as
  if they ran one after the other; no entity ends with two open alerts.
- The clock of a run is older than an entity's last known evaluation (out-of-order completion). The
  older result does not overwrite the newer known state.
- A module with zero entities (an account with no R2 buckets) completes successfully and is shown as
  empty, not as stale.

## Requirements _(mandatory)_

### Functional Requirements

**Known state**

- **FR-001**: For every audited entity in every module, the system MUST keep its known state: the
  last evaluated status (`safe`, `warning` or `critical`), when it was last evaluated, when it was
  last seen in any run, and, if the latest runs could not evaluate it, since when it is stale.
- **FR-002**: A `not_evaluated` result, a run that fails before listing its entities, and an entity
  missing from a run MUST NOT change an entity's last evaluated status.
- **FR-003**: The known state MUST be updated by the same shared audit logic for interactive and
  scheduled runs (constitution Principle III), in the same run that records the findings.
- **FR-004**: Module dashboards, the Overview and the account-wide posture summary MUST show each
  entity's known state, and MUST show when an entity's status is stale and since when.

**Alert lifecycle**

- **FR-005**: There MUST be at most one open alert per entity and alert kind at any time, in every
  module. An alert is open when it is neither acknowledged nor resolved.
- **FR-006**: An alert MUST be opened only when an entity's last evaluated status becomes `warning`
  or `critical` and the entity has no open alert of that kind.
- **FR-007**: When an entity with an open alert is evaluated with a different problem status, the
  system MUST update that alert's current severity and record when it changed, instead of opening
  another alert.
- **FR-008**: An open alert MUST be resolved only when its entity is evaluated `safe`, or by the
  disappearance rule in Edge Cases. Data gaps MUST NOT resolve it.
- **FR-009**: An acknowledged alert MUST suppress new alerts for the same entity and kind until the
  entity has been evaluated `safe` at least once after the acknowledgement.
- **FR-010**: Alert counts shown anywhere (Overview, inbox totals, stat cards) MUST be computed from
  the same set of open alerts, so that they agree with each other.

**Bounded reads**

- **FR-011**: The "what changed" digest, the 14-day trend, module dashboards and the Overview MUST
  NOT read a table's whole finding history to compute current or past state; the work for one
  request MUST depend on the number of entities and the requested window, not on how long history
  has been kept.
- **FR-012**: The digest and the trend MUST return the same results as today's implementation for
  the same underlying data inside the retention period, except where today's results were caused by
  the failures in the Background section.
- **FR-013**: A digest cutoff older than the retained history MUST be answered against the oldest
  retained state, with the response stating the effective cutoff.

**Retention**

- **FR-014**: The system MUST remove finding history older than the retention period of 90 days
  (every run inside the period is kept; nothing older is kept, status changes included)
  automatically from the scheduled handler.
- **FR-015**: Removal MUST run in bounded batches per scheduled run so that the audits of the same
  run always complete, and a removal failure MUST NOT fail the audits; it MUST be reported to error
  monitoring.
- **FR-016**: Alerts, the known state of entities, users and the operator audit log MUST NOT be
  removed by retention.
- **FR-017**: The retention period MUST be documented in the README.

**Migration**

- **FR-018**: The first deployment MUST derive every entity's known state from the existing history,
  applying FR-001 and FR-002.
- **FR-019**: The first deployment MUST close duplicate open alerts so that FR-005 holds, keeping
  the oldest open alert per entity and kind; closed duplicates MUST be distinguishable from operator
  acknowledgements and automatic resolutions.
- **FR-020**: The migration MUST be safe to run more than once and MUST NOT write to the operator
  audit log as if an operator had acted (no Cloudflare state is mutated, so Principle IX does not
  apply).

**Observability**

- **FR-021**: A run that fails before listing its entities MUST remain visible as a failed or
  incomplete run (as today) in the module's run status and in error monitoring.

### Key Entities

- **Entity known state**: one per audited entity per module and kind. Identity as today's finding
  identity (e.g. hostname, zone + record name + type + content, application id). Holds last
  evaluated status, last evaluated time, last seen time, stale-since time, and whether the entity is
  gone.
- **Finding (history)**: one row per entity per run, as today. Used for the digest, the trend and
  drill-down history inside the retention period.
- **Alert**: one per problem episode of an entity. Holds the status it opened with, its current
  severity and when that last changed, detection time, acknowledgement, resolution and how it was
  closed (resolved safe, entity gone, closed as duplicate).
- **Run**: one per module evaluation, with trigger, time and whether it completed, as today.

## Success Criteria _(mandatory)_

### Measurable Outcomes

- **SC-001**: After deployment, no entity in production has more than one open alert of the same
  kind, checked daily for 14 days.
- **SC-002**: The number of open alerts in production equals the number of distinct entities with a
  current warning or critical status that has not been acknowledged (today: about 710 open alerts
  for under 200 such entities).
- **SC-003**: A run that fails before listing its entities, followed by a successful run with
  unchanged statuses, opens zero alerts — shown by a test for every module and by production data
  over the next 14 days.
- **SC-004**: The Overview and the "what changed" feed load in under 2 seconds for the default
  window, and take the same time on one year of seeded history as on one day.
- **SC-005**: No single read made by the digest, the trend or a dashboard examines more than 10
  times the number of entities in the module (today: up to 1.5 million rows for about 200 DNS
  records).
- **SC-006**: Database size stops growing once history reaches the retention period, give or take
  the growth in the number of entities.
- **SC-007**: Every hourly scheduled audit keeps completing in every module (24 runs a day) while
  pruning runs.

## Assumptions

- The Overview stat cards and the inbox mismatch in #537 will be re-checked after this feature; if
  they still disagree once duplicates are gone, it stays a separate bug.
- The intermittent Security Insights failure (#578) and the Bot Fight Mode permission (#577) are
  fixed separately; this feature only stops them from creating duplicate alerts.
- The "what changed" UI keeps its default 24-hour window; only the API accepts other cutoffs.
- The disappearance rule in Edge Cases uses the retention period as the absence period, so no
  additional setting is introduced.
- Acknowledging an alert remains local FlareTower state, not a Cloudflare mutation, so it continues
  not to write `audit_log` entries (unchanged behaviour).
- No new Cloudflare API token scope is needed: the feature changes only how FlareTower stores and
  reads its own data.
- Alert identity keeps today's granularity per alert kind (e.g. DNS alerts per zone + name + type),
  so existing alert links stay valid.
