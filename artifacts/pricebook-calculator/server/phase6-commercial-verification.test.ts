import test from "node:test";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COMMERCIAL_CATALOG_VERSION,
  COMMERCIAL_PLAN_CATALOG,
  computePlanPricingTotals,
  resolveOnboardingFeeEligibility,
  resolvePlanCapabilities,
} from "@shared/billing";
import {
  reserveManagedItemCapacity,
  markManagedItemActive,
  markManagedItemAmbiguous,
  reconcileAuthoritativeServiceCatalog,
  getManagedItemUsage,
} from "./managedItemCapacity";
import {
  registerSalesInquiries,
  computePartnerEstimateMonthlyCents,
  resetInquiryRateLimitsForTests,
  setInquiryNotificationHookForTests,
} from "./salesInquiries";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { registerRoutes } from "./routes";
import { quoteTotal } from "./stripeCatalog";
import { paidCoverage } from "./stripeFulfillment";

test("P6-1 (P5-001 & P5-002). Dynamic Pro pricing totals, annual savings, monthly equivalent, and alternative labels across 0, 1, 2, 5 extra tenants", () => {
  const pro = COMMERCIAL_PLAN_CATALOG.pro;
  const cases = [
    { extra: 0, monthly: 59900, annual: 599000, savings: 119800, equiv: 49917, totalTenants: 3 },
    { extra: 1, monthly: 74800, annual: 748000, savings: 149600, equiv: 62333, totalTenants: 4 },
    { extra: 2, monthly: 89700, annual: 897000, savings: 179400, equiv: 74750, totalTenants: 5 },
    { extra: 5, monthly: 134400, annual: 1344000, savings: 268800, equiv: 112000, totalTenants: 8 },
  ];

  for (const c of cases) {
    const r = computePlanPricingTotals(pro, c.extra);
    assert.equal(r.monthlyTotalCents, c.monthly, `Pro +${c.extra} monthly`);
    assert.equal(r.annualTotalCents, c.annual, `Pro +${c.extra} annual`);
    assert.equal(r.annualSavingsCents, c.savings, `Pro +${c.extra} annual savings`);
    assert.equal(r.annualMonthlyEquivalentCents, c.equiv, `Pro +${c.extra} monthly equiv`);
    assert.equal(r.totalTenants, c.totalTenants);
  }

  // Starter & Growth base annual monthly equivalents match spec ($65.83 and $207.50)
  const starter = computePlanPricingTotals(COMMERCIAL_PLAN_CATALOG.starter, 0);
  assert.equal(starter.annualMonthlyEquivalentCents, 6583);
  assert.equal(starter.annualSavingsCents, 15800);

  const growth = computePlanPricingTotals(COMMERCIAL_PLAN_CATALOG.growth, 0);
  assert.equal(growth.annualMonthlyEquivalentCents, 20750);
  assert.equal(growth.annualSavingsCents, 49800);
});

