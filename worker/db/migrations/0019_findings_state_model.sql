-- specs/029-findings-state-model (issue #585; fixes #580, #581): an explicit known state per
-- audited entity, a log of its status changes, one row per module run, and at most one open alert
-- per entity. See specs/029-findings-state-model/data-model.md and research.md §6.
--
-- Generated from worker/modules/audit/sources.ts (AUDIT_SOURCES); the alert key columns and the
-- placeholder rule (an alert key value in parentheses such as '(unavailable)', or containing
-- '<unknown>', marks a failed listing or a marker row, never an entity) must match worker/state/keys.ts.
--
-- Steps 1, 2 and 4 change the schema. Steps 3, 5, 6 and 7 change data and are idempotent: running them
-- again changes nothing (FR-020). No step writes audit_log or sets acknowledged_at.

-- Step 1: new tables ------------------------------------------------------------------------------

CREATE TABLE entity_state (
  source TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  identity_json TEXT NOT NULL,
  last_status TEXT
    CHECK (last_status IS NULL OR last_status IN ('safe', 'warning', 'critical')),
  last_evaluated_at TEXT,
  -- The evaluation before last_evaluated_at: a late result of an overlapping run between the two
  -- can end an acknowledged episode (worker/state/transitions.ts lateRecovery).
  previous_evaluated_at TEXT,
  last_seen_at TEXT NOT NULL,
  stale_since TEXT,
  gone_at TEXT,
  last_run_id TEXT NOT NULL,
  PRIMARY KEY (source, entity_key)
);

CREATE INDEX idx_entity_state_alert_key ON entity_state(source, alert_key);

CREATE TABLE status_changes (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  from_status TEXT
    CHECK (from_status IS NULL OR from_status IN ('safe', 'warning', 'critical')),
  to_status TEXT NOT NULL
    CHECK (to_status IN ('safe', 'warning', 'critical', 'gone')),
  changed_at TEXT NOT NULL,
  run_id TEXT NOT NULL
);

CREATE INDEX idx_status_changes_changed_at ON status_changes(changed_at);
CREATE INDEX idx_status_changes_entity ON status_changes(source, entity_key, changed_at);

CREATE TABLE audit_runs (
  run_id TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  run_trigger TEXT NOT NULL CHECK (run_trigger IN ('interactive', 'scheduled')),
  evaluated_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('complete', 'partial', 'failed')),
  entity_count INTEGER NOT NULL,
  not_evaluated_count INTEGER NOT NULL
);

CREATE INDEX idx_audit_runs_module_evaluated_at ON audit_runs(module, evaluated_at);

-- One row per module: an optimistic lock so that two overlapping runs of a module never both apply
-- transitions computed from the same old state (worker/state/record-run.ts).
CREATE TABLE state_versions (
  module TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0,
  writer TEXT NOT NULL DEFAULT ''
);

INSERT INTO state_versions (module) VALUES ('exposure') ON CONFLICT (module) DO NOTHING;
INSERT INTO state_versions (module) VALUES ('dns') ON CONFLICT (module) DO NOTHING;
INSERT INTO state_versions (module) VALUES ('zero-trust') ON CONFLICT (module) DO NOTHING;
INSERT INTO state_versions (module) VALUES ('pages') ON CONFLICT (module) DO NOTHING;
INSERT INTO state_versions (module) VALUES ('storage') ON CONFLICT (module) DO NOTHING;
INSERT INTO state_versions (module) VALUES ('security') ON CONFLICT (module) DO NOTHING;

-- Step 2: alert severity and close reason ---------------------------------------------------------
-- current_status: the severity an open alert has now (new_status keeps the one it opened with).
-- closed_reason: 'resolved' | 'entity_gone' | 'duplicate'; NULL while open or when acknowledged.

ALTER TABLE exposure_alerts ADD COLUMN current_status TEXT;
ALTER TABLE exposure_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE exposure_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE dns_alerts ADD COLUMN current_status TEXT;
ALTER TABLE dns_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE dns_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE zt_app_alerts ADD COLUMN current_status TEXT;
ALTER TABLE zt_app_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE zt_app_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE zt_token_alerts ADD COLUMN current_status TEXT;
ALTER TABLE zt_token_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE zt_token_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE pages_domain_alerts ADD COLUMN current_status TEXT;
ALTER TABLE pages_domain_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE pages_domain_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE pages_subdomain_alerts ADD COLUMN current_status TEXT;
ALTER TABLE pages_subdomain_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE pages_subdomain_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE pages_deployment_alerts ADD COLUMN current_status TEXT;
ALTER TABLE pages_deployment_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE pages_deployment_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE r2_bucket_alerts ADD COLUMN current_status TEXT;
ALTER TABLE r2_bucket_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE r2_bucket_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE kv_namespace_alerts ADD COLUMN current_status TEXT;
ALTER TABLE kv_namespace_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE kv_namespace_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE d1_database_alerts ADD COLUMN current_status TEXT;
ALTER TABLE d1_database_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE d1_database_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE ssl_tls_alerts ADD COLUMN current_status TEXT;
ALTER TABLE ssl_tls_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE ssl_tls_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE dnssec_alerts ADD COLUMN current_status TEXT;
ALTER TABLE dnssec_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE dnssec_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE waf_alerts ADD COLUMN current_status TEXT;
ALTER TABLE waf_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE waf_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE rate_limiting_alerts ADD COLUMN current_status TEXT;
ALTER TABLE rate_limiting_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE rate_limiting_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE bot_fight_mode_alerts ADD COLUMN current_status TEXT;
ALTER TABLE bot_fight_mode_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE bot_fight_mode_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE always_https_alerts ADD COLUMN current_status TEXT;
ALTER TABLE always_https_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE always_https_alerts ADD COLUMN closed_reason TEXT;
ALTER TABLE min_tls_alerts ADD COLUMN current_status TEXT;
ALTER TABLE min_tls_alerts ADD COLUMN status_changed_at TEXT;
ALTER TABLE min_tls_alerts ADD COLUMN closed_reason TEXT;

-- Step 3: close duplicate open alerts (data) ------------------------------------------------------
-- The oldest open alert per alert key stays open and takes the newest duplicate's severity; the
-- others are closed as 'duplicate' — never as acknowledged (FR-019).

UPDATE exposure_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE exposure_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM exposure_alerts d
    WHERE d.hostname = exposure_alerts.hostname AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM exposure_alerts d
    WHERE d.hostname = exposure_alerts.hostname AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM exposure_alerts d
    WHERE d.hostname = exposure_alerts.hostname AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE exposure_alerts.acknowledged_at IS NULL AND exposure_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM exposure_alerts o WHERE o.hostname = exposure_alerts.hostname AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> exposure_alerts.id
);
UPDATE exposure_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE exposure_alerts.acknowledged_at IS NULL AND exposure_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM exposure_alerts o
  WHERE o.hostname = exposure_alerts.hostname AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < exposure_alerts.detected_at OR (o.detected_at = exposure_alerts.detected_at AND o.id < exposure_alerts.id))
);

UPDATE dns_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE dns_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM dns_alerts d
    WHERE d.zone_name = dns_alerts.zone_name AND d.record_name = dns_alerts.record_name AND d.record_type = dns_alerts.record_type AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM dns_alerts d
    WHERE d.zone_name = dns_alerts.zone_name AND d.record_name = dns_alerts.record_name AND d.record_type = dns_alerts.record_type AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM dns_alerts d
    WHERE d.zone_name = dns_alerts.zone_name AND d.record_name = dns_alerts.record_name AND d.record_type = dns_alerts.record_type AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE dns_alerts.acknowledged_at IS NULL AND dns_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM dns_alerts o WHERE o.zone_name = dns_alerts.zone_name AND o.record_name = dns_alerts.record_name AND o.record_type = dns_alerts.record_type AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> dns_alerts.id
);
UPDATE dns_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE dns_alerts.acknowledged_at IS NULL AND dns_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM dns_alerts o
  WHERE o.zone_name = dns_alerts.zone_name AND o.record_name = dns_alerts.record_name AND o.record_type = dns_alerts.record_type AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < dns_alerts.detected_at OR (o.detected_at = dns_alerts.detected_at AND o.id < dns_alerts.id))
);

