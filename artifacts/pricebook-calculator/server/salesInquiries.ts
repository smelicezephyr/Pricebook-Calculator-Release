import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, createHmac } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { pool } from "./db";
import { billingAudit } from "./billingState";
import { getSafeClerkAuth } from "./clerkAuth";
import { platformCsrf, requirePlatformOwner, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import { scheduleNotification } from "./notificationService";
import {
  applyMarketingSuppression,
  getConsentLifecycleReady,
  isInquiryCurrentlyWithdrawn,
  lockForWithdrawal,
  requestedContentDetails,
  WITHDRAWAL_REFRESH_REQUIRED,
  lockInquiryActions,
  lockSuppressionKeys,
  checkMarketingExport,
  getOpenRecoveryHold,
  recordLifecycleEvent,
  registerConsentLifecycle,
} from "./consentLifecycle";
import {
  REVIEW_STATE_COLUMN,
  isWithdrawalRequestType,
  listReviews,
  openPreviousAddressReviews,
} from "./previousAddressReview";
import { MARKETING_EXPORT_LOCK, isMarketingExportLocked } from "./marketingExportLock";
import { PROVISIONAL_RETENTION_POLICY } from "@shared/retentionPolicy";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import { INQUIRY_CHANNEL_CLOSED } from "@shared/inquiryChannels";
import {
  InquiryChannelClosedError,
  assertInquiryChannelStillOpen,
  describeInquiryChannels,
  evaluateInquiryChannel,
  isInquiryChannelSwitchedOn,
  getInquiryGovernanceReady,
  inquiryOpeningBlockers,
  isTestRecordSql,
  registerInquiryGovernance,
} from "./inquiryGovernance";

export const PRIVACY_REQUEST_TYPES = [
  "access",
  "correction",
  "marketing_withdrawal",
  "inquiry_withdrawal",
  "personal_data_deletion",
] as const;
export type PrivacyRequestType = (typeof PRIVACY_REQUEST_TYPES)[number];

export const PRIVACY_REQUEST_STATUSES = [
  "received",
  "verification_pending",
  "verified",
  "in_progress",
  "completed",
  "declined",
] as const;
export type PrivacyRequestStatus = (typeof PRIVACY_REQUEST_STATUSES)[number];

export type ProspectPrivacySchemaState = "complete" | "partial" | "absent";

export function marketingSuppressionEmailHash(rawEmail: string): string {
  const normalized = rawEmail.trim().toLowerCase();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export async function getProspectPrivacySchema(): Promise<{
  state: ProspectPrivacySchemaState;
  /** All tables and columns exist (database triggers may still be missing). */
  storageReady: boolean;
  hasSuppressionTable: boolean;
}> {
  const { rows: [r] } = await pool.query<{
    requests: boolean;
    suppressions: boolean;
    columns: number;
    triggers: number;
  }>(
    `SELECT
       (to_regclass('public.prospect_privacy_requests') IS NOT NULL) AS requests,
       (to_regclass('public.marketing_consent_suppressions') IS NOT NULL) AS suppressions,
       (SELECT COUNT(*)::int FROM information_schema.columns
         WHERE table_schema = 'public'
           AND (table_name, column_name) IN (
             ('sales_inquiries', 'original_marketing_consent'),
             ('sales_inquiries', 'marketing_consent_withdrawn_at'),
             ('sales_inquiries', 'inquiry_withdrawn_at'),
             ('prospect_privacy_requests', 'fulfillment_evidence')
           )) AS columns,
       (SELECT COUNT(*)::int FROM pg_trigger
         WHERE tgenabled IN ('O', 'A')
           AND (tgname, tgrelid) IN (
             ('trg_sales_inquiries_marketing_suppression', to_regclass('public.sales_inquiries')),
             ('trg_marketing_consent_suppressions_no_delete', to_regclass('public.marketing_consent_suppressions'))
           )) AS triggers`,
  );
  const storageReady = r.requests && r.suppressions && r.columns === 4;
  const state: ProspectPrivacySchemaState =
    storageReady && r.triggers === 2
      ? "complete"
      : !r.requests && !r.suppressions && r.columns === 0 && r.triggers === 0
        ? "absent"
        : "partial";
  return { state, storageReady, hasSuppressionTable: r.suppressions };
}

export async function getProspectPrivacySchemaState(): Promise<ProspectPrivacySchemaState> {
  return (await getProspectPrivacySchema()).state;
}

export async function hasProspectPrivacySchema(): Promise<boolean> {
  return (await getProspectPrivacySchemaState()) === "complete";
}

export async function getMarketingSuppressionStatus(
  db: { query: (text: string, params: unknown[]) => Promise<{ rows: any[] }> },
  environment: string,
  businessEmail: string,
) {
  const emailNorm = businessEmail.trim().toLowerCase();
  const emailHash = marketingSuppressionEmailHash(emailNorm);
  const { rows: [sup] } = await db.query(
    `SELECT id, suppressed_at FROM marketing_consent_suppressions
      WHERE environment = $1 AND email_hash = $2 AND reconsented_at IS NULL`,
    [environment, emailHash],
  );
  const { rows: [counts] } = await db.query(
    `SELECT COUNT(*)::int AS matching,
            COUNT(*) FILTER (WHERE marketing_consent IS TRUE OR marketing_consent_withdrawn_at IS NULL)::int AS unsuppressed
       FROM sales_inquiries
      WHERE environment = $1 AND LOWER(BTRIM(business_email)) = $2`,
    [environment, emailNorm],
  );
  return {
    verified: Boolean(sup) && counts.unsuppressed === 0,
    suppressionActive: Boolean(sup),
    suppressionRecordId: (sup?.id ?? null) as number | null,
    suppressedAt: (sup?.suppressed_at ?? null) as string | null,
    matchingInquiryCount: counts.matching as number,
    unsuppressedInquiryCount: counts.unsuppressed as number,
    emailHashPrefix: emailHash.slice(0, 12),
  };
}

export const INQUIRY_STATUSES = [
  "new",
  "contacted",
  "qualified",
  "proposal_sent",
  "won",
  "lost",
] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

// ── Structured Founding Customer Acquisition Pipeline (Phase 6G.11A) ──
export const PRELAUNCH_FOUNDING_STAGES = [
  "seat_requested",
  "under_review",
  "qualified",
  "approved",
  "declined",
  "withdrawn",
] as const;
export const COMMERCIALLY_LOCKED_STAGES = [
  "invited",
  "enrollment_started",
  "subscription_activated",
  "active_customer",
] as const;
export const FOUNDING_PIPELINE_STAGES = [
  "seat_requested",
  "under_review",
  "qualified",
  "approved",
  "invited",
  "enrollment_started",
  "subscription_activated",
  "active_customer",
  "declined",
  "withdrawn",
] as const;
export type FoundingPipelineStage = (typeof FOUNDING_PIPELINE_STAGES)[number];

export const FOUNDING_STAGE_LABELS: Record<FoundingPipelineStage, string> = {
  seat_requested: "Seat Requested",
  under_review: "Under Review",
  qualified: "Qualified",
  approved: "Approved",
  invited: "Invited",
  enrollment_started: "Enrollment Started",
  subscription_activated: "Subscription Activated",
  active_customer: "Active Customer",
  declined: "Declined",
  withdrawn: "Withdrawn",
};

export const FOUNDING_TRANSITIONS: Record<FoundingPipelineStage, readonly FoundingPipelineStage[]> = {
  seat_requested: ["under_review", "declined", "withdrawn"],
  under_review: ["qualified", "declined", "withdrawn"],
  qualified: ["approved", "under_review", "declined", "withdrawn"],
  approved: ["qualified", "under_review", "declined", "withdrawn"],
  invited: [],
  enrollment_started: [],
  subscription_activated: [],
  active_customer: [],
  declined: ["under_review"],
  withdrawn: ["under_review"],
};

const COMMERCIALLY_LOCKED_SET = new Set<string>(COMMERCIALLY_LOCKED_STAGES);

export function normalizeFoundingStage(qualificationStatus: string | null | undefined, legacyStatus?: string | null): FoundingPipelineStage {
  const q = (qualificationStatus ?? "").trim().toLowerCase();
  if (q === "seat_requested" || q === "pending_review" || q === "") {
    if (legacyStatus === "contacted") return "under_review";
    if (legacyStatus === "qualified") return "qualified";
    if (legacyStatus === "proposal_sent") return "approved";
    if (legacyStatus === "lost") return "declined";
    return "seat_requested";
  }
  if ((FOUNDING_PIPELINE_STAGES as readonly string[]).includes(q)) {
    return q as FoundingPipelineStage;
  }
  return "seat_requested";
}

export function mapStageToLegacyStatus(stage: FoundingPipelineStage): InquiryStatus {
  switch (stage) {
    case "seat_requested":
      return "new";
    case "under_review":
      return "contacted";
    case "qualified":
      return "qualified";
    case "approved":
    case "invited":
    case "enrollment_started":
      return "proposal_sent";
    case "subscription_activated":
    case "active_customer":
      return "won";
    case "declined":
    case "withdrawn":
      return "lost";
  }
}

export function isConsequentialFoundingTransition(fromStage: FoundingPipelineStage, toStage: FoundingPipelineStage): boolean {
  if (toStage === "approved" || toStage === "declined" || toStage === "withdrawn") return true;
  if (fromStage === "approved") return true; // approval reversal
  if ((fromStage === "declined" || fromStage === "withdrawn") && toStage === "under_review") return true; // reopen
  return false;
}

export function hasRecentClerkSignIn(req: Request): boolean {
  try {
    const claims = getSafeClerkAuth(req).sessionClaims as { fva?: unknown; auth_time?: unknown } | null | undefined;
    const fvaFirst = Array.isArray(claims?.fva) ? claims.fva[0] : undefined;
    const recentlyVerified =
      typeof fvaFirst === "number" && Number.isFinite(fvaFirst) && fvaFirst >= 0 && fvaFirst <= 10;
    const nowSec = Date.now() / 1000;
    const recentAuthTime =
      typeof claims?.auth_time === "number" && Number.isFinite(claims.auth_time) && nowSec - claims.auth_time <= 600;
    return recentlyVerified || recentAuthTime;
  } catch {
    return false;
  }
}

/**
 * Neutralizes spreadsheet formula injection (including leading whitespace bypasses
 * such as " =SUM(A1)", "\t+cmd", "\r-1+1", "@HYPERLINK") and applies RFC-4180 CSV quoting.
 */
export function csvSafeCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let str = String(value).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmedLeading = str.replace(/^[\s\u00a0\u200b]+/, "");
  if (
    trimmedLeading.length > 0 &&
    (trimmedLeading.startsWith("=") ||
      trimmedLeading.startsWith("+") ||
      trimmedLeading.startsWith("-") ||
      trimmedLeading.startsWith("@") ||
      str.startsWith("\t") ||
      str.startsWith("\r") ||
      str.startsWith("\n"))
  ) {
    str = `'${str}`;
  }
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsvIsoUtc(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function formatCsvInquiryType(raw: unknown): string {
  if (raw === "founding_customer") return "Founding Customer Waitlist";
  if (raw === "enterprise") return "Enterprise / PE";
  if (raw === "consultant_partner") return "Consultant Partner";
  return String(raw ?? "");
}

function formatCsvInterval(raw: unknown): string {
  if (raw === "annual") return "Annual";
  if (raw === "monthly") return "Monthly";
  return "";
}

export function buildInquiriesCsv(
  rows: Array<Record<string, unknown>>,
  profile: "operational" | "marketing",
  options: { includeMarketingConsent?: boolean; marketingLocked?: boolean } = {},
): string {
  const headers =
    profile === "marketing"
      ? [
          "Inquiry ID",
          "Environment",
          "Inquiry Type",
          "Acquisition Stage",
          "First Name",
          "Last Name",
          "Business Email",
          "Company Name",
          "Job Title",
          "Interested Plan",
          "Billing Interval",
          "ServiceTitan Tenants",
          "Operational Consent",
          "Marketing Consent",
          "Consent Verification",
          "Consent Recorded At (UTC)",
          "Disclosure Version",
          "Submitted At (UTC)",
        ]
      : [
          "Inquiry ID",
          "Environment",
          "Inquiry Type",
          "Acquisition Stage",
          "First Name",
          "Last Name",
          "Business Email",
          "Company Name",
          "Job Title",
          "Annual Revenue Range",
          "Interested Plan",
          "Billing Interval",
          "ServiceTitan Tenants",
          "Additional Pro Tenants",
          "Requirements",
          "Operational Consent",
          options.marketingLocked
            ? "Usage Restriction (NOT FOR MARKETING USE)"
            : "Marketing Consent Record (NOT export eligibility)",
          "Consent Recorded At (UTC)",
          "Disclosure Version",
          "Duplicate Count",
          "Last Duplicate At (UTC)",
          "Submitted At (UTC)",
          "Updated At (UTC)",
        ];

  const lines: string[] = [headers.map(csvSafeCell).join(",")];
  for (const r of rows) {
    const stage =
      r.inquiry_type === "founding_customer"
        ? FOUNDING_STAGE_LABELS[normalizeFoundingStage(r.qualification_status as string, r.status as string)]
        : String(r.status ?? "new");
    const planLabel =
      r.interested_plan_id === "starter"
        ? "Starter"
        : r.interested_plan_id === "growth"
          ? "Growth"
          : r.interested_plan_id === "pro"
            ? "Multi-Location / Pro"
            : "";
    const cols =
      profile === "marketing"
        ? [
            r.id,
            r.environment,
            formatCsvInquiryType(r.inquiry_type),
            stage,
            r.first_name,
            r.last_name,
            r.business_email,
            r.company_name,
            r.job_title ?? "",
            planLabel,
            formatCsvInterval(r.preferred_interval),
            r.tenant_count_label ?? "",
            r.contact_consent ? "Yes" : "No",
            r.marketing_consent ? "Yes" : "No",
            r.marketing_reconsented_at ? "Owner-attested" : "Public form (not recipient-confirmed)",
            formatCsvIsoUtc(r.consent_recorded_at),
            r.disclosure_version ?? "",
            formatCsvIsoUtc(r.created_at),
          ]
        : [
            r.id,
            r.environment,
            formatCsvInquiryType(r.inquiry_type),
            stage,
            r.first_name,
            r.last_name,
            r.business_email,
            r.company_name,
            r.job_title ?? "",
            r.annual_revenue_range ?? "",
            planLabel,
            formatCsvInterval(r.preferred_interval),
            r.tenant_count_label ?? "",
            r.additional_pro_tenants ?? 0,
            r.requirements ?? "",
            r.contact_consent ? "Yes" : "No",
            options.marketingLocked
              ? "Marketing use prohibited"
              : options.includeMarketingConsent ? (r.marketing_consent ? "Yes" : "No") : "Platform Owner only",
            formatCsvIsoUtc(r.consent_recorded_at),
            r.disclosure_version ?? "",
            r.duplicate_submission_count ?? 0,
            formatCsvIsoUtc(r.last_duplicate_at),
            formatCsvIsoUtc(r.created_at),
            formatCsvIsoUtc(r.updated_at),
          ];
    lines.push(cols.map(csvSafeCell).join(","));
  }
  return lines.join("\r\n");
}

export type InquiryEnvironment = "development" | "production";

/** Current disclosure version, for all inquiry types and for owner-recorded reconsent. */
export const PUBLIC_WAITLIST_DISCLOSURE_VERSION = INQUIRY_DISCLOSURE_VERSION;
export const PRODUCTION_WAITLIST_OPEN_PHRASE = "OPEN PRODUCTION PUBLIC WAITLIST" as const;
export const HELD_PENDING_PAGE_SIZE = 20;
export const HELD_DETAIL_PAGE_SIZE = 10;
const positiveRecordId = (value: unknown) => (/^[1-9]\d{0,8}$/.test(String(value)) ? Number(value) : null);
const positivePage = (value: unknown) => positiveRecordId(value) ?? 1;
export const PRODUCTION_CANONICAL_INQUIRY_HOST = "pricebook-calc.com" as const;

export type PublicInquiryRateLimitMode = "trusted_proxy" | "ip_independent";
export type ResolvedRateLimitModeState =
  | { configuredMode: "trusted_proxy"; valid: true; error: null }
  | { configuredMode: "ip_independent"; valid: true; error: null }
  | { configuredMode: "unset"; valid: true; error: null }
  | { configuredMode: "invalid"; rawValue: string; valid: false; error: string };

export function parsePublicInquiryRateLimitMode(
  env: NodeJS.ProcessEnv = rateLimitEnvForTests ?? process.env,
): ResolvedRateLimitModeState {
  const raw = env.PUBLIC_INQUIRY_RATE_LIMIT_MODE;
  if (raw === undefined || raw.trim() === "") {
    return { configuredMode: "unset", valid: true, error: null };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "trusted_proxy") {
    return { configuredMode: "trusted_proxy", valid: true, error: null };
  }
  if (normalized === "ip_independent") {
    return { configuredMode: "ip_independent", valid: true, error: null };
  }
  return {
    configuredMode: "invalid",
    rawValue: raw.trim(),
    valid: false,
    error: `Invalid PUBLIC_INQUIRY_RATE_LIMIT_MODE value '${raw.trim()}'. Supported explicit values are 'trusted_proxy' or 'ip_independent'.`,
  };
}

export interface ProductionWaitlistReadiness {
  ready: boolean;
  blockers: string[];
}

/**
 * Strictly validates dedicated production HMAC secret format:
 * - Must be EXACTLY 64 hexadecimal characters representing 32 random bytes (256 bits).
 * - Rejects missing, non-hex, wrong-length, or degenerate low-variety placeholder strings.
 * - NOTE: Cryptographic randomness must be established at generation time using a CSPRNG
 *   (e.g., 32 random bytes hex-encoded) and cannot be proven from string format alone.
 * - Shared identically by runtime enforcement (resolveRateLimitHmacSecret) and Gate A readiness
 *   (evaluateProductionWaitlistReadiness).
 */
export function isValidProductionRateLimitSecret(raw: string | undefined): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
    return false;
  }
  // Reject trivial repeated-character hex placeholders (e.g. "0000...0000" or "aaaa...aaaa")
  const uniqueHexChars = new Set(trimmed.toLowerCase()).size;
  if (uniqueHexChars < 8) {
    return false;
  }
  return true;
}

/**
 * Server-authoritative Gate A readiness check for opening the PRODUCTION public waitlist.
 * Fails closed whenever dedicated 64-hex-char (32-byte) rate-limit secret, explicit network
 * protection configuration (`trusted_proxy` with valid hops OR explicit `ip_independent` with
 * full unweakened compensating controls), or explicit production privacy/notification readiness
 * verification is unresolved.
 * NEVER infers IP-independent approval from missing proxy configuration.
 */
export function evaluateProductionWaitlistReadiness(
  env: NodeJS.ProcessEnv = rateLimitEnvForTests ?? process.env,
): ProductionWaitlistReadiness {
  const blockers: string[] = [];
  if (!isValidProductionRateLimitSecret(env.PUBLIC_INQUIRY_RATE_LIMIT_SECRET)) {
    blockers.push(
      "Dedicated PUBLIC_INQUIRY_RATE_LIMIT_SECRET (exact 64-character hex string representing 32 random bytes) is not configured.",
    );
  }

  const modeState = parsePublicInquiryRateLimitMode(env);
  const proxyHopsRaw = env.PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS?.trim() ?? "";
  const hasValidProxyHops =
    /^\d+$/.test(proxyHopsRaw) && Number(proxyHopsRaw) >= 1 && Number(proxyHopsRaw) <= 5;

  if (!modeState.valid) {
    blockers.push(modeState.error);
  } else if (modeState.configuredMode === "ip_independent") {
    if (proxyHopsRaw !== "") {
      blockers.push(
        "Contradictory configuration: PUBLIC_INQUIRY_RATE_LIMIT_MODE=ip_independent cannot be combined with PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS.",
      );
    }
    // Verify compensating controls cannot be silently weakened under IP-independent mode
    try {
      const cfg = getRateLimitConfig(env, "production");
      if (cfg.windowSeconds < DEFAULT_RATE_WINDOW_SECONDS) {
        blockers.push(
          `IP-independent mode requires PUBLIC_INQUIRY_RATE_WINDOW_SECONDS >= ${DEFAULT_RATE_WINDOW_SECONDS} (15 minutes).`,
        );
      }
      if (cfg.globalAttemptMax15m > DEFAULT_GLOBAL_ATTEMPT_MAX_15M) {
        blockers.push(
          `IP-independent mode requires PUBLIC_INQUIRY_GLOBAL_ATTEMPT_MAX_15M <= ${DEFAULT_GLOBAL_ATTEMPT_MAX_15M}.`,
        );
      }
      if (cfg.globalMax15m > DEFAULT_GLOBAL_RATE_MAX_15M) {
        blockers.push(
          `IP-independent mode requires PUBLIC_INQUIRY_GLOBAL_MAX_15M <= ${DEFAULT_GLOBAL_RATE_MAX_15M}.`,
        );
      }
      if (cfg.globalMaxHourly > DEFAULT_GLOBAL_RATE_MAX_HOURLY) {
        blockers.push(
          `IP-independent mode requires PUBLIC_INQUIRY_GLOBAL_MAX_HOURLY <= ${DEFAULT_GLOBAL_RATE_MAX_HOURLY}.`,
        );
      }
      if (cfg.maxPerEmail > DEFAULT_RATE_MAX_PER_EMAIL) {
        blockers.push(
          `IP-independent mode requires PUBLIC_INQUIRY_RATE_MAX_PER_EMAIL <= ${DEFAULT_RATE_MAX_PER_EMAIL}.`,
        );
      }
    } catch (err: any) {
      blockers.push(
        err?.message ?? "Invalid public inquiry rate-limit configuration under ip_independent mode.",
      );
    }
  } else {
    // Both explicit "trusted_proxy" and "unset" preserve existing Gate A trusted-proxy requirement
    if (!hasValidProxyHops) {
      blockers.push("Explicit production PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS topology is not configured.");
    }
  }

  if (env.PRODUCTION_WAITLIST_READINESS_VERIFIED !== "true") {
    blockers.push(
      "Production privacy disclosure, retention policy, and notification policy readiness have not been explicitly verified.",
    );
  }
  return { ready: blockers.length === 0, blockers };
}
export const PUBLIC_INQUIRY_MAX_BODY_BYTES = 16 * 1024; // 16 KB
export const DEFAULT_RATE_WINDOW_SECONDS = 15 * 60; // 15 minutes
export const GLOBAL_HOURLY_WINDOW_SECONDS = 60 * 60; // 60 minutes
export const DEFAULT_RATE_MAX_PER_IP = 5;
export const DEFAULT_RATE_MAX_PER_EMAIL = 3;
export const DEFAULT_GLOBAL_RATE_MAX_15M = 30;
export const DEFAULT_GLOBAL_RATE_MAX_HOURLY = 90;
export const DEFAULT_GLOBAL_ATTEMPT_MAX_15M = 150;
export const DEFAULT_TRUSTED_PROXY_HOPS = 1;
export const MIN_RATE_LIMIT_SECRET_BYTES = 16;
export const MIN_PRODUCTION_RATE_LIMIT_SECRET_BYTES = 32; // 256 bits (64 hex chars)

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

export const businessEmailSchema = z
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
};

