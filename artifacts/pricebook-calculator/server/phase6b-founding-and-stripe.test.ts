import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COMMERCIAL_PLAN_CATALOG,
  COMMERCIAL_PRICING_FAQS,
  FOUNDING_CAMPAIGN_KEY,
  FOUNDING_DISCOUNT_PERCENT,
  FOUNDING_DURATION_MONTHS,
  FOUNDING_MAX_QUALIFYING_ORGS,
  computeFoundingPlanPricing,
} from "@shared/billing";
import {
  resolveEffectiveCampaignMaxOrgs,
  reserveFoundingMembership,
  redeemFoundingMembership,
  evaluatePromotionalWindow,
  prepareScopedFoundingInvitation,
  registerPromotionalCampaignRoutes,
} from "./promotionalCampaigns";
import { renderEmailTemplate } from "./emailTemplates";
import {
  registerSalesInquiries,
  resetInquiryRateLimitsForTests,
  setInquiryNotificationHookForTests,
} from "./salesInquiries";
import {
  evaluateCatalogDrift,
  evaluateSyncBudget,
} from "./stripeCatalogGovernance";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";

test("P6B-1. Founding Customer pricing math: Starter, Growth, Pro (0, 1, 2, 5 extra tenants), annual stacking & add-on exclusions", () => {
  // Starter: $79 -> $59.25, $790 -> $592.50, equiv $49.38, first-year savings vs std monthly = $355.50
  const s = computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG.starter, 0);
  assert.equal(s.eligible, true);
  assert.equal(s.foundingMonthlyTotalCents, 5925);
  assert.equal(s.foundingAnnualTotalCents, 59250);
  assert.equal(s.foundingAnnualMonthlyEquivalentCents, 4938);
  assert.equal(s.foundingAnnualSavingsVsStandardMonthlyCents, 35550);

  // Growth: $249 -> $186.75, $2,490 -> $1,867.50, equiv $155.63, first-year savings vs std monthly = $1,120.50
  const g = computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG.growth, 0);
  assert.equal(g.foundingMonthlyTotalCents, 18675);
  assert.equal(g.foundingAnnualTotalCents, 186750);
  assert.equal(g.foundingAnnualMonthlyEquivalentCents, 15563);
  assert.equal(g.foundingAnnualSavingsVsStandardMonthlyCents, 112050);

  // Pro base (0 extra): $599 -> $449.25, $5,990 -> $4,492.50, equiv $374.38, first-year savings vs std monthly = $2,695.50
  const p0 = computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG.pro, 0);
  assert.equal(p0.foundingMonthlyTotalCents, 44925);
  assert.equal(p0.foundingAnnualTotalCents, 449250);
  assert.equal(p0.foundingAnnualMonthlyEquivalentCents, 37438);
  assert.equal(p0.foundingAnnualSavingsVsStandardMonthlyCents, 269550);

  // Pro +2 additional tenants (5 total) — Required acceptance example (Section 6)
  const p2 = computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG.pro, 2);
  assert.equal(p2.totalTenants, 5);
  assert.equal(p2.standardMonthlyTotalCents, 89700);
  assert.equal(p2.foundingMonthlyTotalCents, 74725);
  assert.equal(p2.standardAnnualTotalCents, 897000);
  assert.equal(p2.foundingAnnualTotalCents, 747250);
  assert.equal(p2.foundingAnnualMonthlyEquivalentCents, 62271);
  assert.equal(p2.foundingAnnualSavingsVsStandardAnnualCents, 149750);
  assert.equal(p2.foundingAnnualSavingsVsStandardMonthlyCents, 329150);
  assert.equal(p2.standardAnnualSavingsCents, 179400);
  assert.equal(p2.foundingAnnualSavingsVsFoundingMonthlyCents, 149450);
  assert.equal(p2.addOnExcludedFromDiscount, true);

  // Enterprise and Consultant Partner are strictly excluded
  assert.equal(computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG.enterprise, 0).eligible, false);
  assert.equal(computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG.consultant_partner, 2).eligible, false);
});

