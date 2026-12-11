import http from "node:http";
import type { AddressInfo } from "node:net";

export const SYNTHETIC_DEV_TENANT_ID = "99990001";
export const SYNTHETIC_DEV_APP_KEY = "synthetic-dev-app-key-01";
export const SYNTHETIC_DEV_EXTERNAL_GUID = "11111111-2222-4333-8444-555555555555";
export const SYNTHETIC_DEV_CLIENT_ID = "synthetic-dev-client-01";
export const SYNTHETIC_DEV_CLIENT_SECRET = "synthetic-dev-secret-01";
const SYNTHETIC_DEV_TOKEN = "synthetic-dev-bearer-token-local-only";

export function isIsolatedDevEnvironment(): boolean {
  return process.env.NODE_ENV === "development" && process.env.REPLIT_DEPLOYMENT !== "1";
}

export function isSyntheticTenantIdentity(tenantId?: string | null, clientId?: string | null): boolean {
  const tid = String(tenantId ?? "").trim();
  const cid = String(clientId ?? "").trim();
  return tid === SYNTHETIC_DEV_TENANT_ID || cid.startsWith("synthetic-dev-");
}

interface MockServerHandle {
  baseUrl: string;
  authUrl: string;
  close: () => Promise<void>;
  resetFixtures: () => void;
  getRequestCount: () => number;
}

let activeHandle: MockServerHandle | null = null;

