import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { pool } from "./db";
import {
  setInquiryEnvironmentForTests,
} from "./salesInquiries";
import {
  TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS,
  TEMP_INGRESS_DIAGNOSTIC_PATH,
  evaluateTempIngressDiagnosticGate,
  registerTempIngressDiagnostic,
} from "./tempIngressDiagnostic";

const FIXED_NOW_MS = Date.parse("2026-12-18T17:00:00.000Z");
const VALID_EXPIRES_ISO = "2026-12-18T17:30:00.000Z"; // +30 min (within 60 min max)
const EXPIRED_ISO = "2026-12-18T16:59:59.000Z";
const TOO_LONG_ISO = "2026-12-18T18:00:01.000Z"; // 60m + 1s (exceeds 60 min max)

function createDiagnosticTestServer(getEnv: () => NodeJS.ProcessEnv, nowMs = FIXED_NOW_MS) {
  const app = express();
  app.set("trust proxy", 1);

  // Lightweight role & fresh-auth test middleware mirroring requirePlatformOwner + requireRecentSignIn
  const testOwnerMw: express.RequestHandler = (req, res, next) => {
    const role = req.headers["x-test-role"];
    if (!role) {
      return res.status(401).json({ message: "Sign in required." });
    }
    if (role !== "owner") {
      return res.status(403).json({
        code: "platform_owner_required",
        message: "Canonical Platform Owner access is required for this operation.",
      });
    }
    next();
  };

  const testRecentMw: express.RequestHandler = (req, res, next) => {
    if (req.headers["x-test-fresh-auth"] === "stale") {
      return res.status(403).json({
        code: "reauthentication_required",
        message: "Fresh sign-in required.",
      });
    }
    next();
  };

  registerTempIngressDiagnostic(app, {
    env: getEnv,
    nowMs: () => nowMs,
    ownerMiddleware: testOwnerMw,
    recentSignInMiddleware: testRecentMw,
  });

  let server: ReturnType<typeof app.listen> | null = null;
  return {
    async listen() {
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server!.once("listening", resolve));
      const addr = server.address() as AddressInfo;
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = null;
      }
    },
  };
}

test("Phase 6G.12B: Gate fails closed for disabled, missing/invalid/expired/excessive expiration, and non-production environments", () => {
  try {
    // 1. Disabled by default
    setInquiryEnvironmentForTests("production");
    assert.equal(evaluateTempIngressDiagnosticGate({}, FIXED_NOW_MS).active, false);
    assert.equal(evaluateTempIngressDiagnosticGate({ ENABLE_TEMP_INGRESS_DIAGNOSTIC: "false" }, FIXED_NOW_MS).reason, "disabled");

    // 2. Non-production environment rejected even when enabled with valid expiry
    setInquiryEnvironmentForTests("development");
    const devGate = evaluateTempIngressDiagnosticGate(
      { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO },
      FIXED_NOW_MS,
    );
    assert.equal(devGate.active, false);
    assert.equal(devGate.reason, "non_production_environment");

    // 3. Missing expiration rejected
    setInquiryEnvironmentForTests("production");
    assert.equal(
      evaluateTempIngressDiagnosticGate({ ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true" }, FIXED_NOW_MS).reason,
      "missing_expiration",
    );

    // 4. Invalid / non-UTC expiration rejected
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: "not-a-date" },
        FIXED_NOW_MS,
      ).reason,
      "invalid_expiration",
    );
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: "2026-12-18T17:30:00-05:00" },
        FIXED_NOW_MS,
      ).reason,
      "invalid_expiration",
    );

    // 5. Expired timestamp rejected
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: EXPIRED_ISO },
        FIXED_NOW_MS,
      ).reason,
      "expired",
    );

    // 6. Excessive activation window (> 60 minutes) rejected
    assert.equal(TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS, 60 * 60 * 1000);
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: TOO_LONG_ISO },
        FIXED_NOW_MS,
      ).reason,
      "window_too_long",
    );

    // 7. Valid production window accepted
    const okGate = evaluateTempIngressDiagnosticGate(
      { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO },
      FIXED_NOW_MS,
    );
    assert.equal(okGate.active, true);
    assert.equal(okGate.expiresAtIso, VALID_EXPIRES_ISO);
  } finally {
    setInquiryEnvironmentForTests(null);
  }
});

