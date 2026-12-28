import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import express from "express";
import session from "express-session";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { registerCustomerBilling } from "./billingRoutes";
import { attachWorkspace } from "./workspaceAuth";
import { registerNotificationPreferenceRoutes } from "./notificationPreferences";
import { QueryClient } from "@tanstack/react-query";
import type { NotificationType } from "./emailTemplates";
import { retryReservedNotification, scheduleNotification, setEmailTransportForTests, type EmailTransport } from "./notificationService";
import {
  loadPushEmailPreferences, preferencesQueryKey, savePushEmailPreference, WorkspaceContextChangedError,
} from "../client/src/lib/pushEmailPreferences";

const COMPLETED = "bulk_repricing_completed";
const PREFERENCES = "/api/notifications/preferences";

async function makeUser(name: string) {
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (name, email, clerk_user_id, role) VALUES ($1, $2, $3, 'user') RETURNING id, name, email`,
    [name, `${name}-${randomUUID().slice(0, 8)}@example.invalid`, `user_${randomUUID().replaceAll("-", "")}`],
  );
  return u as { id: number; name: string; email: string };
}

async function makeWorkspace(name: string, ownerId: number) {
  const { rows: [w] } = await pool.query("INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id", [ownerId, name]);
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [w.id, ownerId]);
  const { rows: [t] } = await pool.query(
    `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret) VALUES ($1, $2, '1', 'synthetic', 'synthetic') RETURNING id`,
    [w.id, `${name} tenant`],
  );
  return { id: w.id as number, tenantId: t.id as number };
}

/** Real session, workspace resolution and workspace switch; only sign-in is synthetic. */
async function consultantApp() {
  await initializeBillingFoundation();
  const consultant = await makeUser("consultant");
  const a = await makeWorkspace("Alpha", (await makeUser("ownera")).id);
  const b = await makeWorkspace("Bravo", (await makeUser("ownerb")).id);
  for (const w of [a, b]) await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [w.id, consultant.id]);
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "synthetic", resave: false, saveUninitialized: true }));
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => true;
    req.user = { ...consultant, appStatus: "active", platformRole: "none" };
    next();
  });
  app.use("/api", attachWorkspace);
  registerNotificationPreferenceRoutes(app);
  registerCustomerBilling(app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let cookie = "";
  /** Every "tab" uses this one cookie, as tabs of one browser do. */
  const request = async (method: string, url: string, body?: object, headers: Record<string, string> = {}) => {
    const res = await fetch(base + url, {
      method, headers: { "Content-Type": "application/json", cookie, origin: base, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return { status: res.status, body: (await res.json()) as any };
  };
  const switchTo = async (workspaceId: number) => {
    const { body } = await request("GET", "/api/billing/csrf");
    const res = await request("POST", "/api/billing/workspaces/switch", { workspaceId }, { "X-Platform-CSRF": body.token });
    assert.equal(res.status, 200);
  };
  const stored = async () => (await pool.query(
    "SELECT workspace_id, category, enabled, updated_at::text FROM notification_preferences WHERE user_id = $1 ORDER BY id", [consultant.id])).rows;
  return { consultant, a, b, request, switchTo, stored, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("a tab still showing workspace A cannot write to workspace B after another tab switches", async () => {
  const s = await consultantApp();
  try {
    await s.switchTo(s.a.id);
    const tabOne = await s.request("GET", PREFERENCES);
    assert.equal(tabOne.body.workspaceId, s.a.id);
    await s.switchTo(s.b.id); // second tab
    const res = await s.request("PUT", PREFERENCES, { category: COMPLETED, enabled: true, expectedWorkspaceId: tabOne.body.workspaceId });
    assert.deepEqual(await s.stored(), [], "nothing may be written to either workspace");
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "workspace_context_changed");
  } finally {
    await s.close();
  }
});

test("the expected workspace is only a consistency check, and each workspace keeps its own preference", async () => {
  const s = await consultantApp();
  const put = (expectedWorkspaceId: unknown, extra: object = {}) =>
    s.request("PUT", PREFERENCES, { category: COMPLETED, enabled: true, expectedWorkspaceId, ...extra });
  const enabled = async () => (await s.request("GET", PREFERENCES)).body.preferences.find((p: any) => p.category === COMPLETED).enabled;
  try {
    await s.switchTo(s.a.id);
    const loadedA = (await s.request("GET", PREFERENCES)).body;
    assert.deepEqual([loadedA.userId, loadedA.workspaceId], [s.consultant.id, s.a.id]);

    // Missing and invalid context.
    for (const bad of [undefined, null, 0, -1, 1.5, "1", String(s.a.id), [s.a.id], {}]) {
      const res = await put(bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.body.code, "workspace_context_required");
    }
    // Identifiers that are not the session's workspace: a real one without access, and one that does not exist.
    const foreign = await makeWorkspace("Foreign", (await makeUser("foreign")).id);
    for (const other of [foreign.id, 2_000_000, s.b.id]) {
      const res = await put(other);
      assert.equal(res.status, 409);
      assert.deepEqual(Object.keys(res.body).sort(), ["code", "message"]);
      assert.equal(res.body.code, "workspace_context_changed");
    }
    assert.deepEqual(await s.stored(), []);

    // A change between loading and saving is refused; the same click is fine once back in A.
    await s.switchTo(s.b.id);
    assert.equal((await put(loadedA.workspaceId)).body.code, "workspace_context_changed");
    assert.deepEqual(await s.stored(), []);
    assert.equal((await put(s.b.id)).status, 200);
    assert.equal(await enabled(), true);
    await s.switchTo(s.a.id);
    assert.equal(await enabled(), false);
    assert.equal((await put(s.a.id)).status, 200);
    assert.deepEqual((await s.stored()).map((r) => r.workspace_id), [s.b.id, s.a.id]);

    // An account-wide legacy opt-out still wins.
    await pool.query("INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES (NULL, $1, $2, FALSE)", [s.consultant.id, COMPLETED]);
    assert.equal(await enabled(), false);
    assert.equal((await put(s.a.id)).body.code, "account_opt_out");

    // Suspended, then revoked. After revocation the session moves on, and the old tab is still refused.
    const before = await s.stored();
    await pool.query("UPDATE workspaces SET status = 'suspended' WHERE id = $1", [s.a.id]);
    assert.equal((await put(s.a.id)).status, 403);
    await pool.query("UPDATE workspaces SET status = 'active' WHERE id = $1", [s.a.id]);
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [s.a.id, s.consultant.id]);
    assert.equal((await put(s.a.id)).body.code, "workspace_access_changed");
    assert.equal((await put(s.a.id)).body.code, "workspace_context_changed");
    assert.deepEqual(await s.stored(), before);
  } finally {
    await s.close();
  }
});

test("the browser never caches another workspace's response and sends what was on screen", async () => {
  const realFetch = globalThis.fetch;
  const response = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const server = { userId: 7, workspaceId: 1 };
  const writes: any[] = [];
  let release: (() => void) | null = null;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      return body.expectedWorkspaceId === server.workspaceId ? response(200, { ok: true }) : response(409, { code: "workspace_context_changed" });
    }
    const answeredFor = { ...server, workspaceName: `W${server.workspaceId}`, preferences: [] };
    if (release === null) await new Promise<void>((r) => { release = r; });
    return response(200, answeredFor);
  }) as typeof fetch;
  try {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const load = (workspaceId: number) => client.fetchQuery({ queryKey: preferencesQueryKey(7, workspaceId), queryFn: () => loadPushEmailPreferences(7, workspaceId) });

    // A slow response for workspace 1 arrives after workspace 2 has loaded: neither replaces the other.
    const slow = load(1);
    await new Promise((r) => setTimeout(r, 10));
    server.workspaceId = 2;
    const second = await load(2);
    release!();
    await slow;
    assert.equal(second.workspaceId, 2);
    assert.equal(client.getQueryData<any>(preferencesQueryKey(7, 2)).workspaceId, 2);
    assert.equal(client.getQueryData<any>(preferencesQueryKey(7, 1)).workspaceId, 1);

    // A screen that believes it is on workspace 1 is told, and nothing is cached from the response.
    client.removeQueries();
    await assert.rejects(load(1), WorkspaceContextChangedError);
    assert.equal(client.getQueryData(preferencesQueryKey(7, 1)), undefined);
    server.userId = 8;
    await assert.rejects(load(2), WorkspaceContextChangedError, "another account");

    // The save carries the loaded workspace, is refused, and is not retried.
    await assert.rejects(savePushEmailPreference({ workspaceId: 1 }, { category: COMPLETED, enabled: true }), WorkspaceContextChangedError);
    assert.deepEqual(writes, [{ category: COMPLETED, enabled: true, expectedWorkspaceId: 1 }]);
    client.clear();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a delayed push notice is retried only while the recipient is still authorized", async () => {
  await initializeBillingFoundation();
  const admin = await makeUser("retryadmin");
  const w = await makeWorkspace("Retry", (await makeUser("retryowner")).id);
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [w.id, admin.id]);
  await pool.query("INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES ($1, $2, $3, TRUE)", [w.id, admin.id, COMPLETED]);
  const { rows: [push] } = await pool.query(
    `INSERT INTO push_history (workspace_id, tenant_id, status, category_ids, target_me_percent, sales_tax_percent, labor_mode,
       labor_hourly_rate, labor_percent, labor_burden_percent, commission_percent, commission_burden_percent, financing_fee_percent,
       processed_count, updated_count, pushed_by_name)
     VALUES ($1, $2, 'completed', '[]', 0, 0, 'percent', 0, 0, 0, 0, 0, 0, 3, 3, 'Stored Name') RETURNING id`,
    [w.id, w.tenantId],
  );

  const saved = { mode: process.env.EMAIL_DELIVERY_MODE, list: process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST, node: process.env.NODE_ENV };
  process.env.EMAIL_DELIVERY_MODE = "test_allowlist";
  process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = admin.email;
  const sent: any[] = [];
  let outcome: Awaited<ReturnType<EmailTransport["send"]>> = { ok: false, status: 429, errorClass: "rate_limited", retryable: true };
  setEmailTransportForTests({ async send(p) { sent.push(p); return outcome; } });
  const deferred = async (key: string, type: NotificationType = "push_completed") => {
    await pool.query("DELETE FROM notification_outbox");
    outcome = { ok: false, status: 429, errorClass: "rate_limited", retryable: true };
    const first = await scheduleNotification({ businessEventKey: key, notificationType: type, recipientEmail: admin.email, templateData: {} });
    assert.equal(first.state, "deferred");
    outcome = { ok: true, status: 200, messageId: `msg-${randomUUID()}` };
    sent.length = 0;
    return first.outboxId;
  };
  const retry = (outboxId: number) => retryReservedNotification({ outboxId, recipientEmail: admin.email, templateData: { tenantName: "Caller Supplied", pushedByName: "Caller" } });
  const key = `push_completed:${push.id}:${admin.id}`;
  const refusedAfter = async (change: string, undo: string, params: unknown[], expected = "authorization_changed") => {
    const id = await deferred(key);
    await pool.query(change, params);
    const res = await retry(id);
    assert.equal(res.retried, false, change);
    assert.equal(res.errorClass, expected, change);
    assert.equal(sent.length, 0, change);
    assert.equal((await pool.query("SELECT state, attempt_count FROM notification_outbox WHERE id = $1", [id])).rows[0].state, "deferred");
    await pool.query(undo, params);
  };

  try {
    const ok = await retry(await deferred(key));
    assert.equal(ok.state, "accepted");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].idempotencyKey, key);
    assert.match(sent[0].text, /Retry tenant/);
    assert.match(sent[0].text, /Stored Name/);
    assert.doesNotMatch(sent[0].text, /Caller/);

    await refusedAfter("UPDATE workspace_memberships SET role = 'member' WHERE workspace_id = $1 AND user_id = $2",
      "UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", [w.id, admin.id]);
    await refusedAfter("UPDATE notification_preferences SET enabled = FALSE WHERE workspace_id = $1 AND user_id = $2",
      "UPDATE notification_preferences SET enabled = TRUE WHERE workspace_id = $1 AND user_id = $2", [w.id, admin.id]);
    await refusedAfter("UPDATE users SET app_status = 'suspended' WHERE id = $1", "UPDATE users SET app_status = 'active' WHERE id = $1", [admin.id]);
    await refusedAfter("UPDATE workspaces SET status = 'suspended' WHERE id = $1", "UPDATE workspaces SET status = 'active' WHERE id = $1", [w.id]);
    const other = await makeWorkspace("Elsewhere", (await makeUser("elsewhere")).id);
    let id = await deferred(key);
    await pool.query("UPDATE tenants SET workspace_id = $2 WHERE id = $1", [w.tenantId, other.id]);
    assert.equal((await retry(id)).errorClass, "authorization_changed", "tenant moved");
    await pool.query("UPDATE tenants SET workspace_id = $2 WHERE id = $1", [w.tenantId, w.id]);

    // No recoverable context: unknown push, malformed key, and types this service cannot re-check.
    for (const [badKey, type, expected] of [
      [`push_completed:999999:${admin.id}`, "push_completed", "authorization_changed"],
      ["push_completed:unknown", "push_completed", "authorization_changed"],
      ["workspace_invitation:1:2030-01-01", "workspace_invitation", "authorization_not_verifiable"],
    ] as const) {
      id = await deferred(badKey, type);
      assert.equal((await retry(id)).errorClass, expected, badKey);
      assert.equal(sent.length, 0);
    }

    id = await deferred(key);
    process.env.NODE_ENV = "production";
    assert.equal((await retry(id)).errorClass, "delivery_not_permitted");
    assert.equal(sent.length, 0);
  } finally {
    setEmailTransportForTests(null);
    for (const [k, v] of [["EMAIL_DELIVERY_MODE", saved.mode], ["EMAIL_TEST_RECIPIENT_ALLOWLIST", saved.list], ["NODE_ENV", saved.node]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
