-- Phase 5 Completion: Managed Pricebook Item Capacity, Priority Queue Scheduling, and One-Time Onboarding Fee Tracking
-- Strictly additive and idempotent. Preserves all existing workspace, subscription, quote, and push history data.

CREATE TABLE IF NOT EXISTS managed_pricebook_items (
  id serial PRIMARY KEY,
  workspace_id integer NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  tenant_id integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_service_id text NOT NULL,
  status text NOT NULL DEFAULT 'reserved',
  first_operation_type text NOT NULL DEFAULT 'create',
  last_operation_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS managed_pricebook_items_ws_tenant_svc_uidx
  ON managed_pricebook_items (workspace_id, tenant_id, external_service_id);

CREATE INDEX IF NOT EXISTS managed_pricebook_items_ws_status_idx
  ON managed_pricebook_items (workspace_id, status);

ALTER TABLE push_history
  ADD COLUMN IF NOT EXISTS priority_tier integer NOT NULL DEFAULT 0;

ALTER TABLE push_history
  ADD COLUMN IF NOT EXISTS effective_plan_id text;

ALTER TABLE billing_workspace_subscriptions
  ADD COLUMN IF NOT EXISTS onboarding_fee_billed_at timestamp with time zone;

ALTER TABLE billing_workspace_subscriptions
  ADD COLUMN IF NOT EXISTS onboarding_fee_amount_cents integer;
