import type { Express, Request } from "express";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { billingAudit } from "./billingState";
import { platformCsrf, requireSuperAdmin } from "./platformSecurity";
import { scheduleNotification } from "./notificationService";

export const INQUIRY_STATUSES = [
  "new",
  "contacted",
  "qualified",
  "proposal_sent",
  "won",
  "lost",
] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

export type InquiryEnvironment = "development" | "production";

export const PUBLIC_WAITLIST_DISCLOSURE_VERSION = "2026-04-prelaunch-v1" as const;
export const PUBLIC_INQUIRY_MAX_BODY_BYTES = 16 * 1024; // 16 KB
export const DEFAULT_RATE_WINDOW_SECONDS = 15 * 60; // 15 minutes
export const DEFAULT_RATE_MAX_PER_IP = 5;
export const DEFAULT_RATE_MAX_PER_EMAIL = 3;

export const FOUNDING_PUBLIC_ACK_MESSAGE =
  "Thank you for your interest in Pricebook Calc. Your request has been received. We'll contact you when your organization is eligible for the next enrollment opportunity. No payment is required at this stage.";
export const ENTERPRISE_PUBLIC_ACK_MESSAGE =
  "Thank you for your interest in Pricebook Calc. Your request has been received. Our team will follow up directly regarding Enterprise scoping. No payment is required at this stage.";
export const PARTNER_PUBLIC_ACK_MESSAGE =
  "Thank you for your interest in Pricebook Calc. Your request has been received. Our team will follow up regarding the Consultant Partner program. No payment is required at this stage.";

export const PARTNER_BASE_MONTHLY_CENTS = 39900;
export const PARTNER_CLIENT_TENANT_MONTHLY_CENTS = 7500;

export function computePartnerEstimateMonthlyCents(clientTenants: number): number {
  const safe = Math.max(0, Math.min(500, Math.floor(Number.isFinite(clientTenants) ? clientTenants : 0)));
  return PARTNER_BASE_MONTHLY_CENTS + safe * PARTNER_CLIENT_TENANT_MONTHLY_CENTS;
}

const PROTECTED_INQUIRY_FIELDS = new Set([
  "id",
  "inquiryId",
  "inquiry_id",
  "status",
  "qualificationStatus",
  "qualification_status",
  "environment",
  "campaignId",
  "campaign_id",
  "campaignVersionId",
  "campaign_version_id",
  "linkedWorkspaceId",
  "linked_workspace_id",
  "linkedSubscriptionId",
  "linked_subscription_id",
  "internalNotes",
  "internal_notes",
  "ownerUserId",
  "owner_user_id",
  "workspaceId",
  "workspace_id",
  "promotionalAllocation",
  "promotional_allocation",
  "stripeCustomerId",
  "stripe_customer_id",
  "dedupHash",
  "dedup_hash",
  "sourceIpHash",
  "source_ip_hash",
  "duplicateSubmissionCount",
  "duplicate_submission_count",
  "consentRecordedAt",
  "consent_recorded_at",
  "disclosureVersion",
  "disclosure_version",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
]);

const UNSAFE_HTML_SCRIPT_RE =
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|style|link|meta|base)\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]+\s*=/i;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const STRICT_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function safeSingleLineText(min: number, max: number, requiredMsg: string) {
  return z
    .string()
    .trim()
    .min(min, requiredMsg)
    .max(max)
    .refine((v) => !SINGLE_LINE_CONTROL_RE.test(v), "Invalid control characters in input.")
    .refine((v) => !UNSAFE_HTML_SCRIPT_RE.test(v), "Unsupported script or markup content is not permitted.");
}

function safeOptionalSingleLineText(max: number) {
  return z
    .string()
    .trim()
    .max(max)
    .refine((v) => !SINGLE_LINE_CONTROL_RE.test(v), "Invalid control characters in input.")
    .refine((v) => !UNSAFE_HTML_SCRIPT_RE.test(v), "Unsupported script or markup content is not permitted.")
    .optional()
    .default("");
}

function safeMultiLineText(min: number, max: number, requiredMsg?: string) {
  let base = z.string().trim();
  if (min > 0) {
    base = base.min(min, requiredMsg ?? "Please provide additional details.");
  }
  return base
    .max(max)
    .refine((v) => !MULTILINE_CONTROL_RE.test(v), "Invalid control characters in input.")
    .refine((v) => !UNSAFE_HTML_SCRIPT_RE.test(v), "Unsupported script or markup content is not permitted.");
}

