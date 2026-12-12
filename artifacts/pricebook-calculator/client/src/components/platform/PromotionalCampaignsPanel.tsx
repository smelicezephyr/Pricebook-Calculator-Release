import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Tag, ShieldCheck, FlaskConical, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";
import { COMMERCIAL_PLAN_CATALOG, computeFoundingPlanPricing } from "@shared/billing";

interface PromotionsResponse {
  environmentLabel: string;
  campaigns: Array<{
    id: number;
    campaign_key: string;
    name: string;
    description: string;
    lifecycle_state: string;
    max_qualifying_orgs: number;
    marketing_visible: boolean;
    waitlist_enabled: boolean;
    enrollment_enabled: boolean;
    redemption_enabled: boolean;
    sandbox_sync_enabled: boolean;
    production_sync_enabled: boolean;
    preserve_redeemed_benefits: boolean;
  }>;
  versions: Array<{
    id: number;
    campaign_id: number;
    version_number: number;
    state: string;
    discount_percent: number;
    duration_months: number;
    eligible_plan_ids: string[];
    eligible_intervals: string[];
    eligible_components: string[];
    allow_annual_stacking: boolean;
    approved_at: string | null;
  }>;
  mappings: Array<{
    id: number;
    campaign_version_id: number;
    pricing_mode: string;
    stripe_account_id: string;
    stripe_coupon_id: string;
    applies_to_product_ids: string[];
    sync_status: string;
  }>;
  enrollments: Array<{
    id: number;
    organization_key: string;
    state: string;
    plan_id: string | null;
    billing_interval: string | null;
    promo_starts_at: string | null;
    promo_expires_at: string | null;
    net_amount_cents: number | null;
    created_at: string;
  }>;
  analytics: {
    totalWaitlistInquiries: number;
    qualifiedOrganizations: number;
    invitedOrganizations: number;
    pendingReservations: number;
    redeemedMemberships: number;
    maxQualifyingOrgs: number;
    remainingCapacity: number;
    waitlistToPaidConversionPct: number;
    standardSubscriptionValueCents: number;
    promotionalDiscountsGrantedCents: number;
    contractedNetValueCents: number;
    actualCollectedRevenueCents: number;
    oneTimeOnboardingRevenueCents: number;
  };
}

