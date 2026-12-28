import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { pricingMode } from "./billingEnvironment";
import { attachWorkspace } from "./workspaceAuth";
import { registerRoutes } from "./routes";
import { storage } from "./storage";
import { workspaceMembers } from "./workspaceMembers";
import { replaceWorkspaceTenantAccess } from "./workspaceAdminActions";

async function makeUser(name: string) {
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (name, email, clerk_user_id, role) VALUES ($1, $2, $3, 'user') RETURNING id, name, email`,
    [name, `${name}-${randomUUID().slice(0, 8)}@example.invalid`, `user_${randomUUID().replaceAll("-", "")}`],
  );
  return u as { id: number; name: string; email: string };
}
type User = Awaited<ReturnType<typeof makeUser>>;

const join = (workspaceId: number, userId: number, role: "owner" | "admin" | "member", appRole: string | null = null) =>
  pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role) VALUES ($1, $2, $3, $4)", [workspaceId, userId, role, appRole]);

async function makeWorkspace(name: string) {
  const owner = await makeUser(`owner-${name}`);
  const { rows: [w] } = await pool.query("INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id", [owner.id, name]);
  await join(w.id, owner.id, "owner");
  const tenantIds: number[] = [];
  for (const n of [1, 2]) {
    const { rows: [t] } = await pool.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret) VALUES ($1, $2, $3, 'synthetic', 'synthetic') RETURNING id`,
      [w.id, `${name} tenant ${n}`, `${w.id}${n}`],
    );
    tenantIds.push(t.id);
  }
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'business', 'active', $2, now(), now() + interval '1 day', $3)`,
    [w.id, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 5 })],
  );
  return { id: w.id as number, name, owner, t: tenantIds };
}

const addQuote = (workspaceId: number, userId: number) => pool.query(
  `INSERT INTO quotes (workspace_id, user_id, materials_cost, equipment_cost, calculated_price, calculated_gross_margin, calculated_estimated_labor, calculated_me_percent)
   VALUES ($1, $2, 1, 1, 10, 50, 1, 20) RETURNING id`,
  [workspaceId, userId],
).then((r) => r.rows[0].id as number);

/** Three workspaces, a consultant across them, and one user with a different role in each. */
async function scenario() {
  await initializeBillingFoundation();
  const a = await makeWorkspace("Alpha"), b = await makeWorkspace("Bravo"), c = await makeWorkspace("Charlie");
  const consultant = await makeUser("consultant"), shared = await makeUser("shared");
  for (const w of [a, b, c]) await join(w.id, consultant.id, "admin");
  await join(a.id, shared.id, "member", "user");
  await join(b.id, shared.id, "member", "manager");
  await join(c.id, shared.id, "admin");
  for (const tenantId of [a.t[0], b.t[0], b.t[1], c.t[1]]) {
    await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [shared.id, tenantId]);
  }
  for (const w of [a, b, c]) for (const user of [w.owner, shared]) await addQuote(w.id, user.id);

  const actors = new Map<string, User>([consultant, shared, a.owner, b.owner, c.owner].map((u) => [String(u.id), u]));
  const app = express();
  app.use(express.json());
  // Sign-in and the selected workspace are synthetic; membership and roles are resolved by the real middleware.
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => true;
    req.user = { ...actors.get(req.get("x-actor"))!, appStatus: "active", platformRole: "none" };
    req.session = { activeWorkspaceId: Number(req.get("x-workspace")) };
    next();
  });
  app.use("/api", attachWorkspace);
  const server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const as = (user: User, workspaceId: number) => async (method: string, url: string, body?: object) => {
    const res = await fetch(base + url, {
      method,
      headers: { "Content-Type": "application/json", "x-actor": String(user.id), "x-workspace": String(workspaceId) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };
  const access = async (userId: number) => (await pool.query(
    "SELECT tenant_id FROM user_tenant_access WHERE user_id = $1 ORDER BY tenant_id", [userId])).rows.map((r) => r.tenant_id as number);
  const quoteCounts = async () => Promise.all([a, b, c].map(async (w) =>
    (await pool.query("SELECT count(*)::int n FROM quotes WHERE workspace_id = $1", [w.id])).rows[0].n as number));
  const close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return { a, b, c, consultant, shared, as, access, quoteCounts, close };
}

test("saving tenant access in one workspace leaves the other workspaces alone", async () => {
  const s = await scenario();
  try {
    const res = await s.as(s.consultant, s.a.id)("PUT", `/api/admin/users/${s.shared.id}/tenants`, { tenantIds: [s.a.t[1]], expectedWorkspaceId: s.a.id });
    assert.equal(res.status, 200);
    assert.deepEqual(await s.access(s.shared.id), [s.a.t[1], s.b.t[0], s.b.t[1], s.c.t[1]]);
  } finally { await s.close(); }
});

test("tenant access reads return only the active workspace", async () => {
  const s = await scenario();
  try {
    const { body } = await s.as(s.consultant, s.a.id)("GET", `/api/admin/users/${s.shared.id}/tenants`);
    assert.deepEqual(Array.isArray(body) ? body : body.tenantIds, [s.a.t[0]]);
  } finally { await s.close(); }
});

test("a tab still showing workspace A cannot clear workspace B's quotes", async () => {
  const s = await scenario();
  try {
    for (const url of ["/api/quotes", "/api/admin/clear-history"]) {
      const res = await s.as(s.consultant, s.b.id)("DELETE", url, { expectedWorkspaceId: s.a.id, expectedQuoteCount: 2, confirmed: true });
      assert.deepEqual(await s.quoteCounts(), [2, 2, 2], `${url} must delete nothing`);
      assert.equal(res.status, 409);
    }
  } finally { await s.close(); }
});

const auditRows = async (action: string, workspaceId: number) => (await pool.query(
  "SELECT actor_user_id, workspace_id, target_user_id, details FROM platform_audit_logs WHERE action = $1 AND workspace_id = $2 ORDER BY id",
  [action, workspaceId])).rows;

/** Makes the audit write of one action fail, after the data change in the same transaction has already run. */
async function failingAudit(action: string, run: () => Promise<void>) {
  await pool.query(`CREATE FUNCTION synthetic_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$;
    CREATE TRIGGER synthetic_audit_failure BEFORE INSERT ON platform_audit_logs FOR EACH ROW WHEN (NEW.action = '${action}')
    EXECUTE FUNCTION synthetic_audit_failure()`);
  try { await run(); } finally { await pool.query("DROP TRIGGER synthetic_audit_failure ON platform_audit_logs; DROP FUNCTION synthetic_audit_failure()"); }
}

test("assignments are replaced atomically within one workspace, or not at all", async () => {
  const s = await scenario();
  const { a, b, c, consultant, shared } = s;
  const url = `/api/admin/users/${shared.id}/tenants`;
  const inA = s.as(consultant, a.id);
  const save = (tenantIds: unknown, expectedWorkspaceId: unknown = a.id, send = inA) => send("PUT", url, { tenantIds, expectedWorkspaceId });
  const original = [a.t[0], b.t[0], b.t[1], c.t[1]];
  try {
    // Refused requests change nothing: foreign, mixed and unknown tenants; bad or stale context; a non-member.
    for (const tenantIds of [[b.t[0]], [a.t[1], c.t[0]], [a.t[1], 2_000_000]]) {
      const res = await save(tenantIds);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, "tenant_outside_workspace");
    }
    for (const bad of [null, "1", 0, undefined]) assert.equal((await inA("PUT", url, { tenantIds: [], expectedWorkspaceId: bad })).body.code, "workspace_context_required");
    assert.equal((await save([], b.id)).body.code, "workspace_context_changed", "an emptied selection from another tab");
    assert.equal((await inA("PUT", `/api/admin/users/${b.owner.id}/tenants`, { tenantIds: [a.t[0]], expectedWorkspaceId: a.id })).status, 404);
    assert.equal((await save("all")).status, 400);
    assert.equal((await save([], a.id, s.as(shared, a.id))).status, 403, "a member cannot administer");
    assert.deepEqual(await s.access(shared.id), original);
    assert.deepEqual(await auditRows("workspace.tenant_access_updated", a.id), []);

    // A failure part-way through keeps the old assignments.
    await failingAudit("workspace.tenant_access_updated", async () => {
      assert.equal((await save([a.t[1]])).status, 500);
    });
    assert.deepEqual(await s.access(shared.id), original);

    // Clearing in A removes only A's, and is attributed.
    assert.equal((await save([])).status, 200);
    assert.deepEqual(await s.access(shared.id), [b.t[0], b.t[1], c.t[1]]);
    assert.deepEqual((await inA("GET", url)).body, { workspaceId: a.id, tenantIds: [] });
    assert.deepEqual((await s.as(consultant, b.id)("GET", url)).body, { workspaceId: b.id, tenantIds: b.t });
    assert.deepEqual(await auditRows("workspace.tenant_access_updated", a.id), [
      { actor_user_id: consultant.id, workspace_id: a.id, target_user_id: shared.id, details: { previousTenantIds: [a.t[0]], tenantIds: [] } },
    ]);

    // Simultaneous saves in separate workspaces, and repeated saves in one, stay independent.
    const results = await Promise.all([
      save([a.t[0], a.t[1], a.t[1]]), save([a.t[0], a.t[1]]),
      save([b.t[1]], b.id, s.as(consultant, b.id)), save([c.t[0]], c.id, s.as(consultant, c.id)),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200]);
    assert.deepEqual(await s.access(shared.id), [a.t[0], a.t[1], b.t[1], c.t[0]]);

    // Demotion and removal take effect at once, also for a change already past the request checks.
    await pool.query("UPDATE workspace_memberships SET role = 'member', app_role = 'user' WHERE workspace_id = $1 AND user_id = $2", [a.id, consultant.id]);
    assert.equal((await save([])).status, 403);
    await assert.rejects(replaceWorkspaceTenantAccess(a.id, consultant.id, shared.id, []), /administrator access required/);
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [a.id, consultant.id]);
    assert.equal((await save([])).body.code, "workspace_access_changed");
    assert.deepEqual(await s.access(shared.id), [a.t[0], a.t[1], b.t[1], c.t[0]]);
  } finally { await s.close(); }
});

test("reads elsewhere never use another workspace's tenants", async () => {
  const s = await scenario();
  const { a, b, consultant, shared } = s;
  try {
    assert.deepEqual(await storage.getUserTenantIds(shared.id, a.id), [a.t[0]]);
    assert.deepEqual(await workspaceMembers(a.id, b.t[0]), []);
    // A manager in B who also holds assignments elsewhere reports on B only.
    const asManager = s.as(shared, b.id);
    assert.equal((await asManager("GET", `/api/admin/dashboard?tenantId=${a.t[0]}`)).status, 403);
    assert.equal((await asManager("GET", `/api/admin/dashboard?tenantId=${b.t[0]}`)).status, 200);
    const inA = s.as(consultant, a.id);
    assert.equal((await inA("GET", `/api/admin/dashboard?tenantId=${b.t[0]}`)).status, 403);
    await pool.query("INSERT INTO login_events (user_id, user_name, user_email) VALUES ($1, 'x', 'x@example.invalid')", [shared.id]);
    assert.deepEqual((await inA("GET", `/api/admin/history/logins?tenantId=${b.t[0]}`)).body, []);
    assert.equal((await inA("GET", `/api/admin/history/logins?tenantId=${a.t[0]}`)).body.length, 1);
  } finally { await s.close(); }
});

test("quote history is cleared only for the confirmed workspace and count", async () => {
  const s = await scenario();
  const { a, b, consultant, shared } = s;
  const inA = s.as(consultant, a.id);
  const good = { expectedWorkspaceId: a.id, expectedQuoteCount: 2, confirmed: true };
  try {
    assert.deepEqual((await inA("GET", "/api/quote-history/clear-preview")).body, { workspaceId: a.id, workspaceName: "Alpha", quoteCount: 2 });
    for (const url of ["/api/quotes", "/api/admin/clear-history"]) {
      assert.equal((await inA("DELETE", url)).body.code, "workspace_context_required");
      assert.equal((await inA("DELETE", url, { ...good, expectedWorkspaceId: "x" })).body.code, "workspace_context_required");
      assert.equal((await inA("DELETE", url, { ...good, expectedWorkspaceId: b.id })).body.code, "workspace_context_changed");
      assert.equal((await inA("DELETE", url, { ...good, confirmed: false })).body.code, "confirmation_required");
      assert.equal((await inA("DELETE", url, { expectedWorkspaceId: a.id })).body.code, "confirmation_required");
      assert.equal((await inA("DELETE", url, { ...good, expectedQuoteCount: 1 })).body.code, "quote_count_changed");
      assert.equal((await s.as(shared, a.id)("DELETE", url, good)).status, 403);
    }
    await failingAudit("workspace.quote_history_cleared", async () => {
      assert.equal((await inA("DELETE", "/api/quotes", good)).status, 500);
    });
    assert.deepEqual(await s.quoteCounts(), [2, 2, 2]);

    // Single-quote operations are unchanged.
    const extra = await addQuote(a.id, consultant.id);
    const copy = await inA("POST", `/api/quotes/${extra}/duplicate`);
    assert.equal(copy.status, 201);
    assert.equal((await s.as(consultant, b.id)("DELETE", `/api/quotes/${extra}`)).status, 404);
    for (const id of [extra, copy.body.id]) assert.equal((await inA("DELETE", `/api/quotes/${id}`)).status, 204);

    const cleared = await inA("DELETE", "/api/quotes", good);
    assert.deepEqual(cleared.body, { success: true, deletedCount: 2 });
    assert.deepEqual(await s.quoteCounts(), [0, 2, 2]);
    assert.equal((await inA("DELETE", "/api/quotes", good)).body.code, "quote_count_changed", "a repeat deletes nothing");
    assert.deepEqual(await auditRows("workspace.quote_history_cleared", a.id),
      [{ actor_user_id: consultant.id, workspace_id: a.id, target_user_id: null, details: { deletedCount: 2 } }]);
    assert.equal((await s.as(consultant, b.id)("DELETE", "/api/admin/clear-history", { ...good, expectedWorkspaceId: b.id })).status, 200);
    assert.deepEqual(await s.quoteCounts(), [0, 0, 2]);
  } finally { await s.close(); }
});
