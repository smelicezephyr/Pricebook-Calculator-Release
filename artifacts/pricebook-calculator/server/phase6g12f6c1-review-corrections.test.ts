import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { attachWorkspace } from "./workspaceAuth";
import { resolveDeliveryEnvironment } from "./deliveryEnvironment";
import { requestErrorHandler } from "./requestErrors";
import { registerNotificationPreferenceRoutes } from "./notificationPreferences";
import { resolvePushRecipients, sendWorkspaceInvitationEmail } from "./email";
import { publicInquiryBodyMiddleware, resolveInquiryEnvironment } from "./salesInquiries";
import {
  interpretProviderResponse, providerSendPermitted, resolveEmailConfig, resolveWebhookEnvironment,
  retryReservedNotification, scheduleNotification, setEmailTransportForTests, type EmailTransport,
} from "./notificationService";

const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
const COMPLETED = "bulk_repricing_completed";
const FAILED = "bulk_repricing_failed";

async function listen(app: express.Express) {
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function captureLogs(run: () => Promise<void>) {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((m) => console[m]);
  methods.forEach((m) => { console[m] = (...args: unknown[]) => { lines.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")); }; });
  try { await run(); } finally { methods.forEach((m, i) => { console[m] = originals[i]; }); }
  return lines.join("\n");
}

async function withEnv(values: Record<string, string | undefined>, run: () => unknown) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(entries)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(values);
  try { await run(); } finally { apply(saved); setEmailTransportForTests(null); }
}

async function makeUser(name: string) {
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (name, email, clerk_user_id, role, email_notifications) VALUES ($1, $2, $3, 'user', TRUE) RETURNING id, name, email`,
    [name, `${name}-${randomUUID().slice(0, 8)}@example.invalid`, `user_${randomUUID().replaceAll("-", "")}`],
  );
  return u as { id: number; name: string; email: string };
}

async function makeWorkspace(name: string, ownerId: number) {
  const { rows: [w] } = await pool.query("INSERT INTO workspaces (owner_user_id, name) VALUES ($1, $2) RETURNING id", [ownerId, name]);
  await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [w.id, ownerId]);
  const { rows: [t] } = await pool.query(
    `INSERT INTO tenants (workspace_id, name, tenant_id, client_id, client_secret) VALUES ($1, $2, '1', 'synthetic', 'synthetic') RETURNING id`,
    [w.id, `${name} tenant`],
  );
  return { id: w.id as number, tenantId: t.id as number };
}

const recipients = async (w: { id: number; tenantId: number }, category: typeof COMPLETED | typeof FAILED = COMPLETED) =>
  (await resolvePushRecipients({ workspaceId: w.id, tenantId: w.tenantId, category })).map((r) => r.id);

test("preferences are read and written per workspace from the server session only", async () => {
  await initializeBillingFoundation();
  const admin = await makeUser("twoworkspaces");
  const outsider = await makeUser("outsider");
  const a = await makeWorkspace("Alpha", (await makeUser("ownera")).id);
  const b = await makeWorkspace("Bravo", (await makeUser("ownerb")).id);
  for (const w of [a, b]) await pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [w.id, admin.id]);

  let current = { user: admin, workspaceId: a.id };
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => true;
    req.user = { ...current.user, appStatus: "active" };
    req.session = { activeWorkspaceId: current.workspaceId };
    next();
  });
  app.use("/api", attachWorkspace);
  registerNotificationPreferenceRoutes(app);
  const server = await listen(app);
  const get = async () => {
    const res = await fetch(`${server.base}/api/notifications/preferences`);
    const body: any = await res.json();
    return { status: res.status, body, on: (c: string) => body.preferences?.find((p: any) => p.category === c)?.enabled };
  };
  const put = async (body: object) => (await fetch(`${server.base}/api/notifications/preferences`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedWorkspaceId: current.workspaceId, ...body }) })).status;
  const use = (workspaceId: number, user = admin) => { current = { user, workspaceId }; };

  try {
    // The old account switch and a legacy enabled row without a workspace turn nothing on.
    await pool.query("INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES (NULL, $1, $2, TRUE)", [admin.id, COMPLETED]);
    for (const w of [a, b]) {
      use(w.id);
      assert.equal((await get()).on(COMPLETED), false);
      assert.deepEqual(await recipients(w), []);
    }

    use(a.id);
    for (let i = 0; i < 3; i++) assert.equal(await put({ category: COMPLETED, enabled: true }), 200);
    const rows = async () => (await pool.query("SELECT workspace_id, enabled FROM notification_preferences WHERE user_id = $1 AND workspace_id IS NOT NULL ORDER BY workspace_id", [admin.id])).rows;
    assert.deepEqual(await rows(), [{ workspace_id: a.id, enabled: true }]);
    const inA = await get();
    assert.equal(inA.body.workspaceId, a.id);
    assert.equal(inA.on(COMPLETED), true);
    assert.equal(inA.on(FAILED), false, "categories are independent");
    assert.deepEqual(await recipients(a), [admin.id]);
    assert.deepEqual(await recipients(b), []);

    // B has its own choice, and turning B off leaves A on.
    use(b.id);
    assert.equal((await get()).on(COMPLETED), false);
    assert.equal(await put({ category: COMPLETED, enabled: true }), 200);
    assert.equal(await put({ category: COMPLETED, enabled: false }), 200);
    assert.deepEqual(await recipients(b), []);
    assert.deepEqual(await recipients(a), [admin.id]);

    // A client cannot name the workspace.
    assert.equal(await put({ category: COMPLETED, enabled: true, workspaceId: a.id }), 400);
    assert.deepEqual(await recipients(b), []);
    // A tenant from the other workspace resolves to nobody.
    assert.deepEqual(await recipients({ id: a.id, tenantId: b.tenantId }), []);

    // Duplicate legacy rows: any opt-out wins, the UI says so, and saving cannot override it.
    await pool.query("INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES (NULL, $1, $2, FALSE)", [admin.id, COMPLETED]);
    await pool.query("INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES (NULL, $1, $2, TRUE)", [admin.id, COMPLETED]);
    use(a.id);
    const blocked = await get();
    assert.equal(blocked.on(COMPLETED), false);
    assert.equal(blocked.body.preferences.find((p: any) => p.category === COMPLETED).accountOptOut, true);
    assert.equal(await put({ category: COMPLETED, enabled: true }), 409);
    assert.deepEqual(await recipients(a), []);
    assert.equal(await put({ category: FAILED, enabled: true }), 200);
    assert.deepEqual(await recipients(a, FAILED), [admin.id]);

    // Not a member, then revoked, then suspended.
    use(a.id, outsider);
    assert.equal((await get()).status, 403);
    await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [a.id, admin.id]);
    use(a.id);
    assert.equal((await get()).status, 403);
    assert.equal(await put({ category: FAILED, enabled: true }), 403);
    assert.deepEqual(await recipients(a, FAILED), []);
    await pool.query("UPDATE users SET app_status = 'suspended' WHERE id = $1", [admin.id]);
    use(b.id);
    assert.equal((await get()).status, 403);
    assert.deepEqual(await recipients(b, FAILED), []);
  } finally {
    await server.close();
  }
  const index = read("server/index.ts");
  assert.ok(index.indexOf("registerNotificationPreferenceRoutes(app);") > index.indexOf('app.use("/api", attachWorkspace);'));
  assert.doesNotMatch(read("server/notificationService.ts"), /\/api\/notifications\/preferences/);
  assert.doesNotMatch(read("server/routes.ts"), /users\/me\/email-notifications/);
});

test("malformed and failing requests leak nothing into logs or responses", async () => {
  const marker = (label: string) => `MARK${label}${randomUUID().replaceAll("-", "")}`;
  const token = marker("token"), email = `${marker("mail")}@example.invalid`, secret = marker("secret");
  const app = express();
  app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
  app.use(express.json({ limit: "2kb" }));
  app.use(express.urlencoded({ extended: false, parameterLimit: 2 }));
  app.post("/api/echo", (_req, res) => res.json({ ok: true }));
  app.post("/api/boom/:id", () => { throw Object.assign(new Error(`duplicate ${email} ${secret}`), { code: "23505", detail: secret }); });
  app.post("/api/upstream", () => { throw Object.assign(new Error(`upstream said ${secret}`), { status: 422, code: secret.toLowerCase() }); });
  app.use(requestErrorHandler);
  const server = await listen(app);
  const bodies: string[] = [];
  const send = async (url: string, body: string, type = "application/json") => {
    const res = await fetch(server.base + url, { method: "POST", headers: { "Content-Type": type }, body });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, body: JSON.parse(text) };
  };
  try {
    const logs = await captureLogs(async () => {
      for (const malformed of [`{"token":"${token}","email":"${email}",${secret}`, `${secret}`, `{"password":"${secret}"`, `"${email}`]) {
        const res = await send("/api/echo", malformed);
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "invalid_json");
        assert.match(res.body.reference, /^[0-9a-f-]{36}$/);
      }
      assert.equal((await send("/api/public/inquiries", `{"businessEmail":"${email}",`)).status, 400);
      assert.equal((await send("/api/echo", JSON.stringify({ secret, filler: "x".repeat(4000) }))).status, 413);
      assert.equal((await send("/api/echo", `{"a":"${secret}"}`, "application/json; charset=klingon")).status, 415);
      assert.equal((await send("/api/echo", `a=${secret}&b=1&c=2`, "application/x-www-form-urlencoded")).status, 413);
      const failed = await send(`/api/boom/${token}`, "{}");
      assert.equal(failed.status, 500);
      assert.deepEqual(Object.keys(failed.body).sort(), ["code", "message", "reference"]);
      assert.equal((await send("/api/upstream", "{}")).status, 422);
    });
    assert.match(logs, /code=invalid_json/);
    assert.match(logs, /status=500 code=internal_error method=POST route=\/api\/boom\/:id error=Error errorCode=23505/);
    for (const value of [token, email, secret, secret.toLowerCase()]) {
      assert.equal(logs.includes(value), false, "log leak");
      assert.equal(bodies.join().includes(value), false, "response leak");
    }
  } finally {
    await server.close();
  }
});

