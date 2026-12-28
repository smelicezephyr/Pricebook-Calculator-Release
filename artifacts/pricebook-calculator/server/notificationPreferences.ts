/**
 * Optional notification preferences, per workspace.
 *
 * A category is on only when this workspace has an explicit enabled row and nothing turns it off: not this
 * workspace's rows, and not a legacy row without a workspace (kept as an account-wide opt-out). Legacy enabled
 * rows without a workspace, and the old users.email_notifications switch, never turn anything on.
 */
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { pool } from "./db";
import { OPTIONAL_PREFERENCE_CATEGORIES } from "./notificationService";

export type PreferenceCategory = (typeof OPTIONAL_PREFERENCE_CATEGORIES)[number];

/** SQL condition over the given user, workspace and category expressions (never user input). */
export const preferenceEnabledSql = (user: string, workspace: string, category: string) => `(
  EXISTS (SELECT 1 FROM notification_preferences p
           WHERE p.user_id = ${user} AND p.workspace_id = ${workspace} AND p.category = ${category} AND p.enabled)
  AND NOT EXISTS (SELECT 1 FROM notification_preferences p
           WHERE p.user_id = ${user} AND (p.workspace_id = ${workspace} OR p.workspace_id IS NULL)
             AND p.category = ${category} AND NOT p.enabled))`;

export async function effectivePreferences(workspaceId: number, userId: number) {
  const { rows } = await pool.query(
    `SELECT c.category,
            ${preferenceEnabledSql("$2", "$1", "c.category")} AS enabled,
            EXISTS (SELECT 1 FROM notification_preferences p
                     WHERE p.user_id = $2 AND p.workspace_id IS NULL AND p.category = c.category AND NOT p.enabled)
              AS "accountOptOut"
       FROM unnest($3::text[]) AS c(category)`,
    [workspaceId, userId, [...OPTIONAL_PREFERENCE_CATEGORIES]],
  );
  return rows as Array<{ category: PreferenceCategory; enabled: boolean; accountOptOut: boolean }>;
}

/** The workspace comes from the server session only, and membership is read again for every request. */
async function memberContext(req: Request, res: Response) {
  if (!req.isAuthenticated?.() || !req.user?.id) {
    res.status(401).json({ message: "Not authenticated" });
    return null;
  }
  const { rows: [workspace] } = await pool.query(
    `SELECT w.id, w.name FROM workspaces w
       JOIN users u ON u.id = $2 AND u.app_status = 'active'
      WHERE w.id = $1 AND w.status = 'active'
        AND (w.owner_user_id = u.id
             OR EXISTS (SELECT 1 FROM workspace_memberships m WHERE m.workspace_id = w.id AND m.user_id = u.id))`,
    [req.workspace?.id ?? null, req.user.id],
  );
  if (!workspace) {
    res.status(403).json({ message: "Workspace membership required." });
    return null;
  }
  return { workspaceId: workspace.id as number, workspaceName: workspace.name as string, userId: req.user.id as number };
}

/** `expectedWorkspaceId` is only compared with the session's workspace; it never selects one or grants access. */
const expected = z.object({ expectedWorkspaceId: z.number().int().positive() });
const update = expected.extend({ category: z.enum(OPTIONAL_PREFERENCE_CATEGORIES), enabled: z.boolean() }).strict();

/** Mount only after attachWorkspace. */
export function registerNotificationPreferenceRoutes(app: Express) {
  const fail = (res: Response) => res.status(500).json({ message: "Unable to process notification preferences." });

  app.get("/api/notifications/preferences", async (req, res) => {
    try {
      const context = await memberContext(req, res);
      if (!context) return;
      res.setHeader("Cache-Control", "no-store");
      res.json({
        userId: context.userId,
        workspaceId: context.workspaceId,
        workspaceName: context.workspaceName,
        optionalCategories: OPTIONAL_PREFERENCE_CATEGORIES,
        preferences: await effectivePreferences(context.workspaceId, context.userId),
      });
    } catch { fail(res); }
  });

  app.put("/api/notifications/preferences", async (req, res) => {
    try {
      const context = await memberContext(req, res);
      if (!context) return;
      const seen = expected.safeParse(req.body);
      if (!seen.success) {
        return res.status(400).json({ code: "workspace_context_required", message: "Reload the page before changing this preference." });
      }
      if (seen.data.expectedWorkspaceId !== context.workspaceId) {
        return res.status(409).json({ code: "workspace_context_changed", message: "Your active workspace changed, so this preference was not saved." });
      }
      const parsed = update.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Only optional operational notification categories can be modified." });
      const { category, enabled } = parsed.data;
      const current = (await effectivePreferences(context.workspaceId, context.userId)).find((p) => p.category === category);
      if (enabled && current?.accountOptOut) {
        return res.status(409).json({ code: "account_opt_out", message: "An earlier account-wide opt-out keeps this notification off." });
      }
      // The unique (workspace_id, user_id, category) constraint keeps repeated saves to one row.
      await pool.query(
        `INSERT INTO notification_preferences (workspace_id, user_id, category, enabled, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (workspace_id, user_id, category) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [context.workspaceId, context.userId, category, enabled],
      );
      res.json({ ok: true, workspaceId: context.workspaceId, category, enabled });
    } catch { fail(res); }
  });
}
