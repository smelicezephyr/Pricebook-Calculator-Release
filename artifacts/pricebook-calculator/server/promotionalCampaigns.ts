import type { Express } from "express";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { requireSuperAdmin } from "./platformSecurity";
import {
  COMMERCIAL_PLAN_CATALOG,
  FOUNDING_CAMPAIGN_KEY,
  FOUNDING_MAX_QUALIFYING_ORGS,
  computeFoundingPlanPricing,
  type ActivePlanId,
} from "@shared/billing";

/**
 * Resolves the authoritative maximum qualifying organization cap for a campaign.
 * For the Founding Customer campaign, enforces the revised FOUNDING_MAX_QUALIFYING_ORGS (25)
 * ceiling even before persisted database rows are reconciled.
 */
export function resolveEffectiveCampaignMaxOrgs(
  campaignKey: string,
  persistedMaxOrgs: number | null | undefined,
): number {
  const numeric = persistedMaxOrgs === null || persistedMaxOrgs === undefined ? NaN : Number(persistedMaxOrgs);
  const hasValidPersisted = Number.isFinite(numeric) && numeric >= 0;
  if (campaignKey === FOUNDING_CAMPAIGN_KEY) {
    return hasValidPersisted ? Math.min(numeric, FOUNDING_MAX_QUALIFYING_ORGS) : FOUNDING_MAX_QUALIFYING_ORGS;
  }
  return hasValidPersisted ? numeric : FOUNDING_MAX_QUALIFYING_ORGS;
}

export const CAMPAIGN_LIFECYCLE_STATES = [
  "draft",
  "approved",
  "scheduled",
  "active",
  "paused",
  "closed",
  "archived",
] as const;

export const ENROLLMENT_STATES = [
  "invited",
  "reserved",
  "checkout_pending",
  "redeemed",
  "expired",
  "canceled",
  "reconciliation_required",
] as const;

export type EnrollmentState = (typeof ENROLLMENT_STATES)[number];

const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function sha256(val: string): string {
  return createHash("sha256").update(val).digest("hex");
}

/**
 * Atomically reserves a founding membership slot for a unique qualifying organization.
 * Enforces:
 * - Campaign max_qualifying_orgs (25 for Founding Customer) across 'reserved', 'checkout_pending', 'redeemed', and 'reconciliation_required'.
 * - Unique organization enrollment per campaign (prevents multiple users in one org or repeat cancellations from taking a 2nd slot).
 * - Never grants a second founding discount to an organization that already redeemed or canceled a redeemed membership.
 */
