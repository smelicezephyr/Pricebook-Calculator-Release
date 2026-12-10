import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  PRICING_FORMULA_VERSION,
  LEGACY_PHASE1_FORMULA_VERSION,
  calculateSystemPrice,
  calculateRepairPrice,
  calculateReverseSystemPrice,
  calculateReverseRepairPrice,
  calculateLaborBillingRate,
  resolveJobFormulaVersionPolicies,
  validateSystemPricingConfig,
  validateRepairPricingConfig,
} from "@shared/pricing";
import { pool } from "./db";
import { storage } from "./storage";

test("P2-1. Additional direct cost policy: margin_inclusive vs pass_through with subcontractor/crane/permit", () => {
  // Simplified owner spec: M&E=$1,000, additional direct costs=$500 (sub=$250 + crane=$150 + permit=$100), Target GM=50%, all other=0
  const base = {
    calculationMode: "gm" as const,
    materialsCost: 400,
    equipmentCost: 600,
    targetGmPercent: 50,
    salesTaxPercent: 0,
    laborMode: "percent" as const,
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 0,
    laborBurdenPercent: 0,
    commissionPercent: 0,
    commissionBurdenPercent: 0,
    financingFeePercent: 0,
    otherCogs: 250 + 150 + 100,
    rebates: 0,
    roundUp: false,
  };

  // Margin-inclusive: ($1,000 + $500) / (1 - 0.50) = $3,000; COGS = $1,500; GM = 50.00%
  const inclusive = calculateSystemPrice({ ...base, additionalCostPolicy: "margin_inclusive" });
  assert.equal(inclusive.roundedPrice, 3000);
  assert.equal(inclusive.totalCogs, 1500);
  assert.equal(Number(inclusive.grossMarginPercent.toFixed(2)), 50.00);

  // Pass-through: ($1,000 / 0.50) + $500 = $2,500; COGS = $1,500; GM = 40.00%
  const passThrough = calculateSystemPrice({ ...base, additionalCostPolicy: "pass_through" });
  assert.equal(passThrough.roundedPrice, 2500);
  assert.equal(passThrough.totalCogs, 1500);
  assert.equal(Number(passThrough.grossMarginPercent.toFixed(2)), 40.00);
});

test("P2-2. Dual-dimension financing policies (recover/exclude x include_in_cogs/separate_expense/legacy) without double-counting", () => {
  // Repair GM with parts=$550, tax=6.35% ($584.925), tech=$50/hr x 4h x 1.20 burden ($240), comm=10% x 1.20 (12%), fin=4%, Target GM=72%
  const baseRepairGm = {
    calculationMode: "gm" as const,
    partsCost: 550,
    targetGmPercent: 72,
    salesTaxPercent: 6.35,
    laborMode: "hours" as const,
    laborHours: 4,
    laborHourlyRate: 175,
    highestTechRate: 50,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 4,
    roundUp: false,
  };

  // 1) Legacy: recoverInPrice=false, includeInCogs=false -> denom=1-0.72-0.12=0.16 -> $824.925/0.16 = $5,155.78
  const legacy = calculateRepairPrice({ ...baseRepairGm, financingRecoveryPolicy: "legacy", financingReportingPolicy: "legacy" });
  assert.equal(legacy.roundedPrice, 5155.78);
  assert.equal(Number(legacy.grossMarginPercent.toFixed(2)), 72.00);
  // Post-financing contribution = 72% - 4% = 68.00%
  assert.equal(Number(legacy.postFinancingMarginPercent.toFixed(2)), 68.00);

  // 2) Recover + Include in COGS: denom = 1 - 0.72 - 0.12 - 0.04 = 0.12 -> $824.925 / 0.12 = $6,874.375 -> $6,874.38
  // Reported GM = 72.00% AND post-financing contribution = 72.00% (no double-counting!)
  const recoverInclude = calculateRepairPrice({ ...baseRepairGm, financingRecoveryPolicy: "recover", financingReportingPolicy: "include_in_cogs" });
  assert.equal(recoverInclude.roundedPrice, 6874.38);
  assert.equal(Number(recoverInclude.grossMarginPercent.toFixed(2)), 72.00);
  assert.equal(Number(recoverInclude.postFinancingMarginPercent.toFixed(2)), 72.00);

  // 3) Recover + Separate Expense: same selling price $6,874.38, reported GM excludes financing (76.00%), post-financing = 72.00%
  const recoverSeparate = calculateRepairPrice({ ...baseRepairGm, financingRecoveryPolicy: "recover", financingReportingPolicy: "separate_expense" });
  assert.equal(recoverSeparate.roundedPrice, 6874.38);
  assert.equal(Number(recoverSeparate.grossMarginPercent.toFixed(2)), 76.00);
  assert.equal(Number(recoverSeparate.postFinancingMarginPercent.toFixed(2)), 72.00);

  // 4) Exclude + Include in COGS: price = $5,155.78, reported GM includes 4% financing -> 68.00%, post-financing = 68.00%
  const excludeInclude = calculateRepairPrice({ ...baseRepairGm, financingRecoveryPolicy: "exclude", financingReportingPolicy: "include_in_cogs" });
  assert.equal(excludeInclude.roundedPrice, 5155.78);
  assert.equal(Number(excludeInclude.grossMarginPercent.toFixed(2)), 68.00);
  assert.equal(Number(excludeInclude.postFinancingMarginPercent.toFixed(2)), 68.00);

  // Validation rejects impossible Repair GM denominator when financing recovery is enabled (72% + 12% + 20% = 104% > 100%)
  const invalidFin = validateRepairPricingConfig({
    ...baseRepairGm,
    financingFeePercent: 20,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
  });
  assert.equal(invalidFin.valid, false);

  // Validation rejects impossible System GM denominator when financing recovery is enabled
  const invalidSys = validateSystemPricingConfig({
    calculationMode: "gm",
    targetGmPercent: 80,
    salesTaxPercent: 6.35,
    laborMode: "hours",
    laborHourlyRate: 125,
    laborPercent: 0,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 10,
    financingRecoveryPolicy: "recover",
  });
  assert.equal(invalidSys.valid, false);
});

