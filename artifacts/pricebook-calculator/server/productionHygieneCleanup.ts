import type { Express } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { platformCsrf, requireSuperAdmin } from "./platformSecurity";

/**
 * Phase 6G.7B / 6G.7C (Amended): Deterministic, audit-preserving production sandbox hygiene cleanup.
 * - Retains canonical Platform Owner User ID 13 (`melice@gmail.com`) and Workspace ID 13.
 * - Targets exact amended allowlists: 10 users (incl. User 12) and 21 workspaces (incl. WS 12).
 * - Preserves historical audit attribution with privacy-minimized SHA-256 email prefixes under
 *   database-enforced immutability triggers (`0012_phase6g7b_audit_attribution_preservation.sql`).
 * - Maintenance HTTP route is DEFAULT-DISABLED (returns 404 unless explicitly enabled with a
 *   short-lived expiration window via environment variables).
 */

export const PROTECTED_OWNER_USER_ID = 13 as const;
export const PROTECTED_OWNER_EMAIL = "melice@gmail.com" as const;
export const PROTECTED_OWNER_WORKSPACE_ID = 13 as const;
export const CLEANUP_CONFIRM_PHRASE = "EXECUTE PHASE 6G7C PRODUCTION SANDBOX CLEANUP" as const;

export const AMENDED_CLEANUP_USER_IDS = [1, 2, 3, 12, 19, 30, 63, 64, 65, 66] as const;
export const AMENDED_CLEANUP_WORKSPACE_IDS = [
  1, 2, 3, 12, 19, 32, 39, 40, 41, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86,
] as const;

export interface CleanupInventoryPreview {
  databaseName: string;
  fingerprint: string;
  migration0012Ready: boolean;
  foundTargetUsers: number[];
  foundTargetWorkspaces: number[];
  pendingDraftsOnTargets: number;
  invitationsOnTargets: number;
  platformAuditsTotal: number;
  billingAuditsTotal: number;
  liveBillingDependencies: number;
  unexpectedOperationalRecords: number;
  allLaunchFlagsClosed: boolean;
}

export interface ProductionHygieneCleanupParams {
  expectedDatabaseName: string;
  targetUserIds: readonly number[];
  targetWorkspaceIds: readonly number[];
  expectedOwnerClerkIdPrefix: string;
  expectedFingerprint?: string;
  requireGoogleIdentity?: boolean;
  actorUserId: number;
  reason: string;
}

export interface ProductionHygieneCleanupResult {
  executed: boolean;
  code?: string;
  message: string;
  auditLogId?: number;
  fingerprint?: string;
  summary?: {
    archivedPlatformAudits: number;
    archivedBillingAudits: number;
    deletedInvitations: number;
    deletedDrafts: number;
    deletedWorkspaces: number;
    deletedUsers: number;
    remainingUsers: number;
    remainingWorkspaces: number;
  };
}