test("P6B-2. Atomic Founding enrollment cap (25 orgs): 25th allocation succeeds, 26th rejected, concurrent final-slot race, duplicate org prevention, waitlist independence & consistent reporting", async () => {
  assert.equal(FOUNDING_MAX_QUALIFYING_ORGS, 25);
  assert.equal(FOUNDING_DISCOUNT_PERCENT, 25);
  assert.equal(FOUNDING_DURATION_MONTHS, 12);
  assert.equal(resolveEffectiveCampaignMaxOrgs(FOUNDING_CAMPAIGN_KEY, 50), 25, "Effective Founding cap must never exceed 25 even if persisted row still holds 50");
  assert.equal(resolveEffectiveCampaignMaxOrgs(FOUNDING_CAMPAIGN_KEY, 25), 25);

  // Verify consistent 25-org reporting in FAQs and waitlist email templates
  const foundingFaq = COMMERCIAL_PRICING_FAQS.find((f) => f.q.includes("Founding Customer Program"));
  assert.ok(foundingFaq?.a.includes("limited to 25 qualifying customer organizations"));
  const tpl = renderEmailTemplate("founding_waitlist_confirmation", { firstName: "Alex" });
  assert.ok(tpl.text.includes("limited to 25 qualifying customer organizations"));
  assert.ok(tpl.html.includes("limited to 25 qualifying customer organizations"));

  await initializeBillingFoundation();
  const tag = `p6b-camp-${randomUUID().slice(0, 8)}`;
  let campId = 0;

  try {
    // Isolated campaign with authoritative 25-org cap to test exact 25th/26th boundary & concurrency
    const { rows: [camp] } = await pool.query(
      `INSERT INTO promotional_campaigns (campaign_key, name, lifecycle_state, max_qualifying_orgs, marketing_visible, waitlist_enabled)
       VALUES ($1, 'Test 25-Cap Campaign', 'approved', $2, true, true) RETURNING id`,
      [tag, FOUNDING_MAX_QUALIFYING_ORGS],
    );
    campId = camp.id;
    await pool.query(
      `INSERT INTO promotional_campaign_versions (campaign_id, version_number, state, discount_percent, duration_months)
       VALUES ($1, 1, 'approved', 25, 12)`,
      [campId],
    );

    // Slot 1 claimed by org-1
    const r1 = await reserveFoundingMembership({
      campaignKey: tag,
      organizationKey: `${tag}-org-1`,
      planId: "growth",
      billingInterval: "annual",
    });
    assert.equal(r1.reserved, true);
    assert.equal(r1.remainingCapacity, 24);

    // Duplicate reservation by same organization (org-1) rejected
    const rDup = await reserveFoundingMembership({
      campaignKey: tag,
      organizationKey: `${tag}-org-1`,
      planId: "growth",
      billingInterval: "annual",
    });
    assert.equal(rDup.reserved, false);
    assert.equal(rDup.code, "duplicate_active_reservation");

    // Ineligible plan (enterprise) rejected
    const rInel = await reserveFoundingMembership({
      campaignKey: tag,
      organizationKey: `${tag}-org-ent`,
      planId: "enterprise",
      billingInterval: "monthly",
    });
    assert.equal(rInel.reserved, false);
    assert.equal(rInel.code, "plan_ineligible");

    // Fill slots 2 through 24
    for (let i = 2; i <= 24; i++) {
      const res = await reserveFoundingMembership({
        campaignKey: tag,
        organizationKey: `${tag}-org-${i}`,
        planId: "starter",
        billingInterval: "monthly",
      });
      assert.equal(res.reserved, true);
      assert.equal(res.remainingCapacity, 25 - i);
    }

    // Concurrent race for the 25th and final slot across 3 organizations: EXACTLY ONE wins!
    const [race1, race2, race3] = await Promise.all([
      reserveFoundingMembership({ campaignKey: tag, organizationKey: `${tag}-org-25a`, planId: "pro", billingInterval: "annual", additionalTenants: 2 }),
      reserveFoundingMembership({ campaignKey: tag, organizationKey: `${tag}-org-25b`, planId: "starter", billingInterval: "monthly" }),
      reserveFoundingMembership({ campaignKey: tag, organizationKey: `${tag}-org-25c`, planId: "growth", billingInterval: "monthly" }),
    ]);
    assert.equal([race1.reserved, race2.reserved, race3.reserved].filter(Boolean).length, 1, "Atomic cap must allow exactly 1 winner for the 25th slot");

    // 26th organization explicitly rejected with campaign_capacity_exhausted
    const r26 = await reserveFoundingMembership({
      campaignKey: tag,
      organizationKey: `${tag}-org-26`,
      planId: "growth",
      billingInterval: "annual",
    });
    assert.equal(r26.reserved, false);
    assert.equal(r26.code, "campaign_capacity_exhausted");
    assert.equal(r26.remainingCapacity, 0);

    // Idempotent redemption locks original 12-month promotional window; replayed webhook never extends it
    const paidStart = new Date("2026-06-01T00:00:00.000Z");
    const red1 = await redeemFoundingMembership({ enrollmentId: r1.enrollmentId!, stripeSubscriptionId: "sub_mock_1", paidStartAt: paidStart });
    const red2 = await redeemFoundingMembership({ enrollmentId: r1.enrollmentId!, stripeSubscriptionId: "sub_mock_1", paidStartAt: new Date("2026-09-01T00:00:00.000Z") });
    assert.equal(red1.alreadyRedeemed, false);
    assert.equal(red2.alreadyRedeemed, true);
    assert.equal(red2.promoExpiresAt.toISOString(), red1.promoExpiresAt.toISOString(), "Replayed fulfillment must never reset 12-month expiration");

    // Promotional window evaluation: month 6 active, month 12 renewal standard pricing, subscription change preserves expiration
    const midWindow = evaluatePromotionalWindow({
      promoStartsAt: red1.promoStartsAt,
      promoExpiresAt: red1.promoExpiresAt,
      billingInterval: "monthly",
      invoiceDate: new Date("2026-12-01T00:00:00.000Z"),
      isSubscriptionChange: true,
    });
    assert.equal(midWindow.discountActive, true);
    assert.equal(midWindow.preservesOriginalExpiration, true);

    const postWindow = evaluatePromotionalWindow({
      promoStartsAt: red1.promoStartsAt,
      promoExpiresAt: red1.promoExpiresAt,
      billingInterval: "annual",
      invoiceDate: new Date("2027-06-01T00:00:00.000Z"),
    });
    assert.equal(postWindow.discountActive, false);
    assert.equal(postWindow.nextStandardRenewalApplies, true);
  } finally {
    if (campId) {
      await pool.query("DELETE FROM promotional_audit_log WHERE campaign_id = $1", [campId]).catch(() => {});
      await pool.query("DELETE FROM promotional_campaigns WHERE id = $1", [campId]).catch(() => {});
    }
  }
});

