import { useState } from "react";
import { Check, Sparkles, ShieldCheck, Users } from "lucide-react";
import clsx from "clsx";
import { COMMERCIAL_PLAN_CATALOG, type ActivePlanId } from "@shared/billing";
import { fmtCents } from "./BillingAdminPanel";

const CORE_TIERS: ActivePlanId[] = ["starter", "growth", "pro", "enterprise"];

export default function CommercialPricingCatalog() {
  const [interval, setInterval] = useState<"monthly" | "annual">("annual");
  const partner = COMMERCIAL_PLAN_CATALOG.consultant_partner;

  return (
    <section className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-5" data-testid="commercial-pricing-catalog">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[11px] uppercase tracking-[0.16em] font-semibold text-primary">Commercial Plans &amp; Packaging</p>
          <h2 className="text-lg font-display font-bold mt-0.5">Built for ServiceTitan Home Service Contractors</h2>
          <p className="text-xs text-muted-foreground mt-1">
            Anchored to ServiceTitan tenant scale, bulk automation, and financial governance. All tiers use the same full-accuracy Phase 4 pricing engine.
          </p>
        </div>
        <div className="inline-flex rounded-lg border border-border p-0.5 bg-muted/40" role="tablist">
          {(["monthly", "annual"] as const).map((iv) => (
            <button
              key={iv}
              type="button"
              onClick={() => setInterval(iv)}
              data-testid={`catalog-interval-${iv}`}
              className={clsx(
                "px-3 py-1.5 text-xs font-medium rounded-md transition-colors",
                interval === iv ? "bg-card shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {iv === "annual" ? "Annual (2 months free)" : "Monthly"}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {CORE_TIERS.map((tierId) => {
          const tier = COMMERCIAL_PLAN_CATALOG[tierId];
          const priceCents = interval === "annual" ? tier.annualBaseCents : tier.monthlyBaseCents;
          const extraTenantCents = interval === "annual" ? tier.additionalTenantAnnualCents : tier.additionalTenantMonthlyCents;
          const highlighted = tierId === "pro";

          return (
            <div
              key={tier.id}
              data-testid={`catalog-tier-${tier.id}`}
              className={clsx(
                "rounded-xl border p-4 flex flex-col justify-between space-y-4",
                highlighted ? "border-primary ring-1 ring-primary/20 bg-primary/[0.03]" : "border-border bg-background/60",
              )}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold flex items-center gap-1.5">
                      {tier.label}
                      {highlighted && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary px-2 py-0.5 text-[10px] font-semibold">
                          <Sparkles size={10} /> Popular
                        </span>
                      )}
                    </h3>
                    <p className="text-xs text-muted-foreground mt-0.5">{tier.targetAudience}</p>
                  </div>
                </div>

                <div>
                  {priceCents !== null ? (
                    <div className="flex items-baseline gap-1">
                      <span className="text-2xl font-display font-bold tabular-nums">{fmtCents(priceCents)}</span>
                      <span className="text-xs text-muted-foreground">/ {interval === "annual" ? "year" : "month"}</span>
                    </div>
                  ) : (
                    <div className="flex items-baseline gap-1">
                      <span className="text-2xl font-display font-bold">Custom</span>
                      <span className="text-xs text-muted-foreground">starting at $1,500+/mo</span>
                    </div>
                  )}
                  {extraTenantCents !== null && (
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      +{fmtCents(extraTenantCents)}/{interval === "annual" ? "yr" : "mo"} per additional ServiceTitan tenant
                    </p>
                  )}
                </div>

                <ul className="space-y-1.5 text-xs">
                  {tier.highlights.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <Check size={14} className="text-emerald-600 shrink-0 mt-0.5" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <p className="text-[11px] text-muted-foreground pt-2 border-t border-border">
                {tier.onboardingFeeNote}
              </p>
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div className="rounded-xl border border-border bg-muted/30 p-3.5 space-y-1" data-testid="catalog-onboarding-lever">
          <p className="font-semibold flex items-center gap-1.5">
            <ShieldCheck size={14} className="text-primary" /> Guided Onboarding &amp; Financial Calibration
          </p>
          <p className="text-muted-foreground">
            $500–$1,500 one-time financial setup and ServiceTitan calibration fee. Waived on annual Growth and Multi-Location / Pro plans.
          </p>
        </div>
        <div className="rounded-xl border border-border bg-muted/30 p-3.5 space-y-1" data-testid="catalog-partner-program">
          <p className="font-semibold flex items-center gap-1.5">
            <Users size={14} className="text-primary" /> {partner.label} Program
          </p>
          <p className="text-muted-foreground">
            $399/mo base + $75/mo per client ServiceTitan tenant for independent ServiceTitan consultants managing multiple contractor accounts.
          </p>
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Pre-launch preview: Stripe live catalog provisioning and public self-serve checkout remain closed until explicit launch authorization. Existing legacy workspaces retain their configured financial governance controls.
      </p>
    </section>
  );
}
