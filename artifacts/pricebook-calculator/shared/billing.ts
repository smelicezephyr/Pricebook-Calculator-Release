import { z } from "zod";

export const COMMERCIAL_CATALOG_VERSION = "2026-12-commercial-v1" as const;

export const activePlanIds = ["starter", "growth", "pro", "enterprise", "consultant_partner"] as const;
export const legacyPlanIds = ["individual", "business"] as const;
export const allPlanIds = [...activePlanIds, ...legacyPlanIds] as const;

export const planIdSchema = z.enum(allPlanIds);
export type PlanId = z.infer<typeof planIdSchema>;
export type ActivePlanId = (typeof activePlanIds)[number];

const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();
const interval = z.object({ baseCents: amount, seatCents: amount, tenantCents: amount }).strict();
export const priceDefinitionSchema = z.object({
  currency: z.literal("USD"),
  includedSeats: z.number().int().min(1).max(100000).nullable(),
  includedTenants: z.number().int().min(0).max(100000).nullable(),
  monthly: interval,
  annual: interval,
}).strict();
export type PriceDefinition = z.infer<typeof priceDefinitionSchema>;

export const blankPricing = (): PriceDefinition => ({
  currency: "USD",
  includedSeats: null,
  includedTenants: null,
  monthly: { baseCents: null, seatCents: null, tenantCents: null },
  annual: { baseCents: null, seatCents: null, tenantCents: null },
});

export interface PlanFeatureEntitlements {
  autoTechCompSync: boolean;
  manualTechCompAllowed: boolean;
  bulkRepricing: boolean;
  controlledRollback: boolean;
  singleItemPush: boolean;
  granularRbac: boolean;
  minGmGovernance: boolean;
  priorityQueueConcurrency: boolean;
  maxQueueConcurrency: number;
  pricebookItemLimit: number | null; // null = unlimited (subject to technical safeguards)
  unlimitedSeats: boolean;
  afterHoursIndependentMultipliers: boolean;
  crossBrandTemplates: boolean;
  isLegacyPlan: boolean;
}

export interface CommercialTierSpec {
  id: ActivePlanId;
  label: string;
  tagline: string;
  targetAudience: string;
  purchaseModel: "self_service" | "negotiated" | "approval_based_partner";
  recommended?: boolean;
  monthlyBaseCents: number | null; // null = custom
  annualBaseCents: number | null;  // null = custom or monthly-only
  additionalTenantMonthlyCents: number | null;
  additionalTenantAnnualCents: number | null;
  includedTenants: number;
  includedSeats: number | null; // null = unlimited
  pricebookItemLimit: number | null; // null = unlimited
  onboardingFeeNote: string;
  highlights: string[];
  features: PlanFeatureEntitlements;
}

export const GUIDED_ONBOARDING_POLICY = {
  optional: true,
  oneTime: true,
  minFeeCents: 50000,   // $500
  maxFeeCents: 150000,  // $1,500
  waivedOnAnnualPlans: ["growth", "pro"] as readonly ActivePlanId[],
  enterpriseTreatment: "negotiated" as const,
  summary:
    "Optional one-time Guided Onboarding & Financial Calibration ($500–$1,500, administrator-configured). Automatically waived on annual Growth and Multi-Location / Pro subscriptions; negotiated on Enterprise agreements.",
} as const;

export interface OnboardingFeeResolution {
  eligible: boolean;
  waived: boolean;
  waiverReason: string | null;
  feeCents: number;
  oneTime: true;
  error?: string;
}

/**
 * Authoritative server-side onboarding fee and waiver resolver.
 * Never charges undisclosed fees; never permits duplicate onboarding charges.
 */
