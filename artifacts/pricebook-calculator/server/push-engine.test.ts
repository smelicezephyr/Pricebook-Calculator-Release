import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";
import { pool } from "./db";
import {
  ServiceTitanAPI,
  ServiceTitanMetricsCollector,
  clearServiceTitanTokenCache,
} from "./servicetitan";
import {
  processPush,
  processRepairPush,
  filterCatalogServicesLocally,
  resolveUpdateConcurrency,
} from "./pushProcessor";
import { pushQueue } from "./pushQueue";
import { executePushRevert } from "./pushRevert";
import {
  PRICING_FORMULA_VERSION,
  calculateSystemPrice,
  calculateRepairPrice,
  validateSystemPricingConfig,
  validateRepairPricingConfig,
} from "@shared/pricing";
import { getCachedTechRate, setCachedTechRate, clearCachedTechRate } from "./techRateCache";
import { pushProgressEmitter } from "./pushProgress";

function makeTenant(overrides: Partial<any> = {}): any {
  return {
    id: 9001,
    workspaceId: 7001,
    name: "Synthetic Test Tenant",
    tenantId: "900100",
    clientId: `cid-${randomUUID().slice(0, 8)}`,
    clientSecret: `csec-${randomUUID().slice(0, 8)}`,
    appKey: `app-${randomUUID().slice(0, 8)}`,
    afterHoursMultiplier: 1.5,
    ...overrides,
  };
}

function makeSyntheticCatalog(totalServices: number, categoryIds: number[], options?: { includeUnverifiable?: number; includeUnrelated?: number; includeNested?: boolean }) {
  const categories = [
    {
      id: 100,
      name: "Root Systems",
      active: true,
      parentId: null,
      categoryType: "Services",
      subcategories: [
        ...categoryIds.map((id, i) => ({
          id,
          name: `Cat ${id}`,
          active: true,
          categoryType: "Services",
          position: i,
          subcategories: options?.includeNested && i === 0
            ? [{ id: 1011, name: "Nested Grandchild", active: true, categoryType: "Services", position: 0 }]
            : [],
        })),
        { id: 999, name: "Unrelated Category", active: true, categoryType: "Services", position: 99 },
      ],
    },
  ];
  const materials = Array.from({ length: 200 }, (_, i) => ({
    id: 1000 + i,
    name: `Mat ${i}`,
    code: `M-${i}`,
    cost: 10 + (i % 50),
    price: 20 + (i % 50),
    active: true,
    primaryVendor: i % 3 === 0 ? { primarySubAccount: { cost: 12.5 + (i % 40) } } : undefined,
  }));
  const equipment = Array.from({ length: 100 }, (_, i) => ({
    id: 2000 + i,
    name: `Equip ${i}`,
    code: `E-${i}`,
    cost: 500 + (i % 10) * 100,
    price: 1000,
    active: true,
    equipmentMaterials: i % 2 === 0 ? [{ skuId: 1000 + (i % 200), quantity: 2 }] : [],
  }));
  const services: any[] = Array.from({ length: totalServices }, (_, i) => {
    const catId = categoryIds[i % categoryIds.length];
    return {
      id: 50000 + i,
      name: `Service ${i}`,
      code: `SVC-${i}`,
      price: 100,
      cost: 50,
      hours: 2 + (i % 4),
      active: i % 25 !== 0,
      categoryId: catId,
      categories: [{ id: catId, name: `Cat ${catId}` }],
      serviceMaterials: [{ skuId: 1000 + (i % 200), quantity: 1 + (i % 3) }],
      serviceEquipment: i % 5 === 0 ? [] : [{ skuId: 2000 + (i % 100), quantity: 1 }],
    };
  });

  if (options?.includeNested) {
    services.push({
      id: 88001,
      name: "Grandchild Service",
      code: "SVC-GC",
      price: 100,
      cost: 50,
      hours: 2,
      active: true,
      categoryId: 1011,
      categories: [{ id: 1011, name: "Nested Grandchild" }],
      serviceMaterials: [{ skuId: 1000, quantity: 1 }],
      serviceEquipment: [{ skuId: 2000, quantity: 1 }],
    });
  }
  for (let u = 0; u < (options?.includeUnverifiable ?? 0); u++) {
    services.push({
      id: 89000 + u,
      name: `Unverifiable ${u}`,
      code: `SVC-UNV-${u}`,
      price: 100,
      cost: 50,
      hours: 1,
      active: true,
      serviceMaterials: [{ skuId: 1000, quantity: 1 }],
      serviceEquipment: [{ skuId: 2000, quantity: 1 }],
    });
  }
  for (let r = 0; r < (options?.includeUnrelated ?? 0); r++) {
    services.push({
      id: 89500 + r,
      name: `Unrelated ${r}`,
      code: `SVC-UNR-${r}`,
      price: 100,
      cost: 50,
      hours: 1,
      active: true,
      categoryId: 999,
      categories: [{ id: 999, name: "Unrelated Category" }],
      serviceMaterials: [{ skuId: 1000, quantity: 1 }],
      serviceEquipment: [{ skuId: 2000, quantity: 1 }],
    });
  }

  return { categories, materials, equipment, services };
}

