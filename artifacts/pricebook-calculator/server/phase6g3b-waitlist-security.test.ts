import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import assert from "node:assert/strict";
import http from "node:http";
import {
  CANONICAL_PRODUCTION_PRICING_URL,
  buildCanonicalPricingInquiryUrl,
  isAlternateProductionOrigin,
  parseCanonicalPricingInquiryParams,
} from "../client/src/lib/canonicalPricingHost";
import http from "node:http";
import { readFileSync } from "node:fs";
import express from "express";
import { pool } from "./db";
import {
  ELIGIBLE_WAITLIST_CAMPAIGN_STATES,
  FOUNDING_PUBLIC_ACK_MESSAGE,
  PRODUCTION_WAITLIST_OPEN_PHRASE,
  PUBLIC_INQUIRY_MAX_BODY_BYTES,
  PUBLIC_WAITLIST_DISCLOSURE_VERSION,
  RateLimitConfigError,
  assessTrustedClientIp,
  csvSafeCell,
  evaluateFoundingWaitlistAvailability,
  evaluateProductionWaitlistReadiness,
  getRateLimitCleanupExecutionsForTests,
  getRateLimitConfig,
  isValidProductionRateLimitSecret,
  normalizeClientIpForRateLimit,
  normalizeFoundingStage,
  privacyHash,
  resetRateLimitCleanupStateForTests,
  resolveRateLimitHmacSecret,
  setDurableRateBucketOverrideForTests,
  setInquiryPersistenceFailureHookForTests,
  setRateLimitEnvForTests,
  validateCanonicalInquiryHost,
  privacyHash,
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  resolveRateLimitHmacSecret,
  resolveTrustedClientIp,
  setInquiryEnvironmentForTests,
  setInquiryNotificationHookForTests,
  setInquiryRateLimitClockForTests,
  setInquiryRateLimitConfigForTests,
} from "./salesInquiries";
import { marketingExportBody } from "./consentTestSupport";
import { FOUNDING_CAMPAIGN_KEY } from "@shared/billing";
import { buildProspectTimelineNewestFirst, getInternalNotesNewestFirst } from "@shared/prospectTimeline";
import { CAMPAIGN_LIFECYCLE_STATES, reserveFoundingMembership } from "./promotionalCampaigns";
import { initializeStripe, isStripeStartupWebhookMutationAuthorized, stripeRuntime } from "./stripeRuntime";

function createTestServer(opts: { trustProxy?: boolean | number } = {}) {
  const app = express();
  if (opts.trustProxy) {
    app.set("trust proxy", opts.trustProxy === true ? 1 : opts.trustProxy);
  }
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(
    express.json({
      limit: "25mb",
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  // Gracefully catch malformed JSON just like production error middleware
  app.use((err: any, _req: any, res: any, next: any) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ code: "invalid_json", message: "Malformed JSON request body." });
    }
    next(err);
  });
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    const fresh = req.headers["x-test-fresh"] !== "stale";
    req.session = { platformCsrf: "test-csrf-token" };
    req.auth = Object.assign(
      () => ({
        tokenType: "session_token",
        isAuthenticated: Boolean(role),
        userId: role ? "user_test_waitlist" : null,
        sessionId: role ? "sess_test_waitlist" : null,
        sessionClaims: fresh
          ? { fva: [1, -1], auth_time: Math.floor(Date.now() / 1000) - 30 }
          : { fva: [45, -1], auth_time: Math.floor(Date.now() / 1000) - 3600 },
      }),
      { [Symbol.for("@clerk/express.auth")]: true },
    );
    if (role === "owner") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Platform Owner", email: "owner@example.invalid", platformRole: "super_admin", appStatus: "active", isPlatformOwner: true };
    } else if (role === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Secondary SuperAdmin", email: "admin2@example.invalid", platformRole: "super_admin", appStatus: "active", isPlatformOwner: false };
    } else if (role === "customer") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Customer User", email: "cust@example.invalid", platformRole: "none", appStatus: "active", isPlatformOwner: false };
    } else {
      req.isAuthenticated = () => false;
    }
    next();
  });
  registerSalesInquiries(app);
  const server = http.createServer(app);
  return {
    app,
    server,
    async listen(): Promise<string> {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address() as any;
      return `http://127.0.0.1:${addr.port}`;
    },
    async close(): Promise<void> {
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function validFoundingPayload(overrides: Record<string, unknown> = {}) {
  return {
    inquiryType: "founding_customer", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
    firstName: "Taylor",
    lastName: "Brooks",
    businessEmail: "Taylor.Brooks@AcmeHVAC.example.invalid",
    companyName: "Acme HVAC Services",
    jobTitle: "Operations Director",
    tenantCountLabel: "2–3 locations",
    interestedPlanId: "growth",
    preferredInterval: "annual",
    additionalProTenants: 0,
    annualRevenueRange: "$2M–$10M",
    requirements: "Looking to standardize install and repair pricing across 3 branches.",
    contactConsent: true,
    marketingConsent: false,
    websiteTrap: "",
    ...overrides,
  };
}

async function resetWaitlistFixtures() {
  setInquiryEnvironmentForTests(null);
  setInquiryRateLimitClockForTests(null);
  setInquiryRateLimitConfigForTests(null);
  setInquiryNotificationHookForTests(null);
  await resetInquiryRateLimitsForTests();
  await pool.query("DELETE FROM sales_inquiry_audit");
  await pool.query("DELETE FROM sales_inquiries");
  await pool.query("DELETE FROM promotional_enrollments");
  await pool.query(
    `INSERT INTO billing_launch_state (id, public_registration_open, public_waitlist_open, customer_checkout_enabled, live_billing_enabled, production_enforcement_enabled)
     VALUES (1, false, false, false, false, false)
     ON CONFLICT (id) DO UPDATE SET
       public_registration_open = false,
       public_waitlist_open = false,
       customer_checkout_enabled = false,
       live_billing_enabled = false,
       production_enforcement_enabled = false`,
  );
  await pool.query(
    `UPDATE promotional_campaigns
        SET lifecycle_state = 'approved', waitlist_enabled = true
      WHERE campaign_key = $1`,
    [FOUNDING_CAMPAIGN_KEY],
  );
}

test("6G3B-01..07. Waitlist availability defaults, fail-closed, precedence, audit, and Enterprise/Partner independence", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  try {
    // 1. Waitlist closed by default
    const defAvail = await evaluateFoundingWaitlistAvailability();
    assert.equal(defAvail.configLoaded, true);
    assert.equal(defAvail.publicWaitlistOpen, false);
    assert.equal(defAvail.foundingWaitlistOpen, false);
    assert.deepEqual(defAvail.otherCommercialFlags, {
      publicRegistrationOpen: false,
      customerCheckoutEnabled: false,
      liveBillingEnabled: false,
      productionEnforcementEnabled: false,
    });

    // 4. Closed waitlist rejects Founding Customer submissions
    const closedRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload()),
    });
    assert.equal(closedRes.status, 403);
    assert.equal((await closedRes.json()).code, "waitlist_closed");

    // 7. Enterprise and Consultant Partner inquiries remain independent when Founding waitlist is closed
    const entRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Morgan",
        lastName: "Lee",
        businessEmail: "morgan@ent-group.example.invalid",
        companyName: "Enterprise Holdings LLC",
        tenantCountLabel: "11–25 locations",
        requirements: "Multi-brand enterprise pricing governance across 15 HVAC locations.",
      }),
    });
    assert.equal(entRes.status, 202);

    const partRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        inquiryType: "consultant_partner", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Casey",
        lastName: "Diaz",
        businessEmail: "casey@advisory.example.invalid",
        companyName: "Trade Margin Advisory",
        currentClientTenants: 4,
        requirements: "Consulting firm supporting 4 independent ServiceTitan plumbing contractors.",
      }),
    });
    assert.equal(partRes.status, 202);

    // 2. Missing waitlist configuration fails closed
    await pool.query("DELETE FROM billing_launch_state WHERE id = 1");
    const missingAvail = await evaluateFoundingWaitlistAvailability();
    assert.equal(missingAvail.configLoaded, false);
    assert.equal(missingAvail.foundingWaitlistOpen, false);
    const missingRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload()),
    });
    assert.equal(missingRes.status, 403);

    // Restore row and open public_waitlist_open via Super Admin API
    await resetWaitlistFixtures();

    // 22. Unauthorized admin requests rejected
    const unauthGet = await fetch(`${base}/api/platform-admin/waitlist/availability`);
    assert.equal(unauthGet.status, 401);
    const custPatch = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "customer", "x-platform-csrf": "test-csrf-token" },
      body: JSON.stringify({ publicWaitlistOpen: true, reason: "Unauthorized attempt" }),
    });
    assert.equal(custPatch.status, 403);
    const custInq = await fetch(`${base}/api/platform-admin/inquiries`, {
      headers: { "x-test-role": "customer" },
    });
    assert.equal(custInq.status, 403);

    // 3 & 23. Canonical Platform Owner opens public_waitlist_open -> audited, other 4 commercial flags remain false
    const openRes = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "origin": base,
        "x-test-role": "owner",
        "x-platform-csrf": "test-csrf-token",
      },
      body: JSON.stringify({
        publicWaitlistOpen: true,
        expectedEnvironment: "development",
        reason: "Authorized Phase 6G.3B verification toggle",
        confirmChange: true,
      }),
    });
    assert.equal(openRes.status, 200);
    const openBody = await openRes.json();
    assert.equal(openBody.availability.publicWaitlistOpen, true);
    assert.equal(openBody.availability.foundingWaitlistOpen, true);
    assert.deepEqual(openBody.availability.otherCommercialFlags, {
      publicRegistrationOpen: false,
      customerCheckoutEnabled: false,
      liveBillingEnabled: false,
      productionEnforcementEnabled: false,
    });

    const { rows: [auditRow] } = await pool.query(
      `SELECT action, reason, "before", "after", created_at FROM billing_audit_logs WHERE action = 'waitlist.availability_updated' ORDER BY id DESC LIMIT 1`,
    );
    assert.ok(auditRow, "Availability change must write an audit record");
    assert.equal(auditRow.before.publicWaitlistOpen, false);
    assert.equal(auditRow.after.publicWaitlistOpen, true);
    assert.equal(auditRow.reason, "Authorized Phase 6G.3B verification toggle");
    assert.ok(auditRow.created_at);

    // 5 & 32. Open waitlist accepts valid Founding Customer submission with enumeration-safe acknowledgment
    const okRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload()),
    });
    assert.equal(okRes.status, 202);
    const okBody = await okRes.json();
    assert.deepEqual(okBody, {
      accepted: true,
      message: FOUNDING_PUBLIC_ACK_MESSAGE,
    });
    assert.equal("inquiryId" in okBody, false, "Must never expose internal inquiryId");
    assert.equal("duplicate" in okBody, false, "Must never expose duplicate flag");
    assert.equal("status" in okBody, false, "Must never expose internal prospect status");

    const { rows: [stored] } = await pool.query(
      `SELECT business_email, contact_consent, marketing_consent, consent_recorded_at, disclosure_version, environment
         FROM sales_inquiries WHERE inquiry_type = 'founding_customer' LIMIT 1`,
    );
    assert.equal(stored.business_email, "taylor.brooks@acmehvac.example.invalid");
    assert.equal(stored.contact_consent, true);
    assert.equal(stored.marketing_consent, false);
    assert.ok(stored.consent_recorded_at);
    assert.equal(stored.disclosure_version, PUBLIC_WAITLIST_DISCLOSURE_VERSION);
    assert.equal(stored.environment, "development");

    // 6. Campaign-specific closure prevents Founding Customer submissions even when global public_waitlist_open is true
    await pool.query(
      `UPDATE promotional_campaigns SET waitlist_enabled = false WHERE campaign_key = $1`,
      [FOUNDING_CAMPAIGN_KEY],
    );
    const campClosedRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "other@acmehvac.example.invalid" })),
    });
    assert.equal(campClosedRes.status, 403);
    assert.equal((await campClosedRes.json()).code, "waitlist_closed");
  } finally {
    await srv.close();
  }
});