test("P6-2 (P5-003). Managed pricebook item lifecycle: authoritative inactive/deleted release, incomplete pagination fail-closed, reactivation, ambiguous retention & bulk cap", async () => {
  await initializeBillingFoundation();
  const tag = `p6-life-${randomUUID().slice(0, 8)}`;
  let userId = 0;
  let wsId = 0;
  let tenantId = 0;

  try {
    const { rows: [u] } = await pool.query(`INSERT INTO users(name, email, role) VALUES($1, $2, 'admin') RETURNING id`, [tag, `${tag}@example.invalid`]);
    userId = u.id;
    const { rows: [w] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status) VALUES($1, $2, 'complete') RETURNING id`, [userId, tag]);
    wsId = w.id;
    const { rows: [t] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES($1, $2, $3, 'c', '', '') RETURNING id`,
      [wsId, tag, `${tag}-ext`],
    );
    tenantId = t.id;

    // Fill Starter capacity to 500/500 (svc-1..svc-500 active)
    await pool.query(
      `INSERT INTO managed_pricebook_items(workspace_id, tenant_id, external_service_id, status)
       SELECT $1, $2, 'svc-' || gs::text, 'active' FROM generate_series(1, 500) gs`,
      [wsId, tenantId],
    );

    // 1) Incomplete pagination MUST NOT release any capacity (fail closed)
    const partial = await reconcileAuthoritativeServiceCatalog({
      workspaceId: wsId,
      tenantId,
      paginationComplete: false,
      authoritativeActiveServiceIds: ["svc-1"],
      authoritativeInactiveServiceIds: ["svc-2"],
      limit: 500,
    });
    assert.equal(partial.reconciled, false);
    assert.equal(partial.releasedInactiveCount, 0);
    assert.equal(partial.releasedDeletedCount, 0);
    assert.equal(partial.currentCounted, 500);

    // 2) Authoritative complete catalog: svc-499 inactive, svc-500 deleted -> automatically releases 2 slots (498/500) while preserving rows!
    const activeIds = Array.from({ length: 498 }, (_, i) => `svc-${i + 1}`);
    const full = await reconcileAuthoritativeServiceCatalog({
      workspaceId: wsId,
      tenantId,
      paginationComplete: true,
      authoritativeActiveServiceIds: activeIds,
      authoritativeInactiveServiceIds: ["svc-499"],
      authoritativeDeletedServiceIds: ["svc-500"],
      limit: 500,
    });
    assert.equal(full.reconciled, true);
    assert.equal(full.releasedInactiveCount, 1);
    assert.equal(full.releasedDeletedCount, 1);
    assert.equal(full.currentCounted, 498);

    // Historical rows are preserved (never deleted)
    const usage = await getManagedItemUsage(wsId, 500);
    assert.equal(usage.activeCount, 498);
    assert.equal(usage.inactiveReleasedCount, 1);
    assert.equal(usage.deletedReleasedCount, 1);
    assert.equal(usage.totalCounted, 498);

    // 3) New services can use the 2 freed slots (svc-501, svc-502) -> back to 500/500
    const rFill = await reserveManagedItemCapacity({
      workspaceId: wsId,
      tenantId,
      externalServiceIds: ["svc-501", "svc-502"],
      limit: 500,
      operationType: "create",
    });
    assert.equal(rFill.allowed, true);
    assert.equal(rFill.currentCount, 500);
    await markManagedItemActive({ workspaceId: wsId, tenantId, externalServiceId: "svc-501" });
    await markManagedItemAmbiguous({ workspaceId: wsId, tenantId, externalServiceId: "svc-502" });

    // 4) Ambiguous reservation (svc-502) is retained across catalog reconciliation until explicitly reconciled
    const afterAmb = await reconcileAuthoritativeServiceCatalog({
      workspaceId: wsId,
      tenantId,
      paginationComplete: true,
      authoritativeActiveServiceIds: [...activeIds, "svc-501"],
      limit: 500,
    });
    assert.equal(afterAmb.currentCounted, 500, "Ambiguous reservation must remain counted until reconciled");

    // 5) Reactivated svc-499 MUST reacquire capacity and is blocked at 500/500!
    const rReactivate = await reserveManagedItemCapacity({
      workspaceId: wsId,
      tenantId,
      externalServiceIds: ["svc-499"],
      limit: 500,
      operationType: "reprice",
    });
    assert.equal(rReactivate.allowed, false, "Reactivated service must reacquire capacity before management");

    // 6) Bulk repricing cannot bypass Growth's 5,000-item limit
    const bulkIds = Array.from({ length: 4502 }, (_, i) => `bulk-${i + 1}`); // 500 + 4502 = 5002 > 5000
    const bulkOver = await reserveManagedItemCapacity({
      workspaceId: wsId,
      tenantId,
      externalServiceIds: bulkIds,
      limit: 5000,
      operationType: "reprice",
    });
    assert.equal(bulkOver.allowed, false, "Bulk operation must not bypass Growth 5,000-item limit");
  } finally {
    await pool.query("DELETE FROM managed_pricebook_items WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM tenants WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM workspaces WHERE id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = $1", [userId]).catch(() => {});
  }
});