function installMockServiceTitan(
  catalog: ReturnType<typeof makeSyntheticCatalog>,
  handlers?: {
    onPatch?: (serviceId: number, body: any, attempt: number) => Response | Promise<Response> | null;
    onGetService?: (serviceId: number) => Response | null;
    onToken?: (callNum: number, body: string) => Response | null;
    onPostService?: (body: any, callNum: number) => Response | Promise<Response> | null;
  },
) {
  const origFetch = globalThis.fetch;
  const counts = { auth: 0, categories: 0, services: 0, materials: 0, equipment: 0, patch: 0, getService: 0, postService: 0 };
  const patchPayloads = new Map<number, any[]>();
  const patchAttempts = new Map<number, number>();
  const currentPrices = new Map<number, number>();
  for (const s of catalog.services) currentPrices.set(s.id, s.price);

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/connect/token")) {
      counts.auth++;
      if (handlers?.onToken) {
        const custom = handlers.onToken(counts.auth, String(init?.body ?? ""));
        if (custom) return custom;
      }
      return new Response(
        JSON.stringify({ access_token: `mock-tok-${counts.auth}`, token_type: "Bearer", expires_in: 900 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const u = new URL(url);
    const page = Number(u.searchParams.get("page") || "1");
    const pageSize = Number(u.searchParams.get("pageSize") || "500");

    if (u.pathname.endsWith("/categories")) {
      counts.categories++;
      return new Response(
        JSON.stringify({ data: page === 1 ? catalog.categories : [], page, pageSize, totalCount: catalog.categories.length, hasMore: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (u.pathname.endsWith("/services") && (!init?.method || init.method === "GET")) {
      counts.services++;
      const codeFilter = u.searchParams.get("code");
      if (codeFilter) {
        const found = catalog.services.filter((s) => s.code === codeFilter);
        return new Response(JSON.stringify({ data: found, page: 1, pageSize: 50, hasMore: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const start = (page - 1) * pageSize;
      const slice = catalog.services.slice(start, start + pageSize);
      return new Response(
        JSON.stringify({ data: slice, page, pageSize, totalCount: catalog.services.length, hasMore: start + pageSize < catalog.services.length }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (u.pathname.endsWith("/services") && init?.method === "POST") {
      counts.postService++;
      const body = JSON.parse(String(init.body || "{}"));
      if (handlers?.onPostService) {
        const custom = await handlers.onPostService(body, counts.postService);
        if (custom) return custom;
      }
      const created = { id: 99000 + counts.postService, ...body };
      catalog.services.push(created);
      return new Response(JSON.stringify(created), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (u.pathname.endsWith("/materials")) {
      counts.materials++;
      const start = (page - 1) * pageSize;
      const slice = catalog.materials.slice(start, start + pageSize);
      return new Response(
        JSON.stringify({ data: slice, page, pageSize, hasMore: start + pageSize < catalog.materials.length }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (u.pathname.endsWith("/equipment")) {
      counts.equipment++;
      const start = (page - 1) * pageSize;
      const slice = catalog.equipment.slice(start, start + pageSize);
      return new Response(
        JSON.stringify({ data: slice, page, pageSize, hasMore: start + pageSize < catalog.equipment.length }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const svcMatch = u.pathname.match(/\/services\/(\d+)$/);
    if (svcMatch && (!init?.method || init.method === "GET")) {
      counts.getService++;
      const serviceId = Number(svcMatch[1]);
      if (handlers?.onGetService) {
        const custom = handlers.onGetService(serviceId);
        if (custom) return custom;
      }
      const svc = catalog.services.find((s) => s.id === serviceId);
      if (!svc) return new Response("Not found", { status: 404 });
      return new Response(JSON.stringify({ ...svc, price: currentPrices.get(serviceId) ?? svc.price }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (svcMatch && init?.method === "PATCH") {
      counts.patch++;
      const serviceId = Number(svcMatch[1]);
      const body = JSON.parse(String(init.body || "{}"));
      const attempt = (patchAttempts.get(serviceId) ?? 0) + 1;
      patchAttempts.set(serviceId, attempt);
      if (handlers?.onPatch) {
        const custom = await handlers.onPatch(serviceId, body, attempt);
        if (custom) return custom;
      }
      const list = patchPayloads.get(serviceId) ?? [];
      list.push(body);
      patchPayloads.set(serviceId, list);
      if (typeof body.price === "number") currentPrices.set(serviceId, body.price);
      return new Response(JSON.stringify({ id: serviceId, price: body.price, cost: 50 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not found", { status: 404 });
  }) as any;

  return {
    counts,
    patchPayloads,
    currentPrices,
    restore: () => {
      globalThis.fetch = origFetch;
    },
  };
}

const basePushParams = {
  tenantId: 9001,
  historyId: 1,
  targetMePercent: 30,
  roundUp: true,
  salesTaxPercent: 6.35,
  laborMode: "percent",
  laborPercent: 7,
  laborHourlyRate: 125,
  laborBurdenPercent: 20,
  commissionPercent: 10,
  commissionBurdenPercent: 20,
  financingFeePercent: 6,
  skipZeroEquipment: false,
  zeroEquipmentSetZeroPrice: false,
};

test("1-6. Category filtering: single, multiple single-pass, nested descendants, overlapping dedup, missing metadata exclusion, large paginated catalog", async () => {
  clearServiceTitanTokenCache();
  // 2,500 services across 5 pages (500/page), 10 categories + 1 nested grandchild + 3 unverifiable + 5 unrelated
  const cats = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
  const catalog = makeSyntheticCatalog(2500, cats, {
    includeNested: true,
    includeUnverifiable: 3,
    includeUnrelated: 5,
  });
  // Add an overlapping service that belongs to BOTH 101 and 102 and appears twice in catalog
  const overlapping = {
    id: 87001,
    name: "Overlapping Service",
    code: "SVC-OVL",
    price: 100,
    cost: 50,
    hours: 2,
    active: true,
    categoryId: 101,
    categories: [{ id: 101 }, { id: 102 }],
    serviceMaterials: [{ skuId: 1000, quantity: 1 }],
    serviceEquipment: [{ skuId: 2000, quantity: 1 }],
  };
  catalog.services.push(overlapping, { ...overlapping });

  const mock = installMockServiceTitan(catalog);
  try {
    const tenant = makeTenant();
    const res = await processPush(
      // The nested grandchild is in scope because it is submitted, as the browser does when its ancestor is ticked.
      { ...basePushParams, categoryIds: [...cats, 1011], concurrency: 20 },
      tenant,
      { apiOptions: { retryBaseDelayMs: 5 } },
    );

    // Total catalog = 2500 + 1 nested + 3 unverifiable + 5 unrelated + 2 overlapping = 2511 -> 6 pages at 500/page
    // Single-pass: services GET calls MUST be 6 (NOT 6 * 10 = 60!)
    assert.equal(mock.counts.services, 6, "Must fetch paginated services catalog in a single pass");
    assert.equal(res.metrics.unverifiableCategoryCount, 3, "Must exclude services missing category metadata");
    // Expected matched: 2500 + 1 nested grandchild (1011 under 101) + 1 deduplicated overlapping = 2502
    assert.equal(res.processed, 2502);
    assert.equal(res.updated, 2502);
    assert.equal(res.errors.length, 0);

    // Overlapping service updated ONCE, unrelated & unverifiable NEVER updated, cost NEVER sent
    assert.equal(mock.patchPayloads.get(87001)?.length, 1);
    assert.equal(mock.patchPayloads.get(88001)?.length, 1);
    assert.equal(mock.patchPayloads.has(89000), false);
    assert.equal(mock.patchPayloads.has(89500), false);
    for (const [, payloads] of mock.patchPayloads) {
      for (const p of payloads) {
        assert.equal("cost" in p, false, "Must NEVER write read-only cost field");
        assert.equal(typeof p.price, "number");
      }
    }
  } finally {
    mock.restore();
  }
});

test("7-10. Calculation parity (system + repair) and scalability across 100, 1,000, 5,000, and 10,000 services", async () => {
  clearServiceTitanTokenCache();
  // Exact baseline prices captured on unmodified commercial engine:
  const expectedFirst5: Array<[number, number]> = [
    [50000, 45],
    [50001, 2205],
    [50002, 2695],
    [50003, 2891],
    [50004, 3390],
  ];

  for (const size of [100, 1000, 5000, 10000]) {
    const cats = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
    const catalog = makeSyntheticCatalog(size, cats);
    const mock = installMockServiceTitan(catalog);
    try {
      const tenant = makeTenant();
      const res = await processPush(
        { ...basePushParams, categoryIds: cats, concurrency: 20 },
        tenant,
        { apiOptions: { retryBaseDelayMs: 5 } },
      );
      assert.equal(res.processed, size);
      assert.equal(res.updated, size);
      assert.equal(res.errors.length, 0);
      assert.equal(mock.counts.services, Math.ceil(size / 500), `Single-pass pagination for ${size} services`);

      // Verify bit-for-bit calculation parity against pre-change commercial baseline
      for (const [svcId, expectedPrice] of expectedFirst5) {
        assert.equal(mock.currentPrices.get(svcId), expectedPrice, `Parity mismatch for service ${svcId} at size=${size}`);
      }
    } finally {
      mock.restore();
    }
  }

  // Also verify Repair Push single-pass + exact formula (afterHours, skipNoMaterials, hours mode)
  const repairCatalog = makeSyntheticCatalog(50, [101, 102, 103]);
  const repairMock = installMockServiceTitan(repairCatalog);
  try {
    const tenant = makeTenant();
    const res = await processRepairPush(
      {
        tenantId: 9001,
        historyId: 2,
        categoryIds: [101, 102, 103],
        materialMarkupPercent: 100,
        salesTaxPercent: 6.35,
        laborMode: "hours",
        laborHourlyRate: 125,
        numTechs: 1,
        laborBurdenPercent: 20,
        commissionPercent: 10,
        commissionBurdenPercent: 20,
        financingFeePercent: 4,
        roundUp: true,
        skipNoMaterials: true,
        afterHours: true,
        afterHoursPricingMultiplier: 1.5,
        concurrency: 10,
      },
      tenant,
      { apiOptions: { retryBaseDelayMs: 5 } },
    );
    assert.equal(repairMock.counts.services, 1, "Repair push must also use single-pass catalog retrieval");
    assert.equal(res.processed, 50);
    assert.equal(res.updated, 50);
    assert.equal(res.errors.length, 0);
  } finally {
    repairMock.restore();
  }
});

test("11-13. Resilience: permanent 422 no-retry, 401 single-flight refresh, non-idempotent POST reconciliation", async () => {
  clearServiceTitanTokenCache();
  const catalog = makeSyntheticCatalog(40, [101]);
  let injected401 = false;
  const mock = installMockServiceTitan(catalog, {
    onPatch: (serviceId, _body, attempt) => {
      // Simulate permanent 422 validation error for 50007 (must NOT retry!)
      if (serviceId === 50007) {
        return new Response(
          JSON.stringify({ errors: { price: ["Price must be non-negative."] } }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        );
      }
      // Simulate token expiry 401 wave across a batch
      if (serviceId >= 50010 && serviceId <= 50019 && attempt === 1) {
        injected401 = true;
        return new Response(JSON.stringify({ title: "Unauthorized" }), { status: 401 });
      }
      return null;
    },
    onPostService: (body, callNum) => {
      // Simulate ambiguous 504 on POST after service was actually created server-side
      if (body.code === "RECONCILE-CODE" && callNum === 1) {
        catalog.services.push({ id: 99123, ...body, active: true });
        return new Response("Gateway Timeout", { status: 504 });
      }
      return null;
    },
  });

  try {
    const tenant = makeTenant();
    const res = await processPush(
      { ...basePushParams, categoryIds: [101], concurrency: 20, adaptiveConcurrency: true },
      tenant,
      { apiOptions: { retryBaseDelayMs: 10, maxRetries: 3 } },
    );

    // 39 succeeded (the 401 wave recovered), 1 permanent 422 failed
    assert.equal(res.updated, 39);
    assert.equal(res.failed, 1);
    assert.equal(res.ambiguous, 0);
    // Single-flight 401 deduplication: 1 initial token + 1 refreshed token for the entire 10-request 401 wave!
    assert.equal(injected401, true);
    assert.equal(mock.counts.auth, 2, `Expected 2 total auth calls (1 initial + 1 single-flight refresh), got ${mock.counts.auth}`);
    // Permanent 422 must NOT be retried and must preserve structured validation message
    assert.ok(res.errors.some((e) => e.includes("Price: Price must be non-negative.")));

    // Non-idempotent POST createService must NOT blindly send a second POST. Since 8B.3 a service found by the
    // same code doesn't confirm the creation: the outcome stays uncertain.
    const stApi = new ServiceTitanAPI(tenant, { retryBaseDelayMs: 10 });
    await assert.rejects(
      stApi.createService({ code: "RECONCILE-CODE", displayName: "Reconciled Task", price: 250 }),
      (error: any) => error.ambiguous === true && error.notApplied === false,
    );
    assert.equal(mock.counts.postService, 1, "Non-idempotent POST must NOT be retried blindly");
  } finally {
    mock.restore();
  }
});

// Until 8C.2 these price updates were resent. A change that may have applied is now sent once and left unknown.
for (const [name, fail] of [
  ["HTTP 429 with Retry-After", () => new Response("{}", { status: 429, headers: { "Retry-After": "0.02" } })],
  ["HTTP 503", () => new Response("Bad Gateway", { status: 503 })],
  ["a reset connection", () => { const err: any = new TypeError("fetch failed"); err.cause = { code: "ECONNRESET", message: "socket hang up" }; throw err; }],
] as const) {
  test(`11-13. Resilience: ${name} on a price update is not resent and stops later batches`, async () => {
    clearServiceTitanTokenCache();
    const mock = installMockServiceTitan(makeSyntheticCatalog(40, [101]), {
      onPatch: (serviceId) => (serviceId === 50000 ? fail() : null),
    });
    try {
      const res = await processPush(
        { ...basePushParams, categoryIds: [101], concurrency: 20, adaptiveConcurrency: true },
        makeTenant(),
        { apiOptions: { retryBaseDelayMs: 10, maxRetries: 3 } },
      );
      assert.equal(mock.counts.patch, 20, "one request per service of the first batch, none repeated");
      assert.deepEqual([res.updated, res.ambiguous, res.failed, res.cancelledCount], [19, 1, 0, 20]);
    } finally {
      mock.restore();
    }
  });
}

test("14-17. Durable PostgreSQL queue: workspace fairness, same-tenant exclusivity, durable cancellation, worker restart/lease recovery", async () => {
  const tag = `push-test-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();
  const createdUserIds: number[] = [];
  const createdWsIds: number[] = [];
  const createdTenantIds: number[] = [];
  const createdHistoryIds: number[] = [];

  try {
    // Pause any existing active jobs check by testing with a dedicated high concurrency cap or clean isolation
    const { rows: [u1] } = await client.query(
      `INSERT INTO users (name, email, role) VALUES ($1, $2, 'admin') RETURNING id`,
      [`${tag}-u1`, `${tag}-u1@example.invalid`],
    );
    const { rows: [u2] } = await client.query(
      `INSERT INTO users (name, email, role) VALUES ($1, $2, 'admin') RETURNING id`,
      [`${tag}-u2`, `${tag}-u2@example.invalid`],
    );
    createdUserIds.push(u1.id, u2.id);

    const { rows: [wsA] } = await client.query(
      `INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`,
      [u1.id, `${tag}-wsA`],
    );
    const { rows: [wsB] } = await client.query(
      `INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`,
      [u2.id, `${tag}-wsB`],
    );
    createdWsIds.push(wsA.id, wsB.id);

    const { rows: [tA1] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1, $2, '1001', 'c', 's', 'a') RETURNING id`,
      [wsA.id, `${tag}-tA1`],
    );
    const { rows: [tA2] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1, $2, '1002', 'c', 's', 'a') RETURNING id`,
      [wsA.id, `${tag}-tA2`],
    );
    const { rows: [tB1] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1, $2, '2001', 'c', 's', 'a') RETURNING id`,
      [wsB.id, `${tag}-tB1`],
    );
    createdTenantIds.push(tA1.id, tA2.id, tB1.id);

    const insertJob = async (wsId: number, tenantId: number, status = "pending", extraCols = "") => {
      const { rows: [row] } = await client.query(
        `INSERT INTO push_history (
          workspace_id, tenant_id, status, category_ids, target_me_percent, sales_tax_percent,
          labor_mode, labor_hourly_rate, labor_percent, labor_burden_percent,
          commission_percent, commission_burden_percent, financing_fee_percent, round_up, skip_zero_equipment
          ${extraCols ? ", " + extraCols : ""}
        ) VALUES ($1, $2, $3, '[101]', '30', '6.35', 'percent', '125', '7', '20', '10', '20', '6', true, false ${extraCols ? ", true" : ""}) RETURNING id`,
        [wsId, tenantId, status],
      );
      createdHistoryIds.push(row.id);
      return row.id as number;
    };

    // Enqueue 2 jobs for wsA (tA1 twice — same tenant!) and 1 for wsA (tA2) and 1 for wsB (tB1)
    const jobA1_first = await insertJob(wsA.id, tA1.id);
    const jobA1_second = await insertJob(wsA.id, tA1.id);
    const jobA2 = await insertJob(wsA.id, tA2.id);
    const jobB1 = await insertJob(wsB.id, tB1.id);

    // Claim 1: wsA gets jobA1_first
    const c1 = await pushQueue.claimNextJob("worker-1", { maxConcurrent: 3 });
    assert.ok(c1);
    assert.equal(c1.id, jobA1_first);

    // Claim 2: Fair scheduling MUST pick wsB (0 active jobs) ahead of wsA's jobA2 (1 active job)!
    const c2 = await pushQueue.claimNextJob("worker-2", { maxConcurrent: 3 });
    assert.ok(c2);
    assert.equal(c2.id, jobB1, "Fair scheduling must prioritize workspace B with 0 active jobs over workspace A");

    // Claim 3: Now wsA and wsB both have 1 active; jobA1_second is blocked by per-tenant lock on tA1, so jobA2 is claimed
    const c3 = await pushQueue.claimNextJob("worker-3", { maxConcurrent: 3 });
    assert.ok(c3);
    assert.equal(c3.id, jobA2, "Per-tenant lock must block jobA1_second while tA1 is active, claiming tA2 instead");

    // Claim 4: Deployment-wide concurrency cap (3) is reached -> MUST return null
    const c4 = await pushQueue.claimNextJob("worker-4", { maxConcurrent: 3 });
    assert.equal(c4, null, "Deployment-wide cap must prevent claiming a 4th concurrent job");

    // Durable cancellation of queued jobA1_second
    const cancelledQueued = await pushQueue.cancelQueuedJob(jobA1_second, wsA.id);
    assert.equal(cancelledQueued, true);

    // Worker restart / lease expiration recovery:
    // Mark c1 (jobA1_first) as having started external writes and expired lease -> MUST become 'failed' (NOT replayed!)
    assert.equal(await pushQueue.markExternalWritesStarted(c1), true);
    await client.query(`UPDATE push_history SET lease_expires_at = now() - interval '5 minutes' WHERE id = $1`, [c1.id]);
    // Mark c2 (jobB1) as NOT having started external writes and expired lease -> MUST be safely re-queued to 'pending'!
    await client.query(`UPDATE push_history SET lease_expires_at = now() - interval '5 minutes' WHERE id = $1`, [c2.id]);

    const recovery = await pushQueue.recoverExpiredLeases();
    assert.ok(recovery.failedAmbiguousIds.includes(c1.id), "Expired job after external writes must NOT be auto-replayed");
    assert.ok(recovery.requeuedIds.includes(c2.id), "Expired job before external writes must be safely re-queued");

    // Clean up remaining active c3
    await client.query(`UPDATE push_history SET status = 'completed', completed_at = now(), lease_expires_at = NULL WHERE id = $1`, [c3.id]);
  } finally {
    if (createdHistoryIds.length) {
      await client.query(`DELETE FROM push_history WHERE id = ANY($1::int[])`, [createdHistoryIds]);
    }
    if (createdTenantIds.length) {
      await client.query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [createdTenantIds]);
    }
    if (createdWsIds.length) {
      await client.query(`DELETE FROM workspaces WHERE id = ANY($1::int[])`, [createdWsIds]);
    }
    if (createdUserIds.length) {
      await client.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [createdUserIds]);
    }
    client.release();
  }
});

test("16 & 18. Mid-push cancellation and partial failure / ambiguous write accounting with incremental persistence", async () => {
  clearServiceTitanTokenCache();
  const catalog = makeSyntheticCatalog(30, [101]);
  let persistedBatches = 0;
  let lastSnapshot: any = null;
  let batchCalls = 0;

  const mock = installMockServiceTitan(catalog, {
    onPatch: (serviceId) => {
      batchCalls++;
      if (serviceId === 50002) {
        return new Response(JSON.stringify({ title: "Validation error" }), { status: 400 });
      }
      if (serviceId === 50003) {
        const err: any = new Error("ServiceTitan API timeout after 30s");
        err.name = "TimeoutError";
        err.ambiguous = true;
        err.retryable = false;
        throw err;
      }
      return null;
    },
  });

  try {
    const tenant = makeTenant();
    let cancelNow = false;
    const res = await processPush(
      { ...basePushParams, categoryIds: [101], concurrency: 10, adaptiveConcurrency: false },
      tenant,
      {
        apiOptions: { retryBaseDelayMs: 5, maxRetries: 0 },
        checkCancelled: async () => cancelNow,
        onBatchPersist: async (snap) => {
          persistedBatches++;
          lastSnapshot = snap;
          // Request cancellation right after batch 1 completes
          if (persistedBatches === 1) cancelNow = true;
        },
      },
    );

    assert.equal(res.cancelled, true);
    assert.equal(persistedBatches, 1);
    assert.equal(res.updated, 8, "8 of 10 in batch 1 succeeded");
    assert.equal(res.failed, 1, "1 confirmed 400 failure");
    assert.equal(res.ambiguous, 1, "1 ambiguous timeout");
    assert.equal(res.cancelledCount, 20, "20 remaining services were not dispatched");
    assert.equal(batchCalls, 10, "No second batch dispatched after cancellation");
    const savedOrig = JSON.parse(lastSnapshot.originalValues);
    assert.equal(savedOrig.length, 8, "Only confirmed updates recorded in originalValues for revert");
    assert.equal(savedOrig.some((x: any) => x.serviceId === 50002 || x.serviceId === 50003), false);
  } finally {
    pushProgressEmitter.clearCancel(9001);
    mock.restore();
  }
});

test("19. Conflict-aware revert: price-only PATCH, detects external drift, requires explicit authorization, maintains audit trail", async () => {
  clearServiceTitanTokenCache();
  const catalog = makeSyntheticCatalog(5, [101]);
  // Simulate push already updated 50000 (100 -> 250) and 50001 (100 -> 300)
  const mock = installMockServiceTitan(catalog);
  mock.currentPrices.set(50000, 250); // matches expected newPrice
  mock.currentPrices.set(50001, 499); // externally changed in ServiceTitan after push!

  try {
    const tenant = makeTenant();
    const historyItem: any = {
      id: 77,
      tenantId: tenant.id,
      status: "completed",
      originalValues: JSON.stringify([
        { serviceId: 50000, serviceName: "Service 0", originalPrice: 100, originalCost: 50, newPrice: 250 },
        { serviceId: 50001, serviceName: "Service 1", originalPrice: 100, originalCost: 50, newPrice: 300 },
      ]),
    };

    // Attempt 1 without forceOverwrite -> MUST block with conflict_blocked and perform ZERO PATCHes!
    const blocked = await executePushRevert({
      historyItem,
      tenant,
      actorUserId: 13,
      actorName: "Admin",
      forceOverwrite: false,
    });
    assert.equal(blocked.status, "conflict_blocked");
    assert.equal(blocked.conflicts.length, 1);
    assert.equal(blocked.conflicts[0].serviceId, 50001);
    assert.equal(blocked.conflicts[0].currentPrice, 499);
    assert.equal(mock.counts.patch, 0, "Must NOT overwrite conflicted prices without explicit authorization");
    assert.equal(blocked.audit.outcome, "conflict_blocked");

    // Attempt 2 WITH explicit forceOverwrite + authorizationReason -> reverts ONLY price (never cost)
    const forced = await executePushRevert({
      historyItem,
      tenant,
      actorUserId: 13,
      actorName: "Admin",
      forceOverwrite: true,
      authorizationReason: "Approved rollback of test repricing",
    });
    assert.equal(forced.status, "reverted");
    assert.equal(forced.reverted, 2);
    assert.equal(mock.currentPrices.get(50000), 100);
    assert.equal(mock.currentPrices.get(50001), 100);
    assert.equal(forced.audit.forceOverwrite, true);
    assert.equal(forced.audit.authorizationReason, "Approved rollback of test repricing");
    for (const [, payloads] of mock.patchPayloads) {
      for (const p of payloads) {
        assert.equal("cost" in p, false, "Revert must NEVER write read-only cost field");
      }
    }
  } finally {
    mock.restore();
  }
});

test("20. Token cache isolation across workspaces, tenants, environments, and credential rotation", async () => {
  clearServiceTitanTokenCache();
  const catalog = makeSyntheticCatalog(1, [101]);
  const mock = installMockServiceTitan(catalog);
  try {
    const t1 = makeTenant({ id: 1, workspaceId: 10, tenantId: "111", clientId: "c1", clientSecret: "s1", appKey: "a1" });
    const t1Rotated = makeTenant({ id: 1, workspaceId: 10, tenantId: "111", clientId: "c1", clientSecret: "s2-rotated", appKey: "a1" });
    const t2OtherWorkspace = makeTenant({ id: 1, workspaceId: 20, tenantId: "111", clientId: "c1", clientSecret: "s1", appKey: "a1" });

    const api1 = new ServiceTitanAPI(t1, { environment: "development" });
    const api1Prod = new ServiceTitanAPI(t1, { environment: "production" });
    const apiRotated = new ServiceTitanAPI(t1Rotated, { environment: "development" });
    const apiWs2 = new ServiceTitanAPI(t2OtherWorkspace, { environment: "development" });

    const tok1 = await api1.getAccessToken();
    const tok1Cached = await api1.getAccessToken();
    assert.equal(tok1, tok1Cached, "Same workspace/tenant/env/credentials must reuse cached token");
    assert.equal(mock.counts.auth, 1);

    const tokRotated = await apiRotated.getAccessToken();
    assert.notEqual(tokRotated, tok1, "Credential rotation MUST invalidate/bypass cached token");

    const tokProd = await api1Prod.getAccessToken();
    assert.notEqual(tokProd, tok1, "Cross-environment MUST NOT reuse cached token");

    const tokWs2 = await apiWs2.getAccessToken();
    assert.notEqual(tokWs2, tok1, "Cross-workspace MUST NOT reuse cached token");
    assert.equal(mock.counts.auth, 4);
  } finally {
    mock.restore();
  }
});

test("21. Authorization & validation helpers: concurrency bounds, explicit category scope, unauthorized route denial", async () => {
  assert.equal(resolveUpdateConcurrency(0), 1);
  assert.equal(resolveUpdateConcurrency(999), 50);
  assert.equal(resolveUpdateConcurrency(20), 20);

  // Only the submitted IDs are in scope; a child that was not submitted (11 under 10) stays out.
  const selected = new Set([10, 12]);

  const filtered = filterCatalogServicesLocally(
    [
      { id: 1, categoryId: 12 },
      { id: 1, categoryId: 12 }, // duplicate
      { id: 2, categoryId: 20 }, // unselected
      { id: 3 }, // missing metadata
      { id: 4, categoryId: 11 }, // unselected child of a selected category
    ],
    selected,
  );
  assert.equal(filtered.matched.length, 1);
  assert.equal(filtered.matched[0].id, 1);
  assert.equal(filtered.unverifiableCount, 1);

  // Verify HTTP authorization denial for unauthenticated / add_new_only / everyone users on push routes
  const { registerRoutes } = await import("./routes");
  const app = express();
  app.use(express.json());
  let mockUser: any = null;
  let mockWorkspace: any = null;
  app.use((req: any, _res, next) => {
    req.user = mockUser;
    req.workspace = mockWorkspace;
    req.isAuthenticated = () => Boolean(mockUser);
    next();
  });
  const server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as any;
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Unauthenticated -> 401
    const r1 = await fetch(`${base}/api/servicetitan/1/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ categoryIds: [101], targetMePercent: 30 }),
    });
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${base}/api/push-history/1/revert`, { method: "POST" });
    assert.equal(r2.status, 401);

    // Role "everyone" -> 403
    mockUser = { id: 999999, role: "everyone", pushPermission: "full" };
    mockWorkspace = { id: 999999 };
    const r3 = await fetch(`${base}/api/servicetitan/1/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ categoryIds: [101], targetMePercent: 30 }),
    });
    assert.equal(r3.status, 403);

    // Non-admin on revert -> 403
    mockUser = { id: 999999, role: "user", pushPermission: "full" };
    const r4 = await fetch(`${base}/api/push-history/1/revert`, { method: "POST" });
    assert.equal(r4.status, 403);

    // Non-admin on push-queue/status -> 403
    const r5 = await fetch(`${base}/api/servicetitan/push-queue/status`);
    assert.equal(r5.status, 403);
  } finally {
    server.close();
  }
});

test("22. GM calculation mode parity for both System Push (AutoMECalculator) and Repair Push (RepairGMCalculator)", async () => {
  clearServiceTitanTokenCache();
  // Single service with known costs:
  // material id 1000 -> primarySubAccount cost = 12.5 * qty 2 = 25
  // equipment id 2000 -> cost 500 + linked material 1000 (qty 2 * 12.5 = 25) => total materials = 50, equipment = 500, rawMe = 550
  const catalog = {
    categories: [{ id: 101, name: "Cat 101", active: true, parentId: null, categoryType: "Services" }],
    materials: [{ id: 1000, name: "Mat 0", code: "M-0", cost: 10, price: 20, active: true, primaryVendor: { primarySubAccount: { cost: 12.5 } } }],
    equipment: [{ id: 2000, name: "Equip 0", code: "E-0", cost: 500, price: 1000, active: true, equipmentMaterials: [{ skuId: 1000, quantity: 2 }] }],
    services: [{
      id: 60001, name: "GM Test Service", code: "SVC-GM", price: 100, cost: 50, hours: 4, active: true,
      categoryId: 101, categories: [{ id: 101 }],
      serviceMaterials: [{ skuId: 1000, quantity: 2 }],
      serviceEquipment: [{ skuId: 2000, quantity: 1 }],
    }],
  };

  // System GM (percent labor mode):
  // totalMe = 550 * 1.0635 = 584.925
  // g = 0.52, c = 0.10 * 1.20 = 0.12, f = 0.06, lp = 0.07 * 1.20 = 0.084
  // denom = 1 - 0.52 - 0.12 - 0.06 - 0.084 = 0.216
  // price = Math.ceil(584.925 / 0.216) = Math.ceil(2707.9861...) = 2708
  const mockSys = installMockServiceTitan(catalog as any);
  try {
    const res = await processPush(
      {
        ...basePushParams,
        categoryIds: [101],
        calculationMode: "gm",
        targetGmPercent: 52,
        laborMode: "percent",
        roundUp: true,
      },
      makeTenant(),
      { apiOptions: { retryBaseDelayMs: 5 } },
    );
    assert.equal(res.updated, 1);
    assert.equal(mockSys.currentPrices.get(60001), 2708);
  } finally {
    mockSys.restore();
  }

  // Repair GM (hours labor mode with highestTechRate = 50):
  // subtotal1 = 550 * 1.0635 = 584.925
  // techLaborBurdened = 4 * 1 * 50 * 1.20 = 240
  // g = 0.72, c = 0.10 * 1.20 = 0.12 -> denomGM = 1 - 0.72 - 0.12 = 0.16
  // price = Math.ceil((584.925 + 240) / 0.16) = Math.ceil(5155.78125) = 5156
  const mockRep = installMockServiceTitan(catalog as any);
  try {
    const res = await processRepairPush(
      {
        tenantId: 9001,
        historyId: 2,
        categoryIds: [101],
        calculationMode: "gm",
        materialMarkupPercent: 200,
        targetGmPercent: 72,
        highestTechRate: 50,
        salesTaxPercent: 6.35,
        laborMode: "hours",
        laborHourlyRate: 175,
        numTechs: 1,
        laborBurdenPercent: 20,
        commissionPercent: 10,
        commissionBurdenPercent: 20,
        financingFeePercent: 4,
        roundUp: true,
        skipNoMaterials: false,
        afterHours: false,
      },
      makeTenant(),
      { apiOptions: { retryBaseDelayMs: 5 } },
    );
    assert.equal(res.updated, 1);
    assert.equal(mockRep.currentPrices.get(60001), 5156);
  } finally {
    mockRep.restore();
  }
});

test("23. Addendum parity matrix: all 4 methods (hourly, percent, production pay, after-hours, zero-cost, rounding) match independent math & new-task calculator", async () => {
  clearServiceTitanTokenCache();
  // Shared synthetic service:
  // materials: id 1000 primarySubAccount=12.5 * 2 = 25; equipment: id 2000 cost=500 + linked mat 1000 (2 * 12.5 = 25)
  // => rawMe / rawParts = 550, tax @ 6.35% = 34.925, totalMe / subtotal1 = 584.925, hours = 4
  const baseCatalog = () => ({
    categories: [{ id: 101, name: "Cat 101", active: true, parentId: null, categoryType: "Services" }],
    materials: [{ id: 1000, name: "Mat 0", code: "M-0", cost: 10, price: 20, active: true, primaryVendor: { primarySubAccount: { cost: 12.5 } } }],
    equipment: [{ id: 2000, name: "Equip 0", code: "E-0", cost: 500, price: 1000, active: true, equipmentMaterials: [{ skuId: 1000, quantity: 2 }] }],
    services: [
      {
        id: 61001, name: "Standard Service", code: "SVC-STD", price: 100, cost: 50, hours: 4, active: true,
        categoryId: 101, categories: [{ id: 101 }],
        serviceMaterials: [{ skuId: 1000, quantity: 2 }],
        serviceEquipment: [{ skuId: 2000, quantity: 1 }],
      },
      {
        id: 61002, name: "Zero Cost Service", code: "SVC-ZERO", price: 100, cost: 0, hours: 2, active: true,
        categoryId: 101, categories: [{ id: 101 }],
        serviceMaterials: [],
        serviceEquipment: [],
      },
    ],
  });

  // 1) System M&E (23% M&E, roundUp=false): 584.925 / 0.23 = 2543.15217... -> 2543.15
  const sysMeExpected = calculateSystemPrice({
    calculationMode: "me", materialsCost: 50, equipmentCost: 500, targetMePercent: 23,
    salesTaxPercent: 6.35, laborMode: "percent", laborHours: 4, laborHourlyRate: 125,
    laborPercent: 7, laborBurdenPercent: 20, commissionPercent: 10, commissionBurdenPercent: 20,
    financingFeePercent: 6, roundUp: false,
  });
  assert.equal(sysMeExpected.roundedPrice, 2543.15);
  {
    const mock = installMockServiceTitan(baseCatalog() as any);
    try {
      const res = await processPush(
        {
          ...basePushParams, categoryIds: [101], calculationMode: "me", targetMePercent: 23,
          roundUp: false, skipZeroEquipment: true, zeroEquipmentSetZeroPrice: false,
        },
        makeTenant(),
        { apiOptions: { retryBaseDelayMs: 5 } },
      );
      assert.equal(mock.currentPrices.get(61001), sysMeExpected.roundedPrice);
      assert.equal(res.skipped, 1, "Zero-equipment service skipped when skipZeroEquipment=true");
    } finally {
      mock.restore();
    }
  }

  // 2) System GM (hours labor mode, 52% GM, 125/hr, 4h, 20% burden -> laborCost = 600; denom = 1 - 0.52 - 0.12 - 0.06 = 0.30)
  // Independent expected: (584.925 + 600) / 0.30 = 3949.75
  const sysGmHoursExpected = calculateSystemPrice({
    calculationMode: "gm", materialsCost: 50, equipmentCost: 500, targetGmPercent: 52,
    salesTaxPercent: 6.35, laborMode: "hours", laborHours: 4, laborHourlyRate: 125,
    laborPercent: 0, laborBurdenPercent: 20, commissionPercent: 10, commissionBurdenPercent: 20,
    financingFeePercent: 6, roundUp: false,
  });
  assert.equal(sysGmHoursExpected.roundedPrice, 3949.75);
  assert.equal(Number(sysGmHoursExpected.grossMarginPercent.toFixed(2)), 52.00);
  {
    const mock = installMockServiceTitan(baseCatalog() as any);
    try {
      const res = await processPush(
        {
          ...basePushParams, categoryIds: [101], calculationMode: "gm", targetGmPercent: 52,
          laborMode: "hours", laborHourlyRate: 125, roundUp: false, skipZeroEquipment: true, zeroEquipmentSetZeroPrice: true,
        },
        makeTenant(),
        { apiOptions: { retryBaseDelayMs: 5 } },
      );
      assert.equal(mock.currentPrices.get(61001), sysGmHoursExpected.roundedPrice);
      assert.equal(mock.currentPrices.get(61002), 0, "Zero-equipment service set to $0 when zeroEquipmentSetZeroPrice=true");
      assert.equal(res.updated, 2);
    } finally {
      mock.restore();
    }
  }

  // 3) Repair Markup (200% markup, production pay / percent labor, roundUp=false):
  // subtotal1 = 584.925, subtotal2 = 584.925 * 3 = 1754.775, denom = 1 - 0.12 - 0.04 = 0.84 -> 2089.0178... -> 2089.02
  const repMarkupExpected = calculateRepairPrice({
    calculationMode: "markup", partsCost: 550, materialMarkupPercent: 200, salesTaxPercent: 6.35,
    laborMode: "percent", laborHours: 4, laborHourlyRate: 175, laborBurdenPercent: 20,
    commissionPercent: 10, financingFeePercent: 4, afterHours: false, roundUp: false,
  });
  assert.equal(repMarkupExpected.roundedPrice, 2089.02);
  {
    const mock = installMockServiceTitan(baseCatalog() as any);
    try {
      const res = await processRepairPush(
        {
          tenantId: 9001, historyId: 3, categoryIds: [101], calculationMode: "markup",
          materialMarkupPercent: 200, salesTaxPercent: 6.35, laborMode: "percent",
          laborHourlyRate: 175, numTechs: 1, laborBurdenPercent: 20, commissionPercent: 10,
          commissionBurdenPercent: 20, financingFeePercent: 4, roundUp: false, skipNoMaterials: true,
        },
        makeTenant(),
        { apiOptions: { retryBaseDelayMs: 5 } },
      );
      assert.equal(mock.currentPrices.get(61001), repMarkupExpected.roundedPrice);
      assert.equal(res.skipped, 1, "Zero-parts repair skipped when skipNoMaterials=true");
    } finally {
      mock.restore();
    }
  }

  // 4) Repair GM (hours mode, after-hours 1.5x, tech rate fallback when highestTechRate omitted -> uses laborHourlyRate=175):
  // techLaborBurdened = 4 * 1 * 175 * 1.5 * 1.2 = 1260; denomGM = 1 - 0.72 - 0.12 = 0.16
  // price = (584.925 + 1260) / 0.16 = 11530.78125 -> 11530.78
  const repGmFallbackExpected = calculateRepairPrice({
    calculationMode: "gm", partsCost: 550, targetGmPercent: 72, salesTaxPercent: 6.35,
    laborMode: "hours", laborHours: 4, laborHourlyRate: 175, highestTechRate: undefined,
    laborBurdenPercent: 20, commissionPercent: 10, financingFeePercent: 4, afterHours: true, roundUp: false,
  });
  assert.equal(repGmFallbackExpected.roundedPrice, 11530.78);
  assert.equal(repGmFallbackExpected.effectiveTechRate, 175);
  {
    const mock = installMockServiceTitan(baseCatalog() as any);
    try {
      await processRepairPush(
        {
          tenantId: 9001, historyId: 4, categoryIds: [101], calculationMode: "gm",
          materialMarkupPercent: 200, targetGmPercent: 72, highestTechRate: undefined,
          salesTaxPercent: 6.35, laborMode: "hours", laborHourlyRate: 175, numTechs: 1,
          laborBurdenPercent: 20, commissionPercent: 10, commissionBurdenPercent: 20,
          financingFeePercent: 4, roundUp: false, skipNoMaterials: true, afterHours: true,
        },
        makeTenant(),
        { apiOptions: { retryBaseDelayMs: 5 } },
      );
      assert.equal(mock.currentPrices.get(61001), repGmFallbackExpected.roundedPrice);
    } finally {
      mock.restore();
    }
  }
});

test("24. Strict calculation mode validation, impossible margins, tech rate cache rotation, historical compatibility & immutable job params", async () => {
  // Reject invalid workflow/mode combinations without silent fallback
  assert.equal(
    validateSystemPricingConfig({
      calculationMode: "markup", targetMePercent: 23, salesTaxPercent: 6.35, laborMode: "percent",
      laborHourlyRate: 125, laborPercent: 7, laborBurdenPercent: 20, commissionPercent: 10,
      commissionBurdenPercent: 20, financingFeePercent: 6,
    }).valid,
    false,
  );
  assert.equal(
    validateRepairPricingConfig({
      calculationMode: "me", materialMarkupPercent: 200, salesTaxPercent: 6.35, laborMode: "hours",
      laborHourlyRate: 175, laborBurdenPercent: 20, commissionPercent: 10, financingFeePercent: 4,
    }).valid,
    false,
  );

  // Reject mathematically impossible Target GM (denominator <= 0)
  const impossibleSys = validateSystemPricingConfig({
    calculationMode: "gm", targetGmPercent: 80, salesTaxPercent: 6.35, laborMode: "percent",
    laborHourlyRate: 125, laborPercent: 10, laborBurdenPercent: 20, commissionPercent: 10,
    commissionBurdenPercent: 20, financingFeePercent: 6,
  });
  assert.equal(impossibleSys.valid, false);
  assert.ok(impossibleSys.errors[0].includes("Mathematically impossible"));

  // Never silently substitute $0 labor rate in Repair GM hourly mode
  const zeroRateRepairGm = validateRepairPricingConfig({
    calculationMode: "gm", targetGmPercent: 70, salesTaxPercent: 6.35, laborMode: "hours",
    laborHourlyRate: 0, highestTechRate: 0, laborBurdenPercent: 20, commissionPercent: 10, financingFeePercent: 4,
  });
  assert.equal(zeroRateRepairGm.valid, false);
  assert.ok(zeroRateRepairGm.errors[0].includes("positive technician pay rate"));

  // Tech rate cache invalidation on credential rotation
  const scope1 = { workspaceId: 1, tenantId: "100", clientId: "c1", clientSecret: "s1", appKey: "a1" };
  const scopeRotated = { workspaceId: 1, tenantId: "100", clientId: "c1", clientSecret: "s2-rotated", appKey: "a1" };
  setCachedTechRate(777, 48.5, scope1);
  assert.equal(getCachedTechRate(777, scope1)?.rate, 48.5);
  assert.equal(getCachedTechRate(777, scopeRotated), null, "Credential rotation must invalidate cached tech pay rate");
  clearCachedTechRate(777);

  // Verify formula version constant is non-empty and revert restores original price independently of calculation mode
  assert.ok(PRICING_FORMULA_VERSION.length > 0);
  const mock = installMockServiceTitan(makeSyntheticCatalog(2, [101]));
  mock.currentPrices.set(50000, 2708); // priced by System GM
  try {
    const rev = await executePushRevert({
      historyItem: {
        id: 88,
        tenantId: 9001,
        status: "completed",
        jobParams: JSON.stringify({ calculationMode: "gm", targetGmPercent: 52, formulaVersion: PRICING_FORMULA_VERSION }),
        originalValues: JSON.stringify([{ serviceId: 50000, serviceName: "Service 0", originalPrice: 100, originalCost: 50, newPrice: 2708 }]),
      } as any,
      tenant: makeTenant(),
      actorUserId: 1,
      actorName: "Admin",
    });
    assert.equal(rev.status, "reverted");
    assert.equal(mock.currentPrices.get(50000), 100, "Revert must restore original price independently of GM mode");
  } finally {
    mock.restore();
  }
});

test("25. Financial edge-case verification: System GM additional COGS/rebates/discounts, Repair production pay, Repair GM null markup", () => {
  // 1) System GM with nonzero otherCogs ($500), M&E $1,000, Target GM 50%, all other expenses $0
  // Existing AutoMECalculator.tsx policy: otherCogs are pass-through costs added after the margin solve:
  // base = $1,000 / (1 - 0.50) = $2,000; price = $2,000 + $500 = $2,500; COGS = $1,000 + $500 = $1,500; achieved GM = 40.00%
  const sysGmOtherCogs = calculateSystemPrice({
    calculationMode: "gm", materialsCost: 1000, equipmentCost: 0, targetGmPercent: 50,
    salesTaxPercent: 0, laborMode: "percent", laborHours: 0, laborHourlyRate: 0,
    laborPercent: 0, laborBurdenPercent: 0, commissionPercent: 0, commissionBurdenPercent: 0,
    financingFeePercent: 0, otherCogs: 500, rebates: 0, roundUp: false,
  });
  assert.equal(sysGmOtherCogs.roundedPrice, 2500);
  assert.equal(Number(sysGmOtherCogs.grossMarginPercent.toFixed(2)), 40.00);

  // 2) System GM with nonzero rebates ($300 OEM + $200 utility = $500):
  // price = ($1,000 - $500 * 0.5) / 0.5 = $1,500; effectiveRevenue = $1,500 + $500 = $2,000; COGS = $1,000; achieved GM = 50.00%
  const sysGmRebates = calculateSystemPrice({
    calculationMode: "gm", materialsCost: 1000, equipmentCost: 0, targetGmPercent: 50,
    salesTaxPercent: 0, laborMode: "percent", laborHours: 0, laborHourlyRate: 0,
    laborPercent: 0, laborBurdenPercent: 0, commissionPercent: 0, commissionBurdenPercent: 0,
    financingFeePercent: 0, otherCogs: 0, rebates: 500, roundUp: false,
  });
  assert.equal(sysGmRebates.roundedPrice, 1500);
  assert.equal(Number(sysGmRebates.grossMarginPercent.toFixed(2)), 50.00);

  // 3) System M&E with nonzero percent discount (10%):
  // basePrice = $1,000 / 0.25 = $4,000; 10% discount = $400 -> $3,600
  const sysMeDiscount = calculateSystemPrice({
    calculationMode: "me", materialsCost: 1000, equipmentCost: 0, targetMePercent: 25,
    salesTaxPercent: 0, laborMode: "percent", laborHours: 0, laborHourlyRate: 0,
    laborPercent: 0, laborBurdenPercent: 0, commissionPercent: 0, commissionBurdenPercent: 0,
    financingFeePercent: 0, discount: 10, discountMode: "percent", roundUp: false,
  });
  assert.equal(sysMeDiscount.roundedPrice, 3600);

  // 4) Repair production pay (percent labor mode): technician compensation is via commission (10% * 1.20 burden = 12% of price),
  // hourly labor = $0 (neither omitted nor double-counted).
  // Repair Markup: parts=$550, tax=6.35% -> sub1=$584.925, markup=200% -> sub2=$1,754.775, denom=1-0.12-0.04=0.84 -> $2,089.02
  // COGS = $584.925 + ($2,089.02 * 0.12 = $250.6824) = $835.6074 -> GM = ($2,089.02 - $835.6074) / $2,089.02 = 60.00%
  const repProdMarkup = calculateRepairPrice({
    calculationMode: "markup", partsCost: 550, materialMarkupPercent: 200, salesTaxPercent: 6.35,
    laborMode: "percent", laborHours: 4, laborHourlyRate: 175, highestTechRate: 50,
    laborBurdenPercent: 20, commissionPercent: 10, financingFeePercent: 4, roundUp: false,
  });
  assert.equal(repProdMarkup.roundedPrice, 2089.02);
  assert.equal(repProdMarkup.directLaborCost, 0);
  assert.equal(repProdMarkup.techLaborBurdened, 0);
  assert.equal(Number(repProdMarkup.grossMarginPercent.toFixed(2)), 60.00);

  // Repair GM production pay: parts=$550, tax=6.35% -> sub1=$584.925, Target GM 72%, comm 10% * 1.20 = 12% -> denom=0.16
  // price = $584.925 / 0.16 = $3,655.78125 -> $3,655.78; COGS = $584.925 + $438.6936 = $1,023.6186 -> GM = 72.00%
  const repProdGm = calculateRepairPrice({
    calculationMode: "gm", partsCost: 550, targetGmPercent: 72, salesTaxPercent: 6.35,
    laborMode: "percent", laborHours: 4, laborHourlyRate: 175, highestTechRate: 50,
    laborBurdenPercent: 20, commissionPercent: 10, financingFeePercent: 4, roundUp: false,
  });
  assert.equal(repProdGm.roundedPrice, 3655.78);
  assert.equal(Number(repProdGm.grossMarginPercent.toFixed(2)), 72.00);
  assert.equal(repProdGm.impliedMarkupPercent, null, "Repair GM must return null (Not Applicable) for impliedMarkupPercent");
});

test("26. Real PostgreSQL multi-session concurrency, cross-workspace external tenant locking, lease fencing & idempotent migration", async () => {
  const tag = `pg-fence-${randomUUID().slice(0, 8)}`;
  const client = await pool.connect();
  const createdUserIds: number[] = [];
  const createdWsIds: number[] = [];
  const createdTenantIds: number[] = [];
  const createdHistoryIds: number[] = [];

  try {
    // Verify idempotent SQL migration executes cleanly twice without altering existing rows
    const fs = await import("node:fs");
    const path = await import("node:path");
    const migrationSql = fs.readFileSync(
      path.resolve(import.meta.dirname, "../migrations/0001_phase1_durable_push_queue.sql"),
      "utf8",
    );
    await client.query(migrationSql);
    await client.query(migrationSql);

    const { rows: [u1] } = await client.query(`INSERT INTO users (name, email, role) VALUES ($1, $2, 'admin') RETURNING id`, [`${tag}-u1`, `${tag}-u1@example.invalid`]);
    const { rows: [u2] } = await client.query(`INSERT INTO users (name, email, role) VALUES ($1, $2, 'admin') RETURNING id`, [`${tag}-u2`, `${tag}-u2@example.invalid`]);
    createdUserIds.push(u1.id, u2.id);

    const { rows: [wsA] } = await client.query(`INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`, [u1.id, `${tag}-wsA`]);
    const { rows: [wsB] } = await client.query(`INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id`, [u2.id, `${tag}-wsB`]);
    createdWsIds.push(wsA.id, wsB.id);

    // Same external ServiceTitan tenant_id ('EXT-99999') configured in TWO different workspaces!
    const sharedExternalId = `EXT-${tag}`;
    const { rows: [tA] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1, $2, $3, 'c', 's', 'a') RETURNING id`,
      [wsA.id, `${tag}-tA`, sharedExternalId],
    );
    const { rows: [tB] } = await client.query(
      `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret, app_key) VALUES ($1, $2, $3, 'c', 's', 'a') RETURNING id`,
      [wsB.id, `${tag}-tB`, sharedExternalId],
    );
    createdTenantIds.push(tA.id, tB.id);

    const insertPending = async (wsId: number, tenantDbId: number) => {
      const { rows: [row] } = await client.query(
        `INSERT INTO push_history (
          workspace_id, tenant_id, status, category_ids, target_me_percent, sales_tax_percent,
          labor_mode, labor_hourly_rate, labor_percent, labor_burden_percent,
          commission_percent, commission_burden_percent, financing_fee_percent, round_up, skip_zero_equipment, job_params
        ) VALUES ($1, $2, 'pending', '[101]', '30', '6.35', 'percent', '125', '7', '20', '10', '20', '6', true, false, $3) RETURNING id`,
        [wsId, tenantDbId, JSON.stringify({ calculationMode: "gm", targetGmPercent: 52, formulaVersion: PRICING_FORMULA_VERSION })],
      );
      createdHistoryIds.push(row.id);
      return row.id as number;
    };

    const jobA = await insertPending(wsA.id, tA.id);
    const jobB = await insertPending(wsB.id, tB.id);

    // Two concurrent independent DB sessions racing to claim jobs for the same external ServiceTitan tenant
    const [claim1, claim2] = await Promise.all([
      pushQueue.claimNextJob("worker-session-1", { maxConcurrent: 5 }),
      pushQueue.claimNextJob("worker-session-2", { maxConcurrent: 5 }),
    ]);

    const claimed = [claim1, claim2].filter(Boolean);
    assert.equal(claimed.length, 1, "Only ONE worker may claim a job for the same external ServiceTitan tenant across workspaces");
    const winner = claimed[0]!;
    assert.ok(winner.id === jobA || winner.id === jobB);

    // Lease ownership fencing: expire winner's lease and recover; expired worker must fail ownership & renewal checks
    assert.equal(await pushQueue.verifyLeaseOwnership(winner.id, winner.workerId), true);
    await client.query(`UPDATE push_history SET lease_expires_at = now() - interval '2 minutes' WHERE id = $1`, [winner.id]);
    await pushQueue.recoverExpiredLeases();

    assert.equal(await pushQueue.verifyLeaseOwnership(winner.id, winner.workerId), false, "Expired worker must fail lease ownership check");
    assert.equal(await pushQueue.renewLease(winner.id, winner.workerId), false, "Expired worker must not be able to renew lost lease");

    // Clean up pending jobs so they don't linger
    await client.query(`UPDATE push_history SET status = 'cancelled', completed_at = now() WHERE id = ANY($1::int[])`, [createdHistoryIds]);
  } finally {
    if (createdHistoryIds.length) await client.query(`DELETE FROM push_history WHERE id = ANY($1::int[])`, [createdHistoryIds]).catch(() => {});
    if (createdTenantIds.length) await client.query(`DELETE FROM tenants WHERE id = ANY($1::int[])`, [createdTenantIds]).catch(() => {});
    if (createdWsIds.length) await client.query(`DELETE FROM workspaces WHERE id = ANY($1::int[])`, [createdWsIds]).catch(() => {});
    if (createdUserIds.length) await client.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [createdUserIds]).catch(() => {});
    client.release();
  }
});
