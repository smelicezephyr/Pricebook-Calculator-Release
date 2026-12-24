import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RefreshCw,
  Search,
  Building2,
  Users,
  CheckCircle2,
  ShieldCheck,
  Lock,
  Unlock,
  Download,
  Clock,
  MessageSquarePlus,
  Sparkles,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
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
import PrivacyFulfillmentDialog from "./PrivacyFulfillmentDialog";
import { ChannelHistory, InquiryChannelCards, type ChannelChange, type ChannelState } from "./InquiryChannels";
import TestRecordSection, { TestRecordBadge, type HeldSubmission, type TestHistoryEntry } from "./TestRecordSection";
import ConsentActionDialog, { type ConsentAction } from "./ConsentActionDialog";
import MarketingRecoveryPanel, { type RecoveryEvidence } from "./MarketingRecoveryPanel";
import {
  buildProspectTimelineNewestFirst,
  getInternalNotesNewestFirst,
} from "@shared/prospectTimeline";

type FoundingStage =
  | "seat_requested"
  | "under_review"
  | "qualified"
  | "approved"
  | "invited"
  | "enrollment_started"
  | "subscription_activated"
  | "active_customer"
  | "declined"
  | "withdrawn";

interface SalesInquiryRow {
  id: number;
  environment?: "development" | "production";
  inquiry_type: "enterprise" | "consultant_partner" | "founding_customer";
  status: "new" | "contacted" | "qualified" | "proposal_sent" | "won" | "lost";
  acquisition_stage?: FoundingStage | null;
  acquisition_stage_label?: string | null;
  allowed_next_stages?: FoundingStage[];
  is_test_record?: boolean;
  test_classified_at?: string | null;
  test_classified_by_name?: string | null;
  test_classification_reason?: string | null;
  first_name: string;
  last_name: string;
  business_email: string;
  company_name: string;
  job_title: string | null;
  company_website: string | null;
  tenant_count_label: string | null;
  current_client_tenants: number | null;
  anticipated_client_tenants: number | null;
  estimated_monthly_cents: number | null;
  annual_revenue_range: string | null;
  requirements: string;
  internal_notes: string | null;
  interested_plan_id: string | null;
  preferred_interval: string | null;
  additional_pro_tenants: number | null;
  contact_consent?: boolean;
  marketing_consent?: boolean;
  original_marketing_consent?: boolean | null;
  marketing_consent_withdrawn_at?: string | null;
  marketing_consent_withdrawn_by_name?: string | null;
  marketing_consent_withdrawal_reason?: string | null;
  inquiry_withdrawn_at?: string | null;
  inquiry_reopened_at?: string | null;
  inquiry_is_withdrawn?: boolean;
  marketing_reconsented_at?: string | null;
  marketing_suppressed?: boolean;
  marketing_consent_required?: boolean;
  inquiry_withdrawal_effective_at?: string | null;
  inquiry_withdrawn_by_name?: string | null;
  inquiry_withdrawal_reason?: string | null;
  consent_recorded_at?: string | null;
  disclosure_version?: string | null;
  duplicate_submission_count?: number;
  last_duplicate_at?: string | null;
  qualification_status: string | null;
  created_at: string;
  updated_at: string;
}

type PrivacyRequestType =
  | "access"
  | "correction"
  | "marketing_withdrawal"
  | "inquiry_withdrawal"
  | "personal_data_deletion";

type PrivacyRequestStatus =
  | "received"
  | "verification_pending"
  | "verified"
  | "in_progress"
  | "completed"
  | "declined";

interface PrivacyRequestRow {
  id: number;
  inquiry_id: number;
  environment: "development" | "production";
  request_type: PrivacyRequestType;
  status: PrivacyRequestStatus;
  requested_at: string;
  completed_at: string | null;
  actor_user_id: number | null;
  actor_name: string | null;
  reason: string;
  created_at: string;
  updated_at: string;
}

interface SalesInquiryAuditRow {
  id: number;
  inquiry_id: number;
  environment?: string;
  actor_name: string | null;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
}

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
  testHistory?: TestHistoryEntry[];
  testSubmissions?: HeldSubmission[];
}

const PRIVACY_REQUEST_TYPE_LABELS: Record<PrivacyRequestType, string> = {
  access: "Access Request",
  correction: "Correction Request",
  marketing_withdrawal: "Marketing Withdrawal",
  inquiry_withdrawal: "Inquiry Withdrawal",
  personal_data_deletion: "Personal Data Deletion",
};

const PRIVACY_REQUEST_STATUS_LABELS: Record<PrivacyRequestStatus, string> = {
  received: "Received",
  verification_pending: "Verification Pending",
  verified: "Verified",
  in_progress: "In Progress",
  completed: "Completed",
  declined: "Declined",
};

const PRODUCTION_OPEN_PHRASE = "OPEN PRODUCTION PUBLIC WAITLIST";

const LEGACY_STATUS_LABELS: Record<SalesInquiryRow["status"], string> = {
  new: "New",
  contacted: "Contacted",
  qualified: "Qualified",
  proposal_sent: "Proposal Sent",
  won: "Won",
  lost: "Lost",
};

