import { currentClient } from "./consentTestSupport";
import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { createServer } from "node:http";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  marketingSuppressionEmailHash,
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";
import { marketingExportBody } from "./consentTestSupport";
import { PROVISIONAL_RETENTION_POLICY } from "@shared/retentionPolicy";
import { buildProspectTimelineNewestFirst } from "@shared/prospectTimeline";

const TEST_RATE_SECRET = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

async function startPrivacyTestApp() {
  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json({ limit: "1mb" }));
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    const staleAuth = req.headers["x-test-stale-auth"] === "true";
    req.session = { platformCsrf: "csrf-6g12f5" };
    req.auth = Object.assign(
      () => ({
        tokenType: "session_token",
        isAuthenticated: Boolean(role),
        userId: role ? `user_6g12f5_${role}` : null,
        sessionId: role ? `sess_6g12f5_${role}` : null,
        sessionClaims: {
          auth_time: staleAuth ? Math.floor(Date.now() / 1000) - 3600 : Math.floor(Date.now() / 1000) - 30,
          fva: staleAuth ? [60, 60] : [0, 0],
        },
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
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function seedOpenDevWaitlist() {
  await initializeBillingFoundation();
  await pool.query(`UPDATE billing_launch_state SET public_waitlist_open = TRUE WHERE id = 1`);
  await pool.query(
    `INSERT INTO promotional_campaigns (campaign_key, name, lifecycle_state, waitlist_enabled)
     VALUES ('founding_customer', 'Founding Customer', 'active', TRUE)
     ON CONFLICT (campaign_key) DO UPDATE SET lifecycle_state = 'active', waitlist_enabled = TRUE`,
  );
}

test("Phase 6G.12F.5A — Cross-inquiry, cross-company, case/whitespace-normalized marketing suppression, CSV exclusion, and new/duplicate submission protection", async () => {
  await seedOpenDevWaitlist();
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: TEST_RATE_SECRET,
  });
  await resetInquiryRateLimitsForTests();

  const srv = await startPrivacyTestApp();
  try {
    // 1. Seed same normalized email across ALL THREE inquiry types and DIFFERENT company names,
    //    with mixed case & surrounding whitespace, plus one separate opted-in control contact,
    //    plus same email in PRODUCTION (to verify zero cross-environment suppression).
    const { rows: [foundingRow] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, consent_recorded_at,
          disclosure_version, dedup_hash)
       VALUES ('development', 'founding_customer', 'new', 'Alex', 'Smith', '  Alex.Smith@MultiCo.Invalid  ',
               'Alpha HVAC', 'Founding interest', true, true, now() - interval '2 days',
               '2026-04-prelaunch-v1', 'dedup-cross-1')
       RETURNING id, consent_recorded_at, disclosure_version`,
    );
    const { rows: [enterpriseRow] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, consent_recorded_at,
          disclosure_version, dedup_hash)
       VALUES ('development', 'enterprise', 'new', 'Alex', 'Smith', 'alex.smith@multico.invalid',
               'Beta Mechanical Group', 'Enterprise rollout', true, true, now() - interval '1 day',
               '2026-04-prelaunch-v1', 'dedup-cross-2')
       RETURNING id, consent_recorded_at`,
    );
    const { rows: [partnerRow] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, consent_recorded_at,
          disclosure_version, dedup_hash)
       VALUES ('development', 'consultant_partner', 'new', 'Alex', 'Smith', 'ALEX.SMITH@MULTICO.INVALID',
               'Gamma Advisory LLC', 'Partner program', true, false, now() - interval '12 hours',
               '2026-04-prelaunch-v1', 'dedup-cross-3')
       RETURNING id`,
    );
    await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, consent_recorded_at,
          disclosure_version, dedup_hash)
       VALUES ('development', 'founding_customer', 'new', 'Control', 'OptIn', 'control-optin@example.invalid',
               'Control Plumbing', 'Keep opted in', true, true, now(),
               '2026-04-prelaunch-v1', 'dedup-control-1')`,
    );
    const { rows: [prodRow] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, consent_recorded_at,
          disclosure_version, dedup_hash)
       VALUES ('production', 'founding_customer', 'new', 'Alex', 'Smith', 'alex.smith@multico.invalid',
               'Prod Alpha HVAC', 'Production record', true, true, now(),
               '2026-04-prelaunch-v1', 'dedup-prod-same-email-1')
       RETURNING id`,
    );

    // 2. Secondary Super Admin & stale sign-in are blocked from withdrawing marketing consent
    const secRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${foundingRow.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "super_admin",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify(currentClient({ reason: "Unauthorized attempt" })),
      },
    );
    assert.equal(secRes.status, 403);

    const staleRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${foundingRow.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-test-stale-auth": "true",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify(currentClient({ reason: "Stale sign-in attempt" })),
      },
    );
    assert.ok(staleRes.status === 401 || staleRes.status === 403);

    // 3. Canonical Platform Owner withdraws marketing consent on the Founding record ->
    //    MUST suppress ALL THREE development records (Founding, Enterprise, Partner) while leaving PRODUCTION untouched!
    const wRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${foundingRow.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify(currentClient({ reason: "Prospect requested marketing opt-out across all outreach" })),
      },
    );
    assert.equal(wRes.status, 200);
    const wBody = await wRes.json();
    assert.equal(wBody.alreadyWithdrawn, false);
    assert.equal(wBody.suppressedInquiryCount, 3);

    // Verify all 3 dev rows are now marketing_consent = false, preserve record-specific original_marketing_consent & contact_consent
    const { rows: devRows } = await pool.query(
      `SELECT id, inquiry_type, contact_consent, marketing_consent, original_marketing_consent,
              consent_recorded_at, disclosure_version, marketing_consent_withdrawn_at
         FROM sales_inquiries
        WHERE id = ANY($1::int[])
        ORDER BY id ASC`,
      [[foundingRow.id, enterpriseRow.id, partnerRow.id]],
    );
    assert.equal(devRows.length, 3);
    assert.equal(devRows[0].marketing_consent, false);
    assert.equal(devRows[0].original_marketing_consent, true);
    assert.equal(devRows[0].contact_consent, true);
    assert.ok(devRows[0].marketing_consent_withdrawn_at);
    assert.equal(devRows[1].marketing_consent, false);
    assert.equal(devRows[1].original_marketing_consent, true);
    assert.equal(devRows[1].contact_consent, true);
    assert.ok(devRows[1].marketing_consent_withdrawn_at);
    assert.equal(devRows[2].marketing_consent, false);
    assert.equal(devRows[2].original_marketing_consent, false);
    assert.equal(devRows[2].contact_consent, true);
    assert.ok(devRows[2].marketing_consent_withdrawn_at);

    // Verify NO cross-environment suppression: production row remains marketing_consent = true, withdrawn_at = NULL
    const { rows: [prodAfter] } = await pool.query(
      `SELECT marketing_consent, marketing_consent_withdrawn_at FROM sales_inquiries WHERE id = $1`,
      [prodRow.id],
    );
    assert.equal(prodAfter.marketing_consent, true);
    assert.equal(prodAfter.marketing_consent_withdrawn_at, null);

    // Verify transactional notification_suppression_list was NOT conflated
    const { rows: notifSup } = await pool.query(
      `SELECT recipient_hash FROM notification_suppression_list WHERE recipient_hash = $1`,
      [marketingSuppressionEmailHash("alex.smith@multico.invalid")],
    );
    assert.equal(notifSup.length, 0);

    // 4. Repeat withdrawal attempt is idempotent (preserves original withdrawal timestamp, 0 new rows affected)
    const repeatRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${enterpriseRow.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify(currentClient({ reason: "Second withdrawal click" })),
      },
    );
    assert.equal(repeatRes.status, 200);
    const repeatBody = await repeatRes.json();
    assert.equal(repeatBody.alreadyWithdrawn, true);
    assert.equal(repeatBody.suppressedInquiryCount, 0);

    // 5. New public submission with DIFFERENT company name & marketingConsent=true MUST NOT override suppression
    const newCompanyRes = await fetch(`${srv.base}/api/public/inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        firstName: "Alex",
        lastName: "Smith",
        businessEmail: "  Alex.Smith@MultiCo.Invalid ",
        companyName: "Delta Brand New Co",
        tenantCountLabel: "11–25 locations",
        requirements: "Evaluating enterprise deployment for Delta Brand New Co",
        contactConsent: true,
        marketingConsent: true,
      }),
    });
    assert.equal(newCompanyRes.status, 202);

    const { rows: [deltaRow] } = await pool.query(
      `SELECT marketing_consent, original_marketing_consent, marketing_consent_withdrawn_at
         FROM sales_inquiries
        WHERE environment = 'development' AND company_name = 'Delta Brand New Co'`,
    );
    assert.ok(deltaRow);
    assert.equal(deltaRow.marketing_consent, false, "New submission must not override active marketing suppression");
    assert.equal(deltaRow.original_marketing_consent, true, "Submitted checkbox state preserved as record evidence");
    assert.ok(deltaRow.marketing_consent_withdrawn_at);

    // 6. Duplicate submission for Delta Brand New Co also keeps marketing_consent = false
    const dupRes = await fetch(`${srv.base}/api/public/inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        firstName: "Alex",
        lastName: "Smith",
        businessEmail: "alex.smith@multico.invalid",
        companyName: "Delta Brand New Co",
        tenantCountLabel: "11–25 locations",
        requirements: "Evaluating enterprise deployment for Delta Brand New Co",
        contactConsent: true,
        marketingConsent: true,
      }),
    });
    assert.equal(dupRes.status, 202);

    // 7. Marketing-Safe CSV export excludes ALL suppressed rows while including control-optin
    const mktExport = await fetch(`${srv.base}/api/platform-admin/inquiries/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-role": "owner",
        "x-platform-csrf": "csrf-6g12f5",
        origin: srv.base,
      },
      body: await marketingExportBody(srv.base, adminHeaders(srv.base)),
    });
    assert.equal(mktExport.status, 200);
    const mktCsv = await mktExport.text();
    assert.equal(mktCsv.toLowerCase().includes("alex.smith@multico.invalid"), false);
    assert.equal(mktCsv.includes("control-optin@example.invalid"), true);
  } finally {
    await srv.close();
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
});