const deliveryEnv = (NODE_ENV: string | undefined, REPLIT_DEPLOYMENT: string | undefined) => ({ NODE_ENV, REPLIT_DEPLOYMENT });
const MATRIX: Array<[string | undefined, string | undefined, string]> = [
  ["development", undefined, "development"], ["development", "", "development"], ["development", "0", "development"], ["development", "false", "development"],
  ["test", undefined, "test"],
  ["production", undefined, "production"], ["production", "1", "production"],
  ["development", "1", "production"], ["test", "true", "production"], ["development", "yes", "production"],
  [undefined, "1", "production"], ["staging", "1", "production"],
  [undefined, undefined, "unresolved"], ["", undefined, "unresolved"], ["Development", undefined, "unresolved"],
  [" development", undefined, "unresolved"], ["PRODUCTION", undefined, "unresolved"], ["staging", "0", "unresolved"],
];

test("delivery eligibility fails closed, including against test overrides and retries", async () => {
  await initializeBillingFoundation();
  await pool.query("DELETE FROM notification_outbox");
  const recipient = "matrix@example.invalid";
  const base = { EMAIL_DELIVERY_MODE: "test_allowlist", EMAIL_TEST_RECIPIENT_ALLOWLIST: recipient };
  let deferredId = 0;
  await withEnv(base, async () => {
    setEmailTransportForTests({ async send() { return { ok: false, status: 429, errorClass: "rate_limited", retryable: true }; } });
    deferredId = (await scheduleNotification({ businessEventKey: "matrix:deferred", notificationType: "connectivity_test", recipientEmail: recipient, templateData: {} })).outboxId;
  });
  for (const [node, deployment, expected] of MATRIX) {
    const label = `${node}/${deployment}`;
    const eligible = expected === "development" || expected === "test";
    assert.equal(resolveDeliveryEnvironment(deliveryEnv(node, deployment)), expected, label);
    await withEnv({ ...base, ...deliveryEnv(node, deployment) }, async () => {
      assert.equal(resolveEmailConfig().isDevelopmentEnv, eligible, label);
      assert.equal(providerSendPermitted(recipient), eligible, label);
      if (eligible) return;
      assert.equal(resolveEmailConfig().deliveryMode, "suppressed", label);
      let calls = 0;
      setEmailTransportForTests({ async send() { calls++; return { ok: true, status: 200, messageId: "never" }; } });
      const forced = await scheduleNotification({
        businessEventKey: `matrix:${label}`, notificationType: "connectivity_test", recipientEmail: recipient, templateData: {},
        overrideModeForTest: "test_allowlist", environmentScopeForTest: "matrix-scope",
      });
      assert.equal(forced.state, "suppressed", label);
      assert.equal((await retryReservedNotification({ outboxId: deferredId, recipientEmail: recipient, templateData: {} })).errorClass, "delivery_not_permitted", label);
      assert.equal(calls, 0, label);
    });
  }
  // Without a configured test mode or allowlisted recipient, the provider is never permitted.
  await withEnv({ ...base, EMAIL_DELIVERY_MODE: "suppressed" }, () => assert.equal(providerSendPermitted(recipient), false));
  await withEnv(base, async () => {
    assert.equal(providerSendPermitted("other@example.invalid"), false);
    assert.equal((await retryReservedNotification({ outboxId: deferredId, recipientEmail: "other@example.invalid", templateData: {} })).errorClass, "recipient_mismatch");
  });
  // Webhook and inquiry resolution still report production for a production runtime.
  await withEnv(deliveryEnv("production", "1"), () => assert.equal(resolveWebhookEnvironment(), "production"));
  await withEnv(deliveryEnv("development", "1"), () => assert.equal(resolveWebhookEnvironment(), "production"));
  await withEnv(deliveryEnv("development", undefined), () => assert.equal(resolveWebhookEnvironment(), "development"));
  await withEnv(deliveryEnv("staging", undefined), () => assert.throws(() => resolveWebhookEnvironment()));
  assert.equal(resolveInquiryEnvironment(deliveryEnv("development", "1")), "production");
  assert.equal(resolveInquiryEnvironment(deliveryEnv("production", undefined)), "production");
});

