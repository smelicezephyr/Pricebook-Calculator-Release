import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import esbuild from "esbuild";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";
import {
  processResendDeliveryEvent,
  registerNotificationRoutes,
  scheduleNotification,
} from "./notificationService";
import type { NotificationsStatusResponse } from "../client/src/components/platform/NotificationsAdminPanel";

async function renderNotificationsAdminViewHtml(payload: NotificationsStatusResponse): Promise<string> {
  const clientSrc = path.resolve(process.cwd(), "client/src");
  const entryCode = `
    import React from "react";
    import { renderToStaticMarkup } from "react-dom/server";
    import { NotificationsAdminView } from "./components/platform/NotificationsAdminPanel";
    export function renderView(data) {
      return renderToStaticMarkup(
        React.createElement(NotificationsAdminView, {
          data,
          preview: {
            subject: "Preview Subject",
            html: "<p>Preview</p>",
            text: "Preview body",
            version: "v1",
          },
          previewType: "connectivity_test",
          onPreviewTypeChange: () => {},
          onRefresh: () => {},
          confirmOpen: false,
          onOpenConfirm: () => {},
          onCloseConfirm: () => {},
          sending: false,
          sendFeedback: null,
          onConfirmTestSend: () => {},
        }),
      );
    }
  `;
  const built = await esbuild.build({
    stdin: { contents: entryCode, resolveDir: clientSrc, loader: "tsx" },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    alias: { "@": clientSrc },
  });
  const mod = { exports: {} as { renderView?: (d: NotificationsStatusResponse) => string } };
  const req = createRequire(import.meta.url);
  new Function("require", "module", "exports", built.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports.renderView!(payload);
}

async function startNotificationTestApp() {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    req.session = { platformCsrf: "test-csrf" };
    if (role === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = {
        id: 1,
        name: "Platform Admin",
        email: "admin@example.invalid",
        platformRole: "super_admin",
        appStatus: "active",
        isPlatformOwner: true,
      };
    } else if (role === "customer") {
      req.isAuthenticated = () => true;
      req.user = {
        id: 2,
        name: "Customer",
        email: "customer@example.invalid",
        platformRole: "none",
        appStatus: "active",
        isPlatformOwner: false,
      };
    } else {
      req.isAuthenticated = () => false;
      req.user = undefined;
    }
    next();
  });
  registerNotificationRoutes(app);

  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function seedDualEnvironmentRecords() {
  await pool.query("DELETE FROM notification_delivery_events");
  await pool.query("DELETE FROM notification_outbox");

  // Seed PRODUCTION rows covering every distinct state bucket (total = 10 rows)
  // queuedPending: reserved(1) + pending(1) + sending(1) + deferred(1) = 4
  // providerAccepted: accepted(1) = 1
  // delivered: delivered(1) = 1
  // failed: failed(1) = 1
  // bounced: bounced(1) = 1
  // complaints: complained(1) = 1
  // reconciliationRequired: reconciliation_required(1) = 1
  // suppressed: suppressed(1) = 1  -> totalOutbox = 11
  const prodRows: Array<[string, string, string, string | null]> = [
    ["prod-evt-reserved", "production", "reserved", null],
    ["prod-evt-pending", "production", "pending", null],
    ["prod-evt-sending", "production", "sending", null],
    ["prod-evt-deferred", "production", "deferred", null],
    ["prod-evt-accepted", "production", "accepted", "msg_prod_accepted"],
    ["prod-evt-delivered", "production", "accepted", "msg_prod_delivered"], // promoted via verified webhook below
    ["prod-evt-failed", "production", "failed", null],
    ["prod-evt-bounced", "production", "bounced", "msg_prod_bounced"],
    ["prod-evt-complained", "production", "complained", "msg_prod_complained"],
    ["prod-evt-reconcile", "production", "reconciliation_required", null],
    ["prod-evt-suppressed", "production", "suppressed", null],
  ];

  for (const [key, env, state, msgId] of prodRows) {
    await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, attempt_count, provider_message_id, allow_auto_replay
       ) VALUES ($1, 'welcome_workspace', 'pr***@prod.invalid', 'hash_prod', 'v1', $2, 'suppressed', $3, 1, $4, false)`,
      [key, env, state, msgId],
    );
  }

  // Seed DEVELOPMENT rows (including test_allowlist budget consumers) in the SAME database
  const devRows: Array<[string, string, string, string | null]> = [
    ["dev-evt-test-1", "development", "accepted", "msg_dev_test_1"],
    ["dev-evt-test-2", "development", "delivered", "msg_dev_test_2"],
    ["dev-evt-failed", "development", "failed", null],
  ];
  for (const [key, env, state, msgId] of devRows) {
    await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, attempt_count, provider_message_id, allow_auto_replay
       ) VALUES ($1, 'connectivity_test', 'de***@dev.invalid', 'hash_dev', 'v1', $2, 'test_allowlist', $3, 1, $4, false)`,
      [key, env, state, msgId],
    );
  }

  // Process a verified PRODUCTION email.delivered webhook AND replay the exact same event ID (duplicate!)
  const firstWh = await processResendDeliveryEvent({
    providerEventId: "wh_prod_delivered_unique_1",
    eventType: "email.delivered",
    providerMessageId: "msg_prod_delivered",
    senderFrom: "Pricebook Calculator <notifications@notify.pricebook-calc.com>",
    environmentScopeForTest: "production",
  });
  assert.equal(firstWh.processed, true);
  assert.equal(firstWh.finalState, "delivered");

  const dupWh = await processResendDeliveryEvent({
    providerEventId: "wh_prod_delivered_unique_1",
    eventType: "email.delivered",
    providerMessageId: "msg_prod_delivered",
    senderFrom: "Pricebook Calculator <notifications@notify.pricebook-calc.com>",
    environmentScopeForTest: "production",
  });
  assert.equal(dupWh.duplicate, true, "Duplicate webhook event must be deduplicated");

  // Also record one DEVELOPMENT webhook event in the SAME database
  const devWh = await processResendDeliveryEvent({
    providerEventId: "wh_dev_delivered_unique_1",
    eventType: "email.delivered",
    providerMessageId: "msg_dev_test_1",
    senderFrom: "Pricebook Calculator <notifications@notify.pricebook-calc.com>",
    environmentScopeForTest: "development",
  });
  assert.equal(devWh.processed, true);
}

