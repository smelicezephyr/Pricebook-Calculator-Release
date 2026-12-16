import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RefreshCw,
  Tag,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  Lock,
  Sparkles,
  Server,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";
import {
  COMMERCIAL_PLAN_CATALOG,
  FOUNDING_CAMPAIGN_KEY,
  FOUNDING_DISCOUNT_PERCENT,
  FOUNDING_DURATION_MONTHS,
  FOUNDING_MAX_QUALIFYING_ORGS,
  computeFoundingPlanPricing,
} from "@shared/billing";

interface PromotionsResponse {
  applicationEnvironment: "development" | "production";
  environmentLabel: string;
  billingState: {
    mode: "live" | "test_inactive";
    label: string;
    publicRegistrationOpen: boolean;
    publicWaitlistOpen: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
  foundingStatus: {
    provisioned: boolean;
    campaignId: number | null;
    campaignKey: string;
    lifecycleState: string | null;
    marketingVisible: boolean;
    campaignWaitlistEnabled: boolean;
    globalPublicWaitlistOpen: boolean;
    effectivePublicWaitlistOpen: boolean;
    enrollmentEnabled: boolean;
    redemptionEnabled: boolean;
    sandboxSyncEnabled: boolean;
    productionSyncEnabled: boolean;
    preserveRedeemedBenefits: boolean;
    plannedMaxQualifyingOrgs: number;
    persistedMaxQualifyingOrgs: number | null;
    remainingCapacity: number | null;
  };
  canProvisionFounding: boolean;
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
    plannedMaxQualifyingOrgs?: number;
    remainingCapacity: number | null;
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

function StatePill({ label, active, locked }: { label: string; active: boolean; locked?: boolean }) {
  const cls = locked
    ? "border-slate-300 bg-slate-100 text-slate-700"
    : active
      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
      : "border-amber-200 bg-amber-50 text-amber-900";
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${cls}`}>
      {label}
    </span>
  );
}

export default function PromotionalCampaignsPanel() {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [provisionReason, setProvisionReason] = useState("");
  const [confirmProvisioning, setConfirmProvisioning] = useState(false);
  const [acknowledgeLaunchControls, setAcknowledgeLaunchControls] = useState(false);
  const [provisioning, setProvisioning] = useState(false);

  const q = useQuery<PromotionsResponse>({
    queryKey: ["platform-admin", "promotions"],
    queryFn: () => paGet("/promotions"),
  });

  const data = q.data;
  const fs = data?.foundingStatus;
  const primary = data?.campaigns.find((c) => c.campaign_key === FOUNDING_CAMPAIGN_KEY) ?? data?.campaigns[0];
  const appEnv = data?.applicationEnvironment ?? "development";
  const envLabel = appEnv === "production" ? "Production" : "Development";
  const billingLabel = data?.billingState?.label ?? "Inactive / Test Mode";

  const toggleFlag = async (field: "marketingVisible" | "waitlistEnabled" | "redemptionEnabled", value: boolean) => {
    if (!primary) return;
    setMsg(null);
    try {
      await paSend("PATCH", `/promotions/${primary.id}/state`, { [field]: value });
      setMsg({ tone: "ok", text: "Campaign control updated and audited." });
      await qc.invalidateQueries({ queryKey: ["platform-admin", "promotions"] });
    } catch (e) {
      setMsg({ tone: "err", text: errorText(e) });
    }
  };

  const handleProvisionFounding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data || provisioning) return;
    setMsg(null);
    setProvisioning(true);
    try {
      const res = await paSend<{
        provisioned: boolean;
        alreadyProvisioned?: boolean;
        campaignId?: number;
        versionId?: number;
        platformAuditLogId?: number;
        message: string;
      }>("POST", "/promotions/provision-founding", {
        expectedEnvironment: data.applicationEnvironment,
        reason: provisionReason.trim(),
        confirmProvisioning: true,
        acknowledgeLaunchControlsUnchanged: true,
      });
      setProvisionReason("");
      setConfirmProvisioning(false);
      setAcknowledgeLaunchControls(false);
      setMsg({
        tone: "ok",
        text: res.alreadyProvisioned
          ? res.message
          : `${res.message}${res.platformAuditLogId ? ` (Platform Audit #${res.platformAuditLogId})` : ""}`,
      });
      await qc.invalidateQueries({ queryKey: ["platform-admin", "promotions"] });
    } catch (err) {
      setMsg({ tone: "err", text: errorText(err) });
    } finally {
      setProvisioning(false);
    }
  };

  const canSubmitProvision =
    Boolean(data?.canProvisionFounding) &&
    provisionReason.trim().length >= 10 &&
    confirmProvisioning &&
    acknowledgeLaunchControls &&
    !provisioning;

  return (
    <div className="space-y-5" data-testid="promotional-campaigns-panel">
      {/* Header distinguishing application environment vs billing mode vs campaign & waitlist status */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <Tag size={18} className="text-blue-700" /> Promotional Campaigns
          </h2>
          {data && (
            <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="promotions-header-badges">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-semibold ${
                  appEnv === "production"
                    ? "border-blue-300 bg-blue-50 text-blue-900"
                    : "border-slate-300 bg-slate-100 text-slate-800"
                }`}
              >
                <Server size={11} /> Environment: {envLabel}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium ${
                  data.billingState.liveBillingEnabled
                    ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                    : "border-amber-300 bg-amber-50 text-amber-900"
                }`}
              >
                Billing: {billingLabel}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium ${
                  fs?.provisioned
                    ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                    : "border-amber-300 bg-amber-50 text-amber-900"
                }`}
              >
                Campaign: {fs?.provisioned ? "Provisioned" : "Not Provisioned"}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium ${
                  fs?.effectivePublicWaitlistOpen
                    ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                    : "border-slate-300 bg-slate-100 text-slate-700"
                }`}
              >
                Public Waitlist: {fs?.effectivePublicWaitlistOpen ? "Open" : "Closed"}
              </span>
            </div>
          )}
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
            <p className="text-2xl font-bold mt-1 tabular-nums">{data.analytics.totalWaitlistInquiries}</p>
            <p className="text-[11px] text-muted-foreground">{data.analytics.qualifiedOrganizations} qualified</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5" data-testid="kpi-founding-capacity">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Founding Capacity</p>
            {fs?.provisioned ? (
              <>
                <p className="text-2xl font-bold mt-1 tabular-nums">
                  {fs.remainingCapacity ?? 0} / {fs.persistedMaxQualifyingOrgs ?? FOUNDING_MAX_QUALIFYING_ORGS}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {data.analytics.redeemedMemberships} redeemed · {data.analytics.pendingReservations} pending
                </p>
              </>
            ) : (
              <>
                <p className="text-lg font-bold mt-1.5 text-amber-900">Not Provisioned</p>
                <p className="text-[11px] text-muted-foreground">
                  Planned cap: {fs?.plannedMaxQualifyingOrgs ?? FOUNDING_MAX_QUALIFYING_ORGS} orgs (unprovisioned)
                </p>
              </>
            )}
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
              Contracted Net ({data.billingState.liveBillingEnabled ? "Live" : "Simulated / Test"})
            </p>
            <p className="text-2xl font-bold mt-1 tabular-nums">{fmtDollars(data.analytics.contractedNetValueCents)}</p>
            <p className="text-[11px] text-muted-foreground">
              Discounts: {fmtDollars(data.analytics.promotionalDiscountsGrantedCents)}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Actual Collected</p>
            <p className="text-2xl font-bold mt-1 tabular-nums">{fmtDollars(data.analytics.actualCollectedRevenueCents)}</p>
            <p className="text-[11px] text-muted-foreground">
              {data.billingState.liveBillingEnabled ? "Verified live revenue" : "Live billing disabled"}
            </p>
          </div>
        </div>
      )}

      {/* Founding Customer Campaign Management Section */}
      {data && fs && (
        <section
          className="rounded-xl border border-border bg-card p-4 space-y-4"
          data-testid="founding-campaign-management"
        >
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
            <div>
              <p className="text-xs font-mono text-muted-foreground">{fs.campaignKey}</p>
              <h3 className="text-base font-semibold flex items-center gap-2">
                <Sparkles size={15} className="text-blue-700" /> Founding Customer Campaign Management
              </h3>
            </div>
            <StatePill
              label={fs.provisioned ? `Provisioned (${fs.lifecycleState ?? "approved"})` : "Not Provisioned"}
              active={fs.provisioned}
            />
          </div>

          {/* Authoritative Persisted State Matrix */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 text-xs" data-testid="founding-state-matrix">
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Campaign Record</p>
              <p className="font-semibold">{fs.provisioned ? `Provisioned (#${fs.campaignId})` : "Not Provisioned"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Lifecycle Status</p>
              <p className="font-semibold capitalize">{fs.lifecycleState ?? "Not Provisioned"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Marketing Visibility</p>
              <p className="font-semibold">{fs.marketingVisible ? "Visible" : "Hidden"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Campaign Waitlist</p>
              <p className="font-semibold">{fs.campaignWaitlistEnabled ? "Enabled" : "Disabled"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Global Public Waitlist</p>
              <p className="font-semibold">{fs.globalPublicWaitlistOpen ? "Open" : "Closed"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Effective Public Waitlist</p>
              <p className="font-semibold">{fs.effectivePublicWaitlistOpen ? "Open" : "Closed"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Enrollment</p>
              <p className="font-semibold">{fs.enrollmentEnabled ? "Enabled" : "Disabled"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Redemption</p>
              <p className="font-semibold">{fs.redemptionEnabled ? "Enabled" : "Disabled"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Sandbox Stripe Sync</p>
              <p className="font-semibold">{fs.sandboxSyncEnabled ? "Enabled" : "Disabled"}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">Production Stripe Sync</p>
              <p className="font-semibold text-amber-800">{fs.productionSyncEnabled ? "Enabled" : "Locked Off"}</p>
            </div>
          </div>

          {msg && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs ${
                msg.tone === "ok"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                  : "border-red-200 bg-red-50 text-red-900"
              }`}
              data-testid="founding-provision-feedback"
            >
              {msg.text}
            </div>
          )}

          {/* Unprovisioned Flow: Approved Terms + Owner-Only Provisioning Confirmation */}
          {!fs.provisioned && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-1">
              <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-4 space-y-2.5 text-xs">
                <div className="flex items-center gap-2 font-semibold text-amber-950">
                  <AlertTriangle size={15} className="text-amber-700 shrink-0" />
                  <span>No Persisted Founding Customer Campaign in {envLabel}</span>
                </div>
                <p className="text-muted-foreground">
                  Review the owner-approved planned terms for <span className="font-mono font-semibold text-foreground">{FOUNDING_CAMPAIGN_KEY}</span> before provisioning:
                </p>
                <ul className="list-disc pl-4 space-y-1 text-foreground">
                  <li>
                    <strong>Capacity &amp; Discount:</strong> Maximum {FOUNDING_MAX_QUALIFYING_ORGS} qualifying organizations · {FOUNDING_DISCOUNT_PERCENT}% off for the first {FOUNDING_DURATION_MONTHS} months.
                  </li>
                  <li>
                    <strong>Eligible Plans &amp; Intervals:</strong> Starter, Growth, and Multi-Location / Pro base subscriptions; monthly and annual intervals (approved discount stacking rules preserved).
                  </li>
                  <li>
                    <strong>Exclusions:</strong> Additional Pro tenants, Guided Onboarding, Enterprise, and Consultant Partner arrangements are excluded.
                  </li>
                  <li>
                    <strong>Waitlist &amp; Benefit Rules:</strong> Waitlist submissions do not reserve capacity and do not constitute approval or enrollment. Redeemed customer benefits are preserved under approved rules.
                  </li>
                  <li>
                    <strong>Initial Provisioned State:</strong> Lifecycle <code>approved</code>, marketing visible <code>true</code>, campaign waitlist <code>true</code>; enrollment, redemption, sandbox sync, and production sync remain <code>false</code>.
                  </li>
                  <li>
                    <strong>Strict Isolation:</strong> Global public waitlist and all five commercial launch controls remain <code>false</code>. Creates zero Stripe resources, subscriptions, accounts, reservations, or enrollments.
                  </li>
                </ul>
              </div>

              <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="font-semibold text-sm flex items-center gap-1.5">
                    <Lock size={14} className="text-blue-700" /> Provision Founding Customer Campaign
                  </h4>
                  <span
                    className={`rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
                      appEnv === "production"
                        ? "bg-blue-700 text-white"
                        : "bg-slate-800 text-white"
                    }`}
                  >
                    Target: {envLabel}
                  </span>
                </div>

                {data.canProvisionFounding ? (
                  <form onSubmit={handleProvisionFounding} className="space-y-3" data-testid="provision-founding-form">
                    <p className="text-muted-foreground">
                      Canonical Platform Owner action. Requires a fresh sign-in within the last 10 minutes, a valid session-bound CSRF token, and an audited administrative reason.
                    </p>
                    <div className="space-y-1">
                      <label htmlFor="founding-provision-reason" className="font-medium text-foreground block">
                        Administrative reason (min 10 characters)
                      </label>
                      <textarea
                        id="founding-provision-reason"
                        value={provisionReason}
                        onChange={(e) => setProvisionReason(e.target.value)}
                        rows={2}
                        maxLength={500}
                        placeholder={`Example: Provision approved founding-customer-2026 campaign in ${envLabel.toLowerCase()} for Gate A readiness`}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-600"
                        required
                      />
                    </div>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={confirmProvisioning}
                        onChange={(e) => setConfirmProvisioning(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        I confirm provisioning <strong>{FOUNDING_CAMPAIGN_KEY}</strong> with the approved 25-organization, 25% / 12-month terms in <strong>{envLabel}</strong>.
                      </span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={acknowledgeLaunchControls}
                        onChange={(e) => setAcknowledgeLaunchControls(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        I acknowledge that provisioning does <strong>not</strong> open public registration, does <strong>not</strong> open the global public waitlist, does <strong>not</strong> activate billing, and creates no Stripe resources.
                      </span>
                    </label>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={!canSubmitProvision}
                      className="w-full bg-blue-700 hover:bg-blue-800 text-white"
                      data-testid="button-provision-founding-campaign"
                    >
                      {provisioning ? "Provisioning Campaign..." : `Provision Founding Customer Campaign (${envLabel})`}
                    </Button>
                  </form>
                ) : (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-muted-foreground">
                    Only the canonical Platform Owner can provision the Founding Customer campaign. Sign in with the canonical Platform Owner account to proceed.
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Campaign Controls & Stripe Coupon Mappings (when provisioned) */}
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
                <span className="font-semibold text-emerald-700">{primary.preserve_redeemed_benefits ? "Yes" : "No"}</span>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-card p-4 space-y-3">
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <ShieldCheck size={15} className="text-blue-700" /> Stripe Coupon Mappings &amp; Price Preview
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
              <p className="text-xs text-muted-foreground">No Stripe coupon mapped yet (Stripe synchronization remains disabled).</p>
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