const FOUNDING_STAGE_LABELS: Record<FoundingStage, string> = {
  seat_requested: "Seat Requested",
  under_review: "Under Review",
  qualified: "Qualified",
  approved: "Approved",
  invited: "Invited",
  enrollment_started: "Enrollment Started",
  subscription_activated: "Subscription Activated",
  active_customer: "Active Customer",
  declined: "Declined",
  withdrawn: "Withdrawn",
};

const LOCKED_COMMERCIAL_STAGES: readonly { stage: FoundingStage; reason: string }[] = [
  { stage: "invited", reason: "Locked while public registration and customer checkout remain disabled." },
  { stage: "enrollment_started", reason: "Locked while commercial enrollment remains disabled." },
  { stage: "subscription_activated", reason: "Derived strictly from verified Stripe billing activation (never manual)." },
  { stage: "active_customer", reason: "Derived strictly from verified active workspace & billing state (never manual)." },
];

function displayPlanName(planId: string | null | undefined): string {
  if (planId === "starter") return "Starter";
  if (planId === "growth") return "Growth";
  if (planId === "pro") return "Multi-Location / Pro";
  return "Not Provided";
}

function displayInterval(interval: string | null | undefined): string {
  if (interval === "annual") return "Annual";
  if (interval === "monthly") return "Monthly";
  return "Not Provided";
}

function displayStageOrStatus(raw: string | null | undefined): string {
  if (!raw) return "—";
  if (raw === "note_added") return "Internal Note";
  if (raw === "pending_review") return "Seat Requested";
  if (raw in FOUNDING_STAGE_LABELS) return FOUNDING_STAGE_LABELS[raw as FoundingStage];
  if (raw in LEGACY_STATUS_LABELS) return LEGACY_STATUS_LABELS[raw as SalesInquiryRow["status"]];
  return raw.replace(/_/g, " ");
}

