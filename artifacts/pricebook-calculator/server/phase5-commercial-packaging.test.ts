import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COMMERCIAL_PLAN_CATALOG,
  resolvePlanCapabilities,
  isPlanWithUnlimitedSeats,
  pricingErrors,
  type Entitlements,
  type PriceDefinition,
} from "@shared/billing";
import { PRICING_FORMULA_VERSION, calculateRepairPrice } from "@shared/pricing";
import {
  setCachedTechRate,
  getStaleCachedTechRate,
  clearCachedTechRate,
  TECH_RATE_CACHE_TTL_MS,
  MAX_STALE_TECH_RATE_AGE_MS,
} from "./techRateCache";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { initializeBillingFoundation, evaluateDowngradeGovernanceConflicts } from "./billingState";
import { encryptCredential } from "./credentialEncryption";

test("P5-1. Commercial 4-tier + Consultant Partner catalog matches vertical SaaS specification and preserves full-accuracy Phase 4 formulas", () => {
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.monthlyBaseCents, 7900);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.annualBaseCents, 79000);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.includedTenants, 1);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.includedSeats, 2);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.pricebookItemLimit, 500);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.features.autoTechCompSync, false);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.features.manualTechCompAllowed, true);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.features.bulkRepricing, false);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.features.controlledRollback, false);
  assert.equal(COMMERCIAL_PLAN_CATALOG.starter.features.afterHoursIndependentMultipliers, true);

  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.monthlyBaseCents, 24900);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.annualBaseCents, 249000);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.includedTenants, 1);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.includedSeats, 5);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.pricebookItemLimit, 5000);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.features.autoTechCompSync, true);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.features.bulkRepricing, true);
  assert.equal(COMMERCIAL_PLAN_CATALOG.growth.features.controlledRollback, true);

  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.monthlyBaseCents, 59900);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.annualBaseCents, 599000);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.additionalTenantMonthlyCents, 14900);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.additionalTenantAnnualCents, 149000);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.includedTenants, 3);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.includedSeats, null);
  assert.equal(isPlanWithUnlimitedSeats("pro"), true);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.features.granularRbac, true);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.features.minGmGovernance, true);
  assert.equal(COMMERCIAL_PLAN_CATALOG.pro.features.priorityQueueConcurrency, true);

  assert.equal(COMMERCIAL_PLAN_CATALOG.enterprise.monthlyBaseCents, null);
  assert.equal(COMMERCIAL_PLAN_CATALOG.enterprise.includedTenants, 5);
  assert.equal(COMMERCIAL_PLAN_CATALOG.enterprise.features.crossBrandTemplates, true);

  assert.equal(COMMERCIAL_PLAN_CATALOG.consultant_partner.monthlyBaseCents, 39900);
  assert.equal(COMMERCIAL_PLAN_CATALOG.consultant_partner.additionalTenantMonthlyCents, 7500);

  // Legacy plans preserve existing financial governance behavior until an explicit migration policy exists
  const legacyBiz = resolvePlanCapabilities("business");
  assert.equal(legacyBiz.isLegacyPlan, true);
  assert.equal(legacyBiz.autoTechCompSync, true);
  assert.equal(legacyBiz.minGmGovernance, true);
  assert.equal(legacyBiz.granularRbac, true);

  // Pro pricing validation allows null seatCents because seats are unlimited
  const proPricing: PriceDefinition = {
    currency: "USD",
    includedSeats: 100000,
    includedTenants: 3,
    monthly: { baseCents: 59900, seatCents: null, tenantCents: 14900 },
    annual: { baseCents: 599000, seatCents: null, tenantCents: 149000 },
  };
  assert.deepEqual(pricingErrors("pro", proPricing), []);

  // Starter uses the exact same Phase 4 financial formula (never less accurate math for lower tiers)
  const calc = calculateRepairPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    calculationMode: "gm",
    partsCost: 300,
    salesTaxPercent: 8,
    targetGmPercent: 55,
    laborMode: "hours",
    laborHours: 2,
    laborHourlyRate: 205,
    highestTechRate: 48,
    numTechs: 1,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 6,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
    afterHours: true,
    afterHoursTechPayMultiplier: 1.5,
    afterHoursPricingMultiplier: 2.0,
    roundUp: false,
  });
  assert.ok(!calc.compensationBlocked && calc.roundedPrice > 0);
});

