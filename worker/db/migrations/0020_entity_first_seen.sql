-- specs/029-findings-state-model (#590): when each entity was first seen, so the 14-day trend shows
-- no data for the days before an entity existed, also for an entity never evaluated successfully
-- (it has no status change to replay). recordRun() keeps it at the earliest sighting.
-- Generated from worker/modules/audit/sources.ts, like 0019. Each findings table is read once.

ALTER TABLE entity_state ADD COLUMN first_seen_at TEXT;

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

