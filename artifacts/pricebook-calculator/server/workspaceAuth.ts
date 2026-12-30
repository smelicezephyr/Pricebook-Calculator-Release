import type { NextFunction, Request, RequestHandler, Response } from "express";
import { storage } from "./storage";
import { pool } from "./db";

/** What one workspace grants a person. The account-wide role and permission are never used. */
export function effectiveWorkspaceAccess(isOwner: boolean, membership?: { role?: string; app_role?: string | null; push_permission?: string | null }) {
  const workspaceRole = (isOwner ? "owner" : membership?.role) as "owner" | "admin" | "member" | undefined;
  if (!workspaceRole) return null;
  const administers = ["owner", "admin"].includes(workspaceRole);
  const raw = membership?.push_permission;
  return {
    workspaceRole,
    role: (administers ? "admin" : membership?.app_role ?? "user") as "everyone" | "user" | "manager" | "admin",
    pushPermission: (administers ? "both"
      : raw && ["both", "reprice_only", "add_new_only", "none"].includes(raw) ? raw : "none") as "both" | "reprice_only" | "add_new_only" | "none",
  };
}

export const attachWorkspace: RequestHandler = async (req, _res, next) => {
  if (!req.isAuthenticated() || !req.user) return next();

  try {
    if(req.session.activeWorkspaceId){
      const {rows}=await pool.query(`SELECT w.id FROM workspaces w
        WHERE w.id=$1 AND (w.owner_user_id=$2 OR EXISTS(SELECT 1 FROM workspace_memberships m WHERE m.workspace_id=w.id AND m.user_id=$2))`,
        [req.session.activeWorkspaceId,req.user.id]);
      if(!rows.length){
        delete req.session.activeWorkspaceId;
        return _res.status(403).json({code:"workspace_access_changed",message:"Access to the selected workspace has changed. Choose an authorized workspace again."});
      }
      req.workspace=await storage.getWorkspace(rows[0].id);
    }else{
      // Invitees may authenticate before explicitly accepting. Do not create an
      // unrelated owned workspace merely to render the invitation/auth screen.
      if(req.session.pendingWorkspaceInvite && req.path==="/auth/me") return next();
      const {rows:[accessible]}=await pool.query(`SELECT w.id FROM workspaces w WHERE w.owner_user_id=$1
        OR EXISTS(SELECT 1 FROM workspace_memberships m WHERE m.workspace_id=w.id AND m.user_id=$1)
        ORDER BY (w.owner_user_id=$1) DESC,w.id LIMIT 1`,[req.user.id]);
      if(accessible)req.workspace=await storage.getWorkspace(accessible.id);
      else{
        const {rows:[launch]}=await pool.query("SELECT public_registration_open FROM billing_launch_state WHERE id=1");
        // A revoked invitee remains an existing identity, not permission to create
        // a fresh private workspace while registration is closed.
        if(!launch?.public_registration_open)return next();
        req.workspace=await storage.ensureWorkspaceForUser(req.user.id,req.user.name);
      }
      if(!req.workspace)return next();
      req.session.activeWorkspaceId=req.workspace.id;
    }
    const {rows:[membership]}=await pool.query("SELECT role,app_role,push_permission FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2",[req.workspace!.id,req.user.id]);
    const access=effectiveWorkspaceAccess(req.workspace!.ownerUserId===req.user.id,membership);
    if(!access)return _res.status(403).json({message:"Workspace membership required."});
    req.workspaceRole=access.workspaceRole;
    req.user.role=access.role;
    req.user.pushPermission=access.pushPermission;
    next();
  } catch (error) {
    next(error);
  }
};

export function requireWorkspaceOwner(req: Request, res: Response, next: NextFunction) {
  if (!req.isAuthenticated() || !req.user) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  if (!req.workspace) {
    return res.status(403).json({ message: "Workspace access is unavailable." });
  }
  if (req.workspace.ownerUserId !== req.user.id) {
    return res.status(403).json({ message: "Workspace owner access required." });
  }
  next();
}