test("P2-3. Forward-to-Reverse calculator parity for System and Repair across financing policies", () => {
  // System forward -> reverse
  const fwdSys = calculateSystemPrice({
    calculationMode: "gm",
    materialsCost: 1200,
    equipmentCost: 3800,
    targetGmPercent: 52,
    salesTaxPercent: 6.35,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 7,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    otherCogs: 400,
    rebates: 300,
    additionalCostPolicy: "margin_inclusive",
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
    roundUp: false,
  });
  const revSys = calculateReverseSystemPrice({
    sellingPrice: fwdSys.roundedPrice,
    materialsCost: 1200,
    equipmentCost: 3800,
    salesTaxPercent: 6.35,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 7,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    otherCogs: 400,
    rebates: 300,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
  });
  assert.equal(Number(revSys.grossMarginPercent.toFixed(2)), Number(fwdSys.grossMarginPercent.toFixed(2)));
  assert.equal(Number(revSys.grossMarginPercent.toFixed(2)), 52.00);

  // Repair forward -> reverse
  const fwdRep = calculateRepairPrice({
    calculationMode: "gm",
    partsCost: 550,
    targetGmPercent: 72,
    salesTaxPercent: 6.35,
    laborMode: "hours",
    laborHours: 4,
    laborHourlyRate: 175,
    highestTechRate: 50,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 4,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
    roundUp: false,
  });
  const revRep = calculateReverseRepairPrice({
    sellingPrice: fwdRep.roundedPrice,
    partsCost: 550,
    salesTaxPercent: 6.35,
    laborMode: "hours",
    laborHours: 4,
    highestTechRate: 50,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    financingFeePercent: 4,
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
  });
  assert.equal(Number(revRep.grossMarginPercent.toFixed(2)), Number(fwdRep.grossMarginPercent.toFixed(2)));
  assert.equal(Number(revRep.grossMarginPercent.toFixed(2)), 72.00);
  assert.equal(Number(revRep.postFinancingMarginPercent.toFixed(2)), 72.00);
});