export function normalizeInquiryEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

const businessEmailSchema = z
  .string()
  .trim()
  .min(5, "Enter a valid business email address")
  .max(160, "Email address is too long")
  .refine((v) => !SINGLE_LINE_CONTROL_RE.test(v), "Enter a valid business email address")
  .refine((v) => !/[<>]/.test(v), "Enter a valid business email address")
  .refine((v) => STRICT_EMAIL_RE.test(v), "Enter a valid business email address")
  .transform((v) => normalizeInquiryEmail(v));

const websiteUrlOptionalSchema = z
  .string()
  .trim()
  .max(200)
  .refine((v) => !SINGLE_LINE_CONTROL_RE.test(v), "Invalid website URL.")
  .refine((v) => !UNSAFE_HTML_SCRIPT_RE.test(v), "Unsupported script or markup content is not permitted.")
  .refine(
    (v) => v === "" || /^https?:\/\/[^\s<>]+$/i.test(v) || /^[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s<>]*)?$/i.test(v),
    "Enter a valid website URL.",
  )
  .optional()
  .default("");

const baseInquiryFields = {
  firstName: safeSingleLineText(1, 80, "First name is required"),
  lastName: safeSingleLineText(1, 80, "Last name is required"),
  businessEmail: businessEmailSchema,
  requirements: safeMultiLineText(
    10,
    2000,
    "Please describe your pricing and automation requirements (at least 10 characters)",
  ),
  // Accessibility-safe honeypot spam trap: real users leave this empty
  websiteTrap: z.string().max(200).optional().default(""),
  marketingConsent: z.boolean().optional().default(false),
};

export const enterpriseInquirySchema = z
  .object({
    ...baseInquiryFields,
    inquiryType: z.literal("enterprise"),
    companyName: safeSingleLineText(1, 140, "Company name is required"),
    jobTitle: safeOptionalSingleLineText(100),
    tenantCountLabel: safeSingleLineText(1, 60, "Select or enter your ServiceTitan tenant count"),
    annualRevenueRange: safeOptionalSingleLineText(60),
    contactConsent: z.boolean().optional().default(true),
  })
  .strict();

export const partnerInquirySchema = z
  .object({
    ...baseInquiryFields,
    inquiryType: z.literal("consultant_partner"),
    companyName: safeSingleLineText(1, 140, "Consulting company name is required"),
    companyWebsite: websiteUrlOptionalSchema,
    currentClientTenants: z.number().int().min(0).max(500),
    anticipatedClientTenants: z.number().int().min(0).max(500).nullable().optional().default(null),
    contactConsent: z.boolean().optional().default(true),
  })
  .strict();

export const foundingWaitlistSchema = z
  .object({
    firstName: safeSingleLineText(1, 80, "First name is required"),
    lastName: safeSingleLineText(1, 80, "Last name is required"),
    businessEmail: businessEmailSchema,
    companyName: safeSingleLineText(1, 140, "Company name is required"),
    jobTitle: safeOptionalSingleLineText(100),
    tenantCountLabel: safeSingleLineText(1, 60, "Select or enter your current ServiceTitan tenant count"),
    interestedPlanId: z.enum(["starter", "growth", "pro"]),
    preferredInterval: z.enum(["monthly", "annual"]),
    additionalProTenants: z.number().int().min(0).max(50).optional().default(0),
    annualRevenueRange: safeOptionalSingleLineText(60),
    requirements: safeMultiLineText(0, 2000).optional().default(""),
    contactConsent: z.literal(true, {
      errorMap: () => ({ message: "Please confirm contact consent and privacy acknowledgment." }),
    }),
    marketingConsent: z.boolean().optional().default(false),
    websiteTrap: z.string().max(200).optional().default(""),
    inquiryType: z.literal("founding_customer"),
  })
  .strict();

export const publicInquirySchema = z.discriminatedUnion("inquiryType", [
  enterpriseInquirySchema,
  partnerInquirySchema,
  foundingWaitlistSchema,
]);

// ── Trusted Server-Derived Environment Classification ──
let environmentOverrideForTests: InquiryEnvironment | null = null;

export function setInquiryEnvironmentForTests(env: InquiryEnvironment | null) {
  environmentOverrideForTests = env;
}

