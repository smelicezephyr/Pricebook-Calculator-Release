import { z } from "zod";

export const planIdSchema = z.enum(["individual", "business", "enterprise"]);
export type PlanId = z.infer<typeof planIdSchema>;
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();
const interval = z.object({ baseCents: amount, seatCents: amount, tenantCents: amount }).strict();
export const priceDefinitionSchema = z.object({
  currency: z.literal("USD"),
  includedSeats: z.number().int().min(1).max(100000).nullable(),
  includedTenants: z.number().int().min(0).max(100000).nullable(),
  monthly: interval, annual: interval,
}).strict();
export type PriceDefinition = z.infer<typeof priceDefinitionSchema>;
export const blankPricing = (): PriceDefinition => ({
  currency: "USD", includedSeats: null, includedTenants: null,
  monthly: { baseCents: null, seatCents: null, tenantCents: null },
  annual: { baseCents: null, seatCents: null, tenantCents: null },
});
export function pricingErrors(plan: PlanId, p: PriceDefinition, authorizedAccess = false) {
  const errors: string[] = [];
  if (p.includedSeats === null) errors.push("Set included user seats.");
  if (p.includedTenants === null) errors.push("Set included ServiceTitan tenants.");
  if (plan === "individual" && p.includedSeats !== 1) errors.push("Individual permits exactly one licensed owner.");
  for (const interval of ["monthly", "annual"] as const) {
    const price = p[interval];
    if (price.baseCents === null || (!authorizedAccess && price.baseCents <= 0)) errors.push(`Set an explicit ${interval} base price${authorizedAccess ? "" : " greater than zero"}.`);
    if (price.tenantCents === null) errors.push(`Set the ${interval} additional-tenant price.`);
    if (plan !== "individual" && price.seatCents === null) errors.push(`Set the ${interval} additional-seat price.`);
  }
  return errors;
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
}
export interface BillingSummary {
  pricingMode: "test" | "live";
  plans: { id: PlanId; label: string; available: boolean; versions: PriceVersion[] }[];
  workspaces: { id: number; name: string; ownerEmail: string }[];
  subscriptions: { workspaceId: number; workspaceName: string; ownerEmail: string; planId: PlanId | null; status: string; agreementId: number | null; additionalSeats: number; additionalTenants: number }[];
  agreements: PricingAgreement[];
  audit: { id: number; action: string; workspaceId: number | null; actorName: string | null; reason: string; createdAt: string; before: unknown; after: unknown }[];
  metrics: { activeSubscriptions: number; individual: number; business: number; enterprise: number; complimentary: number; mrrCents: number | null; arrCents: number | null };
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