// Shared by all three inquiry types. Contact consent is never inferred; marketing is optional.
const inquiryConsentFields = {
  contactConsent: z.literal(true, {
    errorMap: () => ({ message: "Please confirm contact consent and privacy acknowledgment." }),
  }),
  marketingConsent: z.boolean().optional().default(false),
  acknowledgedDisclosureVersion: z.literal(INQUIRY_DISCLOSURE_VERSION, {
    errorMap: () => ({ message: "This form has been updated. Please refresh the page, review the disclosure and submit again." }),
  }),
};

export const enterpriseInquirySchema = z
  .object({
    ...baseInquiryFields,
    inquiryType: z.literal("enterprise"),
    companyName: safeSingleLineText(1, 140, "Company name is required"),
    jobTitle: safeOptionalSingleLineText(100),
    tenantCountLabel: safeSingleLineText(1, 60, "Select or enter your ServiceTitan tenant count"),
    annualRevenueRange: safeOptionalSingleLineText(60),
    ...inquiryConsentFields,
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
    ...inquiryConsentFields,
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
    ...inquiryConsentFields,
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
  /** Switch and campaign precedence only. Production readiness is not considered. */
  foundingSwitchedOn: boolean;
  /** What the public gets: switched on and, in production, ready and protected. */
  foundingWaitlistOpen: boolean;
  configLoaded: boolean;
  otherCommercialFlags: {
    publicRegistrationOpen: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
}

/** Admin reporting: in production this includes the database protections, not only the Gate A settings. */
async function reportedProductionReadiness(): Promise<ProductionWaitlistReadiness> {
  if (resolveInquiryEnvironment() !== "production") return evaluateProductionWaitlistReadiness();
  const blockers = await inquiryOpeningBlockers("production");
  return { ready: blockers.length === 0, blockers };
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
    foundingSwitchedOn: false,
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
    const foundingSwitchedOn =
      publicWaitlistOpen &&
      campaignWaitlistEnabled &&
      campaignLifecycleState !== null &&
      ELIGIBLE_WAITLIST_CAMPAIGN_STATE_SET.has(campaignLifecycleState);
    // Production fails closed for as long as readiness or a required protection is missing. The switch is kept.
    const foundingWaitlistOpen =
      foundingSwitchedOn &&
      (environment !== "production" || (await inquiryOpeningBlockers(environment)).length === 0);

    return {
      environment,
      publicWaitlistOpen,
      campaignWaitlistEnabled,
      campaignLifecycleState,
      foundingSwitchedOn,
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
  globalMax15m?: number;
  globalMaxHourly?: number;
  globalAttemptMax15m?: number;
  trustedProxyHops?: number | null;
} | null = null;

export function setInquiryRateLimitClockForTests(fn: (() => number) | null) {
  rateLimitNowFn = fn ?? (() => Date.now());
}

export function setInquiryRateLimitConfigForTests(
  cfg: {
    windowSeconds?: number;
    maxPerIp?: number;
    maxPerEmail?: number;
    globalMax15m?: number;
    globalMaxHourly?: number;
    globalAttemptMax15m?: number;
    trustedProxyHops?: number | null;
  } | null,
) {
  rateLimitOverridesForTests = cfg;
}

let rateLimitEnvForTests: NodeJS.ProcessEnv | null = null;
export const currentRateLimitEnv = (): NodeJS.ProcessEnv => rateLimitEnvForTests ?? process.env;
export function setRateLimitEnvForTests(env: NodeJS.ProcessEnv | null) {
  rateLimitEnvForTests = env;
}

let durableRateBucketOverrideForTests:
  | ((params: {
      scopeKey: string;
      environment: InquiryEnvironment;
      maxHits: number;
      windowSeconds: number;
      nowMs: number;
    }) => Promise<{ allowed: boolean; retryAfterSeconds: number }>)
  | null = null;

export function setDurableRateBucketOverrideForTests(
  fn:
    | ((params: {
        scopeKey: string;
        environment: InquiryEnvironment;
        maxHits: number;
        windowSeconds: number;
        nowMs: number;
      }) => Promise<{ allowed: boolean; retryAfterSeconds: number }>)
    | null,
) {
  durableRateBucketOverrideForTests = fn;
}

let inquiryPersistenceFailureHookForTests: (() => Promise<void>) | null = null;
export function setInquiryPersistenceFailureHookForTests(fn: (() => Promise<void>) | null) {
  inquiryPersistenceFailureHookForTests = fn;
}

const RATE_LIMIT_CLEANUP_MIN_INTERVAL_MS = 60_000;
const lastCleanupAtByEnv: Record<InquiryEnvironment, number> = {
  development: 0,
  production: 0,
};
let rateLimitCleanupExecutionsForTests = 0;

export function resetRateLimitCleanupStateForTests() {
  lastCleanupAtByEnv.development = 0;
  lastCleanupAtByEnv.production = 0;
  rateLimitCleanupExecutionsForTests = 0;
}

export function getRateLimitCleanupExecutionsForTests(): number {
  return rateLimitCleanupExecutionsForTests;
}

export async function resetInquiryRateLimitsForTests() {
  resetRateLimitCleanupStateForTests();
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

export function getRateLimitConfig(
  env: NodeJS.ProcessEnv = rateLimitEnvForTests ?? process.env,
  environment: InquiryEnvironment = resolveInquiryEnvironment(),
) {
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
  const globalMax15m =
    rateLimitOverridesForTests?.globalMax15m ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_GLOBAL_MAX_15M",
      env.PUBLIC_INQUIRY_GLOBAL_MAX_15M,
      DEFAULT_GLOBAL_RATE_MAX_15M,
      1,
      500,
    );
  const globalMaxHourly =
    rateLimitOverridesForTests?.globalMaxHourly ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_GLOBAL_MAX_HOURLY",
      env.PUBLIC_INQUIRY_GLOBAL_MAX_HOURLY,
      DEFAULT_GLOBAL_RATE_MAX_HOURLY,
      1,
      2000,
    );
  const globalAttemptMax15m =
    rateLimitOverridesForTests?.globalAttemptMax15m ??
    parseBoundedIntConfig(
      "PUBLIC_INQUIRY_GLOBAL_ATTEMPT_MAX_15M",
      env.PUBLIC_INQUIRY_GLOBAL_ATTEMPT_MAX_15M,
      Math.max(DEFAULT_GLOBAL_ATTEMPT_MAX_15M, globalMax15m * 5),
      1,
      5000,
    );

  const modeState = parsePublicInquiryRateLimitMode(env);
  if (!modeState.valid) {
    throw new RateLimitConfigError(modeState.error);
  }
  const rawHops = env.PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS;
  const hasRawHops = rawHops !== undefined && rawHops.trim() !== "";
  if (modeState.configuredMode === "ip_independent" && hasRawHops) {
    throw new RateLimitConfigError(
      "Contradictory configuration: PUBLIC_INQUIRY_RATE_LIMIT_MODE=ip_independent cannot be combined with PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS.",
    );
  }

  // In production, NEVER silently fall back to an assumed trusted proxy hop count.
  // Absent production configuration yields null (explicitly unconfigured).
  let trustedProxyHops: number | null;
  if (modeState.configuredMode === "ip_independent") {
    trustedProxyHops = null;
  } else if (rateLimitOverridesForTests?.trustedProxyHops !== undefined) {
    trustedProxyHops = rateLimitOverridesForTests.trustedProxyHops;
  } else if (environment === "production") {
    if (!hasRawHops) {
      trustedProxyHops = null;
    } else {
      trustedProxyHops = parseBoundedIntConfig(
        "PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS",
        rawHops,
        DEFAULT_TRUSTED_PROXY_HOPS,
        0,
        5,
      );
    }
  } else {
    trustedProxyHops = parseBoundedIntConfig(
      "PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS",
      env.PUBLIC_INQUIRY_TRUSTED_PROXY_HOPS,
      DEFAULT_TRUSTED_PROXY_HOPS,
      0,
      5,
    );
  }

  return {
    rateLimitMode: modeState.configuredMode,
    windowSeconds,
    maxPerIp,
    maxPerEmail,
    globalMax15m,
    globalMaxHourly,
    globalAttemptMax15m,
    trustedProxyHops,
  };
}

export function resolveRateLimitHmacSecret(
  env: NodeJS.ProcessEnv = rateLimitEnvForTests ?? process.env,
  environment: InquiryEnvironment = resolveInquiryEnvironment(),
): string {
  const dedicated = env.PUBLIC_INQUIRY_RATE_LIMIT_SECRET;

  // Production: strictly require a dedicated 64-hex-char (32-byte) PUBLIC_INQUIRY_RATE_LIMIT_SECRET.
  // Eliminate SESSION_SECRET fallback completely in production.
  if (environment === "production") {
    if (!isValidProductionRateLimitSecret(dedicated)) {
      throw new RateLimitConfigError(
        "Production public inquiry rate limiting requires a dedicated PUBLIC_INQUIRY_RATE_LIMIT_SECRET formatted as exactly 64 hexadecimal characters (32 random bytes).",
      );
    }
    return dedicated!.trim();
  }

  // Development & isolated tests: use dedicated secret if present, else retain SESSION_SECRET fallback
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
  scope: "ip" | "target" | "global",
  value: string,
  env: NodeJS.ProcessEnv = rateLimitEnvForTests ?? process.env,
  environment: InquiryEnvironment = resolveInquiryEnvironment(),
): string {
  const key = resolveRateLimitHmacSecret(env, environment);
  return createHmac("sha256", key).update(`${scope}:${value}`).digest("hex");
}

export function hashInquiryDedup(environment: InquiryEnvironment, inquiryType: string, emailNorm: string, companyName: string): string {
  const companyNorm = companyName.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256")
    .update(`${environment}|${inquiryType}|${emailNorm}|${companyNorm}`)
    .digest("hex");
}

function parseIpv6ToHextets(raw: string): number[] | null {
  const cleaned = raw.trim().toLowerCase();
  // Strip optional zone id (e.g. %eth0)
  const noZone = cleaned.split("%")[0];
  if (!noZone || isIP(noZone) !== 6) return null;

  // Handle embedded IPv4 tail (e.g. ::ffff:192.0.2.128)
  const lastColon = noZone.lastIndexOf(":");
  let working = noZone;
  if (lastColon !== -1 && noZone.slice(lastColon + 1).includes(".")) {
    const v4Part = noZone.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${noZone.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const sides = working.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] ? sides[0].split(":").filter(Boolean) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (sides.length === 1 && missing !== 0) return null;
  if (sides.length === 2 && missing < 1) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((h) => parseInt(h, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

function normalizeIpAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const v4 = trimmed.slice(7);
    if (isIP(v4) === 4) {
      return v4.split(".").map((o) => String(Number(o))).join(".");
    }
  }
  const family = isIP(trimmed);
  if (family === 4) {
    return trimmed.split(".").map((o) => String(Number(o))).join(".");
  }
  if (family === 6) {
    const hextets = parseIpv6ToHextets(trimmed);
    if (hextets) {
      // Unwrap IPv4-mapped IPv6 in hex form (0:0:0:0:0:ffff:xxxx:xxxx)
      if (
        hextets[0] === 0 &&
        hextets[1] === 0 &&
        hextets[2] === 0 &&
        hextets[3] === 0 &&
        hextets[4] === 0 &&
        hextets[5] === 0xffff
      ) {
        return `${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.${hextets[7] & 0xff}`;
      }
      return hextets.map((h) => h.toString(16)).join(":");
    }
  }
  return trimmed;
}

/**
 * Normalizes equivalent IPv4 and IPv6 representations for privacy-preserving rate-limit bucketing.
 * - IPv4 and IPv4-mapped IPv6 (dotted or hex) normalize to canonical dotted-quad IPv4.
 * - IPv6 normalizes to canonical /64 prefix (e.g., "2001:db8:0:1::/64") so privacy-extension
 *   interface-ID rotation within a /64 subnet cannot bypass per-IP rate limiting.
 * - Returns null for malformed or invalid inputs.
 */
export function normalizeClientIpForRateLimit(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const normalized = normalizeIpAddress(raw);
  const family = isIP(normalized);
  if (family === 4) return normalized;
  if (family === 6) {
    const hextets = parseIpv6ToHextets(normalized);
    if (!hextets) return null;
    // Canonical /64 prefix (first 4 hextets, lowercase, no leading zeros)
    const prefix4 = hextets.slice(0, 4).map((h) => h.toString(16)).join(":");
    return `${prefix4}::/64`;
  }
  return null;
}

/**
 * Normalizes a Host header token (strips optional :port, lowercases, rejects comma lists/whitespace).
 */
function normalizeHostnameHeader(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const str = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : "") : raw;
  const trimmed = str.trim().toLowerCase();
  if (!trimmed || trimmed.includes(",") || /\s/.test(trimmed) || trimmed.includes("/")) {
    return null;
  }
  // Reject IPv6 bracketed hosts or malformed colons
  if (trimmed.startsWith("[")) return null;
  const colonIdx = trimmed.indexOf(":");
  const hostOnly = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  if (colonIdx !== -1) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return null;
  }
  if (!/^[a-z0-9.-]+$/.test(hostOnly) || hostOnly.startsWith(".") || hostOnly.endsWith(".")) {
    return null;
  }
  return hostOnly;
}

/**
 * Enforces canonical production hostname (pricebook-calc.com) for POST /api/public/inquiries.
 * - Does NOT blindly trust X-Forwarded-Host to promote a non-canonical Host header.
 * - Rejects missing, malformed, or non-canonical hosts (www.pricebook-calc.com,
 *   pricebook-calc.replit.app, notify.pricebook-calc.com, etc.) in production.
 * - Preserves legitimate development workflows (localhost, 127.0.0.1, *.replit.dev, etc.).
 */
export function validateCanonicalInquiryHost(
  req: Pick<Request, "headers">,
  environment: InquiryEnvironment = resolveInquiryEnvironment(),
): { allowed: boolean; reason: string } {
  if (environment !== "production") {
    return { allowed: true, reason: "development_environment" };
  }

  const hostNorm = normalizeHostnameHeader(req.headers.host);
  if (!hostNorm) {
    return { allowed: false, reason: "missing_or_invalid_host" };
  }
  if (hostNorm !== PRODUCTION_CANONICAL_INQUIRY_HOST) {
    return { allowed: false, reason: "noncanonical_host" };
  }

  // Never trust X-Forwarded-Host to allow a request; if present and contradicting Host, reject
  if (req.headers["x-forwarded-host"] !== undefined) {
    const xfhNorm = normalizeHostnameHeader(req.headers["x-forwarded-host"]);
    if (!xfhNorm || xfhNorm !== PRODUCTION_CANONICAL_INQUIRY_HOST) {
      return { allowed: false, reason: "noncanonical_forwarded_host" };
    }
  }

  return { allowed: true, reason: "canonical_host" };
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
    const hextets = parseIpv6ToHextets(ip);
    if (!hextets) return false;
    // ::1 loopback
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true;
    // fe80::/10 link-local
    if ((hextets[0] & 0xffc0) === 0xfe80) return true;
    // fc00::/7 ULA
    if ((hextets[0] & 0xfe00) === 0xfc00) return true;
    return false;
  }
  return false;
}

export type ClientIpResolutionStatus =
  | "verified_direct"
  | "verified_forwarded"
  | "unconfigured_proxy_hops"
  | "invalid_proxy_hops"
  | "malformed_forwarded_header"
  | "untrusted_or_ambiguous_ip"
  | "unavailable_socket_ip";

export interface ClientIpResolutionAssessment {
  resolvedIp: string | null;
  rateLimitBucketKeyInput: string | null;
  status: ClientIpResolutionStatus;
  xffEntryCount: number;
}

// Bounded, privacy-safe operational diagnostic emitter (never logs raw IPs or XFF contents)
let lastIpDiagWarnAtMs = 0;
const IP_DIAG_WARN_MIN_INTERVAL_MS = 60_000;
function emitBoundedIpResolutionDiagnostic(
  environment: InquiryEnvironment,
  assessment: ClientIpResolutionAssessment,
) {
  const now = Date.now();
  if (now - lastIpDiagWarnAtMs < IP_DIAG_WARN_MIN_INTERVAL_MS) return;
  lastIpDiagWarnAtMs = now;
  console.warn(
    `[SalesInquiries] Client IP resolution degraded (env=${environment}, status=${assessment.status}, xffEntries=${assessment.xffEntryCount}); falling back to global and per-email limits.`,
  );
}

function hasIntermediaryForwardingSignals(headers: Request["headers"]): boolean {
  return Boolean(
    headers["x-forwarded-for"] ||
      headers["forwarded"] ||
      headers["via"] ||
      headers["x-cloud-trace-context"] ||
      headers["x-real-ip"] ||
      headers["cf-connecting-ip"],
  );
}

/**
 * Hardened client IP assessment (secondary control behind durable global & per-email limits):
 * - In production, NEVER falls back implicitly to an assumed trusted proxy hop count.
 * - Does NOT classify a publicly routable socket peer as a verified direct client in production
 *   when intermediary forwarding headers (X-Forwarded-For, Forwarded, Via, X-Cloud-Trace-Context,
 *   X-Real-IP, CF-Connecting-IP) are present and proxy hops are unconfigured — preventing known
 *   intermediary infrastructure with public IPs from being mistaken for an end user.
 * - Rejects unresolved, malformed, or internal/proxy-peer addresses as verified client identities.
 * - Normalizes equivalent IPv4 and IPv6 addresses and buckets IPv6 at /64 prefix granularity.
 */
export function assessTrustedClientIp(
  req: Request,
  trustedProxyHops?: number | null,
  environment: InquiryEnvironment = resolveInquiryEnvironment(),
): ClientIpResolutionAssessment {
  const socketIp = normalizeIpAddress(req.socket?.remoteAddress || "");
  const expressTrustProxy = req.app?.get?.("trust proxy");
  const xffHeader = req.headers["x-forwarded-for"];
  const xffRaw = Array.isArray(xffHeader) ? xffHeader.join(",") : xffHeader;
  const rawTokens = typeof xffRaw === "string" && xffRaw.trim().length > 0 ? xffRaw.split(",") : [];
  const hasProxySignals = hasIntermediaryForwardingSignals(req.headers);

  // Determine effective hop configuration first
  const hops =
    trustedProxyHops !== undefined
      ? trustedProxyHops
      : environment === "production"
        ? null
        : typeof expressTrustProxy === "number" && Number.isInteger(expressTrustProxy) && expressTrustProxy >= 0
          ? expressTrustProxy
          : DEFAULT_TRUSTED_PROXY_HOPS;

  // Direct public socket peer (not an internal proxy):
  // In production, if intermediary forwarding signals are present and hops are unconfigured (null),
  // do NOT treat the publicly routable peer as a verified direct client (it may be edge/CDN/GFE).
  if (socketIp && isIP(socketIp) !== 0 && !isTrustedProxyPeerAddress(socketIp)) {
    if (environment === "production" && hasProxySignals && hops === null) {
      return {
        resolvedIp: null,
        rateLimitBucketKeyInput: null,
        status: "unconfigured_proxy_hops",
        xffEntryCount: rawTokens.length,
      };
    }
    const bucketKey = normalizeClientIpForRateLimit(socketIp);
    return {
      resolvedIp: socketIp,
      rateLimitBucketKeyInput: bucketKey,
      status: "verified_direct",
      xffEntryCount: rawTokens.length,
    };
  }

  // Behind an internal proxy peer (e.g. 127.0.0.1)
  if (hops === null) {
    return {
      resolvedIp: null,
      rateLimitBucketKeyInput: null,
      status: "unconfigured_proxy_hops",
      xffEntryCount: rawTokens.length,
    };
  }

  if (!Number.isInteger(hops) || hops < 0 || hops > 5) {
    return {
      resolvedIp: null,
      rateLimitBucketKeyInput: null,
      status: "invalid_proxy_hops",
      xffEntryCount: rawTokens.length,
    };
  }

  if (hops === 0 || !expressTrustProxy) {
    if (!socketIp || isIP(socketIp) === 0) {
      return {
        resolvedIp: null,
        rateLimitBucketKeyInput: null,
        status: "unavailable_socket_ip",
        xffEntryCount: rawTokens.length,
      };
    }
    if (environment === "production" && isTrustedProxyPeerAddress(socketIp)) {
      return {
        resolvedIp: null,
        rateLimitBucketKeyInput: null,
        status: "untrusted_or_ambiguous_ip",
        xffEntryCount: rawTokens.length,
      };
    }
    return {
      resolvedIp: socketIp,
      rateLimitBucketKeyInput: normalizeClientIpForRateLimit(socketIp),
      status: "verified_direct",
      xffEntryCount: rawTokens.length,
    };
  }

  // Behind trusted proxy peer with explicit hops >= 1
  if (rawTokens.length === 0) {
    if (environment === "production") {
      return {
        resolvedIp: null,
        rateLimitBucketKeyInput: null,
        status: "malformed_forwarded_header",
        xffEntryCount: 0,
      };
    }
    // Development fallback when local request has no X-Forwarded-For
    const bucketKey = normalizeClientIpForRateLimit(socketIp);
    return {
      resolvedIp: socketIp || null,
      rateLimitBucketKeyInput: bucketKey,
      status: socketIp ? "verified_direct" : "unavailable_socket_ip",
      xffEntryCount: 0,
    };
  }

  // Inspect rightmost `hops` entries strictly without silently shifting past malformed entries
  if (rawTokens.length < hops) {
    return {
      resolvedIp: null,
      rateLimitBucketKeyInput: null,
      status: "malformed_forwarded_header",
      xffEntryCount: rawTokens.length,
    };
  }

  const candidateRaw = rawTokens[rawTokens.length - hops]?.trim() ?? "";
  const candidateNorm = normalizeIpAddress(candidateRaw);
  if (!candidateNorm || isIP(candidateNorm) === 0) {
    return {
      resolvedIp: null,
      rateLimitBucketKeyInput: null,
      status: "malformed_forwarded_header",
      xffEntryCount: rawTokens.length,
    };
  }

  // Never accept an internal/private/loopback/CGNAT peer address as a verified public client IP
  if (environment === "production" && isTrustedProxyPeerAddress(candidateNorm)) {
    return {
      resolvedIp: null,
      rateLimitBucketKeyInput: null,
      status: "untrusted_or_ambiguous_ip",
      xffEntryCount: rawTokens.length,
    };
  }

  const bucketKey = normalizeClientIpForRateLimit(candidateNorm);
  if (!bucketKey) {
    return {
      resolvedIp: null,
      rateLimitBucketKeyInput: null,
      status: "malformed_forwarded_header",
      xffEntryCount: rawTokens.length,
    };
  }

  return {
    resolvedIp: candidateNorm,
    rateLimitBucketKeyInput: bucketKey,
    status: "verified_forwarded",
    xffEntryCount: rawTokens.length,
  };
}

/**
 * Spoof-resistant client IP resolution (preserves compatibility for unit tests;
 * delegates to hardened assessTrustedClientIp).
 */
export function resolveTrustedClientIp(
  req: Request,
  trustedProxyHops?: number,
): string {
  const assessment = assessTrustedClientIp(req, trustedProxyHops, resolveInquiryEnvironment());
  return assessment.resolvedIp ?? "unknown";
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

async function maybeCleanupExpiredRateBuckets(environment: InquiryEnvironment, nowMs: number): Promise<void> {
  const lastAt = lastCleanupAtByEnv[environment] ?? 0;
  if (nowMs - lastAt < RATE_LIMIT_CLEANUP_MIN_INTERVAL_MS && lastAt <= nowMs) {
    return;
  }
  lastCleanupAtByEnv[environment] = nowMs;
  rateLimitCleanupExecutionsForTests += 1;
  await pool
    .query(
      `DELETE FROM public_inquiry_rate_limits
       WHERE environment = $1 AND expires_at <= $2`,
      [environment, new Date(nowMs)],
    )
    .catch(() => {});
}

async function consumeDurableRateBucket(params: {
  scopeKey: string;
  environment: InquiryEnvironment;
  maxHits: number;
  windowSeconds: number;
  nowMs: number;
}): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  if (durableRateBucketOverrideForTests) {
    return durableRateBucketOverrideForTests(params);
  }
  const windowMs = params.windowSeconds * 1000;
  const bucketStartMs = Math.floor(params.nowMs / windowMs) * windowMs;
  const windowStart = new Date(bucketStartMs);
  const expiresAt = new Date(bucketStartMs + windowMs);
  const nowDate = new Date(params.nowMs);

  // Atomic saturated-cap upsert: once hit_count reaches maxHits, DO UPDATE's WHERE predicate
  // matches 0 rows -> ZERO heap update and ZERO counter growth on repeated over-limit attempts.
  const { rows: [row] } = await pool.query<{ hit_count: number; allowed: boolean }>(
    `WITH attempted AS (
       INSERT INTO public_inquiry_rate_limits (scope_key, environment, window_start, expires_at, hit_count, updated_at)
       VALUES ($1, $2, $3, $4, 1, $5)
       ON CONFLICT (scope_key, environment, window_start)
       DO UPDATE
         SET hit_count = public_inquiry_rate_limits.hit_count + 1,
             updated_at = $5
         WHERE public_inquiry_rate_limits.hit_count < $6
       RETURNING hit_count, (hit_count <= $6) AS allowed
     )
     SELECT hit_count, allowed FROM attempted
     UNION ALL
     SELECT hit_count, false AS allowed
     FROM public_inquiry_rate_limits
     WHERE scope_key = $1 AND environment = $2 AND window_start = $3
       AND NOT EXISTS (SELECT 1 FROM attempted)
     LIMIT 1`,
    [params.scopeKey, params.environment, windowStart, expiresAt, nowDate, params.maxHits],
  );

  const allowed = Boolean(row?.allowed);
  if (allowed) {
    // Bounded, environment-isolated cleanup ONLY on allowed requests (never on rejected requests)
    await maybeCleanupExpiredRateBuckets(params.environment, params.nowMs);
  }

  const retryAfterSeconds = Math.max(1, Math.ceil((expiresAt.getTime() - params.nowMs) / 1000));
  return {
    allowed,
    retryAfterSeconds,
  };
}

/**
 * Shared minimal PostgreSQL transaction that atomically enforces both global accepted-inquiry
 * buckets (15-minute then 60-minute, deterministic deadlock-free lock order) AND persists the
 * inquiry (or intentional duplicate upsert).
 * - Saturated global buckets perform ZERO counter increments.
 * - If either global ceiling is exceeded OR inquiry persistence fails, the entire transaction
 *   rolls back so global acceptance capacity is consumed ONLY when inquiry persistence succeeds.
 * - External/outbox notifications remain strictly outside this transaction.
 */
async function acceptAndPersistInquiryAtomically(params: {
  scopeKey15m: string;
  scopeKey60m: string;
  environment: InquiryEnvironment;
  max15m: number;
  maxHourly: number;
  nowMs: number;
  persistInquiry: (client: { query: typeof pool.query }) => Promise<{ id: number; inserted: boolean }>;
}): Promise<
  | { allowed: false; retryAfterSeconds: number }
  | { allowed: true; upserted: { id: number; inserted: boolean } }
> {
  if (durableRateBucketOverrideForTests) {
    const r15 = await durableRateBucketOverrideForTests({
      scopeKey: params.scopeKey15m,
      environment: params.environment,
      maxHits: params.max15m,
      windowSeconds: DEFAULT_RATE_WINDOW_SECONDS,
      nowMs: params.nowMs,
    });
    if (!r15.allowed) return { allowed: false, retryAfterSeconds: r15.retryAfterSeconds };
    const r60 = await durableRateBucketOverrideForTests({
      scopeKey: params.scopeKey60m,
      environment: params.environment,
      maxHits: params.maxHourly,
      windowSeconds: GLOBAL_HOURLY_WINDOW_SECONDS,
      nowMs: params.nowMs,
    });
    if (!r60.allowed) return { allowed: false, retryAfterSeconds: r60.retryAfterSeconds };
    const upserted = await params.persistInquiry(pool);
    return { allowed: true, upserted };
  }

  const nowDate = new Date(params.nowMs);
  const win15Ms = DEFAULT_RATE_WINDOW_SECONDS * 1000;
  const start15Ms = Math.floor(params.nowMs / win15Ms) * win15Ms;
  const start15 = new Date(start15Ms);
  const exp15 = new Date(start15Ms + win15Ms);

  const win60Ms = GLOBAL_HOURLY_WINDOW_SECONDS * 1000;
  const start60Ms = Math.floor(params.nowMs / win60Ms) * win60Ms;
  const start60 = new Date(start60Ms);
  const exp60 = new Date(start60Ms + win60Ms);

  const bucketSql = `WITH attempted AS (
       INSERT INTO public_inquiry_rate_limits (scope_key, environment, window_start, expires_at, hit_count, updated_at)
       VALUES ($1, $2, $3, $4, 1, $5)
       ON CONFLICT (scope_key, environment, window_start)
       DO UPDATE
         SET hit_count = public_inquiry_rate_limits.hit_count + 1,
             updated_at = $5
         WHERE public_inquiry_rate_limits.hit_count < $6
       RETURNING hit_count, (hit_count <= $6) AS allowed
     )
     SELECT hit_count, allowed FROM attempted
     UNION ALL
     SELECT hit_count, false AS allowed
     FROM public_inquiry_rate_limits
     WHERE scope_key = $1 AND environment = $2 AND window_start = $3
       AND NOT EXISTS (SELECT 1 FROM attempted)
     LIMIT 1`;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Deterministic lock order: global:15m first
    const { rows: [row15] } = await client.query<{ hit_count: number; allowed: boolean }>(
      bucketSql,
      [params.scopeKey15m, params.environment, start15, exp15, nowDate, params.max15m],
    );
    if (!row15?.allowed) {
      await client.query("ROLLBACK");
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((exp15.getTime() - params.nowMs) / 1000)),
      };
    }

    // 2. Deterministic lock order: global:60m second
    const { rows: [row60] } = await client.query<{ hit_count: number; allowed: boolean }>(
      bucketSql,
      [params.scopeKey60m, params.environment, start60, exp60, nowDate, params.maxHourly],
    );
    if (!row60?.allowed) {
      await client.query("ROLLBACK");
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((exp60.getTime() - params.nowMs) / 1000)),
      };
    }

    // 3. Persist inquiry (or intentional duplicate upsert) inside the SAME transaction
    let upserted: { id: number; inserted: boolean };
    try {
      if (inquiryPersistenceFailureHookForTests) {
        await inquiryPersistenceFailureHookForTests();
      }
      upserted = await params.persistInquiry(client as any);
    } catch (persistErr: any) {
      await client.query("ROLLBACK").catch(() => {});
      if (persistErr instanceof InquiryChannelClosedError) throw persistErr;
      const wrapped: any = new Error(persistErr?.message ?? "Inquiry persistence failed");
      wrapped.code = "INQUIRY_PERSISTENCE_FAILED";
      throw wrapped;
    }

    await client.query("COMMIT");
    return { allowed: true, upserted };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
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

