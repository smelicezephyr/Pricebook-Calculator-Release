import { pool } from "./db";
export async function initializeWorkspaceInvitations() {
  await pool.query(`CREATE TABLE IF NOT EXISTS workspace_invitations(
    id bigserial PRIMARY KEY, workspace_id integer NOT NULL REFERENCES workspaces(id),
    email text NOT NULL, token_hash text UNIQUE NOT NULL, created_by integer NOT NULL REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','accepted','revoked')),
    accepted_by integer REFERENCES users(id), accepted_at timestamptz)`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS workspace_invitation_pending_email
    ON workspace_invitations(workspace_id,email) WHERE status='pending'`);
}
