import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { clearStaleClerkIdentity, getSafeClerkAuth } from "./clerkAuth";

declare module "express-session" {
  interface SessionData {
    platformCsrf?: string;
    platformSupportId?: string;
    platformSeenSession?: string;
  }
}

export async function audit(client: Pick<PoolClient, "query">, actor: number | null, action: string,
  workspaceId: number | null = null, targetUserId: number | null = null,
  reason: string | null = null, details: Record<string, unknown> = {}, outcome = "success") {
  await client.query(`INSERT INTO platform_audit_logs
    (actor_user_id,action,workspace_id,target_user_id,reason,details,outcome)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor, action, workspaceId, targetUserId, reason, JSON.stringify(details), outcome]);
}

// Only the exact configured identity, authenticated by Clerk, can consume this
// platform-wide one-time bootstrap. Changing configuration cannot seed another admin.
export const refreshPlatformIdentity: RequestHandler = async (req, _res, next) => {
  try {
    if (!req.user) return next();
    const auth = getSafeClerkAuth(req);
    // Fail closed identically across ALL environments: never grant owner, admin, or workspace
    // access from a stale Clerk-backed req.user when Clerk auth is unavailable, null, invalid,
    // pending, expired, or mismatched.
    if (
      req.user.clerkUserId &&
      (auth.status !== "authenticated" || auth.userId !== req.user.clerkUserId)
    ) {
      clearStaleClerkIdentity(req);
      return next();
    }
    const bootstrap = process.env.PLATFORM_BOOTSTRAP_CLERK_USER_ID;
    if (bootstrap && /^user_[A-Za-z0-9]+$/.test(bootstrap) && auth.userId === bootstrap) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(834517)");
        const { rows } = await client.query(`INSERT INTO platform_bootstrap_grants (provider_user_id,user_id)
          SELECT $1,id FROM users WHERE id=$2 AND clerk_user_id=$1 AND app_status='active'
          AND NOT EXISTS (SELECT 1 FROM platform_bootstrap_grants)
          ON CONFLICT DO NOTHING RETURNING user_id`, [bootstrap, req.user.id]);
        if (rows.length) {
          await client.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [req.user.id]);
          await audit(client, req.user.id, "super_admin.bootstrap_assigned", null, req.user.id,
            "Explicit server-configured Clerk identity");
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    }
    const { rows } = await pool.query(`SELECT platform_role,app_status,clerk_user_id,
      EXISTS(SELECT 1 FROM platform_bootstrap_grants) platform_admin_configured,
      ((SELECT count(*) FROM platform_bootstrap_grants)=1 AND
        EXISTS(SELECT 1 FROM platform_bootstrap_grants g WHERE g.user_id=users.id)) is_platform_owner
      FROM users WHERE id=$1`, [req.user.id]);
    if (!rows[0]) return next(new Error("Account unavailable"));
    req.user.platformRole = rows[0].platform_role;
    req.user.appStatus = rows[0].app_status;
    req.user.clerkUserId = rows[0].clerk_user_id;
    req.user.isPlatformOwner = rows[0].is_platform_owner;
    req.user.platformAdminConfigured = rows[0].platform_admin_configured;
    if (auth.sessionId && req.session.platformSeenSession !== auth.sessionId) {
      await pool.query("UPDATE users SET last_login_at=now() WHERE id=$1", [req.user.id]);
      req.session.platformSeenSession = auth.sessionId;
    }
    next();
  } catch (error) { next(error); }
};

export const requireSuperAdmin: RequestHandler = (req, res, next) => {
  if (!req.isAuthenticated() || !req.user) return res.status(401).json({ message: "Sign in required." });
  if (req.user.platformRole !== "super_admin" || req.user.appStatus !== "active") {
    return res.status(403).json({ message: "Platform Super Administrator access required." });
  }
  next();
};

export const requirePlatformOwner: RequestHandler = (req, res, next) => {
  if (!req.isAuthenticated() || !req.user) return res.status(401).json({ message: "Sign in required." });
  if (req.user.platformRole !== "super_admin" || req.user.appStatus !== "active" || req.user.isPlatformOwner !== true) {
    return res.status(403).json({
      code: "platform_owner_required",
      message: "Canonical Platform Owner access is required for this operation.",
    });
  }
  next();
};

export const platformCsrf: RequestHandler = (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const expected = req.session.platformCsrf;
  const supplied = req.get("X-Platform-CSRF");
  const origin = req.get("origin");
  const host = req.get("x-forwarded-host")?.split(",")[0].trim() || req.get("host");
  let sameOrigin = false;
  try { sameOrigin = !!origin && new URL(origin).host === host; } catch {}
  if (!sameOrigin || !expected || !supplied ||
      Buffer.byteLength(expected) !== Buffer.byteLength(supplied) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))) {
    return res.status(403).json({ code: "csrf_invalid", message: "Invalid administration request. Reload this page and retry." });
  }
  next();
};

export function csrfToken() { return randomBytes(32).toString("hex"); }

export const requireRecentSignIn: RequestHandler = (req, res, next) => {
  const claims = getSafeClerkAuth(req).sessionClaims as { fva?: unknown; auth_time?: unknown } | null | undefined;
  const fvaFirst = Array.isArray(claims?.fva) ? claims.fva[0] : undefined;
  const recentlyVerified =
    typeof fvaFirst === "number" && Number.isFinite(fvaFirst) && fvaFirst >= 0 && fvaFirst <= 10;
  const nowSec = Date.now() / 1000;
  const authAgeSec =
    typeof claims?.auth_time === "number" && Number.isFinite(claims.auth_time)
      ? nowSec - claims.auth_time
      : Number.NaN;
  const recentlyAuthenticated = Number.isFinite(authAgeSec) && authAgeSec >= 0 && authAgeSec <= 600;
  if (!recentlyVerified && !recentlyAuthenticated) {
    return res.status(403).json({ code: "reauthentication_required",
      message: "This sensitive action requires a fresh sign-in. Sign out and sign in again, then retry within 10 minutes." });
  }
  next();
};
