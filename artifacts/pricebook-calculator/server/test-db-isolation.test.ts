import test from "node:test";
import assert from "node:assert/strict";
import {
  DISPOSABLE_DB_MARKER_VERSION,
  ExternalServiceBlockedError,
  TestDatabaseGuardError,
  assertExternalServiceAllowed,
  assertSafeDatabaseTarget,
  buildIsolatedTestEnv,
  formatDisposableDbComment,
  formatDisposableDbName,
  formatDisposableRoleName,
  validateDisposableCleanupTarget,
  validateDisposableTestDatabaseConfig,
  verifyDisposableDatabaseIdentity,
} from "./testDbGuard";
import { pool } from "./db";
import { getUncachableStripeClient } from "./stripeClient";
import { initializeStripe, stripeRuntime } from "./stripeRuntime";
import { ServiceTitanAPI } from "./servicetitan";

const VALID_RUN_ID = "abc12345def6";
const VALID_ROLE = formatDisposableRoleName(VALID_RUN_ID);
const VALID_DB = formatDisposableDbName(VALID_RUN_ID, "s00");
const VALID_URL = `postgresql://${VALID_ROLE}:ephemeralpw@helium:5432/${VALID_DB}?sslmode=disable`;

function validTestEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    PBC_TEST_MODE: "1",
    PBC_TEST_DB_ISOLATED: "1",
    PBC_TEST_RUN_ID: VALID_RUN_ID,
    DATABASE_URL: VALID_URL,
    ...overrides,
  };
}

function guardedPoolFactory(
  databaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
  connectSpy: () => void,
) {
  assertSafeDatabaseTarget(databaseUrl, env, ["node", "--test", "example.test.ts"], []);
  connectSpy();
}

test("01. Missing test database configuration fails closed before connection", () => {
  let connected = false;
  assert.throws(
    () =>
      guardedPoolFactory(undefined, validTestEnv({ DATABASE_URL: undefined }), () => {
        connected = true;
      }),
    TestDatabaseGuardError,
  );
  assert.equal(connected, false);

  const missingIsolation = validateDisposableTestDatabaseConfig({
    databaseUrl: VALID_URL,
    env: validTestEnv({ PBC_TEST_DB_ISOLATED: undefined }),
  });
  assert.equal(missingIsolation.ok, false);
});

test("02. Production-like database configuration fails closed before connection", () => {
  let connected = false;
  const prodUrls = [
    `postgresql://${VALID_ROLE}:pw@ep-prod-12345.us-east-2.aws.neon.tech:5432/neondb?sslmode=require`,
    `postgresql://prod_user:pw@prod-db.internal:5432/production`,
    `postgresql://${VALID_ROLE}:pw@10.0.0.5:5432/${VALID_DB}`,
  ];
  for (const url of prodUrls) {
    assert.throws(
      () =>
        guardedPoolFactory(url, validTestEnv({ DATABASE_URL: url }), () => {
          connected = true;
        }),
      TestDatabaseGuardError,
    );
  }
  const prodNodeEnv = validateDisposableTestDatabaseConfig({
    databaseUrl: VALID_URL,
    env: validTestEnv({ NODE_ENV: "production" }),
  });
  assert.equal(prodNodeEnv.ok, false);
  assert.equal(connected, false);
});

test("03. Persistent heliumdb configuration fails closed before connection", () => {
  let connected = false;
  const heliumUrls = [
    "postgresql://postgres:devpw@helium:5432/heliumdb",
    `postgresql://${VALID_ROLE}:pw@helium:5432/heliumdb?sslmode=disable`,
    "postgresql://postgres:devpw@helium:5432/postgres",
  ];
  for (const url of heliumUrls) {
    assert.throws(
      () =>
        guardedPoolFactory(url, validTestEnv({ DATABASE_URL: url }), () => {
          connected = true;
        }),
      TestDatabaseGuardError,
    );
  }
  assert.equal(connected, false);
});

test("04. Deployment execution fails closed before connection", () => {
  let connected = false;
  for (const depVal of ["1", "true", "production"]) {
    assert.throws(
      () =>
        guardedPoolFactory(VALID_URL, validTestEnv({ REPLIT_DEPLOYMENT: depVal }), () => {
          connected = true;
        }),
      TestDatabaseGuardError,
    );
  }
  assert.equal(connected, false);
});