export function resolveOnboardingFeeEligibility(params: {
  planId: PlanId;
  interval: "monthly" | "annual";
  includeOnboarding: boolean;
  configuredFeeCents?: number | null;
  alreadyBilled?: boolean;
}): OnboardingFeeResolution {
  if (params.alreadyBilled) {
    return {
      eligible: false,
      waived: false,
      waiverReason: "Guided onboarding was already billed for this workspace; duplicate one-time onboarding charges are prevented.",
      feeCents: 0,
      oneTime: true,
    };
  }
  if (!params.includeOnboarding) {
    return { eligible: true, waived: false, waiverReason: null, feeCents: 0, oneTime: true };
  }
  if (params.planId === "enterprise") {
    return {
      eligible: true,
      waived: false,
      waiverReason: "Enterprise white-glove financial policy onboarding is scoped under a negotiated agreement.",
      feeCents: 0,
      oneTime: true,
    };
  }
  if (
    params.interval === "annual" &&
    (params.planId === "growth" || params.planId === "pro")
  ) {
    return {
      eligible: true,
      waived: true,
      waiverReason: `Guided Onboarding & Financial Calibration fee is waived on annual ${params.planId === "growth" ? "Growth" : "Multi-Location / Pro"} subscriptions.`,
      feeCents: 0,
      oneTime: true,
    };
  }
  const fee = params.configuredFeeCents ?? GUIDED_ONBOARDING_POLICY.minFeeCents;
  if (
    !Number.isInteger(fee) ||
    fee < GUIDED_ONBOARDING_POLICY.minFeeCents ||
    fee > GUIDED_ONBOARDING_POLICY.maxFeeCents
  ) {
    return {
      eligible: false,
      waived: false,
      waiverReason: null,
      feeCents: 0,
      oneTime: true,
      error: "Guided onboarding fee must be an administrator-configured amount between $500 and $1,500.",
    };
  }
  return { eligible: true, waived: false, waiverReason: null, feeCents: fee, oneTime: true };
}

/**
 * Authoritative Phase 5 vertical SaaS commercial packaging specification.
 * Single source of truth for the public /pricing page, Subscription Access, and server-side entitlements.
 * Displaying catalog definitions does NOT activate Stripe Checkout or live billing.
 */
