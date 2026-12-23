import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  publicInquiryBodyMiddleware,
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryEnvironmentForTests,
  setRateLimitEnvForTests,
} from "./salesInquiries";
import { PROVISIONAL_RETENTION_POLICY } from "@shared/retentionPolicy";
import { buildProspectTimelineNewestFirst } from "@shared/prospectTimeline";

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

test("Phase 6G.12F.5 — Marketing withdrawal preserves original consent, excludes Marketing-Safe export, and survives duplicate submission", async () => {
  await seedOpenDevWaitlist();
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  });
  await resetInquiryRateLimitsForTests();

  const srv = await startPrivacyTestApp();
  try {
    // 1. Submit two founding waitlist prospects who opt in to marketing
    for (const email of ["withdraw-me@example.invalid", "stay-opted-in@example.invalid"]) {
      const r = await fetch(`${srv.base}/api/public/inquiries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inquiryType: "founding_customer",
          firstName: "Alex",
          lastName: "Contractor",
          businessEmail: email,
          companyName: "Summit Mechanical",
          tenantCountLabel: "1–2 locations",
          interestedPlanId: "growth",
          preferredInterval: "annual",
          contactConsent: true,
          marketingConsent: true,
        }),
      });
      assert.equal(r.status, 202);
    }

    const { rows: [target] } = await pool.query(
      `SELECT id, contact_consent, marketing_consent, consent_recorded_at, disclosure_version
         FROM sales_inquiries
        WHERE business_email = 'withdraw-me@example.invalid' AND environment = 'development'`,
    );
    assert.ok(target);
    assert.equal(target.marketing_consent, true);
    const originalConsentAt = target.consent_recorded_at;
    const originalDisclosureVersion = target.disclosure_version;

    // 2. Secondary Super Admin is BLOCKED (403) from withdrawing marketing consent
    const secRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${target.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "super_admin",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({ reason: "Prospect requested marketing opt-out via email" }),
      },
    );
    assert.equal(secRes.status, 403);

    // 3. Stale sign-in by Owner is BLOCKED (401/403)
    const staleRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${target.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-test-stale-auth": "true",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({ reason: "Prospect requested marketing opt-out via email" }),
      },
    );
    assert.ok(staleRes.status === 401 || staleRes.status === 403);

    // 4. Canonical Platform Owner with fresh sign-in withdraws marketing consent
    const withdrawRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${target.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({ reason: "Prospect emailed privacy contact requesting marketing opt-out" }),
      },
    );
    assert.equal(withdrawRes.status, 200);
    const withdrawBody = await withdrawRes.json();
    assert.equal(withdrawBody.alreadyWithdrawn, false);
    assert.equal(withdrawBody.inquiry.marketing_consent, false);
    assert.equal(withdrawBody.inquiry.original_marketing_consent, true);
    assert.equal(withdrawBody.inquiry.contact_consent, true);
    assert.ok(withdrawBody.inquiry.marketing_consent_withdrawn_at);
    assert.equal(withdrawBody.inquiry.disclosure_version, originalDisclosureVersion);
    assert.equal(
      new Date(withdrawBody.inquiry.consent_recorded_at).getTime(),
      new Date(originalConsentAt).getTime(),
    );

    const firstWithdrawnAt = withdrawBody.inquiry.marketing_consent_withdrawn_at;

    // 5. Repeat withdrawal is idempotent (preserves original withdrawal timestamp & does not duplicate audit)
    const repeatRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${target.id}/withdraw-marketing-consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({ reason: "Duplicate opt-out confirmation" }),
      },
    );
    assert.equal(repeatRes.status, 200);
    const repeatBody = await repeatRes.json();
    assert.equal(repeatBody.alreadyWithdrawn, true);
    assert.equal(
      new Date(repeatBody.inquiry.marketing_consent_withdrawn_at).getTime(),
      new Date(firstWithdrawnAt).getTime(),
    );

    const { rows: withdrawAudits } = await pool.query(
      `SELECT id FROM sales_inquiry_audit
        WHERE inquiry_id = $1 AND new_status = 'marketing_consent_withdrawn'`,
      [target.id],
    );
    assert.equal(withdrawAudits.length, 1);

    // 6. Marketing-Safe CSV export excludes withdrawn contact while keeping opted-in contact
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
    assert.equal(mktCsv.includes("withdraw-me@example.invalid"), false);
    assert.equal(mktCsv.includes("stay-opted-in@example.invalid"), true);

    // 7. Duplicate public submission with marketingConsent=true MUST NOT silently restore withdrawn consent
    const dupRes = await fetch(`${srv.base}/api/public/inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inquiryType: "founding_customer",
        firstName: "Alex",
        lastName: "Contractor",
        businessEmail: "withdraw-me@example.invalid",
        companyName: "Summit Mechanical",
        tenantCountLabel: "1–2 locations",
        interestedPlanId: "growth",
        preferredInterval: "annual",
        contactConsent: true,
        marketingConsent: true,
      }),
    });
    assert.equal(dupRes.status, 202);

    const { rows: [afterDup] } = await pool.query(
      `SELECT marketing_consent, marketing_consent_withdrawn_at, duplicate_submission_count,
              consent_recorded_at, disclosure_version
         FROM sales_inquiries WHERE id = $1`,
      [target.id],
    );
    assert.equal(afterDup.marketing_consent, false);
    assert.ok(afterDup.marketing_consent_withdrawn_at);
    assert.equal(afterDup.duplicate_submission_count, 1);
    assert.equal(afterDup.disclosure_version, originalDisclosureVersion);
    assert.equal(
      new Date(afterDup.consent_recorded_at).getTime(),
      new Date(originalConsentAt).getTime(),
    );
  } finally {
    await srv.close();
    setInquiryEnvironmentForTests(null);
    setRateLimitEnvForTests(null);
  }
});