test("Phase 6G.12F.5A — Concurrent public submission and admin marketing withdrawal serialize cleanly with zero unsuppressed leak", async () => {
  await seedOpenDevWaitlist();
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: TEST_RATE_SECRET,
  });
  await resetInquiryRateLimitsForTests();

  const srv = await startPrivacyTestApp();
  try {
    const { rows: [seedRow] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, consent_recorded_at,
          disclosure_version, dedup_hash)
       VALUES ('development', 'founding_customer', 'new', 'Race', 'Tester', 'race-check@example.invalid',
               'Race Co 1', 'Initial inquiry', true, true, now(),
               '2026-04-prelaunch-v1', 'dedup-race-1')
       RETURNING id`,
    );

    const [submitRes, withdrawRes] = await Promise.all([
      fetch(`${srv.base}/api/public/inquiries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
          firstName: "Race",
          lastName: "Tester",
          businessEmail: "RACE-CHECK@EXAMPLE.INVALID",
          companyName: "Race Co 2",
          tenantCountLabel: "5–10 locations",
          requirements: "Concurrent enterprise inquiry during withdrawal",
          contactConsent: true,
          marketingConsent: true,
        }),
      }),
      fetch(`${srv.base}/api/platform-admin/inquiries/${seedRow.id}/withdraw-marketing-consent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify(currentClient({ reason: "Concurrent marketing opt-out request" })),
      }),
    ]);

    assert.equal(submitRes.status, 202);
    assert.equal(withdrawRes.status, 200);

    // Regardless of which transaction acquired the advisory lock first, BOTH rows must end suppressed!
    const { rows } = await pool.query(
      `SELECT id, marketing_consent, marketing_consent_withdrawn_at
         FROM sales_inquiries
        WHERE environment = 'development' AND LOWER(BTRIM(business_email)) = 'race-check@example.invalid'`,
    );
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.marketing_consent, false);
      assert.ok(r.marketing_consent_withdrawn_at);
    }
  } finally {
    await srv.close();
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
});

test("Phase 6G.12F.5A — Privacy fulfillment integrity blocks unfulfilled completions, enforces per-type evidence, and preserves immutable audit logs", async () => {
  await seedOpenDevWaitlist();
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: TEST_RATE_SECRET,
  });
  await resetInquiryRateLimitsForTests();

  const srv = await startPrivacyTestApp();
  try {
    const { rows: [inq] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, qualification_status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, dedup_hash)
       VALUES ('development', 'founding_customer', 'new', 'seat_requested', 'Jordan', 'Lead',
               'fulfill-check@example.invalid', 'Fulfill HVAC', 'Scope', true, true, 'dedup-fulfill-1')
       RETURNING id`,
    );

    const createReq = async (requestType: string) => {
      const r = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "super_admin",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({ requestType, reason: `Recorded ${requestType} request` }),
      });
      assert.equal(r.status, 201);
      return (await r.json()).privacyRequest;
    };

    const mktReq = await createReq("marketing_withdrawal");
    const inqWReq = await createReq("inquiry_withdrawal");
    const corrReq = await createReq("correction");
    const accReq = await createReq("access");
    const delReq = await createReq("personal_data_deletion");

    // 1. Marketing withdrawal cannot be completed before suppression is actually executed
    const badMkt = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${mktReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Trying to mark completed early" }),
    });
    assert.equal(badMkt.status, 409);

    // Execute real withdrawal -> now completing marketing_withdrawal succeeds!
    const doWithdraw = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/withdraw-marketing-consent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify(currentClient({ reason: "Executing verified marketing withdrawal" })),
    });
    assert.equal(doWithdraw.status, 200);

    const okMkt = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${mktReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Suppression verified and completed" }),
    });
    assert.equal(okMkt.status, 200);
    const okMktBody = await okMkt.json();
    assert.equal(okMktBody.privacyRequest.fulfillment_evidence.verifiedType, "marketing_withdrawal");

    // 2. Inquiry withdrawal cannot be completed while stage is still seat_requested
    const badInqW = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${inqWReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Trying early inquiry withdrawal completion" }),
    });
    assert.equal(badInqW.status, 409);

    // A withdrawn sales stage alone is NOT privacy withdrawal evidence
    await pool.query(`UPDATE sales_inquiries SET qualification_status = 'withdrawn', status = 'lost' WHERE id = $1`, [inq.id]);
    const stageOnly = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${inqWReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Stage alone must not complete" }),
    });
    assert.equal(stageOnly.status, 409);
    const recorded = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/record-inquiry-withdrawal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify(currentClient({ reason: "Verified withdrawal request", verificationMethod: "email_reply_verified" })),
    });
    assert.equal(recorded.status, 200);
    const okInqW = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${inqWReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Inquiry stage confirmed withdrawn" }),
    });
    assert.equal(okInqW.status, 200);

    // 3. Correction & Access require privacy-minimized fulfillmentEvidence
    const badCorr = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${corrReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Missing correctedFields evidence" }),
    });
    assert.equal(badCorr.status, 409);

    const okCorr = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${corrReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({
        status: "completed",
        reason: "Updated company name per verified reply",
        confirmCorrectionsCompleted: true,
        fulfillmentEvidence: {
          verificationMethod: "email_reply_verified",
          correctedFields: ["company_name"],
        },
      }),
    });
    assert.equal(okCorr.status, 200);

    const badAcc = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${accReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Missing deliveryChannel" }),
    });
    assert.equal(badAcc.status, 409);

    const okAcc = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${accReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({
        status: "completed",
        reason: "Delivered summary to verified email",
        confirmDeliveryCompleted: true,
        fulfillmentEvidence: {
          verificationMethod: "email_reply_verified",
          deliveryChannel: "verified_email",
        },
      }),
    });
    assert.equal(okAcc.status, 200);

    // 4. Personal data deletion CANNOT be marked completed via simple status change
    const badDel = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${delReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ status: "completed", reason: "Simple status change must fail" }),
    });
    assert.equal(badDel.status, 409);
    const badDelBody = await badDel.json();
    assert.equal(badDelBody.code, "erasure_not_implemented_manual_verification_required");

    // Verify with explicit owner manual attestation it succeeds while NOT auto-deleting the inquiry row
    const okManualDel = await fetch(`${srv.base}/api/platform-admin/inquiries/${inq.id}/privacy-requests/${delReq.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({
        status: "completed",
        reason: "Independently verified manual fulfillment completed",
        confirmManualFulfillment: true,
        fulfillmentEvidence: {
          manualFulfillmentVerified: true,
          manualReferenceId: "PRIV-MANUAL-2026-001",
          verificationMethod: "owner_direct_verification",
        },
      }),
    });
    assert.equal(okManualDel.status, 200);

    // Verify timeline ordering & zero PII in platform_audit_logs + immutable DELETE trigger intact
    const listRes = await fetch(`${srv.base}/api/platform-admin/inquiries`, {
      headers: { "x-test-role": "owner" },
    });
    const listBody = await listRes.json();
    const row = listBody.inquiries.find((i: any) => i.id === inq.id);
    const timeline = buildProspectTimelineNewestFirst(row, listBody.audit);
    assert.equal(timeline[0].kind, "privacy_action");

    const { rows: [auditRow] } = await pool.query(
      `SELECT id, details FROM platform_audit_logs WHERE action = 'prospect.privacy_request_updated' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(JSON.stringify(auditRow.details).includes("fulfill-check@example.invalid"), false);
    await assert.rejects(
      () => pool.query(`DELETE FROM platform_audit_logs WHERE id = $1`, [auditRow.id]),
      /audit_immutability_violation/,
    );
  } finally {
    await srv.close();
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
});

