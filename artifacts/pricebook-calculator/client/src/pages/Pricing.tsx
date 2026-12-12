import { useEffect, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  ShieldCheck,
  Sparkles,
  Lock,
  Building2,
  Users,
  ArrowRight,
  HelpCircle,
  AlertCircle,
} from "lucide-react";
import clsx from "clsx";
import horizontalLogo from "@assets/Logo_-_Horizontal_1772750848213.png";
import { Button } from "@/components/ui/button";
import {
  COMMERCIAL_CATALOG_VERSION,
  COMMERCIAL_PLAN_CATALOG,
  COMMERCIAL_FEATURE_COMPARISON,
  COMMERCIAL_PRICING_FAQS,
  GUIDED_ONBOARDING_POLICY,
  type ActivePlanId,
} from "@shared/billing";

const CORE_TIERS: ActivePlanId[] = ["starter", "growth", "pro", "enterprise"];

const fmtDollars = (cents: number | null) =>
  cents === null ? "Custom" : `$${Math.round(cents / 100).toLocaleString()}`;

interface PublicPricingResponse {
  catalogVersion: string;
  plans: typeof COMMERCIAL_PLAN_CATALOG;
  featureComparison: typeof COMMERCIAL_FEATURE_COMPARISON;
  guidedOnboarding: typeof GUIDED_ONBOARDING_POLICY;
  faqs: typeof COMMERCIAL_PRICING_FAQS;
  launch: {
    publicRegistrationOpen: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
}

export default function Pricing() {
  const initialInterval = (() => {
    if (typeof window === "undefined") return "annual" as const;
    const p = new URLSearchParams(window.location.search).get("interval");
    return p === "monthly" ? ("monthly" as const) : ("annual" as const);
  })();

  const [interval, setInterval] = useState<"monthly" | "annual">(initialInterval);
  const [proExtraTenants, setProExtraTenants] = useState(0);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);

  const pricingQuery = useQuery<PublicPricingResponse>({
    queryKey: ["/api/public/pricing"],
    queryFn: async () => {
      const res = await fetch("/api/public/pricing");
      if (!res.ok) throw new Error("Unable to load pricing catalog");
      return res.json();
    },
    staleTime: 60_000,
  });

  useEffect(() => {
    document.title = "Pricing — Pricebook Calc for ServiceTitan Contractors";
  }, []);

  const catalog = pricingQuery.data?.plans ?? COMMERCIAL_PLAN_CATALOG;
  const catalogVersion = pricingQuery.data?.catalogVersion ?? COMMERCIAL_CATALOG_VERSION;
  const featureRows = pricingQuery.data?.featureComparison ?? COMMERCIAL_FEATURE_COMPARISON;
  const faqs = pricingQuery.data?.faqs ?? COMMERCIAL_PRICING_FAQS;
  const onboardingPolicy = pricingQuery.data?.guidedOnboarding ?? GUIDED_ONBOARDING_POLICY;
  const launch = pricingQuery.data?.launch ?? {
    publicRegistrationOpen: false,
    customerCheckoutEnabled: false,
    liveBillingEnabled: false,
    productionEnforcementEnabled: false,
  };
  const checkoutOpen = launch.publicRegistrationOpen && launch.customerCheckoutEnabled;