test("Phase 6G.12F.5 — Environment-scoped privacy request lifecycle, owner authorization, no auto-deletion, and immutable audit preservation", async () => {
  await seedOpenDevWaitlist();
  setInquiryEnvironmentForTests("development");
  setRateLimitEnvForTests({
    NODE_ENV: "development",
    PUBLIC_INQUIRY_RATE_LIMIT_MODE: "ip_independent",
    PUBLIC_INQUIRY_RATE_LIMIT_SECRET: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  });
  await resetInquiryRateLimitsForTests();

  const srv = await startPrivacyTestApp();
  try {
    // Seed one development inquiry and one production inquiry
    const { rows: [devInq] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, dedup_hash)
       VALUES ('development', 'enterprise', 'new', 'Dev', 'Lead', 'dev-lead@example.invalid',
               'Dev Co', 'Enterprise pricing scope', true, true, 'dedup-dev-privacy-1')
       RETURNING id`,
    );
    const { rows: [prodInq] } = await pool.query(
      `INSERT INTO sales_inquiries
         (environment, inquiry_type, status, first_name, last_name, business_email,
          company_name, requirements, contact_consent, marketing_consent, dedup_hash)
       VALUES ('production', 'consultant_partner', 'new', 'Prod', 'Partner', 'prod-partner@example.invalid',
               'Prod Consulting', 'Partner scope', true, true, 'dedup-prod-privacy-1')
       RETURNING id`,
    );

    // 1. Environment isolation: development cannot record a privacy request against a production inquiry
    const crossEnvRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${prodInq.id}/privacy-requests`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({
          requestType: "personal_data_deletion",
          reason: "Cross-env isolation test",
        }),
      },
    );
    assert.equal(crossEnvRes.status, 404);

    // 2. Super Admin can record an incoming personal_data_deletion request
    const createRes = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${devInq.id}/privacy-requests`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "super_admin",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({
          requestType: "personal_data_deletion",
          reason: "Prospect submitted deletion inquiry via privacy inbox",
        }),
      },
    );
    assert.equal(createRes.status, 201);
    const createdReq = (await createRes.json()).privacyRequest;
    assert.equal(createdReq.status, "received");
    assert.equal(createdReq.completed_at, null);

    // 3. Secondary Super Admin is BLOCKED (403) from fulfilling/updating privacy request status
    const secPatch = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${devInq.id}/privacy-requests/${createdReq.id}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "super_admin",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({
          status: "verified",
          reason: "Identity verified via email reply",
        }),
      },
    );
    assert.equal(secPatch.status, 403);

    // 4. Canonical Platform Owner advances request to completed — NEVER auto-deletes prospect row!
    const ownerPatch = await fetch(
      `${srv.base}/api/platform-admin/inquiries/${devInq.id}/privacy-requests/${createdReq.id}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "owner",
          "x-platform-csrf": "csrf-6g12f5",
          origin: srv.base,
        },
        body: JSON.stringify({
          status: "completed",
          reason: "Fulfillment logged per manual procedure; no auto-delete executed",
        }),
      },
    );
    assert.equal(ownerPatch.status, 200);
    const updatedReq = (await ownerPatch.json()).privacyRequest;
    assert.equal(updatedReq.status, "completed");
    assert.ok(updatedReq.completed_at);

    // Verify inquiry row was NOT deleted
    const { rows: [stillExists] } = await pool.query(
      `SELECT id, business_email FROM sales_inquiries WHERE id = $1`,
      [devInq.id],
    );
    assert.equal(stillExists.business_email, "dev-lead@example.invalid");

    // 5. GET /api/platform-admin/inquiries returns environment-scoped privacyRequests and newest-first timeline
    const listRes = await fetch(`${srv.base}/api/platform-admin/inquiries`, {
      headers: { "x-test-role": "owner" },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.canManagePrivacyFulfillment, true);
    assert.equal(listBody.privacyRequests.length, 1);
    assert.equal(listBody.privacyRequests[0].inquiry_id, devInq.id);
    const devRow = listBody.inquiries.find((i: any) => i.id === devInq.id);
    const timeline = buildProspectTimelineNewestFirst(devRow, listBody.audit);
    assert.equal(timeline[0].kind, "privacy_action");

    // 6. Immutable platform_audit_logs still prohibits DELETE (migration 0012 untouched)
    const { rows: [auditRow] } = await pool.query(
      `SELECT id, details FROM platform_audit_logs WHERE action = 'prospect.privacy_request_updated' ORDER BY id DESC LIMIT 1`,
    );
    assert.ok(auditRow);
    assert.equal(JSON.stringify(auditRow.details).includes("dev-lead@example.invalid"), false);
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

test("Phase 6G.12F.5 — Provisional retention policy configuration is disabled and excludes ServiceTitan-derived data", () => {
  assert.equal(PROVISIONAL_RETENTION_POLICY.enforcementEnabled, false);
  assert.equal(PROVISIONAL_RETENTION_POLICY.appliesToServiceTitanDerivedData, false);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.activeProspects.value, 24);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.activeProspects.unit, "months");
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.declinedProspects.value, 180);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.withdrawnProspects.value, 90);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.abandonedOnboardingDrafts.value, 30);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.expiredInvitations.value, 30);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.notificationHistory.value, 12);
  assert.equal(PROVISIONAL_RETENTION_POLICY.rules.loginHistory.value, 12);
});
