import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import {
  APPROVED_DEV_DB_HOSTNAME,
  APPROVED_DEV_DB_NAME,
  createResendWebhookGateway,
  evaluateDevelopmentGatewaySafety,
  RESEND_GATEWAY_HOST,
  RESEND_GATEWAY_MAX_BODY_BYTES,
  RESEND_WEBHOOK_PATH,
  validateDevelopmentDatabaseConfig,
  type DevelopmentSafetySnapshot,
  type ResendWebhookGatewayOptions,
} from "./resendWebhookGateway";
import {
  buildCloudflaredArgs,
  loadAuthoritativeDevelopmentSafetySnapshot,
  LOCAL_LIFECYCLE_CHECK_FLAG,
  MANUAL_ACTIVATION_FLAG,
  startResendWebhookTunnel,
  type SafetyVerificationDeps,
  type TunnelChildLike,
} from "../script/resend-webhook-tunnel";

interface CapturedUpstreamRequest {
  method: string | undefined;
  url: string | undefined;
  rawBody: Buffer;
  headers: IncomingMessage["headers"];
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return addr.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  });
}

function sendRawHttp(
  port: number,
  rawRequest: string | Buffer,
): Promise<{ statusLine: string; statusCode: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      socket.write(rawRequest);
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", (err) => {
      if (chunks.length > 0) {
        finalize();
      } else {
        reject(err);
      }
    });
    const finalize = () => {
      const full = Buffer.concat(chunks).toString("utf8");
      const sep = full.indexOf("\r\n\r\n");
      const head = sep >= 0 ? full.slice(0, sep) : full;
      const body = sep >= 0 ? full.slice(sep + 4) : "";
      const lines = head.split("\r\n");
      const statusLine = lines[0] ?? "";
      const statusCode = Number(statusLine.split(" ")[1] ?? "0");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      resolve({ statusLine, statusCode, headers, body });
    };
    socket.on("end", finalize);
  });
}

function makeMockUpstream(
  handler?: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void,
): { server: Server; calls: CapturedUpstreamRequest[] } {
  const calls: CapturedUpstreamRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      calls.push({ method: req.method, url: req.url, rawBody, headers: req.headers });
      if (handler) {
        handler(req, rawBody, res);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ received: true }));
      }
    });
  });
  return { server, calls };
}

function makeValidSafetySnapshot(overrides: Partial<DevelopmentSafetySnapshot> = {}): DevelopmentSafetySnapshot {
  return {
    nodeEnv: "development",
    replitDeployment: undefined,
    replitDevDomainPresent: true,
    isDevelopmentEnv: true,
    developmentDatabaseTargetVerified: true,
    connectedDevelopmentDatabaseVerified: true,
    upstreamDevelopmentDatabaseVerified: true,
    deliveryMode: "suppressed",
    productionDeliveryLocked: true,
    webhookSecretConfigured: true,
    launchFlagsAllFalse: true,
    localAppReachable: true,
    localAppPublicRegistrationOpen: false,
    ...overrides,
  };
}

class MockTunnelChild extends EventEmitter implements TunnelChildLike {
  pid = 42424;
  killed = false;
  exitCode: number | null = null;
  signals: Array<NodeJS.Signals | number | undefined> = [];
  autoExitOnSigterm: boolean;

  constructor(autoExitOnSigterm = true) {
    super();
    this.autoExitOnSigterm = autoExitOnSigterm;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    this.killed = true;
    if (signal === "SIGKILL" || (signal === "SIGTERM" && this.autoExitOnSigterm)) {
      this.exitCode = signal === "SIGKILL" ? 137 : 0;
      setImmediate(() => {
        this.emit("exit", this.exitCode, signal);
        this.emit("close", this.exitCode, signal);
      });
    }
    return true;
  }
}

const VALID_SVIX_HEADERS = {
  "content-type": "application/json",
  "svix-id": "msg_synthetic_local_fixture_001",
  "svix-timestamp": "1797345000",
  "svix-signature": "v1,syntheticSigValueOne==",
};

async function withGateway(
  opts: {
    gatewayOptions?: ResendWebhookGatewayOptions;
    upstreamHandler?: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void;
  },
  fn: (ctx: { gatewayPort: number; calls: CapturedUpstreamRequest[] }) => Promise<void>,
): Promise<void> {
  const { server: upstream, calls } = makeMockUpstream(opts.upstreamHandler);
  const upstreamPort = await listenLoopback(upstream);
  const gateway = createResendWebhookGateway({ ...(opts.gatewayOptions ?? {}), targetPort: upstreamPort });
  const gatewayPort = await listenLoopback(gateway);
  try {
    await fn({ gatewayPort, calls });
  } finally {
    await closeServer(gateway);
    await closeServer(upstream);
  }
}