test("Phase 6G.12E.4G: Environment-aware notification reporting, logical cross-environment isolation, accurate metrics, and frontend rendering in production & development modes", async () => {
  await initializeBillingFoundation();
  const srv = await startNotificationTestApp();

  const savedNodeEnv = process.env.NODE_ENV;
  const savedAllowlist = process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
  const savedDeliveryMode = process.env.EMAIL_DELIVERY_MODE;

  try {
    process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = "owner-test@example.invalid";
    process.env.EMAIL_DELIVERY_MODE = "test_allowlist";

    await seedDualEnvironmentRecords();

    // 1. Authorization remains enforced (401 unauthenticated, 403 non-super-admin)
    assert.equal((await fetch(`${srv.base}/api/platform-admin/notifications/status`)).status, 401);
    assert.equal(
      (await fetch(`${srv.base}/api/platform-admin/notifications/status`, {
        headers: { "x-test-role": "customer" },
      })).status,
      403,
    );

    // 2. PRODUCTION MODE: logical isolation even with development rows in the SAME DB
    process.env.NODE_ENV = "production";

    // Client attempts to spoof environment via query param and headers MUST be ignored
    const prodRes = await fetch(
      `${srv.base}/api/platform-admin/notifications/status?environment=development`,
      {
        headers: {
          "x-test-role": "super_admin",
          "x-environment": "development",
          "x-notification-environment": "development",
        },
      },
    );
    assert.equal(prodRes.status, 200);
    const prodBody = (await prodRes.json()) as NotificationsStatusResponse;

    assert.equal(prodBody.environment, "production");
    assert.equal(prodBody.readiness.environment, "production");
    assert.equal(prodBody.readiness.isDevelopmentEnv, false);
    assert.equal(prodBody.readiness.deliveryMode, "suppressed");
    assert.equal(prodBody.readiness.productionDeliveryLocked, true);

    // Production responses exclude ALL development-only test data & instructions
    assert.equal(prodBody.budget, null);
    assert.equal(prodBody.readiness.testRecipientConfigured, null);
    assert.equal(prodBody.readiness.testRecipientMasked, null);
    assert.equal(prodBody.readiness.testRecipientSuppressed, null);
    assert.equal(prodBody.readiness.maxTestSendBudget, null);
    assert.equal(prodBody.readiness.lastSuccessfulControlledTest, null);
    assert.equal(prodBody.readiness.canSendControlledTest, false);
    assert.deepEqual(prodBody.readiness.disabledReasons, []);
    for (const w of prodBody.readiness.warnings) {
      assert.ok(!w.includes("EMAIL_TEST_RECIPIENT_ALLOWLIST"), `Production warning must not reference test allowlist: ${w}`);
      assert.ok(!w.includes("test_allowlist"), `Production warning must not reference test_allowlist: ${w}`);
    }

    // Production history returns PRODUCTION rows exclusively (11 prod rows, 0 dev rows)
    assert.equal(prodBody.history.length, 11);
    assert.ok(prodBody.history.every((h) => h.environment === "production"));
    assert.ok(prodBody.history.every((h) => !h.recipient_email_masked.includes("@dev.invalid")));

    // Production deliveryEvents returns PRODUCTION events exclusively (1 deduplicated event, 0 dev events)
    assert.equal(prodBody.deliveryEvents?.length, 1);
    assert.equal(prodBody.deliveryEvents?.[0].environment, "production");
    assert.equal(prodBody.deliveryEvents?.[0].provider_event_id, "wh_prod_delivered_unique_1");

    // Production deliveryOverview metrics: mutually exclusive current-state counts + deduplicated historical events
    assert.equal(prodBody.deliveryOverview.environment, "production");
    assert.deepEqual(prodBody.deliveryOverview.currentStateCounts, {
      queuedPending: 4,
      providerAccepted: 1, // accepted row was NOT counted as delivered!
      delivered: 1, // only verified webhook-delivered row
      failed: 1,
      bounced: 1,
      complaints: 1,
      reconciliationRequired: 1,
      suppressed: 1,
      totalOutbox: 11,
    });
    const sumOfBuckets =
      prodBody.deliveryOverview.currentStateCounts.queuedPending +
      prodBody.deliveryOverview.currentStateCounts.providerAccepted +
      prodBody.deliveryOverview.currentStateCounts.delivered +
      prodBody.deliveryOverview.currentStateCounts.failed +
      prodBody.deliveryOverview.currentStateCounts.bounced +
      prodBody.deliveryOverview.currentStateCounts.complaints +
      prodBody.deliveryOverview.currentStateCounts.reconciliationRequired +
      prodBody.deliveryOverview.currentStateCounts.suppressed;
    assert.equal(sumOfBuckets, prodBody.deliveryOverview.currentStateCounts.totalOutbox);

    // Duplicate webhook did NOT inflate historical event totals
    assert.deepEqual(prodBody.deliveryOverview.historicalEventTotals, {
      totalEvents: 1,
      deliveredEvents: 1,
      bouncedEvents: 0,
      complainedEvents: 0,
      delayedEvents: 0,
    });

    // Production test-send remains blocked (409) & scheduleNotification remains hard-blocked
    const blockedProdTest = await fetch(`${srv.base}/api/platform-admin/notifications/test-send`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-role": "super_admin" },
      body: JSON.stringify({ notificationType: "connectivity_test" }),
    });
    assert.equal(blockedProdTest.status, 409);
    await assert.rejects(
      () =>
        scheduleNotification({
          businessEventKey: "prod-should-throw",
          notificationType: "connectivity_test",
          recipientEmail: "owner@example.invalid",
          templateData: {},
        }),
      /disabled in production/,
    );

    // 3. DEVELOPMENT MODE: returns DEVELOPMENT rows & 5-message budget exclusively (0 prod rows)
    process.env.NODE_ENV = "development";
    const devRes = await fetch(
      `${srv.base}/api/platform-admin/notifications/status?environment=production`,
      {
        headers: {
          "x-test-role": "super_admin",
          "x-environment": "production",
        },
      },
    );
    assert.equal(devRes.status, 200);
    const devBody = (await devRes.json()) as NotificationsStatusResponse;

    assert.equal(devBody.environment, "development");
    assert.equal(devBody.readiness.isDevelopmentEnv, true);
    assert.equal(devBody.history.length, 3);
    assert.ok(devBody.history.every((h) => h.environment === "development"));
    assert.equal(devBody.deliveryEvents?.length, 1);
    assert.equal(devBody.deliveryEvents?.[0].environment, "development");

    // Development 5-message budget preserved accurately (3 dev test_allowlist rows consumed -> 2 remaining)
    assert.ok(devBody.budget !== null);
    assert.equal(devBody.budget.totalAuthorizedBudget, 5);
    assert.equal(devBody.budget.reservedOrConsumed, 3);
    assert.equal(devBody.budget.remaining, 2);
    assert.equal(devBody.budget.deliveredCount, 2); // dev-evt-test-1 (promoted by devWh) + dev-evt-test-2
    assert.equal(devBody.budget.failedCount, 1);

    // 4. Frontend rendering verification (real NotificationsAdminView via esbuild + react-dom/server) for BOTH modes!
    const prodEmptyHtml = await renderNotificationsAdminViewHtml({ ...prodBody, history: [] });
    assert.ok(prodEmptyHtml.includes("Production Delivery Overview"));
    assert.ok(prodEmptyHtml.includes("Production Delivery Locked Off"));
    assert.ok(prodEmptyHtml.includes("No notification outbox records in production yet."));
    assert.ok(prodEmptyHtml.includes("All-time current outbox state"));
    assert.ok(prodEmptyHtml.includes("Historical Verified Webhook Events"));
    assert.ok(prodEmptyHtml.includes("Preview Only"));
    assert.ok(!prodEmptyHtml.includes("Controlled Development Testing"));
    assert.ok(!prodEmptyHtml.includes("Approved Test Recipient"));
    assert.ok(!prodEmptyHtml.includes("Send Controlled Connectivity Test"));
    assert.ok(!prodEmptyHtml.includes("Total Budget"));
    assert.ok(!prodEmptyHtml.includes("No notification outbox records in development yet."));

    const devEmptyHtml = await renderNotificationsAdminViewHtml({ ...devBody, history: [] });
    assert.ok(devEmptyHtml.includes("Controlled Development Testing"));
    assert.ok(devEmptyHtml.includes("Total Budget"));
    assert.ok(devEmptyHtml.includes("Approved Test Recipient"));
    assert.ok(devEmptyHtml.includes("Send Controlled Connectivity Test"));
    assert.ok(devEmptyHtml.includes("No notification outbox records in development yet."));
    assert.ok(!devEmptyHtml.includes("Production Delivery Overview"));
    assert.ok(!devEmptyHtml.includes("No notification outbox records in production yet."));
  } finally {
    process.env.NODE_ENV = savedNodeEnv;
    if (savedAllowlist === undefined) delete process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
    else process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = savedAllowlist;
    if (savedDeliveryMode === undefined) delete process.env.EMAIL_DELIVERY_MODE;
    else process.env.EMAIL_DELIVERY_MODE = savedDeliveryMode;
    await srv.close();
  }
});

test.after(async () => {
  await pool.end();
});