export function resolveInquiryEnvironment(env: NodeJS.ProcessEnv = process.env): InquiryEnvironment {
  if (environmentOverrideForTests) {
    return environmentOverrideForTests;
  }
  const dep = env.REPLIT_DEPLOYMENT;
  if (dep && dep !== "0" && dep.toLowerCase() !== "false") {
    return "production";
  }
  if (env.NODE_ENV === "production") {
    return "production";
  }
  return "development";
}

// ── Authoritative Waitlist Availability & Precedence ──
export interface WaitlistAvailabilityState {
  environment: InquiryEnvironment;
  publicWaitlistOpen: boolean;
  campaignWaitlistEnabled: boolean;
  campaignLifecycleState: string | null;
  foundingWaitlistOpen: boolean;
  configLoaded: boolean;
  otherCommercialFlags: {
    publicRegistrationOpen: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
}

/**
 * Precedence rule:
 *   foundingWaitlistOpen = billing_launch_state.public_waitlist_open === true
 *                          && promotional_campaigns(founding-customer-2026).waitlist_enabled === true
 *                          && promotional_campaigns.lifecycle_state !== 'retired'
 *
 * Fails closed whenever billing_launch_state or promotional_campaigns cannot be loaded.
 * Independent of public_registration_open, customer_checkout_enabled, live_billing_enabled,
 * and production_enforcement_enabled.
 */
export async function evaluateFoundingWaitlistAvailability(): Promise<WaitlistAvailabilityState> {
  const environment = resolveInquiryEnvironment();
  const failClosed: WaitlistAvailabilityState = {
    environment,
    publicWaitlistOpen: false,
    campaignWaitlistEnabled: false,
    campaignLifecycleState: null,
    foundingWaitlistOpen: false,
    configLoaded: false,
    otherCommercialFlags: {
      publicRegistrationOpen: false,
      customerCheckoutEnabled: false,
      liveBillingEnabled: false,
      productionEnforcementEnabled: false,
    },
  };

  try {
    const [launchRes, campRes] = await Promise.all([
      pool.query(
        `SELECT public_waitlist_open,
                public_registration_open,
                customer_checkout_enabled,
                live_billing_enabled,
                production_enforcement_enabled
           FROM billing_launch_state
          WHERE id = 1`,
      ),
      pool.query(
        `SELECT lifecycle_state, waitlist_enabled
           FROM promotional_campaigns
          WHERE campaign_key = 'founding-customer-2026'
          LIMIT 1`,
      ),
    ]);

    const launch = launchRes.rows[0];
    if (!launch) {
      return failClosed;
    }

    const camp = campRes.rows[0];
    const publicWaitlistOpen = launch.public_waitlist_open === true;
    const campaignWaitlistEnabled = camp?.waitlist_enabled === true;
    const campaignLifecycleState = camp?.lifecycle_state ?? null;
    const foundingWaitlistOpen =
      publicWaitlistOpen &&
      campaignWaitlistEnabled &&
      campaignLifecycleState !== null &&
      campaignLifecycleState !== "retired";

    return {
      environment,
      publicWaitlistOpen,
      campaignWaitlistEnabled,
      campaignLifecycleState,
      foundingWaitlistOpen,
      configLoaded: true,
      otherCommercialFlags: {
        publicRegistrationOpen: launch.public_registration_open === true,
        customerCheckoutEnabled: launch.customer_checkout_enabled === true,
        liveBillingEnabled: launch.live_billing_enabled === true,
        productionEnforcementEnabled: launch.production_enforcement_enabled === true,
      },
    };
  } catch {
    return failClosed;
  }
}

// ── Durable, Multi-Instance, Privacy-Conscious Rate Limiter ──
let rateLimitNowFn: () => number = () => Date.now();
let rateLimitOverridesForTests: {
  windowSeconds?: number;
  maxPerIp?: number;
  maxPerEmail?: number;
} | null = null;

export function setInquiryRateLimitClockForTests(fn: (() => number) | null) {
  rateLimitNowFn = fn ?? (() => Date.now());
}

export function setInquiryRateLimitConfigForTests(
  cfg: { windowSeconds?: number; maxPerIp?: number; maxPerEmail?: number } | null,
) {
  rateLimitOverridesForTests = cfg;
}

export async function resetInquiryRateLimitsForTests() {
  await pool.query("DELETE FROM public_inquiry_rate_limits").catch(() => {});
}

function getRateLimitConfig() {
  const parsePositive = (raw: string | undefined, fallback: number, max: number) => {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
  };
  return {
    windowSeconds:
      rateLimitOverridesForTests?.windowSeconds ??
      parsePositive(process.env.PUBLIC_INQUIRY_RATE_WINDOW_SECONDS, DEFAULT_RATE_WINDOW_SECONDS, 86400),
    maxPerIp:
      rateLimitOverridesForTests?.maxPerIp ??
      parsePositive(process.env.PUBLIC_INQUIRY_RATE_MAX_PER_IP, DEFAULT_RATE_MAX_PER_IP, 100),
    maxPerEmail:
      rateLimitOverridesForTests?.maxPerEmail ??
      parsePositive(process.env.PUBLIC_INQUIRY_RATE_MAX_PER_EMAIL, DEFAULT_RATE_MAX_PER_EMAIL, 50),
  };
}

function privacyHash(scope: "ip" | "target", value: string): string {
  const key = process.env.SESSION_SECRET || "pbc-ephemeral-inquiry-rate-key";
  return createHmac("sha256", key).update(`${scope}:${value}`).digest("hex");
}

function hashDedup(environment: InquiryEnvironment, inquiryType: string, emailNorm: string, companyName: string): string {
  const companyNorm = companyName.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256")
    .update(`${environment}|${inquiryType}|${emailNorm}|${companyNorm}`)
    .digest("hex");
}

/**
 * Spoof-resistant client IP resolution:
 * Uses Express's req.ip (which honors `app.set("trust proxy", 1)` — only the rightmost
 * trusted proxy hop, ignoring attacker-prepended leftmost X-Forwarded-For values).
 * When trust proxy is not enabled, falls back directly to req.socket.remoteAddress.
 */
export function resolveTrustedClientIp(req: Request): string {
  const trustProxy = req.app?.get?.("trust proxy");
  if (trustProxy) {
    const resolved = (req.ip || "").trim();
    if (resolved) return resolved;
  }
  const socketIp = (req.socket?.remoteAddress || "").trim();
  return socketIp || "unknown";
}

async function consumeDurableRateBucket(params: {
  scopeKey: string;
  environment: InquiryEnvironment;
  maxHits: number;
  windowSeconds: number;
  nowMs: number;
}): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const windowMs = params.windowSeconds * 1000;
  const bucketStartMs = Math.floor(params.nowMs / windowMs) * windowMs;
  const windowStart = new Date(bucketStartMs);
  const expiresAt = new Date(bucketStartMs + windowMs);
  const nowDate = new Date(params.nowMs);