export const COMMERCIAL_PLAN_CATALOG: Record<ActivePlanId, CommercialTierSpec> = {
  starter: {
    id: "starter",
    label: "Starter",
    tagline: "Core financial pricing accuracy for 1–3 truck shops",
    targetAudience: "1–3 truck shops and new ServiceTitan users",
    purchaseModel: "self_service",
    monthlyBaseCents: 7900,
    annualBaseCents: 79000,
    additionalTenantMonthlyCents: null,
    additionalTenantAnnualCents: null,
    includedTenants: 1,
    includedSeats: 2,
    pricebookItemLimit: 500,
    onboardingFeeNote: "Optional Guided Onboarding & Financial Calibration ($500–$1,500 one-time)",
    highlights: [
      "1 ServiceTitan tenant & 2 user seats",
      "Up to 500 managed pricebook items",
      "Forward & Reverse System and Repair pricing engines",
      "Labor Rate & Independent After Hours multipliers",
      "Single-item ServiceTitan creation + Saved Quotes",
      "Manual technician compensation (admin fallback or policy-authorized input)",
    ],
    features: {
      autoTechCompSync: false,
      manualTechCompAllowed: true,
      bulkRepricing: false,
      controlledRollback: false,
      singleItemPush: true,
      granularRbac: false,
      minGmGovernance: false,
      priorityQueueConcurrency: false,
      maxQueueConcurrency: 5,
      pricebookItemLimit: 500,
      unlimitedSeats: false,
      afterHoursIndependentMultipliers: true,
      crossBrandTemplates: false,
      isLegacyPlan: false,
    },
  },
  growth: {
    id: "growth",
    label: "Growth",
    tagline: "Bulk automation & direct ServiceTitan payroll sync for established shops",
    targetAudience: "Established contractors ($2M–$10M revenue)",
    purchaseModel: "self_service",
    recommended: true,
    monthlyBaseCents: 24900,
    annualBaseCents: 249000,
    additionalTenantMonthlyCents: null,
    additionalTenantAnnualCents: null,
    includedTenants: 1,
    includedSeats: 5,
    pricebookItemLimit: 5000,
    onboardingFeeNote: "Optional Guided Onboarding ($500–$1,500) — waived on annual plans",
    highlights: [
      "1 ServiceTitan tenant & 5 user seats",
      "Up to 5,000 managed pricebook items",
      "Bulk installation & repair pricebook repricing",
      "Controlled rollback & historical price-change audit logs",
      "Direct ServiceTitan technician compensation sync",
      "Configurable financing, commission & payroll burden policies",
    ],
    features: {
      autoTechCompSync: true,
      manualTechCompAllowed: true,
      bulkRepricing: true,
      controlledRollback: true,
      singleItemPush: true,
      granularRbac: false,
      minGmGovernance: false,
      priorityQueueConcurrency: false,
      maxQueueConcurrency: 10,
      pricebookItemLimit: 5000,
      unlimitedSeats: false,
      afterHoursIndependentMultipliers: true,
      crossBrandTemplates: false,
      isLegacyPlan: false,
    },
  },
  pro: {
    id: "pro",
    label: "Multi-Location / Pro",
    tagline: "Multi-branch governance, RBAC & unlimited scale",
    targetAudience: "Multi-branch operators, regional contractors & independent consultants",
    purchaseModel: "self_service",
    monthlyBaseCents: 59900,
    annualBaseCents: 599000,
    additionalTenantMonthlyCents: 14900,
    additionalTenantAnnualCents: 149000,
    includedTenants: 3,
    includedSeats: null,
    pricebookItemLimit: null,
    onboardingFeeNote: "Optional Guided Onboarding ($500–$1,500) — waived on annual plans",
    highlights: [
      "Up to 3 ServiceTitan tenants included (+$149/mo or +$1,490/yr each additional)",
      "Unlimited user seats & unlimited managed pricebook items",
      "Granular RBAC separating calculation access from ServiceTitan write permissions",
      "Company-wide minimum gross margin enforcement & managerial override workflows",
      "Priority job queue scheduling with fair multi-tenant safeguards",
      "Direct ServiceTitan technician compensation sync",
    ],
    features: {
      autoTechCompSync: true,
      manualTechCompAllowed: true,
      bulkRepricing: true,
      controlledRollback: true,
      singleItemPush: true,
      granularRbac: true,
      minGmGovernance: true,
      priorityQueueConcurrency: true,
      maxQueueConcurrency: 20,
      pricebookItemLimit: null,
      unlimitedSeats: true,
      afterHoursIndependentMultipliers: true,
      crossBrandTemplates: false,
      isLegacyPlan: false,
    },
  },
  enterprise: {
    id: "enterprise",
    label: "Enterprise / PE",
    tagline: "Organization-scoped corporate governance for franchises & PE platforms",
    targetAudience: "Franchises and PE-backed multi-brand platforms (5+ locations/brands)",
    purchaseModel: "negotiated",
    monthlyBaseCents: null,
    annualBaseCents: null,
    additionalTenantMonthlyCents: null,
    additionalTenantAnnualCents: null,
    includedTenants: 5,
    includedSeats: null,
    pricebookItemLimit: null,
    onboardingFeeNote: "Negotiated white-glove financial policy onboarding & custom SLA (starting at $1,500+/mo)",
    highlights: [
      "5+ ServiceTitan tenants, unlimited users & unlimited managed pricebook items",
      "Organization-scoped corporate administration (strictly isolated from Platform Super Admin)",
      "Cross-brand financial policy templates & centralized corporate governance (negotiated implementation)",
      "Custom SLA & white-glove financial policy onboarding",
      "Full RBAC, minimum gross margin enforcement & priority job queue scheduling",
    ],
    features: {
      autoTechCompSync: true,
      manualTechCompAllowed: true,
      bulkRepricing: true,
      controlledRollback: true,
      singleItemPush: true,
      granularRbac: true,
      minGmGovernance: true,
      priorityQueueConcurrency: true,
      maxQueueConcurrency: 20,
      pricebookItemLimit: null,
      unlimitedSeats: true,
      afterHoursIndependentMultipliers: true,
      crossBrandTemplates: true,
      isLegacyPlan: false,
    },
  },
  consultant_partner: {
    id: "consultant_partner",
    label: "Consultant Partner",
    tagline: "Approval-based partner program for independent ServiceTitan consultants",
    targetAudience: "Independent ServiceTitan consultants managing multiple contractor accounts",
    purchaseModel: "approval_based_partner",
    monthlyBaseCents: 39900,
    annualBaseCents: null, // Monthly-only partner program; no annual pricing invented
    additionalTenantMonthlyCents: 7500,
    additionalTenantAnnualCents: null,
    includedTenants: 1,
    includedSeats: null,
    pricebookItemLimit: null,
    onboardingFeeNote: "Approval-based enrollment: $399/mo base + $75/mo per authorized client ServiceTitan tenant",
    highlights: [
      "$399/mo base + $75/mo per authorized client ServiceTitan tenant (monthly)",
      "Approval-based enrollment with explicit client workspace authorization",
      "Strict per-client workspace isolation, scoped memberships & instant client revocation",
      "Direct ServiceTitan technician compensation sync & bulk repricing",
      "Granular RBAC & priority job queue scheduling",
    ],
    features: {
      autoTechCompSync: true,
      manualTechCompAllowed: true,
      bulkRepricing: true,
      controlledRollback: true,
      singleItemPush: true,
      granularRbac: true,
      minGmGovernance: true,
      priorityQueueConcurrency: true,
      maxQueueConcurrency: 20,
      pricebookItemLimit: null,
      unlimitedSeats: true,
      afterHoursIndependentMultipliers: true,
      crossBrandTemplates: false,
      isLegacyPlan: false,
    },
  },
};

