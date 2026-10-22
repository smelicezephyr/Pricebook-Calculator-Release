import type { PoolClient } from "pg";
import { audit } from "./platformSecurity";

export function isSoleBootstrapOwner(grants: { user_id: number }[], actorId: number) {
  return grants.length === 1 && grants[0].user_id === actorId;
}

type Result = { ok: true; changed: boolean } | { error: string; status: number };

// Called only within a transaction behind authentication, CSRF and recent sign-in.
// Rechecks database authority so delegated admins cannot grant or revoke peers.
export async function changePlatformRole(
  client: Pick<PoolClient, "query">, actorId: number, targetId: number,
  role: "none" | "super_admin", reason: string,
  verifyIdentity: (clerkUserId: string) => Promise<boolean>,
): Promise<Result> {
  await client.query("SELECT pg_advisory_xact_lock(834517)");
  const grants = await client.query<{ user_id: number }>("SELECT user_id FROM platform_bootstrap_grants");
  if (!isSoleBootstrapOwner(grants.rows, actorId)) {
    return { error: "Only the original platform owner can manage Platform Administrator access.", status: 403 };
  }
  const actor = (await client.query("SELECT platform_role,app_status FROM users WHERE id=$1 FOR UPDATE", [actorId])).rows[0];
  if (actor?.platform_role !== "super_admin" || actor.app_status !== "active") {
    return { error: "Active platform owner access required.", status: 403 };
  }
  if (targetId === actorId) {
    return { error: "The original platform owner's administrator access cannot be changed here.", status: 409 };
  }
  const target = (await client.query("SELECT clerk_user_id,platform_role,app_status FROM users WHERE id=$1 FOR UPDATE", [targetId])).rows[0];
  if (!target) return { error: "Account not found.", status: 404 };
  if (target.platform_role === role) return { ok: true, changed: false };
  if (role === "super_admin") {
    if (target.app_status !== "active" || !target.clerk_user_id) {
      return { error: "Choose an active account with an existing verified Clerk identity.", status: 409 };
    }
    if (!(await verifyIdentity(target.clerk_user_id))) {
      return { error: "The selected account's authentication identity could not be verified. No access was granted.", status: 409 };
    }
  }
  await client.query("UPDATE users SET platform_role=$1 WHERE id=$2", [role, targetId]);
  if (role === "none") {
    await client.query("UPDATE platform_support_sessions SET ended_at=now() WHERE actor_user_id=$1 AND ended_at IS NULL", [targetId]);
  }
  await audit(client, actorId, role === "super_admin" ? "super_admin.owner_granted" : "super_admin.owner_revoked",
    null, targetId, reason, { method: "explicit_platform_owner_confirmation" });
  return { ok: true, changed: true };
}
