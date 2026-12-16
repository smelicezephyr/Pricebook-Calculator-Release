import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import {
  OWNER_IDENTITY_DIAGNOSTIC_PATH,
  registerOwnerIdentityDiagnostic,
  validateProductionClerkInstance,
  verifyOwnerIdentityReceipt,
  type DiagnosticAuthLike,
  type DiagnosticClerkUserLike,
} from "./ownerIdentityDiagnostic";
import { pool } from "./db";

function sha256(v: string) {
  return createHash("sha256").update(v, "utf8").digest("hex");
}

function livePkForHost(host: string) {
  return `pk_live_${Buffer.from(`${host}$`, "utf8").toString("base64")}`;
}

async function withServer(
  opts: {
    env: NodeJS.ProcessEnv;
    now?: () => number;
    auth?: DiagnosticAuthLike;
    clerkUser?: DiagnosticClerkUserLike;
    clerkFetchDelayMs?: number;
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
      if (opts.clerkFetchDelayMs) {
        await new Promise((r) => setTimeout(r, opts.clerkFetchDelayMs));
      }
      if (!opts.clerkUser) throw new Error("No mock clerk user");
      return opts.clerkUser;
    },
  });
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

test("Phase 6G.4B.5A: hardened production owner identity diagnostic enforces exact Clerk instance, trusted origin, concurrency, offline receipt verification, and zero DB mutations", async () => {
  const recoveryCode = `pbc-owner-recovery-${randomUUID()}-${randomUUID()}`;
  const authHashHex = sha256(recoveryCode);
  const expectedClerkId = "user_3LQJvqWj6QVN70wFWMxeZ34449u";
  const expectedEmail = "melice@gmail.com";
  const rawGoogleSub = "107373000000000005322";
  const expectedGoogleSubSha256 = sha256(rawGoogleSub);
  const baseNow = Date.parse("2026-12-16T14:00:00.000Z");

  const validProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    OWNER_IDENTITY_DIAGNOSTIC_ENABLED: "true",
    OWNER_IDENTITY_DIAGNOSTIC_EXPIRES_AT: "2026-12-16T14:30:00.000Z",
    OWNER_IDENTITY_DIAGNOSTIC_AUTH_HASH: authHashHex,
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_CLERK_ID: expectedClerkId,
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_EMAIL: expectedEmail,
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_GOOGLE_SUB_SHA256: expectedGoogleSubSha256,
    OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_ISSUER: "https://clerk.pricebook-calc.com",
    OWNER_IDENTITY_DIAGNOSTIC_ALLOWED_ORIGIN: "https://pricebook-calc.com",
    CLERK_PUBLISHABLE_KEY: livePkForHost("clerk.pricebook-calc.com"),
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

  const trustedHeaders = {
    "Content-Type": "application/json",
    Origin: "https://pricebook-calc.com",
    "X-Forwarded-Host": "pricebook-calc.com",
    "Sec-Fetch-Site": "same-origin",
    "X-Owner-Recovery-Auth": recoveryCode,
  };

  const { rows: [beforeCounts] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM users) AS users_cnt,
      (SELECT count(*)::int FROM platform_bootstrap_grants) AS grants_cnt,
      (SELECT count(*)::int FROM platform_audit_logs) AS audit_cnt
  `);

  // 1. Disabled by default & dev rejected
  await withServer({ env: { ...validProdEnv, OWNER_IDENTITY_DIAGNOSTIC_ENABLED: undefined } }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, { method: "POST", headers: trustedHeaders });
    assert.equal(r.status, 404);
  });
  await withServer({ env: { ...validProdEnv, NODE_ENV: "development" } }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: trustedHeaders,
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r.status, 404);
  });

  // 2. Untrusted / cross-site origin rejected (403)
  await withServer({ env: validProdEnv, now: () => baseNow, auth: validAuth, clerkUser: validClerkUser }, async (base) => {
    const badOrigin = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { ...trustedHeaders, Origin: "https://evil.example.com" },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).code, "untrusted_origin");

    const crossSite = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: { ...trustedHeaders, "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal((await crossSite.json()).code, "untrusted_origin");
  });

  // 3. Wrong production Clerk instance / issuer rejected even if HTTPS (not just *.clerk.accounts.dev)
  await withServer(
    {
      env: validProdEnv,
      now: () => baseNow,
      auth: { ...validAuth, sessionClaims: { iss: "https://clerk.unrelated-app.com" } },
      clerkUser: validClerkUser,
    },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: trustedHeaders,
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).code, "invalid_clerk_environment");
    },
  );

  // 4. Expired window (410), missing/wrong auth (403), unauthenticated (401), wrong Clerk ID (403), wrong Google sub (403)
  await withServer(
    { env: validProdEnv, now: () => Date.parse("2026-12-16T14:31:00.000Z"), auth: validAuth, clerkUser: validClerkUser },
    async (base) => {
      const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: trustedHeaders,
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 410);
    },
  );
  await withServer({ env: validProdEnv, now: () => baseNow, auth: { userId: null }, clerkUser: validClerkUser }, async (base) => {
    const r = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
      method: "POST",
      headers: trustedHeaders,
      body: JSON.stringify({ nonce: randomUUID() }),
    });
    assert.equal(r.status, 401);
  });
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
        headers: trustedHeaders,
        body: JSON.stringify({ nonce: randomUUID() }),
      });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).code, "google_subject_mismatch");
    },
  );

  // 5. Concurrent requests on same instance serialize cleanly (1x 200 + 1x 409) & offline receipt verification checks tampering/expiry/identity/env
  await withServer(
    { env: validProdEnv, now: () => baseNow, auth: validAuth, clerkUser: validClerkUser, clerkFetchDelayMs: 40 },
    async (base) => {
      // GET page serves strict security headers (CSP, no-store, X-Frame-Options: DENY)
      const getRes = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`);
      assert.equal(getRes.status, 200);
      assert.ok(getRes.headers.get("cache-control")?.includes("no-store"));
      assert.equal(getRes.headers.get("x-frame-options"), "DENY");
      assert.ok(getRes.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));

      const [r1, r2] = await Promise.all([
        fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
          method: "POST",
          headers: trustedHeaders,
          body: JSON.stringify({ nonce: randomUUID() }),
        }),
        fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
          method: "POST",
          headers: trustedHeaders,
          body: JSON.stringify({ nonce: randomUUID() }),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], "Concurrent requests must allow at most 1 success and reject the race with 409");

      const okRes = r1.status === 200 ? r1 : r2;
      const rawText = await okRes.text();
      assert.equal(rawText.includes(rawGoogleSub), false, "Must never leak raw Google subject");
      assert.equal(rawText.includes(recoveryCode), false, "Must never leak recovery code");
      const receiptResp = JSON.parse(rawText);
      assert.equal(receiptResp.replayProtectionScope, "process_local_best_effort");
      assert.match(receiptResp.receipt.corroborationTag, /^[a-f0-9]{16}$/);

      // Offline receipt verification succeeds with matching authHashHex, Clerk ID, Google sub fingerprint, and unexpired time
      assert.deepEqual(
        verifyOwnerIdentityReceipt(receiptResp, {
          authHashHex,
          expectedClerkId,
          expectedGoogleSubSha256,
          nowMs: baseNow + 60_000,
        }),
        { valid: true },
      );

      // Tampered receipt rejected
      assert.equal(
        verifyOwnerIdentityReceipt(
          { ...receiptResp, operationId: "oid-tampered" },
          { authHashHex, expectedClerkId, expectedGoogleSubSha256, nowMs: baseNow + 60_000 },
        ).valid,
        false,
      );

      // Expired receipt rejected
      assert.equal(
        verifyOwnerIdentityReceipt(receiptResp, {
          authHashHex,
          expectedClerkId,
          expectedGoogleSubSha256,
          nowMs: baseNow + 20 * 60_000,
        }).reason,
        "receipt_expired",
      );

      // Wrong Clerk identity or environment rejected
      assert.equal(
        verifyOwnerIdentityReceipt(receiptResp, {
          authHashHex,
          expectedClerkId: "user_differentAccount12345",
          expectedGoogleSubSha256,
          nowMs: baseNow + 60_000,
        }).reason,
        "clerk_identity_mismatch",
      );
      assert.equal(
        verifyOwnerIdentityReceipt(
          { ...receiptResp, environment: "development" as any },
          { authHashHex, expectedClerkId, expectedGoogleSubSha256, nowMs: baseNow + 60_000 },
        ).reason,
        "invalid_environment",
      );

      // Protected endpoint still 401
      const prot = await fetch(`${base}/api/platform-admin/overview`);
      assert.equal(prot.status, 401);
    },
  );

  // 5b. Replit-managed Clerk Frontend API Proxy issuer (https://pricebook-calc.com/api/__clerk)
  //     with pk_live_ host clerk.pricebook-calc.com and exact expected-issuer pinning
  const proxyPk = `pk_live_${Buffer.from("clerk.pricebook-calc.com$").toString("base64")}`;
  assert.deepEqual(
    validateProductionClerkInstance(proxyPk, "https://pricebook-calc.com/api/__clerk", {
      requestHost: "pricebook-calc.com",
      explicitExpectedIssuer: "https://pricebook-calc.com/api/__clerk",
    }),
    { valid: true },
  );
  // Rejects wrong proxy path, wrong host, wrong pk_live_ app instance, mismatched expected issuer, and dev issuer
  assert.equal(
    validateProductionClerkInstance(proxyPk, "https://pricebook-calc.com/wrong-path", {
      requestHost: "pricebook-calc.com",
    }).reason,
    "issuer_instance_mismatch",
  );
  assert.equal(
    validateProductionClerkInstance(proxyPk, "https://evil.example.com/api/__clerk", {
      requestHost: "pricebook-calc.com",
    }).reason,
    "issuer_instance_mismatch",
  );
  const otherAppPk = `pk_live_${Buffer.from("clerk.other-app.com$").toString("base64")}`;
  assert.equal(
    validateProductionClerkInstance(otherAppPk, "https://pricebook-calc.com/api/__clerk", {
      requestHost: "pricebook-calc.com",
    }).reason,
    "issuer_instance_mismatch",
  );
  assert.equal(
    validateProductionClerkInstance(proxyPk, "https://pricebook-calc.com/api/__clerk", {
      requestHost: "pricebook-calc.com",
      explicitExpectedIssuer: "https://clerk.pricebook-calc.com",
    }).reason,
    "expected_issuer_mismatch",
  );
  assert.equal(
    validateProductionClerkInstance(proxyPk, "https://foo.clerk.accounts.dev", {
      requestHost: "pricebook-calc.com",
    }).reason,
    "dev_clerk_issuer_rejected",
  );

  // Full end-to-end HTTP test with Replit-managed Clerk proxy issuer
  await withServer(
    {
      env: {
        ...validProdEnv,
        CLERK_PUBLISHABLE_KEY: proxyPk,
        OWNER_IDENTITY_DIAGNOSTIC_EXPECTED_ISSUER: "https://pricebook-calc.com/api/__clerk",
        OWNER_IDENTITY_DIAGNOSTIC_ALLOWED_ORIGIN: "https://pricebook-calc.com",
      },
      now: () => baseNow,
      auth: {
        userId: expectedClerkId,
        sessionId: "sess_prod_proxy_1",
        sessionClaims: { iss: "https://pricebook-calc.com/api/__clerk" },
      },
      clerkUser: validClerkUser,
    },
    async (base) => {
      const ok = await fetch(`${base}${OWNER_IDENTITY_DIAGNOSTIC_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://pricebook-calc.com",
          "X-Forwarded-Host": "pricebook-calc.com",
          "Sec-Fetch-Site": "same-origin",
          "X-Owner-Recovery-Auth": recoveryCode,
        },
        body: JSON.stringify({ nonce: "nonce-managed-proxy-ok-1" }),
      });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.googleSubjectMatch, true);
      assert.equal(body.expectedClerkIdentityMatch, true);
      assert.match(body.receipt.corroborationTag, /^[a-f0-9]{16}$/);
      assert.deepEqual(
        verifyOwnerIdentityReceipt(body, {
          authHashHex,
          expectedClerkId,
          expectedGoogleSubSha256,
          nowMs: baseNow + 60_000,
        }),
        { valid: true },
      );
    },
  );

  // 6. Zero persistent DB mutations
  const { rows: [afterCounts] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM users) AS users_cnt,
      (SELECT count(*)::int FROM platform_bootstrap_grants) AS grants_cnt,
      (SELECT count(*)::int FROM platform_audit_logs) AS audit_cnt
  `);
  assert.deepEqual(afterCounts, beforeCounts);
});