export interface ComputedPlanPricing {
  monthlyTotalCents: number | null;
  annualTotalCents: number | null;
  annualSavingsCents: number | null;
  annualMonthlyEquivalentCents: number | null;
  includedTenants: number;
  additionalTenants: number;
  totalTenants: number;
}

/**
 * Authoritative integer-cent subscription pricing calculator shared by the public /pricing page
 * and server-side pricing validation. Never uses independent hardcoded totals.
 *
 * Formulas (in integer cents):
 * - monthlyTotalCents = baseMonthly + additionalTenants * extraTenantMonthly
 * - annualTotalCents = baseAnnual + additionalTenants * extraTenantAnnual
 * - annualSavingsCents = (monthlyTotalCents * 12) - annualTotalCents
 * - annualMonthlyEquivalentCents = Math.round(annualTotalCents / 12)
 */
export function computePlanPricingTotals(
  tier: Pick<
    CommercialTierSpec,
    "id" | "includedTenants" | "monthlyBaseCents" | "annualBaseCents" | "additionalTenantMonthlyCents" | "additionalTenantAnnualCents"
  >,
  additionalTenantsRaw = 0,
): ComputedPlanPricing {
  const additionalTenants = Math.max(0, Math.floor(Number.isFinite(additionalTenantsRaw) ? additionalTenantsRaw : 0));
  const extraMonthly = tier.additionalTenantMonthlyCents ?? 0;
  const extraAnnual = tier.additionalTenantAnnualCents ?? 0;

  const monthlyTotalCents =
    tier.monthlyBaseCents !== null ? tier.monthlyBaseCents + additionalTenants * extraMonthly : null;
  const annualTotalCents =
    tier.annualBaseCents !== null ? tier.annualBaseCents + additionalTenants * extraAnnual : null;
  const annualSavingsCents =
    monthlyTotalCents !== null && annualTotalCents !== null
      ? monthlyTotalCents * 12 - annualTotalCents
      : null;
  const annualMonthlyEquivalentCents =
    annualTotalCents !== null ? Math.round(annualTotalCents / 12) : null;

  return {
    monthlyTotalCents,
    annualTotalCents,
    annualSavingsCents,
    annualMonthlyEquivalentCents,
    includedTenants: tier.includedTenants,
    additionalTenants,
    totalTenants: tier.includedTenants + additionalTenants,
  };
}

export interface ComputedFoundingPricing {
  eligible: boolean;
  discountPercent: number;
  durationMonths: number;
  standardMonthlyTotalCents: number | null;
  standardAnnualTotalCents: number | null;
  standardAnnualSavingsCents: number | null;
  foundingBaseMonthlyCents: number | null;
  foundingBaseAnnualCents: number | null;
  foundingMonthlyTotalCents: number | null;
  foundingAnnualTotalCents: number | null;
  foundingAnnualMonthlyEquivalentCents: number | null;
  foundingMonthlySavingsCents: number | null;
  foundingAnnualSavingsVsStandardAnnualCents: number | null;
  foundingAnnualSavingsVsStandardMonthlyCents: number | null;
  foundingAnnualSavingsVsFoundingMonthlyCents: number | null;
  additionalTenants: number;
  totalTenants: number;
  addOnExcludedFromDiscount: boolean;
}

export const FOUNDING_CAMPAIGN_KEY = "founding-customer-2026" as const;
export const FOUNDING_DISCOUNT_PERCENT = 25 as const;
export const FOUNDING_DURATION_MONTHS = 12 as const;
export const FOUNDING_MAX_QUALIFYING_ORGS = 25 as const;
export const FOUNDING_ELIGIBLE_PLANS: readonly ActivePlanId[] = ["starter", "growth", "pro"];