function createInitialFixtures() {
  const categories = [
    {
      id: 100,
      name: "HVAC Systems",
      active: true,
      parentId: null,
      position: 1,
      categoryType: "Services",
      subcategories: [
        { id: 101, name: "Complete HVAC Systems", active: true, parentId: 100, position: 1, categoryType: "Services", subcategories: [] },
        { id: 102, name: "Standalone Equipment", active: true, parentId: 100, position: 2, categoryType: "Services", subcategories: [] },
      ],
    },
    {
      id: 200,
      name: "HVAC Repairs",
      active: true,
      parentId: null,
      position: 2,
      categoryType: "Services",
      subcategories: [
        { id: 201, name: "Heating & Cooling Repairs", active: true, parentId: 200, position: 1, categoryType: "Services", subcategories: [] },
      ],
    },
  ];

  const materials = [
    { id: 2001, code: "MAT-LINESET-50", name: "50ft Insulated Copper Line Set", cost: 285.0, price: 285.0, active: true, categoryId: 101, primaryVendor: { id: 1, vendorName: "Northwind HVAC Supply", cost: 285.0 } },
    { id: 2002, code: "MAT-PAD-COND", name: "Composite Condenser Pad 36x36", cost: 65.0, price: 65.0, active: true, categoryId: 101, primaryVendor: { id: 1, vendorName: "Northwind HVAC Supply", cost: 65.0 } },
    { id: 2003, code: "MAT-CAP-45", name: "Dual Run Capacitor 45/5 MFD", cost: 22.5, price: 22.5, active: true, categoryId: 201, primaryVendor: { id: 2, vendorName: "Summit Parts Wholesale", cost: 22.5 } },
    { id: 2004, code: "MAT-CONT-2P", name: "2-Pole 40A Condenser Contactor", cost: 28.0, price: 28.0, active: true, categoryId: 201, primaryVendor: { id: 2, vendorName: "Summit Parts Wholesale", cost: 28.0 } },
  ];

  const equipment = [
    { id: 3001, code: "EQ-HP-3T", name: "3-Ton 16 SEER2 Heat Pump System", cost: 3450.0, price: 3450.0, active: true, categoryId: 101, primaryVendor: { id: 1, vendorName: "Northwind HVAC Supply", cost: 3450.0 } },
    { id: 3002, code: "EQ-FURN-80", name: "80k BTU 96% AFUE Gas Furnace", cost: 1680.0, price: 1680.0, active: true, categoryId: 102, primaryVendor: { id: 1, vendorName: "Northwind HVAC Supply", cost: 1680.0 } },
    { id: 3003, code: "EQ-AC-3T", name: "3-Ton 15.2 SEER2 Air Conditioner", cost: 1920.0, price: 1920.0, active: true, categoryId: 102, primaryVendor: { id: 1, vendorName: "Northwind HVAC Supply", cost: 1920.0 } },
  ];

  const services: any[] = [
    {
      id: 5001,
      code: "SYS-HP3T-COMP",
      name: "Complete 3-Ton 16 SEER2 Heat Pump System Install",
      displayName: "Complete 3-Ton 16 SEER2 Heat Pump System Install",
      description: "Full 3-ton heat pump system installation with line set and pad.",
      price: 14250.0,
      memberPrice: 13537.5,
      addOnPrice: 14250.0,
      cost: 576.0,
      hours: 12,
      active: true,
      categories: [101],
      serviceEquipment: [{ skuId: 3001, quantity: 1 }],
      serviceMaterials: [{ skuId: 2001, quantity: 1 }, { skuId: 2002, quantity: 1 }],
    },
    {
      id: 5002,
      code: "SYS-FURN80-STD",
      name: "80k BTU 96% AFUE Gas Furnace Standalone",
      displayName: "80k BTU 96% AFUE Gas Furnace Standalone",
      description: "Standalone high-efficiency gas furnace replacement.",
      price: 6850.0,
      memberPrice: 6507.5,
      addOnPrice: 6850.0,
      cost: 288.0,
      hours: 6,
      active: true,
      categories: [102],
      serviceEquipment: [{ skuId: 3002, quantity: 1 }],
      serviceMaterials: [{ skuId: 2002, quantity: 1 }],
    },
    {
      id: 5003,
      code: "REP-CAP-45",
      name: "Replace Dual Run Capacitor (45/5 MFD)",
      displayName: "Replace Dual Run Capacitor (45/5 MFD)",
      description: "Test and replace failed dual run capacitor.",
      price: 295.0,
      memberPrice: 265.5,
      addOnPrice: 265.0,
      cost: 48.0,
      hours: 1,
      active: true,
      categories: [201],
      serviceEquipment: [],
      serviceMaterials: [{ skuId: 2003, quantity: 1 }],
    },
    {
      id: 5004,
      code: "REP-CONT-2P",
      name: "Replace 2-Pole 40A Condenser Contactor",
      displayName: "Replace 2-Pole 40A Condenser Contactor",
      description: "Replace pitted 2-pole condenser contactor.",
      price: 325.0,
      memberPrice: 292.5,
      addOnPrice: 295.0,
      cost: 48.0,
      hours: 1,
      active: true,
      categories: [201],
      serviceEquipment: [],
      serviceMaterials: [{ skuId: 2004, quantity: 1 }],
    },
  ];

  const technicians = [
    { id: 7001, name: "Alex Rivera (Lead Tech)", active: true, hourlyRate: 48.0 },
    { id: 7002, name: "Jordan Patel (Service Tech)", active: true, hourlyRate: 42.5 },
    { id: 7003, name: "Morgan Lee (Install Tech)", active: true, hourlyRate: 34.0 },
  ];

  const glAccounts = [
    { id: 9001, number: "4000", name: "HVAC Install Revenue", type: "Income", active: true },
    { id: 9002, number: "4100", name: "HVAC Service Revenue", type: "Income", active: true },
  ];

  return { categories, materials, equipment, services, technicians, glAccounts, nextServiceId: 5005 };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * Starts the strictly development-only loopback (127.0.0.1) mocked ServiceTitan server.
 * Refuses to start outside development or in any deployment.
 */
export async function ensureDevSyntheticServiceTitanServer(): Promise<MockServerHandle | null> {
  if (!isIsolatedDevEnvironment()) return null;
  if (activeHandle) return activeHandle;

  let fixtures = createInitialFixtures();
  let requestCount = 0;

  const server = http.createServer(async (req, res) => {
    requestCount++;
    const method = (req.method || "GET").toUpperCase();
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    try {
      // 1. OAuth token endpoint
      if (method === "POST" && pathname === "/connect/token") {
        const raw = await readBody(req);
        const params = new URLSearchParams(raw);
        if (
          params.get("grant_type") !== "client_credentials" ||
          params.get("client_id") !== SYNTHETIC_DEV_CLIENT_ID ||
          params.get("client_secret") !== SYNTHETIC_DEV_CLIENT_SECRET
        ) {
          return sendJson(res, 401, { error: "invalid_client", error_description: "Invalid synthetic ServiceTitan client credentials." });
        }
        return sendJson(res, 200, {
          access_token: SYNTHETIC_DEV_TOKEN,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }

      // 2. Authenticate all API calls
      const authHeader = req.headers.authorization || "";
      const appKey = req.headers["st-app-key"] || "";
      if (authHeader !== `Bearer ${SYNTHETIC_DEV_TOKEN}`) {
        return sendJson(res, 401, { title: "Unauthorized", message: "Missing or invalid synthetic bearer token." });
      }
      if (appKey !== SYNTHETIC_DEV_APP_KEY) {
        return sendJson(res, 403, { title: "Forbidden", message: "Invalid synthetic ST-App-Key." });
      }

      const tenantPrefix = `/tenant/${SYNTHETIC_DEV_TENANT_ID}`;

      // Categories
      if (method === "GET" && pathname === `/pricebook/v2${tenantPrefix}/categories`) {
        return sendJson(res, 200, { data: fixtures.categories, hasMore: false, page: 1, pageSize: 50, totalCount: fixtures.categories.length });
      }

      // Materials
      if (method === "GET" && pathname === `/pricebook/v2${tenantPrefix}/materials`) {
        return sendJson(res, 200, { data: fixtures.materials, hasMore: false, page: 1, pageSize: 50, totalCount: fixtures.materials.length });
      }
      const matMatch = pathname.match(new RegExp(`^/pricebook/v2${tenantPrefix}/materials/(\\d+)$`));
      if (method === "GET" && matMatch) {
        const mat = fixtures.materials.find((m) => m.id === Number(matMatch[1]));
        return mat ? sendJson(res, 200, mat) : sendJson(res, 404, { message: "Material not found" });
      }

      // Equipment
      if (method === "GET" && pathname === `/pricebook/v2${tenantPrefix}/equipment`) {
        return sendJson(res, 200, { data: fixtures.equipment, hasMore: false, page: 1, pageSize: 50, totalCount: fixtures.equipment.length });
      }
      const eqMatch = pathname.match(new RegExp(`^/pricebook/v2${tenantPrefix}/equipment/(\\d+)$`));
      if (method === "GET" && eqMatch) {
        const eq = fixtures.equipment.find((e) => e.id === Number(eqMatch[1]));
        return eq ? sendJson(res, 200, eq) : sendJson(res, 404, { message: "Equipment not found" });
      }

      // Services list & create
      if (method === "GET" && pathname === `/pricebook/v2${tenantPrefix}/services`) {
        return sendJson(res, 200, { data: fixtures.services, hasMore: false, page: 1, pageSize: 50, totalCount: fixtures.services.length });
      }
      if (method === "POST" && pathname === `/pricebook/v2${tenantPrefix}/services`) {
        const body = JSON.parse((await readBody(req)) || "{}");
        const created = {
          id: fixtures.nextServiceId++,
          code: body.code || `SYN-${fixtures.nextServiceId}`,
          name: body.displayName || body.name || "Synthetic Service",
          displayName: body.displayName || body.name || "Synthetic Service",
          description: body.description || "",
          price: Number(body.price ?? 0),
          memberPrice: Number(body.memberPrice ?? body.price ?? 0),
          addOnPrice: Number(body.addOnPrice ?? body.price ?? 0),
          cost: 0,
          hours: Number(body.hours ?? 1),
          active: body.active ?? true,
          categories: Array.isArray(body.categories) ? body.categories : [201],
          serviceEquipment: [],
          serviceMaterials: [],
        };
        fixtures.services.push(created);
        return sendJson(res, 201, created);
      }

      // Service GET & PATCH (price-only mutation, preserves read-only cost)
      const svcMatch = pathname.match(new RegExp(`^/pricebook/v2${tenantPrefix}/services/(\\d+)$`));
      if (svcMatch) {
        const svcId = Number(svcMatch[1]);
        const svc = fixtures.services.find((s) => s.id === svcId);
        if (!svc) return sendJson(res, 404, { message: "Service not found" });
        if (method === "GET") return sendJson(res, 200, svc);
        if (method === "PATCH") {
          const body = JSON.parse((await readBody(req)) || "{}");
          if (typeof body.price === "number" && Number.isFinite(body.price)) {
            svc.price = body.price;
          }
          return sendJson(res, 200, svc);
        }
      }

      // Technicians & Payroll
      if (method === "GET" && pathname === `/settings/v2${tenantPrefix}/technicians`) {
        return sendJson(res, 200, { data: fixtures.technicians, hasMore: false, page: 1, pageSize: 50, totalCount: fixtures.technicians.length });
      }
      if (method === "GET" && pathname === `/payroll/v2${tenantPrefix}/payroll-settings`) {
        const data = fixtures.technicians.map((t) => ({ employeeId: t.id, hourlyRate: t.hourlyRate, active: t.active }));
        return sendJson(res, 200, { data, hasMore: false, page: 1, pageSize: 50, totalCount: data.length });
      }

      // GL Accounts (supports both pricebook/v2/.../accounts and accounting/v2/.../gl-accounts)
      if (
        method === "GET" &&
        (pathname === `/pricebook/v2${tenantPrefix}/accounts` ||
          pathname === `/accounting/v2${tenantPrefix}/gl-accounts`)
      ) {
        return sendJson(res, 200, { data: fixtures.glAccounts, hasMore: false, page: 1, pageSize: 50, totalCount: fixtures.glAccounts.length });
      }

      return sendJson(res, 404, { message: `Unhandled synthetic ServiceTitan endpoint: ${method} ${pathname}` });
    } catch (err: any) {
      return sendJson(res, 500, { message: err?.message || "Synthetic mock server error" });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authUrl = `${baseUrl}/connect/token`;

  activeHandle = {
    baseUrl,
    authUrl,
    resetFixtures: () => {
      fixtures = createInitialFixtures();
      requestCount = 0;
    },
    getRequestCount: () => requestCount,
    close: () =>
      new Promise<void>((resolve) => {
        activeHandle = null;
        server.close(() => resolve());
      }),
  };

  console.log(`[DevSyntheticST] Isolated loopback ServiceTitan mock listening on ${baseUrl} (tenant ${SYNTHETIC_DEV_TENANT_ID} only)`);
  return activeHandle;
}

/**
 * Resolves loopback mock URLs ONLY for the explicitly allowlisted synthetic development tenant.
 * Fails closed if synthetic credentials are ever used outside development or when the loopback mock is unavailable.
 */
export function resolveDevSyntheticServiceTitanUrls(
  tenantId?: string | null,
  clientId?: string | null,
): { baseUrl: string; authUrl: string } | null {
  if (!isSyntheticTenantIdentity(tenantId, clientId)) {
    return null;
  }
  if (!isIsolatedDevEnvironment() || !activeHandle) {
    throw new Error(
      "Synthetic acceptance ServiceTitan credentials cannot be used outside the isolated development mock environment.",
    );
  }
  return { baseUrl: activeHandle.baseUrl, authUrl: activeHandle.authUrl };
}