test("P2-4. Real PostgreSQL Phase 2 migration idempotency, new vs existing workspace defaults, quote snapshot immutability & pushPermission='none'", async () => {
  const tag = `p2-test-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();
  const createdUserIds: number[] = [];
  const createdWsIds: number[] = [];
  const createdQuoteIds: number[] = [];

  try {
    // Run Phase 2 migration twice consecutively to prove idempotency
    const sql = fs.readFileSync(
      path.resolve(import.meta.dirname, "../migrations/0002_phase2_financial_policies.sql"),
      "utf8",
    );
    await client.query(sql);
    await client.query(sql);

    // Verify legacy password default is neutralized in DB schema
    const { rows: [colDef] } = await client.query(
      `SELECT column_default FROM information_schema.columns WHERE table_name='settings' AND column_name='servicetitan_password'`,
    );
    assert.ok(colDef.column_default === "''::text" || colDef.column_default === "''", "Legacy servicetitan_password DB default must be empty");

    // Create new workspace via storage.getSettings -> must receive new-workspace defaults (margin_inclusive / recover / include_in_cogs)
    const { rows: [uNew] } = await client.query(
      `INSERT INTO users (name, email, role, push_permission) VALUES ($1, $2, 'user', 'none') RETURNING id, push_permission`,
      [`${tag}-new`, `${tag}-new@example.invalid`],
    );
    createdUserIds.push(uNew.id);
    assert.equal(uNew.push_permission, "none");

    const { rows: [wsNew] } = await client.query(
      `INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`,
      [uNew.id, `${tag}-ws-new`],
    );
    createdWsIds.push(wsNew.id);

    const newWsSettings = await storage.getSettings(wsNew.id);
    assert.equal(newWsSettings.additionalCostPolicy, "margin_inclusive");
    assert.equal(newWsSettings.financingRecoveryPolicy, "recover");
    assert.equal(newWsSettings.financingReportingPolicy, "include_in_cogs");

    // Simulate pre-Phase-2 existing workspace row inserted via raw DB defaults -> must preserve pass_through / legacy
    const { rows: [wsLegacy] } = await client.query(
      `INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`,
      [uNew.id, `${tag}-ws-legacy`],
    );
    createdWsIds.push(wsLegacy.id);
    await client.query(`INSERT INTO settings (workspace_id, user_id) VALUES ($1, $2)`, [wsLegacy.id, uNew.id]);
    const legacySettings = await storage.getSettings(wsLegacy.id);
    assert.equal(legacySettings.additionalCostPolicy, "pass_through");
    assert.equal(legacySettings.financingRecoveryPolicy, "legacy");
    assert.equal(legacySettings.financingReportingPolicy, "legacy");

    // Immutable quote snapshot preserved after workspace settings change
    const snapshot = JSON.stringify({
      additionalCostPolicy: "margin_inclusive",
      financingRecoveryPolicy: "recover",
      financingReportingPolicy: "include_in_cogs",
      expectedPrice: 3000,
    });
    const savedQuote = await storage.createQuote(
      {
        title: `${tag}-quote`,
        materialsCost: "1000",
        equipmentCost: "0",
        calculatedPrice: "3000.00",
        calculatedGrossMargin: "50.00",
        calculatedEstimatedLabor: "0.00",
        calculatedMePercent: "33.33",
        subcontractorCost: "500.00",
        craneCost: "0.00",
        permitCost: "0.00",
        calculationMode: "system_gm",
        formulaVersion: PRICING_FORMULA_VERSION,
        calculationSnapshot: snapshot,
      },
      uNew.id,
      wsNew.id,
    );
    createdQuoteIds.push(savedQuote.id);

    // Mutate workspace settings after quote creation
    await storage.updateSettings(wsNew.id, {
      ...newWsSettings,
      additionalCostPolicy: "pass_through",
    });

    const reloadedQuotes = await storage.getQuotes(wsNew.id);
    const reloaded = reloadedQuotes.find((q) => q.id === savedQuote.id);
    assert.ok(reloaded);
    assert.equal(reloaded.calculatedPrice, "3000.00", "Historical quote price must not change when workspace policy changes");
    assert.equal(reloaded.formulaVersion, PRICING_FORMULA_VERSION);
    assert.equal(JSON.parse(reloaded.calculationSnapshot!).additionalCostPolicy, "margin_inclusive");
  } finally {
    if (createdQuoteIds.length) await client.query(`DELETE FROM quotes WHERE id = ANY($1::int[])`, [createdQuoteIds]).catch(() => {});
    if (createdWsIds.length) await client.query(`DELETE FROM workspaces WHERE id = ANY($1::int[])`, [createdWsIds]).catch(() => {});
    if (createdUserIds.length) await client.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [createdUserIds]).catch(() => {});
    client.release();
  }
});

test("P2-5. Monetary precision, rounding boundaries, pass-through commission/financing interaction, discounts, rebates & invalid inputs", () => {
  // 1) Pass-through additional costs WITH nonzero commission (10% x 1.2 = 12%) & financing (6%)
  // M&E = $1,000, pass-through otherCogs = $500, Target GM = 50% -> denom = 1 - 0.50 - 0.12 - 0.06 = 0.32
  // Base price = $1,000 / 0.32 = $3,125.00; + $500 pass-through = $3,625.00
  // Commission on full $3,625 = $435.00; Financing on full $3,625 = $217.50; Total COGS = $1,000 + $435 + $217.50 + $500 = $2,152.50
  // Achieved GM = ($3,625 - $2,152.50) / $3,625 = $1,472.50 / $3,625 = 40.62% (distinct from 50% target!)
  const ptCommFin = calculateSystemPrice({
    calculationMode: "gm",
    materialsCost: 1000,
    equipmentCost: 0,
    targetGmPercent: 50,
    salesTaxPercent: 0,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 0,
    laborBurdenPercent: 0,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    otherCogs: 500,
    additionalCostPolicy: "pass_through",
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "include_in_cogs",
    roundUp: false,
  });
  assert.equal(ptCommFin.roundedPrice, 3625);
  assert.equal(Number(ptCommFin.grossMarginPercent.toFixed(2)), 40.62);
  assert.equal(Number(ptCommFin.postFinancingMarginPercent.toFixed(2)), 40.62);

  // 2) Same inputs under separate_expense reporting: reported GM excludes 6% financing (46.62%), post-financing = 40.62%
  const ptSeparate = calculateSystemPrice({
    calculationMode: "gm",
    materialsCost: 1000,
    equipmentCost: 0,
    targetGmPercent: 50,
    salesTaxPercent: 0,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 0,
    laborBurdenPercent: 0,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    otherCogs: 500,
    additionalCostPolicy: "pass_through",
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "separate_expense",
    roundUp: false,
  });
  assert.equal(ptSeparate.roundedPrice, 3625);
  assert.equal(Number(ptSeparate.grossMarginPercent.toFixed(2)), 46.62);
  assert.equal(Number(ptSeparate.postFinancingMarginPercent.toFixed(2)), 40.62);

  // 3) Small price, large price, exact half-cent, below/above half-cent, whole-dollar rounding, % discount, rebates
  const smallHalfCent = calculateSystemPrice({
    calculationMode: "me",
    materialsCost: 1.001,
    equipmentCost: 0,
    targetMePercent: 20, // 1.001 / 0.20 = 5.005 -> rounds to $5.01
    salesTaxPercent: 0,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 0,
    laborBurdenPercent: 0,
    commissionPercent: 0,
    commissionBurdenPercent: 0,
    financingFeePercent: 0,
    roundUp: false,
  });
  assert.equal(smallHalfCent.roundedPrice, 5.01);

  const belowHalfCent = calculateSystemPrice({
    calculationMode: "me",
    materialsCost: 20.00098, // / 0.20 = 100.0049 -> $100.00
    equipmentCost: 0,
    targetMePercent: 20,
    salesTaxPercent: 0,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 0,
    laborBurdenPercent: 0,
    commissionPercent: 0,
    commissionBurdenPercent: 0,
    financingFeePercent: 0,
    roundUp: false,
  });
  assert.equal(belowHalfCent.roundedPrice, 100.00);

  const largeWholeDollar = calculateSystemPrice({
    calculationMode: "me",
    materialsCost: 50000.01, // / 0.20 = 250000.05 -> ceil = 250001
    equipmentCost: 0,
    targetMePercent: 20,
    salesTaxPercent: 0,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 0,
    laborBurdenPercent: 0,
    commissionPercent: 0,
    commissionBurdenPercent: 0,
    financingFeePercent: 0,
    discount: 10,
    discountMode: "percent", // 250000.05 * 0.90 = 225000.045 -> ceil = 225001
    rebates: 1500,
    roundUp: true,
  });
  assert.equal(largeWholeDollar.roundedPrice, 225001);
  assert.equal(largeWholeDollar.effectiveRevenue, 226501);

  // 4) Invalid / NaN / Infinity / negative monetary inputs do not produce NaN or Infinity
  const invalidInputs = calculateSystemPrice({
    calculationMode: "me",
    materialsCost: Number.NaN,
    equipmentCost: Number.POSITIVE_INFINITY,
    targetMePercent: 25,
    salesTaxPercent: 6.35,
    laborMode: "percent",
    laborHours: 0,
    laborHourlyRate: 0,
    laborPercent: 7,
    laborBurdenPercent: 20,
    commissionPercent: 10,
    commissionBurdenPercent: 20,
    financingFeePercent: 6,
    roundUp: false,
  });
  assert.ok(Number.isFinite(invalidInputs.roundedPrice) && invalidInputs.roundedPrice === 0);
});

test("P2-6. Labor rate engine: independent expected values across all 8 configurable settings", () => {
  // Tech pay = $45/hr, 2080 paid hrs, 65% util -> 1352 billable hrs
  // Burdened hourly wage = $45 * 1.20 = $54.00
  // Labor cost / billable hr = $54 / 0.65 = $83.076923...
  // Truck cost / billable hr = $18,000 / 1352 = $13.313609...
  // Direct cost / billable hr = $96.3905325...
  // Recovery margin = 1 - 0.35 - 0.14 = 0.51
  // Raw billing rate = $96.3905325 / 0.51 = $189.001044... -> ceil to $5 = $190
  const rate = calculateLaborBillingRate({
    highestTechRate: 45,
    annualPaidHours: 2080,
    billableUtilizationPercent: 65,
    annualTruckFieldCost: 18000,
    laborBurdenPercent: 20,
    targetOverheadPercent: 35,
    targetOperatingProfitPercent: 14,
    laborRateRoundingIncrement: 5,
  });
  assert.equal(rate.annualBillableHours, 1352);
  assert.equal(Number(rate.burdenedHourlyWage.toFixed(2)), 54.00);
  assert.equal(Number(rate.directCostPerBillableHour.toFixed(2)), 96.39);
  assert.equal(Number(rate.recoveryMargin.toFixed(2)), 0.51);
  assert.equal(rate.recommendedLaborRate, 190);
  assert.equal(Number(rate.impliedWageMultiplier.toFixed(2)), 4.22);
});

test("P2-7. Version-aware push job execution: Phase 1 legacy vs Phase 2 policies vs fail-closed unsupported version", () => {
  // Absent version -> Phase 1 legacy
  const vMissing = resolveJobFormulaVersionPolicies({});
  assert.equal(vMissing.supported, true);
  if (vMissing.supported) {
    assert.equal(vMissing.effectiveVersion, LEGACY_PHASE1_FORMULA_VERSION);
    assert.equal(vMissing.additionalCostPolicy, "pass_through");
    assert.equal(vMissing.financingRecoveryPolicy, "legacy");
    assert.equal(vMissing.financingReportingPolicy, "legacy");
  }

  // Explicit Phase 1 version -> enforces legacy semantics even if Phase 2 fields were attached
  const vPhase1 = resolveJobFormulaVersionPolicies({
    formulaVersion: LEGACY_PHASE1_FORMULA_VERSION,
    additionalCostPolicy: "margin_inclusive",
    financingRecoveryPolicy: "recover",
  });
  assert.equal(vPhase1.supported, true);
  if (vPhase1.supported) {
    assert.equal(vPhase1.additionalCostPolicy, "pass_through");
    assert.equal(vPhase1.financingRecoveryPolicy, "legacy");
  }

  // Phase 2 version -> preserves locked job policies
  const vPhase2 = resolveJobFormulaVersionPolicies({
    formulaVersion: PRICING_FORMULA_VERSION,
    additionalCostPolicy: "margin_inclusive",
    financingRecoveryPolicy: "recover",
    financingReportingPolicy: "separate_expense",
  });
  assert.equal(vPhase2.supported, true);
  if (vPhase2.supported) {
    assert.equal(vPhase2.additionalCostPolicy, "margin_inclusive");
    assert.equal(vPhase2.financingRecoveryPolicy, "recover");
    assert.equal(vPhase2.financingReportingPolicy, "separate_expense");
  }

  // Unsupported future/unknown version -> fails closed
  const vUnknown = resolveJobFormulaVersionPolicies({ formulaVersion: "2099-01-unknown" });
  assert.equal(vUnknown.supported, false);
});

test("P2-8. Deployment packaging excludes attached_assets reference archive", () => {
  const replitIgnore = fs.readFileSync(path.resolve(import.meta.dirname, "../../../.replitignore"), "utf8");
  assert.ok(
    replitIgnore.split(/\r?\n/).some((line) => line.trim() === "attached_assets/" || line.trim() === "attached_assets"),
    ".replitignore must exclude attached_assets/ from deployment packaging",
  );
});

