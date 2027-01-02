# Data Model: Findings State Model

All new tables are generic across the 17 audit sources listed in `worker/modules/audit/sources.ts`.
`source` is `"<module>/<kind>"` (e.g. `dns/record`, `security/min_tls`), taken from that registry
only — never from request input.

## entity_state (new)

One row per audited entity. Never pruned.

| column                  | type          | notes                                                                                                                                  |
| ----------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                | TEXT NOT NULL | `module/kind`                                                                                                                          |
| `entity_key`            | TEXT NOT NULL | JSON array of the source's `findingIdentityColumns` values                                                                             |
| `alert_key`             | TEXT NOT NULL | JSON array of the source's `alertKeyColumns` values (equal to `entity_key` except DNS)                                                 |
| `identity_json`         | TEXT NOT NULL | JSON object of identity and label columns, for display and for writing alerts                                                          |
| `last_status`           | TEXT          | `safe` / `warning` / `critical`; NULL if never evaluated successfully                                                                  |
| `last_evaluated_at`     | TEXT          | time of the run that produced `last_status`                                                                                            |
| `previous_evaluated_at` | TEXT          | the evaluation before `last_evaluated_at` (or a later-committed one between them); a late `safe` after it ends an acknowledged episode |
| `last_seen_at`          | TEXT NOT NULL | last non-failed run that listed the entity, whatever its status                                                                        |
| `first_seen_at` | TEXT | earliest sighting (migration 0020, backfilled from the findings); the trend counts an entity only from then on |
| `stale_since`           | TEXT          | first `not_evaluated` after `last_evaluated_at`; NULL when fresh                                                                       |
| `gone_at`               | TEXT          | set when absent from every non-failed run for 90 days                                                                                  |
| `last_run_id`           | TEXT NOT NULL | run that last wrote this row                                                                                                           |

- Primary key `(source, entity_key)`; index `(source, alert_key)`.
- Upsert guard: a write applies only if its run time is not older than `last_seen_at` (out-of-order
  completion, spec Edge Cases).
- Invariants: `not_evaluated` never lands in `last_status`; `stale_since IS NULL` whenever the
  latest listing evaluated the entity.

### State transitions (per entity, per non-failed run)

| run result for entity                     | effect                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| evaluated `safe`/`warning`/`critical`     | `last_status`, `last_evaluated_at`, `last_seen_at` set; `stale_since`, `gone_at` cleared |
| `not_evaluated`                           | `last_seen_at` set; `stale_since` set if NULL; `gone_at` cleared                         |
| absent, `last_seen_at` older than 90 days | `gone_at` set                                                                            |
| absent, otherwise                         | nothing                                                                                  |

A `failed` run changes no row.

## status_changes (new)

Append-only log of changes of `last_status`, including first observation. Pruned after 90 days.

| column        | type          | notes                                  |
| ------------- | ------------- | -------------------------------------- |
| `id`          | TEXT PK       | UUID                                   |
| `source`      | TEXT NOT NULL |                                        |
| `entity_key`  | TEXT NOT NULL |                                        |
| `from_status` | TEXT          | NULL on first observation              |
| `to_status`   | TEXT NOT NULL | `safe`/`warning`/`critical`, or `gone` |
| `changed_at`  | TEXT NOT NULL | run time                               |
| `run_id`      | TEXT NOT NULL |                                        |

Indexes: `(changed_at)`, `(source, entity_key, changed_at)`.

## audit_runs (new)

One row per module run, interactive or scheduled. Pruned after 90 days.

| column                | type             | notes                                                           |
| --------------------- | ---------------- | --------------------------------------------------------------- |
| `run_id`              | TEXT PK          | the run id already written to findings                          |
| `module`              | TEXT NOT NULL    | `exposure`, `dns`, `zero-trust`, `pages`, `storage`, `security` |
| `run_trigger`         | TEXT NOT NULL    | `interactive` / `scheduled`                                     |
| `evaluated_at`        | TEXT NOT NULL    | same value as the findings' `evaluated_at`                      |
| `outcome`             | TEXT NOT NULL    | `complete` / `partial` / `failed`                               |
| `entity_count`        | INTEGER NOT NULL |                                                                 |
| `not_evaluated_count` | INTEGER NOT NULL |                                                                 |

Index `(module, evaluated_at)`. A module run spanning several sources (security has 7) is one row; a
source whose own listing failed inside an otherwise successful run counts as failed for that source
only (its entities are absent, not `not_evaluated`, so nothing changes for them).

## state_versions (new)

One row per module (`exposure`, `dns`, `zero-trust`, `pages`, `storage`, `security`): an optimistic
lock. Each `recordRun()` batch first runs
`UPDATE state_versions SET version = version + 1,
writer = <run_id> WHERE module = ? AND version = <read version>`,
and every other statement of the batch only takes effect while that claim holds. A run that lost the
race to an overlapping run reads the state again and recomputes (up to 5 attempts).

| column    | type             | notes                                          |
| --------- | ---------------- | ---------------------------------------------- |
| `module`  | TEXT PK          |                                                |
| `version` | INTEGER NOT NULL | incremented by every state write of the module |
| `writer`  | TEXT NOT NULL    | run id of the last writer                      |

## Alert tables (17, changed)

New columns on every `*_alerts` table:

| column              | type | notes                                                                          |
| ------------------- | ---- | ------------------------------------------------------------------------------ |
| `current_status`    | TEXT | current severity of an open alert; initialised from `new_status`               |
| `status_changed_at` | TEXT | when `current_status` last changed; NULL until it changes                      |
| `closed_reason`     | TEXT | `resolved` / `entity_gone` / `duplicate`; NULL while open or when acknowledged |

- Partial unique index per table on its alert key columns
  `WHERE acknowledged_at IS NULL AND resolved_at IS NULL`.
- Alert key columns (`alertKeyColumns`, new field in `sources.ts`):

| alert table               | alert key                             |
| ------------------------- | ------------------------------------- |
| `exposure_alerts`         | `hostname`                            |
| `dns_alerts`              | `zone_name, record_name, record_type` |
| `zt_app_alerts`           | `app_id`                              |
| `zt_token_alerts`         | `token_id`                            |
| `pages_domain_alerts`     | `project_name, domain_name`           |
| `pages_subdomain_alerts`  | `project_name`                        |
| `pages_deployment_alerts` | `project_name`                        |
| `r2_bucket_alerts`        | `bucket_name`                         |
| `kv_namespace_alerts`     | `namespace_id`                        |
| `d1_database_alerts`      | `database_uuid`                       |
| the 7 security tables     | `zone_id`                             |

- `previous_status` and `new_status` keep their meaning (the transition that opened the alert);
  `current_status` is what the inbox shows.

### Alert lifecycle

```
          open (current_status = warning|critical)
           │            │               │
evaluated safe   operator ack    absent 90 days
           ▼            ▼               ▼
resolved_at,     acknowledged_at   resolved_at,
closed_reason=   (closed_reason    closed_reason=
'resolved'        stays NULL)      'entity_gone'
```

Severity changes between `warning` and `critical` update `current_status` and `status_changed_at` in
place. Duplicates closed by the migration get `closed_reason = 'duplicate'`.

## Findings tables (17, unchanged schema)

Still one row per entity per run, written exactly as today, including failure marker rows. Pruned
after 90 days by `evaluated_at`.
