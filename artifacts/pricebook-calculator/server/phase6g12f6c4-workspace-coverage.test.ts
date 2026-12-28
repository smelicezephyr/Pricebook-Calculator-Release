import test, { mock } from "node:test";
import { ReplitConnectors } from "@replit/connectors-sdk";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import session from "express-session";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { enforceWorkspaceSubscription, initializeBillingFoundation } from "./billingState";
import { pricingMode } from "./billingEnvironment";
import { attachWorkspace } from "./workspaceAuth";
import { requireWorkspaceContext, WORKSPACE_CONTEXT_EXEMPT } from "./workspaceContext";
import { registerInvitationAcceptance, registerInvitationEntry } from "./invitationRoutes";
import { registerBillingAdmin } from "./billingRoutes";
import { registerPlatformAdmin } from "./platformAdmin";
import { registerSalesInquiries } from "./salesInquiries";
import { registerPromotionalCampaignRoutes } from "./promotionalCampaigns";
import { registerStripeCatalogGovernance } from "./stripeCatalogGovernance";
import { registerNotificationRoutes, registerResendWebhookRoute } from "./notificationService";
import { registerWorkspaceTeam } from "./invitationRoutes";
import { registerNotificationPreferenceRoutes } from "./notificationPreferences";
import { registerCustomerBilling } from "./billingRoutes";
import { registerStripeBilling } from "./stripeBillingRoutes";
import { registerRoutes } from "./routes";
import { confirmQuote } from "./stripeBillingService";
import {
  hasWorkspaceChanged, observeSessionWorkspace, pageWorkspaceId, resetPageWorkspace, withWorkspaceContext,
} from "../client/src/lib/workspaceContext";

const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");