/**
 * Authoritative integer-cent Founding Customer pricing calculator.
 * Applies 25% discount EXCLUSIVELY to eligible Starter, Growth, and Pro base subscriptions.
 * Additional Pro tenants ($149/mo or $1,490/yr), Guided Onboarding, Enterprise, Consultant Partner,
 * and legacy plans are NEVER discounted.
 */
export function computeFoundingPlanPricing(
  tier: Pick<
    CommercialTierSpec,
    "id" | "includedTenants" | "monthlyBaseCents" | "annualBaseCents" | "additionalTenantMonthlyCents" | "additionalTenantAnnualCents"
  >,
  additionalTenantsRaw = 0,
  discountPercent: number = FOUNDING_DISCOUNT_PERCENT,
  durationMonths: number = FOUNDING_DURATION_MONTHS,
): ComputedFoundingPricing {
  const std = computePlanPricingTotals(tier, additionalTenantsRaw);
  const eligible = FOUNDING_ELIGIBLE_PLANS.includes(tier.id);
  const extraTenants = std.additionalTenants;
  const extraMonthlyCents = extraTenants * (tier.additionalTenantMonthlyCents ?? 0);
  const extraAnnualCents = extraTenants * (tier.additionalTenantAnnualCents ?? 0);

  if (!eligible || tier.monthlyBaseCents === null || tier.annualBaseCents === null) {
    return {
      eligible: false,
      discountPercent: 0,
      durationMonths: 0,
      standardMonthlyTotalCents: std.monthlyTotalCents,
      standardAnnualTotalCents: std.annualTotalCents,
      standardAnnualSavingsCents: std.annualSavingsCents,
      foundingBaseMonthlyCents: tier.monthlyBaseCents,
      foundingBaseAnnualCents: tier.annualBaseCents,
      foundingMonthlyTotalCents: std.monthlyTotalCents,
      foundingAnnualTotalCents: std.annualTotalCents,
      foundingAnnualMonthlyEquivalentCents: std.annualMonthlyEquivalentCents,
      foundingMonthlySavingsCents: 0,
      foundingAnnualSavingsVsStandardAnnualCents: 0,
      foundingAnnualSavingsVsStandardMonthlyCents: std.annualSavingsCents,
      foundingAnnualSavingsVsFoundingMonthlyCents: std.annualSavingsCents,
      additionalTenants: extraTenants,
      totalTenants: std.totalTenants,
      addOnExcludedFromDiscount: extraTenants > 0,
    };
  }

  // Deterministic integer-cent rounding for 25% off base subscription only
  const foundingBaseMonthlyCents = Math.round((tier.monthlyBaseCents * (100 - discountPercent)) / 100);
  const foundingBaseAnnualCents = Math.round((tier.annualBaseCents * (100 - discountPercent)) / 100);

  const foundingMonthlyTotalCents = foundingBaseMonthlyCents + extraMonthlyCents;
  const foundingAnnualTotalCents = foundingBaseAnnualCents + extraAnnualCents;
  const foundingAnnualMonthlyEquivalentCents = Math.round(foundingAnnualTotalCents / 12);

  const foundingMonthlySavingsCents = std.monthlyTotalCents! - foundingMonthlyTotalCents;
  const foundingAnnualSavingsVsStandardAnnualCents = std.annualTotalCents! - foundingAnnualTotalCents;
  const foundingAnnualSavingsVsStandardMonthlyCents = std.monthlyTotalCents! * 12 - foundingAnnualTotalCents;
  const foundingAnnualSavingsVsFoundingMonthlyCents = foundingMonthlyTotalCents * 12 - foundingAnnualTotalCents;

  return {
    eligible: true,
    discountPercent,
    durationMonths,
    standardMonthlyTotalCents: std.monthlyTotalCents,
    standardAnnualTotalCents: std.annualTotalCents,
    standardAnnualSavingsCents: std.annualSavingsCents,
    foundingBaseMonthlyCents,
    foundingBaseAnnualCents,
    foundingMonthlyTotalCents,
    foundingAnnualTotalCents,
    foundingAnnualMonthlyEquivalentCents,
    foundingMonthlySavingsCents,
    foundingAnnualSavingsVsStandardAnnualCents,
    foundingAnnualSavingsVsStandardMonthlyCents,
    foundingAnnualSavingsVsFoundingMonthlyCents,
    additionalTenants: extraTenants,
    totalTenants: std.totalTenants,
    addOnExcludedFromDiscount: extraTenants > 0,
  };
}

