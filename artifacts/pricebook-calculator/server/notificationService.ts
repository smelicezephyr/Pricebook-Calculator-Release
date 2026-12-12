import type { Express, Request } from "express";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { requireSuperAdmin } from "./platformSecurity";
import {
  EMAIL_TEMPLATE_VERSION,
  NOTIFICATION_TYPES,
  renderEmailTemplate,
  type NotificationType,
} from "./emailTemplates";

export const EMAIL_DELIVERY_MODES = ["suppressed", "mock", "test_allowlist", "production"] as const;
export type EmailDeliveryMode = (typeof EMAIL_DELIVERY_MODES)[number];

export const APPROVED_RESEND_DOMAIN = "notify.pricebook-calc.com" as const;
export const PROPOSED_RESEND_FROM = `Pricebook Calculator <notifications@${APPROVED_RESEND_DOMAIN}>` as const;
export const MAX_PHASE6C_TEST_SENDS = 5 as const;

export const OPTIONAL_PREFERENCE_CATEGORIES = [
  "onboarding_completed",
  "bulk_repricing_completed",
  "bulk_repricing_failed",
  "operational_alerts",
] as const;

/** States that permanently hold or consume a development test-send budget reservation. */
export const BUDGET_CONSUMING_STATES = [
  "reserved",
  "sending",
  "accepted",
  "delivered",
  "deferred",
  "failed",
  "bounced",
  "complained",
  "reconciliation_required",
] as const;

function sha256(val: string): string {
  return createHash("sha256").update(val.trim().toLowerCase()).digest("hex");
}

export function maskEmail(email: string): string {
  const clean = email.trim().toLowerCase();
  const [local, domain] = clean.split("@");
  if (!local || !domain) return "***";
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

/**
 * Resolves server-side email delivery mode.
 * Production mode is HARD-LOCKED OFF regardless of any frontend, header, or admin input.
 */
export function resolveEmailConfig() {
  const isProductionEnv = process.env.NODE_ENV === "production";
  const rawMode = (process.env.EMAIL_DELIVERY_MODE ?? "suppressed").trim().toLowerCase();
  const effectiveMode: EmailDeliveryMode =
    isProductionEnv
      ? "suppressed"
      : rawMode === "mock" || rawMode === "test_allowlist"
        ? rawMode
        : "suppressed";
  const allowlist = (process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const fromAddress = process.env.RESEND_FROM_EMAIL?.trim() || PROPOSED_RESEND_FROM;
  const fromEmailPart = fromAddress.match(/<([^>]+)>/)?.[1] ?? fromAddress;
  const fromDomain = fromEmailPart.split("@")[1]?.toLowerCase() ?? "";
  const replyToAddress = process.env.RESEND_REPLY_TO?.trim() || null;

  return {
    isDevelopmentEnv: !isProductionEnv,
    apiKeyConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
    fromAddressConfigured: Boolean(process.env.RESEND_FROM_EMAIL?.trim()),
    fromAddress,
    fromDomain,
    senderDomainMatchesApproved: fromDomain === APPROVED_RESEND_DOMAIN,
    replyToConfigured: Boolean(replyToAddress),
    replyToAddress,
    replyToMasked: replyToAddress ? maskEmail(replyToAddress) : null,
    webhookSecretConfigured: Boolean(process.env.RESEND_WEBHOOK_SECRET?.trim()),
    approvedDomain: APPROVED_RESEND_DOMAIN,
    domainVerificationStatus: (process.env.RESEND_DOMAIN_VERIFIED === "true" ? "verified_by_owner" : "unverified") as "verified_by_owner" | "unverified",
    deliveryMode: effectiveMode,
    productionDeliveryLocked: true,
    allowlistCount: allowlist.length,
    allowlist,
    allowlistMasked: allowlist.map(maskEmail),
    maxTestSendBudget: MAX_PHASE6C_TEST_SENDS,
  };
}

export interface EmailTransport {
  send: (params: {
    to: string;
    from: string;
    replyTo?: string | null;
    subject: string;
    html: string;
    text: string;
    idempotencyKey: string;
  }) => Promise<{ ok: boolean; status: number; messageId?: string; errorClass?: string; retryable?: boolean }>;
}

const defaultResendTransport: EmailTransport = {
  async send(params) {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    if (!apiKey) {
      return { ok: false, status: 0, errorClass: "missing_api_key", retryable: false };
    }
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": params.idempotencyKey,
        },
        body: JSON.stringify({
          from: params.from,
          to: [params.to],
          reply_to: params.replyTo ?? undefined,
          subject: params.subject,
          html: params.html,
          text: params.text,
        }),
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({} as any));
        return { ok: true, status: res.status, messageId: body.id ?? `resend_${Date.now()}` };
      }
      if (res.status === 429) {
        return { ok: false, status: 429, errorClass: "rate_limited", retryable: true };
      }
      if (res.status >= 500) {
        return { ok: false, status: res.status, errorClass: "provider_5xx", retryable: true };
      }
      return { ok: false, status: res.status, errorClass: `provider_4xx_${res.status}`, retryable: false };
    } catch {
      // Network timeout or ambiguous failure: retain reservation and require reconciliation
      return { ok: false, status: 0, errorClass: "ambiguous_network_error", retryable: false };
    }
  },
};

