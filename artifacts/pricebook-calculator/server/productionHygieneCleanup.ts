import { pool } from "./db";

/**
 * Phase 6G.7B (Amended): Deterministic, audit-preserving production sandbox hygiene cleanup.
 * - Retains canonical Platform Owner User ID 13 (`melice@gmail.com`) and Workspace ID 13.
 * - Targets exact amended allowlists: 10 users (incl. User 12) and 21 workspaces (incl. WS 12).
 * - Never executes automatically; requires explicit invocation with verified target database,
 *   protected owner identity check, zero live-mode billing check, and all 5 launch flags false.
 */

export const PROTECTED_OWNER_USER_ID = 13 as const;
export const PROTECTED_OWNER_EMAIL = "melice@gmail.com" as const;
export const PROTECTED_OWNER_WORKSPACE_ID = 13 as const;

export const AMENDED_CLEANUP_USER_IDS = [1, 2, 3, 12, 19, 30, 63, 64, 65, 66] as const;
export const AMENDED_CLEANUP_WORKSPACE_IDS = [
  1, 2, 3, 12, 19, 32, 39, 40, 41, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86,
] as const;

export interface ProductionHygieneCleanupParams {
  expectedDatabaseName: string;
  targetUserIds: readonly number[];
  targetWorkspaceIds: readonly number[];
  expectedOwnerClerkIdPrefix: string;
  requireGoogleIdentity?: boolean;
  actorUserId: number;
  reason: string;
}

export interface ProductionHygieneCleanupResult {
  executed: boolean;
  code?: string;
  message: string;
  auditLogId?: number;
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