// ============================================================================
// Category 1: Route and Method Isolation (Tests 1–13)
// ============================================================================
test("Route & method isolation (1-13): exact POST forwards; all other methods, paths, encodings, traversal, absolute-form, CONNECT & Upgrade rejected with 0 upstream calls", async () => {
  await withGateway({}, async ({ gatewayPort, calls }) => {
    const base = `http://127.0.0.1:${gatewayPort}`;

    // 2. GET, HEAD, OPTIONS, PUT, PATCH, DELETE rejected on exact authorized path (405)
    for (const method of ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
      const r = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, { method });
      assert.equal(r.status, 405, `Expected 405 for ${method}`);
      assert.equal(r.headers.get("allow"), "POST");
      assert.equal(r.headers.get("cache-control"), "no-store");
    }

    // 3–11. Raw HTTP request targets (bypass client normalization)
    const rejectedTargets = [
      "/", // 3. root
      "/login", // 4. login
      "/platform-admin", // 4. admin
      "/api/stripe/webhook", // 5. Stripe webhook
      "/api/launch-status", // 6. other API
      "/api/healthz", // 6. health
      "/api/webhooks/resend/", // 7. trailing slash
      "/api/webhooks/resend?foo=bar", // 8. query string
      "/api/webhooks/%72esend", // 9. percent-encoded path
      "/api/webhooks/resend%2F", // 9. encoded trailing slash
      "/api/webhooks/../webhooks/resend", // 10. traversal
      "//api/webhooks/resend", // 10. duplicate leading slash
      "/api//webhooks/resend", // 10. duplicate inner slash
      "http://127.0.0.1/api/webhooks/resend", // 11. absolute-form target
    ];

    for (const target of rejectedTargets) {
      const raw = [
        `POST ${target} HTTP/1.1`,
        `Host: 127.0.0.1:${gatewayPort}`,
        `Content-Type: application/json`,
        `svix-id: msg_test`,
        `svix-timestamp: 1797345000`,
        `svix-signature: v1,abc`,
        `Content-Length: 2`,
        `Connection: close`,
        ``,
        `{}`,
      ].join("\r\n");
      const resp = await sendRawHttp(gatewayPort, raw);
      assert.equal(resp.statusCode, 404, `Expected 404 for raw target ${target}, got ${resp.statusCode}`);
    }

    // 12a. HTTP CONNECT rejected
    const connectResp = await sendRawHttp(
      gatewayPort,
      `CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n`,
    );
    assert.equal(connectResp.statusCode, 405, `Expected 405 for CONNECT, got ${connectResp.statusCode}`);

    // 12b. WebSocket Upgrade rejected
    const upgradeResp = await sendRawHttp(
      gatewayPort,
      [
        `GET ${RESEND_WEBHOOK_PATH} HTTP/1.1`,
        `Host: 127.0.0.1:${gatewayPort}`,
        `Connection: Upgrade`,
        `Upgrade: websocket`,
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
        `Sec-WebSocket-Version: 13`,
        ``,
        ``,
      ].join("\r\n"),
    );
    assert.equal(upgradeResp.statusCode, 405, `Expected 405 for Upgrade, got ${upgradeResp.statusCode}`);

    // 13. All rejected requests produced ZERO upstream calls
    assert.equal(calls.length, 0, "Rejected requests must produce 0 upstream calls");

    // 1. Exact authorized POST forwards successfully
    const okResp = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
      method: "POST",
      headers: VALID_SVIX_HEADERS,
      body: JSON.stringify({ type: "email.delivered" }),
    });
    assert.equal(okResp.status, 200);
    assert.equal(calls.length, 1);
  });
});

// Phase 6F.6A: independently reported tests. All credentials and identities below
// are fabricated fixtures. No production/default verifier is used by these tests.
const FIXTURE_DATABASE_URL = "postgresql://fixture:fixture-only@helium/heliumdb?sslmode=disable";
const FIXTURE_ENV = {
  NODE_ENV: "development",
  REPLIT_DEV_DOMAIN: "fixture-workspace.replit.dev",
  DATABASE_URL: FIXTURE_DATABASE_URL,
  PGHOST: "helium",
  PGDATABASE: "heliumdb",
  PGPORT: "5432",
};

const staticCases: Array<{
  name: string;
  url?: string;
  env?: Record<string, string>;
  ok: boolean;
}> = [
  { name: "01 exact internal helium/heliumdb target passes", url: FIXTURE_DATABASE_URL, ok: true },
  { name: "02 missing DATABASE_URL fails", ok: false },
  { name: "03 empty DATABASE_URL fails", url: "", ok: false },
  { name: "04 malformed DATABASE_URL fails", url: "not-a-url", ok: false },
  { name: "05 unsupported URL protocol fails", url: "https://helium/heliumdb", ok: false },
  { name: "06 external production-like hostname fails", url: "postgresql://db.example.invalid/production", ok: false },
  { name: "07 external heliumdb fails", url: "postgresql://db.example.invalid/heliumdb", ok: false },
  { name: "08 internal host with wrong database fails", url: "postgresql://helium/other", ok: false },
  { name: "09 hostname substring impersonation fails", url: "postgresql://not-helium/heliumdb", ok: false },
  { name: "10 hostname suffix impersonation fails", url: "postgresql://helium.example.invalid/heliumdb", ok: false },
  { name: "11 unexpected port fails", url: "postgresql://helium:5433/heliumdb", ok: false },
  { name: "12 ambiguous connection options fail", url: "postgresql://helium/heliumdb?options=-c%20search_path=other", ok: false },
  { name: "13 URL host/database overrides fail", url: "postgresql://helium/heliumdb?host=db.example.invalid&dbname=other", ok: false },
  { name: "14 unsupported connection configuration fails", url: FIXTURE_DATABASE_URL, env: { PGSERVICE: "fixture-service" }, ok: false },
  { name: "15 localhost and loopback are not approved", url: "postgresql://localhost/heliumdb", ok: false },
];
for (const fixture of staticCases) {
  test(`6F.6A static ${fixture.name}`, () => {
    const result = validateDevelopmentDatabaseConfig({ databaseUrl: fixture.url, env: fixture.env });
    assert.equal(result.ok, fixture.ok);
    if (fixture.ok) {
      assert.equal(result.effectiveDatabaseUrl, fixture.url);
      assert.equal(result.sanitizedTarget?.hostname, APPROVED_DEV_DB_HOSTNAME);
      assert.equal(result.sanitizedTarget?.database, APPROVED_DEV_DB_NAME);
    } else {
      assert.equal(result.effectiveDatabaseUrl, undefined);
      assert.ok(result.reasons.length > 0);
    }
    if (fixture.name.startsWith("10")) {
      assert.equal(validateDevelopmentDatabaseConfig({ databaseUrl: "postgresql://prefix-helium/heliumdb" }).ok, false);
    }
    if (fixture.name.startsWith("12")) {
      assert.equal(validateDevelopmentDatabaseConfig({ databaseUrl: `${FIXTURE_DATABASE_URL}&sslmode=require` }).ok, false);
    }
    if (fixture.name.startsWith("13")) {
      for (const key of ["host", "hostaddr", "port", "database", "dbname", "connectionString", "service"]) {
        assert.equal(validateDevelopmentDatabaseConfig({ databaseUrl: `${FIXTURE_DATABASE_URL}&${key}=other` }).ok, false);
      }
    }
    if (fixture.name.startsWith("14")) {
      for (const env of [{ PGHOST: "db.example.invalid" }, { PGDATABASE: "other" }, { PGPORT: "5433" }, { PGOPTIONS: "-c fixture=1" }]) {
        assert.equal(validateDevelopmentDatabaseConfig({ databaseUrl: FIXTURE_DATABASE_URL, env }).ok, false);
      }
    }
    if (fixture.name.startsWith("15")) {
      assert.equal(validateDevelopmentDatabaseConfig({ databaseUrl: "postgresql://127.0.0.1/heliumdb" }).ok, false);
    }
  });
}

