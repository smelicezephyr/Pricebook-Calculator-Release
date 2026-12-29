import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COMMERCIAL_CATALOG_VERSION,
  COMMERCIAL_PLAN_CATALOG,
  GUIDED_ONBOARDING_POLICY,
  resolveOnboardingFeeEligibility,
  resolvePlanCapabilities,
  type Entitlements,
} from "@shared/billing";
import { quoteTotal } from "./stripeCatalog";
import {
  reserveManagedItemCapacity,
  markManagedItemActive,
  releaseManagedItemReservations,
  getManagedItemUsage,
} from "./managedItemCapacity";
import { pushQueue } from "./pushQueue";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { initializeBillingFoundation } from "./billingState";
import { encryptCredential } from "./credentialEncryption";

test("P5C-1. Public /api/public/pricing & /api/public/pricing/intent: authoritative catalog, no client price trust, closed-checkout enforcement", async () => {
  await initializeBillingFoundation();
  const server = createServer();
  const app = express();
  app.use(express.json());
  await registerRoutes(server, app);
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // 1) Unauthenticated GET /api/public/pricing returns authoritative catalog + closed launch flags
    const pub = await fetch(`${base}/api/public/pricing`);
    assert.equal(pub.status, 200);
    const data = await pub.json();
    assert.equal(data.catalogVersion, COMMERCIAL_CATALOG_VERSION);
    assert.equal(data.plans.growth.recommended, true);
    assert.equal(data.plans.enterprise.purchaseModel, "negotiated");
    assert.equal(data.plans.consultant_partner.purchaseModel, "approval_based_partner");
    assert.equal(data.plans.consultant_partner.annualBaseCents, null, "No invented annual Consultant Partner pricing");
    assert.ok(
      !JSON.stringify(data.plans.enterprise).includes("Platform-level Super Admin"),
      "Enterprise must never advertise Platform Super Admin privileges",
    );
    assert.equal(data.launch.publicRegistrationOpen, false);
    assert.equal(data.launch.customerCheckoutEnabled, false);

    // 2) POST /api/public/pricing/intent rejects client-supplied arbitrary amount/priceId fields (.strict())
    const forged = await fetch(`${base}/api/public/pricing/intent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        planId: "pro",
        catalogVersion: COMMERCIAL_CATALOG_VERSION,
        interval: "annual",
        additionalTenants: 2,
        stripePriceId: "price_fake_123",
      }),
    });
    assert.equal(forged.status, 400);

    // 3) Valid Pro + 2 extra tenants annual selection resolves server-side ($5,990 + 2*$1,490 = $8,970 = 897000 cents),
    //    waives onboarding on annual Pro, and blocks Checkout creation while launch controls are closed (403 checkout_closed)
    const intent = await fetch(`${base}/api/public/pricing/intent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        planId: "pro",
        catalogVersion: COMMERCIAL_CATALOG_VERSION,
        interval: "annual",
        additionalTenants: 2,
        includeOnboarding: true,
        onboardingFeeCents: 100000,
      }),
    });
    assert.equal(intent.status, 403);
    const body = await intent.json();
    assert.equal(body.code, "checkout_closed");
    assert.equal(body.resolvedSelection.recurringTotalCents, 897000);
    assert.equal(body.resolvedSelection.totalTenants, 5);
    assert.equal(body.resolvedSelection.onboarding.waived, true);
    assert.equal(body.resolvedSelection.onboarding.feeCents, 0);

    // 4) Enterprise and Consultant Partner are rejected from self-service Checkout intent (409 negotiated_plan_required)
    for (const nonSelfServe of ["enterprise", "consultant_partner"]) {
      const r = await fetch(`${base}/api/public/pricing/intent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          planId: nonSelfServe,
          catalogVersion: COMMERCIAL_CATALOG_VERSION,
          interval: "monthly",
          additionalTenants: 0,
        }),
      });
      assert.equal(r.status, 409);
      assert.equal((await r.json()).code, "negotiated_plan_required");
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("P5C-2. Guided onboarding fee ($500-$1,500), annual Growth/Pro waivers, and no duplicate onboarding charges", () => {
  // Optional default = $0
  assert.equal(resolveOnboardingFeeEligibility({ planId: "starter", interval: "monthly", includeOnboarding: false }).feeCents, 0);
  // Valid monthly Growth ($750)
  const mGrowth = resolveOnboardingFeeEligibility({ planId: "growth", interval: "monthly", includeOnboarding: true, configuredFeeCents: 75000 });
  assert.equal(mGrowth.eligible, true);
  assert.equal(mGrowth.waived, false);
  assert.equal(mGrowth.feeCents, 75000);
  // Out-of-range fees rejected ($499, $1,501)
  assert.equal(resolveOnboardingFeeEligibility({ planId: "starter", interval: "monthly", includeOnboarding: true, configuredFeeCents: 49900 }).eligible, false);
  assert.equal(resolveOnboardingFeeEligibility({ planId: "starter", interval: "monthly", includeOnboarding: true, configuredFeeCents: 150100 }).eligible, false);
  // Annual Growth & Annual Pro automatically waived
  for (const planId of ["growth", "pro"] as const) {
    const waived = resolveOnboardingFeeEligibility({ planId, interval: "annual", includeOnboarding: true, configuredFeeCents: 150000 });
    assert.equal(waived.eligible, true);
    assert.equal(waived.waived, true);
    assert.equal(waived.feeCents, 0);
  }
  // Duplicate onboarding charge prevented
  const dup = resolveOnboardingFeeEligibility({ planId: "starter", interval: "monthly", includeOnboarding: true, configuredFeeCents: 50000, alreadyBilled: true });
  assert.equal(dup.eligible, false);
  assert.equal(dup.feeCents, 0);
  assert.equal(GUIDED_ONBOARDING_POLICY.oneTime, true);
});

test("P5C-3. Pro additional tenant billing math ($599+$149/mo and $5,990+$1,490/yr) and Consultant Partner ($399+$75/mo)", () => {
  const proTerms = {
    key: "version:pro-test",
    planId: "pro" as const,
    versionId: 1,
    agreementId: null,
    pricing: {
      currency: "USD" as const,
      includedSeats: 100000,
      includedTenants: 3,
      monthly: { baseCents: 59900, seatCents: null, tenantCents: 14900 },
      annual: { baseCents: 599000, seatCents: null, tenantCents: 149000 },
    },
  };
  assert.equal(quoteTotal(proTerms, { planId: "pro", interval: "monthly", additionalSeats: 0, additionalTenants: 0 }), 59900);
  assert.equal(quoteTotal(proTerms, { planId: "pro", interval: "monthly", additionalSeats: 0, additionalTenants: 2 }), 59900 + 2 * 14900);
  assert.equal(quoteTotal(proTerms, { planId: "pro", interval: "annual", additionalSeats: 0, additionalTenants: 2 }), 599000 + 2 * 149000);

  const partnerTerms = {
    key: "agreement:partner-test",
    planId: "consultant_partner" as const,
    versionId: null,
    agreementId: 1,
    pricing: {
      currency: "USD" as const,
      includedSeats: 100000,
      includedTenants: 1,
      monthly: { baseCents: 39900, seatCents: null, tenantCents: 7500 },
      annual: { baseCents: null, seatCents: null, tenantCents: null },
    },
  };
  assert.equal(quoteTotal(partnerTerms, { planId: "consultant_partner", interval: "monthly", additionalSeats: 0, additionalTenants: 4 }), 39900 + 4 * 7500);
});

test("P5C-4. Managed pricebook item capacity: 499/500/501 Starter, 4999/5000/5001 Growth, duplicate/concurrent reservations, and failed release", async () => {
  await initializeBillingFoundation();
  const tag = `p5c-cap-${randomUUID().slice(0, 8)}`;
  let userId = 0;
  let wsId = 0;
  let tenantId = 0;

  try {
    const { rows: [u] } = await pool.query(`INSERT INTO users(name, email, role) VALUES($1, $2, 'admin') RETURNING id`, [tag, `${tag}@example.invalid`]);
    userId = u.id;
    const { rows: [w] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status) VALUES($1, $2, 'complete') RETURNING id`, [userId, tag]);
    wsId = w.id;
    const { rows: [t] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES($1, $2, $3, 'cid', '', '') RETURNING id`,
      [wsId, tag, `${tag}-ext`],
    );
    tenantId = t.id;

    // Seed 499 distinct active services for Starter boundary test
    await pool.query(
      `INSERT INTO managed_pricebook_items(workspace_id, tenant_id, external_service_id, status)
       SELECT $1, $2, 'svc-' || gs::text, 'active' FROM generate_series(1, 499) gs`,
      [wsId, tenantId],
    );

    // 500th distinct service succeeds
    const r500 = await reserveManagedItemCapacity({ workspaceId: wsId, tenantId, externalServiceIds: ["svc-500"], limit: 500, operationType: "create" });
    assert.equal(r500.allowed, true);
    assert.equal(r500.currentCount, 500);
    await markManagedItemActive({ workspaceId: wsId, tenantId, externalServiceId: "svc-500" });

    // Repricing an ALREADY managed service (svc-1) consumes 0 additional capacity even at 500/500!
    const rReprice = await reserveManagedItemCapacity({ workspaceId: wsId, tenantId, externalServiceIds: ["svc-1"], limit: 500, operationType: "reprice" });
    assert.equal(rReprice.allowed, true);
    assert.equal(rReprice.newlyReserved.length, 0);
    assert.equal(rReprice.currentCount, 500);

    // 501st distinct service is blocked on Starter (limit 500)
    const r501 = await reserveManagedItemCapacity({ workspaceId: wsId, tenantId, externalServiceIds: ["svc-501"], limit: 500, operationType: "create" });
    assert.equal(r501.allowed, false);
    assert.equal(r501.currentCount, 500);

    // Seed up to 4,999 for Growth boundary test
    await pool.query(
      `INSERT INTO managed_pricebook_items(workspace_id, tenant_id, external_service_id, status)
       SELECT $1, $2, 'svc-' || gs::text, 'active' FROM generate_series(501, 4999) gs`,
      [wsId, tenantId],
    );

    // Concurrent race for 5,000th slot between svc-5000 and svc-5001: exactly ONE wins, ONE is blocked!
    const [raceA, raceB] = await Promise.all([
      reserveManagedItemCapacity({ workspaceId: wsId, tenantId, externalServiceIds: ["svc-5000"], limit: 5000, operationType: "create" }),
      reserveManagedItemCapacity({ workspaceId: wsId, tenantId, externalServiceIds: ["svc-5001"], limit: 5000, operationType: "create" }),
    ]);
    assert.equal([raceA.allowed, raceB.allowed].filter(Boolean).length, 1, "Atomic reservation must permit exactly 1 winner at 5000 cap");
    const winnerId = raceA.allowed ? "svc-5000" : "svc-5001";

    // Release pending reservation on confirmed failure -> count drops back to 4,999
    await releaseManagedItemReservations({ workspaceId: wsId, tenantId, externalServiceIds: [winnerId] });
    const usage = await getManagedItemUsage(wsId, 5000);
    assert.equal(usage.totalCounted, 4999);

    // Unlimited plan (limit: null) permits 5,001+
    const rUnlim = await reserveManagedItemCapacity({ workspaceId: wsId, tenantId, externalServiceIds: ["svc-5000", "svc-5001"], limit: null, operationType: "create" });
    assert.equal(rUnlim.allowed, true);
  } finally {
    await pool.query("DELETE FROM managed_pricebook_items WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM tenants WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM workspaces WHERE id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = $1", [userId]).catch(() => {});
  }
});

test("P5C-5. Starter single-item repricing & creation allowed (with scope verification) + Enterprise cross-organization isolation", async () => {
  await initializeBillingFoundation();
  const tag = `p5c-iso-${randomUUID().slice(0, 8)}`;
  const server = createServer();
  const userIds: number[] = [];
  const wsIds: number[] = [];

  try {
    const { rows: [starterAdmin] } = await pool.query(`INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'admin', 'both') RETURNING *`, [`${tag}-s`, `${tag}-s@example.invalid`]);
    const { rows: [entAdmin] } = await pool.query(`INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'admin', 'both') RETURNING *`, [`${tag}-e`, `${tag}-e@example.invalid`]);
    const { rows: [otherOwner] } = await pool.query(`INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'admin', 'both') RETURNING *`, [`${tag}-o`, `${tag}-o@example.invalid`]);
    userIds.push(starterAdmin.id, entAdmin.id, otherOwner.id);

    const { rows: [wsStarter] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status, service_titan_app_key_encrypted) VALUES($1, $2, 'complete', $3) RETURNING id`, [starterAdmin.id, `${tag}-ws-s`, encryptCredential("app-k")]);
    const { rows: [wsEnt] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status, service_titan_app_key_encrypted) VALUES($1, $2, 'complete', $3) RETURNING id`, [entAdmin.id, `${tag}-ws-e`, encryptCredential("app-k")]);
    const { rows: [wsOther] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status, service_titan_app_key_encrypted) VALUES($1, $2, 'complete', $3) RETURNING id`, [otherOwner.id, `${tag}-ws-o`, encryptCredential("app-k")]);
    wsIds.push(wsStarter.id, wsEnt.id, wsOther.id);

    const { rows: [tStarter] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key) VALUES($1, 'Starter ST', $2, 'c', '', $3, '') RETURNING id`,
      [wsStarter.id, `${tag}-t-s`, encryptCredential("sec")],
    );
    const { rows: [tOther] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key) VALUES($1, 'Other Org ST', $2, 'c', '', $3, '') RETURNING id`,
      [wsOther.id, `${tag}-t-o`, encryptCredential("sec")],
    );

    const starterEnt: Entitlements = {
      workspaceId: wsStarter.id, status: "active", planId: "starter", hasAccess: true, administratorExempt: false,
      customerPreview: false, reason: "Starter", includedSeats: 2, additionalSeats: 0, seatLimit: 2, seatsUsed: 1,
      includedTenants: 1, additionalTenants: 0, tenantLimit: 1, tenantsUsed: 1, canInvite: true,
      overSeatLimit: false, overTenantLimit: false, expiresAt: null, features: resolvePlanCapabilities("starter"),
    };
    const entEnt: Entitlements = {
      workspaceId: wsEnt.id, status: "enterprise_provisioned", planId: "enterprise", hasAccess: true, administratorExempt: false,
      customerPreview: false, reason: "Enterprise", includedSeats: null, additionalSeats: 0, seatLimit: null, seatsUsed: 1,
      includedTenants: 5, additionalTenants: 0, tenantLimit: 5, tenantsUsed: 0, canInvite: true,
      overSeatLimit: false, overTenantLimit: false, expiresAt: null, features: resolvePlanCapabilities("enterprise"),
    };

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const isEnt = req.headers["x-actor"] === "enterprise";
      req.isAuthenticated = () => true;
      req.session = { save: (cb: any) => cb?.() };
      req.user = isEnt
        ? { ...entAdmin, role: "admin", pushPermission: "both", platformRole: "none", appStatus: "active" }
        : { ...starterAdmin, role: "admin", pushPermission: "both", platformRole: "none", appStatus: "active" };
      req.workspace = { id: isEnt ? wsEnt.id : wsStarter.id, ownerUserId: isEnt ? entAdmin.id : starterAdmin.id, status: "active", onboardingStatus: "complete" };
      req.workspaceRole = "owner";
      req.entitlements = isEnt ? entEnt : starterEnt;
      next();
    });
    await registerRoutes(server, app);
    server.on("request", app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    // 1) Starter single-item PATCH rejects batch/array masquerade with 400 (never trusts client single-item classification)
    const batchPatch = await fetch(`${base}/api/servicetitan/${tStarter.id}/services/101`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-actor": "starter" },
      body: JSON.stringify({ serviceIds: [101, 102], price: 250 }),
    });
    assert.equal(batchPatch.status, 400);

    // 2) Starter single-item PATCH reaches capacity check (NOT blocked by bulkRepricing 403!) -> at 500/500, new service returns 409 managed_item_limit_reached
    await pool.query(
      `INSERT INTO managed_pricebook_items(workspace_id, tenant_id, external_service_id, status)
       SELECT $1, $2, 's-' || gs::text, 'active' FROM generate_series(1, 500) gs`,
      [wsStarter.id, tStarter.id],
    );
    const overCapPatch = await fetch(`${base}/api/servicetitan/${tStarter.id}/services/99999`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-actor": "starter" },
      body: JSON.stringify({ price: 250 }),
    });
    assert.equal(overCapPatch.status, 409);
    assert.equal((await overCapPatch.json()).code, "managed_item_limit_reached");

    // 3) Starter single-item POST /services also enforces managed item capacity (409) instead of bulk 403
    const overCapCreate = await fetch(`${base}/api/servicetitan/${tStarter.id}/services`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-actor": "starter" },
      body: JSON.stringify({ code: "TEST-1", displayName: "Single Task", description: "Desc", price: 150, history: {
        pushType: "new_system", targetMePercent: 20, salesTaxPercent: 5, laborMode: "percent", laborHourlyRate: 100, laborPercent: 7,
        laborBurdenPercent: 20, commissionPercent: 10, commissionBurdenPercent: 20, financingFeePercent: 6, roundUp: false } }),
    });
    assert.equal(overCapCreate.status, 409);
    assert.equal((await overCapCreate.json()).code, "managed_item_limit_reached");

    // 4) Managed item usage endpoint returns live usage for administrator visibility
    const usageRes = await fetch(`${base}/api/billing/managed-items/usage`, { headers: { "x-actor": "starter" } });
    assert.equal(usageRes.status, 200);
    const usageBody = await usageRes.json();
    assert.equal(usageBody.totalCounted, 500);
    assert.equal(usageBody.limit, 500);

    // 5) Enterprise administrator is strictly isolated from Platform Super Admin routes and unrelated customer tenants
    const crossTenant = await fetch(`${base}/api/servicetitan/${tOther.id}/highest-tech-rate`, { headers: { "x-actor": "enterprise" } });
    assert.equal(crossTenant.status, 404, "Enterprise admin must never access unrelated organization's tenant");
    const platformBilling = await fetch(`${base}/api/platform-admin/billing`, { headers: { "x-actor": "enterprise" } });
    assert.ok(platformBilling.status === 403 || platformBilling.status === 404, "Enterprise admin must never access Platform Super Admin billing");
  } finally {
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    await pool.query("DELETE FROM managed_pricebook_items WHERE workspace_id = ANY($1::int[])", [wsIds]).catch(() => {});
    await pool.query("DELETE FROM tenants WHERE workspace_id = ANY($1::int[])", [wsIds]).catch(() => {});
    await pool.query("DELETE FROM workspaces WHERE id = ANY($1::int[])", [wsIds]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = ANY($1::int[])", [userIds]).catch(() => {});
  }
});