test("P5-2. Bounded maximum stale-cache age (24h) prevents indefinitely stale compensation data", () => {
  const tenantDbId = 8765432;
  const scope = { workspaceId: 1, tenantId: "ext-stale", clientId: "c1", clientSecret: "s1", appKey: "a1" };
  try {
    // 2 hours old: beyond 1h fresh TTL, within 24h stale cap -> allowed as stale fallback
    setCachedTechRate(tenantDbId, 55, scope, { cachedAt: Date.now() - TECH_RATE_CACHE_TTL_MS - 60 * 60 * 1000 });
    const withinCap = getStaleCachedTechRate(tenantDbId, scope);
    assert.ok(withinCap && withinCap.rate === 55 && withinCap.ageMs > TECH_RATE_CACHE_TTL_MS);

    // 25 hours old: exceeds MAX_STALE_TECH_RATE_AGE_MS -> evicted and rejected
    setCachedTechRate(tenantDbId, 55, scope, { cachedAt: Date.now() - MAX_STALE_TECH_RATE_AGE_MS - 60 * 60 * 1000 });
    const expired = getStaleCachedTechRate(tenantDbId, scope);
    assert.equal(expired, null, "Stale cache older than 24 hours must never be served");
  } finally {
    clearCachedTechRate(tenantDbId);
  }
});

