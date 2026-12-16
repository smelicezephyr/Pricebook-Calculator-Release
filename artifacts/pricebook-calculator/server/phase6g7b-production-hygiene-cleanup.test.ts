import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import express from "express";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { csrfToken, platformCsrf, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import { paSend, PlatformApiError } from "../client/src/lib/platformAdmin";

const MIGRATION_0012_EXPECTED_SHA256 =
  "f204a7b7e29664ca2ff5064252bc5790400375c5298b4e582d61d0ea784cd96c";

test("Permanent audit immutability, ON DELETE SET NULL foreign keys, and archived attribution preservation (migration 0012)", async () => {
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
    MIGRATION_0012_EXPECTED_SHA256,
  );

  // Apply migration 0012 idempotently to this disposable test DB
  await pool.query(migSql);

  // Verify 10 archived_* columns, 4 ON DELETE SET NULL FKs, and 2 immutability triggers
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
    (req, _res, next) => {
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

    // Unauthenticated & non-Super Admin rejected
    mockState = { authenticated: false };
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 401);
    mockState = { authenticated: true, user: { ...superAdmin, platformRole: "none" }, sessionClaims: freshClaims() };
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 403);

    // Missing CSRF, wrong CSRF, invalid Origin rejected
    mockState = { authenticated: true, user: superAdmin, sessionClaims: freshClaims() };
    assert.equal((await callPost({ Origin: validOrigin })).json.code, "csrf_invalid");
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": "1" })).json.code, "csrf_invalid");
    assert.equal((await callPost({ Origin: "https://evil.example.com", "X-Platform-CSRF": SESSION_CSRF })).json.code, "csrf_invalid");

    // Stale, missing, malformed, and future-dated Clerk claims fail closed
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

    // Fresh authenticated Super Admin + valid CSRF + valid Origin accepted
    mockState = { authenticated: true, user: superAdmin, sessionClaims: freshClaims() };
    assert.equal((await callPost({ Origin: validOrigin, "X-Platform-CSRF": SESSION_CSRF })).status, 200);

    // Client paSend with retryOnCsrf:false fetches real CSRF and NEVER auto-retries on auth failure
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