// Bounded privacy-safe operational logging for rate-limit exhaustion & throttling (prevents per-request log flooding)
const throttleLogState = new Map<string, { lastLoggedAtMs: number; suppressedCount: number }>();
const THROTTLE_LOG_MIN_INTERVAL_MS = 60_000;

function emitBoundedThrottleLog(
  environment: InquiryEnvironment,
  eventType: "global_attempt_limit_exhausted" | "global_acceptance_limit_exhausted" | "per_email_throttled",
  mode: string,
  retryAfterSeconds: number,
  nowMs: number,
) {
  const key = `${environment}:${eventType}`;
  const prev = throttleLogState.get(key);
  if (prev && nowMs - prev.lastLoggedAtMs < THROTTLE_LOG_MIN_INTERVAL_MS) {
    prev.suppressedCount += 1;
    return;
  }
  const suppressedSinceLastLog = prev?.suppressedCount ?? 0;
  throttleLogState.set(key, { lastLoggedAtMs: nowMs, suppressedCount: 0 });
  console.warn(
    `[SalesInquiries] ${eventType} (env=${environment}, mode=${mode}, retryAfterSeconds=${retryAfterSeconds}, suppressedSinceLastLog=${suppressedSinceLastLog}).`,
  );
}

export interface InquiryProtectionSummary {
  environment: InquiryEnvironment;
  configuredMode: "trusted_proxy" | "ip_independent" | "unset" | "invalid";
  effectiveMode: "trusted_proxy" | "ip_independent" | "unconfigured" | "invalid";
  perIpProtectionActive: boolean;
  thresholds: {
    windowSeconds: number;
    globalAttemptMax15m: number;
    globalAcceptanceMax15m: number;
    globalAcceptanceMaxHourly: number;
    perEmailMax15m: number;
    perIpMax15m: number | null;
  };
  capacity: {
    globalAttempt15m: { used: number; limit: number; remaining: number; resetsAt: string | null };
    globalAcceptance15m: { used: number; limit: number; remaining: number; resetsAt: string | null };
    globalAcceptanceHourly: { used: number; limit: number; remaining: number; resetsAt: string | null };
    activeThrottledEmailBuckets: number;
  } | null;
  readiness: ProductionWaitlistReadiness;
  sharedCapacityLimitation: string | null;
  abuseResponseGuidance: string;
}