let activeTransport: EmailTransport = defaultResendTransport;
export function setEmailTransportForTests(transport: EmailTransport | null) {
  activeTransport = transport ?? defaultResendTransport;
}

export function computeRetryDelayMs(attemptCount: number): number {
  const baseMs = 5_000;
  return Math.min(600_000, baseMs * Math.pow(2, Math.max(0, attemptCount - 1)));
}

/**
 * Queries server-authoritative test-send budget metrics for a given environment scope.
 * Never substitutes total outbox record count for consumed test capacity.
 */
export async function getTestBudgetSummary(environmentScope = "development") {
  const { rows: [row] } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE delivery_mode = 'test_allowlist' AND state = ANY($2::text[]))::int AS reserved_or_consumed,
       COUNT(*) FILTER (WHERE delivery_mode = 'test_allowlist' AND state = 'accepted')::int AS accepted_count,
       COUNT(*) FILTER (WHERE delivery_mode = 'test_allowlist' AND state = 'delivered')::int AS delivered_count,
       COUNT(*) FILTER (WHERE delivery_mode = 'test_allowlist' AND state = 'failed')::int AS failed_count,
       COUNT(*) FILTER (WHERE delivery_mode = 'test_allowlist' AND state = 'reconciliation_required')::int AS reconciliation_required_count
     FROM notification_outbox
     WHERE environment = $1`,
    [environmentScope, [...BUDGET_CONSUMING_STATES]],
  );
  const reservedOrConsumed = Number(row?.reserved_or_consumed ?? 0);
  return {
    totalAuthorizedBudget: MAX_PHASE6C_TEST_SENDS,
    reservedOrConsumed,
    remaining: Math.max(0, MAX_PHASE6C_TEST_SENDS - reservedOrConsumed),
    acceptedCount: Number(row?.accepted_count ?? 0),
    deliveredCount: Number(row?.delivered_count ?? 0),
    failedCount: Number(row?.failed_count ?? 0),
    reconciliationRequiredCount: Number(row?.reconciliation_required_count ?? 0),
  };
}

/**
 * Durable PostgreSQL outbox scheduling with ATOMIC database-level budget enforcement:
 * - Transaction-scoped `pg_advisory_xact_lock` serializes budget check + reservation across
 *   concurrent requests, processes, workflow restarts, and separate DB connections.
 * - Transaction commits BEFORE any external network call (lock is never held during I/O).
 * - Duplicate business_event_key never consumes a second reservation.
 * - Failed, deferred, and reconciliation_required rows retain their reservation permanently.
 * - Suppressed and mock notifications never consume the actual test-send budget.
 * - Fails closed if the DB reservation cannot be established.
 */
export async function scheduleNotification(params: {
  businessEventKey: string;
  notificationType: NotificationType;
  recipientEmail: string;
  templateData: Record<string, unknown>;
  correlationId?: string;
  overrideModeForTest?: EmailDeliveryMode;
  environmentScopeForTest?: string;
}): Promise<{
  outboxId: number;
  duplicate: boolean;
  reservedBudget: boolean;
  state: string;
  deliveryMode: EmailDeliveryMode;
  providerMessageId: string | null;
  errorClass: string | null;
}> {
  const cfg = resolveEmailConfig();
  const envScope = params.environmentScopeForTest ?? "development";

  // Hard-block production environment unconditionally
  if (!cfg.isDevelopmentEnv && !params.environmentScopeForTest) {
    throw new Error("Transactional email delivery is disabled in production.");
  }

  const mode = params.overrideModeForTest && params.overrideModeForTest !== "production"
    ? params.overrideModeForTest
    : cfg.deliveryMode;
  const recipientNorm = params.recipientEmail.trim().toLowerCase();
  const recipientHash = sha256(recipientNorm);
  const masked = maskEmail(recipientNorm);

  // Non-budget paths (suppressed / mock) still deduplicate on business_event_key
  if (mode === "suppressed" || mode === "mock") {
    const { rows: [existing] } = await pool.query(
      `SELECT id, state, delivery_mode, provider_message_id, last_error_class
       FROM notification_outbox WHERE business_event_key = $1`,
      [params.businessEventKey],
    );
    if (existing) {
      return {
        outboxId: existing.id,
        duplicate: true,
        reservedBudget: false,
        state: existing.state,
        deliveryMode: existing.delivery_mode,
        providerMessageId: existing.provider_message_id,
        errorClass: existing.last_error_class,
      };
    }

    const { rows: [suppressedRecipient] } = await pool.query(
      `SELECT reason FROM notification_suppression_list WHERE recipient_hash = $1 AND resolved_at IS NULL`,
      [recipientHash],
    );
    if (suppressedRecipient) {
      const { rows: [ins] } = await pool.query(
        `INSERT INTO notification_outbox (
           business_event_key, notification_type, recipient_email_masked, recipient_hash,
           template_version, environment, delivery_mode, state, last_error_class, correlation_id, allow_auto_replay
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'suppressed', $8, $9, false)
         RETURNING id`,
        [params.businessEventKey, params.notificationType, masked, recipientHash, EMAIL_TEMPLATE_VERSION, envScope, mode, `recipient_${suppressedRecipient.reason}`, params.correlationId ?? null],
      );
      return { outboxId: ins.id, duplicate: false, reservedBudget: false, state: "suppressed", deliveryMode: mode, providerMessageId: null, errorClass: `recipient_${suppressedRecipient.reason}` };
    }

    if (mode === "suppressed") {
      const { rows: [ins] } = await pool.query(
        `INSERT INTO notification_outbox (
           business_event_key, notification_type, recipient_email_masked, recipient_hash,
           template_version, environment, delivery_mode, state, correlation_id, allow_auto_replay
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'suppressed', 'suppressed', $7, false)
         RETURNING id`,
        [params.businessEventKey, params.notificationType, masked, recipientHash, EMAIL_TEMPLATE_VERSION, envScope, params.correlationId ?? null],
      );
      return { outboxId: ins.id, duplicate: false, reservedBudget: false, state: "suppressed", deliveryMode: "suppressed", providerMessageId: null, errorClass: null };
    }

    // mock mode
    const rendered = renderEmailTemplate(params.notificationType, params.templateData);
    const mockId = `mock_${sha256(params.businessEventKey).slice(0, 12)}`;
    const { rows: [ins] } = await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, attempt_count, provider_message_id, correlation_id, allow_auto_replay
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'mock', 'accepted', 1, $7, $8, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, envScope, mockId, params.correlationId ?? null],
    );
    return { outboxId: ins.id, duplicate: false, reservedBudget: false, state: "accepted", deliveryMode: "mock", providerMessageId: mockId, errorClass: null };
  }

  // === test_allowlist MODE: ATOMIC DATABASE RESERVATION BEFORE ANY EXTERNAL PROVIDER CALL ===
  const rendered = renderEmailTemplate(params.notificationType, params.templateData);
  const lockKey = `notification-test-budget:${envScope}`;

  let reservedOutboxId: number | null = null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);

    // 1) Duplicate business_event_key returns existing row without consuming additional budget
    const { rows: [existing] } = await client.query(
      `SELECT id, state, delivery_mode, provider_message_id, last_error_class
       FROM notification_outbox WHERE business_event_key = $1`,
      [params.businessEventKey],
    );
    if (existing) {
      await client.query("COMMIT");
      return {
        outboxId: existing.id,
        duplicate: true,
        reservedBudget: false,
        state: existing.state,
        deliveryMode: existing.delivery_mode,
        providerMessageId: existing.provider_message_id,
        errorClass: existing.last_error_class,
      };
    }

    // 2) Server-side recipient allowlist check BEFORE consuming budget
    if (!cfg.allowlist.includes(recipientNorm)) {
      const { rows: [ins] } = await client.query(
        `INSERT INTO notification_outbox (
           business_event_key, notification_type, recipient_email_masked, recipient_hash,
           template_version, environment, delivery_mode, state, last_error_class, correlation_id, allow_auto_replay
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'test_allowlist', 'suppressed', 'recipient_not_allowlisted', $7, false)
         RETURNING id`,
        [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, envScope, params.correlationId ?? null],
      );
      await client.query("COMMIT");
      return { outboxId: ins.id, duplicate: false, reservedBudget: false, state: "suppressed", deliveryMode: "test_allowlist", providerMessageId: null, errorClass: "recipient_not_allowlisted" };
    }

    // 3) Bounce/complaint suppression check BEFORE consuming budget
    const { rows: [suppressedRecipient] } = await client.query(
      `SELECT reason FROM notification_suppression_list WHERE recipient_hash = $1 AND resolved_at IS NULL`,
      [recipientHash],
    );
    if (suppressedRecipient) {
      const { rows: [ins] } = await client.query(
        `INSERT INTO notification_outbox (
           business_event_key, notification_type, recipient_email_masked, recipient_hash,
           template_version, environment, delivery_mode, state, last_error_class, correlation_id, allow_auto_replay
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'test_allowlist', 'suppressed', $7, $8, false)
         RETURNING id`,
        [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, envScope, `recipient_${suppressedRecipient.reason}`, params.correlationId ?? null],
      );
      await client.query("COMMIT");
      return { outboxId: ins.id, duplicate: false, reservedBudget: false, state: "suppressed", deliveryMode: "test_allowlist", providerMessageId: null, errorClass: `recipient_${suppressedRecipient.reason}` };
    }

    // 4) Atomic cumulative budget check across ALL budget-consuming states (failed & reconciliation_required keep their slot)
    const { rows: [budgetRow] } = await client.query(
      `SELECT COUNT(*)::int AS used
       FROM notification_outbox
       WHERE environment = $1 AND delivery_mode = 'test_allowlist' AND state = ANY($2::text[])`,
      [envScope, [...BUDGET_CONSUMING_STATES]],
    );
    if (Number(budgetRow?.used ?? 0) >= cfg.maxTestSendBudget) {
      const { rows: [ins] } = await client.query(
        `INSERT INTO notification_outbox (
           business_event_key, notification_type, recipient_email_masked, recipient_hash,
           template_version, environment, delivery_mode, state, last_error_class, correlation_id, allow_auto_replay
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'test_allowlist', 'suppressed', 'test_send_budget_exceeded', $7, false)
         RETURNING id`,
        [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, envScope, params.correlationId ?? null],
      );
      await client.query("COMMIT");
      return { outboxId: ins.id, duplicate: false, reservedBudget: false, state: "suppressed", deliveryMode: "test_allowlist", providerMessageId: null, errorClass: "test_send_budget_exceeded" };
    }

    // 5) Atomically insert 'reserved' row and COMMIT before releasing lock and calling provider!
    const { rows: [row] } = await client.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, attempt_count, correlation_id, allow_auto_replay
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'test_allowlist', 'reserved', 0, $7, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, envScope, params.correlationId ?? null],
    );
    reservedOutboxId = row.id;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Fail closed: never invoke provider if database reservation failed
    throw err;
  } finally {
    client.release();
  }

  // === OUTSIDE TRANSACTION: Perform external provider call with Idempotency-Key ===
  await pool.query(
    `UPDATE notification_outbox SET state = 'sending', attempt_count = 1, updated_at = now() WHERE id = $1`,
    [reservedOutboxId],
  );

  const sendResult = await activeTransport.send({
    to: recipientNorm,
    from: cfg.fromAddress,
    replyTo: cfg.replyToAddress,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: params.businessEventKey,
  });

  const finalState = sendResult.ok
    ? "accepted"
    : sendResult.errorClass === "ambiguous_network_error"
      ? "reconciliation_required"
      : sendResult.retryable
        ? "deferred"
        : "failed";
  const nextAttempt = sendResult.retryable ? new Date(Date.now() + computeRetryDelayMs(1)) : null;

  await pool.query(
    `UPDATE notification_outbox
     SET state = $2, provider_message_id = $3, last_error_class = $4, next_attempt_at = $5, updated_at = now()
     WHERE id = $1`,
    [reservedOutboxId, finalState, sendResult.messageId ?? null, sendResult.errorClass ?? null, nextAttempt],
  );

  return {
    outboxId: reservedOutboxId!,
    duplicate: false,
    reservedBudget: true,
    state: finalState,
    deliveryMode: "test_allowlist",
    providerMessageId: sendResult.messageId ?? null,
    errorClass: sendResult.errorClass ?? null,
  };
}

/**
 * Retries a previously reserved/deferred notification reusing the EXACT original outbox reservation
 * and original provider Idempotency-Key (never consumes a second budget slot).
 * Refuses to retry reconciliation_required, bounced, complained, or max_attempts-exhausted rows.
 */
export async function retryReservedNotification(params: {
  outboxId: number;
  recipientEmail: string;
  templateData: Record<string, unknown>;
}): Promise<{
  retried: boolean;
  state: string;
  attemptCount: number;
  providerMessageId: string | null;
  errorClass: string | null;
}> {
  const cfg = resolveEmailConfig();
  const { rows: [row] } = await pool.query(
    `SELECT * FROM notification_outbox WHERE id = $1`,
    [params.outboxId],
  );
  if (!row) throw new Error("Outbox reservation not found.");
  if (row.state !== "deferred" && row.state !== "reserved") {
    return {
      retried: false,
      state: row.state,
      attemptCount: Number(row.attempt_count),
      providerMessageId: row.provider_message_id,
      errorClass: "state_not_retryable",
    };
  }
  if (Number(row.attempt_count) >= Number(row.max_attempts)) {
    await pool.query(`UPDATE notification_outbox SET state = 'failed', last_error_class = 'max_attempts_exhausted', updated_at = now() WHERE id = $1`, [row.id]);
    return { retried: false, state: "failed", attemptCount: Number(row.attempt_count), providerMessageId: null, errorClass: "max_attempts_exhausted" };
  }

  const nextAttemptCount = Number(row.attempt_count) + 1;
  await pool.query(`UPDATE notification_outbox SET state = 'sending', attempt_count = $2, updated_at = now() WHERE id = $1`, [row.id, nextAttemptCount]);

  const rendered = renderEmailTemplate(row.notification_type as NotificationType, params.templateData);
  const sendResult = await activeTransport.send({
    to: params.recipientEmail.trim().toLowerCase(),
    from: cfg.fromAddress,
    replyTo: cfg.replyToAddress,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: row.business_event_key,
  });

  const finalState = sendResult.ok
    ? "accepted"
    : sendResult.errorClass === "ambiguous_network_error"
      ? "reconciliation_required"
      : sendResult.retryable && nextAttemptCount < Number(row.max_attempts)
        ? "deferred"
        : "failed";
  const nextRetryAt = finalState === "deferred" ? new Date(Date.now() + computeRetryDelayMs(nextAttemptCount)) : null;

  await pool.query(
    `UPDATE notification_outbox
     SET state = $2, provider_message_id = COALESCE($3, provider_message_id), last_error_class = $4, next_attempt_at = $5, updated_at = now()
     WHERE id = $1`,
    [row.id, finalState, sendResult.messageId ?? null, sendResult.errorClass ?? null, nextRetryAt],
  );

  return {
    retried: true,
    state: finalState,
    attemptCount: nextAttemptCount,
    providerMessageId: sendResult.messageId ?? null,
    errorClass: sendResult.errorClass ?? null,
  };
}

export function verifyResendWebhookSignature(params: {
  rawBody: string;
  svixId: string | undefined;
  svixTimestamp: string | undefined;
  svixSignature: string | undefined;
  secret: string;
  nowSec?: number;
}): { valid: boolean; reason?: string } {
  if (!params.svixId || !params.svixTimestamp || !params.svixSignature || !params.secret) {
    return { valid: false, reason: "Missing required Svix signature headers or webhook secret." };
  }
  const ts = Number(params.svixTimestamp);
  const now = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 300) {
    return { valid: false, reason: "Webhook timestamp outside 5-minute replay tolerance." };
  }

  const secretKey = params.secret.startsWith("whsec_")
    ? Buffer.from(params.secret.slice(6), "base64")
    : Buffer.from(params.secret, "utf8");
  const signedContent = `${params.svixId}.${params.svixTimestamp}.${params.rawBody}`;
  const expectedSig = createHmac("sha256", secretKey).update(signedContent).digest("base64");

  const candidates = params.svixSignature.split(" ").map((part) => part.replace(/^v1,/, ""));
  for (const cand of candidates) {
    const a = Buffer.from(cand, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length === b.length && timingSafeEqual(a, b)) {
      return { valid: true };
    }
  }
  return { valid: false, reason: "Invalid webhook signature." };
}

export async function processResendDeliveryEvent(params: {
  providerEventId: string;
  eventType: string;
  providerMessageId: string;
}): Promise<{ processed: boolean; duplicate: boolean; mappedState: string | null }> {
  const stateMap: Record<string, string> = {
    "email.sent": "accepted",
    "email.delivered": "delivered",
    "email.delivery_delayed": "deferred",
    "email.bounced": "bounced",
    "email.complained": "complained",
    "email.failed": "failed",
  };
  const mappedState = stateMap[params.eventType] ?? null;

  const { rows: [dup] } = await pool.query(
    `SELECT id FROM notification_delivery_events WHERE provider_event_id = $1`,
    [params.providerEventId],
  );
  if (dup) return { processed: false, duplicate: true, mappedState };

  const { rows: [outbox] } = await pool.query(
    `SELECT id, recipient_hash FROM notification_outbox WHERE provider_message_id = $1 LIMIT 1`,
    [params.providerMessageId],
  );

  await pool.query(
    `INSERT INTO notification_delivery_events (provider_event_id, outbox_id, provider_message_id, event_type, environment, payload_summary)
     VALUES ($1, $2, $3, $4, 'development', $5::jsonb)`,
    [params.providerEventId, outbox?.id ?? null, params.providerMessageId, params.eventType, JSON.stringify({ eventType: params.eventType })],
  );

  if (outbox && mappedState) {
    await pool.query(
      `UPDATE notification_outbox SET state = $2, updated_at = now() WHERE id = $1`,
      [outbox.id, mappedState],
    );
    if (mappedState === "bounced" || mappedState === "complained") {
      await pool.query(
        `INSERT INTO notification_suppression_list (recipient_hash, reason, provider_message_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (recipient_hash) DO UPDATE SET reason = EXCLUDED.reason, provider_message_id = EXCLUDED.provider_message_id, resolved_at = NULL`,
        [outbox.recipient_hash, mappedState, params.providerMessageId],
      );
    }
  }

  return { processed: true, duplicate: false, mappedState };
}

export function registerNotificationRoutes(app: Express) {
  // Platform Super Admin: Full readiness, server-authoritative budget, warnings, templates & delivery audit history
  app.get("/api/platform-admin/notifications/status", requireSuperAdmin, async (_req, res) => {
    try {
      const cfg = resolveEmailConfig();
      const budget = await getTestBudgetSummary("development");
      const primaryRecipient = cfg.allowlist[0] ?? null;
      let recipientSuppressed = false;
      if (primaryRecipient) {
        const { rows: [sup] } = await pool.query(
          `SELECT id FROM notification_suppression_list WHERE recipient_hash = $1 AND resolved_at IS NULL`,
          [sha256(primaryRecipient)],
        );
        recipientSuppressed = Boolean(sup);
      }

      const { rows: history } = await pool.query(
        `SELECT id, business_event_key, notification_type, recipient_email_masked, template_version,
                delivery_mode, state, attempt_count, provider_message_id, last_error_class, created_at, updated_at
         FROM notification_outbox
         WHERE environment = 'development'
         ORDER BY created_at DESC LIMIT 100`,
      );
      const { rows: [lastTest] } = await pool.query(
        `SELECT updated_at, provider_message_id FROM notification_outbox
         WHERE environment = 'development' AND delivery_mode = 'test_allowlist' AND state IN ('accepted', 'delivered')
         ORDER BY updated_at DESC LIMIT 1`,
      );

      const disabledReasons: string[] = [];
      const warnings: string[] = [];
      if (!cfg.isDevelopmentEnv) disabledReasons.push("Controlled testing is only permitted in the development environment.");
      if (cfg.deliveryMode !== "test_allowlist") disabledReasons.push(`Delivery mode is currently '${cfg.deliveryMode}'. Change EMAIL_DELIVERY_MODE to 'test_allowlist' after owner approval to enable controlled testing.`);
      if (!cfg.apiKeyConfigured) {
        disabledReasons.push("RESEND_API_KEY is not configured in Replit Secrets.");
        warnings.push("Add a domain-scoped sending-only RESEND_API_KEY to Replit Secrets.");
      }
      if (!cfg.fromAddressConfigured || !cfg.senderDomainMatchesApproved) {
        disabledReasons.push(`Sender address must use approved domain ${cfg.approvedDomain}.`);
        warnings.push(`Configure RESEND_FROM_EMAIL using @${cfg.approvedDomain}.`);
      }
      if (cfg.domainVerificationStatus !== "verified_by_owner") {
        disabledReasons.push("Sending domain verification has not been confirmed (RESEND_DOMAIN_VERIFIED=true).");
        warnings.push("Verify DNS records for notify.pricebook-calc.com in Resend and set RESEND_DOMAIN_VERIFIED=true.");
      }
      if (cfg.allowlistCount !== 1) {
        disabledReasons.push("Exactly one approved test recipient must be configured in EMAIL_TEST_RECIPIENT_ALLOWLIST.");
        warnings.push("Configure a single owner-controlled test recipient in EMAIL_TEST_RECIPIENT_ALLOWLIST.");
      }
      if (recipientSuppressed) disabledReasons.push("The approved test recipient is currently on the bounce/complaint suppression list.");
      if (budget.remaining <= 0) disabledReasons.push(`Cumulative development test budget (${budget.totalAuthorizedBudget}) is exhausted.`);
      if (!cfg.webhookSecretConfigured) {
        warnings.push("RESEND_WEBHOOK_SECRET is not configured. Outbound connectivity tests work without it, but verified delivery/bounce webhook reporting requires webhook setup.");
      }

      res.json({
        readiness: {
          isDevelopmentEnv: cfg.isDevelopmentEnv,
          apiKeyConfigured: cfg.apiKeyConfigured,
          fromAddressConfigured: cfg.fromAddressConfigured,
          fromAddress: cfg.fromAddress,
          senderDomainMatchesApproved: cfg.senderDomainMatchesApproved,
          approvedDomain: cfg.approvedDomain,
          domainVerificationStatus: cfg.domainVerificationStatus,
          domainVerificationNote:
            cfg.domainVerificationStatus === "verified_by_owner"
              ? "Confirmed by owner configuration (not independently queried via Resend admin API; sending-only key preserved)."
              : "Not yet verified.",
          replyToConfigured: cfg.replyToConfigured,
          replyToMasked: cfg.replyToMasked,
          webhookSecretConfigured: cfg.webhookSecretConfigured,
          testRecipientConfigured: cfg.allowlistCount === 1,
          testRecipientMasked: cfg.allowlistMasked[0] ?? null,
          testRecipientSuppressed: recipientSuppressed,
          deliveryMode: cfg.deliveryMode,
          productionDeliveryLocked: true,
          maxTestSendBudget: cfg.maxTestSendBudget,
          canSendControlledTest: disabledReasons.length === 0,
          disabledReasons,
          warnings,
          lastSuccessfulControlledTest: lastTest?.updated_at ?? null,
        },
        budget,
        availableTypes: NOTIFICATION_TYPES,
        templateVersion: EMAIL_TEMPLATE_VERSION,
        history: history.map((h: any) => ({
          ...h,
          reconciliationStatus:
            h.state === "reconciliation_required"
              ? "reconciliation_required"
              : h.state === "accepted"
                ? "accepted_awaiting_delivery_event"
                : h.state === "delivered"
                  ? "verified_delivered"
                  : "not_applicable",
        })),
      });
    } catch {
      res.status(500).json({ message: "Unable to load notification status." });
    }
  });

  // Platform Super Admin: Render synthetic preview of any notification template (never sends email)
  app.get("/api/platform-admin/notifications/preview/:type", requireSuperAdmin, (req, res) => {
    const rawType = req.params.type as NotificationType;
    if (!NOTIFICATION_TYPES.includes(rawType)) {
      return res.status(400).json({ message: "Unsupported notification template type." });
    }
    const rendered = renderEmailTemplate(rawType, {
      firstName: "Alex",
      companyName: "Synthetic Mechanical Co.",
      planName: "Growth",
      billingInterval: "annual",
      standardRenewalPrice: "$2,490/year",
      promoExpiresAt: "2027-12-12",
      daysRemaining: 30,
      inquiryType: "founding_customer",
      prospectName: "Alex Jordan",
      businessEmail: "alex@synthetic.invalid",
      tenantCount: "2–3 locations",
      actionUrl: "https://pricebook-calc.com/pricing",
    });
    res.json(rendered);
  });

  // Platform Super Admin: Controlled connectivity test send
  // Recipient is STRICTLY server-determined from EMAIL_TEST_RECIPIENT_ALLOWLIST (no arbitrary recipient accepted).
  app.post("/api/platform-admin/notifications/test-send", requireSuperAdmin, async (req, res) => {
    try {
      const cfg = resolveEmailConfig();
      const schema = z.object({
        notificationType: z.enum(["connectivity_test"]).default("connectivity_test"),
        idempotencyKey: z.string().trim().min(8).max(120).optional(),
      }).strict();
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ message: "Only server-directed connectivity_test notifications are permitted here; recipient cannot be supplied by client." });
      }

      if (
        !cfg.isDevelopmentEnv ||
        !cfg.apiKeyConfigured ||
        !cfg.senderDomainMatchesApproved ||
        cfg.domainVerificationStatus !== "verified_by_owner" ||
        cfg.deliveryMode !== "test_allowlist" ||
        cfg.allowlistCount !== 1
      ) {
        return res.status(409).json({
          message: "Controlled test delivery is blocked: requires development environment, EMAIL_DELIVERY_MODE=test_allowlist, RESEND_API_KEY, verified notify.pricebook-calc.com sender, and exactly one allowlisted test recipient.",
        });
      }

      const serverRecipient = cfg.allowlist[0];
      const eventKey = parsed.data.idempotencyKey
        ? `controlled-test:${parsed.data.idempotencyKey}`
        : `controlled-test:connectivity_test:${Date.now()}`;

      const result = await scheduleNotification({
        businessEventKey: eventKey,
        notificationType: parsed.data.notificationType,
        recipientEmail: serverRecipient,
        templateData: { firstName: "Owner", companyName: "Synthetic Mechanical Co.", planName: "Growth" },
      });

      const budget = await getTestBudgetSummary("development");
      const status = result.errorClass === "test_send_budget_exceeded" || result.errorClass?.startsWith("recipient_") ? 409 : 200;
      return res.status(status).json({ ...result, budget });
    } catch {
      res.status(500).json({ message: "Unable to process controlled test email." });
    }
  });

  // Workspace user optional notification preferences
  app.get("/api/notifications/preferences", async (req: Request, res) => {
    if (!req.isAuthenticated?.() || !req.user?.id) return res.status(401).json({ message: "Not authenticated" });
    const { rows } = await pool.query(
      `SELECT category, enabled, updated_at FROM notification_preferences WHERE user_id = $1 ORDER BY category ASC`,
      [req.user.id],
    );
    res.json({ optionalCategories: OPTIONAL_PREFERENCE_CATEGORIES, preferences: rows });
  });

  app.put("/api/notifications/preferences", async (req: Request, res) => {
    if (!req.isAuthenticated?.() || !req.user?.id) return res.status(401).json({ message: "Not authenticated" });
    const schema = z.object({
      category: z.enum(OPTIONAL_PREFERENCE_CATEGORIES),
      enabled: z.boolean(),
    }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Only optional operational notification categories can be modified." });

    await pool.query(
      `INSERT INTO notification_preferences (workspace_id, user_id, category, enabled, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (workspace_id, user_id, category) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
      [(req.user as any).workspaceId ?? null, req.user.id, parsed.data.category, parsed.data.enabled],
    );
    res.json({ ok: true, category: parsed.data.category, enabled: parsed.data.enabled });
  });

  // Resend delivery webhook endpoint (Svix HMAC-SHA256 verified, idempotent)
  app.post("/api/webhooks/resend", async (req: Request, res) => {
    const secret = process.env.RESEND_WEBHOOK_SECRET?.trim() ?? "";
    const rawBody = typeof (req as any).rawBody === "string"
      ? (req as any).rawBody
      : Buffer.isBuffer((req as any).rawBody)
        ? (req as any).rawBody.toString("utf8")
        : JSON.stringify(req.body ?? {});

    if (rawBody.length > 100_000) return res.status(413).json({ message: "Payload too large." });

    const check = verifyResendWebhookSignature({
      rawBody,
      svixId: req.header("svix-id"),
      svixTimestamp: req.header("svix-timestamp"),
      svixSignature: req.header("svix-signature"),
      secret,
    });
    if (!check.valid) return res.status(401).json({ message: check.reason ?? "Unauthorized webhook." });

    const body = typeof req.body === "object" && req.body ? req.body : JSON.parse(rawBody);
    const eventType = String(body.type ?? "");
    const providerMessageId = String(body.data?.email_id ?? "");
    const providerEventId = req.header("svix-id")!;
    if (!eventType || !providerMessageId) return res.status(400).json({ message: "Malformed Resend webhook payload." });

    const outcome = await processResendDeliveryEvent({ providerEventId, eventType, providerMessageId });
    res.json({ received: true, ...outcome });
  });
}
