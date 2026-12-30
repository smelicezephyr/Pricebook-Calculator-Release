/**
 * ServiceTitan push safeguards: investigation (6G.12F.6C.1A.8) and first corrections (1A.8A).
 *
 * "SAFEGUARD" tests require the corrected behaviour. F1, F3, F4, F5, F6, F10, F11, F14, F16 and the cancellation part of F23.
 * "OBSERVED" tests are UNRESOLVED defects: each asserts what the application still does today. A correction is
 * expected to make its test fail; replace it then with the approved behaviour.
 * "CONTROL" tests record a protection that already worked.
 *
 * ServiceTitan is an in-process fake installed over fetch. Synthetic data, disposable database.
 */
// Short worker lease, read when the modules load, so lease expiry happens in seconds.
process.env.PUSH_WORKER_LEASE_MS = "5000";
process.env.SESSION_SECRET = "synthetic-push-safeguard-test-secret-0123456789";

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import esbuild from "esbuild";
import { pool } from "./db";

const { storage } = await import("./storage");
const { initializeBillingFoundation } = await import("./billingState");
const { pricingMode } = await import("./billingEnvironment");
const { PRICING_FORMULA_VERSION } = await import("../shared/pricing");
const { registerRoutes } = await import("./routes");
const { encryptCredential } = await import("./credentialEncryption");
const { pushQueue } = await import("./pushQueue");
const { processPush, processClaimedPushJob } = await import("./pushProcessor");
const lock = await import("./externalTenantLock");
const { heldOperations } = await import("./pushHistorySafeguards");
// The application holds Retry and Reversal. Released here so the underlying code stays covered; see the 8A.1 tests.
heldOperations.retry = heldOperations.reversal = false;
// The real notification store, bundled as the browser build would (the project tsconfig maps "react" to its types).
const bundled = await esbuild.build({ entryPoints: ["client/src/hooks/use-toast.ts"], bundle: true, write: false, platform: "node", format: "cjs", tsconfigRaw: {} });
const toastStore = { exports: {} as any };
new Function("require", "module", "exports", bundled.outputFiles[0].text)(createRequire(import.meta.url), toastStore, toastStore.exports);
const { reducer } = toastStore.exports;

// ── Fake ServiceTitan ─────────────────────────────────────────────────────
interface Write { method: string; tenant: string; path: string; body: any }
interface Fake {
  writes: Write[];
  prices: Map<number, number>;
  /** Return a Response to override, or nothing to continue normally. */
  intercept?: (method: string, path: string, body: any) => Promise<Response | void> | Response | void;
}
const fake: Fake = { writes: [], prices: new Map() };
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
  if (url.hostname.startsWith("auth")) return json({ access_token: "synthetic", expires_in: 900 });
  const method = init.method ?? "GET";
  const tenant = url.pathname.match(/tenant\/([^/]+)/)?.[1] ?? "";
  const path = url.pathname.replace(/^.*tenant\/[^/]+/, "");
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  const override = await fake.intercept?.(method, path, body);
  if (override) return override;
  const one = path.match(/^\/services\/(\d+)$/);
  if (method === "PATCH" && one) {
    fake.writes.push({ method, tenant, path, body });
    if (typeof body.price === "number") fake.prices.set(Number(one[1]), body.price);
    return json(service(Number(one[1])));
  }
  if (method === "POST") {
    fake.writes.push({ method, tenant, path, body });
    return json(path === "/images" ? { path: "Images/synthetic.png" } : { id: 900, ...body });
  }
  if (one) return json(service(Number(one[1])));
  const data = path === "/services" ? [...fake.prices.keys()].map(service)
    : path === "/materials" ? [{ id: 1, cost: 100 }]
    : path === "/categories" ? [{ id: 1, name: "Synthetic", active: true }]
    : [];
  return json({ data, hasMore: false, page: 1 });
}) as typeof fetch;

function resetFake(services = 3, price = 10) {
  fake.writes = [];
  fake.intercept = undefined;
  fake.prices = new Map(Array.from({ length: services }, (_, i) => [101 + i, price]));
}

// ── Application ───────────────────────────────────────────────────────────
interface World { workspaceId: number; ownerId: number; tenantId: number; external: string }
let sequence = 0;
async function world(): Promise<World> {
  const tag = `psg-${++sequence}`;
  const ownerId = (await pool.query("INSERT INTO users (name, email, role) VALUES ($1, $2, 'user') RETURNING id", [tag, `${tag}@example.invalid`])).rows[0].id;
  const workspaceId = (await pool.query(
    "INSERT INTO workspaces (owner_user_id, name, service_titan_app_key_encrypted) VALUES ($1, $2, $3) RETURNING id",
    [ownerId, tag, encryptCredential("synthetic-app-key")])).rows[0].id;
  const external = `77${1000 + sequence}`;
  const tenantId = (await pool.query(
    `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret_encrypted, client_secret, app_key)
     VALUES ($1, $2, $3, $4, $5, '', '') RETURNING id`,
    [workspaceId, tag, external, `client-${tag}`, encryptCredential("synthetic-secret")])).rows[0].id;
  // The execution gate (1A.8B) reads membership and coverage from the database.
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, 'owner', 'admin', 'both')", [workspaceId, ownerId]);
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'growth', 'active', $2, now(), now() + interval '1 day', $3)`,
    [workspaceId, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 5 })]);
  resetFake();
  return { workspaceId, ownerId, tenantId, external };
}

interface As { role?: string; permission?: string; features?: object; userId?: number }
type Call = (method: string, path: string, body?: unknown, as?: As) => Promise<{ status: number; body: any }>;
let call: Call;
let world_: World;
let server: ReturnType<typeof createServer>;
let application: any;

test.before(async () => {
  await initializeBillingFoundation();
  const app = express();
  application = app;
  app.use(express.json({ limit: "1mb" }));
  app.use((req: any, _res, next) => {
    const as = JSON.parse(req.get("x-test-as") ?? "{}");
    req.isAuthenticated = () => true;
    req.user = { id: as.userId ?? world_.ownerId, name: "synthetic", role: as.role ?? "admin", pushPermission: as.permission ?? "both" };
    req.workspace = { id: world_.workspaceId };
    req.entitlements = { administratorExempt: false, hasAccess: true, features: as.features ?? { bulkRepricing: true, controlledRollback: true, pricebookItemLimit: null } };
    next();
  });
  server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  call = async (method, path, body, as = {}) => {
    const res = await realFetch(`${base}/api/${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json", "x-test-as": JSON.stringify(as) },
    });
    const text = await res.text();
    // An unregistered route answers with Express's HTML page, not JSON.
    return { status: res.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text || null };
  };
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  globalThis.fetch = realFetch;
  await pool.end();
});

