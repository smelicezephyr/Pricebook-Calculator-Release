/**
 * Destination binding and execution-time authorization for queued bulk repricing (6G.12F.6C.1A.8B): F6 and F10.
 *
 * Jobs are submitted through the real routes, held in the queue, then run by the real worker after something
 * changes. ServiceTitan is an in-process fake installed over fetch. Synthetic data, disposable database.
 * The "8B.1" tests cover every resend of a write (since 8C.2 only after a 401), and worker ownership. The "8B.2" tests at the end cover
 * reservation identity, leases judged by the database clock, and single-task creation.
 */
process.env.SESSION_SECRET = "synthetic-execution-authorization-secret-0123456789";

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
const { processClaimedPushJob } = await import("./pushProcessor");
const lock = await import("./externalTenantLock");
const { clearServiceTitanTokenCache } = await import("./servicetitan");

// ── Fake ServiceTitan ─────────────────────────────────────────────────────
interface Call_ { method: string; tenant: string; host: string; path: string }
const fake = {
  requests: [] as Call_[],
  prices: new Map<number, number>(),
  limit: null as number | null,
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
const audits = async (historyId: number) => (await pool.query(
  "SELECT action, actor_user_id, workspace_id, details, outcome, created_at FROM platform_audit_logs WHERE action LIKE 'push.execution%' AND details->>'historyId' = $1 ORDER BY id",
  [String(historyId)])).rows;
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

/** A refusal before execution: nothing sent to ServiceTitan at all, explained and audited. */
async function assertRefused(id: number, code: string, message: RegExp) {
  const end = await run(id);
  assert.equal(end.status, "failed");
  assert.equal(end.updated_count, 0);
  assert.equal(end.external_writes_started, false);
  assert.deepEqual(fake.requests, [], "no provider request of any kind");
  assert.match(end.error_messages, message);
  assert.match(end.error_messages, /No changes were made in ServiceTitan/);
  const [entry, ...more] = await audits(id);
  assert.equal(more.length, 0);
  assert.equal(entry.action, "push.execution_refused");
  assert.equal(entry.outcome, "denied");
  assert.equal(entry.details.code, code);
  assert.ok(entry.details.stage && entry.details.tenantId && entry.details.operation && entry.created_at);
  assert.deepEqual([entry.details.confirmed, entry.details.attempted, entry.details.uncertain], [0, 0, 0]);
}

/** The connection form always sends the whole connection. */
const edit = (w: World, changes: object) => ({ name: "Synthetic", tenantId: w.external, clientId: "", clientSecret: "", ...changes });

// ── Valid execution and the snapshot ──────────────────────────────────────
for (const k of KINDS) {
  test(`${k.kind}: an authorized push runs against the submitted destination with a server-made snapshot`, async () => {
    const w = await world();
    const forged = { execution: { workspaceId: 1, externalTenantId: "1" }, workspaceId: 1, externalTenantId: "1", environment: "integration", initiatingUserId: 1 };
    const id = await queue(k, forged);
    const params = JSON.parse((await history(id)).job_params);
    const { pricingDigest, submittedAt, ...snapshot } = params.execution;
    assert.deepEqual(snapshot, {
      version: 1, workspaceId: w.workspaceId, tenantRecordId: w.tenantId, externalTenantId: w.external, environment: "production",
      apiBaseUrl: "https://api.servicetitan.io", authUrl: "https://auth.servicetitan.io/connect/token",
      initiatingUserId: w.memberId, operation: k.operation, formulaVersion: params.formulaVersion, subscriptionExemption: false,
    });
    assert.match(pricingDigest, /^[0-9a-f]{64}$/);
    assert.ok(!Number.isNaN(Date.parse(submittedAt)));
    const end = await run(id);
    assert.equal(end.status, "completed", end.error_messages);
    assert.equal(end.updated_count, 3);
    assert.equal(writes().length, 3);
    assert.deepEqual([...new Set(fake.requests.map((r) => `${r.host} ${r.tenant}`))], [`api.servicetitan.io ${w.external}`]);
    assert.equal((await audits(id)).length, 0);
    const listed = (await call("GET", "push-history", undefined, "owner")).body.find((i: any) => i.id === id);
    assert.equal(JSON.parse(listed.jobParams).execution, undefined, "snapshot is not sent to the browser");
    assert.equal(JSON.parse((await call("GET", `push-history/${id}`, undefined, "owner")).body.jobParams).execution, undefined);
  });
}

// ── Changes while queued ──────────────────────────────────────────────────
const patchSnapshot = (id: number, patch: object) => pool.query(
  "UPDATE push_history SET job_params = jsonb_set(job_params::jsonb, '{execution}', (job_params::jsonb->'execution') || $2::jsonb)::text WHERE id = $1",
  [id, JSON.stringify(patch)]);
const otherWorkspace = async () => (await pool.query("INSERT INTO workspaces (owner_user_id, name) VALUES ($1, 'other') RETURNING id", [current.ownerId])).rows[0].id;
const member = (set: string) => sql(`UPDATE workspace_memberships SET ${set} WHERE workspace_id = $1 AND user_id = $2`, [current.workspaceId, current.memberId]);
const subscription = (set: string) => sql(`UPDATE billing_workspace_subscriptions SET ${set} WHERE workspace_id = $1`, [current.workspaceId]);

const QUEUED_CHANGES: Array<[string, string, RegExp, (id: number) => Promise<unknown>]> = [
  ["external tenant ID changed", "destination_changed", /destination changed/i, () => sql("UPDATE tenants SET tenant_id = '88880001' WHERE id = $1", [current.tenantId])()],
  ["authorized for integration, now production", "destination_changed", /destination changed/i,
    (id) => patchSnapshot(id, { environment: "integration", apiBaseUrl: "https://api-integration.servicetitan.io", authUrl: "https://auth-integration.servicetitan.io/connect/token" })],
  ["tenant moved to another workspace", "tenant_unavailable", /connection is no longer available/i,
    async () => pool.query("UPDATE tenants SET workspace_id = $2 WHERE id = $1", [current.tenantId, await otherWorkspace()])],
  ["tenant deleted", "tenant_unavailable", /connection is no longer available/i, () => sql("DELETE FROM tenants WHERE id = $1", [current.tenantId])()],
  ["tenant deactivated", "tenant_unavailable", /connection is no longer available/i, () => sql("UPDATE tenants SET is_active = false WHERE id = $1", [current.tenantId])()],
  ["user removed from workspace", "workspace_access_removed", /workspace access.*removed/i,
    () => sql("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [current.workspaceId, current.memberId])()],
  ["user suspended", "account_unavailable", /account.*not active/i, () => sql("UPDATE users SET app_status = 'suspended' WHERE id = $1", [current.memberId])()],
  ["user suspended, platform administrator", "account_unavailable", /account.*not active/i,
    () => sql("UPDATE users SET app_status = 'suspended', platform_role = 'super_admin' WHERE id = $1", [current.memberId])()],
  ["platform administrator without membership", "workspace_access_removed", /workspace access.*removed/i, async () => {
    await pool.query("UPDATE users SET platform_role = 'super_admin', role = 'admin', push_permission = 'both' WHERE id = $1", [current.memberId]);
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [current.workspaceId, current.memberId]);
  }],
  ["workspace suspended", "workspace_unavailable", /workspace is not active/i, () => sql("UPDATE workspaces SET status = 'suspended' WHERE id = $1", [current.workspaceId])()],
  ["tenant assignment revoked", "tenant_access_removed", /tenant access.*removed/i, () => sql("DELETE FROM user_tenant_access WHERE user_id = $1", [current.memberId])()],
  ["permission changed to add-only", "permission_removed", /push permission.*removed/i, () => member("push_permission = 'add_new_only'")()],
  ["permission changed to none", "permission_removed", /push permission.*removed/i, () => member("push_permission = 'none'")()],
  // The account-wide role and permission are generous here: they must not be used instead of the workspace's.
  ["role downgraded", "permission_removed", /push permission.*removed/i, async () => {
    await member("app_role = 'everyone'")();
    await pool.query("UPDATE users SET role = 'admin', push_permission = 'both' WHERE id = $1", [current.memberId]);
  }],
  ["plan no longer includes bulk repricing", "subscription_ineligible", /subscription no longer permits/i, () => subscription("plan_id = 'starter'")()],
  ["workspace coverage lapsed", "subscription_ineligible", /subscription no longer permits/i, () => subscription("paid_through = now() - interval '1 minute'")()],
  ["minimum margin raised", "financial_policy_changed", /minimum gross margin/i,
    () => sql("UPDATE settings SET gross_margin_min_percent = 50 WHERE workspace_id = $1", [current.workspaceId])()],
  ["execution snapshot missing", "snapshot_incomplete", /information is incomplete/i,
    (id) => pool.query("UPDATE push_history SET job_params = (job_params::jsonb - 'execution')::text WHERE id = $1", [id])],
  ["job parameters malformed", "snapshot_incomplete", /information is incomplete/i, (id) => pool.query("UPDATE push_history SET job_params = '{not json' WHERE id = $1", [id])],
  ["job parameters missing", "snapshot_incomplete", /information is incomplete/i, (id) => pool.query("UPDATE push_history SET job_params = NULL WHERE id = $1", [id])],
  ["job parameters not an object", "snapshot_incomplete", /information is incomplete/i, (id) => pool.query("UPDATE push_history SET job_params = 'null' WHERE id = $1", [id])],
  ["unknown snapshot version", "snapshot_incomplete", /information is incomplete/i, (id) => patchSnapshot(id, { version: 2 })],
  ["snapshot without environment", "snapshot_incomplete", /information is incomplete/i, (id) => patchSnapshot(id, { environment: null })],
  ["approved pricing altered", "snapshot_incomplete", /information is incomplete/i,
    (id) => pool.query("UPDATE push_history SET job_params = jsonb_set(job_params::jsonb, '{targetGmPercent}', '5')::text WHERE id = $1", [id])],
  ["selected categories altered", "snapshot_incomplete", /information is incomplete/i, (id) => pool.query("UPDATE push_history SET category_ids = '[1,2]' WHERE id = $1", [id])],
  ["initiating user missing", "snapshot_incomplete", /information is incomplete/i, (id) => pool.query("UPDATE push_history SET pushed_by_user_id = NULL WHERE id = $1", [id])],
  ["initiating user replaced", "snapshot_incomplete", /information is incomplete/i, (id) => pool.query("UPDATE push_history SET pushed_by_user_id = $2 WHERE id = $1", [id, current.ownerId])],
];

for (const k of KINDS) {
  for (const [name, code, message, change] of QUEUED_CHANGES) {
    test(`${k.kind}: queued job refused — ${name}`, async () => {
      await world();
      const id = await queue(k);
      await change(id);
      await assertRefused(id, code, message);
    });
  }

  test(`${k.kind}: queued job refused — connection now resolves to the local test environment`, async () => {
    await world();
    const id = await queue(k);
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      await pool.query("UPDATE tenants SET client_id = 'synthetic-dev-other' WHERE id = $1", [current.tenantId]);
      await assertRefused(id, "destination_changed", /destination changed/i);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  test(`${k.kind}: secret rotation and a new client ID keep the same destination and still run`, async () => {
    const w = await world();
    const id = await queue(k);
    const res = await call("PUT", `tenants/${w.tenantId}`, edit(w, { clientSecret: "rotated-client-secret", clientId: "rotated-client" }), "owner");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await run(id)).status, "completed");
    assert.deepEqual([...new Set(writes().map((r) => r.tenant))], [w.external]);
  });

  // ── Reclaimed and requeued jobs ─────────────────────────────────────────
  const interrupted = (id: number) => pool.query(
    "UPDATE push_history SET status = 'in_progress', worker_id = 'dead', attempt_count = 1, lease_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);

  test(`${k.kind}: a reclaimed job is checked again before it runs`, async () => {
    await world();
    const id = await queue(k);
    await interrupted(id);
    await member("push_permission = 'none'")();
    await assertRefused(id, "permission_removed", /push permission.*removed/i);
    assert.equal((await audits(id))[0].details.stage, "reclaim");
  });

  test(`${k.kind}: a reclaimed job that is still authorized runs at the same destination`, async () => {
    const w = await world();
    const id = await queue(k);
    await interrupted(id);
    assert.equal((await run(id)).status, "completed");
    assert.deepEqual([...new Set(writes().map((r) => r.tenant))], [w.external]);
  });

  // ── Changes during execution ────────────────────────────────────────────
  test(`${k.kind}: authorization revoked while the catalog loads stops before any write`, async () => {
    await world();
    const id = await queue(k);
    fake.intercept = async (_m, path) => { if (path === "/materials") await member("push_permission = 'add_new_only'")(); };
    const end = await run(id);
    assert.equal(writes().length, 0);
    assert.deepEqual([end.status, end.updated_count, end.external_writes_started], ["failed", 0, false]);
    assert.match(end.error_messages, /push permission.*removed/i);
    assert.match(end.error_messages, /No changes were made/);
    const [entry] = await audits(id);
    assert.deepEqual([entry.action, entry.details.stage, entry.details.code], ["push.execution_refused", "before_write_batch", "permission_removed"]);
  });

  const MID_CHANGES: Array<[string, string, () => Promise<unknown>]> = [
    ["permission removed", "permission_removed", () => member("push_permission = 'none'")()],
    ["account suspended", "account_unavailable", () => sql("UPDATE users SET app_status = 'suspended' WHERE id = $1", [current.memberId])()],
    ["destination changed", "destination_changed", () => sql("UPDATE tenants SET tenant_id = '88880002' WHERE id = $1", [current.tenantId])()],
    ["coverage lapsed", "subscription_ineligible", () => subscription("paid_through = now() - interval '1 minute'")()],
    ["the hold on the ServiceTitan tenant was lost", "reservation_lost",
      () => sql("DELETE FROM external_tenant_reservations WHERE workspace_id = $1", [current.workspaceId])()],
    ["minimum margin raised", "financial_policy_changed", () => sql("UPDATE settings SET gross_margin_min_percent = 50 WHERE workspace_id = $1", [current.workspaceId])()],
  ];
  for (const [name, code, change] of MID_CHANGES) {
    test(`${k.kind}: ${name} during a multi-batch push sends no further batch and keeps what was done`, async () => {
      const w = await world();
      const id = await queue(k, { concurrency: 1, adaptiveConcurrency: false });
      fake.intercept = async (method) => { if (method === "PATCH") await change(); };
      const end = await run(id);
      assert.deepEqual(writes().map((r) => [r.tenant, r.path]), [[w.external, "/services/101"]]);
      assert.deepEqual([end.status, end.updated_count], ["cancelled", 1]);
      assert.deepEqual(JSON.parse(end.original_values).map((v: any) => [v.serviceId, v.originalPrice]), [[101, 10]]);
      assert.match(end.error_messages, /Stopped after 1 of 3 price updates/);
      const [entry] = await audits(id);
      assert.deepEqual([entry.action, entry.details.code, entry.details.confirmed, entry.details.attempted, entry.details.uncertain],
        ["push.execution_stopped", code, 1, 1, 0]);
    });
  }

  // 8C.2: a 429 doesn't show the price was left alone, so it is as uncertain as a 504.
  for (const [status, uncertain] of [[429, 1], [504, 1]] as const) {
    test(`${k.kind}: a ${status} answer is not retried once authorization is gone`, async () => {
      await world();
      const id = await queue(k, { concurrency: 1, adaptiveConcurrency: false });
      fake.intercept = async (method) => {
        if (method !== "PATCH") return;
        await member("push_permission = 'none'")();
        return json({ message: "synthetic" }, status);
      };
      const end = await run(id);
      assert.equal(writes().length, 1, "no second attempt");
      assert.deepEqual([end.updated_count, end.ambiguous_count], [0, uncertain]);
      assert.notEqual(end.status, "completed");
      const held = await pool.query("SELECT status FROM external_tenant_reservations WHERE operation_id = $1", [`push-${id}`]);
      assert.equal(held.rows[0]?.status, uncertain ? "ambiguous_reconciliation_required" : undefined);
      if (uncertain) assert.match(end.error_messages, /reconcil|check them in ServiceTitan/i);
      await pool.query("DELETE FROM external_tenant_reservations WHERE operation_id = $1", [`push-${id}`]);
    });
  }

  // ── Connection edits against active work ────────────────────────────────
  test(`${k.kind}: the destination can't be changed or removed while a push is queued or running`, async () => {
    const w = await world();
    const id = await queue(k);
    const attempts = async () => [
      (await call("PUT", `tenants/${w.tenantId}`, edit(w, { tenantId: "77770001" }), "owner")).status,
      (await call("DELETE", `tenants/${w.tenantId}`, undefined, "owner")).status,
    ];
    assert.deepEqual(await attempts(), [409, 409], "queued");
    assert.equal((await call("PUT", `tenants/${w.tenantId}`, edit(w, { name: "Renamed" }), "owner")).status, 200);
    let during: number[] = [];
    fake.intercept = async (_m, path) => { if (path === "/materials") during = await attempts(); };
    assert.equal((await run(id)).status, "completed");
    assert.deepEqual(during, [409, 409], "running");
    assert.equal((await call("PUT", `tenants/${w.tenantId}`, edit(w, { tenantId: "77770001" }), "owner")).status, 200, "allowed once finished");
  });

  test(`${k.kind}: a submission racing a destination edit never writes to the new destination`, async () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const w = await world();
      const hold = mock.method(pushQueue, "triggerDrain", async () => {});
      let push, edit_;
      try {
        [push, edit_] = await Promise.all([
          call("POST", `servicetitan/${w.tenantId}/${k.route}`, pushBody()),
          call("PUT", `tenants/${w.tenantId}`, edit(w, { tenantId: `55${1000 + sequence}` }), "owner"),
        ]);
      } finally {
        hold.mock.restore();
      }
      assert.ok([200, 409].includes(edit_.status), JSON.stringify(edit_.body));
      if (push.status === 200 || push.status === 202) {
        await run(push.body.historyId);
        const tenants = [...new Set(writes().map((r) => r.tenant))];
        const submitted = JSON.parse((await history(push.body.historyId)).job_params).execution.externalTenantId;
        assert.ok(tenants.every((t) => t === submitted), `${tenants} vs ${submitted} (edit ${edit_.status})`);
      } else {
        assert.equal(push.status, 409, JSON.stringify(push.body));
        assert.equal(fake.requests.length, 0);
      }
    }
  });

  test(`${k.kind}: a submission is refused without workspace authority, whatever the request claims`, async () => {
    const w = await world();
    await member("push_permission = 'add_new_only'")();
    const res = await call("POST", `servicetitan/${w.tenantId}/${k.route}`, pushBody());
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "permission_removed");
    assert.equal((await pool.query("SELECT 1 FROM push_history WHERE tenant_id = $1", [w.tenantId])).rowCount, 0);
    assert.equal(fake.requests.length, 0);
    const audit = await pool.query("SELECT 1 FROM platform_audit_logs WHERE action = 'push.execution_refused' AND workspace_id = $1 AND details->>'stage' = 'submission'", [w.workspaceId]);
    assert.equal(audit.rowCount, 1);
  });
}

