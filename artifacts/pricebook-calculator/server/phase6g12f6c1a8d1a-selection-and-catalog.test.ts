/**
 * Category selection, cost and catalog integrity for bulk pushes (6G.12F.6C.1A.8D.1A).
 * Real submit route and durable worker, fake ServiceTitan over fetch, synthetic data, disposable database.
 */
process.env.SESSION_SECRET = "synthetic-catalog-integrity-secret-0123456789";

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
type Resource = "categories" | "services" | "materials" | "equipment" | "accounts";
interface Catalog { categories: any[]; services: any[]; materials: any[]; equipment: any[] }
const fake = {
  catalog: {} as Catalog,
  patches: [] as { id: number; price: number }[],
  reads: [] as string[],
  /** Replaces the single-page answer for a resource. */
  page: undefined as undefined | ((resource: Resource, page: number) => Response | object | undefined),
  tokens: 0,
};
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input));
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  assert.ok(url.hostname.endsWith("servicetitan.io"), `unexpected external host ${url.hostname}`);
  if (url.hostname.startsWith("auth")) { fake.tokens++; return json({ access_token: `synthetic-token-${fake.tokens}`, expires_in: 900 }); }
  const path = url.pathname.replace(/^.*tenant\/[^/]+/, "");
  if ((init.method ?? "GET") === "PATCH") {
    const id = Number(path.split("/").pop());
    const { price } = JSON.parse(init.body);
    fake.patches.push({ id, price });
    return json({ id, price });
  }
  const resource = path.slice(1) as Resource;
  const page = Number(url.searchParams.get("page") ?? 1);
  fake.reads.push(`${resource}:${page}`);
  const custom = fake.page?.(resource, page);
  if (custom) return custom instanceof Response ? custom : json(custom);
  return json({ data: (fake.catalog as any)[resource] ?? [], page, hasMore: false });
}) as typeof fetch;

// ── Data and application ──────────────────────────────────────────────────
let sequence = 0;
let current: { workspaceId: number; ownerId: number; tenantId: number };