function requiresReason(fromStage: FoundingStage, toStage: FoundingStage): boolean {
  if (toStage === "approved" || toStage === "declined" || toStage === "withdrawn") return true;
  if (fromStage === "approved") return true;
  if ((fromStage === "declined" || fromStage === "withdrawn") && toStage === "under_review") return true;
  return false;
}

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

  // Individual prospect transition state (strictly isolated from global waitlist availability)
  const [prospectTransitionReason, setProspectTransitionReason] = useState("");
  const [transitioning, setTransitioning] = useState(false);
  const [transitionMessage, setTransitionMessage] = useState<string | null>(null);

  // Append-only internal note state
  const [newNoteText, setNewNoteText] = useState("");
  const [addingNote, setAddingNote] = useState(false);
  const [noteMessage, setNoteMessage] = useState<string | null>(null);

  // Enterprise / Consultant Partner status state
  const [draftStatus, setDraftStatus] = useState<SalesInquiryRow["status"]>("new");
  const [draftNotes, setDraftNotes] = useState("");
  const [saving, setSaving] = useState(false);

  // Prospect privacy & consent workflow state (Phase 6G.12F.5)
  const [withdrawReason, setWithdrawReason] = useState("");
  const [withdrawingMarketing, setWithdrawingMarketing] = useState(false);
  const [privacyActionMessage, setPrivacyActionMessage] = useState<string | null>(null);
  const [showNewPrivacyForm, setShowNewPrivacyForm] = useState(false);
  const [newPrivacyType, setNewPrivacyType] = useState<PrivacyRequestType>("marketing_withdrawal");
  const [newPrivacyReason, setNewPrivacyReason] = useState("");
  const [submittingPrivacyReq, setSubmittingPrivacyReq] = useState(false);
  const [fulfillmentRequest, setFulfillmentRequest] = useState<PrivacyRequestRow | null>(null);
  const [consentAction, setConsentAction] = useState<ConsentAction | null>(null);
  const [recoveryEvidence, setRecoveryEvidence] = useState<RecoveryEvidence | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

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

  const inquiries = q.data?.inquiries ?? [];
  const allAudit = q.data?.audit ?? [];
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
  const selected = inquiries.find((i) => i.id === selectedId) ?? null;

  const targetEnv = q.data?.environment ?? availability?.environment ?? null;
  const canManageWaitlist = Boolean(q.data?.canManageWaitlistAvailability);

  // Clear stale confirmation & reason values when environment or current open/closed state changes (Section 12)
  useEffect(() => {
    setGlobalAvailabilityReason("");
    setConfirmWaitlistChange(false);
    setProdOpenTypedPhrase("");
    setShowProdOpenDialog(false);
  }, [targetEnv, availability?.publicWaitlistOpen]);

  const openRow = (row: SalesInquiryRow) => {
    setSelectedId(row.id);
    setDraftStatus(row.status);
    setDraftNotes(row.internal_notes ?? "");
    setProspectTransitionReason("");
    setTransitionMessage(null);
    setNewNoteText("");
    setNoteMessage(null);
    setSaveMessage(null);
  };

  const handleFoundingTransition = async (nextStage: FoundingStage) => {
    if (!selected) return;
    const currentStage = (selected.acquisition_stage ?? "seat_requested") as FoundingStage;
    const trimmedReason = prospectTransitionReason.trim();
    if (requiresReason(currentStage, nextStage) && trimmedReason.length < 5) {
      setTransitionMessage(
        `Enter an administrative reason (at least 5 characters) before moving this prospect to ${FOUNDING_STAGE_LABELS[nextStage]}.`,
      );
      return;
    }
    setTransitioning(true);
    setTransitionMessage(null);
    try {
      const res = await paSend<{ unchanged?: boolean }>("PATCH", `/inquiries/${selected.id}`, {
        acquisitionStage: nextStage,
        reason: trimmedReason || undefined,
        expectedUpdatedAt: selected.updated_at,
      });
      setProspectTransitionReason("");
      setTransitionMessage(
        res.unchanged
          ? `Prospect is already in ${FOUNDING_STAGE_LABELS[nextStage]}.`
          : `Moved to ${FOUNDING_STAGE_LABELS[nextStage]} and audited. Approval never reserves promotional capacity or creates an account.`,
      );
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setTransitionMessage(errorText(e));
    } finally {
      setTransitioning(false);
    }
  };

  const handleAddNote = async () => {
    if (!selected) return;
    const trimmed = newNoteText.trim();
    if (trimmed.length < 2) {
      setNoteMessage("Enter a note of at least 2 characters.");
      return;
    }
    setAddingNote(true);
    setNoteMessage(null);
    try {
      await paSend("POST", `/inquiries/${selected.id}/notes`, { note: trimmed });
      setNewNoteText("");
      setNoteMessage("Internal note appended with author attribution.");
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setNoteMessage(errorText(e));
    } finally {
      setAddingNote(false);
    }
  };

  const handleSaveEnterpriseOrPartner = async () => {
    if (!selected) return;
    setSaving(true);
    setSaveMessage(null);
    try {
      await paSend("PATCH", `/inquiries/${selected.id}`, {
        status: draftStatus,
        internalNotes: draftNotes,
        expectedUpdatedAt: selected.updated_at,
      });
      setSaveMessage("Inquiry updated and status change audited. Marking Won never auto-provisions access.");
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setSaveMessage(errorText(e));
    } finally {
      setSaving(false);
    }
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
  const inquiryWithdrawn = Boolean(selected?.inquiry_is_withdrawn);
  const marketingWithdrawn = Boolean(
    selected?.marketing_consent_withdrawn_at &&
    !(selected.marketing_reconsented_at && selected.marketing_reconsented_at >= selected.marketing_consent_withdrawn_at),
  );
  // One plain explanation per unavailable action; the server enforces the same rules.
  const unavailable = !canManagePrivacyFulfillment
    ? "Only the Platform Owner can use consent actions."
    : !lifecycleReady
      ? "Consent actions are unavailable until a pending system update is installed."
      : null;
  const recoveryRequired = Boolean(q.data?.marketingRecoveryRequired);
  const consentRequired = Boolean(selected?.marketing_consent_required);
  const reconsentBlocked = unavailable
    ?? (recoveryRequired ? "Finish marketing export recovery verification first."
      : !selected?.marketing_suppressed && !consentRequired ? "Only needed after a withdrawal or an email correction."
      : inquiryWithdrawn ? "Reopen the inquiry first." : null);
  const marketingStatus = marketingWithdrawn
    ? "Withdrawn"
    : consentRequired
      ? "Consent required for corrected address"
      : !selected?.marketing_consent
        ? "Not Opted In"
        : selected.marketing_reconsented_at
          ? "Opted In · Owner-verified"
          : "Opted In · Public form";
  const reopenBlocked = unavailable ?? (!inquiryWithdrawn ? "Only a withdrawn inquiry can be reopened." : null);
  const selectedPrivacyRequests = selected
    ? (q.data?.privacyRequests ?? []).filter((r) => r.inquiry_id === selected.id)
    : [];

  const handleWithdrawMarketingConsent = async () => {
    if (!selected) return;
    const trimmed = withdrawReason.trim();
    if (trimmed.length < 5) {
      setPrivacyActionMessage("Provide an administrative reason (at least 5 characters) to withdraw marketing consent.");
      return;
    }
    setWithdrawingMarketing(true);
    setPrivacyActionMessage(null);
    try {
      const res = await paSend<{ alreadyWithdrawn?: boolean }>(
        "POST",
        `/inquiries/${selected.id}/withdraw-marketing-consent`,
        { reason: trimmed },
      );
      setWithdrawReason("");
      setPrivacyActionMessage(
        res.alreadyWithdrawn
          ? "Marketing consent was already withdrawn (original withdrawal timestamp preserved)."
          : "Marketing consent withdrawn and audited. Contact is now excluded from Marketing-Safe exports.",
      );
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setPrivacyActionMessage(errorText(e));
    } finally {
      setWithdrawingMarketing(false);
    }
  };

  const handleRecordPrivacyRequest = async () => {
    if (!selected) return;
    const trimmed = newPrivacyReason.trim();
    if (trimmed.length < 5) {
      setPrivacyActionMessage("Provide a privacy-minimized administrative reason (at least 5 characters).");
      return;
    }
    setSubmittingPrivacyReq(true);
    setPrivacyActionMessage(null);
    try {
      await paSend("POST", `/inquiries/${selected.id}/privacy-requests`, {
        requestType: newPrivacyType,
        status: "received",
        reason: trimmed,
      });
      setNewPrivacyReason("");
      setShowNewPrivacyForm(false);
      setPrivacyActionMessage("Privacy request recorded and audited (no data was deleted).");
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setPrivacyActionMessage(errorText(e));
    } finally {
      setSubmittingPrivacyReq(false);
    }
  };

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

  const selectedStage = selected?.inquiry_type === "founding_customer"
    ? ((selected.acquisition_stage ?? "seat_requested") as FoundingStage)
    : null;
  const selectedTimeline = selected ? buildProspectTimelineNewestFirst(selected, allAudit) : [];
  const selectedNotes = selected ? getInternalNotesNewestFirst(selected.id, allAudit) : [];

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

      {(q.data?.testSubmissions ?? []).some((t) => !t.reviewed_at) && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950" role="status" data-testid="held-submission-banner">
          <span className="font-semibold">A new submission matches a test record and needs your review.</span>
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => setRecordView("test")}>Show test records</Button>
        </div>
      )}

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
                  onClick={() => openRow(row)}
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
          {!selected ? (
            <p className="text-sm text-muted-foreground py-12 text-center">
              Select a prospect on the left to inspect identity, product preferences, consent timestamps, acquisition stage actions, internal notes, and recent activity.
            </p>
          ) : (
            <>
              {/* 1. Identity & Company */}
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {selected.inquiry_type === "founding_customer"
                      ? "Founding Customer Waitlist Prospect"
                      : selected.inquiry_type === "enterprise"
                        ? "Enterprise / PE Inquiry"
                        : "Consultant Partner Application"}{" "}
                    · Reference #{selected.id}
                  </p>
                  <h3 className="text-lg font-semibold mt-0.5 break-words">{selected.company_name}</h3>
                  <p className="text-xs text-muted-foreground break-all">
                    {selected.first_name} {selected.last_name} · {selected.business_email}
                  </p>
                </div>
                <span className="rounded-full border border-border bg-muted px-2.5 py-0.5 text-[11px] font-semibold uppercase shrink-0">
                  {selected.environment ?? targetEnv ?? "unknown"}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg border border-border/70 bg-muted/20 p-3 space-y-1 min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Identity &amp; Company</p>
                  <p className="break-words"><strong>Contact:</strong> {selected.first_name} {selected.last_name}</p>
                  <p className="break-all"><strong>Email:</strong> {selected.business_email}</p>
                  <p className="break-words"><strong>Job Title:</strong> {selected.job_title?.trim() || "Not Provided"}</p>
                  <p><strong>Annual Revenue:</strong> {selected.annual_revenue_range?.trim() || "Not Provided"}</p>
                </div>

                <div className="rounded-lg border border-border/70 bg-muted/20 p-3 space-y-1 min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Product Preferences</p>
                  {selected.inquiry_type === "founding_customer" ? (
                    <>
                      <p><strong>Interested Plan:</strong> {displayPlanName(selected.interested_plan_id)}</p>
                      <p><strong>Billing Interval:</strong> {displayInterval(selected.preferred_interval)}</p>
                      <p><strong>ServiceTitan Tenants:</strong> {selected.tenant_count_label || "Not Provided"}</p>
                      {selected.interested_plan_id === "pro" && (
                        <p><strong>Additional Pro Tenants:</strong> {selected.additional_pro_tenants ?? 0}</p>
                      )}
                    </>
                  ) : selected.inquiry_type === "enterprise" ? (
                    <p><strong>ServiceTitan Tenants:</strong> {selected.tenant_count_label || "Not Provided"}</p>
                  ) : (
                    <>
                      <p><strong>Current Client Tenants:</strong> {selected.current_client_tenants ?? 0}</p>
                      <p><strong>Anticipated Client Tenants:</strong> {selected.anticipated_client_tenants ?? "Not Provided"}</p>
                      {selected.estimated_monthly_cents !== null && (
                        <p><strong>Informational Estimate:</strong> ${(selected.estimated_monthly_cents / 100).toLocaleString()}/mo</p>
                      )}
                      {selected.company_website && <p className="break-all"><strong>Website:</strong> {selected.company_website}</p>}
                    </>
                  )}
                </div>
              </div>

              {/* Customer-Submitted Business Requirements */}
              <div className="rounded-lg border border-border/70 bg-muted/15 p-3 text-xs space-y-1">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Customer-Submitted Requirements
                </p>
                <p className="text-foreground whitespace-pre-wrap break-words">{selected.requirements || "None submitted."}</p>
              </div>

              {targetEnv && (
                <TestRecordSection
                  key={selected.id}
                  inquiry={selected}
                  environment={targetEnv}
                  canManage={canManagePrivacyFulfillment}
                  ready={Boolean(q.data?.inquiryGovernanceReady)}
                  history={(q.data?.testHistory ?? []).filter((h) => h.inquiry_id === selected.id)}
                  submissions={(q.data?.testSubmissions ?? []).filter((t) => t.inquiry_id === selected.id)}
                />
              )}

              {/* Compact Privacy & Consent Section (Phase 6G.12F.5 Part B.3) */}
              <div className="rounded-lg border border-border/70 bg-muted/15 p-3 text-xs space-y-2.5" data-testid="prospect-privacy-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Privacy &amp; Consent
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inquiryWithdrawn && (
                      <span className="rounded-full border border-rose-300 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-900" data-testid="badge-inquiry-withdrawn">
                        Inquiry Withdrawn
                      </span>
                    )}
                    {consentRequired && (
                      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900" data-testid="badge-consent-required">
                        Consent Required
                      </span>
                    )}
                    {recoveryRequired && (
                      <span className="rounded-full border border-rose-300 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-900" data-testid="badge-recovery-required">
                        Export Recovery Verification Required
                      </span>
                    )}
                    {selected.marketing_suppressed && (
                      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900" data-testid="badge-marketing-suppressed">
                        Email Suppressed
                      </span>
                    )}
                    {marketingWithdrawn ? (
                      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900" data-testid="badge-marketing-withdrawn">
                        Marketing Withdrawn
                      </span>
                    ) : selected.marketing_consent ? (
                      <span className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-900" data-testid="badge-marketing-opted-in">
                        Marketing Opted In
                      </span>
                    ) : (
                      <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700" data-testid="badge-marketing-not-opted-in">
                        Marketing Not Opted In
                      </span>
                    )}
                    {selectedPrivacyRequests.length > 0 && (
                      <span className="rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-900" data-testid="badge-privacy-request-count">
                        {selectedPrivacyRequests.length} Privacy Request{selectedPrivacyRequests.length === 1 ? "" : "s"}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <p><strong>Operational Contact Consent:</strong> {selected.contact_consent ? "Confirmed" : "Not confirmed"}</p>
                  <p>
                    <strong>Marketing Consent:</strong>{" "}
                    <span data-testid="marketing-status">{marketingStatus}</span>
                  </p>
                  <p><strong>Original Consent Timestamp:</strong> {selected.consent_recorded_at ? fmtDate(selected.consent_recorded_at) : "Not Recorded"}</p>
                  <p><strong>Disclosure Version:</strong> {selected.disclosure_version ?? "Not Recorded"}</p>
                  <p><strong>Original Submission:</strong> {fmtDate(selected.created_at)}</p>
                  <p>
                    <strong>Duplicate Submissions:</strong> {selected.duplicate_submission_count ?? 0}
                    {selected.last_duplicate_at ? ` (latest: ${fmtDate(selected.last_duplicate_at)})` : ""}
                  </p>
                  {selected.marketing_consent_withdrawn_at && (
                    <p className="sm:col-span-2 text-amber-900" data-testid="marketing-withdrawal-details">
                      <strong>Marketing Withdrawn At:</strong> {fmtDate(selected.marketing_consent_withdrawn_at)}
                      {selected.marketing_consent_withdrawn_by_name ? ` by ${selected.marketing_consent_withdrawn_by_name}` : ""}
                      {selected.marketing_consent_withdrawal_reason ? ` — ${selected.marketing_consent_withdrawal_reason}` : ""}
                    </p>
                  )}
                </div>

                {/* Owner-Only Marketing Consent Withdrawal Action */}
                {canManagePrivacyFulfillment && (selected.marketing_consent || consentRequired) && !marketingWithdrawn && (
                  <div className="border-t border-border/60 pt-2 space-y-1.5">
                    <div className="flex flex-col sm:flex-row gap-1.5">
                      <Input
                        value={withdrawReason}
                        onChange={(e) => setWithdrawReason(e.target.value)}
                        placeholder="Reason for marketing withdrawal (min 5 chars)..."
                        className="h-8 text-xs flex-1"
                        maxLength={500}
                        data-testid="input-withdraw-marketing-reason"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={withdrawingMarketing}
                        onClick={handleWithdrawMarketingConsent}
                        className="h-8 text-xs shrink-0"
                        data-testid="button-withdraw-marketing-consent"
                      >
                        {withdrawingMarketing ? "Withdrawing..." : "Withdraw Marketing Consent"}
                      </Button>
                    </div>
                  </div>
                )}

                {/* Compact Privacy Requests List & Record Form */}
                <div className="border-t border-border/60 pt-2 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[11px] font-semibold text-muted-foreground">
                      Privacy Requests ({selectedPrivacyRequests.length})
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setShowNewPrivacyForm((v) => !v)}
                      data-testid="button-toggle-new-privacy-request"
                    >
                      {showNewPrivacyForm ? "Cancel" : "+ Record Request"}
                    </Button>
                  </div>

                  {showNewPrivacyForm && (
                    <div className="rounded-md border border-border bg-card p-2.5 space-y-2" data-testid="form-new-privacy-request">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <Select value={newPrivacyType} onValueChange={(v) => setNewPrivacyType(v as PrivacyRequestType)}>
                          <SelectTrigger className="h-8 text-xs" data-testid="select-privacy-request-type">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(Object.keys(PRIVACY_REQUEST_TYPE_LABELS) as PrivacyRequestType[]).map((t) => (
                              <SelectItem key={t} value={t}>{PRIVACY_REQUEST_TYPE_LABELS[t]}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Input
                          value={newPrivacyReason}
                          onChange={(e) => setNewPrivacyReason(e.target.value)}
                          placeholder="Privacy-minimized reason..."
                          className="h-8 text-xs"
                          maxLength={500}
                          data-testid="input-privacy-request-reason"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] text-muted-foreground">
                          Tracking only — never executes automatic deletion.
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          disabled={submittingPrivacyReq}
                          onClick={handleRecordPrivacyRequest}
                          className="h-7 text-xs"
                          data-testid="button-submit-privacy-request"
                        >
                          {submittingPrivacyReq ? "Saving..." : "Record Request"}
                        </Button>
                      </div>
                    </div>
                  )}

                  {selectedPrivacyRequests.length > 0 ? (
                    <div className="space-y-1.5">
                      {selectedPrivacyRequests.map((pr) => (
                        <div key={pr.id} className="rounded-md border border-border/70 bg-card p-2 space-y-1" data-testid={`privacy-request-row-${pr.id}`}>
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="font-medium text-foreground">
                              {PRIVACY_REQUEST_TYPE_LABELS[pr.request_type]}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-semibold">
                                {PRIVACY_REQUEST_STATUS_LABELS[pr.status]}
                              </span>
                              {canManagePrivacyFulfillment && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-5 px-1.5 text-[10px]"
                                  onClick={() => setFulfillmentRequest(pr)}
                                  data-testid={`button-edit-privacy-request-${pr.id}`}
                                >
                                  Update
                                </Button>
                              )}
                            </div>
                          </div>
                          <p className="text-[11px] text-muted-foreground">
                            Requested {fmtDate(pr.requested_at)}
                            {pr.completed_at ? ` · Completed ${fmtDate(pr.completed_at)}` : ""}
                            {pr.actor_name ? ` · ${pr.actor_name}` : ""}
                          </p>
                          <p className="text-[11px] text-foreground break-words">{pr.reason}</p>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">No privacy requests recorded for this prospect.</p>
                  )}
                </div>

                {selected.marketing_reconsented_at && !marketingWithdrawn && (
                  <p className="border-t border-border/60 pt-2 text-emerald-900">
                    <strong>Owner-verified consent:</strong> {fmtDate(selected.marketing_reconsented_at)} (not recipient-confirmed; earlier history kept)
                  </p>
                )}
                {selected.inquiry_reopened_at && !inquiryWithdrawn && (
                  <p className="text-foreground"><strong>Inquiry Reopened:</strong> {fmtDate(selected.inquiry_reopened_at)}</p>
                )}

                <div className="border-t border-border/60 pt-2 space-y-1" data-testid="consent-actions">
                  <div className="flex flex-wrap gap-1.5">
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={Boolean(reopenBlocked)} onClick={() => setConsentAction("reopen")} data-testid="button-reopen-inquiry">
                      Reopen Inquiry
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={Boolean(reconsentBlocked)} onClick={() => setConsentAction("marketing-reconsent")} data-testid="button-reconsent">
                      {consentRequired ? "Record Fresh Consent" : "Verified Reconsent"}
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={Boolean(unavailable)} onClick={() => setConsentAction("correct-email")} data-testid="button-correct-email">
                      Correct Email
                    </Button>
                  </div>
                  {unavailable ? (
                    <p className="text-[11px] text-muted-foreground">{unavailable}</p>
                  ) : (
                    <>
                      {reopenBlocked && <p className="text-[11px] text-muted-foreground">Reopen: {reopenBlocked}</p>}
                      {reconsentBlocked && <p className="text-[11px] text-muted-foreground">Consent: {reconsentBlocked}</p>}
                    </>
                  )}
                </div>

                {consentAction && (
                  <ConsentActionDialog
                    key={`${consentAction}-${selected.id}`}
                    action={consentAction}
                    freshConsent={consentRequired}
                    inquiry={selected}
                    disclosureVersion={q.data?.marketingDisclosureVersion ?? ""}
                    onClose={() => setConsentAction(null)}
                    onDone={(message) => {
                      setConsentAction(null);
                      setPrivacyActionMessage(message);
                      void qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
                    }}
                  />
                )}

                {selected.inquiry_withdrawn_at && (
                  <p className="border-t border-border/60 pt-2 text-amber-900" data-testid="inquiry-withdrawal-details">
                    <strong>{inquiryWithdrawn ? "Inquiry Withdrawn" : "Earlier Withdrawal"}:</strong> effective {fmtDate(selected.inquiry_withdrawal_effective_at ?? selected.inquiry_withdrawn_at)}
                    {" · "}recorded {fmtDate(selected.inquiry_withdrawn_at)}
                    {selected.inquiry_withdrawn_by_name ? ` by ${selected.inquiry_withdrawn_by_name}` : ""}
                  </p>
                )}

                {fulfillmentRequest && fulfillmentRequest.inquiry_id === selected.id && (
                  <PrivacyFulfillmentDialog
                    key={fulfillmentRequest.id}
                    request={fulfillmentRequest}
                    typeLabel={PRIVACY_REQUEST_TYPE_LABELS[fulfillmentRequest.request_type]}
                    statusLabels={PRIVACY_REQUEST_STATUS_LABELS}
                    inquiry={selected}
                    onClose={() => setFulfillmentRequest(null)}
                    onSaved={(message) => {
                      setFulfillmentRequest(null);
                      setPrivacyActionMessage(message);
                      void qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
                    }}
                    onEvidenceRecorded={() => void qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] })}
                  />
                )}

                {privacyActionMessage && (
                  <p className="text-[11px] font-medium text-foreground" role="status" data-testid="privacy-action-message">
                    {privacyActionMessage}
                  </p>
                )}
              </div>

              {/* Individual Prospect Acquisition Stage Controls */}
              {inquiryWithdrawn && (
                <p className="rounded-md border border-rose-300 bg-rose-50 p-2.5 text-xs font-medium text-rose-900" data-testid="pipeline-locked-notice">
                  Pipeline is locked because this inquiry was withdrawn. Use Reopen Inquiry to return it to review. Notes can still be added.
                </p>
              )}

              {selected.inquiry_type === "founding_customer" && selectedStage ? (
                <div className="rounded-lg border border-border p-3.5 space-y-3" data-testid="founding-pipeline-controls">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Individual Prospect Acquisition Stage (#{selected.id})
                      </p>
                      <p className="text-sm font-semibold text-foreground" data-testid="current-acquisition-stage">
                        {FOUNDING_STAGE_LABELS[selectedStage]}
                      </p>
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      Pre-launch qualification only — approval does not guarantee promotional allocation.
                    </span>
                  </div>

                  <div className="space-y-2">
                    <label htmlFor="prospect-transition-reason" className="text-xs font-medium block">
                      Prospect Transition Reason
                    </label>
                    <Textarea
                      id="prospect-transition-reason"
                      value={prospectTransitionReason}
                      onChange={(e) => setProspectTransitionReason(e.target.value)}
                      placeholder="Enter administrative reason"
                      rows={2}
                      className="text-xs"
                      maxLength={500}
                      data-testid="input-stage-reason"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      Required (minimum 5 characters) for Approved, Declined, Withdrawn, approval reversal, or reopening a declined/withdrawn prospect. Applies only to this individual prospect.
                    </p>
                    <div className="flex flex-wrap gap-2 pt-1">
                      {(selected.allowed_next_stages ?? []).map((nextStage) => (
                        <Button
                          key={nextStage}
                          type="button"
                          size="sm"
                          variant={nextStage === "declined" || nextStage === "withdrawn" ? "outline" : "default"}
                          disabled={transitioning}
                          onClick={() => handleFoundingTransition(nextStage)}
                          data-testid={`button-stage-${nextStage}`}
                          className="h-8 text-xs"
                        >
                          Move to {FOUNDING_STAGE_LABELS[nextStage]}
                        </Button>
                      ))}
                    </div>
                    {transitionMessage && (
                      <p className="text-xs font-medium text-foreground" role="status" data-testid="stage-transition-message">
                        {transitionMessage}
                      </p>
                    )}
                  </div>

                  {/* Visibly Locked Commercial Stages */}
                  <div className="border-t border-border/60 pt-2.5 space-y-1.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
                      <Lock size={12} aria-hidden="true" /> Locked Commercial Stages (Unavailable Pre-Launch)
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {LOCKED_COMMERCIAL_STAGES.map((item) => (
                        <div key={item.stage} className="rounded-md border border-dashed border-border bg-muted/20 px-2.5 py-1.5 text-[11px]">
                          <p className="font-medium text-muted-foreground">{FOUNDING_STAGE_LABELS[item.stage]}</p>
                          <p className="text-[10px] text-muted-foreground/90">{item.reason}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-border p-3.5 space-y-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Independent Commercial Status ({selected.inquiry_type === "enterprise" ? "Enterprise / PE" : "Consultant Partner"})
                  </p>
                  <Select value={draftStatus} disabled={inquiryWithdrawn} onValueChange={(v) => setDraftStatus(v as SalesInquiryRow["status"])}>
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Object.entries(LEGACY_STATUS_LABELS).map(([k, label]) => (
                        <SelectItem key={k} value={k}>{label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Textarea
                    value={draftNotes}
                    onChange={(e) => setDraftNotes(e.target.value)}
                    rows={2}
                    className="text-xs"
                    placeholder="Scoping notes..."
                  />
                  <Button type="button" onClick={handleSaveEnterpriseOrPartner} disabled={saving} size="sm" className="gap-1.5">
                    <CheckCircle2 size={14} /> {saving ? "Saving..." : "Save Audited Update"}
                  </Button>
                  {saveMessage && <p className="text-xs text-muted-foreground">{saveMessage}</p>}
                </div>
              )}

              {/* Append-Only Internal Notes (Visually Distinct Newest-First Entries — Section 8) */}
              <div className="rounded-lg border border-border p-3.5 space-y-3" data-testid="internal-notes-section">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
                  <MessageSquarePlus size={13} aria-hidden="true" /> Internal Notes — Newest First (Never Shared Publicly)
                </p>
                {selectedNotes.length > 0 ? (
                  <div className="space-y-2">
                    {selectedNotes.map((n) => (
                      <div
                        key={n.id}
                        className="rounded-md border border-border/70 bg-muted/25 p-2.5 text-xs space-y-1"
                        data-testid={`internal-note-card-${n.id}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                          <span className="font-semibold text-foreground">{n.actor_name ?? "Platform Admin"}</span>
                          <span>{fmtDate(n.created_at)}</span>
                        </div>
                        <p className="text-foreground whitespace-pre-wrap break-words">{n.note}</p>
                      </div>
                    ))}
                  </div>
                ) : selected.internal_notes?.trim() ? (
                  <div className="rounded-md border border-border/70 bg-muted/25 p-2.5 text-xs space-y-1">
                    <p className="text-[11px] font-semibold text-muted-foreground">Legacy Recorded Notes (Preserved Verbatim)</p>
                    <p className="text-foreground whitespace-pre-wrap break-words">{selected.internal_notes}</p>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">No internal notes recorded yet.</p>
                )}
                <div className="flex flex-col gap-2 pt-1">
                  <Textarea
                    value={newNoteText}
                    onChange={(e) => setNewNoteText(e.target.value)}
                    rows={2}
                    className="text-xs"
                    placeholder="Add an author-attributed internal note..."
                    data-testid="input-internal-note"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={addingNote || newNoteText.trim().length < 2}
                      onClick={handleAddNote}
                      data-testid="button-append-note"
                      className="h-8 text-xs gap-1.5"
                    >
                      <MessageSquarePlus size={13} /> {addingNote ? "Appending..." : "Append Internal Note"}
                    </Button>
                    {noteMessage && <p className="text-xs text-muted-foreground">{noteMessage}</p>}
                  </div>
                </div>
              </div>

              {/* Recent Activity — Newest First (Unified Chronological Timeline — Section 7) */}
              <div className="rounded-lg border border-border/80 bg-muted/10 p-3.5 space-y-2.5" data-testid="prospect-timeline">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
                  <Clock size={13} aria-hidden="true" /> Recent Activity — Newest First
                </p>
                <div className="space-y-2 text-xs">
                  {selectedTimeline.map((ev) => (
                    <div
                      key={ev.key}
                      className={`border-l-2 pl-2.5 ${
                        ev.kind === "initial_submission"
                          ? "border-blue-600"
                          : ev.kind === "duplicate_summary"
                            ? "border-amber-500"
                            : ev.kind === "privacy_action"
                              ? "border-rose-500"
                              : ev.kind === "internal_note"
                                ? "border-indigo-500"
                                : "border-slate-500"
                      }`}
                      data-testid={`timeline-event-${ev.key}`}
                    >
                      {ev.kind === "initial_submission" ? (
                        <>
                          <p className="font-medium">Initial Submission Captured</p>
                          <p className="text-[11px] text-muted-foreground">
                            {fmtDate(ev.timestampIso)} · Consent recorded ({ev.disclosureVersion ?? "v1"})
                          </p>
                        </>
                      ) : ev.kind === "duplicate_summary" ? (
                        <>
                          <p className="font-medium">
                            Duplicate Submission Summary ({ev.duplicateCount} repeat{ev.duplicateCount === 1 ? "" : "s"})
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            Latest repeat: {fmtDate(ev.timestampIso)} · Original consent preserved
                          </p>
                        </>
                      ) : ev.kind === "privacy_action" ? (
                        <>
                          <p className="font-medium">
                            {ev.newStatus === "marketing_consent_withdrawn"
                              ? "Marketing Consent Withdrawn"
                              : ev.newStatus === "inquiry_withdrawal_recorded"
                                ? "Inquiry Withdrawal Recorded"
                              : ev.newStatus === "inquiry_reopened"
                                ? "Inquiry Reopened"
                              : ev.newStatus === "email_corrected"
                                ? "Email Address Corrected"
                              : ev.newStatus === "marketing_reconsented"
                                ? "Marketing Reconsent Verified"
                              : ev.newStatus === "privacy_request_recorded"
                                ? "Privacy Request Recorded"
                                : "Privacy Request Updated"}{" "}
                            ({ev.actorName ?? "Platform Admin"})
                          </p>
                          <p className="text-[11px] text-muted-foreground break-words">
                            {fmtDate(ev.timestampIso)}
                            {ev.note ? ` — ${ev.note}` : ""}
                          </p>
                        </>
                      ) : ev.kind === "internal_note" ? (
                        <>
                          <p className="font-medium">Internal Note by {ev.actorName ?? "Platform Admin"}</p>
                          <p className="text-[11px] text-muted-foreground break-words">
                            {fmtDate(ev.timestampIso)}
                            {ev.note ? ` — ${ev.note}` : ""}
                          </p>
                        </>
                      ) : (
                        <>
                          <p className="font-medium">
                            {displayStageOrStatus(ev.previousStatus)} → {displayStageOrStatus(ev.newStatus)} ({ev.actorName ?? "Platform Admin"})
                          </p>
                          <p className="text-[11px] text-muted-foreground break-words">
                            {fmtDate(ev.timestampIso)}
                            {ev.note ? ` — ${ev.note}` : ""}
                          </p>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