const history = async (id: number) => (await pool.query("SELECT * FROM push_history WHERE id = $1", [id])).rows[0];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean> | boolean, what: string, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
}
const finished = async (id: number) => {
  await until(async () => ["completed", "failed", "cancelled"].includes((await history(id))?.status), `push ${id}`);
  await until(async () => (await pool.query("SELECT 1 FROM external_tenant_reservations WHERE operation_id = $1 AND status = 'active'", [`push-${id}`])).rowCount === 0, "release");
  return history(id);
};
const pushBody = (over: object = {}) => ({ categoryIds: [1], calculationMode: "gm", targetGmPercent: 40, laborMode: "percent", salesTaxPercent: 0, ...over });
async function setMinimum(w: World, percent: number) {
  await storage.getSettings(w.workspaceId);
  await pool.query("UPDATE settings SET gross_margin_min_percent = $2 WHERE workspace_id = $1", [w.workspaceId, percent]);
}
async function use(): Promise<World> {
  return (world_ = await world());
}
const snapshot = { categoryIds: "[1]", targetMePercent: "40", salesTaxPercent: "0", laborMode: "percent", laborHourlyRate: "0", laborPercent: "7",
  laborBurdenPercent: "20", commissionPercent: "10", commissionBurdenPercent: "20", financingFeePercent: "6" };
const row = async (w: World, status: string, extra: { originalValues?: string | null; [key: string]: unknown } = {}) => {
  let entries = 0;
  try { entries = JSON.parse(extra.originalValues ?? "[]").length; } catch { /* deliberately unreadable */ }
  return (await storage.createPushHistory({
    ...snapshot, tenantId: w.tenantId, status: status as any, pushType: "update", updatedCount: entries, processedCount: entries,
    jobParams: JSON.stringify({ formulaVersion: PRICING_FORMULA_VERSION, calculationMode: "gm", targetGmPercent: 40 }), ...extra,
  } as any)).id;
};
const originals = (entries: Array<[number, number, number]>) =>
  JSON.stringify(entries.map(([serviceId, originalPrice, newPrice]) => ({ serviceId, originalPrice, newPrice, originalCost: 0 })));

// ── Retry ─────────────────────────────────────────────────────────────────
test("SAFEGUARD F4: a retry is refused once the plan no longer includes bulk repricing", async () => {
  const w = await use();
  const first = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody());
  await finished(first.body.historyId);
  await pool.query("UPDATE billing_workspace_subscriptions SET plan_id = 'starter' WHERE workspace_id = $1", [w.workspaceId]);
  resetFake();
  const retried = await call("POST", `push-history/${first.body.historyId}/retry`, {});
  assert.deepEqual([retried.status, retried.body.code], [403, "subscription_ineligible"]);
  assert.equal(fake.writes.length, 0);
  assert.equal(await rowCount(w), 1);
});

/** A workspace member (not an administrator) with access to the connection. */
async function addMember(w: World, name: string) {
  const id = (await pool.query("INSERT INTO users (name, email, role) VALUES ($1, $2, 'user') RETURNING id", [name, `${name}-${w.tenantId}@example.invalid`])).rows[0].id;
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, 'member', 'user', 'both')", [w.workspaceId, id]);
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [id, w.tenantId]);
  return id as number;
}

test("SAFEGUARD F5: a retry can't write a margin below the current company minimum", async () => {
  const w = await use();
  const first = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody({ targetGmPercent: 30 }));
  await finished(first.body.historyId);
  await setMinimum(w, 50);
  const user = { role: "user", permission: "both", userId: await addMember(w, "f5") };
  resetFake();
  const retried = await call("POST", `push-history/${first.body.historyId}/retry`, {}, user);
  assert.deepEqual([retried.status, retried.body.code], [403, "financial_policy_changed"]);
  assert.equal(fake.writes.length, 0);
});

test("OBSERVED F9: the company minimum margin is not applied in the other calculation modes", async () => {
  const w = await use();
  await setMinimum(w, 50);
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  const res = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody({ calculationMode: "me", targetGmPercent: undefined, targetMePercent: 80 }), { role: "user" });
  assert.equal(res.status, 200);
  await finished(res.body.historyId);
  const price = fake.prices.get(101)!;
  assert.ok((price - 100) / price < 0.5, `written price ${price} on parts cost 100 is under the 50% minimum`);
});

// ── Execution-time checks ─────────────────────────────────────────────────
/** Submits through the real route and leaves the job queued. */
async function held_(w: World, as: As = {}): Promise<number> {
  const hold = mock.method(pushQueue, "triggerDrain", async () => {});
  try {
    const res = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody(), as);
    assert.ok(res.body.historyId, JSON.stringify(res.body));
    return res.body.historyId;
  } finally {
    hold.mock.restore();
  }
}

