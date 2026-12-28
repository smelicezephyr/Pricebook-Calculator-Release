import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import { pricingMode } from "./billingEnvironment";
import { resolvePushRecipients, sendPushCompleteNotification, sendWorkspaceInvitationEmail } from "./email";
import { renderEmailTemplate } from "./emailTemplates";
import { setEmailTransportForTests, type EmailTransport } from "./notificationService";
import { registerWorkspaceTeam } from "./invitationRoutes";

type Sent = Parameters<EmailTransport["send"]>[0];
const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");

function capture(result: Awaited<ReturnType<EmailTransport["send"]>> | null = null, during?: (n: number) => Promise<void>) {
  const sent: Sent[] = [];
  setEmailTransportForTests({
    async send(params) {
      sent.push(params);
      await during?.(sent.length);
      return result ?? { ok: true, status: 200, messageId: `synthetic-${randomUUID()}` };
    },
  });
  return sent;
}

async function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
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

/** Everything written to the console while `run` executes. */
async function captureLogs(run: () => Promise<void>) {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((m) => console[m]);
  methods.forEach((m) => { console[m] = (...args: unknown[]) => { lines.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")); }; });
  try { await run(); } finally { methods.forEach((m, i) => { console[m] = originals[i]; }); }
  return lines.join("\n");
}

const outboxText = async () => (await pool.query("SELECT row_to_json(o)::text AS j FROM notification_outbox o")).rows.map((r) => r.j).join("\n");
const outboxCount = async () => (await pool.query("SELECT count(*)::int AS n FROM notification_outbox")).rows[0].n as number;
/** The development send budget is a lifetime count, so each scenario starts from an empty outbox. */
const clearOutbox = () => pool.query("DELETE FROM notification_outbox");

async function makeUser(name: string, extra: { status?: string; platformRole?: string; role?: string } = {}) {
  const email = `${name}-${randomUUID().slice(0, 8)}@example.invalid`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (name, email, clerk_user_id, role, app_status, platform_role, email_notifications)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, email`,
    [name, email, `user_${randomUUID().replaceAll("-", "")}`, extra.role ?? "user", extra.status ?? "active", extra.platformRole ?? "none", true],
  );
  return u as { id: number; email: string };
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

const join = (workspaceId: number, userId: number, role: string, appRole: string | null = null) =>
  pool.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, app_role) VALUES ($1, $2, $3, $4)", [workspaceId, userId, role, appRole]);

async function scenario() {
  await initializeBillingFoundation();
  await clearOutbox();
  const owner = await makeUser("owner");
  const admin = await makeUser("admin");
  const appAdmin = await makeUser("appadmin");
  const member = await makeUser("member", { role: "admin" }); // legacy global role grants nothing
  const manager = await makeUser("manager");
  const revoked = await makeUser("revoked");
  const suspended = await makeUser("suspended", { status: "suspended" });
  const notOptedIn = await makeUser("notoptedin"); // old account switch on, nothing chosen here
  const categoryOff = await makeUser("categoryoff");
  const platform = await makeUser("platform", { platformRole: "super_admin", role: "admin" });
  const foreignOwner = await makeUser("foreign", { role: "admin" });
  const a = await makeWorkspace("Alpha", owner.id);
  const b = await makeWorkspace("Bravo", foreignOwner.id);
  await join(a.id, admin.id, "admin");
  await join(a.id, appAdmin.id, "member", "admin");
  await join(a.id, member.id, "member", "user");
  await join(a.id, manager.id, "member", "manager");
  await join(a.id, revoked.id, "admin");
  await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [a.id, revoked.id]);
  for (const u of [suspended, notOptedIn, categoryOff]) await join(a.id, u.id, "admin");
  const { rows: everyUser } = await pool.query("SELECT id FROM users");
  for (const workspace of [a, b]) {
    for (const { id } of everyUser.filter((u) => u.id !== notOptedIn.id)) {
      for (const category of ["bulk_repricing_completed", "bulk_repricing_failed"]) {
        await pool.query("INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES ($1, $2, $3, TRUE)", [workspace.id, id, category]);
      }
    }
  }
  await pool.query(
    "INSERT INTO notification_preferences (workspace_id, user_id, category, enabled) VALUES (NULL, $1, 'bulk_repricing_completed', FALSE)",
    [categoryOff.id],
  );
  // Tenant assignment alone never makes someone a recipient.
  await pool.query("INSERT INTO user_tenant_access (user_id, tenant_id) VALUES ($1, $2)", [member.id, a.tenantId]);
  return { a, b, owner, admin, appAdmin, categoryOff, foreignOwner, everyone: [owner, admin, appAdmin, member, manager, revoked, suspended, notOptedIn, categoryOff, platform, foreignOwner] };
}

const summary = { tenantName: "Synthetic <Tenant>", pushedByName: "Sam <b>", status: "completed", processedCount: 3, updatedCount: 2, skippedCount: 1, errorCount: 0 };

test("push recipients are the current owner and administrators of that workspace only", async () => {
  const s = await scenario();
  const scope = { workspaceId: s.a.id, tenantId: s.a.tenantId, category: "bulk_repricing_completed" as const };
  const ids = async (p: Parameters<typeof resolvePushRecipients>[0]) => (await resolvePushRecipients(p)).map((r) => r.id);
  assert.deepEqual(await ids(scope), [s.owner.id, s.admin.id, s.appAdmin.id]);
  // The category switch is per category.
  assert.deepEqual(await ids({ ...scope, category: "bulk_repricing_failed" }), [s.owner.id, s.admin.id, s.appAdmin.id, s.categoryOff.id]);
  // A tenant of another workspace resolves to nobody, in both directions.
  assert.deepEqual(await ids({ ...scope, tenantId: s.b.tenantId }), []);
  assert.deepEqual(await ids({ ...scope, workspaceId: s.b.id }), []);
  assert.deepEqual(await ids({ workspaceId: s.b.id, tenantId: s.b.tenantId, category: "bulk_repricing_completed" }), [s.foreignOwner.id]);
  await pool.query("UPDATE workspaces SET status = 'suspended' WHERE id = $1", [s.a.id]);
  assert.deepEqual(await ids(scope), []);
});

test("push email goes through the outbox once per recipient, however often the job repeats", async () => {
  const s = await scenario();
  await withEnv({ EMAIL_DELIVERY_MODE: "test_allowlist", EMAIL_TEST_RECIPIENT_ALLOWLIST: s.everyone.map((u) => u.email).join(",") }, async () => {
    const sent = capture();
    const push = { historyId: 9001, workspaceId: s.a.id, tenantId: s.a.tenantId, summary };
    const logs = await captureLogs(async () => {
      assert.deepEqual(await sendPushCompleteNotification(push), ["sent", "sent", "sent"]);
      await sendPushCompleteNotification(push);
    });
    assert.deepEqual(sent.map((m) => m.to), [s.owner.email, s.admin.email, s.appAdmin.email]);
    assert.equal(await outboxCount(), 3);
    assert.doesNotMatch(sent[0].html, /<Tenant>|<b>/);
    assert.match(sent[0].html, /Synthetic &lt;Tenant&gt;/);
    const stored = await outboxText();
    for (const u of s.everyone) {
      assert.equal(stored.includes(u.email), false);
      assert.equal(logs.includes(u.email), false);
    }
    assert.equal(stored.includes("Synthetic <Tenant>"), false);
    assert.deepEqual(await sendPushCompleteNotification({ ...push, historyId: 9002, workspaceId: null }), []);
  });
});

test("access removed while a push is being announced is honored before the next send", async () => {
  const s = await scenario();
  await withEnv({ EMAIL_DELIVERY_MODE: "test_allowlist", EMAIL_TEST_RECIPIENT_ALLOWLIST: s.everyone.map((u) => u.email).join(",") }, async () => {
    const sent = capture(null, async (n) => {
      if (n === 1) await pool.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [s.a.id, s.admin.id]);
    });
    await sendPushCompleteNotification({ historyId: 9003, workspaceId: s.a.id, tenantId: s.a.tenantId, summary });
    assert.deepEqual(sent.map((m) => m.to), [s.owner.email, s.appAdmin.email]);
  });
});

test("production delivers nothing, even with SMTP credentials pointing at a live listener", async () => {
  const s = await scenario();
  let connections = 0;
  const smtp = net.createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const credentials = {
    SMTP_HOST: "127.0.0.1", SMTP_PORT: String((smtp.address() as net.AddressInfo).port),
    SMTP_USER: "synthetic@example.invalid", SMTP_PASS: "synthetic",
    EMAIL_TEST_RECIPIENT_ALLOWLIST: s.everyone.map((u) => u.email).join(","),
  };
  try {
    for (const NODE_ENV of ["production", "test"]) {
      for (const EMAIL_DELIVERY_MODE of NODE_ENV === "production" ? ["test_allowlist", "mock", "production", undefined] : ["suppressed", "mock"]) {
        await withEnv({ ...credentials, NODE_ENV, EMAIL_DELIVERY_MODE }, async () => {
          const sent = capture();
          const push = await sendPushCompleteNotification({ historyId: 9100, workspaceId: s.a.id, tenantId: s.a.tenantId, summary });
          const invite = await sendWorkspaceInvitationEmail({ id: 9100, email: s.admin.email, workspaceName: "Alpha", expiresAt: new Date(), acceptUrl: "https://pricebook-calc.com/accept-invitation#synthetic" });
          assert.equal(invite, "suppressed", `${NODE_ENV}/${EMAIL_DELIVERY_MODE}`);
          assert.equal(push.includes("sent"), false);
          assert.equal(sent.length, 0);
          if (NODE_ENV === "production") assert.equal(await outboxCount(), 0);
          await clearOutbox();
        });
      }
    }
    assert.equal(connections, 0);
  } finally {
    await new Promise<void>((r) => smtp.close(() => r()));
  }
});

test("invitation issue and resend report delivery truthfully and keep the token out of logs and records", async () => {
  const s = await scenario();
  await pool.query(
    `INSERT INTO billing_workspace_subscriptions (workspace_id, plan_id, status, stripe_mode, stripe_verified_at, paid_through, contracted_pricing)
     VALUES ($1, 'business', 'active', $2, now(), now() + interval '1 day', $3)`,
    [s.a.id, pricingMode(), JSON.stringify({ includedSeats: 50, includedTenants: 2 })],
  );
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { id: s.owner.id }; req.workspace = { id: s.a.id, name: "Alpha" };
    req.session = { platformCsrf: "c".repeat(64) };
    next();
  });
  registerWorkspaceTeam(app);
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const post = async (url: string, body: object = {}) => {
    const res = await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json", origin: base, "X-Platform-CSRF": "c".repeat(64) }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const guests = Array.from({ length: 5 }, (_, i) => `guest${i}-${randomUUID().slice(0, 8)}@example.invalid`);
  const tokens: string[] = [];
  const run = async (email: string, mode: string, result: Parameters<typeof capture>[0], expected: string) => {
    await clearOutbox();
    await withEnv({ EMAIL_DELIVERY_MODE: mode, EMAIL_TEST_RECIPIENT_ALLOWLIST: guests.join(",") }, async () => {
      const sent = capture(result);
      const issued = await post("/api/workspace/invitations", { email });
      assert.equal(issued.status, 201);
      assert.equal(issued.body.delivery, expected, `issue ${mode}`);
      const resent = await post(`/api/workspace/invitations/${issued.body.id}/resend`);
      assert.equal(resent.status, 200);
      assert.equal(resent.body.delivery, expected, `resend ${mode}`);
      assert.notEqual(resent.body.token, issued.body.token);
      tokens.push(issued.body.token, resent.body.token);
      assert.equal(sent.length, mode === "test_allowlist" ? 2 : 0);
      if (sent.length) {
        assert.ok(sent[1].text.includes(`${base}/accept-invitation#${resent.body.token}`));
        assert.ok(sent[1].html.includes(`/accept-invitation#${resent.body.token}`));
      }
      const stored = await outboxText();
      for (const secret of [email, issued.body.token, resent.body.token, "accept-invitation"]) assert.equal(stored.includes(secret), false, secret);
    });
  };
  try {
    const logs = await captureLogs(async () => {
      await run(guests[0], "suppressed", null, "suppressed");
      await run(guests[1], "mock", null, "suppressed");
      await run(guests[2], "test_allowlist", null, "sent");
      await run(guests[3], "test_allowlist", { ok: false, status: 422, errorClass: "validation_error", retryable: false }, "failed");
      await run(guests[4], "test_allowlist", { ok: false, status: 0, errorClass: "ambiguous_network_error" }, "unconfirmed");
      // An unexpected database error that quotes the address is neither returned nor logged.
      const original = pool.connect;
      (pool as any).connect = async () => { throw Object.assign(new Error(`Key (email)=(${guests[0]}) exists`), { code: "23505" }); };
      try {
        const failed = await post("/api/workspace/invitations", { email: guests[0] });
        assert.equal(failed.status, 500);
        assert.equal(JSON.stringify(failed.body).includes(guests[0]), false);
      } finally { (pool as any).connect = original; }
    });
    assert.match(logs, /\[Invitations\] Request failed \(23505\)/);
    for (const secret of [...guests, ...tokens]) assert.equal(logs.includes(secret), false, secret);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("invitation template escapes input and drops untrusted links", () => {
  const bad = renderEmailTemplate("workspace_invitation", { workspaceName: "<script>x</script>", actionUrl: "https://evil.example/#t" });
  assert.doesNotMatch(bad.html, /<script>|evil\.example/);
  assert.doesNotMatch(bad.text, /evil\.example/);
});

test("the governed service is the only code that can send application email", () => {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) && !e.name.endsWith(".test.ts") ? [path.join(dir, e.name)] : []);
  for (const file of [...files("server"), ...files("client/src"), ...files("shared")]) {
    assert.doesNotMatch(read(file), /nodemailer|createTransport|sendMail|SMTP_/, file);
    if (file !== path.join("server", "notificationService.ts")) assert.doesNotMatch(read(file), /api\.resend\.com\/emails/, file);
  }
  assert.doesNotMatch(read("package.json"), /nodemailer/);
  assert.match(read("server/pushProcessor.ts"), /sendPushCompleteNotification\(\{\s+historyId,\s+workspaceId: historyItem\.workspaceId \?\? null,\s+tenantId: tenant\.id,/);
  assert.match(read("server/index.ts"), /app\.use\(requestErrorHandler\);/);
});
