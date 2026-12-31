/**
 * ServiceTitan write outcome classification and execution safeguards (6G.12F.6C.1A.8C.2).
 * Fake ServiceTitan over fetch, synthetic data, disposable database. Harness shared in shape with the
 * execution authorization suite.
 */
process.env.SESSION_SECRET = "synthetic-write-outcome-secret-0123456789";

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { pool } from "./db";

const { storage } = await import("./storage");
const { initializeBillingFoundation } = await import("./billingState");
const { pricingMode } = await import("./billingEnvironment");
const { registerRoutes } = await import("./routes");
const { encryptCredential } = await import("./credentialEncryption");
const { pushQueue } = await import("./pushQueue");
await import("./pushProcessor");
const { ServiceTitanAPI, clearServiceTitanTokenCache } = await import("./servicetitan");

// ── Fake ServiceTitan ─────────────────────────────────────────────────────
interface Call_ { method: string; tenant: string; host: string; path: string }
const fake = {
  requests: [] as Call_[],
  prices: new Map<number, number>(),
  limit: null as number | null,
  sent: new Map<number, number>(),
  auth: undefined as undefined | (() => Response | void),
  intercept: undefined as undefined | ((method: string, path: string) => Promise<Response | void> | Response | void),
};
const writes = () => fake.requests.filter((r) => r.method !== "GET");
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const service = (id: number) => ({
  id, code: `S-${id}`, displayName: `Service ${id}`, price: fake.prices.get(id), cost: 0, hours: 1,
  categories: [{ id: 1 }], serviceMaterials: [{ skuId: 1, quantity: 1 }], serviceEquipment: [],
});
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  assert.ok(url.hostname.endsWith("servicetitan.io"), `unexpected external host ${url.hostname}`);
  if (url.hostname.startsWith("auth")) return fake.auth?.() ?? json({ access_token: "synthetic-access-token", expires_in: 900 });
  const method = init.method ?? "GET";
  const tenant = url.pathname.match(/tenant\/([^/]+)/)?.[1] ?? "";
  const path = url.pathname.replace(/^.*tenant\/[^/]+/, "");
  fake.requests.push({ method, tenant, host: url.hostname, path });
  const override = await fake.intercept?.(method, path);
  if (override) return override;
  const one = path.match(/^\/services\/(\d+)$/);
  if (method === "PATCH" && one) {
    const body = JSON.parse(init.body);
    if (body.assets) return json({ ...service(Number(one[1])), assets: body.assets });
    fake.sent.set(Number(one[1]), body.price);
    fake.prices.set(Number(one[1]), body.price);
    return json(service(Number(one[1])));
  }
  if (one) return json(service(Number(one[1])));
  const data = path === "/services" ? [...fake.prices.keys()].map(service)
    : path === "/materials" ? [{ id: 1, cost: 100 }]
    : path === "/categories" ? [{ id: 1, name: "Synthetic", active: true }]
    : [];
  return json({ data, hasMore: false, page: 1 });
}) as typeof fetch;

// ── Data and application ──────────────────────────────────────────────────
interface World { workspaceId: number; ownerId: number; memberId: number; tenantId: number; external: string }
let sequence = 0;
let current: World;