test("SAFEGUARD F6: the worker refuses a job whose requester's access has been removed", async () => {
  const w = await use();
  const userId = await addMember(w, "f6");
  await setMinimum(w, 0);
  const id = await held_(w, { userId, role: "user" });
  await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [w.workspaceId, userId]);
  await pushQueue.triggerDrain();
  assert.equal((await finished(id)).status, "failed");
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD F10: a queued push never follows the connection to a different ServiceTitan tenant", async () => {
  const w = await use();
  const id = await held_(w);
  await pool.query("UPDATE tenants SET tenant_id = '88880001' WHERE id = $1", [w.tenantId]);
  await pushQueue.triggerDrain();
  assert.match((await finished(id)).error_messages, /destination changed/);
  assert.equal(fake.writes.length, 0);
});

// ── Cancellation, deletion and reversal ───────────────────────────────────
test("CONTROL F11: while a push holds its reservation, reversal is refused", async () => {
  const w = await use();
  let id = 0, during = 0;
  const first = await row(w, "completed", { originalValues: originals([[101, 5, 10]]) });
  fake.intercept = async (_m, path) => { if (path === "/materials" && !during) during = (await call("POST", `push-history/${first}/revert`)).status; };
  id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  await finished(id);
  assert.equal(during, 409);
});

test("OBSERVED F8: the reservation is not renewed while loading, so a slow catalog fails the push", { timeout: 40_000 }, async () => {
  const w = await use();
  let other = false;
  fake.intercept = async (_m, path) => {
    if (path !== "/materials") return;
    await sleep(6_000); // longer than the 5 s lease set above (120 s by default)
    const taken = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "revert_push", operationId: "second", workspaceId: w.workspaceId });
    other = taken.acquired;
  };
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  await until(async () => (await history(id)).status === "failed", "failure");
  assert.ok(other, "another operation could take the tenant while the push was still running");
  assert.match((await history(id)).error_messages, /exclusive hold on this ServiceTitan tenant was lost/);
  await pool.query("DELETE FROM external_tenant_reservations WHERE operation_id = 'second'");
});

test("SAFEGUARD 8B.1: a write slower than the lease keeps the job and the tenant hold", { timeout: 40_000 }, async () => {
  const w = await use();
  let taken = true, slow = true;
  fake.intercept = async (method) => {
    if (method !== "PATCH" || !slow) return;
    slow = false;
    await sleep(6_500); // longer than the 5 s lease
    taken = (await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "revert_push", operationId: "second", workspaceId: w.workspaceId })).acquired;
  };
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody({ concurrency: 1, adaptiveConcurrency: false }))).body.historyId;
  const end = await finished(id);
  assert.deepEqual([taken, end.status, end.updated_count], [false, "completed", 3], end.error_messages);
});

test("OBSERVED F12: a partly failed reversal is marked reverted and cannot be run again", async () => {
  const w = await use();
  const id = await row(w, "completed", { originalValues: originals([[101, 5, 10], [102, 6, 10]]) });
  fake.intercept = (method, path) => { if (method === "PATCH" && path === "/services/102") return json({ message: "rejected" }, 400); };
  const res = await call("POST", `push-history/${id}/revert`);
  assert.deepEqual([res.body.status, res.body.reverted, (await history(id)).status], ["partial_revert", 1, "reverted"]);
  fake.intercept = undefined;
  assert.equal((await call("POST", `push-history/${id}/revert`)).status, 400);
  assert.equal(fake.prices.get(102), 10, "still at the pushed price");
});

test("OBSERVED F13: reversal overwrites a price it could not read", async () => {
  const w = await use();
  const id = await row(w, "completed", { originalValues: originals([[101, 5, 10]]) });
  fake.prices.set(101, 99); // changed by someone else in ServiceTitan
  fake.intercept = (method, path) => { if (method === "GET" && path === "/services/101") return json({ message: "no" }, 403); };
  const res = await call("POST", `push-history/${id}/revert`);
  assert.equal(res.status, 200);
  assert.equal(fake.prices.get(101), 5, "outside change overwritten without authorization");
});

// ── Original prices, ambiguity, interruption ──────────────────────────────
test("OBSERVED F2: a write with an uncertain outcome leaves no record of the original price", async () => {
  const w = await use();
  fake.intercept = (method, path, body) => {
    if (method !== "PATCH" || path !== "/services/101") return;
    fake.prices.set(101, body.price); // applied by ServiceTitan, answer lost
    return json({ message: "gateway timeout" }, 504);
  };
  const tenant = (await storage.getTenantWithCredentials(w.tenantId, w.workspaceId))!;
  const result = await processPush({
    tenantId: w.tenantId, historyId: 0, categoryIds: [1], calculationMode: "gm", targetMePercent: 40, targetGmPercent: 40,
    roundUp: false, salesTaxPercent: 0, laborMode: "percent", laborPercent: 7, laborHourlyRate: 0, laborBurdenPercent: 20,
    commissionPercent: 10, commissionBurdenPercent: 20, financingFeePercent: 6,
  }, tenant, { apiOptions: { maxRetries: 0 } });
  assert.equal(result.ambiguous, 1);
  assert.notEqual(fake.prices.get(101), 10, "the price did change");
  assert.deepEqual(JSON.parse(result.originalValues!).map((v: any) => v.serviceId), [102, 103]);
});

test("OBSERVED F7: an uncertain outcome blocks the tenant and no route can clear it", async () => {
  const w = await use();
  const done = await row(w, "completed", { originalValues: originals([[101, 5, 10]]) });
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "bulk_system_push", operationId: "f7", workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  await lock.markExternalTenantReservationAmbiguous(held.reservation.externalTenantKey, held.reservation.ownerToken, "synthetic");
  await pool.query("UPDATE external_tenant_reservations SET lease_expires_at = now() - interval '1 day' WHERE operation_id = 'f7'");
  assert.equal((await call("POST", `push-history/${done}/revert`)).status, 409);
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  assert.equal((await finished(id)).status, "failed");
  assert.equal(fake.writes.length, 0);
});

