-- Phase 6B: Founding Customer Program, Reusable Promotional Campaigns, Atomic Enrollment & Waitlist Extensions
-- Strictly additive and idempotent. Preserves all existing workspace, subscription, inquiry, quote, and audit data.

CREATE TABLE IF NOT EXISTS promotional_campaigns (
  id serial PRIMARY KEY,
  campaign_key text NOT NULL UNIQUE,
  name text NOT NULL,
  description text,
  lifecycle_state text NOT NULL DEFAULT 'draft',
  max_qualifying_orgs integer NOT NULL DEFAULT 50,
  marketing_visible boolean NOT NULL DEFAULT false,
  waitlist_enabled boolean NOT NULL DEFAULT false,
  enrollment_enabled boolean NOT NULL DEFAULT false,
  redemption_enabled boolean NOT NULL DEFAULT false,
  sandbox_sync_enabled boolean NOT NULL DEFAULT false,
  production_sync_enabled boolean NOT NULL DEFAULT false,
  preserve_redeemed_benefits boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS promotional_campaign_versions (
  id serial PRIMARY KEY,
  campaign_id integer NOT NULL REFERENCES promotional_campaigns(id) ON DELETE CASCADE,
  version_number integer NOT NULL,
  state text NOT NULL DEFAULT 'draft',
  discount_percent integer NOT NULL,
  duration_months integer NOT NULL,
  eligible_plan_ids jsonb NOT NULL DEFAULT '["starter","growth","pro"]'::jsonb,
  eligible_intervals jsonb NOT NULL DEFAULT '["monthly","annual"]'::jsonb,
  eligible_components jsonb NOT NULL DEFAULT '["base"]'::jsonb,
  allow_annual_stacking boolean NOT NULL DEFAULT true,
  enrollment_deadline timestamp with time zone,
  approved_by_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, version_number)
);

CREATE TABLE IF NOT EXISTS promotional_provider_mappings (
  id serial PRIMARY KEY,
  campaign_version_id integer NOT NULL REFERENCES promotional_campaign_versions(id) ON DELETE CASCADE,
  pricing_mode text NOT NULL,
  stripe_account_id text NOT NULL,
  stripe_coupon_id text NOT NULL,
  applies_to_product_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  sync_status text NOT NULL DEFAULT 'synced',
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (campaign_version_id, pricing_mode, stripe_account_id)
);

CREATE TABLE IF NOT EXISTS promotional_enrollments (
  id serial PRIMARY KEY,
  campaign_id integer NOT NULL REFERENCES promotional_campaigns(id) ON DELETE CASCADE,
  campaign_version_id integer NOT NULL REFERENCES promotional_campaign_versions(id) ON DELETE RESTRICT,
  organization_key text NOT NULL,
  workspace_id integer REFERENCES workspaces(id) ON DELETE SET NULL,
  inquiry_id integer REFERENCES sales_inquiries(id) ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'invited',
  plan_id text,
  billing_interval text,
  additional_tenants integer NOT NULL DEFAULT 0,
  invitation_token_hash text UNIQUE,
  invitation_expires_at timestamp with time zone,
  reservation_expires_at timestamp with time zone,
  stripe_checkout_session_id text,
  stripe_subscription_id text,
  promo_starts_at timestamp with time zone,
  promo_expires_at timestamp with time zone,
  standard_amount_cents integer,
  discount_amount_cents integer,
  net_amount_cents integer,
  reconciliation_note text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, organization_key)
);

CREATE INDEX IF NOT EXISTS promotional_enrollments_campaign_state_idx
  ON promotional_enrollments (campaign_id, state);

CREATE INDEX IF NOT EXISTS promotional_enrollments_workspace_idx
  ON promotional_enrollments (workspace_id);

CREATE TABLE IF NOT EXISTS promotional_audit_log (
  id serial PRIMARY KEY,
  campaign_id integer REFERENCES promotional_campaigns(id) ON DELETE SET NULL,
  campaign_version_id integer REFERENCES promotional_campaign_versions(id) ON DELETE SET NULL,
  enrollment_id integer REFERENCES promotional_enrollments(id) ON DELETE SET NULL,
  actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  actor_name text,
  action text NOT NULL,
  details jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

-- Extend shared sales_inquiries table for Founding Customer waitlist entries
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS interested_plan_id text;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS preferred_interval text;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS additional_pro_tenants integer NOT NULL DEFAULT 0;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS contact_consent boolean NOT NULL DEFAULT false;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS campaign_id integer REFERENCES promotional_campaigns(id) ON DELETE SET NULL;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS campaign_version_id integer REFERENCES promotional_campaign_versions(id) ON DELETE SET NULL;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS qualification_status text NOT NULL DEFAULT 'pending_review';
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS linked_workspace_id integer REFERENCES workspaces(id) ON DELETE SET NULL;
ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS linked_subscription_id text;

-- Seed initial approved Founding Customer Program campaign (production redemption & sync disabled)
INSERT INTO promotional_campaigns (
  campaign_key, name, description, lifecycle_state, max_qualifying_orgs,
  marketing_visible, waitlist_enabled, enrollment_enabled, redemption_enabled,
  sandbox_sync_enabled, production_sync_enabled, preserve_redeemed_benefits
)
VALUES (
  'founding-customer-2026',
  'Founding Customer Program',
  '25% off eligible Starter, Growth, and Multi-Location / Pro base subscriptions for the first 12 months. Limited to 50 qualifying customer organizations.',
  'approved',
  50,
  true,
  true,
  false,
  false,
  true,
  false,
  true
)
ON CONFLICT (campaign_key) DO NOTHING;

INSERT INTO promotional_campaign_versions (
  campaign_id, version_number, state, discount_percent, duration_months,
  eligible_plan_ids, eligible_intervals, eligible_components, allow_annual_stacking, approved_at
)
SELECT
  c.id, 1, 'approved', 25, 12,
  '["starter","growth","pro"]'::jsonb,
  '["monthly","annual"]'::jsonb,
  '["base"]'::jsonb,
  true,
  now()
FROM promotional_campaigns c
WHERE c.campaign_key = 'founding-customer-2026'
ON CONFLICT (campaign_id, version_number) DO NOTHING;
