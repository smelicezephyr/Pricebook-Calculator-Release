-- Phase 5: Commercial Pricing & Packaging Tiers (Additive, Idempotent, Preserves Legacy Plans)
-- Registers the 4-tier vertical SaaS architecture (starter, growth, pro, enterprise) plus optional
-- consultant_partner tier while preserving legacy individual and business plans and all existing
-- workspace subscriptions, price versions, pricing agreements, and launch controls.

ALTER TABLE billing_plans
  ADD COLUMN IF NOT EXISTS tier_order integer NOT NULL DEFAULT 100;

ALTER TABLE billing_plans
  ADD COLUMN IF NOT EXISTS is_legacy boolean NOT NULL DEFAULT false;

INSERT INTO billing_plans (id, label, available, tier_order, is_legacy) VALUES
  ('starter', 'Starter', false, 10, false),
  ('growth', 'Growth', false, 20, false),
  ('pro', 'Multi-Location / Pro', false, 30, false),
  ('enterprise', 'Enterprise', false, 40, false),
  ('consultant_partner', 'Consultant Partner', false, 50, false),
  ('individual', 'Individual (Legacy)', false, 90, true),
  ('business', 'Business (Legacy)', false, 91, true)
ON CONFLICT (id) DO UPDATE SET
  tier_order = EXCLUDED.tier_order,
  is_legacy = EXCLUDED.is_legacy;
