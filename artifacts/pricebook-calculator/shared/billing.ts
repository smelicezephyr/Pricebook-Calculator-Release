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
      "Single-item ServiceTitan creation & repricing + Saved Quotes",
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

export interface FeatureComparisonRow {
  category: string;
  feature: string;
  starter: string;
  growth: string;
  pro: string;
  enterprise: string;
}

export const COMMERCIAL_FEATURE_COMPARISON: FeatureComparisonRow[] = [
  { category: "Scale & Allowances", feature: "Included ServiceTitan Tenants", starter: "1", growth: "1", pro: "3 (+$149/mo each)", enterprise: "5+ (Custom)" },
  { category: "Scale & Allowances", feature: "Licensed User Seats", starter: "2 users", growth: "5 users", pro: "Unlimited", enterprise: "Unlimited" },
  { category: "Scale & Allowances", feature: "Managed Pricebook Items", starter: "Up to 500", growth: "Up to 5,000", pro: "Unlimited*", enterprise: "Unlimited*" },
  { category: "Pricing Accuracy", feature: "Forward & Reverse Engines (System & Repair)", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricing Accuracy", feature: "Labor Rate & Independent After Hours Multipliers", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Pricing Accuracy", feature: "Saved Quotes, Duplication & Recalculation", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "ServiceTitan Automation", feature: "Single-Item Creation & Repricing", starter: "Included", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "ServiceTitan Automation", feature: "Bulk Installation & Repair Repricing", starter: "—", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "ServiceTitan Automation", feature: "Controlled Rollback & Audit History", starter: "—", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "ServiceTitan Automation", feature: "Technician Compensation Source", starter: "Manual (Admin / Policy)", growth: "Direct ServiceTitan Sync", pro: "Direct ServiceTitan Sync", enterprise: "Direct ServiceTitan Sync" },
  { category: "Governance & Operations", feature: "Configurable Financing, Commission & Burden Policies", starter: "Standard", growth: "Included", pro: "Included", enterprise: "Included" },
  { category: "Governance & Operations", feature: "Granular RBAC (Calculate vs ServiceTitan Write)", starter: "—", growth: "—", pro: "Included", enterprise: "Included" },
  { category: "Governance & Operations", feature: "Minimum Gross Margin Enforcement & Overrides", starter: "—", growth: "—", pro: "Included", enterprise: "Included" },
  { category: "Governance & Operations", feature: "Priority Job Queue Scheduling", starter: "Standard", growth: "Standard", pro: "Priority (Fair-Queued)", enterprise: "Priority (Fair-Queued)" },
  { category: "Governance & Operations", feature: "Corporate Multi-Brand Templates & Custom SLA", starter: "—", growth: "—", pro: "—", enterprise: "Negotiated" },
];

export const COMMERCIAL_PRICING_FAQS: Array<{ q: string; a: string }> = [
  {
    q: "Do lower tiers use simplified or less accurate pricing math?",
    a: "No. Every plan — from Starter through Enterprise — executes the exact same full-accuracy financial pricing engine, including payroll burden, billable labor utilization, commissions, financing recovery, sales tax, and independent After Hours technician pay and selling-price multipliers.",
  },
  {
    q: "How are managed pricebook items counted?",
    a: "Managed pricebook items are counted by distinct ServiceTitan service ID per workspace and tenant. Repricing the same service multiple times never consumes additional capacity, and materials, equipment, saved quotes, or failed calculations are never counted against your service limit.",
  },
  {
    q: "How does technician compensation work on Starter versus Growth and above?",
    a: "Starter supports hourly pricing using administrator-configured manual technician pay rates (or policy-authorized temporary inputs) without automatic ServiceTitan payroll synchronization. Growth, Multi-Location / Pro, and Enterprise include direct ServiceTitan technician compensation sync with manual fallback protection.",
  },
  {
    q: "What happens if we downgrade a workspace that already enforces minimum gross margin or RBAC rules?",
    a: "We never silently disable or weaken your existing financial governance controls. If a requested downgrade conflicts with an active minimum gross margin floor or granular ServiceTitan write restrictions, the change is paused with a clear resolution path so an administrator can review intentionally.",
  },
  {
    q: "Is Guided Onboarding mandatory?",
    a: "No. Guided Onboarding & Financial Calibration ($500–$1,500 one-time) is optional, explicitly disclosed prior to billing, and automatically waived on annual Growth and Multi-Location / Pro subscriptions.",
  },
  {
    q: "How do Enterprise / PE and Consultant Partner agreements differ from self-service plans?",
    a: "Starter, Growth, and Multi-Location / Pro are designed for self-service Stripe subscriptions once launch opens. Enterprise / PE (starting at $1,500+/mo) is provisioned via negotiated corporate agreements with strictly isolated organization-level administration, and the Consultant Partner Program ($399/mo + $75/mo per authorized client tenant) is approval-based with explicit client workspace authorization.",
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
  launch: { publicRegistrationOpen: boolean; customerCheckoutEnabled: boolean; liveBillingEnabled: boolean; productionEnforcementEnabled: boolean };
  readiness: { id: string; label: string; state: "passed" | "pending" | "blocked"; detail: string }[];
}
export interface CustomerBilling {
  workspace: { id: number; name: string; owner: boolean };
  entitlements: Entitlements; pricing: PriceDefinition | null;
  workspaces: { id: number; name: string; role: string; status: string; subscriptionStatus: string }[];
  checkoutEnabled: boolean; availablePlans: never[]; message: string;
}