export async function reserveFoundingMembership(params: {
  campaignKey?: string;
  organizationKey: string;
  workspaceId?: number | null;
  inquiryId?: number | null;
  planId: ActivePlanId;
  billingInterval: "monthly" | "annual";
  additionalTenants?: number;
  now?: Date;
  reservationTtlMs?: number;
}): Promise<{
  reserved: boolean;
  enrollmentId?: number;
  campaignVersionId?: number;
  reason?: string;
  code?: string;
  remainingCapacity: number;
  pricing?: ReturnType<typeof computeFoundingPlanPricing>;
}> {
  const campaignKey = params.campaignKey ?? FOUNDING_CAMPAIGN_KEY;
  const now = params.now ?? new Date();
  const ttlMs = params.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
  const orgKey = params.organizationKey.trim().toLowerCase();

  if (!["starter", "growth", "pro"].includes(params.planId)) {
    return {
      reserved: false,
      code: "plan_ineligible",
      reason: `Plan '${params.planId}' is excluded from the Founding Customer Program (eligible: Starter, Growth, Pro base subscriptions).`,
      remainingCapacity: 0,
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`promo-campaign:${campaignKey}`]);

    const { rows: [campaign] } = await client.query(
      `SELECT * FROM promotional_campaigns WHERE campaign_key = $1`,
      [campaignKey],
    );
    if (!campaign) {
      await client.query("ROLLBACK");
      return { reserved: false, code: "campaign_not_found", reason: "Promotional campaign not found.", remainingCapacity: 0 };
    }

    // Expire stale non-checkout reservations automatically before counting capacity.
    // Never release 'checkout_pending' or 'reconciliation_required' without authoritative provider verification.
    await client.query(
      `UPDATE promotional_enrollments
       SET state = 'expired', updated_at = $2
       WHERE campaign_id = $1 AND state = 'reserved' AND reservation_expires_at IS NOT NULL AND reservation_expires_at <= $2`,
      [campaign.id, now],
    );

    const { rows: [version] } = await client.query(
      `SELECT * FROM promotional_campaign_versions
       WHERE campaign_id = $1 AND state = 'approved'
       ORDER BY version_number DESC LIMIT 1`,
      [campaign.id],
    );
    if (!version) {
      await client.query("ROLLBACK");
      return { reserved: false, code: "no_approved_version", reason: "No approved campaign version exists.", remainingCapacity: 0 };
    }

    const { rows: [cntRow] } = await client.query(
      `SELECT COUNT(*)::int AS used
       FROM promotional_enrollments
       WHERE campaign_id = $1
         AND state IN ('reserved', 'checkout_pending', 'redeemed', 'reconciliation_required')`,
      [campaign.id],
    );
    const used = Number(cntRow?.used ?? 0);
    const effectiveMaxOrgs = resolveEffectiveCampaignMaxOrgs(campaign.campaign_key, campaign.max_qualifying_orgs);
    const remaining = Math.max(0, effectiveMaxOrgs - used);

    // Check existing enrollment for this organization
    const { rows: [existing] } = await client.query(
      `SELECT * FROM promotional_enrollments WHERE campaign_id = $1 AND organization_key = $2`,
      [campaign.id, orgKey],
    );
    if (existing) {
      if (existing.state === "redeemed") {
        await client.query("ROLLBACK");
        return {
          reserved: false,
          code: "already_redeemed",
          reason: "This organization has already redeemed a Founding Customer membership.",
          remainingCapacity: remaining,
        };
      }
      if (existing.state === "canceled" && existing.promo_starts_at) {
        await client.query("ROLLBACK");
        return {
          reserved: false,
          code: "prior_redemption_not_recyclable",
          reason: "A previously redeemed Founding Customer membership cannot be automatically recycled after cancellation.",
          remainingCapacity: remaining,
        };
      }
      if (existing.state === "reserved" || existing.state === "checkout_pending") {
        await client.query("ROLLBACK");
        return {
          reserved: false,
          code: "duplicate_active_reservation",
          reason: "This organization already has an active Founding Customer reservation or pending Checkout.",
          remainingCapacity: remaining,
        };
      }
    }

    if (remaining <= 0) {
      await client.query("ROLLBACK");
      return {
        reserved: false,
        code: "campaign_capacity_exhausted",
        reason: `All ${effectiveMaxOrgs} Founding Customer memberships are currently claimed or reserved.`,
        remainingCapacity: 0,
      };
    }

    const tier = COMMERCIAL_PLAN_CATALOG[params.planId];
    const pricing = computeFoundingPlanPricing(
      tier,
      params.planId === "pro" ? (params.additionalTenants ?? 0) : 0,
      Number(version.discount_percent),
      Number(version.duration_months),
    );
    const standardAmountCents = params.billingInterval === "annual" ? pricing.standardAnnualTotalCents : pricing.standardMonthlyTotalCents;
    const netAmountCents = params.billingInterval === "annual" ? pricing.foundingAnnualTotalCents : pricing.foundingMonthlyTotalCents;
    const discountAmountCents = (standardAmountCents ?? 0) - (netAmountCents ?? 0);
    const reservationExpiresAt = new Date(now.getTime() + ttlMs);

    let enrollmentId: number;
    if (existing) {
      const { rows: [upd] } = await client.query(
        `UPDATE promotional_enrollments
         SET campaign_version_id = $2, workspace_id = COALESCE($3, workspace_id), inquiry_id = COALESCE($4, inquiry_id),
             state = 'reserved', plan_id = $5, billing_interval = $6, additional_tenants = $7,
             reservation_expires_at = $8, standard_amount_cents = $9, discount_amount_cents = $10,
             net_amount_cents = $11, updated_at = $12
         WHERE id = $1 RETURNING id`,
        [
          existing.id, version.id, params.workspaceId ?? null, params.inquiryId ?? null,
          params.planId, params.billingInterval, params.additionalTenants ?? 0,
          reservationExpiresAt, standardAmountCents, discountAmountCents, netAmountCents, now,
        ],
      );
      enrollmentId = upd.id;
    } else {
      const { rows: [ins] } = await client.query(
        `INSERT INTO promotional_enrollments (
           campaign_id, campaign_version_id, organization_key, workspace_id, inquiry_id,
           state, plan_id, billing_interval, additional_tenants, reservation_expires_at,
           standard_amount_cents, discount_amount_cents, net_amount_cents, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, 'reserved', $6, $7, $8, $9, $10, $11, $12, $13, $13)
         RETURNING id`,
        [
          campaign.id, version.id, orgKey, params.workspaceId ?? null, params.inquiryId ?? null,
          params.planId, params.billingInterval, params.additionalTenants ?? 0, reservationExpiresAt,
          standardAmountCents, discountAmountCents, netAmountCents, now,
        ],
      );
      enrollmentId = ins.id;
    }

    await client.query(
      `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, enrollment_id, action, details)
       VALUES ($1, $2, $3, 'enrollment_reserved', $4::jsonb)`,
      [campaign.id, version.id, enrollmentId, JSON.stringify({ planId: params.planId, billingInterval: params.billingInterval, additionalTenants: params.additionalTenants ?? 0 })],
    );

    await client.query("COMMIT");
    return {
      reserved: true,
      enrollmentId,
      campaignVersionId: version.id,
      remainingCapacity: Math.max(0, remaining - 1),
      pricing,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Idempotently converts a verified paid subscription fulfillment into a 'redeemed' founding membership,
 * locking immutable promotional start/expiration timestamps (12 months from initial paid start).
 * Replayed webhooks NEVER reset promo_starts_at or promo_expires_at.
 */
export async function redeemFoundingMembership(params: {
  enrollmentId: number;
  stripeSubscriptionId: string;
  stripeCheckoutSessionId?: string | null;
  paidStartAt?: Date;
}): Promise<{ redeemed: boolean; alreadyRedeemed: boolean; promoStartsAt: Date; promoExpiresAt: Date }> {
  const paidStart = params.paidStartAt ?? new Date();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [row] } = await client.query(
      `SELECT e.*, v.duration_months
       FROM promotional_enrollments e
       JOIN promotional_campaign_versions v ON v.id = e.campaign_version_id
       WHERE e.id = $1 FOR UPDATE`,
      [params.enrollmentId],
    );
    if (!row) throw new Error("Promotional enrollment not found.");

    if (row.state === "redeemed" && row.promo_starts_at && row.promo_expires_at) {
      await client.query("COMMIT");
      return {
        redeemed: true,
        alreadyRedeemed: true,
        promoStartsAt: new Date(row.promo_starts_at),
        promoExpiresAt: new Date(row.promo_expires_at),
      };
    }

    const promoExpiresAt = new Date(paidStart);
    promoExpiresAt.setUTCMonth(promoExpiresAt.getUTCMonth() + Number(row.duration_months || 12));

    await client.query(
      `UPDATE promotional_enrollments
       SET state = 'redeemed',
           stripe_subscription_id = $2,
           stripe_checkout_session_id = COALESCE($3, stripe_checkout_session_id),
           promo_starts_at = $4,
           promo_expires_at = $5,
           updated_at = now()
       WHERE id = $1`,
      [params.enrollmentId, params.stripeSubscriptionId, params.stripeCheckoutSessionId ?? null, paidStart, promoExpiresAt],
    );

    await client.query(
      `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, enrollment_id, action, details)
       VALUES ($1, $2, $3, 'enrollment_redeemed', $4::jsonb)`,
      [row.campaign_id, row.campaign_version_id, row.id, JSON.stringify({ stripeSubscriptionId: params.stripeSubscriptionId, promoExpiresAt: promoExpiresAt.toISOString() })],
    );

    await client.query("COMMIT");
    return { redeemed: true, alreadyRedeemed: false, promoStartsAt: paidStart, promoExpiresAt };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Evaluates whether a renewal or subscription change date falls inside the original 12-month promotional window.
 * Never restarts or extends the original promotional expiration window.
 */
export function evaluatePromotionalWindow(params: {
  promoStartsAt: Date;
  promoExpiresAt: Date;
  billingInterval: "monthly" | "annual";
  invoiceDate: Date;
  isSubscriptionChange?: boolean;
}): {
  discountActive: boolean;
  preservesOriginalExpiration: true;
  nextStandardRenewalApplies: boolean;
  reason: string;
} {
  const active = params.invoiceDate.getTime() >= params.promoStartsAt.getTime() && params.invoiceDate.getTime() < params.promoExpiresAt.getTime();
  return {
    discountActive: active,
    preservesOriginalExpiration: true,
    nextStandardRenewalApplies: !active,
    reason: active
      ? params.isSubscriptionChange
        ? "Subscription change retains the original promotional expiration date without resetting the 12-month window."
        : "Invoice falls within the original 12-month Founding Customer promotional window."
      : "Original 12-month Founding Customer promotional window has ended; standard subscription pricing applies.",
  };
}

/**
 * Generates a cryptographically secure, expiring, single-use invitation hash for a qualified waitlist inquiry.
 * Never logs raw tokens in audit records and never sends external emails.
 */
export async function prepareScopedFoundingInvitation(params: {
  inquiryId: number;
  organizationKey: string;
  actorUserId: number | null;
  actorName: string;
}): Promise<{ enrollmentId: number; expiresAt: Date; tokenPreview: string; deliveryMode: "suppressed" }> {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + DEFAULT_INVITATION_TTL_MS);

  const { rows: [campaign] } = await pool.query(`SELECT id FROM promotional_campaigns WHERE campaign_key = $1`, [FOUNDING_CAMPAIGN_KEY]);
  if (!campaign) throw new Error("Founding campaign not initialized.");
  const { rows: [version] } = await pool.query(
    `SELECT id FROM promotional_campaign_versions WHERE campaign_id = $1 AND state = 'approved' ORDER BY version_number DESC LIMIT 1`,
    [campaign.id],
  );
  if (!version) throw new Error("No approved campaign version.");

  const { rows: [enr] } = await pool.query(
    `INSERT INTO promotional_enrollments (
       campaign_id, campaign_version_id, organization_key, inquiry_id,
       state, invitation_token_hash, invitation_expires_at
     )
     VALUES ($1, $2, $3, $4, 'invited', $5, $6)
     ON CONFLICT (campaign_id, organization_key)
     DO UPDATE SET
       invitation_token_hash = CASE WHEN promotional_enrollments.state IN ('invited', 'expired') THEN EXCLUDED.invitation_token_hash ELSE promotional_enrollments.invitation_token_hash END,
       invitation_expires_at = CASE WHEN promotional_enrollments.state IN ('invited', 'expired') THEN EXCLUDED.invitation_expires_at ELSE promotional_enrollments.invitation_expires_at END,
       updated_at = now()
     RETURNING id`,
    [campaign.id, version.id, params.organizationKey.trim().toLowerCase(), params.inquiryId, tokenHash, expiresAt],
  );

  // Never log rawToken in audit log!
  await pool.query(
    `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, enrollment_id, actor_user_id, actor_name, action, details)
     VALUES ($1, $2, $3, $4, $5, 'invitation_prepared', $6::jsonb)`,
    [campaign.id, version.id, enr.id, params.actorUserId, params.actorName, JSON.stringify({ inquiryId: params.inquiryId, expiresAt: expiresAt.toISOString(), deliveryMode: "suppressed" })],
  );

  return {
    enrollmentId: enr.id,
    expiresAt,
    tokenPreview: `${rawToken.slice(0, 6)}…(redacted)`,
    deliveryMode: "suppressed",
  };
}

/**
 * Pure, deterministic, auditable promotional billing interval transition preview (Sections 14 & 15).
 * Allocation method: exact_calendar_day_ratio = remainingPromoDays / newBillingPeriodDays (base subscription only).
 * Never restarts or extends the original 12-month promotional window.
 * Provider execution remains safely gated until Stripe subscription schedule / invoice-item proration is verified.
 */
export function computePromotionalIntervalTransitionPreview(params: {
  planId: "starter" | "growth" | "pro";
  currentInterval: "monthly" | "annual";
  requestedInterval: "monthly" | "annual";
  additionalTenants?: number;
  promoStartsAt: Date;
  promoExpiresAt: Date;
  transitionDate: Date;
  discountPercent?: number;
  existingPaidCreditCents?: number;
}) {
  const discountPct = params.discountPercent ?? 25;
  const extraTenants = params.planId === "pro" ? Math.max(0, Math.floor(params.additionalTenants ?? 0)) : 0;
  const tier = COMMERCIAL_PLAN_CATALOG[params.planId];
  const stdAnnualBaseCents = tier.annualBaseCents!;
  const stdMonthlyBaseCents = tier.monthlyBaseCents!;
  const extraAnnualCents = extraTenants * (tier.additionalTenantAnnualCents ?? 0);
  const extraMonthlyCents = extraTenants * (tier.additionalTenantMonthlyCents ?? 0);

  const msPerDay = 86_400_000;
  const remainingMs = Math.max(0, params.promoExpiresAt.getTime() - params.transitionDate.getTime());
  const remainingPromoDays = Math.floor(remainingMs / msPerDay);
  const newPeriodDays = params.requestedInterval === "annual" ? 365 : 30;
  const eligibleRatio = remainingPromoDays > 0 ? Math.min(1, remainingPromoDays / newPeriodDays) : 0;

  const currentBaseCents = params.currentInterval === "annual" ? stdAnnualBaseCents : stdMonthlyBaseCents;
  const currentAddOnCents = params.currentInterval === "annual" ? extraAnnualCents : extraMonthlyCents;
  const requestedBaseCents = params.requestedInterval === "annual" ? stdAnnualBaseCents : stdMonthlyBaseCents;
  const requestedAddOnCents = params.requestedInterval === "annual" ? extraAnnualCents : extraMonthlyCents;

  // Prorated promotional discount applies EXCLUSIVELY to the portion of eligible base coverage inside remaining promo window
  const fullDiscountCents = Math.round((requestedBaseCents * discountPct) / 100);
  const applicablePromotionalAdjustmentCents = Math.round(fullDiscountCents * eligibleRatio);
  const existingPaidCreditCents = Math.max(0, Math.round(params.existingPaidCreditCents ?? 0));
  const netBeforeTaxCents = Math.max(0, requestedBaseCents + requestedAddOnCents - applicablePromotionalAdjustmentCents - existingPaidCreditCents);

  const nextRenewalDate = new Date(params.transitionDate);
  if (params.requestedInterval === "annual") {
    nextRenewalDate.setUTCFullYear(nextRenewalDate.getUTCFullYear() + 1);
  } else {
    nextRenewalDate.setUTCMonth(nextRenewalDate.getUTCMonth() + 1);
  }

  return {
    allocationMethod: "exact_calendar_day_ratio" as const,
    originalPromoStartsAt: params.promoStartsAt.toISOString(),
    originalPromoExpiresAt: params.promoExpiresAt.toISOString(),
    transitionDate: params.transitionDate.toISOString(),
    remainingPromoDays,
    newPeriodDays,
    eligibleCoverageRatio: Number(eligibleRatio.toFixed(6)),
    currentInterval: params.currentInterval,
    requestedInterval: params.requestedInterval,
    currentSubscriptionTotalCents: currentBaseCents + currentAddOnCents,
    requestedSubscriptionStandardTotalCents: requestedBaseCents + requestedAddOnCents,
    eligibleBaseChargeCents: requestedBaseCents,
    ineligibleAddOnChargeCents: requestedAddOnCents,
    existingPaidCreditCents,
    applicablePromotionalAdjustmentCents,
    estimatedAmountDueBeforeTaxCents: netBeforeTaxCents,
    taxNote: "Applicable taxes are calculated authoritatively by Stripe at invoice time.",
    nextRenewalDate: nextRenewalDate.toISOString(),
    futureStandardRenewalPriceCents: requestedBaseCents + requestedAddOnCents,
    preservesOriginalExpiration: true,
    restartsPromotionalPeriod: false,
    providerExecutionBlocked: params.currentInterval !== params.requestedInterval,
    providerBlockReason:
      params.currentInterval === "monthly" && params.requestedInterval === "annual"
        ? "Stripe repeating coupons discount the entire annual invoice (25% off full year) rather than prorating only remaining promo days. Provider execution remains gated pending an approved Stripe Subscription Schedule / Invoice Item adjustment."
        : params.currentInterval === "annual" && params.requestedInterval === "monthly"
          ? "Annual-to-monthly transition requires verified handling of unused annual paid coverage without silent credits/refunds. Provider execution remains gated pending explicit refund/credit policy."
          : null,
  };
}

/**
 * Platform Admin manual Founding Customer reinstatement review (Sections 12 & 13).
 * Preserves original membership, campaign version, start/expiration timestamps, and 25-org cap.
 * Rejects expired memberships and flags Stripe max_redemptions=50 provider conflict safely.
 */
export async function reviewFoundingReinstatement(params: {
  enrollmentId: number;
  actorUserId: number | null;
  actorName: string;
  reason: string;
  now?: Date;
}): Promise<{
  approvedForAdminReview: boolean;
  executionStatus: "approved_pending_provider_mechanism" | "rejected";
  code?: string;
  message: string;
  providerRedemptionConflict: boolean;
  originalPromoStartsAt?: string;
  originalPromoExpiresAt?: string;
  remainingDays?: number;
}> {
  const now = params.now ?? new Date();
  if (!params.reason || params.reason.trim().length < 10) {
    return {
      approvedForAdminReview: false,
      executionStatus: "rejected",
      code: "reason_required",
      message: "An explicit administrative reason (at least 10 characters) is required for reinstatement.",
      providerRedemptionConflict: false,
    };
  }

  const { rows: [enr] } = await pool.query(
    `SELECT e.*, pm.stripe_coupon_id
     FROM promotional_enrollments e
     LEFT JOIN promotional_provider_mappings pm ON pm.campaign_version_id = e.campaign_version_id AND pm.pricing_mode = 'test'
     WHERE e.id = $1`,
    [params.enrollmentId],
  );
  if (!enr) {
    return {
      approvedForAdminReview: false,
      executionStatus: "rejected",
      code: "enrollment_not_found",
      message: "Original founding enrollment not found.",
      providerRedemptionConflict: false,
    };
  }
  if (!enr.promo_starts_at || !enr.promo_expires_at) {
    return {
      approvedForAdminReview: false,
      executionStatus: "rejected",
      code: "never_redeemed",
      message: "Only a previously redeemed founding membership can be reinstated.",
      providerRedemptionConflict: false,
    };
  }
  if (enr.state === "redeemed") {
    return {
      approvedForAdminReview: false,
      executionStatus: "rejected",
      code: "already_active",
      message: "This organization already has an active founding membership; duplicate benefits are prevented.",
      providerRedemptionConflict: false,
    };
  }

  const startsAt = new Date(enr.promo_starts_at);
  const expiresAt = new Date(enr.promo_expires_at);
  if (now.getTime() >= expiresAt.getTime()) {
    return {
      approvedForAdminReview: false,
      executionStatus: "rejected",
      code: "promotional_period_expired",
      message: "Original 12-month promotional period has already expired and cannot be reinstated or extended.",
      providerRedemptionConflict: false,
      originalPromoStartsAt: startsAt.toISOString(),
      originalPromoExpiresAt: expiresAt.toISOString(),
      remainingDays: 0,
    };
  }

  const remainingDays = Math.max(1, Math.floor((expiresAt.getTime() - now.getTime()) / 86_400_000));
  // Stripe's max_redemptions=50 coupon increments times_redeemed on every new subscription attachment.
  // Re-attaching qoAuQ1Jm would consume a 2nd provider redemption out of 50!
  const providerRedemptionConflict = Boolean(enr.stripe_coupon_id);

  await pool.query(
    `INSERT INTO promotional_reinstatement_audit (
       enrollment_id, campaign_id, campaign_version_id, actor_user_id, actor_name,
       reason, original_promo_starts_at, original_promo_expires_at,
       provider_redemption_conflict, execution_status, details
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'approved_pending_provider_mechanism', $10::jsonb)`,
    [
      enr.id, enr.campaign_id, enr.campaign_version_id, params.actorUserId, params.actorName,
      params.reason.trim(), startsAt, expiresAt, providerRedemptionConflict,
      JSON.stringify({ remainingDays, stripeCouponId: enr.stripe_coupon_id ?? null }),
    ],
  );

  await pool.query(
    `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, enrollment_id, actor_user_id, actor_name, action, details)
     VALUES ($1, $2, $3, $4, $5, 'reinstatement_reviewed', $6::jsonb)`,
    [
      enr.campaign_id, enr.campaign_version_id, enr.id, params.actorUserId, params.actorName,
      JSON.stringify({ remainingDays, providerRedemptionConflict, originalPromoExpiresAt: expiresAt.toISOString() }),
    ],
  );

  return {
    approvedForAdminReview: true,
    executionStatus: "approved_pending_provider_mechanism",
    providerRedemptionConflict,
    originalPromoStartsAt: startsAt.toISOString(),
    originalPromoExpiresAt: expiresAt.toISOString(),
    remainingDays,
    message: providerRedemptionConflict
      ? `Reinstatement review recorded for remaining ${remainingDays} days through ${expiresAt.toISOString().slice(0, 10)}. Automated Stripe coupon re-application is gated because re-applying coupon ${enr.stripe_coupon_id} (max_redemptions=50) would consume a second provider redemption slot.`
      : `Reinstatement review recorded for remaining ${remainingDays} days through ${expiresAt.toISOString().slice(0, 10)}.`,
  };
}

export function registerPromotionalCampaignRoutes(app: Express) {
  // Platform Super Admin: Full promotional campaign overview, versions, provider mappings, enrollments & test-mode analytics
  app.get("/api/platform-admin/promotions", requireSuperAdmin, async (_req, res) => {
    try {
      const { rows: campaigns } = await pool.query(`SELECT * FROM promotional_campaigns ORDER BY id ASC`);
      const { rows: versions } = await pool.query(`SELECT * FROM promotional_campaign_versions ORDER BY campaign_id ASC, version_number DESC`);
      const { rows: mappings } = await pool.query(`SELECT * FROM promotional_provider_mappings ORDER BY id DESC`);
      const { rows: enrollments } = await pool.query(`SELECT id, campaign_id, campaign_version_id, organization_key, workspace_id, inquiry_id, state, plan_id, billing_interval, additional_tenants, invitation_expires_at, reservation_expires_at, stripe_subscription_id, promo_starts_at, promo_expires_at, standard_amount_cents, discount_amount_cents, net_amount_cents, created_at, updated_at FROM promotional_enrollments ORDER BY created_at DESC LIMIT 200`);
      const { rows: audit } = await pool.query(`SELECT * FROM promotional_audit_log ORDER BY created_at DESC LIMIT 100`);

      const { resolveInquiryEnvironment } = await import("./salesInquiries");
      const currentEnv = resolveInquiryEnvironment();
      const { rows: [waitlistStats] } = await pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE inquiry_type = 'founding_customer')::int AS total_waitlist,
           COUNT(*) FILTER (WHERE inquiry_type = 'founding_customer' AND qualification_status = 'qualified')::int AS qualified_orgs
         FROM sales_inquiries
         WHERE environment = $1`,
        [currentEnv],
      );

      const redeemed = enrollments.filter((e: any) => e.state === "redeemed");
      const pendingReservations = enrollments.filter((e: any) => ["reserved", "checkout_pending", "reconciliation_required"].includes(e.state));
      const invited = enrollments.filter((e: any) => e.state === "invited");
      const primary = campaigns.find((c: any) => c.campaign_key === FOUNDING_CAMPAIGN_KEY) ?? campaigns[0];
      const maxOrgs = resolveEffectiveCampaignMaxOrgs(
        primary?.campaign_key ?? FOUNDING_CAMPAIGN_KEY,
        primary?.max_qualifying_orgs,
      );
      const remainingCapacity = Math.max(0, maxOrgs - redeemed.length - pendingReservations.length);

      const totalWaitlist = Number(waitlistStats?.total_waitlist ?? 0);
      const standardValueCents = redeemed.reduce((s: number, e: any) => s + Number(e.standard_amount_cents ?? 0), 0);
      const discountGrantedCents = redeemed.reduce((s: number, e: any) => s + Number(e.discount_amount_cents ?? 0), 0);
      const netContractedCents = redeemed.reduce((s: number, e: any) => s + Number(e.net_amount_cents ?? 0), 0);

      res.json({
        environmentLabel: "TEST MODE / SANDBOX — Not live commercial revenue",
        campaigns,
        versions,
        mappings,
        enrollments,
        audit,
        analytics: {
          totalWaitlistInquiries: totalWaitlist,
          qualifiedOrganizations: Number(waitlistStats?.qualified_orgs ?? 0),
          invitedOrganizations: invited.length,
          pendingReservations: pendingReservations.length,
          redeemedMemberships: redeemed.length,
          maxQualifyingOrgs: maxOrgs,
          remainingCapacity,
          waitlistToPaidConversionPct: totalWaitlist > 0 ? Number(((redeemed.length / totalWaitlist) * 100).toFixed(2)) : 0,
          byInterval: {
            monthly: redeemed.filter((e: any) => e.billing_interval === "monthly").length,
            annual: redeemed.filter((e: any) => e.billing_interval === "annual").length,
          },
          byPlan: {
            starter: redeemed.filter((e: any) => e.plan_id === "starter").length,
            growth: redeemed.filter((e: any) => e.plan_id === "growth").length,
            pro: redeemed.filter((e: any) => e.plan_id === "pro").length,
          },
          standardSubscriptionValueCents: standardValueCents,
          promotionalDiscountsGrantedCents: discountGrantedCents,
          contractedNetValueCents: netContractedCents,
          actualCollectedRevenueCents: 0, // Explicitly separated from contracted & sandbox figures
          oneTimeOnboardingRevenueCents: 0,
          upcomingExpirations: redeemed
            .filter((e: any) => e.promo_expires_at)
            .map((e: any) => ({ enrollmentId: e.id, organizationKey: e.organization_key, planId: e.plan_id, promoExpiresAt: e.promo_expires_at })),
        },
      });
    } catch (err: any) {
      res.status(500).json({ message: "Unable to load promotional campaigns." });
    }
  });

  // Create a new immutable draft campaign version (never alters previously redeemed versions)
  app.post("/api/platform-admin/promotions/versions", requireSuperAdmin, async (req, res) => {
    try {
      const schema = z.object({
        campaignId: z.number().int().positive(),
        discountPercent: z.number().int().min(1).max(75),
        durationMonths: z.number().int().min(1).max(36),
        eligiblePlanIds: z.array(z.enum(["starter", "growth", "pro"])).min(1),
        eligibleIntervals: z.array(z.enum(["monthly", "annual"])).min(1),
        allowAnnualStacking: z.boolean().default(true),
        enrollmentDeadline: z.string().datetime().nullable().optional(),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid campaign version." });

      const { rows: [maxRow] } = await pool.query(
        `SELECT COALESCE(MAX(version_number), 0)::int AS max_v FROM promotional_campaign_versions WHERE campaign_id = $1`,
        [parsed.data.campaignId],
      );
      const nextVersion = Number(maxRow?.max_v ?? 0) + 1;
      const { rows: [created] } = await pool.query(
        `INSERT INTO promotional_campaign_versions (
           campaign_id, version_number, state, discount_percent, duration_months,
           eligible_plan_ids, eligible_intervals, eligible_components, allow_annual_stacking, enrollment_deadline
         )
         VALUES ($1, $2, 'draft', $3, $4, $5::jsonb, $6::jsonb, '["base"]'::jsonb, $7, $8)
         RETURNING *`,
        [
          parsed.data.campaignId, nextVersion, parsed.data.discountPercent, parsed.data.durationMonths,
          JSON.stringify(parsed.data.eligiblePlanIds), JSON.stringify(parsed.data.eligibleIntervals),
          parsed.data.allowAnnualStacking, parsed.data.enrollmentDeadline ?? null,
        ],
      );

      await pool.query(
        `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, actor_user_id, actor_name, action, details)
         VALUES ($1, $2, $3, $4, 'version_draft_created', $5::jsonb)`,
        [parsed.data.campaignId, created.id, req.user?.id ?? null, req.user?.name ?? "Platform Admin", JSON.stringify({ versionNumber: nextVersion, discountPercent: parsed.data.discountPercent, durationMonths: parsed.data.durationMonths })],
      );

      res.status(201).json({ version: created });
    } catch (err: any) {
      res.status(500).json({ message: "Unable to create campaign version." });
    }
  });

  // Update campaign lifecycle or granular visibility/waitlist/redemption flags (production_sync_enabled remains blocked)
  app.patch("/api/platform-admin/promotions/:id/state", requireSuperAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid campaign ID." });
      const schema = z.object({
        lifecycleState: z.enum(CAMPAIGN_LIFECYCLE_STATES).optional(),
        marketingVisible: z.boolean().optional(),
        waitlistEnabled: z.boolean().optional(),
        enrollmentEnabled: z.boolean().optional(),
        redemptionEnabled: z.boolean().optional(),
        productionSyncEnabled: z.boolean().optional(),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid state update." });
      if (parsed.data.productionSyncEnabled === true) {
        return res.status(403).json({ message: "Production promotional synchronization remains disabled until explicit launch approval." });
      }

      const { rows: [existing] } = await pool.query(`SELECT * FROM promotional_campaigns WHERE id = $1`, [id]);
      if (!existing) return res.status(404).json({ message: "Campaign not found." });

      const { rows: [updated] } = await pool.query(
        `UPDATE promotional_campaigns
         SET lifecycle_state = COALESCE($2, lifecycle_state),
             marketing_visible = COALESCE($3, marketing_visible),
             waitlist_enabled = COALESCE($4, waitlist_enabled),
             enrollment_enabled = COALESCE($5, enrollment_enabled),
             redemption_enabled = COALESCE($6, redemption_enabled),
             updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          parsed.data.lifecycleState ?? null,
          parsed.data.marketingVisible ?? null,
          parsed.data.waitlistEnabled ?? null,
          parsed.data.enrollmentEnabled ?? null,
          parsed.data.redemptionEnabled ?? null,
        ],
      );

      await pool.query(
        `INSERT INTO promotional_audit_log (campaign_id, actor_user_id, actor_name, action, details)
         VALUES ($1, $2, $3, 'campaign_state_updated', $4::jsonb)`,
        [id, req.user?.id ?? null, req.user?.name ?? "Platform Admin", JSON.stringify(parsed.data)],
      );

      res.json({ campaign: updated });
    } catch (err: any) {
      res.status(500).json({ message: "Unable to update campaign state." });
    }
  });

  // Prepare a scoped invitation for a qualified Founding Customer waitlist inquiry (delivery suppressed in dev)
  app.post("/api/platform-admin/promotions/invitations", requireSuperAdmin, async (req, res) => {
    try {
      const schema = z.object({
        inquiryId: z.number().int().positive(),
        organizationKey: z.string().trim().min(2).max(160),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid invitation request." });

      const inv = await prepareScopedFoundingInvitation({
        inquiryId: parsed.data.inquiryId,
        organizationKey: parsed.data.organizationKey,
        actorUserId: req.user?.id ?? null,
        actorName: req.user?.name ?? "Platform Admin",
      });
      res.status(201).json(inv);
    } catch (err: any) {
      res.status(500).json({ message: err.message ?? "Unable to prepare invitation." });
    }
  });

  // Platform Admin: Manual Founding Customer reinstatement review (Sections 12 & 13)
  app.post("/api/platform-admin/promotions/enrollments/:id/reinstatement-review", requireSuperAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid enrollment ID." });
      const schema = z.object({ reason: z.string().trim().min(10).max(500) }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Administrative reason (min 10 chars) is required." });

      const result = await reviewFoundingReinstatement({
        enrollmentId: id,
        actorUserId: req.user?.id ?? null,
        actorName: req.user?.name ?? "Platform Admin",
        reason: parsed.data.reason,
      });
      return res.status(result.approvedForAdminReview ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(500).json({ message: err.message ?? "Unable to process reinstatement review." });
    }
  });

  // Platform Admin: Auditable Promotional Billing Interval Change Preview (Sections 14 & 15)
  app.post("/api/platform-admin/promotions/transition-preview", requireSuperAdmin, async (req, res) => {
    try {
      const schema = z.object({
        planId: z.enum(["starter", "growth", "pro"]),
        currentInterval: z.enum(["monthly", "annual"]),
        requestedInterval: z.enum(["monthly", "annual"]),
        additionalTenants: z.number().int().min(0).max(50).optional().default(0),
        promoStartsAt: z.string().datetime(),
        promoExpiresAt: z.string().datetime(),
        transitionDate: z.string().datetime().optional(),
        existingPaidCreditCents: z.number().int().min(0).optional().default(0),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid transition preview request." });

      const preview = computePromotionalIntervalTransitionPreview({
        planId: parsed.data.planId,
        currentInterval: parsed.data.currentInterval,
        requestedInterval: parsed.data.requestedInterval,
        additionalTenants: parsed.data.additionalTenants,
        promoStartsAt: new Date(parsed.data.promoStartsAt),
        promoExpiresAt: new Date(parsed.data.promoExpiresAt),
        transitionDate: parsed.data.transitionDate ? new Date(parsed.data.transitionDate) : new Date(),
        existingPaidCreditCents: parsed.data.existingPaidCreditCents,
      });

      await pool.query(
        `INSERT INTO promotional_transition_previews (plan_id, current_interval, requested_interval, additional_tenants, allocation_method, preview_payload, provider_execution_blocked, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [
          parsed.data.planId, parsed.data.currentInterval, parsed.data.requestedInterval, parsed.data.additionalTenants,
          preview.allocationMethod, JSON.stringify(preview), preview.providerExecutionBlocked, req.user?.id ?? null,
        ],
      );

      res.json(preview);
    } catch (err: any) {
      res.status(500).json({ message: err.message ?? "Unable to compute transition preview." });
    }
  });
}
