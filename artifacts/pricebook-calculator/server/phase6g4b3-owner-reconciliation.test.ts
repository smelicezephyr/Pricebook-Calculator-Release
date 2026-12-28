import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

test("Phase 6G.4B.3: atomic canonical owner reconciliation, rollback, idempotency, concurrency, and post-reconciliation auth invariants", async () => {
  const { pool } = await import("./db");
  const { storage, AccountLinkRequiredError } = await import("./storage");
  const { reconcileCanonicalPlatformOwner } = await import("./platformOwnerReconciliation");
  const { isPublicUnauthenticatedApiRequest } = await import("./clerkAuth");

  // 1. Public endpoint method + path enforcement (Section 11)
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/version"), true);
  assert.equal(isPublicUnauthenticatedApiRequest("POST", "/version"), false);
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/config/smtp-status"), false);
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/public/pricing"), true);
  assert.equal(isPublicUnauthenticatedApiRequest("DELETE", "/public/pricing"), false);
  assert.equal(isPublicUnauthenticatedApiRequest("POST", "/public/pricing/intent"), true);
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/public/pricing/intent"), false);
  assert.equal(isPublicUnauthenticatedApiRequest("POST", "/public/inquiries"), true);
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/public/inquiries"), false);
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/auth/me"), false);
  assert.equal(isPublicUnauthenticatedApiRequest("GET", "/platform-admin/overview"), false);

  // 2. Construct deterministic fixtures mirroring dev heliumdb (Users 13, 1150, 220 + Workspaces + Settings + Audit + Pricing Agreements)
  await pool.query("DELETE FROM platform_bootstrap_grants");
  await pool.query("UPDATE users SET platform_role = 'none' WHERE platform_role <> 'none'");

  const ownerEmail = `owner-${randomUUID().slice(0, 8)}@example.com`;
  const fixtureEmail = `fixture-${randomUUID().slice(0, 8)}@example.com`;
  const staleClerkId = `user_stale${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const verifiedClerkId = `user_verif${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const fixtureClerkId = `user_fixt${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const verifiedGoogleSub = "107373000000000005322";

  const { rows: [histOwner] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, role, platform_role, app_status, clerk_user_id, google_id)
     VALUES ($1, $1, 'user', 'super_admin', 'active', $2, NULL) RETURNING id`,
    [ownerEmail, staleClerkId],
  );
  const { rows: [canonOwner] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, role, platform_role, app_status, clerk_user_id, google_id)
     VALUES ($1, 'Canonical Owner', 'user', 'super_admin', 'active', $2, $3) RETURNING id`,
    [ownerEmail, verifiedClerkId, verifiedGoogleSub],
  );
  const { rows: [fixtureAdmin] } = await pool.query<{ id: number }>(
    `INSERT INTO users (email, name, role, platform_role, app_status, clerk_user_id, google_id)
     VALUES ($1, 'Acceptance Super Admin', 'admin', 'super_admin', 'active', $2, NULL) RETURNING id`,
    [fixtureEmail, fixtureClerkId],
  );

  // Bootstrap grant held by historical owner
  await pool.query(
    `INSERT INTO platform_bootstrap_grants (provider_user_id, user_id) VALUES ($1, $2)`,
    [staleClerkId, histOwner.id],
  );

  // Historical owner's workspace + membership + settings + audit record
  const { rows: [ownerWs] } = await pool.query<{ id: number }>(
    `INSERT INTO workspaces (owner_user_id, name, onboarding_status, onboarding_step, tenant_count, status)
     VALUES ($1, 'Historical Owner Workspace', 'in_progress', 1, 1, 'active') RETURNING id`,
    [histOwner.id],
  );
  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [ownerWs.id, histOwner.id],
  );
  await pool.query(
    `INSERT INTO settings (workspace_id, user_id) VALUES ($1, $2)`,
    [ownerWs.id, histOwner.id],
  );
  await pool.query(
    `INSERT INTO platform_audit_logs (actor_user_id, action, target_user_id, reason, details, outcome)
     VALUES ($1, 'super_admin.bootstrap_assigned', $1, 'Historical bootstrap', '{}', 'success')`,
    [histOwner.id],
  );

  // Fixture admin's workspace + membership + settings + billing audit
  const { rows: [fixtureWs] } = await pool.query<{ id: number }>(
    `INSERT INTO workspaces (owner_user_id, name, onboarding_status, onboarding_step, tenant_count, status)
     VALUES ($1, 'Acceptance Fixture Workspace', 'in_progress', 1, 1, 'active') RETURNING id`,
    [fixtureAdmin.id],
  );
  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [fixtureWs.id, fixtureAdmin.id],
  );
  await pool.query(
    `INSERT INTO settings (workspace_id, user_id) VALUES ($1, $2)`,
    [fixtureWs.id, fixtureAdmin.id],
  );
  await pool.query(
    `INSERT INTO billing_audit_logs (actor_user_id, action, workspace_id, reason, before, after)
     VALUES ($1, 'fixture.historical_event', $2, 'Historical fixture audit', '{}', '{}')`,
    [fixtureAdmin.id, fixtureWs.id],
  );

  const baseInput = {
    canonicalUserId: canonOwner.id,
    historicalOwnerUserId: histOwner.id,
    historicalFixtureUserIds: [fixtureAdmin.id],
    expectedVerifiedClerkUserId: verifiedClerkId,
    expectedVerifiedGoogleId: verifiedGoogleSub,
    environment: "test" as const,
    reason: "Phase 6G.4B.3 isolated reconciliation verification",
    operationId: `op-test-${randomUUID().slice(0, 8)}`,
  };

  // 3. Transaction rollback test: simulated failure before commit restores all affected relationships
  await assert.rejects(
    reconcileCanonicalPlatformOwner(pool, baseInput, {
      beforeCommit: async () => {
        throw new Error("Simulated mid-transaction failure");
      },
    }),
    /Simulated mid-transaction failure/,
  );

  const { rows: [afterRollbackWs] } = await pool.query(`SELECT owner_user_id FROM workspaces WHERE id = $1`, [ownerWs.id]);
  const { rows: [afterRollbackGrant] } = await pool.query(`SELECT user_id FROM platform_bootstrap_grants`);
  assert.equal(afterRollbackWs.owner_user_id, histOwner.id, "Rollback must restore Workspace ownership");
  assert.equal(afterRollbackGrant.user_id, histOwner.id, "Rollback must restore bootstrap grant");

  // 4. Execute atomic reconciliation + concurrent second attempt serialized by advisory lock
  const [resA, resB] = await Promise.all([
    reconcileCanonicalPlatformOwner(pool, baseInput),
    reconcileCanonicalPlatformOwner(pool, { ...baseInput, operationId: `${baseInput.operationId}-concurrent` }),
  ]);

  const statuses = [resA.status, resB.status].sort();
  assert.deepEqual(statuses, ["already_reconciled", "reconciled"], "Concurrent attempts must serialize cleanly into 1 reconciled + 1 idempotent");

  // 5. Third repeated invocation returns idempotent already_reconciled
  const resC = await reconcileCanonicalPlatformOwner(pool, { ...baseInput, operationId: `${baseInput.operationId}-repeat` });
  assert.equal(resC.status, "already_reconciled");
  assert.equal(resC.activeSuperAdminCount, 1);
  assert.equal(resC.bootstrapGrantCount, 1);

  // 6. Verify all post-reconciliation invariants
  const { rows: postUsers } = await pool.query(
    `SELECT id, email, platform_role, app_status, clerk_user_id, google_id FROM users WHERE id = ANY($1::int[]) ORDER BY id`,
    [[histOwner.id, canonOwner.id, fixtureAdmin.id]],
  );
  const postById = new Map(postUsers.map((u) => [u.id, u]));

  assert.equal(postById.get(canonOwner.id)!.platform_role, "super_admin");
  assert.equal(postById.get(canonOwner.id)!.app_status, "active");
  assert.equal(postById.get(canonOwner.id)!.clerk_user_id, verifiedClerkId);
  assert.equal(postById.get(canonOwner.id)!.google_id, verifiedGoogleSub);

  assert.equal(postById.get(histOwner.id)!.platform_role, "none");
  assert.equal(postById.get(histOwner.id)!.app_status, "suspended");
  assert.equal(postById.get(histOwner.id)!.clerk_user_id, null);
  assert.equal(postById.get(histOwner.id)!.email, ownerEmail, "Historical email must not be altered");

  assert.equal(postById.get(fixtureAdmin.id)!.platform_role, "none");
  assert.equal(postById.get(fixtureAdmin.id)!.app_status, "suspended");

  // Workspace 13 transferred; settings & membership preserved; Workspace 253 preserved
  const { rows: [postOwnerWs] } = await pool.query(`SELECT owner_user_id FROM workspaces WHERE id = $1`, [ownerWs.id]);
  const { rows: postOwnerMem } = await pool.query(`SELECT user_id, role FROM workspace_memberships WHERE workspace_id = $1`, [ownerWs.id]);
  const { rows: [postOwnerSettings] } = await pool.query(`SELECT user_id FROM settings WHERE workspace_id = $1`, [ownerWs.id]);
  const { rows: [postFixtureWs] } = await pool.query(`SELECT owner_user_id FROM workspaces WHERE id = $1`, [fixtureWs.id]);
  assert.equal(postOwnerWs.owner_user_id, canonOwner.id);
  assert.deepEqual(postOwnerMem, [{ user_id: canonOwner.id, role: "owner" }]);
  assert.equal(postOwnerSettings.user_id, canonOwner.id);
  assert.equal(postFixtureWs.owner_user_id, fixtureAdmin.id, "Fixture workspace must remain preserved");

  // Historical audit attribution preserved + exactly 1 new out-of-band reconciliation audit entry
  const { rows: histAudits } = await pool.query(
    `SELECT actor_user_id, action FROM platform_audit_logs WHERE actor_user_id = $1 AND action = 'super_admin.bootstrap_assigned'`,
    [histOwner.id],
  );
  assert.equal(histAudits.length, 1, "Historical bootstrap audit attribution must be preserved");

  const { rows: reconAudits } = await pool.query(
    `SELECT actor_user_id, target_user_id, action, details FROM platform_audit_logs WHERE action = 'platform_owner.canonical_reconciliation'`,
  );
  assert.equal(reconAudits.length, 1, "Idempotent retries must not duplicate reconciliation audit entries");
  assert.equal(reconAudits[0].actor_user_id, null, "Out-of-band recovery must not falsely attribute actor_user_id");
  assert.equal(reconAudits[0].target_user_id, canonOwner.id);

  // 7. Canonical owner authentication succeeds cleanly despite suspended duplicate email row
  const resolvedCanonical = await storage.getUserByClerkId(verifiedClerkId);
  assert.equal(resolvedCanonical?.id, canonOwner.id);
  const upsertedCanonical = await storage.upsertClerkUser({
    clerkUserId: verifiedClerkId,
    googleId: verifiedGoogleSub,
    email: ownerEmail,
    name: "Canonical Owner",
  });
  assert.equal(upsertedCanonical.id, canonOwner.id);

  // 8. Unverified / mismatched Clerk ID claiming the same email still fails closed with AccountLinkRequiredError
  await assert.rejects(
    storage.upsertClerkUser({
      clerkUserId: `user_attacker${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      googleId: "999999999999999999999",
      email: ownerEmail,
      name: "Attacker",
    }),
    AccountLinkRequiredError,
  );
});
