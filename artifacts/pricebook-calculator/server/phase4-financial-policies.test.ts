import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  PRICING_FORMULA_VERSION,
  LEGACY_PHASE3_FORMULA_VERSION,
  LEGACY_PHASE2_FORMULA_VERSION,
  LEGACY_PHASE1_FORMULA_VERSION,
  calculateRepairPrice,
  calculateSystemPrice,
  calculateReverseRepairPrice,
  calculateReverseSystemPrice,
  resolveJobFormulaVersionPolicies,
} from "@shared/pricing";
import { ServiceTitanAPI } from "./servicetitan";
import { setCachedTechRate, getCachedTechRate, getStaleCachedTechRate, clearCachedTechRate, TECH_RATE_CACHE_TTL_MS } from "./techRateCache";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { initializeBillingFoundation } from "./billingState";
import { encryptCredential } from "./credentialEncryption";
import type { Tenant } from "@shared/schema";

const near = (actual: number, expected: number, tolerance = 0.011) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != independently expected ${expected}`);

function mockStApi(tenantId: string, request: (path: string) => Promise<unknown>) {
  const api = new ServiceTitanAPI({ tenantId } as Tenant);
  Object.assign(api, { request });
  return api;
}

test("P4-1. Independent After Hours multipliers (1.0, 1.5, 2.0): Production Pay & Hourly, multi-tech, forward/reverse parity", () => {
  // Spec example: Production Pay normal selling price $1,200; selling-price multiplier 2.0 -> $2,400
  const prodBase = {
    formulaVersion: PRICING_FORMULA_VERSION,
    calculationMode: "gm" as const,
    partsCost: 300,
    salesTaxPercent: 8,
    targetGmPercent: 55,
    laborMode: "percent",
    laborHours: 2,
    laborHourlyRate: 205,
    highestTechRate: 48,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 6,
    financingRecoveryPolicy: "recover" as const,
    financingReportingPolicy: "include_in_cogs" as const,
    roundUp: false,
  };
  for (const sellMult of [1.0, 1.5, 2.0]) {
    const res = calculateRepairPrice({
      ...prodBase,
      afterHours: true,
      afterHoursPricingMultiplier: sellMult,
      afterHoursTechPayMultiplier: 2.0, // Production Pay must ignore hourly tech pay multiplier
    });
    const expectedPrice = 1200 * sellMult;
    const expectedComm = expectedPrice * 0.12;
    const expectedFin = expectedPrice * 0.06;
    const expectedCogs = 324 + expectedComm + expectedFin;
    near(res.roundedPrice, expectedPrice);
    near(res.techLaborBurdened, 0);
    near(res.cogs, expectedCogs);
    near(res.grossMarginAmount, expectedPrice - expectedCogs);
  }

  // Hourly Repair GM with independent multipliers: $48 tech pay * 1.5 = $72/hr (+20% burden = $86.40/hr); 2 techs * 2 hrs = 4 total hrs
  // Normal base price: (324 + 4 * 48 * 1.2) / 0.27 = (324 + 230.40) / 0.27 = 2053.3333...
  // Selling price multiplier 2.0 -> 4106.67; Tech pay multiplier 1.5 -> direct labor = 4 * 72 = 288, burdened = 345.60
  const hourlyGm = calculateRepairPrice({
    ...prodBase,
    laborMode: "hours",
    laborHours: 2,
    numTechs: 2,
    afterHours: true,
    afterHoursTechPayMultiplier: 1.5,
    afterHoursPricingMultiplier: 2.0,
  });
  near(hourlyGm.directLaborCost, 288);
  near(hourlyGm.laborBurden, 57.60);
  near(hourlyGm.burdenedLaborCost, 345.60);
  near(hourlyGm.roundedPrice, 4106.67);
  const revGm = calculateReverseRepairPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    sellingPrice: hourlyGm.roundedPrice,
    partsCost: 300,
    salesTaxPercent: 8,
    laborMode: "hours",
    laborHours: 2,
    numTechs: 2,
    highestTechRate: 48,
    afterHours: true,
    afterHoursTechPayMultiplier: 1.5,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 6,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
  });
  near(revGm.burdenedLaborCost, 345.60);
  near(revGm.grossMarginAmount, hourlyGm.grossMarginAmount);

  // Repair Markup: customer billing rate $205 is NEVER multiplied by tech pay multiplier (2.0),
  // and tech wage $48 is NEVER multiplied by selling price multiplier (1.5)
  const hourlyMarkup = calculateRepairPrice({
    ...prodBase,
    calculationMode: "markup",
    materialMarkupPercent: 200,
    laborMode: "hours",
    laborHours: 2,
    numTechs: 1,
    afterHours: true,
    afterHoursTechPayMultiplier: 2.0,
    afterHoursPricingMultiplier: 1.5,
  });
  near(hourlyMarkup.customerLaborCharge, 410); // 2 * 205 (no tech pay multiplier, no double burden)
  near(hourlyMarkup.directLaborCost, 192);     // 2 * 48 * 2.0 (tech pay multiplier only)
  near(hourlyMarkup.burdenedLaborCost, 230.40);
  near(hourlyMarkup.roundedPrice, Math.round((1382 / 0.82) * 1.5 * 100) / 100);
});

test("P4-2. Phase 4 blocks missing hourly technician compensation while allowing zero-hour and percentage/Production Pay", () => {
  // Hourly Repair GM with hours > 0 and no highestTechRate -> blocked (never substitutes $205 billing rate)
  const blockedRepair = calculateRepairPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    calculationMode: "gm",
    partsCost: 300,
    salesTaxPercent: 8,
    targetGmPercent: 55,
    laborMode: "hours",
    laborHours: 2,
    laborHourlyRate: 205,
    highestTechRate: 0,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 6,
    roundUp: false,
  });
  assert.equal(blockedRepair.compensationBlocked, true);
  assert.equal(blockedRepair.roundedPrice, 0);

  // Zero-hour hourly calculation -> NOT blocked
  const zeroHourRepair = calculateRepairPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    calculationMode: "gm",
    partsCost: 300,
    salesTaxPercent: 8,
    targetGmPercent: 55,
    laborMode: "hours",
    laborHours: 0,
    laborHourlyRate: 205,
    highestTechRate: 0,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 6,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
    roundUp: false,
  });
  assert.ok(!zeroHourRepair.compensationBlocked);
  near(zeroHourRepair.roundedPrice, 1200);

  // Percentage-based System GM without technician compensation -> NOT blocked
  const pctSystem = calculateSystemPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    calculationMode: "gm",
    materialsCost: 1000,
    equipmentCost: 2000,
    salesTaxPercent: 8,
    targetGmPercent: 55,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 205,
    highestTechRate: 0,
    laborPercent: 7,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
    roundUp: false,
  });
  assert.ok(pctSystem.roundedPrice > 0);

  // Hourly System GM with hours > 0 and no highestTechRate -> withheld ($0, never substitutes $205)
  const blockedSys = calculateSystemPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    calculationMode: "gm",
    materialsCost: 1000,
    equipmentCost: 2000,
    salesTaxPercent: 8,
    targetGmPercent: 55,
    laborMode: "hours",
    laborHours: 8,
    numTechs: 2,
    laborHourlyRate: 205,
    highestTechRate: 0,
    laborPercent: 7,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    roundUp: false,
  });
  assert.equal(blockedSys.roundedPrice, 0);
  assert.equal(blockedSys.laborCost, 0);

  // Reverse System in Phase 4 also never substitutes $205 billing rate when highestTechRate is 0
  const revSys = calculateReverseSystemPrice({
    formulaVersion: PRICING_FORMULA_VERSION,
    sellingPrice: 15000,
    materialsCost: 1000,
    equipmentCost: 2000,
    salesTaxPercent: 8,
    laborMode: "hours",
    laborHours: 8,
    numTechs: 2,
    laborHourlyRate: 205,
    highestTechRate: 0,
    laborPercent: 7,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
  });
  assert.equal(revSys.laborCost, 0);
});

test("P4-3. Historical formula version compatibility (Phase 1, Phase 2, Phase 3, Phase 4, unsupported fail-closed)", () => {
  for (const version of [
    LEGACY_PHASE1_FORMULA_VERSION,
    LEGACY_PHASE2_FORMULA_VERSION,
    LEGACY_PHASE3_FORMULA_VERSION,
    PRICING_FORMULA_VERSION,
  ]) {
    const resolved = resolveJobFormulaVersionPolicies({ formulaVersion: version });
    assert.equal(resolved.supported, true, `Expected ${version} to be supported`);
    if (resolved.supported) assert.equal(resolved.effectiveVersion, version);
  }
  const bad = resolveJobFormulaVersionPolicies({ formulaVersion: "2099-99-unknown-v9" });
  assert.equal(bad.supported, false);
});

test("P4-4. ServiceTitan compensation diagnostics classify valid, partial, zero, missing, 403, 401, and 503 distinctly", async () => {
  const validApi = mockStApi("t-valid", async () => ({ data: [{ id: 1, hourlyRate: 42 }, { id: 2, hourlyRate: 54 }] }));
  const valid = await validApi.getTechnicianCompensationStatus();
  assert.equal(valid.status, "servicetitan_valid");
  assert.equal(valid.rate, 54);
  assert.equal(valid.warningMessage, null);

  const partialApi = mockStApi("t-partial", async (path) => {
    if (path.includes("payroll-settings")) return { hourlyRate: 0 };
    return { data: [{ id: 1, hourlyRate: 48 }, { id: 2, hourlyRate: 0 }, { id: 3 }] };
  });
  const partial = await partialApi.getTechnicianCompensationStatus();
  assert.equal(partial.status, "servicetitan_partial");
  assert.equal(partial.rate, 48);
  assert.equal(partial.zeroRateCount, 2);
  assert.ok(partial.warningMessage && partial.warningMessage.includes("zero or missing"));

  const zeroApi = mockStApi("t-zero", async () => ({ data: [{ id: 1, hourlyRate: 0 }, { id: 2, hourlyRate: 0 }] }));
  const zero = await zeroApi.getTechnicianCompensationStatus();
  assert.equal(zero.status, "servicetitan_zero");
  assert.equal(zero.rate, null);

  const missingApi = mockStApi("t-missing", async () => ({ data: [] }));
  const missing = await missingApi.getTechnicianCompensationStatus();
  assert.equal(missing.status, "servicetitan_missing");
  assert.equal(missing.rate, null);

  const forbiddenApi = mockStApi("t-403", async () => { throw new Error("ServiceTitan API error 403 Forbidden"); });
  const forbidden = await forbiddenApi.getTechnicianCompensationStatus();
  assert.equal(forbidden.status, "missing_permissions");
  assert.equal(forbidden.rate, null);

  const authApi = mockStApi("t-401", async () => { throw new Error("401 Unauthorized invalid_client"); });
  const auth = await authApi.getTechnicianCompensationStatus();
  assert.equal(auth.status, "auth_failure");
  assert.equal(auth.rate, null);

  const apiErrApi = mockStApi("t-503", async () => { throw new Error("503 Service Unavailable"); });
  const apiErr = await apiErrApi.getTechnicianCompensationStatus();
  assert.equal(apiErr.status, "api_error");
  assert.equal(apiErr.rate, null);
  assert.ok(apiErr.errorMessage && !/zero/i.test(apiErr.errorMessage));
});

test("P4-5. Tech rate cache tracks freshness, stale fallback age, and credential-scope invalidation", () => {
  const tenantDbId = 9876543;
  const scopeA = { workspaceId: 1, tenantId: "ext-1", clientId: "c1", clientSecret: "s1", appKey: "a1" };
  const scopeB = { workspaceId: 1, tenantId: "ext-1", clientId: "c1", clientSecret: "s2-rotated", appKey: "a1" };
  try {
    setCachedTechRate(tenantDbId, 52, scopeA, { cachedAt: Date.now() - TECH_RATE_CACHE_TTL_MS - 120_000 });
    assert.equal(getCachedTechRate(tenantDbId, scopeA), null, "Expired entry must not return as fresh cache");
    const stale = getStaleCachedTechRate(tenantDbId, scopeA);
    assert.ok(stale && stale.rate === 52 && stale.ageMs > TECH_RATE_CACHE_TTL_MS);
    assert.equal(getStaleCachedTechRate(tenantDbId, scopeB), null, "Rotated credentials must invalidate stale cache");
  } finally {
    clearCachedTechRate(tenantDbId);
  }
});

test("P4-6. Migration 0005 is additive, idempotent, and preserves existing tenant after_hours_multiplier values", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA p4_mig_${process.pid}`);
    await c.query(`SET LOCAL search_path TO p4_mig_${process.pid}`);
    await c.query(`
      CREATE TABLE users(id integer PRIMARY KEY);
      CREATE TABLE tenants(id integer PRIMARY KEY, after_hours_multiplier real NOT NULL DEFAULT 1.5);
      CREATE TABLE settings(id integer PRIMARY KEY);
      CREATE TABLE tenant_labor_rates(id integer PRIMARY KEY, highest_tech_rate numeric NOT NULL);
      INSERT INTO users VALUES(1);
      INSERT INTO tenants VALUES(1, 2.25);
      INSERT INTO settings VALUES(1);
      INSERT INTO tenant_labor_rates VALUES(1, 48);
    `);
    const sql = readFileSync(new URL("../migrations/0005_final_financial_policies_after_hours_and_comp.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
    const { rows: [t] } = await c.query("SELECT after_hours_multiplier, after_hours_tech_pay_multiplier, manual_tech_rate_fallback FROM tenants WHERE id = 1");
    assert.equal(Number(t.after_hours_multiplier), 2.25, "Existing tenant selling-price multiplier must never be overwritten");
    assert.equal(Number(t.after_hours_tech_pay_multiplier), 1.5);
    assert.equal(t.manual_tech_rate_fallback, null);
    await c.query("UPDATE tenants SET manual_tech_rate_fallback = 50, manual_tech_rate_updated_by_user_id = 1 WHERE id = 1");
    await c.query("DELETE FROM users WHERE id = 1");
    const { rows: [t2] } = await c.query("SELECT manual_tech_rate_fallback, manual_tech_rate_updated_by_user_id FROM tenants WHERE id = 1");
    assert.equal(Number(t2.manual_tech_rate_fallback), 50);
    assert.equal(t2.manual_tech_rate_updated_by_user_id, null);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

test("P4-7. HTTP permissions, tenant fallback isolation, ServiceTitan auto-restoration, and server-side hourly blocking", async () => {
  await initializeBillingFoundation();
  const tag = `p4-${randomUUID().slice(0, 8)}`;
  const server = createServer();
  const userIds: number[] = [];
  let wsId = 0;
  let tenantA = 0;
  let tenantB = 0;

  try {
    const { rows: [admin] } = await pool.query(
      `INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'admin', 'both') RETURNING *`,
      [`${tag}-admin`, `${tag}-admin@example.invalid`],
    );
    const { rows: [regular] } = await pool.query(
      `INSERT INTO users(name, email, role, push_permission) VALUES($1, $2, 'user', 'both') RETURNING *`,
      [`${tag}-user`, `${tag}-user@example.invalid`],
    );
    userIds.push(admin.id, regular.id);

    const { rows: [ws] } = await pool.query(
      `INSERT INTO workspaces(owner_user_id, name, onboarding_status, onboarding_step, tenant_count, service_titan_app_key_encrypted)
       VALUES($1, $2, 'complete', 8, 2, $3) RETURNING id`,
      [admin.id, `${tag}-ws`, encryptCredential("synthetic-app-key")],
    );
    wsId = ws.id;

    await pool.query(
      `INSERT INTO workspace_memberships(workspace_id, user_id, role, app_role, push_permission) VALUES($1,$2,'owner','admin','both'), ($1,$3,'member','user','both')`,
      [wsId, admin.id, regular.id],
    );
    await pool.query(
      `INSERT INTO settings(workspace_id, user_id, gross_margin_min_percent, allow_manual_tech_rate_override) VALUES($1, $2, '52', false)`,
      [wsId, admin.id],
    );

    const { rows: [tA] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key, after_hours_multiplier, after_hours_tech_pay_multiplier)
       VALUES($1, 'Tenant A', $2, 'cid-a', '', $3, '', 2.0, 1.5) RETURNING id`,
      [wsId, `${tag}-a`, encryptCredential("synthetic-secret-a")],
    );
    const { rows: [tB] } = await pool.query(
      `INSERT INTO tenants(workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key, after_hours_multiplier, after_hours_tech_pay_multiplier)
       VALUES($1, 'Tenant B', $2, 'cid-b', '', $3, '', 1.5, 1.5) RETURNING id`,
      [wsId, `${tag}-b`, encryptCredential("synthetic-secret-b")],
    );
    tenantA = tA.id;
    tenantB = tB.id;
    await pool.query(`INSERT INTO user_tenant_access(user_id, tenant_id) VALUES($1,$2), ($1,$3)`, [regular.id, tenantA, tenantB]);

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const actor = req.headers["x-p4-actor"] === "user"
        ? { ...regular, role: "user", pushPermission: "both", platformRole: "none", appStatus: "active" }
        : { ...admin, role: "admin", pushPermission: "both", platformRole: "none", appStatus: "active" };
      req.isAuthenticated = () => true;
      req.session = { save: (cb: any) => cb?.() };
      req.user = actor;
      req.workspace = { id: wsId, ownerUserId: admin.id, status: "active", onboardingStatus: "complete" };
      req.workspaceRole = actor.role === "admin" ? "owner" : "member";
      next();
    });
    await registerRoutes(server, app);
    server.on("request", app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const reqAs = async (actor: "admin" | "user", method: string, path: string, body?: any) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { "x-p4-actor": actor, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    // 1) Ordinary user cannot set persistent tenant manual fallback (403)
    assert.equal((await reqAs("user", "PUT", `/api/tenants/${tenantA}/manual-tech-rate`, { manualTechRateFallback: 50 })).status, 403);

    // 2) Admin invalid manual fallback rejected (400); valid positive accepted (200)
    assert.equal((await reqAs("admin", "PUT", `/api/tenants/${tenantA}/manual-tech-rate`, { manualTechRateFallback: 0 })).status, 400);
    assert.equal((await reqAs("admin", "PUT", `/api/tenants/${tenantA}/manual-tech-rate`, { manualTechRateFallback: -10 })).status, 400);
    const setOk = await reqAs("admin", "PUT", `/api/tenants/${tenantA}/manual-tech-rate`, { manualTechRateFallback: 52.5 });
    assert.equal(setOk.status, 200);
    assert.equal(Number(setOk.body.manualTechRateFallback), 52.5);
    assert.equal(setOk.body.manualTechRateUpdatedByUserId, admin.id);

    // 3) Tenant B has NO fallback and NO ServiceTitan rate -> hourly push-repair rejected (400)
    const blockedPushB = await reqAs("user", "POST", `/api/servicetitan/${tenantB}/push-repair`, {
      categoryIds: [1],
      calculationMode: "gm",
      targetGmPercent: 60,
      laborMode: "hours",
      laborHourlyRate: 205,
    });
    assert.equal(blockedPushB.status, 400);

    // 4) Tenant B hourly push-system without compensation also rejected (400)
    const blockedSysPushB = await reqAs("user", "POST", `/api/servicetitan/${tenantB}/push`, {
      categoryIds: [1],
      calculationMode: "gm",
      targetGmPercent: 60,
      laborMode: "hours",
      laborHourlyRate: 205,
    });
    assert.equal(blockedSysPushB.status, 400);

    // 5) Server-side quote validation: hourly with hours > 0 and tech rate 0 -> 400; unauthorized temporary manual -> 403; zero-hour & percent -> 201
    const badQuote = await reqAs("user", "POST", "/api/quotes", {
      title: `${tag}-bad-hourly`,
      materialsCost: "300",
      equipmentCost: "0",
      laborHoursInput: "2",
      calculatedPrice: "1200",
      calculatedGrossMargin: "55",
      calculatedEstimatedLabor: "100",
      calculatedMePercent: "25",
      calculationMode: "repair_gm",
      calculationSnapshot: JSON.stringify({
        calculationMode: "repair_gm",
        inputs: { laborMode: "hours", laborHours: 2, highestTechRate: 0, targetGm: 55 },
      }),
    });
    assert.equal(badQuote.status, 400);

    const unauthManualQuote = await reqAs("user", "POST", "/api/quotes", {
      title: `${tag}-unauth-manual`,
      materialsCost: "300",
      equipmentCost: "0",
      laborHoursInput: "2",
      calculatedPrice: "1500",
      calculatedGrossMargin: "55",
      calculatedEstimatedLabor: "100",
      calculatedMePercent: "20",
      calculationMode: "repair_gm",
      calculationSnapshot: JSON.stringify({
        calculationMode: "repair_gm",
        inputs: { laborMode: "hours", laborHours: 2, highestTechRate: 48, compensationSource: "temporary_manual_input", targetGm: 55 },
      }),
    });
    assert.equal(unauthManualQuote.status, 403);

    const zeroHrQuote = await reqAs("user", "POST", "/api/quotes", {
      title: `${tag}-zero-hr`,
      materialsCost: "300",
      equipmentCost: "0",
      laborHoursInput: "0",
      calculatedPrice: "1200",
      calculatedGrossMargin: "55",
      calculatedEstimatedLabor: "100",
      calculatedMePercent: "25",
      calculationMode: "repair_gm",
      calculationSnapshot: JSON.stringify({
        calculationMode: "repair_gm",
        inputs: { laborMode: "hours", laborHours: 0, highestTechRate: 0, targetGm: 55 },
      }),
    });
    assert.equal(zeroHrQuote.status, 201);

    // 6) Automatic restoration: when ServiceTitan rate (60) is cached/available for Tenant A, it automatically takes priority over Tenant A's 52.50 fallback, while keeping 52.50 stored!
    setCachedTechRate(tenantA, 60, {
      workspaceId: wsId,
      tenantId: `${tag}-a`,
      clientId: "cid-a",
      clientSecret: "synthetic-secret-a",
      appKey: "synthetic-app-key",
    });
    const restored = await reqAs("user", "GET", `/api/servicetitan/${tenantA}/highest-tech-rate`);
    assert.equal(restored.status, 200);
    assert.equal(restored.body.rate, 60);
    assert.equal(restored.body.source, "servicetitan_cache");
    assert.equal(restored.body.manualFallbackRate, 52.5, "Manual fallback must be retained even after ServiceTitan auto-restores");
  } finally {
    clearCachedTechRate(tenantA);
    clearCachedTechRate(tenantB);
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
