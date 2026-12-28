import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { requireSuperAdmin } from "./platformSecurity";
import { assertExternalServiceAllowed } from "./testDbGuard";
import { isDeliveryEligible, isDeployedRuntime, resolveDeliveryEnvironment } from "./deliveryEnvironment";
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
 * `isDevelopmentEnv` means "eligible to deliver" and is false for any environment that is not clearly development.
 */
export function resolveEmailConfig() {
  const environmentClass = resolveDeliveryEnvironment();
  const eligible = isDeliveryEligible();
  const rawMode = (process.env.EMAIL_DELIVERY_MODE ?? "suppressed").trim().toLowerCase();
  const effectiveMode: EmailDeliveryMode =
    !eligible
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
    environmentClass,
    isDevelopmentEnv: eligible,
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

const UNCONFIRMED = "unconfirmed_provider_response";
const isProviderMessageId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);

/** A successful response counts only when it names the message. An identifier is never invented. */
export async function interpretProviderResponse(res: Pick<globalThis.Response, "ok" | "status" | "json">) {
  if (res.ok) {
    const id = await res.json().then((body: any) => body?.id, () => undefined);
    return isProviderMessageId(id)
      ? { ok: true, status: res.status, messageId: id }
      : { ok: false, status: res.status, errorClass: UNCONFIRMED, retryable: false };
  }
  if (res.status === 429) return { ok: false, status: 429, errorClass: "rate_limited", retryable: true };
  if (res.status >= 500) return { ok: false, status: res.status, errorClass: "provider_5xx", retryable: true };
  return { ok: false, status: res.status, errorClass: `provider_4xx_${res.status}`, retryable: false };
}

/**
 * The last check before the network, applied whatever a caller or test override asked for: an eligible
 * environment, a configured test_allowlist mode and an allowlisted recipient.
 */
export function providerSendPermitted(recipient: string): boolean {
  const cfg = resolveEmailConfig();
  return cfg.isDevelopmentEnv && !isDeployedRuntime() && cfg.deliveryMode === "test_allowlist" &&
    cfg.allowlist.includes(recipient.trim().toLowerCase());
}

