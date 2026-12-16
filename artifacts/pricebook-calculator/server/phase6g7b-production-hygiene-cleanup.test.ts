import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { csrfToken } from "./platformSecurity";
import { paSend, PlatformApiError } from "../client/src/lib/platformAdmin";
import {
  MIGRATION_0012_EXPECTED_SHA256,
  MIGRATION_0012_SQL,
  verifyMigration0012Artifact,
} from "./migration0012Artifact";
import {
  AMENDED_CLEANUP_USER_IDS,
  AMENDED_CLEANUP_WORKSPACE_IDS,
  CLEANUP_CONFIRM_PHRASE,
  MIGRATION_0012_CONFIRM_PHRASE,
  PROTECTED_OWNER_USER_ID,
  PROTECTED_OWNER_WORKSPACE_ID,
  applyMigration0012,
  executeProductionHygieneCleanup,
  isOneShotCleanupWindowActive,
  preflightMigration0012,
  previewProductionHygieneCleanup,
  registerProductionHygieneMaintenanceRoute,
  verifyPostCleanupState,
} from "./productionHygieneCleanup";

test("Phase 6G.7E.2: Bundled migration 0012 checksum, atomic apply, partial/repeat guards, 5-step cleanup sequence, and DB immutability triggers", async () => {
  await initializeBillingFoundation();

  const { rows: [dbRow] } = await pool.query(`SELECT current_database() AS db`);
  const dbName = String(dbRow.db);
  assert.ok(dbName.startsWith("pbc_test_"), `Must run only on disposable test DB, got ${dbName}`);

  // 0. Verify bundled server-only artifact matches migrations/0012_...sql byte-for-byte & SHA-256
  const diskSql = fs.readFileSync(
    path.resolve(import.meta.dirname, "../migrations/0012_phase6g7b_audit_attribution_preservation.sql"),
    "utf8",
  );
  assert.equal(MIGRATION_0012_SQL, diskSql);
  const artCheck = verifyMigration0012Artifact();
  assert.equal(artCheck.ok, true);
  assert.equal(artCheck.actualSha256, MIGRATION_0012_EXPECTED_SHA256);

  // Verify default-disabled maintenance window guardrails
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

  // Revert migration 0012 ONLY in this disposable test DB to simulate unapplied production neondb
  await pool.query("DROP TRIGGER IF EXISTS trg_platform_audit_logs_immutable ON platform_audit_logs");
  await pool.query("DROP TRIGGER IF EXISTS trg_billing_audit_logs_immutable ON billing_audit_logs");
  await pool.query(`
    ALTER TABLE platform_audit_logs
      DROP COLUMN IF EXISTS archived_actor_user_id,
      DROP COLUMN IF EXISTS archived_actor_hash,
      DROP COLUMN IF EXISTS archived_target_user_id,
      DROP COLUMN IF EXISTS archived_target_hash,
      DROP COLUMN IF EXISTS archived_workspace_id,
      DROP COLUMN IF EXISTS archived_workspace_name,
      DROP CONSTRAINT IF EXISTS platform_audit_logs_actor_user_id_users_id_fk,
      ADD CONSTRAINT platform_audit_logs_actor_user_id_users_id_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE NO ACTION,
      DROP CONSTRAINT IF EXISTS platform_audit_logs_target_user_id_users_id_fk,
      ADD CONSTRAINT platform_audit_logs_target_user_id_users_id_fk FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE NO ACTION,
      DROP CONSTRAINT IF EXISTS platform_audit_logs_workspace_id_workspaces_id_fk,
      ADD CONSTRAINT platform_audit_logs_workspace_id_workspaces_id_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
  `);
  await pool.query(`
    ALTER TABLE billing_audit_logs
      DROP COLUMN IF EXISTS archived_actor_user_id,
      DROP COLUMN IF EXISTS archived_actor_hash,
      DROP COLUMN IF EXISTS archived_workspace_id,
      DROP COLUMN IF EXISTS archived_workspace_name,
      DROP CONSTRAINT IF EXISTS billing_audit_logs_actor_user_id_users_id_fk,
      ADD CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE NO ACTION
  `);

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
  // Recovery audit 364 preserves original NULL actor_user_id!
  await pool.query(
    `INSERT INTO platform_audit_logs (id, actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
     VALUES (364, NULL, 'platform_owner_identity_reconciled', 13, 13, 'Recovery audit 364', 'success', '{}'::json),
            (365, 63, 'sandbox_member_action', 77, 64, 'Sandbox acceptance', 'success', '{}'::json)`,
  );
  await pool.query(`SELECT setval(pg_get_serial_sequence('platform_audit_logs','id'), 400)`);
  await pool.query(
    `INSERT INTO billing_audit_logs (actor_user_id, workspace_id, action, reason)
     VALUES (63, 75, 'sandbox_sub_created', 'Sandbox test'), (63, 77, 'sandbox_sub_updated', 'Sandbox test')`,
  );

  // Step 1 — Preflight Migration 0012 (not_applied, readyToApply=true)
  const pre = await preflightMigration0012({ expectedDatabaseName: dbName, expectedOwnerClerkIdPrefix: "user_3LQJvq" });
  assert.equal(pre.migrationState, "not_applied");
  assert.equal(pre.isReadWritePrimary, true);
  assert.equal(pre.hasMigrationPrivileges, true);
  assert.equal(pre.checksumVerified, true);
  assert.equal(pre.readyToApply, true);

  // Reject tampered checksum, wrong DB, and partial migration state
  assert.equal(
    (await applyMigration0012({
      expectedDatabaseName: dbName,
      expectedOwnerClerkIdPrefix: "user_3LQJvq",
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Checksum mismatch test",
      migrationSql: "-- tampered sql",
    })).code,
    "migration_checksum_mismatch",
  );
  assert.equal(
    (await applyMigration0012({
      expectedDatabaseName: "wrong_db",
      expectedOwnerClerkIdPrefix: "user_3LQJvq",
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Wrong DB test",
    })).code,
    "wrong_database_target",
  );
  await pool.query(`ALTER TABLE platform_audit_logs ADD COLUMN archived_actor_user_id integer`);
  assert.equal(
    (await applyMigration0012({
      expectedDatabaseName: dbName,
      expectedOwnerClerkIdPrefix: "user_3LQJvq",
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Partial state check",
    })).code,
    "partial_migration_state",
  );
  await pool.query(`ALTER TABLE platform_audit_logs DROP COLUMN archived_actor_user_id`);

  // Step 2 — Apply Migration 0012 atomically via audited workflow
  const migRes = await applyMigration0012({
    expectedDatabaseName: dbName,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Owner-authorized Phase 6G.7E.2 migration 0012 application",
  });
  assert.equal(migRes.applied, true);
  assert.ok(migRes.auditLogId);
  assert.deepEqual(migRes.verification, {
    archivedColumnsCount: 10,
    setNullFksCount: 4,
    immutabilityTriggersCount: 2,
  });

  // Repeated migration execution is safe & non-destructive (already_applied)
  const migRepeat = await applyMigration0012({
    expectedDatabaseName: dbName,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Repeat migration safety check",
  });
  assert.equal(migRepeat.applied, false);
  assert.equal(migRepeat.code, "already_applied");

  // Step 3 — Preview Production Cleanup & reject stale fingerprint
  const preview = await previewProductionHygieneCleanup();
  assert.equal(preview.migration0012Ready, true);
  assert.equal(preview.foundTargetUsers.length, 10);
  assert.equal(preview.foundTargetWorkspaces.length, 21);

  assert.equal(
    (await executeProductionHygieneCleanup({
      expectedDatabaseName: dbName,
      targetUserIds: AMENDED_CLEANUP_USER_IDS,
      targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
      expectedOwnerClerkIdPrefix: "user_3LQJvq",
      expectedFingerprint: "0".repeat(32),
      actorUserId: PROTECTED_OWNER_USER_ID,
      reason: "Stale fingerprint check",
    })).code,
    "inventory_fingerprint_mismatch",
  );

  // Step 4 — Execute Production Cleanup with verified fingerprint
  const ok = await executeProductionHygieneCleanup({
    expectedDatabaseName: dbName,
    targetUserIds: AMENDED_CLEANUP_USER_IDS,
    targetWorkspaceIds: AMENDED_CLEANUP_WORKSPACE_IDS,
    expectedOwnerClerkIdPrefix: "user_3LQJvq",
    expectedFingerprint: preview.fingerprint,
    actorUserId: PROTECTED_OWNER_USER_ID,
    reason: "Owner-authorized Phase 6G.7E.2 production sandbox cleanup",
  });
  assert.equal(ok.executed, true);
  assert.equal(ok.summary?.deletedUsers, 10);
  assert.equal(ok.summary?.deletedWorkspaces, 21);

  // Step 5 — Post-Cleanup Verification (including audit 364 NULL actor & 4 platform audits = 2 seed + migration + cleanup)
  const postVer = await verifyPostCleanupState();
  assert.equal(postVer.passed, true);
  assert.equal(postVer.usersCount, 1);
  assert.equal(postVer.workspacesCount, 1);
  assert.equal(postVer.pendingDraftsCount, 0);
  assert.equal(postVer.invitationsCount, 0);
  assert.equal(postVer.platformAuditsCount, 4);
  assert.equal(postVer.recoveryAudit364Intact, true);
  assert.equal(postVer.migration0012Intact, true);
  assert.equal(postVer.allLaunchFlagsClosed, true);

  // Confirm DB immutability triggers block delete & overwrite after migration 0012
  await assert.rejects(() => pool.query(`DELETE FROM platform_audit_logs WHERE id = 365`), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`UPDATE platform_audit_logs SET archived_actor_user_id = 999 WHERE id = 365`), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`DELETE FROM billing_audit_logs`), /audit_immutability_violation/);
  assert.equal(PROTECTED_OWNER_WORKSPACE_ID, 13);
});

