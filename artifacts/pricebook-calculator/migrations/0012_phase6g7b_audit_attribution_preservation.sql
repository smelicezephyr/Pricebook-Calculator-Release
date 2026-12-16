-- Phase 6G.7B: Audit-Preserving Foreign Keys & Immutable Historical Attribution Columns
-- Forward-only schema migration. Preserves all existing audit rows, timestamps, actions,
-- outcomes, and recovery audit ID 364 unchanged. Never disables audit triggers.

ALTER TABLE platform_audit_logs
  ADD COLUMN IF NOT EXISTS archived_actor_user_id integer,
  ADD COLUMN IF NOT EXISTS archived_actor_email text,
  ADD COLUMN IF NOT EXISTS archived_target_user_id integer,
  ADD COLUMN IF NOT EXISTS archived_target_email text,
  ADD COLUMN IF NOT EXISTS archived_workspace_id integer,
  ADD COLUMN IF NOT EXISTS archived_workspace_name text;

ALTER TABLE billing_audit_logs
  ADD COLUMN IF NOT EXISTS archived_actor_user_id integer,
  ADD COLUMN IF NOT EXISTS archived_actor_email text,
  ADD COLUMN IF NOT EXISTS archived_workspace_id integer,
  ADD COLUMN IF NOT EXISTS archived_workspace_name text;

ALTER TABLE platform_audit_logs
  DROP CONSTRAINT IF EXISTS platform_audit_logs_actor_user_id_users_id_fk,
  ADD CONSTRAINT platform_audit_logs_actor_user_id_users_id_fk
    FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE platform_audit_logs
  DROP CONSTRAINT IF EXISTS platform_audit_logs_target_user_id_users_id_fk,
  ADD CONSTRAINT platform_audit_logs_target_user_id_users_id_fk
    FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE platform_audit_logs
  DROP CONSTRAINT IF EXISTS platform_audit_logs_workspace_id_workspaces_id_fk,
  ADD CONSTRAINT platform_audit_logs_workspace_id_workspaces_id_fk
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL;

ALTER TABLE billing_audit_logs
  DROP CONSTRAINT IF EXISTS billing_audit_logs_actor_user_id_users_id_fk,
  ADD CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk
    FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL;
