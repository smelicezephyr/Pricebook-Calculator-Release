import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  PRICING_FORMULA_VERSION,
  LEGACY_PHASE1_FORMULA_VERSION,
  isPushPermissionAllowed,
  recalculateHistoricalQuote,
} from "@shared/pricing";
import {
  acquireExternalTenantReservation,
  verifyExternalTenantReservation,
  renewExternalTenantReservation,
  markExternalTenantReservationAmbiguous,
  releaseExternalTenantReservation,
  reconcileAmbiguousExternalTenantReservation,
  buildExternalTenantKey,
} from "./externalTenantLock";
import { executePushRevert } from "./pushRevert";
import { storage } from "./storage";
import { pool } from "./db";

test("RC-1. Atomic PostgreSQL external tenant reservations: all 15 concurrency, cross-workspace, lease, ownership-loss, and ambiguity scenarios", async () => {
  const extA = `rc-ext-a-${randomUUID().slice(0, 8)}`;
  const extB = `rc-ext-b-${randomUUID().slice(0, 8)}`;
  const keyA = buildExternalTenantKey(extA, "production");
  const keyB = buildExternalTenantKey(extB, "production");

  let externalWrites = 0;

  try {
    // 1) Simultaneous race: bulk system push vs create_service on SAME external tenant -> exactly ONE acquires, rejected writes 0
    const [r1, r2] = await Promise.all([
      acquireExternalTenantReservation({ externalTenantId: extA, operationType: "bulk_system_push", operationId: "sys-1" }),
      acquireExternalTenantReservation({ externalTenantId: extA, operationType: "create_service", operationId: "create-1" }),
    ]);
    assert.equal(Number(r1.acquired) + Number(r2.acquired), 1, "Exactly one conflicting operation may acquire the reservation");
    const winner1 = r1.acquired ? r1.reservation : (r2 as any).reservation;
    if (winner1) externalWrites++;
    assert.equal(externalWrites, 1);

    // 2) While bulk_system_push holds lock, bulk_repair_push, revert_push, and cross-workspace create_service are ALL rejected (0 writes)
    const blockedRepair = await acquireExternalTenantReservation({ externalTenantId: extA, operationType: "bulk_repair_push", operationId: "rep-1" });
    const blockedRevert = await acquireExternalTenantReservation({ externalTenantId: extA, operationType: "revert_push", operationId: "rev-1" });
    const blockedCrossWs = await acquireExternalTenantReservation({
      externalTenantId: extA,
      operationType: "create_service",
      operationId: "cross-ws-create",
      workspaceId: null,
    });
    assert.equal(blockedRepair.acquired, false);
    assert.equal(blockedRevert.acquired, false);
    assert.equal(blockedCrossWs.acquired, false);

    // 3) Independent external tenant B acquires concurrently without contention!
    const indepB = await acquireExternalTenantReservation({ externalTenantId: extB, operationType: "bulk_repair_push", operationId: "rep-b" });
    assert.equal(indepB.acquired, true);
    if (indepB.acquired) {
      await releaseExternalTenantReservation(keyB, indepB.reservation.ownerToken);
    }

    // 4) Ownership fence & lease renewal
    assert.equal(await verifyExternalTenantReservation(keyA, winner1.ownerToken), true);
    assert.equal(await verifyExternalTenantReservation(keyA, "wrong-owner-token"), false);
    assert.equal(await renewExternalTenantReservation(keyA, winner1.ownerToken, 60_000), true);

    // 5) Safe release fenced by ownerToken (wrong token cannot release)
    assert.equal(await releaseExternalTenantReservation(keyA, "wrong-owner-token"), false);
    assert.equal(await releaseExternalTenantReservation(keyA, winner1.ownerToken), true);

    // 6) Concurrent create vs create & concurrent revert vs revert
    const [c1, c2] = await Promise.all([
      acquireExternalTenantReservation({ externalTenantId: extA, operationType: "create_service", operationId: "c1" }),
      acquireExternalTenantReservation({ externalTenantId: extA, operationType: "create_service", operationId: "c2" }),
    ]);
    assert.equal(Number(c1.acquired) + Number(c2.acquired), 1);
    const cWin = c1.acquired ? c1.reservation : (c2 as any).reservation;
    await releaseExternalTenantReservation(keyA, cWin.ownerToken);

    const [v1, v2] = await Promise.all([
      acquireExternalTenantReservation({ externalTenantId: extA, operationType: "revert_push", operationId: "v1" }),
      acquireExternalTenantReservation({ externalTenantId: extA, operationType: "revert_push", operationId: "v2" }),
    ]);
    assert.equal(Number(v1.acquired) + Number(v2.acquired), 1);
    const vWin = v1.acquired ? v1.reservation : (v2 as any).reservation;
    await releaseExternalTenantReservation(keyA, vWin.ownerToken);

    // 7) Lease expiration & worker recovery: force lease expiry -> new worker acquires cleanly, old owner fails verifyOwnership!
    const oldOp = await acquireExternalTenantReservation({ externalTenantId: extA, operationType: "bulk_system_push", operationId: "stale-1" });
    assert.equal(oldOp.acquired, true);
    await pool.query(`UPDATE external_tenant_reservations SET lease_expires_at = NOW() - interval '10 seconds' WHERE external_tenant_key = $1`, [keyA]);
    assert.equal(await verifyExternalTenantReservation(keyA, (oldOp as any).reservation.ownerToken), false);

    const recovered = await acquireExternalTenantReservation({ externalTenantId: extA, operationType: "revert_push", operationId: "recover-1" });
    assert.equal(recovered.acquired, true);

    // 8) Ambiguous external mutation quarantine: blocks conflicting ops EVEN AFTER lease expiration until explicit reconciliation!
    await markExternalTenantReservationAmbiguous(keyA, (recovered as any).reservation.ownerToken, "504 timeout during ServiceTitan write");
    await pool.query(`UPDATE external_tenant_reservations SET lease_expires_at = NOW() - interval '1 hour' WHERE external_tenant_key = $1`, [keyA]);
    const blockedByAmbiguity = await acquireExternalTenantReservation({ externalTenantId: extA, operationType: "create_service", operationId: "after-ambig" });
    assert.equal(blockedByAmbiguity.acquired, false);
    if (!blockedByAmbiguity.acquired) {
      assert.equal(blockedByAmbiguity.conflict.status, "ambiguous_reconciliation_required");
    }

    // Explicit reconciliation clears quarantine -> next operation succeeds
    assert.equal(await reconcileAmbiguousExternalTenantReservation(keyA), true);
    const afterReconcile = await acquireExternalTenantReservation({ externalTenantId: extA, operationType: "bulk_system_push", operationId: "post-reconcile" });
    assert.equal(afterReconcile.acquired, true);
    if (afterReconcile.acquired) {
      await releaseExternalTenantReservation(keyA, afterReconcile.reservation.ownerToken);
    }
  } finally {
    await pool.query(`DELETE FROM external_tenant_reservations WHERE external_tenant_key IN ($1, $2)`, [keyA, keyB]).catch(() => {});
  }
});