test("Phase 6G.12F.5A — Migration 0013 pre-migration upgrade, idempotent reapplication, partial-schema fail-closed export, and downgrade safety", async () => {
  await seedOpenDevWaitlist();
  setInquiryEnvironmentForTests("development");
  const srv = await startPrivacyTestApp();
  const mig0013Path = path.resolve(process.cwd(), "migrations/0013_phase6g12f5_prospect_privacy_controls.sql");
  const mig0013Sql = fs.readFileSync(mig0013Path, "utf8");

  try {
    // 1. Simulate pre-0013 schema inside this disposable test DB (0014 depends on 0013, so remove it first)
    for (const t of ["withdrawn_pipeline_guard", "withdrawal_suppresses", "email_change_protection", "original_consent_evidence"]) {
      await pool.query(`DROP TRIGGER IF EXISTS trg_sales_inquiries_${t} ON sales_inquiries`);
    }
    await pool.query(`DROP TRIGGER IF EXISTS trg_sales_inquiries_marketing_suppression ON sales_inquiries`);
    await pool.query(`DROP TABLE IF EXISTS prospect_privacy_requests CASCADE`);
    await pool.query(`DROP TABLE IF EXISTS marketing_consent_suppressions CASCADE`);
    await pool.query(`
      ALTER TABLE sales_inquiries
        DROP COLUMN IF EXISTS original_marketing_consent,
        DROP COLUMN IF EXISTS marketing_consent_withdrawn_at,
        DROP COLUMN IF EXISTS marketing_consent_withdrawn_by_user_id,
        DROP COLUMN IF EXISTS marketing_consent_withdrawn_by_name,
        DROP COLUMN IF EXISTS marketing_consent_withdrawal_reason,
        DROP COLUMN IF EXISTS inquiry_withdrawn_at,
        DROP COLUMN IF EXISTS inquiry_withdrawal_effective_at,
        DROP COLUMN IF EXISTS inquiry_withdrawn_by_user_id,
        DROP COLUMN IF EXISTS inquiry_withdrawn_by_name,
        DROP COLUMN IF EXISTS inquiry_withdrawal_verification_method,
        DROP COLUMN IF EXISTS inquiry_withdrawal_reason
    `);

    // 2. Seed historical pre-migration inquiries with NULL consent_recorded_at & NULL disclosure_version
    const { rows: [hist1] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent,
          consent_recorded_at, disclosure_version, dedup_hash)
       VALUES ('development', 'enterprise', 'new', 'Hist', 'Unknown', 'hist-null@example.invalid',
               'Legacy Co', 'Legacy scope', true, true, NULL, NULL, 'dedup-hist-null-1')
       RETURNING id`,
    );

    // 3. Simulate PARTIAL migration (only withdrawal column added, suppression table missing) -> Marketing-Safe export MUST FAIL CLOSED (503)
    await pool.query(`ALTER TABLE sales_inquiries ADD COLUMN IF NOT EXISTS marketing_consent_withdrawn_at timestamp with time zone`);
    const partialExport = await fetch(`${srv.base}/api/platform-admin/inquiries/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify({ exportProfile: "marketing" }),
    });
    assert.equal(partialExport.status, 503);
    const partialBody = await partialExport.json();
    assert.equal(partialBody.code, "privacy_schema_partial");

    // 4. Apply full migration 0013 TWICE (upgrade + idempotent reapplication)
    await pool.query(mig0013Sql);
    await pool.query(mig0013Sql);

    // Verify unknown historical values remained NULL (never fabricated!)
    const { rows: [histAfter] } = await pool.query(
      `SELECT marketing_consent, original_marketing_consent, consent_recorded_at,
              disclosure_version, marketing_consent_withdrawn_at
         FROM sales_inquiries WHERE id = $1`,
      [hist1.id],
    );
    assert.equal(histAfter.marketing_consent, true);
    assert.equal(histAfter.original_marketing_consent, null);
    assert.equal(histAfter.consent_recorded_at, null);
    assert.equal(histAfter.disclosure_version, null);
    assert.equal(histAfter.marketing_consent_withdrawn_at, null);

    // 5. Downgrade safety: after withdrawal, base column marketing_consent is FALSE so older code checking only `marketing_consent IS TRUE` excludes it!
    const wRes = await fetch(`${srv.base}/api/platform-admin/inquiries/${hist1.id}/withdraw-marketing-consent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-role": "owner", "x-platform-csrf": "csrf-6g12f5", origin: srv.base },
      body: JSON.stringify(currentClient({ reason: "Downgrade safety verification withdrawal" })),
    });
    assert.equal(wRes.status, 200);
    const { rows: legacyQueryRows } = await pool.query(
      `SELECT id FROM sales_inquiries WHERE id = $1 AND marketing_consent IS TRUE`,
      [hist1.id],
    );
    assert.equal(legacyQueryRows.length, 0, "Withdrawn contact must remain excluded even under pre-0013 query semantics");
  } finally {
    await srv.close();
    setInquiryEnvironmentForTests(null);
  }
});

async function withPrivacyApp(run: (srv: Awaited<ReturnType<typeof startPrivacyTestApp>>) => Promise<void>) {
  await seedOpenDevWaitlist();
  // The previous test leaves this disposable DB upgraded; reapplying is idempotent.
  for (const file of ["0013_phase6g12f5_prospect_privacy_controls.sql", "0014_phase6g12f5h_consent_lifecycle.sql"]) {
    await pool.query(fs.readFileSync(path.resolve(process.cwd(), "migrations", file), "utf8"));
  }
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: TEST_RATE_SECRET,
  });
  await resetInquiryRateLimitsForTests();
  const srv = await startPrivacyTestApp();
  try {
    await run(srv);
  } finally {
    await srv.close();
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
}

const adminHeaders = (base: string, role = "owner", extra: Record<string, string> = {}) => ({
  "Content-Type": "application/json",
  "x-test-role": role,
  "x-platform-csrf": "csrf-6g12f5",
  origin: base,
  ...extra,
});

async function seedInquiry(email: string, key: string, environment = "development", status = "new") {
  const { rows: [row] } = await pool.query(
    `INSERT INTO sales_inquiries
       (environment, inquiry_type, status, first_name, last_name, business_email,
        company_name, requirements, contact_consent, marketing_consent, dedup_hash)
     VALUES ($1, 'enterprise', $2, 'Sam', 'Synthetic', $3, 'Synthetic Co', 'Scope', true, true, $4)
     RETURNING id`,
    [environment, status, email, key],
  );
  return row.id as number;
}

test("Phase 6G.12F.5B/H — lost is not withdrawal; explicit evidence is owner-only, idempotent, preserves sales state, and withdraws marketing", async () => {
  await withPrivacyApp(async (srv) => {
    const id = await seedInquiry("lost-lead@example.invalid", "dedup-5b-lost", "development", "lost");
    const prodId = await seedInquiry("lost-lead@example.invalid", "dedup-5b-lost-prod", "production", "lost");
    const api = (p: string) => `${srv.base}/api/platform-admin/inquiries/${p}`;
    const { privacyRequest } = await (await fetch(api(`${id}/privacy-requests`), {
      method: "POST", headers: adminHeaders(srv.base),
      body: JSON.stringify({ requestType: "inquiry_withdrawal", reason: "Recorded request" }),
    })).json();
    const complete = (role = "owner") => fetch(api(`${id}/privacy-requests/${privacyRequest.id}`), {
      method: "PATCH", headers: adminHeaders(srv.base, role),
      body: JSON.stringify({ status: "completed", reason: "Completing request" }),
    });
    assert.equal((await complete()).status, 409);
    assert.equal((await complete("super_admin")).status, 403);

    const body = { reason: "Verified withdrawal", verificationMethod: "owner_direct_verification" };
    const record = (target: number, role = "owner", extra = {}, payload: object = body) =>
      fetch(api(`${target}/record-inquiry-withdrawal`), {
        method: "POST", headers: adminHeaders(srv.base, role, extra), body: JSON.stringify(currentClient(payload)),
      });
    assert.equal((await record(id, "super_admin")).status, 403);
    assert.ok([401, 403].includes((await record(id, "owner", { "x-test-stale-auth": "true" })).status));
    assert.equal((await record(prodId)).status, 404);
    assert.equal((await record(id, "owner", {}, { reason: "No method" })).status, 400);
    assert.equal((await record(id, "owner", {}, { ...body, effectiveAt: "2999-01-01T00:00:00.000Z" })).status, 400);
    assert.equal((await fetch(api(`${id}/marketing-suppression-status`), { headers: adminHeaders(srv.base, "super_admin") })).status, 403);

    const first = await (await record(id, "owner", {}, { ...body, effectiveAt: "2020-01-02T00:00:00.000Z" })).json();
    assert.equal(first.alreadyWithdrawn, false);
    const second = await (await record(id)).json();
    assert.equal(second.alreadyWithdrawn, true);
    assert.equal(second.inquiry.inquiry_withdrawn_at, first.inquiry.inquiry_withdrawn_at);
    assert.equal((await complete()).status, 200);

    const { rows: [after] } = await pool.query(`SELECT * FROM sales_inquiries WHERE id = $1`, [id]);
    assert.equal(after.status, "lost");
    assert.equal(after.marketing_consent, false);
    assert.equal(after.original_marketing_consent, true);
    assert.equal(after.inquiry_withdrawal_effective_at.toISOString(), "2020-01-02T00:00:00.000Z");
    assert.equal(after.inquiry_withdrawn_by_name, "Canonical Owner");
    const { rows: [prod] } = await pool.query(`SELECT inquiry_withdrawn_at FROM sales_inquiries WHERE id = $1`, [prodId]);
    assert.equal(prod.inquiry_withdrawn_at, null);
  });
});

test("Phase 6G.12F.5B — correction, access, and deletion require explicit completion confirmation", async () => {
  await withPrivacyApp(async (srv) => {
    const id = await seedInquiry("confirm@example.invalid", "dedup-5b-confirm");
    const cases = [
      ["correction", { fulfillmentEvidence: { verificationMethod: "email_reply_verified", correctedFields: ["job_title"] } }],
      ["access", { fulfillmentEvidence: { verificationMethod: "email_reply_verified", deliveryChannel: "verified_email" } }],
      ["personal_data_deletion", { fulfillmentEvidence: { verificationMethod: "email_reply_verified", manualFulfillmentVerified: true, manualReferenceId: "REF-0001" } }],
    ] as const;
    for (const [requestType, payload] of cases) {
      const base = `${srv.base}/api/platform-admin/inquiries/${id}/privacy-requests`;
      const { privacyRequest } = await (await fetch(base, {
        method: "POST", headers: adminHeaders(srv.base),
        body: JSON.stringify({ requestType, reason: "Recorded request" }),
      })).json();
      const res = await fetch(`${base}/${privacyRequest.id}`, {
        method: "PATCH", headers: adminHeaders(srv.base),
        body: JSON.stringify({ status: "completed", reason: "Missing confirmation", ...payload }),
      });
      assert.equal(res.status, 409, requestType);
    }
  });
});

test("Phase 6G.12F.5B — database enforces suppression for pre-0013 style writes and protects suppression rows", async () => {
  await withPrivacyApp(async (srv) => {
    const id = await seedInquiry("rollback@example.invalid", "dedup-5b-rb");
    const res = await fetch(`${srv.base}/api/platform-admin/inquiries/${id}/withdraw-marketing-consent`, {
      method: "POST", headers: adminHeaders(srv.base), body: JSON.stringify(currentClient({ reason: "Opt out" })),
    });
    assert.equal(res.status, 200);
    // Legacy writers know nothing about suppression columns or tables
    const legacyId = await seedInquiry(" \tRollBack@Example.Invalid\n", "dedup-5b-rb-legacy");
    const prodId = await seedInquiry("rollback@example.invalid", "dedup-5b-rb-prod", "production");
    await pool.query(`UPDATE sales_inquiries SET marketing_consent = TRUE WHERE id = ANY($1::int[])`, [[id, legacyId]]);
    const { rows } = await pool.query(
      `SELECT id, marketing_consent, original_marketing_consent, marketing_consent_withdrawn_at
         FROM sales_inquiries WHERE id = ANY($1::int[]) ORDER BY id`,
      [[id, legacyId, prodId]],
    );
    assert.deepEqual(rows.map((r) => r.marketing_consent), [false, false, true]);
    assert.equal(rows[1].original_marketing_consent, true);
    assert.ok(rows[1].marketing_consent_withdrawn_at);
    assert.equal(rows[2].marketing_consent_withdrawn_at, null);
    await assert.rejects(() => pool.query(`DELETE FROM marketing_consent_suppressions`), /marketing_suppression_protected/);
  });
});

test("Phase 6G.12F.5B — duplicate submission racing withdrawal of the same row does not deadlock", async () => {
  await withPrivacyApp(async (srv) => {
    for (let n = 0; n < 6; n++) {
      await resetInquiryRateLimitsForTests();
      const payload = {
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, firstName: "Dee", lastName: "Dup",
        businessEmail: `dup-race-${n}@example.invalid`, companyName: "Dup Co",
        tenantCountLabel: "5–10 locations", requirements: "Synthetic duplicate race",
        contactConsent: true, marketingConsent: true,
      };
      const submit = () => fetch(`${srv.base}/api/public/inquiries`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      assert.equal((await submit()).status, 202);
      const { rows: [row] } = await pool.query(`SELECT id FROM sales_inquiries WHERE business_email = $1`, [payload.businessEmail]);
      const [dup, withdraw] = await Promise.all([
        submit(),
        fetch(`${srv.base}/api/platform-admin/inquiries/${row.id}/withdraw-marketing-consent`, {
          method: "POST", headers: adminHeaders(srv.base), body: JSON.stringify(currentClient({ reason: "Opt out" })),
        }),
      ]);
      assert.equal(dup.status, 202);
      assert.equal(withdraw.status, 200);
    }
  });
});

test("Phase 6G.12F.5B — tables without triggers (publish-style copy) report partial and fail closed", async () => {
  await withPrivacyApp(async (srv) => {
    const id = await seedInquiry("notrigger@example.invalid", "dedup-5b-nt");
    const withdraw = () => fetch(`${srv.base}/api/platform-admin/inquiries/${id}/withdraw-marketing-consent`, {
      method: "POST", headers: adminHeaders(srv.base), body: JSON.stringify(currentClient({ reason: "Opt out" })),
    });
    assert.equal((await withdraw()).status, 200);
    await pool.query(`ALTER TABLE sales_inquiries DISABLE TRIGGER trg_sales_inquiries_marketing_suppression`);
    try {
      const exported = await fetch(`${srv.base}/api/platform-admin/inquiries/export`, {
        method: "POST", headers: adminHeaders(srv.base), body: JSON.stringify({ exportProfile: "marketing" }),
      });
      assert.equal(exported.status, 503);
      assert.equal((await withdraw()).status, 503);
      // The application still applies suppression to new submissions
      const submitted = await fetch(`${srv.base}/api/public/inquiries`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, firstName: "No", lastName: "Trigger",
          businessEmail: "notrigger@example.invalid", companyName: "Second Co",
          tenantCountLabel: "5–10 locations", requirements: "Synthetic partial schema",
          contactConsent: true, marketingConsent: true,
        }),
      });
      assert.equal(submitted.status, 202);
      const { rows: [row] } = await pool.query(`SELECT marketing_consent FROM sales_inquiries WHERE company_name = 'Second Co'`);
      assert.equal(row.marketing_consent, false);
    } finally {
      await pool.query(`ALTER TABLE sales_inquiries ENABLE TRIGGER trg_sales_inquiries_marketing_suppression`);
    }
  });
});

test("Phase 6G.12F.5A — Provisional retention policy remains disabled and excludes ServiceTitan-derived data", () => {
  assert.equal(PROVISIONAL_RETENTION_POLICY.enforcementEnabled, false);
  assert.equal(PROVISIONAL_RETENTION_POLICY.appliesToServiceTitanDerivedData, false);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.activeProspects.value, 24);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.declinedProspects.value, 180);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.withdrawnProspects.value, 90);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.abandonedOnboardingDrafts.value, 30);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.expiredInvitations.value, 30);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.notificationHistory.value, 12);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.loginHistory.value, 12);
});

test("Phase 6G.12F.5B — withdrawal takes the suppression lock before the row lock (forced interleaving)", async () => {
  await withPrivacyApp(async (srv) => {
    const email = "lock-order@example.invalid";
    const id = await seedInquiry(email, "dedup-5b-lock");
    const submission = await pool.connect();
    try {
      await submission.query("BEGIN");
      await submission.query("SET LOCAL lock_timeout = '5s'");
      // Stand in for a duplicate submission: holds the suppression lock, then needs the row.
      await submission.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `marketing_suppression:development:${marketingSuppressionEmailHash(email)}`,
      ]);
      const withdrawal = fetch(`${srv.base}/api/platform-admin/inquiries/${id}/withdraw-marketing-consent`, {
        method: "POST", headers: adminHeaders(srv.base), body: JSON.stringify(currentClient({ reason: "Opt out" })),
      });
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows } = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
        waiting = rows.length > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(waiting, true);
      await submission.query(`UPDATE sales_inquiries SET duplicate_submission_count = duplicate_submission_count + 1 WHERE id = $1`, [id]);
      await submission.query("COMMIT");
      assert.equal((await withdrawal).status, 200);
    } finally {
      await submission.query("ROLLBACK").catch(() => {});
      submission.release();
    }
  });
});
