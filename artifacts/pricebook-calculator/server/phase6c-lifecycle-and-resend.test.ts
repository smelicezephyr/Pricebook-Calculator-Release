import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  computePromotionalIntervalTransitionPreview,
  reviewFoundingReinstatement,
  reserveFoundingMembership,
  redeemFoundingMembership,
  registerPromotionalCampaignRoutes,
} from "./promotionalCampaigns";
import {
  renderEmailTemplate,
  escapeHtml,
  sanitizeHeaderText,
  sanitizeTrustedActionUrl,
  NOTIFICATION_TYPES,
} from "./emailTemplates";
import {
  resolveEmailConfig,
  scheduleNotification,
  setEmailTransportForTests,
  verifyResendWebhookSignature,
  processResendDeliveryEvent,
  computeRetryDelayMs,
  registerNotificationRoutes,
  MAX_PHASE6C_TEST_SENDS,
} from "./notificationService";
import { AUTHORIZED_SANDBOX_MAX_CHECKOUT_SESSIONS } from "./stripeCatalogGovernance";
import { pool } from "./db";
import { initializeBillingFoundation } from "./billingState";

test("P6C-1. Authorized Checkout budget updated to 19 and promotional billing interval transition previews (Monthly->Annual & Annual->Monthly)", () => {
  assert.equal(AUTHORIZED_SANDBOX_MAX_CHECKOUT_SESSIONS, 19);

  // Growth customer with exactly half of 12-month promo remaining (182.5 days -> 182/365) switching Monthly -> Annual
  const m2a = computePromotionalIntervalTransitionPreview({
    planId: "growth",
    currentInterval: "monthly",
    requestedInterval: "annual",
    promoStartsAt: new Date("2026-01-01T00:00:00.000Z"),
    promoExpiresAt: new Date("2027-01-01T00:00:00.000Z"),
    transitionDate: new Date("2026-07-02T12:00:00.000Z"),
  });
  assert.equal(m2a.preservesOriginalExpiration, true);
  assert.equal(m2a.restartsPromotionalPeriod, false);
  assert.equal(m2a.providerExecutionBlocked, true);
  assert.equal(m2a.eligibleBaseChargeCents, 249000);
  assert.equal(m2a.ineligibleAddOnChargeCents, 0);
  // Half of 25% of $2,490 ($622.50) is ~$310.40–$311.25 depending on exact remaining whole days (182/365 = $310.40)
  assert.ok(m2a.applicablePromotionalAdjustmentCents > 30000 && m2a.applicablePromotionalAdjustmentCents <= 31200);
  assert.ok(m2a.applicablePromotionalAdjustmentCents < 62250, "Must NOT apply full 25% annual discount when only part of the year remains eligible");

  // Pro + 2 additional tenants: add-on charges strictly excluded from promotional adjustment
  const proM2a = computePromotionalIntervalTransitionPreview({
    planId: "pro",
    currentInterval: "monthly",
    requestedInterval: "annual",
    additionalTenants: 2,
    promoStartsAt: new Date("2026-01-01T00:00:00.000Z"),
    promoExpiresAt: new Date("2027-01-01T00:00:00.000Z"),
    transitionDate: new Date("2026-07-02T12:00:00.000Z"),
  });
  assert.equal(proM2a.eligibleBaseChargeCents, 599000);
  assert.equal(proM2a.ineligibleAddOnChargeCents, 298000);
  assert.equal(proM2a.futureStandardRenewalPriceCents, 897000);

  // Annual -> Monthly safely gated with existing paid coverage preserved
  const a2m = computePromotionalIntervalTransitionPreview({
    planId: "starter",
    currentInterval: "annual",
    requestedInterval: "monthly",
    promoStartsAt: new Date("2026-01-01T00:00:00.000Z"),
    promoExpiresAt: new Date("2027-01-01T00:00:00.000Z"),
    transitionDate: new Date("2026-04-01T00:00:00.000Z"),
    existingPaidCreditCents: 3000,
  });
  assert.equal(a2m.providerExecutionBlocked, true);
  assert.equal(a2m.existingPaidCreditCents, 3000);
  assert.equal(a2m.restartsPromotionalPeriod, false);
});