function isolationMocks(overrides: Partial<SafetyVerificationDeps> = {}) {
  const calls = { database: 0, upstream: 0, flags: 0, email: 0, child: 0 };
  const stages: string[] = [];
  let receivedDatabaseUrl: string | undefined;
  const deps: SafetyVerificationDeps = {
    env: { ...FIXTURE_ENV },
    onStage: stage => stages.push(stage),
    verifyConnectedDatabase: async url => {
      calls.database++;
      receivedDatabaseUrl = url;
      return { currentDatabase: "heliumdb", launchFlagsAllFalse: false };
    },
    verifyUpstreamApplication: async params => {
      calls.upstream++;
      assert.equal(params.expectedDatabaseUrl, FIXTURE_DATABASE_URL);
      return { reachable: true, publicRegistrationOpen: false, upstreamDatabaseVerified: true };
    },
    readEmailConfig: async () => {
      calls.email++;
      return { isDevelopmentEnv: true, deliveryMode: "suppressed", productionDeliveryLocked: true, webhookSecretConfigured: true };
    },
    verifyCommercialLaunchState: async url => {
      calls.flags++;
      assert.equal(url, FIXTURE_DATABASE_URL);
      return true;
    },
    ...overrides,
  };
  return { deps, calls, stages, receivedUrl: () => receivedDatabaseUrl };
}

test("6F.6A static 16 validated and effective connection targets cannot diverge", async () => {
  const m = isolationMocks();
  assert.equal(evaluateDevelopmentGatewaySafety(await loadAuthoritativeDevelopmentSafetySnapshot(m.deps)).ok, true);
  assert.equal(m.receivedUrl(), FIXTURE_DATABASE_URL);
});

