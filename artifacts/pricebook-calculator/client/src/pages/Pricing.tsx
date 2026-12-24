import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  Minus,
  Sparkles,
  Clock,
  Building2,
  Users,
  ArrowRight,
  CheckCircle2,
  X,
} from "lucide-react";
import clsx from "clsx";
import horizontalLogo from "@assets/Logo_-_Horizontal_1772750848213.png";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PricingStickyHeader } from "@/components/pricing/PricingStickyHeader";
import { PricingFaqSection } from "@/components/pricing/PricingFaqSection";
import { BackToTopButton } from "@/components/pricing/BackToTopButton";
import { InquiryConsent } from "@/components/pricing/InquiryConsent";
import { INQUIRY_DISCLOSURE_VERSION } from "@shared/inquiryConsent";
import { PRIVACY_CONTACT_EMAIL, SALES_CONTACT_EMAIL, SUPPORT_CONTACT_EMAIL } from "@shared/publicContact";
import { INQUIRY_CHANNEL_CLOSED } from "@shared/inquiryChannels";
import {
  CANONICAL_PRODUCTION_HOST,
  CANONICAL_PRODUCTION_PRICING_URL,
  buildCanonicalPricingInquiryUrl,
  isAlternateProductionOrigin,
  parseCanonicalPricingInquiryParams,
} from "@/lib/canonicalPricingHost";
import {
  COMMERCIAL_CATALOG_VERSION,
  COMMERCIAL_PLAN_CATALOG,
  COMMERCIAL_FEATURE_COMPARISON,
  COMMERCIAL_PRICING_FAQS,
  FOUNDING_DISCOUNT_PERCENT,
  FOUNDING_DURATION_MONTHS,
  FOUNDING_MAX_QUALIFYING_ORGS,
  GUIDED_ONBOARDING_POLICY,
  computePlanPricingTotals,
  computeFoundingPlanPricing,
  type ActivePlanId,
  type FeatureComparisonRow,
} from "@shared/billing";

const CORE_TIERS: ActivePlanId[] = ["starter", "growth", "pro", "enterprise"];
const COMPARISON_CATEGORIES: FeatureComparisonRow["category"][] = [
  "Business Capacity",
  "Pricing & Calculations",
  "Pricebook Automation",
  "Business Controls",
];

const fmtWholeDollars = (cents: number | null) =>
  cents === null ? "Custom" : `$${Math.round(cents / 100).toLocaleString()}`;

