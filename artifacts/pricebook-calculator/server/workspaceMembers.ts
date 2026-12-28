/**
 * Who is in a workspace and what they can actually do there, derived the same way the request middleware does:
 * owners and administrators of the workspace have every tenant and full push access, everyone else has their
 * membership's role, push permission and assigned tenants. The account-wide role and permission are not used.
 */
import { pool } from "./db";

export interface WorkspaceMember {
  id: number;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: "everyone" | "user" | "manager" | "admin";
  pushPermission: "both" | "reprice_only" | "add_new_only" | "none";
  tenantAccess: "administrator" | "assigned";
}

const ROLE = `CASE WHEN w.owner_user_id = u.id OR m.role IN ('owner', 'admin') THEN 'admin' ELSE COALESCE(m.app_role, 'user') END`;

/** Every member, or with `tenantId` those who can use that tenant of this workspace. */
export async function workspaceMembers(workspaceId: number, tenantId?: number): Promise<WorkspaceMember[]> {
  const { rows } = await pool.query(
    `SELECT x.id, x.name, x.email, x."avatarUrl", x.role,
            CASE WHEN x.role = 'admin' THEN 'both' WHEN x.role = 'everyone' THEN 'none' ELSE x.push END AS "pushPermission",
            CASE WHEN x.role = 'admin' THEN 'administrator' ELSE 'assigned' END AS "tenantAccess"
       FROM (SELECT u.id, u.name, u.email, u.avatar_url AS "avatarUrl", ${ROLE} AS role, COALESCE(m.push_permission, 'none') AS push
               FROM workspaces w
               JOIN users u ON u.app_status = 'active'
               LEFT JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = u.id
              WHERE w.id = $1 AND (w.owner_user_id = u.id OR m.user_id IS NOT NULL)) x
      WHERE $2::int IS NULL OR EXISTS (
            SELECT 1 FROM tenants t WHERE t.id = $2 AND t.workspace_id = $1
               AND (x.role = 'admin' OR EXISTS (SELECT 1 FROM user_tenant_access a WHERE a.tenant_id = t.id AND a.user_id = x.id)))
      ORDER BY x.name, x.id`,
    [workspaceId, tenantId ?? null],
  );
  return rows;
}

/** The same role for one user id column, for reports that list past activity. Former members show 'everyone'. */
export const workspaceRoleSql = (workspaceParam: string, userColumn: string) => `COALESCE((
  SELECT ${ROLE} FROM workspaces w
    JOIN users u ON u.id = ${userColumn}
    LEFT JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = u.id
   WHERE w.id = ${workspaceParam} AND (w.owner_user_id = u.id OR m.user_id IS NOT NULL)), 'everyone')`;