UPDATE zt_app_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE zt_app_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM zt_app_alerts d
    WHERE d.app_id = zt_app_alerts.app_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM zt_app_alerts d
    WHERE d.app_id = zt_app_alerts.app_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM zt_app_alerts d
    WHERE d.app_id = zt_app_alerts.app_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE zt_app_alerts.acknowledged_at IS NULL AND zt_app_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM zt_app_alerts o WHERE o.app_id = zt_app_alerts.app_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> zt_app_alerts.id
);
UPDATE zt_app_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE zt_app_alerts.acknowledged_at IS NULL AND zt_app_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM zt_app_alerts o
  WHERE o.app_id = zt_app_alerts.app_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < zt_app_alerts.detected_at OR (o.detected_at = zt_app_alerts.detected_at AND o.id < zt_app_alerts.id))
);

UPDATE zt_token_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE zt_token_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM zt_token_alerts d
    WHERE d.token_id = zt_token_alerts.token_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM zt_token_alerts d
    WHERE d.token_id = zt_token_alerts.token_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM zt_token_alerts d
    WHERE d.token_id = zt_token_alerts.token_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE zt_token_alerts.acknowledged_at IS NULL AND zt_token_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM zt_token_alerts o WHERE o.token_id = zt_token_alerts.token_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> zt_token_alerts.id
);
UPDATE zt_token_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE zt_token_alerts.acknowledged_at IS NULL AND zt_token_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM zt_token_alerts o
  WHERE o.token_id = zt_token_alerts.token_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < zt_token_alerts.detected_at OR (o.detected_at = zt_token_alerts.detected_at AND o.id < zt_token_alerts.id))
);

UPDATE pages_domain_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE pages_domain_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM pages_domain_alerts d
    WHERE d.project_name = pages_domain_alerts.project_name AND d.domain_name = pages_domain_alerts.domain_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM pages_domain_alerts d
    WHERE d.project_name = pages_domain_alerts.project_name AND d.domain_name = pages_domain_alerts.domain_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM pages_domain_alerts d
    WHERE d.project_name = pages_domain_alerts.project_name AND d.domain_name = pages_domain_alerts.domain_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE pages_domain_alerts.acknowledged_at IS NULL AND pages_domain_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM pages_domain_alerts o WHERE o.project_name = pages_domain_alerts.project_name AND o.domain_name = pages_domain_alerts.domain_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> pages_domain_alerts.id
);
UPDATE pages_domain_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE pages_domain_alerts.acknowledged_at IS NULL AND pages_domain_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM pages_domain_alerts o
  WHERE o.project_name = pages_domain_alerts.project_name AND o.domain_name = pages_domain_alerts.domain_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < pages_domain_alerts.detected_at OR (o.detected_at = pages_domain_alerts.detected_at AND o.id < pages_domain_alerts.id))
);

UPDATE pages_subdomain_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE pages_subdomain_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM pages_subdomain_alerts d
    WHERE d.project_name = pages_subdomain_alerts.project_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM pages_subdomain_alerts d
    WHERE d.project_name = pages_subdomain_alerts.project_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM pages_subdomain_alerts d
    WHERE d.project_name = pages_subdomain_alerts.project_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE pages_subdomain_alerts.acknowledged_at IS NULL AND pages_subdomain_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM pages_subdomain_alerts o WHERE o.project_name = pages_subdomain_alerts.project_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> pages_subdomain_alerts.id
);
UPDATE pages_subdomain_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE pages_subdomain_alerts.acknowledged_at IS NULL AND pages_subdomain_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM pages_subdomain_alerts o
  WHERE o.project_name = pages_subdomain_alerts.project_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < pages_subdomain_alerts.detected_at OR (o.detected_at = pages_subdomain_alerts.detected_at AND o.id < pages_subdomain_alerts.id))
);

UPDATE pages_deployment_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE pages_deployment_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM pages_deployment_alerts d
    WHERE d.project_name = pages_deployment_alerts.project_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM pages_deployment_alerts d
    WHERE d.project_name = pages_deployment_alerts.project_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM pages_deployment_alerts d
    WHERE d.project_name = pages_deployment_alerts.project_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE pages_deployment_alerts.acknowledged_at IS NULL AND pages_deployment_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM pages_deployment_alerts o WHERE o.project_name = pages_deployment_alerts.project_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> pages_deployment_alerts.id
);
UPDATE pages_deployment_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE pages_deployment_alerts.acknowledged_at IS NULL AND pages_deployment_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM pages_deployment_alerts o
  WHERE o.project_name = pages_deployment_alerts.project_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < pages_deployment_alerts.detected_at OR (o.detected_at = pages_deployment_alerts.detected_at AND o.id < pages_deployment_alerts.id))
);

UPDATE r2_bucket_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE r2_bucket_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM r2_bucket_alerts d
    WHERE d.bucket_name = r2_bucket_alerts.bucket_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM r2_bucket_alerts d
    WHERE d.bucket_name = r2_bucket_alerts.bucket_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM r2_bucket_alerts d
    WHERE d.bucket_name = r2_bucket_alerts.bucket_name AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE r2_bucket_alerts.acknowledged_at IS NULL AND r2_bucket_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM r2_bucket_alerts o WHERE o.bucket_name = r2_bucket_alerts.bucket_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> r2_bucket_alerts.id
);
UPDATE r2_bucket_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE r2_bucket_alerts.acknowledged_at IS NULL AND r2_bucket_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM r2_bucket_alerts o
  WHERE o.bucket_name = r2_bucket_alerts.bucket_name AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < r2_bucket_alerts.detected_at OR (o.detected_at = r2_bucket_alerts.detected_at AND o.id < r2_bucket_alerts.id))
);

UPDATE kv_namespace_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE kv_namespace_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM kv_namespace_alerts d
    WHERE d.namespace_id = kv_namespace_alerts.namespace_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM kv_namespace_alerts d
    WHERE d.namespace_id = kv_namespace_alerts.namespace_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM kv_namespace_alerts d
    WHERE d.namespace_id = kv_namespace_alerts.namespace_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE kv_namespace_alerts.acknowledged_at IS NULL AND kv_namespace_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM kv_namespace_alerts o WHERE o.namespace_id = kv_namespace_alerts.namespace_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> kv_namespace_alerts.id
);
UPDATE kv_namespace_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE kv_namespace_alerts.acknowledged_at IS NULL AND kv_namespace_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM kv_namespace_alerts o
  WHERE o.namespace_id = kv_namespace_alerts.namespace_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < kv_namespace_alerts.detected_at OR (o.detected_at = kv_namespace_alerts.detected_at AND o.id < kv_namespace_alerts.id))
);

UPDATE d1_database_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE d1_database_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM d1_database_alerts d
    WHERE d.database_uuid = d1_database_alerts.database_uuid AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM d1_database_alerts d
    WHERE d.database_uuid = d1_database_alerts.database_uuid AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM d1_database_alerts d
    WHERE d.database_uuid = d1_database_alerts.database_uuid AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE d1_database_alerts.acknowledged_at IS NULL AND d1_database_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM d1_database_alerts o WHERE o.database_uuid = d1_database_alerts.database_uuid AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> d1_database_alerts.id
);
UPDATE d1_database_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE d1_database_alerts.acknowledged_at IS NULL AND d1_database_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM d1_database_alerts o
  WHERE o.database_uuid = d1_database_alerts.database_uuid AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < d1_database_alerts.detected_at OR (o.detected_at = d1_database_alerts.detected_at AND o.id < d1_database_alerts.id))
);

