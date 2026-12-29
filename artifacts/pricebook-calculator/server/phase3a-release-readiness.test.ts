import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  PRICING_FORMULA_VERSION,
  LEGACY_PHASE1_FORMULA_VERSION,
  calculateSystemPrice,
  calculateRepairPrice,
  assertSafeExternalWritePrice,
  isPushPermissionAllowed,
} from "@shared/pricing";
import { sanitizeSettingsResponse } from "./routes";
import { pushQueue } from "./pushQueue";
import { pool } from "./db";

test("P3A-1. sanitizeSettingsResponse strips legacy serviceTitanPassword and adminPin from API payloads", () => {
  const sanitized = sanitizeSettingsResponse({
    id: 1,
    workspaceId: 10,
    targetMePercent: "23.00",
    serviceTitanPassword: "REDACTED_TEST_SENTINEL_DO_NOT_EXPOSE",
    adminPin: "REDACTED_PIN_SENTINEL",
    highestTechRate: "55.00",
    additionalCostPolicy: "margin_inclusive",
  });

  assert.equal("serviceTitanPassword" in sanitized, false, "serviceTitanPassword must never be returned by settings API");
  assert.equal("adminPin" in sanitized, false, "adminPin must never be returned by settings API");
  assert.equal(sanitized.highestTechRate, "0.00");
  assert.equal(sanitized.additionalCostPolicy, "margin_inclusive");
});

test("P3A-2. assertSafeExternalWritePrice fails closed on invalid/non-finite/impossible pricing while allowing authorized zero-price workflows", () => {
  // Invalid / non-finite raw cost -> fail closed
  assert.equal(assertSafeExternalWritePrice({ price: 0, roundedPrice: 0, denominator: 0.5, rawCost: Number.NaN }).safe, false);
  assert.equal(assertSafeExternalWritePrice({ price: 0, roundedPrice: 0, denominator: 0.5, rawCost: -10 }).safe, false);

  // Impossible denominator (<= 0) -> fail closed
  assert.equal(assertSafeExternalWritePrice({ price: 0, roundedPrice: 0, denominator: 0, rawCost: 500 }).safe, false);
  assert.equal(assertSafeExternalWritePrice({ price: -100, roundedPrice: -100, denominator: -0.05, rawCost: 500 }).safe, false);

  // Positive cost producing $0 price without explicit authorization -> fail closed
  assert.equal(assertSafeExternalWritePrice({ price: 0, roundedPrice: 0, denominator: 0.3, rawCost: 250 }).safe, false);

  // Valid zero-cost service producing $0 -> allowed
  assert.equal(assertSafeExternalWritePrice({ price: 0, roundedPrice: 0, denominator: 0.3, rawCost: 0 }).safe, true);

  // Explicitly authorized zero-price workflow (e.g., zeroEquipmentSetZeroPrice) -> allowed
  assert.equal(
    assertSafeExternalWritePrice({
      price: 0,
      roundedPrice: 0,
      denominator: 0.3,
      rawCost: 250,
      explicitlyAuthorizedZeroPrice: true,
    }).safe,
    true,
  );

  // Normal positive price -> allowed
  assert.equal(assertSafeExternalWritePrice({ price: 1250.5, roundedPrice: 1250.5, denominator: 0.3, rawCost: 500 }).safe, true);
});

test("P3A-3. Historical Phase 1 vs Phase 2 arithmetic & rounding fidelity", () => {
  // Exact half-cent IEEE-754 drift boundary: 824.925 / 0.12 = 6874.374999999999
  // Phase 1 historical formula rounded to $6,874.37; Phase 2 exact half-cent rounds to $6,874.38
  const base = {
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
    financingRecoveryPolicy: "recover" as const,
    financingReportingPolicy: "include_in_cogs" as const,
    roundUp: false,
  };

  const p1 = calculateRepairPrice({ ...base, formulaVersion: LEGACY_PHASE1_FORMULA_VERSION });
  const p2 = calculateRepairPrice({ ...base, formulaVersion: PRICING_FORMULA_VERSION });
  assert.equal(p1.roundedPrice, 6874.37);
  assert.equal(p2.roundedPrice, 6874.38);

  // System calculation also honors Phase 1 vs Phase 2 policy/rounding version
  const sysP1 = calculateSystemPrice({
    formulaVersion: LEGACY_PHASE1_FORMULA_VERSION,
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
    commissionPercent: 0,
    commissionBurdenPercent: 0,
    financingFeePercent: 0,
    otherCogs: 500,
    additionalCostPolicy: "pass_through",
    roundUp: false,
  });
  assert.equal(sysP1.roundedPrice, 2500);
});

