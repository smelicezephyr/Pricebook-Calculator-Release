import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  APPROVED_FOUNDING_DESCRIPTION,
  evaluatePublicFoundingCampaignStatus,
  provisionFoundingCustomerCampaign,
  reconcileFoundingCampaignCapacity,
  registerPromotionalCampaignRoutes,
  resolveEffectiveCampaignMaxOrgs,
} from "./promotionalCampaigns";
import { FOUNDING_CAMPAIGN_KEY, FOUNDING_MAX_QUALIFYING_ORGS } from "@shared/billing";

test("Phase 6G.3D: Founding Customer provisioning, rollback, capacity reconciliation, and independent lifecycle API", async () => {
  await initializeBillingFoundation();

  // Start clean on disposable test DB (zero campaigns, zero mappings, all 5 launch flags false)
  await pool.query("DELETE FROM promotional_enrollments");
  await pool.query("DELETE FROM promotional_provider_mappings");
  await pool.query("DELETE FROM promotional_audit_log");
  await pool.query("DELETE FROM promotional_campaign_versions");
  await pool.query("DELETE FROM promotional_campaigns");
  await pool.query(
    `UPDATE billing_launch_state
        SET public_registration_open = false,
            public_waitlist_open = false,
            customer_checkout_enabled = false,
            live_billing_enabled = false,
            production_enforcement_enabled = false
      WHERE id = 1`,
  );

  // 1. Missing campaign reports configured=false, pre_launch, allocationsAvailable=false (never advertises active guaranteed offer)
  const missingStatus = await evaluatePublicFoundingCampaignStatus({
    publicWaitlistOpen: false,
    customerCheckoutEnabled: false,
    foundingWaitlistOpen: false,
  });
  assert.equal(missingStatus.configured, false);
  assert.equal(missingStatus.status, "pre_launch");
  assert.equal(missingStatus.waitlistOpen, false);
  assert.equal(missingStatus.enrollmentOpen, false);
  assert.equal(missingStatus.allocationsAvailable, false);
  assert.equal(missingStatus.capacityExhausted, false);

  // 2. Reject wrong environment, wrong capacity, invalid approved terms, and missing reason
  const wrongEnv = await provisionFoundingCustomerCampaign({
    expectedEnvironment: "production",
    actualEnvironment: "development",
    actorUserId: null,
    actorName: "Owner",
    reason: "Provision founding campaign",
  });
  assert.equal(wrongEnv.provisioned, false);
  assert.equal(wrongEnv.code, "environment_mismatch");

  const wrongCap = await provisionFoundingCustomerCampaign({
    expectedEnvironment: "production",
    actualEnvironment: "production",
    actorUserId: null,
    actorName: "Owner",
    reason: "Provision founding campaign",
    maxQualifyingOrgs: 50,
  });
  assert.equal(wrongCap.provisioned, false);
  assert.equal(wrongCap.code, "invalid_capacity");

  const wrongTerms = await provisionFoundingCustomerCampaign({
    expectedEnvironment: "production",
    actualEnvironment: "production",
    actorUserId: null,
    actorName: "Owner",
    reason: "Provision founding campaign",
    discountPercent: 30,
  });
  assert.equal(wrongTerms.provisioned, false);
  assert.equal(wrongTerms.code, "invalid_approved_terms");

  // 3. Transaction rollback on audit insertion failure -> zero partial campaign/version rows!
  await pool.query(
    `ALTER TABLE promotional_audit_log ADD CONSTRAINT test_fail_provision_audit CHECK (action <> 'campaign_provisioned')`,
  );
  await assert.rejects(
    () =>
      provisionFoundingCustomerCampaign({
        expectedEnvironment: "production",
        actualEnvironment: "production",
        actorUserId: null,
        actorName: "Owner",
        reason: "Provision founding campaign rollback test",
      }),
    /test_fail_provision_audit/,
  );
  const { rows: [afterRollback] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM promotional_campaigns) AS c_cnt,
      (SELECT count(*)::int FROM promotional_campaign_versions) AS v_cnt
  `);
  assert.deepEqual(afterRollback, { c_cnt: 0, v_cnt: 0 });
  await pool.query(`ALTER TABLE promotional_audit_log DROP CONSTRAINT test_fail_provision_audit`);

  // 4. Correct production provisioning succeeds with exact approved terms, zero Stripe mappings, zero launch flag changes
  const okProv = await provisionFoundingCustomerCampaign({
    expectedEnvironment: "production",
    actualEnvironment: "production",
    actorUserId: null,
    actorName: "Scott Melice",
    reason: "Owner-authorized initial production Founding Customer provisioning",
  });
  assert.equal(okProv.provisioned, true);
  assert.ok(okProv.campaignId && okProv.versionId && okProv.auditLogId);

  const { rows: [camp] } = await pool.query(
    `SELECT * FROM promotional_campaigns WHERE id = $1`,
    [okProv.campaignId],
  );
  assert.equal(camp.campaign_key, FOUNDING_CAMPAIGN_KEY);
  assert.equal(camp.lifecycle_state, "approved");
  assert.equal(Number(camp.max_qualifying_orgs), FOUNDING_MAX_QUALIFYING_ORGS);
  assert.equal(camp.marketing_visible, true);
  assert.equal(camp.waitlist_enabled, true);
  assert.equal(camp.enrollment_enabled, false);
  assert.equal(camp.redemption_enabled, false);
  assert.equal(camp.sandbox_sync_enabled, false);
  assert.equal(camp.production_sync_enabled, false);
  assert.equal(camp.preserve_redeemed_benefits, true);

  // Zero Stripe provider mappings created automatically
  const { rows: [mapCnt] } = await pool.query(`SELECT count(*)::int AS cnt FROM promotional_provider_mappings`);
  assert.equal(mapCnt.cnt, 0);

  // 5. Duplicate provisioning attempt is rejected (campaign_already_exists)
  const dup = await provisionFoundingCustomerCampaign({
    expectedEnvironment: "production",
    actualEnvironment: "production",
    actorUserId: null,
    actorName: "Scott Melice",
    reason: "Duplicate attempt must fail",
  });
  assert.equal(dup.provisioned, false);
  assert.equal(dup.code, "campaign_already_exists");

  // 6. Capacity reconciliation (50 -> 25) preserves immutable historical version 1 and records audit log
  await pool.query(
    `UPDATE promotional_campaigns SET max_qualifying_orgs = 50, description = 'Limited to 50 qualifying customer organizations.' WHERE id = $1`,
    [okProv.campaignId],
  );
  const { rows: [v1Before] } = await pool.query(
    `SELECT * FROM promotional_campaign_versions WHERE id = $1`,
    [okProv.versionId],
  );
  assert.equal(resolveEffectiveCampaignMaxOrgs(FOUNDING_CAMPAIGN_KEY, 50), 25);

  const rec = await reconcileFoundingCampaignCapacity({
    campaignId: okProv.campaignId,
    targetMaxQualifyingOrgs: 25,
    actorUserId: null,
    actorName: "Scott Melice",
    reason: "Owner-authorized capacity reduction from 50 to 25 qualifying organizations",
  });
  assert.equal(rec.reconciled, true);
  assert.equal(rec.previousMaxOrgs, 50);
  assert.equal(rec.newMaxOrgs, 25);

  const { rows: [campAfter] } = await pool.query(`SELECT max_qualifying_orgs, description FROM promotional_campaigns WHERE id = $1`, [okProv.campaignId]);
  assert.equal(Number(campAfter.max_qualifying_orgs), 25);
  assert.equal(campAfter.description, APPROVED_FOUNDING_DESCRIPTION);

  const { rows: [v1After] } = await pool.query(`SELECT * FROM promotional_campaign_versions WHERE id = $1`, [okProv.versionId]);
  assert.deepEqual(v1After, v1Before);

  // 7. Lifecycle evaluation: pre_launch -> open -> capacityExhausted (still NOT ended!) -> paused -> ended
  const preLaunch = await evaluatePublicFoundingCampaignStatus({
    publicWaitlistOpen: false,
    customerCheckoutEnabled: false,
    foundingWaitlistOpen: false,
  });
  assert.equal(preLaunch.configured, true);
  assert.equal(preLaunch.status, "pre_launch");
  assert.equal(preLaunch.waitlistOpen, false);
  assert.equal(preLaunch.enrollmentOpen, false);
  assert.equal(preLaunch.allocationsAvailable, true);

  const openWaitlist = await evaluatePublicFoundingCampaignStatus({
    publicWaitlistOpen: true,
    customerCheckoutEnabled: false,
    foundingWaitlistOpen: true,
  });
  assert.equal(openWaitlist.status, "open");
  assert.equal(openWaitlist.waitlistOpen, true);
  assert.equal(openWaitlist.enrollmentOpen, false);
  assert.equal(openWaitlist.allocationsAvailable, true);

  // Exhaust all 25 allocations -> capacityExhausted=true, allocationsAvailable=false, status stays "open" (NOT "ended"!), waitlistOpen stays true!
  for (let i = 1; i <= 25; i++) {
    await pool.query(
      `INSERT INTO promotional_enrollments (campaign_id, campaign_version_id, organization_key, state, plan_id, billing_interval)
       VALUES ($1, $2, $3, 'redeemed', 'growth', 'annual')`,
      [okProv.campaignId, okProv.versionId, `org-${i}.example.com`],
    );
  }
  const exhausted = await evaluatePublicFoundingCampaignStatus({
    publicWaitlistOpen: true,
    customerCheckoutEnabled: false,
    foundingWaitlistOpen: true,
  });
  assert.equal(exhausted.status, "open");
  assert.equal(exhausted.waitlistOpen, true);
  assert.equal(exhausted.allocationsAvailable, false);
  assert.equal(exhausted.capacityExhausted, true);

  // Paused lifecycle
  await pool.query(`UPDATE promotional_campaigns SET lifecycle_state = 'paused' WHERE id = $1`, [okProv.campaignId]);
  const paused = await evaluatePublicFoundingCampaignStatus({
    publicWaitlistOpen: true,
    customerCheckoutEnabled: false,
    foundingWaitlistOpen: false,
  });
  assert.equal(paused.status, "paused");
  assert.equal(paused.waitlistOpen, false);

  // Ended lifecycle -> never enables any commercial launch flag!
  await pool.query(`UPDATE promotional_campaigns SET lifecycle_state = 'closed' WHERE id = $1`, [okProv.campaignId]);
  const ended = await evaluatePublicFoundingCampaignStatus({
    publicWaitlistOpen: false,
    customerCheckoutEnabled: false,
    foundingWaitlistOpen: false,
  });
  assert.equal(ended.status, "ended");
  assert.equal(ended.waitlistOpen, false);
  assert.equal(ended.enrollmentOpen, false);
  assert.equal(ended.allocationsAvailable, false);

  const { rows: [flags] } = await pool.query(`SELECT * FROM billing_launch_state WHERE id = 1`);
  assert.equal(flags.public_registration_open, false);
  assert.equal(flags.public_waitlist_open, false);
  assert.equal(flags.customer_checkout_enabled, false);
  assert.equal(flags.live_billing_enabled, false);
  assert.equal(flags.production_enforcement_enabled, false);
});

test("Phase 6G.9A: HTTP provisioning endpoint enforces canonical owner, CSRF, recent sign-in, idempotency, conflict protection, and audit trail", async () => {
  await initializeBillingFoundation();
  await pool.query("DELETE FROM promotional_enrollments");
  await pool.query("DELETE FROM promotional_provider_mappings");
  await pool.query("DELETE FROM promotional_audit_log");
  await pool.query("DELETE FROM promotional_campaign_versions");
  await pool.query("DELETE FROM promotional_campaigns");
  const { rows: [beforeAuditRow] } = await pool.query(
    `SELECT count(*)::int AS cnt FROM platform_audit_logs WHERE action = 'founding_campaign_provisioned'`,
  );
  const beforePlatAudits = Number(beforeAuditRow.cnt);
  await pool.query(
    `UPDATE billing_launch_state
        SET public_registration_open = false,
            public_waitlist_open = false,
            customer_checkout_enabled = false,
            live_billing_enabled = false,
            production_enforcement_enabled = false
      WHERE id = 1`,
  );

  // Create a synthetic owner user row for FK integrity in platform_audit_logs
  const { rows: [ownerRow] } = await pool.query(
    `INSERT INTO users (email, name, app_status, platform_role)
     VALUES ('owner-6g9a@example.invalid', 'Canonical Owner', 'active', 'super_admin')
     RETURNING id`,
  );

  const VALID_CSRF = "csrf-token-6g9a-valid";
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const mode = req.get("x-test-auth") || "none";
    const fresh = req.get("x-test-fresh") !== "stale";
    req.session = { platformCsrf: VALID_CSRF };
    req.auth = Object.assign(
      () => ({
        tokenType: "session_token",
        isAuthenticated: mode !== "none",
        userId: mode === "none" ? null : "user_test_6g9a",
        sessionId: mode === "none" ? null : "sess_test_6g9a",
        sessionClaims: fresh
          ? { fva: [1, -1], auth_time: Math.floor(Date.now() / 1000) - 30 }
          : { fva: [45, -1], auth_time: Math.floor(Date.now() / 1000) - 3600 },
      }),
      { [Symbol.for("@clerk/express.auth")]: true },
    );
    if (mode === "owner") {
      req.isAuthenticated = () => true;
      req.user = { id: ownerRow.id, name: "Canonical Owner", platformRole: "super_admin", appStatus: "active", isPlatformOwner: true };
    } else if (mode === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = { id: ownerRow.id, name: "Secondary SuperAdmin", platformRole: "super_admin", appStatus: "active", isPlatformOwner: false };
    } else if (mode === "customer") {
      req.isAuthenticated = () => true;
      req.user = { id: ownerRow.id, name: "Customer", platformRole: "none", appStatus: "active", isPlatformOwner: false };
    } else {
      req.isAuthenticated = () => false;
      req.user = undefined;
    }
    next();
  });
  registerPromotionalCampaignRoutes(app);

  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;

  const validBody = {
    expectedEnvironment: "development",
    reason: "Owner-authorized Phase 6G.9A Founding Customer provisioning test",
    confirmProvisioning: true,
    acknowledgeLaunchControlsUnchanged: true,
  };

  try {
    // 1. Unprovisioned GET /api/platform-admin/promotions reports authoritative Not Provisioned state (never 25/25)
    const unprovRes = await fetch(`${origin}/api/platform-admin/promotions`, {
      headers: { "x-test-auth": "owner" },
    });
    assert.equal(unprovRes.status, 200);
    const unprovData = await unprovRes.json();
    assert.equal(unprovData.applicationEnvironment, "development");
    assert.equal(unprovData.billingState.liveBillingEnabled, false);
    assert.equal(unprovData.foundingStatus.provisioned, false);
    assert.equal(unprovData.foundingStatus.remainingCapacity, null);
    assert.equal(unprovData.foundingStatus.effectivePublicWaitlistOpen, false);
    assert.equal(unprovData.analytics.remainingCapacity, null);
    assert.equal(unprovData.canProvisionFounding, true);

    // Non-owner super_admin sees canProvisionFounding=false
    const nonOwnerGet = await fetch(`${origin}/api/platform-admin/promotions`, {
      headers: { "x-test-auth": "super_admin" },
    });
    assert.equal(nonOwnerGet.status, 200);
    assert.equal((await nonOwnerGet.json()).canProvisionFounding, false);

    // 2. Unauthorized callers rejected (401 unauthenticated, 403 customer, 403 non-owner super_admin)
    const rUnauth = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF },
      body: JSON.stringify(validBody),
    });
    assert.equal(rUnauth.status, 401);

    const rCust = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "customer" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rCust.status, 403);
    assert.equal((await rCust.json()).code, "platform_owner_required");

    const rNonOwner = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "super_admin" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rNonOwner.status, 403);
    assert.equal((await rNonOwner.json()).code, "platform_owner_required");

    // 3. Invalid CSRF rejected (403 csrf_invalid)
    const rBadCsrf = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": "wrong-token", "x-test-auth": "owner" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rBadCsrf.status, 403);
    assert.equal((await rBadCsrf.json()).code, "csrf_invalid");

    // 4. Stale authentication rejected (403 reauthentication_required)
    const rStale = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "owner", "x-test-fresh": "stale" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rStale.status, 403);
    assert.equal((await rStale.json()).code, "reauthentication_required");

    // 5. Environment mismatch rejected (400 environment_mismatch)
    const rWrongEnv = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "owner" },
      body: JSON.stringify({ ...validBody, expectedEnvironment: "production" }),
    });
    assert.equal(rWrongEnv.status, 400);
    assert.equal((await rWrongEnv.json()).code, "environment_mismatch");

    // 6. Valid canonical Platform Owner provisioning succeeds (201)
    const rOk = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "owner" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rOk.status, 201);
    const okData = await rOk.json();
    assert.equal(okData.provisioned, true);
    assert.equal(okData.alreadyProvisioned, false);
    assert.ok(okData.campaignId && okData.versionId && okData.auditLogId && okData.platformAuditLogId);

    // 7. Repeated provisioning is idempotent (200 alreadyProvisioned=true, zero duplicate campaigns/versions/audits)
    const rRepeat = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "owner" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rRepeat.status, 200);
    const repData = await rRepeat.json();
    assert.equal(repData.provisioned, true);
    assert.equal(repData.alreadyProvisioned, true);
    assert.equal(repData.campaignId, okData.campaignId);

    const { rows: [counts] } = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM promotional_campaigns WHERE campaign_key = $1) AS camps,
        (SELECT count(*)::int FROM promotional_campaign_versions WHERE campaign_id = $2) AS vers,
        (SELECT count(*)::int FROM promotional_audit_log WHERE action = 'campaign_provisioned') AS promo_audits,
        (SELECT count(*)::int FROM platform_audit_logs WHERE action = 'founding_campaign_provisioned') AS plat_audits,
        (SELECT count(*)::int FROM promotional_provider_mappings) AS stripe_maps,
        (SELECT count(*)::int FROM promotional_enrollments) AS enrollments
    `, [FOUNDING_CAMPAIGN_KEY, okData.campaignId]);
    assert.deepEqual(counts, {
      camps: 1,
      vers: 1,
      promo_audits: 1,
      plat_audits: beforePlatAudits + 1,
      stripe_maps: 0,
      enrollments: 0,
    });

    // Post-provisioning GET reports provisioned=true, remainingCapacity=25, effectivePublicWaitlistOpen=false
    const provRes = await fetch(`${origin}/api/platform-admin/promotions`, {
      headers: { "x-test-auth": "owner" },
    });
    const provData = await provRes.json();
    assert.equal(provData.foundingStatus.provisioned, true);
    assert.equal(provData.foundingStatus.remainingCapacity, 25);
    assert.equal(provData.foundingStatus.campaignWaitlistEnabled, true);
    assert.equal(provData.foundingStatus.globalPublicWaitlistOpen, false);
    assert.equal(provData.foundingStatus.effectivePublicWaitlistOpen, false);
    assert.equal(provData.canProvisionFounding, false);

    // 8. All five commercial launch controls remain false
    const { rows: [launchFlags] } = await pool.query(`SELECT * FROM billing_launch_state WHERE id = 1`);
    assert.equal(launchFlags.public_registration_open, false);
    assert.equal(launchFlags.public_waitlist_open, false);
    assert.equal(launchFlags.customer_checkout_enabled, false);
    assert.equal(launchFlags.live_billing_enabled, false);
    assert.equal(launchFlags.production_enforcement_enabled, false);

    // 9. Conflicting existing campaign is NOT silently overwritten (409 campaign_conflict)
    await pool.query(`UPDATE promotional_campaigns SET max_qualifying_orgs = 50 WHERE id = $1`, [okData.campaignId]);
    const rConflict = await fetch(`${origin}/api/platform-admin/promotions/provision-founding`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Platform-CSRF": VALID_CSRF, "x-test-auth": "owner" },
      body: JSON.stringify(validBody),
    });
    assert.equal(rConflict.status, 409);
    assert.equal((await rConflict.json()).code, "campaign_conflict");
    const { rows: [still50] } = await pool.query(`SELECT max_qualifying_orgs FROM promotional_campaigns WHERE id = $1`, [okData.campaignId]);
    assert.equal(Number(still50.max_qualifying_orgs), 50);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