test("6G3B-08..13. Input validation, consent, size limits, malformed JSON, XSS, and mass-assignment protection", async () => {
  await resetWaitlistFixtures();
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");
  setInquiryRateLimitConfigForTests({ maxPerIp: 50, maxPerEmail: 50, windowSeconds: 900 });

  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  try {
    // 8. Invalid inquiry type rejected
    const badType = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ inquiryType: "free_enterprise_backdoor" })),
    });
    assert.equal(badType.status, 400);
    assert.equal((await badType.json()).code, "invalid_inquiry_type");

    // 9. Invalid emails rejected
    for (const badEmail of ["not-an-email", "a@b", "bad<script>@example.com", "user@domain..com", "a\r\nb@example.com"]) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: badEmail })),
      });
      assert.equal(r.status, 400, `Expected 400 for invalid email '${badEmail}'`);
    }

    // 10. Missing required contact consent rejected
    const noConsent = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ contactConsent: false })),
    });
    assert.equal(noConsent.status, 400);

    // 11. Oversized request (> 16 KB) rejected with 413 & unsupported content-type rejected with 415
    const bigRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ requirements: "A".repeat(20_000) })),
    });
    assert.equal(bigRes.status, 413);
    assert.equal((await bigRes.json()).code, "payload_too_large");

    const badCt = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(badCt.status, 415);

    // 12. Malformed JSON, array body, and XSS script payloads rejected
    const badJson = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });
    assert.equal(badJson.status, 400);

    const arrBody = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([validFoundingPayload()]),
    });
    assert.equal(arrBody.status, 400);

    const xssRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ companyName: "<script>alert(1)</script> HVAC" })),
    });
    assert.equal(xssRes.status, 400);

    // 13 & 19. Protected-field mass assignment & environment override rejected
    const protectedPayloads = [
      { status: "won" },
      { qualificationStatus: "qualified" },
      { environment: "production" },
      { campaignId: 999 },
      { internalNotes: "Injected admin note" },
      { promotionalAllocation: true },
      { linkedWorkspaceId: 1 },
    ];
    for (const extra of protectedPayloads) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validFoundingPayload(extra)),
      });
      assert.equal(r.status, 400, `Expected 400 for protected field ${Object.keys(extra)[0]}`);
      assert.equal((await r.json()).code, "protected_field_rejected");
    }
  } finally {
    await srv.close();
  }
});

test("6G3B-14..15. Enumeration-safe duplicates, concurrent duplicate safety, and non-merging legitimate cases", async () => {
  await resetWaitlistFixtures();
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");
  setInquiryRateLimitConfigForTests({ maxPerIp: 50, maxPerEmail: 50, windowSeconds: 900 });

  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  try {
    // 14. First submission + duplicate submission return identical enumeration-safe response
    const first = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload()),
    });
    assert.equal(first.status, 202);
    const firstBody = await first.json();

    // Mark record as reviewed/qualified with internal notes to verify duplicate NEVER overwrites it
    await pool.query(
      `UPDATE sales_inquiries SET status = 'qualified', internal_notes = 'Reviewed by owner' WHERE business_email = 'taylor.brooks@acmehvac.example.invalid'`,
    );

    const dup = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ firstName: "Overwritten", requirements: "Attempt to overwrite" })),
    });
    assert.equal(dup.status, 202);
    const dupBody = await dup.json();
    assert.deepEqual(dupBody, firstBody, "New and duplicate submissions must return identical public acknowledgments");

    const { rows: [preserved] } = await pool.query(
      `SELECT first_name, status, internal_notes, duplicate_submission_count
         FROM sales_inquiries WHERE business_email = 'taylor.brooks@acmehvac.example.invalid'`,
    );
    assert.equal(preserved.first_name, "Taylor", "Duplicate must not overwrite existing prospect name");
    assert.equal(preserved.status, "qualified", "Duplicate must not overwrite reviewed status");
    assert.equal(preserved.internal_notes, "Reviewed by owner", "Duplicate must not overwrite internal notes");
    assert.equal(preserved.duplicate_submission_count, 1);

    // Distinct legitimate cases are NOT merged:
    // (a) Second employee at same organization
    const emp2 = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ firstName: "Jordan", businessEmail: "jordan@acmehvac.example.invalid" })),
    });
    assert.equal(emp2.status, 202);

    // (b) Two distinct companies using personal gmail.com domain are NOT merged by domain
    const gmail1 = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "owner1@gmail.com", companyName: "Northside Plumbing" })),
    });
    const gmail2 = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "owner2@gmail.com", companyName: "Southside Heating" })),
    });
    assert.equal(gmail1.status, 202);
    assert.equal(gmail2.status, 202);

    // (c) Same contact submitting a distinct inquiry type (Enterprise) is preserved separately
    const entSame = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Taylor",
        lastName: "Brooks",
        businessEmail: "taylor.brooks@acmehvac.example.invalid",
        companyName: "Acme HVAC Services",
        tenantCountLabel: "11–25 locations",
        requirements: "Also exploring Enterprise multi-brand deployment.",
      }),
    });
    assert.equal(entSame.status, 202);

    const { rows: [cnt] } = await pool.query(`SELECT COUNT(*)::int AS c FROM sales_inquiries`);
    assert.equal(cnt.c, 5, "All 5 distinct legitimate records must be preserved separately");

    // 15. Concurrent duplicate submissions (5 parallel requests) -> exactly 1 row, 0 DB errors
    const racePayload = validFoundingPayload({
      businessEmail: "race@concurrent-hvac.example.invalid",
      companyName: "Concurrent HVAC Co",
    });
    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${base}/api/public/inquiries`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(racePayload),
        }),
      ),
    );
    for (const r of raceResponses) {
      assert.equal(r.status, 202);
      const b = await r.json();
      assert.deepEqual(b, { accepted: true, message: FOUNDING_PUBLIC_ACK_MESSAGE });
    }
    const { rows: raceRows } = await pool.query(
      `SELECT id, duplicate_submission_count FROM sales_inquiries WHERE business_email = 'race@concurrent-hvac.example.invalid'`,
    );
    assert.equal(raceRows.length, 1);
    assert.equal(raceRows[0].duplicate_submission_count, 4);
  } finally {
    await srv.close();
  }
});

test("6G3B-16..18. Durable multi-instance rate limiting, window expiration, and spoofed X-Forwarded-For resistance", async () => {
  await resetWaitlistFixtures();
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");

  let fakeNow = Date.UTC(2026, 3, 15, 12, 0, 0);
  setInquiryRateLimitClockForTests(() => fakeNow);
  setInquiryRateLimitConfigForTests({ windowSeconds: 60, maxPerIp: 3, maxPerEmail: 10 });

  // Two completely independent Express app instances sharing PostgreSQL
  const srvA = createTestServer({ trustProxy: true });
  const srvB = createTestServer({ trustProxy: true });
  const baseA = await srvA.listen();
  const baseB = await srvB.listen();

  try {
    // 16 & 18. Send 2 requests to Instance A and 1 to Instance B with DIFFERENT spoofed leftmost X-Forwarded-For headers
    // Express trust proxy=1 trusts only the rightmost hop (203.0.113.42), ignoring attacker-prepended IPs
    for (let i = 0; i < 3; i++) {
      const targetBase = i < 2 ? baseA : baseB;
      const r = await fetch(`${targetBase}/api/public/inquiries`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.42`,
        },
        body: JSON.stringify(validFoundingPayload({ businessEmail: `rl-${i}@example.invalid`, companyName: `Co ${i}` })),
      });
      assert.equal(r.status, 202, `Request ${i + 1} within limit should succeed`);
    }

    // 4th request to Instance B with yet another spoofed leftmost XFF must be rate-limited (429)
    const blocked = await fetch(`${baseB}/api/public/inquiries`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "192.0.2.99, 203.0.113.42",
      },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "rl-blocked@example.invalid", companyName: "Co Blocked" })),
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.code, "rate_limited");
    assert.equal("inquiryId" in blockedBody, false);

    // Verify raw IP address is NEVER stored in public_inquiry_rate_limits
    const { rows: rlRows } = await pool.query(`SELECT scope_key FROM public_inquiry_rate_limits`);
    assert.ok(rlRows.length >= 1);
    for (const row of rlRows) {
      assert.equal(row.scope_key.includes("203.0.113.42"), false, "Raw IP must never be persisted");
      assert.match(row.scope_key, /^[a-f0-9]{64}$/, "Rate limit key must be a SHA-256 HMAC digest");
    }

    // 17. Advance clock past the 60-second expiration window -> submission succeeds and expired buckets pruned
    fakeNow += 61_000;
    const afterExpiry = await fetch(`${baseA}/api/public/inquiries`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.42",
      },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "rl-after@example.invalid", companyName: "Co After" })),
    });
    assert.equal(afterExpiry.status, 202);

    const { rows: [expiredRemaining] } = await pool.query(
      `SELECT COUNT(*)::int AS c FROM public_inquiry_rate_limits WHERE expires_at <= $1`,
      [new Date(fakeNow)],
    );
    assert.equal(expiredRemaining.c, 0, "Expired rate-limit records must be pruned");
  } finally {
    setInquiryRateLimitClockForTests(null);
    setInquiryRateLimitConfigForTests(null);
    await srvA.close();
    await srvB.close();
  }
});