test("Phase 6G.12B: HTTP enforcement — 404 when inactive, 401/403 for auth/role/freshness, minimal approved payload, anti-cache, zero DB/log/rate-limit side effects", async () => {
  let currentEnv: NodeJS.ProcessEnv = {};
  const srv = createDiagnosticTestServer(() => currentEnv, FIXED_NOW_MS);
  const base = await srv.listen();

  const consoleLines: string[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const spy = (...args: unknown[]) => {
    consoleLines.push(args.map(String).join(" "));
  };
  console.log = spy;
  console.info = spy;
  console.warn = spy;
  console.error = spy;

  try {
    const snapshotDbCounts = async () => {
      const { rows: [r] } = await pool.query(`
        SELECT
          (SELECT count(*)::int FROM sales_inquiries) AS inquiries,
          (SELECT count(*)::int FROM public_inquiry_rate_limits) AS rate_limits,
          (SELECT count(*)::int FROM platform_audit_logs) AS plat_audits,
          (SELECT count(*)::int FROM billing_audit_logs) AS bill_audits,
          (SELECT public_waitlist_open FROM billing_launch_state WHERE id = 1) AS waitlist_open
      `);
      return r;
    };
    const beforeDb = await snapshotDbCounts();

    // 1. Disabled -> 404
    setInquiryEnvironmentForTests("production");
    currentEnv = {};
    const resDisabled = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, {
      headers: { "x-test-role": "owner" },
    });
    assert.equal(resDisabled.status, 404);
    assert.match(resDisabled.headers.get("cache-control") ?? "", /no-store/);

    // 2. Expired / excessive / non-prod -> 404
    for (const [envName, envObj] of [
      ["production", { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true" }],
      ["production", { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: EXPIRED_ISO }],
      ["production", { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: TOO_LONG_ISO }],
      ["development", { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO }],
    ] as const) {
      setInquiryEnvironmentForTests(envName);
      currentEnv = { ...envObj };
      const r = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, {
        headers: { "x-test-role": "owner" },
      });
      assert.equal(r.status, 404, `Expected 404 for ${envName} ${JSON.stringify(envObj)}`);
    }

    // 3. Active in production: unauthenticated -> 401, non-owner super-admin -> 403, stale auth -> 403
    setInquiryEnvironmentForTests("production");
    currentEnv = {
      ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
      TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO,
      SESSION_SECRET: "super-secret-session-value-must-never-leak",
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "super-secret-hmac-value-must-never-leak",
    };

    const resUnauth = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`);
    assert.equal(resUnauth.status, 401);

    const resSuperAdmin = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, {
      headers: { "x-test-role": "super_admin" },
    });
    assert.equal(resSuperAdmin.status, 403);

    const resStale = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, {
      headers: { "x-test-role": "owner", "x-test-fresh-auth": "stale" },
    });
    assert.equal(resStale.status, 403);

    // 4. Valid canonical-owner request with forged XFF, malformed token, Forwarded header, cookies, and Authorization
    const resOk = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, {
      headers: {
        "x-test-role": "owner",
        "x-forwarded-for": "198.51.100.77, not-an-ip, 203.0.113.42, 10.0.0.5",
        forwarded: "for=198.51.100.99;proto=https",
        cookie: "connect.sid=secret-cookie-value",
        authorization: "Bearer secret-bearer-token",
        "x-custom-secret": "should-never-appear",
      },
    });
    assert.equal(resOk.status, 200);

    // Anti-cache headers verified
    const cc = resOk.headers.get("cache-control") ?? "";
    assert.ok(cc.includes("no-store") && cc.includes("no-cache") && cc.includes("private"));
    assert.equal(resOk.headers.get("pragma"), "no-cache");
    assert.equal(resOk.headers.get("expires"), "0");

    const rawText = await resOk.text();
    // Never leaks secrets, cookies, auth headers, or unrelated headers
    for (const forbidden of [
      "super-secret-session-value-must-never-leak",
      "super-secret-hmac-value-must-never-leak",
      "secret-cookie-value",
      "secret-bearer-token",
      "should-never-appear",
      "198.51.100.99", // Forwarded header contents must not be exposed
    ]) {
      assert.equal(rawText.includes(forbidden), false, `Response must never contain ${forbidden}`);
    }

    const body = JSON.parse(rawText);
    const allowedTopLevelKeys = new Set([
      "environment",
      "requestHostname",
      "socketPeer",
      "expressTrustProxy",
      "configuredInquiryProxyHops",
      "xForwardedFor",
      "forwardedHeaderPresent",
      "candidateResolvedClientIpByHopCount",
      "currentProductionResolverResult",
      "diagnosticExpiresAt",
    ]);
    assert.deepEqual(
      Object.keys(body).sort(),
      [...allowedTopLevelKeys].sort(),
      "Response must contain ONLY approved top-level diagnostic fields",
    );

    assert.equal(body.environment, "production");
    assert.equal(body.socketPeer.normalizedAddress, "127.0.0.1");
    assert.equal(body.socketPeer.isTrustedProxyPeer, true);
    assert.equal(body.expressTrustProxy, 1);
    assert.equal(body.configuredInquiryProxyHops.present, false);
    assert.equal(body.forwardedHeaderPresent, true);
    assert.equal(body.diagnosticExpiresAt, VALID_EXPIRES_ISO);

    // Original XFF positions preserved INCLUDING malformed entry at index 1
    assert.equal(body.xForwardedFor.present, true);
    assert.equal(body.xForwardedFor.originalEntryCount, 4);
    assert.equal(body.xForwardedFor.entries[0].originalIndex, 0);
    assert.equal(body.xForwardedFor.entries[0].normalizedIp, "198.51.100.77");
    assert.equal(body.xForwardedFor.entries[0].malformed, false);
    assert.equal(body.xForwardedFor.entries[1].originalIndex, 1);
    assert.equal(body.xForwardedFor.entries[1].rawToken, "not-an-ip");
    assert.equal(body.xForwardedFor.entries[1].malformed, true);
    assert.equal(body.xForwardedFor.entries[1].normalizedIp, null);
    assert.equal(body.xForwardedFor.entries[2].originalIndex, 2);
    assert.equal(body.xForwardedFor.entries[2].normalizedIp, "203.0.113.42");
    assert.equal(body.xForwardedFor.entries[3].originalIndex, 3);
    assert.equal(body.xForwardedFor.entries[3].isTrustedProxyPeer, true);

    // Hypothetical candidates vs actual production resolver distinguished clearly
    assert.equal(body.candidateResolvedClientIpByHopCount["1"], "10.0.0.5");
    assert.equal(body.candidateResolvedClientIpByHopCount["2"], "203.0.113.42");
    assert.equal(body.candidateResolvedClientIpByHopCount["3"], "198.51.100.77");
    assert.equal(body.currentProductionResolverResult.configuredHopsUsed, 1);
    assert.equal(body.currentProductionResolverResult.resolvedClientIp, "10.0.0.5");

    // Zero console logging of IP or forwarded headers
    assert.equal(consoleLines.length, 0, "Diagnostic must not log IP addresses or forwarded headers");

    // Zero database mutations, zero rate-limit buckets consumed, zero launch control changes
    const afterDb = await snapshotDbCounts();
    assert.deepEqual(afterDb, beforeDb);
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});
