-- Phase 1 Durable Push Queue & Observability Schema Migration
-- Safe for idempotent re-execution against pre-Phase-1 and Phase-1 commercial databases.
-- Preserves all existing push_history rows without destructive alterations.

ALTER TABLE push_history ADD COLUMN IF NOT EXISTS job_params text;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS worker_id text;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS lease_expires_at timestamp;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS heartbeat_at timestamp;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS cancel_requested_at timestamp;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS ambiguous_count integer NOT NULL DEFAULT 0;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS external_writes_started boolean NOT NULL DEFAULT false;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS metrics text;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS reverted_at timestamp;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS reverted_by_user_id integer;
ALTER TABLE push_history ADD COLUMN IF NOT EXISTS revert_audit text;

-- Indexes supporting atomic job claiming, lease expiration recovery, and workspace history queries
CREATE INDEX IF NOT EXISTS idx_push_history_pending_claim
  ON push_history (created_at, id)
  WHERE status = 'pending' AND cancel_requested_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_push_history_in_progress_lease
  ON push_history (lease_expires_at, tenant_id)
  WHERE status = 'in_progress';

CREATE INDEX IF NOT EXISTS idx_push_history_workspace_status
  ON push_history (workspace_id, status, started_at);