const fmtExactDollars = (cents: number | null) => {
  if (cents === null) return "Custom";
  const dollars = cents / 100;
  return `$${dollars.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

// Customer-facing cumulative highlights (preserving exact underlying entitlements)
const CARD_CONTENT: Record<
  ActivePlanId,
  {
    subtitle: string;
    cumulativeLead?: string;
    benefits: string[];
    activeCta: string;
  }
> = {
  starter: {
    subtitle: "For 1–3 truck shops getting started with ServiceTitan pricing",
    benefits: [
      "1 ServiceTitan tenant & up to 2 users",
      "Manage up to 500 active pricebook services",
      "Complete financial pricing engine for installs & repairs",
      "Single-service creation, repricing & saved quotes",
      "Labor rate & independent After Hours multipliers",
      "Administrator-configured manual technician pay rates",
    ],
    activeCta: "Get Started",
  },
  growth: {
    subtitle: "For established contractors scaling pricebook automation",
    cumulativeLead: "Everything in Starter, plus:",
    benefits: [
      "Up to 5 users & up to 5,000 active pricebook services",
      "Bulk installation & repair pricebook repricing",
      "Price change history and controlled rollback",
      "Automatic technician pay synchronization",
      "Custom financing, commission & burden policies",
    ],
    activeCta: "Choose Growth",
  },
  pro: {
    subtitle: "For multi-branch operators & regional service companies",
    cumulativeLead: "Everything in Growth, plus:",
    benefits: [
      "3 ServiceTitan tenants included (add more anytime)",
      "Unlimited users & unlimited active pricebook services",
      "Advanced user roles and pricing permissions",
      "Minimum margin protection and manager approvals",
      "Priority pricebook processing",
    ],
    activeCta: "Choose Pro",
  },
  enterprise: {
    subtitle: "For franchises & multi-brand platforms (5+ locations)",
    cumulativeLead: "Everything in Pro, plus negotiated corporate capabilities:",
    benefits: [
      "5+ ServiceTitan tenants under a negotiated agreement",
      "Centralized administration across your authorized businesses",
      "Cross-brand policy templates (negotiated implementation)",
      "Custom SLA & white-glove financial policy onboarding",
      "Dedicated onboarding & multi-location scoping",
    ],
    activeCta: "Contact Sales",
  },
  consultant_partner: {
    subtitle: "Approval-based program for independent ServiceTitan consultants",
    benefits: [],
    activeCta: "Apply for Partner Program",
  },
};

interface PublicPricingResponse {
  catalogVersion: string;
  plans: typeof COMMERCIAL_PLAN_CATALOG;
  featureComparison: typeof COMMERCIAL_FEATURE_COMPARISON;
  guidedOnboarding: typeof GUIDED_ONBOARDING_POLICY;
  faqs: typeof COMMERCIAL_PRICING_FAQS;
  launch: {
    publicRegistrationOpen: boolean;
    publicWaitlistOpen?: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
  waitlist?: {
    foundingOpen: boolean;
  };
  inquiries?: {
    enterpriseOpen: boolean;
    consultantPartnerOpen: boolean;
  };
  campaign?: {
    key: string;
    configured: boolean;
    status: "pre_launch" | "open" | "paused" | "ended";
    lifecycleState: string | null;
    waitlistOpen: boolean;
    enrollmentOpen: boolean;
    allocationsAvailable: boolean;
    capacityExhausted: boolean;
    discountPercent: number;
    durationMonths: number;
    maxQualifyingOrgs: number;
  };
}

export function defaultTenantCountForInquiryType(kind: "founding_customer" | "enterprise" | "consultant_partner"): string {
  return kind === "founding_customer" ? "1 location" : "5–10 locations";
}

export default function Pricing() {
  const initialInterval = (() => {
    if (typeof window === "undefined") return "annual" as const;
    const p = new URLSearchParams(window.location.search).get("interval");
    return p === "monthly" ? ("monthly" as const) : ("annual" as const);
  })();

  const [interval, setInterval] = useState<"monthly" | "annual">(initialInterval);
  const [pricingMode, setPricingMode] = useState<"standard" | "founding">(() => {
    if (typeof window === "undefined") return "founding";
    return new URLSearchParams(window.location.search).get("promo") === "standard" ? "standard" : "founding";
  });
  const [proExtraTenants, setProExtraTenants] = useState(() => {
    if (typeof window === "undefined") return 0;
    const n = Number(new URLSearchParams(window.location.search).get("extraTenants"));
    return Number.isInteger(n) && n >= 0 && n <= 20 ? n : 0;
  });

  // Mobile 2-plan comparison selectors (defaults to Growth vs Pro per P5-007)
  const [mobilePlanA, setMobilePlanA] = useState<ActivePlanId>("growth");
  const [mobilePlanB, setMobilePlanB] = useState<ActivePlanId>("pro");

  // Partner pricing estimator (informational only: $399 + $75 * client tenants)
  const [partnerClientTenants, setPartnerClientTenants] = useState(5);

  // Inquiry modals (Founding Waitlist, Enterprise, Consultant Partner) + Footer legal/support dialog
  const [activeModal, setActiveModal] = useState<null | "founding_customer" | "enterprise" | "consultant_partner" | "privacy" | "terms" | "support">(null);
  const [waitlistPlan, setWaitlistPlan] = useState<"starter" | "growth" | "pro">("growth");
  const [contactConsent, setContactConsent] = useState(false);
  const [marketingConsent, setMarketingConsent] = useState(false);
  const [websiteTrap, setWebsiteTrap] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] = useState<{ ok: boolean; message: string } | null>(null);
  const modalPanelRef = useRef<HTMLDivElement | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);

  // Shared inquiry form state
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [businessEmail, setBusinessEmail] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [companyWebsite, setCompanyWebsite] = useState("");
  const [tenantCountLabel, setTenantCountLabel] = useState("5–10 locations");
  const [annualRevenueRange, setAnnualRevenueRange] = useState("");
  const [anticipatedClientTenants, setAnticipatedClientTenants] = useState("");
  const [requirements, setRequirements] = useState("");

  const pricingQuery = useQuery<PublicPricingResponse>({
    queryKey: ["/api/public/pricing"],
    queryFn: async () => {
      const res = await fetch("/api/public/pricing");
      if (!res.ok) throw new Error("Unable to load pricing");
      return res.json();
    },
    staleTime: 60_000,
  });

  useEffect(() => {
    document.title = "Pricing — Pricebook Calc";
  }, []);

  const catalog = pricingQuery.data?.plans ?? COMMERCIAL_PLAN_CATALOG;
  const catalogVersion = pricingQuery.data?.catalogVersion ?? COMMERCIAL_CATALOG_VERSION;
  const featureRows = pricingQuery.data?.featureComparison ?? COMMERCIAL_FEATURE_COMPARISON;
  const faqs = pricingQuery.data?.faqs ?? COMMERCIAL_PRICING_FAQS;
  const launch = pricingQuery.data?.launch ?? {
    publicRegistrationOpen: false,
    publicWaitlistOpen: false,
    customerCheckoutEnabled: false,
    liveBillingEnabled: false,
    productionEnforcementEnabled: false,
  };
  const checkoutOpen = launch.publicRegistrationOpen && launch.customerCheckoutEnabled;
  const foundingWaitlistOpen = Boolean(pricingQuery.data?.waitlist?.foundingOpen);
  const campaign = pricingQuery.data?.campaign;
  const campaignStatus = campaign?.status ?? "pre_launch";
  const campaignEnded = campaignStatus === "ended";
  const campaignPaused = campaignStatus === "paused";
  const campaignCapacityExhausted = Boolean(campaign?.capacityExhausted);
  // Anything not explicitly reported open is closed. The server enforces the same rule on every submission.
  const enterpriseOpen = pricingQuery.data?.inquiries?.enterpriseOpen === true;
  const partnerOpen = pricingQuery.data?.inquiries?.consultantPartnerOpen === true;
  const channelOpen = { founding_customer: foundingWaitlistOpen, enterprise: enterpriseOpen, consultant_partner: partnerOpen };
  const closedNotice = (kind: "enterprise" | "consultant_partner", className: string) =>
    !pricingQuery.isLoading && !channelOpen[kind]
      ? <p className={className} data-testid={`closed-note-${kind}`}>{INQUIRY_CHANNEL_CLOSED[kind].message}</p>
      : null;

  useEffect(() => {
    if (campaignEnded && pricingMode === "founding") {
      setPricingMode("standard");
    }
  }, [campaignEnded, pricingMode]);

  useEffect(() => {
    if (!activeModal) return;
    modalPanelRef.current?.focus();
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setActiveModal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      lastTriggerRef.current?.focus?.();
    };
  }, [activeModal]);

  const alternateOrigin =
    typeof window !== "undefined" && isAlternateProductionOrigin(window.location.hostname);
  const autoOpenedFromQueryRef = useRef(false);

  const openInquiryModal = (kind: "founding_customer" | "enterprise" | "consultant_partner", preselectedPlan?: "starter" | "growth" | "pro") => {
    if (kind === "founding_customer" && !foundingWaitlistOpen) return;
    if (alternateOrigin) {
      // Direct visitors on recognized alternate production origins to https://pricebook-calc.com/pricing
      // BEFORE entering any personal inquiry data; preserve only allowlisted inquiry/plan intent.
      window.location.assign(buildCanonicalPricingInquiryUrl(kind, preselectedPlan));
      return;
    }
    lastTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSubmitResult(null);
    setContactConsent(false);
    setMarketingConsent(false);
    setWebsiteTrap("");
    setTenantCountLabel(defaultTenantCountForInquiryType(kind));
    if (preselectedPlan) setWaitlistPlan(preselectedPlan);
    setActiveModal(kind);
    void pricingQuery.refetch(); // Availability may have changed since the page loaded.
  };

  useEffect(() => {
    if (alternateOrigin || autoOpenedFromQueryRef.current || pricingQuery.isLoading) return;
    if (typeof window === "undefined") return;
    const { inquiryType, preselectedPlan } = parseCanonicalPricingInquiryParams(window.location.search);
    if (!inquiryType) return;
    autoOpenedFromQueryRef.current = true;
    if (inquiryType !== "founding_customer" || foundingWaitlistOpen) {
      openInquiryModal(inquiryType, preselectedPlan ?? undefined);
    } else {
      setActiveModal(inquiryType); // Shows the closed notice instead of ignoring the link.
    }
    // Remove navigation-only inquiry/plan query params from the address bar cleanly
    const cleaned = new URL(window.location.href);
    cleaned.searchParams.delete("inquiry");
    cleaned.searchParams.delete("plan");
    window.history.replaceState({}, "", `${cleaned.pathname}${cleaned.search}${cleaned.hash}`);
  }, [alternateOrigin, pricingQuery.isLoading, foundingWaitlistOpen]);

  const handleSelfServeAction = async (planId: ActivePlanId) => {
    if (planId === "enterprise") {
      openInquiryModal("enterprise");
      return;
    }
    if (!checkoutOpen) {
      // Pre-launch: buttons are informational/disabled; never call protected endpoints or create Stripe sessions
      return;
    }
    try {
      const res = await fetch("/api/public/pricing/intent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planId,
          catalogVersion,
          interval,
          additionalTenants: planId === "pro" ? proExtraTenants : 0,
          includeOnboarding: false,
        }),
      });
      const body = await res.json();
      if (res.ok && body?.nextPath) {
        window.location.assign(body.nextPath);
      }
    } catch {
      // Server-side launch checks remain authoritative
    }
  };

  const handleInquirySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeModal !== "founding_customer" && activeModal !== "enterprise" && activeModal !== "consultant_partner") return;
    setSubmitting(true);
    setSubmitResult(null);
    try {
      const consent = { contactConsent, marketingConsent, acknowledgedDisclosureVersion: INQUIRY_DISCLOSURE_VERSION };
      const payload =
        activeModal === "founding_customer"
          ? {
              inquiryType: "founding_customer" as const,
              firstName,
              lastName,
              businessEmail,
              companyName,
              jobTitle,
              tenantCountLabel,
              interestedPlanId: waitlistPlan,
              preferredInterval: interval,
              additionalProTenants: waitlistPlan === "pro" ? proExtraTenants : 0,
              annualRevenueRange,
              requirements,
              ...consent,
              websiteTrap,
            }
          : activeModal === "enterprise"
            ? {
                inquiryType: "enterprise" as const,
                firstName,
                lastName,
                businessEmail,
                companyName,
                jobTitle,
                tenantCountLabel,
                annualRevenueRange,
                requirements,
                ...consent,
                websiteTrap,
              }
            : {
                inquiryType: "consultant_partner" as const,
                firstName,
                lastName,
                businessEmail,
                companyName,
                companyWebsite,
                currentClientTenants: partnerClientTenants,
                anticipatedClientTenants: anticipatedClientTenants.trim() ? Number(anticipatedClientTenants) : null,
                requirements,
                ...consent,
                websiteTrap,
              };

      const res = await fetch("/api/public/inquiries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        // A stale page learns the channel closed: refresh availability so the form is replaced by the notice.
        if (res.status === 403) void pricingQuery.refetch();
        setSubmitResult({ ok: false, message: data?.message ?? "Please check the required fields and try again." });
      } else {
        setSubmitResult({ ok: true, message: data?.message ?? "Thank you. Your inquiry has been received." });
        setRequirements("");
      }
    } catch {
      setSubmitResult({ ok: false, message: "Unable to submit your inquiry right now. Please try again." });
    } finally {
      setSubmitting(false);
    }
  };

  const partnerEstimateCents = 39900 + partnerClientTenants * 7500;

  const formatComparisonValue = (row: FeatureComparisonRow, planId: ActivePlanId) => {
    if (row.feature === "Included ServiceTitan Tenants" && planId === "pro") {
      return interval === "annual"
        ? "3 included (+$1,490/yr each)"
        : "3 included (+$149/mo each)";
    }
    const val = row[planId as "starter" | "growth" | "pro" | "enterprise"];
    return val;
  };

  const renderCellBadge = (val: string) => {
    if (val === "Included") {
      return (
        <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700">
          <Check className="h-4 w-4 shrink-0" /> Included
        </span>
      );
    }
    if (val === "Not included") {
      return (
        <span className="inline-flex items-center gap-1 text-slate-400" aria-label="Not included">
          <Minus className="h-4 w-4" />
        </span>
      );
    }
    return <span>{val}</span>;
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col overflow-x-clip" data-testid="public-pricing-page">
      {/* Sticky Public Pricing Navigation */}
      <PricingStickyHeader
        foundingWaitlistOpen={foundingWaitlistOpen}
        onRequestSeat={() => openInquiryModal("founding_customer", "growth")}
      />

      {alternateOrigin && (
        <div
          role="status"
          data-testid="alternate-origin-canonical-banner"
          className="bg-amber-50 border-b border-amber-200 px-4 py-2.5 text-center text-sm text-amber-950"
        >
          Public inquiry submissions are accepted exclusively on{" "}
          <a
            href={CANONICAL_PRODUCTION_PRICING_URL}
            className="font-semibold underline underline-offset-2 hover:text-amber-800"
          >
            {CANONICAL_PRODUCTION_HOST}
          </a>
          . Selecting an inquiry option will continue there before you enter any information.
        </div>
      )}

      <main className="flex-1">
        {/* Overview Hero + Billing Interval Toggle & Plans */}
        <section id="overview" className="scroll-mt-24 bg-gradient-to-b from-slate-950 via-slate-900 to-blue-950 px-4 py-12 text-white sm:px-6 lg:px-8 lg:py-16">
          <div className="mx-auto max-w-7xl">
            <div className="mx-auto max-w-3xl text-center">
              <p className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3.5 py-1 text-xs font-medium text-blue-100" data-testid="hero-eyebrow">
                Built for home service contractors using ServiceTitan
              </p>
              <h1 className="mt-4 text-3xl font-semibold tracking-[-0.015em] leading-[1.15] sm:text-4xl lg:text-[2.75rem] text-balance" data-testid="hero-headline">
                Profitable pricing. At every scale.
              </h1>
              <p className="mt-3.5 text-sm leading-6 text-slate-200 sm:text-base">
                Protect your margins, automate your pricebook and take control of your company&apos;s financial performance.
              </p>
              {!checkoutOpen ? (
                <div
                  className="mx-auto mt-5 max-w-2xl rounded-xl border border-blue-400/25 bg-blue-950/60 px-4 py-3 text-center"
                  role="status"
                  data-testid="hero-prelaunch-announcement"
                >
                  <p className="text-xs font-semibold tracking-wide text-sky-200 sm:text-sm">
                    Founding Customer enrollment is coming soon
                  </p>
                  <p className="mt-1 text-xs leading-5 text-slate-300">
                    Explore the right plan for your business and request priority access before our commercial launch.
                  </p>
                </div>
              ) : (
                <p className="mt-2 text-xs text-blue-200/90 sm:text-sm">
                  Every plan includes our complete financial pricing engine. Upgrade as your business grows.
                </p>
              )}

              {/* Reserved insertion point for future Promotional Video workstream (do not render placeholder until video exists) */}

              {/* Plans & Pricing Controls Anchor */}
              <div id="plans" className="scroll-mt-24 pt-7">
              {/* Billing Interval & Promotional Pricing Mode Controls */}
              <div className="flex flex-wrap items-center justify-center gap-3">
                <div className="inline-flex items-center rounded-xl border border-white/15 bg-white/10 p-1" role="tablist" aria-label="Billing interval">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={interval === "monthly"}
                    onClick={() => setInterval("monthly")}
                    data-testid="toggle-interval-monthly"
                    className={clsx(
                      "rounded-lg px-4 py-2 text-xs font-semibold transition-all sm:text-sm min-h-[40px]",
                      interval === "monthly" ? "bg-white text-slate-950 shadow-sm" : "text-slate-200 hover:text-white",
                    )}
                  >
                    Monthly billing
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={interval === "annual"}
                    onClick={() => setInterval("annual")}
                    data-testid="toggle-interval-annual"
                    className={clsx(
                      "rounded-lg px-4 py-2 text-xs font-semibold transition-all sm:text-sm min-h-[40px]",
                      interval === "annual" ? "bg-white text-slate-950 shadow-sm" : "text-slate-200 hover:text-white",
                    )}
                  >
                    Annual billing · 2 months free
                  </button>
                </div>

                <div className="inline-flex items-center rounded-xl border border-blue-400/40 bg-blue-950/60 p-1" role="tablist" aria-label="Pricing mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pricingMode === "founding"}
                    onClick={() => setPricingMode("founding")}
                    data-testid="toggle-mode-founding"
                    className={clsx(
                      "rounded-lg px-3.5 py-2 text-xs font-semibold transition-all sm:text-sm min-h-[40px]",
                      pricingMode === "founding" ? "bg-blue-600 text-white shadow-sm" : "text-blue-200 hover:text-white",
                    )}
                  >
                    Founding Offer · {FOUNDING_DISCOUNT_PERCENT}% off ({FOUNDING_DURATION_MONTHS} mo)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pricingMode === "standard"}
                    onClick={() => setPricingMode("standard")}
                    data-testid="toggle-mode-standard"
                    className={clsx(
                      "rounded-lg px-3.5 py-2 text-xs font-semibold transition-all sm:text-sm min-h-[40px]",
                      pricingMode === "standard" ? "bg-white text-slate-950 shadow-sm" : "text-blue-200 hover:text-white",
                    )}
                  >
                    Standard Pricing
                  </button>
                </div>
              </div>
              </div>
            </div>

            {/* Prominent Founding Customer Program Banner (Section 7) — hidden when campaign has ended */}
            {!campaignEnded && (
            <div
              className="mt-8 rounded-2xl border border-blue-400/35 bg-gradient-to-r from-blue-900/70 via-slate-900/90 to-indigo-950/80 p-6 sm:p-7 shadow-xl"
              data-testid="section-founding-program"
              data-campaign-status={campaignStatus}
            >
              <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
                <div className="max-w-2xl space-y-2">
                  <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-blue-300">
                    FOUNDING CUSTOMER PROGRAM
                  </p>
                  <h2 className="text-xl font-semibold tracking-[-0.01em] leading-snug text-white sm:text-2xl text-balance">
                    First {FOUNDING_MAX_QUALIFYING_ORGS} qualifying organizations. Save {FOUNDING_DISCOUNT_PERCENT}% for your first {FOUNDING_DURATION_MONTHS} months.
                  </h2>
                  <p className="text-sm text-slate-200">
                    {campaignCapacityExhausted
                      ? "Initial Founding Customer promotional allocations are currently filled. You may still request waitlist consideration for future availability without a guaranteed promotional discount."
                      : "Apply your founding discount to eligible Starter, Growth, or Multi-Location / Pro base subscriptions and share direct product feedback to help shape future development."}{" "}
                    <strong className="text-white">No payment required. No commitment today.</strong>
                  </p>
                  <p className="text-xs text-blue-200/90">
                    Limited to {FOUNDING_MAX_QUALIFYING_ORGS} qualifying customer organizations · Additional Pro tenants, Guided Onboarding, Enterprise, and Consultant Partner plans are excluded · Waitlist requests do not guarantee eligibility or reserve capacity.
                  </p>
                </div>
                <div className="shrink-0">
                  {foundingWaitlistOpen ? (
                    <Button
                      type="button"
                      onClick={() => openInquiryModal("founding_customer", "growth")}
                      className="w-full lg:w-auto min-h-[44px] bg-blue-600 hover:bg-blue-500 text-white font-semibold gap-2 px-5"
                      data-testid="cta-founding-waitlist"
                    >
                      Join the Founding Customer Waitlist <ArrowRight className="h-4 w-4" />
                    </Button>
                  ) : (
                    <div
                      className="rounded-xl border border-blue-300/25 bg-white/5 px-4 py-3 text-left lg:max-w-xs"
                      role="status"
                      data-testid="waitlist-closed-notice"
                    >
                      <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                        <Clock className="h-3.5 w-3.5 text-blue-300 shrink-0" aria-hidden="true" />
                        {campaignPaused
                          ? "Founding Customer waitlist is temporarily paused"
                          : "Founding Customer enrollment is coming soon"}
                      </p>
                      <p className="mt-1 text-[11px] leading-4 text-slate-300">
                        {campaignPaused
                          ? "Founding Customer requests are currently closed while we prepare the next enrollment window. Review plans below."
                          : "Founding Customer requests are currently closed. Review plans and pricing today."}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
            )}

            {/* 4-Tier Pricing Grid with Consistent Alignment */}
            <div className="mt-10 grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-4 items-stretch">
              {CORE_TIERS.map((tierId) => {
                const tier = catalog[tierId];
                const copy = CARD_CONTENT[tierId];
                const isGrowth = Boolean(tier.recommended);
                const isPro = tierId === "pro";
                const isEnterprise = tierId === "enterprise";
                const computed = computePlanPricingTotals(tier, isPro ? proExtraTenants : 0);
                const founding = computeFoundingPlanPricing(tier, isPro ? proExtraTenants : 0);
                const showFounding = pricingMode === "founding" && founding.eligible;

                return (
                  <article
                    key={tier.id}
                    data-testid={`pricing-card-${tier.id}`}
                    className={clsx(
                      "flex flex-col justify-between rounded-2xl border p-6 shadow-lg",
                      isGrowth
                        ? "border-blue-400 bg-white text-slate-950 ring-2 ring-blue-500/50"
                        : "border-slate-200 bg-white text-slate-950",
                    )}
                  >
                    <div>
                      {/* Consistent Card Header Block */}
                      <div className="min-h-[88px]">
                        <div className="flex items-center justify-between gap-2 min-h-[24px]">
                          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                            {isEnterprise ? "Negotiated agreement" : "Self-service plan"}
                          </span>
                          {isGrowth && (
                            <span
                              data-testid="badge-recommended-growth"
                              className="inline-flex items-center gap-1 rounded-full bg-blue-700 px-2.5 py-0.5 text-[11px] font-semibold text-white shrink-0"
                            >
                              <Sparkles className="h-3 w-3" /> Recommended
                            </span>
                          )}
                        </div>
                        <h2 className="mt-1.5 text-lg sm:text-[1.2rem] font-semibold tracking-normal leading-snug text-slate-950 whitespace-nowrap">
                          {tier.label}
                        </h2>
                        <p className="mt-1 text-xs leading-5 text-slate-600">{copy.subtitle}</p>
                      </div>

                      {/* Horizontally Aligned Price Block */}
                      <div className="mt-4 border-y border-slate-100 py-4 min-h-[138px]">
                        {isEnterprise ? (
                          <div>
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-3xl font-bold tracking-tight">Custom</span>
                            </div>
                            <p className="mt-1 text-xs font-medium text-slate-600">
                              Starting at $1,500+/month · 5+ tenants
                            </p>
                            <p className="mt-1 text-xs text-slate-500">
                              Custom-scoped allowances &amp; SLA · Excluded from Founding offer
                            </p>
                          </div>
                        ) : showFounding && interval === "annual" ? (
                          <div>
                            <div className="flex items-center gap-2 text-xs">
                              <span className="line-through text-slate-400 tabular-nums">
                                {fmtWholeDollars(founding.standardAnnualTotalCents)}/yr
                              </span>
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                                25% off base · 1st 12 mo
                              </span>
                            </div>
                            <div className="mt-1 flex items-baseline gap-1">
                              <span className="text-3xl font-bold tracking-tight tabular-nums" data-testid={`price-equiv-${tier.id}`}>
                                {fmtExactDollars(founding.foundingAnnualMonthlyEquivalentCents)}
                              </span>
                              <span className="text-xs font-medium text-slate-500">/mo equiv.</span>
                            </div>
                            <p className="mt-1 text-xs font-medium text-slate-800 tabular-nums" data-testid={`price-annual-billed-${tier.id}`}>
                              {fmtExactDollars(founding.foundingAnnualTotalCents)} billed for the first year
                            </p>
                            <p className="mt-0.5 text-[11px] leading-4 text-slate-500 tabular-nums">
                              Renews at standard annual price, currently {fmtWholeDollars(founding.standardAnnualTotalCents)}/year, subject to subscription terms.
                            </p>
                            {isPro && proExtraTenants > 0 && (
                              <p className="mt-0.5 text-[11px] font-medium text-blue-800">
                                Additional tenants billed at standard $1,490/yr each.
                              </p>
                            )}
                          </div>
                        ) : showFounding && interval === "monthly" ? (
                          <div>
                            <div className="flex items-center gap-2 text-xs">
                              <span className="line-through text-slate-400 tabular-nums">
                                {fmtWholeDollars(founding.standardMonthlyTotalCents)}/mo
                              </span>
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                                25% off base · 1st 12 mo
                              </span>
                            </div>
                            <div className="mt-1 flex items-baseline gap-1">
                              <span className="text-3xl font-bold tracking-tight tabular-nums" data-testid={`price-amount-${tier.id}`}>
                                {fmtExactDollars(founding.foundingMonthlyTotalCents)}
                              </span>
                              <span className="text-xs font-medium text-slate-500">/month</span>
                            </div>
                            <p className="mt-1 text-xs font-medium text-slate-700 tabular-nums" data-testid={`price-annual-alt-${tier.id}`}>
                              Or {fmtExactDollars(founding.foundingAnnualTotalCents)} billed for first year
                            </p>
                            <p className="mt-0.5 text-[11px] leading-4 text-slate-500 tabular-nums">
                              Renews at standard monthly price, currently {fmtWholeDollars(founding.standardMonthlyTotalCents)}/month, after 12 months.
                            </p>
                          </div>
                        ) : interval === "annual" ? (
                          <div>
                            <div className="flex items-baseline gap-1">
                              <span
                                className="text-3xl font-bold tracking-tight tabular-nums"
                                data-testid={`price-equiv-${tier.id}`}
                              >
                                {fmtExactDollars(computed.annualMonthlyEquivalentCents)}
                              </span>
                              <span className="text-xs font-medium text-slate-500">/mo equiv.</span>
                            </div>
                            <p className="mt-1 text-xs font-medium text-slate-700 tabular-nums" data-testid={`price-annual-billed-${tier.id}`}>
                              {fmtWholeDollars(computed.annualTotalCents)} billed annually
                            </p>
                            <p className="mt-0.5 text-xs font-semibold text-emerald-700 tabular-nums" data-testid={`savings-${tier.id}`}>
                              Save {fmtWholeDollars(computed.annualSavingsCents)}/year
                            </p>
                          </div>
                        ) : (
                          <div>
                            <div className="flex items-baseline gap-1">
                              <span
                                className="text-3xl font-bold tracking-tight tabular-nums"
                                data-testid={`price-amount-${tier.id}`}
                              >
                                {fmtWholeDollars(computed.monthlyTotalCents)}
                              </span>
                              <span className="text-xs font-medium text-slate-500">/month</span>
                            </div>
                            <p className="mt-1 text-xs text-slate-600 tabular-nums" data-testid={`price-annual-alt-${tier.id}`}>
                              Or {fmtWholeDollars(computed.annualTotalCents)} billed annually
                            </p>
                            <p className="mt-0.5 text-xs font-semibold text-emerald-700 tabular-nums">
                              Save {fmtWholeDollars(computed.annualSavingsCents)}/year with annual
                            </p>
                          </div>
                        )}
                      </div>

                      {/* Pro Additional Tenant Selector (Accessible 44px touch targets) */}
                      {isPro && (
                        <div className="mt-3 rounded-xl bg-slate-50 border border-slate-200/80 p-3 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-800">
                              ServiceTitan tenants ({computed.totalTenants})
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                className="h-9 w-9 min-h-[36px] min-w-[36px] rounded-lg border border-slate-300 bg-white text-base font-bold text-slate-700 hover:bg-slate-100"
                                onClick={() => setProExtraTenants((n) => Math.max(0, n - 1))}
                                aria-label="Decrease additional ServiceTitan tenants"
                                data-testid="pro-tenants-dec"
                              >
                                −
                              </button>
                              <span className="w-6 text-center font-mono text-sm font-semibold" data-testid="pro-extra-tenants-count">
                                +{proExtraTenants}
                              </span>
                              <button
                                type="button"
                                className="h-9 w-9 min-h-[36px] min-w-[36px] rounded-lg border border-slate-300 bg-white text-base font-bold text-slate-700 hover:bg-slate-100"
                                onClick={() => setProExtraTenants((n) => Math.min(20, n + 1))}
                                aria-label="Increase additional ServiceTitan tenants"
                                data-testid="pro-tenants-inc"
                              >
                                +
                              </button>
                            </div>
                          </div>
                          <p className="mt-1.5 text-[11px] text-slate-500">
                            3 included · +{interval === "annual" ? "$1,490/yr" : "$149/mo"} per additional tenant
                          </p>
                        </div>
                      )}

                      {/* Cumulative Feature Benefits */}
                      <div className="mt-4">
                        {copy.cumulativeLead && (
                          <p className="mb-2 text-xs font-semibold text-blue-800">{copy.cumulativeLead}</p>
                        )}
                        <ul className="space-y-2 text-[13px] leading-5 text-slate-700">
                          {copy.benefits.map((item) => (
                            <li key={item} className="flex items-start gap-2">
                              <Check className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5" />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {/* Consistent Bottom-Aligned Action Footer */}
                    <div className="mt-6 space-y-2.5 pt-4 border-t border-slate-100">
                      <p className="text-[11px] leading-4 text-slate-500">{tier.onboardingFeeNote}</p>
                      {isEnterprise ? (
                        <>
                        <Button
                          type="button"
                          onClick={() => openInquiryModal("enterprise")}
                          variant="outline"
                          className="w-full min-h-[44px] gap-1.5 font-semibold"
                          data-testid="cta-plan-enterprise"
                        >
                          Contact Sales <ArrowRight className="h-4 w-4" />
                        </Button>
                        {closedNotice("enterprise", "mt-2 text-center text-xs text-slate-600")}
                        </>
                      ) : checkoutOpen ? (
                        <Button
                          type="button"
                          onClick={() => handleSelfServeAction(tier.id)}
                          variant={isGrowth ? "default" : "outline"}
                          className={clsx("w-full min-h-[44px] gap-1.5 font-semibold", isGrowth && "bg-blue-700 hover:bg-blue-800 text-white")}
                          data-testid={`cta-plan-${tier.id}`}
                        >
                          {copy.activeCta} <ArrowRight className="h-4 w-4" />
                        </Button>
                      ) : showFounding && foundingWaitlistOpen ? (
                        <Button
                          type="button"
                          onClick={() => openInquiryModal("founding_customer", tier.id as "starter" | "growth" | "pro")}
                          variant={isGrowth ? "default" : "outline"}
                          className={clsx("w-full min-h-[44px] gap-1.5 font-semibold", isGrowth && "bg-blue-700 hover:bg-blue-800 text-white")}
                          data-testid={`cta-plan-${tier.id}`}
                        >
                          Join Founding Waitlist <ArrowRight className="h-4 w-4" />
                        </Button>
                      ) : showFounding ? (
                        <Button
                          type="button"
                          disabled
                          variant="outline"
                          className="w-full min-h-[44px] gap-1.5 font-medium text-slate-600"
                          data-testid={`cta-plan-${tier.id}-closed`}
                        >
                          <Clock className="h-3.5 w-3.5 text-blue-700" aria-hidden="true" /> Enrollment Coming Soon
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          disabled
                          variant={isGrowth ? "default" : "outline"}
                          className={clsx(
                            "w-full min-h-[44px] font-semibold cursor-not-allowed",
                            isGrowth ? "bg-blue-700/80 text-white opacity-90" : "opacity-80",
                          )}
                          data-testid={`cta-plan-${tier.id}`}
                        >
                          Coming Soon
                        </Button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Feature Comparison Section */}
        <section id="comparison" className="scroll-mt-24 mx-auto max-w-7xl px-4 py-14 sm:px-6 lg:px-8" data-testid="section-feature-comparison">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-blue-700">Feature Comparison</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-[-0.01em] leading-tight text-slate-950 sm:text-3xl text-balance">
              Compare plans side by side
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Every plan includes encrypted credentials, private workspace isolation, and our complete financial pricing engine. Showing {interval === "annual" ? "annual" : "monthly"} tenant pricing.
            </p>
          </div>

          {/* Mobile 2-Plan Selectable Comparison (P5-007: zero horizontal page overflow) */}
          <div className="mt-6 md:hidden space-y-4" data-testid="mobile-plan-comparison">
            <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
              <div>
                <label htmlFor="mobile-plan-a" className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Plan 1
                </label>
                <select
                  id="mobile-plan-a"
                  value={mobilePlanA}
                  onChange={(e) => setMobilePlanA(e.target.value as ActivePlanId)}
                  data-testid="select-mobile-plan-a"
                  className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 text-sm font-semibold text-slate-900"
                >
                  {CORE_TIERS.map((id) => (
                    <option key={id} value={id}>{catalog[id].label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="mobile-plan-b" className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Plan 2
                </label>
                <select
                  id="mobile-plan-b"
                  value={mobilePlanB}
                  onChange={(e) => setMobilePlanB(e.target.value as ActivePlanId)}
                  data-testid="select-mobile-plan-b"
                  className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-2.5 text-sm font-semibold text-slate-900"
                >
                  {CORE_TIERS.map((id) => (
                    <option key={id} value={id}>{catalog[id].label}</option>
                  ))}
                </select>
              </div>
            </div>

            {COMPARISON_CATEGORIES.map((category) => (
              <div key={category} className="rounded-xl border border-slate-200 bg-white overflow-hidden shadow-sm">
                <div className="bg-slate-100 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-slate-700">
                  {category}
                </div>
                <div className="divide-y divide-slate-100">
                  {featureRows
                    .filter((r) => r.category === category)
                    .map((row) => (
                      <div key={row.feature} className="p-3.5 space-y-2">
                        <p className="text-xs font-semibold text-slate-900">{row.feature}</p>
                        <div className="grid grid-cols-2 gap-3 text-xs">
                          <div className="rounded-lg bg-slate-50 p-2">
                            <span className="block text-[10px] font-semibold text-slate-500 mb-0.5">
                              {catalog[mobilePlanA].label}
                            </span>
                            {renderCellBadge(formatComparisonValue(row, mobilePlanA))}
                          </div>
                          <div className="rounded-lg bg-blue-50/50 p-2">
                            <span className="block text-[10px] font-semibold text-blue-800 mb-0.5">
                              {catalog[mobilePlanB].label}
                            </span>
                            {renderCellBadge(formatComparisonValue(row, mobilePlanB))}
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            ))}
          </div>

          {/* Desktop 4-Plan Grouped Table */}
          <div className="mt-8 hidden md:block overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-600">
                  <th className="px-5 py-4 w-[34%]">Capability</th>
                  <th className="px-4 py-4">Starter</th>
                  <th className="px-4 py-4 bg-blue-50/70 text-blue-900">Growth (Recommended)</th>
                  <th className="px-4 py-4">Multi-Location / Pro</th>
                  <th className="px-4 py-4">Enterprise / PE</th>
                </tr>
              </thead>
              <tbody>
                {COMPARISON_CATEGORIES.map((category) => (
                  <FragmentGroup
                    key={category}
                    category={category}
                    rows={featureRows.filter((r) => r.category === category)}
                    formatValue={formatComparisonValue}
                    renderBadge={renderCellBadge}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            * Unlimited active managed pricebook services on Multi-Location / Pro and Enterprise are subject to ServiceTitan API rate limits and fair-queue safeguards. Enterprise multi-brand capabilities and allowances are scoped under a negotiated agreement.
          </p>
        </section>

        {/* Guided Onboarding & Consultant Partner Program */}
        <section id="onboarding-partners" className="scroll-mt-24 border-y border-slate-200 bg-white px-4 py-14 sm:px-6 lg:px-8" data-testid="section-onboarding-partners">
          <div className="mx-auto grid max-w-7xl grid-cols-1 gap-8 lg:grid-cols-2">
            {/* Guided Onboarding */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-7 flex flex-col justify-between space-y-5" data-testid="card-guided-onboarding">
              <div className="space-y-4">
                <div className="inline-flex items-center gap-2 rounded-full bg-blue-100 px-3 py-1 text-xs font-semibold text-blue-800">
                  <Building2 className="h-3.5 w-3.5" /> Optional One-Time Service
                </div>
                <h2 className="text-xl sm:text-2xl font-semibold tracking-[-0.01em] leading-snug text-slate-950 text-balance">
                  Guided Onboarding &amp; Financial Calibration
                </h2>
                <p className="text-sm leading-6 text-slate-600">
                  Work directly with our onboarding specialists to validate your labor burden, billable efficiency, commission rules, and ServiceTitan pricebook structure before pushing updates live.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <p className="font-semibold text-slate-900">One-Time Setup Range</p>
                  <p className="mt-1 text-lg font-bold text-blue-800">$500 – $1,500</p>
                  <p className="mt-1 text-slate-500">Optional and explicitly disclosed before billing; never added automatically.</p>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4">
                  <p className="font-semibold text-emerald-950">Annual Plan Waiver</p>
                  <p className="mt-1 text-lg font-bold text-emerald-700">$0 (Waived)</p>
                  <p className="mt-1 text-emerald-900/80">Automatically waived on annual Growth and Multi-Location / Pro subscriptions.</p>
                </div>
              </div>
            </div>

            {/* Consultant Partner Program + Interactive Monthly Estimator */}
            <div className="rounded-2xl border border-slate-200 bg-slate-950 p-7 text-white flex flex-col justify-between space-y-5" data-testid="card-consultant-partner">
              <div className="space-y-4">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-3 py-1 text-xs font-semibold text-blue-200">
                  <Users className="h-3.5 w-3.5" /> Approval-Based Partner Program
                </div>
                <h2 className="text-xl sm:text-2xl font-semibold tracking-[-0.01em] leading-snug text-balance">Consultant Partner Program</h2>
                <p className="text-sm leading-6 text-slate-300">
                  Built for independent ServiceTitan consultants managing multiple contractor accounts with strict per-client data isolation, scoped memberships, and explicit client authorization.
                </p>

                {/* Interactive Informational Estimator */}
                <div className="rounded-xl border border-white/15 bg-white/5 p-4 space-y-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <span className="text-2xl font-bold tabular-nums" data-testid="partner-estimated-total">
                        {fmtWholeDollars(partnerEstimateCents)}/mo
                      </span>
                      <span className="ml-2 text-xs text-blue-200">estimated monthly total</span>
                    </div>
                    <span className="text-xs text-slate-300">$399/mo base + $75/mo per client tenant</span>
                  </div>
                  <div className="flex items-center justify-between gap-3 pt-1">
                    <label htmlFor="partner-client-tenants" className="text-xs text-slate-300">
                      Authorized client ServiceTitan tenants:
                    </label>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        className="h-9 w-9 rounded-lg border border-white/20 bg-white/10 font-bold text-white hover:bg-white/20"
                        onClick={() => setPartnerClientTenants((n) => Math.max(0, n - 1))}
                        aria-label="Decrease estimated client tenants"
                      >
                        −
                      </button>
                      <span id="partner-client-tenants" className="w-8 text-center font-mono text-sm font-semibold" data-testid="partner-tenant-count">
                        {partnerClientTenants}
                      </span>
                      <button
                        type="button"
                        className="h-9 w-9 rounded-lg border border-white/20 bg-white/10 font-bold text-white hover:bg-white/20"
                        onClick={() => setPartnerClientTenants((n) => Math.min(100, n + 1))}
                        aria-label="Increase estimated client tenants"
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Informational estimate only · Monthly billing · Subject to manual approval and explicit client workspace authorization.
                  </p>
                </div>
              </div>

              <Button
                type="button"
                variant="secondary"
                onClick={() => openInquiryModal("consultant_partner")}
                className="w-full sm:w-auto min-h-[44px] gap-1.5 font-semibold"
                data-testid="cta-consultant-partner"
              >
                Apply for Partner Program <ArrowRight className="h-4 w-4" />
              </Button>
              {closedNotice("consultant_partner", "text-center text-xs text-slate-300")}
            </div>
          </div>
        </section>

        {/* Categorized, Searchable, Campaign-Aware FAQ Accordion + Closing CTA */}
        <PricingFaqSection
          faqs={faqs}
          foundingWaitlistOpen={foundingWaitlistOpen}
          checkoutOpen={checkoutOpen}
          onRequestSeat={() => openInquiryModal("founding_customer", "growth")}
          onContactEnterprise={() => openInquiryModal("enterprise")}
          enterpriseOpen={enterpriseOpen}
          partnerOpen={partnerOpen}
        />
      </main>

      <BackToTopButton />

      {/* Public Footer (no internal catalog version) */}
      <footer className="border-t border-slate-200 bg-white px-4 py-8 text-xs text-slate-500 sm:px-6 lg:px-8" data-testid="public-footer">
        <div className="mx-auto max-w-7xl space-y-4">
          <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
            <div className="flex items-center gap-3">
              <img src={horizontalLogo} alt="Pricebook Calc" className="h-7 w-auto object-contain" />
              <span>Independent financial pricing software for home service contractors.</span>
            </div>
            <div className="flex flex-wrap items-center gap-5 font-medium text-slate-600">
              <a href="#overview" className="hover:text-slate-950">Overview</a>
              <a href="#plans" className="hover:text-slate-950">Plans &amp; Pricing</a>
              <a href="#comparison" className="hover:text-slate-950">Feature Comparison</a>
              <a href="#onboarding-partners" className="hover:text-slate-950">Onboarding &amp; Partners</a>
              <a href="#faq" className="hover:text-slate-950">FAQ</a>
              <Link href="/login" className="hover:text-slate-950">Sign in</Link>
              <button type="button" onClick={() => setActiveModal("privacy")} className="hover:text-slate-950">
                Privacy Policy
              </button>
              <button type="button" onClick={() => setActiveModal("terms")} className="hover:text-slate-950">
                Terms of Service
              </button>
              <button type="button" onClick={() => setActiveModal("support")} className="hover:text-slate-950">
                Contact Support
              </button>
            </div>
          </div>
          <p className="text-[11px] text-slate-400">
            Pricebook Calc is an independent product and is not owned by, endorsed by, or certified by ServiceTitan.
          </p>
        </div>
      </footer>

      {/* Enterprise, Founding Waitlist & Consultant Partner Inquiry Modals + Legal/Support Modals */}
      {activeModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pricing-modal-title"
          aria-describedby="pricing-modal-description"
          data-testid={`modal-${activeModal}`}
        >
          <div
            ref={modalPanelRef}
            tabIndex={-1}
            className="relative w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl focus:outline-none"
          >
            <button
              type="button"
              onClick={() => setActiveModal(null)}
              aria-label="Close dialog"
              className="absolute right-4 top-4 rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <X className="h-5 w-5" />
            </button>

            {activeModal === "founding_customer" || activeModal === "enterprise" || activeModal === "consultant_partner" ? (
              <div>
                <h3 id="pricing-modal-title" className="text-lg font-semibold tracking-normal text-slate-950 pr-8">
                  {activeModal === "founding_customer"
                    ? "Join the Founding Customer Waitlist"
                    : activeModal === "enterprise"
                      ? "Contact Enterprise Sales"
                      : "Consultant Partner Program Inquiry"}
                </h3>
                <p id="pricing-modal-description" className="mt-1 text-xs leading-5 text-slate-600">
                  {activeModal === "founding_customer"
                    ? `${FOUNDING_DISCOUNT_PERCENT}% off your first ${FOUNDING_DURATION_MONTHS} months on Starter, Growth, or Multi-Location / Pro base subscriptions (limited to ${FOUNDING_MAX_QUALIFYING_ORGS} qualifying customer organizations). Submitting a waitlist request does not guarantee a promotional allocation, create an account, or create a paid subscription.`
                    : activeModal === "enterprise"
                      ? "Enterprise / PE agreements are custom-scoped for multi-brand operators (starting at $1,500+/month). Submitting an inquiry does not create an account or charge a card."
                      : `Monthly partner program: $399/month base + $75/month per authorized client ServiceTitan tenant (estimated ${fmtWholeDollars(partnerEstimateCents)}/month for ${partnerClientTenants} client tenants). Enrollment requires manual approval and explicit client workspace authorization.`}
                </p>

                {submitResult?.ok ? (
                  <div
                    className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900 space-y-2"
                    role="status"
                    aria-live="polite"
                    data-testid="inquiry-success"
                  >
                    <div className="flex items-center gap-2 font-semibold">
                      <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" /> Request Received
                    </div>
                    <p className="text-xs leading-5">{submitResult.message}</p>
                    <Button type="button" size="sm" variant="outline" onClick={() => setActiveModal(null)}>
                      Return to Pricing
                    </Button>
                  </div>
                ) : !channelOpen[activeModal] ? (
                  <div className="mt-5 space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700" role="status" data-testid="inquiry-closed">
                    <p className="font-semibold text-slate-950">
                      {pricingQuery.isLoading ? "Checking availability…" : INQUIRY_CHANNEL_CLOSED[activeModal].message}
                    </p>
                    {!pricingQuery.isLoading && <p className="text-xs leading-5">The program details remain available on this page. Please check back later.</p>}
                    <Button type="button" size="sm" variant="outline" onClick={() => setActiveModal(null)}>
                      Return to Pricing
                    </Button>
                  </div>
                ) : (
                  <form onSubmit={handleInquirySubmit} className="mt-4 space-y-3.5" noValidate={false}>
                    {/* Accessibility-safe honeypot field (hidden from assistive tech & keyboard navigation) */}
                    <div className="sr-only" aria-hidden="true">
                      <label htmlFor="inq-website-trap">Leave this field blank</label>
                      <input
                        id="inq-website-trap"
                        name="websiteTrap"
                        type="text"
                        tabIndex={-1}
                        autoComplete="off"
                        value={websiteTrap}
                        onChange={(e) => setWebsiteTrap(e.target.value)}
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <Label htmlFor="inq-first">First name *</Label>
                        <Input id="inq-first" required value={firstName} onChange={(e) => setFirstName(e.target.value)} maxLength={80} autoComplete="given-name" />
                      </div>
                      <div>
                        <Label htmlFor="inq-last">Last name *</Label>
                        <Input id="inq-last" required value={lastName} onChange={(e) => setLastName(e.target.value)} maxLength={80} autoComplete="family-name" />
                      </div>
                    </div>
                    <div>
                      <Label htmlFor="inq-email">Business email *</Label>
                      <Input id="inq-email" type="email" required value={businessEmail} onChange={(e) => setBusinessEmail(e.target.value)} maxLength={160} autoComplete="email" />
                    </div>
                    <div>
                      <Label htmlFor="inq-company">
                        {activeModal === "consultant_partner" ? "Consulting company *" : "Company name *"}
                      </Label>
                      <Input id="inq-company" required value={companyName} onChange={(e) => setCompanyName(e.target.value)} maxLength={140} autoComplete="organization" />
                    </div>

                    {activeModal === "founding_customer" ? (
                      <>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <Label htmlFor="inq-plan">Interested plan *</Label>
                            <select
                              id="inq-plan"
                              value={waitlistPlan}
                              onChange={(e) => setWaitlistPlan(e.target.value as "starter" | "growth" | "pro")}
                              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                            >
                              <option value="starter">Starter</option>
                              <option value="growth">Growth (Recommended)</option>
                              <option value="pro">Multi-Location / Pro</option>
                            </select>
                          </div>
                          <div>
                            <Label htmlFor="inq-wl-tenants">ServiceTitan tenants *</Label>
                            <select
                              id="inq-wl-tenants"
                              value={tenantCountLabel}
                              onChange={(e) => setTenantCountLabel(e.target.value)}
                              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                            >
                              <option value="1 location">1 location</option>
                              <option value="2–3 locations">2–3 locations</option>
                              <option value="4–5 locations">4–5 locations</option>
                              <option value="6+ locations">6+ locations</option>
                            </select>
                          </div>
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <Label htmlFor="inq-title">Job title (optional)</Label>
                            <Input id="inq-title" value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} maxLength={100} />
                          </div>
                          <div>
                            <Label htmlFor="inq-rev">Annual revenue (optional)</Label>
                            <select
                              id="inq-rev"
                              value={annualRevenueRange}
                              onChange={(e) => setAnnualRevenueRange(e.target.value)}
                              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                            >
                              <option value="">Prefer not to say</option>
                              <option value="Under $2M">Under $2M</option>
                              <option value="$2M–$10M">$2M–$10M</option>
                              <option value="$10M–$25M">$10M–$25M</option>
                              <option value="$25M+">$25M+</option>
                            </select>
                          </div>
                        </div>
                      </>
                    ) : activeModal === "enterprise" ? (
                      <>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <Label htmlFor="inq-title">Job title (optional)</Label>
                            <Input id="inq-title" value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} maxLength={100} />
                          </div>
                          <div>
                            <Label htmlFor="inq-tenants">ServiceTitan tenants *</Label>
                            <select
                              id="inq-tenants"
                              value={tenantCountLabel}
                              onChange={(e) => setTenantCountLabel(e.target.value)}
                              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                            >
                              <option value="5–10 locations">5–10 locations</option>
                              <option value="11–25 locations">11–25 locations</option>
                              <option value="26+ locations / PE platform">26+ locations / PE platform</option>
                            </select>
                          </div>
                        </div>
                        <div>
                          <Label htmlFor="inq-rev">Annual company revenue range (optional)</Label>
                          <select
                            id="inq-rev"
                            value={annualRevenueRange}
                            onChange={(e) => setAnnualRevenueRange(e.target.value)}
                            className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                          >
                            <option value="">Prefer not to say</option>
                            <option value="$10M–$25M">$10M–$25M</option>
                            <option value="$25M–$75M">$25M–$75M</option>
                            <option value="$75M+">$75M+</option>
                          </select>
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <Label htmlFor="inq-web">Company website (optional)</Label>
                          <Input id="inq-web" value={companyWebsite} onChange={(e) => setCompanyWebsite(e.target.value)} maxLength={200} placeholder="https://example.com" />
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <Label htmlFor="inq-cur-clients">Current client tenants *</Label>
                            <Input
                              id="inq-cur-clients"
                              type="number"
                              min={0}
                              max={500}
                              required
                              value={partnerClientTenants}
                              onChange={(e) => setPartnerClientTenants(Math.max(0, Number(e.target.value) || 0))}
                            />
                          </div>
                          <div>
                            <Label htmlFor="inq-ant-clients">Anticipated client tenants (optional)</Label>
                            <Input
                              id="inq-ant-clients"
                              type="number"
                              min={0}
                              max={500}
                              value={anticipatedClientTenants}
                              onChange={(e) => setAnticipatedClientTenants(e.target.value)}
                            />
                          </div>
                        </div>
                      </>
                    )}

                    <div>
                      <Label htmlFor="inq-req">
                        {activeModal === "founding_customer"
                          ? "Primary pricing or pricebook challenges (optional)"
                          : activeModal === "enterprise"
                            ? "Pricing and automation requirements *"
                            : "Consulting services and business requirements *"}
                      </Label>
                      <Textarea
                        id="inq-req"
                        required={activeModal !== "founding_customer"}
                        minLength={activeModal === "founding_customer" ? undefined : 10}
                        maxLength={2000}
                        rows={3}
                        value={requirements}
                        onChange={(e) => setRequirements(e.target.value)}
                        placeholder="Share your trades, ServiceTitan structure, and key margin or automation goals..."
                      />
                    </div>

                    <InquiryConsent
                      kind={activeModal}
                      contactConsent={contactConsent}
                      onContactConsentChange={setContactConsent}
                      marketingConsent={marketingConsent}
                      onMarketingConsentChange={setMarketingConsent}
                    />

                    {submitResult && !submitResult.ok && (
                      <p className="text-xs font-medium text-red-700" role="alert" data-testid="inquiry-error">
                        {submitResult.message}
                      </p>
                    )}

                    <div className="flex justify-end gap-2 pt-2">
                      <Button type="button" variant="outline" onClick={() => setActiveModal(null)}>
                        Cancel
                      </Button>
                      <Button type="submit" disabled={submitting} className="bg-blue-700 hover:bg-blue-800 text-white" data-testid="button-submit-inquiry">
                        {submitting ? "Submitting..." : "Submit Inquiry"}
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            ) : activeModal === "privacy" ? (
              <div className="space-y-3 text-sm text-slate-700">
                <h3 className="text-lg font-bold text-slate-950">Privacy Policy</h3>
                <p className="text-xs leading-5">
                  Pricebook Calc isolates every customer organization in a private workspace, encrypts ServiceTitan API credentials at rest, and collects only the business contact information you voluntarily submit in sales or partner inquiries. Formal legal text is subject to owner and legal review prior to public launch.
                </p>
                <ContactLine label="Privacy, consent withdrawal, correction, access and deletion requests" email={PRIVACY_CONTACT_EMAIL} testId="privacy-contact-email" />
              </div>
            ) : activeModal === "terms" ? (
              <div className="space-y-3 text-sm text-slate-700">
                <h3 className="text-lg font-bold text-slate-950">Terms of Service</h3>
                <p className="text-xs leading-5">
                  Pricebook Calc is an independent pricing tool for home service contractors using ServiceTitan. Final subscription terms, billing policies, and legal notices are subject to owner and legal review prior to public launch.
                </p>
              </div>
            ) : (
              <div className="space-y-3 text-sm text-slate-700">
                <h3 className="text-lg font-bold text-slate-950">Contact Support</h3>
                <p className="text-xs leading-5">
                  Existing workspace customers can sign in to their workspace for support and billing management. {enterpriseOpen || partnerOpen
                    ? "Open inquiry forms for Enterprise and Consultant Partner questions are on this pricing page."
                    : "Enterprise inquiries and Consultant Partner applications are currently closed."}
                </p>
                <ContactLine label="Technical and account help" email={SUPPORT_CONTACT_EMAIL} testId="support-contact-email" />
                <ContactLine label="General and sales questions" email={SALES_CONTACT_EMAIL} testId="sales-contact-email" />
                <ContactLine label="Privacy and consent requests" email={PRIVACY_CONTACT_EMAIL} testId="support-privacy-contact-email" />
                <Button asChild size="sm" variant="outline">
                  <Link href="/login">Go to Sign In</Link>
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ContactLine({ label, email, testId }: { label: string; email: string; testId: string }) {
  return (
    <p className="text-xs leading-5">
      <span className="block font-semibold text-slate-800">{label}</span>
      <a href={`mailto:${email}`} className="break-all font-medium text-blue-800 underline underline-offset-2" data-testid={testId}>
        {email}
      </a>
    </p>
  );
}

function FragmentGroup({
  category,
  rows,
  formatValue,
  renderBadge,
}: {
  category: FeatureComparisonRow["category"];
  rows: FeatureComparisonRow[];
  formatValue: (row: FeatureComparisonRow, planId: ActivePlanId) => string;
  renderBadge: (val: string) => React.ReactNode;
}) {
  return (
    <>
      <tr className="bg-slate-100/90 border-y border-slate-200">
        <th colSpan={5} className="px-5 py-2.5 text-xs font-bold uppercase tracking-wider text-slate-700">
          {category}
        </th>
      </tr>
      {rows.map((row) => (
        <tr key={row.feature} className="border-b border-slate-100 hover:bg-slate-50/60 text-xs sm:text-sm">
          <td className="px-5 py-3.5 font-medium text-slate-900">{row.feature}</td>
          <td className="px-4 py-3.5 text-slate-700">{renderBadge(formatValue(row, "starter"))}</td>
          <td className="px-4 py-3.5 bg-blue-50/35 font-medium text-slate-900">{renderBadge(formatValue(row, "growth"))}</td>
          <td className="px-4 py-3.5 text-slate-700">{renderBadge(formatValue(row, "pro"))}</td>
          <td className="px-4 py-3.5 text-slate-700">{renderBadge(formatValue(row, "enterprise"))}</td>
        </tr>
      ))}
    </>
  );
}