  // Opportunistic bounded retention cleanup of expired buckets
  await pool
    .query(`DELETE FROM public_inquiry_rate_limits WHERE expires_at <= $1`, [nowDate])
    .catch(() => {});

  const { rows: [row] } = await pool.query<{ hit_count: number }>(
    `INSERT INTO public_inquiry_rate_limits (scope_key, environment, window_start, expires_at, hit_count, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5)
     ON CONFLICT (scope_key, environment, window_start)
     DO UPDATE SET hit_count = public_inquiry_rate_limits.hit_count + 1, updated_at = $5
     RETURNING hit_count`,
    [params.scopeKey, params.environment, windowStart, expiresAt, nowDate],
  );

  const retryAfterSeconds = Math.max(1, Math.ceil((expiresAt.getTime() - params.nowMs) / 1000));
  return {
    allowed: Number(row?.hit_count ?? 1) <= params.maxHits,
    retryAfterSeconds,
  };
}

export interface InquiryNotificationHook {
  notify: (payload: {
    inquiryId: number;
    inquiryType: "enterprise" | "consultant_partner" | "founding_customer";
    businessEmail: string;
    companyName: string;
  }) => Promise<{ delivered: boolean; mode: "mocked" | "suppressed" }>;
}

// Development-safe default: never sends real external sales/customer emails without explicit authorization
let notificationHook: InquiryNotificationHook = {
  async notify() {
    return { delivered: false, mode: "suppressed" };
  },
};

export function setInquiryNotificationHookForTests(hook: InquiryNotificationHook | null) {
  notificationHook = hook ?? {
    async notify() {
      return { delivered: false, mode: "suppressed" };
    },
  };
}

function acknowledgmentForType(inquiryType: "founding_customer" | "enterprise" | "consultant_partner"): string {
  if (inquiryType === "founding_customer") return FOUNDING_PUBLIC_ACK_MESSAGE;
  if (inquiryType === "enterprise") return ENTERPRISE_PUBLIC_ACK_MESSAGE;
  return PARTNER_PUBLIC_ACK_MESSAGE;
}