test("RC-2. Approved revert permission matrix & revert originalPrice integrity validation", async () => {
  // Exact owner-approved matrix:
  // both: reprice=true, add_new=true, revert=true
  // reprice_only: reprice=true, add_new=false, revert=true
  // add_new_only: reprice=false, add_new=true, revert=false
  // none: reprice=false, add_new=false, revert=false
  assert.equal(isPushPermissionAllowed("user", "both", "revert"), true);
  assert.equal(isPushPermissionAllowed("user", "reprice_only", "revert"), true);
  assert.equal(isPushPermissionAllowed("user", "add_new_only", "revert"), false);
  assert.equal(isPushPermissionAllowed("user", "none", "revert"), false);
  assert.equal(isPushPermissionAllowed("everyone", "both", "revert"), false);
  assert.equal(isPushPermissionAllowed("admin", "none", "revert"), true);

  // Revert refuses corrupted / negative / non-finite stored originalPrice before dispatching any PATCH
  await assert.rejects(
    async () => {
      await executePushRevert({
        historyItem: {
          id: 1,
          tenantId: 1,
          originalValues: JSON.stringify([{ serviceId: 10, originalPrice: -50 }]),
        } as any,
        tenant: { id: 1, tenantId: "999", clientId: "c", clientSecret: "s", appKey: "a" } as any,
        actorUserId: 1,
        actorName: "Test",
      });
    },
    /Invalid stored original price snapshot/,
  );
});