test("two workers can't both claim one job", async () => {
  await world();
  const id = await queue(KINDS[0]);
  const claims = await Promise.all([pushQueue.claimNextJob("one"), pushQueue.claimNextJob("two")]);
  assert.equal(claims.filter((c) => c?.id === id).length, 1);
  assert.equal(claims.filter(Boolean).length, 1);
  await pool.query("UPDATE push_history SET status = 'cancelled' WHERE id = $1", [id]);
});

test("no credential or token is stored in job data, history or audit records", async () => {
  await world();
  const done = await queue(KINDS[0]);
  await run(done);
  const refused = await queue(KINDS[1]);
  await member("push_permission = 'none'")();
  await run(refused);
  const stored = JSON.stringify([
    (await pool.query("SELECT * FROM push_history")).rows,
    (await pool.query("SELECT * FROM platform_audit_logs WHERE action LIKE 'push.%'")).rows,
  ]);
  assert.doesNotMatch(stored, /synthetic-client-secret|synthetic-app-key|synthetic-access-token|client-exa-/);
});

test("Retry and Reversal remain unavailable", async () => {
  await world();
  const id = await queue(KINDS[0]);
  await run(id);
  for (const operation of ["retry", "revert"]) {
    const res = await call("POST", `push-history/${id}/${operation}`, {}, "owner");
    assert.equal(res.status, 409);
    assert.match(res.body.message, /temporarily unavailable/);
  }
});

