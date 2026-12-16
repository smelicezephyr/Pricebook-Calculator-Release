import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import express from "express";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { csrfToken, platformCsrf, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import { paSend, PlatformApiError } from "../client/src/lib/platformAdmin";
import {
  EXPECTED_MIGRATION_0012_SHA256,
  verifyDrizzleAuditSchemaCompatibility,
} from "../script/check-audit-schema-compat";

test("Permanent Drizzle-to-Migration-0012 consistency, audit immutability, ON DELETE SET NULL, and archived attribution", async () => {
  const compat = verifyDrizzleAuditSchemaCompatibility();
  assert.equal(compat.ok, true, `Drizzle audit schema drift detected: ${compat.errors.join("; ")}`);
  assert.equal(compat.migration0012Sha256, EXPECTED_MIGRATION_0012_SHA256);

  await initializeBillingFoundation();

  const { rows: [dbRow] } = await pool.query(`SELECT current_database() AS db`);
  const dbName = String(dbRow.db);
  assert.ok(dbName.startsWith("pbc_test_"), `Must run only on disposable test DB, got ${dbName}`);

  const migPath = path.resolve(
    import.meta.dirname,
    "../migrations/0012_phase6g7b_audit_attribution_preservation.sql",
  );
  const migSql = fs.readFileSync(migPath, "utf8");
  assert.equal(
    createHash("sha256").update(migSql, "utf8").digest("hex"),
    EXPECTED_MIGRATION_0012_SHA256,
  );

  // Apply migration 0012 idempotently to this disposable test DB
  await pool.query(migSql);

  const { rows: [schemaState] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('platform_audit_logs', 'billing_audit_logs')
          AND column_name LIKE 'archived_%') AS archived_cols,
      (SELECT count(*)::int FROM information_schema.referential_constraints
        WHERE constraint_schema = 'public'
          AND delete_rule = 'SET NULL'
          AND constraint_name IN (
            'platform_audit_logs_actor_user_id_users_id_fk',
            'platform_audit_logs_target_user_id_users_id_fk',
            'platform_audit_logs_workspace_id_workspaces_id_fk',
            'billing_audit_logs_actor_user_id_users_id_fk'
          )) AS set_null_fks,
      (SELECT count(DISTINCT trigger_name)::int FROM information_schema.triggers
        WHERE trigger_schema = 'public'
          AND trigger_name IN ('trg_platform_audit_logs_immutable', 'trg_billing_audit_logs_immutable')) AS triggers
  `);
  assert.equal(Number(schemaState.archived_cols), 10);
  assert.equal(Number(schemaState.set_null_fks), 4);
  assert.equal(Number(schemaState.triggers), 2);

  // Seed user + workspace + platform/billing audit rows
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (email, name, app_status, platform_role)
     VALUES ('audit-immutable-test@example.com', 'Audit Test', 'active', 'none')
     RETURNING id`,
  );
  const { rows: [w] } = await pool.query(
    `INSERT INTO workspaces (name, owner_user_id, status, onboarding_status, onboarding_step)
     VALUES ('Audit Immutable WS', $1, 'active', 'in_progress', 1)
     RETURNING id`,
    [u.id],
  );
  const { rows: [pa] } = await pool.query(
    `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
     VALUES ($1, 'test_action', $2, $1, 'Immutability test', 'success', '{}'::json)
     RETURNING id`,
    [u.id, w.id],
  );
  const { rows: [ba] } = await pool.query(
    `INSERT INTO billing_audit_logs (actor_user_id, workspace_id, action, reason)
     VALUES ($1, $2, 'test_billing_action', 'Immutability test')
     RETURNING id`,
    [u.id, w.id],
  );

  // Single-write archival attribution succeeds once
  await pool.query(
    `UPDATE platform_audit_logs
        SET archived_actor_user_id = $1, archived_actor_hash = 'abc1234567890def',
            archived_workspace_id = $2, archived_workspace_name = 'Audit Immutable WS'
      WHERE id = $3`,
    [u.id, w.id, pa.id],
  );
  await pool.query(
    `UPDATE billing_audit_logs
        SET archived_actor_user_id = $1, archived_actor_hash = 'abc1234567890def',
            archived_workspace_id = $2, archived_workspace_name = 'Audit Immutable WS'
      WHERE id = $3`,
    [u.id, w.id, ba.id],
  );

  // Deleting user & workspace transitions live FKs to NULL while preserving audit rows & archived attribution
  await pool.query(`DELETE FROM workspaces WHERE id = $1`, [w.id]);
  await pool.query(`DELETE FROM users WHERE id = $1`, [u.id]);

  const { rows: [paAfter] } = await pool.query(
    `SELECT actor_user_id, workspace_id, archived_actor_user_id, archived_workspace_name FROM platform_audit_logs WHERE id = $1`,
    [pa.id],
  );
  assert.equal(paAfter.actor_user_id, null);
  assert.equal(paAfter.workspace_id, null);
  assert.equal(paAfter.archived_actor_user_id, u.id);
  assert.equal(paAfter.archived_workspace_name, "Audit Immutable WS");

  // DB triggers block DELETE, core-column edits, and overwriting archived_* attribution
  await assert.rejects(() => pool.query(`DELETE FROM platform_audit_logs WHERE id = $1`, [pa.id]), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`UPDATE platform_audit_logs SET reason = 'tampered' WHERE id = $1`, [pa.id]), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`UPDATE platform_audit_logs SET archived_actor_user_id = 999 WHERE id = $1`, [pa.id]), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`DELETE FROM billing_audit_logs WHERE id = $1`, [ba.id]), /audit_immutability_violation/);
  await assert.rejects(() => pool.query(`UPDATE billing_audit_logs SET archived_actor_user_id = 999 WHERE id = $1`, [ba.id]), /audit_immutability_violation/);
});