test("P5-3. Migration 0006 is additive, idempotent, and preserves existing legacy plan rows", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA p5_mig_${process.pid}`);
    await c.query(`SET LOCAL search_path TO p5_mig_${process.pid}`);
    await c.query(`
      CREATE TABLE billing_plans(id text PRIMARY KEY, label text NOT NULL, available boolean NOT NULL DEFAULT false);
      INSERT INTO billing_plans(id, label, available) VALUES
        ('individual', 'Individual', true),
        ('business', 'Business', true),
        ('enterprise', 'Enterprise', false);
    `);
    const sql = readFileSync(new URL("../migrations/0006_phase5_commercial_plans_and_entitlements.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
    const { rows } = await c.query("SELECT id, label, available, tier_order, is_legacy FROM billing_plans ORDER BY tier_order, id");
    assert.equal(rows.length, 7);
    const biz = rows.find((r) => r.id === "business");
    assert.equal(biz.available, true, "Existing available flag on legacy plan must be preserved");
    assert.equal(biz.is_legacy, true);
    const starter = rows.find((r) => r.id === "starter");
    assert.equal(starter.available, false);
    assert.equal(starter.is_legacy, false);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

test("P5-4. Server-side Starter entitlements, server-authoritative quote validation, and downgrade governance preservation", async () => {
  await initializeBillingFoundation();
  const tag = `p5-${randomUUID().slice(0, 8)}`;
  const server = createServer();
  const userIds: number[] = [];
  let wsId = 0;
  let tenantId = 0;

  try {
    const { rows: [admin] } = await pool.query(
      `INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'admin', 'both') RETURNING *`,
      [`${tag}-admin`, `${tag}-admin@example.invalid`],
    );
    const { rows: [member] } = await pool.query(
      `INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'user', 'reprice_only') RETURNING *`,
      [`${tag}-member`, `${tag}-member@example.invalid`],
    );
    userIds.push(admin.id, member.id);

    const { rows: [ws] } = await pool.query(
      `INSERT INTO workspaces(owner_user_id, name, onboarding_status, onboarding_step, tenant_count, service_titan_app_key_encrypted)
       VALUES($1, $2, 'complete', 8, 1, $3) RETURNING id`,
      [admin.id, `${tag}-ws`, encryptCredential("synthetic-app-key")],
    );
    wsId = ws.id;

    await pool.query(
      `INSERT INTO workspace_memberships(workspace_id, user_id, role, app_role, push_permission)
       VALUES($1,$2,'owner','admin','both'), ($1,$3,'member','user','reprice_only')`,
      [wsId, admin.id, member.id],
    );
    await pool.query(
      `INSERT INTO settings(workspace_id, user_id, gross_margin_min_percent, allow_manual_tech_rate_override)
       VALUES($1, $2, '55', false)`,
      [wsId, admin.id],
    );
    const { rows: [t] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key, after_hours_multiplier, after_hours_tech_pay_multiplier, manual_tech_rate_fallback)
       VALUES($1, 'Starter Tenant', $2, 'cid-s', '', $3, '', 2.0, 1.5, 48.00) RETURNING id`,
      [wsId, `${tag}-st`, encryptCredential("synthetic-secret")],
    );
    tenantId = t.id;
    await pool.query(`INSERT INTO user_tenant_access(user_id, tenant_id) VALUES($1,$2)`, [member.id, tenantId]);

    // Governance conflict check: workspace has 55% min GM + member with reprice_only -> downgrading to starter or growth surfaces BOTH conflicts without modifying settings!
    const starterConflicts = await evaluateDowngradeGovernanceConflicts(wsId, "starter");
    assert.equal(starterConflicts.length, 2);
    assert.ok(starterConflicts.some((c) => c.code === "min_gm_governance_conflict"));
    assert.ok(starterConflicts.some((c) => c.code === "granular_rbac_conflict"));
    const proConflicts = await evaluateDowngradeGovernanceConflicts(wsId, "pro");
    assert.equal(proConflicts.length, 0);

    // Mount routes with Starter entitlements injected on req.entitlements
    const starterEntitlements: Entitlements = {
      workspaceId: wsId,
      status: "active",
      planId: "starter",
      hasAccess: true,
      administratorExempt: false,
      customerPreview: false,
      reason: "Starter active",
      includedSeats: 2,
      additionalSeats: 0,
      seatLimit: 2,
      seatsUsed: 2,
      includedTenants: 1,
      additionalTenants: 0,
      tenantLimit: 1,
      tenantsUsed: 1,
      canInvite: true,
      overSeatLimit: false,
      overTenantLimit: false,
      expiresAt: null,
      features: resolvePlanCapabilities("starter"),
    };

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const actor = req.headers["x-p5-actor"] === "member"
        ? { ...member, role: "user", pushPermission: "reprice_only", platformRole: "none", appStatus: "active" }
        : { ...admin, role: "admin", pushPermission: "both", platformRole: "none", appStatus: "active" };
      req.isAuthenticated = () => true;
      req.session = { save: (cb: any) => cb?.() };
      req.user = actor;
      req.workspace = { id: wsId, ownerUserId: admin.id, status: "active", onboardingStatus: "complete" };
      req.workspaceRole = actor.role === "admin" ? "owner" : "member";
      req.entitlements = starterEntitlements;
      next();
    });
    await registerRoutes(server, app);
    server.on("request", app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const reqAs = async (actor: "admin" | "member", method: string, path: string, body?: any) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { "x-p5-actor": actor, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    // 1) Starter GET /highest-tech-rate resolves tenant manual fallback (48.00) WITHOUT calling ServiceTitan API
    const comp = await reqAs("member", "GET", `/api/servicetitan/${tenantId}/highest-tech-rate?refresh=true`);
    assert.equal(comp.status, 200);
    assert.equal(comp.body.rate, 48);
    assert.equal(comp.body.source, "tenant_manual_fallback");
    assert.equal(comp.body.status, "manual_only_tier");
    assert.equal(comp.body.blocked, false);

    // 2) Starter blocks bulk repricing (System & Repair) and controlled rollback with HTTP 403 plan_entitlement_required
    const bulkSys = await reqAs("admin", "POST", `/api/servicetitan/${tenantId}/push`, {
      categoryIds: [1], calculationMode: "gm", targetGmPercent: 60, laborMode: "percent",
    });
    assert.equal(bulkSys.status, 403);
    assert.equal(bulkSys.body.code, "plan_entitlement_required");

    const bulkRep = await reqAs("admin", "POST", `/api/servicetitan/${tenantId}/push-repair`, {
      categoryIds: [1], calculationMode: "gm", targetGmPercent: 60, laborMode: "percent",
    });
    assert.equal(bulkRep.status, 403);
    assert.equal(bulkRep.body.code, "plan_entitlement_required");

    const rollback = await reqAs("admin", "POST", `/api/push-history/999999/revert`, {});
    assert.equal(rollback.status, 403);
    assert.equal(rollback.body.code, "plan_entitlement_required");

    // 3) Server-authoritative quote validation rejects forged client rate/source when member is unauthorized (403)
    const forgedQuote = await reqAs("member", "POST", "/api/quotes", {
      title: `${tag}-forged`,
      tenantId,
      materialsCost: "300",
      equipmentCost: "0",
      laborHoursInput: "2",
      calculatedPrice: "1600",
      calculatedGrossMargin: "60",
      calculatedEstimatedLabor: "200",
      calculatedMePercent: "20",
      calculationMode: "repair_gm",
      calculationSnapshot: JSON.stringify({
        calculationMode: "repair_gm",
        inputs: { laborMode: "hours", laborHours: 2, highestTechRate: 99, compensationSource: "servicetitan", targetGm: 60 },
      }),
    });
    assert.equal(forgedQuote.status, 403);

    // 4) Starter hourly quote using verified manual tenant fallback (48.00) succeeds (201) and stamps serverVerifiedCompensationSource
    const validStarterQuote = await reqAs("member", "POST", "/api/quotes", {
      title: `${tag}-starter-valid`,
      tenantId,
      materialsCost: "300",
      equipmentCost: "0",
      laborHoursInput: "2",
      calculatedPrice: "1600",
      calculatedGrossMargin: "60",
      calculatedEstimatedLabor: "200",
      calculatedMePercent: "20",
      calculationMode: "repair_gm",
      calculationSnapshot: JSON.stringify({
        calculationMode: "repair_gm",
        inputs: { laborMode: "hours", laborHours: 2, highestTechRate: 48, compensationSource: "tenant_manual_fallback", targetGm: 60 },
      }),
    });
    assert.equal(validStarterQuote.status, 201);
    const savedSnap = JSON.parse(validStarterQuote.body.calculationSnapshot);
    assert.equal(savedSnap.serverVerifiedCompensationSource, "tenant_manual_fallback");
  } finally {
    clearCachedTechRate(tenantId);
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
    await pool.query("DELETE FROM quotes WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM user_tenant_access WHERE user_id = ANY($1::int[])", [userIds]).catch(() => {});
    await pool.query("DELETE FROM tenants WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM settings WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM workspaces WHERE id = $1", [wsId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = ANY($1::int[])", [userIds]).catch(() => {});
  }
});