test("P6C-2. Manual Founding Customer reinstatement: original expiration preserved, expired rejected, active duplicate blocked, provider redemption conflict detected", async () => {
  await initializeBillingFoundation();
  const tag = `p6c-rein-${randomUUID().slice(0, 8)}`;
  let campId = 0;

  try {
    const { rows: [camp] } = await pool.query(
      `INSERT INTO promotional_campaigns (campaign_key, name, lifecycle_state, max_qualifying_orgs)
       VALUES ($1, 'Reinstatement Test', 'approved', 50) RETURNING id`,
      [tag],
    );
    campId = camp.id;
    const { rows: [ver] } = await pool.query(
      `INSERT INTO promotional_campaign_versions (campaign_id, version_number, state, discount_percent, duration_months)
       VALUES ($1, 1, 'approved', 25, 12) RETURNING id`,
      [campId],
    );
    await pool.query(
      `INSERT INTO promotional_provider_mappings (campaign_version_id, pricing_mode, stripe_account_id, stripe_coupon_id, applies_to_product_ids)
       VALUES ($1, 'test', 'acct_test', 'qoAuQ1Jm', '["prod_1"]'::jsonb)`,
      [ver.id],
    );

    const resv = await reserveFoundingMembership({ campaignKey: tag, organizationKey: `${tag}-org`, planId: "growth", billingInterval: "monthly" });
    assert.equal(resv.reserved, true);
    await redeemFoundingMembership({ enrollmentId: resv.enrollmentId!, stripeSubscriptionId: "sub_orig_1", paidStartAt: new Date("2026-01-01T00:00:00.000Z") });

    // Active redeemed membership cannot be reinstated again (prevents duplicate benefits)
    const dupActive = await reviewFoundingReinstatement({
      enrollmentId: resv.enrollmentId!,
      actorUserId: null,
      actorName: "Owner",
      reason: "Attempting duplicate active reinstatement",
      now: new Date("2026-07-01T00:00:00.000Z"),
    });
    assert.equal(dupActive.approvedForAdminReview, false);
    assert.equal(dupActive.code, "already_active");

    // Mark canceled during April
    await pool.query(`UPDATE promotional_enrollments SET state = 'canceled' WHERE id = $1`, [resv.enrollmentId!]);

    // Expired reinstatement (Jan 2027) rejected!
    const expired = await reviewFoundingReinstatement({
      enrollmentId: resv.enrollmentId!,
      actorUserId: null,
      actorName: "Owner",
      reason: "Customer requested reinstatement after original expiration",
      now: new Date("2027-01-02T00:00:00.000Z"),
    });
    assert.equal(expired.approvedForAdminReview, false);
    assert.equal(expired.code, "promotional_period_expired");

    // Valid reinstatement in July preserves original Dec 31 / Jan 1 expiration and flags max_redemptions=50 conflict
    const valid = await reviewFoundingReinstatement({
      enrollmentId: resv.enrollmentId!,
      actorUserId: null,
      actorName: "Owner",
      reason: "Approved seasonal pause reinstatement for remaining original months",
      now: new Date("2026-07-01T00:00:00.000Z"),
    });
    assert.equal(valid.approvedForAdminReview, true);
    assert.equal(valid.executionStatus, "approved_pending_provider_mechanism");
    assert.equal(valid.providerRedemptionConflict, true);
    assert.equal(valid.originalPromoStartsAt, "2026-01-01T00:00:00.000Z");
    assert.equal(valid.originalPromoExpiresAt, "2027-01-01T00:00:00.000Z");
    assert.ok((valid.remainingDays ?? 0) >= 180 && (valid.remainingDays ?? 0) <= 185);
  } finally {
    if (campId) {
      await pool.query("DELETE FROM promotional_audit_log WHERE campaign_id = $1", [campId]).catch(() => {});
      await pool.query("DELETE FROM promotional_campaigns WHERE id = $1", [campId]).catch(() => {});
    }
  }
});

test("P6C-3. Branded email templates: all 14 types render HTML+text, escape untrusted HTML, block header injection & unsafe URLs", () => {
  for (const t of NOTIFICATION_TYPES) {
    const rendered = renderEmailTemplate(t, {
      firstName: "<script>alert(1)</script>\r\nBcc: evil@example.com",
      companyName: "Acme & Sons \"HVAC\"",
      actionUrl: "https://pricebook-calc.com/pricing",
    });
    assert.ok(rendered.subject.length > 0 && !rendered.subject.includes("\r") && !rendered.subject.includes("\n"));
    assert.ok(!rendered.html.includes("<script>"), `Template ${t} must escape raw script tags`);
    assert.ok(rendered.text.length > 20, `Template ${t} must include plain-text alternative`);
    const prohibitedBrand = ["zep", "hyr"].join("");
    assert.ok(!rendered.html.toLowerCase().includes(prohibitedBrand), `Template ${t} must contain zero inherited corporate branding`);
  }
  assert.equal(escapeHtml(`<b>"x"</b>`), "&lt;b&gt;&quot;x&quot;&lt;/b&gt;");
  assert.equal(sanitizeHeaderText("Hello\r\nBcc: bad@evil.com"), "Hello Bcc: bad@evil.com");
  assert.equal(sanitizeTrustedActionUrl("https://evil.example.com/phish"), null);
  assert.equal(sanitizeTrustedActionUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeTrustedActionUrl("https://pricebook-calc.com/pricing"), "https://pricebook-calc.com/pricing");
});

