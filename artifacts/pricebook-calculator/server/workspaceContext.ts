/**
 * Protection for changes made from a screen that may no longer match the session's workspace.
 *
 * `expectedWorkspaceId` is what the browser was showing. It is only compared with the workspace the server
 * resolved from the session: it never selects a workspace, grants access or replaces an authorization check.
 *
 * requireWorkspaceContext applies this to every workspace request, reads included, so a new route is protected
 * without doing anything. The browser states the workspace the page was loaded for (the X-Expected-Workspace
 * header; see client/src/lib/workspaceContext.ts). Routes that keep their own check call
 * requireExpectedWorkspace, and changes that must see current membership run inside asWorkspaceAdmin.
 */
import type { RequestHandler, Response } from "express";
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

export const WORKSPACE_HEADER = "x-expected-workspace";

/**
 * Requests that do not act on the session's current workspace. Paths are relative to /api. Routes mounted
 * before the guard (provider webhooks, platform administration, invitation links) never reach it.
 */
export const WORKSPACE_CONTEXT_EXEMPT: ReadonlyArray<{ method: string; path: RegExp; reason: string }> = [
  { method: "GET", path: /^\/auth\/me$/, reason: "How the page learns which workspace it is showing." },
  { method: "GET", path: /^\/version$/, reason: "Build identifier; no workspace data." },
  { method: "*", path: /^\/public\//, reason: "Public pricing and inquiries; no workspace data." },
  { method: "*", path: /^\/__clerk(\/|$)/, reason: "Identity provider proxy." },
  { method: "GET", path: /^\/billing\/csrf$/, reason: "Session token needed to switch workspaces from any tab." },
  { method: "POST", path: /^\/billing\/workspaces\/switch$/, reason: "Names its destination and checks membership of it." },
  { method: "POST", path: /^\/billing\/workspaces$/, reason: "Creates a new workspace; changes no existing one." },
];

/** Mount on /api straight after attachWorkspace, before anything that reads or changes workspace data. */
export const requireWorkspaceContext: RequestHandler = (req, res, next) => {
  if (!req.workspace) return next(); // Nothing to mix up; the access checks that follow refuse the request.
  const method = req.method === "HEAD" ? "GET" : req.method;
  if (WORKSPACE_CONTEXT_EXEMPT.some((e) => (e.method === "*" || e.method === method) && e.path.test(req.path))) return next();
  const stated = [req.get(WORKSPACE_HEADER), req.query.expectedWorkspaceId, req.body?.expectedWorkspaceId]
    .filter((value) => value !== undefined);
  // Every statement present must be the session's workspace; none at all is refused.
  for (const value of stated.length ? stated : [undefined]) {
    const expectedWorkspaceId = typeof value === "string" && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
    if (!requireExpectedWorkspace(res, { expectedWorkspaceId }, req.workspace.id, "Your active workspace changed, so nothing was changed.")) return;
  }
  next();
};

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