async function world(): Promise<World> {
  const tag = `exa-${++sequence}`;
  const user = async (name: string) => (await pool.query("INSERT INTO users (name, email, role, push_permission) VALUES ($1, $2, 'user', 'none') RETURNING id",
    [name, `${name}@example.invalid`])).rows[0].id as number;
  const ownerId = await user(`${tag}-owner`), memberId = await user(`${tag}-member`);
  const workspaceId = (await pool.query(
    "INSERT INTO workspaces (owner_user_id, name, onboarding_status, service_titan_app_key_encrypted) VALUES ($1, $2, 'complete', $3) RETURNING id",
    [ownerId, tag, encryptCredential("synthetic-app-key")])).rows[0].id;
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, 'owner', 'admin', 'both'), ($1, $3, 'member', 'user', 'both')",
    [workspaceId, ownerId, memberId]);
  const external = `66${1000 + sequence}`;
  const tenantId = (await pool.query(
    `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret_encrypted, client_secret, app_key)
     VALUES ($1, $2, $3, $4, $5, '', '') RETURNING id`,
    [workspaceId, tag, external, `client-${tag}`, encryptCredential("synthetic-client-secret")])).rows[0].id;
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [memberId, tenantId]);
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'growth', 'active', $2, now(), now() + interval '1 day', $3)`,
    [workspaceId, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 5 })]);
  await storage.getSettings(workspaceId);
  await pool.query("UPDATE settings SET gross_margin_min_percent = 0 WHERE workspace_id = $1", [workspaceId]);
  fake.requests = [];
  fake.intercept = undefined;
  fake.auth = undefined;
  fake.limit = null;
  fake.prices = new Map([[101, 10], [102, 10], [103, 10]]);
  return (current = { workspaceId, ownerId, memberId, tenantId, external });
}

type As = "member" | "owner";
type Call = (method: string, path: string, body?: unknown, as?: As) => Promise<{ status: number; body: any }>;
let call: Call;
let server: ReturnType<typeof createServer>;

test.before(async () => {
  await initializeBillingFoundation();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const owner = req.get("x-test-as") === "owner";
    req.isAuthenticated = () => true;
    req.user = { id: owner ? current.ownerId : current.memberId, name: "synthetic", role: owner ? "admin" : "user", pushPermission: "both", platformRole: "none" };
    req.workspace = { id: current.workspaceId, ownerUserId: current.ownerId };
    req.entitlements = { administratorExempt: false, hasAccess: true, features: { bulkRepricing: true, controlledRollback: true, pricebookItemLimit: fake.limit } };
    next();
  });
  server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  call = async (method, path, body, as = "member") => {
    const res = await realFetch(`${base}/api/${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json", "x-test-as": as },
    });
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text || null };
  };
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  globalThis.fetch = realFetch;
  await pool.end();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean> | boolean, what: string, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
}
const history = async (id: number) => (await pool.query("SELECT * FROM push_history WHERE id = $1", [id])).rows[0];
async function finished(id: number) {
  await until(async () => ["completed", "failed", "cancelled"].includes((await history(id)).status), `push ${id}`);
  await until(async () => (await pool.query("SELECT 1 FROM external_tenant_reservations WHERE operation_id = $1 AND status = 'active'", [`push-${id}`])).rowCount === 0, "release");
  return history(id);
}

const KINDS = [
  { kind: "installation", route: "push", operation: "bulk_system_reprice" },
  { kind: "repair", route: "push-repair", operation: "bulk_repair_reprice" },
] as const;
type Kind = (typeof KINDS)[number];
const pushBody = (over: object = {}) => ({ categoryIds: [1], calculationMode: "gm", targetGmPercent: 40, laborMode: "percent", salesTaxPercent: 0, ...over });

/** Submits through the real route but leaves the job in the queue. */
async function queue(k: Kind, over: object = {}, as: As = "member"): Promise<number> {
  const hold = mock.method(pushQueue, "triggerDrain", async () => {});
  try {
    const res = await call("POST", `servicetitan/${current.tenantId}/${k.route}`, pushBody(over), as);
    assert.ok([200, 202].includes(res.status), JSON.stringify(res.body));
    return res.body.historyId;
  } finally {
    hold.mock.restore();
  }
}
async function run(id: number) {
  await pushQueue.triggerDrain();
  return finished(id);
}
const sql = (text: string, values: unknown[]) => async () => { await pool.query(text, values); };

// ── Helpers ───────────────────────────────────────────────────────────────
const patches = () => fake.requests.filter((r) => r.method === "PATCH").map((r) => Number(r.path.split("/").pop()));
const reservation = async (w: World) => (await pool.query("SELECT status FROM external_tenant_reservations WHERE external_tenant_key = $1", [`production:${w.external}`])).rows[0]?.status;

