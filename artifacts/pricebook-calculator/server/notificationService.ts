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
 * Production mode is HARD-LOCKED OFF during Phase 6C regardless of any frontend or header input.
 */
export function resolveEmailConfig() {
  const rawMode = (process.env.EMAIL_DELIVERY_MODE ?? "suppressed").trim().toLowerCase();
  const effectiveMode: EmailDeliveryMode =
    rawMode === "mock" || rawMode === "test_allowlist" ? rawMode : "suppressed";
  const allowlist = (process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    apiKeyConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
    fromAddressConfigured: Boolean(process.env.RESEND_FROM_EMAIL?.trim()),
    fromAddress: process.env.RESEND_FROM_EMAIL?.trim() || PROPOSED_RESEND_FROM,
    replyToConfigured: Boolean(process.env.RESEND_REPLY_TO?.trim()),
    replyToAddress: process.env.RESEND_REPLY_TO?.trim() || null,
    webhookSecretConfigured: Boolean(process.env.RESEND_WEBHOOK_SECRET?.trim()),
    approvedDomain: APPROVED_RESEND_DOMAIN,
    domainVerificationStatus: (process.env.RESEND_DOMAIN_VERIFIED === "true" ? "verified_by_owner" : "unverified") as "verified_by_owner" | "unverified",
    deliveryMode: effectiveMode,
    productionDeliveryLocked: true,
    allowlistCount: allowlist.length,
    allowlist,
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
      // Network timeout or ambiguous failure: never blindly resend without reconciliation
      return { ok: false, status: 0, errorClass: "ambiguous_network_error", retryable: false };
    }
  },
};

let activeTransport: EmailTransport = defaultResendTransport;
export function setEmailTransportForTests(transport: EmailTransport | null) {
  activeTransport = transport ?? defaultResendTransport;
}

/**
 * Calculates exponential backoff with deterministic jitter cap for transient retryable failures.
 */
export function computeRetryDelayMs(attemptCount: number): number {
  const baseMs = 5_000;
  const exp = Math.min(600_000, baseMs * Math.pow(2, Math.max(0, attemptCount - 1)));
  return exp;
}

/**
 * Durable PostgreSQL outbox scheduling with idempotent business_event_key,
 * suppression-list checking, allowlist enforcement, test-send budget protection,
 * and strict historical suppressed-job lock (allow_auto_replay = false).
 */