test("OBSERVED F15: after a worker dies mid-write, the next operation starts without reconciliation", async () => {
  const w = await use();
  const past = new Date(Date.now() - 60_000);
  const dead = await row(w, "in_progress", { externalWritesStarted: true, leaseExpiresAt: past, workerId: "dead" });
  await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "bulk_system_push", operationId: `push-${dead}`, ownerToken: "dead" });
  await pool.query("UPDATE external_tenant_reservations SET lease_expires_at = $2 WHERE operation_id = $1", [`push-${dead}`, past]);
  await pushQueue.recoverExpiredLeases();
  assert.equal((await history(dead)).status, "failed");
  // Retrying that record is now refused (1A.8A), but a new push still starts over the unknown state.
  assert.equal((await call("POST", `push-history/${dead}/retry`, {})).status, 409);
  const next = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody());
  assert.equal((await finished(next.body.historyId)).status, "completed");
});

test("OBSERVED F18: a push waiting on a busy tenant is claimed again and again", async () => {
  const w = await use();
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "create_service", operationId: "hold-f18", workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  const id = await held_(w);
  await pushQueue.triggerDrain();
  await sleep(1_000);
  const attempts = (await history(id)).attempt_count;
  await pool.query("UPDATE push_history SET cancel_requested_at = now() WHERE id = $1", [id]);
  await until(async () => (await history(id)).status !== "in_progress", "loop end");
  await lock.releaseExternalTenantReservation(held.reservation.externalTenantKey, held.reservation.ownerToken);
  assert.ok(attempts > 10, `claimed ${attempts} times in one second`);
});

test("OBSERVED F17: a push in which every update failed is recorded as completed", async () => {
  const w = await use();
  fake.intercept = (method) => { if (method === "PATCH") return json({ message: "rejected" }, 400); };
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  const end = await finished(id);
  assert.deepEqual([end.status, end.updated_count, end.error_count], ["completed", 0, 3]);
});

// ── Other routes that write to ServiceTitan ───────────────────────────────
test("SAFEGUARD F19: an add-only user can't replace the image of an existing service", async () => {
  const w = await use();
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  const res = await call("POST", `servicetitan/${w.tenantId}/services/101/image`,
    { imageData: Buffer.from("x").toString("base64"), filename: "a.png", mimeType: "image/png" }, { role: "user", permission: "add_new_only" });
  assert.deepEqual([res.status, res.body.code], [403, "creation_not_verified"]);
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD F20: the one visible notification carries the creation and the image warning", async () => {
  const { describeCreation } = await import("../client/src/lib/createTask");
  const summary = describeCreation({ label: "Task", name: "Synthetic", price: 1, historyRecorded: true, image: { outcome: "not_attached" } });
  const state = reducer({ toasts: [] }, { type: "ADD_TOAST", toast: { id: "1", title: summary.title, description: summary.description } } as any);
  assert.equal(state.toasts.length, 1);
  assert.match(String(state.toasts[0].description), /was created in ServiceTitan.*image was not attached/);
});

// ── SAFEGUARD: helpers ────────────────────────────────────────────────────
const rowCount = async (w: World) => (await pool.query("SELECT 1 FROM push_history WHERE tenant_id = $1", [w.tenantId])).rowCount;
const audits = async (action: string, historyId: number) => (await pool.query(
  "SELECT actor_user_id, workspace_id, details, outcome, created_at FROM platform_audit_logs WHERE action = $1 AND details->>'historyId' = $2",
  [action, String(historyId)])).rows;
/** Holds ServiceTitan requests matching the filter until released. */
function gate(match: (method: string, path: string) => boolean) {
  let open!: () => void, reached = false;
  const closed = new Promise<void>((r) => { open = r; });
  fake.intercept = async (method, path) => { if (match(method, path)) { reached = true; await closed; } };
  return { open, reached: () => until(() => reached, "the held request") };
}
const ahead = () => new Date(Date.now() + 120_000);
const written = () => ({ updatedCount: 1, processedCount: 1, attemptCount: 1, externalWritesStarted: true, originalValues: originals([[101, 5, 10]]) });
/** Every state from which neither a retry nor a reversal may start. */
const INELIGIBLE: Array<[string, string, object]> = [
  ["queued", "pending", {}],
  ["running", "in_progress", { leaseExpiresAt: ahead() }],
  ["running with an expired lease", "in_progress", { leaseExpiresAt: new Date(Date.now() - 60_000) }],
  ["being cancelled", "in_progress", { leaseExpiresAt: ahead(), cancelRequestedAt: new Date() }],
  ["already reverted", "reverted", { revertedAt: new Date() }],
  ["reversal in progress or interrupted", "completed", { revertedAt: new Date() }],
  ["uncertain writes", "completed", { ambiguousCount: 1 }],
  ["stopped after writing began", "failed", { externalWritesStarted: true }],
];
const settle = (w: World) => pool.query("UPDATE push_history SET status = 'cancelled' WHERE tenant_id = $1 AND status IN ('pending','in_progress')", [w.tenantId]);