test("05. Ambiguous or malformed database configuration fails closed", () => {
  const badUrls = [
    ` ${VALID_URL}`,
    `${VALID_URL} `,
    "not-a-url",
    `mysql://${VALID_ROLE}:pw@helium:5432/${VALID_DB}`,
    `postgresql://${VALID_ROLE}:pw@helium,otherhost:5432/${VALID_DB}`,
    `${VALID_URL}#fragment`,
    `postgresql://${VALID_ROLE}:pw@helium:5433/${VALID_DB}`,
    `postgresql://${VALID_ROLE}:pw@helium:5432/pbc_test_different99_s00`,
    `postgresql://postgres:pw@helium:5432/${VALID_DB}`,
  ];
  for (const url of badUrls) {
    const res = validateDisposableTestDatabaseConfig({
      databaseUrl: url,
      env: validTestEnv({ DATABASE_URL: url }),
    });
    assert.equal(res.ok, false, `Expected failure for URL: ${url}`);
  }
});

test("06. Unsupported connection overrides fail closed", () => {
  const overrideEnvVars = ["PGHOST", "PGDATABASE", "PGUSER", "PGSERVICE", "PGOPTIONS", "PGSSLMODE"] as const;
  for (const key of overrideEnvVars) {
    const res = validateDisposableTestDatabaseConfig({
      databaseUrl: VALID_URL,
      env: validTestEnv({ [key]: "override-value" }),
    });
    assert.equal(res.ok, false, `Expected failure when ${key} is set`);
  }

  const badQueryUrls = [
    `${VALID_URL}&host=prod.example.invalid`,
    `${VALID_URL}&options=-csearch_path=public`,
    `postgresql://${VALID_ROLE}:pw@helium:5432/${VALID_DB}?sslmode=require`,
    `postgresql://${VALID_ROLE}:pw@helium:5432/${VALID_DB}?sslmode=disable&sslmode=disable`,
  ];
  for (const url of badQueryUrls) {
    const res = validateDisposableTestDatabaseConfig({
      databaseUrl: url,
      env: validTestEnv({ DATABASE_URL: url }),
    });
    assert.equal(res.ok, false, `Expected failure for query params in: ${url}`);
  }
});

test("07. Unauthorized cleanup targets are rejected", () => {
  const validMarker = {
    run_id: VALID_RUN_ID,
    db_name: VALID_DB,
    role_name: VALID_ROLE,
    marker_version: DISPOSABLE_DB_MARKER_VERSION,
  };

  // Protected DB rejected
  assert.equal(
    validateDisposableCleanupTarget({
      runId: VALID_RUN_ID,
      dbName: "heliumdb",
      roleName: VALID_ROLE,
      dbComment: formatDisposableDbComment(VALID_RUN_ID),
      markerRow: validMarker,
    }).ok,
    false,
  );

  // Different runId DB rejected
  assert.equal(
    validateDisposableCleanupTarget({
      runId: VALID_RUN_ID,
      dbName: "pbc_test_other1234567_s00",
      roleName: VALID_ROLE,
      dbComment: formatDisposableDbComment(VALID_RUN_ID),
      markerRow: validMarker,
    }).ok,
    false,
  );

  // Missing comment rejected
  assert.equal(
    validateDisposableCleanupTarget({
      runId: VALID_RUN_ID,
      dbName: VALID_DB,
      roleName: VALID_ROLE,
      dbComment: null,
      markerRow: validMarker,
    }).ok,
    false,
  );

  // Missing marker row rejected
  assert.equal(
    validateDisposableCleanupTarget({
      runId: VALID_RUN_ID,
      dbName: VALID_DB,
      roleName: VALID_ROLE,
      dbComment: formatDisposableDbComment(VALID_RUN_ID),
      markerRow: null,
    }).ok,
    false,
  );

  // Non-test role rejected
  assert.equal(
    validateDisposableCleanupTarget({
      runId: VALID_RUN_ID,
      roleName: "postgres",
    }).ok,
    false,
  );
});

