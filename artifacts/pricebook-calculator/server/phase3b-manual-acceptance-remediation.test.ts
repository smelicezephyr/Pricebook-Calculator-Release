import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { registerCustomerBilling } from "./billingRoutes";
import { initializeBillingFoundation } from "./billingState";
import { calculateLaborBillingRate, PRICING_FORMULA_VERSION } from "@shared/pricing";
import {
  ensureDevSyntheticServiceTitanServer,
  SYNTHETIC_DEV_TENANT_ID,
  SYNTHETIC_DEV_APP_KEY,
  SYNTHETIC_DEV_CLIENT_ID,
  SYNTHETIC_DEV_CLIENT_SECRET,
} from "./devSyntheticServiceTitan";
import { encryptCredential } from "./credentialEncryption";

test("MAR-1. Labor rate engine flags missing/zero technician pay rate as incomplete and withholds truck-only recommendation", () => {
  const incomplete = calculateLaborBillingRate({
    highestTechRate: 0,
    annualPaidHours: 2080,
    billableUtilizationPercent: 65,
    annualTruckFieldCost: 20000,
    laborBurdenPercent: 20,
    targetOverheadPercent: 35,
    targetOperatingProfitPercent: 14,
    laborRateRoundingIncrement: 5,
  });
  assert.equal(incomplete.isComplete, false);
  assert.ok(incomplete.missingInputs.includes("highestTechRate"));
  assert.equal(incomplete.recommendedLaborRate, 0, "Must never present truck-only $30 as a fully loaded recommended labor rate");
  assert.equal(incomplete.rawLaborRate, 0);

  const complete = calculateLaborBillingRate({
    highestTechRate: 48,
    annualPaidHours: 2080,
    billableUtilizationPercent: 65,
    annualTruckFieldCost: 20000,
    laborBurdenPercent: 20,
    targetOverheadPercent: 35,
    targetOperatingProfitPercent: 14,
    laborRateRoundingIncrement: 5,
  });
  assert.equal(complete.isComplete, true);
  assert.deepEqual(complete.missingInputs, []);
  assert.ok(complete.recommendedLaborRate > 150);
});

