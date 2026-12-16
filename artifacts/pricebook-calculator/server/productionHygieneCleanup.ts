import type { Express } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { platformCsrf, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import {
  MIGRATION_0012_EXPECTED_SHA256,
  MIGRATION_0012_ID,
  MIGRATION_0012_SQL,
  verifyMigration0012Artifact,
} from "./migration0012Artifact";

/**
 * Phase 6G.7B / 6G.7C / 6G.7E.2 (Amended):
 * Deterministic, audit-preserving production migration 0012 & sandbox hygiene cleanup.
 * - Retains canonical Platform Owner User ID 13 (`melice@gmail.com`) and Workspace ID 13.
 * - Targets exact amended allowlists: 10 users (incl. User 12) and 21 workspaces (incl. WS 12).
 * - Preserves historical audit attribution with privacy-minimized SHA-256 email prefixes under
 *   database-enforced immutability triggers (`0012_phase6g7b_audit_attribution_preservation.sql`).
 * - Maintenance HTTP routes are DEFAULT-DISABLED (never visible or executable during normal
 *   operation unless explicitly enabled with a short-lived expiration window via env vars).
 */

export const PROTECTED_OWNER_USER_ID = 13 as const;
export const PROTECTED_OWNER_EMAIL = "melice@gmail.com" as const;
export const PROTECTED_OWNER_WORKSPACE_ID = 13 as const;
export const MIGRATION_0012_CONFIRM_PHRASE = "APPLY MIGRATION 0012 TO PRODUCTION NEONDB" as const;
export const CLEANUP_CONFIRM_PHRASE = "EXECUTE PHASE 6G7C PRODUCTION SANDBOX CLEANUP" as const;

export const AMENDED_CLEANUP_USER_IDS = [1, 2, 3, 12, 19, 30, 63, 64, 65, 66] as const;
export const AMENDED_CLEANUP_WORKSPACE_IDS = [
  1, 2, 3, 12, 19, 32, 39, 40, 41, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86,
] as const;

export const VERIFIED_STRIPE_SANDBOX_RETIREMENT = {
  accountId: "acct_1UVzWR8FS570URzt",
  livemode: false,
  retiredInPhase6G7D: [
    "sub_1UW0Qa8FS570URzth3YCtNVC",
    "sub_1UWEDN8FS570URztQWe044tg",
    "sub_1UWDzP8FS570URztLizRvGns",
    "sub_1UWE1y8FS570URztBGvNnhUl",
    "sub_1UWE4a8FS570URztFasJxGZK",
    "sub_1UWE7G8FS570URztbq6jAz5N",
    "sub_1UWE9B8FS570URztiFb25INy",
    "sub_1UWEBR8FS570URzteXaVjloN",
  ],
  previouslyCanceled: [
    "sub_1UW0QD8FS570URztXtgzKgzu",
    "sub_1UWD3b8FS570URztnBFMV1j3",
  ],
  sideEffects: { newInvoices: 0, newRefunds: 0, newCreditNotes: 0 },
} as const;

export type Migration0012State = "not_applied" | "applied" | "partial_inconsistent";

export interface Migration0012PreflightResult {
  databaseName: string;
  isReadWritePrimary: boolean;
  hasMigrationPrivileges: boolean;
  migrationState: Migration0012State;
  archivedColumnsCount: number;
  setNullFksCount: number;
  immutabilityTriggersCount: number;
  checksumVerified: boolean;
  checksumSha256: string;
  ownerVerified: boolean;
  allLaunchFlagsClosed: boolean;
  readyToApply: boolean;
}

export interface ApplyMigration0012Params {
  expectedDatabaseName: string;
  expectedOwnerClerkIdPrefix: string;
  actorUserId: number;
  reason: string;
  migrationSql?: string;
  expectedSha256?: string;
  requireGoogleIdentity?: boolean;
}

export interface ApplyMigration0012Result {
  applied: boolean;
  code?: string;
  message: string;
  auditLogId?: number;
  checksumSha256?: string;
  verification?: {
    archivedColumnsCount: number;
    setNullFksCount: number;
    immutabilityTriggersCount: number;
  };
}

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

export interface PostCleanupVerificationResult {
  databaseName: string;
  usersCount: number;
  workspacesCount: number;
  pendingDraftsCount: number;
  invitationsCount: number;
  platformAuditsCount: number;
  billingAuditsCount: number;
  owner13Intact: boolean;
  workspace13Intact: boolean;
  recoveryAudit364Intact: boolean;
  migration0012Intact: boolean;
  allLaunchFlagsClosed: boolean;
  passed: boolean;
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

async function inspectMigration0012State(queryable: { query: typeof pool.query }): Promise<{
  state: Migration0012State;
  archivedColumnsCount: number;
  setNullFksCount: number;
  immutabilityTriggersCount: number;
}> {
  const { rows: colRows } = await queryable.query(`
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (
         (table_name = 'platform_audit_logs' AND column_name IN (
           'archived_actor_user_id', 'archived_actor_hash',
           'archived_target_user_id', 'archived_target_hash',
           'archived_workspace_id', 'archived_workspace_name'
         ))
         OR (table_name = 'billing_audit_logs' AND column_name IN (
           'archived_actor_user_id', 'archived_actor_hash',
           'archived_workspace_id', 'archived_workspace_name'
         ))
       )
  `);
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
    SELECT DISTINCT trigger_name
      FROM information_schema.triggers
     WHERE trigger_schema = 'public'
       AND trigger_name IN ('trg_platform_audit_logs_immutable', 'trg_billing_audit_logs_immutable')
  `);

  const archivedColumnsCount = colRows.length;
  const setNullFksCount = fkRows.filter((r) => r.delete_rule === "SET NULL").length;
  const immutabilityTriggersCount = trigRows.length;

  if (archivedColumnsCount === 10 && setNullFksCount === 4 && immutabilityTriggersCount === 2) {
    return { state: "applied", archivedColumnsCount, setNullFksCount, immutabilityTriggersCount };
  }
  if (archivedColumnsCount === 0 && setNullFksCount === 0 && immutabilityTriggersCount === 0) {
    return { state: "not_applied", archivedColumnsCount, setNullFksCount, immutabilityTriggersCount };
  }
  return { state: "partial_inconsistent", archivedColumnsCount, setNullFksCount, immutabilityTriggersCount };
}

async function verifyCanonicalOwner(
  queryable: { query: typeof pool.query },
  expectedClerkPrefix: string,
  requireGoogleIdentity = true,
): Promise<boolean> {
  const { rows: [owner] } = await queryable.query(
    `SELECT id, email, app_status, platform_role, clerk_user_id, google_id FROM users WHERE id = $1`,
    [PROTECTED_OWNER_USER_ID],
  );
  const { rows: [grant] } = await queryable.query(
    `SELECT count(*)::int AS cnt FROM platform_bootstrap_grants WHERE user_id = $1`,
    [PROTECTED_OWNER_USER_ID],
  );
  const { rows: [ownerWs] } = await queryable.query(
    `SELECT id, owner_user_id FROM workspaces WHERE id = $1`,
    [PROTECTED_OWNER_WORKSPACE_ID],
  );
  return Boolean(
    owner &&
      owner.email.toLowerCase() === PROTECTED_OWNER_EMAIL &&
      owner.app_status === "active" &&
      owner.platform_role === "super_admin" &&
      owner.clerk_user_id?.startsWith(expectedClerkPrefix) &&
      (!requireGoogleIdentity || Boolean(owner.google_id)) &&
      Number(grant?.cnt ?? 0) >= 1 &&
      ownerWs &&
      ownerWs.owner_user_id === PROTECTED_OWNER_USER_ID,
  );
}

export async function preflightMigration0012(params: {
  expectedDatabaseName: string;
  expectedOwnerClerkIdPrefix: string;
  requireGoogleIdentity?: boolean;
  migrationSql?: string;
  expectedSha256?: string;
}): Promise<Migration0012PreflightResult> {
  const artifact = verifyMigration0012Artifact(
    params.migrationSql ?? MIGRATION_0012_SQL,
    params.expectedSha256 ?? MIGRATION_0012_EXPECTED_SHA256,
  );
  const { rows: [dbInfo] } = await pool.query(`
    SELECT
      current_database() AS db_name,
      pg_is_in_recovery() AS in_recovery,
      current_setting('transaction_read_only') AS tx_ro,
      (
        SELECT bool_and(pg_has_role(current_user, c.relowner, 'USAGE'))
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname IN ('platform_audit_logs', 'billing_audit_logs')
      ) AS has_owner_privs,
      (
        SELECT NOT (public_registration_open OR public_waitlist_open OR customer_checkout_enabled OR live_billing_enabled OR production_enforcement_enabled)
          FROM billing_launch_state WHERE id = 1
      ) AS all_closed
  `);
  const mig = await inspectMigration0012State(pool);
  const ownerVerified = await verifyCanonicalOwner(
    pool,
    params.expectedOwnerClerkIdPrefix,
    params.requireGoogleIdentity ?? true,
  );
  const databaseName = String(dbInfo?.db_name ?? "");
  const isReadWritePrimary = dbInfo?.in_recovery === false && dbInfo?.tx_ro !== "on";
  const hasMigrationPrivileges = dbInfo?.has_owner_privs === true;
  const allLaunchFlagsClosed = dbInfo?.all_closed === true;

  return {
    databaseName,
    isReadWritePrimary,
    hasMigrationPrivileges,
    migrationState: mig.state,
    archivedColumnsCount: mig.archivedColumnsCount,
    setNullFksCount: mig.setNullFksCount,
    immutabilityTriggersCount: mig.immutabilityTriggersCount,
    checksumVerified: artifact.ok,
    checksumSha256: artifact.actualSha256,
    ownerVerified,
    allLaunchFlagsClosed,
    readyToApply:
      databaseName === params.expectedDatabaseName &&
      isReadWritePrimary &&
      hasMigrationPrivileges &&
      mig.state === "not_applied" &&
      artifact.ok &&
      ownerVerified &&
      allLaunchFlagsClosed,
  };
}

/**
 * Atomically applies the exact checksum-verified migration 0012 inside one dedicated
 * SERIALIZABLE + advisory-locked PostgreSQL client transaction, verifies all resulting
 * columns, foreign keys, functions, and triggers, and records an administrative audit entry.
 */
export async function applyMigration0012(
  params: ApplyMigration0012Params,
): Promise<ApplyMigration0012Result> {
  if (!params.reason || params.reason.trim().length < 10) {
    return { applied: false, code: "reason_required", message: "Administrative reason (min 10 chars) is required." };
  }
  const sql = params.migrationSql ?? MIGRATION_0012_SQL;
  const artifact = verifyMigration0012Artifact(sql, params.expectedSha256 ?? MIGRATION_0012_EXPECTED_SHA256);
  if (!artifact.ok) {
    return {
      applied: false,
      code: "migration_checksum_mismatch",
      checksumSha256: artifact.actualSha256,
      message: "Migration 0012 artifact failed SHA-256 integrity verification.",
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["phase6g7e2:migration-0012"]);

    const { rows: [dbInfo] } = await client.query(`
      SELECT
        current_database() AS db_name,
        pg_is_in_recovery() AS in_recovery,
        current_setting('transaction_read_only') AS tx_ro,
        (
          SELECT bool_and(pg_has_role(current_user, c.relowner, 'USAGE'))
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname IN ('platform_audit_logs', 'billing_audit_logs')
        ) AS has_owner_privs,
        (
          SELECT NOT (public_registration_open OR public_waitlist_open OR customer_checkout_enabled OR live_billing_enabled OR production_enforcement_enabled)
            FROM billing_launch_state WHERE id = 1
        ) AS all_closed
    `);

    if (dbInfo?.db_name !== params.expectedDatabaseName) {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "wrong_database_target",
        message: `Expected database '${params.expectedDatabaseName}', connected to '${dbInfo?.db_name ?? "unknown"}'.`,
      };
    }
    if (dbInfo?.in_recovery === true || dbInfo?.tx_ro === "on") {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "readonly_database",
        message: "Refusing migration: database connection is read-only or in recovery mode.",
      };
    }
    if (dbInfo?.has_owner_privs !== true) {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "insufficient_migration_privileges",
        message: "Database role lacks table-owner DDL privileges required for migration 0012.",
      };
    }
    if (dbInfo?.all_closed !== true) {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "commercial_launch_flags_active",
        message: "All five commercial launch controls must remain false during migration 0012.",
      };
    }

    const ownerOk = await verifyCanonicalOwner(
      client,
      params.expectedOwnerClerkIdPrefix,
      params.requireGoogleIdentity ?? true,
    );
    if (!ownerOk) {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "protected_owner_verification_failed",
        message: "Canonical Platform Owner (User ID 13 / melice@gmail.com / Workspace 13) failed verification.",
      };
    }

    const preState = await inspectMigration0012State(client);
    if (preState.state === "applied") {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "already_applied",
        checksumSha256: artifact.actualSha256,
        message: "Migration 0012 is already applied and verified.",
      };
    }
    if (preState.state === "partial_inconsistent") {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "partial_migration_state",
        message: `Refusing migration: inconsistent partial state detected (cols=${preState.archivedColumnsCount}/10, fks=${preState.setNullFksCount}/4, triggers=${preState.immutabilityTriggersCount}/2).`,
      };
    }

    // Apply exact verified migration 0012 atomically
    await client.query(sql);

    // Post-execution structural verification inside the same transaction
    const postState = await inspectMigration0012State(client);
    if (postState.state !== "applied") {
      await client.query("ROLLBACK");
      return {
        applied: false,
        code: "post_migration_verification_failed",
        message: `Post-migration verification failed (cols=${postState.archivedColumnsCount}/10, fks=${postState.setNullFksCount}/4, triggers=${postState.immutabilityTriggersCount}/2). Rolled back.`,
      };
    }

    const { rows: [auditRow] } = await client.query(
      `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
       VALUES ($1, 'migration_0012_applied', $2, $1, $3, 'success', $4::json)
       RETURNING id`,
      [
        params.actorUserId,
        PROTECTED_OWNER_WORKSPACE_ID,
        params.reason.trim(),
        JSON.stringify({
          migrationId: MIGRATION_0012_ID,
          checksumSha256: artifact.actualSha256,
          database: params.expectedDatabaseName,
          archivedColumnsCount: postState.archivedColumnsCount,
          setNullFksCount: postState.setNullFksCount,
          immutabilityTriggersCount: postState.immutabilityTriggersCount,
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      applied: true,
      auditLogId: auditRow.id,
      checksumSha256: artifact.actualSha256,
      verification: {
        archivedColumnsCount: postState.archivedColumnsCount,
        setNullFksCount: postState.setNullFksCount,
        immutabilityTriggersCount: postState.immutabilityTriggersCount,
      },
      message: "Applied migration 0012 atomically and verified all audit attribution columns, SET NULL foreign keys, and DB immutability triggers.",
    };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function inspectCleanupInventory(
  queryable: { query: typeof pool.query },
  targetUserIds: readonly number[],
  targetWorkspaceIds: readonly number[],
): Promise<CleanupInventoryPreview> {
  const { rows: [dbRow] } = await queryable.query(`SELECT current_database() AS db_name`);
  const mig = await inspectMigration0012State(queryable);
  const migration0012Ready = mig.state === "applied";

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

export async function verifyPostCleanupState(): Promise<PostCleanupVerificationResult> {
  const mig = await inspectMigration0012State(pool);
  const { rows: [r] } = await pool.query(`
    SELECT
      current_database() AS db_name,
      (SELECT count(*)::int FROM users) AS users_cnt,
      (SELECT count(*)::int FROM workspaces) AS ws_cnt,
      (SELECT count(*)::int FROM workspace_tenant_drafts) AS drafts_cnt,
      (SELECT count(*)::int FROM workspace_invitations) AS inv_cnt,
      (SELECT count(*)::int FROM platform_audit_logs) AS plat_audits,
      (SELECT count(*)::int FROM billing_audit_logs) AS bill_audits,
      (SELECT (email = 'melice@gmail.com' AND platform_role = 'super_admin' AND app_status = 'active') FROM users WHERE id = 13) AS owner_13_ok,
      (SELECT (owner_user_id = 13 AND status = 'active') FROM workspaces WHERE id = 13) AS ws_13_ok,
      (SELECT (actor_user_id IS NULL AND target_user_id = 13 AND workspace_id = 13 AND action = 'platform_owner_identity_reconciled' AND outcome = 'success') FROM platform_audit_logs WHERE id = 364) AS audit_364_ok,
      (SELECT NOT (public_registration_open OR public_waitlist_open OR customer_checkout_enabled OR live_billing_enabled OR production_enforcement_enabled) FROM billing_launch_state WHERE id = 1) AS all_closed
  `);
  const passed =
    Number(r.users_cnt) === 1 &&
    Number(r.ws_cnt) === 1 &&
    Number(r.drafts_cnt) === 0 &&
    Number(r.inv_cnt) === 0 &&
    r.owner_13_ok === true &&
    r.ws_13_ok === true &&
    r.audit_364_ok === true &&
    mig.state === "applied" &&
    r.all_closed === true;

  return {
    databaseName: String(r.db_name ?? ""),
    usersCount: Number(r.users_cnt),
    workspacesCount: Number(r.ws_cnt),
    pendingDraftsCount: Number(r.drafts_cnt),
    invitationsCount: Number(r.inv_cnt),
    platformAuditsCount: Number(r.plat_audits),
    billingAuditsCount: Number(r.bill_audits),
    owner13Intact: r.owner_13_ok === true,
    workspace13Intact: r.ws_13_ok === true,
    recoveryAudit364Intact: r.audit_364_ok === true,
    migration0012Intact: mig.state === "applied",
    allLaunchFlagsClosed: r.all_closed === true,
    passed,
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

    const inv = await inspectCleanupInventory(client, params.targetUserIds, params.targetWorkspaceIds);

    if (inv.databaseName !== params.expectedDatabaseName) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "wrong_database_target",
        message: `Expected database '${params.expectedDatabaseName}', connected to '${inv.databaseName || "unknown"}'.`,
      };
    }
    if (!inv.migration0012Ready) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "audit_migration_required",
        message: "Migration 0012 (audit attribution preservation, ON DELETE SET NULL, and immutability triggers) must be applied before cleanup.",
      };
    }
    if (!inv.allLaunchFlagsClosed) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "commercial_launch_flags_active",
        message: "All five commercial launch controls must remain false during cleanup.",
      };
    }

    const ownerOk = await verifyCanonicalOwner(
      client,
      params.expectedOwnerClerkIdPrefix,
      params.requireGoogleIdentity ?? true,
    );
    if (!ownerOk) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "protected_owner_verification_failed",
        message: "Canonical Platform Owner (User ID 13 / melice@gmail.com / Workspace 13) failed verification.",
      };
    }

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
    if (inv.liveBillingDependencies > 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "live_billing_dependency_detected",
        message: "Refusing cleanup: live-mode Stripe subscription or pricing agreement detected on a target workspace.",
      };
    }
    if (inv.unexpectedOperationalRecords > 0) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "unexpected_dependent_records",
        message: `Refusing cleanup: ${inv.unexpectedOperationalRecords} unexpected operational record(s) detected on target workspaces.`,
      };
    }
    if (params.expectedFingerprint && params.expectedFingerprint !== inv.fingerprint) {
      await client.query("ROLLBACK");
      return {
        executed: false,
        code: "inventory_fingerprint_mismatch",
        fingerprint: inv.fingerprint,
        message: `Inventory fingerprint changed between preview ('${params.expectedFingerprint}') and execution ('${inv.fingerprint}'). Re-run preview.`,
      };
    }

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
          stripeSandboxRetirementEvidence: VERIFIED_STRIPE_SANDBOX_RETIREMENT,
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

export function isOneShotCleanupWindowActive(env: NodeJS.ProcessEnv = process.env, now = new Date()): {
  active: boolean;
  expiresAt?: string;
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
  return { active: true, expiresAt: expiresAt.toISOString() };
}

/**
 * Registers the DEFAULT-DISABLED one-shot Platform Owner maintenance endpoints for Phase 6G.7E.2.
 * Removal procedure after completion: remove this call from server/index.ts, remove
 * ProductionMaintenancePanel from PlatformAdmin.tsx, and clear both env vars.
 */
export function registerProductionHygieneMaintenanceRoute(app: Express): void {
  app.get(
    "/api/platform-admin/maintenance/production-hygiene-cleanup/status",
    requireSuperAdmin,
    async (req, res) => {
      const windowCheck = isOneShotCleanupWindowActive(process.env);
      const { resolveInquiryEnvironment } = await import("./salesInquiries");
      const envName = resolveInquiryEnvironment();
      const isCanonicalOwner =
        req.user?.id === PROTECTED_OWNER_USER_ID &&
        req.user?.email?.toLowerCase() === PROTECTED_OWNER_EMAIL &&
        req.user?.platformRole === "super_admin" &&
        req.user?.isPlatformOwner === true;

      if (!windowCheck.active || !isCanonicalOwner || envName !== "production") {
        return res.status(200).json({ visible: false });
      }
      const preflight = await preflightMigration0012({
        expectedDatabaseName: "neondb",
        expectedOwnerClerkIdPrefix: "user_3LQJvq",
      });
      return res.status(200).json({
        visible: true,
        environment: envName,
        expiresAt: windowCheck.expiresAt,
        preflight,
        expectedTargetUserCount: AMENDED_CLEANUP_USER_IDS.length,
        expectedTargetWorkspaceCount: AMENDED_CLEANUP_WORKSPACE_IDS.length,
      });
    },
  );

  app.post(
    "/api/platform-admin/maintenance/production-hygiene-cleanup",
    requireSuperAdmin,
    platformCsrf,
    requireRecentSignIn,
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
        z.object({ mode: z.literal("preflight_migration_0012") }).strict(),
        z.object({
          mode: z.literal("apply_migration_0012"),
          expectedDatabaseName: z.literal("neondb"),
          expectedOwnerClerkIdPrefix: z.string().min(8).max(32),
          confirmPhrase: z.literal(MIGRATION_0012_CONFIRM_PHRASE),
          reason: z.string().trim().min(10).max(500),
        }).strict(),
        z.object({ mode: z.literal("preview") }).strict(),
        z.object({
          mode: z.literal("execute"),
          expectedDatabaseName: z.literal("neondb"),
          expectedOwnerClerkIdPrefix: z.string().min(8).max(32),
          expectedFingerprint: z.string().length(32),
          confirmPhrase: z.literal(CLEANUP_CONFIRM_PHRASE),
          reason: z.string().trim().min(10).max(500),
        }).strict(),
        z.object({ mode: z.literal("verify_post_cleanup") }).strict(),
      ]);
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid maintenance request." });
      }

      if (parsed.data.mode === "preflight_migration_0012") {
        const preflight = await preflightMigration0012({
          expectedDatabaseName: "neondb",
          expectedOwnerClerkIdPrefix: "user_3LQJvq",
        });
        return res.status(200).json({ preflight });
      }

      if (parsed.data.mode === "apply_migration_0012") {
        // Re-check expiration right before executing migration
        if (!isOneShotCleanupWindowActive(process.env).active) {
          return res.status(404).json({ code: "authorization_expired", message: "Maintenance window expired." });
        }
        const result = await applyMigration0012({
          expectedDatabaseName: parsed.data.expectedDatabaseName,
          expectedOwnerClerkIdPrefix: parsed.data.expectedOwnerClerkIdPrefix,
          actorUserId: req.user.id,
          reason: parsed.data.reason,
        });
        return res.status(result.applied ? 200 : 409).json(result);
      }

      if (parsed.data.mode === "preview") {
        const preview = await previewProductionHygieneCleanup(AMENDED_CLEANUP_USER_IDS, AMENDED_CLEANUP_WORKSPACE_IDS);
        return res.status(200).json({ preview });
      }

      if (parsed.data.mode === "verify_post_cleanup") {
        const verification = await verifyPostCleanupState();
        return res.status(200).json({ verification });
      }

      if (!isOneShotCleanupWindowActive(process.env).active) {
        return res.status(404).json({ code: "authorization_expired", message: "Maintenance window expired." });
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
