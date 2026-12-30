import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import session from "express-session";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { pool } from "./db";
import { enforceWorkspaceSubscription, initializeBillingFoundation } from "./billingState";
import { pricingMode } from "./billingEnvironment";
import { encryptCredential } from "./credentialEncryption";
import { attachWorkspace } from "./workspaceAuth";
import { requireWorkspaceContext } from "./workspaceContext";
import { registerCustomerBilling } from "./billingRoutes";
import { registerRoutes } from "./routes";
import { ServiceTitanAPI } from "./servicetitan";
import { pushQueue } from "./pushQueue";
import { heldOperations } from "./pushHistorySafeguards";
import { confirmQuote } from "./stripeBillingService";
import { checkoutReturnQuery, isForOtherWorkspace, readCheckoutReturn } from "../client/src/lib/checkoutReturn";

async function makeUser(name: string) {
  const { rows: [u] } = await pool.query(
    "INSERT INTO users (name, email, clerk_user_id, role, push_permission) VALUES ($1, $2, $3, 'everyone', 'none') RETURNING id, name",
    [name, `${name}-${randomUUID().slice(0, 8)}@example.invalid`, `user_${randomUUID().replaceAll("-", "")}`]);
  return u as { id: number; name: string };
}

async function makeWorkspace(name: string, ownerId: number) {
  const { rows: [w] } = await pool.query(
    "INSERT INTO workspaces (owner_user_id, name, onboarding_status, service_titan_app_key_encrypted) VALUES ($1, $2, 'complete', $3) RETURNING id",
    [ownerId, name, encryptCredential("synthetic-app-key")]);
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, 'owner', 'admin', 'both')", [w.id, ownerId]);
  const { rows: [t] } = await pool.query(
    "INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret_encrypted, client_secret) VALUES ($1, $2, $3, 'synthetic', $4, '') RETURNING id",
    [w.id, `${name} tenant`, `${w.id}01`, encryptCredential("synthetic-secret")]);
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'business', 'active', $2, now(), now() + interval '1 day', $3)`,
    [w.id, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 5 })]);
  return { id: w.id as number, tenant: t.id as number };
}

/** A real session and the real route stack; only sign-in and ServiceTitan are synthetic. */
async function scenario() {
  await initializeBillingFoundation();
  const owner = await makeUser("owner");
  const a = await makeWorkspace("Alpha", owner.id), b = await makeWorkspace("Bravo", owner.id);
  const member = await makeUser("member");
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, 'member', 'user', 'add_new_only')", [a.id, member.id]);
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [member.id, a.tenant]);

  let actor = member;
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
  app.use("/api", enforceWorkspaceSubscription);
  registerCustomerBilling(app);
  const server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const created: any[] = [];
  let nextId = 500;
  let serviceTitanError: Error | null = null;
  const create = mock.method(ServiceTitanAPI.prototype, "createService", async (data: any) => {
    created.push(data);
    if (serviceTitanError) throw serviceTitanError;
    return { id: nextId++, code: data.code };
  });
  // Jobs are queued but never run here.
  const drain = mock.method(pushQueue, "triggerDrain", async () => {});

  let cookie = "";
  const send = async (method: string, url: string, screen: number | undefined, body?: object) => {
    const res = await fetch(base + url, {
      method, signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", cookie, origin: base, ...(screen === undefined ? {} : { "X-Expected-Workspace": String(screen) }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
  };
  const switchTo = async (workspaceId: number) => {
    const { body } = await send("GET", "/api/billing/csrf", undefined);
    const res = await fetch(`${base}/api/billing/workspaces/switch`, {
      method: "POST", headers: { "Content-Type": "application/json", cookie, origin: base, "X-Platform-CSRF": body.token },
      body: JSON.stringify({ workspaceId }),
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  };
  const history = async () => (await pool.query("SELECT * FROM push_history WHERE workspace_id = ANY($1) ORDER BY id", [[a.id, b.id]])).rows;
  const close = async () => {
    create.mock.restore();
    drain.mock.restore();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  await switchTo(a.id);
  return { a, b, owner, member, created, send, switchTo, history, close, as: (u: typeof owner) => { actor = u; },
    failServiceTitan: (error: Error | null) => { serviceTitanError = error; } };
}

const snapshot = {
  pushType: "new_system", targetMePercent: "22", salesTaxPercent: "6.35", laborMode: "percent", laborHourlyRate: "125", laborPercent: "7",
  laborBurdenPercent: "20", commissionPercent: "", commissionBurdenPercent: "20", financingFeePercent: "6", roundUp: true,
};
const task = (history: object | undefined = snapshot) => ({
  code: `T-${randomUUID().slice(0, 8)}`, displayName: "Task", description: "Description", price: 150, hours: 3, history,
});
const forged = {
  status: "pending", pushType: "update", categoryIds: "[1]", targetMePercent: "1", salesTaxPercent: "0", laborMode: "percent",
  laborHourlyRate: "1", laborPercent: "1", laborBurdenPercent: "0", commissionPercent: "0", commissionBurdenPercent: "0",
  financingFeePercent: "0", originalValues: '[{"serviceId":1,"originalPrice":0}]', jobParams: "{}", updatedCount: 999,
};

test("clients cannot write or rewrite push history", async () => {
  const s = await scenario();
  try {
    const url = `/api/servicetitan/${s.a.tenant}/services`;
    assert.equal((await s.send("POST", url, s.a.id, task())).status, 201);
    const [record] = await s.history();

    for (const actor of [s.member, s.owner]) {
      s.as(actor);
      assert.equal((await s.send("POST", "/api/push-history", s.a.id, { ...forged, tenantId: s.a.tenant })).status, 404);
      assert.equal((await s.send("PATCH", `/api/push-history/${record.id}`, s.a.id, forged)).status, 404);
    }
    assert.deepEqual(await s.history(), [record]);
    assert.equal(await pushQueue.claimNextJob("test"), null, "nothing a client sent can be picked up by the worker");

    // A bulk push always makes its own record; naming an existing one does not reopen it.
    s.as(s.owner);
    const push = await s.send("POST", `/api/servicetitan/${s.a.tenant}/push`, s.a.id, { categoryIds: [1], targetMePercent: 20, historyId: record.id });
    assert.ok([200, 202].includes(push.status), JSON.stringify(push.body));
    assert.notEqual(push.body.historyId, record.id);
    const rows = await s.history();
    assert.deepEqual(rows[0], record);
    assert.deepEqual([rows.length, rows[1].status, rows[1].push_type, rows[1].workspace_id], [2, "pending", "update", s.a.id]);

    // Queued work is still cancelled, and finished bulk pushes still retried, through their own routes.
    assert.equal((await s.send("POST", `/api/push-history/${rows[1].id}/cancel-queued`, s.a.id, {})).status, 200);
    // Retry is held by the application (1A.8A.1); released below so the route's own protections stay covered.
    assert.equal((await s.send("POST", `/api/push-history/${rows[1].id}/retry`, s.a.id, {})).status, 409);
    heldOperations.retry = false;
    const retry = await s.send("POST", `/api/push-history/${rows[1].id}/retry`, s.a.id, {});
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    // A single new task has nothing to run again, and must not produce a record saying it was created twice.
    const before = await s.history();
    assert.equal((await s.send("POST", `/api/push-history/${record.id}/retry`, s.a.id, {})).status, 400);
    assert.deepEqual(await s.history(), before);
  } finally { heldOperations.retry = true; await s.close(); }
});

test("the server records each created task once, with its own fields", async () => {
  const s = await scenario();
  try {
    const url = `/api/servicetitan/${s.a.tenant}/services`;
    const res = await s.send("POST", url, s.a.id, task());
    assert.equal(res.status, 201);
    assert.equal(res.body.historyRecorded, true);
    assert.equal((await s.send("POST", url, s.a.id, task({ ...snapshot, pushType: "new_repair" }))).status, 201);
    const rows = await s.history();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.push_type), ["new_system", "new_repair"]);
    const [r] = rows;
    assert.deepEqual(
      [r.workspace_id, r.tenant_id, r.status, r.processed_count, r.updated_count, r.pushed_by_user_id, r.pushed_by_name, r.category_ids, r.original_values],
      [s.a.id, s.a.tenant, "completed", 1, 1, s.member.id, "member", "[]", null]);
    assert.deepEqual([r.target_me_percent, r.commission_percent, r.labor_hours, r.round_up], ["22", "0", "3", true]);
    assert.ok(r.completed_at);
    assert.equal(s.created[0].history, undefined, "the snapshot is not sent to ServiceTitan");

    // Refused requests reach neither ServiceTitan nor history.
    const calls = s.created.length;
    for (const history of [undefined, { ...snapshot, status: "pending" }, { ...snapshot, pushType: "update" }, { ...snapshot, targetMePercent: "abc" }]) {
      assert.equal((await s.send("POST", url, s.a.id, { ...task(), history })).status, 400, JSON.stringify(history));
    }
    await s.switchTo(s.a.id);
    s.as(s.owner);
    await s.switchTo(s.b.id);
    const stale = await s.send("POST", url, s.a.id, task());
    assert.deepEqual([stale.status, stale.body.code], [409, "workspace_context_changed"]);
    assert.equal((await s.send("POST", url, s.b.id, task())).status, 404, "another workspace's tenant");
    await s.switchTo(s.a.id);
    s.as(s.member);
    await pool.query("UPDATE workspace_memberships SET push_permission = 'reprice_only' WHERE workspace_id = $1 AND user_id = $2", [s.a.id, s.member.id]);
    assert.equal((await s.send("POST", url, s.a.id, task())).status, 403);
    assert.equal(s.created.length, calls);
    assert.equal((await s.history()).length, 2);

    // ServiceTitan refusing the task records nothing.
    s.as(s.owner);
    // notApplied is how the real client marks a rejection; without it the outcome is reported as unconfirmed.
    s.failServiceTitan(Object.assign(new Error("Code already exists"), { notApplied: true }));
    assert.equal((await s.send("POST", url, s.a.id, task())).status, 500);
    assert.equal((await s.history()).length, 2);
  } finally { await s.close(); }
});

test("a created task is reported as created when local record keeping fails, and is not sent again", async () => {
  const s = await scenario();
  const failing = (table: string) => pool.query(`
    CREATE OR REPLACE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic write failure'; END $$;
    CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_write();`);
  try {
    s.as(s.owner);
    const url = `/api/servicetitan/${s.a.tenant}/services`;
    await failing("push_history");
    const res = await s.send("POST", url, s.a.id, task());
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.historyRecorded, false);
    assert.equal(res.body.id, 500);
    assert.equal(s.created.length, 1);
    assert.equal((await s.history()).length, 0);
    await pool.query("DROP TRIGGER refuse_write ON push_history");

    // The tenant was released, so later work is not blocked, and nothing replays the first task.
    const next = await s.send("POST", url, s.a.id, task());
    assert.equal(next.body.historyRecorded, true, JSON.stringify(next.body));
    assert.equal(s.created.length, 2);
    assert.equal((await s.history()).length, 1);

    // Other bookkeeping failing after creation is still a success. Capacity is reserved before ServiceTitan is
    // called, so only the later step that marks the new item active is made to fail.
    await pool.query(`CREATE OR REPLACE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.external_service_id NOT LIKE 'pending-create:%' THEN RAISE EXCEPTION 'synthetic write failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON managed_pricebook_items FOR EACH ROW EXECUTE FUNCTION refuse_write();`);
    const tracked = await s.send("POST", url, s.a.id, task());
    assert.deepEqual([tracked.status, s.created.length], [201, 3], JSON.stringify(tracked.body));
    await pool.query("DROP TRIGGER refuse_write ON managed_pricebook_items");
  } finally { await s.close(); }
});