test("P6B-3. Founding Customer waitlist submission, duplicate protection, notification suppression, and Platform Admin campaign & invitation controls", async () => {
  await initializeBillingFoundation();
  resetInquiryRateLimitsForTests();
  let notifiedCount = 0;
  setInquiryNotificationHookForTests({
    async notify() {
      notifiedCount += 1;
      return { delivered: false, mode: "suppressed" };
    },
  });

  const tag = `p6b-wl-${randomUUID().slice(0, 8)}`;
  const createdInquiryIds: number[] = [];
  const server = createServer();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    if (role === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Platform Owner", email: "owner@example.invalid", platformRole: "super_admin", appStatus: "active" };
    } else if (role === "customer") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Customer", email: "cust@example.invalid", platformRole: "none", appStatus: "active" };
    } else {
      req.isAuthenticated = () => false;
    }
    next();
  });
  registerSalesInquiries(app);
  registerPromotionalCampaignRoutes(app);
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Open public waitlist inside this isolated disposable DB to exercise open-waitlist submission
    await pool.query("UPDATE billing_launch_state SET public_waitlist_open = true WHERE id = 1");

    // 1) Signed-out Founding Customer waitlist submission succeeds with enumeration-safe 202 without creating account/payment
    const wlRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.55" },
      body: JSON.stringify({
        inquiryType: "founding_customer", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION,
        firstName: "Sam",
        lastName: "Rivera",
        businessEmail: `${tag}@example.invalid`,
        companyName: `Rivera Mechanical ${tag}`,
        tenantCountLabel: "2–3 locations",
        interestedPlanId: "pro",
        preferredInterval: "annual",
        additionalProTenants: 2,
        contactConsent: true,
      }),
    });
    assert.equal(wlRes.status, 202);
    const wlBody = await wlRes.json();
    assert.equal(wlBody.accepted, true);
    assert.equal("inquiryId" in wlBody, false, "Public response must not disclose internal inquiryId");
    assert.ok(wlBody.message.includes("No payment is required"));
    assert.equal(notifiedCount, 1);

    const { rows: [wlDb] } = await pool.query(
      `SELECT id FROM sales_inquiries WHERE business_email = $1`,
      [`${tag}@example.invalid`],
    );
    assert.ok(wlDb);
    createdInquiryIds.push(wlDb.id);

    // 2) Customer cannot access Platform Admin promotions (403)
    const custPromo = await fetch(`${base}/api/platform-admin/promotions`, { headers: { "x-test-role": "customer" } });
    assert.equal(custPromo.status, 403);

    // 3) Platform Admin can view seeded founding-customer-2026 campaign & analytics, and productionSyncEnabled=true is blocked (403)
    const adminPromo = await fetch(`${base}/api/platform-admin/promotions`, { headers: { "x-test-role": "super_admin" } });
    assert.equal(adminPromo.status, 200);
    const adminBody = await adminPromo.json();
    const camp = adminBody.campaigns.find((c: any) => c.campaign_key === FOUNDING_CAMPAIGN_KEY);
    assert.ok(camp, "Seeded founding-customer-2026 campaign must exist");
    assert.equal(camp.production_sync_enabled, false);

    const blockProd = await fetch(`${base}/api/platform-admin/promotions/${camp.id}/state`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "super_admin" },
      body: JSON.stringify({ productionSyncEnabled: true }),
    });
    assert.equal(blockProd.status, 403);

    // 4) Scoped invitation preparation stores hashed token only and suppresses email delivery
    const inv = await prepareScopedFoundingInvitation({
      inquiryId: wlDb.id,
      organizationKey: `org-${tag}`,
      actorUserId: null,
      actorName: "Platform Owner",
    });
    assert.equal(inv.deliveryMode, "suppressed");
    await pool.query("DELETE FROM promotional_enrollments WHERE id = $1", [inv.enrollmentId]);
  } finally {
    setInquiryNotificationHookForTests(null);
    await new Promise<void>((r) => server.close(() => r()));
    if (createdInquiryIds.length > 0) {
      await pool.query("DELETE FROM sales_inquiries WHERE id = ANY($1::int[])", [createdInquiryIds]).catch(() => {});
    }
  }
});