export interface FeatureComparisonRow {
  category: "Business Capacity" | "Pricing & Calculations" | "Pricebook Automation" | "Business Controls";
  feature: string;
  starter: string;
  growth: string;
  pro: string;
  enterprise: string;
}

export const COMMERCIAL_FEATURE_COMPARISON: FeatureComparisonRow[] = [
  { category: "Business Capacity", feature: "Included ServiceTitan Tenants", starter: "1 tenant", growth: "1 tenant", pro: "3 tenants (add more anytime)", enterprise: "5+ tenants (negotiated)" },
  { category: "Business Capacity", feature: "User Seats", starter: "Up to 2 users", growth: "Up to 5 users", pro: "Unlimited users", enterprise: "Unlimited users" },
  { category: "Business Capacity", feature: "Active Managed Pricebook Services", starter: "Up to 500 services", growth: "Up to 5,000 services", pro: "Unlimited*", enterprise: "Unlimited*" },
  { category: "Pricing & Calculations", feature: "Complete Financial Pricing Engine (System & Repair)", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricing & Calculations", feature: "Labor Rate & Independent After-Hours Multipliers", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricing & Calculations", feature: "Saved Quotes, Duplication & Recalculation", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricebook Automation", feature: "Single-Service Creation", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricebook Automation", feature: "Bulk Installation & Repair Repricing", starter: "Not included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricebook Automation", feature: "Price Change History & Rollback", starter: "Not included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricebook Automation", feature: "Automatic Technician Pay Synchronization", starter: "Manual pay rates", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricebook Automation", feature: "Priority Pricebook Processing", starter: "Standard queue", growth: "Standard queue", pro: "Priority queue", enterprise: "Priority queue" },
  { category: "Business Controls", feature: "Financing, Commission & Payroll Burden Policies", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Business Controls", feature: "Advanced User Roles & Pricing Permissions", starter: "Not included", growth: "Not included", pro: "Included", enterprise: "Included" },
  { category: "Business Controls", feature: "Minimum Margin Protection & Manager Approvals", starter: "Not included", growth: "Not included", pro: "Included", enterprise: "Included" },
  { category: "Business Controls", feature: "Multi-Brand Policy Templates & Custom SLA", starter: "Not included", growth: "Not included", pro: "Not included", enterprise: "Negotiated" },
];

export const COMMERCIAL_PRICING_FAQS: Array<{ q: string; a: string }> = [
  {
    q: "Do I need an active ServiceTitan subscription to use Pricebook Calc?",
    a: "Yes. Pricebook Calc connects to your company's ServiceTitan environment to read catalog items, synchronize technician pay (on Growth and above), and publish new services. Bulk price updates are available on Growth and above.",
  },
  {
    q: "What ServiceTitan API access is required?",
    a: "Your workspace administrator connects a ServiceTitan API application with Pricebook access for reading and updating services, plus Technician and Payroll read permissions on Growth and above if you enable automatic technician pay synchronization.",
  },
  {
    q: "Do all plans use the same financial pricing accuracy?",
    a: "Yes. Every plan — from Starter through Enterprise — runs our complete financial pricing engine, including payroll burden, billable labor utilization, commissions, financing recovery, sales tax, and independent After Hours technician pay and selling-price multipliers.",
  },
  {
    q: "How are active managed pricebook services counted?",
    a: "Managed services are counted by distinct active ServiceTitan service ID within your workspace and tenant. Repricing the same service multiple times never consumes additional capacity, and materials, equipment, saved quotes, or failed calculations are never counted.",
  },
  {
    q: "What happens to my service capacity if a service is deactivated or deleted in ServiceTitan?",
    a: "When synchronization authoritatively confirms that a previously managed service is inactive or deleted in ServiceTitan, its capacity slot is released automatically while preserving your historical quotes and price-change records. If that service is later reactivated, it reacquires a capacity slot before further updates.",
  },
  {
    q: "How does technician compensation work on Starter versus Growth and above?",
    a: "Starter uses administrator-configured manual technician pay rates (or policy-authorized temporary inputs) for hourly pricing. Growth, Multi-Location / Pro, and Enterprise include automatic ServiceTitan technician pay synchronization with manual fallback protection if ServiceTitan is temporarily unavailable.",
  },
  {
    q: "Can I upgrade my plan or add more ServiceTitan tenants as my business grows?",
    a: "Yes. You can move to a higher tier as your team, active service count, or automation needs expand. On Multi-Location / Pro, 3 ServiceTitan tenants are included and additional tenants can be added at $149/month or $1,490/year each.",
  },
  {
    q: "What happens if my workspace reaches a plan limit?",
    a: "You can always continue viewing historical quotes, and plans with bulk repricing can continue repricing already-managed active services. Adding new distinct services above your tier allowance requires either releasing inactive services or upgrading your plan.",
  },
  {
    q: "How are subscription changes, downgrades, and cancellations handled?",
    a: "Workspace owners manage subscription settings from Workspace Billing. We never silently weaken active financial controls such as minimum gross margin floors or user write permissions on a downgrade — any conflict is flagged for explicit administrator review first.",
  },
  {
    q: "Is Guided Onboarding & Financial Calibration required?",
    a: "No. Guided Onboarding ($500–$1,500 one-time) is optional, explicitly disclosed before billing, and automatically waived on annual Growth and Multi-Location / Pro subscriptions.",
  },
  {
    q: "How do Enterprise / PE and Consultant Partner agreements work?",
    a: "Enterprise / PE agreements (starting at $1,500+/month) are custom-scoped for multi-brand operators with organization-scoped corporate administration. The Consultant Partner Program ($399/month base + $75/month per authorized client tenant, monthly billing) requires manual approval and explicit client workspace authorization.",
  },
  {
    q: "How is my company's data protected?",
    a: "Every customer operates inside an isolated private workspace with encrypted ServiceTitan credentials, role-based access controls, and full operational audit trails. Enterprise corporate administration is strictly scoped to your authorized businesses.",
  },
  {
    q: "Is Pricebook Calc owned by or affiliated with ServiceTitan?",
    a: "No. Pricebook Calc is an independent software product built for home service contractors who use ServiceTitan. It is not owned by, endorsed by, or certified by ServiceTitan.",
  },
  {
    q: "What is the Founding Customer Program and who is eligible?",
    a: `The Founding Customer Program offers ${FOUNDING_DISCOUNT_PERCENT}% off eligible Starter, Growth, and Multi-Location / Pro base subscriptions for the first ${FOUNDING_DURATION_MONTHS} months, limited to ${FOUNDING_MAX_QUALIFYING_ORGS} qualifying customer organizations. Founding customers may also share direct product feedback to help inform future development.`,
  },
  {
    q: "How long does the founding discount last, and what happens after the first year?",
    a: "The 25% founding discount applies for the first 12 months of a qualifying paid subscription. After the first 12 months, the subscription renews at the applicable standard subscription price (for example, currently $790/year for Starter annual, $2,490/year for Growth annual, or $5,990/year for Pro annual), subject to applicable subscription terms.",
  },
  {
    q: "Can annual billing receive the founding discount, and are additional tenants or onboarding discounted?",
    a: "Yes — both monthly and annual billing are eligible, and the 25% founding discount applies on top of the standard annual base price. Additional Multi-Location / Pro tenants ($149/month or $1,490/year), optional Guided Onboarding fees, Enterprise agreements, and Consultant Partner plans are excluded from the founding discount.",
  },
  {
    q: "Does joining the Founding Customer waitlist require payment or reserve a membership?",
    a: "No payment is required to join the waitlist, and submitting the waitlist form does not create an account, charge a card, or automatically reserve a founding membership. Waitlist inquiries are reviewed in order as commercial enrollment opens.",
  },
];

export function resolvePlanCapabilities(planId: PlanId | null | undefined): PlanFeatureEntitlements {
  if (planId && planId in COMMERCIAL_PLAN_CATALOG) {
    return COMMERCIAL_PLAN_CATALOG[planId as ActivePlanId].features;
  }
  // Legacy / grandfathered workspaces ('individual', 'business') preserve current financial governance
  // and capabilities until an explicitly approved migration policy is established.
  return {
    autoTechCompSync: true,
    manualTechCompAllowed: true,
    bulkRepricing: true,
    controlledRollback: true,
    singleItemPush: true,
    granularRbac: true,
    minGmGovernance: true,
    priorityQueueConcurrency: false,
    maxQueueConcurrency: 10,
    pricebookItemLimit: null,
    unlimitedSeats: false,
    afterHoursIndependentMultipliers: true,
    crossBrandTemplates: false,
    isLegacyPlan: planId === "individual" || planId === "business",
  };
}

export function isPlanWithUnlimitedSeats(planId: PlanId): boolean {
  return planId === "pro" || planId === "enterprise" || planId === "consultant_partner";
}

export function pricingErrors(plan: PlanId, p: PriceDefinition, authorizedAccess = false) {
  const errors: string[] = [];
  if (p.includedSeats === null) errors.push("Set included user seats.");
  if (p.includedTenants === null) errors.push("Set included ServiceTitan tenants.");
  if (plan === "individual" && p.includedSeats !== 1) errors.push("Individual permits exactly one licensed owner.");
  const intervals: ("monthly" | "annual")[] = plan === "consultant_partner" ? ["monthly"] : ["monthly", "annual"];
  for (const interval of intervals) {
    const price = p[interval];
    if (price.baseCents === null || (!authorizedAccess && price.baseCents <= 0)) errors.push(`Set an explicit ${interval} base price${authorizedAccess ? "" : " greater than zero"}.`);
    if (price.tenantCents === null) errors.push(`Set the ${interval} additional-tenant price.`);
    if (plan !== "individual" && !isPlanWithUnlimitedSeats(plan) && price.seatCents === null) errors.push(`Set the ${interval} additional-seat price.`);
  }
  return errors;
}

export interface GovernanceDowngradeConflict {
  code: string;
  control: string;
  detail: string;
  resolution: string;
}

export interface PriceVersion {
  pricingMode: "test" | "live" | "unscoped";
  id: number; planId: PlanId; revision: number; state: string; pricing: PriceDefinition;
  effectiveAt: string | null; createdAt: string; syncStatus: string;
}
export interface PricingAgreement {
  pricingMode: "test" | "live" | "unscoped";
  id: number; workspaceId: number; workspaceName: string; planId: PlanId;
  kind: "custom" | "enterprise" | "complimentary"; state: string; pricing: PriceDefinition;
  fixedDiscountCents: number | null; percentDiscountBps: number | null;
  startsAt: string; expiresAt: string | null; priceLockUntil: string | null;
  indefinitePriceLock: boolean; returnPriceVersionId: number | null; reason: string;
  createdAt: string;
}
export interface Entitlements {
  workspaceId: number; status: string; planId: PlanId | null; hasAccess: boolean;
  administratorExempt: boolean; customerPreview: boolean; reason: string;
  includedSeats: number | null; additionalSeats: number; seatLimit: number | null; seatsUsed: number;
  includedTenants: number | null; additionalTenants: number; tenantLimit: number | null; tenantsUsed: number;
  canInvite: boolean; overSeatLimit: boolean; overTenantLimit: boolean; expiresAt: string | null;
  features?: PlanFeatureEntitlements;
}
export interface BillingSummary {
  pricingMode: "test" | "live";
  plans: { id: PlanId; label: string; available: boolean; isLegacy?: boolean; tierOrder?: number; versions: PriceVersion[] }[];
  workspaces: { id: number; name: string; ownerEmail: string }[];
  subscriptions: { workspaceId: number; workspaceName: string; ownerEmail: string; planId: PlanId | null; status: string; agreementId: number | null; additionalSeats: number; additionalTenants: number }[];
  agreements: PricingAgreement[];
  audit: { id: number; action: string; workspaceId: number | null; actorName: string | null; reason: string; createdAt: string; before: unknown; after: unknown }[];
  metrics: {
    activeSubscriptions: number;
    starter?: number;
    growth?: number;
    pro?: number;
    consultantPartner?: number;
    individual: number;
    business: number;
    enterprise: number;
    complimentary: number;
    mrrCents: number | null;
    arrCents: number | null;
  };
  stripe: { connected: boolean; mode: "test"; message: string };
  launch: { publicWaitlistOpen: boolean; publicRegistrationOpen: boolean; customerCheckoutEnabled: boolean; liveBillingEnabled: boolean; productionEnforcementEnabled: boolean };
  readiness: { id: string; label: string; state: "passed" | "pending" | "blocked"; detail: string }[];
}
export interface CustomerBilling {
  workspace: { id: number; name: string; owner: boolean };
  entitlements: Entitlements; pricing: PriceDefinition | null;
  workspaces: { id: number; name: string; role: string; status: string; subscriptionStatus: string }[];
  checkoutEnabled: boolean; availablePlans: never[]; message: string;
}