async function world() {
  const tag = `cat-${++sequence}`;
  const ownerId = (await pool.query("INSERT INTO users (name, email, role, push_permission) VALUES ($1, $2, 'user', 'none') RETURNING id",
    [tag, `${tag}@example.invalid`])).rows[0].id as number;
  const workspaceId = (await pool.query(
    "INSERT INTO workspaces (owner_user_id, name, onboarding_status, service_titan_app_key_encrypted) VALUES ($1, $2, 'complete', $3) RETURNING id",
    [ownerId, tag, encryptCredential("synthetic-app-key")])).rows[0].id;
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role, push_permission) VALUES ($1, $2, 'owner', 'admin', 'both')", [workspaceId, ownerId]);
  const tenantId = (await pool.query(
    `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret_encrypted, client_secret, app_key)
     VALUES ($1, $2, $3, $4, $5, '', '') RETURNING id`,
    [workspaceId, tag, `77${1000 + sequence}`, `client-${tag}`, encryptCredential("synthetic-client-secret")])).rows[0].id;
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'growth', 'active', $2, now(), now() + interval '1 day', $3)`,
    [workspaceId, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 5 })]);
  await storage.getSettings(workspaceId);
  await pool.query("UPDATE settings SET gross_margin_min_percent = 0 WHERE workspace_id = $1", [workspaceId]);
  clearServiceTitanTokenCache();
  Object.assign(fake, { patches: [], reads: [], page: undefined, tokens: 0 });
  return (current = { workspaceId, ownerId, tenantId });
}

let call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
let server: ReturnType<typeof createServer>;

test.before(async () => {
  await initializeBillingFoundation();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => true;
    req.user = { id: current.ownerId, name: "synthetic", role: "admin", pushPermission: "both", platformRole: "none" };
    req.workspace = { id: current.workspaceId, ownerUserId: current.ownerId };
    req.entitlements = { administratorExempt: false, hasAccess: true, features: { bulkRepricing: true, controlledRollback: true, pricebookItemLimit: null } };
    next();
  });
  server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  call = async (method, path, body) => {
    const res = await realFetch(`${base}/api/${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" },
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
const history = async (id: number) => (await pool.query("SELECT * FROM push_history WHERE id = $1", [id])).rows[0];

const KINDS = [
  { kind: "installation", route: "push" },
  { kind: "repair", route: "push-repair" },
] as const;
type Kind = (typeof KINDS)[number];

/** No tax, commission, financing or labor, and a 50% margin or 100% markup: price is exactly twice the cost. */
const body = (categoryIds: unknown, over: object = {}) => ({
  categoryIds, targetGmPercent: 50, materialMarkupPercent: 100, laborMode: "percent", laborPercent: 0,
  salesTaxPercent: 0, commissionPercent: 0, commissionBurdenPercent: 0, financingFeePercent: 0, laborBurdenPercent: 0, ...over,
});
const bodyFor = (k: Kind, categoryIds: unknown, over: object = {}) => body(categoryIds, { calculationMode: k.kind === "installation" ? "gm" : "markup", ...over });

/** Category 1 > (2 > 5, 3, 4); 6 is a second root. */
const tree = () => [
  { id: 1, name: "HVAC Systems", subcategories: [
    { id: 2, name: "American Standard", subcategories: [{ id: 5, name: "Heat pumps" }] },
    { id: 3, name: "Carrier" },
    { id: 4, name: "Trane" },
  ] },
  { id: 6, name: "Plumbing" },
];
const material = (id: number, cost: unknown = 100, over: object = {}) => ({ id, cost, ...over });
const equipment = (id: number, cost: unknown = 50, over: object = {}) => ({ id, cost, ...over });
const svc = (id: number, categories: number[], over: object = {}) => ({
  id, code: `S-${id}`, displayName: `Service ${id}`, price: 10, cost: 0, hours: 1, active: true,
  categories: categories.map((c) => ({ id: c })),
  serviceMaterials: [{ skuId: 1, quantity: 1 }], serviceEquipment: [], ...over,
});
const catalog = (over: Partial<Catalog> = {}): Catalog => ({
  categories: tree(), materials: [material(1)], equipment: [equipment(101)],
  services: [svc(10, [1]), svc(20, [2]), svc(30, [3]), svc(40, [4]), svc(50, [5]), svc(60, [6])], ...over,
});

async function submit(k: Kind, categoryIds: unknown, over: object = {}) {
  const hold = mock.method(pushQueue, "triggerDrain", async () => {});
  try {
    return await call("POST", `servicetitan/${current.tenantId}/${k.route}`, bodyFor(k, categoryIds, over));
  } finally {
    hold.mock.restore();
  }
}

async function push(k: Kind, categoryIds: number[], data: Catalog, options: { over?: object; page?: typeof fake.page; between?: () => void } = {}) {
  await world();
  fake.catalog = data;
  const res = await submit(k, categoryIds, options.over);
  assert.ok([200, 202].includes(res.status), JSON.stringify(res.body));
  const id = res.body.historyId;
  fake.page = options.page;
  options.between?.();
  await pushQueue.triggerDrain();
  for (const end = Date.now() + 30_000; ; await sleep(20)) {
    if (["completed", "failed", "cancelled"].includes((await history(id)).status)) break;
    assert.ok(Date.now() < end, `push ${id} did not finish`);
  }
  const record = await history(id);
  return {
    id, record,
    sent: fake.patches.map((p) => p.id).sort((a, b) => a - b),
    prices: Object.fromEntries(fake.patches.map((p) => [p.id, p.price])),
    metrics: JSON.parse(record.metrics ?? "null"),
    messages: (JSON.parse(record.error_messages ?? "[]") as string[]).join("\n"),
  };
}

function assertNothingSent(r: Awaited<ReturnType<typeof push>>, message: RegExp) {
  assert.deepEqual(r.sent, []);
  assert.deepEqual([r.record.status, r.record.updated_count], ["failed", 0]);
  assert.match(r.messages, message);
  assert.match(r.messages, /No prices were changed/);
}

// ── Category selection ────────────────────────────────────────────────────
for (const k of KINDS) {
  const t = (name: string, fn: () => Promise<void>) => test(`8D.1A ${k.kind}: ${name}`, fn);
  const selects = (name: string, ids: number[], expected: number[], data: () => Catalog = catalog) =>
    t(name, async () => {
      const r = await push(k, ids, data());
      assert.deepEqual(r.sent, expected);
      for (const id of expected) assert.equal(r.prices[id], 200);
    });

  selects("a parent with one excluded child (reviewer's case)", [1, 2], [20], () => catalog({ services: [svc(20, [2]), svc(30, [3])] }));
  selects("a parent with several excluded children", [1, 2], [10, 20]);
  selects("an excluded third-level category stays excluded", [1, 2, 3], [10, 20, 30]);
  selects("children selected without their parent", [3, 5], [30, 50]);
  selects("everything selected, then exclusions", [1, 2, 4, 5, 6], [10, 20, 40, 50, 60]);
  selects("a parent alone does not include its children", [1], [10]);
  selects("a service in a selected and an unselected category qualifies once", [1, 2], [70],
    () => catalog({ services: [svc(70, [3, 2]), svc(30, [3])] }));
  selects("duplicate service records are sent once", [2], [20], () => catalog({ services: [svc(20, [2]), svc(20, [2])] }));
  selects("a service with no category is never sent", [1, 2], [20], () => catalog({ services: [svc(20, [2]), svc(80, [])] }));
  selects("repeated submitted IDs do not repeat updates", [2, 2, 2], [20]);

  t("a descendant added after submission is not authorized", async () => {
    const data = catalog({ services: [svc(20, [2]), svc(90, [9])] });
    const r = await push(k, [1, 2], data, { between: () => { data.categories[0].subcategories!.push({ id: 9, name: "Added later" }); } });
    assert.deepEqual(r.sent, [20]);
  });

  t("moving an excluded category under a selected one does not authorize it", async () => {
    const data = catalog({ services: [svc(20, [2]), svc(60, [6])] });
    const r = await push(k, [2], data, { between: () => {
      data.categories = [{ id: 1, name: "HVAC Systems", subcategories: [{ id: 2, name: "American Standard", subcategories: [{ id: 6, name: "Plumbing" }] }] }];
    } });
    assert.deepEqual(r.sent, [20]);
  });

  for (const [name, change] of [
    ["removed", (c: any[]) => { c[0].subcategories = c[0].subcategories.filter((s: any) => s.id !== 3); }],
    ["made inactive", (c: any[]) => { c[0].subcategories[1].active = false; }],
    ["under a parent made inactive", (c: any[]) => { c[0].active = false; }],
  ] as const) {
    t(`a selected category ${name} stops the whole push before any update`, async () => {
      const data = catalog();
      const r = await push(k, [3, 6], data, { between: () => change(data.categories) });
      assertNothingSent(r, /selected categor.*\b3\b/i);
    });
  }

  t("a failed category lookup stops the push instead of continuing", async () => {
    const r = await push(k, [1, 2], catalog(), { page: (res) => (res === "categories" ? json({ title: "synthetic" }, 500) : undefined) });
    assert.deepEqual(r.sent, []);
    assert.equal(r.record.status, "failed");
  });

  t("inactive services are still updated (existing behaviour, recorded for the owner)", async () => {
    const r = await push(k, [2], catalog({ services: [svc(20, [2], { active: false })] }));
    assert.deepEqual(r.sent, [20]);
  });

  t("a malformed selection is refused at submission", async () => {
    await world();
    fake.catalog = catalog();
    for (const ids of [[], "1", [1.5], ["1"], [0], [-1], [null], [1, {}], Array.from({ length: 10_001 }, (_, i) => i + 1)]) {
      const res = await submit(k, ids);
      assert.equal(res.status, 400, `accepted ${JSON.stringify(ids).slice(0, 40)}`);
    }
    assert.equal((await pool.query("SELECT 1 FROM push_history WHERE workspace_id = $1", [current.workspaceId])).rowCount, 0);
  });
}

// ── Cost integrity ────────────────────────────────────────────────────────
/** Service 20 is the one under test; service 30 is sound and must still be priced. */
const withBad = (bad: object, over: Partial<Catalog> = {}) => catalog({
  services: [svc(20, [2], bad), svc(30, [2])], ...over,
});
const eq = (id: number, quantity: unknown = 1) => ({ serviceEquipment: [{ skuId: id, quantity }] });
const mat = (id: number, quantity: unknown = 1) => ({ serviceMaterials: [{ skuId: id, quantity }] });

const BLOCKED: [string, () => Catalog, RegExp][] = [
  ["linked material missing from the catalog", () => withBad(mat(2)), /material 2 .*not in the material/i],
  ["linked equipment missing from the catalog", () => withBad(eq(999)), /equipment 999 .*not in the equipment/i],
  ["equipment-linked material missing", () => withBad(eq(101), { equipment: [equipment(101, 50, { equipmentMaterials: [{ skuId: 2, quantity: 1 }] })] }), /material 2/i],
  ["equipment-linked material (alternate shape) missing", () => withBad(eq(101), { equipment: [equipment(101, 50, { materials: [{ id: 2, quantity: 1 }] })] }), /material 2/i],
  ["material with no cost field", () => withBad(mat(2), { materials: [material(1), { id: 2 }] }), /material 2 .*cost/i],
  ["material with a null cost", () => withBad(mat(2), { materials: [material(1), material(2, null)] }), /material 2 .*cost/i],
  ["material with a text cost", () => withBad(mat(2), { materials: [material(1), material(2, "12")] }), /material 2 .*cost/i],
  ["material with a text vendor cost", () => withBad(mat(2), { materials: [material(1), material(2, 5, { primaryVendor: { primarySubAccount: { cost: "7" } } })] }), /material 2 .*cost/i],
  ["equipment with no cost field", () => withBad(eq(102), { equipment: [{ id: 102 }] }), /equipment 102 .*cost/i],
  ["link with no identifier", () => withBad({ serviceEquipment: [{ quantity: 1 }] }), /equipment link.*identifier/i],
  ["zero quantity", () => withBad(mat(1, 0)), /quantity/i],
  ["negative quantity", () => withBad(mat(1, -1)), /quantity/i],
  ["text quantity", () => withBad(eq(101, "2")), /quantity/i],
  ["bad equipment-linked quantity", () => withBad(eq(101), { equipment: [equipment(101, 50, { equipmentMaterials: [{ skuId: 1, quantity: 0 }] })] }), /quantity/i],
  ["no current price", () => withBad({ price: undefined }), /current price/i],
  ["material links not returned", () => withBad({ serviceMaterials: undefined }), /material links/i],
  ["equipment links not returned", () => withBad({ serviceEquipment: undefined }), /equipment links/i],
  ["equipment links malformed", () => withBad({ serviceEquipment: "none" }), /equipment links/i],
];

async function assertBlocked(k: Kind, r: Awaited<ReturnType<typeof push>>, dependency: RegExp) {
  assert.deepEqual(r.sent, [30], "only the sound service is sent");
  assert.equal(r.prices[30], 200);
  assert.deepEqual([r.record.status, r.record.processed_count, r.record.updated_count, r.record.skipped_count, r.record.error_count, r.record.ambiguous_count],
    ["completed", 2, 1, 0, 1, 0]);
  assert.deepEqual([r.metrics.blockedCount, r.metrics.failedCount], [1, 0]);
  assert.match(r.messages, /Not priced: service 20 /);
  assert.match(r.messages, dependency);
  const listed = (await call("GET", "push-history")).body.find((h: any) => h.id === r.id);
  assert.equal(listed.outcome.kind, "not_priced");
  assert.deepEqual(listed.outcome.counts, { confirmed: 1, rejected: 0, uncertain: 0, notSent: 0, notPriced: 1 });
}

for (const k of KINDS) {
  for (const [name, data, dependency] of BLOCKED) {
    test(`8D.1A ${k.kind}: ${name} leaves that price unchanged`, async () => assertBlocked(k, await push(k, [2], data()), dependency));
  }
  for (const laborMode of k.kind === "repair" ? ["hours", "dollars"] : ["hours"]) {
    for (const hours of [undefined, -1, "2"]) {
      test(`8D.1A ${k.kind}: labor hours ${JSON.stringify(hours)} in ${laborMode} mode leaves that price unchanged`, async () => {
        const r = await push(k, [2], catalog({ services: [svc(20, [2], { hours }), svc(30, [2], { hours: 0 })] }),
          { over: { laborMode, highestTechRate: 30 } });
        await assertBlocked(k, r, /labor hours/i);
      });
    }
  }

  const priced = (name: string, data: () => Catalog, expected: Record<number, number>, over?: object) =>
    test(`8D.1A ${k.kind}: ${name}`, async () => {
      const r = await push(k, [2], data(), { over });
      assert.deepEqual(r.prices, expected);
      assert.equal(r.metrics.blockedCount, 0);
    });
  const one = (over: object, data: Partial<Catalog> = {}) => () => catalog({ services: [svc(20, [2], over)], ...data });

  priced("a material that really costs zero is a zero cost", one({}, { materials: [material(1, 0)] }), { 20: 0 });
  priced("a positive primary-vendor cost is used", one({}, { materials: [material(1, 100, { primaryVendor: { primarySubAccount: { cost: 70 } } })] }), { 20: 140 });
  priced("a zero primary-vendor cost falls back to the base cost", one({}, { materials: [material(1, 100, { primaryVendor: { primarySubAccount: { cost: 0 } } })] }), { 20: 200 });
  priced("an absent quantity counts as one", one({ serviceMaterials: [{ skuId: 1 }] }), { 20: 200 });
  priced("a credit line reduces a positive cost", one({ serviceMaterials: [{ skuId: 1, quantity: 1 }, { skuId: 2, quantity: 1 }] }, { materials: [material(1), material(2, -20)] }), { 20: 160 });
  priced("null links mean nothing is linked", one({ serviceEquipment: null }), { 20: 200 });
  priced("hours are irrelevant outside hourly labor", one({ hours: undefined }), { 20: 200 });
}

test("8D.1A installation: target M&E prices do not depend on labor hours, so missing hours do not block them", async () => {
  const r = await push(KINDS[0], [2], catalog({ services: [svc(20, [2], { hours: undefined })] }),
    { over: { calculationMode: "me", targetMePercent: 50, laborMode: "hours", highestTechRate: 30 } });
  assert.deepEqual([r.prices, r.metrics.blockedCount], [{ 20: 200 }, 0]);
});

const ZERO = { skipZeroEquipment: true, zeroEquipmentSetZeroPrice: true };
const installation = KINDS[0], repair = KINDS[1];

test("8D.1A installation: missing equipment never becomes a $0 price (reviewer's case)", async () => {
  const r = await push(installation, [2], catalog({ services: [svc(20, [2], { price: 4500, ...eq(101) })], equipment: [equipment(999)] }), { over: ZERO });
  assert.deepEqual(r.sent, []);
  assert.deepEqual([r.record.updated_count, r.metrics.blockedCount], [0, 1]);
  assert.match(r.messages, /equipment 101/i);
});
test("8D.1A installation: intentional zero pricing still applies to unlinked and zero-cost equipment", async () => {
  const r = await push(installation, [2], catalog({ services: [svc(20, [2]), svc(30, [2], eq(101)), svc(40, [2], { price: 0 })], equipment: [equipment(101, 0)] }), { over: ZERO });
  assert.deepEqual(r.prices, { 20: 0, 30: 0 });
});
test("8D.1A installation: a zero-equipment skip stays a skip", async () => {
  const r = await push(installation, [2], catalog({ services: [svc(20, [2])] }), { over: { skipZeroEquipment: true } });
  assert.deepEqual([r.sent, r.record.skipped_count, r.metrics.blockedCount], [[], 1, 0]);
});
test("8D.1A repair: skip-no-materials does not hide a missing dependency as a skip", async () => {
  const r = await push(repair, [2], catalog({ services: [svc(20, [2], mat(2)), svc(30, [2], { serviceMaterials: [] })] }), { over: { skipNoMaterials: true } });
  assert.deepEqual([r.sent, r.record.skipped_count, r.metrics.blockedCount], [[], 1, 1]);
});

// ── Catalog completeness ──────────────────────────────────────────────────
const LIMITS = { categories: 50, services: 200, materials: 100, equipment: 100 } as const;
type Paged = keyof typeof LIMITS;
const FETCH: Record<Paged, (api: InstanceType<typeof ServiceTitanAPI>) => Promise<any[]>> = {
  categories: (a) => a.getCategories(), services: (a) => a.getServices(), materials: (a) => a.getMaterials(), equipment: (a) => a.getEquipment(),
};
const api = () => new ServiceTitanAPI({ id: 1, tenantId: "88", clientId: "c", clientSecret: "s", appKey: "k" } as any, { retryBaseDelayMs: 1 } as any);
const row = (n: number) => ({ id: n, cost: 1, name: `n${n}` });
/** One record per page, so the page limit is reached cheaply. */
const paged = (resource: Paged, pages: number, change?: (page: number, answer: any) => any) => (res: Resource, page: number) => {
  if (res !== resource) return undefined;
  const answer = { data: [row(page)], page, hasMore: page < pages };
  return change ? change(page, answer) : answer;
};

for (const resource of Object.keys(LIMITS) as Paged[]) {
  const limit = LIMITS[resource];
  const load = async (page: NonNullable<typeof fake.page>) => {
    await world();
    fake.page = page;
    return FETCH[resource](api());
  };
  for (const pages of [limit - 1, limit]) {
    test(`8D.1A ${resource}: ${pages} pages (at or below the limit of ${limit}) load completely`, async () => {
      assert.equal((await load(paged(resource, pages))).length, pages);
    });
  }
  const refused: [string, NonNullable<typeof fake.page>][] = [
    [`more data beyond the limit of ${limit} pages`, paged(resource, limit + 1)],
    ["an empty page that says there is more", paged(resource, 3, (p, a) => (p === 2 ? { ...a, data: [] } : a))],
    ["no data collection", paged(resource, 1, (_p, a) => ({ hasMore: a.hasMore }))],
    ["a data collection that is not a list", paged(resource, 1, (_p, a) => ({ ...a, data: {} }))],
    ["no hasMore flag", paged(resource, 1, (_p, a) => ({ data: a.data }))],
    ["a record with no identifier", paged(resource, 1, (_p, a) => ({ ...a, data: [{ cost: 1 }] }))],
    ["a repeated page", paged(resource, 3, (p, a) => (p === 2 ? { ...a, data: [row(1)] } : a))],
    ["a page number other than the one requested", paged(resource, 3, (p, a) => (p === 2 ? { ...a, page: 1 } : a))],
    ["the same record with different content", paged(resource, 1, (_p, a) => ({ ...a, data: [row(1), { ...row(1), cost: 2 }] }))],
    ["a total that does not match what arrived", paged(resource, 2, (_p, a) => ({ ...a, totalCount: 5 }))],
  ];
  for (const [name, page] of refused) {
    test(`8D.1A ${resource}: ${name} is an incomplete catalog`, async () => {
      await assert.rejects(load(page), /could not be loaded completely/i);
    });
  }
  test(`8D.1A ${resource}: a repeated record on one page that the total counts is not a missing record`, async () => {
    assert.equal((await load(paged(resource, 1, (_p, a) => ({ ...a, data: [row(1), row(1)], totalCount: 2 })))).length, 1);
  });
  test(`8D.1A ${resource}: a server error part-way fails the whole load`, async () => {
    await assert.rejects(load(paged(resource, 3, (p, a) => (p === 2 ? json({ title: "synthetic" }, 500) : a))));
  });
  test(`8D.1A ${resource}: a timeout or network failure part-way fails the whole load`, async () => {
    await assert.rejects(load(paged(resource, 3, (p, a) => { if (p === 2) throw new TypeError("fetch failed", { cause: new Error("synthetic reset") }); return a; })));
  });
  test(`8D.1A ${resource}: a truncated response fails the whole load`, async () => {
    await assert.rejects(load(paged(resource, 3, (p, a) => (p === 2 ? new Response('{"data":[', { status: 200 }) : a))));
  });
  test(`8D.1A ${resource}: a token refresh part-way keeps every page`, async () => {
    let refused = false;
    const got = await load(paged(resource, 3, (p, a) => {
      if (p === 2 && !refused) { refused = true; return json({ title: "synthetic" }, 401); }
      return a;
    }));
    assert.deepEqual([got.length, fake.tokens], [3, 2]);
  });
}

for (const k of KINDS) {
  for (const resource of ["materials", "equipment"] as const) {
    test(`8D.1A ${k.kind}: a referenced ${resource} record beyond the page limit stops the whole push`, async () => {
      const limit = LIMITS[resource];
      const data = catalog({ services: [svc(20, [2], resource === "materials" ? mat(limit + 1) : eq(limit + 1)), svc(30, [2])] });
      const r = await push(k, [2], data, { page: paged(resource, limit + 1) });
      assertNothingSent(r, new RegExp(`${resource === "materials" ? "material" : "equipment"} catalog could not be loaded completely`, "i"));
    });
    test(`8D.1A ${k.kind}: an empty ${resource} catalog that services refer to stops the whole push`, async () => {
      const r = await push(k, [2], catalog({ services: [svc(20, [2], eq(101)), svc(30, [2])], [resource]: [] }));
      assertNothingSent(r, /catalog could not be loaded completely/i);
    });
  }
  test(`8D.1A ${k.kind}: a truncated service catalog stops the whole push`, async () => {
    const r = await push(k, [2], catalog(), { page: (res) => (res === "services" ? { data: [svc(20, [2])], hasMore: "yes" } : undefined) });
    assertNothingSent(r, /service catalog could not be loaded completely/i);
  });
}