const fmtDollars = (cents: number | null) =>
  cents === null ? "—" : `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function PromotionalCampaignsPanel() {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const q = useQuery<PromotionsResponse>({
    queryKey: ["platform-admin", "promotions"],
    queryFn: () => paGet("/promotions"),
  });

  const data = q.data;
  const primary = data?.campaigns[0];

  const toggleFlag = async (field: "marketingVisible" | "waitlistEnabled" | "redemptionEnabled", value: boolean) => {
    if (!primary) return;
    setMsg(null);
    try {
      await paSend("PATCH", `/promotions/${primary.id}/state`, { [field]: value });
      setMsg("Campaign control updated and audited.");
      await qc.invalidateQueries({ queryKey: ["platform-admin", "promotions"] });
    } catch (e) {
      setMsg(errorText(e));
    }
  };

  return (
    <div className="space-y-5" data-testid="promotional-campaigns-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <Tag size={18} className="text-blue-700" /> Promotional Campaigns
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-900">
              <FlaskConical size={10} /> Test Mode
            </span>
          </h2>
          <p className="text-xs text-muted-foreground">
            {data?.environmentLabel ?? "TEST MODE / SANDBOX — Not live commercial revenue"}. Production sync and redemption remain disabled.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => q.refetch()} className="gap-1.5">
          <RefreshCw size={14} /> Refresh
        </Button>
      </div>

      {/* Analytics KPI Strip */}
      {data && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-xl border border-border bg-card p-3.5">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Waitlist Inquiries</p>
            <p className="text-2xl font-bold mt-1">{data.analytics.totalWaitlistInquiries}</p>
            <p className="text-[11px] text-muted-foreground">{data.analytics.qualifiedOrganizations} qualified</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Founding Capacity</p>
            <p className="text-2xl font-bold mt-1">{data.analytics.remainingCapacity} / {data.analytics.maxQualifyingOrgs}</p>
            <p className="text-[11px] text-muted-foreground">{data.analytics.redeemedMemberships} redeemed · {data.analytics.pendingReservations} pending</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Contracted Net (Test)</p>
            <p className="text-2xl font-bold mt-1">{fmtDollars(data.analytics.contractedNetValueCents)}</p>
            <p className="text-[11px] text-muted-foreground">Discounts: {fmtDollars(data.analytics.promotionalDiscountsGrantedCents)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Actual Collected</p>
            <p className="text-2xl font-bold mt-1">{fmtDollars(data.analytics.actualCollectedRevenueCents)}</p>
            <p className="text-[11px] text-muted-foreground">Live billing disabled</p>
          </div>
        </div>
      )}

      {/* Campaign Controls & Stripe Coupon Mappings */}
      {primary && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-xl border border-border bg-card p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs font-mono text-muted-foreground">{primary.campaign_key}</p>
                <h3 className="text-base font-semibold">{primary.name}</h3>
              </div>
              <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                {primary.lifecycle_state}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">{primary.description}</p>
            <div className="grid grid-cols-2 gap-2 text-xs pt-1">
              <div className="rounded-lg bg-muted/40 p-2.5 flex items-center justify-between">
                <span>Marketing Visible</span>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => toggleFlag("marketingVisible", !primary.marketing_visible)}>
                  {primary.marketing_visible ? "On" : "Off"}
                </Button>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5 flex items-center justify-between">
                <span>Waitlist Enabled</span>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => toggleFlag("waitlistEnabled", !primary.waitlist_enabled)}>
                  {primary.waitlist_enabled ? "On" : "Off"}
                </Button>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5 flex items-center justify-between">
                <span>Prod Sync</span>
                <span className="font-semibold text-amber-800">Locked Off</span>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5 flex items-center justify-between">
                <span>Redeemed Preserved</span>
                <span className="font-semibold text-emerald-700">Yes</span>
              </div>
            </div>
            {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
          </div>

          <div className="rounded-xl border border-border bg-card p-4 space-y-3">
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <ShieldCheck size={15} className="text-blue-700" /> Stripe Sandbox Coupon Mappings &amp; Price Preview
            </h3>
            {data?.mappings.length ? (
              <ul className="space-y-2 text-xs font-mono">
                {data.mappings.map((m) => (
                  <li key={m.id} className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-emerald-700 flex items-center gap-1">
                        <CheckCircle2 size={12} /> {m.stripe_coupon_id}
                      </span>
                      <span className="text-muted-foreground">{m.pricing_mode} · {m.stripe_account_id}</span>
                    </div>
                    <p className="text-[11px] text-muted-foreground break-all">
                      Restricted base products ({m.applies_to_product_ids.length}): {m.applies_to_product_ids.join(", ")}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">No sandbox coupon mapped yet.</p>
            )}

            <div className="text-xs space-y-1 pt-2 border-t border-border">
              <p className="font-semibold">Authoritative 25% First-Year Base Preview (Add-ons Excluded):</p>
              {(["starter", "growth", "pro"] as const).map((pid) => {
                const f = computeFoundingPlanPricing(COMMERCIAL_PLAN_CATALOG[pid], 0);
                return (
                  <div key={pid} className="flex justify-between text-muted-foreground">
                    <span className="capitalize font-medium text-foreground">{pid}</span>
                    <span className="font-mono">
                      {fmtDollars(f.foundingMonthlyTotalCents)}/mo · {fmtDollars(f.foundingAnnualTotalCents)}/yr (ren: {fmtDollars(f.standardAnnualTotalCents)})
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Enrollment History */}
      {data && (
        <div className="rounded-xl border border-border bg-card p-4">
          <h3 className="text-sm font-semibold mb-2">Promotional Enrollments ({data.enrollments.length})</h3>
          {data.enrollments.length === 0 ? (
            <p className="text-xs text-muted-foreground">No founding memberships reserved or redeemed yet. Waitlist inquiries appear under Sales &amp; Partnerships.</p>
          ) : (
            <div className="divide-y divide-border text-xs">
              {data.enrollments.map((e) => (
                <div key={e.id} className="py-2 flex flex-wrap justify-between gap-2">
                  <span className="font-medium">{e.organization_key}</span>
                  <span className="text-muted-foreground">{e.plan_id ?? "—"} · {e.billing_interval ?? "—"} · {e.state}</span>
                  <span className="text-muted-foreground">Expires: {e.promo_expires_at ? fmtDate(e.promo_expires_at) : "—"}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
