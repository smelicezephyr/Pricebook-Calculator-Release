/** Tenant assignments and quote-history clearing, both confined to the session's workspace. */
import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { pool } from "./db";
import { audit } from "./platformSecurity";
import { asWorkspaceAdmin, requireExpectedWorkspace, WorkspaceActionError } from "./workspaceContext";

/** Replaces one member's assignments among this workspace's tenants. Other workspaces' rows are never touched. */
export async function replaceWorkspaceTenantAccess(workspaceId: number, actorId: number, userId: number, tenantIds: number[]) {
  const requested = Array.from(new Set(tenantIds));
  await asWorkspaceAdmin(workspaceId, actorId, async (client, workspace) => {
    const { rowCount: member } = await client.query(
      "SELECT 1 FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
    if (!member && workspace.owner_user_id !== userId) throw new WorkspaceActionError(404, "membership_unavailable", "Workspace member not found.");
    const { rows: allowed } = await client.query(
      "SELECT id FROM tenants WHERE workspace_id = $1 AND id = ANY($2::int[]) FOR SHARE", [workspaceId, requested]);
    if (allowed.length !== requested.length) {
      throw new WorkspaceActionError(403, "tenant_outside_workspace", "Tenant access must stay within this workspace.");
    }
    const { rows: removed } = await client.query(
      `DELETE FROM user_tenant_access a USING tenants t
        WHERE a.tenant_id = t.id AND t.workspace_id = $1 AND a.user_id = $2 RETURNING a.tenant_id`,
      [workspaceId, userId],
    );
    await client.query("INSERT INTO user_tenant_access (user_id, tenant_id) SELECT $1, unnest($2::int[])", [userId, requested]);
    await audit(client, actorId, "workspace.tenant_access_updated", workspaceId, userId, null,
      { previousTenantIds: removed.map((r) => r.tenant_id).sort((x, y) => x - y), tenantIds: [...requested].sort((x, y) => x - y) });
  });
}

/** Deletes this workspace's quote history, only if it still holds the number of quotes that was confirmed. */
export async function clearWorkspaceQuoteHistory(workspaceId: number, actorId: number, expectedQuoteCount: number) {
  return asWorkspaceAdmin(workspaceId, actorId, async (client) => {
    // The workspace row lock also holds back new quotes until this finishes.
    const { rowCount } = await client.query("DELETE FROM quotes WHERE workspace_id = $1", [workspaceId]);
    if (rowCount !== expectedQuoteCount) {
      throw new WorkspaceActionError(409, "quote_count_changed", "The number of saved quotes changed, so nothing was deleted. Review and confirm again.");
    }
    await audit(client, actorId, "workspace.quote_history_cleared", workspaceId, null, null, { deletedCount: rowCount });
    return rowCount;
  });
}

function fail(res: Response, error: unknown, message: string) {
  if (error instanceof WorkspaceActionError) return res.status(error.status).json({ code: error.code, message: error.message });
  console.error("[WorkspaceAdmin] request failed", error instanceof Error ? error.name : "Unknown error");
  return res.status(500).json({ message });
}

const assignment = z.object({ tenantIds: z.array(z.number().int().positive()).max(1000) });
const confirmation = z.object({ expectedQuoteCount: z.number().int().min(0), confirmed: z.literal(true) });

export function registerWorkspaceAdminActions(app: Express, requireAdmin: RequestHandler) {
  app.get("/api/admin/users/:id/tenants", requireAdmin, async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId)) return res.status(400).json({ message: "Invalid user ID" });
    try {
      const { rows } = await pool.query(
        `SELECT a.tenant_id FROM user_tenant_access a JOIN tenants t ON t.id = a.tenant_id
          WHERE a.user_id = $1 AND t.workspace_id = $2 ORDER BY a.tenant_id`,
        [userId, req.workspace!.id],
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({ workspaceId: req.workspace!.id, tenantIds: rows.map((r) => r.tenant_id) });
    } catch (error) { fail(res, error, "Could not load tenant access."); }
  });

  app.put("/api/admin/users/:id/tenants", requireAdmin, async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId)) return res.status(400).json({ message: "Invalid user ID" });
    if (!requireExpectedWorkspace(res, req.body, req.workspace!.id, "Your active workspace changed, so tenant access was not saved.")) return;
    const parsed = assignment.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "tenantIds must be an array of tenant numbers" });
    try {
      await replaceWorkspaceTenantAccess(req.workspace!.id, req.user!.id, userId, parsed.data.tenantIds);
      res.json({ success: true });
    } catch (error) { fail(res, error, "Could not save tenant access."); }
  });

  app.get("/api/quote-history/clear-preview", requireAdmin, async (req, res) => {
    try {
      const { rows: [{ count }] } = await pool.query("SELECT count(*)::int AS count FROM quotes WHERE workspace_id = $1", [req.workspace!.id]);
      res.setHeader("Cache-Control", "no-store");
      res.json({ workspaceId: req.workspace!.id, workspaceName: req.workspace!.name, quoteCount: count });
    } catch (error) { fail(res, error, "Could not load the quote history."); }
  });

  const clear = async (req: Request, res: Response) => {
    if (!requireExpectedWorkspace(res, req.body, req.workspace!.id, "Your active workspace changed, so no quotes were deleted.")) return;
    const parsed = confirmation.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ code: "confirmation_required", message: "Confirm the number of quotes to delete." });
    try {
      const deletedCount = await clearWorkspaceQuoteHistory(req.workspace!.id, req.user!.id, parsed.data.expectedQuoteCount);
      res.json({ success: true, deletedCount });
    } catch (error) { fail(res, error, "Failed to clear history"); }
  };
  app.delete("/api/quotes", requireAdmin, clear);
  app.delete("/api/admin/clear-history", requireAdmin, clear);
}
