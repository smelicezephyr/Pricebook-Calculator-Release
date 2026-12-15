import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import {
  scheduleNotification,
  retryReservedNotification,
  getTestBudgetSummary,
  resolveEmailConfig,
  setEmailTransportForTests,
  registerNotificationRoutes,
} from "./notificationService";
import { pool } from "./db";

test("P6D-1. 20 simultaneous unique test-send requests across separate DB connections reserve AT MOST 5 slots and invoke provider AT MOST 5 times", async () => {
  const scope = `p6d-race-${randomUUID().slice(0, 8)}`;
  const prevAllow = process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
  const approvedRecipient = `owner-${scope}@example.invalid`;
  process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = approvedRecipient;

  let providerCalls = 0;
  const providerKeys = new Set<string>();
  setEmailTransportForTests({
    async send(params) {
      providerCalls += 1;
      providerKeys.add(params.idempotencyKey);
      // Small async delay to simulate external network I/O outside transaction
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, messageId: `mock_prov_${providerCalls}` };
    },
  });

  try {
    // 20 simultaneous unique requests
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        scheduleNotification({
          businessEventKey: `${scope}:unique:${i}`,
          notificationType: "connectivity_test",
          recipientEmail: approvedRecipient,
          templateData: {},
          overrideModeForTest: "test_allowlist",
          environmentScopeForTest: scope,
        }),
      ),
    );

    const reservedCount = results.filter((r) => r.reservedBudget).length;
    const acceptedCount = results.filter((r) => r.state === "accepted").length;
    const budgetExceededCount = results.filter((r) => r.errorClass === "test_send_budget_exceeded").length;

    assert.equal(reservedCount, 5, "Exactly 5 atomic reservations allowed across 20 concurrent requests");
    assert.equal(acceptedCount, 5, "Exactly 5 accepted provider sends");
    assert.equal(providerCalls, 5, "Provider invoked strictly 5 times (never > 5)");
    assert.equal(providerKeys.size, 5, "5 distinct provider idempotency keys");
    assert.equal(budgetExceededCount, 15, "Remaining 15 requests rejected before provider invocation");

    const summary = await getTestBudgetSummary(scope);
    assert.equal(summary.reservedOrConsumed, 5);
    assert.equal(summary.remaining, 0);
    assert.equal(summary.acceptedCount, 5);

    // Exhausted budget rejects additional request BEFORE provider invocation
    const extra = await scheduleNotification({
      businessEventKey: `${scope}:after-exhausted`,
      notificationType: "connectivity_test",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "test_allowlist",
      environmentScopeForTest: scope,
    });
    assert.equal(extra.reservedBudget, false);
    assert.equal(extra.errorClass, "test_send_budget_exceeded");
    assert.equal(providerCalls, 5, "Provider must NOT be invoked when budget is exhausted");
  } finally {
    setEmailTransportForTests(null);
    if (prevAllow === undefined) delete process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
    else process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = prevAllow;
    await pool.query("DELETE FROM notification_outbox WHERE environment = $1", [scope]).catch(() => {});
  }
});

