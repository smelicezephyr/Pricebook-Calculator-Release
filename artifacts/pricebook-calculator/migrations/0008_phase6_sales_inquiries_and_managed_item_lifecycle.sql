-- Phase 6: Managed Pricebook Item Lifecycle Reconciliation & Shared Sales/Partnerships Inquiries
-- Strictly additive and idempotent. Preserves all existing workspace, subscription, quote, and push history data.

ALTER TABLE managed_pricebook_items
  ADD COLUMN IF NOT EXISTS deactivated_at timestamp with time zone;

ALTER TABLE managed_pricebook_items
  ADD COLUMN IF NOT EXISTS deactivation_reason text;

ALTER TABLE managed_pricebook_items
  ADD COLUMN IF NOT EXISTS last_verified_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS managed_pricebook_items_ws_tenant_status_idx
  ON managed_pricebook_items (workspace_id, tenant_id, status);

CREATE TABLE IF NOT EXISTS sales_inquiries (
  id serial PRIMARY KEY,
  inquiry_type text NOT NULL,
  status text NOT NULL DEFAULT 'new',
  first_name text NOT NULL,
  last_name text NOT NULL,
  business_email text NOT NULL,
  company_name text NOT NULL,
  job_title text,
  company_website text,
  tenant_count_label text,
  current_client_tenants integer,
  anticipated_client_tenants integer,
  estimated_monthly_cents integer,
  annual_revenue_range text,
  requirements text NOT NULL,
  internal_notes text,
  dedup_hash text NOT NULL,
  source_ip_hash text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sales_inquiries_type_status_idx
  ON sales_inquiries (inquiry_type, status, created_at DESC);

CREATE INDEX IF NOT EXISTS sales_inquiries_dedup_idx
  ON sales_inquiries (dedup_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS sales_inquiry_audit (
  id serial PRIMARY KEY,
  inquiry_id integer NOT NULL REFERENCES sales_inquiries(id) ON DELETE CASCADE,
  actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  actor_name text,
  previous_status text,
  new_status text NOT NULL,
  note text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sales_inquiry_audit_inquiry_idx
  ON sales_inquiry_audit (inquiry_id, created_at DESC);
