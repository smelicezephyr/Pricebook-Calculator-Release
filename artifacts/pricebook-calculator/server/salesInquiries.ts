import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, createHmac } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { pool } from "./db";
import { billingAudit } from "./billingState";
import { platformCsrf, requirePlatformOwner, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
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
export const DEFAULT_TRUSTED_PROXY_HOPS = 1;
export const MIN_RATE_LIMIT_SECRET_BYTES = 16;

/**
 * Explicit allowlist of promotional campaign lifecycle states eligible to expose
 * a public Founding Customer waitlist offer when public_waitlist_open and
 * campaign.waitlist_enabled are both true.
 * Draft, paused, closed, archived, rejected, retired, or unknown states fail closed.
 */
export const ELIGIBLE_WAITLIST_CAMPAIGN_STATES = ["approved", "scheduled", "active"] as const;
const ELIGIBLE_WAITLIST_CAMPAIGN_STATE_SET = new Set<string>(ELIGIBLE_WAITLIST_CAMPAIGN_STATES);

export class RateLimitConfigError extends Error {
  readonly code = "inquiry_rate_limit_misconfigured" as const;
  constructor(message: string) {
    super(message);
    this.name = "RateLimitConfigError";
  }
}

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
 *                          && ELIGIBLE_WAITLIST_CAMPAIGN_STATES.includes(promotional_campaigns.lifecycle_state)
 *
 * Explicit allowlist: 'approved', 'scheduled', 'active'.
 * Draft, paused, closed, archived, rejected, retired, null, or unknown states fail closed.
 * Fails closed whenever billing_launch_state or promotional_campaigns cannot be loaded.
 * Independent of public_registration_open, customer_checkout_enabled, live_billing_enabled,
 * production_enforcement_enabled, and promotional allocation capacity.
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
      ELIGIBLE_WAITLIST_CAMPAIGN_STATE_SET.has(campaignLifecycleState);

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
  trustedProxyHops?: number;
} | null = null;

export function setInquiryRateLimitClockForTests(fn: (() => number) | null) {
  rateLimitNowFn = fn ?? (() => Date.now());
}

export function setInquiryRateLimitConfigForTests(
  cfg: {
    windowSeconds?: number;
    maxPerIp?: number;
    maxPerEmail?: number;
    trustedProxyHops?: number;
  } | null,
) {
  rateLimitOverridesForTests = cfg;
}

export async function resetInquiryRateLimitsForTests() {
  await pool.query("DELETE FROM public_inquiry_rate_limits").catch(() => {});
}

function parseBoundedIntConfig(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new RateLimitConfigError(`Invalid integer configuration for ${name}.`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new RateLimitConfigError(`Out-of-bounds configuration for ${name} (allowed ${min}..${max}).`);
  }
  return n;
}

export function getRateLimitConfig(env: NodeJS.ProcessEnv = process.env) {
  const windowSeconds =
    rateLimitOverridesForTests?.windowSeconds ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_RATE_WINDOW_SECONDS",
      env.PUBLIC_INQUIRY_RATE_WINDOW_SECONDS,
      DEFAULT_RATE_WINDOW_SECONDS,
      60,
      86400,
    );
  const maxPerIp =
    rateLimitOverridesForTests?.maxPerIp ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_RATE_MAX_PER_IP",
      env.PUBLIC_INQUIRY_RATE_MAX_PER_IP,
      DEFAULT_RATE_MAX_PER_IP,
      1,
      100,
    );
  const maxPerEmail =
    rateLimitOverridesForTests?.maxPerEmail ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_RATE_MAX_PER_EMAIL",
      env.PUBLIC_INQUIRY_RATE_MAX_PER_EMAIL,
      DEFAULT_RATE_MAX_PER_EMAIL,
      1,
      50,
    );
  const trustedProxyHops =
    rateLimitOverridesForTests?.trustedProxyHops ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS",
      env.PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS,
      DEFAULT_TRUSTED_PROXY_HOPS,
      0,
      5,
    );
  return { windowSeconds, maxPerIp, maxPerEmail, trustedProxyHops };
}