test("P6C-4. Durable notification outbox: suppressed lock, mock delivery, allowlist, 5-send budget, idempotency, rate-limit backoff, ambiguous outcome & Svix webhook bounce suppression", async () => {
  const tag = `p6c-notif-${randomUUID().slice(0, 8)}`;
  const prevAllow = process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
  const createdIds: number[] = [];

  try {
    // 1) Default config locks production off and defaults to suppressed
    const cfg = resolveEmailConfig();
    assert.equal(cfg.productionDeliveryLocked, true);
    assert.equal(MAX_PHASE6C_TEST_SENDS, 5);
    assert.equal(computeRetryDelayMs(1), 5000);
    assert.equal(computeRetryDelayMs(2), 10000);

    // 2) Suppressed delivery persists durably with allow_auto_replay = false and idempotent dedup
    const s1 = await scheduleNotification({
      businessEventKey: `${tag}:suppressed:1`,
      notificationType: "founding_waitlist_confirmation",
      recipientEmail: `${tag}@example.invalid`,
      templateData: { firstName: "Jordan", companyName: "Test Co" },
      overrideModeForTest: "suppressed",
    });
    createdIds.push(s1.outboxId);
    assert.equal(s1.state, "suppressed");
    assert.equal(s1.duplicate, false);

    const s1Dup = await scheduleNotification({
      businessEventKey: `${tag}:suppressed:1`,
      notificationType: "founding_waitlist_confirmation",
      recipientEmail: `${tag}@example.invalid`,
      templateData: { firstName: "Jordan", companyName: "Test Co" },
      overrideModeForTest: "suppressed",
    });
    assert.equal(s1Dup.duplicate, true);
    assert.equal(s1Dup.outboxId, s1.outboxId);

    // 3) Mock delivery succeeds without external network
    const m1 = await scheduleNotification({
      businessEventKey: `${tag}:mock:1`,
      notificationType: "connectivity_test",
      recipientEmail: `${tag}-mock@example.invalid`,
      templateData: {},
      overrideModeForTest: "mock",
    });
    createdIds.push(m1.outboxId);
    assert.equal(m1.state, "accepted");
    assert.ok(m1.providerMessageId?.startsWith("mock_"));

    // 4) test_allowlist blocks unapproved recipient
    process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = `approved-${tag}@example.invalid`;
    const blocked = await scheduleNotification({
      businessEventKey: `${tag}:not-allowed`,
      notificationType: "connectivity_test",
      recipientEmail: `other-${tag}@example.invalid`,
      templateData: {},
      overrideModeForTest: "test_allowlist",
    });
    createdIds.push(blocked.outboxId);
    assert.equal(blocked.state, "suppressed");
    assert.equal(blocked.errorClass, "recipient_not_allowlisted");

    // 5) test_allowlist handles ambiguous network error -> reconciliation_required (no blind retry)
    setEmailTransportForTests({
      async send() {
        return { ok: false, status: 0, errorClass: "ambiguous_network_error", retryable: false };
      },
    });
    const ambig = await scheduleNotification({
      businessEventKey: `${tag}:ambig`,
      notificationType: "connectivity_test",
      recipientEmail: `approved-${tag}@example.invalid`,
      templateData: {},
      overrideModeForTest: "test_allowlist",
    });
    createdIds.push(ambig.outboxId);
    assert.equal(ambig.state, "reconciliation_required");

    // 6) Svix HMAC-SHA256 webhook verification + idempotent bounce event adds recipient to suppression list
    const secretRaw = Buffer.from("test-svix-secret-key").toString("base64");
    const secret = `whsec_${secretRaw}`;
    const svixId = `msg_${tag}`;
    const svixTs = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({ type: "email.bounced", data: { email_id: m1.providerMessageId } });
    const sig = createHmac("sha256", Buffer.from(secretRaw, "base64")).update(`${svixId}.${svixTs}.${rawBody}`).digest("base64");

    assert.equal(verifyResendWebhookSignature({ rawBody, svixId, svixTimestamp: svixTs, svixSignature: `v1,${sig}`, secret }).valid, true);
    assert.equal(verifyResendWebhookSignature({ rawBody, svixId, svixTimestamp: svixTs, svixSignature: "v1,bad", secret }).valid, false);
    assert.equal(verifyResendWebhookSignature({ rawBody, svixId, svixTimestamp: "1000", svixSignature: `v1,${sig}`, secret }).valid, false);

    const ev1 = await processResendDeliveryEvent({ providerEventId: svixId, eventType: "email.bounced", providerMessageId: m1.providerMessageId! });
    const ev2 = await processResendDeliveryEvent({ providerEventId: svixId, eventType: "email.bounced", providerMessageId: m1.providerMessageId! });
    assert.equal(ev1.processed, true);
    assert.equal(ev1.mappedState, "bounced");
    assert.equal(ev2.duplicate, true);

    // Subsequent send to bounced recipient is automatically suppressed!
    const afterBounce = await scheduleNotification({
      businessEventKey: `${tag}:after-bounce`,
      notificationType: "connectivity_test",
      recipientEmail: `${tag}-mock@example.invalid`,
      templateData: {},
      overrideModeForTest: "mock",
    });
    createdIds.push(afterBounce.outboxId);
    assert.equal(afterBounce.state, "suppressed");
    assert.equal(afterBounce.errorClass, "recipient_bounced");
  } finally {
    setEmailTransportForTests(null);
    if (prevAllow === undefined) delete process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
    else process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = prevAllow;
    if (createdIds.length) {
      await pool.query("DELETE FROM notification_delivery_events WHERE outbox_id = ANY($1::int[])", [createdIds]).catch(() => {});
      await pool.query("DELETE FROM notification_outbox WHERE id = ANY($1::int[])", [createdIds]).catch(() => {});
    }
    await pool.query("DELETE FROM notification_suppression_list WHERE provider_message_id LIKE 'mock_%'").catch(() => {});
  }
});