function postWithExactHost(
  baseUrl: string,
  path: string,
  hostHeader: string,
  bodyObj: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  const u = new URL(baseUrl);
  const payload = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path,
        method: "POST",
        headers: {
          Host: hostHeader,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...extraHeaders,
        },
      },
      (res) => {
        let chunks = "";
        res.on("data", (d) => (chunks += d));
        res.on("end", () => {
          let parsed: any = null;
          try {
            parsed = JSON.parse(chunks);
          } catch {}
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

test("6G3B-20..21. Development and production environment isolation & environment-scoped admin queries", async () => {
  await resetWaitlistFixtures();
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");
  setInquiryRateLimitConfigForTests({ maxPerIp: 50, maxPerEmail: 50, windowSeconds: 900 });

  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  try {
    // Submit same contact in development
    setInquiryEnvironmentForTests("development");
    const devRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "shared@iso-hvac.example.invalid", companyName: "Iso HVAC" })),
    });
    assert.equal(devRes.status, 202);

    // Submit same contact in production (canonical host + dedicated 256-bit secret) -> must NOT collide with development row
    setInquiryEnvironmentForTests("production");
    // Production accepts Founding Customer requests only while readiness is verified (Phase 6G.12F.6A.2C).
    setRateLimitEnvForTests({
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "1",
      PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
    });
    const prodRes = await postWithExactHost(
      base,
      "/api/public/inquiries",
      "pricebook-calc.com",
      validFoundingPayload({ businessEmail: "shared@iso-hvac.example.invalid", companyName: "Iso HVAC" }),
    );
    assert.equal(prodRes.status, 202);
    setRateLimitEnvForTests(null);

    // Admin query in production sees ONLY production row
    const prodAdminRes = await fetch(`${base}/api/platform-admin/inquiries`, {
      headers: { "x-test-role": "super_admin" },
    });
    assert.equal(prodAdminRes.status, 200);
    const prodAdmin = await prodAdminRes.json();
    assert.equal(prodAdmin.environment, "production");
    assert.equal(prodAdmin.counts.total, 1);
    assert.equal(prodAdmin.inquiries.length, 1);
    assert.equal(prodAdmin.inquiries[0].environment, "production");
    const prodId = prodAdmin.inquiries[0].id;

    // Switch back to development -> admin sees ONLY development row and CANNOT patch production row ID
    setInquiryEnvironmentForTests("development");
    const devAdminRes = await fetch(`${base}/api/platform-admin/inquiries`, {
      headers: { "x-test-role": "super_admin" },
    });
    const devAdmin = await devAdminRes.json();
    assert.equal(devAdmin.environment, "development");
    assert.equal(devAdmin.counts.total, 1);
    assert.equal(devAdmin.inquiries[0].environment, "development");
    assert.notEqual(devAdmin.inquiries[0].id, prodId);

    const crossEnvPatch = await fetch(`${base}/api/platform-admin/inquiries/${prodId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: base,
        "x-platform-csrf": "test-csrf-token",
        "x-test-role": "super_admin",
      },
      body: JSON.stringify({ acquisitionStage: "under_review" }),
    });
    assert.equal(crossEnvPatch.status, 404, "Admin PATCH in development must not access production inquiry ID");
  } finally {
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});

test("6G3B-24..31. Zero prohibited side effects, >25 waitlist capacity, and preserved 25th/26th allocation ceiling", async () => {
  await resetWaitlistFixtures();
  await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");
  setInquiryRateLimitConfigForTests({ maxPerIp: 100, maxPerEmail: 100, windowSeconds: 900 });

  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  try {
    const beforeCounts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM users) AS users,
        (SELECT COUNT(*)::int FROM workspaces) AS workspaces,
        (SELECT COUNT(*)::int FROM tenants) AS tenants,
        (SELECT COUNT(*)::int FROM promotional_enrollments) AS enrollments,
        (SELECT COUNT(*)::int FROM billing_workspace_subscriptions) AS subs,
        (SELECT COUNT(*)::int FROM notification_outbox WHERE state IN ('accepted', 'delivered')) AS real_emails
    `);

    // 30. Submit 28 legitimate prospective organizations (> 25) to prove waitlist is NOT capped at 25
    for (let i = 1; i <= 28; i++) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          validFoundingPayload({
            firstName: `Owner${i}`,
            lastName: "Contractor",
            businessEmail: `org${i}@contractor${i}.example.invalid`,
            companyName: `Contractor Co ${i}`,
          }),
        ),
      });
      assert.equal(r.status, 202, `Waitlist submission #${i} must succeed`);
    }

    const { rows: [wlCount] } = await pool.query(
      `SELECT COUNT(*)::int AS c FROM sales_inquiries WHERE inquiry_type = 'founding_customer'`,
    );
    assert.equal(wlCount.c, 28, "Waitlist must accept more than 25 legitimate prospective organizations");

    // 24..29. Verify ZERO prohibited side effects occurred
    const afterCounts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM users) AS users,
        (SELECT COUNT(*)::int FROM workspaces) AS workspaces,
        (SELECT COUNT(*)::int FROM tenants) AS tenants,
        (SELECT COUNT(*)::int FROM promotional_enrollments) AS enrollments,
        (SELECT COUNT(*)::int FROM billing_workspace_subscriptions) AS subs,
        (SELECT COUNT(*)::int FROM notification_outbox WHERE state IN ('accepted', 'delivered')) AS real_emails
    `);
    assert.deepEqual(afterCounts.rows[0], beforeCounts.rows[0], "Waitlist submissions must not create users, workspaces, tenants, allocations, subscriptions, or send real emails");
    assert.equal(process.env.EMAIL_DELIVERY_MODE, "suppressed");

    // 31. Verify existing 25th/26th promotional allocation boundary remains strictly enforced
    const { rows: [camp] } = await pool.query(
      `SELECT id FROM promotional_campaigns WHERE campaign_key = $1`,
      [FOUNDING_CAMPAIGN_KEY],
    );
    const { rows: [ver] } = await pool.query(
      `SELECT id FROM promotional_campaign_versions WHERE campaign_id = $1 AND state = 'approved' ORDER BY version_number DESC LIMIT 1`,
      [camp.id],
    );
    for (let i = 1; i <= 24; i++) {
      await pool.query(
        `INSERT INTO promotional_enrollments (campaign_id, campaign_version_id, organization_key, state, plan_id, billing_interval)
         VALUES ($1, $2, $3, 'redeemed', 'growth', 'annual')`,
        [camp.id, ver.id, `boundary-org-${i}`],
      );
    }

    const slot25 = await reserveFoundingMembership({
      organizationKey: "boundary-org-25",
      planId: "growth",
      billingInterval: "annual",
    });
    assert.equal(slot25.reserved, true, "25th qualifying organization must succeed");
    assert.equal(slot25.remainingCapacity, 0);

    const slot26 = await reserveFoundingMembership({
      organizationKey: "boundary-org-26",
      planId: "growth",
      billingInterval: "annual",
    });
    assert.equal(slot26.reserved, false, "26th qualifying organization must be rejected");
    assert.equal(slot26.code, "campaign_capacity_exhausted");
    assert.equal(slot26.remainingCapacity, 0);
  } finally {
    await srv.close();
  }
});

test("6G3B-33. Forward migration 0011 is idempotent and upgrades prior schema while preserving existing rows", async () => {
  const schemaName = `p6g3b_mig_${process.pid}`;
  const sql0008 = readFileSync(new URL("../migrations/0008_phase6_sales_inquiries_and_managed_item_lifecycle.sql", import.meta.url), "utf8");
  const sql0009 = readFileSync(new URL("../migrations/0009_phase6b_founding_campaigns_and_waitlist.sql", import.meta.url), "utf8");
  const sql0011 = readFileSync(new URL("../migrations/0011_phase6g3b_secure_public_waitlist.sql", import.meta.url), "utf8");

  const client = await pool.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}`);

    // Minimal prerequisite tables matching prior schema before 0011
    await client.query(`
      CREATE TABLE users (id serial PRIMARY KEY);
      CREATE TABLE workspaces (id serial PRIMARY KEY);
      CREATE TABLE managed_pricebook_items (id serial PRIMARY KEY, workspace_id integer, tenant_id integer, status text);
      CREATE TABLE billing_launch_state (
        id integer PRIMARY KEY,
        public_registration_open boolean NOT NULL DEFAULT false,
        customer_checkout_enabled boolean NOT NULL DEFAULT false,
        live_billing_enabled boolean NOT NULL DEFAULT false,
        production_enforcement_enabled boolean NOT NULL DEFAULT false
      );
      INSERT INTO billing_launch_state (id) VALUES (1);
    `);
    await client.query(sql0008);
    await client.query(sql0009);

    // Seed a pre-existing inquiry row prior to 0011
    await client.query(`
      INSERT INTO sales_inquiries (inquiry_type, status, first_name, last_name, business_email, company_name, requirements, dedup_hash)
      VALUES ('enterprise', 'qualified', 'Legacy', 'Lead', 'legacy@example.invalid', 'Legacy Corp', 'Prior record must survive', 'legacy-hash-1')
    `);

    // Apply 0011 twice to prove forward upgrade + repeatability
    await client.query(sql0011);
    await client.query(sql0011);

    const { rows: [launch] } = await client.query(`SELECT public_waitlist_open FROM billing_launch_state WHERE id = 1`);
    assert.equal(launch.public_waitlist_open, false, "public_waitlist_open must default closed");

    const { rows: [preserved] } = await client.query(`SELECT first_name, status, environment, marketing_consent FROM sales_inquiries WHERE dedup_hash = 'legacy-hash-1'`);
    assert.equal(preserved.first_name, "Legacy");
    assert.equal(preserved.status, "qualified");
    assert.equal(preserved.environment, "development");
    assert.equal(preserved.marketing_consent, false);

    const { rows: [rlTbl] } = await client.query(
      `SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'public_inquiry_rate_limits'`,
      [schemaName],
    );
    assert.equal(rlTbl.c, 1);
  } finally {
    await client.query(`SET search_path TO public`).catch(() => {});
    await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    client.release();
  }
});

test("6G3B.1-34. Trusted proxy IP resolution enforces private/loopback peer verification, hop count, and IPv4-mapped IPv6 normalization", () => {
  const mkReq = (remoteAddress: string, xff?: string, trustProxy: boolean | number = 1) =>
    ({
      headers: xff !== undefined ? { "x-forwarded-for": xff } : {},
      socket: { remoteAddress },
      app: { get: (k: string) => (k === "trust proxy" ? trustProxy : undefined) },
    }) as any;

  // Behind 1 trusted loopback/private proxy: rightmost valid IP wins, attacker-prepended leftmost ignored
  assert.equal(
    resolveTrustedClientIp(mkReq("127.0.0.1", "198.51.100.1, 203.0.113.42", 1)),
    "203.0.113.42",
  );
  assert.equal(
    resolveTrustedClientIp(mkReq("10.0.0.5", "198.51.100.1, 203.0.113.42", 1)),
    "203.0.113.42",
  );

  // Behind 2 trusted proxy hops: selects 2nd from right
  assert.equal(
    resolveTrustedClientIp(mkReq("10.0.0.5", "192.0.2.9, 203.0.113.77, 198.51.100.20", 2), 2),
    "203.0.113.77",
  );

  // Direct public socket peer bypassing proxy: X-Forwarded-For MUST be ignored
  assert.equal(
    resolveTrustedClientIp(mkReq("198.51.100.88", "203.0.113.99", 1)),
    "198.51.100.88",
  );

  // trust proxy disabled or hops=0: always uses direct socket IP
  assert.equal(
    resolveTrustedClientIp(mkReq("127.0.0.1", "203.0.113.99", false)),
    "127.0.0.1",
  );
  assert.equal(
    resolveTrustedClientIp(mkReq("127.0.0.1", "203.0.113.99", 1), 0),
    "127.0.0.1",
  );

  // IPv4-mapped IPv6 normalization
  assert.equal(
    resolveTrustedClientIp(mkReq("::ffff:127.0.0.1", "::ffff:203.0.113.55", 1)),
    "203.0.113.55",
  );
});

test("6G3B.1-35. Malformed rate-limit config and missing/weak HMAC secret fail closed with HTTP 503", async () => {
  await resetWaitlistFixtures();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1`);

  // Unit validation of bounded config
  assert.throws(
    () => getRateLimitConfig({ PUBLIC_INQUIRY_RATE_MAX_PER_IP: "abc" } as any),
    RateLimitConfigError,
  );
  assert.throws(
    () => getRateLimitConfig({ PUBLIC_INQUIRY_RATE_MAX_PER_IP: "0" } as any),
    RateLimitConfigError,
  );
  assert.throws(
    () => getRateLimitConfig({ PUBLIC_INQUIRY_RATE_MAX_PER_IP: "999" } as any),
    RateLimitConfigError,
  );
  assert.throws(
    () => getRateLimitConfig({ PUBLIC_INQUIRY_RATE_WINDOW_SECONDS: "10" } as any),
    RateLimitConfigError,
  );
  assert.throws(
    () => getRateLimitConfig({ PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "-1" } as any),
    RateLimitConfigError,
  );

  // HMAC secret fail-closed + rotation determinism
  assert.throws(() => resolveRateLimitHmacSecret({} as any), RateLimitConfigError);
  assert.throws(
    () => resolveRateLimitHmacSecret({ SESSION_SECRET: "too-short" } as any),
    RateLimitConfigError,
  );
  const h1 = privacyHash("ip", "203.0.113.10", {
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "dedicated-rate-secret-0123456789",
  } as any);
  const h2 = privacyHash("ip", "203.0.113.10", {
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "dedicated-rate-secret-0123456789",
  } as any);
  const hRotated = privacyHash("ip", "203.0.113.10", {
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "rotated-rate-secret-9876543210",
  } as any);
  assert.equal(h1, h2, "Same secret produces consistent cross-instance HMAC digests");
  assert.notEqual(h1, hRotated, "Rotating secret produces distinct HMAC digests");
  assert.equal(h1.includes("203.0.113.10"), false, "Raw IP must never appear in digest");

  // Live HTTP fail-closed verification when rate-limit env is malformed
  const srv = createTestServer({ trustProxy: 1 });
  const baseUrl = await srv.listen();
  const prevMaxIp = process.env.PUBLIC_INQUIRY_RATE_MAX_PER_IP;
  try {
    process.env.PUBLIC_INQUIRY_RATE_MAX_PER_IP = "not-a-number";
    setInquiryRateLimitConfigForTests(null);
    const res = await fetch(`${baseUrl}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.20" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "failclosed@example.invalid" })),
    });
    assert.equal(res.status, 503, "Malformed rate-limit config must fail closed with 503");
    const body = await res.json();
    assert.equal(body.code, "inquiry_rate_limit_misconfigured");
    const { rows: [cnt] } = await pool.query(`SELECT COUNT(*)::int AS c FROM sales_inquiries`);
    assert.equal(cnt.c, 0, "Fail-closed misconfiguration must not persist inquiries");
  } finally {
    if (prevMaxIp === undefined) delete process.env.PUBLIC_INQUIRY_RATE_MAX_PER_IP;
    else process.env.PUBLIC_INQUIRY_RATE_MAX_PER_IP = prevMaxIp;
    await srv.close();
  }
});

test("6G3B.1-36. Campaign availability uses explicit allowlist and stays independent of promotional allocation capacity", async () => {
  await resetWaitlistFixtures();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1`);

  const allowed = new Set<string>(ELIGIBLE_WAITLIST_CAMPAIGN_STATES);
  for (const state of [...CAMPAIGN_LIFECYCLE_STATES, "rejected", "retired"]) {
    await pool.query(
      `UPDATE promotional_campaigns SET lifecycle_state = $1, waitlist_enabled = true WHERE campaign_key = $2`,
      [state, FOUNDING_CAMPAIGN_KEY],
    );
    const avail = await evaluateFoundingWaitlistAvailability();
    assert.equal(
      avail.foundingWaitlistOpen,
      allowed.has(state),
      `Lifecycle state '${state}' eligibility must equal ${allowed.has(state)}`,
    );
  }

  // Restore approved state and verify waitlist remains open even when capacity is 0
  await pool.query(
    `UPDATE promotional_campaigns SET lifecycle_state = 'approved', max_qualifying_orgs = 0, waitlist_enabled = true WHERE campaign_key = $1`,
    [FOUNDING_CAMPAIGN_KEY],
  );
  const availZeroCap = await evaluateFoundingWaitlistAvailability();
  assert.equal(availZeroCap.foundingWaitlistOpen, true, "Waitlist availability must be independent of allocation capacity");
  await pool.query(
    `UPDATE promotional_campaigns SET max_qualifying_orgs = 25 WHERE campaign_key = $1`,
    [FOUNDING_CAMPAIGN_KEY],
  );
});

test("6G3B.1-37. Pre-parser HTTP middleware enforces 16 KB stream limit, Content-Type, and malformed JSON before global parser", async () => {
  await resetWaitlistFixtures();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1`);
  const srv = createTestServer({ trustProxy: 1 });
  const baseUrl = await srv.listen();
  try {
    // Chunked transfer (no Content-Length) exceeding 16 KB must be aborted with 413 at middleware boundary
    const oversizedChunked = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const url = new URL(`${baseUrl}/api/public/inquiries`);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) });
            } catch {
              resolve({ status: res.statusCode ?? 0, body: data });
            }
          });
        },
      );
      req.on("error", (err: any) => {
        // ECONNRESET/EPIPE can occur if server aborts oversized stream after writing 413
        if (err?.code === "ECONNRESET" || err?.code === "EPIPE") return;
        reject(err);
      });
      const pad = "a".repeat(PUBLIC_INQUIRY_MAX_BODY_BYTES + 2048);
      req.write(`{"inquiryType":"founding_customer","requirements":"`);
      req.write(pad);
      req.end(`"}`);
    });
    assert.equal(oversizedChunked.status, 413, "Chunked body >16 KB must be rejected with 413 before full parse");
    assert.equal(oversizedChunked.body.code, "payload_too_large");

    // Malformed JSON rejected with 400 at middleware boundary
    const malformed = await fetch(`${baseUrl}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    assert.equal(malformed.status, 400);
    const malformedBody = await malformed.json();
    assert.equal(malformedBody.code, "invalid_inquiry");

    // Non-JSON Content-Type rejected with 415 at middleware boundary
    const wrongType = await fetch(`${baseUrl}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "plain text",
    });
    assert.equal(wrongType.status, 415);
  } finally {
    await srv.close();
  }
});