UPDATE ssl_tls_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE ssl_tls_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM ssl_tls_alerts d
    WHERE d.zone_id = ssl_tls_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM ssl_tls_alerts d
    WHERE d.zone_id = ssl_tls_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM ssl_tls_alerts d
    WHERE d.zone_id = ssl_tls_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE ssl_tls_alerts.acknowledged_at IS NULL AND ssl_tls_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ssl_tls_alerts o WHERE o.zone_id = ssl_tls_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> ssl_tls_alerts.id
);
UPDATE ssl_tls_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE ssl_tls_alerts.acknowledged_at IS NULL AND ssl_tls_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ssl_tls_alerts o
  WHERE o.zone_id = ssl_tls_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < ssl_tls_alerts.detected_at OR (o.detected_at = ssl_tls_alerts.detected_at AND o.id < ssl_tls_alerts.id))
);

UPDATE dnssec_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE dnssec_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM dnssec_alerts d
    WHERE d.zone_id = dnssec_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM dnssec_alerts d
    WHERE d.zone_id = dnssec_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM dnssec_alerts d
    WHERE d.zone_id = dnssec_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE dnssec_alerts.acknowledged_at IS NULL AND dnssec_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM dnssec_alerts o WHERE o.zone_id = dnssec_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> dnssec_alerts.id
);
UPDATE dnssec_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE dnssec_alerts.acknowledged_at IS NULL AND dnssec_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM dnssec_alerts o
  WHERE o.zone_id = dnssec_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < dnssec_alerts.detected_at OR (o.detected_at = dnssec_alerts.detected_at AND o.id < dnssec_alerts.id))
);

UPDATE waf_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE waf_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM waf_alerts d
    WHERE d.zone_id = waf_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM waf_alerts d
    WHERE d.zone_id = waf_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM waf_alerts d
    WHERE d.zone_id = waf_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE waf_alerts.acknowledged_at IS NULL AND waf_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM waf_alerts o WHERE o.zone_id = waf_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> waf_alerts.id
);
UPDATE waf_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE waf_alerts.acknowledged_at IS NULL AND waf_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM waf_alerts o
  WHERE o.zone_id = waf_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < waf_alerts.detected_at OR (o.detected_at = waf_alerts.detected_at AND o.id < waf_alerts.id))
);

UPDATE rate_limiting_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE rate_limiting_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM rate_limiting_alerts d
    WHERE d.zone_id = rate_limiting_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM rate_limiting_alerts d
    WHERE d.zone_id = rate_limiting_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM rate_limiting_alerts d
    WHERE d.zone_id = rate_limiting_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE rate_limiting_alerts.acknowledged_at IS NULL AND rate_limiting_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM rate_limiting_alerts o WHERE o.zone_id = rate_limiting_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> rate_limiting_alerts.id
);
UPDATE rate_limiting_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE rate_limiting_alerts.acknowledged_at IS NULL AND rate_limiting_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM rate_limiting_alerts o
  WHERE o.zone_id = rate_limiting_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < rate_limiting_alerts.detected_at OR (o.detected_at = rate_limiting_alerts.detected_at AND o.id < rate_limiting_alerts.id))
);

UPDATE bot_fight_mode_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE bot_fight_mode_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM bot_fight_mode_alerts d
    WHERE d.zone_id = bot_fight_mode_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM bot_fight_mode_alerts d
    WHERE d.zone_id = bot_fight_mode_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM bot_fight_mode_alerts d
    WHERE d.zone_id = bot_fight_mode_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE bot_fight_mode_alerts.acknowledged_at IS NULL AND bot_fight_mode_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM bot_fight_mode_alerts o WHERE o.zone_id = bot_fight_mode_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> bot_fight_mode_alerts.id
);
UPDATE bot_fight_mode_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE bot_fight_mode_alerts.acknowledged_at IS NULL AND bot_fight_mode_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM bot_fight_mode_alerts o
  WHERE o.zone_id = bot_fight_mode_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < bot_fight_mode_alerts.detected_at OR (o.detected_at = bot_fight_mode_alerts.detected_at AND o.id < bot_fight_mode_alerts.id))
);

UPDATE always_https_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE always_https_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM always_https_alerts d
    WHERE d.zone_id = always_https_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM always_https_alerts d
    WHERE d.zone_id = always_https_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM always_https_alerts d
    WHERE d.zone_id = always_https_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE always_https_alerts.acknowledged_at IS NULL AND always_https_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM always_https_alerts o WHERE o.zone_id = always_https_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> always_https_alerts.id
);
UPDATE always_https_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE always_https_alerts.acknowledged_at IS NULL AND always_https_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM always_https_alerts o
  WHERE o.zone_id = always_https_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < always_https_alerts.detected_at OR (o.detected_at = always_https_alerts.detected_at AND o.id < always_https_alerts.id))
);

UPDATE min_tls_alerts SET current_status = new_status WHERE current_status IS NULL;
UPDATE min_tls_alerts SET
  status_changed_at = CASE WHEN (SELECT d.new_status FROM min_tls_alerts d
    WHERE d.zone_id = min_tls_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1) IS NOT current_status THEN (SELECT d.detected_at FROM min_tls_alerts d
    WHERE d.zone_id = min_tls_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
                           ELSE status_changed_at END,
  current_status = (SELECT d.new_status FROM min_tls_alerts d
    WHERE d.zone_id = min_tls_alerts.zone_id AND d.acknowledged_at IS NULL AND d.resolved_at IS NULL
    ORDER BY d.detected_at DESC, d.id DESC LIMIT 1)
WHERE min_tls_alerts.acknowledged_at IS NULL AND min_tls_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM min_tls_alerts o WHERE o.zone_id = min_tls_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL AND o.id <> min_tls_alerts.id
);
UPDATE min_tls_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'duplicate'
WHERE min_tls_alerts.acknowledged_at IS NULL AND min_tls_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM min_tls_alerts o
  WHERE o.zone_id = min_tls_alerts.zone_id AND o.acknowledged_at IS NULL AND o.resolved_at IS NULL
    AND (o.detected_at < min_tls_alerts.detected_at OR (o.detected_at = min_tls_alerts.detected_at AND o.id < min_tls_alerts.id))
);

-- Step 4: at most one open alert per alert key, enforced by the database (FR-005) -----------------