async function makeUser(name: string) {
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (name, email, clerk_user_id, role, push_permission) VALUES ($1, $2, $3, 'everyone', 'none') RETURNING id, name, email`,
    [name, `${name}-${randomUUID().slice(0, 8)}@example.invalid`, `user_${randomUUID().replaceAll("-", "")}`],
  );
  return u as { id: number; name: string; email: string };
}
type User = Awaited<ReturnType<typeof makeUser>>;

const join = (workspaceId: number, userId: number, role: "owner" | "admin" | "member", appRole: string | null = null, push: string | null = null) =>
  pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, $3, $4, $5)",
    [workspaceId, userId, role, appRole, push ?? "none"]);

async function makeWorkspace(name: string, margin: number) {
  const owner = await makeUser(`owner-${name}`);
  const { rows: [w] } = await pool.query(
    "INSERT INTO workspaces (owner_user_id, name, onboarding_status) VALUES ($1, $2, 'complete') RETURNING id", [owner.id, name]);
  await join(w.id, owner.id, "owner", "admin", "both");
  await pool.query(
    `INSERT INTO settings (workspace_id, user_id, additional_cost_policy, financing_recovery_policy, financing_reporting_policy, target_me_percent)
     VALUES ($1, $2, 'margin_inclusive', 'recover', 'include_in_cogs', $3)`, [w.id, owner.id, margin]);
  const tenantIds: number[] = [];
  for (const n of [1, 2]) {
    const { rows: [t] } = await pool.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret) VALUES ($1, $2, $3, $4, 'synthetic') RETURNING id`,
      [w.id, `${name} tenant ${n}`, `${w.id}0${n}`, `client-${name}-${n}`],
    );
    tenantIds.push(t.id);
  }
  const { rows: [location] } = await pool.query(
    "INSERT INTO locations (workspace_id, name, sales_tax_percent) VALUES ($1, $2, 5) RETURNING id", [w.id, `${name} location`]);
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'business', 'active', $2, now(), now() + interval '1 day', $3)`,
    [w.id, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 5 })],
  );
  const { rows: [quote] } = await pool.query(
    `INSERT INTO quotes (workspace_id, user_id, tenant_id, materials_cost, equipment_cost, calculated_price, calculated_gross_margin, calculated_estimated_labor, calculated_me_percent)
     VALUES ($1, $2, $3, 1, 1, 10, 50, 1, 20) RETURNING id`, [w.id, owner.id, tenantIds[0]]);
  return { id: w.id as number, name, owner, t: tenantIds, location: location.id as number, quote: quote.id as number };
}

/**
 * The workspace part of server/index.ts, with a real session shared by every "tab". Only sign-in is synthetic.
 * External providers are not reachable: fetch refuses anything but this server and records the attempt.
 */
async function scenario() {
  await initializeBillingFoundation();
  const a = await makeWorkspace("Alpha", 20), b = await makeWorkspace("Bravo", 30), c = await makeWorkspace("Charlie", 40);
  const consultant = await makeUser("consultant"), shared = await makeUser("shared");
  for (const w of [a, b, c]) await join(w.id, consultant.id, "admin", "admin", "both");
  await join(a.id, shared.id, "member", "manager", "reprice_only");
  await join(b.id, shared.id, "member", "user", "add_new_only");
  await join(c.id, shared.id, "admin", "admin", "both");
  for (const tenantId of [a.t[0], b.t[1]]) await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [shared.id, tenantId]);

  let actor: User = consultant;
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "synthetic", resave: false, saveUninitialized: true }));
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => true;
    req.user = { ...actor, appStatus: "active", platformRole: "none" };
    next();
  });
  app.use("/api", attachWorkspace);
  app.use("/api", requireWorkspaceContext);
  registerWorkspaceTeam(app);
  registerNotificationPreferenceRoutes(app);
  app.use("/api", enforceWorkspaceSubscription);
  registerCustomerBilling(app);
  registerStripeBilling(app, "customer");
  const server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const realFetch = globalThis.fetch;
  const external: string[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input?.url ?? input);
    if (url.startsWith(base)) return realFetch(input, init);
    external.push(url);
    throw new Error("external calls are blocked in this test");
  }) as typeof fetch;

  let cookie = "";
  /** `screen` is the workspace a tab was loaded for; the session may have moved since. */
  const send = async (method: string, url: string, screen: unknown, body?: object) => {
    const res = await realFetch(base + url, {
      method, redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", cookie, origin: base, ...(screen === undefined ? {} : { "X-Expected-Workspace": String(screen) }) },
      body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
    });
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
  };
  const switchTo = async (workspaceId: number) => {
    const { body } = await send("GET", "/api/billing/csrf", undefined);
    const res = await realFetch(`${base}/api/billing/workspaces/switch`, {
      method: "POST", headers: { "Content-Type": "application/json", cookie, origin: base, "X-Platform-CSRF": body.token },
      body: JSON.stringify({ workspaceId }),
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  };
  /** Everything a refused request must leave alone. */
  const snapshot = async () => {
    const tables = ["workspaces", "workspace_memberships", "workspace_invitations", "user_tenant_access", "tenants", "locations",
      "settings", "quotes", "push_history", "tenant_labor_rates", "workspace_tenant_drafts", "billing_workspace_subscriptions",
      "billing_operations", "notification_preferences", "platform_audit_logs", "billing_audit_logs"];
    const rows = await Promise.all(tables.map((t) => pool.query(`SELECT to_jsonb(x)::text v FROM ${t} x ORDER BY 1`)
      .then((r) => [t, r.rows.map((row) => row.v)] as const)));
    return Object.fromEntries(rows);
  };
  const close = async () => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { a, b, c, consultant, shared, app, send, switchTo, snapshot, external, close, as: (u: User) => { actor = u; } };
}

/** Workspace operations of the credential and tenant screens, aimed at workspace A's records. */
const credentialOperations = (w: { t: number[] }) => [
  ["PUT", "/api/workspace/servicetitan", { appKey: "stale-app-key", externalDataApplicationGuid: "stale-guid" }],
  ["PUT", "/api/onboarding/servicetitan", { appKey: "stale-app-key" }],
  ["POST", "/api/tenants", { name: "Stale tenant", tenantId: "999", clientId: "stale", clientSecret: "stale-secret", zipCode: "10001" }],
  ["PUT", `/api/tenants/${w.t[0]}`, { name: "Renamed", clientSecret: "stale-secret" }],
  ["DELETE", `/api/tenants/${w.t[0]}`, {}],
  ["POST", "/api/tenants/reorder", { orderedIds: [...w.t].reverse() }],
  ["POST", `/api/servicetitan/${w.t[0]}/test`, {}],
  ["PUT", "/api/onboarding/tenants/1", { name: "Draft" }],
  ["POST", "/api/onboarding/tenants/1/test-connection", {}],
  ["POST", "/api/onboarding/tenants/1/tax-lookup", { zipCode: "10001" }],
  ["POST", "/api/onboarding/tenants/1/tax-confirm", {}],
  ["POST", "/api/onboarding/tenants/1/tax-manual", { rate: 5 }],
  ["GET", "/api/tax-rate/10001", undefined],
] as Array<[string, string, object | undefined]>;

test("credential and tenant operations are refused from a stale tab, before anything happens", async () => {
  const s = await scenario();
  try {
    await s.switchTo(s.a.id);
    await s.switchTo(s.b.id); // the second tab
    const before = await s.snapshot();
    for (const [method, url, body] of credentialOperations(s.a)) {
      const stale = await s.send(method, url, s.a.id, body);
      assert.equal(stale.status, 409, `${method} ${url}`);
      assert.equal(stale.body.code, "workspace_context_changed", `${method} ${url}`);
      for (const bad of [undefined, "x", "0", `${s.b.id}.5`, `${s.a.id}, ${s.b.id}`]) {
        const res = await s.send(method, url, bad, body);
        assert.equal(res.body.code, "workspace_context_required", `${method} ${url} ${bad}`);
        assert.equal(res.status, 400);
      }
    }
    // Stating the current workspace twice over, one of them stale, is still refused.
    assert.equal((await s.send("PUT", `/api/tenants/${s.b.t[0]}`, s.b.id, { name: "x", expectedWorkspaceId: s.a.id })).status, 409);
    assert.deepEqual(await s.snapshot(), before);
    assert.deepEqual(s.external, []);

    // A tab that is current works, on its own workspace only, and a foreign tenant stays out of reach.
    // These are owner-only operations: the consultant administers Bravo but does not own it.
    assert.equal((await s.send("POST", "/api/tenants/reorder", s.b.id, { orderedIds: [...s.b.t].reverse() })).status, 403);
    s.as(s.b.owner);
    await s.switchTo(s.b.id);
    assert.equal((await s.send("POST", "/api/tenants/reorder", s.b.id, { orderedIds: [...s.b.t].reverse() })).status, 200);
    assert.equal((await s.send("PUT", `/api/tenants/${s.a.t[0]}`, s.b.id, { name: "Foreign" })).status, 404);
    assert.equal((await s.send("PUT", "/api/workspace/servicetitan", s.b.id, { appKey: "bravo-key" })).status < 500, true);
    const { rows } = await pool.query("SELECT id, service_titan_app_key_encrypted IS NOT NULL AS stored FROM workspaces WHERE id = ANY($1) ORDER BY id", [[s.a.id, s.c.id]]);
    assert.deepEqual(rows.map((r) => r.stored), [false, false]);
  } finally { await s.close(); }
});

test("the guard is mounted before every workspace route, and the browser states the page's workspace", async () => {
  const index = read("server/index.ts");
  const guard = index.indexOf('app.use("/api", requireWorkspaceContext);');
  assert.ok(guard > index.indexOf('app.use("/api", attachWorkspace);'));
  const registered = [...index.slice(guard).matchAll(/\b(register[A-Za-z]+)\(/g)].map((m) => m[1]);
  assert.deepEqual(registered.sort(), ["registerApiNotFoundHandler", "registerCustomerBilling", "registerNotificationPreferenceRoutes",
    "registerRoutes", "registerStripeBilling", "registerWorkspaceTeam"], "a new registration must be added to this test");

  const sent: Array<[string, string | null]> = [];
  resetPageWorkspace();
  const send = withWorkspaceContext((async (input: any, init?: RequestInit) => {
    sent.push([String(input), new Headers(init?.headers).get("X-Expected-Workspace")]);
    return new Response(JSON.stringify(String(input).includes("refused") ? { code: "workspace_context_changed" } : {}),
      { status: String(input).includes("refused") ? 409 : 200 });
  }) as typeof fetch, "https://app.example.invalid");
  await send("/api/auth/me");
  assert.equal(observeSessionWorkspace(7), true);
  assert.equal(pageWorkspaceId(), 7);
  await send("/api/quotes");
  await send("https://app.example.invalid/api/quotes");
  await send("https://elsewhere.example.invalid/api/quotes");
  await send("//elsewhere.example.invalid/api/x");
  assert.deepEqual(sent.map((s) => s[1]), [null, "7", "7", null, null]);
  assert.equal(hasWorkspaceChanged(), false);
  // The session moving on neither moves the page nor goes unnoticed.
  assert.equal(observeSessionWorkspace(8), false);
  assert.equal(pageWorkspaceId(), 7);
  assert.equal(hasWorkspaceChanged(), true);
  await send("/api/quotes");
  assert.equal(sent.at(-1)![1], "7");
  resetPageWorkspace();
  observeSessionWorkspace(7);
  await send("/api/refused");
  assert.equal(hasWorkspaceChanged(), true);
  resetPageWorkspace();
  assert.match(read("client/src/main.tsx"), /installWorkspaceContext\(\)/);
});

const billingOperations = [
  ["POST", "/api/billing/quote", { planId: "starter", interval: "monthly", additionalSeats: 0, additionalTenants: 0 }],
  ["POST", "/api/billing/confirm", { operationId: "00000000-0000-4000-8000-000000000001" }],
  ["POST", "/api/billing/subscription/cancel", { cancelAtPeriodEnd: true }],
  ["POST", "/api/billing/subscription/cancel", { cancelAtPeriodEnd: false }],
  ["POST", "/api/billing/portal", {}],
  ["POST", "/api/billing/checkout/expire", {}],
  ["POST", "/api/billing/reconcile", {}],
  ["POST", "/api/billing/preview", { enabled: true }],
  ["GET", "/api/billing/stripe", undefined],
] as Array<[string, string, object | undefined]>;

test("billing operations are refused from a stale tab before the provider or billing state is touched", async () => {
  const provider: string[] = [];
  const connections = mock.method(ReplitConnectors.prototype, "listConnections", async () => { provider.push("connections"); return []; });
  const proxy = mock.method(ReplitConnectors.prototype, "proxy", async (_c: string, url: string) => { provider.push(url); throw new Error("mocked"); });
  const s = await scenario();
  try {
    s.as(s.a.owner);
    await s.switchTo(s.a.id);
    await join(s.b.id, s.a.owner.id, "member", "user");
    await s.switchTo(s.b.id);
    const before = await s.snapshot();
    for (const [method, url, body] of billingOperations) {
      const res = await s.send(method, url, s.a.id, body);
      assert.equal(res.body.code, "workspace_context_changed", `${method} ${url}`);
      assert.equal((await s.send(method, url, undefined, body)).body.code, "workspace_context_required", url);
    }
    assert.deepEqual(await s.snapshot(), before);
    assert.deepEqual(provider, []);
    assert.deepEqual(s.external, []);
    // Being current is not enough: only the owner may act on a workspace's billing.
    assert.equal((await s.send("POST", "/api/billing/portal", s.b.id, {})).status, 403);

    // A confirmation stays bound to the workspace and person it was priced for.
    await pool.query("INSERT INTO billing_operations (id, workspace_id, kind, selection) VALUES ($1, $2, 'checkout', $3)",
      ["00000000-0000-4000-8000-000000000001", s.a.id, JSON.stringify({ actorId: s.a.owner.id })]);
    await assert.rejects(confirmQuote(s.b.id, s.a.owner.id, "00000000-0000-4000-8000-000000000001"), /does not belong/);
    await assert.rejects(confirmQuote(s.a.id, s.b.owner.id, "00000000-0000-4000-8000-000000000001"), /does not belong/);
    assert.deepEqual(provider, []);
  } finally {
    await s.close();
    connections.mock.restore();
    proxy.mock.restore();
  }
  assert.match(read("server/stripeBillingRoutes.ts"), /workspaceName:req\.workspace\.name/);
});

const teamOperations = (w: { t: number[] }, target: number) => [
  ["POST", "/api/workspace/invitations", { email: "stale-invite@example.invalid" }],
  ["POST", "/api/workspace/invitations/1/resend", {}],
  ["DELETE", "/api/workspace/invitations/1", {}],
  ["DELETE", `/api/workspace/members/${target}`, {}],
  ["PATCH", `/api/admin/users/${target}/role`, { role: "everyone" }],
  ["PATCH", `/api/admin/users/${target}/push-permission`, { pushPermission: "both" }],
  ["PUT", `/api/admin/users/${target}/tenants`, { tenantIds: [] }],
  ["DELETE", `/api/admin/users/${target}`, {}],
  ["GET", "/api/workspace/team", undefined],
  ["GET", "/api/admin/users", undefined],
  ["GET", `/api/reporting/team?tenantId=${w.t[0]}`, undefined],
] as Array<[string, string, object | undefined]>;

test("team operations are refused from a stale tab, and team reports show this workspace's effective access", async () => {
  const s = await scenario();
  try {
    await s.switchTo(s.a.id);
    await s.switchTo(s.b.id);
    const before = await s.snapshot();
    for (const [method, url, body] of teamOperations(s.a, s.shared.id)) {
      assert.equal((await s.send(method, url, s.a.id, body)).body.code, "workspace_context_changed", `${method} ${url}`);
      assert.equal((await s.send(method, url, undefined, body)).body.code, "workspace_context_required", `${method} ${url}`);
    }
    assert.deepEqual(await s.snapshot(), before);

    // The shared user holds a different role in each workspace; the account-wide one ("everyone") is never shown.
    const report = async (w: { id: number; t: number[] }, tenant = 0) => {
      await s.switchTo(w.id);
      const res = await s.send("GET", `/api/reporting/team?tenantId=${w.t[tenant]}`, w.id);
      assert.equal(res.status, 200);
      return res.body.find((m: any) => m.id === s.shared.id);
    };
    const pick = (m: any) => m && [m.role, m.pushPermission, m.tenantAccess];
    assert.deepEqual(pick(await report(s.a)), ["manager", "reprice_only", "assigned"]);
    assert.equal(await report(s.a, 1), undefined, "not assigned to this tenant");
    assert.deepEqual(pick(await report(s.b, 1)), ["user", "add_new_only", "assigned"]);
    assert.equal(await report(s.b, 0), undefined);
    assert.deepEqual(pick(await report(s.c)), ["admin", "both", "administrator"], "administrators have every tenant");
    assert.equal((await s.send("GET", `/api/reporting/team?tenantId=${s.a.t[0]}`, s.c.id)).status, 403);

    // Changing a role in one workspace leaves the others as they were.
    const memberships = async () => (await pool.query(
      "SELECT workspace_id, role, app_role, push_permission FROM workspace_memberships WHERE user_id = $1 ORDER BY workspace_id", [s.shared.id])).rows;
    const [, inB, inC] = await memberships();
    await s.switchTo(s.a.id);
    assert.equal((await s.send("PATCH", `/api/admin/users/${s.shared.id}/role`, s.a.id, { role: "everyone" })).status, 200);
    assert.deepEqual((await memberships()).slice(1), [inB, inC]);
    assert.deepEqual(pick(await report(s.a)), ["everyone", "none", "assigned"]);

    // Revoked and demoted: both take effect on the next request.
    await s.switchTo(s.a.id);
    await pool.query("UPDATE workspace_memberships SET role = 'member', app_role = 'user' WHERE workspace_id = $1 AND user_id = $2", [s.a.id, s.consultant.id]);
    assert.equal((await s.send("PATCH", `/api/admin/users/${s.shared.id}/role`, s.a.id, { role: "admin" })).status, 403);
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [s.a.id, s.consultant.id]);
    assert.equal((await s.send("GET", "/api/admin/users", s.a.id)).body.code, "workspace_access_changed");
    assert.equal((await s.send("GET", "/api/admin/users", s.a.id)).body.code, "workspace_context_changed");
    assert.deepEqual(s.external, []);
  } finally { await s.close(); }
});

const settingsInput = { targetMePercent: "55", grossMarginMinPercent: "10", commissionPercent: "9", laborBurdenPercent: "31", highestTechRate: "30" };
const quoteInput = (tenantId: number | null) => ({
  tenantId, title: "Calculated in another tab", materialsCost: "1", equipmentCost: "1", calculatedPrice: "10",
  calculatedGrossMargin: "50", calculatedEstimatedLabor: "1", calculatedMePercent: "20", laborHoursInput: "0",
});

const workOperations = (w: { t: number[]; location: number; quote: number }) => [
  ["PUT", "/api/settings", settingsInput],
  ["PUT", `/api/settings?tenantId=${w.t[0]}`, { ...settingsInput, highestTechRate: "77" }],
  ["PUT", `/api/tenants/${w.t[0]}/manual-tech-rate`, { manualTechRateFallback: 77 }],
  ["PUT", "/api/preferences/default-tenant", { defaultTenantId: null }],
  ["GET", `/api/servicetitan/${w.t[0]}/highest-tech-rate?refresh=true`, undefined],
  ["POST", "/api/servicetitan/prefetch-all-tech-rates", {}],
  ["POST", "/api/quotes", quoteInput(null)],
  ["POST", `/api/quotes/${w.quote}/duplicate`, {}],
  ["POST", `/api/quotes/${w.quote}/recalculate-preview`, {}],
  ["POST", `/api/quotes/${w.quote}/recalculate-save`, {}],
  ["DELETE", `/api/quotes/${w.quote}`, {}],
  ["DELETE", "/api/quotes", { confirmed: true, expectedQuoteCount: 1 }],
  ["POST", "/api/locations", { name: "Stale location", salesTaxPercent: "9" }],
  ["PUT", `/api/locations/${w.location}`, { salesTaxPercent: "9" }],
  ["DELETE", `/api/locations/${w.location}`, {}],
  ["GET", `/api/servicetitan/${w.t[0]}/categories`, undefined],
  ["GET", `/api/servicetitan/${w.t[0]}/services?categoryId=1`, undefined],
  ["GET", `/api/servicetitan/${w.t[0]}/gl-accounts`, undefined],
  ["POST", `/api/servicetitan/${w.t[0]}/services`, { name: "x" }],
  ["PATCH", `/api/servicetitan/${w.t[0]}/services/1`, { price: 1 }],
  ["POST", `/api/servicetitan/${w.t[0]}/services/1/image`, {}],
  ["POST", `/api/servicetitan/${w.t[0]}/push`, { categoryIds: [1] }],
  ["POST", `/api/servicetitan/${w.t[0]}/push-repair`, { categoryIds: [1] }],
  ["POST", `/api/servicetitan/${w.t[0]}/push/cancel`, {}],
  ["GET", `/api/servicetitan/${w.t[0]}/push/progress`, undefined],
  ["POST", "/api/push-history", { tenantId: w.t[0] }],
  ["PATCH", "/api/push-history/1", { status: "cancelled" }],
  ["DELETE", "/api/push-history/1", {}],
  ["POST", "/api/push-history/1/cancel-queued", {}],
  ["POST", "/api/push-history/1/revert", {}],
  ["POST", "/api/push-history/1/retry", {}],
] as Array<[string, string, object | undefined]>;

test("pricing, quote, location and push operations are refused from a stale tab; current tabs stay in their workspace", async () => {
  const s = await scenario();
  try {
    await s.switchTo(s.a.id);
    await s.switchTo(s.b.id);
    const before = await s.snapshot();
    for (const [method, url, body] of workOperations(s.a)) {
      assert.equal((await s.send(method, url, s.a.id, body)).body.code, "workspace_context_changed", `${method} ${url}`);
      assert.equal((await s.send(method, url, undefined, body)).body.code, "workspace_context_required", `${method} ${url}`);
    }
    // The progress stream cannot set a header, so it states the workspace in its address.
    assert.equal((await s.send("GET", `/api/servicetitan/${s.a.t[0]}/push/progress?expectedWorkspaceId=${s.a.id}`, undefined)).status, 409);
    assert.deepEqual(await s.snapshot(), before);
    assert.deepEqual(s.external, []);

    // A current tab cannot reference another workspace's records.
    for (const [method, url, body] of [
      ["PUT", "/api/settings", { ...settingsInput, defaultTenantId: s.a.t[0] }],
      ["PUT", `/api/tenants/${s.a.t[0]}/manual-tech-rate`, { manualTechRateFallback: 5 }],
      ["PUT", "/api/preferences/default-tenant", { defaultTenantId: s.a.t[0] }],
      ["POST", "/api/quotes", quoteInput(s.a.t[0])],
      ["POST", `/api/quotes/${s.a.quote}/duplicate`, {}],
      ["POST", `/api/quotes/${s.a.quote}/recalculate-save`, {}],
      ["DELETE", `/api/quotes/${s.a.quote}`, {}],
      ["PUT", `/api/locations/${s.a.location}`, { salesTaxPercent: "9" }],
      ["GET", `/api/servicetitan/${s.a.t[0]}/categories`, undefined],
      ["POST", `/api/servicetitan/${s.a.t[0]}/push`, { categoryIds: [1], targetMePercent: 23 }],
    ] as Array<[string, string, object | undefined]>) {
      const res = await s.send(method, url, s.b.id, body);
      assert.ok([403, 404].includes(res.status), `${method} ${url} answered ${res.status} ${JSON.stringify(res.body)}`);
    }
    assert.deepEqual(await s.snapshot(), before);
    assert.deepEqual(s.external, []);

    // Simultaneous current work in the selected workspace changes only that workspace. Locations are owner-only.
    s.as(s.b.owner);
    const results = await Promise.all([
      s.send("PUT", "/api/settings", s.b.id, settingsInput),
      s.send("POST", "/api/quotes", s.b.id, quoteInput(s.b.t[0])),
      s.send("POST", `/api/quotes/${s.b.quote}/duplicate`, s.b.id, {}),
      s.send("POST", "/api/locations", s.b.id, { name: "New", salesTaxPercent: "4" }),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 201, 201, 201]);
    const after = await s.snapshot();
    for (const w of [s.a, s.c]) {
      for (const table of ["settings", "quotes", "locations", "tenants"]) {
        const only = (rows: string[]) => rows.filter((row) => JSON.parse(row).workspace_id === w.id);
        assert.deepEqual(only(after[table]), only(before[table]), `${w.name} ${table}`);
      }
    }
  } finally { await s.close(); }
});

const onboardingOperations = [
  ["GET", "/api/onboarding", undefined],
  ["PATCH", "/api/onboarding/progress", { name: "Stale name", onboardingStep: 2 }],
  ["PUT", "/api/onboarding/servicetitan", { appKey: "stale" }],
  ["PUT", "/api/onboarding/tenants/1", { name: "Stale" }],
  ["POST", "/api/onboarding/tenants/1/test-connection", {}],
  ["POST", "/api/onboarding/tenants/1/tax-lookup", {}],
  ["POST", "/api/onboarding/tenants/1/tax-confirm", {}],
  ["POST", "/api/onboarding/tenants/1/tax-manual", {}],
  ["POST", "/api/onboarding/complete", {}],
] as Array<[string, string, object | undefined]>;

test("onboarding steps stay with the workspace they were started in", async () => {
  const s = await scenario();
  try {
    const owner = await makeUser("founder");
    const [d, e] = await Promise.all(["Delta", "Echo"].map(async (name) => {
      const { rows: [w] } = await pool.query("INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id", [owner.id, name]);
      await join(w.id, owner.id, "owner", "admin", "both");
      await pool.query(
        `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
         VALUES ($1, 'business', 'active', $2, now(), now() + interval '1 day', $3)`,
        [w.id, pricingMode(), JSON.stringify({ includedSeats: 5, includedTenants: 2 })]);
      return w.id as number;
    }));
    s.as(owner);
    await s.switchTo(d);
    await s.switchTo(e);
    const before = await s.snapshot();
    for (const [method, url, body] of onboardingOperations) {
      assert.equal((await s.send(method, url, d, body)).body.code, "workspace_context_changed", `${method} ${url}`);
      assert.equal((await s.send(method, url, undefined, body)).body.code, "workspace_context_required", `${method} ${url}`);
    }
    assert.deepEqual(await s.snapshot(), before);
    assert.equal((await s.send("PATCH", "/api/onboarding/progress", e, { name: "Echo renamed" })).status, 200);
    const { rows } = await pool.query("SELECT name FROM workspaces WHERE id = ANY($1) ORDER BY id", [[d, e].sort((x, y) => x - y)]);
    assert.deepEqual(rows.map((r) => r.name).sort(), ["Delta", "Echo renamed"]);
    // Switching never requires the current workspace to match the destination, and creating one needs no context.
    await s.switchTo(s.a.id).catch(() => {});
    await s.switchTo(d);
    assert.equal((await s.send("GET", "/api/auth/me", e)).body.workspace.id, d, "how a stale page learns of the change");
    assert.deepEqual(s.external, []);
  } finally { await s.close(); }
});

// ── Route inventory ────────────────────────────────────────────────────────────

interface RouteEntry { method: string; path: string; beforeGuard: boolean }

/** Mounted routers, shortest first: a router matches its own mount path and nothing shorter. */
const MOUNTS = ["/api/billing", "/api/platform-admin", "/api/platform-admin/billing"];

function routesOf(app: express.Express): RouteEntry[] {
  const found: RouteEntry[] = [];
  let beforeGuard = true;
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.handle === requireWorkspaceContext) beforeGuard = false;
      if (layer.route) {
        for (const route of [layer.route.path].flat()) {
          for (const method of Object.keys(layer.route.methods)) {
            found.push({ method: method.toUpperCase(), path: `${prefix}${prefix && route === "/" ? "" : route}`, beforeGuard });
          }
        }
      } else if (layer.handle?.stack) {
        const mount = MOUNTS.find((candidate) => layer.match(candidate));
        assert.ok(mount, "a router is mounted at a path this inventory does not know");
        walk(layer.handle.stack, mount);
      }
    }
  };
  walk((app as any).router.stack, "");
  return found;
}

/** Reads that can call a provider or write (cache refresh, defaults); they need the context like any change. */
const ACTIVE_READS = /\/(categories|services|gl-accounts|highest-tech-rate|tax-rate|calculate-debug|service-debug|material-debug|debug)(\/|$)|^\/api\/(settings|billing\/stripe|billing)$/;

function classify(route: RouteEntry): string {
  const relative = route.path.replace(/^\/api/, "").replace(/:[A-Za-z]+/g, "1");
  if (route.beforeGuard) {
    if (route.path.startsWith("/api/platform-admin/")) return "Platform-level action";
    if (route.path.startsWith("/api/webhooks/") || route.path === "/api/stripe/webhook") return "Provider action, authenticated by signature";
    if (route.path.startsWith("/api/invitations/")) return "Exempt: the invitation itself names the destination workspace";
    if (route.path.startsWith("/api/public/") || route.path === "/api/launch-status") return "Exempt: public, no workspace data";
    return "UNRESOLVED";
  }
  if (!route.path.startsWith("/api/")) return "Exempt: sign-in, sign-out or health; no workspace data";
  const exempt = WORKSPACE_CONTEXT_EXEMPT.find((e) => (e.method === "*" || e.method === route.method) && e.path.test(relative));
  if (exempt) return `Exempt: ${exempt.reason}`;
  return /:(?!zip)[A-Za-z]+/.test(route.path) ? "Expected context and resource ownership" : "Expected context";
}

test("every workspace route refuses a request that does not state the current workspace", async () => {
  const s = await scenario();
  try {
    const workspaceRoutes = routesOf(s.app).filter((r) => classify(r).startsWith("Expected context"));
    assert.ok(workspaceRoutes.length > 90, `only ${workspaceRoutes.length} routes found`);
    await s.switchTo(s.a.id);
    const before = await s.snapshot();
    for (const route of workspaceRoutes) {
      const url = route.path.replace(/:[A-Za-z]+/g, "1");
      const missing = await s.send(route.method, url, undefined, {});
      assert.deepEqual([missing.status, missing.body?.code], [400, "workspace_context_required"], `${route.method} ${route.path}`);
      const stale = await s.send(route.method, url, s.b.id, {});
      assert.deepEqual([stale.status, stale.body?.code], [409, "workspace_context_changed"], `${route.method} ${route.path}`);
    }
    assert.deepEqual(await s.snapshot(), before);
    assert.deepEqual(s.external, []);

    // The same registrations as server/index.ts, to list every route of the application.
    const app = express();
    app.post("/api/stripe/webhook", (_req, res) => { res.end(); });
    registerResendWebhookRoute(app);
    app.get("/api/launch-status", (_req, res) => { res.end(); });
    registerInvitationEntry(app);
    registerInvitationAcceptance(app);
    registerBillingAdmin(app);
    registerStripeBilling(app, "admin");
    registerPlatformAdmin(app);
    registerSalesInquiries(app);
    registerPromotionalCampaignRoutes(app);
    registerStripeCatalogGovernance(app);
    registerNotificationRoutes(app);
    app.use("/api", attachWorkspace);
    app.use("/api", requireWorkspaceContext);
    registerWorkspaceTeam(app);
    registerNotificationPreferenceRoutes(app);
    registerCustomerBilling(app);
    registerStripeBilling(app, "customer");
    await registerRoutes(createServer(app), app);

    const lines = [...new Set(routesOf(app).map((r) => {
      const kind = classify(r);
      const note = kind.startsWith("Expected context") && r.method === "GET" && ACTIVE_READS.test(r.path) ? " (read that can call a provider or write)" : "";
      return `| ${r.method} | \`${r.path}\` | ${kind}${note} |`;
    }))].sort((x, y) => x.split("|")[2].localeCompare(y.split("|")[2], "en") || x.localeCompare(y, "en"));
    assert.deepEqual(lines.filter((l) => l.includes("UNRESOLVED")), []);
    const inventory = `# Workspace route inventory

Generated by \`server/phase6g12f6c4-workspace-coverage.test.ts\`, which fails when this file no longer matches the routes.

- **Expected context**: the request must state the workspace its page was loaded for. Membership, role, permission and plan checks still apply.
- **and resource ownership**: the route also names a record, which its handler checks against the session's workspace.

No route's workspace protection is unresolved. This says nothing about other permission rules; for example,
\`PATCH /api/push-history/:id\` still accepts more fields than the screen sends from anyone allowed to push.

| Method | Route | Protection |
| --- | --- | --- |
${lines.join("\n")}
`;
    const committed = fs.existsSync("docs/workspace-route-inventory.md") ? read("docs/workspace-route-inventory.md") : "";
    if (committed !== inventory) fs.writeFileSync("/tmp/workspace-route-inventory.md", inventory);
    assert.equal(committed === inventory, true, "docs/workspace-route-inventory.md is out of date; see /tmp/workspace-route-inventory.md");
  } finally { await s.close(); }
});