test("6G3B.1-38. Stripe startup performs zero external webhook mutations by default and only mutates when explicitly authorized", async () => {
  assert.equal(isStripeStartupWebhookMutationAuthorized({} as any), false);
  assert.equal(isStripeStartupWebhookMutationAuthorized({ STRIPE_ALLOW_STARTUP_WEBHOOK_MUTATIONS: "false" } as any), false);
  assert.equal(isStripeStartupWebhookMutationAuthorized({ STRIPE_ALLOW_STARTUP_WEBHOOK_MUTATIONS: "true" } as any), true);

  const prev = { ...stripeRuntime };
  let findOrCreateCalls = 0;
  let updateCalls = 0;
  let delCalls = 0;
  let backfillCalls = 0;
  let migrateCalls = 0;

  const mockSync = {
    findOrCreateManagedWebhook: async () => {
      findOrCreateCalls++;
      return { id: "we_mock_1", url: "https://example.invalid/api/stripe/webhook", api_version: "2025-03-31.basil" };
    },
    syncBackfill: async () => {
      backfillCalls++;
    },
    stripe: {
      webhookEndpoints: {
        update: async () => {
          updateCalls++;
        },
        del: async () => {
          delCalls++;
        },
      },
    },
  } as any;

  try {
    // 1. Default startup (even with STRIPE_TEST_WEBHOOK_TUNNEL_ORIGIN set!) must perform ZERO external webhook mutations
    await initializeStripe({
      env: {
        DATABASE_URL: process.env.DATABASE_URL,
        REPLIT_DEV_DOMAIN: "example.invalid",
        STRIPE_TEST_WEBHOOK_TUNNEL_ORIGIN: "https://example.trycloudflare.com",
      } as any,
      assertExternal: () => {},
      assertSafeDb: () => {},
      runMigrationsFn: async () => {
        migrateCalls++;
      },
      getStripeSyncFn: async () => mockSync,
      queryLocalManagedWebhook: async () => ({ id: "we_existing", url: "https://example.invalid/api/stripe/webhook" }),
    });

    assert.equal(findOrCreateCalls, 0, "Default startup must NOT call findOrCreateManagedWebhook");
    assert.equal(updateCalls, 0, "Default startup must NOT call webhookEndpoints.update");
    assert.equal(delCalls, 0, "Default startup must NOT call webhookEndpoints.del");
    assert.equal(backfillCalls, 0, "Default startup must NOT run syncBackfill");
    assert.equal(migrateCalls, 0, "Default startup must NOT run stripe-replit-sync migrations");
    assert.equal(stripeRuntime.connected, true);
    assert.equal(stripeRuntime.webhookReady, true);
    assert.equal(stripeRuntime.startupMutationsEnabled, false);

    // 2. Explicit opt-in STRIPE_ALLOW_STARTUP_WEBHOOK_MUTATIONS=true authorizes managed webhook sync
    await initializeStripe({
      env: {
        DATABASE_URL: process.env.DATABASE_URL,
        REPLIT_DEV_DOMAIN: "example.invalid",
        STRIPE_ALLOW_STARTUP_WEBHOOK_MUTATIONS: "true",
      } as any,
      assertExternal: () => {},
      assertSafeDb: () => {},
      runMigrationsFn: async () => {
        migrateCalls++;
      },
      getStripeSyncFn: async () => mockSync,
      queryLocalManagedWebhook: async () => null,
    });

    assert.equal(migrateCalls, 1);
    assert.equal(findOrCreateCalls, 1);
    assert.equal(backfillCalls, 1);
    assert.equal(stripeRuntime.startupMutationsEnabled, true);
    assert.equal(stripeRuntime.syncReady, true);
  } finally {
    Object.assign(stripeRuntime, prev);
  }
});

