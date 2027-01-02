# API Contract Changes: Findings State Model

All changes are additive: existing fields keep their names and meaning unless stated. All routes
stay behind Access JWT validation (Principle II). No new route is added.

## GET /api/audit/alerts (Unified Alerts Inbox)

Each alert gains:

| field               | type                      | meaning                                        |
| ------------------- | ------------------------- | ---------------------------------------------- |
| `current_status`    | `"warning" \| "critical"` | severity now; the inbox and Overview show this |
| `status_changed_at` | ISO 8601 \| null          | when `current_status` last changed             |

`new_status` and `previous_status` still describe the transition that opened the alert. The total
and every per-module count are computed from the same set of open alerts (FR-010), at most one per
entity (FR-005).

## GET /api/<module>/alerts

The per-module alert lists gain the same `current_status` and `status_changed_at` fields and follow
the same one-open-alert-per-entity rule.

## GET /api/audit/changes

- Response gains `effective_since` (ISO 8601): the cutoff actually used. Equal to `since` unless
  `since` is older than retained history, in which case it is now minus 90 days, the start of the
  retained status changes (FR-013).
- A read failure reports all 17 sources in `unavailable_sources`: the digest is one read now, not
  one per source.
- `previous_status` / `current_status` are last evaluated statuses. A data gap (`not_evaluated`) is
  no longer reported as a change; `previous_status: null` means the entity did not exist at the
  cutoff.

## GET /api/audit/trend

Shape unchanged. Counts are of known statuses per day; `not_evaluated` counts only entities never
evaluated successfully (as of now, for every day of the window). A read failure reports all 17
sources as unavailable.

## GET /api/audit/summary

Shape unchanged. Counts come from the known state of each entity, so they agree with the inbox. A
stale entity counts as its known status; `not_evaluated` counts entities never evaluated
successfully. Only entities seen in the last 90 days count until the "gone" rule is scheduled (#593).
`evaluated_at` is the latest of the module's last non-failed run and the source's last sighting.

## Module inventory routes

`GET /api/exposure/inventory`, `GET /api/dns/inventory`, `GET /api/zero-trust/inventory`,
`GET /api/pages/inventory`, `GET /api/storage/inventory`, `GET /api/security/inventory` and their
paginated variants:

- The data comes from the latest run whose outcome is not `failed`.
- The response gains `last_run`:

  ```json
  { "last_run": { "run_id": "…", "evaluated_at": "…", "outcome": "complete" | "partial" | "failed" } }
  ```

  When `last_run.outcome` is `failed`, the existing `run_id` / `evaluated_at` fields describe the
  older run the data comes from.
- Each entity row gains `stale_since` (ISO 8601 | null). When a row was `not_evaluated` in that run
  but the entity has a known status, the row's `status` is the known status and `stale_since` is
  set; `reason` keeps the failure reason of the latest run.

## POST /api/<module>/evaluate

Response unchanged (`202 { run_id }`). The run additionally records its outcome and updates the
known state and alerts through the shared state module.
