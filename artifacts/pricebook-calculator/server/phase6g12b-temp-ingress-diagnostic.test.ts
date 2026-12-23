import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { pool } from "./db";
import { setInquiryEnvironmentForTests } from "./salesInquiries";
import {
  TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS,
  TEMP_INGRESS_DIAGNOSTIC_PATH,
  evaluateDiagnosticRecentSignIn,
  evaluateTempIngressDiagnosticGate,
  registerTempIngressDiagnostic,
} from "./tempIngressDiagnostic";

const ACTIVATED_ISO = "2026-12-18T17:00:00.000Z";
const FIXED_NOW_MS = Date.parse("2026-12-18T17:15:00.000Z"); // +15m after activation
const VALID_EXPIRES_ISO = "2026-12-18T17:45:00.000Z"; // 45m total window (<= 60m)
const FUTURE_ACTIVATED_ISO = "2026-12-18T17:20:00.000Z"; // +5m after FIXED_NOW_MS
const EXPIRED_ISO = "2026-12-18T17:14:59.000Z"; // expired 1s before FIXED_NOW_MS
const OVERSIZED_EXPIRES_ISO = "2026-12-18T19:00:00.000Z"; // 120m total window (> 60m)

function createDiagnosticTestServer(
  getEnv: () => NodeJS.ProcessEnv,
  getNowMs: () => number,
  getClaims: (req: express.Request) => { fva?: unknown; auth_time?: unknown } | null | undefined,
) {
  const app = express();
  app.set("trust proxy", 1);

  const testOwnerMw: express.RequestHandler = (req, res, next) => {
    const role = req.headers["x-test-role"];
    if (!role) return res.status(401).json({ message: "Sign in required." });
    if (role !== "owner") {
      return res.status(403).json({
        code: "platform_owner_required",
        message: "Canonical Platform Owner access is required for this operation.",
      });
    }
    next();
  };

  // Pass through to let strictDiagnosticFreshAuthMw validate exact claims under test
  const passRecentMw: express.RequestHandler = (_req, _res, next) => next();

  registerTempIngressDiagnostic(app, {
    env: getEnv,
    nowMs: getNowMs,
    ownerMiddleware: testOwnerMw,
    recentSignInMiddleware: passRecentMw,
    getSessionClaims: getClaims,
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

test("Phase 6G.12B.1: Immutable activation & expiration gate rejects missing, invalid, future, expired, and oversized windows even as time advances", () => {
  try {
    setInquiryEnvironmentForTests("production");
    assert.equal(TEMP_INGRESS_DIAGNOSTIC_MAX_WINDOW_MS, 60 * 60 * 1000);

    // Disabled
    assert.equal(evaluateTempIngressDiagnosticGate({}, FIXED_NOW_MS).reason, "disabled");
    assert.equal(evaluateTempIngressDiagnosticGate({ ENABLE_TEMP_INGRESS_DIAGNOSTIC: "TRUE" }, FIXED_NOW_MS).reason, "disabled");

    // Non-production
    setInquiryEnvironmentForTests("development");
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        {
          ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
          TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
          TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO,
        },
        FIXED_NOW_MS,
      ).reason,
      "non_production_environment",
    );

    setInquiryEnvironmentForTests("production");

    // Missing / invalid / non-UTC activation
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO },
        FIXED_NOW_MS,
      ).reason,
      "missing_activation",
    );
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        {
          ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
          TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: "2026-12-18T12:00:00-05:00",
          TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO,
        },
        FIXED_NOW_MS,
      ).reason,
      "invalid_activation",
    );

    // Future activation rejected
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        {
          ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
          TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: FUTURE_ACTIVATED_ISO,
          TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO,
        },
        FIXED_NOW_MS,
      ).reason,
      "activation_in_future",
    );

    // Missing / invalid expiration
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        { ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true", TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO },
        FIXED_NOW_MS,
      ).reason,
      "missing_expiration",
    );
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        {
          ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
          TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
          TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: "not-a-timestamp",
        },
        FIXED_NOW_MS,
      ).reason,
      "invalid_expiration",
    );

    // Expiration <= activation rejected
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        {
          ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
          TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
          TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: ACTIVATED_ISO,
        },
        FIXED_NOW_MS,
      ).reason,
      "expiration_not_after_activation",
    );

    // Expired rejected
    assert.equal(
      evaluateTempIngressDiagnosticGate(
        {
          ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
          TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
          TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: EXPIRED_ISO,
        },
        FIXED_NOW_MS,
      ).reason,
      "expired",
    );

    // CRITICAL: Initially oversized window (120 min) MUST remain invalid even as time advances to 30 min before expiration!
    const oversizedEnv = {
      ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
      TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
      TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: OVERSIZED_EXPIRES_ISO,
    };
    assert.equal(evaluateTempIngressDiagnosticGate(oversizedEnv, FIXED_NOW_MS).reason, "window_too_long");
    const laterWithin60MinOfExpiry = Date.parse("2026-12-18T18:30:00.000Z"); // only 30m left until 19:00Z!
    const laterResult = evaluateTempIngressDiagnosticGate(oversizedEnv, laterWithin60MinOfExpiry);
    assert.equal(laterResult.active, false, "Oversized configured window must NEVER auto-activate as time advances");
    assert.equal(laterResult.reason, "window_too_long");

    // Valid immutable window accepted
    const validResult = evaluateTempIngressDiagnosticGate(
      {
        ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
        TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
        TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO,
      },
      FIXED_NOW_MS,
    );
    assert.equal(validResult.active, true);
    assert.equal(validResult.activatedAtIso, ACTIVATED_ISO);
    assert.equal(validResult.expiresAtIso, VALID_EXPIRES_ISO);
  } finally {
    setInquiryEnvironmentForTests(null);
  }
});