test("P5C-6. Priority queue scheduling: Pro/Enterprise claims ahead of Growth, and anti-starvation prevents lower-tier starvation", async () => {
  await initializeBillingFoundation();
  const tag = `p5c-q-${randomUUID().slice(0, 8)}`;
  const userIds: number[] = [];
  const wsIds: number[] = [];
  const histIds: number[] = [];

  try {
    const { rows: [u1] } = await pool.query(`INSERT INTO users(name, email, role) VALUES($1, $2, 'admin') RETURNING id`, [`${tag}-1`, `${tag}-1@example.invalid`]);
    const { rows: [u2] } = await pool.query(`INSERT INTO users(name, email, role) VALUES($1, $2, 'admin') RETURNING id`, [`${tag}-2`, `${tag}-2@example.invalid`]);
    userIds.push(u1.id, u2.id);
    const { rows: [wGrowth] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status) VALUES($1, $2, 'complete') RETURNING id`, [u1.id, `${tag}-g`]);
    const { rows: [wPro] } = await pool.query(`INSERT INTO workspaces(owner_user_id, name, onboarding_status) VALUES($1, $2, 'complete') RETURNING id`, [u2.id, `${tag}-p`]);
    wsIds.push(wGrowth.id, wPro.id);
    const { rows: [tG] } = await pool.query(`INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES($1, 'TG', $2, 'c', '', '') RETURNING id`, [wGrowth.id, `${tag}-tg`]);
    const { rows: [tP] } = await pool.query(`INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES($1, 'TP', $2, 'c', '', '') RETURNING id`, [wPro.id, `${tag}-tp`]);

    const now = new Date();
    const tenSecAgo = new Date(now.getTime() - 10_000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000);

    // Enqueue Growth (priority 0, 10s ago) and Pro (priority 1, now): Pro must claim FIRST!
    const { rows: [hGrowth] } = await pool.query(
      `INSERT INTO push_history(
         workspace_id, tenant_id, category_ids, status, target_me_percent, sales_tax_percent,
         labor_mode, labor_hourly_rate, labor_percent, labor_burden_percent,
         commission_percent, commission_burden_percent, financing_fee_percent,
         priority_tier, effective_plan_id, created_at
       )
       VALUES($1, $2, '[1]', 'pending', 30, 8, 'percent', 150, 7, 25, 10, 15, 7, 0, 'growth', $3) RETURNING id`,
      [wGrowth.id, tG.id, tenSecAgo],
    );
    const { rows: [hPro] } = await pool.query(
      `INSERT INTO push_history(
         workspace_id, tenant_id, category_ids, status, target_me_percent, sales_tax_percent,
         labor_mode, labor_hourly_rate, labor_percent, labor_burden_percent,
         commission_percent, commission_burden_percent, financing_fee_percent,
         priority_tier, effective_plan_id, created_at
       )
       VALUES($1, $2, '[1]', 'pending', 30, 8, 'percent', 150, 7, 25, 10, 15, 7, 1, 'pro', $3) RETURNING id`,
      [wPro.id, tP.id, now],
    );
    histIds.push(hGrowth.id, hPro.id);

    const first = await pushQueue.claimNextJob("test-worker-prio", { maxConcurrent: 10, now, starvationGuardMs: 5 * 60_000 });
    assert.ok(first && first.id === hPro.id, "Pro priority job must be claimed ahead of recent Growth job");

    // Reset both to pending, age Growth to 10 minutes (> 5m starvation guard): Growth MUST NOT STARVE and claims first!
    await pool.query(`UPDATE push_history SET status = 'pending', worker_id = NULL, started_at = NULL, lease_expires_at = NULL WHERE id = ANY($1::int[])`, [histIds]);
    await pool.query(`UPDATE push_history SET created_at = $2 WHERE id = $1`, [hGrowth.id, tenMinAgo]);

    const antiStarve = await pushQueue.claimNextJob("test-worker-prio", { maxConcurrent: 10, now, starvationGuardMs: 5 * 60_000 });
    assert.ok(antiStarve && antiStarve.id === hGrowth.id, "Aged Growth job must claim first under anti-starvation guard");
  } finally {
    await pool.query("DELETE FROM push_history WHERE id = ANY($1::int[])", [histIds]).catch(() => {});
    await pool.query("DELETE FROM tenants WHERE workspace_id = ANY($1::int[])", [wsIds]).catch(() => {});
    await pool.query("DELETE FROM workspaces WHERE id = ANY($1::int[])", [wsIds]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = ANY($1::int[])", [userIds]).catch(() => {});
  }
});

test("P5C-7. Migration 0007 is additive and idempotent in isolated PostgreSQL schema", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA p5c_mig_${process.pid}`);
    await c.query(`SET LOCAL search_path TO p5c_mig_${process.pid}`);
    await c.query(`
      CREATE TABLE workspaces(id integer PRIMARY KEY);
      CREATE TABLE tenants(id integer PRIMARY KEY);
      CREATE TABLE push_history(id integer PRIMARY KEY);
      CREATE TABLE billing_workspace_subscriptions(workspace_id integer PRIMARY KEY);
    `);
    const sql = readFileSync(new URL("../migrations/0007_phase5_managed_items_and_priority_queue.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
    const { rows } = await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'p5c_mig_${process.pid}' AND table_name = 'managed_pricebook_items'`);
    assert.equal(rows.length, 1);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
