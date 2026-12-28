/**
 * Protection for changes made from a screen that may no longer match the session's workspace.
 *
 * `expectedWorkspaceId` is what the browser was showing. It is only compared with the workspace the server
 * resolved from the session: it never selects a workspace, grants access or replaces an authorization check.
 *
 * To protect another mutation: keep its existing authorization, call requireExpectedWorkspace before any
 * write, and send it from the browser with workspaceMutation (client/src/lib/workspaceContext.ts). Changes
 * that must see current membership run inside asWorkspaceAdmin.
 */
import type { Response } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";

const expected = z.object({ expectedWorkspaceId: z.number().int().positive() });

/** Sends the refusal and returns false unless the screen's workspace is the session's workspace. */
export function requireExpectedWorkspace(res: Response, body: unknown, activeWorkspaceId: number, refusal: string): boolean {
  const seen = expected.safeParse(body);
  if (!seen.success) {
    res.status(400).json({ code: "workspace_context_required", message: "Reload the page before making this change." });
    return false;
  }
  if (seen.data.expectedWorkspaceId !== activeWorkspaceId) {
    res.status(409).json({ code: "workspace_context_changed", message: refusal });
    return false;
  }
  return true;
}

export class WorkspaceActionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/**
 * One transaction holding the workspace row, so changes within a workspace (including membership removal) run
 * one at a time while other workspaces are unaffected. The actor's role is read again inside it.
 */
export async function asWorkspaceAdmin<T>(
  workspaceId: number,
  actorId: number,
  work: (client: PoolClient, workspace: { id: number; name: string; owner_user_id: number }) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [workspace] } = await client.query(
      "SELECT id, name, owner_user_id FROM workspaces WHERE id = $1 AND status = 'active' FOR UPDATE", [workspaceId]);
    const { rowCount } = await client.query(
      `SELECT 1 FROM users u LEFT JOIN workspace_memberships m ON m.user_id = u.id AND m.workspace_id = $1
        WHERE u.id = $2 AND u.app_status = 'active' AND ($3 = u.id OR m.role IN ('owner', 'admin') OR m.app_role = 'admin')`,
      [workspaceId, actorId, workspace?.owner_user_id ?? null],
    );
    if (!workspace || !rowCount) throw new WorkspaceActionError(403, "workspace_admin_required", "Workspace administrator access required.");
    const result = await work(client, workspace);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