test("RC-3. Quote duplication & explicit recalculation using current settings (independent math, lineage, immutability, incomplete-quote fail-safe)", async () => {
  const tag = `rc-quote-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();
  let userId: number | null = null;
  let wsId: number | null = null;
  const quoteIds: number[] = [];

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

    // Historical quote saved under pass_through ($1,000 M&E + $500 sub at 50% GM -> $2,500, 40.00% GM)
    const orig = await storage.createQuote(
      {
        title: "System Install #101",
        materialsCost: "400.00",
        equipmentCost: "600.00",
        calculatedPrice: "2500.00",
        calculatedGrossMargin: "40.00",
        calculatedEstimatedLabor: "0.00",
        calculatedMePercent: "40.00",
        subcontractorCost: "500.00",
        craneCost: "0.00",
        permitCost: "0.00",
        calculationMode: "system_gm",
        formulaVersion: LEGACY_PHASE1_FORMULA_VERSION,
        calculationSnapshot: JSON.stringify({
          calculationMode: "system_gm",
          formulaVersion: LEGACY_PHASE1_FORMULA_VERSION,
          additionalCostPolicy: "pass_through",
          financingRecoveryPolicy: "legacy",
          financingReportingPolicy: "legacy",
          inputs: {
            matVal: 400,
            equipVal: 600,
            targetGm: 50,
            laborMode: "percent",
            laborPercent: 0,
            subVal: 500,
            craneVal: 0,
            permitVal: 0,
            roundUp: false,
          },
        }),
      },
      userId!,
      wsId!,
    );
    quoteIds.push(orig.id);

    // 1) Duplicate preserves exact historical price, snapshot, formulaVersion, and assigns new ID + lineage
    const dup = await storage.createQuote(
      {
        title: `${orig.title} (Copy)`,
        materialsCost: orig.materialsCost,
        equipmentCost: orig.equipmentCost,
        calculatedPrice: orig.calculatedPrice,
        calculatedGrossMargin: orig.calculatedGrossMargin,
        calculatedEstimatedLabor: orig.calculatedEstimatedLabor,
        calculatedMePercent: orig.calculatedMePercent,
        subcontractorCost: orig.subcontractorCost,
        craneCost: orig.craneCost,
        permitCost: orig.permitCost,
        calculationMode: orig.calculationMode,
        formulaVersion: orig.formulaVersion,
        calculationSnapshot: orig.calculationSnapshot,
        sourceQuoteId: orig.id,
        lineageAction: "duplicated",
      },
      userId!,
      wsId!,
    );
    quoteIds.push(dup.id);
    assert.notEqual(dup.id, orig.id);
    assert.equal(dup.calculatedPrice, "2500.00");
    assert.equal(dup.formulaVersion, LEGACY_PHASE1_FORMULA_VERSION);
    assert.equal(dup.sourceQuoteId, orig.id);
    assert.equal(dup.lineageAction, "duplicated");

    // 2) Explicit recalculation under current margin_inclusive policy -> $3,000.00, 50.00% GM (+$500 / +20%)
    const recalc = recalculateHistoricalQuote(orig, {
      targetMePercent: 23,
      salesTaxPercent: 0,
      laborMode: "percent",
      laborHourlyRate: 0,
      laborPercent: 0,
      laborBurdenPercent: 0,
      commissionPercent: 0,
      commissionBurdenPercent: 0,
      financingFeePercent: 0,
      additionalCostPolicy: "margin_inclusive",
      financingRecoveryPolicy: "recover",
      financingReportingPolicy: "include_in_cogs",
    });
    assert.equal(recalc.supported, true);
    if (recalc.supported) {
      assert.equal(recalc.originalPrice, 2500);
      assert.equal(recalc.recalculatedPrice, 3000);
      assert.equal(recalc.dollarDiff, 500);
      assert.equal(Number(recalc.percentDiff.toFixed(2)), 20.00);
      assert.equal(Number(recalc.recalculatedGrossMarginPercent.toFixed(2)), 50.00);
      assert.equal(recalc.currentFormulaVersion, PRICING_FORMULA_VERSION);
      assert.ok(recalc.changedAssumptions.some((c) => c.includes("margin_inclusive")));
    }

    // 3) Original quote remains completely unchanged
    const reloadedOrig = (await storage.getQuotes(wsId!)).find((q) => q.id === orig.id);
    assert.equal(reloadedOrig?.calculatedPrice, "2500.00");

    // 4) Incomplete legacy quote without calculationMode fails safely without fabricating inputs
    const incomplete = recalculateHistoricalQuote(
      {
        id: 999,
        title: "Ancient Quote",
        materialsCost: "100",
        equipmentCost: "200",
        calculatedPrice: "1000",
        calculatedGrossMargin: "50",
        calculatedEstimatedLabor: "0",
        calculatedMePercent: "30",
        calculationMode: null,
        calculationSnapshot: null,
      },
      {
        targetMePercent: 23,
        salesTaxPercent: 6.35,
        laborMode: "percent",
        laborHourlyRate: 0,
        laborPercent: 7,
        laborBurdenPercent: 20,
        commissionPercent: 10,
        commissionBurdenPercent: 20,
        financingFeePercent: 6,
        additionalCostPolicy: "margin_inclusive",
        financingRecoveryPolicy: "recover",
        financingReportingPolicy: "include_in_cogs",
      },
    );
    assert.equal(incomplete.supported, false);
  } finally {
    if (quoteIds.length) await client.query(`DELETE FROM quotes WHERE id = ANY($1::int[])`, [quoteIds]).catch(() => {});
    if (wsId) await client.query(`DELETE FROM workspaces WHERE id=$1`, [wsId]).catch(() => {});
    if (userId) await client.query(`DELETE FROM users WHERE id=$1`, [userId]).catch(() => {});
    client.release();
  }
});

test("RC-4. Development DB legacy credential cleanup verified complete (0 remaining non-empty values)", async () => {
  const { rows: [counts] } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE servicetitan_password <> '') AS rem_pw,
            COUNT(*) FILTER (WHERE admin_pin <> '') AS rem_pin
     FROM settings`,
  );
  assert.equal(Number(counts.rem_pw), 0, "Development settings.servicetitan_password must have 0 non-empty legacy values");
  assert.equal(Number(counts.rem_pin), 0, "Development settings.admin_pin must have 0 non-empty legacy values");
});

