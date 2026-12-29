/**
 * Phase 6G.12F.6C.1A.8: investigation of ServiceTitan push safeguards. NOTHING HERE IS FIXED YET.
 *
 * Every "OBSERVED" test asserts what the application does today, so that each finding is reproducible.
 * A correction is expected to make its test fail; replace it then with the approved behaviour.
 * "CONTROL" tests record a protection that does work.
 *
 * ServiceTitan is an in-process fake installed over fetch. Synthetic data, disposable database.
 */
// Short worker lease, read when the modules load, so lease expiry happens in seconds.
process.env.PUSH_WORKER_LEASE_MS = "5000";
process.env.SESSION_SECRET = "synthetic-push-safeguard-test-secret-0123456789";

import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import esbuild from "esbuild";
import { pool } from "./db";

const { storage } = await import("./storage");
const { initializeBillingFoundation } = await import("./billingState");
const { registerRoutes } = await import("./routes");
const { encryptCredential } = await import("./credentialEncryption");
const { pushQueue } = await import("./pushQueue");
const { processPush, processClaimedPushJob } = await import("./pushProcessor");
const lock = await import("./externalTenantLock");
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
  resetFake();
  return { workspaceId, ownerId, tenantId, external };
}

interface As { role?: string; permission?: string; features?: object; userId?: number }
type Call = (method: string, path: string, body?: unknown, as?: As) => Promise<{ status: number; body: any }>;
let call: Call;
let world_: World;
let server: ReturnType<typeof createServer>;