for (const [number, domain] of [[17, undefined], [18, "   "]] as const) {
  test(`6F.6A identity ${number} missing or blank REPLIT_DEV_DOMAIN fails before DB access`, async () => {
    const m = isolationMocks({ env: { ...FIXTURE_ENV, REPLIT_DEV_DOMAIN: domain } });
    const snapshot = await loadAuthoritativeDevelopmentSafetySnapshot(m.deps);
    assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false);
    assert.equal(m.calls.database, 0);
  });
}
for (const [number, indicators] of [[19, ["1", "true", "TRUE"]], [20, ["", " ", "unknown", "yes", "2"]]] as const) {
  test(`6F.6A identity ${number} production or ambiguous deployment indicators fail`, async () => {
    for (const indicator of indicators) {
      const m = isolationMocks({ env: { ...FIXTURE_ENV, REPLIT_DEPLOYMENT: indicator } });
      const snapshot = await loadAuthoritativeDevelopmentSafetySnapshot(m.deps);
      assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false);
      assert.equal(m.calls.database, 0);
    }
  });
}
test("6F.6A identity 21 incorrect current_database fails", async () => {
  const m = isolationMocks({ verifyConnectedDatabase: async () => ({ currentDatabase: "other", launchFlagsAllFalse: true }) });
  const snapshot = await loadAuthoritativeDevelopmentSafetySnapshot(m.deps);
  assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false);
  assert.equal(m.calls.upstream, 0);
  assert.equal(m.calls.flags, 0);
});
test("6F.6A identity 22 database identity query failure fails closed", async () => {
  const m = isolationMocks({ verifyConnectedDatabase: async () => { throw new Error("fixture connection failure"); } });
  const snapshot = await loadAuthoritativeDevelopmentSafetySnapshot(m.deps);
  assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false);
  assert.equal(m.calls.upstream, 0);
});
test("6F.6A identity 23 missing connected database verification fails", () => {
  const snapshot: Partial<DevelopmentSafetySnapshot> = makeValidSafetySnapshot();
  delete snapshot.connectedDevelopmentDatabaseVerified;
  assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false);
});
test("6F.6A identity 24 missing upstream database verification fails", () => {
  const snapshot: Partial<DevelopmentSafetySnapshot> = makeValidSafetySnapshot();
  delete snapshot.upstreamDevelopmentDatabaseVerified;
  assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false);
});
test("6F.6A identity 25 mismatched upstream database target fails", async () => {
  const m = isolationMocks({
    verifyUpstreamApplication: async () => ({ reachable: true, publicRegistrationOpen: false, upstreamDatabaseVerified: false }),
  });
  await assert.rejects(() => loadAuthoritativeDevelopmentSafetySnapshot(m.deps), /upstream application development identity/);
  assert.equal(m.calls.email, 0);
  assert.equal(m.calls.flags, 0);
});
test("6F.6A identity 26 correct development identities and safety controls pass", async () => {
  const m = isolationMocks();
  assert.equal(evaluateDevelopmentGatewaySafety(await loadAuthoritativeDevelopmentSafetySnapshot(m.deps)).ok, true);
});
test("6F.6A identity 27 disabled launch flags cannot compensate for invalid database identity", async () => {
  const m = isolationMocks({ env: { ...FIXTURE_ENV, DATABASE_URL: "postgresql://db.example.invalid/heliumdb" } });
  assert.equal(evaluateDevelopmentGatewaySafety(await loadAuthoritativeDevelopmentSafetySnapshot(m.deps)).ok, false);
  assert.equal(m.calls.database, 0);
  assert.equal(m.calls.flags, 0);
});
test("6F.6A identity 28 missing safety snapshot verification fields fail closed", () => {
  for (const key of Object.keys(makeValidSafetySnapshot()) as Array<keyof DevelopmentSafetySnapshot>) {
    if (key === "replitDeployment") continue; // undefined explicitly means non-deployment
    const snapshot: Partial<DevelopmentSafetySnapshot> = makeValidSafetySnapshot();
    delete snapshot[key];
    assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, false, `Missing ${key} must fail`);
  }
});

async function expectRejectedBeforeBind(m: ReturnType<typeof isolationMocks>) {
  await assert.rejects(() => startResendWebhookTunnel({
    argv: [MANUAL_ACTIVATION_FLAG],
    gatewayPort: 0,
    safetyDeps: m.deps,
    registerSignalHandlers: false,
    spawnTunnel: () => { m.calls.child++; return new MockTunnelChild(); },
  }));
  assert.equal(m.stages.includes("bind_gateway"), false);
  assert.equal(m.calls.child, 0);
}
test("6F.6A order 29 invalid static DB target causes zero connections and zero binds", async () => {
  const m = isolationMocks({ env: { ...FIXTURE_ENV, DATABASE_URL: "postgresql://db.example.invalid/heliumdb" } });
  await expectRejectedBeforeBind(m);
  assert.equal(m.calls.database, 0);
});
test("6F.6A order 30 invalid development environment causes zero connections", async () => {
  const m = isolationMocks({ env: { ...FIXTURE_ENV, NODE_ENV: "production" } });
  await expectRejectedBeforeBind(m);
  assert.equal(m.calls.database, 0);
});
test("6F.6A order 31 failed connected database identity prevents bind and spawn", async () => {
  await expectRejectedBeforeBind(isolationMocks({
    verifyConnectedDatabase: async () => ({ currentDatabase: "other", launchFlagsAllFalse: true }),
  }));
});
test("6F.6A order 32 failed upstream verification prevents bind and spawn", async () => {
  await expectRejectedBeforeBind(isolationMocks({
    verifyUpstreamApplication: async () => ({ reachable: true, publicRegistrationOpen: false, upstreamDatabaseVerified: false }),
  }));
});
test("6F.6A order 33 failed commercial safety verification prevents bind and spawn", async () => {
  await expectRejectedBeforeBind(isolationMocks({ verifyCommercialLaunchState: async () => false }));
});
test("6F.6A order 34 any failed safety gate prevents cloudflared creation", async () => {
  for (const change of [{ deliveryMode: "test_allowlist" }, { productionDeliveryLocked: false }, { webhookSecretConfigured: false }]) {
    const m = isolationMocks({
      readEmailConfig: async () => ({
        isDevelopmentEnv: true, deliveryMode: "suppressed", productionDeliveryLocked: true, webhookSecretConfigured: true, ...change,
      }),
    });
    await expectRejectedBeforeBind(m);
    assert.equal(m.calls.flags, 0);
  }
});
test("6F.6A order 35 successful mocked startup follows required sequence", async () => {
  const m = isolationMocks();
  const child = new MockTunnelChild();
  const handle = await startResendWebhookTunnel({
    argv: [MANUAL_ACTIVATION_FLAG], gatewayPort: 0, safetyDeps: m.deps, registerSignalHandlers: false,
    spawnTunnel: () => { m.calls.child++; return child; },
  });
  try {
    assert.deepEqual(m.stages, [
      "validate_manual_activation", "validate_env_and_workspace", "validate_static_database_target",
      "verify_connected_database", "verify_upstream_application", "verify_email_safety",
      "verify_commercial_launch_flags", "validate_fixed_addresses", "bind_gateway", "spawn_cloudflared",
    ]);
    assert.equal(m.calls.child, 1);
  } finally { await handle.shutdown("fixture_complete"); }
});
test("6F.6A order 36 local lifecycle verification never spawns real cloudflared", async () => {
  const m = isolationMocks();
  const handle = await startResendWebhookTunnel({
    argv: [LOCAL_LIFECYCLE_CHECK_FLAG], gatewayPort: 0, safetyDeps: m.deps, registerSignalHandlers: false,
    spawnTunnel: () => { throw new Error("Local-only mode must not invoke any child factory"); },
  });
  await handle.shutdown("local_fixture_complete");
  assert.equal(handle.child, null);
  assert.equal(m.stages.includes("spawn_cloudflared"), false);
});
test("6F.6A order 37 mocked safety verification uses only injected DB and identity clients", async () => {
  const m = isolationMocks();
  const snapshot = await loadAuthoritativeDevelopmentSafetySnapshot(m.deps);
  assert.equal(evaluateDevelopmentGatewaySafety(snapshot).ok, true);
  assert.deepEqual(m.calls, { database: 1, upstream: 1, flags: 1, email: 1, child: 0 });
});