test("P3A-4. External tenant execution coordination blocks concurrent revert/new-task while push lease is active", async () => {
  const tag = `p3a-${randomUUID().slice(0, 8)}`;
  const extTenantId = `999${Math.floor(Math.random() * 1_000_000)}`;
  const client = await pool.connect();
  let userId: number | null = null;
  let wsId: number | null = null;
  let tenantDbId: number | null = null;
  let historyId: number | null = null;

  try {
    const { rows: [u] } = await client.query(
      `INSERT INTO users (name, email, role, push_permission) VALUES ($1, $2, 'admin', 'both') RETURNING id`,
      [tag, `${tag}@example.invalid`],
    );
    userId = u.id;
    const { rows: [w] } = await client.query(
      `INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`,
      [userId, `${tag}-ws`],
    );
    wsId = w.id;
    const { rows: [t] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1, $2, $3, 'cid', 'csec', 'akey') RETURNING id`,
      [wsId, `${tag}-tenant`, extTenantId],
    );
    tenantDbId = t.id;

    // Before any active push -> free
    assert.equal(await pushQueue.hasActivePushForExternalTenant(extTenantId), false);

    // Insert active leased in_progress push
    const { rows: [h] } = await client.query(
      `INSERT INTO push_history (workspace_id, tenant_id, status, category_ids, target_me_percent, sales_tax_percent, labor_mode, labor_hourly_rate, labor_percent, labor_burden_percent, commission_percent, commission_burden_percent, financing_fee_percent, worker_id, lease_expires_at)
       VALUES ($1, $2, 'in_progress', '[1]', '23', '6.35', 'percent', '0', '7', '20', '10', '20', '6', 'worker-p3a', NOW() + interval '5 minutes') RETURNING id`,
      [wsId, tenantDbId],
    );
    historyId = h.id;

    // Active lease -> blocked for concurrent revert / new-task writes
    assert.equal(await pushQueue.hasActivePushForExternalTenant(extTenantId), true);

    // Once completed -> unblocked
    await client.query(`UPDATE push_history SET status='completed', lease_expires_at=NULL WHERE id=$1`, [historyId]);
    assert.equal(await pushQueue.hasActivePushForExternalTenant(extTenantId), false);
  } finally {
    if (historyId) await client.query(`DELETE FROM push_history WHERE id=$1`, [historyId]).catch(() => {});
    if (tenantDbId) await client.query(`DELETE FROM tenants WHERE id=$1`, [tenantDbId]).catch(() => {});
    if (wsId) await client.query(`DELETE FROM workspaces WHERE id=$1`, [wsId]).catch(() => {});
    if (userId) await client.query(`DELETE FROM users WHERE id=$1`, [userId]).catch(() => {});
    client.release();
  }
});

test("P3A-5. Complete pushPermission authorization matrix (none, reprice_only, add_new_only, both, admin)", () => {
  // none -> denied on all 4 mutating push operations
  for (const op of ["reprice", "add_new", "retry", "cancel"] as const) {
    assert.equal(isPushPermissionAllowed("user", "none", op), false, `user with none must be denied ${op}`);
  }
  // reprice_only -> allowed reprice/retry/cancel, denied add_new
  assert.equal(isPushPermissionAllowed("user", "reprice_only", "reprice"), true);
  assert.equal(isPushPermissionAllowed("user", "reprice_only", "retry"), true);
  assert.equal(isPushPermissionAllowed("user", "reprice_only", "cancel"), true);
  assert.equal(isPushPermissionAllowed("user", "reprice_only", "add_new"), false);

  // add_new_only -> allowed add_new, denied reprice/retry/cancel (cancel stops a reprice; 6G.12F.6C.1A.8A)
  assert.equal(isPushPermissionAllowed("user", "add_new_only", "add_new"), true);
  assert.equal(isPushPermissionAllowed("user", "add_new_only", "cancel"), false);
  assert.equal(isPushPermissionAllowed("user", "add_new_only", "reprice"), false);
  assert.equal(isPushPermissionAllowed("user", "add_new_only", "retry"), false);

  // both -> allowed all 4
  for (const op of ["reprice", "add_new", "retry", "cancel"] as const) {
    assert.equal(isPushPermissionAllowed("user", "both", op), true);
  }

  // everyone -> denied all 4 regardless of pushPermission
  for (const op of ["reprice", "add_new", "retry", "cancel"] as const) {
    assert.equal(isPushPermissionAllowed("everyone", "both", op), false);
  }

  // admin -> allowed all 4
  for (const op of ["reprice", "add_new", "retry", "cancel"] as const) {
    assert.equal(isPushPermissionAllowed("admin", "none", op), true);
  }
});
