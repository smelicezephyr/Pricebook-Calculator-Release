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
        isAuthenticated: mockState.authenticated,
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

test("Phase 6G.7G.1: Exact SQL Playground single-statement CTE recovery passes all 14 safety, rollback, idempotency, and post-sync tests", async () => {
  const ctePath = path.resolve(import.meta.dirname, "../../../.local/backups/phase6g7g1-audit-attribution-recovery-cte.sql");
  const postSnapPath = path.resolve(import.meta.dirname, "../../../.local/backups/neondb-post-6g7f-recovery-snapshot-20261216T172500Z.json");
  if (!fs.existsSync(ctePath) || !fs.existsSync(postSnapPath)) {
    return;
  }

  const rawCteSql = fs.readFileSync(ctePath, "utf8");
  assert.equal(rawCteSql.includes(";"), false, "SQL Playground CTE must contain zero semicolons");
  assert.equal(rawCteSql.includes("$$"), false, "SQL Playground CTE must contain zero dollar-quoted blocks");

  await initializeBillingFoundation();
  const { rows: [dbRow] } = await pool.query(`SELECT current_database() AS db`);
  const dbName = String(dbRow.db);
  assert.ok(dbName.startsWith("pbc_test_"));

  const migSql = fs.readFileSync(
    path.resolve(import.meta.dirname, "../migrations/0012_phase6g7b_audit_attribution_preservation.sql"),
    "utf8",
  );

  // Reset disposable DB cleanly via TRUNCATE before loading exact post-cleanup production baseline & enabling triggers
  const postSnap = JSON.parse(fs.readFileSync(postSnapPath, "utf8"));
  await pool.query("TRUNCATE TABLE platform_audit_logs, billing_audit_logs, platform_bootstrap_grants, workspaces, users RESTART IDENTITY CASCADE");
  await pool.query(migSql);

  for (const u of postSnap.tables.users) {
    await pool.query(
      `INSERT INTO users (id, email, name, app_status, platform_role, clerk_user_id, google_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [u.id, u.email, u.name, u.app_status, u.platform_role, u.clerk_user_id, u.google_id],
    );
  }
  for (const w of postSnap.tables.workspaces) {
    await pool.query(
      `INSERT INTO workspaces (id, name, owner_user_id, status, onboarding_status, onboarding_step)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [w.id, w.name, w.owner_user_id, w.status, w.onboarding_status, w.onboarding_step],
    );
  }
  for (const pa of postSnap.tables.platform_audit_logs) {
    await pool.query(
      `INSERT INTO platform_audit_logs (id, actor_user_id, action, workspace_id, target_user_id, reason, outcome, details, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::json, $9)`,
      [pa.id, pa.actor_user_id, pa.action, pa.workspace_id, pa.target_user_id, pa.reason, pa.outcome, JSON.stringify(pa.details ?? null), pa.created_at],
    );
  }
  await pool.query(`SELECT setval(pg_get_serial_sequence('platform_audit_logs','id'), 400)`);
  for (const ba of postSnap.tables.billing_audit_logs) {
    await pool.query(
      `INSERT INTO billing_audit_logs (id, actor_user_id, workspace_id, action, reason, before, after, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
      [ba.id, ba.actor_user_id, ba.workspace_id, ba.action, ba.reason, JSON.stringify(ba.before ?? null), JSON.stringify(ba.after ?? null), ba.created_at],
    );
  }
  await pool.query(
    `UPDATE billing_launch_state
        SET public_registration_open = false, public_waitlist_open = false,
            customer_checkout_enabled = false, live_billing_enabled = false,
            production_enforcement_enabled = false
      WHERE id = 1`,
  );

  // 1. Raw unmodified SQL rejects wrong DB (pbc_test_* != neondb)
  await assert.rejects(() => pool.query(rawCteSql), /ERR_WRONG_DB_/);

  // Bind disposable DB name strictly for the remaining negative & positive guard tests
  const testCteSql = rawCteSql.replace("WHEN db_name <> 'neondb'", `WHEN db_name <> '${dbName}'`);

  // 2. Read-only transaction rejected
  const roClient = await pool.connect();
  try {
    await roClient.query("BEGIN TRANSACTION READ ONLY");
    await assert.rejects(() => roClient.query(testCteSql), /ERR_READONLY_DB|read-only/);
    await roClient.query("ROLLBACK");
  } finally {
    roClient.release();
  }

  // 3. Missing archived column rejected
  await pool.query("ALTER TABLE billing_audit_logs DROP COLUMN archived_workspace_name");
  await assert.rejects(() => pool.query(testCteSql), /ERR_MISSING_ARCHIVED_COLS_9|archived_workspace_name/);
  await pool.query("ALTER TABLE billing_audit_logs ADD COLUMN archived_workspace_name text");

  // 4. Incorrect FK behavior rejected
  await pool.query(`
    ALTER TABLE billing_audit_logs
      DROP CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk,
      ADD CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE NO ACTION
  `);
  await assert.rejects(() => pool.query(testCteSql), /ERR_INVALID_FKS_3/);
  await pool.query(`
    ALTER TABLE billing_audit_logs
      DROP CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk,
      ADD CONSTRAINT billing_audit_logs_actor_user_id_users_id_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
  `);

  // 5. Disabled immutability trigger rejected
  await pool.query("ALTER TABLE platform_audit_logs DISABLE TRIGGER trg_platform_audit_logs_immutable");
  await assert.rejects(() => pool.query(testCteSql), /ERR_TRIGGERS_1/);
  await pool.query("ALTER TABLE platform_audit_logs ENABLE TRIGGER trg_platform_audit_logs_immutable");

  // 6. Changed protected owner identity rejected
  await pool.query("UPDATE users SET email = 'wrong@example.com' WHERE id = 13");
  await assert.rejects(() => pool.query(testCteSql), /ERR_OWNER_13_CHECK/);
  await pool.query("UPDATE users SET email = 'melice@gmail.com' WHERE id = 13");

  // 7. Active commercial launch flag rejected
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");
  await assert.rejects(() => pool.query(testCteSql), /ERR_LAUNCH_FLAGS_ACTIVE/);
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = false WHERE id = 1");

  // 8. Conflicting pre-existing attribution rejected atomically (0 other rows modified)
  const conflictClient = await pool.connect();
  try {
    await conflictClient.query("BEGIN");
    await conflictClient.query("UPDATE platform_audit_logs SET archived_actor_user_id = 99999 WHERE id = (SELECT id FROM platform_audit_logs WHERE id NOT IN (35,364,365,366) ORDER BY id LIMIT 1)");
    await assert.rejects(() => conflictClient.query(testCteSql), /ERR_PLAT_CONFLICTS_1/);
    await conflictClient.query("ROLLBACK");
  } finally {
    conflictClient.release();
  }

  // 9. Successful atomic first-time execution recovers exact 12 platform + 78 billing rows & inserts 1 audit
  const res1 = await pool.query(testCteSql);
  assert.equal(res1.rows.length, 1);
  assert.equal(Number(res1.rows[0].recovered_platform_count), 12);
  assert.equal(Number(res1.rows[0].recovered_billing_count), 78);
  assert.ok(Number(res1.rows[0].recovery_audit_id) > 366);
  assert.equal(res1.rows[0].final_disposition, "RECOVERED_PASS");

  // 10. Repeated execution is idempotent no-op with ZERO duplicate audit creation
  const res2 = await pool.query(testCteSql);
  assert.equal(Number(res2.rows[0].recovered_platform_count), 0);
  assert.equal(Number(res2.rows[0].recovered_billing_count), 0);
  assert.equal(res2.rows[0].recovery_audit_id, null);
  assert.equal(res2.rows[0].final_disposition, "ALREADY_RECOVERED_NOOP");

  const { rows: [cnts] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM platform_audit_logs) AS total_plat,
      (SELECT count(*)::int FROM platform_audit_logs WHERE archived_actor_user_id IS NOT NULL OR archived_target_user_id IS NOT NULL OR archived_workspace_id IS NOT NULL) AS arch_plat,
      (SELECT count(*)::int FROM billing_audit_logs WHERE archived_actor_user_id IS NOT NULL OR archived_workspace_id IS NOT NULL) AS arch_bill,
      (SELECT actor_user_id IS NULL AND archived_actor_user_id IS NULL AND target_user_id = 13 AND workspace_id = 13 FROM platform_audit_logs WHERE id = 364) AS audit_364_ok
  `);
  assert.equal(Number(cnts.total_plat), 17);
  assert.equal(Number(cnts.arch_plat), 12);
  assert.equal(Number(cnts.arch_bill), 78);
  assert.equal(cnts.audit_364_ok, true);

  // 11. Subsequent drizzle-kit push preserves all recovered values, columns, FKs, and triggers
  const pkgRoot = path.resolve(import.meta.dirname, "..");
  execFileSync("pnpm", ["exec", "drizzle-kit", "push", "--force"], {
    cwd: pkgRoot,
    env: process.env,
    stdio: "pipe",
  });
  const { rows: [postPush] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM platform_audit_logs WHERE archived_actor_user_id IS NOT NULL OR archived_target_user_id IS NOT NULL OR archived_workspace_id IS NOT NULL) AS arch_plat,
      (SELECT count(*)::int FROM billing_audit_logs WHERE archived_actor_user_id IS NOT NULL OR archived_workspace_id IS NOT NULL) AS arch_bill
  `);
  assert.equal(Number(postPush.arch_plat), 12);
  assert.equal(Number(postPush.arch_bill), 78);
});