// ============================================================================
// Category 2: Body and Header Integrity (Tests 14–29)
// ============================================================================
test("Body & header integrity (14-29): byte-for-byte raw body, UTF-8, multi-sig preserved; duplicate/missing Svix, cookies/auth/forwarding stripped; 100,000B exact limit & zero upstream on reject", async () => {
  await withGateway({}, async ({ gatewayPort, calls }) => {
    const base = `http://127.0.0.1:${gatewayPort}`;

    // 14–18, 21–22, 29: Raw bytes, whitespace, non-ASCII UTF-8, all 3 Svix headers,
    // legitimate multi-signature header, stripped Cookie/Authorization/X-Forwarded-*, exact Content-Length
    const exactFormattedBody =
      '{\n  "type":   "email.delivered",\n  "note": "caf\u00e9 \u2603 \u65e5\u672c\u8a9e \ud83d\ude80",\n  "spaces":  [ 1,  2,   3 ]\n}\n';
    const expectedBytes = Buffer.from(exactFormattedBody, "utf8");
    const multiSig = "v1,primarySigToken== v1,secondaryRotatedSigToken==";

    const r1 = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "svix-id": "msg_exact_preserve_001",
        "svix-timestamp": "1797345123",
        "svix-signature": multiSig,
        cookie: "session=secret_cookie_value",
        authorization: "Bearer secret_bearer_token",
        "x-forwarded-for": "203.0.113.99",
        "x-forwarded-host": "evil.example.com",
        "x-forwarded-proto": "http",
        forwarded: "for=203.0.113.99",
        "x-custom-arbitrary": "should-be-stripped",
      },
      body: expectedBytes,
    });
    assert.equal(r1.status, 200);
    assert.equal(calls.length, 1);

    const captured = calls[0];
    assert.equal(Buffer.compare(captured.rawBody, expectedBytes), 0, "Raw UTF-8 & whitespace bytes must arrive byte-for-byte unchanged");
    assert.equal(captured.headers["svix-id"], "msg_exact_preserve_001");
    assert.equal(captured.headers["svix-timestamp"], "1797345123");
    assert.equal(captured.headers["svix-signature"], multiSig);
    assert.equal(captured.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(captured.headers["content-length"], String(expectedBytes.length));
    assert.equal(captured.headers["cookie"], undefined);
    assert.equal(captured.headers["authorization"], undefined);
    assert.equal(captured.headers["x-forwarded-for"], undefined);
    assert.equal(captured.headers["x-forwarded-host"], undefined);
    assert.equal(captured.headers["x-forwarded-proto"], undefined);
    assert.equal(captured.headers["forwarded"], undefined);
    assert.equal(captured.headers["x-custom-arbitrary"], undefined);

    const callsBeforeRejections = calls.length;

    // 19. Duplicate Svix authentication headers rejected (raw HTTP so headers are not merged)
    for (const dupHeader of ["svix-id", "svix-timestamp", "svix-signature"]) {
      const rawDup = [
        `POST ${RESEND_WEBHOOK_PATH} HTTP/1.1`,
        `Host: 127.0.0.1:${gatewayPort}`,
        `Content-Type: application/json`,
        `svix-id: msg_dup_1`,
        `svix-timestamp: 1797345123`,
        `svix-signature: v1,sigA==`,
        `${dupHeader}: duplicate_value`,
        `Content-Length: 2`,
        `Connection: close`,
        ``,
        `{}`,
      ].join("\r\n");
      const dupResp = await sendRawHttp(gatewayPort, rawDup);
      assert.equal(dupResp.statusCode, 400, `Duplicate ${dupHeader} must be rejected with 400`);
    }

    // 20. Missing individual Svix headers rejected (401)
    for (const missingHeader of ["svix-id", "svix-timestamp", "svix-signature"] as const) {
      const hdrs: Record<string, string> = { ...VALID_SVIX_HEADERS };
      delete hdrs[missingHeader];
      const resp = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, { method: "POST", headers: hdrs, body: "{}" });
      assert.equal(resp.status, 401, `Missing ${missingHeader} must return 401`);
    }

    // 23. Unsupported content type rejected (415)
    const badCt = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
      method: "POST",
      headers: { ...VALID_SVIX_HEADERS, "content-type": "text/plain" },
      body: "plain",
    });
    assert.equal(badCt.status, 415);

    // 24. Unsupported content encoding rejected (415)
    const badEnc = await sendRawHttp(
      gatewayPort,
      [
        `POST ${RESEND_WEBHOOK_PATH} HTTP/1.1`,
        `Host: 127.0.0.1:${gatewayPort}`,
        `Content-Type: application/json`,
        `Content-Encoding: gzip`,
        `svix-id: msg_enc`,
        `svix-timestamp: 1797345123`,
        `svix-signature: v1,sig==`,
        `Content-Length: 2`,
        `Connection: close`,
        ``,
        `{}`,
      ].join("\r\n"),
    );
    assert.equal(badEnc.statusCode, 415);

    // 26. Body exceeding 100,000 bytes (declared Content-Length) rejected with 413
    const oversizedBuf = Buffer.alloc(RESEND_GATEWAY_MAX_BODY_BYTES + 1, "a");
    const overResp = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
      method: "POST",
      headers: VALID_SVIX_HEADERS,
      body: oversizedBuf,
    });
    assert.equal(overResp.status, 413);

    // 27. Oversized chunked body (no Content-Length) rejected with 413
    const chunkPayload = "b".repeat(55_000);
    const chunkHex = chunkPayload.length.toString(16);
    const chunkedReq = [
      `POST ${RESEND_WEBHOOK_PATH} HTTP/1.1`,
      `Host: 127.0.0.1:${gatewayPort}`,
      `Content-Type: application/json`,
      `Transfer-Encoding: chunked`,
      `svix-id: msg_chunked_over`,
      `svix-timestamp: 1797345123`,
      `svix-signature: v1,sig==`,
      `Connection: close`,
      ``,
      `${chunkHex}\r\n${chunkPayload}\r\n${chunkHex}\r\n${chunkPayload}\r\n0\r\n\r\n`,
    ].join("\r\n");
    const chunkedResp = await sendRawHttp(gatewayPort, chunkedReq);
    assert.equal(chunkedResp.statusCode, 413);

    // 28. Incomplete / aborted request produces ZERO upstream calls
    await new Promise<void>((resolve) => {
      const sock = netConnect({ host: "127.0.0.1", port: gatewayPort }, () => {
        sock.write(
          [
            `POST ${RESEND_WEBHOOK_PATH} HTTP/1.1`,
            `Host: 127.0.0.1:${gatewayPort}`,
            `Content-Type: application/json`,
            `svix-id: msg_aborted`,
            `svix-timestamp: 1797345123`,
            `svix-signature: v1,sig==`,
            `Content-Length: 500`,
            ``,
            `{"partial":`,
          ].join("\r\n"),
        );
        setTimeout(() => {
          sock.destroy();
          setTimeout(resolve, 40);
        }, 25);
      });
    });

    assert.equal(calls.length, callsBeforeRejections, "All rejected/oversized/aborted requests must produce 0 upstream calls");

    // 25. Body of EXACTLY 100,000 bytes is accepted for forwarding
    const exactLimitBody = Buffer.from(`{"p":"${"x".repeat(RESEND_GATEWAY_MAX_BODY_BYTES - 8)}"}`, "utf8");
    assert.equal(exactLimitBody.length, RESEND_GATEWAY_MAX_BODY_BYTES);
    const exactResp = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
      method: "POST",
      headers: VALID_SVIX_HEADERS,
      body: exactLimitBody,
    });
    assert.equal(exactResp.status, 200);
    assert.equal(calls.length, callsBeforeRejections + 1);
    assert.equal(calls[calls.length - 1].rawBody.length, RESEND_GATEWAY_MAX_BODY_BYTES);
  });
});