export function resolveRateLimitHmacSecret(env: NodeJS.ProcessEnv = process.env): string {
  const dedicated = env.PUBLIC_INQUIRY_RATE_LIMIT_SECRET;
  if (dedicated !== undefined && dedicated.trim() !== "") {
    if (dedicated.trim().length < MIN_RATE_LIMIT_SECRET_BYTES) {
      throw new RateLimitConfigError(
        `PUBLIC_INQUIRY_RATE_LIMIT_SECRET must be at least ${MIN_RATE_LIMIT_SECRET_BYTES} characters.`,
      );
    }
    return dedicated.trim();
  }
  const sessionSecret = env.SESSION_SECRET?.trim();
  if (!sessionSecret || sessionSecret.length < MIN_RATE_LIMIT_SECRET_BYTES) {
    throw new RateLimitConfigError(
      "Missing required HMAC secret configuration for public inquiry rate limiting.",
    );
  }
  return sessionSecret;
}

export function privacyHash(
  scope: "ip" | "target",
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveRateLimitHmacSecret(env);
  return createHmac("sha256", key).update(`${scope}:${value}`).digest("hex");
}

function hashDedup(environment: InquiryEnvironment, inquiryType: string, emailNorm: string, companyName: string): string {
  const companyNorm = companyName.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256")
    .update(`${environment}|${inquiryType}|${emailNorm}|${companyNorm}`)
    .digest("hex");
}

function normalizeIpAddress(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("::ffff:")) {
    const v4 = trimmed.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return trimmed;
}

/**
 * Returns true only when the immediate TCP peer address is a loopback, link-local,
 * RFC 1918 private, RFC 6598 CGNAT, or IPv6 ULA address — i.e., a reverse proxy
 * hop on the local/internal network rather than a direct public Internet client.
 */
export function isTrustedProxyPeerAddress(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = normalizeIpAddress(rawIp);
  const family = isIP(ip);
  if (family === 4) {
    const octets = ip.split(".").map(Number);
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o))) return false;
    const [a, b] = octets;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / internal ingress
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1") return true;
    if (lower.startsWith("fe80:")) return true; // link-local
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA fc00::/7
    return false;
  }
  return false;
}

/**
 * Spoof-resistant client IP resolution:
 * - Only trusts X-Forwarded-For when Express trust proxy is enabled, trustedProxyHops >= 1,
 *   AND the immediate TCP peer (req.socket.remoteAddress) is a trusted internal/loopback proxy.
 * - If a client connects directly from a public IP (bypassing any proxy), X-Forwarded-For is
 *   ignored completely and req.socket.remoteAddress is used.
 * - When behind `hops` trusted proxies, selects the entry `hops` from the right in
 *   X-Forwarded-For, ignoring attacker-prepended leftmost values.
 */
export function resolveTrustedClientIp(
  req: Request,
  trustedProxyHops?: number,
): string {
  const socketIp = normalizeIpAddress(req.socket?.remoteAddress || "");
  const expressTrustProxy = req.app?.get?.("trust proxy");
  const hops =
    trustedProxyHops ??
    (typeof expressTrustProxy === "number" && Number.isInteger(expressTrustProxy) && expressTrustProxy >= 0
      ? expressTrustProxy
      : DEFAULT_TRUSTED_PROXY_HOPS);

  if (expressTrustProxy && hops >= 1 && isTrustedProxyPeerAddress(socketIp)) {
    const xffHeader = req.headers["x-forwarded-for"];
    const xffRaw = Array.isArray(xffHeader) ? xffHeader.join(",") : xffHeader;
    if (typeof xffRaw === "string" && xffRaw.trim().length > 0) {
      const parts = xffRaw
        .split(",")
        .map((p) => normalizeIpAddress(p))
        .filter((p) => p.length > 0 && isIP(p) !== 0);
      if (parts.length > 0) {
        const idx = Math.max(0, parts.length - hops);
        return parts[idx];
      }
    }
  }

  return socketIp || "unknown";
}

/**
 * HTTP middleware mounted BEFORE the global 25 MB express.json() parser in server/index.ts.
 * Enforces Content-Type: application/json (415), Content-Length <= 16 KB (413),
 * and stream-aborts chunked/spoofed-length bodies exceeding 16 KB BEFORE parsing.
 */