/**
 * Computes privacy-safe, owner-only Inquiry Protection summary & live aggregate capacity
 * from existing durable `public_inquiry_rate_limits` buckets (zero schema changes, zero raw IPs/emails/secrets).
 */
export async function getInquiryProtectionSummary(
  environment: InquiryEnvironment = resolveInquiryEnvironment(),
  env: NodeJS.ProcessEnv = rateLimitEnvForTests ?? process.env,
): Promise<InquiryProtectionSummary> {
  const modeState = parsePublicInquiryRateLimitMode(env);
  const readiness = evaluateProductionWaitlistReadiness(env);

  let rateCfg: ReturnType<typeof getRateLimitConfig> | null = null;
  try {
    rateCfg = getRateLimitConfig(env, environment);
  } catch {
    rateCfg = null;
  }

  let effectiveMode: InquiryProtectionSummary["effectiveMode"];
  if (!modeState.valid || !rateCfg) {
    effectiveMode = "invalid";
  } else if (modeState.configuredMode === "ip_independent") {
    effectiveMode = "ip_independent";
  } else if (rateCfg.trustedProxyHops !== null && rateCfg.trustedProxyHops >= 1) {
    effectiveMode = "trusted_proxy";
  } else {
    effectiveMode = "unconfigured";
  }

  const perIpProtectionActive = effectiveMode === "trusted_proxy";
  const thresholds = {
    windowSeconds: rateCfg?.windowSeconds ?? DEFAULT_RATE_WINDOW_SECONDS,
    globalAttemptMax15m: rateCfg?.globalAttemptMax15m ?? DEFAULT_GLOBAL_ATTEMPT_MAX_15M,
    globalAcceptanceMax15m: rateCfg?.globalMax15m ?? DEFAULT_GLOBAL_RATE_MAX_15M,
    globalAcceptanceMaxHourly: rateCfg?.globalMaxHourly ?? DEFAULT_GLOBAL_RATE_MAX_HOURLY,
    perEmailMax15m: rateCfg?.maxPerEmail ?? DEFAULT_RATE_MAX_PER_EMAIL,
    perIpMax15m: perIpProtectionActive ? (rateCfg?.maxPerIp ?? DEFAULT_RATE_MAX_PER_IP) : null,
  };

  let capacity: InquiryProtectionSummary["capacity"] = null;
  try {
    // Only query durable capacity buckets when HMAC secret is valid for this environment
    const attemptKey = privacyHash("global", "attempt:15m", env, environment);
    const accept15Key = privacyHash("global", "15m", env, environment);
    const accept60Key = privacyHash("global", "60m", env, environment);
    const nowMs = rateLimitNowFn();
    const nowDate = new Date(nowMs);

    const { rows: globalRows } = await pool.query<{
      scope_key: string;
      hit_count: number;
      expires_at: Date;
    }>(
      `SELECT scope_key, hit_count, expires_at
         FROM public_inquiry_rate_limits
        WHERE environment = $1
          AND scope_key = ANY($2::text[])
          AND expires_at > $3
        ORDER BY window_start DESC`,
      [environment, [attemptKey, accept15Key, accept60Key], nowDate],
    );

    const byKey = new Map<string, { hit_count: number; expires_at: Date }>();
    for (const r of globalRows) {
      if (!byKey.has(r.scope_key)) byKey.set(r.scope_key, r);
    }

    const { rows: [emailRow] } = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM public_inquiry_rate_limits
        WHERE environment = $1
          AND scope_key <> ALL($2::text[])
          AND expires_at > $3
          AND hit_count >= $4`,
      [environment, [attemptKey, accept15Key, accept60Key], nowDate, thresholds.perEmailMax15m],
    );

    const buildCap = (key: string, limit: number) => {
      const row = byKey.get(key);
      const used = Number(row?.hit_count ?? 0);
      return {
        used,
        limit,
        remaining: Math.max(0, limit - used),
        resetsAt: row?.expires_at ? new Date(row.expires_at).toISOString() : null,
      };
    };

    capacity = {
      globalAttempt15m: buildCap(attemptKey, thresholds.globalAttemptMax15m),
      globalAcceptance15m: buildCap(accept15Key, thresholds.globalAcceptanceMax15m),
      globalAcceptanceHourly: buildCap(accept60Key, thresholds.globalAcceptanceMaxHourly),
      activeThrottledEmailBuckets: Number(emailRow?.cnt ?? 0),
    };
  } catch {
    capacity = null;
  }

  return {
    environment,
    configuredMode: modeState.configuredMode,
    effectiveMode,
    perIpProtectionActive,
    thresholds,
    capacity,
    readiness,
    sharedCapacityLimitation:
      effectiveMode === "ip_independent"
        ? "IP-independent mode does not track per-IP buckets or store source IP hashes. All visitors share the global 15-minute and hourly capacity ceilings; a sustained flood can temporarily exhaust shared capacity until the window resets."
        : null,
    abuseResponseGuidance:
      "If sustained abuse exhausts shared capacity, the canonical Platform Owner can immediately close the global public waitlist (no confirmation phrase required to close) and, if needed for future high-volume launches, add managed-edge WAF/rate limiting.",
  };
}

export function registerSalesInquiries(app: Express) {
  registerConsentLifecycle(app);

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

      // 3. Canonical host enforcement in production (rejects non-canonical origins without redirect or DB side effects)
      const environment = resolveInquiryEnvironment();
      const hostCheck = validateCanonicalInquiryHost(req, environment);
      if (!hostCheck.allowed) {
        return res.status(403).json({
          code: "canonical_host_required",
          message: `Public inquiries must be submitted via https://${PRODUCTION_CANONICAL_INQUIRY_HOST}.`,
        });
      }

      // 4. Validate inquiry type and fields strictly server-side
      const rawType = (req.body as Record<string, unknown>).inquiryType;
      if (rawType !== "founding_customer" && rawType !== "enterprise" && rawType !== "consultant_partner") {
        return res.status(400).json({
          code: "invalid_inquiry_type",
          message: "Select a valid inquiry type.",
        });
      }

      // 5. Enforce independent public waitlist & campaign precedence server-side for Founding Customer requests
      let foundingEffectivelyOpen = false;
      if (rawType === "founding_customer") {
        const availability = await evaluateFoundingWaitlistAvailability();
        foundingEffectivelyOpen = availability.foundingWaitlistOpen;
        if (!availability.foundingSwitchedOn) {
          return res.status(403).json({
            ...INQUIRY_CHANNEL_CLOSED.founding_customer,
          });
        }
      } else if (!(await isInquiryChannelSwitchedOn(environment, rawType))) {
        return res.status(403).json(INQUIRY_CHANNEL_CLOSED[rawType]);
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

      // 6. Validate rate-limit configuration & dedicated secret (production fails closed with 503 if unconfigured)
      const nowMs = rateLimitNowFn();
      const activeEnv = rateLimitEnvForTests ?? process.env;
      const rateCfg = getRateLimitConfig(activeEnv, environment);
      // Pre-validate HMAC secret before consuming buckets so missing production secret fails closed cleanly
      resolveRateLimitHmacSecret(activeEnv, environment);

      // Switched on is not enough: production readiness and database protections must still hold.
      const effectivelyOpen = data.inquiryType === "founding_customer"
        ? foundingEffectivelyOpen
        : (await evaluateInquiryChannel(environment, data.inquiryType)).effectiveOpen;
      if (!effectivelyOpen) {
        return res.status(403).json(INQUIRY_CHANNEL_CLOSED[data.inquiryType]);
      }

      // 7. Accessibility-safe honeypot check BEFORE any rate-limit bucket consumption:
      // Honeypot bot submissions return an identical neutral 202 and NEVER consume global, IP, or email capacity.
      if (data.websiteTrap && data.websiteTrap.trim().length > 0) {
        return res.status(202).json({
          accepted: true,
          message: publicAck,
        });
      }

      // 8. Global request-attempt flood protection (protects PostgreSQL workload without consuming accepted-inquiry capacity)
      const globalAttemptScopeKey = privacyHash("global", "attempt:15m", activeEnv, environment);
      try {
        const attemptRate = await consumeDurableRateBucket({
          scopeKey: globalAttemptScopeKey,
          environment,
          maxHits: rateCfg.globalAttemptMax15m,
          windowSeconds: DEFAULT_RATE_WINDOW_SECONDS,
          nowMs,
        });
        if (!attemptRate.allowed) {
          emitBoundedThrottleLog(
            environment,
            "global_attempt_limit_exhausted",
            rateCfg.rateLimitMode,
            attemptRate.retryAfterSeconds,
            nowMs,
          );
          res.setHeader("Retry-After", String(attemptRate.retryAfterSeconds));
          return res.status(429).json({
            code: "rate_limited",
            message: "Too many requests right now. Please wait a few minutes and try again.",
          });
        }
      } catch {
        res.setHeader("Retry-After", "60");
        return res.status(503).json({
          code: "rate_limit_unavailable",
          message: "Public inquiries are temporarily unavailable. Please try again shortly.",
        });
      }

      // 9. Individual secondary per-IP rate limit (5 / 15m, IPv4 & IPv6 /64) BEFORE global acceptance capacity:
      // Requests rejected here NEVER consume global accepted-inquiry capacity (30/15m or 90/hr).
      // In explicit `ip_independent` mode: DO NOT use forwarded addresses, DO NOT create per-IP buckets,
      // DO NOT persist source IP hashes, and DO NOT emit proxy degradation warnings.
      let ipScopeKey: string | null = null;
      if (rateCfg.rateLimitMode !== "ip_independent") {
        const ipAssessment = assessTrustedClientIp(req, rateCfg.trustedProxyHops, environment);
        if (ipAssessment.rateLimitBucketKeyInput) {
          ipScopeKey = privacyHash("ip", ipAssessment.rateLimitBucketKeyInput, activeEnv, environment);
          try {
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
          } catch {
            res.setHeader("Retry-After", "60");
            return res.status(503).json({
              code: "rate_limit_unavailable",
              message: "Public inquiries are temporarily unavailable. Please try again shortly.",
            });
          }
        } else {
          emitBoundedIpResolutionDiagnostic(environment, ipAssessment);
        }
      }

      // 10. Individual durable per-target-email rate limit (3 / 15m) BEFORE global acceptance capacity:
      // Requests rejected here NEVER consume global accepted-inquiry capacity (30/15m or 90/hr).
      const emailNorm = data.businessEmail; // already trimmed + lowercased by schema transform
      const targetScopeKey = privacyHash(
        "target",
        `${data.inquiryType}:${emailNorm}`,
        activeEnv,
        environment,
      );
      try {
        const targetRate = await consumeDurableRateBucket({
          scopeKey: targetScopeKey,
          environment,
          maxHits: rateCfg.maxPerEmail,
          windowSeconds: rateCfg.windowSeconds,
          nowMs,
        });
        if (!targetRate.allowed) {
          emitBoundedThrottleLog(
            environment,
            "per_email_throttled",
            rateCfg.rateLimitMode,
            targetRate.retryAfterSeconds,
            nowMs,
          );
          res.setHeader("Retry-After", String(targetRate.retryAfterSeconds));
          return res.status(429).json({
            code: "rate_limited",
            message: "Too many requests right now. Please wait a few minutes and try again.",
          });
        }
      } catch {
        res.setHeader("Retry-After", "60");
        return res.status(503).json({
          code: "rate_limit_unavailable",
          message: "Public inquiries are temporarily unavailable. Please try again shortly.",
        });
      }

      // Prepare read-only inquiry metadata BEFORE opening the acceptance+persistence transaction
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

      const dedupHash = hashInquiryDedup(environment, data.inquiryType, emailNorm, data.companyName);

      // 11. Shared atomic PostgreSQL transaction:
      //     - Enforces global:15m (30/15m) then global:60m (90/hr) in deterministic lock order
      //     - Executes concurrency-safe, enumeration-safe sales_inquiries upsert in the SAME transaction
      //     - Rolls back BOTH global acceptance buckets cleanly if either ceiling is hit OR persistence fails
      const global15mScopeKey = privacyHash("global", "15m", activeEnv, environment);
      const globalHourlyScopeKey = privacyHash("global", "60m", activeEnv, environment);
      let upserted: { id: number; inserted: boolean };
      try {
        const txResult = await acceptAndPersistInquiryAtomically({
          scopeKey15m: global15mScopeKey,
          scopeKey60m: globalHourlyScopeKey,
          environment,
          max15m: rateCfg.globalMax15m,
          maxHourly: rateCfg.globalMaxHourly,
          nowMs,
          persistInquiry: async (txClient) => {
            await assertInquiryChannelStillOpen(txClient, environment, data.inquiryType);
            const governanceReady = await getInquiryGovernanceReady(txClient);
            const privacySchema = await getProspectPrivacySchema();
            const emailHash = marketingSuppressionEmailHash(emailNorm);
            let activeSuppression: {
              suppressed_at: string;
              actor_user_id: number | null;
              actor_name: string | null;
            } | null = null;

            if (privacySchema.hasSuppressionTable) {
              // Serialize concurrent public submission and admin marketing withdrawal for the same (environment, normalized email)
              await txClient.query(
                `SELECT pg_advisory_xact_lock(hashtext($1))`,
                [`marketing_suppression:${environment}:${emailHash}`],
              );
              const supRes = await txClient.query<{
                suppressed_at: string;
                actor_user_id: number | null;
                actor_name: string | null;
              }>(
                `SELECT suppressed_at, actor_user_id, actor_name
                   FROM marketing_consent_suppressions
                  WHERE environment = $1
                    AND email_hash = $2
                    AND reconsented_at IS NULL
                  LIMIT 1`,
                [environment, emailHash],
              );
              activeSuppression = supRes.rows[0] ?? null;
            }

            const submittedMarketingConsent = Boolean(data.marketingConsent);
            const effectiveMarketingConsent = activeSuppression ? false : submittedMarketingConsent;

            const { rows: [row] } = privacySchema.storageReady
              ? await txClient.query<{ id: number; inserted: boolean }>(
                  `INSERT INTO sales_inquiries (
                     environment, inquiry_type, status, first_name, last_name, business_email,
                     company_name, job_title, company_website, tenant_count_label,
                     current_client_tenants, anticipated_client_tenants, estimated_monthly_cents,
                     annual_revenue_range, requirements, interested_plan_id, preferred_interval,
                     additional_pro_tenants, contact_consent, marketing_consent, original_marketing_consent,
                     marketing_consent_withdrawn_at, marketing_consent_withdrawn_by_user_id,
                     marketing_consent_withdrawn_by_name, marketing_consent_withdrawal_reason,
                     consent_recorded_at, disclosure_version,
                     campaign_id, campaign_version_id, dedup_hash, source_ip_hash
                   )
                   VALUES (
                     $1, $2, 'new', $3, $4, $5,
                     $6, $7, $8, $9,
                     $10, $11, $12,
                     $13, $14, $15, $16,
                     $17, $18, $19, $20,
                     $21, $22,
                     $23, $24,
                     now(), $25,
                     $26, $27, $28, $29
                   )
                   -- Duplicate submissions ONLY increment duplicate counters; they NEVER overwrite
                   -- original consent evidence, disclosure_version, or silently restore withdrawn marketing_consent.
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
                    data.contactConsent,
                    effectiveMarketingConsent,
                    submittedMarketingConsent,
                    activeSuppression ? activeSuppression.suppressed_at : null,
                    activeSuppression ? activeSuppression.actor_user_id : null,
                    activeSuppression ? activeSuppression.actor_name : null,
                    activeSuppression ? "Suppressed by active environment marketing withdrawal" : null,
                    data.acknowledgedDisclosureVersion,
                    campaignId,
                    campaignVersionId,
                    dedupHash,
                    ipScopeKey,
                  ],
                )
              : await txClient.query<{ id: number; inserted: boolean }>(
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
                   -- Duplicate submissions ONLY increment duplicate counters; they NEVER overwrite
                   -- original consent evidence, disclosure_version, or silently restore withdrawn marketing_consent.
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
                    data.contactConsent,
                    effectiveMarketingConsent,
                    data.acknowledgedDisclosureVersion,
                    campaignId,
                    campaignVersionId,
                    dedupHash,
                    ipScopeKey,
                  ],
                );
            // A repeat that matches a test record may be a real prospect: keep it for the owner to review.
            if (governanceReady && !row.inserted) {
              await txClient.query(
                `INSERT INTO inquiry_test_record_submissions (environment, inquiry_id, submission)
                 SELECT environment, id, $2::jsonb FROM sales_inquiries WHERE id = $1 AND is_test_record`,
                [row.id, JSON.stringify({ ...data, websiteTrap: undefined, marketingConsentApplied: false,
                  marketingSuppressed: Boolean(activeSuppression) })],
              );
            }
            return row;
          },
        });
        if (!txResult.allowed) {
          emitBoundedThrottleLog(
            environment,
            "global_acceptance_limit_exhausted",
            rateCfg.rateLimitMode,
            txResult.retryAfterSeconds,
            nowMs,
          );
          res.setHeader("Retry-After", String(txResult.retryAfterSeconds));
          return res.status(429).json({
            code: "rate_limited",
            message: "Too many requests right now. Please wait a few minutes and try again.",
          });
        }
        upserted = txResult.upserted;
      } catch (txErr: any) {
        if (txErr instanceof InquiryChannelClosedError) {
          return res.status(403).json(INQUIRY_CHANNEL_CLOSED[txErr.channel]);
        }
        if (txErr?.code === "INQUIRY_PERSISTENCE_FAILED") {
          return res.status(500).json({
            code: "inquiry_unavailable",
            message: "Unable to record your inquiry right now. Please try again later.",
          });
        }
        res.setHeader("Retry-After", "60");
        return res.status(503).json({
          code: "rate_limit_unavailable",
          message: "Public inquiries are temporarily unavailable. Please try again shortly.",
        });
      }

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
      const isOwner = Boolean(req.user?.isPlatformOwner);
      const inquiryProtection = isOwner ? await getInquiryProtectionSummary() : null;
      return res.json({
        availability,
        canManageWaitlistAvailability: isOwner,
        productionReadiness: await reportedProductionReadiness(),
        inquiryProtection,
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
            productionConfirmPhrase: z.string().optional(),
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

        // Stronger PRODUCTION opening safeguards (Phase 6G.11C Section 13):
        // Closing production NEVER requires the opening phrase or readiness gate so mistaken openings can be closed immediately.
        if (environment === "production" && parsed.data.publicWaitlistOpen === true) {
          if (parsed.data.productionConfirmPhrase !== PRODUCTION_WAITLIST_OPEN_PHRASE) {
            return res.status(400).json({
              code: "production_confirmation_phrase_required",
              message: `Opening the PRODUCTION public waitlist requires the exact confirmation phrase: ${PRODUCTION_WAITLIST_OPEN_PHRASE}`,
            });
          }
          const readiness = evaluateProductionWaitlistReadiness();
          const blockers = readiness.ready ? await inquiryOpeningBlockers(environment) : [];
          if (blockers.length) {
            return res.status(409).json({
              code: "database_protections_incomplete",
              message: "Production public waitlist cannot be opened until required protections are in place.",
              blockers,
            });
          }
          if (!readiness.ready) {
            return res.status(409).json({
              code: "production_readiness_incomplete",
              message: "Production public waitlist cannot be opened until Gate A readiness prerequisites are verified.",
              blockers: readiness.blockers,
            });
          }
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

            const protectionAudit = await getInquiryProtectionSummary(environment);
            const protectionSnapshot = {
              configuredMode: protectionAudit.configuredMode,
              effectiveMode: protectionAudit.effectiveMode,
              perIpProtectionActive: protectionAudit.perIpProtectionActive,
              thresholds: protectionAudit.thresholds,
            };

            await billingAudit(
              client,
              req.user?.id ?? null,
              "waitlist.availability_updated",
              null,
              parsed.data.reason,
              { publicWaitlistOpen: previousValue, environment },
              { publicWaitlistOpen: nextValue, environment, inquiryProtection: protectionSnapshot },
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
                  inquiryProtection: protectionSnapshot,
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

  function buildInquiryFilterClause(
    environment: InquiryEnvironment,
    input: {
      type?: unknown;
      status?: unknown;
      stage?: unknown;
      plan?: unknown;
      interval?: unknown;
      marketingConsent?: unknown;
      q?: unknown;
      view?: unknown;
    },
  ) {
    const view = input.view === "test" || input.view === "all" ? input.view : "commercial";
    const where: string[] = [`environment = $1`];
    if (view !== "all") where.push(`${view === "test" ? "" : "NOT "}${isTestRecordSql()}`);
    const params: unknown[] = [environment];

    const typeFilter =
      typeof input.type === "string" &&
      ["enterprise", "consultant_partner", "founding_customer"].includes(input.type)
        ? input.type
        : null;
    const statusFilter =
      typeof input.status === "string" && (INQUIRY_STATUSES as readonly string[]).includes(input.status)
        ? input.status
        : null;
    const stageFilter =
      typeof input.stage === "string" && (FOUNDING_PIPELINE_STAGES as readonly string[]).includes(input.stage)
        ? (input.stage as FoundingPipelineStage)
        : null;
    const planFilter =
      typeof input.plan === "string" && ["starter", "growth", "pro"].includes(input.plan)
        ? input.plan
        : null;
    const intervalFilter =
      typeof input.interval === "string" && ["monthly", "annual"].includes(input.interval)
        ? input.interval
        : null;
    const marketingFilter =
      input.marketingConsent === "true" || input.marketingConsent === true
        ? true
        : input.marketingConsent === "false" || input.marketingConsent === false
          ? false
          : null;
    const search = typeof input.q === "string" ? input.q.trim().slice(0, 100) : "";

    if (typeFilter) {
      params.push(typeFilter);
      where.push(`inquiry_type = $${params.length}`);
    }
    if (statusFilter) {
      params.push(statusFilter);
      where.push(`status = $${params.length}`);
    }
    if (stageFilter) {
      where.push(`inquiry_type = 'founding_customer'`);
      if (stageFilter === "seat_requested") {
        where.push(`(qualification_status IN ('pending_review', 'seat_requested') AND status = 'new')`);
      } else if (stageFilter === "under_review") {
        where.push(`(qualification_status = 'under_review' OR (qualification_status = 'pending_review' AND status = 'contacted'))`);
      } else if (stageFilter === "qualified") {
        where.push(`(qualification_status = 'qualified' OR (qualification_status = 'pending_review' AND status = 'qualified'))`);
      } else if (stageFilter === "approved") {
        where.push(`(qualification_status = 'approved' OR (qualification_status = 'pending_review' AND status = 'proposal_sent'))`);
      } else if (stageFilter === "declined") {
        where.push(`(qualification_status = 'declined' OR (qualification_status = 'pending_review' AND status = 'lost'))`);
      } else {
        params.push(stageFilter);
        where.push(`qualification_status = $${params.length}`);
      }
    }
    if (planFilter) {
      params.push(planFilter);
      where.push(`interested_plan_id = $${params.length}`);
    }
    if (intervalFilter) {
      params.push(intervalFilter);
      where.push(`preferred_interval = $${params.length}`);
    }
    if (marketingFilter !== null) {
      params.push(marketingFilter);
      where.push(`marketing_consent = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(company_name ILIKE $${params.length} OR business_email ILIKE $${params.length} OR first_name ILIKE $${params.length} OR last_name ILIKE $${params.length})`,
      );
    }

    return {
      clause: `WHERE ${where.join(" AND ")}`,
      params,
      normalizedScope: {
        type: typeFilter ?? "all",
        status: statusFilter ?? "all",
        stage: stageFilter ?? "all",
        plan: planFilter ?? "all",
        interval: intervalFilter ?? "all",
        marketingConsent: marketingFilter === null ? "all" : marketingFilter ? "opted_in" : "not_opted_in",
        hasSearch: search.length > 0,
      },
    };
  }

  async function inquiryRowSelection() {
    const governanceReady = await getInquiryGovernanceReady();
    const testCols = governanceReady
      ? ", is_test_record, test_classified_at, test_classified_by_name, test_classification_reason"
      : "";
    const privacySchema = await getProspectPrivacySchema();
    const privacySchemaReady = privacySchema.state === "complete";
    const consentLifecycleReady = await getConsentLifecycleReady();
    const lifecycleCols = consentLifecycleReady ? ", inquiry_reopened_at, marketing_reconsented_at, email_corrected_at" : "";
    const privacySelectCols = privacySchema.storageReady
      ? `, original_marketing_consent, marketing_consent_withdrawn_at,
                   marketing_consent_withdrawn_by_user_id, marketing_consent_withdrawn_by_name,
                   marketing_consent_withdrawal_reason, inquiry_withdrawn_at, inquiry_withdrawal_effective_at,
                   inquiry_withdrawn_by_name, inquiry_withdrawal_verification_method, inquiry_withdrawal_reason`
      : ``;
    const columns = `id, environment, inquiry_type, status, first_name, last_name, business_email,
                    company_name, job_title, company_website, tenant_count_label,
                    current_client_tenants, anticipated_client_tenants, estimated_monthly_cents,
                    annual_revenue_range, requirements, internal_notes,
                    interested_plan_id, preferred_interval, additional_pro_tenants,
                    contact_consent, marketing_consent, consent_recorded_at, disclosure_version,
                    duplicate_submission_count, last_duplicate_at,
                    qualification_status, campaign_id, campaign_version_id,
                    linked_workspace_id, linked_subscription_id, created_at, updated_at${privacySelectCols}${lifecycleCols}${testCols}`;
    return { columns, governanceReady, privacySchema, privacySchemaReady, consentLifecycleReady };
  }

  async function decorateInquiryRows(
    environment: InquiryEnvironment,
    rawRows: any[],
    privacySchema: Awaited<ReturnType<typeof getProspectPrivacySchema>>,
    consentLifecycleReady: boolean,
  ) {
    const suppressedHashes = new Set<string>(
      privacySchema.hasSuppressionTable
        ? (await pool.query(
            `SELECT email_hash FROM marketing_consent_suppressions WHERE environment = $1 AND reconsented_at IS NULL`,
            [environment],
          )).rows.map((r) => r.email_hash)
        : [],
    );
    // Addresses that were corrected and still await their own affirmative consent.
    const awaitingConsentHashes = new Set<string>(
      consentLifecycleReady
        ? (await pool.query(
            `SELECT business_email FROM sales_inquiries
              WHERE environment = $1 AND email_corrected_at IS NOT NULL AND marketing_reconsented_at IS NULL`,
            [environment],
          )).rows.map((r) => marketingSuppressionEmailHash(r.business_email))
        : [],
    );
    return rawRows.map((raw) => {
      const withdrawn = isInquiryCurrentlyWithdrawn(raw);
      const row = {
        ...raw,
        inquiry_is_withdrawn: withdrawn,
        marketing_suppressed: suppressedHashes.has(marketingSuppressionEmailHash(raw.business_email)),
        marketing_consent_required: raw.marketing_consent !== true &&
          !suppressedHashes.has(marketingSuppressionEmailHash(raw.business_email)) &&
          awaitingConsentHashes.has(marketingSuppressionEmailHash(raw.business_email)),
      };
      if (row.inquiry_type === "founding_customer") {
        const stage = normalizeFoundingStage(row.qualification_status, row.status);
        return {
          ...row,
          acquisition_stage: stage,
          acquisition_stage_label: FOUNDING_STAGE_LABELS[stage],
          allowed_next_stages: withdrawn || raw.is_test_record ? [] : FOUNDING_TRANSITIONS[stage],
        };
      }
      return {
        ...row,
        acquisition_stage: null,
        acquisition_stage_label: null,
        allowed_next_stages: [],
      };
    });
  }

  // Platform Super Admin: Environment-scoped Sales & Waitlist listing with combined filters, pipeline metrics & availability
  app.get("/api/platform-admin/inquiries", requireSuperAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const { clause, params } = buildInquiryFilterClause(environment, {
        type: req.query.type,
        status: req.query.status,
        stage: req.query.stage,
        plan: req.query.plan,
        interval: req.query.interval,
        marketingConsent: req.query.marketingConsent,
        q: req.query.q,
        view: req.query.view,
      });
      const { columns, governanceReady, privacySchema, privacySchemaReady, consentLifecycleReady } =
        await inquiryRowSelection();

      const [rowsRes, auditRes, countsRes, stageRowsRes, enrollmentsRes, availability, availabilityAuditRes, privacyReqRes] =
        await Promise.all([
          pool.query(
            `SELECT ${columns}
               FROM sales_inquiries
              ${clause}
              ORDER BY created_at DESC
              LIMIT 200`,
            params,
          ),
          pool.query(
            // Keep the NEWEST 500 entries (returned oldest-first; the client renders newest-first)
            `SELECT * FROM (
               SELECT id, inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note, created_at
                 FROM sales_inquiry_audit
                WHERE environment = $1
                ORDER BY created_at DESC, id DESC
                LIMIT 500
             ) recent
             ORDER BY created_at ASC, id ASC`,
            [environment],
          ),
          pool.query(
            `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE inquiry_type = 'founding_customer')::int AS founding_customer,
                    COUNT(*) FILTER (WHERE inquiry_type = 'enterprise')::int AS enterprise,
                    COUNT(*) FILTER (WHERE inquiry_type = 'consultant_partner')::int AS consultant_partner
               FROM sales_inquiries
              WHERE environment = $1 AND NOT ${isTestRecordSql()}`,
            [environment],
          ),
          pool.query<{ qualification_status: string | null; status: string | null }>(
            `SELECT qualification_status, status
               FROM sales_inquiries
              WHERE environment = $1 AND inquiry_type = 'founding_customer' AND NOT ${isTestRecordSql()}`,
            [environment],
          ),
          pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM promotional_enrollments`),
          evaluateFoundingWaitlistAvailability(),
          pool.query(
            `SELECT a.id, a.actor_user_id, u.name AS actor_name, a.action, a.reason, a."before", a."after", a.created_at
               FROM billing_audit_logs a
               LEFT JOIN users u ON u.id = a.actor_user_id
              WHERE a.action = 'waitlist.availability_updated'
              ORDER BY a.id DESC
              LIMIT 20`,
          ),
          privacySchema.storageReady
            ? pool.query(
                `SELECT id, inquiry_id, environment, request_type, status, requested_at,
                        completed_at, actor_user_id, actor_name, reason, fulfillment_evidence,
                        created_at, updated_at, ${REVIEW_STATE_COLUMN}
                   FROM prospect_privacy_requests AS r
                  WHERE environment = $1
                  ORDER BY created_at DESC, id DESC
                  LIMIT 500`,
                [environment],
              )
            : Promise.resolve({ rows: [] as Array<Record<string, unknown>> }),
        ]);

      const stageCounts = {
        totalUniqueFoundingProspects: stageRowsRes.rows.length,
        seatRequested: 0,
        underReview: 0,
        qualified: 0,
        approved: 0,
        declined: 0,
        withdrawn: 0,
        promotionalAllocationsCount: Number(enrollmentsRes.rows[0]?.cnt ?? 0),
      };
      for (const r of stageRowsRes.rows) {
        const s = normalizeFoundingStage(r.qualification_status, r.status);
        if (s === "seat_requested") stageCounts.seatRequested++;
        else if (s === "under_review") stageCounts.underReview++;
        else if (s === "qualified") stageCounts.qualified++;
        else if (s === "approved") stageCounts.approved++;
        else if (s === "declined") stageCounts.declined++;
        else if (s === "withdrawn") stageCounts.withdrawn++;
      }

      const enrichedInquiries = await decorateInquiryRows(environment, rowsRes.rows, privacySchema, consentLifecycleReady);

      const { channels, history: channelHistory } = await describeInquiryChannels(environment, availability);
      const { rows: [testCount] } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM sales_inquiries WHERE environment = $1 AND ${isTestRecordSql()}`, [environment]);
      const testHistory = governanceReady
        ? (await pool.query(
            `SELECT id, inquiry_id, action, actor_name, reason, created_at FROM inquiry_test_classification_events
              WHERE environment = $1 ORDER BY id DESC LIMIT 500`, [environment])).rows
        : [];
      const c = countsRes.rows[0] ?? { total: 0, founding_customer: 0, enterprise: 0, consultant_partner: 0 };
      const isOwner = Boolean(req.user?.isPlatformOwner);
      const inquiryProtection = isOwner ? await getInquiryProtectionSummary(environment) : null;
      return res.json({
        environment,
        canManageWaitlistAvailability: isOwner,
        canManagePrivacyFulfillment: isOwner,
        privacySchemaReady,
        consentLifecycleReady,
        marketingExportLocked: isMarketingExportLocked(environment),
        marketingRecoveryRequired: consentLifecycleReady ? Boolean(await getOpenRecoveryHold(pool, environment)) : false,
        marketingDisclosureVersion: PUBLIC_WAITLIST_DISCLOSURE_VERSION,
        provisionalRetentionPolicy: PROVISIONAL_RETENTION_POLICY,
        productionReadiness: await reportedProductionReadiness(),
        inquiryProtection,
        availability,
        availabilityAudit: availabilityAuditRes.rows,
        channels,
        channelHistory,
        inquiryGovernanceReady: governanceReady,
        testRecordCount: Number(testCount.n),
        testHistory,
        counts: {
          total: Number(c.total ?? 0),
          foundingCustomer: Number(c.founding_customer ?? 0),
          enterprise: Number(c.enterprise ?? 0),
          consultantPartner: Number(c.consultant_partner ?? 0),
        },
        pipelineMetrics: stageCounts,
        inquiries: enrichedInquiries,
        audit: auditRes.rows,
        privacyRequests: privacyReqRes.rows,
      });
    } catch {
      return res.status(500).json({ message: "Unable to load Sales & Partnerships inquiries." });
    }
  });

  // Repeat submissions awaiting review: summaries only, paged, with no overall cap. Contents and addresses
  // are not returned here.
  app.get("/api/platform-admin/inquiries/held-submissions", requireSuperAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const page = positivePage(req.query.page);
      const pageSize = HELD_PENDING_PAGE_SIZE;
      if (!(await getInquiryGovernanceReady())) return res.json({ environment, total: 0, page, pageSize, items: [] });
      const { rows: [count] } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM inquiry_test_record_submissions WHERE environment = $1 AND reviewed_at IS NULL`,
        [environment]);
      const { rows: items } = await pool.query(
        `SELECT h.id, h.inquiry_id, h.submitted_at, i.company_name, i.is_test_record
           FROM inquiry_test_record_submissions h
           JOIN sales_inquiries i ON i.id = h.inquiry_id AND i.environment = h.environment
          WHERE h.environment = $1 AND h.reviewed_at IS NULL
          ORDER BY h.id
          LIMIT $2 OFFSET $3`,
        [environment, pageSize, (page - 1) * pageSize]);
      return res.json({ environment, total: count.n, page, pageSize, items });
    } catch {
      return res.status(500).json({ message: "Unable to load repeat submissions." });
    }
  });

  // One record by ID, whatever the list's filters, view, search or row limit.
  app.get("/api/platform-admin/inquiries/:id", requireSuperAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const id = positiveRecordId(req.params.id);
      if (!id) return res.status(400).json({ code: "invalid_inquiry_id", message: "Invalid inquiry reference." });
      const { columns, governanceReady, privacySchema, consentLifecycleReady } = await inquiryRowSelection();
      const { rows } = await pool.query(
        `SELECT ${columns} FROM sales_inquiries WHERE id = $1 AND environment = $2`, [id, environment]);
      if (!rows.length) {
        return res.status(404).json({ code: "inquiry_not_found", message: "Inquiry not found in this environment." });
      }
      const [inquiry] = await decorateInquiryRows(environment, rows, privacySchema, consentLifecycleReady);
      const { rows: audit } = await pool.query(
        `SELECT id, inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note, created_at
           FROM sales_inquiry_audit WHERE environment = $1 AND inquiry_id = $2
          ORDER BY created_at, id`, [environment, id]);
      const privacyRequests = privacySchema.storageReady
        ? (await pool.query(
            `SELECT id, inquiry_id, environment, request_type, status, requested_at,
                    completed_at, actor_user_id, actor_name, reason, fulfillment_evidence, created_at, updated_at,
                    ${REVIEW_STATE_COLUMN}
               FROM prospect_privacy_requests AS r WHERE environment = $1 AND inquiry_id = $2
              ORDER BY created_at DESC, id DESC`, [environment, id])).rows
        : [];
      const testHistory = governanceReady
        ? (await pool.query(
            `SELECT id, inquiry_id, action, actor_name, reason, created_at FROM inquiry_test_classification_events
              WHERE environment = $1 AND inquiry_id = $2 ORDER BY id DESC`, [environment, id])).rows
        : [];
      const heldSubmissions = governanceReady
        ? (await pool.query(
            `SELECT COUNT(*) FILTER (WHERE reviewed_at IS NULL)::int AS pending,
                    COUNT(*) FILTER (WHERE reviewed_at IS NOT NULL)::int AS reviewed
               FROM inquiry_test_record_submissions WHERE environment = $1 AND inquiry_id = $2`, [environment, id])).rows[0]
        : { pending: 0, reviewed: 0 };
      return res.json({ environment, inquiry, audit, privacyRequests, testHistory, heldSubmissions, viewerId: req.user?.id ?? null });
    } catch {
      return res.status(500).json({ message: "Unable to load this inquiry." });
    }
  });

  // Submitted contents, a page at a time, for the Platform Owner who reviews them and answers privacy requests.
  app.get("/api/platform-admin/inquiries/:id/held-submissions", requireSuperAdmin, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      if (!req.user?.isPlatformOwner) {
        return res.status(403).json({ code: "platform_owner_required", message: "Only the Platform Owner can view submitted contents." });
      }
      const environment = resolveInquiryEnvironment();
      const id = positiveRecordId(req.params.id);
      if (!id) return res.status(400).json({ code: "invalid_inquiry_id", message: "Invalid inquiry reference." });
      const page = positivePage(req.query.page);
      const pageSize = HELD_DETAIL_PAGE_SIZE;
      const { rowCount } = await pool.query(`SELECT 1 FROM sales_inquiries WHERE id = $1 AND environment = $2`, [id, environment]);
      if (!rowCount) {
        return res.status(404).json({ code: "inquiry_not_found", message: "Inquiry not found in this environment." });
      }
      if (!(await getInquiryGovernanceReady())) return res.json({ environment, total: 0, page, pageSize, items: [] });
      const { rows: [count] } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM inquiry_test_record_submissions WHERE environment = $1 AND inquiry_id = $2`,
        [environment, id]);
      // Unreviewed first (oldest first), then reviewed (newest first).
      const { rows: items } = await pool.query(
        `SELECT id, inquiry_id, submission, submitted_at, reviewed_at, reviewed_by_name, review_note
           FROM inquiry_test_record_submissions WHERE environment = $1 AND inquiry_id = $2
          ORDER BY (reviewed_at IS NOT NULL), CASE WHEN reviewed_at IS NULL THEN id ELSE -id END
          LIMIT $3 OFFSET $4`,
        [environment, id, pageSize, (page - 1) * pageSize]);
      return res.json({ environment, total: count.n, page, pageSize, items });
    } catch {
      return res.status(500).json({ message: "Unable to load repeat submissions." });
    }
  });

  // Platform Super Admin: Environment-scoped, CSRF-protected, server-authoritative inquiry / pipeline transition.
  // - Founding Customer prospects use the structured 10-stage acquisition pipeline with locked commercial stages.
  // - Enterprise / Consultant Partner inquiries preserve independent commercial statuses.
  // - Optimistic concurrency (expectedUpdatedAt) prevents stale updates from overwriting newer changes.
  // - NEVER auto-provisions accounts, workspaces, Stripe objects, or promotional allocations.
  app.patch("/api/platform-admin/inquiries/:id", requireSuperAdmin, platformCsrf, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid inquiry ID." });
      }
      const schema = z
        .object({
          acquisitionStage: z.enum(FOUNDING_PIPELINE_STAGES).optional(),
          status: z.enum(INQUIRY_STATUSES).optional(),
          internalNotes: z.string().max(4000).nullable().optional(),
          reason: z.string().trim().max(500).optional(),
          auditNote: z.string().trim().max(500).optional(),
          expectedUpdatedAt: z.string().min(1).max(64).optional(),
        })
        .strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid inquiry update." });
      }

      const privacySchema = await getProspectPrivacySchema();
      const withdrawalCols = (await getConsentLifecycleReady())
        ? ", inquiry_withdrawn_at, inquiry_reopened_at"
        : privacySchema.storageReady ? ", inquiry_withdrawn_at" : "";
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: [existing] } = await client.query(
          `SELECT id, environment, inquiry_type, status, qualification_status, internal_notes, updated_at${withdrawalCols},
                  ${isTestRecordSql()} AS is_test_record
             FROM sales_inquiries
            WHERE id = $1 AND environment = $2
              FOR UPDATE`,
          [id, environment],
        );
        if (!existing) {
          await client.query("ROLLBACK");
          return res.status(404).json({ code: "inquiry_not_found", message: "Inquiry not found in this environment." });
        }

        // Optimistic concurrency protection against stale concurrent admin updates
        if (parsed.data.expectedUpdatedAt) {
          const expectedMs = new Date(parsed.data.expectedUpdatedAt).getTime();
          const actualMs = new Date(existing.updated_at).getTime();
          if (!Number.isFinite(expectedMs) || Math.abs(actualMs - expectedMs) > 5) {
            await client.query("ROLLBACK");
            return res.status(409).json({
              code: "stale_prospect_state",
              message: "This prospect was updated by another administrator. Refresh to view the latest state before retrying.",
            });
          }
        }

        const effectiveReason = (parsed.data.reason ?? parsed.data.auditNote ?? "").trim();

        if (existing.is_test_record && (
          (parsed.data.acquisitionStage !== undefined &&
            parsed.data.acquisitionStage !== normalizeFoundingStage(existing.qualification_status, existing.status)) ||
          (parsed.data.status !== undefined && parsed.data.status !== existing.status))) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            code: "test_record_excluded",
            message: "Test records stay out of the commercial pipeline. Remove the test classification first.",
          });
        }

        // Withdrawn prospects cannot move until explicitly reopened. Notes remain available.
        if (isInquiryCurrentlyWithdrawn(existing)) {
          const movesStage = existing.inquiry_type === "founding_customer"
            ? parsed.data.acquisitionStage !== undefined &&
              parsed.data.acquisitionStage !== normalizeFoundingStage(existing.qualification_status, existing.status)
            : parsed.data.status !== undefined && parsed.data.status !== existing.status;
          if (movesStage) {
            await client.query("ROLLBACK");
            return res.status(409).json({
              code: "inquiry_withdrawn",
              message: "This inquiry was withdrawn. Use Reopen Inquiry before changing its stage.",
            });
          }
        }

        // ── Founding Customer structured pipeline path ──
        if (existing.inquiry_type === "founding_customer") {
          const currentStage = normalizeFoundingStage(existing.qualification_status, existing.status);
          const requestedStage = parsed.data.acquisitionStage;

          if (parsed.data.status !== undefined && requestedStage === undefined) {
            await client.query("ROLLBACK");
            return res.status(400).json({
              code: "use_acquisition_stage",
              message: "Founding Customer prospects must transition through the structured acquisition pipeline.",
            });
          }

          if (requestedStage && COMMERCIALLY_LOCKED_SET.has(requestedStage)) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              code: "commercial_stage_locked",
              message:
                requestedStage === "subscription_activated" || requestedStage === "active_customer"
                  ? "Subscription Activated and Active Customer stages are derived from verified commercial billing state and cannot be set manually."
                  : "Commercial invitation and enrollment stages are locked while public registration and customer checkout remain disabled.",
            });
          }

          const targetStage = requestedStage ?? currentStage;
          const stageChanged = targetStage !== currentStage;

          if (stageChanged) {
            const allowed = FOUNDING_TRANSITIONS[currentStage] ?? [];
            if (!allowed.includes(targetStage)) {
              await client.query("ROLLBACK");
              return res.status(400).json({
                code: "invalid_stage_transition",
                message: `Cannot transition Founding Customer prospect from '${FOUNDING_STAGE_LABELS[currentStage]}' to '${FOUNDING_STAGE_LABELS[targetStage]}'.`,
              });
            }

            if (isConsequentialFoundingTransition(currentStage, targetStage)) {
              if (effectiveReason.length < 5) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                  code: "reason_required",
                  message: `Provide an administrative reason (at least 5 characters) for transitioning to '${FOUNDING_STAGE_LABELS[targetStage]}'.`,
                });
              }
              if (!hasRecentClerkSignIn(req)) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                  code: "reauthentication_required",
                  message: "Recent sign-in (within 10 minutes) is required for consequential prospect approval, reversal, decline, withdrawal, or reopen actions.",
                });
              }
            }
          }

          const nextNotes =
            parsed.data.internalNotes !== undefined ? parsed.data.internalNotes : existing.internal_notes;
          const notesChanged = nextNotes !== existing.internal_notes;

          // Idempotent repeat: identical stage & unchanged notes -> zero duplicate audits
          if (!stageChanged && !notesChanged) {
            await client.query("ROLLBACK");
            return res.json({
              inquiry: {
                ...existing,
                acquisition_stage: currentStage,
                acquisition_stage_label: FOUNDING_STAGE_LABELS[currentStage],
                allowed_next_stages: FOUNDING_TRANSITIONS[currentStage],
              },
              unchanged: true,
            });
          }

          const syncedStatus = mapStageToLegacyStatus(targetStage);
          const { rows: [updated] } = await client.query(
            `UPDATE sales_inquiries
                SET qualification_status = $2,
                    status = $3,
                    internal_notes = $4,
                    updated_at = now()
              WHERE id = $1 AND environment = $5
              RETURNING id, environment, inquiry_type, status, qualification_status, first_name, last_name,
                        business_email, company_name, internal_notes, contact_consent, marketing_consent,
                        consent_recorded_at, disclosure_version, updated_at`,
            [id, targetStage, syncedStatus, nextNotes, environment],
          );

          if (stageChanged) {
            await client.query(
              `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [
                id,
                environment,
                req.user?.id ?? null,
                req.user?.name ?? req.user?.email ?? "Platform Admin",
                currentStage,
                targetStage,
                effectiveReason ||
                  `Stage moved from ${FOUNDING_STAGE_LABELS[currentStage]} to ${FOUNDING_STAGE_LABELS[targetStage]}`,
              ],
            );
          }

          await client.query("COMMIT");
          return res.json({
            inquiry: {
              ...updated,
              acquisition_stage: targetStage,
              acquisition_stage_label: FOUNDING_STAGE_LABELS[targetStage],
              allowed_next_stages: FOUNDING_TRANSITIONS[targetStage],
            },
            unchanged: false,
          });
        }

        // ── Enterprise / Consultant Partner independent workflow path ──
        if (parsed.data.acquisitionStage !== undefined) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            code: "founding_stage_not_applicable",
            message: "Founding Customer acquisition stages apply only to Founding Customer waitlist prospects.",
          });
        }

        const nextStatus = parsed.data.status ?? existing.status;
        const nextNotes = parsed.data.internalNotes !== undefined ? parsed.data.internalNotes : existing.internal_notes;
        const statusChanged = nextStatus !== existing.status;
        const notesChanged = nextNotes !== existing.internal_notes;

        if (!statusChanged && !notesChanged && !effectiveReason) {
          await client.query("ROLLBACK");
          return res.json({ inquiry: existing, unchanged: true });
        }

        const { rows: [updated] } = await client.query(
          `UPDATE sales_inquiries
              SET status = $2, internal_notes = $3, updated_at = now()
            WHERE id = $1 AND environment = $4
            RETURNING id, environment, inquiry_type, status, qualification_status, first_name, last_name,
                      business_email, company_name, internal_notes, updated_at`,
          [id, nextStatus, nextNotes, environment],
        );

        if (statusChanged || effectiveReason) {
          await client.query(
            `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              id,
              environment,
              req.user?.id ?? null,
              req.user?.name ?? req.user?.email ?? "Platform Admin",
              existing.status,
              nextStatus,
              effectiveReason || (nextStatus === "won" ? "Marked Won (manual provisioning still required)" : null),
            ],
          );
        }

        await client.query("COMMIT");
        return res.json({ inquiry: updated, unchanged: false });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch {
      return res.status(500).json({ message: "Unable to update inquiry." });
    }
  });

  // Platform Super Admin: Append-only, author-attributed internal note (preserves prior notes & chronological audit)
  app.post("/api/platform-admin/inquiries/:id/notes", requireSuperAdmin, platformCsrf, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "Invalid inquiry ID." });
      }
      const schema = z
        .object({
          note: z.string().trim().min(2, "Enter a note of at least 2 characters.").max(2000),
        })
        .strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid internal note." });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: [existing] } = await client.query(
          `SELECT id, inquiry_type, status, qualification_status, internal_notes
             FROM sales_inquiries
            WHERE id = $1 AND environment = $2
              FOR UPDATE`,
          [id, environment],
        );
        if (!existing) {
          await client.query("ROLLBACK");
          return res.status(404).json({ code: "inquiry_not_found", message: "Inquiry not found in this environment." });
        }

        const actorName = req.user?.name ?? req.user?.email ?? "Platform Admin";
        const currentStage =
          existing.inquiry_type === "founding_customer"
            ? normalizeFoundingStage(existing.qualification_status, existing.status)
            : existing.status;

        const stamp = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
        const entryLine = `[${stamp} — ${actorName}] ${parsed.data.note}`;
        const combinedNotes = existing.internal_notes?.trim()
          ? `${existing.internal_notes.trim()}\n${entryLine}`
          : entryLine;

        const { rows: [auditEntry] } = await client.query(
          `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
           VALUES ($1, $2, $3, $4, $5, 'note_added', $6)
           RETURNING id, inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note, created_at`,
          [id, environment, req.user?.id ?? null, actorName, currentStage, parsed.data.note],
        );

        const { rows: [updated] } = await client.query(
          `UPDATE sales_inquiries
              SET internal_notes = $2, updated_at = now()
            WHERE id = $1 AND environment = $3
            RETURNING id, internal_notes, updated_at`,
          [id, combinedNotes, environment],
        );

        await client.query("COMMIT");
        return res.status(201).json({ note: auditEntry, inquiry: updated });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch {
      return res.status(500).json({ message: "Unable to save internal note." });
    }
  });

  // Platform Super Admin: Safe, environment-scoped, formula-neutralized & audited CSV export
  registerInquiryGovernance(app);

  app.post("/api/platform-admin/inquiries/export", requireSuperAdmin, platformCsrf, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const environment = resolveInquiryEnvironment();
      // Production hard lock: refused before any validation, record query or file generation.
      const exportLocked = isMarketingExportLocked(environment);
      if (exportLocked) {
        const requested = (req.body ?? {}) as { exportProfile?: unknown; marketingConsent?: unknown };
        if (requested.exportProfile === "marketing" ||
            (requested.marketingConsent !== undefined && requested.marketingConsent !== "all")) {
          return res.status(403).json(MARKETING_EXPORT_LOCK);
        }
      }
      const schema = z
        .object({
          exportProfile: z.enum(["operational", "marketing"]).default("operational"),
          type: z.enum(["all", "founding_customer", "enterprise", "consultant_partner"]).optional().default("all"),
          status: z.string().optional(),
          stage: z.string().optional(),
          plan: z.string().optional(),
          interval: z.string().optional(),
          marketingConsent: z.union([z.string(), z.boolean()]).optional(),
          q: z.string().max(100).optional(),
          recoveryManifest: z.unknown().optional(),
          confirmNewestRecoveryFile: z.boolean().optional(),
        })
        .strict();
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid export request." });
      }

      const d = parsed.data;
      const isOwner = req.user?.isPlatformOwner === true;
      // Marketing eligibility is owner-only, whichever parameter asks for it.
      if (d.exportProfile === "marketing" || (d.marketingConsent !== undefined && d.marketingConsent !== "all")) {
        let allowed = false;
        requirePlatformOwner(req, res, () => { allowed = true; });
        if (!allowed) return;
      }
      if (d.exportProfile === "marketing") {
        let fresh = false;
        requireRecentSignIn(req, res, () => { fresh = true; });
        if (!fresh) return;
      }
      const { clause, params, normalizedScope } = buildInquiryFilterClause(environment, {
        type: d.type === "all" ? undefined : d.type,
        status: d.status === "all" ? undefined : d.status,
        stage: d.stage === "all" ? undefined : d.stage,
        plan: d.plan === "all" ? undefined : d.plan,
        interval: d.interval === "all" ? undefined : d.interval,
        marketingConsent: d.marketingConsent === "all" ? undefined : d.marketingConsent,
        q: d.q,
        view: "commercial",
      });

      // Unconditional server-side consent & cross-inquiry suppression enforcement for Marketing-Safe exports
      // (Phase 6G.11C Section 5, Phase 6G.12F.5, Phase 6G.12F.5A):
      // - Fail closed (503) if the privacy schema is only partially applied so known withdrawals are never silently ignored.
      // - Enforce BOTH row-level flags AND environment-scoped marketing_consent_suppressions at export time.
      const privacySchemaState = await getProspectPrivacySchemaState();
      if (d.exportProfile === "marketing" && privacySchemaState === "partial") {
        return res.status(503).json({
          code: "privacy_schema_partial",
          message: "Marketing-Safe export is blocked because the prospect privacy schema is partially applied (tables, columns, or database triggers are missing). Apply migration 0013 in full before exporting.",
        });
      }
      // Marketing exports fail closed: full schema and the owner's independently retained recovery file.
      let recoveryDigest: string | undefined;
      if (d.exportProfile === "marketing") {
        if (!(await getConsentLifecycleReady())) {
          return res.status(503).json({
            code: "consent_lifecycle_migration_required",
            message: "Marketing-Safe export is blocked until migrations 0013 and 0014 are applied in full.",
          });
        }
        const check = await checkMarketingExport(environment, d.recoveryManifest, d.confirmNewestRecoveryFile === true,
          { id: req.user?.id ?? null, name: req.user?.name ?? req.user?.email ?? "Platform Owner" });
        if ("refusal" in check) return res.status(409).json(check.refusal);
        recoveryDigest = check.digest;
      }
      const effectiveClause =
        d.exportProfile === "marketing"
          ? `${clause} AND marketing_consent IS TRUE
             AND (marketing_consent_withdrawn_at IS NULL OR marketing_reconsented_at >= marketing_consent_withdrawn_at)
             AND (inquiry_withdrawn_at IS NULL OR inquiry_reopened_at >= inquiry_withdrawn_at)`
          : clause;
      const auditedScope =
        d.exportProfile === "marketing"
          ? {
              ...normalizedScope,
              marketingConsent:
                normalizedScope.marketingConsent === "not_opted_in"
                  ? "conflicting_filter_zero_rows"
                  : "opted_in_enforced",
            }
          : normalizedScope;

      const { rows: rawRows } = await pool.query(
        `SELECT id, environment, inquiry_type, status, qualification_status,
                first_name, last_name, business_email, company_name, job_title,
                annual_revenue_range, interested_plan_id, preferred_interval,
                tenant_count_label, additional_pro_tenants, requirements,
                contact_consent, marketing_consent, consent_recorded_at, disclosure_version,
                duplicate_submission_count, last_duplicate_at, created_at, updated_at${
                  d.exportProfile === "marketing" ? ", marketing_reconsented_at" : ""}
           FROM sales_inquiries
           ${effectiveClause}
          ORDER BY created_at DESC
          LIMIT 2000`,
        params,
      );

      let rows = rawRows;
      if (d.exportProfile === "marketing" && rawRows.length > 0) {
        const { rows: supRows } = await pool.query<{ email_hash: string }>(
          `SELECT email_hash
             FROM marketing_consent_suppressions
            WHERE environment = $1
              AND reconsented_at IS NULL`,
          [environment],
        );
        if (supRows.length > 0) {
          const suppressedHashes = new Set(supRows.map((s) => s.email_hash));
          rows = rawRows.filter(
            (r) => !suppressedHashes.has(marketingSuppressionEmailHash(String(r.business_email ?? ""))),
          );
        }
      }

      const csv = buildInquiriesCsv(rows, d.exportProfile, { includeMarketingConsent: isOwner, marketingLocked: exportLocked });

      // Record export activity in permanent platform_audit_logs WITHOUT storing any exported PII
      await pool.query(
        `INSERT INTO platform_audit_logs
           (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
         VALUES ($1, 'sales_inquiries_exported', NULL, NULL, $2, $3::json, 'success')`,
        [
          req.user?.id ?? null,
          `Exported ${rows.length} ${environment} inquiry record(s) (${d.exportProfile} profile)`,
          JSON.stringify({
            environment,
            exportProfile: d.exportProfile,
            scope: auditedScope,
            exportedCount: rows.length,
            ...(recoveryDigest ? { recoveryFileDigestPrefix: recoveryDigest.slice(0, 12) } : {}),
          }),
        ],
      );

      const filename = `pricebook-calc-inquiries-${environment}-${d.exportProfile === "operational" ? "operational-not-for-marketing" : d.exportProfile}-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      return res.status(200).send(csv);
    } catch {
      return res.status(500).json({ message: "Unable to export inquiries." });
    }
  });

  // Canonical Platform Owner: Idempotent, environment-scoped Marketing Consent Withdrawal (Phase 6G.12F.5 Part B.1)
  // - Sets marketing_consent = FALSE, records withdrawal timestamp & actor.
  // - Preserves original consent evidence (original_marketing_consent, consent_recorded_at, disclosure_version).
  // - Preserves inquiry history and operational contact_consent.
  // - Excludes withdrawn contacts from Marketing-Safe exports; duplicate submissions never silently restore consent.
  app.post(
    "/api/platform-admin/inquiries/:id/withdraw-marketing-consent",
    requirePlatformOwner,
    platformCsrf,
    requireRecentSignIn,
    async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        if (!(await hasProspectPrivacySchema())) {
          return res.status(503).json({
            code: "privacy_schema_migration_required",
            message: "Prospect privacy schema migration (0013) has not been applied in this database.",
          });
        }
        const environment = resolveInquiryEnvironment();
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ message: "Invalid inquiry ID." });
        }
        const schema = z
          .object({
            reason: z.string().trim().min(5, "Provide a brief administrative reason (at least 5 characters).").max(500),
            // The address shown to the administrator when they chose to withdraw.
            expectedEmail: z.string().trim().max(320).optional(),
            // Identifies one deliberate withdrawal, so a resent copy is not processed again.
            requestId: z.string().uuid().optional(),
          })
          .strict();
        const parsed = schema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid withdrawal request." });
        }
        if (!parsed.data.requestId) return res.status(409).json(WITHDRAWAL_REFRESH_REQUIRED);

        const lifecycleReady = await getConsentLifecycleReady();
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          // Lock order: inquiry, then addresses (as public submission does), then the row.
          const content = { actorId: req.user?.id ?? null, reason: parsed.data.reason, expectedEmail: parsed.data.expectedEmail };
          const locked = await lockForWithdrawal(client, {
            environment, id, expectedEmail: parsed.data.expectedEmail, lifecycleReady,
            requestId: parsed.data.requestId, action: "marketing_withdrawal", content,
          });
          if ("status" in locked) {
            await client.query("ROLLBACK");
            return res.status(locked.status).json({ code: locked.code, message: locked.message });
          }
          const actor = { id: req.user?.id ?? null, name: req.user?.name ?? req.user?.email ?? "Platform Owner" };
          const { rows: [existing] } = await client.query(
            `SELECT inquiry_type, business_email FROM sales_inquiries WHERE id = $1 AND environment = $2`, [id, environment]);
          let outcome: { alreadyWithdrawn: boolean; affectedCount: number };
          let review: { reviewIds: number[]; inquiryCount: number | null } = { reviewIds: [], inquiryCount: null };
          if ("replay" in locked) {
            outcome = { alreadyWithdrawn: Boolean(locked.replay.repeat), affectedCount: Number(locked.replay.suppressedInquiryCount) };
            review.reviewIds = (await listReviews(client, environment, id)).filter((r) => !r.resolved).map((r) => r.requestId);
          } else {
            // Suppresses every inquiry sharing the current address. Never changes sales stage.
            outcome = await applyMarketingSuppression(client, {
              environment,
              email: locked.email,
              inquiryId: id,
              inquiryType: existing.inquiry_type,
              actor,
              reason: parsed.data.reason,
              lifecycleReady,
              requestedAction: "marketing_withdrawal",
              requestId: parsed.data.requestId,
              requested: requestedContentDetails(content),
            });
            if (locked.earlierEmail) {
              review = {
                reviewIds: await openPreviousAddressReviews(client, { environment, inquiryId: id, actor }),
                inquiryCount: (await getMarketingSuppressionStatus(client, environment, locked.earlierEmail)).matchingInquiryCount,
              };
            }
          }
          const current = await getMarketingSuppressionStatus(client, environment, existing.business_email);

          const { rows: [updatedTarget] } = await client.query(
            `SELECT id, environment, inquiry_type, status, qualification_status,
                    contact_consent, marketing_consent, original_marketing_consent,
                    consent_recorded_at, disclosure_version,
                    marketing_consent_withdrawn_at, marketing_consent_withdrawn_by_user_id,
                    marketing_consent_withdrawn_by_name, marketing_consent_withdrawal_reason,
                    updated_at
               FROM sales_inquiries
              WHERE id = $1 AND environment = $2`,
            [id, environment],
          );

          await client.query("COMMIT");
          return res.status(200).json({
            alreadyWithdrawn: outcome.alreadyWithdrawn,
            suppressedInquiryCount: outcome.affectedCount,
            replayed: "replay" in locked,
            suppressionActive: current.suppressionActive,
            previousAddressUnresolved: review.reviewIds.length > 0,
            previousAddressInquiryCount: review.inquiryCount,
            inquiry: updatedTarget,
          });
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch {
        return res.status(500).json({ message: "Marketing withdrawal could not be confirmed. Refresh and check the record before relying on it." });
      }
    },
  );

  // Canonical Platform Owner: read-only suppression verification for the fulfillment dialog
  app.get(
    "/api/platform-admin/inquiries/:id/marketing-suppression-status",
    requirePlatformOwner,
    async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        if (!(await hasProspectPrivacySchema())) {
          return res.status(503).json({
            code: "privacy_schema_migration_required",
            message: "Prospect privacy schema migration (0013) has not been applied in this database.",
          });
        }
        const environment = resolveInquiryEnvironment();
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ message: "Invalid inquiry ID." });
        }
        const { rows: [inquiry] } = await pool.query(
          `SELECT business_email FROM sales_inquiries WHERE id = $1 AND environment = $2`,
          [id, environment],
        );
        if (!inquiry) {
          return res.status(404).json({ code: "inquiry_not_found", message: "Inquiry not found in this environment." });
        }
        const { emailHashPrefix, ...status } = await getMarketingSuppressionStatus(pool, environment, inquiry.business_email);
        return res.json(status);
      } catch {
        return res.status(500).json({ message: "Unable to verify marketing suppression." });
      }
    },
  );

  // Canonical Platform Owner: record explicit inquiry (privacy) withdrawal evidence.
  // Also withdraws marketing for that address. Never changes sales status/stage, never deletes. Idempotent.
  app.post(
    "/api/platform-admin/inquiries/:id/record-inquiry-withdrawal",
    requirePlatformOwner,
    platformCsrf,
    requireRecentSignIn,
    async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        if (!(await getConsentLifecycleReady())) {
          return res.status(503).json({
            code: "consent_lifecycle_migration_required",
            message: "Consent lifecycle migrations (0013 and 0014) are not fully applied in this database.",
          });
        }
        const environment = resolveInquiryEnvironment();
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ message: "Invalid inquiry ID." });
        }
        const parsed = z
          .object({
            reason: z.string().trim().min(5, "Provide a privacy-minimized reason (at least 5 characters).").max(500),
            verificationMethod: z.enum(["email_reply_verified", "owner_direct_verification", "authenticated_admin_review"], {
              errorMap: () => ({ message: "Choose how the withdrawal request was verified." }),
            }),
            expectedEmail: z.string().trim().max(320).optional(),
            requestId: z.string().uuid().optional(),
            effectiveAt: z.string().datetime({ message: "Effective date is invalid." }).optional(),
          })
          .strict()
          .safeParse(req.body ?? {});
        if (!parsed.success) {
          return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid inquiry withdrawal." });
        }
        if (!parsed.data.requestId) return res.status(409).json(WITHDRAWAL_REFRESH_REQUIRED);
        if (parsed.data.effectiveAt && Date.parse(parsed.data.effectiveAt) > Date.now()) {
          return res.status(400).json({ message: "Effective date cannot be in the future." });
        }

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const columns = `id, inquiry_type, business_email, status, qualification_status, inquiry_withdrawn_at,
                           inquiry_withdrawal_effective_at, inquiry_withdrawn_by_name,
                           inquiry_withdrawal_verification_method, inquiry_withdrawal_reason, inquiry_reopened_at`;
          const content = {
            actorId: req.user?.id ?? null, reason: parsed.data.reason, expectedEmail: parsed.data.expectedEmail,
            verificationMethod: parsed.data.verificationMethod, effectiveAt: parsed.data.effectiveAt,
          };
          const locked = await lockForWithdrawal(client, {
            environment, id, expectedEmail: parsed.data.expectedEmail, lifecycleReady: true,
            requestId: parsed.data.requestId, action: "inquiry_withdrawal", content,
          });
          if ("status" in locked) {
            await client.query("ROLLBACK");
            return res.status(locked.status).json({ code: locked.code, message: locked.message });
          }
          const { rows: [existing] } = await client.query(
            `SELECT ${columns} FROM sales_inquiries WHERE id = $1 AND environment = $2`, [id, environment]);
          const actor = { id: req.user?.id ?? null, name: req.user?.name ?? req.user?.email ?? "Platform Owner" };
          if ("replay" in locked) {
            const current = await getMarketingSuppressionStatus(client, environment, existing.business_email);
            await client.query("COMMIT");
            const { business_email: _omitted, ...view } = existing;
            return res.status(200).json({
              alreadyWithdrawn: true, replayed: true, suppressionActive: current.suppressionActive,
              inquiryWithdrawn: isInquiryCurrentlyWithdrawn(existing),
              previousAddressUnresolved: (await listReviews(client, environment, id)).some((r) => !r.resolved),
              inquiry: view,
            });
          }
          // Marketing withdrawal happens in the same transaction, including on a repeat.
          await applyMarketingSuppression(client, {
            environment,
            email: locked.email,
            inquiryId: id,
            inquiryType: existing.inquiry_type,
            actor,
            reason: parsed.data.reason,
            lifecycleReady: true,
            requestedAction: "inquiry_withdrawal",
            requestId: parsed.data.requestId,
            verificationMethod: parsed.data.verificationMethod,
            requested: requestedContentDetails(content),
          });
          const reviewIds = locked.earlierEmail
            ? await openPreviousAddressReviews(client, { environment, inquiryId: id, actor })
            : [];
          const outcome = {
            suppressionActive: true,
            previousAddressUnresolved: reviewIds.length > 0,
            previousAddressInquiryCount: locked.earlierEmail
              ? (await getMarketingSuppressionStatus(client, environment, locked.earlierEmail)).matchingInquiryCount
              : null,
          };
          const publicView = ({ business_email: _omitted, ...row }: Record<string, unknown>) => row;
          if (isInquiryCurrentlyWithdrawn(existing)) {
            await client.query("COMMIT");
            return res.status(200).json({ alreadyWithdrawn: true, ...outcome, inquiry: publicView(existing) });
          }
          const actorName = req.user?.name ?? req.user?.email ?? "Platform Owner";
          const { rows: [updated] } = await client.query(
            `UPDATE sales_inquiries
                SET inquiry_withdrawn_at = now(),
                    inquiry_withdrawal_effective_at = COALESCE($3::timestamptz, now()),
                    inquiry_withdrawn_by_user_id = $4,
                    inquiry_withdrawn_by_name = $5,
                    inquiry_withdrawal_verification_method = $6,
                    inquiry_withdrawal_reason = $7,
                    inquiry_reopened_at = NULL,
                    updated_at = now()
              WHERE id = $1 AND environment = $2
              RETURNING ${columns}`,
            [id, environment, parsed.data.effectiveAt ?? null, req.user?.id ?? null, actorName,
              parsed.data.verificationMethod, parsed.data.reason],
          );
          const salesStatus = existing.qualification_status ?? existing.status;
          await client.query(
            `INSERT INTO sales_inquiry_audit
               (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
             VALUES ($1, $2, $3, $4, $5, 'inquiry_withdrawal_recorded', $6)`,
            [id, environment, req.user?.id ?? null, actorName, salesStatus, parsed.data.reason],
          );
          await client.query(
            `INSERT INTO platform_audit_logs
               (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
             VALUES ($1, 'prospect.inquiry_withdrawal_recorded', NULL, NULL, $2, $3::json, 'success')`,
            [req.user?.id ?? null, parsed.data.reason, JSON.stringify({
              inquiryId: id,
              environment,
              inquiryType: existing.inquiry_type,
              verificationMethod: parsed.data.verificationMethod,
              effectiveAt: updated.inquiry_withdrawal_effective_at,
            })],
          );
          await recordLifecycleEvent(client, environment, id, "inquiry_withdrawn", actor, parsed.data.reason, {
            verificationMethod: parsed.data.verificationMethod,
            effectiveAt: updated.inquiry_withdrawal_effective_at,
          });
          await client.query("COMMIT");
          return res.status(200).json({ alreadyWithdrawn: false, ...outcome, inquiry: publicView(updated) });
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch {
        return res.status(500).json({ message: "Inquiry withdrawal could not be confirmed. Refresh and check the record before relying on it." });
      }
    },
  );

  // Platform Super Admin: Record an environment-scoped prospect privacy request (Phase 6G.12F.5 Part B.2)
  // NEVER automatically executes permanent deletion; no public lookup endpoint exists.
  app.post(
    "/api/platform-admin/inquiries/:id/privacy-requests",
    requireSuperAdmin,
    platformCsrf,
    async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        if (!(await hasProspectPrivacySchema())) {
          return res.status(503).json({
            code: "privacy_schema_migration_required",
            message: "Prospect privacy schema migration (0013) has not been applied in this database.",
          });
        }
        const environment = resolveInquiryEnvironment();
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ message: "Invalid inquiry ID." });
        }
        const schema = z
          .object({
            requestType: z.enum(PRIVACY_REQUEST_TYPES),
            status: z.enum(["received", "verification_pending"]).optional().default("received"),
            reason: z.string().trim().min(5, "Provide a privacy-minimized reason (at least 5 characters).").max(500),
            requestedAt: z.string().datetime().optional(),
          })
          .strict();
        const parsed = schema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid privacy request." });
        }

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const { rows: [existing] } = await client.query(
            `SELECT id, inquiry_type FROM sales_inquiries WHERE id = $1 AND environment = $2 FOR UPDATE`,
            [id, environment],
          );
          if (!existing) {
            await client.query("ROLLBACK");
            return res.status(404).json({ code: "inquiry_not_found", message: "Inquiry not found in this environment." });
          }

          const actorName = req.user?.name ?? req.user?.email ?? "Platform Admin";
          const { rows: [created] } = await client.query(
            `INSERT INTO prospect_privacy_requests
               (inquiry_id, environment, request_type, status, requested_at, actor_user_id, actor_name, reason)
             VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()), $6, $7, $8)
             RETURNING id, inquiry_id, environment, request_type, status, requested_at,
                       completed_at, actor_user_id, actor_name, reason, created_at, updated_at`,
            [
              id,
              environment,
              parsed.data.requestType,
              parsed.data.status,
              parsed.data.requestedAt ?? null,
              req.user?.id ?? null,
              actorName,
              parsed.data.reason,
            ],
          );

          await client.query(
            `INSERT INTO sales_inquiry_audit
               (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
             VALUES ($1, $2, $3, $4, $5, 'privacy_request_recorded', $6)`,
            [
              id,
              environment,
              req.user?.id ?? null,
              actorName,
              parsed.data.requestType,
              `[${parsed.data.status}] ${parsed.data.reason}`,
            ],
          );

          await client.query(
            `INSERT INTO platform_audit_logs
               (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
             VALUES ($1, 'prospect.privacy_request_recorded', NULL, NULL, $2, $3::json, 'success')`,
            [
              req.user?.id ?? null,
              parsed.data.reason,
              JSON.stringify({
                inquiryId: id,
                privacyRequestId: created.id,
                environment,
                requestType: parsed.data.requestType,
                status: parsed.data.status,
              }),
            ],
          );

          await client.query("COMMIT");
          return res.status(201).json({ privacyRequest: created });
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch {
        return res.status(500).json({ message: "Unable to record privacy request." });
      }
    },
  );

  // Canonical Platform Owner: Update prospect privacy request status (Phase 6G.12F.5 Part B.2 & B.3)
  // Requires canonical Platform Owner + CSRF + fresh sign-in. Never auto-executes permanent deletion.
  app.patch(
    "/api/platform-admin/inquiries/:id/privacy-requests/:requestId",
    requirePlatformOwner,
    platformCsrf,
    requireRecentSignIn,
    async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        if (!(await hasProspectPrivacySchema())) {
          return res.status(503).json({
            code: "privacy_schema_migration_required",
            message: "Prospect privacy schema migration (0013) has not been applied in this database.",
          });
        }
        const environment = resolveInquiryEnvironment();
        const id = Number(req.params.id);
        const requestId = Number(req.params.requestId);
        if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(requestId) || requestId <= 0) {
          return res.status(400).json({ message: "Invalid inquiry or privacy request ID." });
        }
        const ALLOWED_CORRECTION_FIELDS = [
          "first_name",
          "last_name",
          "business_email",
          "company_name",
          "job_title",
          "company_website",
          "tenant_count_label",
          "interested_plan_id",
          "preferred_interval",
          "requirements",
        ] as const;
        const fulfillmentEvidenceSchema = z
          .object({
            verificationMethod: z.enum([
              "email_reply_verified",
              "owner_direct_verification",
              "authenticated_admin_review",
            ]).optional(),
            deliveryChannel: z.enum(["verified_email", "secure_export", "direct_owner_response"]).optional(),
            correctedFields: z.array(z.enum(ALLOWED_CORRECTION_FIELDS)).min(1).max(10).optional(),
            manualFulfillmentVerified: z.boolean().optional(),
            manualReferenceId: z.string().trim().regex(/^[A-Za-z0-9._-]{4,80}$/, "Manual reference ID must be 4–80 alphanumeric, dot, dash, or underscore characters.").optional(),
          })
          .strict();
        const schema = z
          .object({
            status: z.enum(PRIVACY_REQUEST_STATUSES),
            reason: z.string().trim().min(5, "Provide a privacy-minimized reason (at least 5 characters).").max(500),
            confirmCorrectionsCompleted: z.boolean().optional(),
            confirmDeliveryCompleted: z.boolean().optional(),
            confirmManualFulfillment: z.boolean().optional(),
            fulfillmentEvidence: fulfillmentEvidenceSchema.optional(),
          })
          .strict();
        const parsed = schema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid privacy request update." });
        }

        const reopenedCol = (await getConsentLifecycleReady()) ? "i.inquiry_reopened_at," : "";
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await lockInquiryActions(client, environment, id);
          const { rows: [existing] } = await client.query(
            `SELECT r.id, r.inquiry_id, r.environment, r.request_type, r.status, r.requested_at, r.completed_at, r.created_at, r.reason,
                    i.inquiry_type, i.status AS inquiry_status, i.qualification_status, i.business_email,
                    i.marketing_consent, i.marketing_consent_withdrawn_at,
                    i.inquiry_withdrawn_at, i.inquiry_withdrawal_effective_at, ${reopenedCol}
                    i.inquiry_withdrawn_by_user_id, i.inquiry_withdrawal_verification_method
               FROM prospect_privacy_requests r
               JOIN sales_inquiries i ON i.id = r.inquiry_id AND i.environment = r.environment
              WHERE r.id = $1 AND r.inquiry_id = $2 AND r.environment = $3
                FOR UPDATE OF r`,
            [requestId, id, environment],
          );
          if (!existing) {
            await client.query("ROLLBACK");
            return res.status(404).json({ code: "privacy_request_not_found", message: "Privacy request not found in this environment." });
          }

          const review = (await listReviews(client, environment, id)).find((r) => r.requestId === requestId);
          if (review && (review.resolved || parsed.data.status === "completed" || parsed.data.status === "declined")) {
            await client.query("ROLLBACK");
            return res.status(409).json(review.resolved
              ? { code: "review_closed", message: "This earlier-address review is resolved and cannot be changed." }
              : { code: "review_resolution_required", message: "Resolve this review by verifying the earlier address. It cannot be completed or declined here." });
          }

          let verifiedEvidence: Record<string, unknown> | null = null;
          if (parsed.data.status === "completed") {
            const ev = parsed.data.fulfillmentEvidence;
            if (existing.request_type === "marketing_withdrawal") {
              const status = await getMarketingSuppressionStatus(client, environment, existing.business_email);
              if (!status.verified) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                  code: "fulfillment_precondition_unmet",
                  message: "Cannot mark marketing withdrawal completed until active cross-inquiry marketing suppression is recorded for this email in this environment.",
                });
              }
              verifiedEvidence = {
                verifiedType: "marketing_withdrawal",
                suppressionRecordId: status.suppressionRecordId,
                suppressedAt: status.suppressedAt,
                emailHashPrefix: status.emailHashPrefix,
                verificationMethod: ev?.verificationMethod ?? "authenticated_admin_review",
              };
            } else if (existing.request_type === "inquiry_withdrawal") {
              // Sales outcomes (lost / withdrawn stage) are NOT privacy withdrawal evidence.
              // Evidence from before a reopen cannot satisfy a request.
              if (!isInquiryCurrentlyWithdrawn(existing)) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                  code: "fulfillment_precondition_unmet",
                  message: "Cannot mark inquiry withdrawal completed until explicit inquiry withdrawal evidence is recorded. A lost or withdrawn sales outcome does not count.",
                });
              }
              verifiedEvidence = {
                verifiedType: "inquiry_withdrawal",
                inquiryWithdrawnAt: existing.inquiry_withdrawn_at,
                effectiveAt: existing.inquiry_withdrawal_effective_at,
                recordedByUserId: existing.inquiry_withdrawn_by_user_id,
                verificationMethod: existing.inquiry_withdrawal_verification_method,
              };
            } else if (existing.request_type === "correction") {
              if (!ev?.correctedFields?.length || !ev?.verificationMethod || parsed.data.confirmCorrectionsCompleted !== true) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                  code: "fulfillment_evidence_required",
                  message: "Completing a correction request requires a verification method, at least one corrected field name (never personal values), and confirmation that the corrections were completed.",
                });
              }
              verifiedEvidence = {
                verifiedType: "correction",
                correctedFields: [...new Set(ev.correctedFields)],
                verificationMethod: ev.verificationMethod,
              };
            } else if (existing.request_type === "access") {
              if (!ev?.deliveryChannel || !ev?.verificationMethod || parsed.data.confirmDeliveryCompleted !== true) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                  code: "fulfillment_evidence_required",
                  message: "Completing an access request requires a verification method, delivery channel, and confirmation that delivery was completed.",
                });
              }
              verifiedEvidence = {
                verifiedType: "access",
                deliveryChannel: ev.deliveryChannel,
                verificationMethod: ev.verificationMethod,
              };
            } else if (existing.request_type === "personal_data_deletion") {
              if (
                parsed.data.confirmManualFulfillment !== true ||
                ev?.manualFulfillmentVerified !== true ||
                !ev?.manualReferenceId ||
                !ev?.verificationMethod
              ) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                  code: "erasure_not_implemented_manual_verification_required",
                  message: "Automated personal data deletion is not yet implemented. Completing a deletion request requires explicit canonical Platform Owner attestation of an independently verified manual fulfillment (confirmManualFulfillment, manualFulfillmentVerified, manualReferenceId, and verificationMethod).",
                });
              }
              verifiedEvidence = {
                verifiedType: "personal_data_deletion",
                manualFulfillmentVerified: true,
                manualReferenceId: ev.manualReferenceId,
                verificationMethod: ev.verificationMethod,
              };
            }
          }

          const actorName = req.user?.name ?? req.user?.email ?? "Platform Owner";
          if (parsed.data.status === "completed" && isWithdrawalRequestType(existing.request_type)) {
            // A withdrawal is not finished while an earlier address of this inquiry is unresolved, including one
            // replaced after the request was made.
            const open = reopenedCol
              ? await openPreviousAddressReviews(client, {
                  environment, inquiryId: id, actor: { id: req.user?.id ?? null, name: actorName }, since: existing.created_at,
                })
              : [];
            if (open.length) {
              await client.query("COMMIT");
              return res.status(409).json({
                code: "previous_address_unresolved",
                message: "Not completed: an earlier email address of this inquiry is still unresolved. Resolve its review first.",
              });
            }
          }
          const { rows: [updated] } = await client.query(
            `UPDATE prospect_privacy_requests
                SET status = $4,
                    completed_at = CASE WHEN $4 = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END,
                    actor_user_id = $5,
                    actor_name = $6,
                    reason = $7,
                    fulfillment_evidence = CASE WHEN $4 = 'completed' THEN $8::jsonb ELSE NULL END,
                    updated_at = now()
              WHERE id = $1 AND inquiry_id = $2 AND environment = $3
              RETURNING id, inquiry_id, environment, request_type, status, requested_at,
                        completed_at, actor_user_id, actor_name, reason, fulfillment_evidence,
                        created_at, updated_at`,
            [
              requestId,
              id,
              environment,
              parsed.data.status,
              req.user?.id ?? null,
              actorName,
              // A review keeps the text that says what is unresolved; the administrator's reason is in the audit.
              review ? existing.reason : parsed.data.reason,
              verifiedEvidence ? JSON.stringify(verifiedEvidence) : null,
            ],
          );

          await client.query(
            `INSERT INTO sales_inquiry_audit
               (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
             VALUES ($1, $2, $3, $4, $5, 'privacy_request_updated', $6)`,
            [
              id,
              environment,
              req.user?.id ?? null,
              actorName,
              `${existing.request_type}:${existing.status}`,
              `${existing.request_type} → ${parsed.data.status}: ${parsed.data.reason}`,
            ],
          );

          await client.query(
            `INSERT INTO platform_audit_logs
               (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
             VALUES ($1, 'prospect.privacy_request_updated', NULL, NULL, $2, $3::json, 'success')`,
            [
              req.user?.id ?? null,
              parsed.data.reason,
              JSON.stringify({
                inquiryId: id,
                privacyRequestId: requestId,
                environment,
                requestType: existing.request_type,
                previousStatus: existing.status,
                newStatus: parsed.data.status,
                fulfillmentEvidence: verifiedEvidence,
              }),
            ],
          );

          await client.query("COMMIT");
          return res.status(200).json({ privacyRequest: updated });
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch {
        return res.status(500).json({ message: "Unable to update privacy request." });
      }
    },
  );
}