test("P6D-2. Concurrent duplicate keys, retry reservation reuse, ambiguous timeout & failure retention, unauthorized recipient, and mode-transition persistence", async () => {
  const scope = `p6d-life-${randomUUID().slice(0, 8)}`;
  const prevAllow = process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
  const approvedRecipient = `owner-${scope}@example.invalid`;
  process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = approvedRecipient;

  let providerCalls = 0;
  const seenKeys: string[] = [];

  try {
    // 1) Unauthorized recipient does NOT consume budget or invoke provider
    setEmailTransportForTests({
      async send(params) {
        providerCalls += 1;
        seenKeys.push(params.idempotencyKey);
        return { ok: true, status: 200, messageId: `m_${providerCalls}` };
      },
    });
    const unauth = await scheduleNotification({
      businessEventKey: `${scope}:unauth`,
      notificationType: "connectivity_test",
      recipientEmail: `stranger-${scope}@example.invalid`,
      templateData: {},
      overrideModeForTest: "test_allowlist",
      environmentScopeForTest: scope,
    });
    assert.equal(unauth.reservedBudget, false);
    assert.equal(unauth.errorClass, "recipient_not_allowlisted");
    assert.equal(providerCalls, 0);
    assert.equal((await getTestBudgetSummary(scope)).remaining, 5);

    // 2) 5 concurrent requests with the SAME businessEventKey consume ONLY 1 slot & 1 provider call
    const dupResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        scheduleNotification({
          businessEventKey: `${scope}:dup-key`,
          notificationType: "connectivity_test",
          recipientEmail: approvedRecipient,
          templateData: {},
          overrideModeForTest: "test_allowlist",
          environmentScopeForTest: scope,
        }),
      ),
    );
    assert.equal(dupResults.filter((r) => r.reservedBudget).length, 1);
    assert.equal(providerCalls, 1);
    assert.equal((await getTestBudgetSummary(scope)).reservedOrConsumed, 1);

    // 3) Transient 429 defers row (slot #2); retry reuses ORIGINAL reservation & idempotency key without consuming slot #3
    let attemptNum = 0;
    setEmailTransportForTests({
      async send(params) {
        attemptNum += 1;
        seenKeys.push(params.idempotencyKey);
        if (attemptNum === 1) return { ok: false, status: 429, errorClass: "rate_limited", retryable: true };
        return { ok: true, status: 200, messageId: "m_retry_ok" };
      },
    });
    const deferred = await scheduleNotification({
      businessEventKey: `${scope}:retry-me`,
      notificationType: "connectivity_test",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "test_allowlist",
      environmentScopeForTest: scope,
    });
    assert.equal(deferred.state, "deferred");
    assert.equal((await getTestBudgetSummary(scope)).reservedOrConsumed, 2);

    const retried = await retryReservedNotification({
      outboxId: deferred.outboxId,
      recipientEmail: approvedRecipient,
      templateData: {},
    });
    assert.equal(retried.retried, true);
    assert.equal(retried.state, "accepted");
    assert.equal(retried.attemptCount, 2);
    assert.equal((await getTestBudgetSummary(scope)).reservedOrConsumed, 2, "Retry must reuse original reservation without consuming another slot");
    assert.equal(seenKeys[seenKeys.length - 1], `${scope}:retry-me`, "Retry must reuse original Idempotency-Key");

    // 4) Ambiguous provider timeout retains reservation (slot #3) and refuses blind retry
    setEmailTransportForTests({
      async send() {
        return { ok: false, status: 0, errorClass: "ambiguous_network_error", retryable: false };
      },
    });
    const ambig = await scheduleNotification({
      businessEventKey: `${scope}:ambig`,
      notificationType: "connectivity_test",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "test_allowlist",
      environmentScopeForTest: scope,
    });
    assert.equal(ambig.state, "reconciliation_required");
    const ambigRetry = await retryReservedNotification({ outboxId: ambig.outboxId, recipientEmail: approvedRecipient, templateData: {} });
    assert.equal(ambigRetry.retried, false);
    assert.equal(ambigRetry.errorClass, "state_not_retryable");
    assert.equal((await getTestBudgetSummary(scope)).reservedOrConsumed, 3);
    assert.equal((await getTestBudgetSummary(scope)).reconciliationRequiredCount, 1);

    // 5) Permanent 4xx failure retains reservation (slot #4) — never restores capacity
    setEmailTransportForTests({
      async send() {
        return { ok: false, status: 422, errorClass: "provider_4xx_422", retryable: false };
      },
    });
    const failed = await scheduleNotification({
      businessEventKey: `${scope}:perm-fail`,
      notificationType: "connectivity_test",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "test_allowlist",
      environmentScopeForTest: scope,
    });
    assert.equal(failed.state, "failed");
    assert.equal((await getTestBudgetSummary(scope)).reservedOrConsumed, 4);
    assert.equal((await getTestBudgetSummary(scope)).failedCount, 1);

    // 6) Suppressed & mock sends do NOT consume budget or reset previously consumed budget
    await scheduleNotification({
      businessEventKey: `${scope}:sup`,
      notificationType: "founding_waitlist_confirmation",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "suppressed",
      environmentScopeForTest: scope,
    });
    await scheduleNotification({
      businessEventKey: `${scope}:mock`,
      notificationType: "founding_waitlist_confirmation",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "mock",
      environmentScopeForTest: scope,
    });
    const afterModes = await getTestBudgetSummary(scope);
    assert.equal(afterModes.reservedOrConsumed, 4);
    assert.equal(afterModes.remaining, 1);
  } finally {
    setEmailTransportForTests(null);
    if (prevAllow === undefined) delete process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
    else process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = prevAllow;
    await pool.query("DELETE FROM notification_outbox WHERE environment = $1", [scope]).catch(() => {});
  }
});

test("P6D-3. Production environment rejection, unauthorized administrator rejection, and development test budget untouched", async () => {
  const devBudgetBefore = await getTestBudgetSummary("development");
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const prodCfg = resolveEmailConfig();
    assert.equal(prodCfg.isDevelopmentEnv, false);
    assert.equal(prodCfg.deliveryMode, "suppressed");
    assert.equal(prodCfg.productionDeliveryLocked, true);

    await assert.rejects(
      () =>
        scheduleNotification({
          businessEventKey: `p6d-prod-${randomUUID()}`,
          notificationType: "connectivity_test",
          recipientEmail: "owner@example.invalid",
          templateData: {},
        }),
      /disabled in production/i,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }

  // Unauthorized admin rejected on test-send endpoint (403)
  const server = createServer();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.isAuthenticated = () => true;
    req.user = { id: null, name: "Customer", email: "c@example.invalid", platformRole: "none", appStatus: "active" };
    next();
  });
  registerNotificationRoutes(app);
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const res = await fetch(`${base}/api/platform-admin/notifications/test-send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notificationType: "connectivity_test" }),
    });
    assert.equal(res.status, 403);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // Real development test budget remains strictly untouched by automated tests
  const devBudgetAfter = await getTestBudgetSummary("development");
  assert.equal(devBudgetAfter.reservedOrConsumed, devBudgetBefore.reservedOrConsumed);
  assert.equal(devBudgetAfter.remaining, devBudgetBefore.remaining);
});