CREATE UNIQUE INDEX uq_exposure_alerts_open ON exposure_alerts(hostname)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_exposure_alerts_run_id ON exposure_alerts(run_id);
CREATE UNIQUE INDEX uq_dns_alerts_open ON dns_alerts(zone_name, record_name, record_type)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_dns_alerts_run_id ON dns_alerts(run_id);
CREATE UNIQUE INDEX uq_zt_app_alerts_open ON zt_app_alerts(app_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_zt_app_alerts_run_id ON zt_app_alerts(run_id);
CREATE UNIQUE INDEX uq_zt_token_alerts_open ON zt_token_alerts(token_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_zt_token_alerts_run_id ON zt_token_alerts(run_id);
CREATE UNIQUE INDEX uq_pages_domain_alerts_open ON pages_domain_alerts(project_name, domain_name)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_pages_domain_alerts_run_id ON pages_domain_alerts(run_id);
CREATE UNIQUE INDEX uq_pages_subdomain_alerts_open ON pages_subdomain_alerts(project_name)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_pages_subdomain_alerts_run_id ON pages_subdomain_alerts(run_id);
CREATE UNIQUE INDEX uq_pages_deployment_alerts_open ON pages_deployment_alerts(project_name)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_pages_deployment_alerts_run_id ON pages_deployment_alerts(run_id);
CREATE UNIQUE INDEX uq_r2_bucket_alerts_open ON r2_bucket_alerts(bucket_name)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_r2_bucket_alerts_run_id ON r2_bucket_alerts(run_id);
CREATE UNIQUE INDEX uq_kv_namespace_alerts_open ON kv_namespace_alerts(namespace_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_kv_namespace_alerts_run_id ON kv_namespace_alerts(run_id);
CREATE UNIQUE INDEX uq_d1_database_alerts_open ON d1_database_alerts(database_uuid)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_d1_database_alerts_run_id ON d1_database_alerts(run_id);
CREATE UNIQUE INDEX uq_ssl_tls_alerts_open ON ssl_tls_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_ssl_tls_alerts_run_id ON ssl_tls_alerts(run_id);
CREATE UNIQUE INDEX uq_dnssec_alerts_open ON dnssec_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_dnssec_alerts_run_id ON dnssec_alerts(run_id);
CREATE UNIQUE INDEX uq_waf_alerts_open ON waf_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_waf_alerts_run_id ON waf_alerts(run_id);
CREATE UNIQUE INDEX uq_rate_limiting_alerts_open ON rate_limiting_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_rate_limiting_alerts_run_id ON rate_limiting_alerts(run_id);
CREATE UNIQUE INDEX uq_bot_fight_mode_alerts_open ON bot_fight_mode_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_bot_fight_mode_alerts_run_id ON bot_fight_mode_alerts(run_id);
CREATE UNIQUE INDEX uq_always_https_alerts_open ON always_https_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_always_https_alerts_run_id ON always_https_alerts(run_id);
CREATE UNIQUE INDEX uq_min_tls_alerts_open ON min_tls_alerts(zone_id)
  WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_min_tls_alerts_run_id ON min_tls_alerts(run_id);

-- Step 5: known state from history (data) ---------------------------------------------------------
-- last_status is the last evaluated status; not_evaluated never overwrites it (FR-002).
-- stale_since is the first not_evaluated row after it. Status changes of the last 90 days.

WITH g AS (
  SELECT hostname,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM exposure_findings
  WHERE hostname NOT LIKE '(%)' AND hostname NOT LIKE '%<unknown>%'
  GROUP BY hostname
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'exposure/hostname', json_array(g.hostname), json_array(g.hostname),
  (SELECT json_object('hostname', f.hostname) FROM exposure_findings f WHERE f.hostname = g.hostname AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM exposure_findings f WHERE f.hostname = g.hostname AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM exposure_findings f WHERE f.hostname = g.hostname AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM exposure_findings f WHERE f.hostname = g.hostname AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM exposure_findings f WHERE f.hostname = g.hostname AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'exposure/hostname', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(hostname) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY hostname ORDER BY evaluated_at) AS prev
  FROM exposure_findings
  WHERE status <> 'not_evaluated' AND hostname NOT LIKE '(%)' AND hostname NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'exposure/hostname' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_name, record_name, record_type, content,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM dns_findings
  WHERE zone_name NOT LIKE '(%)' AND zone_name NOT LIKE '%<unknown>%' AND record_name NOT LIKE '(%)' AND record_name NOT LIKE '%<unknown>%' AND record_type NOT LIKE '(%)' AND record_type NOT LIKE '%<unknown>%'
  GROUP BY zone_name, record_name, record_type, content
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'dns/record', json_array(g.zone_name, g.record_name, g.record_type, g.content), json_array(g.zone_name, g.record_name, g.record_type),
  (SELECT json_object('zone_name', f.zone_name, 'record_name', f.record_name, 'record_type', f.record_type, 'content', f.content) FROM dns_findings f WHERE f.zone_name = g.zone_name AND f.record_name = g.record_name AND f.record_type = g.record_type AND f.content = g.content AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM dns_findings f WHERE f.zone_name = g.zone_name AND f.record_name = g.record_name AND f.record_type = g.record_type AND f.content = g.content AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM dns_findings f WHERE f.zone_name = g.zone_name AND f.record_name = g.record_name AND f.record_type = g.record_type AND f.content = g.content AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM dns_findings f WHERE f.zone_name = g.zone_name AND f.record_name = g.record_name AND f.record_type = g.record_type AND f.content = g.content AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM dns_findings f WHERE f.zone_name = g.zone_name AND f.record_name = g.record_name AND f.record_type = g.record_type AND f.content = g.content AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'dns/record', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_name, record_name, record_type, content) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_name, record_name, record_type, content ORDER BY evaluated_at) AS prev
  FROM dns_findings
  WHERE status <> 'not_evaluated' AND zone_name NOT LIKE '(%)' AND zone_name NOT LIKE '%<unknown>%' AND record_name NOT LIKE '(%)' AND record_name NOT LIKE '%<unknown>%' AND record_type NOT LIKE '(%)' AND record_type NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'dns/record' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT app_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM zt_app_findings
  WHERE app_id NOT LIKE '(%)' AND app_id NOT LIKE '%<unknown>%'
  GROUP BY app_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'zero-trust/application', json_array(g.app_id), json_array(g.app_id),
  (SELECT json_object('app_id', f.app_id, 'app_domain', f.app_domain) FROM zt_app_findings f WHERE f.app_id = g.app_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM zt_app_findings f WHERE f.app_id = g.app_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM zt_app_findings f WHERE f.app_id = g.app_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM zt_app_findings f WHERE f.app_id = g.app_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM zt_app_findings f WHERE f.app_id = g.app_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'zero-trust/application', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(app_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY app_id ORDER BY evaluated_at) AS prev
  FROM zt_app_findings
  WHERE status <> 'not_evaluated' AND app_id NOT LIKE '(%)' AND app_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'zero-trust/application' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT token_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM zt_token_findings
  WHERE token_id NOT LIKE '(%)' AND token_id NOT LIKE '%<unknown>%'
  GROUP BY token_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'zero-trust/service_token', json_array(g.token_id), json_array(g.token_id),
  (SELECT json_object('token_id', f.token_id, 'token_name', f.token_name) FROM zt_token_findings f WHERE f.token_id = g.token_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM zt_token_findings f WHERE f.token_id = g.token_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM zt_token_findings f WHERE f.token_id = g.token_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM zt_token_findings f WHERE f.token_id = g.token_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM zt_token_findings f WHERE f.token_id = g.token_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'zero-trust/service_token', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(token_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY token_id ORDER BY evaluated_at) AS prev
  FROM zt_token_findings
  WHERE status <> 'not_evaluated' AND token_id NOT LIKE '(%)' AND token_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'zero-trust/service_token' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT project_name, domain_name,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM pages_domain_findings
  WHERE project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%' AND domain_name NOT LIKE '(%)' AND domain_name NOT LIKE '%<unknown>%'
  GROUP BY project_name, domain_name
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'pages/domain', json_array(g.project_name, g.domain_name), json_array(g.project_name, g.domain_name),
  (SELECT json_object('project_name', f.project_name, 'domain_name', f.domain_name) FROM pages_domain_findings f WHERE f.project_name = g.project_name AND f.domain_name = g.domain_name AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM pages_domain_findings f WHERE f.project_name = g.project_name AND f.domain_name = g.domain_name AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM pages_domain_findings f WHERE f.project_name = g.project_name AND f.domain_name = g.domain_name AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM pages_domain_findings f WHERE f.project_name = g.project_name AND f.domain_name = g.domain_name AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM pages_domain_findings f WHERE f.project_name = g.project_name AND f.domain_name = g.domain_name AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'pages/domain', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(project_name, domain_name) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY project_name, domain_name ORDER BY evaluated_at) AS prev
  FROM pages_domain_findings
  WHERE status <> 'not_evaluated' AND project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%' AND domain_name NOT LIKE '(%)' AND domain_name NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'pages/domain' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT project_name,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM pages_subdomain_findings
  WHERE project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%'
  GROUP BY project_name
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'pages/subdomain', json_array(g.project_name), json_array(g.project_name),
  (SELECT json_object('project_name', f.project_name, 'subdomain', f.subdomain) FROM pages_subdomain_findings f WHERE f.project_name = g.project_name AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM pages_subdomain_findings f WHERE f.project_name = g.project_name AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM pages_subdomain_findings f WHERE f.project_name = g.project_name AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM pages_subdomain_findings f WHERE f.project_name = g.project_name AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM pages_subdomain_findings f WHERE f.project_name = g.project_name AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'pages/subdomain', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(project_name) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY project_name ORDER BY evaluated_at) AS prev
  FROM pages_subdomain_findings
  WHERE status <> 'not_evaluated' AND project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'pages/subdomain' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT project_name,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM pages_deployment_findings
  WHERE project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%'
  GROUP BY project_name
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'pages/deployment', json_array(g.project_name), json_array(g.project_name),
  (SELECT json_object('project_name', f.project_name, 'deployment_id', f.deployment_id) FROM pages_deployment_findings f WHERE f.project_name = g.project_name AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM pages_deployment_findings f WHERE f.project_name = g.project_name AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM pages_deployment_findings f WHERE f.project_name = g.project_name AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM pages_deployment_findings f WHERE f.project_name = g.project_name AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM pages_deployment_findings f WHERE f.project_name = g.project_name AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'pages/deployment', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(project_name) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY project_name ORDER BY evaluated_at) AS prev
  FROM pages_deployment_findings
  WHERE status <> 'not_evaluated' AND project_name NOT LIKE '(%)' AND project_name NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'pages/deployment' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT bucket_name,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM r2_bucket_findings
  WHERE bucket_name NOT LIKE '(%)' AND bucket_name NOT LIKE '%<unknown>%'
  GROUP BY bucket_name
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'storage/r2_bucket', json_array(g.bucket_name), json_array(g.bucket_name),
  (SELECT json_object('bucket_name', f.bucket_name) FROM r2_bucket_findings f WHERE f.bucket_name = g.bucket_name AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM r2_bucket_findings f WHERE f.bucket_name = g.bucket_name AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM r2_bucket_findings f WHERE f.bucket_name = g.bucket_name AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM r2_bucket_findings f WHERE f.bucket_name = g.bucket_name AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM r2_bucket_findings f WHERE f.bucket_name = g.bucket_name AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'storage/r2_bucket', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(bucket_name) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY bucket_name ORDER BY evaluated_at) AS prev
  FROM r2_bucket_findings
  WHERE status <> 'not_evaluated' AND bucket_name NOT LIKE '(%)' AND bucket_name NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'storage/r2_bucket' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT namespace_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM kv_namespace_findings
  WHERE namespace_id NOT LIKE '(%)' AND namespace_id NOT LIKE '%<unknown>%'
  GROUP BY namespace_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'storage/kv_namespace', json_array(g.namespace_id), json_array(g.namespace_id),
  (SELECT json_object('namespace_id', f.namespace_id, 'title', f.title) FROM kv_namespace_findings f WHERE f.namespace_id = g.namespace_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM kv_namespace_findings f WHERE f.namespace_id = g.namespace_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM kv_namespace_findings f WHERE f.namespace_id = g.namespace_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM kv_namespace_findings f WHERE f.namespace_id = g.namespace_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM kv_namespace_findings f WHERE f.namespace_id = g.namespace_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'storage/kv_namespace', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(namespace_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY namespace_id ORDER BY evaluated_at) AS prev
  FROM kv_namespace_findings
  WHERE status <> 'not_evaluated' AND namespace_id NOT LIKE '(%)' AND namespace_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'storage/kv_namespace' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT database_uuid,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM d1_database_findings
  WHERE database_uuid NOT LIKE '(%)' AND database_uuid NOT LIKE '%<unknown>%'
  GROUP BY database_uuid
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'storage/d1_database', json_array(g.database_uuid), json_array(g.database_uuid),
  (SELECT json_object('database_uuid', f.database_uuid, 'name', f.name) FROM d1_database_findings f WHERE f.database_uuid = g.database_uuid AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM d1_database_findings f WHERE f.database_uuid = g.database_uuid AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM d1_database_findings f WHERE f.database_uuid = g.database_uuid AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM d1_database_findings f WHERE f.database_uuid = g.database_uuid AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM d1_database_findings f WHERE f.database_uuid = g.database_uuid AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'storage/d1_database', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(database_uuid) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY database_uuid ORDER BY evaluated_at) AS prev
  FROM d1_database_findings
  WHERE status <> 'not_evaluated' AND database_uuid NOT LIKE '(%)' AND database_uuid NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'storage/d1_database' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM ssl_tls_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/ssl_tls', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM ssl_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM ssl_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM ssl_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM ssl_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM ssl_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/ssl_tls', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM ssl_tls_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/ssl_tls' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM dnssec_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/dnssec', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM dnssec_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM dnssec_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM dnssec_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM dnssec_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM dnssec_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/dnssec', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM dnssec_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/dnssec' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM waf_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/waf', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM waf_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM waf_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM waf_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM waf_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM waf_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/waf', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM waf_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/waf' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM rate_limiting_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/rate_limiting', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM rate_limiting_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM rate_limiting_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM rate_limiting_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM rate_limiting_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM rate_limiting_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/rate_limiting', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM rate_limiting_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/rate_limiting' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM bot_fight_mode_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/bot_fight_mode', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM bot_fight_mode_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM bot_fight_mode_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM bot_fight_mode_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM bot_fight_mode_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM bot_fight_mode_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/bot_fight_mode', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM bot_fight_mode_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/bot_fight_mode' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM always_https_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/always_https', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM always_https_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM always_https_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM always_https_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM always_https_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM always_https_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/always_https', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM always_https_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/always_https' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

WITH g AS (
  SELECT zone_id,
    MAX(evaluated_at) AS seen,
    MAX(CASE WHEN status <> 'not_evaluated' THEN evaluated_at END) AS evald
  FROM min_tls_findings
  WHERE zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
  GROUP BY zone_id
)
INSERT INTO entity_state
  (source, entity_key, alert_key, identity_json, last_status, last_evaluated_at,
   previous_evaluated_at, last_seen_at, stale_since, gone_at, last_run_id)
SELECT 'security/min_tls', json_array(g.zone_id), json_array(g.zone_id),
  (SELECT json_object('zone_id', f.zone_id, 'zone_name', f.zone_name) FROM min_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1),
  (SELECT f.status FROM min_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.evald
     AND f.status <> 'not_evaluated' LIMIT 1),
  g.evald,
  (SELECT MAX(f.evaluated_at) FROM min_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at < g.evald
     AND f.status <> 'not_evaluated'),
  g.seen,
  CASE WHEN g.evald IS NOT NULL AND g.seen > g.evald THEN
    (SELECT MIN(f.evaluated_at) FROM min_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at > g.evald)
  END,
  NULL,
  (SELECT f.run_id FROM min_tls_findings f WHERE f.zone_id = g.zone_id AND f.evaluated_at = g.seen LIMIT 1)
FROM g WHERE true
ON CONFLICT (source, entity_key) DO NOTHING;
INSERT INTO status_changes (id, source, entity_key, from_status, to_status, changed_at, run_id)
SELECT lower(hex(randomblob(16))), 'security/min_tls', c.entity_key, c.prev, c.status, c.evaluated_at, c.run_id
FROM (
  SELECT json_array(zone_id) AS entity_key, status, evaluated_at, run_id,
    LAG(status) OVER (PARTITION BY zone_id ORDER BY evaluated_at) AS prev
  FROM min_tls_findings
  WHERE status <> 'not_evaluated' AND zone_id NOT LIKE '(%)' AND zone_id NOT LIKE '%<unknown>%'
) c
WHERE (c.prev IS NULL OR c.prev <> c.status)
  AND c.evaluated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
  AND NOT EXISTS (
    SELECT 1 FROM status_changes s
    WHERE s.source = 'security/min_tls' AND s.entity_key = c.entity_key AND s.changed_at = c.evaluated_at
  );

-- Step 6: resolve open alerts whose entity is now known safe (data) --------------------------------
-- As a run would (worker/state/transitions.ts, FR-008): every entity of the alert key seen by the
-- latest run that listed it is known safe and fresh (not stale, not unknown).

UPDATE exposure_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE exposure_alerts.acknowledged_at IS NULL AND exposure_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'exposure/hostname' AND e.alert_key = json_array(exposure_alerts.hostname)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'exposure/hostname' AND e.alert_key = json_array(exposure_alerts.hostname)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE dns_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE dns_alerts.acknowledged_at IS NULL AND dns_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'dns/record' AND e.alert_key = json_array(dns_alerts.zone_name, dns_alerts.record_name, dns_alerts.record_type)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'dns/record' AND e.alert_key = json_array(dns_alerts.zone_name, dns_alerts.record_name, dns_alerts.record_type)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE zt_app_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE zt_app_alerts.acknowledged_at IS NULL AND zt_app_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'zero-trust/application' AND e.alert_key = json_array(zt_app_alerts.app_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'zero-trust/application' AND e.alert_key = json_array(zt_app_alerts.app_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE zt_token_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE zt_token_alerts.acknowledged_at IS NULL AND zt_token_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'zero-trust/service_token' AND e.alert_key = json_array(zt_token_alerts.token_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'zero-trust/service_token' AND e.alert_key = json_array(zt_token_alerts.token_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE pages_domain_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE pages_domain_alerts.acknowledged_at IS NULL AND pages_domain_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'pages/domain' AND e.alert_key = json_array(pages_domain_alerts.project_name, pages_domain_alerts.domain_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'pages/domain' AND e.alert_key = json_array(pages_domain_alerts.project_name, pages_domain_alerts.domain_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE pages_subdomain_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE pages_subdomain_alerts.acknowledged_at IS NULL AND pages_subdomain_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'pages/subdomain' AND e.alert_key = json_array(pages_subdomain_alerts.project_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'pages/subdomain' AND e.alert_key = json_array(pages_subdomain_alerts.project_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE pages_deployment_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE pages_deployment_alerts.acknowledged_at IS NULL AND pages_deployment_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'pages/deployment' AND e.alert_key = json_array(pages_deployment_alerts.project_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'pages/deployment' AND e.alert_key = json_array(pages_deployment_alerts.project_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE r2_bucket_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE r2_bucket_alerts.acknowledged_at IS NULL AND r2_bucket_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'storage/r2_bucket' AND e.alert_key = json_array(r2_bucket_alerts.bucket_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'storage/r2_bucket' AND e.alert_key = json_array(r2_bucket_alerts.bucket_name)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE kv_namespace_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE kv_namespace_alerts.acknowledged_at IS NULL AND kv_namespace_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'storage/kv_namespace' AND e.alert_key = json_array(kv_namespace_alerts.namespace_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'storage/kv_namespace' AND e.alert_key = json_array(kv_namespace_alerts.namespace_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE d1_database_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE d1_database_alerts.acknowledged_at IS NULL AND d1_database_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'storage/d1_database' AND e.alert_key = json_array(d1_database_alerts.database_uuid)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'storage/d1_database' AND e.alert_key = json_array(d1_database_alerts.database_uuid)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE ssl_tls_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE ssl_tls_alerts.acknowledged_at IS NULL AND ssl_tls_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/ssl_tls' AND e.alert_key = json_array(ssl_tls_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/ssl_tls' AND e.alert_key = json_array(ssl_tls_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE dnssec_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE dnssec_alerts.acknowledged_at IS NULL AND dnssec_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/dnssec' AND e.alert_key = json_array(dnssec_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/dnssec' AND e.alert_key = json_array(dnssec_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE waf_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE waf_alerts.acknowledged_at IS NULL AND waf_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/waf' AND e.alert_key = json_array(waf_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/waf' AND e.alert_key = json_array(waf_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE rate_limiting_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE rate_limiting_alerts.acknowledged_at IS NULL AND rate_limiting_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/rate_limiting' AND e.alert_key = json_array(rate_limiting_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/rate_limiting' AND e.alert_key = json_array(rate_limiting_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE bot_fight_mode_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE bot_fight_mode_alerts.acknowledged_at IS NULL AND bot_fight_mode_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/bot_fight_mode' AND e.alert_key = json_array(bot_fight_mode_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/bot_fight_mode' AND e.alert_key = json_array(bot_fight_mode_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE always_https_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE always_https_alerts.acknowledged_at IS NULL AND always_https_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/always_https' AND e.alert_key = json_array(always_https_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/always_https' AND e.alert_key = json_array(always_https_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

UPDATE min_tls_alerts SET resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'resolved'
WHERE min_tls_alerts.acknowledged_at IS NULL AND min_tls_alerts.resolved_at IS NULL
  AND EXISTS (SELECT 1 FROM entity_state e WHERE e.source = 'security/min_tls' AND e.alert_key = json_array(min_tls_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      ))
  AND NOT EXISTS (
    SELECT 1 FROM entity_state e WHERE e.source = 'security/min_tls' AND e.alert_key = json_array(min_tls_alerts.zone_id)
      AND e.gone_at IS NULL AND e.last_seen_at = (
        SELECT MAX(e2.last_seen_at) FROM entity_state e2
        WHERE e2.source = e.source AND e2.alert_key = e.alert_key AND e2.gone_at IS NULL
      )
      AND (e.last_status IS NOT 'safe' OR e.stale_since IS NOT NULL)
  );

-- Step 7: alerts match the backfilled state (data) ----------------------------------------------
-- The Worker can be deployed minutes before this migration; its runs then record findings but skip
-- alerts (worker/state/record-run.ts). For each alert key, its status is the worst known status of
-- its entities evaluated by the latest run that evaluated any of them (as transitions.ts does):
--  a) an open alert takes that status when it is a problem of another severity;
--  b) a problem without an open alert gets one, unless its newest alert was acknowledged and no
--     entity of the key was evaluated safe after the acknowledgement (FR-009). The new alert is
--     dated by the change into that status, so its reason and detection time are the real ones.
-- Idempotent: after (a) the severities agree, after (b) the open alert stops a second one.

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'exposure/hostname' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE exposure_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND exposure_alerts.hostname = json_extract(r.identity_json, '$.hostname')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'exposure/hostname' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND exposure_alerts.hostname = json_extract(r.identity_json, '$.hostname')
  )
WHERE exposure_alerts.acknowledged_at IS NULL AND exposure_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND exposure_alerts.hostname = json_extract(r.identity_json, '$.hostname') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT exposure_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'exposure/hostname' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'exposure/hostname' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'exposure/hostname' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'exposure/hostname' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'exposure/hostname' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO exposure_alerts
  (id, hostname, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.hostname'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM exposure_alerts a WHERE a.hostname = json_extract(r.identity_json, '$.hostname') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM exposure_alerts a
    WHERE a.id = (
      SELECT n.id FROM exposure_alerts n
      WHERE n.hostname = json_extract(r.identity_json, '$.hostname') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM exposure_findings f
        WHERE f.hostname = json_extract(r.identity_json, '$.hostname') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'dns/record' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE dns_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND dns_alerts.zone_name = json_extract(r.identity_json, '$.zone_name') AND dns_alerts.record_name = json_extract(r.identity_json, '$.record_name') AND dns_alerts.record_type = json_extract(r.identity_json, '$.record_type')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'dns/record' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND dns_alerts.zone_name = json_extract(r.identity_json, '$.zone_name') AND dns_alerts.record_name = json_extract(r.identity_json, '$.record_name') AND dns_alerts.record_type = json_extract(r.identity_json, '$.record_type')
  )
WHERE dns_alerts.acknowledged_at IS NULL AND dns_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND dns_alerts.zone_name = json_extract(r.identity_json, '$.zone_name') AND dns_alerts.record_name = json_extract(r.identity_json, '$.record_name') AND dns_alerts.record_type = json_extract(r.identity_json, '$.record_type') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT dns_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'dns/record' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'dns/record' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'dns/record' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'dns/record' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'dns/record' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO dns_alerts
  (id, zone_name, record_name, record_type, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_name'), json_extract(r.identity_json, '$.record_name'), json_extract(r.identity_json, '$.record_type'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM dns_alerts a WHERE a.zone_name = json_extract(r.identity_json, '$.zone_name') AND a.record_name = json_extract(r.identity_json, '$.record_name') AND a.record_type = json_extract(r.identity_json, '$.record_type') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM dns_alerts a
    WHERE a.id = (
      SELECT n.id FROM dns_alerts n
      WHERE n.zone_name = json_extract(r.identity_json, '$.zone_name') AND n.record_name = json_extract(r.identity_json, '$.record_name') AND n.record_type = json_extract(r.identity_json, '$.record_type') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM dns_findings f
        WHERE f.zone_name = json_extract(r.identity_json, '$.zone_name') AND f.record_name = json_extract(r.identity_json, '$.record_name') AND f.record_type = json_extract(r.identity_json, '$.record_type') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'zero-trust/application' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE zt_app_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND zt_app_alerts.app_id = json_extract(r.identity_json, '$.app_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'zero-trust/application' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND zt_app_alerts.app_id = json_extract(r.identity_json, '$.app_id')
  )
WHERE zt_app_alerts.acknowledged_at IS NULL AND zt_app_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND zt_app_alerts.app_id = json_extract(r.identity_json, '$.app_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT zt_app_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'zero-trust/application' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'zero-trust/application' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'zero-trust/application' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'zero-trust/application' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'zero-trust/application' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO zt_app_alerts
  (id, app_id, app_domain, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.app_id'), json_extract(r.identity_json, '$.app_domain'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM zt_app_alerts a WHERE a.app_id = json_extract(r.identity_json, '$.app_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM zt_app_alerts a
    WHERE a.id = (
      SELECT n.id FROM zt_app_alerts n
      WHERE n.app_id = json_extract(r.identity_json, '$.app_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM zt_app_findings f
        WHERE f.app_id = json_extract(r.identity_json, '$.app_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'zero-trust/service_token' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE zt_token_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND zt_token_alerts.token_id = json_extract(r.identity_json, '$.token_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'zero-trust/service_token' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND zt_token_alerts.token_id = json_extract(r.identity_json, '$.token_id')
  )
WHERE zt_token_alerts.acknowledged_at IS NULL AND zt_token_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND zt_token_alerts.token_id = json_extract(r.identity_json, '$.token_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT zt_token_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'zero-trust/service_token' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'zero-trust/service_token' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'zero-trust/service_token' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'zero-trust/service_token' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'zero-trust/service_token' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO zt_token_alerts
  (id, token_id, token_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.token_id'), json_extract(r.identity_json, '$.token_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM zt_token_alerts a WHERE a.token_id = json_extract(r.identity_json, '$.token_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM zt_token_alerts a
    WHERE a.id = (
      SELECT n.id FROM zt_token_alerts n
      WHERE n.token_id = json_extract(r.identity_json, '$.token_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM zt_token_findings f
        WHERE f.token_id = json_extract(r.identity_json, '$.token_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'pages/domain' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE pages_domain_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND pages_domain_alerts.project_name = json_extract(r.identity_json, '$.project_name') AND pages_domain_alerts.domain_name = json_extract(r.identity_json, '$.domain_name')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'pages/domain' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND pages_domain_alerts.project_name = json_extract(r.identity_json, '$.project_name') AND pages_domain_alerts.domain_name = json_extract(r.identity_json, '$.domain_name')
  )
WHERE pages_domain_alerts.acknowledged_at IS NULL AND pages_domain_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND pages_domain_alerts.project_name = json_extract(r.identity_json, '$.project_name') AND pages_domain_alerts.domain_name = json_extract(r.identity_json, '$.domain_name') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT pages_domain_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'pages/domain' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'pages/domain' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'pages/domain' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'pages/domain' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'pages/domain' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO pages_domain_alerts
  (id, project_name, domain_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.project_name'), json_extract(r.identity_json, '$.domain_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM pages_domain_alerts a WHERE a.project_name = json_extract(r.identity_json, '$.project_name') AND a.domain_name = json_extract(r.identity_json, '$.domain_name') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM pages_domain_alerts a
    WHERE a.id = (
      SELECT n.id FROM pages_domain_alerts n
      WHERE n.project_name = json_extract(r.identity_json, '$.project_name') AND n.domain_name = json_extract(r.identity_json, '$.domain_name') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM pages_domain_findings f
        WHERE f.project_name = json_extract(r.identity_json, '$.project_name') AND f.domain_name = json_extract(r.identity_json, '$.domain_name') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'pages/subdomain' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE pages_subdomain_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND pages_subdomain_alerts.project_name = json_extract(r.identity_json, '$.project_name')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'pages/subdomain' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND pages_subdomain_alerts.project_name = json_extract(r.identity_json, '$.project_name')
  )
WHERE pages_subdomain_alerts.acknowledged_at IS NULL AND pages_subdomain_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND pages_subdomain_alerts.project_name = json_extract(r.identity_json, '$.project_name') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT pages_subdomain_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'pages/subdomain' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'pages/subdomain' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'pages/subdomain' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'pages/subdomain' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'pages/subdomain' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO pages_subdomain_alerts
  (id, project_name, subdomain, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.project_name'), json_extract(r.identity_json, '$.subdomain'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM pages_subdomain_alerts a WHERE a.project_name = json_extract(r.identity_json, '$.project_name') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM pages_subdomain_alerts a
    WHERE a.id = (
      SELECT n.id FROM pages_subdomain_alerts n
      WHERE n.project_name = json_extract(r.identity_json, '$.project_name') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM pages_subdomain_findings f
        WHERE f.project_name = json_extract(r.identity_json, '$.project_name') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'pages/deployment' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE pages_deployment_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND pages_deployment_alerts.project_name = json_extract(r.identity_json, '$.project_name')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'pages/deployment' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND pages_deployment_alerts.project_name = json_extract(r.identity_json, '$.project_name')
  )
WHERE pages_deployment_alerts.acknowledged_at IS NULL AND pages_deployment_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND pages_deployment_alerts.project_name = json_extract(r.identity_json, '$.project_name') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT pages_deployment_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'pages/deployment' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'pages/deployment' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'pages/deployment' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'pages/deployment' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'pages/deployment' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO pages_deployment_alerts
  (id, project_name, deployment_id, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.project_name'), json_extract(r.identity_json, '$.deployment_id'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM pages_deployment_alerts a WHERE a.project_name = json_extract(r.identity_json, '$.project_name') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM pages_deployment_alerts a
    WHERE a.id = (
      SELECT n.id FROM pages_deployment_alerts n
      WHERE n.project_name = json_extract(r.identity_json, '$.project_name') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM pages_deployment_findings f
        WHERE f.project_name = json_extract(r.identity_json, '$.project_name') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'storage/r2_bucket' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE r2_bucket_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND r2_bucket_alerts.bucket_name = json_extract(r.identity_json, '$.bucket_name')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'storage/r2_bucket' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND r2_bucket_alerts.bucket_name = json_extract(r.identity_json, '$.bucket_name')
  )
WHERE r2_bucket_alerts.acknowledged_at IS NULL AND r2_bucket_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND r2_bucket_alerts.bucket_name = json_extract(r.identity_json, '$.bucket_name') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT r2_bucket_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'storage/r2_bucket' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'storage/r2_bucket' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'storage/r2_bucket' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'storage/r2_bucket' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'storage/r2_bucket' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO r2_bucket_alerts
  (id, bucket_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.bucket_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM r2_bucket_alerts a WHERE a.bucket_name = json_extract(r.identity_json, '$.bucket_name') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM r2_bucket_alerts a
    WHERE a.id = (
      SELECT n.id FROM r2_bucket_alerts n
      WHERE n.bucket_name = json_extract(r.identity_json, '$.bucket_name') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM r2_bucket_findings f
        WHERE f.bucket_name = json_extract(r.identity_json, '$.bucket_name') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'storage/kv_namespace' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE kv_namespace_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND kv_namespace_alerts.namespace_id = json_extract(r.identity_json, '$.namespace_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'storage/kv_namespace' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND kv_namespace_alerts.namespace_id = json_extract(r.identity_json, '$.namespace_id')
  )
WHERE kv_namespace_alerts.acknowledged_at IS NULL AND kv_namespace_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND kv_namespace_alerts.namespace_id = json_extract(r.identity_json, '$.namespace_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT kv_namespace_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'storage/kv_namespace' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'storage/kv_namespace' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'storage/kv_namespace' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'storage/kv_namespace' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'storage/kv_namespace' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO kv_namespace_alerts
  (id, namespace_id, title, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.namespace_id'), json_extract(r.identity_json, '$.title'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM kv_namespace_alerts a WHERE a.namespace_id = json_extract(r.identity_json, '$.namespace_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM kv_namespace_alerts a
    WHERE a.id = (
      SELECT n.id FROM kv_namespace_alerts n
      WHERE n.namespace_id = json_extract(r.identity_json, '$.namespace_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM kv_namespace_findings f
        WHERE f.namespace_id = json_extract(r.identity_json, '$.namespace_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'storage/d1_database' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE d1_database_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND d1_database_alerts.database_uuid = json_extract(r.identity_json, '$.database_uuid')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'storage/d1_database' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND d1_database_alerts.database_uuid = json_extract(r.identity_json, '$.database_uuid')
  )
WHERE d1_database_alerts.acknowledged_at IS NULL AND d1_database_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND d1_database_alerts.database_uuid = json_extract(r.identity_json, '$.database_uuid') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT d1_database_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'storage/d1_database' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'storage/d1_database' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'storage/d1_database' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'storage/d1_database' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'storage/d1_database' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO d1_database_alerts
  (id, database_uuid, name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.database_uuid'), json_extract(r.identity_json, '$.name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM d1_database_alerts a WHERE a.database_uuid = json_extract(r.identity_json, '$.database_uuid') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM d1_database_alerts a
    WHERE a.id = (
      SELECT n.id FROM d1_database_alerts n
      WHERE n.database_uuid = json_extract(r.identity_json, '$.database_uuid') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM d1_database_findings f
        WHERE f.database_uuid = json_extract(r.identity_json, '$.database_uuid') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/ssl_tls' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE ssl_tls_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND ssl_tls_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/ssl_tls' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND ssl_tls_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE ssl_tls_alerts.acknowledged_at IS NULL AND ssl_tls_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND ssl_tls_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT ssl_tls_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/ssl_tls' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/ssl_tls' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/ssl_tls' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/ssl_tls' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/ssl_tls' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO ssl_tls_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM ssl_tls_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM ssl_tls_alerts a
    WHERE a.id = (
      SELECT n.id FROM ssl_tls_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM ssl_tls_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/dnssec' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE dnssec_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND dnssec_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/dnssec' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND dnssec_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE dnssec_alerts.acknowledged_at IS NULL AND dnssec_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND dnssec_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT dnssec_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/dnssec' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/dnssec' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/dnssec' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/dnssec' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/dnssec' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO dnssec_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM dnssec_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM dnssec_alerts a
    WHERE a.id = (
      SELECT n.id FROM dnssec_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM dnssec_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/waf' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE waf_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND waf_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/waf' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND waf_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE waf_alerts.acknowledged_at IS NULL AND waf_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND waf_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT waf_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/waf' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/waf' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/waf' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/waf' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/waf' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO waf_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM waf_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM waf_alerts a
    WHERE a.id = (
      SELECT n.id FROM waf_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM waf_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/rate_limiting' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE rate_limiting_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND rate_limiting_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/rate_limiting' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND rate_limiting_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE rate_limiting_alerts.acknowledged_at IS NULL AND rate_limiting_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND rate_limiting_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT rate_limiting_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/rate_limiting' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/rate_limiting' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/rate_limiting' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/rate_limiting' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/rate_limiting' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO rate_limiting_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM rate_limiting_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM rate_limiting_alerts a
    WHERE a.id = (
      SELECT n.id FROM rate_limiting_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM rate_limiting_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/bot_fight_mode' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE bot_fight_mode_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND bot_fight_mode_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/bot_fight_mode' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND bot_fight_mode_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE bot_fight_mode_alerts.acknowledged_at IS NULL AND bot_fight_mode_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND bot_fight_mode_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT bot_fight_mode_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/bot_fight_mode' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/bot_fight_mode' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/bot_fight_mode' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/bot_fight_mode' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/bot_fight_mode' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO bot_fight_mode_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM bot_fight_mode_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM bot_fight_mode_alerts a
    WHERE a.id = (
      SELECT n.id FROM bot_fight_mode_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM bot_fight_mode_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/always_https' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE always_https_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND always_https_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/always_https' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND always_https_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE always_https_alerts.acknowledged_at IS NULL AND always_https_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND always_https_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT always_https_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/always_https' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/always_https' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/always_https' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/always_https' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/always_https' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO always_https_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM always_https_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM always_https_alerts a
    WHERE a.id = (
      SELECT n.id FROM always_https_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM always_https_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/min_tls' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
)
UPDATE min_tls_alerts SET
  current_status = (
    SELECT r.last_status FROM ranked r WHERE r.rn = 1 AND min_tls_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  ),
  status_changed_at = (
    SELECT COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/min_tls' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) FROM ranked r WHERE r.rn = 1 AND min_tls_alerts.zone_id = json_extract(r.identity_json, '$.zone_id')
  )
WHERE min_tls_alerts.acknowledged_at IS NULL AND min_tls_alerts.resolved_at IS NULL AND EXISTS (
  SELECT 1 FROM ranked r
  WHERE r.rn = 1 AND min_tls_alerts.zone_id = json_extract(r.identity_json, '$.zone_id') AND r.last_status IN ('warning', 'critical')
    AND r.last_status IS NOT min_tls_alerts.current_status
);
WITH evaluated AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    MAX(last_evaluated_at) OVER (PARTITION BY alert_key) AS key_evaluated
  FROM entity_state
  WHERE source = 'security/min_tls' AND gone_at IS NULL AND last_status IS NOT NULL
), ranked AS (
  SELECT entity_key, alert_key, identity_json, last_status, last_evaluated_at,
    ROW_NUMBER() OVER (
      PARTITION BY alert_key
      ORDER BY CASE last_status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END DESC
    ) AS rn
  FROM evaluated WHERE last_evaluated_at = key_evaluated
), rec AS (
  SELECT r.*, COALESCE(
    (SELECT MAX(sc.changed_at) FROM status_changes sc
     WHERE sc.source = 'security/min_tls' AND sc.entity_key = r.entity_key AND sc.to_status = r.last_status),
    r.last_evaluated_at
  ) AS since FROM ranked r
  WHERE r.rn = 1 AND r.last_status IN ('warning', 'critical')
), ep AS (
  SELECT r.*, (SELECT sc.from_status FROM status_changes sc
     WHERE sc.source = 'security/min_tls' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_from, (SELECT sc.to_status FROM status_changes sc
     WHERE sc.source = 'security/min_tls' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_to,
    (SELECT sc.changed_at FROM status_changes sc
     WHERE sc.source = 'security/min_tls' AND sc.entity_key = r.entity_key
       AND sc.to_status IN ('warning', 'critical') AND sc.from_status IS NOT 'warning'
       AND sc.from_status IS NOT 'critical' AND sc.changed_at <= r.since
     ORDER BY sc.changed_at DESC LIMIT 1) AS ep_at
  FROM rec r
)
INSERT INTO min_tls_alerts
  (id, zone_id, zone_name, previous_status, new_status, current_status, status_changed_at,
   run_id, detected_at)
SELECT lower(hex(randomblob(16))), json_extract(r.identity_json, '$.zone_id'), json_extract(r.identity_json, '$.zone_name'),
  r.ep_from, COALESCE(r.ep_to, r.last_status), r.last_status,
  CASE WHEN r.ep_at IS NOT NULL AND r.since > r.ep_at THEN r.since END,
  'migration-0019', COALESCE(r.ep_at, r.since)
FROM ep r
WHERE NOT EXISTS (SELECT 1 FROM min_tls_alerts a WHERE a.zone_id = json_extract(r.identity_json, '$.zone_id') AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM min_tls_alerts a
    WHERE a.id = (
      SELECT n.id FROM min_tls_alerts n
      WHERE n.zone_id = json_extract(r.identity_json, '$.zone_id') AND n.closed_reason IS NOT 'duplicate'
      ORDER BY n.detected_at DESC, n.id DESC LIMIT 1
    )
      AND a.acknowledged_at IS NOT NULL
      -- The acknowledged episode ended only with a run that evaluated every record of the key safe.
      AND NOT EXISTS (
        SELECT 1 FROM min_tls_findings f
        WHERE f.zone_id = json_extract(r.identity_json, '$.zone_id') AND f.evaluated_at > a.acknowledged_at
        GROUP BY f.run_id
        HAVING SUM(f.status <> 'safe') = 0
      )
  );