test("Phase 6G.10A: Waitlist availability enforces canonical owner, CSRF, recent sign-in, env check, idempotency, and atomic dual audit", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  const validOpenBody = {
    publicWaitlistOpen: true,
    expectedEnvironment: "development",
    reason: "Phase 6G.10A canonical owner waitlist open verification",
    confirmChange: true,
  };
  const validCloseBody = {
    publicWaitlistOpen: false,
    expectedEnvironment: "development",
    reason: "Phase 6G.10A canonical owner waitlist close verification",
    confirmChange: true,
  };

  try {
    const { rows: [beforeCounts] } = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM billing_audit_logs WHERE action = 'waitlist.availability_updated') AS bill_audits,
        (SELECT count(*)::int FROM platform_audit_logs WHERE action = 'waitlist_availability_updated') AS plat_audits
    `);

    // 1. Secondary Super Admin retains read-only visibility (GET 200, canManageWaitlistAvailability=false)
    const secGet = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      headers: { "x-test-role": "super_admin" },
    });
    assert.equal(secGet.status, 200);
    assert.equal((await secGet.json()).canManageWaitlistAvailability, false);

    const ownerGet = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      headers: { "x-test-role": "owner" },
    });
    assert.equal(ownerGet.status, 200);
    assert.equal((await ownerGet.json()).canManageWaitlistAvailability, true);

    // 2. Unauthenticated, customer, and non-owner super_admin PATCH requests rejected
    const rUnauth = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rUnauth.status, 401);

    const rCust = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "customer" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rCust.status, 403);
    assert.equal((await rCust.json()).code, "platform_owner_required");

    const rSec = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "super_admin" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rSec.status, 403);
    assert.equal((await rSec.json()).code, "platform_owner_required");

    // 3. Invalid CSRF rejected (403 csrf_invalid)
    const rBadCsrf = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "wrong-csrf", "x-test-role": "owner" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rBadCsrf.status, 403);
    assert.equal((await rBadCsrf.json()).code, "csrf_invalid");

    // 4. Stale sign-in rejected (403 reauthentication_required)
    const rStale = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "owner", "x-test-fresh": "stale" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rStale.status, 403);
    assert.equal((await rStale.json()).code, "reauthentication_required");

    // 5. Wrong target environment rejected (400 environment_mismatch)
    const rWrongEnv = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "owner" },
      body: JSON.stringify({ ...validOpenBody, expectedEnvironment: "production" }),
    });
    assert.equal(rWrongEnv.status, 400);
    assert.equal((await rWrongEnv.json()).code, "environment_mismatch");

    // 6. Missing explicit confirmation rejected (400)
    const rNoConfirm = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "owner" },
      body: JSON.stringify({ publicWaitlistOpen: true, expectedEnvironment: "development", reason: "Missing confirm" }),
    });
    assert.equal(rNoConfirm.status, 400);

    // 7. Valid canonical owner open succeeds and writes BOTH billing_audit_logs & platform_audit_logs atomically
    const rOpen = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "owner" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rOpen.status, 200);
    const openData = await rOpen.json();
    assert.equal(openData.unchanged, false);
    assert.equal(openData.availability.publicWaitlistOpen, true);
    assert.ok(openData.platformAuditLogId);

    // 8. Identical repeated request is idempotent (unchanged=true, ZERO duplicate audits!)
    const rRepeat = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "owner" },
      body: JSON.stringify(validOpenBody),
    });
    assert.equal(rRepeat.status, 200);
    const repData = await rRepeat.json();
    assert.equal(repData.unchanged, true);
    assert.equal(repData.platformAuditLogId, null);

    const { rows: [afterOpenCounts] } = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM billing_audit_logs WHERE action = 'waitlist.availability_updated') AS bill_audits,
        (SELECT count(*)::int FROM platform_audit_logs WHERE action = 'waitlist_availability_updated') AS plat_audits
    `);
    assert.equal(afterOpenCounts.bill_audits, beforeCounts.bill_audits + 1);
    assert.equal(afterOpenCounts.plat_audits, beforeCounts.plat_audits + 1);

    // 9. Valid canonical owner close succeeds, writes BOTH audits, keeps other 4 flags false
    const rClose = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, "x-platform-csrf": "test-csrf-token", "x-test-role": "owner" },
      body: JSON.stringify(validCloseBody),
    });
    assert.equal(rClose.status, 200);
    const closeData = await rClose.json();
    assert.equal(closeData.unchanged, false);
    assert.equal(closeData.availability.publicWaitlistOpen, false);
    assert.deepEqual(closeData.availability.otherCommercialFlags, {
      publicRegistrationOpen: false,
      customerCheckoutEnabled: false,
      liveBillingEnabled: false,
      productionEnforcementEnabled: false,
    });

    const { rows: [afterCloseCounts] } = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM billing_audit_logs WHERE action = 'waitlist.availability_updated') AS bill_audits,
        (SELECT count(*)::int FROM platform_audit_logs WHERE action = 'waitlist_availability_updated') AS plat_audits
    `);
    assert.equal(afterCloseCounts.bill_audits, beforeCounts.bill_audits + 2);
    assert.equal(afterCloseCounts.plat_audits, beforeCounts.plat_audits + 2);
  } finally {
    await srv.close();
  }
});

test("Phase 6G.11A: Structured prospect pipeline, concurrency, commercial locks, append-only notes, combined filters, CSV injection safety, and tenant-count defaults", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  const adminHeaders = (extra: Record<string, string> = {}) => ({
    "content-type": "application/json",
    origin: base,
    "x-test-role": "owner",
    "x-platform-csrf": "test-csrf-token",
    ...extra,
  });

  try {
    // Open waitlist cleanly via canonical owner
    const openR = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({
        publicWaitlistOpen: true,
        expectedEnvironment: "development",
        reason: "Phase 6G.11A isolated pipeline test open",
        confirmChange: true,
      }),
    });
    assert.equal(openR.status, 200);

    // Seed 2 Founding Customer inquiries (one with formula-injection attempt in company name), 1 Enterprise, and 1 production-env inquiry
    const sub1 = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
      body: JSON.stringify(
        validFoundingPayload({
          businessEmail: "alpha6g11@example.invalid",
          companyName: "  =CMD('calc') Alpha HVAC",
          interestedPlanId: "growth",
          preferredInterval: "annual",
          tenantCountLabel: "1 location",
          marketingConsent: false,
        }),
      ),
    });
    assert.equal(sub1.status, 202);

    const sub2 = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.11" },
      body: JSON.stringify(
        validFoundingPayload({
          businessEmail: "beta6g11@example.invalid",
          companyName: "+HYPERLINK(\"http://evil\",\"Beta\")",
          interestedPlanId: "pro",
          preferredInterval: "monthly",
          tenantCountLabel: "2–3 locations",
          marketingConsent: true,
        }),
      ),
    });
    assert.equal(sub2.status, 202);

    const subEnt = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Morgan",
        lastName: "Enterprise",
        businessEmail: "ent6g11@example.invalid",
        companyName: "National Mechanical Group",
        tenantCountLabel: "11–25 locations",
        requirements: "Multi-brand enterprise rollout across 14 ServiceTitan tenants.",
      }),
    });
    assert.equal(subEnt.status, 202);

    // Insert a production-scoped inquiry directly to verify strict cross-environment isolation
    const { rows: [prodRow] } = await pool.query<{ id: number }>(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, qualification_status, first_name, last_name, business_email, company_name, requirements, dedup_hash)
       VALUES ('production', 'founding_customer', 'new', 'pending_review', 'Prod', 'Only', 'prod-only@example.invalid', 'Prod Isolated Co', 'Prod test', 'prod-dedup-6g11a')
       RETURNING id`,
    );

    // 1. Existing pending_review / new records map to seat_requested
    const listRes = await fetch(`${base}/api/platform-admin/inquiries`, { headers: { "x-test-role": "owner" } });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.pipelineMetrics.totalUniqueFoundingProspects, 2);
    assert.equal(listBody.pipelineMetrics.seatRequested, 2);
    assert.equal(listBody.pipelineMetrics.promotionalAllocationsCount, 0);
    const alpha = listBody.inquiries.find((i: any) => i.business_email === "alpha6g11@example.invalid");
    const beta = listBody.inquiries.find((i: any) => i.business_email === "beta6g11@example.invalid");
    const ent = listBody.inquiries.find((i: any) => i.business_email === "ent6g11@example.invalid");
    assert.equal(alpha.acquisition_stage, "seat_requested");
    assert.equal(alpha.acquisition_stage_label, "Seat Requested");
    assert.equal(normalizeFoundingStage("pending_review", "new"), "seat_requested");
    assert.equal(listBody.inquiries.some((i: any) => i.id === prodRow.id), false, "Production row must never appear in dev listing");

    // 2. Unauthorized, invalid CSRF, cross-env, invalid transition, commercially locked stages rejected
    assert.equal(
      (await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
        method: "PATCH",
        headers: adminHeaders({ "x-platform-csrf": "wrong-token" }),
        body: JSON.stringify({ acquisitionStage: "under_review" }),
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/platform-admin/inquiries/${prodRow.id}`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({ acquisitionStage: "under_review" }),
      })).status,
      404,
    );
    const skipRes = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ acquisitionStage: "approved", reason: "Trying to skip stages" }),
    });
    assert.equal(skipRes.status, 400);
    assert.equal((await skipRes.json()).code, "invalid_stage_transition");

    for (const locked of ["invited", "enrollment_started", "subscription_activated", "active_customer"]) {
      const lockRes = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({ acquisitionStage: locked, reason: "Direct bypass attempt" }),
      });
      assert.equal(lockRes.status, 403);
      assert.equal((await lockRes.json()).code, "commercial_stage_locked");
    }

    // 3. Valid progression: seat_requested -> under_review -> qualified -> approved (with stale check & idempotency)
    const staleTimestamp = "2020-01-01T00:00:00.000Z";
    const staleRes = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ acquisitionStage: "under_review", expectedUpdatedAt: staleTimestamp }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json()).code, "stale_prospect_state");

    const r1 = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ acquisitionStage: "under_review", expectedUpdatedAt: alpha.updated_at }),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.unchanged, false);
    assert.equal(d1.inquiry.acquisition_stage, "under_review");

    // Duplicate identical transition creates zero duplicate audit rows
    const { rows: [audBeforeDup] } = await pool.query(`SELECT count(*)::int AS cnt FROM sales_inquiry_audit WHERE inquiry_id = $1`, [alpha.id]);
    const rDup = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ acquisitionStage: "under_review" }),
    });
    assert.equal(rDup.status, 200);
    assert.equal((await rDup.json()).unchanged, true);
    const { rows: [audAfterDup] } = await pool.query(`SELECT count(*)::int AS cnt FROM sales_inquiry_audit WHERE inquiry_id = $1`, [alpha.id]);
    assert.equal(audAfterDup.cnt, audBeforeDup.cnt);

    // under_review -> qualified -> approved (stale auth rejected on consequential approve; fresh auth succeeds)
    assert.equal(
      (await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({ acquisitionStage: "qualified" }),
      })).status,
      200,
    );
    const staleApprove = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
      method: "PATCH",
      headers: adminHeaders({ "x-test-fresh": "stale" }),
      body: JSON.stringify({ acquisitionStage: "approved", reason: "Qualified contractor fit" }),
    });
    assert.equal(staleApprove.status, 403);
    assert.equal((await staleApprove.json()).code, "reauthentication_required");

    const okApprove = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ acquisitionStage: "approved", reason: "Qualified contractor fit for pre-launch wave" }),
    });
    assert.equal(okApprove.status, 200);
    const approvedData = await okApprove.json();
    assert.equal(approvedData.inquiry.acquisition_stage, "approved");
    assert.equal(approvedData.inquiry.contact_consent, true);
    assert.equal(approvedData.inquiry.marketing_consent, false);

    // Verify ZERO promotional reservations/enrollments created by approval
    const { rows: [enrCnt] } = await pool.query(`SELECT count(*)::int AS cnt FROM promotional_enrollments`);
    assert.equal(enrCnt.cnt, 0);

    // 4. Append-only internal notes preserve prior text and write chronological audit entries
    const n1 = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}/notes`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ note: "First review note: confirmed 1 ServiceTitan location." }),
    });
    assert.equal(n1.status, 201);
    const n2 = await fetch(`${base}/api/platform-admin/inquiries/${alpha.id}/notes`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ note: "Second review note: ready for future invite wave." }),
    });
    assert.equal(n2.status, 201);
    const n2Body = await n2.json();
    assert.ok(n2Body.inquiry.internal_notes.includes("First review note"));
    assert.ok(n2Body.inquiry.internal_notes.includes("Second review note"));

    // 5. Enterprise workflow remains independent
    const entPatch = await fetch(`${base}/api/platform-admin/inquiries/${ent.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ status: "won", auditNote: "Enterprise scoping signed off" }),
    });
    assert.equal(entPatch.status, 200);
    assert.equal((await entPatch.json()).inquiry.status, "won");

    // 6. Combined filters return exact matching subset
    const filtered = await fetch(
      `${base}/api/platform-admin/inquiries?type=founding_customer&plan=pro&interval=monthly&marketingConsent=true`,
      { headers: { "x-test-role": "owner" } },
    );
    assert.equal(filtered.status, 200);
    const filteredBody = await filtered.json();
    assert.equal(filteredBody.inquiries.length, 1);
    assert.equal(filteredBody.inquiries[0].id, beta.id);

    // 7. Safe CSV export: environment-scoped, formula-injection neutralized, audited without PII
    assert.equal(csvSafeCell("  =SUM(A1:A2)"), "'  =SUM(A1:A2)");
    assert.equal(csvSafeCell("\t+cmd"), "'\t+cmd");
    const { rows: [expAudBefore] } = await pool.query(
      `SELECT count(*)::int AS cnt FROM platform_audit_logs WHERE action = 'sales_inquiries_exported'`,
    );
    const expRes = await fetch(`${base}/api/platform-admin/inquiries/export`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ exportProfile: "operational", type: "founding_customer" }),
    });
    assert.equal(expRes.status, 200);
    const csvText = await expRes.text();
    assert.ok(csvText.includes("'=CMD('calc') Alpha HVAC"), "Formula injection must be neutralized");
    assert.ok(csvText.includes("'+HYPERLINK"), "Formula injection with leading + must be neutralized");
    assert.equal(csvText.includes("prod-only@example.invalid"), false, "Cross-environment production rows must never be exported");
    assert.equal(csvText.includes("prod-dedup-6g11a"), false, "Internal dedup hashes must never be exported");

    const { rows: [expAudRow] } = await pool.query(
      `SELECT details::text AS details FROM platform_audit_logs WHERE action = 'sales_inquiries_exported' ORDER BY id DESC LIMIT 1`,
    );
    const { rows: [expAudAfter] } = await pool.query(
      `SELECT count(*)::int AS cnt FROM platform_audit_logs WHERE action = 'sales_inquiries_exported'`,
    );
    assert.equal(expAudAfter.cnt, expAudBefore.cnt + 1);
    assert.equal(expAudRow.details.includes("alpha6g11@example.invalid"), false, "Export audit payload must not contain PII");

    // 8. Verify Pricing.tsx tenant-count default helper prevents enterprise default leaking into waitlist modal
    const pricingSrc = readFileSync("client/src/pages/Pricing.tsx", "utf8");
    assert.ok(pricingSrc.includes('defaultTenantCountForInquiryType'));
    assert.ok(pricingSrc.includes('kind === "founding_customer" ? "1 location" : "5–10 locations"'));
    assert.ok(pricingSrc.includes("setTenantCountLabel(defaultTenantCountForInquiryType(kind))"));
  } finally {
    await srv.close();
  }
});

test("Phase 6G.11C: Unconditional Marketing-Safe CSV consent enforcement, ISO 8601 UTC CSV labels, newest-first timeline/notes ordering, and production opening fail-closed safeguards", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  const adminHeaders = (extra: Record<string, string> = {}) => ({
    "content-type": "application/json",
    origin: base,
    "x-test-role": "owner",
    "x-platform-csrf": "test-csrf-token",
    ...extra,
  });

  try {
    // Open dev waitlist and seed 3 rows: marketingConsent=true, marketingConsent=false, and direct NULL/false operational-only
    assert.equal(
      (await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({
          publicWaitlistOpen: true,
          expectedEnvironment: "development",
          reason: "Phase 6G.11C marketing export & prod safeguard tests",
          confirmChange: true,
        }),
      })).status,
      200,
    );

    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.31" },
        body: JSON.stringify(
          validFoundingPayload({
            businessEmail: "mkt-yes@example.invalid",
            companyName: "Opted In HVAC",
            interestedPlanId: "pro",
            preferredInterval: "annual",
            marketingConsent: true,
          }),
        ),
      })).status,
      202,
    );

    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.32" },
        body: JSON.stringify(
          validFoundingPayload({
            businessEmail: "mkt-no@example.invalid",
            companyName: "Operational Only HVAC",
            interestedPlanId: "growth",
            preferredInterval: "annual",
            marketingConsent: false,
          }),
        ),
      })).status,
      202,
    );

    // 1. Marketing-Safe export with marketingConsent="all" MUST exclude marketing_consent=false (operational consent never substitutes)
    const mktAllRes = await fetch(`${base}/api/platform-admin/inquiries/export`, {
      method: "POST",
      headers: adminHeaders(),
      body: await marketingExportBody(base, adminHeaders(), { type: "all", marketingConsent: "all" }),
    });
    assert.equal(mktAllRes.status, 200);
    const mktAllCsv = await mktAllRes.text();
    assert.ok(mktAllCsv.includes("mkt-yes@example.invalid"), "Marketing opted-in row must be exported");
    assert.equal(mktAllCsv.includes("mkt-no@example.invalid"), false, "Marketing-Safe export must exclude marketing_consent=false even when filter is 'all'");
    assert.ok(mktAllCsv.includes("Founding Customer Waitlist"), "CSV must use readable inquiry type label");
    assert.ok(mktAllCsv.includes(",Annual,"), "CSV must display readable billing interval");
    assert.match(mktAllCsv, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/, "CSV timestamps must use ISO 8601 UTC");
    assert.equal(mktAllCsv.includes("Looking to standardize"), false, "Marketing-Safe export must exclude requirements");

    // 2. Direct HTTP bypass attempt passing marketingConsent=false on Marketing-Safe profile returns 0 rows (never broadens)
    const mktBypassRes = await fetch(`${base}/api/platform-admin/inquiries/export`, {
      method: "POST",
      headers: adminHeaders(),
      body: await marketingExportBody(base, adminHeaders(), { marketingConsent: "false" }),
    });
    assert.equal(mktBypassRes.status, 200);
    const mktBypassCsv = await mktBypassRes.text();
    assert.equal(mktBypassCsv.includes("mkt-no@example.invalid"), false);
    assert.equal(mktBypassCsv.includes("mkt-yes@example.invalid"), false);

    // 3. Operational export continues returning both rows with readable labels & ISO 8601 UTC timestamps
    const opRes = await fetch(`${base}/api/platform-admin/inquiries/export`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ exportProfile: "operational", type: "all", marketingConsent: "all" }),
    });
    assert.equal(opRes.status, 200);
    const opCsv = await opRes.text();
    assert.ok(opCsv.includes("mkt-yes@example.invalid"));
    assert.ok(opCsv.includes("mkt-no@example.invalid"));
    assert.ok(opCsv.includes("Founding Customer Waitlist"));

    // 4. Export audit count reflects exact exported rows (1 for mktAll, 0 for mktBypass, 2 for op)
    const { rows: expAuds } = await pool.query(
      `SELECT details FROM platform_audit_logs WHERE action = 'sales_inquiries_exported' ORDER BY id DESC LIMIT 3`,
    );
    assert.equal(expAuds[0].details.exportedCount, 2);
    assert.equal(expAuds[1].details.exportedCount, 0);
    assert.equal(expAuds[2].details.exportedCount, 1);

    // 5. Production opening safeguards: requires exact typed phrase AND fails closed when Gate A readiness is incomplete; closing remains available!
    setInquiryEnvironmentForTests("production");
    assert.equal(evaluateProductionWaitlistReadiness({}).ready, false);

    // Missing/wrong typed phrase -> 400 production_confirmation_phrase_required
    const prodNoPhrase = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({
        publicWaitlistOpen: true,
        expectedEnvironment: "production",
        reason: "Attempting production open without typed phrase",
        confirmChange: true,
      }),
    });
    assert.equal(prodNoPhrase.status, 400);
    assert.equal((await prodNoPhrase.json()).code, "production_confirmation_phrase_required");

    // Exact typed phrase but unresolved Gate A readiness -> 409 production_readiness_incomplete (fail-closed!)
    const prodUnready = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({
        publicWaitlistOpen: true,
        expectedEnvironment: "production",
        reason: "Attempting production open while readiness unresolved",
        confirmChange: true,
        productionConfirmPhrase: PRODUCTION_WAITLIST_OPEN_PHRASE,
      }),
    });
    assert.equal(prodUnready.status, 409);
    const unreadyBody = await prodUnready.json();
    assert.equal(unreadyBody.code, "production_readiness_incomplete");
    assert.ok(Array.isArray(unreadyBody.blockers) && unreadyBody.blockers.length >= 1);

    // Closing production NEVER requires typed phrase or readiness check (safe immediate closure!)
    const prodClose = await fetch(`${base}/api/platform-admin/waitlist/availability`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({
        publicWaitlistOpen: false,
        expectedEnvironment: "production",
        reason: "Emergency production waitlist closure test",
        confirmChange: true,
      }),
    });
    assert.equal(prodClose.status, 200);
    assert.equal((await prodClose.json()).availability.publicWaitlistOpen, false);
    setInquiryEnvironmentForTests(null);

    // 6. Unified newest-first timeline ordering & deterministic tie-breaker (Beta & Alpha exact order from Section 7)
    const betaTimeline = buildProspectTimelineNewestFirst(
      {
        id: 24,
        created_at: "2026-12-16T20:29:30.434Z",
        disclosure_version: "2026-04-prelaunch-v1",
        duplicate_submission_count: 1,
        last_duplicate_at: "2026-12-16T20:31:33.506Z",
      },
      [
        { id: 14, inquiry_id: 24, actor_name: "Scott", previous_status: "seat_requested", new_status: "declined", note: "Declined", created_at: "2026-12-16T21:28:21.624Z" },
        { id: 15, inquiry_id: 24, actor_name: "Scott", previous_status: "declined", new_status: "under_review", note: "Reopened", created_at: "2026-12-17T15:19:55.199Z" },
      ],
    );
    assert.deepEqual(
      betaTimeline.map((e) => e.key),
      ["audit:15", "audit:14", "duplicate:24", "initial:24"],
      "Beta timeline must sort newest-first across transitions, duplicate summary, and initial submission",
    );

    const alphaAudits = [
      { id: 9, inquiry_id: 23, actor_name: "Scott", previous_status: "seat_requested", new_status: "under_review", note: null, created_at: "2026-12-16T21:06:36.358Z" },
      { id: 10, inquiry_id: 23, actor_name: "Scott", previous_status: "under_review", new_status: "qualified", note: null, created_at: "2026-12-16T21:23:20.173Z" },
      { id: 11, inquiry_id: 23, actor_name: "Scott", previous_status: "qualified", new_status: "approved", note: "Approved", created_at: "2026-12-16T21:26:04.844Z" },
      { id: 12, inquiry_id: 23, actor_name: "Scott", previous_status: "approved", new_status: "note_added", note: "First note", created_at: "2026-12-16T21:26:49.789Z" },
      { id: 13, inquiry_id: 23, actor_name: "Scott", previous_status: "approved", new_status: "note_added", note: "Second note", created_at: "2026-12-16T21:26:57.181Z" },
    ];
    const alphaTimeline = buildProspectTimelineNewestFirst(
      { id: 23, created_at: "2026-12-16T20:27:57.318Z", disclosure_version: "2026-04-prelaunch-v1", duplicate_submission_count: 0 },
      alphaAudits,
    );
    assert.deepEqual(alphaTimeline.map((e) => e.key), ["audit:13", "audit:12", "audit:11", "audit:10", "audit:9", "initial:23"]);
    assert.deepEqual(getInternalNotesNewestFirst(23, alphaAudits).map((n) => n.id), [13, 12]);

    // Deterministic tie-breaker when timestamps are identical
    const tieTimeline = buildProspectTimelineNewestFirst(
      { id: 99, created_at: "2026-12-16T21:00:00.000Z" },
      [
        { id: 101, inquiry_id: 99, actor_name: "A", previous_status: "seat_requested", new_status: "under_review", note: null, created_at: "2026-12-16T21:00:00.000Z" },
        { id: 102, inquiry_id: 99, actor_name: "A", previous_status: "under_review", new_status: "note_added", note: "Note", created_at: "2026-12-16T21:00:00.000Z" },
      ],
    );
    assert.deepEqual(tieTimeline.map((e) => e.key), ["audit:102", "audit:101", "initial:99"]);
  } finally {
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});

test("Phase 6G.12D: Permanent diagnostic retirement, durable global 15m/hourly limits, concurrent enforcement, canonical host enforcement, IPv4/IPv6 /64 hardening, dedicated 256-bit prod secret, and fail-safe DB outage handling", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  const STRONG_PROD_SECRET = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"; // 64 hex chars = 256 bits
  const adminHeaders = () => ({
    "content-type": "application/json",
    origin: base,
    "x-test-role": "owner",
    "x-platform-csrf": "test-csrf-token",
  });

  try {
    // 1. Permanent diagnostic retirement: returns 404 even when obsolete env vars are present
    const prevEnable = process.env.ENABLE_TEMP_INGRESS_DIAGNOSTIC;
    const prevAct = process.env.TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT;
    const prevExp = process.env.TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT;
    try {
      process.env.ENABLE_TEMP_INGRESS_DIAGNOSTIC = "true";
      process.env.TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT = new Date(Date.now() - 60_000).toISOString();
      process.env.TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT = new Date(Date.now() + 600_000).toISOString();
      const diagRes = await fetch(`${base}/api/platform-admin/diagnostics/ingress-topology`, {
        headers: { "x-test-role": "owner" },
      });
      assert.equal(diagRes.status, 404, "Retired temporary diagnostic route must permanently return 404");
    } finally {
      if (prevEnable === undefined) delete process.env.ENABLE_TEMP_INGRESS_DIAGNOSTIC; else process.env.ENABLE_TEMP_INGRESS_DIAGNOSTIC = prevEnable;
      if (prevAct === undefined) delete process.env.TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT; else process.env.TEMP_INGRESS_DIAGNOSTIC_ACTIVATED_AT = prevAct;
      if (prevExp === undefined) delete process.env.TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT; else process.env.TEMP_INGRESS_DIAGNOSTIC_EXPIRES_AT = prevExp;
    }

    // 2. IPv4 & IPv6 /64 canonicalization and invalid/ambiguous client IP handling
    assert.equal(normalizeClientIpForRateLimit("203.0.113.42"), "203.0.113.42");
    assert.equal(normalizeClientIpForRateLimit("::ffff:203.0.113.42"), "203.0.113.42");
    assert.equal(normalizeClientIpForRateLimit("::ffff:cb00:712a"), "203.0.113.42");
    assert.equal(
      normalizeClientIpForRateLimit("2001:0db8:0000:0001:abcd:1234:5678:9abc"),
      "2001:db8:0:1::/64",
    );
    assert.equal(
      normalizeClientIpForRateLimit("2001:DB8:0:1::beef"),
      "2001:db8:0:1::/64",
      "Different IPv6 interface IDs in the same /64 must normalize identically",
    );
    assert.equal(normalizeClientIpForRateLimit("not-an-ip"), null);

    // Production with unconfigured proxy hops MUST NOT implicitly fall back to 1
    setInquiryEnvironmentForTests("production");
    assert.equal(getRateLimitConfig({}, "production").trustedProxyHops, null);
    const unconfAssessment = assessTrustedClientIp(
      {
        socket: { remoteAddress: "127.0.0.1" },
        headers: { "x-forwarded-for": "203.0.113.42" },
        app: { get: () => 1 },
      } as any,
      null,
      "production",
    );
    assert.equal(unconfAssessment.resolvedIp, null);
    assert.equal(unconfAssessment.status, "unconfigured_proxy_hops");

    // Production rejects internal/private peer IP as verified client identity
    const internalCandidate = assessTrustedClientIp(
      {
        socket: { remoteAddress: "127.0.0.1" },
        headers: { "x-forwarded-for": "203.0.113.42, 10.0.0.5" },
        app: { get: () => 1 },
      } as any,
      1,
      "production",
    );
    assert.equal(internalCandidate.resolvedIp, null);
    assert.equal(internalCandidate.status, "untrusted_or_ambiguous_ip");

    // 3. Dedicated >= 256-bit production secret enforcement (NO SESSION_SECRET fallback in prod)
    assert.equal(isValidProductionRateLimitSecret(undefined), false);
    assert.equal(isValidProductionRateLimitSecret("short-16-char-sec"), false);
    assert.equal(isValidProductionRateLimitSecret("a".repeat(64)), false, "Low-entropy placeholder must be rejected");
    assert.equal(isValidProductionRateLimitSecret(STRONG_PROD_SECRET), true);
    assert.throws(
      () => resolveRateLimitHmacSecret({ SESSION_SECRET: STRONG_PROD_SECRET }, "production"),
      RateLimitConfigError,
      "Production must NEVER fall back to SESSION_SECRET",
    );
    assert.equal(
      resolveRateLimitHmacSecret({ PUBLIC_INQUIRY_RATE_LIMIT_SECRET: STRONG_PROD_SECRET }, "production"),
      STRONG_PROD_SECRET,
    );
    // Development preserves SESSION_SECRET fallback
    assert.equal(
      resolveRateLimitHmacSecret({ SESSION_SECRET: "dev-session-secret-123456" }, "development"),
      "dev-session-secret-123456",
    );
    assert.equal(
      evaluateProductionWaitlistReadiness({
        PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "too-short-16chars",
        PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "4",
        PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
      }).ready,
      false,
    );

    // 4. Canonical host validation (production accepts ONLY pricebook-calc.com; dev allows local hosts)
    assert.equal(validateCanonicalInquiryHost({ headers: { host: "pricebook-calc.com" } }, "production").allowed, true);
    assert.equal(validateCanonicalInquiryHost({ headers: { host: "pricebook-calc.com:443" } }, "production").allowed, true);
    for (const badHost of [
      "www.pricebook-calc.com",
      "pricebook-calc.replit.app",
      "notify.pricebook-calc.com",
      "",
      "evil.example.com",
      "pricebook-calc.com, evil.example.com",
    ]) {
      assert.equal(
        validateCanonicalInquiryHost({ headers: { host: badHost } }, "production").allowed,
        false,
        `Non-canonical host '${badHost}' must be rejected in production`,
      );
    }
    // X-Forwarded-Host cannot promote a non-canonical Host header
    assert.equal(
      validateCanonicalInquiryHost(
        { headers: { host: "pricebook-calc.replit.app", "x-forwarded-host": "pricebook-calc.com" } },
        "production",
      ).allowed,
      false,
    );
    // Contradictory X-Forwarded-Host rejected
    assert.equal(
      validateCanonicalInquiryHost(
        { headers: { host: "pricebook-calc.com", "x-forwarded-host": "www.pricebook-calc.com" } },
        "production",
      ).allowed,
      false,
    );
    // HTTP test: non-canonical production host returns 403 canonical_host_required with ZERO DB side effects
    const nonCanonRes = await postWithExactHost(
      base,
      "/api/public/inquiries",
      "www.pricebook-calc.com",
      validFoundingPayload({ inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true, businessEmail: "noncanon@example.invalid" }),
    );
    assert.equal(nonCanonRes.status, 403);
    assert.equal(nonCanonRes.json.code, "canonical_host_required");

    // HTTP test: missing dedicated production secret fails closed with 503 inquiry_rate_limit_misconfigured
    setRateLimitEnvForTests({ SESSION_SECRET: STRONG_PROD_SECRET }); // missing PUBLIC_INQUIRY_RATE_LIMIT_SECRET
    const missingSecRes = await postWithExactHost(
      base,
      "/api/public/inquiries",
      "pricebook-calc.com",
      {
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        firstName: "Jane",
        lastName: "Ops",
        businessEmail: "secfail@example.invalid",
        companyName: "Sec Fail HVAC",
        tenantCountLabel: "5–10 locations",
        requirements: "Testing missing prod secret fail-closed",
        contactConsent: true,
        marketingConsent: false,
      },
    );
    assert.equal(missingSecRes.status, 503);
    assert.equal(missingSecRes.json.code, "inquiry_rate_limit_misconfigured");

    // Confirm zero inquiries/outbox rows created from rejected production requests
    const { rows: [prodCount] } = await pool.query(
      `SELECT count(*)::int AS cnt FROM sales_inquiries WHERE environment = 'production'`,
    );
    assert.equal(prodCount.cnt, 0);

    // 5. Durable global 15-minute & hourly limits across independent IPs & emails + concurrent enforcement
    setRateLimitEnvForTests(null);
    setInquiryEnvironmentForTests("development");
    assert.equal(
      (await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({
          publicWaitlistOpen: true,
          expectedEnvironment: "development",
          reason: "Phase 6G.12D global rate-limit regression test",
          confirmChange: true,
        }),
      })).status,
      200,
    );

    const t0 = Date.parse("2026-12-23T18:00:00.000Z");
    setInquiryRateLimitClockForTests(() => t0);
    setInquiryRateLimitConfigForTests({ globalMax15m: 3, globalMaxHourly: 5, maxPerIp: 5, maxPerEmail: 3 });

    // Send 5 concurrent requests from 5 DISTINCT IPs and 5 DISTINCT emails -> exactly 3 accepted, 2 rejected (429 + Retry-After)
    const concurrentResults = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        fetch(`${base}/api/public/inquiries`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${100 + n}` },
          body: JSON.stringify(
            validFoundingPayload({
              businessEmail: `global15m-${n}@example.invalid`,
              companyName: `Global 15m Co ${n}`,
            }),
          ),
        }),
      ),
    );
    const accepted15m = concurrentResults.filter((r) => r.status === 202);
    const limited15m = concurrentResults.filter((r) => r.status === 429);
    assert.equal(accepted15m.length, 3, "Atomic concurrent enforcement must allow exactly globalMax15m=3");
    assert.equal(limited15m.length, 2, "Remaining concurrent requests must receive HTTP 429");
    assert.ok(Number(limited15m[0].headers.get("retry-after")) >= 1);

    // Advance 16 minutes (new 15m bucket, SAME hourly bucket!) -> 2 more allowed (total 5/hr), 3rd blocked by hourly ceiling!
    setInquiryRateLimitClockForTests(() => t0 + 16 * 60 * 1000);
    for (const n of [6, 7]) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${100 + n}` },
        body: JSON.stringify(
          validFoundingPayload({
            businessEmail: `globalhr-${n}@example.invalid`,
            companyName: `Global Hourly Co ${n}`,
          }),
        ),
      });
      assert.equal(r.status, 202);
    }
    const hourlyBlocked = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.199" },
      body: JSON.stringify(
        validFoundingPayload({
          businessEmail: "globalhr-8@example.invalid",
          companyName: "Global Hourly Blocked Co",
        }),
      ),
    });
    assert.equal(hourlyBlocked.status, 429, "Hourly global ceiling must reject 6th inquiry within the same hour");
    assert.ok(Number(hourlyBlocked.headers.get("retry-after")) >= 1);

    // 6. Environment isolation: production global buckets are isolated from exhausted development global buckets
    setInquiryEnvironmentForTests("production");
    // Enterprise is accepted in production only with verified readiness (Phase 6G.12F.6A.2).
    setRateLimitEnvForTests({
      PUBLIC_INQUIRY_RATE_LIMIT_SECRET: STRONG_PROD_SECRET,
      PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
      PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
    });
    const prodIsolated = await postWithExactHost(
      base,
      "/api/public/inquiries",
      "pricebook-calc.com",
      {
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        firstName: "Iso",
        lastName: "Prod",
        businessEmail: "iso-prod@example.invalid",
        companyName: "Prod Isolation HVAC",
        tenantCountLabel: "5–10 locations",
        requirements: "Verifying env-isolated global bucket",
        contactConsent: true,
        marketingConsent: false,
      },
    );
    assert.equal(prodIsolated.status, 202, "Exhausted dev global bucket must not block isolated production bucket");
    // Unconfigured proxy hops in production stored NULL source_ip_hash rather than fabricating a fake client IP
    const { rows: [prodRow] } = await pool.query(
      `SELECT source_ip_hash FROM sales_inquiries WHERE environment = 'production' AND business_email = 'iso-prod@example.invalid'`,
    );
    assert.equal(prodRow.source_ip_hash, null);

    // 7. Durable rate-limit infrastructure failure fails closed (503 + Retry-After, zero inquiry side effects)
    setDurableRateBucketOverrideForTests(async () => {
      throw new Error("Simulated PostgreSQL outage");
    });
    const dbDownRes = await postWithExactHost(
      base,
      "/api/public/inquiries",
      "pricebook-calc.com",
      {
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        firstName: "Outage",
        lastName: "Check",
        businessEmail: "outage@example.invalid",
        companyName: "Outage HVAC",
        tenantCountLabel: "5–10 locations",
        requirements: "Testing fail-safe 503",
        contactConsent: true,
        marketingConsent: false,
      },
    );
    assert.equal(dbDownRes.status, 503);
    assert.equal(dbDownRes.json.code, "rate_limit_unavailable");
    assert.equal(dbDownRes.headers["retry-after"], "60");
    const { rows: [outageRow] } = await pool.query(
      `SELECT count(*)::int AS cnt FROM sales_inquiries WHERE business_email = 'outage@example.invalid'`,
    );
    assert.equal(outageRow.cnt, 0, "Failed rate-limit check must never create an inquiry record");
  } finally {
    setDurableRateBucketOverrideForTests(null);
    setRateLimitEnvForTests(null);
    setInquiryRateLimitConfigForTests(null);
    setInquiryRateLimitClockForTests(null);
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});

test("Phase 6G.12D.1: Honeypot & individual-rejection capacity preservation, global attempt flood cap, atomic global 15m/hourly rollback, strict 64-hex secret parity, public-IP intermediary guard, and alternate-domain pricing navigation", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  const VALID_HEX_SECRET = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const VALID_HEX_UPPER = VALID_HEX_SECRET.toUpperCase();
  const adminHeaders = () => ({
    "content-type": "application/json",
    origin: base,
    "x-test-role": "owner",
    "x-platform-csrf": "test-csrf-token",
  });

  try {
    // 1. Strict 64-hex-char secret validation + 100% readiness/runtime parity
    const secretVectors: Array<[string | undefined, boolean, string]> = [
      [undefined, false, "undefined"],
      ["", false, "empty"],
      ["a".repeat(64), false, "degenerate repeated hex"],
      ["0123456".repeat(9) + "0", false, "low-variety 7-char hex"],
      [VALID_HEX_SECRET.slice(0, 63), false, "63 hex chars (too short)"],
      [VALID_HEX_SECRET + "a", false, "65 hex chars (too long)"],
      ["g".repeat(64), false, "non-hex 64 chars"],
      ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", false, "arbitrary UTF-8 / base64 rejected"],
      ["P@ssw0rd!With#Many$Unique%Chars&Length>=32Bytes!!", false, "arbitrary UTF-8 high-variety rejected"],
      [VALID_HEX_SECRET, true, "exact 64-char lowercase hex"],
      [VALID_HEX_UPPER, true, "exact 64-char uppercase hex"],
    ];

    for (const [candidate, expectedValid, label] of secretVectors) {
      assert.equal(isValidProductionRateLimitSecret(candidate), expectedValid, `isValidProductionRateLimitSecret failed for ${label}`);

      // Verify Gate A readiness and runtime resolver agree 100%
      const readiness = evaluateProductionWaitlistReadiness({
        PUBLIC_INQUIRY_RATE_LIMIT_SECRET: candidate,
        PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS: "4",
        PRODUCTION_WAITLIST_READINESS_VERIFIED: "true",
      });
      assert.equal(readiness.ready, expectedValid, `Readiness mismatch for ${label}`);

      if (expectedValid) {
        assert.equal(
          resolveRateLimitHmacSecret({ PUBLIC_INQUIRY_RATE_LIMIT_SECRET: candidate }, "production"),
          candidate!.trim(),
        );
      } else {
        assert.throws(
          () => resolveRateLimitHmacSecret({ PUBLIC_INQUIRY_RATE_LIMIT_SECRET: candidate }, "production"),
          RateLimitConfigError,
          `Runtime resolver must reject ${label}`,
        );
      }
    }

    // 2. Publicly routable intermediary peer with forwarding headers MUST NOT be classified as verified_direct in production
    for (const [hdrName, hdrVal] of [
      ["x-forwarded-for", "203.0.113.77"],
      ["forwarded", "for=203.0.113.77"],
      ["via", "1.1 google"],
      ["x-cloud-trace-context", "105445aa7843bc8bf206b120001000/1;o=1"],
      ["cf-connecting-ip", "203.0.113.77"],
    ]) {
      const assess = assessTrustedClientIp(
        {
          socket: { remoteAddress: "35.191.0.1" }, // publicly routable intermediary (e.g. GFE/proxy)
          headers: { [hdrName]: hdrVal },
          app: { get: () => 1 },
        } as any,
        null,
        "production",
      );
      assert.equal(assess.resolvedIp, null, `Public peer with ${hdrName} must not be classified as verified client`);
      assert.equal(assess.status, "unconfigured_proxy_hops");
    }

    // 3. Alternate-domain pricing navigation helper & Pricing.tsx wiring
    assert.equal(isAlternateProductionOrigin("www.pricebook-calc.com"), true);
    assert.equal(isAlternateProductionOrigin("pricebook-calc.replit.app"), true);
    assert.equal(isAlternateProductionOrigin("notify.pricebook-calc.com"), true);
    assert.equal(isAlternateProductionOrigin("pricebook-calc.com"), false);
    assert.equal(isAlternateProductionOrigin("localhost"), false);
    assert.equal(isAlternateProductionOrigin("127.0.0.1"), false);
    assert.equal(isAlternateProductionOrigin("abc123.replit.dev"), false);

    assert.equal(
      buildCanonicalPricingInquiryUrl("founding_customer", "pro"),
      `${CANONICAL_PRODUCTION_PRICING_URL}?inquiry=founding_customer&plan=pro`,
    );
    assert.equal(
      buildCanonicalPricingInquiryUrl("enterprise"),
      `${CANONICAL_PRODUCTION_PRICING_URL}?inquiry=enterprise`,
    );
    assert.equal(
      buildCanonicalPricingInquiryUrl("consultant_partner", "growth"),
      `${CANONICAL_PRODUCTION_PRICING_URL}?inquiry=consultant_partner`,
      "Plan parameter must only attach to founding_customer",
    );
    assert.deepEqual(
      parseCanonicalPricingInquiryParams("?inquiry=founding_customer&plan=growth&email=leak@example.com&next=https://evil.test"),
      { inquiryType: "founding_customer", preselectedPlan: "growth" },
    );
    assert.deepEqual(parseCanonicalPricingInquiryParams("?inquiry=evil_type&plan=pro"), {
      inquiryType: null,
      preselectedPlan: null,
    });
    const pricingSrc = readFileSync("client/src/pages/Pricing.tsx", "utf8");
    assert.ok(pricingSrc.includes("isAlternateProductionOrigin"));
    assert.ok(pricingSrc.includes("buildCanonicalPricingInquiryUrl"));
    assert.ok(pricingSrc.includes("alternate-origin-canonical-banner"));

    // 4. Honeypot & individual rejection capacity preservation + atomic global limits
    setInquiryEnvironmentForTests("development");
    assert.equal(
      (await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({
          publicWaitlistOpen: true,
          expectedEnvironment: "development",
          reason: "Phase 6G.12D.1 capacity preservation test",
          confirmChange: true,
        }),
      })).status,
      200,
    );

    const t0 = Date.parse("2026-12-23T19:00:00.000Z");
    setInquiryRateLimitClockForTests(() => t0);
    setInquiryRateLimitConfigForTests({
      globalMax15m: 3,
      globalMaxHourly: 4,
      globalAttemptMax15m: 25,
      maxPerIp: 2,
      maxPerEmail: 1,
    });

    // 4a. Send 10 honeypot bot submissions -> ALL return neutral 202 and consume ZERO DB rate-limit buckets!
    for (let i = 0; i < 10; i++) {
      const botRes = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${10 + i}` },
        body: JSON.stringify(
          validFoundingPayload({
            businessEmail: `bot-${i}@example.invalid`,
            companyName: `Bot Co ${i}`,
            websiteTrap: "https://spam.example.invalid",
          }),
        ),
      });
      assert.equal(botRes.status, 202);
    }
    const { rows: [bucketsAfterBots] } = await pool.query(`SELECT count(*)::int AS cnt FROM public_inquiry_rate_limits`);
    assert.equal(bucketsAfterBots.cnt, 0, "Honeypot submissions must consume ZERO rate-limit buckets");

    // 4b. Trigger individual email rejection (maxPerEmail=1) and individual IP rejection (maxPerIp=2)
    // First legitimate request from IP .50 / email A -> ACCEPTED (uses 1 of 3 global 15m slots)
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.50" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: "repeat@example.invalid", companyName: "Repeat HVAC" })),
      })).status,
      202,
    );
    // Repeated email rejection from DIFFERENT IP .51 (4x) -> all 429, MUST NOT consume global acceptance capacity!
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${51 + i}` },
        body: JSON.stringify(validFoundingPayload({ businessEmail: "repeat@example.invalid", companyName: "Repeat HVAC" })),
      });
      assert.equal(r.status, 429);
    }
    // Second legitimate request from IP .50 / email B -> ACCEPTED (uses 2 of 3 global 15m slots, exhausts IP .50 maxPerIp=2)
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.50" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: "second-ip50@example.invalid", companyName: "IP50 HVAC" })),
      })).status,
      202,
    );
    // Repeated IP .50 rejection with distinct emails (4x) -> all 429, MUST NOT consume the 3rd global 15m slot!
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.50" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: `ip50-blocked-${i}@example.invalid`, companyName: `Blocked ${i}` })),
      });
      assert.equal(r.status, 429);
    }

    // 4c. Legitimate 3rd visitor from fresh IP .80 / fresh email MUST STILL BE ACCEPTED (global capacity preserved!)
    const thirdLegit = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.80" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "third-legit@example.invalid", companyName: "Third Legit HVAC" })),
    });
    assert.equal(thirdLegit.status, 202, "3rd global acceptance slot must be preserved despite prior honeypot & individual rejections");

    // 4d. 4th distinct visitor in same 15m window -> blocked by global 15m ceiling (3)
    const fourthBlocked = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.81" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "fourth-blocked@example.invalid", companyName: "Fourth Blocked HVAC" })),
    });
    assert.equal(fourthBlocked.status, 429);

    // 4e. Advance 16m: 1 slot left in hourly ceiling (globalMaxHourly=4). Fire 4 concurrent distinct visitors -> EXACTLY 1 accepted, 3 rejected!
    setInquiryRateLimitClockForTests(() => t0 + 16 * 60 * 1000);
    const hourlyRace = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        fetch(`${base}/api/public/inquiries`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${200 + n}` },
          body: JSON.stringify(validFoundingPayload({ businessEmail: `race-${n}@example.invalid`, companyName: `Race Co ${n}` })),
        }),
      ),
    );
    assert.equal(hourlyRace.filter((r) => r.status === 202).length, 1, "Atomic hourly transaction must admit exactly 1 remaining slot");
    assert.equal(hourlyRace.filter((r) => r.status === 429).length, 3);

    // 4f. Global request-attempt flood ceiling stops excessive non-honeypot attempts fail-closed
    setInquiryRateLimitClockForTests(() => t0 + 70 * 60 * 1000);
    setInquiryRateLimitConfigForTests({
      globalMax15m: 30,
      globalMaxHourly: 90,
      globalAttemptMax15m: 2,
      maxPerIp: 5,
      maxPerEmail: 1,
    });
    // 2 attempts consume globalAttemptMax15m=2; 3rd attempt blocked at attempt ceiling!
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.220" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: "flood-a@example.invalid", companyName: "Flood A" })),
      })).status,
      202,
    );
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.221" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: "flood-a@example.invalid", companyName: "Flood A" })),
      })).status,
      429,
    );
    const attemptFloodBlocked = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.222" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "flood-fresh@example.invalid", companyName: "Flood Fresh" })),
    });
    assert.equal(attemptFloodBlocked.status, 429, "Global request-attempt ceiling must cap DB workload");
    assert.ok(Number(attemptFloodBlocked.headers.get("retry-after")) >= 1);
  } finally {
    setDurableRateBucketOverrideForTests(null);
    setRateLimitEnvForTests(null);
    setInquiryRateLimitConfigForTests(null);
    setInquiryRateLimitClockForTests(null);
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});