export function publicInquiryBodyMiddleware() {
  const strictJsonParser = express.json({
    limit: PUBLIC_INQUIRY_MAX_BODY_BYTES,
    strict: true,
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf;
    },
  });

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") {
      return next();
    }
    res.setHeader("Cache-Control", "no-store");

    const contentType = (req.headers["content-type"] || "").toLowerCase();
    if (!contentType.includes("application/json")) {
      return res.status(415).json({
        code: "unsupported_media_type",
        message: "Requests must use application/json.",
      });
    }

    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const parsedLen = Number(contentLengthHeader);
      if (!Number.isFinite(parsedLen) || parsedLen < 0) {
        return res.status(400).json({
          code: "invalid_inquiry",
          message: "Invalid Content-Length header.",
        });
      }
      if (parsedLen > PUBLIC_INQUIRY_MAX_BODY_BYTES) {
        return res.status(413).json({
          code: "payload_too_large",
          message: "Request payload exceeds the maximum allowed size.",
        });
      }
    }

    strictJsonParser(req, res, (err: any) => {
      if (!err) return next();
      if (err.type === "entity.too.large" || err.status === 413 || err.statusCode === 413) {
        return res.status(413).json({
          code: "payload_too_large",
          message: "Request payload exceeds the maximum allowed size.",
        });
      }
      if (err.type === "entity.parse.failed" || err instanceof SyntaxError || err.status === 400) {
        return res.status(400).json({
          code: "invalid_inquiry",
          message: "Request body must be a valid JSON object.",
        });
      }
      return res.status(400).json({
        code: "invalid_inquiry",
        message: "Unable to parse inquiry request body.",
      });
    });
  };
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
      const trustedIp = resolveTrustedClientIp(req, rateCfg.trustedProxyHops);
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
      if (err instanceof RateLimitConfigError) {
        return res.status(503).json({
          code: err.code,
          message: "Public inquiry submissions are temporarily unavailable.",
        });
      }
      return res.status(500).json({
        code: "inquiry_unavailable",
        message: "Unable to record your inquiry right now. Please try again later.",
      });
    }
  });

  // Platform Super Admin: View independent public waitlist availability and audit history (read-only for secondary Super Admins)
  app.get("/api/platform-admin/waitlist/availability", requireSuperAdmin, async (req, res) => {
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
      return res.json({
        availability,
        canManageWaitlistAvailability: Boolean(req.user?.isPlatformOwner),
        audit,
      });
    } catch {
      return res.status(500).json({ message: "Unable to load waitlist availability." });
    }
  });

  // Canonical Platform Owner: Toggle independent public_waitlist_open control with atomic dual audit logs.
  // NEVER modifies public_registration_open, customer_checkout_enabled, live_billing_enabled,
  // or production_enforcement_enabled.
  app.patch(
    "/api/platform-admin/waitlist/availability",
    requirePlatformOwner,
    platformCsrf,
    requireRecentSignIn,
    async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        const schema = z
          .object({
            publicWaitlistOpen: z.boolean(),
            expectedEnvironment: z.enum(["development", "production"]),
            reason: z.string().trim().min(5, "Provide a brief audit reason (at least 5 characters).").max(500),
            confirmChange: z.literal(true, {
              errorMap: () => ({ message: "Explicit confirmation is required before changing waitlist availability." }),
            }),
          })
          .strict();
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            message: parsed.error.errors[0]?.message ?? "Invalid waitlist availability update.",
          });
        }

        const environment = resolveInquiryEnvironment();
        if (parsed.data.expectedEnvironment !== environment) {
          return res.status(400).json({
            code: "environment_mismatch",
            message: `Target environment mismatch: expected '${parsed.data.expectedEnvironment}', runtime is '${environment}'.`,
          });
        }

        let unchanged = false;
        let platformAuditLogId: number | null = null;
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

          if (previousValue === nextValue) {
            await client.query("ROLLBACK");
            unchanged = true;
          } else {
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

            const { rows: [platAudit] } = await client.query<{ id: number }>(
              `INSERT INTO platform_audit_logs
                 (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
               VALUES ($1, 'waitlist_availability_updated', NULL, $2, $3, $4::json, 'success')
               RETURNING id`,
              [
                req.user?.id ?? null,
                req.user?.id ?? null,
                parsed.data.reason,
                JSON.stringify({
                  environment,
                  previousPublicWaitlistOpen: previousValue,
                  newPublicWaitlistOpen: nextValue,
                  otherCommercialFlags: {
                    publicRegistrationOpen: current.public_registration_open === true,
                    customerCheckoutEnabled: current.customer_checkout_enabled === true,
                    liveBillingEnabled: current.live_billing_enabled === true,
                    productionEnforcementEnabled: current.production_enforcement_enabled === true,
                  },
                }),
              ],
            );
            platformAuditLogId = platAudit?.id ?? null;

            await client.query("COMMIT");
          }
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }

        const availability = await evaluateFoundingWaitlistAvailability();
        return res.json({
          availability,
          unchanged,
          platformAuditLogId,
        });
      } catch {
        return res.status(500).json({ message: "Unable to update waitlist availability." });
      }
    },
  );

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
        canManageWaitlistAvailability: Boolean(req.user?.isPlatformOwner),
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