// ── 8B.1: every further write attempt is re-authorized ────────────────────
/** A provider refusal that asks to be retried at once. */
const answer = (status: number, retryAfter = "0") =>
  new Response(JSON.stringify({ message: "synthetic" }), { status, headers: { "content-type": "application/json", "retry-after": retryAfter } });
const ONE_AT_A_TIME = { concurrency: 1, adaptiveConcurrency: false };
/** The first write gets `status`; `then` happens before the worker can react. Later writes are normal. */
function failFirstWrite(status: number, then: () => unknown = () => {}) {
  let failed = false;
  fake.intercept = async (method) => {
    if (method !== "PATCH" || failed) return;
    failed = true;
    await then();
    return answer(status);
  };
}
const cancel = (id: number) => pool.query("UPDATE push_history SET cancel_requested_at = now() WHERE id = $1", [id]);
const dropReservation = () => pool.query("DELETE FROM external_tenant_reservations WHERE workspace_id = $1", [current.workspaceId]);
const clearReservations = () => pool.query("DELETE FROM external_tenant_reservations");
const reservation = async (id: number) => (await pool.query("SELECT * FROM external_tenant_reservations WHERE operation_id = $1", [`push-${id}`])).rows[0];
const sent = (w: World) => writes().map((r) => {
  assert.deepEqual([r.host, r.tenant], ["api.servicetitan.io", w.external], "never another tenant or environment");
  return r.path;
});