test("P6-3 (P5-004). Signed-out public pricing & inquiry endpoints succeed without 'Not authenticated' while protected routes remain 401", async () => {
  await initializeBillingFoundation();
  const server = createServer();
  const app = express();
  app.use(express.json());
  // Replicate exact server/index.ts signed-out middleware ordering
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => false;
    next();
  });
  app.use("/api", (req, res, next) => {
    const publicApiPaths = new Set([
      "/version",
      "/config/smtp-status",
      "/auth/me",
      "/public/pricing",
      "/public/pricing/intent",
      "/public/inquiries",
    ]);
    if (publicApiPaths.has(req.path) || req.path.startsWith("/__clerk")) return next();
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Not authenticated" });
    }
    next();
  });
  registerSalesInquiries(app);
  await registerRoutes(server, app);
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Public GET /api/public/pricing -> 200 (never 401)
    const rPricing = await fetch(`${base}/api/public/pricing`);
    assert.equal(rPricing.status, 200);

    // Public POST /api/public/pricing/intent -> 403 checkout_closed (NEVER 401 Not authenticated!)
    const rIntent = await fetch(`${base}/api/public/pricing/intent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        planId: "growth",
        catalogVersion: COMMERCIAL_CATALOG_VERSION,
        interval: "annual",
        additionalTenants: 0,
      }),
    });
    assert.equal(rIntent.status, 403);
    const body = await rIntent.json();
    assert.equal(body.code, "checkout_closed");
    assert.notEqual(body.message, "Not authenticated");

    // Protected route remains strictly 401 (zero auth bypass!)
    const rProtected = await fetch(`${base}/api/quotes`);
    assert.equal(rProtected.status, 401);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("P6-4 (P5-005 & P5-006). Enterprise & Consultant Partner inquiry capture, spam/duplicate protection, mocked notification, and Platform Admin audited workflow", async () => {
  await initializeBillingFoundation();
  resetInquiryRateLimitsForTests();
  const notifications: any[] = [];
  setInquiryNotificationHookForTests({
    async notify(payload) {
      notifications.push(payload);
      return { delivered: true, mode: "mocked" };
    },
  });

  const tag = `p6-inq-${randomUUID().slice(0, 8)}`;
  const createdIds: number[] = [];
  const server = createServer();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    req.session = { platformCsrf: "test-csrf-token" };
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
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Partner pricing estimator math: $399 + $75 * client tenants
    assert.equal(computePartnerEstimateMonthlyCents(0), 39900);
    assert.equal(computePartnerEstimateMonthlyCents(5), 77400);

    // 1) Enterprise inquiry submission (signed out) — enumeration-safe 202 acknowledgment
    const entRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Jordan",
        lastName: "Taylor",
        businessEmail: `${tag}-ent@example.invalid`,
        companyName: `Apex Multi-Brand ${tag}`,
        jobTitle: "VP Operations",
        tenantCountLabel: "11–25 locations",
        annualRevenueRange: "$25M–$75M",
        requirements: "Centralized margin governance across 14 HVAC and plumbing ServiceTitan tenants.",
      }),
    });
    assert.equal(entRes.status, 202);
    const entBody = await entRes.json();
    assert.equal(entBody.accepted, true);
    assert.equal("inquiryId" in entBody, false, "Public response must not expose internal inquiryId");
    const { rows: [entDb] } = await pool.query(
      `SELECT id, status FROM sales_inquiries WHERE business_email = $1`,
      [`${tag}-ent@example.invalid`],
    );
    assert.ok(entDb);
    createdIds.push(entDb.id);
    assert.equal(entDb.status, "new");

    // 2) Duplicate submission returns identical enumeration-safe 202 without creating a second row
    const dupRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Jordan",
        lastName: "Taylor",
        businessEmail: `${tag}-ent@example.invalid`,
        companyName: `Apex Multi-Brand ${tag}`,
        jobTitle: "VP Operations",
        tenantCountLabel: "11–25 locations",
        annualRevenueRange: "$25M–$75M",
        requirements: "Centralized margin governance across 14 HVAC and plumbing ServiceTitan tenants.",
      }),
    });
    assert.equal(dupRes.status, 202);
    const dupBody = await dupRes.json();
    assert.equal("duplicate" in dupBody, false, "Public response must not disclose duplicate status");
    const { rows: [dupCheck] } = await pool.query(
      `SELECT COUNT(*)::int AS cnt, MAX(duplicate_submission_count)::int AS dup_cnt FROM sales_inquiries WHERE business_email = $1`,
      [`${tag}-ent@example.invalid`],
    );
    assert.equal(dupCheck.cnt, 1);
    assert.equal(dupCheck.dup_cnt, 1);

    // 3) Consultant Partner inquiry submission (signed out)
    const partRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.11" },
      body: JSON.stringify({
        inquiryType: "consultant_partner", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Alex",
        lastName: "Morgan",
        businessEmail: `${tag}-partner@example.invalid`,
        companyName: `Trade Advisory ${tag}`,
        companyWebsite: "https://tradeadvisory.example.invalid",
        currentClientTenants: 6,
        anticipatedClientTenants: 12,
        requirements: "Managing pricebook calibration for 6 independent plumbing contractors.",
      }),
    });
    assert.equal(partRes.status, 202);
    const { rows: [partDb] } = await pool.query(
      `SELECT id FROM sales_inquiries WHERE business_email = $1`,
      [`${tag}-partner@example.invalid`],
    );
    assert.ok(partDb);
    createdIds.push(partDb.id);
    assert.equal(notifications.length, 2, "Mocked notification hook received both inquiries without real email send");

    // 4) Honeypot spam trap returns 202 without inserting a record
    const spamRes = await fetch(`${base}/api/public/inquiries`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
      body: JSON.stringify({
        inquiryType: "enterprise", acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION, contactConsent: true,
        firstName: "Bot",
        lastName: "Spam",
        businessEmail: `bot-${tag}@example.invalid`,
        companyName: "SpamCo",
        tenantCountLabel: "5–10 locations",
        requirements: "Automated spam inquiry content here.",
        websiteTrap: "http://spam.invalid",
      }),
    });
    assert.equal(spamRes.status, 202);
    assert.equal(notifications.length, 2, "Spam trap must not create records or notify");

    // 5) Regular customer cannot access Platform Admin Sales & Partnerships (403)
    const custAdmin = await fetch(`${base}/api/platform-admin/inquiries`, { headers: { "x-test-role": "customer" } });
    assert.equal(custAdmin.status, 403);

    // 6) Platform Super Admin can list, filter, and audit-update status to 'won' (never auto-provisioning)
    const listRes = await fetch(`${base}/api/platform-admin/inquiries?q=${encodeURIComponent(tag)}`, {
      headers: { "x-test-role": "super_admin" },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.inquiries.length, 2);

    const patchRes = await fetch(`${base}/api/platform-admin/inquiries/${entDb.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: base,
        "x-platform-csrf": "test-csrf-token",
        "x-test-role": "super_admin",
      },
      body: JSON.stringify({ status: "won", internalNotes: "Approved for manual scoping." }),
    });
    assert.equal(patchRes.status, 200);
    const { rows: auditRows } = await pool.query(`SELECT * FROM sales_inquiry_audit WHERE inquiry_id = $1`, [entDb.id]);
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].previous_status, "new");
    assert.equal(auditRows[0].new_status, "won");
  } finally {
    setInquiryNotificationHookForTests(null);
    await new Promise<void>((r) => server.close(() => r()));
    if (createdIds.length > 0) {
      await pool.query("DELETE FROM sales_inquiries WHERE id = ANY($1::int[])", [createdIds]).catch(() => {});
    }
  }
});

