import { z } from "zod";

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
  pricebookItemLimit: number | null; // null = unlimited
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
  monthlyBaseCents: number | null; // null = custom
  annualBaseCents: number | null;  // null = custom
  additionalTenantMonthlyCents: number | null;
  additionalTenantAnnualCents: number | null;
  includedTenants: number;
  includedSeats: number | null; // null = unlimited
  pricebookItemLimit: number | null; // null = unlimited
  onboardingFeeNote: string;
  highlights: string[];
  features: PlanFeatureEntitlements;
}

/**
 * Authoritative Phase 5 vertical SaaS commercial packaging specification.
 * Note: Displaying catalog definitions does NOT activate Stripe Checkout or live billing;
 * actual Stripe pricing still requires explicit administrator-approved billing_price_versions.
 */
export const COMMERCIAL_PLAN_CATALOG: Record<ActivePlanId, CommercialTierSpec> = {
  starter: {
    id: "starter",
    label: "Starter",
    tagline: "Core financial pricing accuracy for 1–3 truck shops",
    targetAudience: "1–3 truck shops and new ServiceTitan users",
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
      "Up to 500 pricebook items",
      "Forward & Reverse System and Repair pricing engines",
      "Labor Rate & Independent After Hours multipliers",
      "Single-item ServiceTitan push & Saved Quotes",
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
    monthlyBaseCents: 24900,
    annualBaseCents: 249000,
    additionalTenantMonthlyCents: 14900,
    additionalTenantAnnualCents: 149000,
    includedTenants: 1,
    includedSeats: 5,
    pricebookItemLimit: 5000,
    onboardingFeeNote: "Guided Onboarding ($500–$1,500) waived on annual plans",
    highlights: [
      "1 ServiceTitan tenant & 5 user seats",
      "Up to 5,000 pricebook items",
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
    monthlyBaseCents: 59900,
    annualBaseCents: 599000,
    additionalTenantMonthlyCents: 14900,
    additionalTenantAnnualCents: 149000,
    includedTenants: 3,
    includedSeats: null,
    pricebookItemLimit: null,
    onboardingFeeNote: "Guided Onboarding ($500–$1,500) waived on annual plans",
    highlights: [
      "Up to 3 ServiceTitan tenants included (+$149/mo or +$1,490/yr each additional)",
      "Unlimited users & unlimited pricebook items",
      "Granular RBAC separating calculation access from ServiceTitan write permissions",
      "Company-wide minimum gross margin enforcement & managerial override workflows",
      "Priority durable job queue concurrency",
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
    tagline: "Centralized corporate governance for franchises & PE platforms",
    targetAudience: "Franchises and PE-backed multi-brand platforms (5+ locations/brands)",
    monthlyBaseCents: null,
    annualBaseCents: null,
    additionalTenantMonthlyCents: null,
    additionalTenantAnnualCents: null,
    includedTenants: 5,
    includedSeats: null,
    pricebookItemLimit: null,
    onboardingFeeNote: "White-glove financial policy onboarding & custom SLA (starting at $1,500+/mo)",
    highlights: [
      "5+ ServiceTitan tenants, unlimited users & pricebook items",
      "Cross-brand financial policy templates & centralized corporate governance",
      "Platform-level Super Admin controls",
      "Custom SLA & white-glove financial policy onboarding",
      "Full RBAC, minimum gross margin enforcement & priority queue concurrency",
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
    tagline: "Partner packaging for independent ServiceTitan consultants",
    targetAudience: "Independent ServiceTitan consultants managing multiple contractor accounts",
    monthlyBaseCents: 39900,
    annualBaseCents: 399000,
    additionalTenantMonthlyCents: 7500,
    additionalTenantAnnualCents: 75000,
    includedTenants: 1,
    includedSeats: null,
    pricebookItemLimit: null,
    onboardingFeeNote: "Partner pricing: $399/mo base + $75/mo per client ServiceTitan tenant",
    highlights: [
      "$399/mo base + $75/mo per client ServiceTitan tenant",
      "Unlimited users & unlimited pricebook items",
      "Direct ServiceTitan technician compensation sync",
      "Bulk repricing, controlled rollback & granular RBAC",
      "Priority job queue concurrency",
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
  for (const interval of ["monthly", "annual"] as const) {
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