// ============================================================================
// Category 3: Failure and Resource Protection (Tests 30–40)
// ============================================================================
test("Failure & resource protection (30-40): status propagation, 3xx->502, connection error->502, timeout->504, no retries, rate limit, concurrency, excessive headers", async () => {
  // 30–33, 40: Upstream status propagation & 3xx redirect mapping to 502 (never manufacturing 200)
  let nextStatus = 200;
  await withGateway(
    {
      upstreamHandler: (_req, _body, res) => {
        const hdrs: Record<string, string> = { "content-type": "application/json" };
        if (nextStatus >= 300 && nextStatus < 400) {
          hdrs.location = "https://redirect.example.invalid/login";
        }
        res.writeHead(nextStatus, hdrs);
        res.end(JSON.stringify({ upstreamStatus: nextStatus }));
      },
    },
    async ({ gatewayPort, calls }) => {
      const base = `http://127.0.0.1:${gatewayPort}`;

      for (const status of [200, 400, 401, 413, 415, 503]) {
        nextStatus = status;
        const r = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
          method: "POST",
          headers: VALID_SVIX_HEADERS,
          body: "{}",
        });
        assert.equal(r.status, status, `Expected propagated status ${status}`);
      }

      // 32–33: 307 and other redirects mapped to 502 with NO Location header leaked
      for (const redirectStatus of [301, 302, 307, 308]) {
        nextStatus = redirectStatus;
        const r = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
          method: "POST",
          headers: VALID_SVIX_HEADERS,
          body: "{}",
          redirect: "manual",
        });
        assert.equal(r.status, 502, `Upstream ${redirectStatus} must map to 502`);
        assert.equal(r.headers.get("location"), null, "Redirect Location must not be forwarded");
      }

      assert.equal(calls.length, 10, "Gateway must never automatically retry upstream POST requests");
    },
  );

  // 34 & 36 & 40: Upstream connection failure returns 502 (never 200, no retry)
  const deadServer = createServer();
  const closedPort = await listenLoopback(deadServer);
  await closeServer(deadServer);
  const deadGateway = createResendWebhookGateway({ targetPort: closedPort });
  const deadGatewayPort = await listenLoopback(deadGateway);
  try {
    const connFailResp = await fetch(`http://127.0.0.1:${deadGatewayPort}${RESEND_WEBHOOK_PATH}`, {
      method: "POST",
      headers: VALID_SVIX_HEADERS,
      body: "{}",
    });
    assert.equal(connFailResp.status, 502);
  } finally {
    await closeServer(deadGateway);
  }

  // 35 & 36: Upstream timeout returns 504 with exactly 1 upstream attempt (no retry)
  let pendingUpstreamRes: ServerResponse | null = null;
  await withGateway(
    {
      gatewayOptions: { upstreamTimeoutMs: 120 },
      upstreamHandler: (_req, _body, res) => {
        pendingUpstreamRes = res; // intentionally stall
      },
    },
    async ({ gatewayPort, calls }) => {
      const r = await fetch(`http://127.0.0.1:${gatewayPort}${RESEND_WEBHOOK_PATH}`, {
        method: "POST",
        headers: VALID_SVIX_HEADERS,
        body: "{}",
      });
      assert.equal(r.status, 504);
      assert.equal(calls.length, 1, "Timed-out upstream POST must not be retried");
      pendingUpstreamRes?.end();
    },
  );

  // 37: Rate-limit enforcement (independent of client X-Forwarded-For headers)
  await withGateway(
    { gatewayOptions: { rateLimitMax: 3, rateLimitWindowMs: 60_000 } },
    async ({ gatewayPort, calls }) => {
      const base = `http://127.0.0.1:${gatewayPort}`;
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
          method: "POST",
          headers: { ...VALID_SVIX_HEADERS, "x-forwarded-for": `198.51.100.${i + 1}` },
          body: "{}",
        });
        assert.equal(r.status, 200);
      }
      const limited = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { ...VALID_SVIX_HEADERS, "x-forwarded-for": "198.51.100.99" },
        body: "{}",
      });
      assert.equal(limited.status, 429);
      assert.equal(calls.length, 3);
    },
  );

  // 38: Concurrent-request limit works (returns 503 when exceeded)
  const releaseCallbacks: Array<() => void> = [];
  await withGateway(
    {
      gatewayOptions: { maxConcurrentBuffered: 2, maxConcurrentUpstream: 2 },
      upstreamHandler: (_req, _body, res) => {
        releaseCallbacks.push(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      },
    },
    async ({ gatewayPort }) => {
      const base = `http://127.0.0.1:${gatewayPort}`;
      const p1 = fetch(`${base}${RESEND_WEBHOOK_PATH}`, { method: "POST", headers: VALID_SVIX_HEADERS, body: "{}" });
      const p2 = fetch(`${base}${RESEND_WEBHOOK_PATH}`, { method: "POST", headers: VALID_SVIX_HEADERS, body: "{}" });
      // Wait briefly until both requests are held in flight
      await new Promise((r) => setTimeout(r, 40));
      const p3 = await fetch(`${base}${RESEND_WEBHOOK_PATH}`, { method: "POST", headers: VALID_SVIX_HEADERS, body: "{}" });
      assert.equal(p3.status, 503, "Third concurrent request above limit 2 must be rejected with 503");
      for (const fn of releaseCallbacks) fn();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
    },
  );

  // 39: Excessive headers are rejected safely (431 Request Header Fields Too Large)
  await withGateway({ gatewayOptions: { maxHeaderBytes: 4096 } }, async ({ gatewayPort, calls }) => {
    const hugeHeaderReq = [
      `POST ${RESEND_WEBHOOK_PATH} HTTP/1.1`,
      `Host: 127.0.0.1:${gatewayPort}`,
      `Content-Type: application/json`,
      `svix-id: msg_huge`,
      `svix-timestamp: 1797345123`,
      `svix-signature: v1,sig==`,
      `X-Oversized-Padding: ${"A".repeat(6000)}`,
      `Content-Length: 2`,
      `Connection: close`,
      ``,
      `{}`,
    ].join("\r\n");
    const resp = await sendRawHttp(gatewayPort, hugeHeaderReq);
    assert.equal(resp.statusCode, 431);
    assert.equal(calls.length, 0);
  });
});

