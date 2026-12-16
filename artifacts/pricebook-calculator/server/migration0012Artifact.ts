import { createHash } from "node:crypto";

/**
 * Server-only bundled copy of `migrations/0012_phase6g7b_audit_attribution_preservation.sql`.
 * Bundled exclusively into `dist/index.cjs` (never into `dist/public`), eliminating runtime
 * filesystem path dependencies while enforcing exact SHA-256 integrity before execution.
 */
export const MIGRATION_0012_ID = "0012_phase6g7b_audit_attribution_preservation.sql" as const;
export const MIGRATION_0012_EXPECTED_SHA256 =
  "f204a7b7e29664ca2ff5064252bc5790400375c5298b4e582d61d0ea784cd96c" as const;

export const MIGRATION_0012_SQL = `-- Phase 6G.7B / 6G.7C: Audit-Preserving Foreign Keys, Privacy-Minimized Attribution Columns,
-- and Database-Enforced Audit Immutability Triggers.
-- Forward-only schema migration. Preserves all existing audit rows, timestamps, actions,
-- outcomes, and recovery audit ID 364 unchanged. Never auto-executed on publication.

ALTER TABLE platform_audit_logs
  ADD COLUMN IF NOT EXISTS archived_actor_user_id integer,
  ADD COLUMN IF NOT EXISTS archived_actor_hash text,
  ADD COLUMN IF NOT EXISTS archived_target_user_id integer,
  ADD COLUMN IF NOT EXISTS archived_target_hash text,
  ADD COLUMN IF NOT EXISTS archived_workspace_id integer,
  ADD COLUMN IF NOT EXISTS archived_workspace_name text;

ALTER TABLE billing_audit_logs
  ADD COLUMN IF NOT EXISTS archived_actor_user_id integer,
  ADD COLUMN IF NOT EXISTS archived_actor_hash text,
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

-- Database-enforced immutability trigger for platform_audit_logs:
-- - Prohibits DELETE unconditionally.
-- - Prohibits modifying core audit fields (id, action, reason, outcome, details, created_at).
-- - Permits live FK columns (actor_user_id, target_user_id, workspace_id) to transition ONLY from non-null to NULL (ON DELETE SET NULL).
-- - Permits archived_* columns to be populated ONLY ONCE (when previously NULL); subsequent overwrites raise an exception.
CREATE OR REPLACE FUNCTION enforce_platform_audit_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit_immutability_violation: deleting rows from platform_audit_logs is prohibited';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.action IS DISTINCT FROM OLD.action
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.outcome IS DISTINCT FROM OLD.outcome
     OR NEW.details::text IS DISTINCT FROM OLD.details::text
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'audit_immutability_violation: core platform_audit_logs columns are immutable';
  END IF;

  IF (NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id AND NEW.actor_user_id IS NOT NULL)
     OR (NEW.target_user_id IS DISTINCT FROM OLD.target_user_id AND NEW.target_user_id IS NOT NULL)
     OR (NEW.workspace_id IS DISTINCT FROM OLD.workspace_id AND NEW.workspace_id IS NOT NULL) THEN
    RAISE EXCEPTION 'audit_immutability_violation: live audit FK columns may only transition to NULL via ON DELETE SET NULL';
  END IF;

  IF (OLD.archived_actor_user_id IS NOT NULL AND NEW.archived_actor_user_id IS DISTINCT FROM OLD.archived_actor_user_id)
     OR (OLD.archived_actor_hash IS NOT NULL AND NEW.archived_actor_hash IS DISTINCT FROM OLD.archived_actor_hash)
     OR (OLD.archived_target_user_id IS NOT NULL AND NEW.archived_target_user_id IS DISTINCT FROM OLD.archived_target_user_id)
     OR (OLD.archived_target_hash IS NOT NULL AND NEW.archived_target_hash IS DISTINCT FROM OLD.archived_target_hash)
     OR (OLD.archived_workspace_id IS NOT NULL AND NEW.archived_workspace_id IS DISTINCT FROM OLD.archived_workspace_id)
     OR (OLD.archived_workspace_name IS NOT NULL AND NEW.archived_workspace_name IS DISTINCT FROM OLD.archived_workspace_name) THEN
    RAISE EXCEPTION 'audit_immutability_violation: archived platform attribution fields cannot be overwritten once set';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_platform_audit_logs_immutable ON platform_audit_logs;
CREATE TRIGGER trg_platform_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON platform_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION enforce_platform_audit_immutability();

-- Database-enforced immutability trigger for billing_audit_logs:
CREATE OR REPLACE FUNCTION enforce_billing_audit_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit_immutability_violation: deleting rows from billing_audit_logs is prohibited';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.action IS DISTINCT FROM OLD.action
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.before IS DISTINCT FROM OLD.before
     OR NEW.after IS DISTINCT FROM OLD.after
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'audit_immutability_violation: core billing_audit_logs columns are immutable';
  END IF;

  IF (NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id AND NEW.actor_user_id IS NOT NULL)
     OR (NEW.workspace_id IS DISTINCT FROM OLD.workspace_id AND NEW.workspace_id IS NOT NULL) THEN
    RAISE EXCEPTION 'audit_immutability_violation: live billing audit FK columns may only transition to NULL via ON DELETE SET NULL';
  END IF;

  IF (OLD.archived_actor_user_id IS NOT NULL AND NEW.archived_actor_user_id IS DISTINCT FROM OLD.archived_actor_user_id)
     OR (OLD.archived_actor_hash IS NOT NULL AND NEW.archived_actor_hash IS DISTINCT FROM OLD.archived_actor_hash)
     OR (OLD.archived_workspace_id IS NOT NULL AND NEW.archived_workspace_id IS DISTINCT FROM OLD.archived_workspace_id)
     OR (OLD.archived_workspace_name IS NOT NULL AND NEW.archived_workspace_name IS DISTINCT FROM OLD.archived_workspace_name) THEN
    RAISE EXCEPTION 'audit_immutability_violation: archived billing attribution fields cannot be overwritten once set';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_billing_audit_logs_immutable ON billing_audit_logs;
CREATE TRIGGER trg_billing_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON billing_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION enforce_billing_audit_immutability();
`;

export function verifyMigration0012Artifact(
  sql: string = MIGRATION_0012_SQL,
  expectedSha256: string = MIGRATION_0012_EXPECTED_SHA256,
): { ok: boolean; actualSha256: string; expectedSha256: string } {
  const actualSha256 = createHash("sha256").update(sql, "utf8").digest("hex");
  return {
    ok: sql.trim().length > 0 && actualSha256 === expectedSha256,
    actualSha256,
    expectedSha256,
  };
}
