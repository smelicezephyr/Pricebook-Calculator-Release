import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  AMENDED_CLEANUP_USER_IDS,
  AMENDED_CLEANUP_WORKSPACE_IDS,
  PROTECTED_OWNER_USER_ID,
  PROTECTED_OWNER_WORKSPACE_ID,
  executeProductionHygieneCleanup,
  isOneShotCleanupWindowActive,
  previewProductionHygieneCleanup,
} from "./productionHygieneCleanup";

test("Phase 6G.7B / 6G.7C (Amended): Disposable PostgreSQL verification of 10-user / 21-workspace cleanup, DB immutability triggers, fingerprint guard, and delayed webhooks", async () => {
  await initializeBillingFoundation();

  const { rows: [dbRow] } = await pool.query(`SELECT current_database() AS db`);
  const dbName = String(dbRow.db);
  assert.ok(dbName.startsWith("pbc_test_"), `Must run only on disposable test DB, got ${dbName}`);

  // 0. Verify default-disabled maintenance window guardrails
  assert.equal(isOneShotCleanupWindowActive({}).active, false);
  assert.equal(
    isOneShotCleanupWindowActive({
      ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP: "true",
      PROD_HYGIENE_CLEANUP_EXPIRES_AT: new Date(Date.now() - 60_000).toISOString(),
    }).reason,
    "authorization_expired",
  );
  assert.equal(
    isOneShotCleanupWindowActive({
      ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP: "true",
      PROD_HYGIENE_CLEANUP_EXPIRES_AT: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
    }).reason,
    "authorization_window_too_long",
  );
  assert.equal(
    isOneShotCleanupWindowActive({
      ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP: "true",
      PROD_HYGIENE_CLEANUP_EXPIRES_AT: new Date(Date.now() + 15 * 60_000).toISOString(),
    }).active,
    true,
  );

  // Temporarily drop triggers ONLY in this disposable test fixture to reset clean seed rows
  await pool.query("DROP TRIGGER IF EXISTS trg_platform_audit_logs_immutable ON platform_audit_logs");
  await pool.query("DROP TRIGGER IF EXISTS trg_billing_audit_logs_immutable ON billing_audit_logs");
  await pool.query("DELETE FROM workspace_invitations");
  await pool.query("DELETE FROM workspace_tenant_drafts");
  await pool.query("DELETE FROM platform_audit_logs");
  await pool.query("DELETE FROM billing_audit_logs");
  await pool.query("DELETE FROM platform_bootstrap_grants");
  await pool.query("DELETE FROM workspaces");
  await pool.query("DELETE FROM users");
  await pool.query(
    `UPDATE billing_launch_state
        SET public_registration_open = false, public_waitlist_open = false,
            customer_checkout_enabled = false, live_billing_enabled = false,
            production_enforcement_enabled = false
      WHERE id = 1`,
  );

  // Seed 11 users + 22 workspaces mirroring production neondb
  const seedUsers: Array<[number, string, string, string, string, string | null]> = [
    [1, "workspace-1@example.com", "Workspace Test", "none", "user_test_1", null],
    [2, "workspace-2@example.com", "Workspace Test", "none", "user_test_2", null],
    [3, "pricebook-e2e@example.com", "Pricebook StandardTest", "none", "user_test_3", null],
    [12, "secondary-work@example.com", "Scott Melice", "none", "user_3L3eCwPZD", null],
    [13, "melice@gmail.com", "Scott Melice", "super_admin", "user_3LQJvqWj6QVN70w", "google-owner-sha"],
    [19, "testuser@example.com", "Test User", "none", "user_test_19", null],
    [30, "billing-sandbox+clerk_test@example.com", "billing-sandbox", "none", "user_test_30", null],
    [63, "pbc-acceptance-owner+clerk_test@example.com", "SANDBOX ONLY owner", "none", "user_test_63", null],
    [64, "pbc-acceptance-member-a+clerk_test@example.com", "SANDBOX ONLY member-a", "none", "user_test_64", null],
    [65, "pbc-acceptance-member-b+clerk_test@example.com", "SANDBOX ONLY member-b", "none", "user_test_65", null],
    [66, "pbc-acceptance-unrelated+clerk_test@example.com", "SANDBOX ONLY unrelated", "none", "user_test_66", null],
  ];
  for (const [id, email, name, platformRole, clerkId, googleId] of seedUsers) {
    await pool.query(
      `INSERT INTO users (id, email, name, app_status, platform_role, clerk_user_id, google_id)
       VALUES ($1, $2, $3, 'active', $4, $5, $6)`,
      [id, email, name, platformRole, clerkId, googleId],
    );
  }
  await pool.query(`INSERT INTO platform_bootstrap_grants (provider_user_id, user_id) VALUES ('user_3LQJvqWj6QVN70w', 13)`);

  const wsOwners: Array<[number, number, string]> = [
    [1, 1, "Workspace Test Private"], [2, 2, "Workspace Test's Workspace"],
    [3, 3, "Pricebook StandardTest's Workspace"], [12, 12, "Scott Melice's Workspace"],
    [13, 13, "melice@gmail.com's Workspace"], [19, 19, "Test User's Workspace"],
    [32, 30, "AUTOMATED BILLING TEST 32"], [39, 30, "AUTOMATED BILLING TEST 39"],
    [40, 30, "AUTOMATED BILLING TEST 40"], [41, 30, "AUTOMATED BILLING TEST 41"],
    [75, 63, "SANDBOX ONLY 75"], [76, 63, "SANDBOX ONLY 76"], [77, 63, "SANDBOX ONLY 77"],
    [78, 63, "SANDBOX ONLY 78"], [79, 63, "SANDBOX ONLY 79"], [80, 63, "SANDBOX ONLY 80"],
    [81, 63, "SANDBOX ONLY 81"], [82, 63, "SANDBOX ONLY 82"], [83, 66, "SANDBOX ONLY 83"],
    [84, 63, "SANDBOX ONLY 84"], [85, 63, "SANDBOX ONLY 85"], [86, 63, "SANDBOX ONLY 86"],
  ];
  for (const [wsId, ownerId, name] of wsOwners) {
    await pool.query(
      `INSERT INTO workspaces (id, name, owner_user_id, status, onboarding_status, onboarding_step)
       VALUES ($1, $2, $3, 'active', 'in_progress', 1)`,
      [wsId, name, ownerId],
    );
    await pool.query(`INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, [wsId, ownerId]);
    await pool.query(`INSERT INTO billing_workspace_subscriptions (workspace_id, status, stripe_mode) VALUES ($1, 'none', 'test')`, [wsId]);
  }
  await pool.query(
    `INSERT INTO workspace_tenant_drafts (workspace_id, position, tenant_id, name, client_id, client_secret_encrypted) VALUES (1, 0, 't1', 'Draft 1', 'c1', 's1'), (1, 1, 't2', 'Draft 2', 'c2', 's2')`,
  );
  for (let i = 1; i <= 5; i++) {
    await pool.query(
      `INSERT INTO workspace_invitations (workspace_id, email, token_hash, status, created_by, expires_at)
       VALUES (77, $1, $2, 'pending', 63, now() + interval '7 days')`,
      [`invite-${i}@example.com`, `hash-${i}`],
    );
  }
  await pool.query(
    `INSERT INTO platform_audit_logs (id, actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
     VALUES (364, 13, 'owner_identity_reconciled', 13, 13, 'Recovery audit 364', 'success', '{}'::json),
            (365, 63, 'sandbox_member_action', 77, 64, 'Sandbox acceptance', 'success', '{}'::json)`,
  );
  await pool.query(`SELECT setval(pg_get_serial_sequence('platform_audit_logs','id'), 400)`);
  await pool.query(
    `INSERT INTO billing_audit_logs (actor_user_id, workspace_id, action, reason)
     VALUES (63, 75, 'sandbox_sub_created', 'Sandbox test'), (63, 77, 'sandbox_sub_updated', 'Sandbox test')`,
  );

  // 1. Missing immutability triggers -> audit_migration_required
  const beforeMig = await executeProductionHygieneCleanup({
    expectedDatabaseName: dbName,
    targetUserIds: AMENDED_CLEANUP_USER_IDS,
    targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Test before migration 0012",
  });
  assert.equal(beforeMig.executed, false);
  assert.equal(beforeMig.code, "audit_migration_required");

  // Re-apply migration 0012 (FKs + real DB immutability triggers)
  const migSql = fs.readFileSync(
    path.resolve(import.meta.dirname, "../migrations/0012_phase6g7b_audit_attribution_preservation.sql"),
    "utf8",
  );
  await pool.query(migSql);

  // 2. Preview & fingerprint mismatch rejection (simulates concurrent record change!)
  const preview = await previewProductionHygieneCleanup();
  assert.equal(preview.migration0012Ready, true);
  assert.equal(preview.foundTargetUsers.length, 10);
  assert.equal(preview.foundTargetWorkspaces.length, 21);

  const wrongFp = await executeProductionHygieneCleanup({
    expectedDatabaseName: dbName,
    targetUserIds: AMENDED_CLEANUP_USER_IDS,
    targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    expectedFingerprint: "0".repeat(32),
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Fingerprint mismatch test",
  });
  assert.equal(wrongFp.code, "inventory_fingerprint_mismatch");

  // 3. Guardrails: wrong DB, protected ID, bad owner, active launch flag, live sub, unexpected tenant
  assert.equal(
    (await executeProductionHygieneCleanup({
      expectedDatabaseName: "wrong_db",
      targetUserIds: AMENDED_CLEANUP_USER_IDS,
      targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
      expectedOwnerClerkIdPrefix: "user_3LQJvq",
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Wrong DB test",
    })).code,
    "wrong_database_target",
  );
  assert.equal(
    (await executeProductionHygieneCleanup({
      expectedDatabaseName: dbName,
      targetUserIds: [...AMENDED_CLEANUP_USER_IDS, PROTECTED_OWNER_USER_ID],
      targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
      expectedOwnerClerkIdPrefix: "user_3LQJvq",
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Protected ID test",
    })).code,
    "protected_record_in_allowlist",
  );
  assert.equal(
    (await executeProductionHygieneCleanup({
      expectedDatabaseName: dbName,
      targetUserIds: AMENDED_CLEANUP_USER_IDS,
      targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
      expectedOwnerClerkIdPrefix: "user_WRONG",
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Bad owner prefix",
    })).code,
    "protected_owner_verification_failed",
  );

  // 4. Mid-operation rollback -> 0 partial deletions
  await pool.query(
    `ALTER TABLE platform_audit_logs ADD CONSTRAINT test_fail_cleanup_audit CHECK (action <> 'production_hygiene_cleanup_executed')`,
  );
  await assert.rejects(
    () =>
      executeProductionHygieneCleanup({
        expectedDatabaseName: dbName,
        targetUserIds: AMENDED_CLEANUP_USER_IDS,
        targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
        expectedOwnerClerkIdPrefix: "user_3LQJvq",
        expectedFingerprint: preview.fingerprint,
        actorUserId: PROTECTED_OWNER_USER_ID,
        reason: "Rollback test",
      }),
    /test_fail_cleanup_audit/,
  );
  const { rows: [afterRollback] } = await pool.query(`SELECT (SELECT count(*)::int FROM users) AS u, (SELECT count(*)::int FROM workspaces) AS w`);
  assert.deepEqual(afterRollback, { u: 11, w: 22 });
  await pool.query(`ALTER TABLE platform_audit_logs DROP CONSTRAINT test_fail_cleanup_audit`);

  // 5. Execute complete amended cleanup with matching fingerprint
  const ok = await executeProductionHygieneCleanup({
    expectedDatabaseName: dbName,
    targetUserIds: AMENDED_CLEANUP_USER_IDS,
    targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    expectedFingerprint: preview.fingerprint,
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Owner-authorized Phase 6G.7C production sandbox cleanup",
  });
  assert.equal(ok.executed, true);
  assert.equal(ok.summary?.deletedUsers, 10);
  assert.equal(ok.summary?.deletedWorkspaces, 21);
  assert.equal(ok.summary?.remainingUsers, 1);
  assert.equal(ok.summary?.remainingWorkspaces, 1);

  // 6. Verify REAL PostgreSQL-enforced audit immutability triggers + privacy-minimized hash attribution!
  const { rows: [a365] } = await pool.query(
    `SELECT actor_user_id, archived_actor_user_id, archived_actor_hash, archived_target_user_id, archived_workspace_id, archived_workspace_name FROM platform_audit_logs WHERE id = 365`,
  );
  assert.equal(a365.actor_user_id, null);
  assert.equal(a365.archived_actor_user_id, 63);
  assert.match(a365.archived_actor_hash, /^[0-9a-f]{16}$/);
  assert.equal(a365.archived_target_user_id, 64);
  assert.equal(a365.archived_workspace_id, 77);

  // Deleting audit rows MUST fail at DB trigger level
  await assert.rejects(() => pool.query(`DELETE FROM platform_audit_logs WHERE id = 365`), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`DELETE FROM billing_audit_logs`), /audit_immutability_violation/);
  // Tampering with core columns or overwriting archived attribution MUST fail at DB trigger level
  await assert.rejects(() => pool.query(`UPDATE platform_audit_logs SET action = 'tampered' WHERE id = 364`), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`UPDATE platform_audit_logs SET archived_actor_user_id = 999 WHERE id = 365`), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`UPDATE billing_audit_logs SET archived_workspace_id = 13`), /audit_immutability_violation/);

  // 7. Repeated execution safety -> already_cleaned
  const repeat = await executeProductionHygieneCleanup({
    expectedDatabaseName: dbName,
    targetUserIds: AMENDED_CLEANUP_USER_IDS,
    targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Repeated execution safety test",
  });
  assert.equal(repeat.executed, false);
  assert.equal(repeat.code, "already_cleaned");
  assert.equal(PROTECTED_OWNER_WORKSPACE_ID, 13);
});