test("checkout returns name their workspace, and only that workspace accepts them", async () => {
  const sessions: URLSearchParams[] = [];
  const json = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const connections = mock.method(ReplitConnectors.prototype, "listConnections", async () => [{ id: "dev_fixture", environment: "development" }] as any);
  const proxy = mock.method(ReplitConnectors.prototype, "proxy", async (_name: string, path: string, options: any) => {
    if (path.startsWith("/v1/balance")) return json({ livemode: false });
    if (path.startsWith("/v1/subscriptions")) return json({ object: "list", data: [], has_more: false, url: "/v1/subscriptions" });
    if (path === "/v1/checkout/sessions") {
      sessions.push(new URLSearchParams(String(options.body)));
      return json({ id: "cs_synthetic", livemode: false, url: "https://checkout.example.invalid/c" });
    }
    throw new Error(`unexpected provider path ${path}`);
  });
  const domains = process.env.REPLIT_DOMAINS;
  process.env.REPLIT_DOMAINS = "app.example.invalid";
  const s = await scenario();
  try {
    await pool.query("UPDATE billing_workspace_subscriptions SET stripe_customer_id = 'cus_synthetic', status = 'canceled' WHERE workspace_id = $1", [s.a.id]);
    const operationId = randomUUID();
    await pool.query("INSERT INTO billing_operations (id, workspace_id, kind, selection) VALUES ($1, $2, 'checkout', $3)", [operationId, s.a.id, JSON.stringify({
      actorId: s.owner.id, selection: { planId: "business", interval: "monthly", additionalSeats: 0, additionalTenants: 0 },
      terms: { key: "version:synthetic", pricing: { includedSeats: 50, includedTenants: 5 } }, lines: [{ price: "price_synthetic", quantity: 1 }],
    })]);
    await confirmQuote(s.a.id, s.owner.id, operationId);
    assert.equal(sessions.length, 1);
    for (const [field, outcome] of [["success_url", "returned"], ["cancel_url", "canceled"]] as const) {
      const url = new URL(sessions[0].get(field)!);
      const result = readCheckoutReturn(url.search)!;
      assert.deepEqual([url.host, url.pathname], ["app.example.invalid", "/subscription"]);
      assert.deepEqual(result, { outcome, workspaceId: s.a.id });
      assert.equal(isForOtherWorkspace(result, s.a.id), false);
      assert.equal(isForOtherWorkspace(result, s.b.id), true);
      assert.deepEqual(readCheckoutReturn(checkoutReturnQuery(result)), result);
    }
    for (const search of ["?checkout=returned", "?checkout=returned&workspace=abc", "?checkout=canceled&workspace=-1"]) {
      assert.equal(isForOtherWorkspace(readCheckoutReturn(search), s.a.id), true, search);
    }
    assert.equal(isForOtherWorkspace(readCheckoutReturn(""), s.a.id), false);
    // Naming a workspace in the address changes nothing: the session still decides, and a page opened for A is refused in B.
    s.as(s.owner);
    await s.switchTo(s.b.id);
    const stale = await s.send("POST", "/api/billing/portal", s.a.id, {});
    assert.deepEqual([stale.status, stale.body.code], [409, "workspace_context_changed"]);
  } finally {
    await s.close();
    connections.mock.restore();
    proxy.mock.restore();
    if (domains === undefined) delete process.env.REPLIT_DOMAINS; else process.env.REPLIT_DOMAINS = domains;
  }
});
