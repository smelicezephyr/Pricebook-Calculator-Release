import type { Express } from "express";
import { isTestRecordSql } from "./inquiryGovernance";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { platformCsrf, requirePlatformOwner, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import {
  COMMERCIAL_PLAN_CATALOG,
  FOUNDING_CAMPAIGN_KEY,
  FOUNDING_DISCOUNT_PERCENT,
  FOUNDING_DURATION_MONTHS,
  FOUNDING_MAX_QUALIFYING_ORGS,
  computeFoundingPlanPricing,
  type ActivePlanId,
} from "@shared/billing";

export const APPROVED_FOUNDING_DESCRIPTION =
  "25% off eligible Starter, Growth, and Multi-Location / Pro base subscriptions for the first 12 months. Limited to 25 qualifying customer organizations.";

export type PublicCampaignLifecycleStatus = "pre_launch" | "open" | "paused" | "ended";

export interface PublicFoundingCampaignStatus {
  key: string;
  configured: boolean;
  status: PublicCampaignLifecycleStatus;
  lifecycleState: string | null;
  waitlistOpen: boolean;
  enrollmentOpen: boolean;
  allocationsAvailable: boolean;
  capacityExhausted: boolean;
  discountPercent: number;
  durationMonths: number;
  maxQualifyingOrgs: number;
}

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

const APPROVED_FOUNDING_PLAN_IDS = ["starter", "growth", "pro"] as const;
const APPROVED_FOUNDING_INTERVALS = ["monthly", "annual"] as const;

export interface ProvisionFoundingCampaignParams {
  expectedEnvironment: "development" | "production";
  actualEnvironment: "development" | "production";
  actorUserId: number | null;
  actorName: string;
  reason: string;
  idempotent?: boolean;
  maxQualifyingOrgs?: number;
  discountPercent?: number;
  durationMonths?: number;
  eligiblePlanIds?: readonly string[];
  eligibleIntervals?: readonly string[];
  allowAnnualStacking?: boolean;
}

/**
 * Atomically provisions the approved Founding Customer campaign (`founding-customer-2026`)
 * and its initial approved version 1 inside a single advisory-locked transaction.
 * Never creates Stripe objects, never activates enrollment/redemption, and never modifies launch flags.
 */
export async function provisionFoundingCustomerCampaign(
  params: ProvisionFoundingCampaignParams,
): Promise<{
  provisioned: boolean;
  alreadyProvisioned?: boolean;
  code?: string;
  message: string;
  campaignId?: number;
  versionId?: number;
  auditLogId?: number;
  platformAuditLogId?: number;
}> {
  if (params.expectedEnvironment !== params.actualEnvironment) {
    return {
      provisioned: false,
      code: "environment_mismatch",
      message: `Target environment mismatch: expected '${params.expectedEnvironment}', runtime is '${params.actualEnvironment}'.`,
    };
  }
  const maxOrgs = params.maxQualifyingOrgs ?? FOUNDING_MAX_QUALIFYING_ORGS;
  const discountPercent = params.discountPercent ?? FOUNDING_DISCOUNT_PERCENT;
  const durationMonths = params.durationMonths ?? FOUNDING_DURATION_MONTHS;
  const eligiblePlanIds = params.eligiblePlanIds ?? APPROVED_FOUNDING_PLAN_IDS;
  const eligibleIntervals = params.eligibleIntervals ?? APPROVED_FOUNDING_INTERVALS;
  const allowAnnualStacking = params.allowAnnualStacking ?? true;

  if (maxOrgs !== FOUNDING_MAX_QUALIFYING_ORGS) {
    return {
      provisioned: false,
      code: "invalid_capacity",
      message: `Approved Founding Customer capacity must be exactly ${FOUNDING_MAX_QUALIFYING_ORGS} qualifying organizations.`,
    };
  }
  const plansSorted = [...eligiblePlanIds].sort().join(",");
  const intervalsSorted = [...eligibleIntervals].sort().join(",");
  if (
    discountPercent !== FOUNDING_DISCOUNT_PERCENT ||
    durationMonths !== FOUNDING_DURATION_MONTHS ||
    plansSorted !== "growth,pro,starter" ||
    intervalsSorted !== "annual,monthly" ||
    allowAnnualStacking !== true
  ) {
    return {
      provisioned: false,
      code: "invalid_approved_terms",
      message: "Campaign terms do not match owner-approved Founding Customer commercial terms.",
    };
  }
  if (!params.reason || params.reason.trim().length < 10) {
    return {
      provisioned: false,
      code: "reason_required",
      message: "An explicit administrative reason (at least 10 characters) is required.",
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`promo-provision:${FOUNDING_CAMPAIGN_KEY}`]);

    const { rows: existing } = await client.query(
      `SELECT id, max_qualifying_orgs, preserve_redeemed_benefits
         FROM promotional_campaigns
        WHERE campaign_key = $1
        FOR UPDATE`,
      [FOUNDING_CAMPAIGN_KEY],
    );
    if (existing.length > 0) {
      const existingCamp = existing[0];
      const { rows: versions } = await client.query(
        `SELECT id, version_number, state, discount_percent, duration_months,
                eligible_plan_ids, eligible_intervals, allow_annual_stacking
           FROM promotional_campaign_versions
          WHERE campaign_id = $1
          ORDER BY version_number ASC`,
        [existingCamp.id],
      );
      const v1 = versions.find((v: any) => Number(v.version_number) === 1);
      const v1Plans = Array.isArray(v1?.eligible_plan_ids) ? [...v1.eligible_plan_ids].sort().join(",") : "";
      const v1Intervals = Array.isArray(v1?.eligible_intervals) ? [...v1.eligible_intervals].sort().join(",") : "";
      const matchesApprovedTerms =
        Number(existingCamp.max_qualifying_orgs) === FOUNDING_MAX_QUALIFYING_ORGS &&
        existingCamp.preserve_redeemed_benefits === true &&
        Boolean(v1) &&
        Number(v1.discount_percent) === FOUNDING_DISCOUNT_PERCENT &&
        Number(v1.duration_months) === FOUNDING_DURATION_MONTHS &&
        v1Plans === "growth,pro,starter" &&
        v1Intervals === "annual,monthly" &&
        v1.allow_annual_stacking === true;

      await client.query("ROLLBACK");
      if (!matchesApprovedTerms) {
        return {
          provisioned: false,
          code: "campaign_conflict",
          message: `Existing campaign '${FOUNDING_CAMPAIGN_KEY}' (id=${existingCamp.id}) conflicts with approved terms and was not overwritten.`,
          campaignId: existingCamp.id,
        };
      }
      if (params.idempotent) {
        return {
          provisioned: true,
          alreadyProvisioned: true,
          code: "already_provisioned",
          message: `Campaign '${FOUNDING_CAMPAIGN_KEY}' is already provisioned with approved terms (id=${existingCamp.id}).`,
          campaignId: existingCamp.id,
          versionId: v1?.id,
        };
      }
      return {
        provisioned: false,
        code: "campaign_already_exists",
        message: `Campaign '${FOUNDING_CAMPAIGN_KEY}' already exists (id=${existingCamp.id}).`,
      };
    }

    const { rows: [campaign] } = await client.query(
      `INSERT INTO promotional_campaigns (
         campaign_key, name, description, lifecycle_state, max_qualifying_orgs,
         marketing_visible, waitlist_enabled, enrollment_enabled, redemption_enabled,
         sandbox_sync_enabled, production_sync_enabled, preserve_redeemed_benefits
       )
       VALUES ($1, $2, $3, 'approved', $4, true, true, false, false, false, false, true)
       RETURNING id`,
      [
        FOUNDING_CAMPAIGN_KEY,
        "Founding Customer Program",
        APPROVED_FOUNDING_DESCRIPTION,
        FOUNDING_MAX_QUALIFYING_ORGS,
      ],
    );

    const { rows: [version] } = await client.query(
      `INSERT INTO promotional_campaign_versions (
         campaign_id, version_number, state, discount_percent, duration_months,
         eligible_plan_ids, eligible_intervals, eligible_components, allow_annual_stacking,
         enrollment_deadline, approved_by_user_id, approved_at
       )
       VALUES ($1, 1, 'approved', $2, $3, $4::jsonb, $5::jsonb, '["base"]'::jsonb, true, NULL, $6, now())
       RETURNING id`,
      [
        campaign.id,
        FOUNDING_DISCOUNT_PERCENT,
        FOUNDING_DURATION_MONTHS,
        JSON.stringify([...APPROVED_FOUNDING_PLAN_IDS]),
        JSON.stringify([...APPROVED_FOUNDING_INTERVALS]),
        params.actorUserId,
      ],
    );

    const auditDetails = {
      environment: params.actualEnvironment,
      campaignKey: FOUNDING_CAMPAIGN_KEY,
      campaignId: campaign.id,
      versionId: version.id,
      maxQualifyingOrgs: FOUNDING_MAX_QUALIFYING_ORGS,
      discountPercent: FOUNDING_DISCOUNT_PERCENT,
      durationMonths: FOUNDING_DURATION_MONTHS,
      eligiblePlanIds: [...APPROVED_FOUNDING_PLAN_IDS],
      eligibleIntervals: [...APPROVED_FOUNDING_INTERVALS],
      allowAnnualStacking: true,
      marketingVisible: true,
      waitlistEnabled: true,
      enrollmentEnabled: false,
      redemptionEnabled: false,
      sandboxSyncEnabled: false,
      productionSyncEnabled: false,
      preserveRedeemedBenefits: true,
      reason: params.reason.trim(),
    };

    const { rows: [auditRow] } = await client.query(
      `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, actor_user_id, actor_name, action, details)
       VALUES ($1, $2, $3, $4, 'campaign_provisioned', $5::jsonb)
       RETURNING id`,
      [
        campaign.id,
        version.id,
        params.actorUserId,
        params.actorName,
        JSON.stringify(auditDetails),
      ],
    );

    const { rows: [platformAuditRow] } = await client.query(
      `INSERT INTO platform_audit_logs
         (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
       VALUES ($1, 'founding_campaign_provisioned', NULL, $2, $3, $4::json, 'success')
       RETURNING id`,
      [
        params.actorUserId,
        params.actorUserId,
        params.reason.trim(),
        JSON.stringify({ ...auditDetails, promotionalAuditLogId: auditRow.id }),
      ],
    );

    await client.query("COMMIT");
    return {
      provisioned: true,
      alreadyProvisioned: false,
      message: `Provisioned approved Founding Customer campaign (${FOUNDING_MAX_QUALIFYING_ORGS} max organizations) with enrollment and redemption disabled.`,
      campaignId: campaign.id,
      versionId: version.id,
      auditLogId: auditRow.id,
      platformAuditLogId: platformAuditRow.id,
    };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reconciles persisted Founding Customer campaign capacity (e.g., 50 -> 25) and description
 * while preserving all immutable historical promotional_campaign_versions rows and audit history.
 */
export async function reconcileFoundingCampaignCapacity(params: {
  campaignId?: number;
  targetMaxQualifyingOrgs?: number;
  actorUserId: number | null;
  actorName: string;
  reason: string;
}): Promise<{
  reconciled: boolean;
  code?: string;
  message: string;
  previousMaxOrgs?: number;
  newMaxOrgs?: number;
  auditLogId?: number;
}> {
  const targetMax = params.targetMaxQualifyingOrgs ?? FOUNDING_MAX_QUALIFYING_ORGS;
  if (targetMax !== FOUNDING_MAX_QUALIFYING_ORGS) {
    return {
      reconciled: false,
      code: "invalid_capacity",
      message: `Target Founding Customer capacity must be exactly ${FOUNDING_MAX_QUALIFYING_ORGS}.`,
    };
  }
  if (!params.reason || params.reason.trim().length < 10) {
    return {
      reconciled: false,
      code: "reason_required",
      message: "An explicit administrative reason (at least 10 characters) is required.",
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`promo-capacity:${FOUNDING_CAMPAIGN_KEY}`]);

    const { rows: [campaign] } = params.campaignId
      ? await client.query(`SELECT * FROM promotional_campaigns WHERE id = $1 AND campaign_key = $2 FOR UPDATE`, [params.campaignId, FOUNDING_CAMPAIGN_KEY])
      : await client.query(`SELECT * FROM promotional_campaigns WHERE campaign_key = $1 FOR UPDATE`, [FOUNDING_CAMPAIGN_KEY]);

    if (!campaign) {
      await client.query("ROLLBACK");
      return { reconciled: false, code: "campaign_not_found", message: "Founding Customer campaign not found." };
    }

    const { rows: [usedRow] } = await client.query(
      `SELECT count(*)::int AS cnt
         FROM promotional_enrollments
        WHERE campaign_id = $1
          AND state IN ('reserved', 'checkout_pending', 'redeemed', 'reconciliation_required')`,
      [campaign.id],
    );
    const activeAllocations = Number(usedRow?.cnt ?? 0);
    if (activeAllocations > targetMax) {
      await client.query("ROLLBACK");
      return {
        reconciled: false,
        code: "capacity_below_active_allocations",
        message: `Cannot reduce capacity to ${targetMax} while ${activeAllocations} active allocations exist.`,
      };
    }

    const previousMaxOrgs = Number(campaign.max_qualifying_orgs);
    const previousDescription = String(campaign.description ?? "");

    await client.query(
      `UPDATE promotional_campaigns
          SET max_qualifying_orgs = $2,
              description = $3,
              updated_at = now()
        WHERE id = $1`,
      [campaign.id, targetMax, APPROVED_FOUNDING_DESCRIPTION],
    );

    const { rows: [latestVersion] } = await client.query(
      `SELECT id FROM promotional_campaign_versions WHERE campaign_id = $1 ORDER BY version_number DESC LIMIT 1`,
      [campaign.id],
    );

    const { rows: [auditRow] } = await client.query(
      `INSERT INTO promotional_audit_log (campaign_id, campaign_version_id, actor_user_id, actor_name, action, details)
       VALUES ($1, $2, $3, $4, 'campaign_capacity_reconciled', $5::jsonb)
       RETURNING id`,
      [
        campaign.id,
        latestVersion?.id ?? null,
        params.actorUserId,
        params.actorName,
        JSON.stringify({
          campaignKey: FOUNDING_CAMPAIGN_KEY,
          previousMaxOrgs,
          newMaxOrgs: targetMax,
          descriptionUpdated: previousDescription !== APPROVED_FOUNDING_DESCRIPTION,
          activeAllocations,
          historicalVersionsPreserved: true,
          reason: params.reason.trim(),
        }),
      ],
    );

    await client.query("COMMIT");
    return {
      reconciled: true,
      message: `Reconciled Founding Customer persisted capacity from ${previousMaxOrgs} to ${targetMax} qualifying organizations.`,
      previousMaxOrgs,
      newMaxOrgs: targetMax,
      auditLogId: auditRow.id,
    };
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Authoritative, read-only public Founding Customer campaign lifecycle evaluator.
 * Strictly separates campaign lifecycle (`pre_launch` | `open` | `paused` | `ended`),
 * waitlist availability, enrollment availability, and promotional allocation capacity.
 * Capacity exhaustion NEVER automatically marks a campaign as `ended` or closes the waitlist.
 */
export async function evaluatePublicFoundingCampaignStatus(params: {
  publicWaitlistOpen: boolean;
  customerCheckoutEnabled: boolean;
  foundingWaitlistOpen: boolean;
}): Promise<PublicFoundingCampaignStatus> {
  const { rows: [campaign] } = await pool.query(
    `SELECT id, campaign_key, lifecycle_state, max_qualifying_orgs,
            marketing_visible, waitlist_enabled, enrollment_enabled
       FROM promotional_campaigns
      WHERE campaign_key = $1
      LIMIT 1`,
    [FOUNDING_CAMPAIGN_KEY],
  );

  if (!campaign) {
    return {
      key: FOUNDING_CAMPAIGN_KEY,
      configured: false,
      status: "pre_launch",
      lifecycleState: null,
      waitlistOpen: false,
      enrollmentOpen: false,
      allocationsAvailable: false,
      capacityExhausted: false,
      discountPercent: FOUNDING_DISCOUNT_PERCENT,
      durationMonths: FOUNDING_DURATION_MONTHS,
      maxQualifyingOrgs: FOUNDING_MAX_QUALIFYING_ORGS,
    };
  }

  const [{ rows: [version] }, { rows: [usedRow] }, { rows: [stateHistory] }] = await Promise.all([
    pool.query(
      `SELECT discount_percent, duration_months
         FROM promotional_campaign_versions
        WHERE campaign_id = $1 AND state = 'approved'
        ORDER BY version_number DESC LIMIT 1`,
      [campaign.id],
    ),
    pool.query(
      `SELECT count(*)::int AS cnt
         FROM promotional_enrollments
        WHERE campaign_id = $1
          AND state IN ('reserved', 'checkout_pending', 'redeemed', 'reconciliation_required')`,
      [campaign.id],
    ),
    pool.query(
      `SELECT count(*)::int AS cnt
         FROM promotional_audit_log
        WHERE campaign_id = $1
          AND action = 'campaign_state_updated'`,
      [campaign.id],
    ),
  ]);

  const lifecycleState = String(campaign.lifecycle_state ?? "").toLowerCase();
  const maxOrgs = resolveEffectiveCampaignMaxOrgs(campaign.campaign_key, campaign.max_qualifying_orgs);
  const usedAllocations = Number(usedRow?.cnt ?? 0);
  const remainingCapacity = Math.max(0, maxOrgs - usedAllocations);
  const isEndedLifecycle = lifecycleState === "closed" || lifecycleState === "archived";
  const isEligibleLifecycle = ["approved", "scheduled", "active"].includes(lifecycleState);

  const waitlistOpen = Boolean(params.foundingWaitlistOpen && isEligibleLifecycle && campaign.waitlist_enabled === true);
  const enrollmentOpen = Boolean(
    isEligibleLifecycle &&
      campaign.enrollment_enabled === true &&
      params.customerCheckoutEnabled === true &&
      remainingCapacity > 0,
  );
  const capacityExhausted = remainingCapacity === 0;
  const allocationsAvailable = Boolean(!isEndedLifecycle && version && remainingCapacity > 0);

  let status: PublicCampaignLifecycleStatus;
  if (isEndedLifecycle) {
    status = "ended";
  } else if (
    lifecycleState === "paused" ||
    (isEligibleLifecycle && campaign.waitlist_enabled === false && Number(stateHistory?.cnt ?? 0) > 0)
  ) {
    status = "paused";
  } else if (waitlistOpen || enrollmentOpen || lifecycleState === "active") {
    status = "open";
  } else {
    status = "pre_launch";
  }

  return {
    key: campaign.campaign_key,
    configured: true,
    status,
    lifecycleState: lifecycleState || null,
    waitlistOpen,
    enrollmentOpen,
    allocationsAvailable,
    capacityExhausted,
    discountPercent: Number(version?.discount_percent ?? FOUNDING_DISCOUNT_PERCENT),
    durationMonths: Number(version?.duration_months ?? FOUNDING_DURATION_MONTHS),
    maxQualifyingOrgs: maxOrgs,
  };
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

  if (params.inquiryId) {
    const { rows: [excluded] } = await pool.query(
      `SELECT 1 FROM sales_inquiries WHERE id = $1 AND ${isTestRecordSql()}`, [params.inquiryId]);
    if (excluded) {
      return { reserved: false, code: "test_record_excluded",
        reason: "Test records cannot receive promotional allocations.", remainingCapacity: 0 };
    }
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
  const { rows: [excluded] } = await pool.query(
    `SELECT 1 FROM sales_inquiries WHERE id = $1 AND ${isTestRecordSql()}`, [params.inquiryId]);
  if (excluded) throw new Error("Test records cannot receive promotional invitations.");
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
  // Canonical Platform Owner: Provision approved Founding Customer campaign (no Stripe mutations, no launch-flag changes)
  app.post(
    "/api/platform-admin/promotions/provision-founding",
    requirePlatformOwner,
    platformCsrf,
    requireRecentSignIn,
    async (req, res) => {
      try {
        const schema = z.object({
          expectedEnvironment: z.enum(["development", "production"]),
          reason: z.string().trim().min(10, "Administrative reason must be at least 10 characters.").max(500),
          confirmProvisioning: z.literal(true, {
            errorMap: () => ({ message: "Explicit provisioning confirmation is required." }),
          }),
          acknowledgeLaunchControlsUnchanged: z.literal(true, {
            errorMap: () => ({ message: "You must acknowledge that provisioning does not open public registration or activate billing." }),
          }),
        }).strict();
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid provisioning request." });
        }
        const { resolveInquiryEnvironment } = await import("./salesInquiries");
        const actualEnvironment = resolveInquiryEnvironment();
        const result = await provisionFoundingCustomerCampaign({
          expectedEnvironment: parsed.data.expectedEnvironment,
          actualEnvironment,
          actorUserId: req.user?.id ?? null,
          actorName: req.user?.name ?? "Platform Owner",
          reason: parsed.data.reason,
          idempotent: true,
        });
        if (!result.provisioned) {
          const status =
            result.code === "campaign_conflict" || result.code === "campaign_already_exists" ? 409 : 400;
          return res.status(status).json(result);
        }
        return res.status(result.alreadyProvisioned ? 200 : 201).json(result);
      } catch (err: any) {
        return res.status(500).json({ message: "Unable to provision Founding Customer campaign." });
      }
    },
  );

  // Authenticated Platform Super Admin: Reconcile persisted Founding Customer capacity (preserves immutable version history)
  app.post("/api/platform-admin/promotions/:id/reconcile-capacity", requireSuperAdmin, platformCsrf, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid campaign ID." });
      const schema = z.object({
        targetMaxQualifyingOrgs: z.number().int().positive(),
        reason: z.string().trim().min(10).max(500),
      }).strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid capacity reconciliation request." });
      }
      const result = await reconcileFoundingCampaignCapacity({
        campaignId: id,
        targetMaxQualifyingOrgs: parsed.data.targetMaxQualifyingOrgs,
        actorUserId: req.user?.id ?? null,
        actorName: req.user?.name ?? "Platform Admin",
        reason: parsed.data.reason,
      });
      if (!result.reconciled) {
        const status = result.code === "campaign_not_found" ? 404 : 400;
        return res.status(status).json(result);
      }
      return res.status(200).json(result);
    } catch (err: any) {
      return res.status(500).json({ message: "Unable to reconcile campaign capacity." });
    }
  });

  // Platform Super Admin: Full promotional campaign overview, versions, provider mappings, enrollments & authoritative launch/campaign state
  app.get("/api/platform-admin/promotions", requireSuperAdmin, async (req, res) => {
    try {
      const { rows: campaigns } = await pool.query(`SELECT * FROM promotional_campaigns ORDER BY id ASC`);
      const { rows: versions } = await pool.query(`SELECT * FROM promotional_campaign_versions ORDER BY campaign_id ASC, version_number DESC`);
      const { rows: mappings } = await pool.query(`SELECT * FROM promotional_provider_mappings ORDER BY id DESC`);
      const { rows: enrollments } = await pool.query(`SELECT id, campaign_id, campaign_version_id, organization_key, workspace_id, inquiry_id, state, plan_id, billing_interval, additional_tenants, invitation_expires_at, reservation_expires_at, stripe_subscription_id, promo_starts_at, promo_expires_at, standard_amount_cents, discount_amount_cents, net_amount_cents, created_at, updated_at FROM promotional_enrollments ORDER BY created_at DESC LIMIT 200`);
      const { rows: auditRows } = await pool.query(`SELECT * FROM promotional_audit_log ORDER BY created_at DESC LIMIT 100`);
      const { rows: [launchRow] } = await pool.query(
        `SELECT public_registration_open, public_waitlist_open, customer_checkout_enabled,
                live_billing_enabled, production_enforcement_enabled
           FROM billing_launch_state
          WHERE id = 1`,
      );

      const { resolveInquiryEnvironment } = await import("./salesInquiries");
      const currentEnv = resolveInquiryEnvironment();
      const { rows: [waitlistStats] } = await pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE inquiry_type = 'founding_customer')::int AS total_waitlist,
           COUNT(*) FILTER (WHERE inquiry_type = 'founding_customer' AND qualification_status = 'qualified')::int AS qualified_orgs
         FROM sales_inquiries
         WHERE environment = $1 AND NOT ${isTestRecordSql()}`,
        [currentEnv],
      );

      const redeemed = enrollments.filter((e: any) => e.state === "redeemed");
      const pendingReservations = enrollments.filter((e: any) => ["reserved", "checkout_pending", "reconciliation_required"].includes(e.state));
      const invited = enrollments.filter((e: any) => e.state === "invited");
      const foundingCampaign = campaigns.find((c: any) => c.campaign_key === FOUNDING_CAMPAIGN_KEY) ?? null;
      const foundingProvisioned = Boolean(foundingCampaign);
      const persistedMaxOrgs = foundingCampaign
        ? resolveEffectiveCampaignMaxOrgs(FOUNDING_CAMPAIGN_KEY, foundingCampaign.max_qualifying_orgs)
        : null;
      const remainingCapacity =
        persistedMaxOrgs !== null ? Math.max(0, persistedMaxOrgs - redeemed.length - pendingReservations.length) : null;

      const publicRegistrationOpen = Boolean(launchRow?.public_registration_open);
      const globalPublicWaitlistOpen = Boolean(launchRow?.public_waitlist_open);
      const customerCheckoutEnabled = Boolean(launchRow?.customer_checkout_enabled);
      const liveBillingEnabled = Boolean(launchRow?.live_billing_enabled);
      const productionEnforcementEnabled = Boolean(launchRow?.production_enforcement_enabled);
      const campaignWaitlistEnabled = Boolean(foundingCampaign?.waitlist_enabled);
      // Same rule as the public page and submission endpoint.
      const { evaluateFoundingWaitlistAvailability } = await import("./salesInquiries");
      const effectivePublicWaitlistOpen = (await evaluateFoundingWaitlistAvailability()).foundingWaitlistOpen;

      const envDisplay = currentEnv === "production" ? "Production" : "Development";
      const billingStatusLabel = liveBillingEnabled ? "Live Billing Active" : "Inactive / Test Mode";

      const totalWaitlist = Number(waitlistStats?.total_waitlist ?? 0);
      const standardValueCents = redeemed.reduce((s: number, e: any) => s + Number(e.standard_amount_cents ?? 0), 0);
      const discountGrantedCents = redeemed.reduce((s: number, e: any) => s + Number(e.discount_amount_cents ?? 0), 0);
      const netContractedCents = redeemed.reduce((s: number, e: any) => s + Number(e.net_amount_cents ?? 0), 0);

      res.json({
        applicationEnvironment: currentEnv,
        environmentLabel: `${envDisplay} — Billing ${billingStatusLabel}`,
        billingState: {
          mode: liveBillingEnabled ? "live" : "test_inactive",
          label: billingStatusLabel,
          publicRegistrationOpen,
          publicWaitlistOpen: globalPublicWaitlistOpen,
          customerCheckoutEnabled,
          liveBillingEnabled,
          productionEnforcementEnabled,
        },
        foundingStatus: {
          provisioned: foundingProvisioned,
          campaignId: foundingCampaign?.id ?? null,
          campaignKey: FOUNDING_CAMPAIGN_KEY,
          lifecycleState: foundingCampaign?.lifecycle_state ?? null,
          marketingVisible: Boolean(foundingCampaign?.marketing_visible),
          campaignWaitlistEnabled,
          globalPublicWaitlistOpen,
          effectivePublicWaitlistOpen,
          enrollmentEnabled: Boolean(foundingCampaign?.enrollment_enabled),
          redemptionEnabled: Boolean(foundingCampaign?.redemption_enabled),
          sandboxSyncEnabled: Boolean(foundingCampaign?.sandbox_sync_enabled),
          productionSyncEnabled: Boolean(foundingCampaign?.production_sync_enabled),
          preserveRedeemedBenefits: Boolean(foundingCampaign?.preserve_redeemed_benefits),
          plannedMaxQualifyingOrgs: FOUNDING_MAX_QUALIFYING_ORGS,
          persistedMaxQualifyingOrgs: persistedMaxOrgs,
          remainingCapacity,
        },
        canProvisionFounding: Boolean(req.user?.isPlatformOwner && !foundingProvisioned),
        campaigns,
        versions,
        mappings,
        enrollments,
        audit: auditRows,
        analytics: {
          totalWaitlistInquiries: totalWaitlist,
          qualifiedOrganizations: Number(waitlistStats?.qualified_orgs ?? 0),
          invitedOrganizations: invited.length,
          pendingReservations: pendingReservations.length,
          redeemedMemberships: redeemed.length,
          maxQualifyingOrgs: persistedMaxOrgs ?? FOUNDING_MAX_QUALIFYING_ORGS,
          plannedMaxQualifyingOrgs: FOUNDING_MAX_QUALIFYING_ORGS,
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
          actualCollectedRevenueCents: 0, // Explicitly separated from contracted & simulated figures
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
