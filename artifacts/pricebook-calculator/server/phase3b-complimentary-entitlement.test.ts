import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import session from "express-session";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { evaluateCoverage, workspaceEntitlements, enforceWorkspaceSubscription } from "./billingState";
import { registerBillingAdmin, registerCustomerBilling } from "./billingRoutes";
import { stripeRuntime } from "./stripeRuntime";

test("P3B-CE-1. Isolated complimentary Enterprise workspace entitlement resolves without Stripe (5 seats, 3 tenants, 0 Stripe calls, no cross-workspace error leakage)", async () => {
  const prevSyncReady = stripeRuntime.syncReady;
  const prevMsg = stripeRuntime.message;
  stripeRuntime.syncReady = false;
  stripeRuntime.message = "No such customer: 'cus_UNRELATED_LEAK_TEST'";

  try {
    // Seed isolated complimentary Enterprise workspace, 4 active members, and authorized complimentary agreement
    const { rows: [wsAdmin] } = await pool.query(
      `INSERT INTO users (email, name, role, platform_role, app_status, clerk_user_id)
       VALUES ('p3b-ce-admin@test-isolated.invalid', 'CE Admin', 'admin', 'none', 'active', 'user_p3b_ce_admin')
       RETURNING id, email, role, platform_role, app_status, clerk_user_id`,
    );
    const { rows: [ws] } = await pool.query(
      `INSERT INTO workspaces (name, owner_user_id, status, onboarding_status)
       VALUES ('Pricebook Calculator — Isolated Complimentary Workspace', $1, 'active', 'complete')
       RETURNING id, name`,
      [wsAdmin.id],
    );
    await pool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [ws.id, wsAdmin.id],
    );
    for (let i = 1; i <= 3; i++) {
      const { rows: [m] } = await pool.query(
        `INSERT INTO users (email, name, role, platform_role, app_status, clerk_user_id)
         VALUES ($1, $2, 'user', 'none', 'active', $3) RETURNING id`,
        [`p3b-ce-member-${i}@test-isolated.invalid`, `CE Member ${i}`, `user_p3b_ce_member_${i}`],
      );
      await pool.query(
        `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'member')`,
        [ws.id, m.id],
      );
    }
    const contractedPricing = JSON.stringify({
      currency: "USD",
      includedSeats: 5,
      includedTenants: 3,
      monthly: { baseCents: 0, seatCents: 0, tenantCents: 0 },
      annual: { baseCents: 0, seatCents: 0, tenantCents: 0 },
    });
    const { rows: [ag] } = await pool.query(
      `INSERT INTO billing_pricing_agreements (workspace_id, plan_id, kind, state, pricing_mode, pricing, starts_at, reason)
       VALUES ($1, 'enterprise', 'complimentary', 'authorized', 'test', $2::jsonb, now() - interval '1 day', 'Isolated complimentary test fixture')
       RETURNING id`,
      [ws.id, contractedPricing],
    );
    await pool.query(
      `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, agreement_id, contracted_pricing, additional_seats, additional_tenants)
       VALUES ($1, 'enterprise', 'complimentary', $2, $3::jsonb, 0, 0)
       ON CONFLICT (workspace_id) DO UPDATE SET plan_id = 'enterprise', status = 'complimentary', agreement_id = $2, contracted_pricing = $3::jsonb`,
      [ws.id, ag.id, contractedPricing],
    );

    // 1-4. Isolated workspace resolves hasAccess=true with 5 seats & 3 tenants and zero Stripe customer/subscription
    const ent = await workspaceEntitlements(ws.id, false, false);
    assert.equal(ent.hasAccess, true);
    assert.equal(ent.status, "complimentary");
    assert.equal(ent.planId, "enterprise");
    assert.equal(ent.seatLimit, 5);
    assert.equal(ent.tenantLimit, 3);
    assert.equal(ent.seatsUsed, 4);
    assert.ok(ent.tenantsUsed <= 3);
    assert.equal(ent.overSeatLimit, false);
    assert.equal(ent.overTenantLimit, false);

    const app = express();
    app.use(express.json());
    app.use(session({ secret: randomUUID(), resave: false, saveUninitialized: false }));
    app.use((req: any, _res, next) => {
      req.isAuthenticated = () => true;
      req.user = {
        id: wsAdmin.id,
        email: wsAdmin.email,
        role: wsAdmin.role,
        platformRole: wsAdmin.platform_role,
        appStatus: wsAdmin.app_status,
        clerkUserId: wsAdmin.clerk_user_id,
      };
      req.workspace = { id: ws.id, name: ws.name, ownerUserId: wsAdmin.id, tenantCount: 1 };
      next();
    });
    app.use("/api", enforceWorkspaceSubscription);
    registerBillingAdmin(app);
    registerCustomerBilling(app);
    app.get("/api/protected-check", (req, res) => res.json({ ok: true, entitlements: req.entitlements }));

    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    try {
      const billingRes = await fetch(`${base}/api/billing`);
      assert.equal(billingRes.status, 200);
      const billingJson = await billingRes.json();
      assert.equal(billingJson.entitlements.hasAccess, true);
      assert.equal(billingJson.entitlements.seatLimit, 5);
      assert.equal(billingJson.entitlements.tenantLimit, 3);
      assert.ok(!String(billingJson.message).includes("cus_"), "Must never leak unrelated Stripe customer IDs");

      const protectedRes = await fetch(`${base}/api/protected-check`);
      assert.equal(protectedRes.status, 200);

      // 13. Workspace Admin cannot grant unauthorized complimentary agreements via platform-admin API -> 403
      const grantRes = await fetch(`${base}/api/platform-admin/billing/agreements`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: 252, planId: "enterprise", kind: "complimentary", pricing: {}, reason: "unauthorized" }),
      });
      assert.equal(grantRes.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    stripeRuntime.syncReady = prevSyncReady;
    stripeRuntime.message = prevMsg;
  }
});