// ── SAFEGUARD: removed actions (F1, F16) ──────────────────────────────────
test("SAFEGUARD F1/F16: the removed actions are not registered and write nothing", async () => {
  const w = await use();
  const t = `servicetitan/${w.tenantId}`;
  for (const [method, path] of [
    ["POST", `${t}/test-cost-update/101`], ["POST", `${t}/test-cost-update/101/`], ["POST", `${t}/TEST-COST-UPDATE/101`],
    ["PATCH", `${t}/services/101`], ["PATCH", `${t}/services/101/`], ["PUT", `${t}/services/101`], ["POST", `${t}/services/101`],
  ]) {
    assert.equal((await call(method, path, { price: -25, testValue: 1 })).status, 404, `${method} ${path}`);
  }
  assert.equal(fake.writes.length, 0);
  const routes: string[] = application.router.stack.filter((l: any) => l.route)
    .flatMap((l: any) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path}`));
  assert.ok(routes.length > 50, "route table was read");
  assert.deepEqual(routes.filter((r) => /test-cost|cost-update/i.test(r)), []);
  assert.deepEqual(routes.filter((r) => /^(PATCH|PUT|POST) .*\/services\/:\w+$/.test(r)), []);
  assert.ok(routes.includes("POST /api/servicetitan/:tenantId/services"), "task creation is kept");
  assert.ok(routes.includes("POST /api/servicetitan/:tenantId/services/:serviceId/image"), "image upload is kept");
});

test("SAFEGUARD F1/F16: task creation still works for installation and repair tasks", async () => {
  const w = await use();
  const snapshotFor = (pushType: string) => ({ pushType, targetMePercent: 40, salesTaxPercent: 0, laborMode: "percent", laborHourlyRate: 0,
    laborPercent: 7, laborBurdenPercent: 20, commissionPercent: 10, commissionBurdenPercent: 20, financingFeePercent: 6, roundUp: false });
  for (const pushType of ["new_system", "new_repair"]) {
    const res = await call("POST", `servicetitan/${w.tenantId}/services`,
      { code: `T-${pushType}`, displayName: "New task", description: "d", price: 500, history: snapshotFor(pushType) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  assert.equal(fake.writes.filter((x) => x.method === "POST" && x.path === "/services").length, 2);
});

// ── SAFEGUARD: history deletion (F3) ──────────────────────────────────────
test("SAFEGUARD F3: a running push can't be deleted and keeps its original prices", async () => {
  const w = await use();
  const held = gate((_m, path) => path === "/materials");
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  await held.reached();
  const attempts = await Promise.all([1, 2, 3, 4].map(() => call("DELETE", `push-history/${id}`)));
  assert.deepEqual(attempts.map((a) => a.status), [409, 409, 409, 409]);
  held.open();
  const end = await finished(id);
  assert.equal(JSON.parse(end.original_values).length, 3);
  assert.equal((await call("DELETE", `push-history/${id}`)).status, 409, "completed record with originals");
  assert.equal((await audits("push_history.deleted", id)).length, 0);
});

test("SAFEGUARD F3: records holding evidence or unfinished work are refused", async () => {
  const w = await use();
  const cases: Array<[string, string, object]> = [
    ...INELIGIBLE,
    ["completed with originals", "completed", written()],
    ["cancelled with originals", "cancelled", written()],
    ["updates but no originals", "completed", { updatedCount: 2, processedCount: 2, attemptCount: 1 }],
    ["writes started, no count", "completed", { externalWritesStarted: true, attemptCount: 1 }],
    ["reversal audit", "completed", { attemptCount: 1, revertAudit: "[{}]" }],
    ["new task record", "completed", { pushType: "new_system", attemptCount: 1 }],
    ["older record without a write marker", "completed", {}],
    ["older failed record", "failed", {}],
  ];
  for (const [name, status, extra] of cases) {
    const id = await row(w, status, extra);
    const res = await call("DELETE", `push-history/${id}`);
    assert.equal(res.status, 409, name);
    assert.ok(await history(id), name);
    await settle(w);
  }
  const flagged = await row(w, "failed", { attemptCount: 1 });
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "bulk_system_push", operationId: `push-${flagged}`, workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  await lock.markExternalTenantReservationAmbiguous(held.reservation.externalTenantKey, held.reservation.ownerToken, "synthetic");
  assert.equal((await call("DELETE", `push-history/${flagged}`)).status, 409, "requires reconciliation");
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD F3: a record that never wrote can be deleted once, and the deletion is recorded", async () => {
  const w = await use();
  for (const [status, extra] of [["cancelled", { cancelRequestedAt: new Date() }], ["failed", { attemptCount: 1 }], ["completed", { attemptCount: 1, updatedCount: 0 }]] as const) {
    const id = await row(w, status, extra);
    assert.equal((await call("DELETE", `push-history/${id}`, undefined, { role: "user" })).status, 403);
    const both = await Promise.all([call("DELETE", `push-history/${id}`), call("DELETE", `push-history/${id}`)]);
    assert.equal(both.filter((r) => r.status === 204).length, 1, status);
    assert.equal(await history(id), undefined);
    const [entry, ...more] = await audits("push_history.deleted", id);
    assert.equal(more.length, 0);
    assert.deepEqual([entry.actor_user_id, entry.workspace_id, entry.outcome, entry.details.tenantId, entry.details.pushType, entry.details.previousStatus],
      [w.ownerId, w.workspaceId, "success", w.tenantId, "update", status]);
    assert.ok(entry.created_at);
  }
});

test("SAFEGUARD F3: deletion waits for a concurrent worker change and then refuses", async () => {
  const w = await use();
  const id = await row(w, "failed", { attemptCount: 1 });
  const worker = await pool.connect();
  try {
    await worker.query("BEGIN");
    await worker.query("UPDATE push_history SET external_writes_started = true WHERE id = $1", [id]);
    const deletion = call("DELETE", `push-history/${id}`);
    await sleep(200);
    await worker.query("COMMIT");
    assert.equal((await deletion).status, 409);
  } finally {
    worker.release();
  }
  assert.ok(await history(id));
});

// ── SAFEGUARD: retry and reversal eligibility (F11, F14) ──────────────────
test("SAFEGUARD F11/F14: retry and reversal are refused from every ineligible state, with no writes", async () => {
  const w = await use();
  for (const [name, status, extra] of INELIGIBLE) {
    const id = await row(w, status, { ...written(), ...extra });
    const before = await history(id), rows = await rowCount(w);
    const retry = await call("POST", `push-history/${id}/retry`, {});
    const revert = await call("POST", `push-history/${id}/revert`, { forceOverwrite: true, authorizationReason: "x" });
    assert.equal(retry.status, 409, `retry: ${name}`);
    assert.equal(revert.status, status === "reverted" ? 400 : 409, `revert: ${name}`);
    assert.equal(await rowCount(w), rows, `no new job: ${name}`);
    assert.deepEqual(await history(id), before, `record unchanged: ${name}`);
    await settle(w);
  }
  const failedEarly = await row(w, "failed", { attemptCount: 1, originalValues: originals([[101, 5, 10]]) });
  assert.equal((await call("POST", `push-history/${failedEarly}/revert`)).status, 409, "only completed or cancelled");
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD F11: a running push can't be reverted even with no tenant reservation", async () => {
  const w = await use();
  const held = gate((method) => method === "PATCH");
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  await held.reached();
  await pool.query("UPDATE push_history SET original_values = $2 WHERE id = $1", [id, originals([[101, 5, 10]])]);
  await pool.query("DELETE FROM external_tenant_reservations WHERE operation_id = $1", [`push-${id}`]);
  assert.equal((await call("POST", `push-history/${id}/revert`)).status, 409);
  assert.equal(fake.writes.length, 0);
  held.open();
  await until(async () => (await history(id)).status !== "in_progress", "end");
});

test("SAFEGUARD F11: missing or incomplete recovery evidence refuses reversal with no writes", async () => {
  const w = await use();
  const cases: Array<[string, object, number]> = [
    ["no originals", { originalValues: null }, 400],
    ["empty list", { originalValues: "[]" }, 400],
    ["unreadable", { originalValues: "{not json" }, 409],
    ["fewer originals than updates", { updatedCount: 3, processedCount: 3 }, 409],
    ["no pushed price to compare", { originalValues: JSON.stringify([{ serviceId: 101, originalPrice: 5 }]) }, 409],
    ["negative original", { originalValues: originals([[101, -1, 10]]) }, 409],
  ];
  for (const [name, extra, status] of cases) {
    const id = await row(w, "completed", { ...written(), ...extra });
    assert.equal((await call("POST", `push-history/${id}/revert`)).status, status, name);
    assert.equal((await history(id)).reverted_at, null, name);
  }
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD F11: an eligible reversal runs once when requested many times at once", async () => {
  const w = await use();
  const id = await row(w, "completed", { ...written(), updatedCount: 2, processedCount: 2, originalValues: originals([[101, 5, 10], [102, 6, 10]]) });
  const held = gate((method) => method === "PATCH");
  const all = [1, 2, 3, 4, 5].map(() => call("POST", `push-history/${id}/revert`));
  await held.reached();
  assert.equal((await call("POST", `push-history/${id}/retry`, {})).status, 409, "no retry during a reversal");
  assert.equal((await call("DELETE", `push-history/${id}`)).status, 409, "no deletion during a reversal");
  held.open();
  const results = await Promise.all(all);
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409 || r.status === 400));
  assert.equal(fake.writes.length, 2);
  assert.equal((await history(id)).status, "reverted");
  assert.equal((await call("POST", `push-history/${id}/retry`, {})).status, 409);
  assert.equal((await call("DELETE", `push-history/${id}`)).status, 409, "completed reversal is evidence");
});

test("SAFEGUARD F11: a reversal that wrote nothing can be requested again", async () => {
  const w = await use();
  const id = await row(w, "completed", written());
  const busy = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "create_service", operationId: "busy", workspaceId: w.workspaceId });
  assert.ok(busy.acquired);
  assert.equal((await call("POST", `push-history/${id}/revert`)).status, 409);
  assert.equal((await history(id)).reverted_at, null);
  await lock.releaseExternalTenantReservation(busy.reservation.externalTenantKey, busy.reservation.ownerToken);
  fake.prices.set(101, 99);
  assert.equal((await call("POST", `push-history/${id}/revert`)).body.code, "revert_conflict");
  assert.equal((await history(id)).reverted_at, null);
  fake.prices.set(101, 10);
  assert.equal((await call("POST", `push-history/${id}/revert`)).status, 200);
});

test("SAFEGUARD F14: simultaneous retries queue one job", async () => {
  const w = await use();
  const id = await row(w, "completed", written());
  const held = gate((_m, path) => path === "/materials");
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => call("POST", `push-history/${id}/retry`, {})));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
  assert.equal(await rowCount(w), 2);
  const retried = results.find((r) => r.status === 200)!.body.historyId;
  assert.equal(JSON.parse((await history(retried)).job_params).retryOf, id);
  assert.equal((await call("POST", `push-history/${id}/revert`)).status, 409, "no reversal while its retry runs");
  held.open();
  await finished(retried);
});

test("SAFEGUARD F11/F14: a simultaneous retry and reversal never both start", async () => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const w = await use();
    const id = await row(w, "completed", written());
    const [a, b] = await Promise.all([call("POST", `push-history/${id}/retry`, {}), call("POST", `push-history/${id}/revert`)]);
    assert.equal([a, b].filter((r) => r.status === 200).length, 1, `${a.status}/${b.status}`);
    if (a.status === 200) await finished(a.body.historyId);
  }
});

test("SAFEGUARD 8B: a record without complete pricing parameters can't start a retry", async () => {
  const w = await use();
  const id = await row(w, "completed", { ...written(), jobParams: JSON.stringify({ calculationMode: "gm", targetGmPercent: 40 }) });
  const res = await call("POST", `push-history/${id}/retry`, {});
  assert.deepEqual([res.status, res.body.code], [409, "snapshot_incomplete"]);
  assert.equal(await rowCount(w), 1);
});

// ── SAFEGUARD: cancellation authority (F23) ───────────────────────────────
test("SAFEGUARD F23: only someone who may reprice this tenant can cancel its push", async () => {
  const w = await use();
  const running = await row(w, "in_progress", { leaseExpiresAt: ahead() });
  const queued = await row(w, "pending");
  const attempt = async (as: As) => [
    (await call("POST", `servicetitan/${w.tenantId}/push/cancel`, {}, as)).status,
    (await call("POST", `push-history/${queued}/cancel-queued`, {}, as)).status,
  ];
  assert.deepEqual(await attempt({ role: "user", permission: "reprice_only" }), [403, 403], "tenant not assigned");
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  for (const permission of ["add_new_only", "none"]) {
    assert.deepEqual(await attempt({ role: "user", permission }), [403, 403], permission);
  }
  assert.deepEqual(await attempt({ role: "everyone", permission: "both" }), [403, 403]);
  assert.equal((await history(running)).cancel_requested_at, null);
  assert.equal((await history(queued)).status, "pending");
  assert.equal((await audits("push.cancel_requested", running)).length + (await audits("push.cancelled_queued", queued)).length, 0);

  assert.deepEqual(await attempt({ role: "user", permission: "reprice_only" }), [200, 200]);
  assert.ok((await history(running)).cancel_requested_at);
  assert.equal((await history(queued)).status, "cancelled");
  for (const [action, id] of [["push.cancel_requested", running], ["push.cancelled_queued", queued]] as const) {
    const [entry] = await audits(action, id);
    assert.deepEqual([entry.actor_user_id, entry.workspace_id, entry.details.tenantId, entry.outcome], [w.ownerId, w.workspaceId, w.tenantId, "success"]);
  }
  assert.equal((await call("POST", `servicetitan/${w.tenantId}/push/cancel`, {})).status, 200, "an administrator can stop it");
  await settle(w);
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD F23: a push that finishes first is not reported or recorded as cancelled", async () => {
  const w = await use();
  const id = await row(w, "in_progress", { leaseExpiresAt: ahead() });
  const worker = await pool.connect();
  try {
    await worker.query("BEGIN");
    await worker.query("UPDATE push_history SET status = 'completed' WHERE id = $1", [id]);
    const cancel = call("POST", `servicetitan/${w.tenantId}/push/cancel`, {});
    await sleep(200);
    await worker.query("COMMIT");
    assert.equal((await cancel).status, 409);
  } finally {
    worker.release();
  }
  assert.equal((await history(id)).cancel_requested_at, null);
  assert.equal((await audits("push.cancel_requested", id)).length, 0);
});

// ── SAFEGUARD: isolation and what the screen offers ───────────────────────
test("SAFEGUARD: another workspace can't delete, retry, revert or cancel, and nothing is written", async () => {
  const a = await use();
  const done = await row(a, "completed", written());
  const removable = await row(a, "failed", { attemptCount: 1 });
  const queued = await row(a, "pending");
  const running = await row(a, "in_progress", { leaseExpiresAt: ahead() });
  const b = await use();
  for (const [method, path] of [["DELETE", `push-history/${removable}`], ["POST", `push-history/${done}/retry`], ["POST", `push-history/${done}/revert`],
    ["POST", `push-history/${queued}/cancel-queued`], ["POST", `servicetitan/${a.tenantId}/push/cancel`]]) {
    assert.ok([403, 404].includes((await call(method, path, {})).status), `${method} ${path}`);
  }
  assert.equal((await history(done)).reverted_at, null);
  assert.ok(await history(removable));
  assert.equal((await history(queued)).status, "pending");
  assert.equal((await history(running)).cancel_requested_at, null);
  assert.equal(await rowCount(a), 4);
  assert.equal(await rowCount(b), 0);
  assert.equal(fake.writes.length, 0);
  await settle(a);
});

test("SAFEGUARD: the history list offers only actions the server will accept", async () => {
  const w = await use();
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  const done = await row(w, "completed", written());
  const removable = await row(w, "failed", { attemptCount: 1 });
  const unsure = await row(w, "completed", { ...written(), ambiguousCount: 1 });
  const queued = await row(w, "pending");
  const list = async (as: As = {}) => Object.fromEntries((await call("GET", "push-history", undefined, as)).body.map((i: any) => [i.id, i.actions]));
  const admin = await list();
  const flags = (x: any) => [x.canDelete, x.canRetry, x.canRevert, x.canCancel];
  assert.deepEqual(flags(admin[done]), [false, true, true, false]);
  assert.deepEqual(flags(admin[removable]), [true, true, false, false]);
  assert.deepEqual(flags(admin[unsure]), [false, false, false, false]);
  assert.deepEqual(flags(admin[queued]), [false, false, false, true]);
  assert.match(admin[unsure].notice, /unknown outcome/);
  assert.equal(admin[done].notice, null);
  const addOnly = await list({ role: "user", permission: "add_new_only" });
  assert.deepEqual(flags(addOnly[queued]), [false, false, false, false]);
  assert.deepEqual(flags(addOnly[done]), [false, false, false, false]);
  await settle(w);
});

// ── SAFEGUARD: recovery evidence, unknown states and held operations (1A.8A.1) ─
/** Runs `work` with the application's own setting: Retry and Reversal held. */
async function held<T>(work: () => Promise<T>): Promise<T> {
  heldOperations.retry = heldOperations.reversal = true;
  try { return await work(); } finally { heldOperations.retry = heldOperations.reversal = false; }
}
const two = (entries: unknown[]) => ({ ...written(), updatedCount: 2, processedCount: 2, originalValues: JSON.stringify(entries) });
const entry = (serviceId: unknown, originalPrice: unknown = 5, newPrice: unknown = 10) => ({ serviceId, originalPrice, newPrice });

test("SAFEGUARD 8A.1: duplicate, incomplete, invalid or miscounted evidence can't be reverted", async () => {
  const w = await use();
  const cases: Array<[string, object]> = [
    ["duplicate service", two([entry(101), entry(101, 6)])],
    ["identical duplicate", two([entry(101), entry(101)])],
    ["more originals than updates", { ...two([entry(101), entry(102), entry(103)]) }],
    ["fewer originals than updates", two([entry(101)])],
    ["originals but no updates counted", { ...written(), updatedCount: 0 }],
    ["more updates than processed", { ...two([entry(101), entry(102)]), processedCount: 1 }],
    ["negative count", { ...two([entry(101), entry(102)]), skippedCount: -1 }],
    ["missing entry", two([entry(101), null])],
    ["missing identifier", two([entry(101), { originalPrice: 5, newPrice: 10 }])],
    ["identifier as text", two([entry(101), entry("101")])],
    ["zero identifier", two([entry(101), entry(0)])],
    ["missing original price", two([entry(101), { serviceId: 102, newPrice: 10 }])],
    ["price as text", two([entry(101), entry(102, "5")])],
    ["negative pushed price", two([entry(101), entry(102, 5, -1)])],
    ["new task", { ...written(), pushType: "new_system" }],
  ];
  for (const [name, extra] of cases) {
    const id = await row(w, "completed", extra as any);
    const before = await history(id);
    assert.equal((await call("POST", `push-history/${id}/revert`, { forceOverwrite: true, authorizationReason: "x" })).status, 409, name);
    assert.deepEqual(await history(id), before, `evidence untouched: ${name}`);
  }
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD 8A.1: unknown, unsupported and inconsistent states are refused by every operation", async () => {
  const w = await use();
  const cases: Array<[string, string, object]> = [
    ["unrecognized status", "paused_by_operator", { attemptCount: 1 }],
    ["empty status", "", { attemptCount: 1 }],
    ["status in another case", "Completed", written()],
    ["unrecognized type", "completed", { attemptCount: 1, pushType: "purge" }],
    ["finished but leased", "completed", { attemptCount: 1, leaseExpiresAt: ahead() }],
    ["finished but held by a worker", "failed", { attemptCount: 1, workerId: "w-1" }],
    ["reverted without a time", "reverted", { attemptCount: 1 }],
    ["negative count", "failed", { attemptCount: 1, errorCount: -1 }],
    ["more updates than processed", "completed", { attemptCount: 1, updatedCount: 1, processedCount: 0 }],
    ["failed with updates and no write marker", "failed", { attemptCount: 1, updatedCount: 1, processedCount: 1 }],
  ];
  for (const [name, status, extra] of cases) {
    const id = await row(w, status, extra as any);
    const before = await history(id), rows = await rowCount(w);
    assert.equal((await call("DELETE", `push-history/${id}`)).status, 409, `delete: ${name}`);
    assert.equal((await call("POST", `push-history/${id}/retry`, {})).status, 409, `retry: ${name}`);
    assert.ok([400, 409].includes((await call("POST", `push-history/${id}/revert`)).status), `revert: ${name}`);
    assert.ok([400, 409].includes((await call("POST", `push-history/${id}/cancel-queued`, {})).status), `cancel queued: ${name}`);
    assert.equal((await call("POST", `servicetitan/${w.tenantId}/push/cancel`, {})).status, 409, `cancel running: ${name}`);
    assert.deepEqual(await history(id), before, `record unchanged: ${name}`);
    assert.equal(await rowCount(w), rows);
    const item = (await call("GET", "push-history")).body.find((i: any) => i.id === id);
    assert.deepEqual([item.actions.canDelete, item.actions.canRetry, item.actions.canRevert, item.actions.canCancel], [false, false, false, false], name);
    assert.ok(item.actions.notice, `explained: ${name}`);
  }
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD 8A.1: Retry and Reversal are held for every role, and nothing changes", async () => {
  const w = await use();
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  const id = await row(w, "completed", written()); // eligible on its own merits
  const before = await history(id);
  await held(async () => {
    for (const as of [{}, { role: "user", permission: "both" }, { role: "user", permission: "reprice_only" }]) {
      for (const [operation, body] of [["retry", {}], ["revert", {}], ["revert", { forceOverwrite: true, authorizationReason: "x" }]] as const) {
        const res = await Promise.all([1, 2, 3].map(() => call("POST", `push-history/${id}/${operation}`, body, as)));
        for (const r of res) {
          assert.equal(r.status, 409, `${operation} ${JSON.stringify(as)}`);
          assert.match(r.body.message, /temporarily unavailable/);
        }
      }
      const item = (await call("GET", "push-history", undefined, as)).body.find((i: any) => i.id === id);
      assert.deepEqual([item.actions.canRetry, item.actions.canRevert], [false, false]);
      assert.match(item.actions.held, /temporarily unavailable/);
    }
  });
  assert.deepEqual(await history(id), before, "record and original prices kept");
  assert.equal(await rowCount(w), 1);
  assert.equal((await pool.query("SELECT 1 FROM external_tenant_reservations WHERE operation_id IN ($1, $2)", [`push-${id}`, `revert-${id}`])).rowCount, 0);
  assert.equal(fake.writes.length, 0);
});

test("SAFEGUARD 8A.1: the application ships with Retry and Reversal held", async () => {
  const source = (await import("node:fs")).readFileSync("server/pushHistorySafeguards.ts", "utf8");
  assert.match(source, /export const heldOperations = \{ retry: true, reversal: true \};/);
  assert.doesNotMatch(source, /process\.env/);
});

test("SAFEGUARD 8A.1: customer-facing plan content claims no single-service repricing", async () => {
  const billing = await import("../shared/billing");
  const page = (await import("node:fs")).readFileSync("client/src/pages/Pricing.tsx", "utf8");
  const content = JSON.stringify([billing.COMMERCIAL_PLAN_CATALOG, billing.COMMERCIAL_FEATURE_COMPARISON, billing.COMMERCIAL_PRICING_FAQS]) + page;
  assert.doesNotMatch(content, /single[- ](item|service)[^"]{0,40}repric/i);
  assert.match(content, /Single-item ServiceTitan creation \+ Saved Quotes/);
  assert.match(content, /Single-service creation & saved quotes/);
  assert.match(content, /Bulk installation & repair pricebook repricing/);
});
