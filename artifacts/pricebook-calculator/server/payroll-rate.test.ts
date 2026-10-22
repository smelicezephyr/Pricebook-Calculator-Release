import assert from "node:assert/strict";
import { test } from "node:test";
import { ServiceTitanAPI } from "./servicetitan";
import type { Tenant } from "@shared/schema";

function mockApi(tenantId: string, request: (path: string) => Promise<unknown>) {
  const api = new ServiceTitanAPI({ tenantId } as Tenant);
  Object.assign(api, { request });
  return api;
}

test("returns only the highest active technician rate, across pages", async () => {
  const api = mockApi("tenant-a", async (path) => {
    assert.ok(path.includes("/tenant/tenant-a/"));
    return path.includes("page=2")
      ? { data: [{ id: 3, hourlyRate: 48 }], hasMore: false }
      : { data: [{ id: 1, hourlyRate: 32 }, { id: 2, active: false, hourlyRate: 99 }], hasMore: true };
  });
  assert.deepEqual(await api.getHighestTechnicianRate(), { rate: 48 });
});

test("reads payroll settings only for technicians missing a rate", async () => {
  const lookups: string[] = [];
  const api = mockApi("tenant-b", async (path) => {
    assert.ok(path.includes("/tenant/tenant-b/"));
    if (path.includes("payroll-settings")) {
      lookups.push(path);
      return { hourlyRate: 55 };
    }
    return { data: [{ id: 1, hourlyRate: 40 }, { id: 2 }] };
  });
  assert.deepEqual(await api.getHighestTechnicianRate(), { rate: 55 });
  assert.equal(lookups.length, 1);
  assert.ok(lookups[0].includes("/technicians/2/"));
});

test("does not report a partial maximum when payroll access fails", async () => {
  const api = mockApi("tenant-c", async (path) => {
    if (path.includes("payroll-settings")) throw new Error("Sensitive upstream response");
    return { data: [{ id: 1, hourlyRate: 40 }, { id: 2 }] };
  });
  await assert.rejects(api.getHighestTechnicianRate(), /Could not read all active technician pay rates/);
});

test("rejects missing and zero compensation rather than using a false baseline", async () => {
  const api = mockApi("tenant-d", async () => ({ data: [{ id: 1, hourlyRate: 0 }] }));
  await assert.rejects(api.getHighestTechnicianRate(), /no positive technician pay rate/);
});