async function push(k: Kind, services: number[], concurrency: number, arrange?: (w: World, id: () => number) => void) {
  const w = await world();
  clearServiceTitanTokenCache();
  fake.prices = new Map(services.map((id) => [id, 10]));
  fake.sent = new Map();
  process.env.PUSH_UPDATE_CONCURRENCY = String(concurrency);
  const hold = mock.method(pushQueue, "triggerDrain", async () => {});
  let id = 0;
  try {
    const res = await call("POST", `servicetitan/${w.tenantId}/${k.route}`, pushBody());
    assert.ok([200, 202].includes(res.status), JSON.stringify(res.body));
    id = res.body.historyId;
  } finally {
    hold.mock.restore();
  }
  arrange?.(w, () => id);
  await pushQueue.triggerDrain();
  const end = await finished(id);
  return { w, id, end, metrics: JSON.parse(end.metrics ?? "null"), messages: (JSON.parse(end.error_messages ?? "[]") as string[]).join("\n") };
}
const answerFirst = (response: (price: number) => Response | Promise<Response>) => {
  let first = true;
  fake.intercept = (method) => {
    if (method !== "PATCH" || !first) return;
    first = false;
    return response(0);
  };
};
const listed = async (w: World, id: number) => (await call("GET", "push-history", undefined, "owner")).body.find((r: any) => r.id === id);

async function assertStopped(k: Kind, respond: () => Response | Promise<Response>) {
  const { w, id, end, metrics, messages } = await push(k, [101, 102, 103], 1, () => answerFirst(respond));
  assert.deepEqual(patches(), [101], "sent once, nothing after it");
  assert.deepEqual([end.status, end.updated_count, end.ambiguous_count, metrics.failedCount, metrics.cancelledCount], ["cancelled", 0, 1, 0, 2]);
  assert.equal(await reservation(w), "ambiguous_reconciliation_required");
  assert.match(messages, /101.*price before \$10\.00, price sent \$\d+\.\d{2}/);
  assert.doesNotMatch(messages, /submit the push again|start a new push|No changes were made/i);
  const record = await listed(w, id);
  assert.equal(record.outcome.kind, "uncertain");
  assert.deepEqual(record.outcome.counts, { confirmed: 0, rejected: 0, uncertain: 1, notSent: 2 });
  assert.match(record.outcome.message, /Check .*ServiceTitan/);
  assert.doesNotMatch(record.outcome.message, /unchanged|retry|revert|reconciliation screen/i);
  await pushQueue.triggerDrain();
  await sleep(100);
  assert.deepEqual(patches(), [101], "not requeued");
}

// ── Classification ────────────────────────────────────────────────────────
for (const k of KINDS) {
  for (const status of [408, 409, 429, 500, 502, 503, 504]) {
    test(`8C.2 ${k.kind}: HTTP ${status} on a price update is unknown, sent once, and stops the push`, () =>
      assertStopped(k, () => json({ title: "synthetic" }, status)));
  }
  for (const status of [400, 403, 404, 422]) {
    test(`8C.2 ${k.kind}: HTTP ${status} is a confirmed rejection and the push continues`, async () => {
      const { w, id, end, metrics } = await push(k, [101, 102, 103], 1, () => answerFirst(() => json({ title: "synthetic" }, status)));
      assert.deepEqual(patches(), [101, 102, 103]);
      assert.deepEqual([end.status, end.updated_count, end.ambiguous_count, metrics.failedCount], ["completed", 2, 0, 1]);
      assert.equal(await reservation(w), undefined);
      const record = await listed(w, id);
      assert.equal(record.outcome.kind, "rejections");
      assert.deepEqual(record.outcome.counts, { confirmed: 2, rejected: 1, uncertain: 0, notSent: 0 });
    });
  }
}
const lost = (code: string) => () => { const error: any = new TypeError("fetch failed"); error.cause = { code, message: code }; throw error; };
for (const [name, respond] of [
  ["a lost connection", lost("ECONNRESET")],
  ["a timeout", () => { const error = new Error("synthetic timeout"); error.name = "TimeoutError"; throw error; }],
] as const) {
  test(`8C.2: ${name} after sending is unknown and stops the push`, () => assertStopped(KINDS[0], respond as () => Response));
}

