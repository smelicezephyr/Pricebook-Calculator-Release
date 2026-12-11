-- Additive; requires the workspace/auth foundation and migrations 0001–0003.
-- Retain historical login rows with NULL session identifiers. Never backfill guessed sessions.
ALTER TABLE workspace_memberships
  ADD COLUMN IF NOT EXISTS default_tenant_id integer REFERENCES tenants(id) ON DELETE SET NULL;
ALTER TABLE login_events ADD COLUMN IF NOT EXISTS clerk_session_id text;
CREATE UNIQUE INDEX IF NOT EXISTS login_events_user_clerk_session_uidx
  ON login_events (user_id, clerk_session_id) WHERE clerk_session_id IS NOT NULL;