test("MAR-2. End-to-end HTTP authorization, push permissions, manager defaults, personal vs workspace settings, quote lifecycle & tax propagation, and member billing access", async () => {
  await initializeBillingFoundation();
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDeploy = process.env.REPLIT_DEPLOYMENT;
  process.env.NODE_ENV = "development";
  delete process.env.REPLIT_DEPLOYMENT;
  const mockSt = await ensureDevSyntheticServiceTitanServer();
  assert.ok(mockSt);

  const tag = `mar-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();

  let wsId = 0;
  let locId = 0;
  let tenantAssignedId = 0;
  let tenantUnassignedId = 0;
  const createdUserIds: number[] = [];

  // Test actor state switched per HTTP request via synthetic header
  type Actor = { id: number; name: string; email: string; role: "everyone" | "user" | "manager" | "admin"; pushPermission: "both" | "reprice_only" | "add_new_only" | "none"; workspaceRole: "owner" | "admin" | "member" };
  const actors = new Map<string, Actor>();

  try {
    const mkUser = async (key: string, role: Actor["role"], pushPerm: Actor["pushPermission"], wsRole: Actor["workspaceRole"]) => {
      const email = `${tag}-${key}@example.invalid`;
      const { rows: [u] } = await client.query(
        `INSERT INTO users (name, email, role, push_permission) VALUES ($1, $2, $3, $4) RETURNING id, name, email`,
        [`${tag}-${key}`, email, role, pushPerm],
      );
      createdUserIds.push(u.id);
      const actor: Actor = { id: u.id, name: u.name, email: u.email, role, pushPermission: pushPerm, workspaceRole: wsRole };
      actors.set(key, actor);
      return actor;
    };

    const admin = await mkUser("admin", "admin", "both", "owner");
    const managerRestricted = await mkUser("mgr-restricted", "manager", "reprice_only", "member");
    const userNone = await mkUser("user-none", "user", "none", "member");
    const userReprice = await mkUser("user-reprice", "user", "reprice_only", "member");
    const userAddNew = await mkUser("user-addnew", "user", "add_new_only", "member");
    const userPromote = await mkUser("user-promote", "user", "none", "member");
    const everyone = await mkUser("everyone", "everyone", "none", "member");

    const { rows: [ws] } = await client.query(
      `INSERT INTO workspaces (owner_user_id, name, onboarding_status, onboarding_step, tenant_count, service_titan_app_key_encrypted)
       VALUES ($1, $2, 'complete', 8, 2, $3) RETURNING id`,
      [admin.id, `${tag}-ws`, encryptCredential(SYNTHETIC_DEV_APP_KEY)],
    );
    wsId = ws.id;

    for (const a of actors.values()) {
      await client.query(
        `INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission)
         VALUES ($1, $2, $3, $4, $5)`,
        [wsId, a.id, a.workspaceRole, a.role, a.pushPermission],
      );
    }

    await client.query(
      `INSERT INTO settings (workspace_id, user_id, sales_tax_percent, target_me_percent, gross_margin_min_percent, require_price_reveal, additional_cost_policy, financing_recovery_policy, financing_reporting_policy)
       VALUES ($1, $2, '6.35', '23.00', '52.00', false, 'margin_inclusive', 'recover', 'include_in_cogs')`,
      [wsId, admin.id],
    );

    const { rows: [loc] } = await client.query(
      `INSERT INTO locations (workspace_id, name, sales_tax_percent) VALUES ($1, $2, '8.00') RETURNING id`,
      [wsId, `${tag}-loc-8pct`],
    );
    locId = loc.id;

    const { rows: [t1] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key, location_id, zip_code)
       VALUES ($1, 'Assigned Synthetic Tenant', $2, $3, '', $4, '', $5, '06103') RETURNING id`,
      [wsId, SYNTHETIC_DEV_TENANT_ID, SYNTHETIC_DEV_CLIENT_ID, encryptCredential(SYNTHETIC_DEV_CLIENT_SECRET), locId],
    );
    tenantAssignedId = t1.id;

    const { rows: [t2] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, client_secret_encrypted, app_key, zip_code)
       VALUES ($1, 'Unassigned Synthetic Tenant', '99990099', 'synthetic-dev-other', '', $2, '', '06104') RETURNING id`,
      [wsId, encryptCredential(SYNTHETIC_DEV_CLIENT_SECRET)],
    );
    tenantUnassignedId = t2.id;

    // Assign only tenantAssignedId to non-admin members
    for (const a of [managerRestricted, userNone, userReprice, userAddNew, everyone]) {
      await client.query(`INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)`, [a.id, tenantAssignedId]);
    }

    // Build real Express app with routes
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const key = String(req.headers["x-test-actor"] || "admin");
      const actor = actors.get(key);
      req.session = { platformCsrf: "test-csrf", save: (cb: any) => cb?.() };
      req.isAuthenticated = () => Boolean(actor);
      if (actor) {
        req.user = { ...actor, platformRole: "none", appStatus: "active" };
        req.workspace = { id: wsId, ownerUserId: admin.id, name: `${tag}-ws`, status: "active", onboardingStatus: "complete", onboardingStep: 8, tenantCount: 2 };
        req.workspaceRole = actor.workspaceRole;
      }
      next();
    });
    registerCustomerBilling(app);
    const httpServer = createServer(app);
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    const reqAs = async (actorKey: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          "x-test-actor": actorKey,
          ...(body !== undefined ? { "Content-Type": "application/json", "X-Platform-CSRF": "test-csrf" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      return { status: res.status, json, text };
    };

    try {
      // 1. Unauthorized admin API endpoints denied for everyone, user, and manager
      for (const nonAdmin of ["everyone", "user-none", "mgr-restricted"]) {
        assert.equal((await reqAs(nonAdmin, "PUT", "/api/settings", { targetMePercent: "19.00", salesTaxPercent: "5.00" })).status, 403);
        assert.equal((await reqAs(nonAdmin, "POST", "/api/tenants", { name: "X", tenantId: "123", clientId: "c", clientSecret: "s", zipCode: "06103" })).status, 403);
        assert.equal((await reqAs(nonAdmin, "PUT", `/api/tenants/${tenantAssignedId}`, { name: "Hacked" })).status, 403);
        assert.equal((await reqAs(nonAdmin, "DELETE", `/api/tenants/${tenantAssignedId}`)).status, 403);
        assert.equal((await reqAs(nonAdmin, "POST", "/api/locations", { name: "Bad", salesTaxPercent: "1.00" })).status, 403);
        assert.equal((await reqAs(nonAdmin, "POST", `/api/servicetitan/${tenantAssignedId}/test`)).status, 403);
        assert.equal((await reqAs(nonAdmin, "DELETE", "/api/quotes")).status, 403);
        assert.equal((await reqAs(nonAdmin, "GET", "/api/admin/users")).status, 403);
      }

      // 2. Assigned-tenant isolation & minimal non-admin tenant payload (no credentials/external IDs/ZIP)
      const userTenants = await reqAs("user-none", "GET", "/api/tenants");
      assert.equal(userTenants.status, 200);
      assert.equal(userTenants.json.length, 1);
      assert.equal(userTenants.json[0].id, tenantAssignedId);
      assert.equal(userTenants.json[0].tenantId, undefined, "Non-admin tenant payload must omit external ServiceTitan tenantId");
      assert.equal(userTenants.json[0].clientIdHint, undefined);
      assert.equal(userTenants.json[0].zipCode, undefined);
      assert.equal((await reqAs("user-reprice", "GET", `/api/tenants/${tenantUnassignedId}`)).status, 403);

      // 3. Personal preferences vs workspace standards
      const prefOk = await reqAs("user-none", "PUT", "/api/preferences/default-tenant", { defaultTenantId: tenantAssignedId });
      assert.equal(prefOk.status, 200);
      assert.equal(prefOk.json.defaultTenantId, tenantAssignedId);
      const prefForbidden = await reqAs("user-none", "PUT", "/api/preferences/default-tenant", { defaultTenantId: tenantUnassignedId });
      assert.equal(prefForbidden.status, 403);
      const userSettings = await reqAs("user-none", "GET", "/api/settings");
      assert.equal(userSettings.status, 200);
      assert.equal(userSettings.json.defaultTenantId, tenantAssignedId);
      assert.equal(userSettings.json.canEditWorkspaceSettings, false);

      // 4. Push permission enforcement across all 4 values
      assert.equal((await reqAs("user-none", "GET", `/api/servicetitan/${tenantAssignedId}/categories`)).status, 403);
      assert.equal((await reqAs("user-none", "GET", "/api/push-history")).status, 403);
      assert.equal((await reqAs("everyone", "GET", `/api/servicetitan/${tenantAssignedId}/categories`)).status, 403);

      assert.equal((await reqAs("user-reprice", "GET", `/api/servicetitan/${tenantAssignedId}/categories`)).status, 200);
      assert.equal((await reqAs("user-reprice", "POST", `/api/servicetitan/${tenantAssignedId}/services`, { code: "X", displayName: "X", price: 100 })).status, 403);
      assert.equal((await reqAs("user-addnew", "PATCH", `/api/servicetitan/${tenantAssignedId}/services/5003`, { price: 300 })).status, 404, "single-item reprice route was removed");
      assert.equal((await reqAs("user-addnew", "POST", `/api/servicetitan/${tenantAssignedId}/push`, { categoryIds: [101], targetMePercent: 23 })).status, 403);

      // 5. Manager default pushPermission = 'both' on promotion, while preserving explicitly restricted existing managers
      const promo = await reqAs("admin", "PATCH", `/api/admin/users/${userPromote.id}/role`, { role: "manager" });
      assert.equal(promo.status, 200);
      assert.equal(promo.json.pushPermission, "both", "Newly promoted manager must default to 'both'");

      const keepRestricted = await reqAs("admin", "PATCH", `/api/admin/users/${managerRestricted.id}/role`, { role: "manager" });
      assert.equal(keepRestricted.status, 200);
      assert.equal(keepRestricted.json.pushPermission, "reprice_only", "Existing restricted manager must not be silently elevated");

      // 6. Saved Quotes lifecycle across all 4 calculation modes + tenant 8% tax propagation + ownership isolation
      const modes = [
        { mode: "system_gm", mat: "1000", eq: "2800", price: "18709.72", gm: "52.00", me: "21.60", inputs: { matVal: 1000, equipVal: 2800, targetGm: 52, laborMode: "percent", laborPercent: 7, roundUp: false } },
        { mode: "system_me", mat: "1000", eq: "2800", price: "17500.00", gm: "48.00", me: "23.00", inputs: { matVal: 1000, equipVal: 2800, targetMe: 23, laborMode: "percent", laborPercent: 7, roundUp: false } },
        { mode: "repair_gm", mat: "100", eq: "0", price: "500.00", gm: "72.00", me: "21.60", inputs: { partsVal: 100, targetGm: 72, laborMode: "dollars", laborHours: 1, highestTechRate: 48, laborRate: 185, roundUp: false } },
        { mode: "repair_markup", mat: "100", eq: "0", price: "450.00", gm: "68.00", me: "200", inputs: { partsVal: 100, materialMarkup: 200, laborMode: "dollars", laborHours: 1, highestTechRate: 48, laborRate: 185, roundUp: false } },
      ] as const;

      const adminQuoteIds: number[] = [];
      for (const m of modes) {
        const created = await reqAs("admin", "POST", "/api/quotes", {
          tenantId: tenantAssignedId,
          title: `Quote ${m.mode}`,
          materialsCost: m.mat,
          equipmentCost: m.eq,
          laborHoursInput: "1",
          calculatedPrice: m.price,
          calculatedGrossMargin: m.gm,
          calculatedEstimatedLabor: "500.00",
          calculatedMePercent: m.me,
          taxRateUsedPercent: "6.35",
          calculationMode: m.mode,
          formulaVersion: PRICING_FORMULA_VERSION,
          calculationSnapshot: JSON.stringify({
            calculationMode: m.mode,
            formulaVersion: PRICING_FORMULA_VERSION,
            additionalCostPolicy: "margin_inclusive",
            financingRecoveryPolicy: "recover",
            financingReportingPolicy: "include_in_cogs",
            inputs: m.inputs,
          }),
        });
        assert.equal(created.status, 201, `Create quote failed for ${m.mode}: ${created.text}`);
        adminQuoteIds.push(created.json.id);

        // Duplicate preserves calculationMode & snapshot
        const dup = await reqAs("admin", "POST", `/api/quotes/${created.json.id}/duplicate`);
        assert.equal(dup.status, 201);
        assert.equal(dup.json.calculationMode, m.mode);

        // Recalculate preview & save succeed and apply tenant location's 8.00% tax (not 6.35%)
        const prev = await reqAs("admin", "POST", `/api/quotes/${created.json.id}/recalculate-preview`);
        assert.equal(prev.status, 200, `Recalc preview failed for ${m.mode}: ${prev.text}`);
        const savedRecalc = await reqAs("admin", "POST", `/api/quotes/${created.json.id}/recalculate-save`);
        assert.equal(savedRecalc.status, 201);
        assert.equal(Number(savedRecalc.json.taxRateUsedPercent), 8.0, "Recalculated quote must inherit tenant's 8.00% location tax rate");
      }

      // Quote ownership isolation: ordinary user cannot see, duplicate, recalculate, or delete admin's quotes
      const userQuotes = await reqAs("user-none", "GET", "/api/quotes");
      assert.equal(userQuotes.status, 200);
      assert.equal(userQuotes.json.length, 0, "Ordinary user must not see admin's saved quotes");
      assert.equal((await reqAs("user-none", "DELETE", `/api/quotes/${adminQuoteIds[0]}`)).status, 403);
      assert.equal((await reqAs("user-none", "POST", `/api/quotes/${adminQuoteIds[0]}/duplicate`)).status, 403);
      assert.equal((await reqAs("user-none", "POST", `/api/quotes/${adminQuoteIds[0]}/recalculate-preview`)).status, 403);

      // 7. Billing & workspace access for ordinary member (no Failed to fetch / 403; owner=false; pricing=null)
      const memberBilling = await reqAs("user-none", "GET", "/api/billing");
      assert.equal(memberBilling.status, 200);
      assert.equal(memberBilling.json.workspace.owner, false);
      assert.equal(memberBilling.json.pricing, null);
      assert.ok(Array.isArray(memberBilling.json.workspaces) && memberBilling.json.workspaces.length >= 1);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevDeploy === undefined) delete process.env.REPLIT_DEPLOYMENT;
    else process.env.REPLIT_DEPLOYMENT = prevDeploy;
    await mockSt!.close();

    // Clean up all synthetic test rows
    if (wsId) {
      await client.query(`DELETE FROM quotes WHERE workspace_id = $1`, [wsId]);
      await client.query(`DELETE FROM push_history WHERE tenant_id IN (SELECT id FROM tenants WHERE workspace_id = $1)`, [wsId]);
      await client.query(`DELETE FROM user_tenant_access WHERE tenant_id IN (SELECT id FROM tenants WHERE workspace_id = $1)`, [wsId]);
      await client.query(`DELETE FROM workspace_memberships WHERE workspace_id = $1`, [wsId]);
      await client.query(`DELETE FROM settings WHERE workspace_id = $1`, [wsId]);
      await client.query(`DELETE FROM tenants WHERE workspace_id = $1`, [wsId]);
      await client.query(`DELETE FROM locations WHERE workspace_id = $1`, [wsId]);
      await client.query(`DELETE FROM billing_workspace_subscriptions WHERE workspace_id = $1`, [wsId]);
      await client.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]);
    }
    if (createdUserIds.length) {
      await client.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [createdUserIds]);
    }
    client.release();
  }
});