/** `body` sees the price that was sent, so only the named part of the answer is wrong. */
const BODIES: Array<[string, (price: number) => unknown]> = [
  ["an empty object", () => ({})], ["null", () => null], ["an array", () => []], ["a bare number", () => 101],
  ["another service", (price) => ({ id: 999, price })], ["a text service ID", (price) => ({ id: "101", price })],
  ["no service ID", (price) => ({ price })], ["no price", () => ({ id: 101 })],
  ["a different price", (price) => ({ id: 101, price: price + 1 })], ["a price off by part of a cent", (price) => ({ id: 101, price: price + 0.004 })],
  ["a text price", (price) => ({ id: 101, price: String(price) })], ["a null price", () => ({ id: 101, price: null })],
];
for (const [name, body] of BODIES) {
  test(`8C.2: a success answered with ${name} is not confirmed`, async () => {
    const w = await world();
    clearServiceTitanTokenCache();
    const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!, { retryBaseDelayMs: 5 });
    fake.intercept = (method) => (method === "PATCH" ? json(body(12.34)) : undefined);
    await assert.rejects(api.updateService(101, { price: 12.34 }),
      (error: any) => error.writeOutcome === "unknown" && error.ambiguous === true && error.notApplied === false);
    assert.deepEqual(patches(), [101]);
  });
}
for (const k of KINDS) {
  test(`8C.2 ${k.kind}: an unreadable success stops the push`, () => assertStopped(k, () => new Response("<html>", { status: 200 })));
  test(`8C.2 ${k.kind}: a success showing another price stops the push`, () => assertStopped(k, () => json({ id: 101, price: 1 })));
}
test("8C.2: a matching answer confirms, including a price in whole cents", async () => {
  const w = await world();
  const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!);
  for (const price of [0, 12.3, 0.1 + 0.2, 1234567.89]) {
    fake.intercept = (method) => (method === "PATCH" ? json({ id: 101, price: Math.round(price * 100) / 100 }) : undefined);
    await api.updateService(101, { price });
  }
  fake.intercept = (method) => (method === "PATCH" ? json({ id: 101, price: 5, memberPrice: 4 }) : undefined);
  await api.updateService(101, { price: 5, memberPrice: 4 });
  await assert.rejects(api.updateService(101, { price: 5, memberPrice: 3 }), (error: any) => error.writeOutcome === "unknown");
});
test("8C.2: a price that is negative or finer than a cent is never sent", async () => {
  const w = await world();
  const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!);
  for (const price of [-1, 1.005, NaN]) {
    await assert.rejects(api.updateService(101, { price }));
  }
  assert.deepEqual(patches(), []);
});

// ── Resends ───────────────────────────────────────────────────────────────
for (const [name, statuses, outcome, sends] of [
  ["401 then success", [401, 200], "applied", 2], ["401 twice", [401, 401], "rejected", 2], ["401 then 503", [401, 503], "unknown", 2],
  ["429", [429, 200], "unknown", 1], ["503", [503, 200], "unknown", 1], ["500", [500, 200], "unknown", 1],
] as const) {
  for (const target of ["price update", "image attachment"] as const) {
    test(`8C.2 resends, ${target}: ${name}`, async () => {
      const w = await world();
      clearServiceTitanTokenCache();
      const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!, { retryBaseDelayMs: 5 });
      const answers = [...statuses];
      fake.intercept = (method, path) => {
        if (method === "POST" && path === "/images") return json({ path: "Images/synthetic.png" });
        if (method !== "PATCH") return;
        const status = answers.shift()!;
        return status === 200 ? undefined : json({ title: "synthetic" }, status);
      };
      const work = target === "price update" ? api.updateService(101, { price: 12 })
        : api.uploadServiceImage(101, Buffer.from("x"), "a.png", "image/png");
      if (outcome === "applied") await work;
      else await assert.rejects(work, (error: any) => error.notApplied === (outcome === "rejected") && Boolean(error.ambiguous) === (outcome === "unknown"));
      assert.equal(patches().length, sends);
    });
  }
}
test("8C.2: reads still retry a rate limit and a server error", async () => {
  const w = await world();
  const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!, { retryBaseDelayMs: 5 });
  const answers = [429, 503];
  fake.intercept = () => (answers.length ? json({}, answers.shift()!) : undefined);
  await api.getServices();
  assert.equal(fake.requests.length, 3);
});
for (const status of [409, 429]) {
  test(`8C.2: HTTP ${status} on a task creation is unknown, not a rejection`, async () => {
    const w = await world();
    const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!);
    fake.intercept = () => json({}, status);
    await assert.rejects(api.createService({ code: "A1", displayName: "A", price: 1 }), (error: any) => error.ambiguous === true && error.notApplied === false);
    assert.equal(writes().length, 1);
  });
}