async function inspectCleanupInventory(
  queryable: { query: typeof pool.query },
  targetUserIds: readonly number[],
  targetWorkspaceIds: readonly number[],
): Promise<CleanupInventoryPreview> {
  const { rows: [dbRow] } = await queryable.query(`SELECT current_database() AS db_name`);
  const { rows: fkRows } = await queryable.query(`
    SELECT tc.constraint_name, rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.referential_constraints rc
        ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema
     WHERE tc.table_schema = 'public'
       AND tc.constraint_name IN (
         'platform_audit_logs_actor_user_id_users_id_fk',
         'platform_audit_logs_target_user_id_users_id_fk',
         'platform_audit_logs_workspace_id_workspaces_id_fk',
         'billing_audit_logs_actor_user_id_users_id_fk'
       )
  `);
  const { rows: trigRows } = await queryable.query(`
    SELECT trigger_name FROM information_schema.triggers
     WHERE trigger_schema = 'public'
       AND trigger_name IN ('trg_platform_audit_logs_immutable', 'trg_billing_audit_logs_immutable')
  `);
  const migration0012Ready =
    fkRows.length === 4 &&
    fkRows.every((r) => r.delete_rule === "SET NULL") &&
    trigRows.length >= 2;

  const { rows: uRows } = await queryable.query(
    `SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id`,
    [targetUserIds],
  );
  const { rows: wRows } = await queryable.query(
    `SELECT id FROM workspaces WHERE id = ANY($1::int[]) ORDER BY id`,
    [targetWorkspaceIds],
  );
  const { rows: [counts] } = await queryable.query(`
    SELECT
      (SELECT count(*)::int FROM workspace_tenant_drafts WHERE workspace_id = ANY($1::int[])) AS drafts_cnt,
      (SELECT count(*)::int FROM workspace_invitations WHERE workspace_id = ANY($1::int[]) OR created_by = ANY($2::int[]) OR accepted_by = ANY($2::int[])) AS inv_cnt,
      (SELECT count(*)::int FROM platform_audit_logs) AS plat_audits,
      (SELECT count(*)::int FROM billing_audit_logs) AS bill_audits,
      (SELECT count(*)::int FROM billing_workspace_subscriptions WHERE workspace_id = ANY($1::int[]) AND stripe_mode = 'live')
        + (SELECT count(*)::int FROM billing_pricing_agreements WHERE workspace_id = ANY($1::int[]) AND pricing_mode = 'live') AS live_deps,
      (SELECT count(*)::int FROM tenants WHERE workspace_id = ANY($1::int[]))
        + (SELECT count(*)::int FROM quotes WHERE workspace_id = ANY($1::int[]))
        + (SELECT count(*)::int FROM locations WHERE workspace_id = ANY($1::int[]))
        + (SELECT count(*)::int FROM push_history WHERE workspace_id = ANY($1::int[]))
        + (SELECT count(*)::int FROM managed_pricebook_items WHERE workspace_id = ANY($1::int[]))
        + (SELECT count(*)::int FROM promotional_enrollments WHERE workspace_id = ANY($1::int[]))
        + (SELECT count(*)::int FROM workspaces WHERE owner_user_id = ANY($2::int[]) AND NOT (id = ANY($1::int[]))) AS unexpected_ops,
      (SELECT NOT (public_registration_open OR public_waitlist_open OR customer_checkout_enabled OR live_billing_enabled OR production_enforcement_enabled)
         FROM billing_launch_state WHERE id = 1) AS all_closed
  `, [targetWorkspaceIds, targetUserIds]);

  const foundTargetUsers = uRows.map((r) => Number(r.id));
  const foundTargetWorkspaces = wRows.map((r) => Number(r.id));
  const fingerprintPayload = {
    db: String(dbRow?.db_name ?? ""),
    users: foundTargetUsers,
    workspaces: foundTargetWorkspaces,
    drafts: Number(counts.drafts_cnt),
    invitations: Number(counts.inv_cnt),
    platAudits: Number(counts.plat_audits),
    billAudits: Number(counts.bill_audits),
    liveDeps: Number(counts.live_deps),
    unexpectedOps: Number(counts.unexpected_ops),
    allClosed: Boolean(counts.all_closed),
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(fingerprintPayload)).digest("hex").slice(0, 32);

  return {
    databaseName: String(dbRow?.db_name ?? ""),
    fingerprint,
    migration0012Ready,
    foundTargetUsers,
    foundTargetWorkspaces,
    pendingDraftsOnTargets: Number(counts.drafts_cnt),
    invitationsOnTargets: Number(counts.inv_cnt),
    platformAuditsTotal: Number(counts.plat_audits),
    billingAuditsTotal: Number(counts.bill_audits),
    liveBillingDependencies: Number(counts.live_deps),
    unexpectedOperationalRecords: Number(counts.unexpected_ops),
    allLaunchFlagsClosed: Boolean(counts.all_closed),
  };
}

export async function previewProductionHygieneCleanup(
  targetUserIds: readonly number[] = AMENDED_CLEANUP_USER_IDS,
  targetWorkspaceIds: readonly number[] = AMENDED_CLEANUP_WORKSPACE_IDS,
): Promise<CleanupInventoryPreview> {
  return inspectCleanupInventory(pool, targetUserIds, targetWorkspaceIds);
}