test("Phase 6G.12B.1: Strict diagnostic fresh-authentication decision matrix rejects missing, negative, invalid, future, stale, and conflicting claims", () => {
  const nowSec = FIXED_NOW_MS / 1000;

  // Missing claims
  assert.equal(evaluateDiagnosticRecentSignIn(null, FIXED_NOW_MS).reason, "missing_claims");
  assert.equal(evaluateDiagnosticRecentSignIn(undefined, FIXED_NOW_MS).reason, "missing_claims");
  assert.equal(evaluateDiagnosticRecentSignIn({}, FIXED_NOW_MS).reason, "missing_freshness_evidence");

  // Missing fva with valid recent auth_time -> allowed
  assert.equal(evaluateDiagnosticRecentSignIn({ auth_time: nowSec - 120 }, FIXED_NOW_MS).allowed, true);

  // Clerk -1 fva sentinel: allowed ONLY with valid fresh auth_time, rejected without it
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [-1], auth_time: nowSec - 60 }, FIXED_NOW_MS).allowed, true);
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [-1] }, FIXED_NOW_MS).reason, "missing_freshness_evidence");
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [-1], auth_time: nowSec - 900 }, FIXED_NOW_MS).reason, "stale_auth");

  // Negative fva (< -1) rejected even if auth_time is fresh
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [-2], auth_time: nowSec - 30 }, FIXED_NOW_MS).reason, "invalid_fva");

  // Non-numeric / invalid values rejected
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: ["0"], auth_time: nowSec - 30 }, FIXED_NOW_MS).reason, "invalid_fva");
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [Number.NaN] }, FIXED_NOW_MS).reason, "invalid_fva");
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [0], auth_time: "123" }, FIXED_NOW_MS).reason, "invalid_auth_time");
  assert.equal(evaluateDiagnosticRecentSignIn({ auth_time: Number.POSITIVE_INFINITY }, FIXED_NOW_MS).reason, "invalid_auth_time");

  // Future auth_time rejected even if fva is fresh
  assert.equal(evaluateDiagnosticRecentSignIn({ auth_time: nowSec + 30 }, FIXED_NOW_MS).reason, "future_auth_time");
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [0], auth_time: nowSec + 30 }, FIXED_NOW_MS).reason, "future_auth_time");

  // Stale authentication rejected
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [11], auth_time: nowSec - 900 }, FIXED_NOW_MS).reason, "stale_auth");
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [15] }, FIXED_NOW_MS).reason, "stale_auth");
  assert.equal(evaluateDiagnosticRecentSignIn({ auth_time: nowSec - 601 }, FIXED_NOW_MS).reason, "stale_auth");

  // Conflicting authentication-age evidence rejected
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [1], auth_time: nowSec - 900 }, FIXED_NOW_MS).reason, "conflicting_auth_age");
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [15], auth_time: nowSec - 60 }, FIXED_NOW_MS).reason, "conflicting_auth_age");

  // Valid recent authentication accepted
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [2], auth_time: nowSec - 120 }, FIXED_NOW_MS).allowed, true);
  assert.equal(evaluateDiagnosticRecentSignIn({ fva: [0] }, FIXED_NOW_MS).allowed, true);
});