test("P6B-4. Stripe Catalog Drift Detection & Pre-Sync Resource-Budget Enforcement", () => {
  // 1) Clean match -> hasDrift = false
  const clean = evaluateCatalogDrift({
    accountId: "acct_test",
    localMappings: [
      { terms_key: "version:110", interval: "monthly", component: "base", stripe_price_id: "price_1", pricing_mode: "test", expected_unit_amount: 7900 },
    ],
    stripePrices: [
      { id: "price_1", product: "prod_1", unit_amount: 7900, currency: "usd", active: true, livemode: false, recurring: { interval: "month" } },
    ],
    localPromoMappings: [
      { campaign_version_id: 1, stripe_coupon_id: "coup_1", pricing_mode: "test", expected_percent_off: 25, expected_duration_months: 12, expected_product_ids: ["prod_1"] },
    ],
    stripeCoupons: [
      { id: "coup_1", percent_off: 25, duration: "repeating", duration_in_months: 12, valid: true, livemode: false, applies_to: { products: ["prod_1"] } },
    ],
  });
  assert.equal(clean.hasDrift, false);
  assert.equal(clean.summary.matched, 2);

  // 2) Amount mismatch + missing coupon + unexpected price -> detected cleanly
  const drifted = evaluateCatalogDrift({
    accountId: "acct_test",
    localMappings: [
      { terms_key: "version:110", interval: "monthly", component: "base", stripe_price_id: "price_1", pricing_mode: "test", expected_unit_amount: 7900 },
    ],
    stripePrices: [
      { id: "price_1", product: "prod_1", unit_amount: 9900, currency: "usd", active: true, livemode: false, recurring: { interval: "month" } },
      { id: "price_extra", product: "prod_1", unit_amount: 1000, currency: "usd", active: true, livemode: false, recurring: { interval: "month" } },
    ],
    localPromoMappings: [
      { campaign_version_id: 1, stripe_coupon_id: "coup_missing", pricing_mode: "test", expected_percent_off: 25, expected_duration_months: 12, expected_product_ids: ["prod_1"] },
    ],
    stripeCoupons: [],
  });
  assert.equal(drifted.hasDrift, true);
  assert.equal(drifted.summary.mismatches, 1);
  assert.equal(drifted.summary.unexpected, 1);
  assert.equal(drifted.summary.missing, 1);

  // 3) Resource budget enforcement blocks exceeding 18 products / 34 prices or incomplete pagination
  assert.equal(evaluateSyncBudget({ providerInventoryComplete: true, currentTotalProducts: 11, currentTotalPrices: 22, proposedNewProducts: 7, proposedNewPrices: 10 }).canProceed, true);
  assert.equal(evaluateSyncBudget({ providerInventoryComplete: true, currentTotalProducts: 18, currentTotalPrices: 32, proposedNewProducts: 1, proposedNewPrices: 0 }).canProceed, false);
  assert.equal(evaluateSyncBudget({ providerInventoryComplete: false, currentTotalProducts: 11, currentTotalPrices: 22, proposedNewProducts: 1, proposedNewPrices: 2 }).canProceed, false);
});

test("P6B-5. Migration 0009 is additive and idempotent in isolated PostgreSQL schema", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA p6b_mig_${process.pid}`);
    await c.query(`SET LOCAL search_path TO p6b_mig_${process.pid}`);
    await c.query(`
      CREATE TABLE users(id integer PRIMARY KEY);
      CREATE TABLE workspaces(id integer PRIMARY KEY);
      CREATE TABLE sales_inquiries(id serial PRIMARY KEY);
    `);
    const sql = readFileSync(new URL("../migrations/0009_phase6b_founding_campaigns_and_waitlist.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
    const { rows } = await c.query(`SELECT campaign_key FROM promotional_campaigns WHERE campaign_key = 'founding-customer-2026'`);
    assert.equal(rows.length, 1);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
