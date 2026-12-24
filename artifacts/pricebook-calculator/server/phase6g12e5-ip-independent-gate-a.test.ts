import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import assert from "node:assert/strict";
import express from "express";
import { createServer, request as httpRequest } from "node:http";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  evaluateProductionWaitlistReadiness,
  getInquiryProtectionSummary,
  parsePublicInquiryRateLimitMode,
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";

const VALID_PROD_SECRET = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

async function startSalesTestApp() {
  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json({ limit: "1mb" }));
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    req.session = { platformCsrf: "csrf-6g12e5" };
    req.auth = Object.assign(
      () => ({
        tokenType: "session_token",
        isAuthenticated: Boolean(role),
        userId: role ? "user_6g12e5" : null,
        sessionId: role ? "sess_6g12e5" : null,
        sessionClaims: { auth_time: Math.floor(Date.now() / 1000) - 30, fva: [0, 0] },
      }),
      { [Symbol.for("@clerk/express.auth")]: true },
    );
    if (role === "owner") {
      req.isAuthenticated = () => true;
      req.user = {
        id: null,
        name: "Canonical Owner",
        email: "owner@example.invalid",
        platformRole: "super_admin",
        appStatus: "active",
        isPlatformOwner: true,
      };
    } else if (role === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = {
        id: null,
        name: "Secondary Admin",
        email: "admin2@example.invalid",
        platformRole: "super_admin",
        appStatus: "active",
        isPlatformOwner: false,
      };
    } else {
      req.isAuthenticated = () => false;
      req.user = undefined;
    }
    next();
  });
  registerSalesInquiries(app);

  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function postJsonWithHost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

