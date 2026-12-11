import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  PRICING_FORMULA_VERSION, LEGACY_PHASE2_FORMULA_VERSION,
  calculateRepairPrice, calculateSystemPrice, calculateReverseRepairPrice, calculateReverseSystemPrice,
} from "@shared/pricing";
import { pool } from "./db";
import { registerRoutes } from "./routes";
import { initializeBillingFoundation } from "./billingState";
import { recordClerkLoginSession } from "./clerkAuth";

const near = (actual: number, expected: number, tolerance = 0.011) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != independently expected ${expected}`);
const repair = {
  formulaVersion: PRICING_FORMULA_VERSION, calculationMode: "gm" as const,
  partsCost: 300, salesTaxPercent: 8, targetGmPercent: 55,
  laborMode: "percent", laborHours: 2, laborHourlyRate: 205, highestTechRate: 48,
  laborBurdenPercent: 20, commissionPercent: 10, financingFeePercent: 6,
  financingRecoveryPolicy: "recover" as const, financingReportingPolicy: "include_in_cogs" as const,
  roundUp: false,
};
const system = {
  formulaVersion: PRICING_FORMULA_VERSION, calculationMode: "gm" as const,
  materialsCost: 1000, equipmentCost: 2000, salesTaxPercent: 8, targetGmPercent: 55,
  targetMePercent: 25, laborMode: "hours", laborHours: 8, numTechs: 2,
  laborHourlyRate: 205, highestTechRate: 48, laborPercent: 7,
  laborBurdenPercent: 20, commissionPercent: 10, commissionBurdenPercent: 20,
  financingFeePercent: 6, financingRecoveryPolicy: "recover" as const,
  financingReportingPolicy: "include_in_cogs" as const, roundUp: false,
};

test("FRC FIN-01: Production Pay normal $1200 / After Hours $1800, 64% achieved GM", () => {
  const normal = calculateRepairPrice(repair);
  const overtime = calculateRepairPrice({ ...repair, afterHours: true, afterHoursPricingMultiplier: 1.5 });
  near(normal.roundedPrice, 1200);
  near(normal.cogs, 540);
  near(overtime.roundedPrice, 1800);
  near(overtime.burdenedCommission, 216);
  near(overtime.financingFee, 108);
  near(overtime.cogs, 648);
  near(overtime.grossMarginAmount, 1152);
  near(overtime.grossMarginPercent, 64);
});

test("FRC FIN-01/02: hourly wage, burden, After Hours surcharge and chart reconcile independently", () => {
  for (const hours of [1, 2]) {
    for (const afterHours of [false, true]) {
      const result = calculateRepairPrice({ ...repair, laborMode: "hours", laborHours: hours, afterHours });
      const wages = 48 * hours * (afterHours ? 1.5 : 1);
      near(result.directLaborCost, wages);
      near(result.laborBurden, wages * .2);
      near(result.burdenedLaborCost, wages * 1.2);
      near(result.roundedPrice, Math.round(((324 + 48 * hours * 1.2) / .27) * (afterHours ? 1.5 : 1) * 100) / 100);
      near(result.grossMarginAmount + 324 + wages * 1.2 + result.burdenedCommission + result.financingFee, result.roundedPrice);
    }
  }
});

test("FRC FIN-03/05: Repair Markup bills $205 without double burden, pays $48/$72 with burden", () => {
  for (const afterHours of [false, true]) {
    const result = calculateRepairPrice({ ...repair, calculationMode: "markup", materialMarkupPercent: 200, laborMode: "hours", afterHours });
    near(result.customerLaborCharge, 410);
    near(result.techLaborBurdened, afterHours ? 172.8 : 115.2);
    near(result.subtotal3, 1382); // 300 * 1.08 * 3 + 2 * 205
    near(result.roundedPrice, Math.round(1382 / .82 * (afterHours ? 1.5 : 1) * 100) / 100);
    const reverse = calculateReverseRepairPrice({
      ...repair, sellingPrice: result.roundedPrice, laborMode: "hours",
      highestTechRate: afterHours ? 72 : 48,
    });
    near(reverse.grossMarginAmount, result.grossMarginAmount);
  }
});

test("FRC FIN-04: both System modes and Reverse use $921.60 payroll, not $3936 billing plus burden", () => {
  for (const calculationMode of ["gm", "me"] as const) {
    const result = calculateSystemPrice({ ...system, calculationMode });
    near(result.laborCost, 921.60);
    near(result.roundedPrice, calculationMode === "gm" ? 15413.33 : 12960);
    const reverse = calculateReverseSystemPrice({ ...system, sellingPrice: result.roundedPrice });
    near(reverse.laborCost, 921.60);
    near(reverse.grossMarginAmount, result.grossMarginAmount);
  }
});

test("FRC historical queued formulas preserve Phase 2 arithmetic including defective presentation fields", () => {
  const gm = calculateRepairPrice({ ...repair, formulaVersion: LEGACY_PHASE2_FORMULA_VERSION, laborMode: "hours", afterHours: true });
  near(gm.directLaborCost, 615);
  near(gm.burdenedLaborCost, 738);
  near(gm.roundedPrice, 1840);
  const production = calculateRepairPrice({ ...repair, formulaVersion: LEGACY_PHASE2_FORMULA_VERSION, afterHours: true });
  near(production.roundedPrice, 1200);
  const markup = calculateRepairPrice({ ...repair, formulaVersion: LEGACY_PHASE2_FORMULA_VERSION, calculationMode: "markup", laborMode: "hours", materialMarkupPercent: 200, afterHours: true });
  near(markup.techLaborBurdened, 115.2);
  near(markup.roundedPrice, 3128.05);
  near(calculateSystemPrice({ ...system, formulaVersion: LEGACY_PHASE2_FORMULA_VERSION }).laborCost, 3936);
});

test("FRC CALC: production pay excludes hourly payroll; rounding and discounted/rebated System percent labor reconcile", () => {
  near(calculateRepairPrice({ ...repair, numTechs: 3, afterHours: true }).techLaborBurdened, 0);
  for (const roundUp of [false, true]) {
    const result = calculateRepairPrice({ ...repair, partsCost: 300.01, roundUp });
    near(result.roundedPrice, roundUp ? 1201 : 1200.04);
  }
  const result = calculateSystemPrice({ ...system, calculationMode: "me", laborMode: "percent", otherCogs: 100, discount: 10, discountMode: "percent", rebates: 250 });
  near(result.roundedPrice, 11754);
  near(result.laborCost, 11754 * .07 * 1.2);
  const reverse = calculateReverseSystemPrice({ ...system, laborMode: "percent", sellingPrice: 13060, discount: 10, discountMode: "percent", otherCogs: 100, rebates: 250 });
  near(reverse.grossMarginAmount, result.grossMarginAmount);
});

test("FRC migration: personal defaults and session index are additive, idempotent, preserve historical rows", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA frc_isolated_${process.pid}`);
    await c.query(`SET LOCAL search_path TO frc_isolated_${process.pid}`);
    await c.query(`CREATE TABLE tenants(id integer PRIMARY KEY);
      CREATE TABLE workspace_memberships(id integer PRIMARY KEY, user_id integer);
      CREATE TABLE login_events(id integer PRIMARY KEY, user_id integer, user_name text);
      INSERT INTO tenants VALUES(1);
      INSERT INTO workspace_memberships VALUES(1,1);
      INSERT INTO login_events VALUES(1,1,'Historical synthetic user')`);
    const sql = readFileSync(new URL("../migrations/0004_final_rc_personal_defaults_and_login_sessions.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
    const { rows: [old] } = await c.query("SELECT * FROM login_events WHERE id=1");
    assert.equal(old.user_name, "Historical synthetic user");
    assert.equal(old.clerk_session_id, null);
    await c.query("UPDATE workspace_memberships SET default_tenant_id=1");
    await c.query("DELETE FROM tenants WHERE id=1");
    assert.equal((await c.query("SELECT default_tenant_id FROM workspace_memberships")).rows[0].default_tenant_id, null);
    await c.query("INSERT INTO login_events(id,user_id,clerk_session_id) VALUES(2,1,'session-synthetic')");
    await assert.rejects(c.query("INSERT INTO login_events(id,user_id,clerk_session_id) VALUES(3,1,'session-synthetic')"), /duplicate key/);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

test("FRC RPT-01: PostgreSQL calendar date windows include end day and handle UTC and both DST transitions", async () => {
  for (const [start, end, tz, hours] of [
    ["2026-12-11", "2026-12-11", "UTC", 24],
    ["2026-12-10", "2026-12-11", "America/New_York", 48],
    ["2026-03-08", "2026-03-08", "America/New_York", 23],
    ["2026-11-01", "2026-11-01", "America/New_York", 25],
  ] as const) {
    const { rows: [bounds] } = await pool.query(`SELECT
      $1::date::timestamp AT TIME ZONE $3 AS start,
      ($2::date+1)::timestamp AT TIME ZONE $3 AS finish`, [start, end, tz]);
    assert.equal((bounds.finish.getTime() - bounds.start.getTime()) / 3600000, hours);
  }
});

test("FRC SEC-01/02 and RPT-01/02: authenticated route matrix and session deduplication with synthetic principals", async () => {
  await initializeBillingFoundation();
  const tag = `frc-${randomUUID().slice(0, 8)}`;
  const users: number[] = [], workspaces: number[] = [], tenants: number[] = [];
  const actors = new Map<string, any>();
  const server = createServer();
  let ws = 0;
  try {
    for (const role of ["admin", "manager", "user", "everyone"]) {
      for (const permission of ["none", "reprice_only", "add_new_only", "both"]) {
        const { rows: [u] } = await pool.query("INSERT INTO users(name,email,role,push_permission) VALUES($1,$2,$3,$4) RETURNING *", [tag, `${tag}-${role}-${permission}@example.invalid`, role, permission]);
        users.push(u.id);
        actors.set(`${role}-${permission}`, { ...u, pushPermission: permission, platformRole: "none", appStatus: "active" });
      }
    }
    const admin = actors.get("admin-both");
    for (let i = 0; i < 2; i++) {
      const { rows: [w] } = await pool.query("INSERT INTO workspaces(owner_user_id,name) VALUES($1,$2) RETURNING id", [admin.id, `${tag}-${i}`]);
      workspaces.push(w.id);
    }
    ws = workspaces[0];
    for (const a of actors.values()) await pool.query("INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission) VALUES($1,$2,$3,$4,$5)", [ws, a.id, a.role === "admin" ? "admin" : "member", a.role, a.pushPermission]);
    await pool.query("INSERT INTO settings(workspace_id,user_id,gross_margin_min_percent) VALUES($1,$2,'52')", [ws, admin.id]);
    for (let i = 0; i < 3; i++) {
      const { rows: [t] } = await pool.query("INSERT INTO tenants(workspace_id,name,tenant_id,client_id,client_secret,app_key) VALUES($1,$2,$3,'','','') RETURNING id", [i === 2 ? workspaces[1] : ws, `${tag}-${i}`, `${tag}-${i}`]);
      tenants.push(t.id);
    }
    for (const a of actors.values()) await pool.query("INSERT INTO user_tenant_access(user_id,tenant_id) VALUES($1,$2)", [a.id, tenants[0]]);
    const other = actors.get("user-both");
    const makeQuote = async (workspace: number, tenant: number | null, user: number) => {
      const { rows: [q] } = await pool.query("INSERT INTO quotes(workspace_id,user_id,tenant_id,title,materials_cost,equipment_cost,calculated_price,calculated_gross_margin,calculated_estimated_labor,calculated_me_percent) VALUES($1,$2,$3,$4,100,0,500,55,100,20) RETURNING id", [workspace, user, tenant, tag]);
      return q.id;
    };
    const assigned = await makeQuote(ws, tenants[0], other.id);
    const unassigned = await makeQuote(ws, tenants[1], other.id);
    const unlinked = await makeQuote(ws, null, other.id);
    const foreign = await makeQuote(workspaces[1], tenants[2], other.id);
    const app = express();
    app.use(express.json());
    // In-process test app only: production authentication middleware is never bypassed or modified.
    app.use((req: any, _res, next) => {
      const actor = actors.get(String(req.headers["x-frc-actor"]));
      req.isAuthenticated = () => Boolean(actor);
      req.session = { save: (cb: any) => cb?.() };
      req.user = actor;
      req.workspace = { id: ws, ownerUserId: admin.id, status: "active", onboardingStatus: "complete" };
      req.workspaceRole = actor?.role === "admin" ? "admin" : "member";
      next();
    });
    await registerRoutes(server, app);
    server.on("request", app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const request = async (actor: string, method: string, path: string, body?: any) => {
      const r = await fetch(`${base}${path}`, { method, headers: { "x-frc-actor": actor, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null };
    };
    for (const [key, a] of actors) {
      const own = await makeQuote(ws, tenants[1], a.id);
      assert.equal((await request(key, "GET", `/api/quotes/${own}`)).status, 200);
      assert.equal((await request(key, "GET", `/api/quotes/${foreign}`)).status, 404);
      for (const [id, allowed] of [[assigned, a.role === "admin" || a.role === "manager" || a.id === other.id], [unassigned, a.role === "admin" || a.id === other.id], [unlinked, a.role === "admin" || a.id === other.id]] as const) {
        assert.equal((await request(key, "GET", `/api/quotes/${id}`)).status, allowed ? 200 : 403, `${key} direct ${id}`);
        assert.equal((await request(key, "POST", `/api/quotes/${id}/duplicate`, {})).status, allowed ? 201 : 403, `${key} duplicate ${id}`);
        // Historical records lack snapshots: authorized callers receive an explicit safety refusal.
        assert.equal((await request(key, "POST", `/api/quotes/${id}/recalculate-preview`, {})).status, allowed ? 422 : 403, `${key} recalc ${id}`);
      }
      if (a.role !== "admin" && a.id !== other.id) assert.equal((await request(key, "DELETE", `/api/quotes/${assigned}`)).status, 403);
      if (a.role !== "admin") assert.equal((await request(key, "DELETE", "/api/quotes")).status, 403);
      const below = await request(key, "POST", "/api/quotes", {
        title: tag, materialsCost: "100", equipmentCost: "0", calculatedPrice: "200", calculatedMePercent: "50",
        calculatedGrossMargin: "40", calculatedEstimatedLabor: "50", calculationMode: "repair_gm",
        calculationSnapshot: JSON.stringify({ calculationMode: "repair_gm", inputs: { targetGm: 40 } }),
      });
      assert.equal(below.status, a.role === "admin" || a.role === "manager" ? 201 : 400, `${key} minimum GM`);
      assert.equal((await request(key, "GET", "/api/admin/dashboard?startDate=2026-12-11&endDate=2026-12-11&tz=America%2FNew_York")).status,
        a.role === "admin" || a.role === "manager" ? 200 : 403);
      assert.equal((await request(key, "DELETE", `/api/quotes/${own}`)).status, 204);
    }
    // Real recorder, concurrent requests and separate request sessions; no provider tokens stored.
    const loginUser = { ...other, createdAt: new Date() } as any;
    await Promise.all(Array.from({ length: 5 }, () => recordClerkLoginSession({ session: {} }, loginUser, `${tag}-session-1`)));
    await recordClerkLoginSession({ session: { activeWorkspaceId: workspaces[1] } }, loginUser, `${tag}-session-1`);
    await recordClerkLoginSession({ session: {} }, loginUser, `${tag}-session-2`);
    const { rows: [count] } = await pool.query("SELECT count(*)::int AS n FROM login_events WHERE user_id=$1", [other.id]);
    assert.equal(count.n, 2);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.query("DELETE FROM login_events WHERE user_id=ANY($1::int[])", [users]);
    await pool.query("DELETE FROM quotes WHERE workspace_id=ANY($1::int[])", [workspaces]);
    await pool.query("DELETE FROM user_tenant_access WHERE user_id=ANY($1::int[])", [users]);
    await pool.query("DELETE FROM tenants WHERE id=ANY($1::int[])", [tenants]);
    await pool.query("DELETE FROM settings WHERE workspace_id=ANY($1::int[])", [workspaces]);
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id=ANY($1::int[])", [workspaces]);
    await pool.query("DELETE FROM workspaces WHERE id=ANY($1::int[])", [workspaces]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::int[])", [users]);
  }
});
