import type { Pool, PoolClient } from "pg";
import { audit } from "./platformSecurity";

const PLATFORM_OWNER_LOCK_KEY = 834517;

export interface CanonicalOwnerReconciliationInput {
  canonicalUserId: number;
  historicalOwnerUserId: number;
  historicalFixtureUserIds: readonly number[];
  expectedVerifiedClerkUserId: string;
  expectedVerifiedGoogleId: string;
  environment: "development" | "test";
  reason: string;
  operationId: string;
  operatorAttribution?: string;
}

export interface CanonicalOwnerReconciliationResult {
  status: "reconciled" | "already_reconciled";
  operationId: string;
  canonicalUserId: number;
  historicalOwnerUserId: number;
  historicalFixtureUserIds: number[];
  transferredWorkspaceIds: number[];
  updatedSettingsCount: number;
  activeSuperAdminCount: number;
  bootstrapGrantCount: number;
}

/**
 * Atomically reconciles canonical Platform Owner identity, workspace ownership,
 * bootstrap grant, and duplicate/fixture privileged accounts in a single
 * advisory-locked transaction. Never deletes historical users or audit logs,
 * never alters email addresses, and never relies on hardcoded user IDs.
 */
export async function reconcileCanonicalPlatformOwner(
  pool: Pool,
  input: CanonicalOwnerReconciliationInput,
  hooks?: { beforeCommit?: (client: PoolClient) => Promise<void> },
): Promise<CanonicalOwnerReconciliationResult> {
  if (!input.expectedVerifiedClerkUserId || !/^user_[A-Za-z0-9]+$/.test(input.expectedVerifiedClerkUserId)) {
    throw new Error("A valid verified Clerk user identifier is required.");
  }
  if (!input.expectedVerifiedGoogleId || input.expectedVerifiedGoogleId.trim().length < 8) {
    throw new Error("A valid verified Google subject identifier is required.");
  }
  if (input.canonicalUserId === input.historicalOwnerUserId) {
    throw new Error("Canonical user ID and historical owner user ID must be distinct.");
  }
  if (input.historicalFixtureUserIds.includes(input.canonicalUserId)) {
    throw new Error("Canonical user ID cannot appear in historicalFixtureUserIds.");
  }
  if (!input.reason.trim() || !input.operationId.trim()) {
    throw new Error("Explicit administrative recovery reason and operationId are required.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [PLATFORM_OWNER_LOCK_KEY]);

    const affectedIds = Array.from(
      new Set([input.canonicalUserId, input.historicalOwnerUserId, ...input.historicalFixtureUserIds]),
    ).sort((a, b) => a - b);

    const { rows: userRows } = await client.query<{
      id: number;
      email: string;
      platform_role: string;
      app_status: string;
      clerk_user_id: string | null;
      google_id: string | null;
    }>(
      `SELECT id, email, platform_role, app_status, clerk_user_id, google_id
         FROM users
        WHERE id = ANY($1::int[])
        ORDER BY id
        FOR UPDATE`,
      [affectedIds],
    );

    const byId = new Map(userRows.map((u) => [u.id, u]));
    const canonical = byId.get(input.canonicalUserId);
    const historical = byId.get(input.historicalOwnerUserId);

    if (!canonical) throw new Error(`Canonical user ${input.canonicalUserId} not found.`);
    if (!historical) throw new Error(`Historical owner user ${input.historicalOwnerUserId} not found.`);
    for (const fid of input.historicalFixtureUserIds) {
      if (!byId.has(fid)) throw new Error(`Historical fixture user ${fid} not found.`);
    }

    if (canonical.app_status !== "active") {
      throw new Error("Canonical owner account must be active.");
    }
    if (canonical.clerk_user_id !== input.expectedVerifiedClerkUserId) {
      throw new Error("Canonical owner clerk_user_id does not match the positively verified Clerk identity.");
    }
    if (canonical.google_id !== input.expectedVerifiedGoogleId) {
      throw new Error("Canonical owner google_id does not match the positively verified Google subject.");
    }
    if (canonical.email.trim().toLowerCase() !== historical.email.trim().toLowerCase()) {
      throw new Error("Canonical and historical owner accounts do not share the same normalized email.");
    }

    const { rows: grantRows } = await client.query<{ user_id: number; provider_user_id: string }>(
      `SELECT user_id, provider_user_id FROM platform_bootstrap_grants FOR UPDATE`,
    );
    if (grantRows.length !== 1) {
      throw new Error(`Expected exactly 1 platform_bootstrap_grants row, found ${grantRows.length}.`);
    }
    const grant = grantRows[0];

    const { rows: historicalWorkspaces } = await client.query<{ id: number; name: string }>(
      `SELECT id, name FROM workspaces WHERE owner_user_id = $1 ORDER BY id FOR UPDATE`,
      [input.historicalOwnerUserId],
    );

    const allFixturesAlreadyDemoted = input.historicalFixtureUserIds.every((fid) => {
      const f = byId.get(fid)!;
      return f.platform_role === "none" && f.app_status === "suspended";
    });

    const alreadyReconciled =
      grant.user_id === input.canonicalUserId &&
      grant.provider_user_id === input.expectedVerifiedClerkUserId &&
      canonical.platform_role === "super_admin" &&
      canonical.app_status === "active" &&
      historical.platform_role === "none" &&
      historical.app_status === "suspended" &&
      historical.clerk_user_id === null &&
      historicalWorkspaces.length === 0 &&
      allFixturesAlreadyDemoted;

    if (alreadyReconciled) {
      const { rows: [counts] } = await client.query<{ active_sa: number; grant_cnt: number }>(
        `SELECT
           (SELECT count(*)::int FROM users WHERE platform_role = 'super_admin' AND app_status = 'active') AS active_sa,
           (SELECT count(*)::int FROM platform_bootstrap_grants) AS grant_cnt`,
      );
      await client.query("COMMIT");
      return {
        status: "already_reconciled",
        operationId: input.operationId,
        canonicalUserId: input.canonicalUserId,
        historicalOwnerUserId: input.historicalOwnerUserId,
        historicalFixtureUserIds: [...input.historicalFixtureUserIds],
        transferredWorkspaceIds: [],
        updatedSettingsCount: 0,
        activeSuperAdminCount: counts.active_sa,
        bootstrapGrantCount: counts.grant_cnt,
      };
    }

    if (grant.user_id !== input.historicalOwnerUserId && grant.user_id !== input.canonicalUserId) {
      throw new Error(
        `Unexpected bootstrap grant holder user_id=${grant.user_id}; refusing to overwrite unrelated owner.`,
      );
    }

    const previousRoles = Object.fromEntries(
      userRows.map((u) => [String(u.id), { platformRole: u.platform_role, appStatus: u.app_status }]),
    );
    const transferredWorkspaceIds = historicalWorkspaces.map((w) => w.id);

    // 1. Transfer historical owner's workspaces, owner memberships, and workspace settings to canonical owner
    let updatedSettingsCount = 0;
    if (transferredWorkspaceIds.length > 0) {
      await client.query(
        `UPDATE workspaces
            SET owner_user_id = $1, updated_at = now()
          WHERE id = ANY($2::int[]) AND owner_user_id = $3`,
        [input.canonicalUserId, transferredWorkspaceIds, input.historicalOwnerUserId],
      );

      for (const wsId of transferredWorkspaceIds) {
        await client.query(
          `INSERT INTO workspace_memberships (workspace_id, user_id, role)
           VALUES ($1, $2, 'owner')
           ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'owner'`,
          [wsId, input.canonicalUserId],
        );
        await client.query(
          `DELETE FROM workspace_memberships
            WHERE workspace_id = $1 AND user_id = $2`,
          [wsId, input.historicalOwnerUserId],
        );
      }

      const settingsRes = await client.query(
        `UPDATE settings
            SET user_id = $1
          WHERE workspace_id = ANY($2::int[]) AND user_id = $3`,
        [input.canonicalUserId, transferredWorkspaceIds, input.historicalOwnerUserId],
      );
      updatedSettingsCount = settingsRes.rowCount ?? 0;
    }

    // 2. Ensure canonical owner is active super_admin and holds the sole bootstrap grant
    await client.query(
      `UPDATE users
          SET platform_role = 'super_admin', app_status = 'active'
        WHERE id = $1`,
      [input.canonicalUserId],
    );

    await client.query(
      `UPDATE platform_bootstrap_grants
          SET user_id = $1, provider_user_id = $2
        WHERE user_id = $3`,
      [input.canonicalUserId, input.expectedVerifiedClerkUserId, grant.user_id],
    );

    // 3. Demote & suspend historical owner and retire its stale Clerk binding without deleting or altering email
    await client.query(
      `UPDATE users
          SET platform_role = 'none',
              app_status = 'suspended',
              clerk_user_id = NULL
        WHERE id = $1`,
      [input.historicalOwnerUserId],
    );

    // 4. Demote & suspend historical fixture accounts while preserving their workspaces, agreements & audit history
    if (input.historicalFixtureUserIds.length > 0) {
      await client.query(
        `UPDATE users
            SET platform_role = 'none',
                app_status = 'suspended'
          WHERE id = ANY($1::int[])`,
        [input.historicalFixtureUserIds],
      );
    }

    // 5. Verify post-conditions strictly before commit
    const { rows: [postCheck] } = await client.query<{
      active_sa: number;
      grant_cnt: number;
      grant_holder: number | null;
    }>(
      `SELECT
         (SELECT count(*)::int FROM users WHERE platform_role = 'super_admin' AND app_status = 'active') AS active_sa,
         (SELECT count(*)::int FROM platform_bootstrap_grants) AS grant_cnt,
         (SELECT user_id FROM platform_bootstrap_grants LIMIT 1) AS grant_holder`,
    );

    if (postCheck.grant_cnt !== 1 || postCheck.grant_holder !== input.canonicalUserId) {
      throw new Error("Post-condition failed: sole bootstrap grant must belong exclusively to canonical owner.");
    }
    if (postCheck.active_sa !== 1) {
      throw new Error(`Post-condition failed: expected exactly 1 active super_admin, found ${postCheck.active_sa}.`);
    }

    const newRoles = Object.fromEntries(
      affectedIds.map((id) => [
        String(id),
        id === input.canonicalUserId
          ? { platformRole: "super_admin", appStatus: "active" }
          : { platformRole: "none", appStatus: "suspended" },
      ]),
    );

    // 6. Record immutable out-of-band administrative recovery audit entry (actor_user_id = NULL to avoid false attribution)
    await audit(
      client,
      null,
      "platform_owner.canonical_reconciliation",
      transferredWorkspaceIds[0] ?? null,
      input.canonicalUserId,
      input.reason,
      {
        operationId: input.operationId,
        environment: input.environment,
        operatorAttribution: input.operatorAttribution ?? "owner-authorized-out-of-band-recovery",
        affectedUserIds: affectedIds,
        previousOwnership: {
          bootstrapGrantUserId: grant.user_id,
          workspaceOwnerUserId: input.historicalOwnerUserId,
          workspaceIds: transferredWorkspaceIds,
        },
        newOwnership: {
          bootstrapGrantUserId: input.canonicalUserId,
          workspaceOwnerUserId: input.canonicalUserId,
          workspaceIds: transferredWorkspaceIds,
        },
        previousRoles,
        newRoles,
        updatedSettingsCount,
        timestamp: new Date().toISOString(),
      },
      "success",
    );

    if (hooks?.beforeCommit) {
      await hooks.beforeCommit(client);
    }

    await client.query("COMMIT");

    return {
      status: "reconciled",
      operationId: input.operationId,
      canonicalUserId: input.canonicalUserId,
      historicalOwnerUserId: input.historicalOwnerUserId,
      historicalFixtureUserIds: [...input.historicalFixtureUserIds],
      transferredWorkspaceIds,
      updatedSettingsCount,
      activeSuperAdminCount: postCheck.active_sa,
      bootstrapGrantCount: postCheck.grant_cnt,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