test("Phase 6G.12E.5: Explicit IP-independent Gate A readiness, runtime enforcement, owner-only visibility, audit recording, and trusted-proxy preservation", async () => {
  await initializeBillingFoundation();
  await resetInquiryRateLimitsForTests();
  await pool.query("DELETE FROM sales_inquiries");
  await pool.query("DELETE FROM billing_audit_logs WHERE action = 'waitlist.availability_updated'");
  await pool.query("DELETE FROM platform_audit_logs WHERE action = 'waitlist_availability_updated'");

  // 1. Unit tests for mode parsing & Gate A readiness decision matrix
  assert.equal(parsePublicInquiryRateLimitMode({}).configuredMode, "unset");
  assert.equal(parsePublicInquiryRateLimitMode({ PUBLIC_INQUIRY_RATE_LIMIT_MODE: "trusted_proxy" }).configuredMode, "trusted_proxy");
  assert.equal(parsePublicInquiryRateLimitMode({ PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent" }).configuredMode, "ip_independent");
  assert.equal(parsePublicInquiryRateLimitMode({ PUBLIC_INQUIRY_RATE_LIMIT_MODE: "disabled" }).valid, false);

  // Missing mode preserves existing Gate A restriction (never infers ip_independent from missing proxy hops)
  const unsetNoProxy = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
    PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
  });
  assert.equal(unsetNoProxy.ready, false);
  assert.ok(unsetNoProxy.blockers.some((b) => b.includes("PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS")));

  // Invalid mode fails closed
  const invalidMode = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "unsafe_mode",
    PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
  });
  assert.equal(invalidMode.ready, false);
  assert.ok(invalidMode.blockers.some((b) => b.includes("Invalid PUBLIC_INQUIRY_RATE_LIMIT_MODE")));

  // Conflicting ip_independent + trusted proxy hops fails closed
  const conflictMode = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "1",
    PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
  });
  assert.equal(conflictMode.ready, false);
  assert.ok(conflictMode.blockers.some((b) => b.includes("Contradictory configuration")));

  // Explicit ip_independent satisfies ONLY network protection prerequisite:
  // Missing policy attestation STILL blocks Gate A
  const missingPolicy = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
  });
  assert.equal(missingPolicy.ready, false);
  assert.equal(missingPolicy.blockers.length, 1);
  assert.ok(missingPolicy.blockers[0].includes("privacy disclosure"));

  // Missing or invalid secret STILL blocks Gate A
  const badSecret = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "not-a-64-hex-secret",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
  });
  assert.equal(badSecret.ready, false);
  assert.ok(badSecret.blockers.some((b) => b.includes("PUBLIC_INQUIRY_RATE_LIMIT_SECRET")));

  // Weakened compensating controls block Gate A under ip_independent mode
  for (const override of [
    { PUBLIC_INQUIRY_GLOBAL_ATTEMPT_MAX_15M: "151" },
    { PUBLIC_INQUIRY_GLOBAL_MAX_15M: "31" },
    { PUBLIC_INQUIRY_GLOBAL_MAX_HOURLY: "91" },
    { PUBLIC_INQUIRY_RATE_MAX_PER_EMAIL: "4" },
    { PUBLIC_INQUIRY_RATE_WINDOW_SECONDS: "300" },
  ]) {
    const weakened = evaluateProductionWaitlistReadiness({
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
      PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
      PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
      ...override,
    });
    assert.equal(weakened.ready, false, `Weakened override ${JSON.stringify(override)} must block Gate A`);
  }

  // Properly configured ip_independent + valid secret + policy attestation -> Gate A ready
  const readyIpIndep = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
  });
  assert.equal(readyIpIndep.ready, true);
  assert.deepEqual(readyIpIndep.blockers, []);

  // Properly configured trusted_proxy + valid hops + secret + policy -> Gate A ready
  const readyTrustedProxy = evaluateProductionWaitlistReadiness({
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "trusted_proxy",
    PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "1",
    PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
  });
  assert.equal(readyTrustedProxy.ready, true);

  // 2. Runtime HTTP tests for ip_independent vs trusted_proxy, owner visibility & audit recording
  const srv = await startSalesTestApp();
  const savedWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };

  try {
    // Seed a historical inquiry row with an existing source_ip_hash to confirm preservation
    await pool.query(
      `INSERT INTO sales_inquiries (
         environment, inquiry_type, first_name, last_name, business_email, company_name,
         requirements, contact_consent, marketing_consent, dedup_hash, source_ip_hash
       ) VALUES (
         'production', 'enterprise', 'Hist', 'Row', 'hist@example.invalid', 'Historical Co',
         'Preserved row', true, false, 'hist_dedup_6g12e5', 'preserved_legacy_ip_hash_abc'
       )`,
    );

    // Enable ip_independent in simulated production environment (with canonical Host)
    setInquiryEnvironmentForTests("production");
    setRateLimitEnvForTests({
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
      PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
      PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
    });

    // Submit 3 enterprise inquiries with the same email (succeeds) and 4th hits per-email ceiling (429)
    const makePayload = (email: string, company: string) => ({
      inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
      firstName: "Jane",
      lastName: "Owner",
      businessEmail: email,
      companyName: company,
      tenantCountLabel: "4-10 locations",
      requirements: "Multi-tenant enterprise scoping",
      contactConsent: true,
      marketingConsent: false,
    });

    for (let i = 1; i <= 3; i++) {
      const res = await postJsonWithHost(
        srv.port,
        "/api/public/inquiries",
        { host: "pricebook-calc.com", "x-forwarded-for": "203.0.113.55" },
        makePayload("throttle@example.invalid", `HVAC Co ${i}`),
      );
      assert.equal(res.status, 202, `Inquiry ${i} should succeed in ip_independent mode`);
    }

    // 4th submission for same email hits per-email limit (3 / 15m -> 429)
    const throttled = await postJsonWithHost(
      srv.port,
      "/api/public/inquiries",
      { host: "pricebook-calc.com", "x-forwarded-for": "198.51.100.99" },
      makePayload("throttle@example.invalid", "HVAC Co 4"),
    );
    assert.equal(throttled.status, 429);

    // Verify ZERO proxy degradation warnings were emitted under ip_independent mode
    assert.ok(
      !warnings.some((w) => w.includes("Client IP resolution degraded")),
      "ip_independent mode must never emit proxy degradation warnings",
    );

    // Verify new inquiries have source_ip_hash IS NULL, while historical row preserved its hash
    const { rows: newRows } = await pool.query<{ source_ip_hash: string | null }>(
      `SELECT source_ip_hash FROM sales_inquiries WHERE business_email = 'throttle@example.invalid'`,
    );
    assert.equal(newRows.length, 3);
    assert.ok(newRows.every((r) => r.source_ip_hash === null), "ip_independent mode must not persist source_ip_hash");

    const { rows: [histRow] } = await pool.query<{ source_ip_hash: string | null }>(
      `SELECT source_ip_hash FROM sales_inquiries WHERE dedup_hash = 'hist_dedup_6g12e5'`,
    );
    assert.equal(histRow.source_ip_hash, "preserved_legacy_ip_hash_abc");

    // Verify ZERO per-IP buckets were created (only 3 global buckets + 1 per-email bucket = 4 total rows)
    const { rows: bucketRows } = await pool.query<{ scope_key: string; hit_count: number }>(
      `SELECT scope_key, hit_count FROM public_inquiry_rate_limits WHERE environment = 'production'`,
    );
    assert.equal(bucketRows.length, 4, "Only 3 global buckets + 1 per-email bucket should exist (zero per-IP buckets)");

    // Owner-only visibility: canonical owner gets inquiryProtection; secondary super_admin gets null
    const ownerAvail = await fetch(`${srv.base}/api/platform-admin/waitlist/availability`, {
      headers: { "x-test-role": "owner" },
    });
    assert.equal(ownerAvail.status, 200);
    const ownerAvailJson = await ownerAvail.json();
    assert.equal(ownerAvailJson.inquiryProtection.effectiveMode, "ip_independent");
    assert.equal(ownerAvailJson.inquiryProtection.perIpProtectionActive, false);
    assert.equal(ownerAvailJson.inquiryProtection.readiness.ready, true);
    assert.equal(ownerAvailJson.inquiryProtection.capacity.globalAcceptance15m.used, 3);
    assert.equal(ownerAvailJson.inquiryProtection.capacity.activeThrottledEmailBuckets, 1);
    assert.ok(ownerAvailJson.inquiryProtection.sharedCapacityLimitation.includes("IP-independent"));
    // Verify no secret leaked into payload
    assert.ok(!JSON.stringify(ownerAvailJson).includes(VALID_PROD_SECRET));

    const secAvail = await fetch(`${srv.base}/api/platform-admin/waitlist/availability`, {
      headers: { "x-test-role": "super_admin" },
    });
    assert.equal(secAvail.status, 200);
    const secAvailJson = await secAvail.json();
    assert.equal(secAvailJson.inquiryProtection, null, "Secondary Super Admin must not receive owner-only inquiryProtection");

    // Owner opens production waitlist (now that Gate A is explicitly ready) -> audit records protection mode & thresholds
    const openProd = await fetch(`${srv.base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: srv.base,
        "x-platform-csrf": "csrf-6g12e5",
        "x-test-role": "owner",
      },
      body: JSON.stringify({
        publicWaitlistOpen: true,
        expectedEnvironment: "production",
        reason: "Phase 6G12E5 audit verification open",
        confirmChange: true,
        productionConfirmPhrase: "OPEN PRODUCTION PUBLIC WAITLIST",
      }),
    });
    assert.equal(openProd.status, 200);

    const { rows: [bAudit] } = await pool.query<{ after: any }>(
      `SELECT "after" FROM billing_audit_logs WHERE action = 'waitlist.availability_updated' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(bAudit.after.inquiryProtection.effectiveMode, "ip_independent");
    assert.equal(bAudit.after.inquiryProtection.perIpProtectionActive, false);
    assert.equal(bAudit.after.inquiryProtection.thresholds.globalAcceptanceMax15m, 30);

    const { rows: [pAudit] } = await pool.query<{ details: any }>(
      `SELECT details FROM platform_audit_logs WHERE action = 'waitlist_availability_updated' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(pAudit.details.inquiryProtection.effectiveMode, "ip_independent");
    assert.equal(pAudit.details.inquiryProtection.thresholds.globalAttemptMax15m, 150);

    // Owner closes production waitlist immediately (no phrase required)
    const closeProd = await fetch(`${srv.base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: srv.base,
        "x-platform-csrf": "csrf-6g12e5",
        "x-test-role": "owner",
      },
      body: JSON.stringify({
        publicWaitlistOpen: false,
        expectedEnvironment: "production",
        reason: "Immediate owner closure after test",
        confirmChange: true,
      }),
    });
    assert.equal(closeProd.status, 200);

    // Verify development summary remains completely isolated from production buckets
    const devSummary = await getInquiryProtectionSummary("development", {
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
      PUBLIC_INQUIRY_RATE_LIMIT_MODE: "trusted_proxy",
      PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "1",
    });
    assert.equal(devSummary.environment, "development");
    assert.equal(devSummary.effectiveMode, "trusted_proxy");
    assert.equal(devSummary.perIpProtectionActive, true);
    assert.equal(devSummary.capacity?.globalAcceptance15m.used, 0, "Development buckets must remain isolated from production");

    // Verify trusted_proxy mode still creates per-IP bucket & persists source_ip_hash
    setInquiryEnvironmentForTests("development");
    setRateLimitEnvForTests({
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: VALID_PROD_SECRET,
      PUBLIC_INQUIRY_RATE_LIMIT_MODE: "trusted_proxy",
      PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "1",
    });
    const devProxyRes = await fetch(`${srv.base}/api/public/inquiries`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.42",
      },
      body: JSON.stringify(makePayload("dev-proxy@example.invalid", "Dev Proxy Co")),
    });
    assert.equal(devProxyRes.status, 202);
    const { rows: [devProxyRow] } = await pool.query<{ source_ip_hash: string | null }>(
      `SELECT source_ip_hash FROM sales_inquiries WHERE business_email = 'dev-proxy@example.invalid'`,
    );
    assert.ok(devProxyRow.source_ip_hash && devProxyRow.source_ip_hash.length === 64, "trusted_proxy mode must preserve source_ip_hash");
  } finally {
    console.warn = savedWarn;
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
    await srv.close();
  }
});

test.after(async () => {
  await pool.end();
});
