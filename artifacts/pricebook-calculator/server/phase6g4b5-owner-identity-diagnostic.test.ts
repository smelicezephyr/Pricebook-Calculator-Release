import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import {
  OWNER_IDENTITY_DIAGNOSTIC_PATH,
  registerOwnerIdentityDiagnostic,
  type DiagnosticAuthLike,
  type DiagnosticClerkUserLike,
} from "./ownerIdentityDiagnostic";
import { pool } from "./db";

function sha256(v: string) {
  return createHash("sha256").update(v, "utf8").digest("hex");
}

async function withServer(
  opts: {
    env: NodeJS.ProcessEnv;
    now?: () => number;
    auth?: DiagnosticAuthLike;
    clerkUser?: DiagnosticClerkUserLike;
  },
  fn: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json());
  registerOwnerIdentityDiagnostic(app, {
    env: opts.env,
    now: opts.now,
    getAuthFn: () => opts.auth ?? { userId: null },
    fetchClerkUserFn: async () => {
      if (!opts.clerkUser) throw new Error("No mock clerk user");
      return opts.clerkUser;
    },
  });
  // Protected endpoint behind standard auth gate to verify diagnostic never grants app privileges
  app.get("/api/platform-admin/overview", (req: any, res) => {
    if (!req.user) return res.status(401).json({ message: "Sign in required." });
    return res.status(200).json({ ok: true });
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("Phase 6G.4B.5: production owner identity diagnostic enforces disabled-by-default, prod-only, expiry, auth, Clerk ID, Google sub hash, replay protection, and zero DB writes", async () => {
  const recoveryCode = `pbc-owner-recovery-${randomUUID()}-${randomUUID()}`;
  const expectedClerkId = "user_3LQJvqWj6QVN70wFWMxeZ34449u";
  const expectedEmail = "melice@gmail.com";
  const rawGoogleSub = "107373000000000005322";
  const baseNow = Date.parse("2026-12-16T14:00:00.000Z");

  const validProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    OWNER_IDENTITY_DIAGNOSTIC_ENABLED: "true",
    OWNER_IDENTITY_DIAGNOSTIC_EXPIRES_AT: "2026-12-16T14:30:00.000Z",
    OWNER_IDENTITY_DIAGNOSTIC_AUTH_HASH: sha256(recoveryCode),
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_CLERK_ID: expectedClerkId,
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_EMAIL: expectedEmail,
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_GOOGLE_SUB_SHA256: sha256(rawGoogleSub),
    CLERK_PUBLISHABLE_KEY: "pk_live_cHJpY2Vib29rLWNhbGMuY29tJA",
    SESSION_SECRET: "test-session-signing-secret-at-least-32-chars",
  };

  const validAuth: DiagnosticAuthLike = {
    userId: expectedClerkId,
    sessionId: "sess_prod_valid",
    sessionClaims: { iss: "https://clerk.pricebook-calc.com" },
  };

  const validClerkUser: DiagnosticClerkUserLike = {
    id: expectedClerkId,
    primaryEmailAddress: {
      emailAddress: expectedEmail,
      verification: { status: "verified" },
    },
    externalAccounts: [
      {
        provider: "oauth_google",
        providerUserId: rawGoogleSub,
        verification: { status: "verified" },
      },
    ],
  };

  // Capture DB row counts before tests to verify zero persistent mutations
  const { rows: [beforeCounts] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM users) AS users_cnt,
      (SELECT count(*)::int FROM platform_bootstrap_grants) AS grants_cnt,
      (SELECT count(*)::int FROM platform_audit_logs) AS audit_cnt
  `);

  // 1. Disabled by default (missing OWNER_IDENTITY_DIAGNOSTIC_ENABLED)
  await withServer({ env: { ...validProdEnv, OWNER_IDENTITY_DIAGNOSTIC_ENABLED: undefined } }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, { method: "POST" });
    assert.equal(r.status, 404);
  });

  // 2. Development environment rejected even when enabled
  await withServer({ env: { ...validProdEnv, NODE_ENV: "development" } }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r.status, 404);
  });

  // 3. Query parameters rejected (no recovery secrets in URLs)
  await withServer({ env: validProdEnv, now: () => baseNow, auth: validAuth, clerkUser: validClerkUser }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}?code=leak`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r.status, 400);
  });

  // 4. Expired window rejected (410)
  await withServer(
    { env: validProdEnv, now: () => Date.parse("2026-12-16T14:31:00.000Z"), auth: validAuth, clerkUser: validClerkUser },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 410);
    },
  );

  // 5. Missing or invalid recovery authorization rejected (403)
  await withServer({ env: validProdEnv, now: () => baseNow, auth: validAuth, clerkUser: validClerkUser }, async (base) => {
    const r1 = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r1.status, 403);

    const r2 = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": "wrong-code-that-is-over-32-characters-long" },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r2.status, 403);
  });

  // 6. Unauthenticated request rejected (401)
  await withServer({ env: validProdEnv, now: () => baseNow, auth: { userId: null }, clerkUser: validClerkUser }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r.status, 401);
  });

  // 7. Test Clerk issuer (*.clerk.accounts.dev) rejected (403)
  await withServer(
    {
      env: validProdEnv,
      now: () => baseNow,
      auth: { ...validAuth, sessionClaims: { iss: "https://modern-ape-12.clerk.accounts.dev" } },
      clerkUser: validClerkUser,
    },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
    },
  );

  // 8. Incorrect production Clerk User ID rejected (403)
  await withServer(
    { env: validProdEnv, now: () => baseNow, auth: { ...validAuth, userId: "user_otherProdAccount99999" }, clerkUser: validClerkUser },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
      const body = await r.json();
      assert.equal(body.code, "clerk_identity_mismatch");
    },
  );

  // 9. Unverified email rejected (403)
  await withServer(
    {
      env: validProdEnv,
      now: () => baseNow,
      auth: validAuth,
      clerkUser: {
        ...validClerkUser,
        primaryEmailAddress: { emailAddress: expectedEmail, verification: { status: "unverified" } },
      },
    },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).code, "verified_email_mismatch");
    },
  );

  // 10. Unverified Google external account rejected (403)
  await withServer(
    {
      env: validProdEnv,
      now: () => baseNow,
      auth: validAuth,
      clerkUser: {
        ...validClerkUser,
        externalAccounts: [{ provider: "oauth_google", providerUserId: rawGoogleSub, verification: { status: "unverified" } }],
      },
    },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).code, "verified_google_required");
    },
  );

  // 11. Mismatched Google subject rejected (403)
  await withServer(
    {
      env: validProdEnv,
      now: () => baseNow,
      auth: validAuth,
      clerkUser: {
        ...validClerkUser,
        externalAccounts: [{ provider: "oauth_google", providerUserId: "999999999999999999999", verification: { status: "verified" } }],
      },
    },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
      const body = await r.json();
      assert.equal(body.code, "google_subject_mismatch");
      assert.equal(body.googleSubjectMatch, false);
    },
  );

  // 12. Valid verified owner succeeds, returns minimal tamper-evident receipt (no raw Google sub/secrets), replay blocked, protected route still 401
  await withServer({ env: validProdEnv, now: () => baseNow, auth: validAuth, clerkUser: validClerkUser }, async (base) => {
    const nonce = randomUUID();
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
      body: JSON.stringify({ nonce }),
    });
    assert.equal(r.status, 200);
    const rawText = await r.text();
    assert.equal(rawText.includes(rawGoogleSub), false, "Response must never leak raw Google subject");
    assert.equal(rawText.includes(recoveryCode), false, "Response must never leak recovery code");

    const body = JSON.parse(rawText);
    assert.equal(body.environment, "production");
    assert.equal(body.expectedClerkIdentityMatch, true);
    assert.equal(body.verifiedGoogleProvider, true);
    assert.equal(body.googleSubjectMatch, true);
    assert.equal(body.verifiedEmailMatch, true);
    assert.ok(body.operationId.startsWith("oid-"));
    assert.equal(body.receipt.algorithm, "HMAC-SHA256");
    assert.equal(body.receipt.signature.length, 64);

    // Replay with same or different nonce rejected (single-use recovery auth consumed)
    const replay = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Owner-Recovery-Auth": recoveryCode },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(replay.status, 409);
    assert.equal((await replay.json()).code, "diagnostic_replayed");

    // Protected route remains completely inaccessible
    const protectedRes = await fetch(`${base}/api/platform-admin/overview`);
    assert.equal(protectedRes.status, 401);
  });

  // 13. Zero persistent database mutations occurred
  const { rows: [afterCounts] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM users) AS users_cnt,
      (SELECT count(*)::int FROM platform_bootstrap_grants) AS grants_cnt,
      (SELECT count(*)::int FROM platform_audit_logs) AS audit_cnt
  `);
  assert.deepEqual(afterCounts, beforeCounts);
});
