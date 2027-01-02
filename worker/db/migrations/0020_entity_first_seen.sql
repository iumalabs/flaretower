-- specs/029-findings-state-model (#590): when each entity was first seen, so the 14-day trend shows
-- no data for the days before an entity existed, also for an entity never evaluated successfully
-- (it has no status change to replay). recordRun() keeps it at the earliest sighting.
-- Generated from worker/modules/audit/sources.ts, like 0019. Each findings table is read once.

ALTER TABLE entity_state ADD COLUMN first_seen_at TEXT;

-- The Worker of 1.19.0 keeps running until this release deploys, and inserts new entities without
-- first_seen_at. Their first sighting is the run that inserted them.
CREATE TRIGGER entity_state_first_seen AFTER INSERT ON entity_state WHEN NEW.first_seen_at IS NULL
BEGIN UPDATE entity_state SET first_seen_at = NEW.last_seen_at WHERE source = NEW.source AND entity_key = NEW.entity_key; END;

WITH first AS MATERIALIZED (
  SELECT json_array(hostname) AS entity_key, MIN(evaluated_at) AS seen
  FROM exposure_findings GROUP BY hostname
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'exposure/hostname' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_name, record_name, record_type, content) AS entity_key, MIN(evaluated_at) AS seen
  FROM dns_findings GROUP BY zone_name, record_name, record_type, content
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'dns/record' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(app_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM zt_app_findings GROUP BY app_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'zero-trust/application' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(token_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM zt_token_findings GROUP BY token_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'zero-trust/service_token' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(project_name, domain_name) AS entity_key, MIN(evaluated_at) AS seen
  FROM pages_domain_findings GROUP BY project_name, domain_name
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'pages/domain' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(project_name) AS entity_key, MIN(evaluated_at) AS seen
  FROM pages_subdomain_findings GROUP BY project_name
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'pages/subdomain' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(project_name) AS entity_key, MIN(evaluated_at) AS seen
  FROM pages_deployment_findings GROUP BY project_name
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'pages/deployment' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(bucket_name) AS entity_key, MIN(evaluated_at) AS seen
  FROM r2_bucket_findings GROUP BY bucket_name
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'storage/r2_bucket' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(namespace_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM kv_namespace_findings GROUP BY namespace_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'storage/kv_namespace' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(database_uuid) AS entity_key, MIN(evaluated_at) AS seen
  FROM d1_database_findings GROUP BY database_uuid
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'storage/d1_database' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM ssl_tls_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/ssl_tls' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM dnssec_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/dnssec' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM waf_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/waf' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM rate_limiting_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/rate_limiting' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM bot_fight_mode_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/bot_fight_mode' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM always_https_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/always_https' AND first_seen_at IS NULL;

WITH first AS MATERIALIZED (
  SELECT json_array(zone_id) AS entity_key, MIN(evaluated_at) AS seen
  FROM min_tls_findings GROUP BY zone_id
)
UPDATE entity_state SET first_seen_at = COALESCE(
  (SELECT f.seen FROM first f WHERE f.entity_key = entity_state.entity_key), last_seen_at)
WHERE source = 'security/min_tls' AND first_seen_at IS NULL;

-- The status changes of the last 90 days, rebuilt from the findings. The writer of 1.19.0 did not
-- log an evaluation that committed behind a newer one, and the digest and the trend now read only
-- this table. Derived as worker/state/record-run.ts does for a late evaluation: one row per run (the
-- worse status if an entity is listed twice; runs with the same time in run_id order), not_evaluated
-- skipped, a change wherever the status differs from the evaluation before (NULL before the first
-- one). Only entities with a known state: findings whose state write failed never became history.
DELETE FROM status_changes;

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'exposure/hostname', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(hostname) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM exposure_findings
    WHERE status <> 'not_evaluated' AND hostname NOT LIKE '(%)' AND hostname NOT LIKE '%<unknown>%'
    GROUP BY hostname, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'exposure/hostname')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'dns/record', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_name, record_name, record_type, content) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM dns_findings
    WHERE status <> 'not_evaluated' AND zone_name NOT LIKE '(%)' AND zone_name NOT LIKE '%<unknown>%' AND record_name NOT LIKE '(%)' AND record_name NOT LIKE '%<unknown>%' AND record_type NOT LIKE '(%)' AND record_type NOT LIKE '%<unknown>%'
    GROUP BY zone_name, record_name, record_type, content, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'dns/record')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'zero-trust/application', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(app_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM zt_app_findings
    WHERE status <> 'not_evaluated' AND app_id NOT LIKE '(%)' AND app_id NOT LIKE '%<unknown>%'
    GROUP BY app_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'zero-trust/application')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'zero-trust/service_token', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(token_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM zt_token_findings
    WHERE status <> 'not_evaluated' AND token_id NOT LIKE '(%)' AND token_id NOT LIKE '%<unknown>%'
    GROUP BY token_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'zero-trust/service_token')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'pages/domain', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(project_name, domain_name) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM pages_domain_findings
    WHERE status <> 'not_evaluated' AND project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%' AND domain_name NOT LIKE '(%)' AND domain_name NOT LIKE '%<unknown>%'
    GROUP BY project_name, domain_name, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'pages/domain')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'pages/subdomain', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(project_name) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM pages_subdomain_findings
    WHERE status <> 'not_evaluated' AND project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%'
    GROUP BY project_name, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'pages/subdomain')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'pages/deployment', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(project_name) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM pages_deployment_findings
    WHERE status <> 'not_evaluated' AND project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%'
    GROUP BY project_name, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'pages/deployment')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'storage/r2_bucket', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(bucket_name) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM r2_bucket_findings
    WHERE status <> 'not_evaluated' AND bucket_name NOT LIKE '(%)' AND bucket_name NOT LIKE '%<unknown>%'
    GROUP BY bucket_name, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'storage/r2_bucket')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'storage/kv_namespace', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(namespace_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM kv_namespace_findings
    WHERE status <> 'not_evaluated' AND namespace_id NOT LIKE '(%)' AND namespace_id NOT LIKE '%<unknown>%'
    GROUP BY namespace_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'storage/kv_namespace')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'storage/d1_database', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(database_uuid) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM d1_database_findings
    WHERE status <> 'not_evaluated' AND database_uuid NOT LIKE '(%)' AND database_uuid NOT LIKE '%<unknown>%'
    GROUP BY database_uuid, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'storage/d1_database')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/ssl_tls', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM ssl_tls_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/ssl_tls')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/dnssec', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM dnssec_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/dnssec')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/waf', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM waf_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/waf')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/rate_limiting', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM rate_limiting_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/rate_limiting')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/bot_fight_mode', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM bot_fight_mode_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/bot_fight_mode')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/always_https', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM always_https_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/always_https')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/min_tls', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT entity_key, evaluated_at, run_id, status,
    LAG(status) OVER (PARTITION BY entity_key ORDER BY evaluated_at, run_id) AS prev
  FROM (
    SELECT json_array(zone_id) AS entity_key, evaluated_at, run_id,
      CASE MAX(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)
        WHEN 2 THEN 'critical' WHEN 1 THEN 'warning' ELSE 'safe' END AS status
    FROM min_tls_findings
    WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
    GROUP BY zone_id, evaluated_at, run_id
  )
) c
WHERE c.prev IS NOT c.status
  AND c.entity_key IN (SELECT entity_key FROM entity_state WHERE source = 'security/min_tls')
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');