// ── Authorization at dispatch ─────────────────────────────────────────────
/**
 * Lets the check before the first batch pass, then drops the token, so `change` happens while the first
 * update is signing in: the gap between that check and dispatch.
 */
const duringSignIn = (change: (w: World, id: number) => Promise<unknown>) => (w: World, id: () => number) => {
  const original = pushQueue.markExternalWritesStarted.bind(pushQueue);
  const spy = mock.method(pushQueue, "markExternalWritesStarted", async (claim: any) => {
    const marked = await original(claim);
    spy.mock.restore();
    clearServiceTitanTokenCache();
    fake.auth = () => (async () => {
      fake.auth = undefined;
      await change(w, id());
      return json({ access_token: "synthetic-later-token", expires_in: 900 });
    })() as unknown as Response;
    return marked;
  });
};
const CHANGES: Array<[string, string, (w: World, id: number) => Promise<unknown>]> = [
  ["permission is removed", "authorization", (w) => pool.query("UPDATE workspace_memberships SET push_permission = 'none' WHERE workspace_id = $1 AND user_id = $2", [w.workspaceId, w.memberId])],
  ["tenant access is removed", "authorization", (w) => pool.query("DELETE FROM user_tenant_access WHERE user_id = $1", [w.memberId])],
  ["coverage ends", "authorization", (w) => pool.query("UPDATE billing_workspace_subscriptions SET status = 'canceled', paid_through = now() - interval '1 day' WHERE workspace_id = $1", [w.workspaceId])],
  ["the push is cancelled", "cancelled_before", (_w, id) => pool.query("UPDATE push_history SET cancel_requested_at = now() WHERE id = $1", [id])],
  ["the job passes to another worker", "safety", (_w, id) => pool.query("UPDATE push_history SET worker_id = 'another' WHERE id = $1", [id])],
  ["the tenant hold passes on", "safety", (w) => pool.query("UPDATE external_tenant_reservations SET owner_token = 'another', operation_id = 'another' WHERE external_tenant_key = $1", [`production:${w.external}`])],
];
for (const k of KINDS) {
  for (const [name, kind, change] of CHANGES) {
    test(`8C.2 ${k.kind}: nothing is sent when ${name} during sign-in`, async () => {
      // A job taken by another worker is left to its new owner, so only the writes are checked for it.
      if (name === "the job passes to another worker") {
        const w = await world();
        clearServiceTitanTokenCache();
        const hold = mock.method(pushQueue, "triggerDrain", async () => {});
        let id = 0;
        try { id = (await call("POST", `servicetitan/${w.tenantId}/${k.route}`, pushBody())).body.historyId; } finally { hold.mock.restore(); }
        duringSignIn(change)(w, () => id);
        await pushQueue.triggerDrain();
        await until(async () => (await history(id)).worker_id === "another" && (await reservation(w)) !== "active", "release");
        await sleep(200);
        assert.deepEqual(patches(), []);
        await pool.query("UPDATE push_history SET status = 'failed', worker_id = NULL, lease_expires_at = NULL WHERE id = $1", [id]);
        return;
      }
      const { w, id, end } = await push(k, [101, 102, 103], 3, duringSignIn(change));
      assert.deepEqual(patches(), []);
      assert.deepEqual([end.updated_count, end.ambiguous_count], [0, 0]);
      assert.notEqual(end.status, "completed");
      if (name !== "tenant access is removed") assert.equal((await listed(w, id)).outcome.kind, kind);
    });
  }
}