  const handlePlanSelect = async (planId: ActivePlanId) => {
    setSelectionNotice(null);
    const tier = catalog[planId];
    if (tier.purchaseModel === "negotiated") {
      setSelectionNotice(
        "Enterprise / PE agreements are custom-scoped (starting at $1,500+/mo) with organization-isolated corporate administration. Sign in or contact our team to schedule a scoping review.",
      );
      return;
    }
    if (tier.purchaseModel === "approval_based_partner") {
      setSelectionNotice(
        "Consultant Partner enrollment ($399/mo base + $75/mo per authorized client ServiceTitan tenant) is approval-based with explicit client workspace authorization.",
      );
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
      if (!res.ok) {
        setSelectionNotice(body?.message ?? "Self-service Checkout is currently closed during pre-launch validation.");
        return;
      }
      if (body?.nextPath) {
        window.location.assign(body.nextPath);
      }
    } catch {
      setSelectionNotice("Self-service Checkout is currently closed during pre-launch validation. Existing workspace owners may sign in to manage billing.");
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col" data-testid="public-pricing-page">
      {/* Public Navigation */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3.5 sm:px-6 lg:px-8">
          <Link href="/pricing" className="flex items-center gap-2.5" data-testid="public-nav-logo">
            <img src={horizontalLogo} alt="Pricebook Calc" className="h-9 w-auto object-contain" />
          </Link>
          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-600" aria-label="Public navigation">
            <a href="#plans" className="hover:text-slate-950 transition-colors">Plans</a>
            <a href="#comparison" className="hover:text-slate-950 transition-colors">Feature Comparison</a>
            <a href="#onboarding-partners" className="hover:text-slate-950 transition-colors">Onboarding &amp; Partners</a>
            <a href="#faq" className="hover:text-slate-950 transition-colors">FAQ</a>
          </nav>
          <div className="flex items-center gap-3">
            <Button variant="outline" size="sm" asChild data-testid="public-nav-signin">
              <Link href="/login">Sign in</Link>
            </Button>
          </div>
        </div>
      </header>

      {/* Pre-launch availability banner when registration/checkout are closed */}
      {!checkoutOpen && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-950" role="status" data-testid="banner-prelaunch-closed">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 sm:px-2">
            <span className="flex items-center gap-2 font-medium">
              <Lock className="h-3.5 w-3.5 shrink-0 text-amber-700" />
              Pre-launch validation: New workspace registration and public self-service Checkout are currently closed. Existing customers may sign in to their workspace.
            </span>
            <Link href="/login" className="font-semibold text-blue-800 underline underline-offset-2">
              Existing customer sign-in
            </Link>
          </div>
        </div>
      )}

      <main className="flex-1">
        {/* Hero + Billing Interval Toggle */}
        <section id="plans" className="bg-gradient-to-b from-slate-950 via-slate-900 to-blue-950 px-4 py-14 text-white sm:px-6 lg:px-8 lg:py-20">
          <div className="mx-auto max-w-7xl">
            <div className="mx-auto max-w-3xl text-center">
              <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3.5 py-1 text-xs font-medium text-blue-100">
                <ShieldCheck className="h-3.5 w-3.5" />
                Vertical SaaS Pricing for ServiceTitan Home Service Contractors
              </div>
              <h1 className="mt-5 text-3xl font-bold tracking-tight sm:text-5xl">
                Protect every margin point across your ServiceTitan pricebook
              </h1>
              <p className="mt-4 text-sm leading-6 text-slate-300 sm:text-base">
                Value-based plans anchored to ServiceTitan tenant count, bulk automation scale, and gross margin governance. Every tier runs the exact same full-accuracy financial pricing engine.
              </p>

              {/* Monthly / Annual Billing Toggle */}
              <div className="mt-8 inline-flex items-center rounded-xl border border-white/15 bg-white/10 p-1" role="tablist" aria-label="Billing interval">
                <button
                  type="button"
                  role="tab"
                  aria-selected={interval === "monthly"}
                  onClick={() => setInterval("monthly")}
                  data-testid="toggle-interval-monthly"
                  className={clsx(
                    "rounded-lg px-4 py-2 text-xs font-semibold transition-all sm:text-sm",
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
                    "rounded-lg px-4 py-2 text-xs font-semibold transition-all sm:text-sm",
                    interval === "annual" ? "bg-white text-slate-950 shadow-sm" : "text-slate-200 hover:text-white",
                  )}
                >
                  Annual billing · 2 months free
                </button>
              </div>
            </div>

            {selectionNotice && (
              <div
                role="status"
                data-testid="pricing-selection-notice"
                className="mx-auto mt-6 max-w-3xl rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 flex items-start gap-2.5"
              >
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" />
                <span>{selectionNotice}</span>
              </div>
            )}

            {/* 4-Tier Pricing Grid */}
            <div className="mt-10 grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
              {CORE_TIERS.map((tierId) => {
                const tier = catalog[tierId];
                const isGrowth = Boolean(tier.recommended);
                const isPro = tierId === "pro";
                const isEnterprise = tierId === "enterprise";
                const priceCents = interval === "annual" ? tier.annualBaseCents : tier.monthlyBaseCents;
                const annualSavingsCents =
                  tier.monthlyBaseCents !== null && tier.annualBaseCents !== null
                    ? tier.monthlyBaseCents * 12 - tier.annualBaseCents
                    : null;
                const extraTenantCents =
                  interval === "annual" ? tier.additionalTenantAnnualCents : tier.additionalTenantMonthlyCents;
                const proTotalCents =
                  isPro && priceCents !== null && extraTenantCents !== null
                    ? priceCents + proExtraTenants * extraTenantCents
                    : priceCents;

                return (
                  <article
                    key={tier.id}
                    data-testid={`pricing-card-${tier.id}`}
                    className={clsx(
                      "flex flex-col justify-between rounded-2xl border p-6 shadow-lg transition-transform",
                      isGrowth
                        ? "border-blue-400 bg-white text-slate-950 ring-2 ring-blue-500/40"
                        : "border-slate-200 bg-white text-slate-950",
                    )}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                            {tier.purchaseModel === "self_service" ? "Self-service plan" : "Negotiated agreement"}
                          </span>
                          <h2 className="mt-1 text-xl font-bold tracking-tight text-slate-950">{tier.label}</h2>
                        </div>
                        {isGrowth && (
                          <span
                            data-testid="badge-recommended-growth"
                            className="inline-flex items-center gap-1 rounded-full bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white"
                          >
                            <Sparkles className="h-3 w-3" /> Recommended
                          </span>
                        )}
                      </div>

                      <p className="mt-2 text-xs leading-5 text-slate-600">{tier.targetAudience}</p>

                      {/* Price display */}
                      <div className="mt-5 border-y border-slate-100 py-4">
                        {isEnterprise ? (
                          <div>
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-3xl font-bold tracking-tight">Custom</span>
                            </div>
                            <p className="mt-1 text-xs font-medium text-slate-600">Starting at $1,500+/month · 5+ tenants</p>
                          </div>
                        ) : (
                          <div>
                            <div className="flex items-baseline gap-1">
                              <span className="text-3xl font-bold tracking-tight tabular-nums" data-testid={`price-amount-${tier.id}`}>
                                {fmtDollars(proTotalCents)}
                              </span>
                              <span className="text-xs font-medium text-slate-500">
                                / {interval === "annual" ? "year" : "month"}
                              </span>
                            </div>
                            {interval === "annual" && annualSavingsCents !== null && (
                              <p className="mt-1 text-xs font-semibold text-emerald-700" data-testid={`savings-${tier.id}`}>
                                Save {fmtDollars(annualSavingsCents)}/yr (2 months free)
                              </p>
                            )}
                            {interval === "monthly" && tier.annualBaseCents !== null && (
                              <p className="mt-1 text-xs text-slate-500">
                                Or {fmtDollars(tier.annualBaseCents)}/yr billed annually
                              </p>
                            )}
                          </div>
                        )}

                        {isPro && extraTenantCents !== null && (
                          <div className="mt-3 rounded-lg bg-slate-50 p-2.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <label htmlFor="pro-extra-tenants" className="font-medium text-slate-700">
                                Extra ST tenants ({3 + proExtraTenants} total)
                              </label>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  className="h-6 w-6 rounded border border-slate-300 bg-white font-bold text-slate-700 hover:bg-slate-100"
                                  onClick={() => setProExtraTenants((n) => Math.max(0, n - 1))}
                                  aria-label="Decrease extra ServiceTitan tenants"
                                >
                                  −
                                </button>
                                <span id="pro-extra-tenants" className="w-5 text-center font-mono font-semibold" data-testid="pro-extra-tenants-count">
                                  {proExtraTenants}
                                </span>
                                <button
                                  type="button"
                                  className="h-6 w-6 rounded border border-slate-300 bg-white font-bold text-slate-700 hover:bg-slate-100"
                                  onClick={() => setProExtraTenants((n) => Math.min(20, n + 1))}
                                  aria-label="Increase extra ServiceTitan tenants"
                                >
                                  +
                                </button>
                              </div>
                            </div>
                            <p className="mt-1 text-[11px] text-slate-500">
                              3 tenants included · +{fmtDollars(extraTenantCents)}/{interval === "annual" ? "yr" : "mo"} per additional tenant
                            </p>
                          </div>
                        )}
                      </div>

                      <ul className="mt-5 space-y-2.5 text-xs leading-5 text-slate-700">
                        {tier.highlights.map((item) => (
                          <li key={item} className="flex items-start gap-2">
                            <Check className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="mt-6 space-y-2.5 pt-4 border-t border-slate-100">
                      <p className="text-[11px] leading-4 text-slate-500">{tier.onboardingFeeNote}</p>
                      <Button
                        type="button"
                        onClick={() => handlePlanSelect(tier.id)}
                        variant={isGrowth ? "default" : "outline"}
                        className={clsx("w-full gap-1.5", isGrowth && "bg-blue-700 hover:bg-blue-800 text-white")}
                        data-testid={`cta-plan-${tier.id}`}
                      >
                        {isEnterprise
                          ? "Request Enterprise Scoping"
                          : checkoutOpen
                            ? `Select ${tier.label}`
                            : "Checkout Closed (Pre-Launch)"}
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Feature Comparison Table */}
        <section id="comparison" className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8" data-testid="section-feature-comparison">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold uppercase tracking-[0.16em] text-blue-700">Full Capability Matrix</p>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">
              Compare every tier side by side
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Every plan runs the full Phase 4 pricing engine with independent After Hours multipliers. Upgrade as your ServiceTitan tenant count, bulk automation, and governance requirements grow.
            </p>
          </div>

          <div className="mt-8 overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-600">
                  <th className="px-5 py-3.5">Capability</th>
                  <th className="px-4 py-3.5">Starter</th>
                  <th className="px-4 py-3.5 bg-blue-50/70 text-blue-900">Growth (Recommended)</th>
                  <th className="px-4 py-3.5">Multi-Location / Pro</th>
                  <th className="px-4 py-3.5">Enterprise / PE</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs sm:text-sm">
                {featureRows.map((row) => (
                  <tr key={`${row.category}-${row.feature}`} className="hover:bg-slate-50/60">
                    <td className="px-5 py-3.5 font-medium text-slate-900">
                      <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {row.category}
                      </span>
                      {row.feature}
                    </td>
                    <td className="px-4 py-3.5 text-slate-700">{row.starter}</td>
                    <td className="px-4 py-3.5 bg-blue-50/40 font-medium text-slate-900">{row.growth}</td>
                    <td className="px-4 py-3.5 text-slate-700">{row.pro}</td>
                    <td className="px-4 py-3.5 text-slate-700">{row.enterprise}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            * Unlimited managed pricebook items on Multi-Location / Pro and Enterprise are subject to technical API rate-limit and fair-queue concurrency safeguards. Enterprise corporate administration is strictly scoped to authorized customer organizations and never grants Platform Super Administrator access.
          </p>
        </section>

        {/* Guided Onboarding & Consultant Partner Program */}
        <section id="onboarding-partners" className="border-y border-slate-200 bg-white px-4 py-16 sm:px-6 lg:px-8" data-testid="section-onboarding-partners">
          <div className="mx-auto grid max-w-7xl grid-cols-1 gap-8 lg:grid-cols-2">
            {/* Guided Onboarding */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-7 space-y-4" data-testid="card-guided-onboarding">
              <div className="inline-flex items-center gap-2 rounded-full bg-blue-100 px-3 py-1 text-xs font-semibold text-blue-800">
                <Building2 className="h-3.5 w-3.5" /> Optional One-Time Service
              </div>
              <h2 className="text-2xl font-bold tracking-tight text-slate-950">
                Guided Onboarding &amp; Financial Calibration
              </h2>
              <p className="text-sm leading-6 text-slate-600">{onboardingPolicy.summary}</p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
                <div className="rounded-xl border border-slate-200 bg-white p-3.5">
                  <p className="font-semibold text-slate-900">One-Time Setup Range</p>
                  <p className="mt-1 text-lg font-bold text-blue-800">$500 – $1,500</p>
                  <p className="mt-0.5 text-slate-500">Explicitly disclosed and administrator-configured; never charged automatically.</p>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5">
                  <p className="font-semibold text-emerald-950">Annual Plan Waiver</p>
                  <p className="mt-1 text-lg font-bold text-emerald-700">$0 (Waived)</p>
                  <p className="mt-0.5 text-emerald-900/80">Automatically waived on annual Growth and Multi-Location / Pro subscriptions.</p>
                </div>
              </div>
            </div>

            {/* Consultant Partner Program */}
            <div className="rounded-2xl border border-slate-200 bg-slate-950 p-7 text-white space-y-4" data-testid="card-consultant-partner">
              <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-3 py-1 text-xs font-semibold text-blue-200">
                <Users className="h-3.5 w-3.5" /> Approval-Based Partner Program
              </div>
              <h2 className="text-2xl font-bold tracking-tight">Consultant Partner Program</h2>
              <p className="text-sm leading-6 text-slate-300">
                Purpose-built for independent ServiceTitan consultants managing multiple contractor accounts with strict client data isolation and explicit client workspace authorization.
              </p>
              <div className="rounded-xl border border-white/15 bg-white/5 p-4">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-2xl font-bold">$399/mo</span>
                  <span className="text-sm text-blue-200">+ $75/mo per authorized client ServiceTitan tenant</span>
                </div>
                <p className="mt-1 text-xs text-slate-400">
                  Monthly partner billing · Separate client workspaces · Scoped client memberships · Instant client revocation.
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                onClick={() => handlePlanSelect("consultant_partner")}
                className="gap-1.5"
                data-testid="cta-consultant-partner"
              >
                Request Partner Enrollment Info <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </section>

        {/* Pricing & Subscription FAQs */}
        <section id="faq" className="mx-auto max-w-5xl px-4 py-16 sm:px-6 lg:px-8" data-testid="section-pricing-faq">
          <div className="text-center">
            <p className="text-xs font-semibold uppercase tracking-[0.16em] text-blue-700 flex items-center justify-center gap-1.5">
              <HelpCircle className="h-3.5 w-3.5" /> Frequently Asked Questions
            </p>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">
              Pricing, governance &amp; billing answers
            </h2>
          </div>
          <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2">
            {faqs.map((item) => (
              <div key={item.q} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <h3 className="text-sm font-semibold text-slate-950">{item.q}</h3>
                <p className="mt-2 text-xs leading-5 text-slate-600">{item.a}</p>
              </div>
            ))}
          </div>
        </section>
      </main>

      {/* Public Footer */}
      <footer className="border-t border-slate-200 bg-white px-4 py-8 text-xs text-slate-500 sm:px-6 lg:px-8" data-testid="public-footer">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <div className="flex items-center gap-3">
            <img src={horizontalLogo} alt="Pricebook Calc" className="h-7 w-auto object-contain" />
            <span>Catalog version {catalogVersion} · Built for ServiceTitan home service contractors</span>
          </div>
          <div className="flex flex-wrap items-center gap-5 font-medium text-slate-600">
            <a href="#plans" className="hover:text-slate-950">Plans</a>
            <a href="#comparison" className="hover:text-slate-950">Comparison</a>
            <a href="#onboarding-partners" className="hover:text-slate-950">Partners</a>
            <Link href="/login" className="hover:text-slate-950">Sign in</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