test("Phase 6G.7G: Reproduce managed schema drift, repair via drizzle-kit push, recover archived attribution atomically, and verify repeat-sync invariance", async () => {
  await initializeBillingFoundation();
  const { rows: [dbRow] } = await pool.query(`SELECT current_database() AS db`);
  assert.ok(String(dbRow.db).startsWith("pbc_test_"));

  const migSql = fs.readFileSync(
    path.resolve(import.meta.dirname, "../migrations/0012_phase6g7b_audit_attribution_preservation.sql"),
    "utf8",
  );
  await pool.query(migSql);

  // Seed protected Owner 13 + WS 13 + Recovery Audit 364 + target fixture user/ws + historical audits
  await pool.query(
    `INSERT INTO users (id, email, name, app_status, platform_role)
     VALUES (13, 'melice@gmail.com', 'Scott Melice', 'active', 'super_admin'),
            (63, 'sandbox-owner@example.com', 'Sandbox Owner', 'active', 'none')
     ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO workspaces (id, name, owner_user_id, status, onboarding_status, onboarding_step)
     VALUES (13, 'melice@gmail.com''s Workspace', 13, 'active', 'in_progress', 1),
            (75, 'SANDBOX ONLY 75', 63, 'active', 'in_progress', 1)
     ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO platform_audit_logs (id, actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
     VALUES (364, NULL, 'platform_owner_identity_reconciled', 13, 13, 'Recovery audit 364', 'success', '{}'::json),
            (360, 63, 'sandbox_event', 75, 63, 'Historical test event', 'success', '{}'::json)
     ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(`SELECT setval(pg_get_serial_sequence('platform_audit_logs','id'), 400)`);
  const { rows: [billRow] } = await pool.query(
    `INSERT INTO billing_audit_logs (actor_user_id, workspace_id, action, reason)
     VALUES (63, 75, 'sandbox_sub_created', 'Historical billing test')
     RETURNING id`,
  );

  // Archive attribution & delete target fixtures (Step 3-4)
  const expectedHash = createHash("sha256").update("sandbox-owner@example.com", "utf8").digest("hex").slice(0, 16);
  await pool.query(
    `UPDATE platform_audit_logs SET archived_actor_user_id = 63, archived_actor_hash = $1, archived_target_user_id = 63, archived_target_hash = $1, archived_workspace_id = 75, archived_workspace_name = 'SANDBOX ONLY 75' WHERE id = 360`,
    [expectedHash],
  );
  await pool.query(
    `UPDATE billing_audit_logs SET archived_actor_user_id = 63, archived_actor_hash = $1, archived_workspace_id = 75, archived_workspace_name = 'SANDBOX ONLY 75' WHERE id = $2`,
    [expectedHash, billRow.id],
  );
  await pool.query(`DELETE FROM workspaces WHERE id = 75`);
  await pool.query(`DELETE FROM users WHERE id = 63`);

  // Step 5-6: Simulate outdated Replit Managed Migrations dropping the 10 archived_* columns & reverting 4 FKs to NO ACTION while leaving both triggers enabled
  await pool.query(`
    ALTER TABLE platform_audit_logs
      DROP COLUMN archived_actor_user_id,
      DROP COLUMN archived_actor_hash,
      DROP COLUMN archived_target_user_id,
      DROP COLUMN archived_target_hash,
      DROP COLUMN archived_workspace_id,
      DROP COLUMN archived_workspace_name,
      DROP CONSTRAINT platform_audit_logs_actor_user_id_users_id_fk,
      ADD CONSTRAINT platform_audit_logs_actor_user_id_users_id_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE NO ACTION,
      DROP CONSTRAINT platform_audit_logs_target_user_id_users_id_fk,
      ADD CONSTRAINT platform_audit_logs_target_user_id_users_id_fk FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE NO ACTION,
      DROP CONSTRAINT platform_audit_logs_workspace_id_workspaces_id_fk,
      ADD CONSTRAINT platform_audit_logs_workspace_id_workspaces_id_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
  `);
  await pool.query(`
    ALTER TABLE billing_audit_logs
      DROP COLUMN archived_actor_user_id,
      DROP COLUMN archived_actor_hash,
      DROP COLUMN archived_workspace_id,
      DROP COLUMN archived_workspace_name,
      DROP CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk,
      ADD CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE NO ACTION
  `);

  // Confirm operational consequence of drifted schema: normal INSERT still succeeds, while UPDATE hits missing column inside trigger
  const { rows: [insRow] } = await pool.query(
    `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, outcome, details)
     VALUES (13, 'normal_insert_during_drift', 13, 13, 'Verify INSERT still works', 'success', '{}'::json)
     RETURNING id`,
  );
  assert.ok(insRow.id > 0);
  await assert.rejects(() => pool.query(`UPDATE platform_audit_logs SET reason = 'x' WHERE id = 360`));

  // Step 7: Run ACTUAL `drizzle-kit push --force` with corrected shared/schema.ts + shared/billingSchema.ts
  const pkgRoot = path.resolve(import.meta.dirname, "..");
  execFileSync("pnpm", ["exec", "drizzle-kit", "push", "--force"], {
    cwd: pkgRoot,
    env: process.env,
    stdio: "pipe",
  });

  // Verify drizzle-kit push restored all 10 archived_* columns, all 4 ON DELETE SET NULL FKs, and kept both triggers enabled
  const { rows: [repaired] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('platform_audit_logs','billing_audit_logs') AND column_name LIKE 'archived_%') AS cols,
      (SELECT count(*)::int FROM information_schema.referential_constraints WHERE constraint_schema='public' AND delete_rule='SET NULL' AND constraint_name IN ('platform_audit_logs_actor_user_id_users_id_fk','platform_audit_logs_target_user_id_users_id_fk','platform_audit_logs_workspace_id_workspaces_id_fk','billing_audit_logs_actor_user_id_users_id_fk')) AS fks,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('trg_platform_audit_logs_immutable','trg_billing_audit_logs_immutable') AND tgenabled='O') AS trigs
  `);
  assert.equal(Number(repaired.cols), 10);
  assert.equal(Number(repaired.fks), 4);
  assert.equal(Number(repaired.trigs), 2);

  // Step 8: Execute guarded single-write historical attribution recovery (and confirm idempotent repeat = 0 updates)
  const recoverOnce = async () => {
    const r1 = await pool.query(
      `UPDATE platform_audit_logs
          SET archived_actor_user_id = COALESCE(archived_actor_user_id, 63),
              archived_actor_hash = COALESCE(archived_actor_hash, $1),
              archived_target_user_id = COALESCE(archived_target_user_id, 63),
              archived_target_hash = COALESCE(archived_target_hash, $1),
              archived_workspace_id = COALESCE(archived_workspace_id, 75),
              archived_workspace_name = COALESCE(archived_workspace_name, 'SANDBOX ONLY 75')
        WHERE id = 360 AND archived_actor_user_id IS NULL`,
      [expectedHash],
    );
    const r2 = await pool.query(
      `UPDATE billing_audit_logs
          SET archived_actor_user_id = COALESCE(archived_actor_user_id, 63),
              archived_actor_hash = COALESCE(archived_actor_hash, $1),
              archived_workspace_id = COALESCE(archived_workspace_id, 75),
              archived_workspace_name = COALESCE(archived_workspace_name, 'SANDBOX ONLY 75')
        WHERE id = $2 AND archived_actor_user_id IS NULL`,
      [expectedHash, billRow.id],
    );
    return { plat: r1.rowCount ?? 0, bill: r2.rowCount ?? 0 };
  };
  assert.deepEqual(await recoverOnce(), { plat: 1, bill: 1 });
  assert.deepEqual(await recoverOnce(), { plat: 0, bill: 0 });

  // Step 9: Run a SECOND `drizzle-kit push --force` — confirm zero regression of columns, FKs, triggers, or recovered values
  execFileSync("pnpm", ["exec", "drizzle-kit", "push", "--force"], {
    cwd: pkgRoot,
    env: process.env,
    stdio: "pipe",
  });
  const { rows: [postSync] } = await pool.query(
    `SELECT archived_actor_user_id, archived_actor_hash, archived_workspace_name FROM platform_audit_logs WHERE id = 360`,
  );
  assert.equal(postSync.archived_actor_user_id, 63);
  assert.equal(postSync.archived_actor_hash, expectedHash);
  assert.equal(postSync.archived_workspace_name, "SANDBOX ONLY 75");

  const { rows: [audit364] } = await pool.query(
    `SELECT actor_user_id, target_user_id, workspace_id, archived_actor_user_id FROM platform_audit_logs WHERE id = 364`,
  );
  assert.equal(audit364.actor_user_id, null);
  assert.equal(audit364.target_user_id, 13);
  assert.equal(audit364.workspace_id, 13);
  assert.equal(audit364.archived_actor_user_id, null);

  // Immutability trigger still blocks subsequent overwrite of recovered attribution
  await assert.rejects(
    () => pool.query(`UPDATE platform_audit_logs SET archived_actor_user_id = 999 WHERE id = 360`),
    /audit_immutability_violation/,
  );
});