// ── Stop on the first unknown outcome ─────────────────────────────────────
test("8C.2: an update still being checked is not sent once another is unknown", async () => {
  const w = await world();
  clearServiceTitanTokenCache();
  let release!: () => void;
  const unknown = new Promise<void>((resolve) => { release = resolve; });
  let checks = 0;
  const api = new ServiceTitanAPI((await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!, {
    stopAfterUnknownWrite: true,
    beforeWrite: async () => { if (++checks === 2) await unknown; return null; },
  });
  fake.intercept = (method) => (method === "PATCH" ? json({}, 503) : undefined);
  const first = api.updateService(101, { price: 12 });
  const second = assert.rejects(api.updateService(102, { price: 12 }), (error: any) => error.writeOutcome === "not_dispatched" && error.notApplied === true);
  await assert.rejects(first);
  release();
  await second;
  assert.deepEqual(patches(), [101]);
});
for (const k of KINDS) {
  test(`8C.2 ${k.kind}: requests already sent keep their own results and no later batch starts`, async () => {
    const { w, id, end, metrics } = await push(k, [101, 102, 103, 104, 105, 106], 3, () => {
      const arrived = new Set<string>();
      let answered!: () => void;
      const afterFirst = new Promise<void>((resolve) => { answered = resolve; });
      let all!: () => void;
      const allSent = new Promise<void>((resolve) => { all = resolve; });
      fake.intercept = async (method, path) => {
        if (method !== "PATCH") return;
        arrived.add(path);
        if (arrived.size === 3) all();
        await allSent;
        if (path === "/services/101") { setTimeout(answered, 100); return json({}, 503); }
        await afterFirst;
        if (path === "/services/103") return json({}, 400);
      };
    });
    assert.deepEqual(patches().sort(), [101, 102, 103]);
    assert.deepEqual([end.status, end.updated_count, end.ambiguous_count, metrics.failedCount, metrics.cancelledCount], ["cancelled", 1, 1, 1, 3]);
    assert.deepEqual(JSON.parse(end.original_values).map((v: any) => v.serviceId), [102]);
    assert.equal(await reservation(w), "ambiguous_reconciliation_required");
    assert.deepEqual((await listed(w, id)).outcome.counts, { confirmed: 1, rejected: 1, uncertain: 1, notSent: 3 });
  });
}

// ── What history says ─────────────────────────────────────────────────────
test("8C.2: a clean push, a cancellation and an interrupted push are told apart", async () => {
  const clean = await push(KINDS[0], [101, 102], 1);
  assert.equal((await listed(clean.w, clean.id)).outcome.kind, "success");
  const cancelled = await push(KINDS[0], [101, 102, 103], 1, (_w, id) => {
    fake.intercept = async (method) => { if (method === "PATCH") await pool.query("UPDATE push_history SET cancel_requested_at = now() WHERE id = $1", [id()]); };
  });
  const record = await listed(cancelled.w, cancelled.id);
  assert.equal(record.outcome.kind, "cancelled_partway");
  assert.deepEqual(record.outcome.counts, { confirmed: 1, rejected: 0, uncertain: 0, notSent: 2 });
  await pool.query("UPDATE push_history SET status = 'failed', metrics = NULL, external_writes_started = true, ambiguous_count = 1 WHERE id = $1", [clean.id]);
  current = clean.w;
  const interrupted = await listed(clean.w, clean.id);
  assert.equal(interrupted.outcome.kind, "interrupted");
  assert.equal(interrupted.outcome.counts, null, "no count is claimed that wasn't recorded");
});

test("8C.2: updates that can't sign in are reported as not sent, never as success or uncertain", async () => {
  const { w, id, end, metrics, messages } = await push(KINDS[0], [101, 102], 1, () => {
    const original = pushQueue.markExternalWritesStarted.bind(pushQueue);
    const spy = mock.method(pushQueue, "markExternalWritesStarted", async (claim: any) => {
      const marked = await original(claim);
      spy.mock.restore();
      clearServiceTitanTokenCache();
      fake.auth = () => json({}, 403);
      return marked;
    });
  });
  assert.deepEqual(patches(), []);
  assert.deepEqual([end.updated_count, end.ambiguous_count, metrics.failedCount, metrics.cancelledCount], [0, 0, 0, 2]);
  assert.match(messages, /Not sent for service 101/);
  assert.equal(await reservation(w), undefined);
  assert.equal((await listed(w, id)).outcome.kind, "not_sent");
});