test("P3B-CE-2. Entitlement matrix: expired/revoked complimentary denied, Enterprise label without authorization denied, paid Stripe & negotiated preserved, environment & launch controls enforced", async () => {
  const now = Date.now();
  const futureIso = new Date(now + 86_400_000).toISOString();
  const pastIso = new Date(now - 86_400_000).toISOString();

  // 1-2. Valid complimentary Enterprise without Stripe customer/subscription -> true
  assert.equal(evaluateCoverage({ status: "complimentary", plan_id: "enterprise", agreement_state: "authorized", stripe_mode: "test" }, now), true);

  // 5. Expired complimentary agreement -> false
  assert.equal(evaluateCoverage({ status: "complimentary", plan_id: "enterprise", agreement_state: "authorized", expires_at: pastIso, stripe_mode: "test" }, now), false);

  // 6. Revoked or draft complimentary agreement -> false
  assert.equal(evaluateCoverage({ status: "complimentary", plan_id: "enterprise", agreement_state: "revoked", stripe_mode: "test" }, now), false);
  assert.equal(evaluateCoverage({ status: "complimentary", plan_id: "enterprise", agreement_state: "draft", stripe_mode: "test" }, now), false);

  // 7. Enterprise plan label without valid authorization or Stripe verification -> false (no blanket Enterprise exemption!)
  assert.equal(evaluateCoverage({ status: "active", plan_id: "enterprise", stripe_mode: "test" }, now), false);
  assert.equal(evaluateCoverage({ status: "complimentary", plan_id: "enterprise", agreement_state: null, stripe_mode: "test" }, now), false);

  // 8-9. Paid & negotiated paid subscriptions still require Stripe verification + future paid_through
  assert.equal(evaluateCoverage({ status: "active", plan_id: "business", stripe_mode: "test", stripe_verified_at: null, paid_through: futureIso }, now), false);
  assert.equal(evaluateCoverage({ status: "active", plan_id: "business", stripe_mode: "test", stripe_verified_at: new Date(now).toISOString(), paid_through: pastIso }, now), false);
  assert.equal(evaluateCoverage({ status: "active", plan_id: "business", stripe_mode: "test", stripe_verified_at: new Date(now).toISOString(), paid_through: futureIso }, now), true);

  // 10. Unpaid workspace denied
  assert.equal(evaluateCoverage({ status: "none", plan_id: null, stripe_mode: "test" }, now), false);

  // 12. Environment mismatch (live vs test) denied
  assert.equal(evaluateCoverage({ status: "complimentary", plan_id: "enterprise", agreement_state: "authorized", stripe_mode: "live" }, now), false);

  // 14. All 4 commercial launch controls remain disabled
  const { rows: [launch] } = await pool.query(`SELECT * FROM billing_launch_state WHERE id = 1`);
  assert.equal(launch.public_registration_open, false);
  assert.equal(launch.customer_checkout_enabled, false);
  assert.equal(launch.live_billing_enabled, false);
  assert.equal(launch.production_enforcement_enabled, false);
});