// ============================================================================
// Category 4: Environment and Lifecycle Controls (Tests 41–50)
// ============================================================================
test("Environment & lifecycle controls (41-50): prod/unsafe guard, loopback-only bind, port collision, manual activation, lifetime timer, child/gateway cross-shutdown, port release, no real cloudflared", async () => {
  // 41. Production-mode startup is rejected
  const prodCheck = evaluateDevelopmentGatewaySafety(makeValidSafetySnapshot({ nodeEnv: "production", isDevelopmentEnv: false }));
  assert.equal(prodCheck.ok, false);
  const deployCheck = evaluateDevelopmentGatewaySafety(makeValidSafetySnapshot({ replitDeployment: "1" }));
  assert.equal(deployCheck.ok, false);

  // 42. Missing or invalid development safety state prevents operational activation
  const unsafeCases: Array<Partial<DevelopmentSafetySnapshot>> = [
    { deliveryMode: "test_allowlist" },
    { productionDeliveryLocked: false },
    { webhookSecretConfigured: false },
    { developmentDatabaseTargetVerified: false },
    { launchFlagsAllFalse: false },
    { localAppReachable: false },
    { localAppPublicRegistrationOpen: true },
  ];
  for (const overrides of unsafeCases) {
    await assert.rejects(
      () =>
        startResendWebhookTunnel({
          argv: [MANUAL_ACTIVATION_FLAG],
          gatewayPort: 0,
          registerSignalHandlers: false,
          loadSafetySnapshot: async () => makeValidSafetySnapshot(overrides),
          spawnTunnel: () => {
            throw new Error("Must never spawn tunnel when safety guard fails");
          },
        }),
      /Development isolation guard rejected startup/,
    );
  }

  // 45. Manual activation requirement is enforced
  await assert.rejects(
    () =>
      startResendWebhookTunnel({
        argv: [],
        gatewayPort: 0,
        registerSignalHandlers: false,
        loadSafetySnapshot: async () => makeValidSafetySnapshot(),
        spawnTunnel: () => {
          throw new Error("Must never spawn without manual activation flag");
        },
      }),
    /Manual activation required/,
  );

  // 43 & 49 & 50. Listener binds exclusively to loopback 127.0.0.1, local-only mode does NOT spawn cloudflared, and shutdown releases port
  let spawnCount = 0;
  const localHandle = await startResendWebhookTunnel({
    argv: [LOCAL_LIFECYCLE_CHECK_FLAG],
    gatewayPort: 0,
    maxLifetimeMs: 60_000,
    registerSignalHandlers: false,
    loadSafetySnapshot: async () => makeValidSafetySnapshot(),
    spawnTunnel: () => {
      spawnCount += 1;
      return new MockTunnelChild();
    },
  });
  const boundAddr = localHandle.server.address();
  assert.ok(boundAddr && typeof boundAddr !== "string");
  assert.equal(boundAddr.address, RESEND_GATEWAY_HOST, "Must bind exclusively to 127.0.0.1");
  assert.equal(spawnCount, 0, "Local lifecycle mode must never spawn cloudflared");
  const releasedPort = localHandle.port;

  // 44. Port collision causes safe startup failure (without spawning child)
  await assert.rejects(
    () =>
      startResendWebhookTunnel({
        argv: [MANUAL_ACTIVATION_FLAG],
        gatewayPort: releasedPort,
        registerSignalHandlers: false,
        loadSafetySnapshot: async () => makeValidSafetySnapshot(),
        spawnTunnel: () => {
          spawnCount += 1;
          return new MockTunnelChild();
        },
      }),
    (err: any) => err?.code === "EADDRINUSE",
  );
  assert.equal(spawnCount, 0, "Port collision must fail closed before spawning tunnel");

  await localHandle.shutdown("test_complete");
  await localHandle.done;
  assert.equal(localHandle.server.listening, false, "Shutdown must close gateway listener");

  // Confirm port was released by rebinding briefly
  const rebindCheck = createServer();
  await new Promise<void>((resolve, reject) => {
    rebindCheck.once("error", reject);
    rebindCheck.listen(releasedPort, "127.0.0.1", () => resolve());
  });
  await closeServer(rebindCheck);

  // 46 & 50. Maximum lifetime timer triggers shutdown using accelerated test lifetime & fixed cloudflared args
  let capturedCmd = "";
  let capturedArgs: readonly string[] = [];
  const mockChildForTimer = new MockTunnelChild(false); // test SIGTERM -> SIGKILL escalation too!
  const timerHandle = await startResendWebhookTunnel({
    argv: [MANUAL_ACTIVATION_FLAG],
    gatewayPort: 0,
    maxLifetimeMs: 80,
    childGraceMs: 40,
    registerSignalHandlers: false,
    loadSafetySnapshot: async () => makeValidSafetySnapshot(),
    spawnTunnel: (cmd, args) => {
      capturedCmd = cmd;
      capturedArgs = args;
      return mockChildForTimer;
    },
  });
  const timerResult = await timerHandle.done;
  assert.equal(timerResult.reason, "max_lifetime_expired");
  assert.equal(capturedCmd, "cloudflared");
  assert.deepEqual(capturedArgs, buildCloudflaredArgs(timerHandle.port));
  assert.deepEqual(mockChildForTimer.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(timerHandle.server.listening, false);

  // 47. Simulated child-process failure shuts down the gateway
  const failingChild = new MockTunnelChild();
  const childFailHandle = await startResendWebhookTunnel({
    argv: [MANUAL_ACTIVATION_FLAG],
    gatewayPort: 0,
    maxLifetimeMs: 60_000,
    registerSignalHandlers: false,
    loadSafetySnapshot: async () => makeValidSafetySnapshot(),
    spawnTunnel: () => failingChild,
  });
  failingChild.exitCode = 1;
  failingChild.emit("exit", 1, null);
  const childFailResult = await childFailHandle.done;
  assert.equal(childFailResult.reason, "child_exit");
  assert.equal(childFailResult.exitCode, 1);
  assert.equal(childFailHandle.server.listening, false);

  // 48. Simulated gateway failure terminates the child process
  const childForGwFailure = new MockTunnelChild(true);
  const gwFailHandle = await startResendWebhookTunnel({
    argv: [MANUAL_ACTIVATION_FLAG],
    gatewayPort: 0,
    maxLifetimeMs: 60_000,
    registerSignalHandlers: false,
    loadSafetySnapshot: async () => makeValidSafetySnapshot(),
    spawnTunnel: () => childForGwFailure,
  });
  gwFailHandle.server.emit("error", new Error("simulated gateway failure"));
  const gwFailResult = await gwFailHandle.done;
  assert.equal(gwFailResult.reason, "gateway_error");
  assert.equal(gwFailResult.exitCode, 1);
  assert.equal(childForGwFailure.killed, true);
  assert.equal(gwFailHandle.server.listening, false);
});