export async function scheduleNotification(params: {
  businessEventKey: string;
  notificationType: NotificationType;
  recipientEmail: string;
  templateData: Record<string, unknown>;
  correlationId?: string;
  overrideModeForTest?: EmailDeliveryMode;
}): Promise<{
  outboxId: number;
  duplicate: boolean;
  state: string;
  deliveryMode: EmailDeliveryMode;
  providerMessageId: string | null;
  errorClass: string | null;
}> {
  const cfg = resolveEmailConfig();
  const mode = params.overrideModeForTest && params.overrideModeForTest !== "production"
    ? params.overrideModeForTest
    : cfg.deliveryMode;
  const recipientNorm = params.recipientEmail.trim().toLowerCase();
  const recipientHash = sha256(recipientNorm);
  const masked = maskEmail(recipientNorm);

  // Check idempotent business_event_key first
  const { rows: [existing] } = await pool.query(
    `SELECT id, state, delivery_mode, provider_message_id, last_error_class
     FROM notification_outbox WHERE business_event_key = $1`,
    [params.businessEventKey],
  );
  if (existing) {
    return {
      outboxId: existing.id,
      duplicate: true,
      state: existing.state,
      deliveryMode: existing.delivery_mode,
      providerMessageId: existing.provider_message_id,
      errorClass: existing.last_error_class,
    };
  }

  // Check bounce/complaint suppression list before attempting any delivery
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
       VALUES ($1, $2, $3, $4, $5, 'development', $6, 'suppressed', $7, $8, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, EMAIL_TEMPLATE_VERSION, mode, `recipient_${suppressedRecipient.reason}`, params.correlationId ?? null],
    );
    return { outboxId: ins.id, duplicate: false, state: "suppressed", deliveryMode: mode, providerMessageId: null, errorClass: `recipient_${suppressedRecipient.reason}` };
  }

  // Suppressed mode (default in dev): persist durably with allow_auto_replay = false so future credential activation NEVER replays it
  if (mode === "suppressed") {
    const { rows: [ins] } = await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, correlation_id, allow_auto_replay
       )
       VALUES ($1, $2, $3, $4, $5, 'development', 'suppressed', 'suppressed', $6, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, EMAIL_TEMPLATE_VERSION, params.correlationId ?? null],
    );
    return { outboxId: ins.id, duplicate: false, state: "suppressed", deliveryMode: "suppressed", providerMessageId: null, errorClass: null };
  }

  const rendered = renderEmailTemplate(params.notificationType, params.templateData);

  // Mock mode: render and verify template + persist durable outbox without external network calls
  if (mode === "mock") {
    const mockId = `mock_${sha256(params.businessEventKey).slice(0, 12)}`;
    const { rows: [ins] } = await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, attempt_count, provider_message_id, correlation_id, allow_auto_replay
       )
       VALUES ($1, $2, $3, $4, $5, 'development', 'mock', 'accepted', 1, $6, $7, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, mockId, params.correlationId ?? null],
    );
    return { outboxId: ins.id, duplicate: false, state: "accepted", deliveryMode: "mock", providerMessageId: mockId, errorClass: null };
  }

  // test_allowlist mode: strict allowlist + 5-message test-send budget enforcement
  if (!cfg.allowlist.includes(recipientNorm)) {
    const { rows: [ins] } = await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, last_error_class, correlation_id, allow_auto_replay
       )
       VALUES ($1, $2, $3, $4, $5, 'development', 'test_allowlist', 'suppressed', 'recipient_not_allowlisted', $6, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, params.correlationId ?? null],
    );
    return { outboxId: ins.id, duplicate: false, state: "suppressed", deliveryMode: "test_allowlist", providerMessageId: null, errorClass: "recipient_not_allowlisted" };
  }

  const { rows: [budgetRow] } = await pool.query(
    `SELECT COUNT(*)::int AS sent
     FROM notification_outbox
     WHERE delivery_mode = 'test_allowlist' AND state IN ('accepted', 'delivered', 'sending', 'reconciliation_required')`,
  );
  if (Number(budgetRow?.sent ?? 0) >= cfg.maxTestSendBudget) {
    const { rows: [ins] } = await pool.query(
      `INSERT INTO notification_outbox (
         business_event_key, notification_type, recipient_email_masked, recipient_hash,
         template_version, environment, delivery_mode, state, last_error_class, correlation_id, allow_auto_replay
       )
       VALUES ($1, $2, $3, $4, $5, 'development', 'test_allowlist', 'suppressed', 'test_send_budget_exceeded', $6, false)
       RETURNING id`,
      [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, params.correlationId ?? null],
    );
    return { outboxId: ins.id, duplicate: false, state: "suppressed", deliveryMode: "test_allowlist", providerMessageId: null, errorClass: "test_send_budget_exceeded" };
  }

  const { rows: [row] } = await pool.query(
    `INSERT INTO notification_outbox (
       business_event_key, notification_type, recipient_email_masked, recipient_hash,
       template_version, environment, delivery_mode, state, attempt_count, correlation_id, allow_auto_replay
     )
     VALUES ($1, $2, $3, $4, $5, 'development', 'test_allowlist', 'sending', 1, $6, false)
     RETURNING id`,
    [params.businessEventKey, params.notificationType, masked, recipientHash, rendered.version, params.correlationId ?? null],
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
    [row.id, finalState, sendResult.messageId ?? null, sendResult.errorClass ?? null, nextAttempt],
  );

  return {
    outboxId: row.id,
    duplicate: false,
    state: finalState,
    deliveryMode: "test_allowlist",
    providerMessageId: sendResult.messageId ?? null,
    errorClass: sendResult.errorClass ?? null,
  };
}