test("a successful response without a usable message id is never treated as accepted", async () => {
  const respond = (status: number, body: string) => interpretProviderResponse(new Response(body, { status }));
  assert.deepEqual(await respond(200, '{"id":"49a3999c-0ce1-4ea6-ab68-afcd6dc2e794"}'), { ok: true, status: 200, messageId: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
  for (const body of ["{}", "null", "not json", "", '{"id":""}', '{"id":42}', '{"id":null}', '{"id":"has space"}', `{"id":"${"x".repeat(200)}"}`]) {
    assert.deepEqual(await respond(200, body), { ok: false, status: 200, errorClass: "unconfirmed_provider_response", retryable: false }, body);
  }
  assert.equal((await respond(422, "{}")).errorClass, "provider_4xx_422");
  assert.doesNotMatch(read("server/notificationService.ts"), /resend_\$\{/);
});

test("unconfirmed outcomes and save failures keep one reservation and are never resent", async () => {
  await initializeBillingFoundation();
  const recipient = "unconfirmed@example.invalid";
  const env = { EMAIL_DELIVERY_MODE: "test_allowlist", EMAIL_TEST_RECIPIENT_ALLOWLIST: recipient };
  const row = async (id: number) => (await pool.query("SELECT state, provider_message_id, last_error_class FROM notification_outbox WHERE id = $1", [id])).rows[0];
  const attempt = async (key: string, send: EmailTransport["send"], during?: () => () => void) => {
    await pool.query("DELETE FROM notification_outbox");
    let calls = 0;
    setEmailTransportForTests({ async send(p) { calls++; return send(p); } });
    const input = { businessEventKey: key, notificationType: "connectivity_test" as const, recipientEmail: recipient, templateData: {} };
    const restore = during?.();
    let first;
    try { first = await scheduleNotification(input); } finally { restore?.(); }
    const again = await scheduleNotification(input);
    assert.equal(again.duplicate, true);
    assert.equal((await retryReservedNotification({ outboxId: first.outboxId, recipientEmail: recipient, templateData: {} })).retried, false);
    assert.equal(calls, 1, key);
    return { first, stored: await row(first.outboxId) };
  };
  /** Makes the first `failures` writes of the provider outcome throw. */
  const breakSaves = (failures: number) => () => {
    const original = pool.query;
    let remaining = failures;
    (pool as any).query = (...args: any[]) => {
      if (remaining > 0 && String(args[0]).includes("provider_message_id = COALESCE")) { remaining--; return Promise.reject(new Error("synthetic save failure")); }
      return (original as any).apply(pool, args);
    };
    return () => { (pool as any).query = original; };
  };

  await withEnv(env, async () => {
    for (const [key, send] of [
      ["no-id", async () => ({ ok: true, status: 200 })],
      ["bad-id", async () => ({ ok: true, status: 200, messageId: "not an id" })],
      ["transport-threw", async () => { throw new Error("socket closed"); }],
    ] as Array<[string, EmailTransport["send"]]>) {
      const { first, stored } = await attempt(key, send);
      assert.equal(first.state, "reconciliation_required", key);
      assert.equal(first.providerMessageId, null);
      assert.equal(stored.state, "reconciliation_required");
      assert.equal(stored.provider_message_id, null);
    }

    const accepted = async () => ({ ok: true, status: 200, messageId: `msg-${randomUUID()}` });
    const once = await attempt("save-fails-once", accepted, breakSaves(1));
    assert.equal(once.first.state, "reconciliation_required");
    assert.equal(once.stored.state, "reconciliation_required");
    assert.equal(once.stored.provider_message_id, once.first.providerMessageId);
    assert.equal(once.stored.last_error_class, "persistence_failed_after_send");
    const twice = await attempt("save-fails-twice", accepted, breakSaves(2));
    assert.equal(twice.first.state, "reconciliation_required");
    assert.equal(twice.stored.state, "sending");

    await pool.query("DELETE FROM notification_outbox");
    setEmailTransportForTests({ async send() { return { ok: true, status: 200 }; } });
    const invitation = { id: 7, email: recipient, workspaceName: "Alpha", expiresAt: new Date(), acceptUrl: "https://pricebook-calc.com/accept-invitation#synthetic" };
    assert.equal(await sendWorkspaceInvitationEmail(invitation), "unconfirmed");
  });
});