test("P6-5 (Section 19). Mocked Stripe subscription lifecycle: Pro tenant allowance, verified coverage, onboarding waiver & no-duplicate, legacy preservation", () => {
  // 1) Pro + 2 extra tenants server-authoritative quote & allowance
  const proTerms = {
    key: "version:mock-pro",
    planId: "pro" as const,
    versionId: 999,
    agreementId: null,
    pricing: {
      currency: "USD" as const,
      includedSeats: 100000,
      includedTenants: 3,
      monthly: { baseCents: 59900, seatCents: null, tenantCents: 14900 },
      annual: { baseCents: 599000, seatCents: null, tenantCents: 149000 },
    },
  };
  assert.equal(quoteTotal(proTerms, { planId: "pro", interval: "annual", additionalSeats: 0, additionalTenants: 2 }), 897000);

  // 2) Mocked verified paid Stripe invoice funds exact Pro base + 2 extra tenants (duplicate/out-of-order unpaid invoice rejected)
  const nowSec = Math.floor(Date.now() / 1000);
  const subEnd = nowSec + 365 * 86400;
  const subItems = [
    { id: "si_base", price: { id: "price_pro_base_yr" }, quantity: 1, current_period_start: nowSec, current_period_end: subEnd },
    { id: "si_tenant", price: { id: "price_pro_tenant_yr" }, quantity: 2, current_period_start: nowSec, current_period_end: subEnd },
  ];
  const paidInvoice: any = {
    id: "in_mock_paid_1",
    status: "paid",
    subscription: "sub_mock_pro_1",
    lines: {
      data: [
        { type: "subscription", subscription: "sub_mock_pro_1", amount: 599000, price: { id: "price_pro_base_yr" }, quantity: 1, period: { start: nowSec, end: subEnd } },
        { type: "subscription", subscription: "sub_mock_pro_1", amount: 298000, price: { id: "price_pro_tenant_yr" }, quantity: 2, period: { start: nowSec, end: subEnd } },
      ],
    },
  };
  const unpaidInvoice: any = { ...paidInvoice, id: "in_mock_open_2", status: "open" };

  assert.ok(paidCoverage([paidInvoice], "sub_mock_pro_1", nowSec, subItems) instanceof Date, "Verified paid invoice must produce paidThrough Date");
  assert.equal(paidCoverage([unpaidInvoice], "sub_mock_pro_1", nowSec, subItems), null, "Unpaid invoice must never activate entitlement");

  // 3) Annual Pro onboarding waived ($0) & duplicate billing prevented
  assert.equal(resolveOnboardingFeeEligibility({ planId: "pro", interval: "annual", includeOnboarding: true, configuredFeeCents: 120000 }).feeCents, 0);
  assert.equal(resolveOnboardingFeeEligibility({ planId: "pro", interval: "monthly", includeOnboarding: true, configuredFeeCents: 120000, alreadyBilled: true }).eligible, false);

  // 4) Legacy plans remain intact with grandfathered capabilities
  assert.equal(resolvePlanCapabilities("business").isLegacyPlan, true);
  assert.equal(resolvePlanCapabilities("business").bulkRepricing, true);
});

test("P6-6. Migration 0008 is additive and idempotent in isolated PostgreSQL schema", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA p6_mig_${process.pid}`);
    await c.query(`SET LOCAL search_path TO p6_mig_${process.pid}`);
    await c.query(`
      CREATE TABLE users(id integer PRIMARY KEY);
      CREATE TABLE managed_pricebook_items(id serial PRIMARY KEY, workspace_id integer, tenant_id integer, status text);
    `);
    const sql = readFileSync(new URL("../migrations/0008_phase6_sales_inquiries_and_managed_item_lifecycle.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
    const { rows } = await c.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'p6_mig_${process.pid}' AND table_name IN ('sales_inquiries', 'sales_inquiry_audit')`,
    );
    assert.equal(rows.length, 2);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