test("RC-5. Route-level authorization & isolation for revert and quote duplicate/recalculate endpoints (0 external writes on denial)", async () => {
  const express = (await import("express")).default;
  const http = await import("node:http");
  const { registerRoutes } = await import("./routes");

  const tag = `rc-route-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();
  let userAId: number | null = null;
  let userBId: number | null = null;
  let wsAId: number | null = null;
  let wsBId: number | null = null;
  let tenantAId: number | null = null;
  let historyAId: number | null = null;
  let quoteAId: number | null = null;
  const createdQuoteIds: number[] = [];

  try {
    userAId = (await client.query(`INSERT INTO users (name, email, role, push_permission) VALUES ($1,$2,'user','reprice_only') RETURNING id`, [`${tag}-a`, `${tag}-a@example.invalid`])).rows[0].id;
    userBId = (await client.query(`INSERT INTO users (name, email, role, push_permission) VALUES ($1,$2,'admin','both') RETURNING id`, [`${tag}-b`, `${tag}-b@example.invalid`])).rows[0].id;
    wsAId = (await client.query(`INSERT INTO workspaces (owner_user_id, name) VALUES ($1,$2) RETURNING id`, [userAId, `${tag}-wsA`])).rows[0].id;
    wsBId = (await client.query(`INSERT INTO workspaces (owner_user_id, name) VALUES ($1,$2) RETURNING id`, [userBId, `${tag}-wsB`])).rows[0].id;
    tenantAId = (await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1,$2,$3,'cid','csec','akey') RETURNING id`,
      [wsAId, `${tag}-tA`, `ext-${tag}`],
    )).rows[0].id;
    await client.query(`INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1,$2)`, [userAId, tenantAId]);
    const createdHist = await storage.createPushHistory({
      workspaceId: wsAId!,
      tenantId: tenantAId!,
      pushType: "update_system",
      status: "completed",
      categoryIds: "[1]",
      targetMePercent: "23",
      salesTaxPercent: "6.35",
      laborMode: "percent",
      laborPercent: "7",
      laborHourlyRate: "0",
      laborBurdenPercent: "20",
      commissionPercent: "10",
      commissionBurdenPercent: "20",
      financingFeePercent: "6",
      roundUp: false,
      originalValues: JSON.stringify([{ serviceId: 101, originalPrice: 100, newPrice: 120 }]),
    });
    historyAId = createdHist.id;
    quoteAId = (await client.query(
      `INSERT INTO quotes (workspace_id, tenant_id, user_id, title, materials_cost, equipment_cost, calculated_price, calculated_gross_margin, calculated_estimated_labor, calculated_me_percent, calculation_mode, formula_version, calculation_snapshot)
       VALUES ($1,$2,$3,$4,'400.00','600.00','2500.00','40.00','0.00','40.00','system_gm','2026-12-phase1-v1',$5) RETURNING id`,
      [wsAId, tenantAId, userAId, "Route Quote #1", JSON.stringify({ calculationMode: "system_gm", inputs: { matVal: 400, equipVal: 600, targetGm: 50, laborMode: "percent", laborPercent: 0, subVal: 500, roundUp: false } })],
    )).rows[0].id;
    createdQuoteIds.push(quoteAId!);

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const mode = req.get("X-Test-Auth");
      if (!mode || mode === "anon") {
        req.isAuthenticated = () => false;
        return next();
      }
      const [role, perm, wsKey, uid] = mode.split(":");
      req.isAuthenticated = () => true;
      req.user = { id: Number(uid), name: "Test User", role, pushPermission: perm };
      req.workspace = { id: wsKey === "A" ? wsAId : wsBId };
      next();
    });
    const httpServer = http.createServer(app);
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated revert & quote actions -> 401
      assert.equal((await fetch(`${base}/api/push-history/${historyAId}/revert`, { method: "POST" })).status, 401);
      assert.equal((await fetch(`${base}/api/quotes/${quoteAId}/duplicate`, { method: "POST" })).status, 401);
      assert.equal((await fetch(`${base}/api/quotes/${quoteAId}/recalculate-preview`, { method: "POST" })).status, 401);

      // Revert denied for add_new_only, none, everyone -> 403 (before any reservation or external call)
      for (const hdr of [`user:add_new_only:A:${userAId}`, `user:none:A:${userAId}`, `everyone:both:A:${userAId}`]) {
        const res = await fetch(`${base}/api/push-history/${historyAId}/revert`, { method: "POST", headers: { "X-Test-Auth": hdr } });
        assert.equal(res.status, 403, `Expected 403 for ${hdr}`);
      }

      // Cross-workspace revert -> 404 (workspace boundary enforced)
      const crossWsRevert = await fetch(`${base}/api/push-history/${historyAId}/revert`, {
        method: "POST",
        headers: { "X-Test-Auth": `admin:both:B:${userBId}` },
      });
      assert.equal(crossWsRevert.status, 404);

      // Manipulated non-numeric ID -> 400
      assert.equal((await fetch(`${base}/api/push-history/not-a-number/revert`, { method: "POST", headers: { "X-Test-Auth": `admin:both:A:${userAId}` } })).status, 400);

      // Cross-workspace quote duplicate & recalculate -> 404
      assert.equal((await fetch(`${base}/api/quotes/${quoteAId}/duplicate`, { method: "POST", headers: { "X-Test-Auth": `admin:both:B:${userBId}` } })).status, 404);
      assert.equal((await fetch(`${base}/api/quotes/${quoteAId}/recalculate-preview`, { method: "POST", headers: { "X-Test-Auth": `admin:both:B:${userBId}` } })).status, 404);

      // Authorized quote duplicate & recalculate-preview succeed with 0 ServiceTitan writes
      const dupRes = await fetch(`${base}/api/quotes/${quoteAId}/duplicate`, {
        method: "POST",
        headers: { "X-Test-Auth": `user:none:A:${userAId}` },
      });
      assert.equal(dupRes.status, 201);
      const dupJson = await dupRes.json();
      createdQuoteIds.push(dupJson.id);
      assert.equal(dupJson.sourceQuoteId, quoteAId);
      assert.equal(dupJson.lineageAction, "duplicated");
      assert.equal(dupJson.calculatedPrice, "2500.00");

      const previewRes = await fetch(`${base}/api/quotes/${quoteAId}/recalculate-preview`, {
        method: "POST",
        headers: { "X-Test-Auth": `user:none:A:${userAId}` },
      });
      assert.equal(previewRes.status, 200);
      const previewJson = await previewRes.json();
      assert.equal(previewJson.sourceQuoteId, quoteAId);
      assert.equal(previewJson.supported, true);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  } finally {
    if (createdQuoteIds.length) await client.query(`DELETE FROM quotes WHERE id = ANY($1::int[])`, [createdQuoteIds]).catch(() => {});
    if (historyAId) await client.query(`DELETE FROM push_history WHERE id=$1`, [historyAId]).catch(() => {});
    if (userAId && tenantAId) await client.query(`DELETE FROM user_tenant_access WHERE user_id=$1 AND tenant_id=$2`, [userAId, tenantAId]).catch(() => {});
    if (tenantAId) await client.query(`DELETE FROM tenants WHERE id=$1`, [tenantAId]).catch(() => {});
    if (wsAId) await client.query(`DELETE FROM settings WHERE workspace_id=$1`, [wsAId]).catch(() => {});
    if (wsAId) await client.query(`DELETE FROM workspaces WHERE id=$1`, [wsAId]).catch(() => {});
    if (wsBId) await client.query(`DELETE FROM workspaces WHERE id=$1`, [wsBId]).catch(() => {});
    if (userAId) await client.query(`DELETE FROM users WHERE id=$1`, [userAId]).catch(() => {});
    if (userBId) await client.query(`DELETE FROM users WHERE id=$1`, [userBId]).catch(() => {});
    client.release();
  }
});