test("Permanent platform security middleware: fail-closed requireRecentSignIn, platformCsrf, and non-retryable paSend", async () => {
  const SESSION_CSRF = csrfToken();
  type MockAuthState = {
    authenticated: boolean;
    user?: { id: number; email: string; appStatus: string; platformRole: string };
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
    req.auth = Object.assign(
      () => ({
        tokenType: "session_token",
        userId: mockState.authenticated ? "user_test_owner" : null,
        sessionId: mockState.authenticated ? "sess_test" : null,
        sessionClaims: mockState.sessionClaims ?? null,
      }),
      { [Symbol.for("@clerk/express.auth")]: true },
    );
    next();
  });
  app.get("/api/platform-admin/csrf", (req: any, res) => {
    res.json({ token: req.session.platformCsrf });
  });
  app.post(
    "/api/platform-admin/sensitive-test-action",
    (_req, _res, next) => {
      postHitCount++;
      next();
    },
    requireSuperAdmin,
    platformCsrf,
    requireRecentSignIn,
    (_req, res) => res.status(200).json({ ok: true }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const validOrigin = baseUrl;

  const callPost = async (headers: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}/api/platform-admin/sensitive-test-action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({}),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  try {
    const superAdmin = { id: 13, email: "melice@gmail.com", appStatus: "active", platformRole: "super_admin" };
    const freshClaims = () => ({ auth_time: Math.floor(Date.now() / 1000) - 30, fva: [1, -1] });

    mockState = { authenticated: false };
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 401);
    mockState = { authenticated: true, user: { ...superAdmin, platformRole: "none" }, sessionClaims: freshClaims() };
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 403);

    mockState = { authenticated: true, user: superAdmin, sessionClaims: freshClaims() };
    assert.equal((await callPost({ Origin: validOrigin })).json.code, "csrf_invalid");
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": "1" })).json.code, "csrf_invalid");
    assert.equal((await callPost({ Origin: "https://evil.example.com", "X-Platform-CSRF": SESSION_CSRF })).json.code, "csrf_invalid");

    for (const badClaims of [
      { auth_time: Math.floor(Date.now() / 1000) - 900, fva: [15, -1] },
      null,
      { auth_time: "bad", fva: ["bad"] },
      { auth_time: Math.floor(Date.now() / 1000) + 120, fva: [-1, -1] },
    ]) {
      mockState = { authenticated: true, user: superAdmin, sessionClaims: badClaims };
      const r = await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, "reauthentication_required");
    }

    mockState = { authenticated: true, user: superAdmin, sessionClaims: freshClaims() };
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 200);

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" && input.startsWith("/") ? `${baseUrl}${input}` : input;
        const headers = new Headers(init?.headers ?? {});
        if (!headers.has("Origin")) headers.set("Origin", validOrigin);
        return origFetch(url, { ...init, headers });
      }) as typeof fetch;

      const okRes = await paSend<{ ok: boolean }>("POST", "/sensitive-test-action", {});
      assert.equal(okRes.ok, true);

      mockState = { authenticated: true, user: superAdmin, sessionClaims: { auth_time: Math.floor(Date.now() / 1000) - 900 } };
      const before = postHitCount;
      await assert.rejects(
        () => paSend("POST", "/sensitive-test-action", {}, { retryOnCsrf: false }),
        (err: unknown) => err instanceof PlatformApiError && err.code === "reauthentication_required" && err.status === 403,
      );
      assert.equal(postHitCount - before, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