    // 1. Verify exact database target
    const { rows: [dbRow] } = await client.query(`SELECT current_database() AS db_name`);
    if (dbRow?.db_name !== params.expectedDatabaseName) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "wrong_database_target",
        message: `Expected database '${params.expectedDatabaseName}', connected to '${dbRow?.db_name ?? "unknown"}'.`,
      };
    }

    // 2. Verify audit-preserving migration 0012 has been applied (archived columns + SET NULL FKs)
    const { rows: fkRows } = await client.query(`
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
    if (fkRows.length < 4 || fkRows.some((r) => r.delete_rule !== "SET NULL")) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "audit_migration_required",
        message: "Migration 0012 (audit attribution preservation & ON DELETE SET NULL) must be applied before cleanup.",
      };
    }

    // 3. Verify all 5 commercial launch controls remain false
    const { rows: [launch] } = await client.query(`
      SELECT public_registration_open, public_waitlist_open, customer_checkout_enabled,
             live_billing_enabled, production_enforcement_enabled
        FROM billing_launch_state
       WHERE id = 1
    `);
    if (
      !launch ||
      launch.public_registration_open ||
      launch.public_waitlist_open ||
      launch.customer_checkout_enabled ||
      launch.live_billing_enabled ||
      launch.production_enforcement_enabled
    ) {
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

    // 5. Verify exact target fixtures exist (prevents silent partial / repeated runs)
    const { rows: foundUsers } = await client.query(
      `SELECT id FROM users WHERE id = ANY($1::int[]) ORDER BY id`,
      [params.targetUserIds],
    );
    const { rows: foundWorkspaces } = await client.query(
      `SELECT id FROM workspaces WHERE id = ANY($1::int[]) ORDER BY id`,
      [params.targetWorkspaceIds],
    );
    if (foundUsers.length === 0 && foundWorkspaces.length === 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "already_cleaned",
        message: "Zero target users or workspaces remain; cleanup has already been applied.",
      };
    }
    if (
      foundUsers.length !== params.targetUserIds.length ||
      foundWorkspaces.length !== params.targetWorkspaceIds.length
    ) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "missing_expected_fixtures",
        message: `Expected ${params.targetUserIds.length} target users and ${params.targetWorkspaceIds.length} target workspaces; found ${foundUsers.length} and ${foundWorkspaces.length}.`,
      };
    }

    // 6. Reject any live-mode billing dependency on target workspaces
    const { rows: [liveDeps] } = await client.query(`
      SELECT
        (SELECT count(*)::int FROM billing_workspace_subscriptions WHERE workspace_id = ANY($1::int[]) AND stripe_mode = 'live') AS live_subs,
        (SELECT count(*)::int FROM billing_pricing_agreements WHERE workspace_id = ANY($1::int[]) AND pricing_mode = 'live') AS live_agreements
    `, [params.targetWorkspaceIds]);
    if (Number(liveDeps?.live_subs ?? 0) > 0 || Number(liveDeps?.live_agreements ?? 0) > 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "live_billing_dependency_detected",
        message: "Refusing cleanup: live-mode Stripe subscription or pricing agreement detected on a target workspace.",
      };
    }

    // 7. Reject unexpected real operational dependencies on target workspaces (tenants, quotes, push_history, promo enrollments)
    const { rows: [unexpectedDeps] } = await client.query(`
      SELECT
        (SELECT count(*)::int FROM tenants WHERE workspace_id = ANY($1::int[])) AS tenants_cnt,
        (SELECT count(*)::int FROM quotes WHERE workspace_id = ANY($1::int[])) AS quotes_cnt,
        (SELECT count(*)::int FROM locations WHERE workspace_id = ANY($1::int[])) AS locations_cnt,
        (SELECT count(*)::int FROM push_history WHERE workspace_id = ANY($1::int[])) AS push_cnt,
        (SELECT count(*)::int FROM managed_pricebook_items WHERE workspace_id = ANY($1::int[])) AS managed_cnt,
        (SELECT count(*)::int FROM promotional_enrollments WHERE workspace_id = ANY($1::int[])) AS promo_cnt,
        (SELECT count(*)::int FROM workspaces WHERE owner_user_id = ANY($2::int[]) AND NOT (id = ANY($1::int[]))) AS unlisted_owned_ws
    `, [params.targetWorkspaceIds, params.targetUserIds]);
    const totalUnexpected =
      Number(unexpectedDeps.tenants_cnt) +
      Number(unexpectedDeps.quotes_cnt) +
      Number(unexpectedDeps.locations_cnt) +
      Number(unexpectedDeps.push_cnt) +
      Number(unexpectedDeps.managed_cnt) +
      Number(unexpectedDeps.promo_cnt) +
      Number(unexpectedDeps.unlisted_owned_ws);
    if (totalUnexpected > 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "unexpected_dependent_records",
        message: `Refusing cleanup: unexpected operational records detected (${JSON.stringify(unexpectedDeps)}).`,
      };
    }

    // 8. Preserve original historical attribution into immutable archived_* columns BEFORE deleting!
    const platArchRes = await client.query(`
      UPDATE platform_audit_logs pa
         SET archived_actor_user_id = COALESCE(pa.archived_actor_user_id, pa.actor_user_id),
             archived_actor_email   = COALESCE(pa.archived_actor_email, (SELECT u.email FROM users u WHERE u.id = pa.actor_user_id)),
             archived_target_user_id = COALESCE(pa.archived_target_user_id, pa.target_user_id),
             archived_target_email   = COALESCE(pa.archived_target_email, (SELECT u.email FROM users u WHERE u.id = pa.target_user_id)),
             archived_workspace_id   = COALESCE(pa.archived_workspace_id, pa.workspace_id),
             archived_workspace_name = COALESCE(pa.archived_workspace_name, (SELECT w.name FROM workspaces w WHERE w.id = pa.workspace_id))
       WHERE pa.actor_user_id = ANY($1::int[])
          OR pa.target_user_id = ANY($1::int[])
          OR pa.workspace_id = ANY($2::int[])
    `, [params.targetUserIds, params.targetWorkspaceIds]);

    const billArchRes = await client.query(`
      UPDATE billing_audit_logs ba
         SET archived_actor_user_id = COALESCE(ba.archived_actor_user_id, ba.actor_user_id),
             archived_actor_email   = COALESCE(ba.archived_actor_email, (SELECT u.email FROM users u WHERE u.id = ba.actor_user_id)),
             archived_workspace_id   = COALESCE(ba.archived_workspace_id, ba.workspace_id),
             archived_workspace_name = COALESCE(ba.archived_workspace_name, (SELECT w.name FROM workspaces w WHERE w.id = ba.workspace_id))
       WHERE ba.actor_user_id = ANY($1::int[])
          OR ba.workspace_id = ANY($2::int[])
    `, [params.targetUserIds, params.targetWorkspaceIds]);

    // 9. Explicit dependency-ordered removal of fixture-only operational records, workspaces, and users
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

    // 10. Record authoritative administrative cleanup audit entry attributed to Platform Owner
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