/**
 * Verifies Resend (Svix) HMAC-SHA256 webhook signatures with 5-minute replay tolerance.
 * Rejects unsigned, malformed, or expired webhook requests.
 */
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

/**
 * Processes an authenticated Resend delivery webhook event idempotently.
 */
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
  // Platform Super Admin: Readiness status, templates, and masked delivery history
  app.get("/api/platform-admin/notifications/status", requireSuperAdmin, async (_req, res) => {
    try {
      const cfg = resolveEmailConfig();
      const { rows: history } = await pool.query(
        `SELECT id, business_event_key, notification_type, recipient_email_masked, template_version,
                delivery_mode, state, attempt_count, provider_message_id, last_error_class, created_at, updated_at
         FROM notification_outbox ORDER BY created_at DESC LIMIT 100`,
      );
      const { rows: [lastTest] } = await pool.query(
        `SELECT updated_at, provider_message_id FROM notification_outbox
         WHERE delivery_mode = 'test_allowlist' AND state IN ('accepted', 'delivered')
         ORDER BY updated_at DESC LIMIT 1`,
      );
      res.json({
        readiness: {
          apiKeyConfigured: cfg.apiKeyConfigured,
          fromAddressConfigured: cfg.fromAddressConfigured,
          fromAddress: cfg.fromAddress,
          approvedDomain: cfg.approvedDomain,
          domainVerificationStatus: cfg.domainVerificationStatus,
          replyToConfigured: cfg.replyToConfigured,
          replyToAddress: cfg.replyToAddress,
          webhookSecretConfigured: cfg.webhookSecretConfigured,
          testRecipientConfigured: cfg.allowlistCount > 0,
          deliveryMode: cfg.deliveryMode,
          productionDeliveryLocked: true,
          maxTestSendBudget: cfg.maxTestSendBudget,
          lastSuccessfulControlledTest: lastTest?.updated_at ?? null,
        },
        availableTypes: NOTIFICATION_TYPES,
        templateVersion: EMAIL_TEMPLATE_VERSION,
        history,
      });
    } catch {
      res.status(500).json({ message: "Unable to load notification status." });
    }
  });

  // Platform Super Admin: Render synthetic preview of any notification template (no email sent)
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

  // Platform Super Admin: Controlled test email send (strictly gated on all Section 31 checks)
  app.post("/api/platform-admin/notifications/test-send", requireSuperAdmin, async (req, res) => {
    try {
      const cfg = resolveEmailConfig();
      const schema = z.object({
        notificationType: z.enum(NOTIFICATION_TYPES),
        recipientEmail: z.string().trim().email().max(160),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid test-send request." });

      if (!cfg.apiKeyConfigured || cfg.domainVerificationStatus !== "verified_by_owner" || cfg.deliveryMode !== "test_allowlist") {
        return res.status(409).json({
          message: "Controlled test delivery requires RESEND_API_KEY, owner-verified notify.pricebook-calc.com domain, EMAIL_DELIVERY_MODE=test_allowlist, and an allowlisted test recipient.",
        });
      }

      const result = await scheduleNotification({
        businessEventKey: `controlled-test:${parsed.data.notificationType}:${Date.now()}`,
        notificationType: parsed.data.notificationType,
        recipientEmail: parsed.data.recipientEmail,
        templateData: { firstName: "Owner", companyName: "Synthetic Mechanical Co.", planName: "Growth" },
      });
      res.json(result);
    } catch {
      res.status(500).json({ message: "Unable to process controlled test email." });
    }
  });

  // Workspace user optional notification preferences (never allows disabling required transactional/security emails)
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