test("Phase 6G.12E.2: Secret-transition deduplication compatibility, shared atomic acceptance+persistence rollback, saturated counter stability, and bounded env-isolated cleanup", async () => {
  await resetWaitlistFixtures();
  const srv = createTestServer({ trustProxy: true });
  const base = await srv.listen();

  const OLD_SECRET = "111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000";
  const NEW_SECRET = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const adminHeaders = () => ({
    "content-type": "application/json",
    origin: base,
    "x-test-role": "owner",
    "x-platform-csrf": "test-csrf-token",
  });

  try {
    // 1. Pre-transition and post-transition deduplication compatibility (Enterprise, Partner, Founding Customer)
    setInquiryEnvironmentForTests("development");
    assert.equal(
      (await fetch(`${base}/api/platform-admin/waitlist/availability`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({
          publicWaitlistOpen: true,
          expectedEnvironment: "development",
          reason: "Phase 6G.12E.2 secret transition test",
          confirmChange: true,
        }),
      })).status,
      200,
    );

    const t0 = Date.parse("2026-12-23T20:00:00.000Z");
    setInquiryRateLimitClockForTests(() => t0);
    setRateLimitEnvForTests({ PUBLIC_INQUIRY_RATE_LIMIT_SECRET: OLD_SECRET });
    setInquiryRateLimitConfigForTests({ globalMax15m: 30, globalMaxHourly: 90, globalAttemptMax15m: 150, maxPerIp: 20, maxPerEmail: 10 });

    // Create 3 pre-transition inquiries under OLD_SECRET (Enterprise, Consultant Partner, Founding Customer)
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
        body: JSON.stringify({
          inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
          firstName: "Ent",
          lastName: "Before",
          businessEmail: "ent-transition@example.invalid",
          companyName: "Transition Enterprise HVAC",
          tenantCountLabel: "5–10 locations",
          requirements: "Pre-transition enterprise scoping",
          marketingConsent: false,
        }),
      })).status,
      202,
    );
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.11" },
        body: JSON.stringify({
          inquiryType: "consultant_partner", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
          firstName: "Part",
          lastName: "Before",
          businessEmail: "partner-transition@example.invalid",
          companyName: "Transition Advisory Group",
          currentClientTenants: 6,
          requirements: "Pre-transition partner scoping",
          marketingConsent: false,
        }),
      })).status,
      202,
    );
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
        body: JSON.stringify(
          validFoundingPayload({
            businessEmail: "founding-transition@example.invalid",
            companyName: "Transition Founding HVAC",
          }),
        ),
      })).status,
      202,
    );

    const { rows: preRows } = await pool.query(
      `SELECT id, inquiry_type, campaign_id, source_ip_hash, duplicate_submission_count FROM sales_inquiries ORDER BY id ASC`,
    );
    assert.equal(preRows.length, 3);
    const foundingPre = preRows.find((r) => r.inquiry_type === "founding_customer")!;
    assert.ok(foundingPre.campaign_id != null, "Founding Customer campaign association must exist");

    // Add an internal note on the pre-transition Founding row to verify note/history preservation
    assert.equal(
      (await fetch(`${base}/api/platform-admin/inquiries/${foundingPre.id}/notes`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ note: "Pre-transition owner review note" }),
      })).status,
      201,
    );

    // Transition to NEW_SECRET -> submit exact repeat Enterprise, Partner, and Founding Customer inquiries
    setRateLimitEnvForTests({ PUBLIC_INQUIRY_RATE_LIMIT_SECRET: NEW_SECRET });
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
        body: JSON.stringify({
          inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
          firstName: "Ent",
          lastName: "After",
          businessEmail: "ent-transition@example.invalid",
          companyName: "Transition Enterprise HVAC",
          tenantCountLabel: "5–10 locations",
          requirements: "Post-transition repeat",
          marketingConsent: false,
        }),
      })).status,
      202,
    );
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.11" },
        body: JSON.stringify({
          inquiryType: "consultant_partner", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
          firstName: "Part",
          lastName: "After",
          businessEmail: "partner-transition@example.invalid",
          companyName: "Transition Advisory Group",
          currentClientTenants: 6,
          requirements: "Post-transition repeat",
          marketingConsent: false,
        }),
      })).status,
      202,
    );
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
        body: JSON.stringify(
          validFoundingPayload({
            businessEmail: "founding-transition@example.invalid",
            companyName: "Transition Founding HVAC",
          }),
        ),
      })).status,
      202,
    );

    // Confirm ZERO duplicate rows created; all 3 matched exact pre-transition IDs, incremented duplicate_submission_count, preserved campaign & notes!
    const { rows: postRows } = await pool.query(
      `SELECT id, inquiry_type, campaign_id, duplicate_submission_count, internal_notes FROM sales_inquiries ORDER BY id ASC`,
    );
    assert.equal(postRows.length, 3, "Secret transition must NOT break deduplication for any inquiry type");
    for (let i = 0; i < 3; i++) {
      assert.equal(postRows[i].id, preRows[i].id);
      assert.equal(postRows[i].duplicate_submission_count, 1);
    }
    const foundingPost = postRows.find((r) => r.inquiry_type === "founding_customer")!;
    assert.equal(foundingPost.campaign_id, foundingPre.campaign_id);
    assert.ok(foundingPost.internal_notes?.includes("Pre-transition owner review note"));

    // 2. Failed inquiry persistence rolls back BOTH global:15m and global:60m acceptance buckets!
    await resetInquiryRateLimitsForTests();
    setInquiryRateLimitConfigForTests({ globalMax15m: 2, globalMaxHourly: 2, globalAttemptMax15m: 20, maxPerIp: 10, maxPerEmail: 10 });
    const g15Key = privacyHash("global", "15m", { PUBLIC_INQUIRY_RATE_LIMIT_SECRET: NEW_SECRET }, "development");
    const g60Key = privacyHash("global", "60m", { PUBLIC_INQUIRY_RATE_LIMIT_SECRET: NEW_SECRET }, "development");

    setInquiryPersistenceFailureHookForTests(async () => {
      throw new Error("Simulated inquiry upsert DB failure");
    });
    const failRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.30" },
      body: JSON.stringify(validFoundingPayload({ businessEmail: "rollback-test@example.invalid", companyName: "Rollback HVAC" })),
    });
    assert.equal(failRes.status, 500);
    assert.equal((await failRes.json()).code, "inquiry_unavailable");
    setInquiryPersistenceFailureHookForTests(null);

    // Verify BOTH global acceptance buckets were rolled back (0 rows / 0 hits), while individual attempt buckets stayed consumed
    const { rows: gBucketsAfterFail } = await pool.query(
      `SELECT scope_key, hit_count FROM public_inquiry_rate_limits WHERE scope_key = ANY($1::text[])`,
      [[g15Key, g60Key]],
    );
    assert.equal(gBucketsAfterFail.length, 0, "Failed inquiry persistence must roll back both global:15m and global:60m buckets");

    // Both global slots (2 of 2) remain available for legitimate concurrent requests!
    const race = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        fetch(`${base}/api/public/inquiries`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${40 + n}` },
          body: JSON.stringify(validFoundingPayload({ businessEmail: `atomic-${n}@example.invalid`, companyName: `Atomic Co ${n}` })),
        }),
      ),
    );
    assert.equal(race.filter((r) => r.status === 202).length, 2);
    assert.equal(race.filter((r) => r.status === 429).length, 2);

    // 3. Saturated counters remain strictly stable (ZERO hit_count growth and ZERO cleanup executions on rejected requests!)
    const { rows: [g15Before] } = await pool.query(
      `SELECT hit_count, updated_at FROM public_inquiry_rate_limits WHERE scope_key = $1`,
      [g15Key],
    );
    assert.equal(g15Before.hit_count, 2);

    // Advance 5 seconds (still within same 15m window, and test saturated per-email bucket too)
    setInquiryRateLimitClockForTests(() => t0 + 5_000);
    setInquiryRateLimitConfigForTests({ globalMax15m: 2, globalMaxHourly: 2, globalAttemptMax15m: 2, maxPerIp: 10, maxPerEmail: 10 });
    const attemptKey = privacyHash("global", "attempt:15m", { PUBLIC_INQUIRY_RATE_LIMIT_SECRET: NEW_SECRET }, "development");
    const { rows: [attBefore] } = await pool.query(
      `SELECT hit_count, updated_at FROM public_inquiry_rate_limits WHERE scope_key = $1`,
      [attemptKey],
    );
    const cleanupsBeforeRejected = getRateLimitCleanupExecutionsForTests();

    // Fire 5 more rejected requests -> saturated global_attempt:15m must NOT increment hit_count or run cleanup!
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${90 + i}` },
        body: JSON.stringify(validFoundingPayload({ businessEmail: `sat-${i}@example.invalid`, companyName: `Sat Co ${i}` })),
      });
      assert.equal(r.status, 429);
      assert.ok(Number(r.headers.get("retry-after")) >= 1);
    }
    const { rows: [attAfter] } = await pool.query(
      `SELECT hit_count, updated_at FROM public_inquiry_rate_limits WHERE scope_key = $1`,
      [attemptKey],
    );
    assert.equal(attAfter.hit_count, attBefore.hit_count, "Saturated counter must NOT increment on repeated over-limit requests");
    assert.equal(attAfter.updated_at.getTime(), attBefore.updated_at.getTime(), "Saturated counter must NOT rewrite updated_at");
    assert.equal(getRateLimitCleanupExecutionsForTests(), cleanupsBeforeRejected, "Rejected requests must NEVER execute expired-bucket cleanup");

    // 4. Bounded environment-isolated cleanup: dev cleanup deletes ONLY expired dev rows, never expired prod rows!
    const expiredTs = new Date(t0 - 120_000);
    await pool.query(
      `INSERT INTO public_inquiry_rate_limits (scope_key, environment, window_start, expires_at, hit_count, updated_at)
       VALUES ($1, 'development', $3, $4, 1, $4), ($2, 'production', $3, $4, 1, $4)`,
      ["a".repeat(64), "b".repeat(64), new Date(t0 - 1_000_000), expiredTs],
    );
    resetRateLimitCleanupStateForTests();
    setInquiryRateLimitClockForTests(() => t0 + 20 * 60 * 1000); // new 15m window
    setInquiryRateLimitConfigForTests({ globalMax15m: 30, globalMaxHourly: 90, globalAttemptMax15m: 150, maxPerIp: 10, maxPerEmail: 10 });
    assert.equal(
      (await fetch(`${base}/api/public/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.150" },
        body: JSON.stringify(validFoundingPayload({ businessEmail: "cleanup-trigger@example.invalid", companyName: "Cleanup HVAC" })),
      })).status,
      202,
    );
    const { rows: remainingExpired } = await pool.query(
      `SELECT scope_key, environment FROM public_inquiry_rate_limits WHERE scope_key = ANY($1::text[])`,
      [["a".repeat(64), "b".repeat(64)]],
    );
    assert.equal(remainingExpired.length, 1, "Expired dev bucket must be pruned while expired prod bucket stays isolated");
    assert.equal(remainingExpired[0].environment, "production");
    assert.equal(getRateLimitCleanupExecutionsForTests(), 1, "Cleanup must be throttled to at most 1 execution per 60s window");

    // 5. Gate A readiness remains strictly locked (unchanged)
    assert.equal(
      evaluateProductionWaitlistReadiness({
        PUBLIC_INQUIRY_RATE_LIMIT_SECRET: NEW_SECRET,
      }).ready,
      false,
    );
  } finally {
    setInquiryPersistenceFailureHookForTests(null);
    setDurableRateBucketOverrideForTests(null);
    setRateLimitEnvForTests(null);
    setInquiryRateLimitConfigForTests(null);
    setInquiryRateLimitClockForTests(null);
    setInquiryEnvironmentForTests(null);
    await srv.close();
  }
});

test.after(async () => {
  setInquiryEnvironmentForTests(null);
  setInquiryRateLimitClockForTests(null);
  setInquiryRateLimitConfigForTests(null);
  setInquiryNotificationHookForTests(null);
  await pool.end();
});