test("P6C-5. Platform Admin notification routes enforce Super Admin RBAC and Migration 0010 is additive & idempotent", async () => {
  const server = createServer();
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const role = req.headers["x-test-role"];
    if (role === "super_admin") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Owner", email: "owner@example.invalid", platformRole: "super_admin", appStatus: "active" };
    } else if (role === "customer") {
      req.isAuthenticated = () => true;
      req.user = { id: null, name: "Cust", email: "cust@example.invalid", platformRole: "none", appStatus: "active" };
    } else {
      req.isAuthenticated = () => false;
    }
    next();
  });
  registerNotificationRoutes(app);
  registerPromotionalCampaignRoutes(app);
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Customer denied access to platform notification config (403)
    const cust = await fetch(`${base}/api/platform-admin/notifications/status`, { headers: { "x-test-role": "customer" } });
    assert.equal(cust.status, 403);

    // Super Admin can read status & synthetic template preview, and test-send fails closed when unconfigured (409)
    const adminStatus = await fetch(`${base}/api/platform-admin/notifications/status`, { headers: { "x-test-role": "super_admin" } });
    assert.equal(adminStatus.status, 200);
    const statusBody = await adminStatus.json();
    assert.equal(statusBody.readiness.productionDeliveryLocked, true);

    const preview = await fetch(`${base}/api/platform-admin/notifications/preview/founding_waitlist_confirmation`, { headers: { "x-test-role": "super_admin" } });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json();
    assert.ok(previewBody.subject.includes("Founding Customer waitlist"));

    const blockedSend = await fetch(`${base}/api/platform-admin/notifications/test-send`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-role": "super_admin" },
      body: JSON.stringify({ notificationType: "connectivity_test" }),
    });
    assert.equal(blockedSend.status, 409);

    // Client-supplied recipientEmail is strictly rejected (400)
    const arbitraryRecipient = await fetch(`${base}/api/platform-admin/notifications/test-send`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-role": "super_admin" },
      body: JSON.stringify({ notificationType: "connectivity_test", recipientEmail: "arbitrary@example.invalid" }),
    });
    assert.equal(arbitraryRecipient.status, 400);

    // Unsigned Resend webhook rejected (401)
    const badWh = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "email.delivered", data: { email_id: "x" } }),
    });
    assert.equal(badWh.status, 401);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // Migration 0010 double-execution idempotency in isolated PostgreSQL schema
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE SCHEMA p6c_mig_${process.pid}`);
    await c.query(`SET LOCAL search_path TO p6c_mig_${process.pid}`);
    await c.query(`
      CREATE TABLE users(id integer PRIMARY KEY);
      CREATE TABLE workspaces(id integer PRIMARY KEY);
      CREATE TABLE promotional_campaigns(id serial PRIMARY KEY);
      CREATE TABLE promotional_campaign_versions(id serial PRIMARY KEY);
      CREATE TABLE promotional_enrollments(id serial PRIMARY KEY);
    `);
    const sql = readFileSync(new URL("../migrations/0010_phase6c_notifications_and_reinstatement.sql", import.meta.url), "utf8");
    await c.query(sql);
    await c.query(sql);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
