import test from "node:test";
import assert from "node:assert/strict";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  APPROVED_FOUNDING_DESCRIPTION,
  evaluatePublicFoundingCampaignStatus,
  provisionFoundingCustomerCampaign,
  reconcileFoundingCampaignCapacity,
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