test("Phase 6G.12B.1: HTTP enforcement — oversized window stays 404 as clock advances, conflicting auth gets 403, valid owner gets approved minimal payload with zero DB/log side effects", async () => {
  let currentEnv: NodeJS.ProcessEnv = {};
  let currentNowMs = FIXED_NOW_MS;
  let currentClaims: { fva?: unknown; auth_time?: unknown } | null = {
    fva: [1],
    auth_time: FIXED_NOW_MS / 1000 - 60,
  };

  const srv = createDiagnosticTestServer(
    () => currentEnv,
    () => currentNowMs,
    () => currentClaims,
  );
  const base = await srv.listen();

  const consoleLines: string[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const spy = (...args: unknown[]) => consoleLines.push(args.map(String).join(" "));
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

    // 1. Oversized window stays 404 both initially and after clock advances within 60m of expiry
    setInquiryEnvironmentForTests("production");
    currentEnv = {
      ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
      TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
      TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: OVERSIZED_EXPIRES_ISO,
    };
    assert.equal(
      (await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, { headers: { "x-test-role": "owner" } })).status,
      404,
    );
    currentNowMs = Date.parse("2026-12-18T18:30:00.000Z");
    assert.equal(
      (await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, { headers: { "x-test-role": "owner" } })).status,
      404,
    );

    // 2. Valid window: verify auth matrix over HTTP
    currentNowMs = FIXED_NOW_MS;
    currentEnv = {
      ENABLE_TEMP_INGRESS_DIAGNOSTIC: "true",
      TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT: ACTIVATED_ISO,
      TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT: VALID_EXPIRES_ISO,
      SESSION_SECRET: "super-secret-session-value-must-never-leak",
    };

    assert.equal((await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`)).status, 401);
    assert.equal(
      (await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, { headers: { "x-test-role": "super_admin" } })).status,
      403,
    );

    // Conflicting auth age (fresh fva + stale auth_time) -> 403
    currentClaims = { fva: [0], auth_time: FIXED_NOW_MS / 1000 - 900 };
    assert.equal(
      (await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, { headers: { "x-test-role": "owner" } })).status,
      403,
    );

    // Valid fresh canonical-owner request -> 200 with approved minimal fields only
    currentClaims = { fva: [1], auth_time: FIXED_NOW_MS / 1000 - 60 };
    const resOk = await fetch(`${base}${TEMP_INGRESS_DIAGNOSTIC_PATH}`, {
      headers: {
        "x-test-role": "owner",
        "x-forwarded-for": "198.51.100.77, not-an-ip, 203.0.113.42, 10.0.0.5",
        forwarded: "for=198.51.100.99;proto=https",
        cookie: "connect.sid=secret-cookie-value",
        authorization: "Bearer secret-bearer-token",
      },
    });
    assert.equal(resOk.status, 200);
    assert.match(resOk.headers.get("cache-control") ?? "", /no-store/);
    const rawText = await resOk.text();
    for (const forbidden of ["super-secret-session-value-must-never-leak", "secret-cookie-value", "secret-bearer-token", "198.51.100.99"]) {
      assert.equal(rawText.includes(forbidden), false);
    }

    const body = JSON.parse(rawText);
    assert.equal(body.diagnosticActivatedAt, ACTIVATED_ISO);
    assert.equal(body.diagnosticExpiresAt, VALID_EXPIRES_ISO);
    assert.equal(body.xForwardedFor.originalEntryCount, 4);
    assert.equal(body.xForwardedFor.entries[1].malformed, true);
    assert.equal(body.candidateResolvedClientIpByHopCount["2"], "203.0.113.42");

    // Zero console logging & zero DB side effects
    assert.equal(consoleLines.length, 0);
    assert.deepEqual(await snapshotDbCounts(), beforeDb);
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});