export async function executeProductionHygieneCleanup(
  params: ProductionHygieneCleanupParams,
): Promise<ProductionHygieneCleanupResult> {
  if (!params.reason || params.reason.trim().length < 10) {
    return { executed: false, code: "reason_required", message: "Administrative reason (min 10 chars) is required." };
  }
  if (
    params.targetUserIds.includes(PROTECTED_OWNER_USER_ID) ||
    params.targetWorkspaceIds.includes(PROTECTED_OWNER_WORKSPACE_ID)
  ) {
    return {
      executed: false,
      code: "protected_record_in_allowlist",
      message: "Refusing cleanup: protected Platform Owner User ID 13 or Workspace ID 13 is in the target allowlist.",
    };
  }
  if (params.targetUserIds.length === 0 || params.targetWorkspaceIds.length === 0) {
    return { executed: false, code: "empty_allowlist", message: "Target user and workspace allowlists must be non-empty." };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["phase6g7b:production-hygiene-cleanup"]);

    const inv = await inspectCleanupInventory(client, params.targetUserIds, params.targetWorkspaceIds);

    // 1. Verify exact database target
    if (inv.databaseName !== params.expectedDatabaseName) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "wrong_database_target",
        message: `Expected database '${params.expectedDatabaseName}', connected to '${inv.databaseName || "unknown"}'.`,
      };
    }

    // 2. Verify audit-preserving migration 0012 (SET NULL FKs + DB immutability triggers)
    if (!inv.migration0012Ready) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "audit_migration_required",
        message: "Migration 0012 (audit attribution preservation, ON DELETE SET NULL, and immutability triggers) must be applied before cleanup.",
      };
    }

    // 3. Verify all 5 commercial launch controls remain false
    if (!inv.allLaunchFlagsClosed) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "commercial_launch_flags_active",
        message: "All five commercial launch controls must remain false during cleanup.",
      };
    }

    // 4. Verify canonical Platform Owner User 13, bootstrap grant, and Workspace 13
    const { rows: [owner] } = await client.query(
      `SELECT id, email, app_status, platform_role, clerk_user_id, google_id FROM users WHERE id = $1`,
      [PROTECTED_OWNER_USER_ID],
    );
    const { rows: [grant] } = await client.query(
      `SELECT count(*)::int AS cnt FROM platform_bootstrap_grants WHERE user_id = $1`,
      [PROTECTED_OWNER_USER_ID],
    );
    const { rows: [ownerWs] } = await client.query(
      `SELECT id, owner_user_id FROM workspaces WHERE id = $1`,
      [PROTECTED_OWNER_WORKSPACE_ID],
    );
    if (
      !owner ||
      owner.email.toLowerCase() !== PROTECTED_OWNER_EMAIL ||
      owner.app_status !== "active" ||
      owner.platform_role !== "super_admin" ||
      !owner.clerk_user_id?.startsWith(params.expectedOwnerClerkIdPrefix) ||
      (params.requireGoogleIdentity !== false && !owner.google_id) ||
      Number(grant?.cnt ?? 0) < 1 ||
      !ownerWs ||
      ownerWs.owner_user_id !== PROTECTED_OWNER_USER_ID
    ) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "protected_owner_verification_failed",
        message: "Canonical Platform Owner (User ID 13 / melice@gmail.com / Workspace 13) failed verification.",
      };
    }

    // 5. Verify exact target fixtures exist (idempotent repeat protection)
    if (inv.foundTargetUsers.length === 0 && inv.foundTargetWorkspaces.length === 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "already_cleaned",
        message: "Zero target users or workspaces remain; cleanup has already been applied.",
      };
    }
    if (
      inv.foundTargetUsers.length !== params.targetUserIds.length ||
      inv.foundTargetWorkspaces.length !== params.targetWorkspaceIds.length
    ) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "missing_expected_fixtures",
        message: `Expected ${params.targetUserIds.length} target users and ${params.targetWorkspaceIds.length} target workspaces; found ${inv.foundTargetUsers.length} and ${inv.foundTargetWorkspaces.length}.`,
      };
    }

    // 6. Reject live-mode billing dependency
    if (inv.liveBillingDependencies > 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "live_billing_dependency_detected",
        message: "Refusing cleanup: live-mode Stripe subscription or pricing agreement detected on a target workspace.",
      };
    }

    // 7. Reject unexpected operational records on target workspaces
    if (inv.unexpectedOperationalRecords > 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "unexpected_dependent_records",
        message: `Refusing cleanup: ${inv.unexpectedOperationalRecords} unexpected operational record(s) detected on target workspaces.`,
      };
    }

    // 8. Transactional dependency inventory fingerprint verification (prevents concurrent drift)
    if (params.expectedFingerprint && params.expectedFingerprint !== inv.fingerprint) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "inventory_fingerprint_mismatch",
        fingerprint: inv.fingerprint,
        message: `Inventory fingerprint changed between preview ('${params.expectedFingerprint}') and execution ('${inv.fingerprint}'). Re-run preview.`,
      };
    }

    // 9. Populate one-time, privacy-minimized archived attribution BEFORE deleting referenced records
    //    (Uses PostgreSQL built-in sha256(bytea) prefix — avoids retaining raw email PII long-term.)
    const platArchRes = await client.query(`
      UPDATE platform_audit_logs pa
         SET archived_actor_user_id = COALESCE(pa.archived_actor_user_id, pa.actor_user_id),
             archived_actor_hash    = COALESCE(pa.archived_actor_hash, (SELECT left(encode(sha256(lower(u.email)::bytea), 'hex'), 16) FROM users u WHERE u.id = pa.actor_user_id)),
             archived_target_user_id = COALESCE(pa.archived_target_user_id, pa.target_user_id),
             archived_target_hash    = COALESCE(pa.archived_target_hash, (SELECT left(encode(sha256(lower(u.email)::bytea), 'hex'), 16) FROM users u WHERE u.id = pa.target_user_id)),
             archived_workspace_id   = COALESCE(pa.archived_workspace_id, pa.workspace_id),
             archived_workspace_name = COALESCE(pa.archived_workspace_name, (SELECT w.name FROM workspaces w WHERE w.id = pa.workspace_id))
       WHERE pa.actor_user_id = ANY($1::int[])
          OR pa.target_user_id = ANY($1::int[])
          OR pa.workspace_id = ANY($2::int[])
    `, [params.targetUserIds, params.targetWorkspaceIds]);

    const billArchRes = await client.query(`
      UPDATE billing_audit_logs ba
         SET archived_actor_user_id = COALESCE(ba.archived_actor_user_id, ba.actor_user_id),
             archived_actor_hash    = COALESCE(ba.archived_actor_hash, (SELECT left(encode(sha256(lower(u.email)::bytea), 'hex'), 16) FROM users u WHERE u.id = ba.actor_user_id)),
             archived_workspace_id   = COALESCE(ba.archived_workspace_id, ba.workspace_id),
             archived_workspace_name = COALESCE(ba.archived_workspace_name, (SELECT w.name FROM workspaces w WHERE w.id = ba.workspace_id))
       WHERE ba.actor_user_id = ANY($1::int[])
          OR ba.workspace_id = ANY($2::int[])
    `, [params.targetUserIds, params.targetWorkspaceIds]);

    // 10. Dependency-ordered removal of fixture-only records, workspaces, and users
    const delInv = await client.query(
      `DELETE FROM workspace_invitations WHERE workspace_id = ANY($1::int[]) OR created_by = ANY($2::int[]) OR accepted_by = ANY($2::int[])`,
      [params.targetWorkspaceIds, params.targetUserIds],
    );
    const delDrafts = await client.query(
      `DELETE FROM workspace_tenant_drafts WHERE workspace_id = ANY($1::int[])`,
      [params.targetWorkspaceIds],
    );
    const delWs = await client.query(
      `DELETE FROM workspaces WHERE id = ANY($1::int[])`,
      [params.targetWorkspaceIds],
    );
    const delUsers = await client.query(
      `DELETE FROM users WHERE id = ANY($1::int[])`,
      [params.targetUserIds],
    );

    const { rows: [postCounts] } = await client.query(`
      SELECT
        (SELECT count(*)::int FROM users) AS remaining_users,
        (SELECT count(*)::int FROM workspaces) AS remaining_workspaces
    `);

    // 11. Record authoritative administrative cleanup audit entry attributed to Platform Owner
    const { rows: [auditRow] } = await client.query(
      `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
       VALUES ($1, 'production_hygiene_cleanup_executed', $2, $1, $3, 'success', $4::json)
       RETURNING id`,
      [
        params.actorUserId,
        PROTECTED_OWNER_WORKSPACE_ID,
        params.reason.trim(),
        JSON.stringify({
          database: params.expectedDatabaseName,
          fingerprint: inv.fingerprint,
          deletedUserIds: [...params.targetUserIds],
          deletedWorkspaceIds: [...params.targetWorkspaceIds],
          archivedPlatformAudits: platArchRes.rowCount ?? 0,
          archivedBillingAudits: billArchRes.rowCount ?? 0,
          deletedInvitations: delInv.rowCount ?? 0,
          deletedDrafts: delDrafts.rowCount ?? 0,
          remainingUsers: postCounts.remaining_users,
          remainingWorkspaces: postCounts.remaining_workspaces,
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      executed: true,
      fingerprint: inv.fingerprint,
      message: `Cleaned ${delUsers.rowCount ?? 0} users and ${delWs.rowCount ?? 0} workspaces while preserving all historical audit rows.`,
      auditLogId: auditRow.id,
      summary: {
        archivedPlatformAudits: platArchRes.rowCount ?? 0,
        archivedBillingAudits: billArchRes.rowCount ?? 0,
        deletedInvitations: delInv.rowCount ?? 0,
        deletedDrafts: delDrafts.rowCount ?? 0,
        deletedWorkspaces: delWs.rowCount ?? 0,
        deletedUsers: delUsers.rowCount ?? 0,
        remainingUsers: Number(postCounts.remaining_users),
        remainingWorkspaces: Number(postCounts.remaining_workspaces),
      },
    };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Evaluates whether the one-shot production hygiene maintenance endpoint is currently authorized.
 * DEFAULT-DISABLED: requires both ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP="true" AND a valid,
 * non-expired short-lived ISO timestamp in PROD_HYGIENE_CLEANUP_EXPIRES_AT (<= 60 min window).
 */
export function isOneShotCleanupWindowActive(env: NodeJS.ProcessEnv = process.env, now = new Date()): {
  active: boolean;
  reason?: string;
} {
  if (env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP !== "true") {
    return { active: false, reason: "maintenance_disabled" };
  }
  const expiresRaw = env.PROD_HYGIENE_CLEANUP_EXPIRES_AT?.trim();
  if (!expiresRaw) {
    return { active: false, reason: "expiration_required" };
  }
  const expiresAt = new Date(expiresRaw);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
    return { active: false, reason: "authorization_expired" };
  }
  if (expiresAt.getTime() - now.getTime() > 60 * 60 * 1000) {
    return { active: false, reason: "authorization_window_too_long" };
  }
  return { active: true };
}

/**
 * Registers the DEFAULT-DISABLED one-shot Platform Owner maintenance endpoint for Phase 6G.7C.
 * Removal procedure after completion: remove this call from server/index.ts and clear env vars.
 */
export function registerProductionHygieneMaintenanceRoute(app: Express): void {
  app.post(
    "/api/platform-admin/maintenance/production-hygiene-cleanup",
    requireSuperAdmin,
    platformCsrf,
    async (req, res) => {
      const windowCheck = isOneShotCleanupWindowActive(process.env);
      if (!windowCheck.active) {
        return res.status(404).json({ code: windowCheck.reason, message: "Maintenance endpoint is not active." });
      }
      if (
        req.user?.id !== PROTECTED_OWNER_USER_ID ||
        req.user?.email?.toLowerCase() !== PROTECTED_OWNER_EMAIL ||
        req.user?.platformRole !== "super_admin" ||
        req.user?.isPlatformOwner !== true
      ) {
        return res.status(403).json({ code: "canonical_owner_required", message: "Canonical Platform Owner identity required." });
      }
      const { resolveInquiryEnvironment } = await import("./salesInquiries");
      if (resolveInquiryEnvironment() !== "production") {
        return res.status(403).json({ code: "production_environment_required", message: "Endpoint is restricted to production." });
      }

      const schema = z.discriminatedUnion("mode", [
        z.object({ mode: z.literal("preview") }).strict(),
        z.object({
          mode: z.literal("execute"),
          expectedDatabaseName: z.literal("neondb"),
          expectedOwnerClerkIdPrefix: z.string().min(8).max(32),
          expectedFingerprint: z.string().length(32),
          confirmPhrase: z.literal(CLEANUP_CONFIRM_PHRASE),
          reason: z.string().trim().min(10).max(500),
        }).strict(),
      ]);
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid maintenance request." });
      }

      if (parsed.data.mode === "preview") {
        const preview = await previewProductionHygieneCleanup(AMENDED_CLEANUP_USER_IDS, AMENDED_CLEANUP_WORKSPACE_IDS);
        return res.status(200).json({ preview });
      }

      const result = await executeProductionHygieneCleanup({
        expectedDatabaseName: parsed.data.expectedDatabaseName,
        targetUserIds: AMENDED_CLEANUP_USER_IDS,
        targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
        expectedOwnerClerkIdPrefix: parsed.data.expectedOwnerClerkIdPrefix,
        expectedFingerprint: parsed.data.expectedFingerprint,
        actorUserId: req.user.id,
        reason: parsed.data.reason,
      });
      return res.status(result.executed ? 200 : 409).json(result);
    },
  );
}