test("08. Disposable target identity is independently verified against live PostgreSQL", async () => {
  const runId = process.env.PBC_TEST_RUN_ID!;
  const parsed = new URL(process.env.DATABASE_URL!);
  const dbName = parsed.pathname.replace(/^\/+/, "");
  const roleName = decodeURIComponent(parsed.username);

  const client = await pool.connect();
  try {
    const check = await verifyDisposableDatabaseIdentity(client, {
      runId,
      dbName,
      roleName,
    });
    assert.equal(check.ok, true, `Identity verification failed: ${check.reasons.join(" ")}`);
    assert.notEqual(dbName, "heliumdb");
    assert.ok(dbName.startsWith(`pbc_test_${runId}`));
  } finally {
    client.release();
  }
});

test("09. Disposable migrations cannot affect persistent application schemas", async () => {
  // Guard rejects heliumdb even when called with migration-style config
  assert.throws(
    () =>
      assertSafeDatabaseTarget(
        "postgresql://postgres:pw@helium:5432/heliumdb",
        validTestEnv({ DATABASE_URL: "postgresql://postgres:pw@helium:5432/heliumdb" }),
      ),
    TestDatabaseGuardError,
  );

  // Current connection runs in a completely separate disposable database, not a schema inside heliumdb
  const { rows: [row] } = await pool.query<{ db: string; superuser: boolean }>(
    `SELECT current_database() AS db,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`,
  );
  assert.notEqual(row.db, "heliumdb");
  assert.equal(row.superuser, false, "Disposable test role must be least-privilege (NOSUPERUSER)");
});

test("10. Test subprocesses inherit only approved configuration", () => {
  const pollutedHostEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/runner",
    DATABASE_URL: "postgresql://postgres:real@helium:5432/heliumdb",
    STRIPE_SECRET_KEY: "sk_test_fake",
    RESEND_API_KEY: "re_fake_secret",
    RESEND_WEBHOOK_SECRET: "whsec_fake",
    NGROK_AUTHTOKEN: "ngrok_fake",
    CLERK_SECRET_KEY: "sk_test_clerk_fake",
    REPLIT_CONNECTORS_HOSTNAME: "connectors.internal",
    PGHOST: "helium",
    PGDATABASE: "heliumdb",
    REPLIT_DEPLOYMENT: "1",
  };

  const childEnv = buildIsolatedTestEnv({
    runId: VALID_RUN_ID,
    databaseUrl: VALID_URL,
    baseEnv: pollutedHostEnv,
  });

  assert.equal(childEnv.NODE_ENV, "test");
  assert.equal(childEnv.PBC_TEST_MODE, "1");
  assert.equal(childEnv.PBC_TEST_DB_ISOLATED, "1");
  assert.equal(childEnv.PBC_TEST_RUN_ID, VALID_RUN_ID);
  assert.equal(childEnv.DATABASE_URL, VALID_URL);
  assert.equal(childEnv.EMAIL_DELIVERY_MODE, "suppressed");
  assert.equal(childEnv.PBC_BLOCK_EXTERNAL_SERVICES, "1");

  for (const forbidden of [
    "STRIPE_SECRET_KEY",
    "RESEND_API_KEY",
    "RESEND_WEBHOOK_SECRET",
    "NGROK_AUTHTOKEN",
    "CLERK_SECRET_KEY",
    "REPLIT_CONNECTORS_HOSTNAME",
    "PGHOST",
    "PGDATABASE",
    "REPLIT_DEPLOYMENT",
  ]) {
    assert.equal(forbidden in childEnv, false, `Forbidden env var '${forbidden}' leaked into test subprocess`);
  }
});

test("11. External Stripe mutations are prevented in test mode", async () => {
  await assert.rejects(() => getUncachableStripeClient(), ExternalServiceBlockedError);
  await initializeStripe();
  assert.equal(stripeRuntime.connected, false);
  assert.equal(stripeRuntime.webhookReady, false);
  assert.match(stripeRuntime.message, /blocked during regression-test execution/i);
});

test("12. Resend email delivery is prevented in test mode", () => {
  assert.throws(() => assertExternalServiceAllowed("resend"), ExternalServiceBlockedError);
  assert.equal(process.env.EMAIL_DELIVERY_MODE, "suppressed");
});

