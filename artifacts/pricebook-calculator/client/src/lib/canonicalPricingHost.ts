export const CANONICAL_PRODUCTION_HOST = "pricebook-calc.com" as const;
export const CANONICAL_PRODUCTION_PRICING_URL = `https://${CANONICAL_PRODUCTION_HOST}/pricing` as const;

export const RECOGNIZED_ALTERNATE_PRODUCTION_HOSTS = [
  "www.pricebook-calc.com",
  "pricebook-calc.replit.app",
  "notify.pricebook-calc.com",
] as const;

const ALTERNATE_HOST_SET = new Set<string>(RECOGNIZED_ALTERNATE_PRODUCTION_HOSTS);

export type PublicInquiryKind = "founding_customer" | "enterprise" | "consultant_partner";
export type PreselectedWaitlistPlan = "starter" | "growth" | "pro";

const ALLOWED_INQUIRY_KINDS = new Set<string>([
  "founding_customer",
  "enterprise",
  "consultant_partner",
]);

const ALLOWED_WAITLIST_PLANS = new Set<string>(["starter", "growth", "pro"]);

export function isAlternateProductionOrigin(hostname: string | undefined | null): boolean {
  if (!hostname || typeof hostname !== "string") return false;
  return ALTERNATE_HOST_SET.has(hostname.trim().toLowerCase());
}

/**
 * Builds a strictly allowlisted canonical pricing URL on https://pricebook-calc.com/pricing.
 * Never accepts arbitrary redirect hosts/paths and never carries personal information.
 */
export function buildCanonicalPricingInquiryUrl(
  inquiryType?: PublicInquiryKind,
  preselectedPlan?: PreselectedWaitlistPlan,
): string {
  const params = new URLSearchParams();
  if (inquiryType && ALLOWED_INQUIRY_KINDS.has(inquiryType)) {
    params.set("inquiry", inquiryType);
    if (
      inquiryType === "founding_customer" &&
      preselectedPlan &&
      ALLOWED_WAITLIST_PLANS.has(preselectedPlan)
    ) {
      params.set("plan", preselectedPlan);
    }
  }
  const qs = params.toString();
  return qs ? `${CANONICAL_PRODUCTION_PRICING_URL}?${qs}` : CANONICAL_PRODUCTION_PRICING_URL;
}

/**
 * Parses allowlisted inquiry navigation parameters from window.location.search on the canonical pricing page.
 * Ignores any unknown or non-allowlisted parameters.
 */
export function parseCanonicalPricingInquiryParams(search: string | undefined | null): {
  inquiryType: PublicInquiryKind | null;
  preselectedPlan: PreselectedWaitlistPlan | null;
} {
  if (!search || typeof search !== "string") {
    return { inquiryType: null, preselectedPlan: null };
  }
  const params = new URLSearchParams(search);
  const rawType = params.get("inquiry");
  const inquiryType: PublicInquiryKind | null =
    rawType && ALLOWED_INQUIRY_KINDS.has(rawType) ? (rawType as PublicInquiryKind) : null;
  const rawPlan = params.get("plan");
  const preselectedPlan: PreselectedWaitlistPlan | null =
    inquiryType === "founding_customer" && rawPlan && ALLOWED_WAITLIST_PLANS.has(rawPlan)
      ? (rawPlan as PreselectedWaitlistPlan)
      : null;
  return { inquiryType, preselectedPlan };
}
