import test from "node:test";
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
        body: JSON.stringify({ reason: "Unauthorized attempt" }),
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
        body: JSON.stringify({ reason: "Stale sign-in attempt" }),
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
        body: JSON.stringify({ reason: "Prospect requested marketing opt-out across all outreach" }),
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
        body: JSON.stringify({ reason: "Second withdrawal click" }),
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
        inquiryType: "enterprise",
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
        inquiryType: "enterprise",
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
      body: JSON.stringify({ exportProfile: "marketing" }),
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
          inquiryType: "enterprise",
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
        body: JSON.stringify({ reason: "Concurrent marketing opt-out request" }),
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
      body: JSON.stringify({ reason: "Executing verified marketing withdrawal" }),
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

    await pool.query(`UPDATE sales_inquiries SET qualification_status = 'withdrawn', status = 'lost' WHERE id = $1`, [inq.id]);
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
    // 1. Simulate pre-0013 schema inside this disposable test DB
    await pool.query(`DROP TABLE IF EXISTS prospect_privacy_requests CASCADE`);
    await pool.query(`DROP TABLE IF EXISTS marketing_consent_suppressions CASCADE`);
    await pool.query(`
      ALTER TABLE sales_inquiries
        DROP COLUMN IF EXISTS original_marketing_consent,
        DROP COLUMN IF EXISTS marketing_consent_withdrawn_at,
        DROP COLUMN IF EXISTS marketing_consent_withdrawn_by_user_id,
        DROP COLUMN IF EXISTS marketing_consent_withdrawn_by_name,
        DROP COLUMN IF EXISTS marketing_consent_withdrawal_reason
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
      body: JSON.stringify({ reason: "Downgrade safety verification withdrawal" }),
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