test("13. ServiceTitan external write operations are prevented in test mode", async () => {
  const api = new ServiceTitanAPI({
    id: 1,
    workspaceId: 1,
    name: "Isolated Test Tenant",
    tenantId: "12345678",
    clientId: "cid_test",
    clientSecret: "csec_test",
    appKey: "akey_test",
    zipCode: "75001",
    taxRate: 0.0825,
    isActive: true,
    afterHoursMultiplier: 1.5,
    afterHoursTechPayMultiplier: 1.5,
    manualTechRateFallback: null,
    manualTechRateUpdatedAt: null,
    manualTechRateUpdatedByUserId: null,
    createdAt: new Date(),
  } as any);

  await assert.rejects(
    () =>
      (api as any).request("/pricebook/v2/tenant/12345678/services", {
        method: "POST",
        body: JSON.stringify({ name: "Should never send" }),
      }),
    ExternalServiceBlockedError,
  );
});

test("14. Public tunnel activation is prevented in test mode", () => {
  assert.throws(() => assertExternalServiceAllowed("public_tunnel"), ExternalServiceBlockedError);
});

test("15. Concurrent singleton writes stay isolated inside disposable DB", async () => {
  // Verify two concurrent transactions on billing_launch_state operate solely inside this suite's disposable DB
  const before = await pool.query(`SELECT public_registration_open FROM billing_launch_state WHERE id = 1`);
  assert.equal(before.rows[0]?.public_registration_open, false);

  await Promise.all([
    pool.query(`UPDATE billing_launch_state SET public_registration_open = false WHERE id = 1`),
    pool.query(`UPDATE billing_launch_state SET customer_checkout_enabled = false WHERE id = 1`),
  ]);

  const after = await pool.query(
    `SELECT current_database() AS db, public_registration_open, customer_checkout_enabled FROM billing_launch_state WHERE id = 1`,
  );
  assert.notEqual(after.rows[0].db, "heliumdb");
  assert.equal(after.rows[0].public_registration_open, false);
  assert.equal(after.rows[0].customer_checkout_enabled, false);
});

test("16. Failed test execution cannot mutate persistent application records", async () => {
  // Simulate a test that writes a record and throws before cleanup
  let threw = false;
  try {
    await pool.query(
      `INSERT INTO billing_webhook_failures (code) VALUES ('pbc_isolated_crash_fixture')`,
    );
    throw new Error("Simulated test failure before cleanup");
  } catch (err: any) {
    threw = err.message === "Simulated test failure before cleanup";
  }
  assert.equal(threw, true);

  const { rows: [ctx] } = await pool.query<{ db: string; count: number }>(
    `SELECT current_database() AS db, COUNT(*)::int AS count FROM billing_webhook_failures WHERE code = 'pbc_isolated_crash_fixture'`,
  );
  // Write landed strictly inside disposable DB (which the runner drops after this suite)
  assert.notEqual(ctx.db, "heliumdb");
  assert.equal(ctx.count, 1);
});

test("17. Cleanup validates only current test run's disposable resources", () => {
  const validMarker = {
    run_id: VALID_RUN_ID,
    db_name: VALID_DB,
    role_name: VALID_ROLE,
    marker_version: DISPOSABLE_DB_MARKER_VERSION,
  };
  const ok = validateDisposableCleanupTarget({
    runId: VALID_RUN_ID,
    dbName: VALID_DB,
    roleName: VALID_ROLE,
    dbComment: formatDisposableDbComment(VALID_RUN_ID),
    markerRow: validMarker,
  });
  assert.equal(ok.ok, true);

  const otherRun = validateDisposableCleanupTarget({
    runId: "99998888aaaa",
    dbName: VALID_DB,
    roleName: VALID_ROLE,
    dbComment: formatDisposableDbComment(VALID_RUN_ID),
    markerRow: validMarker,
  });
  assert.equal(otherRun.ok, false);
});