test.before(async () => {
  await initializeBillingFoundation();
  const app = express();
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
    return { status: res.status, body: text ? JSON.parse(text) : null };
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
const row = async (w: World, status: string, extra: object = {}) => (await storage.createPushHistory({
  ...snapshot, tenantId: w.tenantId, status: status as any, pushType: "update",
  jobParams: JSON.stringify({ calculationMode: "gm", targetGmPercent: 40 }), ...extra,
} as any)).id;
const originals = (entries: Array<[number, number, number]>) =>
  JSON.stringify(entries.map(([serviceId, originalPrice, newPrice]) => ({ serviceId, originalPrice, newPrice, originalCost: 0 })));

// ── Retry ─────────────────────────────────────────────────────────────────
test("OBSERVED F4: retry repeats a bulk reprice for a plan that may no longer bulk reprice", async () => {
  const w = await use();
  const first = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody());
  await finished(first.body.historyId);
  const starter = { features: { bulkRepricing: false, controlledRollback: false } };
  assert.equal((await call("POST", `servicetitan/${w.tenantId}/push`, pushBody(), starter)).body.code, "plan_entitlement_required");
  resetFake();
  const retried = await call("POST", `push-history/${first.body.historyId}/retry`, {}, starter);
  assert.equal(retried.status, 200);
  await finished(retried.body.historyId);
  assert.equal(fake.writes.length, 3, "live prices written");
});

test("OBSERVED F5: retry writes a margin below the company minimum that a new push would refuse", async () => {
  const w = await use();
  const first = await call("POST", `servicetitan/${w.tenantId}/push`, pushBody({ targetGmPercent: 30 }));
  await finished(first.body.historyId);
  await setMinimum(w, 50);
  const user = { role: "user", permission: "both" };
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  assert.equal((await call("POST", `servicetitan/${w.tenantId}/push`, pushBody({ targetGmPercent: 30 }), user)).status, 400);
  resetFake();
  const retried = await call("POST", `push-history/${first.body.historyId}/retry`, {}, user);
  assert.equal(retried.status, 200);
  await finished(retried.body.historyId);
  assert.equal(fake.writes.length, 3);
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

test("OBSERVED F14: retry accepts a push that is still waiting, creating a duplicate", async () => {
  const w = await use();
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "create_service", operationId: "hold-f14", workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  const waiting = await row(w, "pending", { cancelRequestedAt: new Date() });
  const retried = await call("POST", `push-history/${waiting}/retry`, {});
  assert.equal(retried.status, 200);
  assert.notEqual(retried.body.historyId, waiting);
  await pool.query("UPDATE push_history SET cancel_requested_at = now() WHERE id = $1", [retried.body.historyId]);
  // No worker loop runs in tests, so drive the queue until the retried job has been swept.
  await until(async () => {
    await pushQueue.triggerDrain();
    return (await history(retried.body.historyId)).status === "cancelled";
  }, "retry cancelled");
  await lock.releaseExternalTenantReservation(held.reservation.externalTenantKey, held.reservation.ownerToken);
});

// ── Execution-time checks ─────────────────────────────────────────────────
test("OBSERVED F6: the worker writes after the requester's access has been removed", async () => {
  const w = await use();
  const removed = (await pool.query("INSERT INTO users (name, email, role, push_permission) VALUES ('gone', $1, 'user', 'none') RETURNING id", [`gone-${w.tenantId}@example.invalid`])).rows[0].id;
  // No membership, no tenant assignment, no permission, and no subscription record at all.
  const id = await row(w, "pending", { pushedByUserId: removed });
  await pushQueue.triggerDrain();
  assert.equal((await finished(id)).status, "completed");
  assert.equal(fake.writes.length, 3);
});

test("OBSERVED F10: a queued push follows the connection to a different ServiceTitan tenant", async () => {
  const w = await use();
  const id = await row(w, "pending");
  await pool.query("UPDATE tenants SET tenant_id = '88880001' WHERE id = $1", [w.tenantId]);
  await pushQueue.triggerDrain();
  await finished(id);
  assert.deepEqual([...new Set(fake.writes.map((x) => x.tenant))], ["88880001"]);
});

// ── Cancellation, deletion and reversal ───────────────────────────────────
test("OBSERVED F3: a running push record can be deleted; writing continues and the original prices are lost", async () => {
  const w = await use();
  let deleted = 0;
  fake.intercept = async (_method, path) => {
    // Deleted while the catalog is still loading, before the first write.
    if (path !== "/materials" || deleted) return;
    const { rows: [running] } = await pool.query("SELECT id FROM push_history WHERE tenant_id = $1 AND status = 'in_progress'", [w.tenantId]);
    deleted = (await call("DELETE", `push-history/${running.id}`)).status;
  };
  const id = (await call("POST", `servicetitan/${w.tenantId}/push`, pushBody())).body.historyId;
  await until(() => fake.writes.length === 3, "writes after deletion");
  await sleep(200);
  assert.equal(deleted, 204);
  assert.equal(await history(id), undefined, "nothing records the prices that were replaced");
});

test("OBSERVED F11: reversal does not check that the push has finished", async () => {
  const w = await use();
  const id = await row(w, "in_progress", { originalValues: originals([[101, 5, 10]]), leaseExpiresAt: new Date(Date.now() + 60_000) });
  const res = await call("POST", `push-history/${id}/revert`);
  assert.equal(res.status, 200);
  assert.equal((await history(id)).status, "reverted");
  assert.equal(fake.prices.get(101), 5);
});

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
  assert.match((await history(id)).error_messages, /ownership lost/);
  await pool.query("DELETE FROM external_tenant_reservations WHERE operation_id = 'second'");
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
  const next = await call("POST", `push-history/${dead}/retry`, {});
  assert.equal((await finished(next.body.historyId)).status, "completed");
});

test("OBSERVED F18: a push waiting on a busy tenant is claimed again and again", async () => {
  const w = await use();
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "create_service", operationId: "hold-f18", workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  const id = await row(w, "pending");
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
test("OBSERVED F1: the cost test action writes to the live pricebook and does not restore it", async () => {
  const w = await use();
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "bulk_system_push", operationId: "f1", workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  const res = await call("POST", `servicetitan/${w.tenantId}/test-cost-update/101`, {}, { features: { bulkRepricing: false } });
  assert.equal(res.status, 200);
  assert.deepEqual(fake.writes.map((x) => Object.keys(x.body)[0]), ["laborCost", "estimatedCost", "estimatedLaborCost", "cost", "hours"]);
  assert.equal(fake.writes.at(-1)!.body.hours, 10, "the fake reports hours unchanged, so no restore is sent");
  await lock.releaseExternalTenantReservation(held.reservation.externalTenantKey, held.reservation.ownerToken);
});

test("OBSERVED F16: single-item reprice accepts a negative price during another operation, with no history", async () => {
  const w = await use();
  const held = await lock.acquireExternalTenantReservation({ externalTenantId: w.external, environment: "production", operationType: "bulk_system_push", operationId: "f16", workspaceId: w.workspaceId });
  assert.ok(held.acquired);
  await setMinimum(w, 50);
  assert.equal((await call("PATCH", `servicetitan/${w.tenantId}/services/101`, { price: -25 })).status, 200);
  assert.equal(fake.prices.get(101), -25);
  assert.equal((await pool.query("SELECT 1 FROM push_history WHERE tenant_id = $1", [w.tenantId])).rowCount, 0);
  await lock.releaseExternalTenantReservation(held.reservation.externalTenantKey, held.reservation.ownerToken);
});

test("OBSERVED F19: an add-only user can replace the image of an existing service", async () => {
  const w = await use();
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [w.ownerId, w.tenantId]);
  const res = await call("POST", `servicetitan/${w.tenantId}/services/101/image`,
    { imageData: Buffer.from("x").toString("base64"), filename: "a.png", mimeType: "image/png" }, { role: "user", permission: "add_new_only" });
  assert.equal(res.status, 200);
  assert.deepEqual(fake.writes.map((x) => `${x.method} ${x.path}`), ["POST /images", "PATCH /services/101"]);
});

test("OBSERVED F20: the success message replaces the image warning", () => {
  let state = reducer({ toasts: [] }, { type: "ADD_TOAST", toast: { id: "1", title: "Task Created", description: "image upload failed" } } as any);
  state = reducer(state, { type: "ADD_TOAST", toast: { id: "2", title: "Success" } } as any);
  assert.deepEqual(state.toasts.map((t: any) => t.title), ["Success"]);
});