export function registerSalesInquiries(app: Express) {
  // Public signed-out inquiry capture (Founding Customer Waitlist, Enterprise & Consultant Partner)
  // NEVER creates accounts, workspaces, tenants, allocations, subscriptions, Stripe objects, or real emails.
  app.post("/api/public/inquiries", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");

      // 1. Enforce Content-Type & maximum request body size (16 KB)
      const contentType = (req.headers["content-type"] || "").toLowerCase();
      if (!contentType.includes("application/json")) {
        return res.status(415).json({
          code: "unsupported_media_type",
          message: "Requests must use application/json.",
        });
      }

      const contentLengthHeader = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(contentLengthHeader) && contentLengthHeader > PUBLIC_INQUIRY_MAX_BODY_BYTES) {
        return res.status(413).json({
          code: "payload_too_large",
          message: "Request payload exceeds the maximum allowed size.",
        });
      }

      const rawBuf = (req as any).rawBody;
      if (Buffer.isBuffer(rawBuf) && rawBuf.byteLength > PUBLIC_INQUIRY_MAX_BODY_BYTES) {
        return res.status(413).json({
          code: "payload_too_large",
          message: "Request payload exceeds the maximum allowed size.",
        });
      }

      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
        return res.status(400).json({
          code: "invalid_inquiry",
          message: "Request body must be a valid JSON object.",
        });
      }

      if (Buffer.byteLength(JSON.stringify(req.body), "utf8") > PUBLIC_INQUIRY_MAX_BODY_BYTES) {
        return res.status(413).json({
          code: "payload_too_large",
          message: "Request payload exceeds the maximum allowed size.",
        });
      }

      // 2. Reject mass-assignment attempts targeting protected internal fields
      for (const key of Object.keys(req.body as Record<string, unknown>)) {
        if (PROTECTED_INQUIRY_FIELDS.has(key)) {
          return res.status(400).json({
            code: "protected_field_rejected",
            message: "Request contains fields that cannot be set publicly.",
          });
        }
      }

      // 3. Validate inquiry type and fields strictly server-side
      const rawType = (req.body as Record<string, unknown>).inquiryType;
      if (rawType !== "founding_customer" && rawType !== "enterprise" && rawType !== "consultant_partner") {
        return res.status(400).json({
          code: "invalid_inquiry_type",
          message: "Select a valid inquiry type.",
        });
      }

      // 4. Enforce independent public waitlist & campaign precedence server-side for Founding Customer requests
      const environment = resolveInquiryEnvironment();
      if (rawType === "founding_customer") {
        const availability = await evaluateFoundingWaitlistAvailability();
        if (!availability.foundingWaitlistOpen) {
          return res.status(403).json({
            code: "waitlist_closed",
            message: "The Founding Customer waitlist is not currently accepting requests.",
          });
        }
      }

      const parsed = publicInquirySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          code: "invalid_inquiry",
          message: parsed.error.errors[0]?.message ?? "Please review the required inquiry fields.",
        });
      }
      const data = parsed.data;
      const publicAck = acknowledgmentForType(data.inquiryType);

      // 5. Durable multi-instance rate limiting (IP hash + target email hash, spoof-resistant)
      const nowMs = rateLimitNowFn();
      const rateCfg = getRateLimitConfig();
      const trustedIp = resolveTrustedClientIp(req);
      const ipScopeKey = privacyHash("ip", trustedIp);
      const ipRate = await consumeDurableRateBucket({
        scopeKey: ipScopeKey,
        environment,
        maxHits: rateCfg.maxPerIp,
        windowSeconds: rateCfg.windowSeconds,
        nowMs,
      });
      if (!ipRate.allowed) {
        res.setHeader("Retry-After", String(ipRate.retryAfterSeconds));
        return res.status(429).json({
          code: "rate_limited",
          message: "Too many requests right now. Please wait a few minutes and try again.",
        });
      }

      // 6. Accessibility-safe honeypot check: return identical neutral acknowledgment without creating records
      if (data.websiteTrap && data.websiteTrap.trim().length > 0) {
        return res.status(202).json({
          accepted: true,
          message: publicAck,
        });
      }

      const emailNorm = data.businessEmail; // already trimmed + lowercased by schema transform
      const targetScopeKey = privacyHash("target", `${data.inquiryType}:${emailNorm}`);
      const targetRate = await consumeDurableRateBucket({
        scopeKey: targetScopeKey,
        environment,
        maxHits: rateCfg.maxPerEmail,
        windowSeconds: rateCfg.windowSeconds,
        nowMs,
      });
      if (!targetRate.allowed) {
        res.setHeader("Retry-After", String(targetRate.retryAfterSeconds));
        return res.status(429).json({
          code: "rate_limited",
          message: "Too many requests right now. Please wait a few minutes and try again.",
        });
      }

      const isEnterprise = data.inquiryType === "enterprise";
      const isPartner = data.inquiryType === "consultant_partner";
      const isFounding = data.inquiryType === "founding_customer";
      const estimatedMonthlyCents = isPartner
        ? computePartnerEstimateMonthlyCents(data.currentClientTenants)
        : null;

      let campaignId: number | null = null;
      let campaignVersionId: number | null = null;
      if (isFounding) {
        const { rows: [camp] } = await pool.query(
          `SELECT c.id AS campaign_id, v.id AS version_id
           FROM promotional_campaigns c
           LEFT JOIN promotional_campaign_versions v ON v.campaign_id = c.id AND v.state = 'approved'
           WHERE c.campaign_key = 'founding-customer-2026'
           ORDER BY v.version_number DESC LIMIT 1`,
        );
        campaignId = camp?.campaign_id ?? null;
        campaignVersionId = camp?.version_id ?? null;
      }

      const dedupHash = hashDedup(environment, data.inquiryType, emailNorm, data.companyName);

      // 7. Concurrency-safe, enumeration-safe upsert:
      //    - Unique per (environment, dedup_hash) = (environment, inquiry_type, normalized_email, normalized_company)
      //    - Multiple employees from the same company (different emails), shared/personal email domains,
      //      or distinct inquiry types are preserved as distinct records.
      //    - Duplicates increment duplicate_submission_count and NEVER overwrite existing reviewed fields.
      const { rows: [upserted] } = await pool.query<{ id: number; inserted: boolean }>(
        `INSERT INTO sales_inquiries (
           environment, inquiry_type, status, first_name, last_name, business_email,
           company_name, job_title, company_website, tenant_count_label,
           current_client_tenants, anticipated_client_tenants, estimated_monthly_cents,
           annual_revenue_range, requirements, interested_plan_id, preferred_interval,
           additional_pro_tenants, contact_consent, marketing_consent,
           consent_recorded_at, disclosure_version,
           campaign_id, campaign_version_id, dedup_hash, source_ip_hash
         )
         VALUES (
           $1, $2, 'new', $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15, $16,
           $17, $18, $19,
           now(), $20,
           $21, $22, $23, $24
         )
         ON CONFLICT (environment, dedup_hash)
         DO UPDATE SET
           duplicate_submission_count = sales_inquiries.duplicate_submission_count + 1,
           last_duplicate_at = now()
         RETURNING id, (xmax = 0) AS inserted`,
        [
          environment,
          data.inquiryType,
          data.firstName,
          data.lastName,
          emailNorm,
          data.companyName,
          isEnterprise || isFounding ? (data.jobTitle || null) : null,
          isPartner ? (data.companyWebsite || null) : null,
          isEnterprise || isFounding ? data.tenantCountLabel : null,
          isPartner ? data.currentClientTenants : null,
          isPartner ? (data.anticipatedClientTenants ?? null) : null,
          estimatedMonthlyCents,
          isEnterprise || isFounding ? (data.annualRevenueRange || null) : null,
          data.requirements || "Founding Customer waitlist inquiry",
          isFounding ? data.interestedPlanId : null,
          isFounding ? data.preferredInterval : null,
          isFounding && data.interestedPlanId === "pro" ? data.additionalProTenants : 0,
          isFounding ? true : Boolean(data.contactConsent),
          Boolean(data.marketingConsent),
          PUBLIC_WAITLIST_DISCLOSURE_VERSION,
          campaignId,
          campaignVersionId,
          dedupHash,
          ipScopeKey,
        ],
      );

      if (upserted?.inserted) {
        await notificationHook
          .notify({
            inquiryId: upserted.id,
            inquiryType: data.inquiryType,
            businessEmail: emailNorm,
            companyName: data.companyName,
          })
          .catch(() => {});

        // Durable outbox scheduling remains strictly suppressed by default (no real email sent)
        const confirmationType = isFounding
          ? "founding_waitlist_confirmation"
          : isEnterprise
            ? "enterprise_inquiry_confirmation"
            : "partner_inquiry_confirmation";
        await scheduleNotification({
          businessEventKey: `inquiry-confirmation:${environment}:${upserted.id}`,
          notificationType: confirmationType,
          recipientEmail: emailNorm,
          templateData: { firstName: data.firstName, companyName: data.companyName },
          correlationId: `inquiry:${upserted.id}`,
        }).catch(() => {});
      }

      // Consistent enumeration-safe public acknowledgment for BOTH new and duplicate submissions.
      // Never discloses whether the email exists, internal inquiryId, prospect status, or allocations.
      return res.status(202).json({
        accepted: true,
        message: publicAck,
      });
    } catch (err: any) {
      return res.status(500).json({
        code: "inquiry_unavailable",
        message: "Unable to record your inquiry right now. Please try again later.",
      });
    }
  });

  // Platform Super Admin: View independent public waitlist availability and audit history
  app.get("/api/platform-admin/waitlist/availability", requireSuperAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const availability = await evaluateFoundingWaitlistAvailability();
      const { rows: audit } = await pool.query(
        `SELECT a.id, a.actor_user_id, u.name AS actor_name, a.action, a.reason, a."before", a."after", a.created_at
           FROM billing_audit_logs a
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.action = 'waitlist.availability_updated'
          ORDER BY a.id DESC
          LIMIT 25`,
      );
      return res.json({ availability, audit });
    } catch {
      return res.status(500).json({ message: "Unable to load waitlist availability." });
    }
  });

  // Platform Super Admin: Toggle independent public_waitlist_open control with mandatory audit log.
  // NEVER modifies public_registration_open, customer_checkout_enabled, live_billing_enabled,
  // or production_enforcement_enabled.
  app.patch("/api/platform-admin/waitlist/availability", requireSuperAdmin, platformCsrf, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const schema = z
        .object({
          publicWaitlistOpen: z.boolean(),
          reason: z.string().trim().min(5, "Provide a brief audit reason (at least 5 characters).").max(500),
        })
        .strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          message: parsed.error.errors[0]?.message ?? "Invalid waitlist availability update.",
        });
      }

      const environment = resolveInquiryEnvironment();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: [current] } = await client.query(
          `SELECT public_waitlist_open,
                  public_registration_open,
                  customer_checkout_enabled,
                  live_billing_enabled,
                  production_enforcement_enabled
             FROM billing_launch_state
            WHERE id = 1
              FOR UPDATE`,
        );
        if (!current) {
          await client.query("ROLLBACK");
          return res.status(409).json({ message: "Launch state configuration is missing." });
        }

        const previousValue = current.public_waitlist_open === true;
        const nextValue = parsed.data.publicWaitlistOpen;

        await client.query(
          `UPDATE billing_launch_state
              SET public_waitlist_open = $1
            WHERE id = 1`,
          [nextValue],
        );

        await billingAudit(
          client,
          req.user?.id ?? null,
          "waitlist.availability_updated",
          null,
          parsed.data.reason,
          { publicWaitlistOpen: previousValue, environment },
          { publicWaitlistOpen: nextValue, environment },
        );

        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      const availability = await evaluateFoundingWaitlistAvailability();
      return res.json({ availability });
    } catch {
      return res.status(500).json({ message: "Unable to update waitlist availability." });
    }
  });

  // Platform Super Admin: Environment-scoped Sales & Waitlist listing with search, filters, counts & availability
  app.get("/api/platform-admin/inquiries", requireSuperAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const typeFilter =
        typeof req.query.type === "string" &&
        ["enterprise", "consultant_partner", "founding_customer"].includes(req.query.type)
          ? req.query.type
          : null;
      const statusFilter =
        typeof req.query.status === "string" && (INQUIRY_STATUSES as readonly string[]).includes(req.query.status)
          ? req.query.status
          : null;
      const search = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";

      const where: string[] = [`environment = $1`];
      const params: unknown[] = [environment];
      if (typeFilter) {
        params.push(typeFilter);
        where.push(`inquiry_type = $${params.length}`);
      }
      if (statusFilter) {
        params.push(statusFilter);
        where.push(`status = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        where.push(
          `(company_name ILIKE $${params.length} OR business_email ILIKE $${params.length} OR first_name ILIKE $${params.length} OR last_name ILIKE $${params.length})`,
        );
      }

      const clause = `WHERE ${where.join(" AND ")}`;
      const [rowsRes, auditRes, countsRes, availability, availabilityAuditRes] = await Promise.all([
        pool.query(
          `SELECT id, environment, inquiry_type, status, first_name, last_name, business_email,
                  company_name, job_title, company_website, tenant_count_label,
                  current_client_tenants, anticipated_client_tenants, estimated_monthly_cents,
                  annual_revenue_range, requirements, internal_notes,
                  interested_plan_id, preferred_interval, additional_pro_tenants,
                  contact_consent, marketing_consent, consent_recorded_at, disclosure_version,
                  duplicate_submission_count, last_duplicate_at,
                  qualification_status, campaign_id, campaign_version_id,
                  linked_workspace_id, linked_subscription_id, created_at, updated_at
             FROM sales_inquiries
             ${clause}
            ORDER BY created_at DESC
            LIMIT 200`,
          params,
        ),
        pool.query(
          `SELECT id, inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note, created_at
             FROM sales_inquiry_audit
            WHERE environment = $1
            ORDER BY created_at DESC
            LIMIT 100`,
          [environment],
        ),
        pool.query(
          `SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE inquiry_type = 'founding_customer')::int AS founding_customer,
                  COUNT(*) FILTER (WHERE inquiry_type = 'enterprise')::int AS enterprise,
                  COUNT(*) FILTER (WHERE inquiry_type = 'consultant_partner')::int AS consultant_partner
             FROM sales_inquiries
            WHERE environment = $1`,
          [environment],
        ),
        evaluateFoundingWaitlistAvailability(),
        pool.query(
          `SELECT a.id, a.actor_user_id, u.name AS actor_name, a.action, a.reason, a."before", a."after", a.created_at
             FROM billing_audit_logs a
             LEFT JOIN users u ON u.id = a.actor_user_id
            WHERE a.action = 'waitlist.availability_updated'
            ORDER BY a.id DESC
            LIMIT 20`,
        ),
      ]);

      const c = countsRes.rows[0] ?? { total: 0, founding_customer: 0, enterprise: 0, consultant_partner: 0 };
      return res.json({
        environment,
        availability,
        availabilityAudit: availabilityAuditRes.rows,
        counts: {
          total: Number(c.total ?? 0),
          foundingCustomer: Number(c.founding_customer ?? 0),
          enterprise: Number(c.enterprise ?? 0),
          consultantPartner: Number(c.consultant_partner ?? 0),
        },
        inquiries: rowsRes.rows,
        audit: auditRes.rows,
      });
    } catch {
      return res.status(500).json({ message: "Unable to load Sales & Partnerships inquiries." });
    }
  });

  // Platform Super Admin: Environment-scoped inquiry status / notes update with mandatory audit trail.
  // Transitioning to 'won' NEVER automatically provisions a subscription or grants workspace access.
  app.patch("/api/platform-admin/inquiries/:id", requireSuperAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid inquiry ID." });
      }
      const schema = z
        .object({
          status: z.enum(INQUIRY_STATUSES).optional(),
          internalNotes: z.string().max(4000).nullable().optional(),
          auditNote: z.string().max(500).optional(),
        })
        .strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid inquiry update." });
      }

      const { rows: [existing] } = await pool.query(
        `SELECT id, environment, status, internal_notes
           FROM sales_inquiries
          WHERE id = $1 AND environment = $2`,
        [id, environment],
      );
      if (!existing) {
        return res.status(404).json({ message: "Inquiry not found." });
      }

      const nextStatus = parsed.data.status ?? existing.status;
      const nextNotes = parsed.data.internalNotes !== undefined ? parsed.data.internalNotes : existing.internal_notes;

      const { rows: [updated] } = await pool.query(
        `UPDATE sales_inquiries
            SET status = $2, internal_notes = $3, updated_at = now()
          WHERE id = $1 AND environment = $4
          RETURNING id, environment, inquiry_type, status, first_name, last_name, business_email,
                    company_name, internal_notes, updated_at`,
        [id, nextStatus, nextNotes, environment],
      );

      if (nextStatus !== existing.status || parsed.data.auditNote) {
        await pool.query(
          `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            id,
            environment,
            req.user?.id ?? null,
            req.user?.name ?? req.user?.email ?? "Platform Admin",
            existing.status,
            nextStatus,
            parsed.data.auditNote ?? (nextStatus === "won" ? "Marked Won (manual provisioning still required)" : null),
          ],
        );
      }

      return res.json({ inquiry: updated });
    } catch {
      return res.status(500).json({ message: "Unable to update inquiry." });
    }
  });
}