const defaultResendTransport: EmailTransport = {
  async send(params) {
    if (!providerSendPermitted(params.to)) return { ok: false, status: 0, errorClass: "delivery_not_permitted", retryable: false };
    assertExternalServiceAllowed("resend");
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
      return await interpretProviderResponse(res);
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

export type NotificationEnvironment = "production" | "development";

export function resolveActiveNotificationEnvironment(
  cfg: ReturnType<typeof resolveEmailConfig> = resolveEmailConfig(),
): NotificationEnvironment {
  // Which records to report. An unresolved workspace still reports development, with delivery off.
  return cfg.environmentClass === "production" ? "production" : "development";
}

/**
 * Queries server-authoritative test-send budget metrics for a given environment scope.
 * Never substitutes total outbox record count for consumed test capacity.
 */
export async function getTestBudgetSummary(environmentScope: NotificationEnvironment = "development") {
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
 * Queries environment-scoped delivery overview metrics.
 * - `currentStateCounts`: mutually exclusive counts of `notification_outbox.state` rows
 *   for the active environment (each outbox record is counted in exactly one metric).
 * - `historicalEventTotals`: counts of deduplicated `notification_delivery_events` rows
 *   for the active environment (clearly separated from current-state counts).
 */
export async function getDeliveryOverviewMetrics(environmentScope: NotificationEnvironment) {
  const { rows: [outboxRow] } = await pool.query(
    `SELECT
       COUNT(*)::int AS total_outbox,
       COUNT(*) FILTER (WHERE state IN ('reserved', 'pending', 'sending', 'deferred'))::int AS queued_pending,
       COUNT(*) FILTER (WHERE state = 'accepted')::int AS provider_accepted,
       COUNT(*) FILTER (WHERE state = 'delivered')::int AS delivered,
       COUNT(*) FILTER (WHERE state = 'failed')::int AS failed,
       COUNT(*) FILTER (WHERE state = 'bounced')::int AS bounced,
       COUNT(*) FILTER (WHERE state = 'complained')::int AS complaints,
       COUNT(*) FILTER (WHERE state = 'reconciliation_required')::int AS reconciliation_required,
       COUNT(*) FILTER (WHERE state = 'suppressed')::int AS suppressed
     FROM notification_outbox
     WHERE environment = $1`,
    [environmentScope],
  );

  const { rows: [eventRow] } = await pool.query(
    `SELECT
       COUNT(*)::int AS total_events,
       COUNT(*) FILTER (WHERE event_type = 'email.delivered')::int AS delivered_events,
       COUNT(*) FILTER (WHERE event_type = 'email.bounced')::int AS bounced_events,
       COUNT(*) FILTER (WHERE event_type = 'email.complained')::int AS complained_events,
       COUNT(*) FILTER (WHERE event_type = 'email.delivery_delayed')::int AS delayed_events
     FROM notification_delivery_events
     WHERE environment = $1`,
    [environmentScope],
  );

  return {
    environment: environmentScope,
    reportingPeriod: "all_time" as const,
    reportingPeriodLabel: "All-time current outbox state",
    currentStateCounts: {
      queuedPending: Number(outboxRow?.queued_pending ?? 0),
      providerAccepted: Number(outboxRow?.provider_accepted ?? 0),
      delivered: Number(outboxRow?.delivered ?? 0),
      failed: Number(outboxRow?.failed ?? 0),
      bounced: Number(outboxRow?.bounced ?? 0),
      complaints: Number(outboxRow?.complaints ?? 0),
      reconciliationRequired: Number(outboxRow?.reconciliation_required ?? 0),
      suppressed: Number(outboxRow?.suppressed ?? 0),
      totalOutbox: Number(outboxRow?.total_outbox ?? 0),
    },
    historicalEventTotals: {
      totalEvents: Number(eventRow?.total_events ?? 0),
      deliveredEvents: Number(eventRow?.delivered_events ?? 0),
      bouncedEvents: Number(eventRow?.bounced_events ?? 0),
      complainedEvents: Number(eventRow?.complained_events ?? 0),
      delayedEvents: Number(eventRow?.delayed_events ?? 0),
    },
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

  // A test override can never make an ineligible environment deliver.
  const mode: EmailDeliveryMode = !cfg.isDevelopmentEnv
    ? "suppressed"
    : params.overrideModeForTest && params.overrideModeForTest !== "production"
      ? params.overrideModeForTest
      : cfg.deliveryMode;
  // No commercial email is ever scheduled for an inquiry classified as a test record.
  const inquiryRef = /^inquiry:(\d+)$/.exec(params.correlationId ?? "");
  if (inquiryRef) {
    const { rows: [test] } = await pool.query(
      `SELECT 1 FROM sales_inquiries WHERE id = $1 AND COALESCE((to_jsonb(sales_inquiries) ->> 'is_test_record')::boolean, FALSE)`,
      [Number(inquiryRef[1])],
    );
    if (test) throw new Error("test_record_excluded: no email is scheduled for test records");
  }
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

  const outcome = await sendReserved(reservedOutboxId!, {
    to: recipientNorm,
    from: cfg.fromAddress,
    replyTo: cfg.replyToAddress,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: params.businessEventKey,
  }, { attempt: 1, maxAttempts: Number.POSITIVE_INFINITY, environmentScope: envScope });

  return {
    outboxId: reservedOutboxId!,
    duplicate: false,
    reservedBudget: true,
    state: outcome.state,
    deliveryMode: "test_allowlist",
    providerMessageId: outcome.providerMessageId,
    errorClass: outcome.errorClass,
  };
}

/**
 * Hands a row already marked 'sending' to the provider once and records what is actually known. Anything
 * uncertain becomes reconciliation_required, which is never resent automatically. The reservation and
 * idempotency key stay, so a repeat of the same event cannot send again.
 */
async function sendReserved(
  outboxId: number,
  message: Parameters<EmailTransport["send"]>[0],
  options: { attempt: number; maxAttempts: number; environmentScope: string },
): Promise<{ state: string; providerMessageId: string | null; errorClass: string | null }> {
  const result = await activeTransport.send(message)
    .catch(() => ({ ok: false, status: 0, errorClass: "ambiguous_network_error", retryable: false } as Awaited<ReturnType<EmailTransport["send"]>>));
  const providerMessageId = result.ok && isProviderMessageId(result.messageId) ? result.messageId : null;
  const errorClass = result.ok ? (providerMessageId ? null : UNCONFIRMED) : result.errorClass ?? null;
  const state = providerMessageId
    ? "accepted"
    : errorClass === UNCONFIRMED || errorClass === "ambiguous_network_error"
      ? "reconciliation_required"
      : result.retryable && options.attempt < options.maxAttempts
        ? "deferred"
        : "failed";
  const nextAttemptAt = state === "deferred" ? new Date(Date.now() + computeRetryDelayMs(options.attempt)) : null;
  const record = (recordedState: string, recordedError: string | null) => pool.query(
    `UPDATE notification_outbox
     SET state = $2, provider_message_id = COALESCE($3, provider_message_id), last_error_class = $4, next_attempt_at = $5, updated_at = now()
     WHERE id = $1`,
    [outboxId, recordedState, providerMessageId, recordedError, recordedState === "deferred" ? nextAttemptAt : null],
  );

  try {
    await record(state, errorClass);
  } catch {
    // The provider may have the message but the result was not saved. If this also fails the row stays
    // 'sending', which is not retryable either.
    console.warn(`[Email] Outbox ${outboxId} could not record the provider outcome`);
    await record("reconciliation_required", "persistence_failed_after_send").catch(() => {});
    return { state: "reconciliation_required", providerMessageId, errorClass: "persistence_failed_after_send" };
  }

  if (!providerMessageId) return { state, providerMessageId, errorClass };
  // Reconcile verified delivery events that arrived before provider_message_id was persisted.
  const reconciled = await reconcilePendingDeliveryEvents({
    outboxId,
    providerMessageId,
    environmentScope: options.environmentScope,
  }).catch(() => null);
  return { state: reconciled?.finalState || state, providerMessageId, errorClass };
}

/**
 * Retries a previously reserved/deferred notification reusing the EXACT original outbox reservation
 * and original provider Idempotency-Key (never consumes a second budget slot).
 * Refuses to retry reconciliation_required, bounced, complained, or max_attempts-exhausted rows.
 * Only types whose authorization can be re-established now are retried: a delayed message must not outlive
 * the access or preference that allowed it.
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

  const recipient = params.recipientEmail.trim().toLowerCase();
  const refused = (errorClass: string) => ({
    retried: false, state: row.state as string, attemptCount: Number(row.attempt_count),
    providerMessageId: row.provider_message_id as string | null, errorClass,
  });
  if (!cfg.isDevelopmentEnv) return refused("delivery_not_permitted");
  if (sha256(recipient) !== row.recipient_hash) return refused("recipient_mismatch");
  const { rows: [suppressed] } = await pool.query(
    `SELECT 1 FROM notification_suppression_list WHERE recipient_hash = $1 AND resolved_at IS NULL`,
    [row.recipient_hash],
  );
  if (suppressed) return refused("recipient_suppressed");

  // The connectivity test goes only to the allowlisted test recipient and carries no customer context.
  let templateData = params.templateData;
  if (row.notification_type === "push_completed") {
    const { authorizePushRetry } = await import("./email");
    const current = await authorizePushRetry(row.business_event_key, recipient);
    if (!current) return refused("authorization_changed");
    templateData = { ...current };
  } else if (row.notification_type !== "connectivity_test") {
    return refused("authorization_not_verifiable");
  }

  const nextAttemptCount = Number(row.attempt_count) + 1;
  const rendered = renderEmailTemplate(row.notification_type as NotificationType, templateData);
  // Claim the row so two retries cannot both send it.
  const claimed = await pool.query(
    `UPDATE notification_outbox SET state = 'sending', attempt_count = $2, updated_at = now() WHERE id = $1 AND state = $3`,
    [row.id, nextAttemptCount, row.state],
  );
  if (!claimed.rowCount) return refused("state_not_retryable");

  const outcome = await sendReserved(row.id, {
    to: recipient,
    from: cfg.fromAddress,
    replyTo: cfg.replyToAddress,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: row.business_event_key,
  }, { attempt: nextAttemptCount, maxAttempts: Number(row.max_attempts), environmentScope: row.environment });

  return { retried: true, attemptCount: nextAttemptCount, ...outcome };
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

export const RESEND_WEBHOOK_MAX_BYTES = 100_000 as const;

export const SUPPORTED_RESEND_EVENT_STATE_MAP: Readonly<Record<string, string>> = Object.freeze({
  "email.sent": "accepted",
  "email.delivered": "delivered",
  "email.delivery_delayed": "deferred",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.failed": "failed",
});

/**
 * Extracts normalized lowercase sender domain from an RFC 5322 From header or bare email.
 */
export function extractSenderDomain(senderFrom: string | null | undefined): string | null {
  if (!senderFrom || typeof senderFrom !== "string") return null;
  const trimmed = senderFrom.trim();
  if (!trimmed) return null;
  const addr = trimmed.match(/<([^>]+)>/)?.[1] ?? trimmed;
  const atIdx = addr.lastIndexOf("@");
  if (atIdx < 0) return null;
  const domain = addr.slice(atIdx + 1).trim().toLowerCase();
  return domain || null;
}

/**
 * Derives trusted server environment scope for webhook processing.
 * Never trusts environment values supplied inside the webhook payload.
 * Fails closed on ambiguous or unsupported NODE_ENV values.
 */
export function resolveWebhookEnvironment(environmentScopeForTest?: string): string {
  if (environmentScopeForTest) return environmentScopeForTest;
  const raw = (process.env.NODE_ENV ?? "development").trim().toLowerCase();
  // A deployment is production even if NODE_ENV claims development.
  if (raw === "development" || raw === "test" || raw === "") return isDeployedRuntime() ? "production" : "development";
  if (raw === "production") return "production";
  throw new Error(`Unsupported or ambiguous NODE_ENV for webhook processing: '${raw}'.`);
}

/**
 * Centralized, deterministic delivery-state transition policy.
 *
 * Precedence & rationale:
 * - complained (rank 50): Highest severity terminal state; permanent recipient suppression. Never regressed.
 * - bounced    (rank 40): Terminal failure with permanent recipient suppression. Superseded ONLY by complained.
 * - delivered  (rank 30): Verified delivery evidence. Supersedes reserved/sending/accepted/deferred/reconciliation_required/failed.
 *                         Superseded ONLY by bounced or complained (e.g., async post-delivery bounce or spam complaint).
 *                         Never regressed by late sent, delivery_delayed, or failed.
 * - failed     (rank 20): Terminal provider failure without bounce/complaint. Supersedes reserved/sending/accepted/deferred/reconciliation_required.
 *                         Superseded by delivered, bounced, or complained. Never regressed by late sent or delivery_delayed.
 * - deferred   (rank 15): Temporary delivery delay. Supersedes reserved/sending/accepted/reconciliation_required.
 * - accepted   (rank 10): Provider accepted (email.sent). Supersedes reserved/sending/reconciliation_required only.
 */
export function resolveNotificationStateTransition(
  currentState: string,
  incomingState: string,
): { nextState: string; applied: boolean; reason: string } {
  if (currentState === incomingState) {
    return { nextState: currentState, applied: false, reason: "already_in_target_state" };
  }
  const rank: Record<string, number> = {
    suppressed: 0,
    pending: 1,
    reserved: 2,
    sending: 5,
    reconciliation_required: 8,
    accepted: 10,
    deferred: 15,
    failed: 20,
    delivered: 30,
    bounced: 40,
    complained: 50,
  };
  const curRank = rank[currentState] ?? 0;
  const incRank = rank[incomingState] ?? 0;

  if (currentState === "complained") {
    return { nextState: currentState, applied: false, reason: "terminal_complained_preserved" };
  }
  if (currentState === "bounced") {
    if (incomingState === "complained") {
      return { nextState: "complained", applied: true, reason: "bounced_escalated_to_complained" };
    }
    return { nextState: currentState, applied: false, reason: "terminal_bounced_preserved" };
  }
  if (currentState === "delivered") {
    if (incomingState === "bounced" || incomingState === "complained") {
      return { nextState: incomingState, applied: true, reason: `delivered_superseded_by_${incomingState}` };
    }
    return { nextState: currentState, applied: false, reason: "confirmed_delivery_not_regressed" };
  }
  if (currentState === "failed") {
    if (incomingState === "delivered" || incomingState === "bounced" || incomingState === "complained") {
      return { nextState: incomingState, applied: true, reason: `failed_superseded_by_${incomingState}` };
    }
    return { nextState: currentState, applied: false, reason: "terminal_failed_not_regressed" };
  }
  if (incRank > curRank) {
    return { nextState: incomingState, applied: true, reason: "monotonic_progression" };
  }
  return { nextState: currentState, applied: false, reason: "lower_precedence_ignored" };
}

/**
 * Reconciles bounded early-arriving verified delivery events stored with outbox_id IS NULL
 * once the outbound service persists provider_message_id on notification_outbox.
 * Idempotent: once outbox_id is linked, subsequent calls are no-ops.
 */
export async function reconcilePendingDeliveryEvents(params: {
  outboxId: number;
  providerMessageId: string;
  environmentScope?: string;
}): Promise<{ reconciledCount: number; finalState: string | null }> {
  const envScope = resolveWebhookEnvironment(params.environmentScope);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`resend-webhook-msg:${envScope}:${params.providerMessageId}`]);

    const { rows: [outbox] } = await client.query(
      `SELECT id, state, recipient_hash FROM notification_outbox
       WHERE id = $1 AND provider_message_id = $2 AND environment = $3
       FOR UPDATE`,
      [params.outboxId, params.providerMessageId, envScope],
    );
    if (!outbox) {
      await client.query("COMMIT");
      return { reconciledCount: 0, finalState: null };
    }

    const { rows: pending } = await client.query(
      `SELECT id, event_type, payload_summary FROM notification_delivery_events
       WHERE outbox_id IS NULL AND provider_message_id = $1 AND environment = $2
       ORDER BY received_at ASC, id ASC
       LIMIT 25
       FOR UPDATE`,
      [params.providerMessageId, envScope],
    );

    if (pending.length === 0) {
      await client.query("COMMIT");
      return { reconciledCount: 0, finalState: outbox.state };
    }

    let currentState: string = outbox.state;
    for (const ev of pending) {
      const mapped = SUPPORTED_RESEND_EVENT_STATE_MAP[ev.event_type] ?? null;
      let transition = { nextState: currentState, applied: false, reason: "unsupported_event_type" };
      if (mapped) {
        transition = resolveNotificationStateTransition(currentState, mapped);
        if (transition.applied) {
          currentState = transition.nextState;
          await client.query(
            `UPDATE notification_outbox SET state = $2, updated_at = now() WHERE id = $1`,
            [outbox.id, currentState],
          );
        }
        if (mapped === "bounced" || mapped === "complained") {
          await client.query(
            `INSERT INTO notification_suppression_list (recipient_hash, reason, provider_message_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (recipient_hash) DO UPDATE
               SET reason = CASE WHEN notification_suppression_list.reason = 'complained' THEN 'complained' ELSE EXCLUDED.reason END,
                   provider_message_id = EXCLUDED.provider_message_id,
                   resolved_at = NULL`,
            [outbox.recipient_hash, mapped, params.providerMessageId],
          );
        }
      }
      const nextSummary = {
        ...(typeof ev.payload_summary === "object" && ev.payload_summary ? ev.payload_summary : {}),
        correlationStatus: "correlated_via_reconciliation",
        stateTransition: { from: outbox.state, to: currentState, incoming: mapped, applied: transition.applied, reason: transition.reason },
      };
      await client.query(
        `UPDATE notification_delivery_events SET outbox_id = $2, payload_summary = $3::jsonb WHERE id = $1`,
        [ev.id, outbox.id, JSON.stringify(nextSummary)],
      );
    }

    await client.query("COMMIT");
    return { reconciledCount: pending.length, finalState: currentState };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function processResendDeliveryEvent(params: {
  providerEventId: string;
  eventType: string;
  providerMessageId: string;
  senderFrom?: string | null;
  providerEventTimestamp?: string | null;
  environmentScopeForTest?: string;
  txHookForTest?: (stage: "after_event_insert" | "after_outbox_update", client: PoolClient) => Promise<void>;
}): Promise<{
  processed: boolean;
  duplicate: boolean;
  ignored: boolean;
  ignoreReason?: string;
  mappedState: string | null;
  stateChanged: boolean;
  correlated: boolean;
  finalState: string | null;
}> {
  const envScope = resolveWebhookEnvironment(params.environmentScopeForTest);

  // 1) Validate sending domain when supplied: never let unrelated domains touch app records or history
  const senderDomain = extractSenderDomain(params.senderFrom);
  if (senderDomain && senderDomain !== APPROVED_RESEND_DOMAIN) {
    return {
      processed: false,
      duplicate: false,
      ignored: true,
      ignoreReason: "unrelated_sending_domain",
      mappedState: null,
      stateChanged: false,
      correlated: false,
      finalState: null,
    };
  }

  // 2) Safely ignore unsupported event types (e.g., email.opened, email.clicked, email.suppressed)
  const mappedState = SUPPORTED_RESEND_EVENT_STATE_MAP[params.eventType] ?? null;
  if (!mappedState) {
    return {
      processed: false,
      duplicate: false,
      ignored: true,
      ignoreReason: "unsupported_event_type",
      mappedState: null,
      stateChanged: false,
      correlated: false,
      finalState: null,
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize concurrent events targeting the same message within this environment
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`resend-webhook-msg:${envScope}:${params.providerMessageId}`]);

    // 3) Environment-scoped outbox lookup with row lock
    const { rows: [outbox] } = await client.query(
      `SELECT id, state, recipient_hash FROM notification_outbox
       WHERE provider_message_id = $1 AND environment = $2
       LIMIT 1
       FOR UPDATE`,
      [params.providerMessageId, envScope],
    );

    const transition = outbox
      ? resolveNotificationStateTransition(outbox.state, mappedState)
      : { nextState: null, applied: false, reason: "pending_reconciliation" };

    const summary = {
      eventType: params.eventType,
      providerEventTimestamp: params.providerEventTimestamp ?? null,
      senderDomain: senderDomain ?? null,
      correlationStatus: outbox ? "correlated" : "pending_reconciliation",
      stateTransition: outbox
        ? { from: outbox.state, to: transition.nextState, incoming: mappedState, applied: transition.applied, reason: transition.reason }
        : null,
    };

    // 4) Atomic database-enforced deduplication via UNIQUE(provider_event_id) + ON CONFLICT DO NOTHING
    const { rows: [insertedEvent] } = await client.query(
      `INSERT INTO notification_delivery_events (provider_event_id, outbox_id, provider_message_id, event_type, environment, payload_summary)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (provider_event_id) DO NOTHING
       RETURNING id`,
      [params.providerEventId, outbox?.id ?? null, params.providerMessageId, params.eventType, envScope, JSON.stringify(summary)],
    );

    if (!insertedEvent) {
      await client.query("COMMIT");
      return {
        processed: false,
        duplicate: true,
        ignored: false,
        mappedState,
        stateChanged: false,
        correlated: Boolean(outbox),
        finalState: outbox?.state ?? null,
      };
    }

    if (params.txHookForTest) {
      await params.txHookForTest("after_event_insert", client);
    }

    let finalState: string | null = outbox?.state ?? null;
    if (outbox) {
      if (transition.applied && transition.nextState) {
        await client.query(
          `UPDATE notification_outbox SET state = $2, updated_at = now() WHERE id = $1`,
          [outbox.id, transition.nextState],
        );
        finalState = transition.nextState;
      }

      if (params.txHookForTest) {
        await params.txHookForTest("after_outbox_update", client);
      }

      // 5) Bounce/complaint suppression (correlated events only; never cleared by later sent/delivered; complaint never weakened)
      if (mappedState === "bounced" || mappedState === "complained") {
        await client.query(
          `INSERT INTO notification_suppression_list (recipient_hash, reason, provider_message_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (recipient_hash) DO UPDATE
             SET reason = CASE WHEN notification_suppression_list.reason = 'complained' THEN 'complained' ELSE EXCLUDED.reason END,
                 provider_message_id = EXCLUDED.provider_message_id,
                 resolved_at = NULL`,
          [outbox.recipient_hash, mappedState, params.providerMessageId],
        );
      }
    }

    await client.query("COMMIT");
    return {
      processed: true,
      duplicate: false,
      ignored: false,
      mappedState,
      stateChanged: Boolean(outbox && transition.applied),
      correlated: Boolean(outbox),
      finalState,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function registerNotificationRoutes(app: Express) {
  // Platform Super Admin: Environment-aware readiness, delivery overview, optional dev budget, warnings, templates & delivery audit history
  // Active environment is derived EXCLUSIVELY from server-side configuration (never from client headers/query/body).
  app.get("/api/platform-admin/notifications/status", requireSuperAdmin, async (_req, res) => {
    try {
      const cfg = resolveEmailConfig();
      const activeEnvironment = resolveActiveNotificationEnvironment(cfg);
      const isDev = activeEnvironment === "development";

      const deliveryOverview = await getDeliveryOverviewMetrics(activeEnvironment);
      const budget = isDev ? await getTestBudgetSummary("development") : null;

      let recipientSuppressed = false;
      if (isDev) {
        const primaryRecipient = cfg.allowlist[0] ?? null;
        if (primaryRecipient) {
          const { rows: [sup] } = await pool.query(
            `SELECT id FROM notification_suppression_list WHERE recipient_hash = $1 AND resolved_at IS NULL`,
            [sha256(primaryRecipient)],
          );
          recipientSuppressed = Boolean(sup);
        }
      }

      const { rows: history } = await pool.query(
        `SELECT id, business_event_key, notification_type, recipient_email_masked, template_version,
                environment, delivery_mode, state, attempt_count, provider_message_id, last_error_class, created_at, updated_at
         FROM notification_outbox
         WHERE environment = $1
         ORDER BY created_at DESC LIMIT 100`,
        [activeEnvironment],
      );

      const { rows: deliveryEvents } = await pool.query(
        `SELECT id, provider_event_id, outbox_id, provider_message_id, event_type, environment, payload_summary, received_at
         FROM notification_delivery_events
         WHERE environment = $1
         ORDER BY received_at DESC LIMIT 50`,
        [activeEnvironment],
      );

      let lastSuccessfulControlledTest: string | null = null;
      if (isDev) {
        const { rows: [lastTest] } = await pool.query(
          `SELECT updated_at, provider_message_id FROM notification_outbox
           WHERE environment = $1 AND delivery_mode = 'test_allowlist' AND state IN ('accepted', 'delivered')
           ORDER BY updated_at DESC LIMIT 1`,
          ["development"],
        );
        lastSuccessfulControlledTest = lastTest?.updated_at ?? null;
      }

      const disabledReasons: string[] = [];
      const warnings: string[] = [];

      if (isDev && !cfg.isDevelopmentEnv) disabledReasons.push("The runtime environment could not be determined, so delivery is off.");
      if (!cfg.apiKeyConfigured) {
        if (isDev) disabledReasons.push("RESEND_API_KEY is not configured in Replit Secrets.");
        warnings.push("Add a domain-scoped sending-only RESEND_API_KEY to Replit Secrets.");
      }
      if (!cfg.fromAddressConfigured || !cfg.senderDomainMatchesApproved) {
        if (isDev) disabledReasons.push(`Sender address must use approved domain ${cfg.approvedDomain}.`);
        warnings.push(`Configure RESEND_FROM_EMAIL using @${cfg.approvedDomain}.`);
      }
      if (cfg.domainVerificationStatus !== "verified_by_owner") {
        if (isDev) disabledReasons.push("Sending domain verification has not been confirmed (RESEND_DOMAIN_VERIFIED=true).");
        warnings.push("Verify DNS records for notify.pricebook-calc.com in Resend and set RESEND_DOMAIN_VERIFIED=true.");
      }
      if (!cfg.webhookSecretConfigured) {
        warnings.push(
          isDev
            ? "RESEND_WEBHOOK_SECRET is not configured. Outbound connectivity tests work without it, but verified delivery/bounce webhook reporting requires webhook setup."
            : "RESEND_WEBHOOK_SECRET is not configured. Verified delivery, bounce, and complaint webhook event reporting requires webhook configuration.",
        );
      }

      // Development-only controlled testing constraints & instructions (never emitted in production)
      if (isDev) {
        if (cfg.deliveryMode !== "test_allowlist") {
          disabledReasons.push(`Delivery mode is currently '${cfg.deliveryMode}'. Change EMAIL_DELIVERY_MODE to 'test_allowlist' after owner approval to enable controlled testing.`);
        }
        if (cfg.allowlistCount !== 1) {
          disabledReasons.push("Exactly one approved test recipient must be configured in EMAIL_TEST_RECIPIENT_ALLOWLIST.");
          warnings.push("Configure a single owner-controlled test recipient in EMAIL_TEST_RECIPIENT_ALLOWLIST.");
        }
        if (recipientSuppressed) {
          disabledReasons.push("The approved test recipient is currently on the bounce/complaint suppression list.");
        }
        if (budget && budget.remaining <= 0) {
          disabledReasons.push(`Cumulative development test budget (${budget.totalAuthorizedBudget}) is exhausted.`);
        }
      }

      res.json({
        environment: activeEnvironment,
        readiness: {
          environment: activeEnvironment,
          isDevelopmentEnv: isDev,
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
          testRecipientConfigured: isDev ? cfg.allowlistCount === 1 : null,
          testRecipientMasked: isDev ? (cfg.allowlistMasked[0] ?? null) : null,
          testRecipientSuppressed: isDev ? recipientSuppressed : null,
          deliveryMode: cfg.deliveryMode,
          productionDeliveryLocked: true,
          maxTestSendBudget: isDev ? cfg.maxTestSendBudget : null,
          canSendControlledTest: isDev && disabledReasons.length === 0,
          disabledReasons,
          warnings,
          lastSuccessfulControlledTest,
        },
        deliveryOverview,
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
        deliveryEvents,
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

  // Ensure webhook route is registered if caller did not mount registerResendWebhookRoute earlier
  registerResendWebhookRoute(app);
}

const registeredResendWebhookApps = new WeakSet<Express>();

/**
 * Mounts POST /api/webhooks/resend with route-specific raw-body parsing (100,000-byte cap)
 * BEFORE global express.json() and Clerk middleware.
 * - Rejects oversized payloads (> 100,000 bytes) with HTTP 413 before JSON parsing.
 * - Rejects unsupported Content-Type with HTTP 415.
 * - Verifies Svix HMAC-SHA256 signature on untouched raw bytes BEFORE JSON.parse().
 * - Returns HTTP 503 on transient database failures so Resend safely retries.
 */
export function registerResendWebhookRoute(
  app: Express,
  options?: { environmentScopeForTest?: string },
) {
  if (registeredResendWebhookApps.has(app)) return;
  registeredResendWebhookApps.add(app);

  const rawParser = express.raw({
    type: ["application/json", "application/*+json"],
    limit: RESEND_WEBHOOK_MAX_BYTES,
  });

  app.post(
    "/api/webhooks/resend",
    (req: Request, res: Response, next: NextFunction) => {
      const ct = (req.headers["content-type"] ?? "").toLowerCase();
      if (!ct.includes("application/json") && !ct.includes("+json")) {
        return res.status(415).json({ message: "Unsupported Content-Type; application/json required." });
      }
      // If a standalone test mounted express.json() before this route, honor req.rawBody or parsed JSON
      if (Buffer.isBuffer((req as any).rawBody) || typeof (req as any).rawBody === "string") {
        const len = Buffer.isBuffer((req as any).rawBody)
          ? (req as any).rawBody.length
          : Buffer.byteLength((req as any).rawBody, "utf8");
        if (len > RESEND_WEBHOOK_MAX_BYTES) {
          return res.status(413).json({ message: "Webhook payload exceeds 100,000-byte limit." });
        }
        return next();
      }
      if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
        return next();
      }
      rawParser(req, res, (err: any) => {
        if (err) {
          if (err.type === "entity.too.large" || err.status === 413) {
            return res.status(413).json({ message: "Webhook payload exceeds 100,000-byte limit." });
          }
          return res.status(400).json({ message: "Unable to read webhook request body." });
        }
        return next();
      });
    },
    async (req: Request, res: Response) => {
      const secret = process.env.RESEND_WEBHOOK_SECRET?.trim() ?? "";
      let rawBody: string | null = null;
      if (Buffer.isBuffer(req.body)) {
        rawBody = req.body.toString("utf8");
      } else if (Buffer.isBuffer((req as any).rawBody)) {
        rawBody = (req as any).rawBody.toString("utf8");
      } else if (typeof (req as any).rawBody === "string") {
        rawBody = (req as any).rawBody;
      } else if (req.body && typeof req.body === "object") {
        rawBody = JSON.stringify(req.body);
      }

      if (rawBody === null) {
        return res.status(415).json({ message: "Raw JSON request body required for signature verification." });
      }
      if (Buffer.byteLength(rawBody, "utf8") > RESEND_WEBHOOK_MAX_BYTES) {
        return res.status(413).json({ message: "Webhook payload exceeds 100,000-byte limit." });
      }

      // Verify Svix HMAC-SHA256 signature BEFORE JSON.parse()
      const check = verifyResendWebhookSignature({
        rawBody,
        svixId: req.header("svix-id"),
        svixTimestamp: req.header("svix-timestamp"),
        svixSignature: req.header("svix-signature"),
        secret,
      });
      if (!check.valid) {
        return res.status(401).json({ message: check.reason ?? "Unauthorized webhook." });
      }

      let body: any;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return res.status(400).json({ message: "Malformed JSON payload." });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return res.status(400).json({ message: "Malformed Resend webhook payload." });
      }

      const eventType = typeof body.type === "string" ? body.type.trim() : "";
      const providerMessageId = typeof body.data?.email_id === "string" ? body.data.email_id.trim() : "";
      const senderFrom = typeof body.data?.from === "string" ? body.data.from.trim() : null;
      const providerEventTimestamp =
        typeof body.created_at === "string"
          ? body.created_at
          : typeof body.data?.created_at === "string"
            ? body.data.created_at
            : null;
      const providerEventId = req.header("svix-id")!;

      if (!eventType || !providerMessageId) {
        return res.status(400).json({ message: "Malformed Resend webhook payload." });
      }

      try {
        const outcome = await processResendDeliveryEvent({
          providerEventId,
          eventType,
          providerMessageId,
          senderFrom,
          providerEventTimestamp,
          environmentScopeForTest: options?.environmentScopeForTest,
        });
        return res.json({ received: true, ...outcome });
      } catch {
        // Do NOT acknowledge transient DB failures as successfully processed; allow Resend retry
        return res.status(503).json({ message: "Transient webhook processing error; provider may safely retry." });
      }
    },
  );
}