test("Phase 6G.7E.4: Real HTTP middleware auth/CSRF/freshness enforcement and client paSend request-path verification", async () => {
  const SESSION_CSRF = csrfToken();
  type MockAuthState = {
    authenticated: boolean;
    user?: {
      id: number;
      email: string;
      appStatus: string;
      platformRole: string;
      isPlatformOwner: boolean;
    };
    sessionClaims?: Record<string, unknown> | null;
  };
  let mockState: MockAuthState = { authenticated: false };
  let postHitCount = 0;

  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.session = { platformCsrf: SESSION_CSRF };
    req.isAuthenticated = () => mockState.authenticated;
    req.user = mockState.authenticated ? mockState.user : undefined;
    // @clerk/express getAuth(req) checks Symbol.for("@clerk/express.auth") on req.auth
    req.auth = Object.assign(
      () => ({
        tokenType: "session_token",
        userId: mockState.authenticated ? "user_3LQJvqWj6QVN70w" : null,
        sessionId: mockState.authenticated ? "sess_test" : null,
        sessionClaims: mockState.sessionClaims ?? null,
      }),
      { [Symbol.for("@clerk/express.auth")]: true },
    );
    if (req.method === "POST" && req.path === "/api/platform-admin/maintenance/production-hygiene-cleanup") {
      postHitCount++;
    }
    next();
  });
  app.get("/api/platform-admin/csrf", (req: any, res) => {
    res.json({ token: req.session.platformCsrf });
  });
  registerProductionHygieneMaintenanceRoute(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const validOrigin = baseUrl;

  const origEnable = process.env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP;
  const origExpires = process.env.PROD_HYGIENE_CLEANUP_EXPIRES_AT;
  const origDeploy = process.env.REPLIT_DEPLOYMENT;

  const callPost = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}/api/platform-admin/maintenance/production-hygiene-cleanup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  try {
    process.env.REPLIT_DEPLOYMENT = "1";
    process.env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP = "true";
    process.env.PROD_HYGIENE_CLEANUP_EXPIRES_AT = new Date(Date.now() + 20 * 60_000).toISOString();

    const canonicalOwner = {
      id: PROTECTED_OWNER_USER_ID,
      email: "melice@gmail.com",
      appStatus: "active",
      platformRole: "super_admin",
      isPlatformOwner: true,
    };
    const freshClaims = () => ({ auth_time: Math.floor(Date.now() / 1000) - 30, fva: [1, -1] });

    // 1. Unauthenticated rejected (401)
    mockState = { authenticated: false };
    assert.equal((await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 401);

    // 2. Non-Super Admin rejected (403)
    mockState = {
      authenticated: true,
      user: { ...canonicalOwner, platformRole: "none", isPlatformOwner: false },
      sessionClaims: freshClaims(),
    };
    assert.equal((await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 403);

    // 3. Missing CSRF token rejected (403 csrf_invalid)
    mockState = { authenticated: true, user: canonicalOwner, sessionClaims: freshClaims() };
    let r = await callPost({ mode: "preview" }, { Origin: validOrigin });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "csrf_invalid");

    // 4. Hardcoded/wrong CSRF token rejected (403 csrf_invalid)
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": "1" });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "csrf_invalid");

    // 5. Invalid request Origin rejected (403 csrf_invalid)
    r = await callPost({ mode: "preview" }, { Origin: "https://evil.example.com", "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "csrf_invalid");

    // 6. Stale authenticated owner rejected with reauthentication_required
    mockState = {
      authenticated: true,
      user: canonicalOwner,
      sessionClaims: { auth_time: Math.floor(Date.now() / 1000) - 900, fva: [15, -1] },
    };
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "reauthentication_required");

    // 7. Missing recent auth claims rejected (fail closed)
    mockState = { authenticated: true, user: canonicalOwner, sessionClaims: null };
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "reauthentication_required");

    // 8. Malformed recent auth claims rejected (fail closed)
    mockState = { authenticated: true, user: canonicalOwner, sessionClaims: { auth_time: "not-a-number", fva: ["bad"] } };
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "reauthentication_required");

    // 9. Future-dated auth_time rejected (fail closed)
    mockState = {
      authenticated: true,
      user: canonicalOwner,
      sessionClaims: { auth_time: Math.floor(Date.now() / 1000) + 120, fva: [-1, -1] },
    };
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "reauthentication_required");

    // 10. Noncanonical Super Admin rejected with canonical_owner_required
    mockState = {
      authenticated: true,
      user: { id: 99, email: "other-admin@example.com", appStatus: "active", platformRole: "super_admin", isPlatformOwner: false },
      sessionClaims: freshClaims(),
    };
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "canonical_owner_required");

    // 11. Fresh authenticated canonical owner + valid CSRF + valid Origin accepted (200)
    mockState = { authenticated: true, user: canonicalOwner, sessionClaims: freshClaims() };
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 200);
    assert.ok(r.json.preview?.fingerprint);

    // 12. Migration & cleanup confirmation phrases and fingerprint independently required (400)
    r = await callPost(
      {
        mode: "apply_migration_0012",
        expectedDatabaseName: "neondb",
        expectedOwnerClerkIdPrefix: "user_3LQJvq",
        confirmPhrase: "WRONG PHRASE",
        reason: "Testing phrase rejection",
      },
      { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF },
    );
    assert.equal(r.status, 400);
    assert.ok(MIGRATION_0012_CONFIRM_PHRASE.length > 0 && CLEANUP_CONFIRM_PHRASE.length > 0);

    r = await callPost(
      {
        mode: "execute",
        expectedDatabaseName: "neondb",
        expectedOwnerClerkIdPrefix: "user_3LQJvq",
        expectedFingerprint: "short",
        confirmPhrase: CLEANUP_CONFIRM_PHRASE,
        reason: "Testing fingerprint validation",
      },
      { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF },
    );
    assert.equal(r.status, 400);

    // 13. Expired maintenance window rejected independently (404)
    process.env.PROD_HYGIENE_CLEANUP_EXPIRES_AT = new Date(Date.now() - 60_000).toISOString();
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 404);
    assert.equal(r.json.code, "authorization_expired");

    // 14. Disabled maintenance window inaccessible (404 POST & visible:false GET)
    delete process.env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP;
    r = await callPost({ mode: "preview" }, { Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
    assert.equal(r.status, 404);
    const statusRes = await fetch(`${baseUrl}/api/platform-admin/maintenance/production-hygiene-cleanup/status`);
    assert.equal((await statusRes.json()).visible, false);

    // 15. Client paSend request-path verification: fetches session CSRF, sends valid token, and NEVER auto-retries destructive calls
    process.env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP = "true";
    process.env.PROD_HYGIENE_CLEANUP_EXPIRES_AT = new Date(Date.now() + 20 * 60_000).toISOString();
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" && input.startsWith("/") ? `${baseUrl}${input}` : input;
        const headers = new Headers(init?.headers ?? {});
        if (!headers.has("Origin")) headers.set("Origin", validOrigin);
        return origFetch(url, { ...init, headers });
      }) as typeof fetch;

      const paPreview = await paSend<{ preview: { fingerprint: string } }>(
        "POST",
        "/maintenance/production-hygiene-cleanup",
        { mode: "preview" },
      );
      assert.ok(paPreview.preview.fingerprint.length === 32);

      // Verify destructive mode with retryOnCsrf:false does NOT retry on reauthentication_required
      mockState = {
        authenticated: true,
        user: canonicalOwner,
        sessionClaims: { auth_time: Math.floor(Date.now() / 1000) - 900 },
      };
      const beforeHits = postHitCount;
      await assert.rejects(
        () =>
          paSend(
            "POST",
            "/maintenance/production-hygiene-cleanup",
            {
              mode: "apply_migration_0012",
              expectedDatabaseName: "neondb",
              expectedOwnerClerkIdPrefix: "user_3LQJvq",
              confirmPhrase: MIGRATION_0012_CONFIRM_PHRASE,
              reason: "Testing single-attempt destructive auth rejection",
            },
            { retryOnCsrf: false },
          ),
        (err: unknown) => err instanceof PlatformApiError && err.code === "reauthentication_required" && err.status === 403,
      );
      assert.equal(postHitCount - beforeHits, 1, "Destructive request must NOT automatically retry after auth failure");
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    if (origEnable === undefined) delete process.env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP;
    else process.env.ENABLE_ONE_SHOT_PROD_HYGIENE_CLEANUP = origEnable;
    if (origExpires === undefined) delete process.env.PROD_HYGIENE_CLEANUP_EXPIRES_AT;
    else process.env.PROD_HYGIENE_CLEANUP_EXPIRES_AT = origExpires;
    if (origDeploy === undefined) delete process.env.REPLIT_DEPLOYMENT;
    else process.env.REPLIT_DEPLOYMENT = origDeploy;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
