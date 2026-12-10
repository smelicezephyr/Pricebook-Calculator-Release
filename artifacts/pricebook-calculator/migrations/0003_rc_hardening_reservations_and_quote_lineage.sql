-- Final Release Candidate Hardening Migration
-- Additive, non-destructive, and safe for repeatable idempotent execution.
-- Adds:
--   1. external_tenant_reservations: atomic PostgreSQL external ServiceTitan tenant coordination
--      across workspaces, processes, autoscale instances, and all mutating operations.
--   2. quotes lineage columns (source_quote_id, lineage_action) for quote duplication & recalculation.

CREATE TABLE IF NOT EXISTS external_tenant_reservations (
  external_tenant_key text PRIMARY KEY,
  operation_type text NOT NULL,
  operation_id text NOT NULL,
  owner_token text NOT NULL,
  workspace_id integer REFERENCES workspaces(id) ON DELETE SET NULL,
  tenant_db_id integer REFERENCES tenants(id) ON DELETE SET NULL,
  initiated_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active',
  lease_expires_at timestamp NOT NULL,
  heartbeat_at timestamp NOT NULL DEFAULT NOW(),
  ambiguity_reason text,
  created_at timestamp NOT NULL DEFAULT NOW(),
  updated_at timestamp NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ext_tenant_res_status_lease
  ON external_tenant_reservations (status, lease_expires_at);

ALTER TABLE quotes ADD COLUMN IF NOT EXISTS source_quote_id integer REFERENCES quotes(id) ON DELETE SET NULL;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lineage_action text;

CREATE INDEX IF NOT EXISTS idx_quotes_source_quote_id
  ON quotes (source_quote_id);
