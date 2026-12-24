import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RefreshCw,
  Search,
  Building2,
  Users,
  ShieldCheck,
  Lock,
  Unlock,
  Download,
  Sparkles,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { paGet, paSend, paDownloadCsv, fmtDate, errorText } from "@/lib/platformAdmin";
import { ChannelHistory, InquiryChannelCards, type ChannelChange, type ChannelState } from "./InquiryChannels";
import HeldSubmissionAlert from "./HeldSubmissionAlert";
import { TestRecordBadge } from "./TestRecordSection";
import ProspectDetail from "./ProspectDetail";
import { confirmDiscardUnsaved, useWarnBeforeUnload } from "@/lib/unsavedChanges";
import MarketingRecoveryPanel, { type RecoveryEvidence } from "./MarketingRecoveryPanel";
import {
  LEGACY_STATUS_LABELS,
  displayInterval,
  displayPlanName,
  displayStageOrStatus,
  type PrivacyRequestRow,
  type SalesInquiryAuditRow,
  type SalesInquiryRow,
} from "./inquiryRecord";

interface WaitlistAvailability {
  environment: "development" | "production";
  publicWaitlistOpen: boolean;
  campaignWaitlistEnabled: boolean;
  campaignLifecycleState: string | null;
  foundingWaitlistOpen: boolean;
  configLoaded: boolean;
  otherCommercialFlags: {
    publicRegistrationOpen: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
}

interface ProductionWaitlistReadiness {
  ready: boolean;
  blockers: string[];
}

interface InquiryProtectionCapacityBucket {
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string | null;
}

interface InquiryProtectionSummary {
  environment: "development" | "production";
  configuredMode: "trusted_proxy" | "ip_independent" | "unset" | "invalid";
  effectiveMode: "trusted_proxy" | "ip_independent" | "unconfigured" | "invalid";
  perIpProtectionActive: boolean;
  thresholds: {
    windowSeconds: number;
    globalAttemptMax15m: number;
    globalAcceptanceMax15m: number;
    globalAcceptanceMaxHourly: number;
    perEmailMax15m: number;
    perIpMax15m: number | null;
  };
  capacity: {
    globalAttempt15m: InquiryProtectionCapacityBucket;
    globalAcceptance15m: InquiryProtectionCapacityBucket;
    globalAcceptanceHourly: InquiryProtectionCapacityBucket;
    activeThrottledEmailBuckets: number;
  } | null;
  readiness: ProductionWaitlistReadiness;
  sharedCapacityLimitation: string | null;
  abuseResponseGuidance: string;
}

interface PipelineMetrics {
  totalUniqueFoundingProspects: number;
  seatRequested: number;
  underReview: number;
  qualified: number;
  approved: number;
  declined: number;
  withdrawn: number;
  promotionalAllocationsCount: number;
}

interface InquiriesResponse {
  environment?: "development" | "production";
  canManageWaitlistAvailability?: boolean;
  canManagePrivacyFulfillment?: boolean;
  consentLifecycleReady?: boolean;
  marketingRecoveryRequired?: boolean;
  marketingExportLocked?: boolean;
  marketingDisclosureVersion?: string;
  privacySchemaReady?: boolean;
  productionReadiness?: ProductionWaitlistReadiness;
  inquiryProtection?: InquiryProtectionSummary | null;
  availability?: WaitlistAvailability;
  counts?: {
    total: number;
    foundingCustomer: number;
    enterprise: number;
    consultantPartner: number;
  };
  pipelineMetrics?: PipelineMetrics;
  inquiries: SalesInquiryRow[];
  audit: SalesInquiryAuditRow[];
  privacyRequests?: PrivacyRequestRow[];
  channels?: ChannelState[];
  channelHistory?: ChannelChange[];
  inquiryGovernanceReady?: boolean;
  testRecordCount?: number;
}

const PRODUCTION_OPEN_PHRASE = "OPEN PRODUCTION PUBLIC WAITLIST";

export default function SalesPartnershipsPanel() {
  const qc = useQueryClient();
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [stageFilter, setStageFilter] = useState<string>("all");
  const [planFilter, setPlanFilter] = useState<string>("all");
  const [intervalFilter, setIntervalFilter] = useState<string>("all");
  const [marketingFilter, setMarketingFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [recordView, setRecordView] = useState<"commercial" | "test" | "all">("commercial");
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const [recoveryEvidence, setRecoveryEvidence] = useState<RecoveryEvidence | null>(null);

  // Global waitlist availability controls (collapsed by default — Section 12)
  const [showAvailabilityControls, setShowAvailabilityControls] = useState(false);
  const [globalAvailabilityReason, setGlobalAvailabilityReason] = useState("");
  const [confirmWaitlistChange, setConfirmWaitlistChange] = useState(false);
  const [showProdOpenDialog, setShowProdOpenDialog] = useState(false);
  const [prodOpenTypedPhrase, setProdOpenTypedPhrase] = useState("");
  const [togglingWaitlist, setTogglingWaitlist] = useState(false);
  const [availabilityMessage, setAvailabilityMessage] = useState<string | null>(null);

  // Safe CSV Export confirmation state
  const [showExportPanel, setShowExportPanel] = useState(false);
  const [exportProfile, setExportProfile] = useState<"operational" | "marketing">("operational");
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);

  const queryParams = new URLSearchParams();
  if (typeFilter !== "all") queryParams.set("type", typeFilter);
  if (stageFilter !== "all") queryParams.set("stage", stageFilter);
  if (planFilter !== "all") queryParams.set("plan", planFilter);
  if (intervalFilter !== "all") queryParams.set("interval", intervalFilter);
  if (marketingFilter !== "all") queryParams.set("marketingConsent", marketingFilter);
  if (search.trim()) queryParams.set("q", search.trim());
  if (recordView !== "commercial") queryParams.set("view", recordView);

  const q = useQuery<InquiriesResponse>({
    queryKey: ["platform-admin", "inquiries", typeFilter, stageFilter, planFilter, intervalFilter, marketingFilter, search, recordView],
    queryFn: () => paGet(`/inquiries${queryParams.toString() ? `?${queryParams.toString()}` : ""}`),
  });

  // Record context must survive a list reload, or a filter change would discard the open record's drafts.
  const lastData = useRef<InquiriesResponse | undefined>(undefined);
  if (q.data) lastData.current = q.data;
  const context = q.data ?? lastData.current;

  const inquiries = q.data?.inquiries ?? [];
  const availability = q.data?.availability;
  const productionReadiness = q.data?.productionReadiness;
  const counts = q.data?.counts ?? {
    total: inquiries.length,
    foundingCustomer: inquiries.filter((i) => i.inquiry_type === "founding_customer").length,
    enterprise: inquiries.filter((i) => i.inquiry_type === "enterprise").length,
    consultantPartner: inquiries.filter((i) => i.inquiry_type === "consultant_partner").length,
  };
  const metrics = q.data?.pipelineMetrics ?? {
    totalUniqueFoundingProspects: counts.foundingCustomer,
    seatRequested: 0,
    underReview: 0,
    qualified: 0,
    approved: 0,
    declined: 0,
    withdrawn: 0,
    promotionalAllocationsCount: 0,
  };
  const targetEnv = q.data?.environment ?? availability?.environment ?? null;
  const canManageWaitlist = Boolean(q.data?.canManageWaitlistAvailability);

  // Clear stale confirmation & reason values when environment or current open/closed state changes (Section 12)
  useEffect(() => {
    setGlobalAvailabilityReason("");
    setConfirmWaitlistChange(false);
    setProdOpenTypedPhrase("");
    setShowProdOpenDialog(false);
  }, [targetEnv, availability?.publicWaitlistOpen]);

  // The only way to change the open record. Everything specific to a record lives in ProspectDetail,
  // which is rebuilt for each one.
  const selectRecord = (id: number) => {
    if (id === selectedId || !confirmDiscardUnsaved()) return;
    setSelectedId(id);
  };
  useWarnBeforeUnload();
  const closeRecord = useCallback(() => setSelectedId(null), []);
  const showSelectedInList = (isTest: boolean) => {
    setTypeFilter("all");
    setStageFilter("all");
    setPlanFilter("all");
    setIntervalFilter("all");
    setMarketingFilter("all");
    setSearch("");
    setRecordView((view) => (view === "all" ? "all" : isTest ? "test" : "commercial"));
  };

  const submitWaitlistAvailability = async (nextOpen: boolean, prodPhrase?: string) => {
    if (!targetEnv) {
      setAvailabilityMessage("Server environment is unknown. Reload before modifying waitlist availability.");
      return;
    }
    const trimmed = globalAvailabilityReason.trim();
    if (trimmed.length < 5) {
      setAvailabilityMessage("Enter a global waitlist audit reason (at least 5 characters).");
      return;
    }
    if (!confirmWaitlistChange) {
      setAvailabilityMessage("Confirm the target environment and waitlist change before submitting.");
      return;
    }
    setTogglingWaitlist(true);
    setAvailabilityMessage(null);
    try {
      const payload: Record<string, unknown> = {
        publicWaitlistOpen: nextOpen,
        expectedEnvironment: targetEnv,
        reason: trimmed,
        confirmChange: true,
      };
      if (targetEnv === "production" && nextOpen) {
        payload.productionConfirmPhrase = prodPhrase ?? "";
      }
      const res = await paSend<{ unchanged?: boolean; platformAuditLogId?: number | null }>(
        "PATCH",
        "/waitlist/availability",
        payload,
      );
      setGlobalAvailabilityReason("");
      setConfirmWaitlistChange(false);
      setProdOpenTypedPhrase("");
      setShowProdOpenDialog(false);
      setAvailabilityMessage(
        res.unchanged
          ? `Global public waitlist in ${targetEnv} was already ${nextOpen ? "Open" : "Closed"} (no duplicate audit recorded).`
          : `Global public waitlist set to ${nextOpen ? "Open" : "Closed"} in ${targetEnv} and audited${res.platformAuditLogId ? ` (Platform Audit #${res.platformAuditLogId})` : ""}. Other commercial launch flags remain unchanged.`,
      );
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setAvailabilityMessage(errorText(e));
    } finally {
      setTogglingWaitlist(false);
    }
  };

  const handleGlobalAvailabilityClick = () => {
    const nextOpen = !availability?.publicWaitlistOpen;
    if (targetEnv === "production" && nextOpen) {
      setProdOpenTypedPhrase("");
      setShowProdOpenDialog(true);
      return;
    }
    void submitWaitlistAvailability(nextOpen);
  };

  const canManagePrivacyFulfillment = Boolean(q.data?.canManagePrivacyFulfillment);
  const lifecycleReady = Boolean(q.data?.consentLifecycleReady);
  const marketingExportLocked = Boolean(q.data?.marketingExportLocked);

  const handleExportCsv = async () => {
    setExporting(true);
    setExportMessage(null);
    try {
      const { blob, filename } = await paDownloadCsv("/inquiries/export", {
        exportProfile,
        ...(exportProfile === "marketing" && recoveryEvidence
          ? { recoveryManifest: recoveryEvidence.manifest, confirmNewestRecoveryFile: recoveryEvidence.confirmedNewest }
          : {}),
        type: typeFilter,
        stage: stageFilter,
        plan: planFilter,
        interval: intervalFilter,
        // Only the Platform Owner may narrow an export by marketing consent, and nobody can in production.
        marketingConsent: canManagePrivacyFulfillment && !marketingExportLocked ? marketingFilter : "all",
        q: search.trim() || undefined,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExportMessage(`Exported ${filename} (${targetEnv ?? "unknown"}, ${exportProfile} profile) and recorded audit log.`);
      setShowExportPanel(false);
    } catch (e) {
      setExportMessage(errorText(e));
      // A refusal may have opened a recovery hold.
      void qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="sales-partnerships-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">Sales &amp; Waitlist</h2>
          <p className="text-xs text-muted-foreground">
            Environment-scoped Founding Customer acquisition pipeline, Enterprise inquiries, and Consultant Partner applications. Qualifying or approving a prospect never creates an account, workspace, or promotional allocation.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setShowExportPanel((v) => !v);
              setExportMessage(null);
            }}
            className="gap-1.5"
            data-testid="button-open-export-csv"
          >
            <Download size={14} /> Export CSV
          </Button>
          <Button size="sm" variant="outline" onClick={() => q.refetch()} className="gap-1.5">
            <RefreshCw size={14} /> Refresh
          </Button>
        </div>
      </div>

      {/* Safe Environment-Scoped CSV Export Confirmation Panel */}
      {showExportPanel && (
        <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-4 space-y-3" data-testid="csv-export-panel">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">Safe Environment-Scoped CSV Export</h3>
            <p className="text-xs text-muted-foreground">
              Scoped strictly to <strong className="uppercase">{targetEnv ?? "UNKNOWN"}</strong> with active filters applied; test records are always excluded ({inquiries.length} matching unique prospect{inquiries.length === 1 ? "" : "s"} currently displayed). Timestamps are exported in ISO 8601 UTC; formula injection is neutralized; hashes and credentials are excluded; export activity is audited without storing exported PII.
            </p>
            {exportProfile === "marketing" && (
              <p className="text-xs font-medium text-blue-950 bg-blue-100/80 border border-blue-200 rounded-md px-2.5 py-1.5">
                Marketing-Safe exports are unconditionally restricted server-side to contacts with affirmative marketing consent (operational consent never substitutes; internal notes and customer requirements are excluded). Exporting a contact does not imply eligibility for every marketing channel or campaign.
              </p>
            )}
          </div>
          {marketingExportLocked && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900 space-y-1" data-testid="marketing-export-locked">
              <p className="font-semibold">Marketing-Safe export is locked</p>
              <p>Marketing exports are unavailable until independent consent recovery protection has been implemented and approved.</p>
              <p>Marketing consent is still collected and shown on each prospect. Operational reports are prohibited for marketing use and leave out marketing consent.</p>
              {marketingFilter !== "all" && (
                <p className="font-medium">Your marketing consent filter applies on screen only. The report will not be filtered by it.</p>
              )}
            </div>
          )}
          {exportProfile === "marketing" && !marketingExportLocked && (
            lifecycleReady && canManagePrivacyFulfillment && targetEnv ? (
              <MarketingRecoveryPanel
                environment={targetEnv}
                recoveryRequired={Boolean(q.data?.marketingRecoveryRequired)}
                onEvidence={setRecoveryEvidence}
                onChanged={() => void qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] })}
              />
            ) : (
              <p className="text-xs font-medium text-amber-900">
                {canManagePrivacyFulfillment
                  ? "Marketing-Safe export is unavailable until a pending system update is installed."
                  : "Only the Platform Owner can run a Marketing-Safe export."}
              </p>
            )
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Select value={exportProfile} onValueChange={(v) => setExportProfile(v as "operational" | "marketing")}>
              <SelectTrigger className="w-full sm:w-[320px] h-9 bg-background text-xs" data-testid="select-export-profile">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="operational">Operational Report (not for marketing use)</SelectItem>
                <SelectItem value="marketing" disabled={marketingExportLocked}>
                  {marketingExportLocked ? "Marketing-Safe Export (locked)" : "Marketing-Safe Export (affirmative marketing consent only)"}
                </SelectItem>
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="sm"
              disabled={exporting || !targetEnv || (exportProfile === "marketing" && (marketingExportLocked ||
                !recoveryEvidence?.confirmedNewest || Boolean(q.data?.marketingRecoveryRequired)))}
              onClick={handleExportCsv}
              className="gap-1.5"
              data-testid="button-confirm-export-csv"
            >
              <Download size={14} /> {exporting ? "Exporting..." : `Confirm & Download (${targetEnv ?? "unknown"})`}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setShowExportPanel(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {exportMessage && (
        <p className="text-xs font-medium text-foreground" role="status" data-testid="csv-export-message">
          {exportMessage}
        </p>
      )}

      {/* Compact, Always-Visible Global Availability Status + Collapsible Mutation Controls (Section 12) */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-3" data-testid="waitlist-availability-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck size={16} className="text-blue-700 shrink-0" aria-hidden="true" />
            <h3 className="text-sm font-semibold truncate">Public Inquiry Availability</h3>
          </div>
          <span
            className="inline-flex items-center rounded-full border border-border bg-muted px-2.5 py-0.5 text-[11px] font-medium uppercase tracking-wide shrink-0"
            data-testid="waitlist-environment-badge"
          >
            Environment: {targetEnv ?? "UNKNOWN"}
          </span>
        </div>

        <InquiryChannelCards channels={q.data?.channels ?? []} environment={targetEnv} canManage={canManageWaitlist} />
        <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Founding Customer campaign eligibility
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Global Public Waitlist</p>
            <p className="mt-0.5 text-sm font-semibold" data-testid="status-global-waitlist">
              {availability?.publicWaitlistOpen ? "Open" : "Closed"}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Founding Campaign Flag</p>
            <p className="mt-0.5 text-sm font-semibold" data-testid="status-campaign-waitlist">
              {availability?.campaignWaitlistEnabled ? "Enabled" : "Disabled"}
              {availability?.campaignLifecycleState ? ` (${availability.campaignLifecycleState})` : ""}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Effective Founding Waitlist</p>
            <p className="mt-0.5 text-sm font-semibold" data-testid="status-effective-waitlist">
              {availability?.foundingWaitlistOpen ? "Accepting Requests" : "Closed"}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Environment Request Counts</p>
            <p className="mt-0.5 text-xs font-medium tabular-nums" data-testid="waitlist-env-counts">
              {counts.total} unique · {counts.foundingCustomer} waitlist · {counts.enterprise} enterprise · {counts.consultantPartner} partner
              <span className="block text-muted-foreground" data-testid="test-record-count">{q.data?.testRecordCount ?? 0} test records (counted separately)</span>
            </p>
          </div>
        </div>

        {/* Collapsible Global Availability Mutation Section (default collapsed; separate from individual prospect actions) */}
        <div className="rounded-lg border border-border/80 bg-muted/15">
          <button
            type="button"
            onClick={() => setShowAvailabilityControls((v) => !v)}
            className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold text-foreground hover:bg-muted/40 rounded-lg transition-colors"
            aria-expanded={showAvailabilityControls}
            data-testid="button-toggle-global-availability-panel"
          >
            <span className="flex items-center gap-1.5">
              {showAvailabilityControls ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              Global Public Waitlist Availability Controls ({targetEnv ? targetEnv.toUpperCase() : "UNKNOWN"} — Owner Only)
            </span>
            <span className="text-[11px] font-normal text-muted-foreground">
              {showAvailabilityControls ? "Hide controls" : "Collapsed to prevent accidental global changes"}
            </span>
          </button>

          {showAvailabilityControls && (
            <div className="border-t border-border/70 p-3 space-y-2.5" data-testid="global-availability-controls-body">
              {canManageWaitlist && targetEnv ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">
                      Global Waitlist Toggle (separate from individual prospect transitions; requires fresh sign-in)
                    </span>
                    <span
                      className={`rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
                        targetEnv === "production" ? "bg-red-600 text-white" : "bg-slate-800 text-white"
                      }`}
                      data-testid="waitlist-target-env-pill"
                    >
                      Target Environment: {targetEnv}
                    </span>
                  </div>

                  {targetEnv === "production" && !availability?.publicWaitlistOpen && productionReadiness && !productionReadiness.ready && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950 space-y-1">
                      <p className="font-semibold flex items-center gap-1.5">
                        <AlertTriangle size={13} aria-hidden="true" /> Production Gate A Readiness Unresolved (Fail-Closed)
                      </p>
                      <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                        {productionReadiness.blockers.map((b) => (
                          <li key={b}>{b}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <Input
                      value={globalAvailabilityReason}
                      onChange={(e) => setGlobalAvailabilityReason(e.target.value)}
                      placeholder="Enter global waitlist availability reason"
                      className="h-9 flex-1 text-xs"
                      maxLength={500}
                      aria-label="Global waitlist availability audit reason"
                      data-testid="input-waitlist-reason"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant={availability?.publicWaitlistOpen ? "outline" : "default"}
                      disabled={
                        togglingWaitlist ||
                        !availability?.configLoaded ||
                        globalAvailabilityReason.trim().length < 5 ||
                        !confirmWaitlistChange
                      }
                      onClick={handleGlobalAvailabilityClick}
                      className="gap-1.5 shrink-0"
                      data-testid="button-toggle-waitlist-availability"
                    >
                      {availability?.publicWaitlistOpen ? (
                        <>
                          <Lock size={14} aria-hidden="true" /> Close Global Waitlist ({targetEnv})
                        </>
                      ) : (
                        <>
                          <Unlock size={14} aria-hidden="true" /> Open Global Waitlist ({targetEnv})
                        </>
                      )}
                    </Button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Required (minimum 5 characters). Applies only to global public waitlist availability, never to individual prospect records.
                  </p>
                  <label className="flex items-start gap-2 text-xs text-foreground cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmWaitlistChange}
                      onChange={(e) => setConfirmWaitlistChange(e.target.checked)}
                      className="mt-0.5"
                      data-testid="checkbox-confirm-waitlist-change"
                    />
                    <span>
                      I confirm{" "}
                      <strong>{availability?.publicWaitlistOpen ? "closing" : "opening"}</strong> the global public waitlist
                      in <strong className="uppercase">{targetEnv}</strong>. Public registration, customer checkout, live
                      billing, and production enforcement remain unchanged.
                    </span>
                  </label>

                  {/* Concise Owner-Only Inquiry Protection & Live Aggregate Capacity (Phase 6G.12E.5) */}
                  {q.data?.inquiryProtection && (() => {
                    const p = q.data.inquiryProtection;
                    const modeLabel =
                      p.effectiveMode === "trusted_proxy"
                        ? "Trusted Proxy"
                        : p.effectiveMode === "ip_independent"
                          ? "IP-Independent"
                          : p.effectiveMode === "invalid"
                            ? "Invalid (Fail-Closed)"
                            : "Unconfigured";
                    return (
                      <div
                        className="mt-3 rounded-lg border border-border bg-card p-3 space-y-2.5"
                        data-testid="section-inquiry-protection"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground">
                            Inquiry Protection ({p.environment.toUpperCase()})
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-semibold"
                              data-testid="inquiry-protection-mode"
                            >
                              Mode: {modeLabel}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                p.perIpProtectionActive
                                  ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                                  : "border-slate-300 bg-slate-100 text-slate-700"
                              }`}
                              data-testid="inquiry-protection-per-ip"
                            >
                              Per-IP Protection: {p.perIpProtectionActive ? "Active" : "Inactive"}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                p.readiness.ready
                                  ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                                  : "border-amber-300 bg-amber-50 text-amber-900"
                              }`}
                              data-testid="inquiry-protection-readiness"
                            >
                              Gate A: {p.readiness.ready ? "Ready" : `${p.readiness.blockers.length} Blocker${p.readiness.blockers.length === 1 ? "" : "s"}`}
                            </span>
                          </div>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                          <div className="rounded-md bg-muted/40 p-2">
                            <p className="text-muted-foreground">Global Attempts (15m)</p>
                            <p className="font-semibold tabular-nums mt-0.5">
                              {p.capacity ? `${p.capacity.globalAttempt15m.used} / ${p.thresholds.globalAttemptMax15m}` : `Limit: ${p.thresholds.globalAttemptMax15m}`}
                            </p>
                            {p.capacity?.globalAttempt15m.resetsAt && (
                              <p className="text-[10px] text-muted-foreground">Resets {fmtDate(p.capacity.globalAttempt15m.resetsAt)}</p>
                            )}
                          </div>
                          <div className="rounded-md bg-muted/40 p-2">
                            <p className="text-muted-foreground">Global Accepted (15m)</p>
                            <p className="font-semibold tabular-nums mt-0.5">
                              {p.capacity ? `${p.capacity.globalAcceptance15m.used} / ${p.thresholds.globalAcceptanceMax15m}` : `Limit: ${p.thresholds.globalAcceptanceMax15m}`}
                            </p>
                            {p.capacity?.globalAcceptance15m.resetsAt && (
                              <p className="text-[10px] text-muted-foreground">Resets {fmtDate(p.capacity.globalAcceptance15m.resetsAt)}</p>
                            )}
                          </div>
                          <div className="rounded-md bg-muted/40 p-2">
                            <p className="text-muted-foreground">Global Accepted (1h)</p>
                            <p className="font-semibold tabular-nums mt-0.5">
                              {p.capacity ? `${p.capacity.globalAcceptanceHourly.used} / ${p.thresholds.globalAcceptanceMaxHourly}` : `Limit: ${p.thresholds.globalAcceptanceMaxHourly}`}
                            </p>
                            {p.capacity?.globalAcceptanceHourly.resetsAt && (
                              <p className="text-[10px] text-muted-foreground">Resets {fmtDate(p.capacity.globalAcceptanceHourly.resetsAt)}</p>
                            )}
                          </div>
                          <div className="rounded-md bg-muted/40 p-2">
                            <p className="text-muted-foreground">Per-Email Limit (15m)</p>
                            <p className="font-semibold tabular-nums mt-0.5">
                              {p.thresholds.perEmailMax15m} / 15m
                            </p>
                            {p.capacity && (
                              <p className="text-[10px] text-muted-foreground">
                                {p.capacity.activeThrottledEmailBuckets} throttled bucket{p.capacity.activeThrottledEmailBuckets === 1 ? "" : "s"}
                              </p>
                            )}
                          </div>
                        </div>

                        {p.sharedCapacityLimitation && (
                          <p
                            className="rounded-md border border-blue-200 bg-blue-50/70 px-2.5 py-1.5 text-[11px] text-blue-950"
                            data-testid="inquiry-protection-shared-capacity-note"
                          >
                            {p.sharedCapacityLimitation}
                          </p>
                        )}
                        <p className="text-[11px] text-muted-foreground">{p.abuseResponseGuidance}</p>
                      </div>
                    );
                  })()}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {!targetEnv
                    ? "Server environment is unknown. Global waitlist controls are disabled."
                    : "Read-only view. Only the canonical Platform Owner can open or close global public waitlist availability."}
                </p>
              )}
            </div>
          )}
        </div>

        {availabilityMessage && (
          <p className="text-xs font-medium text-foreground" role="status" data-testid="waitlist-availability-message">
            {availabilityMessage}
          </p>
        )}

        <ChannelHistory history={q.data?.channelHistory ?? []} channels={q.data?.channels ?? []} />
      </div>

      {/* Production Waitlist Opening Typed Confirmation Dialog (Section 13) */}
      <Dialog open={showProdOpenDialog} onOpenChange={setShowProdOpenDialog}>
        <DialogContent className="sm:max-w-lg" data-testid="dialog-prod-open-waitlist">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-700">
              <AlertTriangle size={18} aria-hidden="true" /> Confirm Opening PRODUCTION Public Waitlist
            </DialogTitle>
            <DialogDescription>
              This action affects the live PRODUCTION environment. Review every safeguard below before proceeding.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <ul className="list-disc pl-5 space-y-1 text-foreground">
              <li>Production public intake will become accessible to external visitors.</li>
              <li>Real prospective customers may submit personal and business information.</li>
              <li>Public registration, customer checkout, live billing, and production enforcement remain separately controlled.</li>
              <li>All Gate A production launch prerequisites (dedicated rate-limit secret, ingress topology, privacy disclosure, and notification policy) must be verified.</li>
            </ul>
            {productionReadiness && !productionReadiness.ready && (
              <div className="rounded-md border border-red-300 bg-red-50 p-2.5 text-red-900 space-y-1">
                <p className="font-semibold">Blocked — Unresolved Production Readiness Requirements:</p>
                <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                  {productionReadiness.blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="space-y-1.5">
              <label className="font-medium block">
                Type exact phrase to confirm: <span className="font-mono font-bold">{PRODUCTION_OPEN_PHRASE}</span>
              </label>
              <Input
                value={prodOpenTypedPhrase}
                onChange={(e) => setProdOpenTypedPhrase(e.target.value)}
                placeholder={PRODUCTION_OPEN_PHRASE}
                className="h-9 text-xs font-mono"
                data-testid="input-prod-open-phrase"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setShowProdOpenDialog(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={
                togglingWaitlist ||
                prodOpenTypedPhrase !== PRODUCTION_OPEN_PHRASE ||
                !productionReadiness?.ready
              }
              onClick={() => void submitWaitlistAvailability(true, prodOpenTypedPhrase)}
              data-testid="button-confirm-prod-open"
            >
              {togglingWaitlist ? "Opening..." : "Open PRODUCTION Waitlist"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Environment-Scoped Founding Customer Pipeline Metrics */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-2.5" data-testid="pipeline-metrics-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles size={15} className="text-blue-700" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Founding Customer Pipeline ({targetEnv ?? "unknown"} — Unique Prospects)
            </h3>
          </div>
          <span className="text-[11px] text-muted-foreground">
            Promotional Allocations Reserved: <strong className="text-foreground">{metrics.promotionalAllocationsCount}</strong> (separate from prospects)
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          {[
            { label: "Unique Prospects", value: metrics.totalUniqueFoundingProspects },
            { label: "Seat Requested", value: metrics.seatRequested },
            { label: "Under Review", value: metrics.underReview },
            { label: "Qualified", value: metrics.qualified },
            { label: "Approved", value: metrics.approved },
            { label: "Declined", value: metrics.declined },
            { label: "Withdrawn", value: metrics.withdrawn },
          ].map((m) => (
            <div key={m.label} className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
              <p className="text-[11px] text-muted-foreground truncate">{m.label}</p>
              <p className="text-base font-semibold tabular-nums">{m.value}</p>
            </div>
          ))}
        </div>
      </div>

      <HeldSubmissionAlert onOpen={selectRecord} />

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Commercial or test records">
        {([["commercial", "Commercial records"], ["test", `Test records (${q.data?.testRecordCount ?? 0})`], ["all", "All records"]] as const).map(([value, label]) => (
          <Button key={value} type="button" size="sm" variant={recordView === value ? "default" : "outline"}
            onClick={() => { setRecordView(value); setSelectedId(null); }} data-testid={`filter-record-view-${value}`} className="h-8 text-xs">
            {label}
          </Button>
        ))}
      </div>

      {/* Quick inquiry-type shortcuts */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Quick inquiry type filter">
        {[
          { value: "all", label: `All Inquiries (${counts.total})` },
          { value: "founding_customer", label: `Founding Customer Waitlist (${counts.foundingCustomer})` },
          { value: "enterprise", label: `Enterprise / PE (${counts.enterprise})` },
          { value: "consultant_partner", label: `Consultant Partner (${counts.consultantPartner})` },
        ].map((pill) => (
          <Button
            key={pill.value}
            type="button"
            size="sm"
            variant={typeFilter === pill.value ? "default" : "outline"}
            onClick={() => setTypeFilter(pill.value)}
            data-testid={`filter-inquiry-${pill.value}`}
            className="h-8 text-xs"
          >
            {pill.label}
          </Button>
        ))}
      </div>

      {/* Combined Filters */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, contact name, or email..."
            className="pl-8 h-9 text-xs"
            aria-label="Search inquiries"
          />
        </div>
        <Select value={stageFilter} onValueChange={setStageFilter}>
          <SelectTrigger className="w-full sm:w-[155px] h-9 text-xs" data-testid="filter-stage">
            <SelectValue placeholder="All stages" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All stages</SelectItem>
            <SelectItem value="seat_requested">Seat Requested</SelectItem>
            <SelectItem value="under_review">Under Review</SelectItem>
            <SelectItem value="qualified">Qualified</SelectItem>
            <SelectItem value="approved">Approved</SelectItem>
            <SelectItem value="declined">Declined</SelectItem>
            <SelectItem value="withdrawn">Withdrawn</SelectItem>
          </SelectContent>
        </Select>
        <Select value={planFilter} onValueChange={setPlanFilter}>
          <SelectTrigger className="w-full sm:w-[160px] h-9 text-xs" data-testid="filter-plan">
            <SelectValue placeholder="All plans" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All plans</SelectItem>
            <SelectItem value="starter">Starter</SelectItem>
            <SelectItem value="growth">Growth</SelectItem>
            <SelectItem value="pro">Multi-Location / Pro</SelectItem>
          </SelectContent>
        </Select>
        <Select value={intervalFilter} onValueChange={setIntervalFilter}>
          <SelectTrigger className="w-full sm:w-[135px] h-9 text-xs" data-testid="filter-interval">
            <SelectValue placeholder="All intervals" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All intervals</SelectItem>
            <SelectItem value="annual">Annual</SelectItem>
            <SelectItem value="monthly">Monthly</SelectItem>
          </SelectContent>
        </Select>
        <Select value={marketingFilter} onValueChange={setMarketingFilter}>
          <SelectTrigger className="w-full sm:w-[175px] h-9 text-xs" data-testid="filter-marketing-consent">
            <SelectValue placeholder="All consent states" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All marketing consent</SelectItem>
            <SelectItem value="true">Marketing opted in</SelectItem>
            <SelectItem value="false">Marketing not opted in</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Main Split: List (5 cols) + Spacious Organized Prospect Profile (7 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className="lg:col-span-5 rounded-xl border border-border bg-card overflow-hidden">
          {inquiries.length === 0 ? (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No inquiries match the selected filters in {targetEnv ?? "this environment"}.
            </div>
          ) : (
            <div className="divide-y divide-border">
              {inquiries.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => selectRecord(row.id)}
                  data-testid={`inquiry-row-${row.id}`}
                  className={`w-full text-left p-4 hover:bg-muted/40 transition-colors ${selectedId === row.id ? "bg-muted/60" : ""}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {row.inquiry_type === "enterprise" ? (
                          <Building2 size={14} className="text-blue-700 shrink-0" />
                        ) : (
                          <Users size={14} className="text-indigo-700 shrink-0" />
                        )}
                        <span className="font-semibold text-sm break-words">{row.company_name}</span>
                        {row.is_test_record && <TestRecordBadge />}
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-700 shrink-0">
                          {row.inquiry_type === "founding_customer"
                            ? "Founding Waitlist"
                            : row.inquiry_type === "enterprise"
                              ? "Enterprise"
                              : "Consultant Partner"}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5 break-all">
                        #{row.id} · {row.first_name} {row.last_name} · {row.business_email}
                      </p>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        {row.inquiry_type === "founding_customer"
                          ? `${displayPlanName(row.interested_plan_id)} (${displayInterval(row.preferred_interval)}) · ${row.marketing_consent ? "Marketing opt-in" : "Operational only"}`
                          : row.contact_consent
                            ? "Operational consent confirmed"
                            : "Consent pending"}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <span className="inline-block rounded-full border border-border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap">
                        {row.inquiry_type === "founding_customer"
                          ? (row.acquisition_stage_label ?? displayStageOrStatus(row.qualification_status))
                          : LEGACY_STATUS_LABELS[row.status]}
                      </span>
                      <p className="text-[11px] text-muted-foreground mt-1 whitespace-nowrap">{fmtDate(row.created_at)}</p>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Spacious Prospect Profile & Audited Controls */}
        <div className="lg:col-span-7 rounded-xl border border-border bg-card p-5 space-y-5 min-w-0" data-testid="prospect-detail-panel">
          {selectedId !== null && context?.environment ? (
            <ProspectDetail
              key={`${context.environment}:${selectedId}`}
              id={selectedId}
              environment={context.environment}
              canManagePrivacyFulfillment={Boolean(context.canManagePrivacyFulfillment)}
              consentLifecycleReady={Boolean(context.consentLifecycleReady)}
              marketingRecoveryRequired={Boolean(context.marketingRecoveryRequired)}
              marketingDisclosureVersion={context.marketingDisclosureVersion ?? ""}
              governanceReady={Boolean(context.inquiryGovernanceReady)}
              onDiscard={closeRecord}
              listing={{
                settled: Boolean(q.data) && !q.isFetching,
                listed: inquiries.some((row) => row.id === selectedId),
                view: recordView,
                filtered: [typeFilter, stageFilter, planFilter, intervalFilter, marketingFilter].some((f) => f !== "all") || search.trim() !== "",
                show: showSelectedInList,
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground py-12 text-center">
              Select a prospect on the left to inspect identity, product preferences, consent timestamps, acquisition stage actions, internal notes, and recent activity.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
