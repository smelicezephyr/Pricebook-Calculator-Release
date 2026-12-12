-- Additive, idempotent migration for Phase 4 Financial Policies:
-- 1. Independent After Hours Technician Pay Multiplier (preserves existing tenants.after_hours_multiplier selling-price multiplier).
-- 2. Administrator-configured tenant-specific manual technician pay fallback + audit timestamp/actor.
-- 3. Workspace policy controlling whether ordinary users may enter a temporary per-calculation manual technician pay rate.
-- 4. ServiceTitan technician compensation completeness metadata on tenant_labor_rates.
-- Depends on workspace/auth foundation and migrations 0001-0004. Preserves all existing rows and values.

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS after_hours_tech_pay_multiplier real NOT NULL DEFAULT 1.5;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS manual_tech_rate_fallback numeric;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS manual_tech_rate_updated_at timestamp;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS manual_tech_rate_updated_by_user_id integer REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE settings
  ADD COLUMN IF NOT EXISTS allow_manual_tech_rate_override boolean NOT NULL DEFAULT false;

ALTER TABLE tenant_labor_rates
  ADD COLUMN IF NOT EXISTS active_tech_count integer;

ALTER TABLE tenant_labor_rates
  ADD COLUMN IF NOT EXISTS missing_rate_tech_count integer;

ALTER TABLE tenant_labor_rates
  ADD COLUMN IF NOT EXISTS zero_rate_tech_count integer;
