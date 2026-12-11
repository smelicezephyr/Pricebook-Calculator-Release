import test from "node:test";
import assert from "node:assert/strict";
import { ServiceTitanAPI, clearServiceTitanTokenCache } from "./servicetitan";
import {
  ensureDevSyntheticServiceTitanServer,
  resolveDevSyntheticServiceTitanUrls,
  SYNTHETIC_DEV_TENANT_ID,
  SYNTHETIC_DEV_APP_KEY,
  SYNTHETIC_DEV_CLIENT_ID,
  SYNTHETIC_DEV_CLIENT_SECRET,
} from "./devSyntheticServiceTitan";

test("P3B-ST-1. Isolated development loopback ServiceTitan mock supports full onboarding, catalog, payroll, create, update, and fails closed outside dev", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDeploy = process.env.REPLIT_DEPLOYMENT;
  process.env.NODE_ENV = "development";
  delete process.env.REPLIT_DEPLOYMENT;
  clearServiceTitanTokenCache();

  const handle = await ensureDevSyntheticServiceTitanServer();
  assert.ok(handle, "Loopback mock server must start in isolated development environment");
  assert.ok(handle!.baseUrl.startsWith("http://127.0.0.1:"), "Mock server must bind exclusively to 127.0.0.1 loopback");

  try {
    const validTenant = {
      id: 999,
      workspaceId: 252,
      name: "Synthetic Acceptance Tenant",
      tenantId: SYNTHETIC_DEV_TENANT_ID,
      clientId: SYNTHETIC_DEV_CLIENT_ID,
      clientSecret: SYNTHETIC_DEV_CLIENT_SECRET,
      appKey: SYNTHETIC_DEV_APP_KEY,
    } as any;

    const api = new ServiceTitanAPI(validTenant);

    // 1. OAuth token + connection test (resolves without throwing)
    await api.testConnection();

    // 2. Categories hierarchy
    const categories = await api.getCategories();
    assert.ok(categories.length >= 2);
    assert.ok(categories.some((c: any) => c.name === "HVAC Systems"));
    assert.ok(categories.some((c: any) => c.name === "HVAC Repairs"));

    // 3. Services, materials, equipment
    const services = await api.getServices();
    assert.ok(services.length >= 4);
    assert.ok(services.some((s: any) => s.code === "SYS-HP3T-COMP"));
    assert.ok(services.some((s: any) => s.code === "REP-CAP-45"));

    // 4. Highest active technician rate ($48.00/hr)
    const techRate = await api.getHighestTechnicianRate();
    assert.equal(techRate.rate, 48);

    // 5. GL accounts
    const gl = await api.getGLAccounts();
    assert.ok(gl.length >= 2);

    // 6. Create service + price-only PATCH + read-back verification (all terminating at 127.0.0.1)
    const created = await api.createService({
      code: "SYN-TEST-01",
      displayName: "Synthetic Test Task",
      description: "Verification task",
      price: 499.0,
      hours: 1.5,
      categories: [201],
    } as any);
    assert.ok(created && created.id >= 5005);

    await api.updateService(5003, { price: 315.0 });
    const updated = await api.getServiceById(5003);
    assert.equal(updated.price, 315.0);
    assert.equal(updated.cost, 48.0, "Read-only cost field must remain untouched");

    // 7. Wrong synthetic secret rejected with error
    clearServiceTitanTokenCache();
    const badApi = new ServiceTitanAPI({ ...validTenant, clientSecret: "wrong-secret" });
    await assert.rejects(() => badApi.testConnection(), /401|Failed to authenticate|Invalid/i);

    // 8. Non-synthetic tenant never routes to loopback mock
    assert.equal(resolveDevSyntheticServiceTitanUrls("12345678", "real-client-id"), null);

    // 9. Fail closed outside development or in deployment (cannot escape to live ServiceTitan!)
    process.env.NODE_ENV = "production";
    assert.throws(
      () => new ServiceTitanAPI(validTenant),
      /cannot be used outside the isolated development mock environment/,
    );
    process.env.NODE_ENV = "development";
    process.env.REPLIT_DEPLOYMENT = "1";
    assert.throws(
      () => new ServiceTitanAPI(validTenant),
      /cannot be used outside the isolated development mock environment/,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevDeploy === undefined) delete process.env.REPLIT_DEPLOYMENT;
    else process.env.REPLIT_DEPLOYMENT = prevDeploy;
    await handle!.close();
  }
});
