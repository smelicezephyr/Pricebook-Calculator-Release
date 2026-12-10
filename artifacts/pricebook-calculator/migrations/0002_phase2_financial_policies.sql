-- Phase 2 Configurable Financial Policies, Quote Snapshots, and Workspace Preferences Migration
-- Additive, non-destructive, and safe for idempotent re-execution.
-- Preserves all existing workspace financial behavior via backward-compatible column defaults
-- (pass_through / legacy) while newly created workspaces explicitly adopt margin_inclusive / recover / include_in_cogs.

ALTER TABLE settings ADD COLUMN IF NOT EXISTS additional_cost_policy text NOT NULL DEFAULT 'pass_through';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS financing_recovery_policy text NOT NULL DEFAULT 'legacy';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS financing_reporting_policy text NOT NULL DEFAULT 'legacy';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS service_code_prefix text NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS require_price_reveal boolean NOT NULL DEFAULT false;

ALTER TABLE quotes ADD COLUMN IF NOT EXISTS calculation_mode text;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS formula_version text;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS calculation_snapshot text;

-- Neutralize legacy unused column defaults on settings (non-destructive; does not alter existing rows)
ALTER TABLE settings ALTER COLUMN servicetitan_password SET DEFAULT '';
ALTER TABLE settings ALTER COLUMN admin_pin SET DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_quotes_workspace_created
  ON quotes (workspace_id, created_at DESC);