const WITHDRAWN: Array<[string, string, (id: number) => Promise<unknown>]> = [
  ["push permission revoked", "permission_removed", () => member("push_permission = 'none'")()],
  ["workspace membership removed", "workspace_access_removed",
    () => sql("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [current.workspaceId, current.memberId])()],
  ["tenant assignment lost", "tenant_access_removed", () => sql("DELETE FROM user_tenant_access WHERE user_id = $1", [current.memberId])()],
  ["destination changed", "destination_changed", () => sql("UPDATE tenants SET tenant_id = '88880003' WHERE id = $1", [current.tenantId])()],
  ["cancellation requested", "cancelled", cancel],
  ["reservation lost", "reservation_lost", dropReservation],
  ["reservation expired", "reservation_lost", () => sql("UPDATE external_tenant_reservations SET lease_expires_at = now() - interval '1 minute' WHERE workspace_id = $1", [current.workspaceId])()],
  ["reconciliation required", "reconciliation_required",
    () => sql("UPDATE external_tenant_reservations SET status = 'ambiguous_reconciliation_required' WHERE workspace_id = $1", [current.workspaceId])()],
];
const RESENDS: Array<[number, (typeof WITHDRAWN)[number]]> = [
  ...WITHDRAWN.map((c) => [401, c] as [number, (typeof WITHDRAWN)[number]]),
];

for (const k of KINDS) {
  // 8C.2: nothing that may have applied is resent, however much authority remains.
  for (const status of [429, 500, 503, 504]) {
    test(`8B.1 ${k.kind}: a ${status} is never resent, even while still authorized`, async () => {
      const w = await world();
      const id = await queue(k, ONE_AT_A_TIME);
      failFirstWrite(status);
      const end = await run(id);
      assert.deepEqual(sent(w), ["/services/101"]);
      assert.deepEqual([end.status, end.updated_count, end.ambiguous_count], ["cancelled", 0, 1], end.error_messages);
      await clearReservations();
    });
  }

  for (const status of [401]) {
    test(`8B.1 ${k.kind}: an authorized resend after ${status} goes through to the same destination`, async () => {
      const w = await world();
      const id = await queue(k, ONE_AT_A_TIME);
      failFirstWrite(status);
      const end = await run(id);
      assert.deepEqual([end.status, end.updated_count, end.ambiguous_count], ["completed", 3, 0], end.error_messages);
      assert.deepEqual(sent(w), ["/services/101", "/services/101", "/services/102", "/services/103"]);
      assert.equal((await audits(id)).length, 0);
    });
  }

  for (const [status, [name, code, change]] of RESENDS) {
    test(`8B.1 ${k.kind}: no resend after ${status} once ${name}`, async () => {
      const w = await world();
      const id = await queue(k, ONE_AT_A_TIME);
      failFirstWrite(status, () => change(id));
      const end = await run(id);
      assert.deepEqual(sent(w), ["/services/101"], "exactly the one request already sent");
      const uncertain = 0;
      assert.deepEqual([end.status, end.updated_count, end.ambiguous_count, end.original_values ?? null],
        ["cancelled", 0, uncertain, null], end.error_messages);
      const [entry, ...more] = await audits(id);
      assert.equal(more.length, 0);
      assert.deepEqual([entry.action, entry.details.stage, entry.details.code, entry.details.attempted, entry.details.uncertain],
        ["push.execution_stopped", "before_write_retry", code, 1, uncertain]);
      await clearReservations();
    });
  }

  test(`8B.1 ${k.kind}: a rate limit that names a delay is not resent after it`, async () => {
    const w = await world();
    const id = await queue(k, ONE_AT_A_TIME);
    let first = true;
    fake.intercept = (method) => {
      if (method !== "PATCH" || !first) return;
      first = false;
      return answer(429, "1");
    };
    const end = await run(id);
    await sleep(1_500);
    assert.deepEqual(sent(w), ["/services/101"]);
    assert.deepEqual([end.status, end.ambiguous_count], ["cancelled", 1]);
    await clearReservations();
  });

  test(`8B.1 ${k.kind}: cancelling immediately before the first write sends nothing`, async () => {
    await world();
    const id = await queue(k);
    const real = pushQueue.markExternalWritesStarted.bind(pushQueue) as (...a: any[]) => Promise<any>;
    const held = mock.method(pushQueue, "markExternalWritesStarted", async (...a: any[]) => { await cancel(id); return real(...a); });
    try {
      const end = await run(id);
      assert.equal(writes().length, 0);
      assert.deepEqual([end.status, end.updated_count, end.external_writes_started], ["cancelled", 0, false]);
      assert.equal((await audits(id))[0].details.code, "cancelled");
    } finally {
      held.mock.restore();
    }
  });

  // 8C.2: the only resend left follows a definite 401, so doubt can only arise on the last send.
  for (const [name, statuses, sends] of [["a later refusal would follow", [504, 400], 1], ["rate limiting would follow", [504, 429], 1],
    ["an authentication refresh would follow", [504, 401, 400], 1], ["it follows an authentication refresh", [401, 504, 400], 2]] as const) {
    test(`8B.1 ${k.kind}: an uncertain write stays uncertain when ${name}`, async () => {
      await world();
      const id = await queue(k, ONE_AT_A_TIME);
      const queued: number[] = [...statuses];
      fake.intercept = (method, path) => (method === "PATCH" && path === "/services/101" && queued.length ? answer(queued.shift()!) : undefined);
      const end = await run(id);
      assert.equal(writes().length, sends);
      assert.deepEqual([end.status, end.updated_count, end.ambiguous_count], ["cancelled", 0, 1], end.error_messages);
      assert.equal((await reservation(id)).status, "ambiguous_reconciliation_required");
      await clearReservations();
    });
  }

  const unconfirmable: Array<[string, () => { mock: { restore(): void } }]> = [
    ["a database error during authorization", () => {
      const real = pool.query.bind(pool) as (...a: any[]) => any;
      return mock.method(pool, "query", ((...a: any[]) => {
        if (writes().length && String(a[0]).includes("FROM user_tenant_access a WHERE")) return Promise.reject(new Error("synthetic database error"));
        return real(...a);
      }) as any);
    }],
    ["worker ownership that can't be confirmed", () => {
      const real = pushQueue.markExternalWritesStarted.bind(pushQueue) as (...a: any[]) => Promise<any>;
      return mock.method(pushQueue, "markExternalWritesStarted", async (...a: any[]) => {
        if (writes().length) throw new Error("synthetic database error");
        return real(...a);
      });
    }],
  ];
  for (const [name, breakIt] of unconfirmable) {
    test(`8B.1 ${k.kind}: ${name} stops the resend`, async () => {
      const w = await world();
      const id = await queue(k, ONE_AT_A_TIME);
      failFirstWrite(401);
      const broken = breakIt();
      try {
        const end = await run(id);
        assert.deepEqual(sent(w), ["/services/101"]);
        assert.deepEqual([end.status, (await audits(id))[0].details.code], ["cancelled", "authorization_unavailable"]);
        assert.doesNotMatch(end.error_messages, /synthetic database error/);
      } finally {
        broken.mock.restore();
      }
    });
  }

  test(`8B.1 ${k.kind}: progress that can't be saved stops further writes and keeps the evidence`, async () => {
    const w = await world();
    const id = await queue(k, ONE_AT_A_TIME);
    const real = (pushQueue as any).updateClaimed.bind(pushQueue);
    let broken = true;
    const held = mock.method(pushQueue as any, "updateClaimed", async (...a: any[]) => {
      if (broken) { broken = false; throw new Error("synthetic database error"); }
      return real(...a);
    });
    try {
      const end = await run(id);
      assert.deepEqual(sent(w), ["/services/101"]);
      assert.deepEqual([end.status, end.updated_count, JSON.parse(end.original_values).length], ["cancelled", 1, 1]);
    } finally {
      held.mock.restore();
    }
  });

  // ── Worker ownership ────────────────────────────────────────────────────
  /** Holds the worker at one request until the test lets it go. */
  function holdAt(match: (method: string, path: string) => boolean) {
    let arrive!: () => void, release!: () => void;
    const reached = new Promise<void>((r) => (arrive = r)), released = new Promise<void>((r) => (release = r));
    let held = false;
    fake.intercept = async (method, path) => {
      if (held || !match(method, path)) return;
      held = true;
      arrive();
      await released;
    };
    return { reached, release };
  }
  const expireLease = (id: number) => pool.query("UPDATE push_history SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
  const claim = async (id: number, worker?: string) => {
    const job = await pushQueue.claimNextJob(worker);
    assert.equal(job?.id, id);
    return job!;
  };

  test(`8B.1 ${k.kind}: a lease that expires while the catalog loads sends nothing and is safely requeued`, async () => {
    const w = await world();
    const id = await queue(k);
    const job = await claim(id);
    const hold = holdAt((_m, path) => path === "/materials");
    const running = processClaimedPushJob(job);
    await hold.reached;
    await expireLease(id);
    hold.release();
    await running;
    assert.equal(writes().length, 0);
    const left = await history(id);
    assert.deepEqual([left.status, left.external_writes_started, left.error_messages], ["in_progress", false, null], "left for recovery");
    assert.equal((await audits(id))[0].details.code, "ownership_lost");
    assert.equal(await reservation(id), undefined);
    assert.deepEqual((await pushQueue.recoverExpiredLeases()).requeuedIds, [id]);
    assert.equal((await run(id)).status, "completed");
    assert.equal(sent(w).length, 3);
  });

  test(`8B.1 ${k.kind}: an old execution can't act after the same process claims the job again`, async () => {
    const w = await world();
    const id = await queue(k);
    const old = await claim(id);
    const hold = holdAt((_m, path) => path === "/materials");
    const running = processClaimedPushJob(old);
    await hold.reached;
    await expireLease(id);
    await pool.query("UPDATE external_tenant_reservations SET lease_expires_at = now() - interval '1 minute' WHERE operation_id = $1", [`push-${id}`]);
    const next = await claim(id, old.workerId);
    assert.deepEqual([next.workerId, next.attemptCount], [old.workerId, old.attemptCount + 1]);
    const nextHold = holdAt((_m, path) => path === "/materials");
    const resumed = hold.release;
    const current_ = processClaimedPushJob(next);
    await nextHold.reached;
    const owned = await reservation(id);
    resumed();
    await running;
    assert.equal(writes().length, 0);
    assert.equal((await history(id)).status, "in_progress");
    assert.equal((await reservation(id)).owner_token, owned.owner_token, "the newer execution keeps its protection");
    nextHold.release();
    await current_;
    assert.deepEqual([(await history(id)).status, sent(w).length], ["completed", 3]);
  });

  test(`8B.1 ${k.kind}: a worker that loses the job after a temporary failure neither resends nor finalizes`, async () => {
    const w = await world();
    const id = await queue(k, ONE_AT_A_TIME);
    failFirstWrite(503, () => pool.query("UPDATE push_history SET worker_id = 'another', attempt_count = attempt_count + 1 WHERE id = $1", [id]));
    await processClaimedPushJob(await claim(id));
    assert.deepEqual(sent(w), ["/services/101"]);
    const row = await history(id);
    assert.deepEqual([row.status, row.worker_id, row.updated_count, row.error_messages], ["in_progress", "another", 0, null]);
    assert.equal((await audits(id))[0].details.code, "ownership_lost");
    await pool.query("UPDATE push_history SET status = 'cancelled' WHERE id = $1", [id]);
    await clearReservations();
  });

  test(`8B.1 ${k.kind}: a lease that expires during a retry delay stops the resend`, async () => {
    const w = await world();
    const id = await queue(k, ONE_AT_A_TIME);
    failFirstWrite(429, () => expireLease(id));
    await processClaimedPushJob(await claim(id));
    assert.deepEqual(sent(w), ["/services/101"]);
    assert.equal((await audits(id))[0].details.code, "ownership_lost");
    await pushQueue.recoverExpiredLeases();
    assert.equal((await history(id)).status, "failed", "writes may have started: never requeued");
    assert.equal(await pushQueue.claimNextJob(), null);
    await clearReservations();
  });

  test(`8B.1 ${k.kind}: interrupted after writing, the old worker keeps its evidence and writes no more`, async () => {
    const w = await world();
    const id = await queue(k, ONE_AT_A_TIME);
    const job = await claim(id);
    const hold = holdAt((method, path) => method === "PATCH" && path === "/services/102");
    const running = processClaimedPushJob(job);
    await hold.reached;
    await expireLease(id);
    assert.deepEqual((await pushQueue.recoverExpiredLeases()).failedAmbiguousIds, [id]);
    hold.release();
    await running;
    assert.deepEqual(sent(w), ["/services/101", "/services/102"]);
    const row = await history(id);
    assert.deepEqual([row.status, row.worker_id, row.updated_count], ["failed", null, 2]);
    assert.deepEqual(JSON.parse(row.original_values).map((v: any) => [v.serviceId, v.originalPrice]), [[101, 10], [102, 10]]);
    assert.ok(row.ambiguous_count >= 1);
    assert.match(row.error_messages, /automatic replay suppressed/);
    assert.equal(await pushQueue.claimNextJob(), null);
    assert.equal((await reservation(id)).status, "ambiguous_reconciliation_required");
    await clearReservations();
  });
}

// ── 8B.2: one reservation identity per execution ──────────────────────────
const holdFor = async (tenantExternal: string) =>
  (await pool.query("SELECT * FROM external_tenant_reservations WHERE external_tenant_key = $1", [`production:${tenantExternal}`])).rows[0];
function pauseAt(match: (method: string, path: string) => boolean) {
  let arrive!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => (arrive = r)), released = new Promise<void>((r) => (release = r));
  let held = false;
  fake.intercept = async (method, path) => {
    if (held || !match(method, path)) return;
    held = true;
    arrive();
    await released;
  };
  return { reached, release };
}
const lapse = async (id: number) => {
  await pool.query("UPDATE push_history SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
  await pool.query("UPDATE external_tenant_reservations SET lease_expires_at = now() - interval '1 minute' WHERE operation_id = $1", [`push-${id}`]);
};
const claimOnly = async (id: number) => {
  const job = await pushQueue.claimNextJob();
  assert.equal(job?.id, id);
  return job!;
};

for (const k of KINDS) {
  for (const written of [false, true]) {
    test(`8B.2 ${k.kind}: an older job ${written ? "that had written" : "still loading"} can't touch the next job's hold on the same tenant`, async () => {
      const w = await world();
      const first = await queue(k, { concurrency: 1, adaptiveConcurrency: false });
      const firstJob = await claimOnly(first);
      const pause = pauseAt((method, path) => (written ? method === "PATCH" && path === "/services/102" : path === "/materials"));
      const firstRun = processClaimedPushJob(firstJob);
      await pause.reached;
      const firstHold = await holdFor(w.external);
      await lapse(first);
      await pushQueue.recoverExpiredLeases();
      await pool.query("UPDATE push_history SET status = 'cancelled' WHERE id = $1 AND status = 'pending'", [first]);

      const second = await queue(k);
      const secondJob = await claimOnly(second);
      assert.deepEqual([secondJob.workerId, secondJob.attemptCount], [firstJob.workerId, firstJob.attemptCount], "same worker, same attempt number");
      const secondPause = pauseAt((_m, path) => path === "/materials");
      const secondRun = processClaimedPushJob(secondJob);
      await secondPause.reached;
      const secondHold = await holdFor(w.external);
      assert.equal(secondHold.operation_id, `push-${second}`);
      assert.notEqual(secondHold.owner_token, firstHold.owner_token);

      const { external_tenant_key: key, owner_token: stale } = firstHold;
      assert.equal(await lock.verifyExternalTenantReservation(key, stale), false);
      assert.equal(await lock.renewExternalTenantReservation(key, stale), false);
      assert.equal(await lock.markExternalTenantReservationAmbiguous(key, stale, "stale"), false);
      assert.equal(await lock.releaseExternalTenantReservation(key, stale), false);

      pause.release();
      await firstRun;
      const kept = await holdFor(w.external);
      assert.deepEqual([kept?.owner_token, kept?.status], [secondHold.owner_token, "active"]);
      secondPause.release();
      await secondRun;
      assert.equal((await history(second)).status, "completed");
      assert.equal(await holdFor(w.external), undefined);
    });
  }
}

test("8B.2: a finished execution doesn't drop the worker's record of a newer one for the same tenant", async () => {
  const w = await world();
  const gates: Array<() => void> = [], started: number[] = [];
  pushQueue.setJobRunner((job) => new Promise<void>((r) => { started.push(job.id); gates.push(r); }));
  try {
    const first = await queue(KINDS[0]);
    await pushQueue.triggerDrain();
    await lapse(first);
    await pushQueue.recoverExpiredLeases();
    await pool.query("UPDATE push_history SET status = 'cancelled' WHERE id = $1", [first]);
    const second = await queue(KINDS[0]);
    await pushQueue.triggerDrain();
    assert.deepEqual(started, [first, second]);
    gates[0]();
    await sleep(20);
    assert.equal(pushQueue.getActiveHistoryId(w.tenantId), second);
    await pool.query("UPDATE push_history SET status = 'cancelled' WHERE id = $1", [second]);
    gates[1]();
    await sleep(20);
    assert.equal(pushQueue.isActive(w.tenantId), false);
  } finally {
    pushQueue.setJobRunner(processClaimedPushJob);
  }
});

// ── 8B.2: leases are judged by the database clock, after any wait ─────────
/**
 * Runs `operation` while another transaction holds what it needs, and lets go only after the operation is
 * seen waiting and the database clock has passed the lease. Returns the operation's answer.
 */
async function afterWaiting<T>(lockSql: string, values: unknown[], expiresAt: string | null, operation: () => Promise<T>): Promise<T> {
  const blocker = await pool.connect();
  try {
    await blocker.query("BEGIN");
    const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query(lockSql, values);
    let settled = false;
    const result = operation().finally(() => { settled = true; });
    await until(async () => settled || (await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount! > 0, "the operation to wait");
    if (expiresAt) {
      await until(async () => (await pool.query("SELECT clock_timestamp() AT TIME ZONE 'UTC' > $1::timestamp AS past", [expiresAt])).rows[0].past, "expiry");
    } else {
      await sleep(1_500);
    }
    await blocker.query("COMMIT");
    return await result;
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    blocker.release();
  }
}
/** Sets a lease that ends shortly, returning its end as the database stores it. */
const endingSoon = async (table: string, column: string, value: unknown) => (await pool.query(
  `UPDATE ${table} SET lease_expires_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '700 milliseconds' WHERE ${column} = $1 RETURNING lease_expires_at::text AS ends`,
  [value])).rows[0].ends as string;
const LOCK_JOB = "SELECT id FROM push_history WHERE id = $1 FOR UPDATE";

async function running() {
  await world();
  const id = await queue(KINDS[0]);
  return { id, job: await claimOnly(id) };
}
const discard = async (id: number) => { await pool.query("UPDATE push_history SET status = 'cancelled' WHERE id = $1", [id]); };

const JOB_OPERATIONS: Array<[string, (job: any) => Promise<boolean>]> = [
  ["lease renewal", (job) => pushQueue.renewLease(job.id, job.workerId, 60_000, job.attemptCount)],
  ["ownership check", (job) => pushQueue.verifyLeaseOwnership(job.id, job.workerId, job.attemptCount)],
  ["start of writing", (job) => pushQueue.markExternalWritesStarted(job)],
  ["progress update", (job) => pushQueue.updateClaimed(job, { updatedCount: 7 })],
  ["completion", (job) => pushQueue.updateClaimed(job, { status: "completed", workerId: null, leaseExpiresAt: null })],
  ["failure", (job) => pushQueue.updateClaimed(job, { status: "failed", workerId: null, leaseExpiresAt: null })],
  ["requeue", (job) => pushQueue.updateClaimed(job, { status: "pending", workerId: null, leaseExpiresAt: null })],
];
for (const [name, operation] of JOB_OPERATIONS) {
  test(`8B.2: a ${name} that waits past the job lease is refused and changes nothing`, async () => {
    const { id, job } = await running();
    const ends = await endingSoon("push_history", "id", id);
    const before = await history(id);
    assert.equal(await afterWaiting(LOCK_JOB, [id], ends, () => operation(job)), false);
    assert.deepEqual(await history(id), before);
    await discard(id);
  });
  test(`8B.2: a ${name} before the job lease ends is accepted`, async () => {
    const { id, job } = await running();
    assert.equal(await operation(job), true);
    await discard(id);
  });
}

test("8B.2: a claim that waits for another claim still receives a full lease", async () => {
  await world();
  const id = await queue(KINDS[0]);
  const job = await afterWaiting("SELECT pg_advisory_xact_lock(948271)", [], null,
    () => pushQueue.claimNextJob(undefined, { leaseDurationMs: 1_000 }));
  assert.equal(job?.id, id);
  assert.equal(await pushQueue.verifyLeaseOwnership(id, job!.workerId, job!.attemptCount), true);
  await discard(id);
});

async function held() {
  await world();
  const external = `${current.external}${++sequence}`;
  const taken = await lock.acquireExternalTenantReservation({ externalTenantId: external, operationType: "create_service", operationId: "one" });
  assert.ok(taken.acquired);
  return { external, ...taken.reservation };
}
const LOCK_HOLD = "SELECT 1 FROM external_tenant_reservations WHERE external_tenant_key = $1 FOR UPDATE";
for (const [name, operation] of [["renewal", lock.renewExternalTenantReservation], ["ownership check", lock.verifyExternalTenantReservation]] as const) {
  test(`8B.2: a tenant hold ${name} that waits past its lease is refused`, async () => {
    const h = await held();
    const ends = await endingSoon("external_tenant_reservations", "external_tenant_key", h.externalTenantKey);
    assert.equal(await afterWaiting(LOCK_HOLD, [h.externalTenantKey], ends, () => operation(h.externalTenantKey, h.ownerToken)), false);
    await clearReservations();
  });
  test(`8B.2: a tenant hold ${name} before its lease ends is accepted`, async () => {
    const h = await held();
    assert.equal(await operation(h.externalTenantKey, h.ownerToken), true);
    await clearReservations();
  });
}

test("8B.2: a takeover that waits past the old lease succeeds, and the old owner can't act afterwards", async () => {
  const h = await held();
  const ends = await endingSoon("external_tenant_reservations", "external_tenant_key", h.externalTenantKey);
  const next = await afterWaiting(LOCK_HOLD, [h.externalTenantKey], ends,
    () => lock.acquireExternalTenantReservation({ externalTenantId: h.external, operationType: "create_service", operationId: "two" }));
  assert.ok(next.acquired);
  assert.equal(await lock.verifyExternalTenantReservation(h.externalTenantKey, next.reservation.ownerToken), true);
  for (const stale of [lock.verifyExternalTenantReservation, lock.renewExternalTenantReservation, lock.releaseExternalTenantReservation]) {
    assert.equal(await stale(h.externalTenantKey, h.ownerToken), false);
  }
  assert.equal(await lock.markExternalTenantReservationAmbiguous(h.externalTenantKey, h.ownerToken, "stale"), false);
  await clearReservations();
});

// ── 8B.2: single-task creation ────────────────────────────────────────────
const TASKS = [["installation", "new_system"], ["repair", "new_repair"]] as const;
const taskBody = (pushType: string, code = `NT-${++sequence}`) => ({
  code, displayName: "Synthetic task", description: "Synthetic description", price: 150, hours: 2,
  history: { pushType, targetMePercent: "22", salesTaxPercent: "0", laborMode: "percent", laborHourlyRate: "125", laborPercent: "7",
    laborBurdenPercent: "20", commissionPercent: "10", commissionBurdenPercent: "20", financingFeePercent: "6", roundUp: true },
});
type Answer = () => Response | Promise<Response>;
const created: Answer = () => json({ id: 900 });
/** Each creation request takes the next answer; `then` runs after the first request arrives. */
function answers(list: Answer[], then: () => unknown = () => {}) {
  let count = 0;
  fake.intercept = async (method, path) => {
    if (method !== "POST" || path !== "/services") return;
    if (count === 0) await then();
    return (list[count++] ?? created)();
  };
}
const status = (code: number) => () => answer(code);
const create = (pushType: string, body = taskBody(pushType)) => call("POST", `servicetitan/${current.tenantId}/services`, body);
const state = async () => ({
  history: (await pool.query("SELECT push_type, status FROM push_history WHERE workspace_id = $1", [current.workspaceId])).rows.map((r) => `${r.push_type} ${r.status}`),
  items: (await pool.query("SELECT status FROM managed_pricebook_items WHERE workspace_id = $1", [current.workspaceId])).rows.map((r) => r.status),
  holds: (await pool.query("SELECT status FROM external_tenant_reservations WHERE workspace_id = $1", [current.workspaceId])).rows.map((r) => r.status),
  audits: (await pool.query("SELECT details FROM platform_audit_logs WHERE action = 'push.execution_refused' AND workspace_id = $1", [current.workspaceId])).rows.map((r) => r.details),
});
const sentTo = (w: World, count: number) =>
  assert.deepEqual(writes().map((r) => `${r.host} ${r.tenant} ${r.path}`), Array(count).fill(`api.servicetitan.io ${w.external} /services`));

const CREATION_CHANGES: Array<[string, string, () => Promise<unknown>]> = [
  ["add-new permission is revoked", "permission_removed", () => member("push_permission = 'reprice_only'")()],
  ["workspace membership is removed", "workspace_access_removed",
    () => sql("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [current.workspaceId, current.memberId])()],
  ["the account is suspended", "account_unavailable", () => sql("UPDATE users SET app_status = 'suspended' WHERE id = $1", [current.memberId])()],
  ["the workspace is suspended", "workspace_unavailable", () => sql("UPDATE workspaces SET status = 'suspended' WHERE id = $1", [current.workspaceId])()],
  ["tenant access is lost", "tenant_access_removed", () => sql("DELETE FROM user_tenant_access WHERE user_id = $1", [current.memberId])()],
  ["the connection is deactivated", "tenant_unavailable", () => sql("UPDATE tenants SET is_active = false WHERE id = $1", [current.tenantId])()],
  ["the destination changes", "destination_changed", () => sql("UPDATE tenants SET tenant_id = '88880009' WHERE id = $1", [current.tenantId])()],
  ["subscription coverage lapses", "subscription_ineligible", () => subscription("paid_through = now() - interval '1 minute'")()],
  ["the managed-item reservation is gone", "capacity_unavailable",
    () => sql("DELETE FROM managed_pricebook_items WHERE workspace_id = $1", [current.workspaceId])()],
  ["the tenant hold is lost", "reservation_lost", dropReservation],
  ["the tenant hold belongs to another operation", "reservation_lost",
    () => sql("UPDATE external_tenant_reservations SET owner_token = 'another' WHERE workspace_id = $1", [current.workspaceId])()],
];

const UNKNOWN: Array<[string, Answer]> = [
  ["HTTP 500", status(500)], ["HTTP 503", status(503)], ["HTTP 504", status(504)], ["HTTP 408", status(408)],
  ["HTTP 409", status(409)], ["HTTP 429", status(429)],
  ["a network failure", () => { throw new TypeError("fetch failed"); }],
  ["a timeout", () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }],
  ["an unreadable success answer", () => new Response("<html>", { status: 200 })],
];

for (const [kind, pushType] of TASKS) {
  test(`8B.2 ${kind} task: a 401 with unchanged authority is resent once and creates one task`, async () => {
    const w = await world();
    answers([status(401), created]);
    const res = await create(pushType);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    sentTo(w, 2);
    assert.deepEqual(await state(), { history: [`${pushType} completed`], items: ["active"], holds: [], audits: [] });
  });

  for (const [name, code, change] of CREATION_CHANGES) {
    test(`8B.2 ${kind} task: not resent after 401 once ${name}`, async () => {
      const w = await world();
      answers([status(401)], change);
      const res = await create(pushType);
      assert.ok([403, 409].includes(res.status), `${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, code);
      assert.match(res.body.message, /was not created/);
      sentTo(w, 1);
      const after = await state();
      assert.deepEqual([after.history, after.items], [[], []]);
      assert.deepEqual(after.holds, name.includes("another operation") ? ["active"] : [], "only its own hold is released");
      assert.deepEqual([after.audits.length, after.audits[0].code, after.audits[0].stage, after.audits[0].operation],
        [1, code, "before_write_retry", "create_service"]);
      await clearReservations();
    });
  }

  for (const [name, failure] of UNKNOWN) {
    test(`8B.2 ${kind} task: ${name} is reported as unconfirmed, and can't be submitted again blindly`, async () => {
      const w = await world();
      answers([failure]);
      const body = taskBody(pushType);
      const res = await create(pushType, body);
      assert.deepEqual([res.status, res.body.code], [502, "creation_outcome_unknown"], JSON.stringify(res.body));
      assert.match(res.body.message, /did not confirm.*Check ServiceTitan/);
      assert.doesNotMatch(res.body.message, /was not created|failed/i);
      const again = await create(pushType, body);
      assert.equal(again.status, 409);
      sentTo(w, 1);
      assert.deepEqual(await state(), { history: [], items: ["ambiguous"], holds: ["ambiguous_reconciliation_required"], audits: [] });
      await clearReservations();
    });
  }

  for (const [name, list, auth, posts] of [
    ["HTTP 400", [status(400)], false, 1], ["a second HTTP 401", [status(401), status(401)], false, 2],
    ["a failed token refresh after 401", [status(401)], true, 1],
  ] as const) {
    test(`8B.2 ${kind} task: ${name} means no task was created, and nothing is held`, async () => {
      const w = await world();
      answers([...list], () => { if (auth) fake.auth = () => answer(500); });
      const res = await create(pushType);
      assert.notEqual(res.status, 201);
      assert.notEqual(res.body.code, "creation_outcome_unknown");
      assert.match(res.body.message, /was not created/);
      sentTo(w, posts);
      assert.deepEqual(await state(), { history: [], items: [], holds: [], audits: [] });
    });
  }

  test(`8B.2 ${kind} task: a confirmed creation is preserved when history can't be saved`, async () => {
    const w = await world();
    answers([created]);
    const broken = mock.method(storage, "createPushHistory", async () => { throw new Error("synthetic database error"); });
    try {
      const res = await create(pushType);
      assert.deepEqual([res.status, res.body.historyRecorded, res.body.id], [201, false, 900]);
      sentTo(w, 1);
      assert.deepEqual((await state()).items, ["active"]);
    } finally {
      broken.mock.restore();
    }
  });
}

test("8B.2: the screen never calls an unanswered creation a failure", async () => {
  const { requestTaskCreation } = await import("../client/src/lib/createTask");
  const through = (response: () => Promise<Response>) => requestTaskCreation("/synthetic", {}, response as any);
  const unconfirmed = async (response: () => Promise<Response>) => {
    const res = await through(response);
    assert.deepEqual([res.ok, res.ok || res.unconfirmed], [false, true]);
  };
  await unconfirmed(async () => { throw new TypeError("Failed to fetch"); });
  await unconfirmed(async () => new Response("<html>gateway</html>", { status: 504 }));
  await unconfirmed(async () => new Response("<html>", { status: 201 }));
  await unconfirmed(async () => json({ code: "creation_outcome_unknown", message: "Check ServiceTitan" }, 502));
  assert.deepEqual(await through(async () => json({ message: "No permission" }, 403)), { ok: false, unconfirmed: false, message: "No permission" });
  // 8B.3: a success without the server's explicit outcome no longer counts as created.
  await unconfirmed(async () => json({ id: 1 }, 201));
  assert.deepEqual(await through(async () => json({ outcome: "created", id: 1 }, 201)), { ok: true, task: { outcome: "created", id: 1 } });
});

// ── 8B.3: what proves a creation ──────────────────────────────────────────
const unconfirmedState = { history: [], items: ["ambiguous"], holds: ["ambiguous_reconciliation_required"], audits: [] };
async function assertUnconfirmed(res: { status: number; body: any }) {
  assert.deepEqual([res.status, res.body.code, res.body.outcome], [502, "creation_outcome_unknown", "unknown"], JSON.stringify(res.body));
  assert.equal(res.body.imageUploadToken, undefined);
  assert.equal(res.body.id, undefined);
  assert.deepEqual(await state(), unconfirmedState);
  await clearReservations();
}
const text = (body: string, code = 200) => () => new Response(body, { status: code, headers: { "content-type": "application/json" } });

const UNUSABLE: Array<[string, (code: string) => Answer]> = [
  ["an empty object", () => text("{}")], ["null", () => text("null")], ["an empty body", () => text("")],
  ["an empty 204", () => () => new Response(null, { status: 204 })], ["malformed JSON", () => text('{"id": 9')],
  ["a missing ID", (code) => text(JSON.stringify({ code }))], ["a zero ID", () => text('{"id":0}')], ["a negative ID", () => text('{"id":-3}')],
  ["a text ID", () => text('{"id":"900"}')], ["a fractional ID", () => text('{"id":1.5}')], ["an unsafe ID", () => text('{"id":9007199254740993}')],
  ["an array", () => text('[{"id":900}]')], ["a wrapped object", () => text('{"data":{"id":900}}')], ["a bare number", () => text("900")],
  ["another service's code", () => text('{"id":900,"code":"SOMETHING-ELSE"}')],
];

for (const [kind, pushType] of TASKS) {
  for (const [name, failure] of [["HTTP 500", () => status(500)], ["a network failure", () => () => { throw new TypeError("fetch failed"); }]] as const) {
    test(`8B.3 ${kind}: a service with the same code after ${name} doesn't confirm the creation`, async () => {
      const w = await world();
      const body = taskBody(pushType);
      fake.intercept = (method, path) => {
        if (path !== "/services") return;
        return method === "POST" ? failure()() : json({ data: [{ id: 555, code: body.code }], hasMore: false });
      };
      await assertUnconfirmed(await create(pushType, body));
      sentTo(w, 1);
    });
  }

  for (const [name, respond] of UNUSABLE) {
    test(`8B.3 ${kind}: a success answer with ${name} is unconfirmed`, async () => {
      const w = await world();
      const body = taskBody(pushType);
      answers([respond(body.code)]);
      await assertUnconfirmed(await create(pushType, body));
      sentTo(w, 1);
    });
  }

  for (const [name, respond] of [["no code", (_: string) => ({ id: 900 })], ["its code in another case", (code: string) => ({ id: 900, code: ` ${code.toLowerCase()} ` })]] as const) {
    test(`8B.3 ${kind}: a success answer with a usable ID and ${name} is confirmed`, async () => {
      const w = await world();
      const body = taskBody(pushType);
      answers([() => json(respond(body.code))]);
      const res = await create(pushType, body);
      assert.deepEqual([res.status, res.body.outcome, res.body.id, res.body.historyRecorded], [201, "created", 900, true], JSON.stringify(res.body));
      assert.equal(typeof res.body.imageUploadToken, "string");
      sentTo(w, 1);
      assert.deepEqual(await state(), { history: [`${pushType} completed`], items: ["active"], holds: [], audits: [] });
    });
  }

  // ── Initial dispatch ────────────────────────────────────────────────────
  for (const [name, code, change] of CREATION_CHANGES) {
    test(`8B.3 ${kind}: nothing is sent when, during sign-in, ${name}`, async () => {
      await world();
      let changed = false;
      const inject = globalThis.fetch;
      mock.method(globalThis, "fetch", async (input: any, init: any) => {
        if (!changed && new URL(String(input)).hostname.startsWith("auth")) { changed = true; await change(); }
        return inject(input, init);
      });
      try {
        const res = await create(pushType);
        assert.ok(changed, "signed in");
        assert.deepEqual([res.body.code, res.body.outcome], [code, "not_created"], JSON.stringify(res.body));
        assert.match(res.body.message, /was not created/);
        assert.equal(writes().length, 0);
        const after = await state();
        assert.deepEqual([after.history, after.items, after.audits.length, after.audits[0]?.stage], [[], [], 1, "before_write"]);
        await clearReservations();
      } finally {
        mock.restoreAll();
      }
    });
  }

  // ── Capacity and recovery ───────────────────────────────────────────────
  test(`8B.3 ${kind}: concurrent creations don't exceed the plan's capacity`, async () => {
    const w = await world();
    fake.limit = 1;
    answers([created]);
    const results = await Promise.all([create(pushType), create(pushType), create(pushType)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
    sentTo(w, 1);
    assert.deepEqual((await state()).items, ["active"]);
  });

  test(`8B.3 ${kind}: capacity stays counted when the created service can't be recorded`, async () => {
    await world();
    answers([created]);
    await pool.query(`CREATE OR REPLACE FUNCTION refuse_active() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic write failure'; END $$;
      CREATE TRIGGER refuse_active BEFORE INSERT OR UPDATE ON managed_pricebook_items FOR EACH ROW WHEN (NEW.status = 'active') EXECUTE FUNCTION refuse_active();`);
    try {
      const res = await create(pushType);
      assert.deepEqual([res.status, res.body.outcome, res.body.id], [201, "created", 900]);
      assert.deepEqual((await state()).items, ["reserved"], "the slot is still held");
    } finally {
      await pool.query("DROP TRIGGER refuse_active ON managed_pricebook_items");
    }
  });

  test(`8B.3 ${kind}: the tenant stays held when the uncertainty can't be marked`, async () => {
    const w = await world();
    answers([status(503)]);
    await pool.query(`CREATE OR REPLACE FUNCTION refuse_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic write failure'; END $$;
      CREATE TRIGGER refuse_mark BEFORE UPDATE ON external_tenant_reservations FOR EACH ROW WHEN (NEW.status = 'ambiguous_reconciliation_required') EXECUTE FUNCTION refuse_mark();`);
    try {
      assert.equal((await create(pushType)).body.outcome, "unknown");
    } finally {
      await pool.query("DROP TRIGGER refuse_mark ON external_tenant_reservations");
    }
    const hold = async () => (await pool.query(
      "SELECT status, lease_expires_at > (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 year' AS lasting FROM external_tenant_reservations WHERE workspace_id = $1", [w.workspaceId])).rows[0];
    assert.deepEqual(await hold(), { status: "active", lasting: true }, "it can't lapse and be taken over");
    assert.equal((await create(pushType)).status, 409);
    // Once no request could still be running, it is treated as uncertain.
    await pool.query("UPDATE external_tenant_reservations SET heartbeat_at = heartbeat_at - interval '11 minutes' WHERE workspace_id = $1", [w.workspaceId]);
    const later = await create(pushType);
    assert.equal(later.body.conflict.status, "ambiguous_reconciliation_required");
    sentTo(w, 1);
    await clearReservations();
  });
}

// ── 8B.3: image upload ────────────────────────────────────────────────────
const PNG = { imageData: Buffer.from("synthetic").toString("base64"), filename: "a.png", mimeType: "image/png" };
const imagePath = (id: number | string, tenantId = current.tenantId) => `servicetitan/${tenantId}/services/${id}/image`;
/** A confirmed creation, then a clean request log. */
async function createdTask(pushType = "new_system") {
  const w = await world();
  answers([created]);
  const res = await create(pushType);
  assert.equal(res.status, 201);
  fake.requests = [];
  const images: { post?: Answer; patch?: Answer[]; during?: () => unknown } = {};
  let patches = 0;
  fake.intercept = async (method, path) => {
    if (method === "POST" && path === "/images") { await images.during?.(); return images.post?.() ?? json({ path: "synthetic/a.png" }); }
    if (method === "PATCH") return images.patch?.[patches++]?.();
  };
  const upload = (token: unknown = res.body.imageUploadToken, id: number | string = 900, tenantId = w.tenantId, as: As = "member") =>
    call("POST", imagePath(id, tenantId), { ...PNG, creationToken: token }, as);
  return { w, upload, images, token: res.body.imageUploadToken as string };
}
const imageWrites = () => writes().map((r) => `${r.method} ${r.path}`);
const holds = async () => (await state()).holds;

for (const [kind, pushType] of TASKS) {
  test(`8B.3 ${kind}: the image of the task just created is attached`, async () => {
    const t = await createdTask(pushType);
    const res = await t.upload();
    assert.deepEqual([res.status, res.body.outcome], [200, "attached"], JSON.stringify(res.body));
    assert.deepEqual(imageWrites(), ["POST /images", "PATCH /services/900"]);
    assert.ok(writes().every((r) => r.tenant === t.w.external));
    assert.deepEqual(await holds(), []);
  });
}

test("8B.3: an image can't be attached to a service this user didn't just create", async () => {
  const t = await createdTask();
  const [payload, mac] = t.token.split(".");
  const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), serviceId: 101 })).toString("base64url")}.${mac}`;
  const second = (await pool.query(
    `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret_encrypted, client_secret, app_key)
     SELECT workspace_id, 'second', tenant_id || '9', client_id, client_secret_encrypted, '', '' FROM tenants WHERE id = $1 RETURNING id`, [t.w.tenantId])).rows[0].id;
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [t.w.memberId, second]);
  for (const [name, attempt] of [
    ["no token", () => t.upload(null, 101)], ["no token for the created service", () => t.upload(null)],
    ["another service", () => t.upload(t.token, 101)], ["a forged token", () => t.upload(forged, 101)],
    ["another tenant", () => t.upload(t.token, 900, second)], ["another user", () => t.upload(t.token, 900, t.w.tenantId, "owner")],
  ] as const) {
    const res = await attempt();
    assert.ok(res.status >= 400 && res.status < 500, `${name}: ${res.status}`);
    assert.equal(res.body.outcome, "not_attached", name);
  }
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 });
  try {
    assert.equal((await t.upload()).body.code, "creation_not_verified", "expired");
  } finally {
    mock.timers.reset();
  }
  const other = await createdTask();
  assert.equal((await other.upload(t.token)).body.code, "creation_not_verified", "another workspace");
  assert.equal(writes().length, 0);
});

const IMAGE_CHANGES = CREATION_CHANGES.filter(([, code]) => !["capacity_unavailable", "reservation_lost"].includes(code));
for (const [name, code, change] of IMAGE_CHANGES) {
  test(`8B.3 image: not uploaded once ${name}`, async () => {
    const t = await createdTask();
    await change();
    const res = await t.upload();
    assert.deepEqual([res.body.outcome, writes().length], ["not_attached", 0], `${code} ${JSON.stringify(res.body)}`);
    await clearReservations();
  });
  test(`8B.3 image: not attached when, between upload and attach, ${name}`, async () => {
    const t = await createdTask();
    t.images.during = change;
    const res = await t.upload();
    assert.deepEqual([res.body.outcome, res.body.code], ["not_attached", code], JSON.stringify(res.body));
    assert.deepEqual(imageWrites(), ["POST /images"]);
    await clearReservations();
  });
  for (const first of [401, 429, 503]) {
    test(`8B.3 image: attach not resent after ${first} once ${name}`, async () => {
      const t = await createdTask();
      t.images.patch = [async () => { await change(); return answer(first); }];
      const res = await t.upload();
      // 8C.2: a 429 or 503 may have been applied and is not resent; only a 401 shows it was not.
      assert.equal(res.body.outcome, first === 401 ? "not_attached" : "unknown", JSON.stringify(res.body));
      assert.deepEqual(imageWrites(), ["POST /images", "PATCH /services/900"]);
      await clearReservations();
    });
  }
}

test("8B.3 image: the tenant hold is required, and lost ownership stops the attach", async () => {
  const busy = await createdTask();
  await lock.acquireExternalTenantReservation({ externalTenantId: busy.w.external, operationType: "bulk_system_push", operationId: "other", workspaceId: busy.w.workspaceId });
  const refused = await busy.upload();
  assert.deepEqual([refused.status, refused.body.outcome, writes().length], [409, "not_attached", 0]);
  await clearReservations();
  for (const lose of [dropReservation, () => pool.query("UPDATE external_tenant_reservations SET lease_expires_at = now() - interval '1 minute' WHERE workspace_id = $1", [current.workspaceId])]) {
    const t = await createdTask();
    t.images.during = lose;
    const res = await t.upload();
    assert.deepEqual([res.body.outcome, res.body.code], ["not_attached", "reservation_lost"], JSON.stringify(res.body));
    assert.deepEqual(imageWrites(), ["POST /images"]);
    await clearReservations();
  }
});

for (const [name, set, outcome, sent] of [
  ["a rejected upload", { post: status(400) }, "not_attached", 1],
  ["an upload that returns no file path", { post: () => json({}) }, "not_attached", 1],
  ["an unanswered upload", { post: () => { throw new TypeError("fetch failed"); } }, "not_attached", 1],
  ["a rejected attach", { patch: [status(400)] }, "not_attached", 2],
  ["an unanswered attach", { patch: Array(9).fill(status(500)) }, "unknown", -1],
  ["an unreadable attach answer", { patch: Array(9).fill(text("<html>")) }, "unknown", -1],
] as const) {
  test(`8B.3 image: ${name} is reported as ${outcome}`, async () => {
    const t = await createdTask();
    Object.assign(t.images, set);
    const res = await t.upload();
    assert.equal(res.body.outcome, outcome, JSON.stringify(res.body));
    assert.notEqual(res.status, 200);
    assert.match(res.body.message, /ServiceTitan/);
    assert.doesNotMatch(res.body.message, /create (it|the task) again/i);
    if (sent > 0) assert.equal(writes().length, sent);
    assert.deepEqual(await holds(), []);
  });
}

// ── 8B.3: what the screen says ────────────────────────────────────────────
test("8B.3: only an explicit server outcome is treated as created or rejected", async () => {
  const { requestTaskCreation } = await import("../client/src/lib/createTask");
  const read = (status: number, body: unknown) => requestTaskCreation("/synthetic", {}, (async () =>
    typeof body === "string" ? new Response(body, { status }) : json(body, status)) as any);
  const kind = async (status: number, body: unknown) => {
    const r: any = await read(status, body);
    return r.ok ? "created" : r.unconfirmed ? "unknown" : "rejected";
  };
  for (const s of [408, 500, 502, 503, 504]) assert.equal(await kind(s, { message: "Bad gateway" }), "unknown", `${s}`);
  for (const [s, body] of [[200, {}], [200, { id: 1 }], [201, { id: 1 }], [201, { outcome: "created" }], [201, { outcome: "created", id: "1" }],
    [200, "null"], [200, "<html>"], [403, "<html>"], [499, {}], [502, { outcome: "unknown" }]] as const) {
    assert.equal(await kind(s, body), "unknown", `${s} ${JSON.stringify(body)}`);
  }
  assert.equal(await kind(201, { outcome: "created", id: 1 }), "created");
  assert.equal(await kind(500, { outcome: "not_created", message: "x" }), "rejected");
  // Refusals made before the route runs (sign-in, workspace, subscription).
  for (const s of [400, 401, 402, 403, 404, 409]) assert.equal(await kind(s, { message: "No" }), "rejected", `${s}`);
});

test("8B.3: one message carries the creation, image and history outcomes together", async () => {
  const { describeCreation } = await import("../client/src/lib/createTask");
  const say = (historyRecorded: boolean, image: any) => describeCreation({ label: "Task", name: "Synthetic", price: 150, historyRecorded, image });
  const clean = say(true, { outcome: "none" });
  assert.equal(clean.warning, false);
  assert.equal(say(true, { outcome: "attached" }).warning, false);
  for (const history of [true, false]) {
    for (const outcome of ["none", "attached", "not_attached", "unknown"]) {
      const m = say(history, { outcome });
      const all = `${m.title} ${m.description}`;
      assert.match(all, /created in ServiceTitan/i);
      assert.equal(/Push History/.test(all), !history);
      assert.equal(/image (was not|could not be confirmed)/i.test(all), outcome === "not_attached" || outcome === "unknown");
      assert.equal(m.warning, !history || outcome === "not_attached" || outcome === "unknown");
      if (m.warning) assert.match(all, /Do not create it again/);
    }
  }
});

test("8B.3: a lost or unexpected image answer is never reported as success", async () => {
  const { requestImageUpload } = await import("../client/src/lib/createTask");
  const read = (respond: () => Promise<Response>) => requestImageUpload("/synthetic", {}, respond as any).then((r) => r.outcome);
  assert.equal(await read(async () => json({ outcome: "attached" })), "attached");
  assert.equal(await read(async () => json({ outcome: "not_attached", message: "No" }, 403)), "not_attached");
  assert.equal(await read(async () => json({ message: "Too large" }, 413)), "not_attached");
  assert.equal(await read(async () => new Response("<html>", { status: 413 })), "unknown");
  assert.equal(await read(async () => json({})), "unknown");
  assert.equal(await read(async () => json({ message: "gateway" }, 502)), "unknown");
  assert.equal(await read(async () => { throw new TypeError("Failed to fetch"); }), "unknown");
});

// ── 8C.1: what confirms an attachment ─────────────────────────────────────
const asset = (url = "synthetic/a.png", type = "Image") => ({ type, url, isDefault: true });
const UNCONFIRMING: Array<[string, string]> = [
  ["another service", '{"id":999}'], ["another service with the same asset", JSON.stringify({ id: 999, assets: [asset()] })],
  ["an empty object", "{}"], ["null", "null"], ["an array", "[]"], ["a bare number", "900"], ["an empty body", ""],
  ["no assets", '{"id":900}'], ["an empty asset list", '{"id":900,"assets":[]}'], ["assets that aren't a list", '{"id":900,"assets":{}}'],
  ["a null asset", '{"id":900,"assets":[null]}'], ["a different file", JSON.stringify({ id: 900, assets: [asset("synthetic/other.png")] })],
  ["the file as a document", JSON.stringify({ id: 900, assets: [asset("synthetic/a.png", "Attachment")] })],
  ["a text service ID", JSON.stringify({ id: "900", assets: [asset()] })], ["no service ID", JSON.stringify({ assets: [asset()] })],
];
for (const [name, answered] of UNCONFIRMING) {
  test(`8C.1 image: an update answered with ${name} is unconfirmed`, async () => {
    const t = await createdTask();
    t.images.patch = Array(9).fill(text(answered));
    const res = await t.upload();
    assert.deepEqual([res.status, res.body.outcome], [502, "unknown"], JSON.stringify(res.body));
    assert.equal(writes().filter((r) => r.path === "/services").length, 0, "nothing is recreated");
    assert.deepEqual(await holds(), []);
    assert.deepEqual((await state()).history, ["new_system completed"], "the creation stays confirmed");
  });
}
test("8C.1 image: the requested service listing the stored file confirms it, among other assets", async () => {
  const t = await createdTask();
  t.images.patch = [() => json({ id: 900, assets: [asset("synthetic/older.png"), asset()] })];
  assert.equal((await t.upload()).body.outcome, "attached");
});
for (const [name, path] of [["spaces", "   "], ["tabs and newlines", "\t\n"], ["a number", 7], ["nothing", ""]] as const) {
  test(`8C.1 image: a stored path of ${name} is never attached`, async () => {
    const t = await createdTask();
    t.images.post = () => json({ path });
    const res = await t.upload();
    assert.equal(res.body.outcome, "not_attached", JSON.stringify(res.body));
    assert.deepEqual(imageWrites(), ["POST /images"]);
  });
}

// ── 8C.1: the grant must still be valid at every send ─────────────────────
const expire = () => { const real = Date.now.bind(Date); mock.method(Date, "now", () => real() + 11 * 60_000); };
const EXPIRY: Array<[string, (t: Awaited<ReturnType<typeof createdTask>>) => void, string, string[]]> = [
  ["during sign-in", () => { clearServiceTitanTokenCache(); fake.auth = () => { expire(); }; }, "not_attached", []],
  ["between upload and attach", (t) => { t.images.during = expire; }, "not_attached", ["POST /images"]],
  ["during sign-in after a 401", (t) => { t.images.patch = [() => { fake.auth = () => { expire(); }; return answer(401); }]; }, "not_attached", ["POST /images", "PATCH /services/900"]],
];
for (const [name, arrange, outcome, sent] of EXPIRY) {
  test(`8C.1 image: nothing more is sent once the grant expires ${name}`, async () => {
    const t = await createdTask();
    arrange(t);
    try {
      const res = await t.upload();
      assert.deepEqual([res.body.outcome, res.body.code], [outcome, "creation_expired"], JSON.stringify(res.body));
      assert.deepEqual(imageWrites(), sent);
      assert.deepEqual(await holds(), []);
    } finally {
      mock.restoreAll();
    }
  });
}

for (const status of [429, 503]) {
  test(`8C.2 image: a ${status} is unknown and never resent, so no later send can outlast the grant`, async () => {
    const t = await createdTask();
    t.images.patch = [() => { expire(); return answer(status); }];
    try {
      const res = await t.upload();
      assert.equal(res.body.outcome, "unknown", JSON.stringify(res.body));
      assert.deepEqual(imageWrites(), ["POST /images", "PATCH /services/900"]);
      assert.deepEqual(await holds(), []);
    } finally {
      mock.restoreAll();
    }
  });
}

// ── 8C.1: the screen's idea of a created task ─────────────────────────────
test("8C.1: only a positive safe-integer ID in a consistent answer counts as created", async () => {
  const { requestTaskCreation } = await import("../client/src/lib/createTask");
  const kind = async (status: number, body: string) => {
    const r: any = await requestTaskCreation("/synthetic", {}, (async () => new Response(body, { status })) as any);
    return r.ok ? "created" : r.unconfirmed ? "unknown" : "rejected";
  };
  for (const id of ["0", "-1", "1.5", "9007199254740993", '"1"', "true", "null", "[1]", "{}", "1e400"]) {
    assert.equal(await kind(201, `{"outcome":"created","id":${id}}`), "unknown", id);
  }
  for (const [status, body] of [[201, '{"outcome":"created"}'], [201, '{"outcome":"created","id":1'], [201, "[]"],
    [500, '{"outcome":"created","id":1}'], [201, '{"outcome":"not_created","id":1}'], [500, '{"outcome":"not_created","id":1}'],
    [201, '{"outcome":"not_created"}'], [201, '{"outcome":"unknown","id":1}'], [400, '{"outcome":"unknown"}'], [403, '{"id":1}']] as const) {
    assert.equal(await kind(status, body), "unknown", `${status} ${body}`);
  }
  assert.equal(await kind(201, '{"outcome":"created","id":9007199254740991}'), "created");
  assert.equal(await kind(403, '{"outcome":"not_created","message":"x"}'), "rejected");
});