test("18. Deterministic baseline fixture state inside fresh disposable database", async () => {
  const { rows: [launch] } = await pool.query(
    `SELECT public_registration_open, customer_checkout_enabled, live_billing_enabled, production_enforcement_enabled
       FROM billing_launch_state WHERE id = 1`,
  );
  assert.deepEqual(launch, {
    public_registration_open: false,
    customer_checkout_enabled: false,
    live_billing_enabled: false,
    production_enforcement_enabled: false,
  });

  const { rows: plans } = await pool.query(`SELECT id FROM billing_plans ORDER BY tier_order ASC`);
  assert.ok(plans.some((p: any) => p.id === "starter"));
  assert.ok(plans.some((p: any) => p.id === "growth"));
  assert.ok(plans.some((p: any) => p.id === "pro"));
});

test("19. Catalog privilege audit confirms disposable role is least-privilege and PUBLIC has zero table/sequence grants", async () => {
  const { rows: [roleMeta] } = await pool.query<{
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolbypassrls: boolean;
  }>(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
  assert.equal(roleMeta.rolsuper, false);
  assert.equal(roleMeta.rolcreatedb, false);
  assert.equal(roleMeta.rolcreaterole, false);
  assert.equal(roleMeta.rolbypassrls, false);

  const { rows: [pubGrants] } = await pool.query<{ tbl_cnt: number; seq_cnt: number }>(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.role_table_grants WHERE grantee = 'PUBLIC' AND table_schema = 'public') AS tbl_cnt,
      (SELECT COUNT(*)::int FROM information_schema.role_usage_grants WHERE grantee = 'PUBLIC' AND object_schema = 'public') AS seq_cnt
  `);
  assert.equal(pubGrants.tbl_cnt, 0, "PUBLIC must hold zero table grants in public schema");
  assert.equal(pubGrants.seq_cnt, 0, "PUBLIC must hold zero sequence grants in public schema");
});

test("20. ServiceTitan fail-closed transport guard blocks .invalid/.local hosts and auth calls via nativeFetch, while permitting injected fetchImpl", async () => {
  const fakeTenant = {
    id: 1,
    workspaceId: 1,
    name: "Isolated Test Tenant",
    tenantId: "12345678",
    clientId: "cid_test",
    clientSecret: "csec_test",
    appKey: "akey_test",
    zipCode: "75001",
    taxRate: 0.0825,
    isActive: true,
    afterHoursMultiplier: 1.5,
    afterHoursTechPayMultiplier: 1.5,
    manualTechRateFallback: null,
    manualTechRateUpdatedAt: null,
    manualTechRateUpdatedByUserId: null,
    createdAt: new Date(),
  } as any;

  // Non-loopback .invalid host must still be blocked when using nativeFetch
  const blockedApi = new ServiceTitanAPI(fakeTenant, {
    baseUrl: "https://fake.servicetitan.invalid",
    authUrl: "https://auth.servicetitan.invalid/connect/token",
  });
  await assert.rejects(() => blockedApi.getAccessToken(true), ExternalServiceBlockedError);
  await assert.rejects(() => (blockedApi as any).request("/pricebook/v2/tenant/12345678/services"), ExternalServiceBlockedError);

  // Explicitly injected fetchImpl test double is permitted without touching network
  let injectedCalls = 0;
  const injectedApi = new ServiceTitanAPI(fakeTenant, {
    baseUrl: "https://api.servicetitan.io",
    authUrl: "https://auth.servicetitan.io/connect/token",
    fetchImpl: async () => {
      injectedCalls += 1;
      return new Response(JSON.stringify({ access_token: "tok_injected", token_type: "Bearer", expires_in: 900 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const token = await injectedApi.getAccessToken(true);
  assert.equal(token, "tok_injected");
  assert.equal(injectedCalls, 1);
});

test("21. Stripe connector rejects partial mocks when proxy is not mocked", async () => {
  const { ReplitConnectors } = await import("@replit/connectors-sdk");
  const origList = ReplitConnectors.prototype.listConnections;
  const partialMock: any = async () => [{ id: "conn_1", environment: "development" }];
  partialMock.mock = {};
  ReplitConnectors.prototype.listConnections = partialMock;
  try {
    await assert.rejects(() => getUncachableStripeClient(), ExternalServiceBlockedError);
  } finally {
    ReplitConnectors.prototype.listConnections = origList;
  }
});

test.after(async () => {
  await pool.end();
});
