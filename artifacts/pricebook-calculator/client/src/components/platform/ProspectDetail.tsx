import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clock, Lock, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";
import { setUnsavedChanges } from "@/lib/unsavedChanges";
import OutsideListNotice, { type ListingState } from "./OutsideListNotice";
import PrivacyFulfillmentDialog from "./PrivacyFulfillmentDialog";
import PreviousAddressReviewDialog from "./PreviousAddressReviewDialog";
import { sendWithdrawal } from "@/lib/withdrawalRequestId";
import TestRecordSection, { type TestHistoryEntry } from "./TestRecordSection";
import ConsentActionDialog, { type ConsentAction } from "./ConsentActionDialog";
import { buildProspectTimelineNewestFirst, getInternalNotesNewestFirst } from "@shared/prospectTimeline";
import {
  FOUNDING_STAGE_LABELS,
  LEGACY_STATUS_LABELS,
  LOCKED_COMMERCIAL_STAGES,
  PRIVACY_REQUEST_STATUS_LABELS,
  PRIVACY_REQUEST_TYPE_LABELS,
  displayInterval,
  displayPlanName,
  displayStageOrStatus,
  requiresReason,
  type FoundingStage,
  type PrivacyRequestRow,
  type PrivacyRequestType,
  type SalesInquiryAuditRow,
  type SalesInquiryRow,
} from "./inquiryRecord";

interface Context {
  environment: "development" | "production";
  canManagePrivacyFulfillment: boolean;
  consentLifecycleReady: boolean;
  marketingRecoveryRequired: boolean;
  marketingDisclosureVersion: string;
  governanceReady: boolean;
  listing: ListingState;
  /** Closes the record after its draft was deliberately discarded. */
  onDiscard: () => void;
}

interface RecordResponse {
  environment: "development" | "production";
  inquiry: SalesInquiryRow;
  audit: SalesInquiryAuditRow[];
  privacyRequests: PrivacyRequestRow[];
  testHistory: TestHistoryEntry[];
  heldSubmissions: { pending: number; reviewed: number };
}

/**
 * Loads one inquiry by ID, independently of the list's filters, search and 200-row limit.
 * No editing control exists until the server has returned this exact record for this environment.
 */
export default function ProspectDetail(props: Context & { id: number }) {
  const { id, environment } = props;
  const q = useQuery({
    queryKey: ["platform-admin", "inquiries", "record", environment, id],
    queryFn: () => paGet<RecordResponse>(`/inquiries/${id}`),
    gcTime: 0,
  });
  const data = q.data;
  if (data && data.environment === environment && data.inquiry.id === id) {
    // The list and the record reload separately; explain an absence only when both are current.
    const listing = { ...props.listing, settled: props.listing.settled && !q.isFetching && !q.isError };
    return <ProspectRecord {...props} listing={listing} data={data} />;
  }
  return (
    <p className="text-sm text-muted-foreground py-12 text-center" role="status" data-testid="prospect-detail-status">
      {q.error ? errorText(q.error) : data ? "This record belongs to another environment. Reload the page." : `Loading record #${id}…`}
    </p>
  );
}

/** All editing state for one record lives here. The parent rebuilds this for each record, so none can carry over. */
function ProspectRecord({
  data, environment, canManagePrivacyFulfillment, consentLifecycleReady: lifecycleReady,
  marketingRecoveryRequired: recoveryRequired, marketingDisclosureVersion, governanceReady, listing, onDiscard,
}: Context & { data: RecordResponse }) {
  const qc = useQueryClient();
  const selected = data.inquiry;

  const [prospectTransitionReason, setProspectTransitionReason] = useState("");
  const [transitioning, setTransitioning] = useState(false);
  const [transitionMessage, setTransitionMessage] = useState<string | null>(null);

  // Append-only internal note state
  const [newNoteText, setNewNoteText] = useState("");
  const [addingNote, setAddingNote] = useState(false);
  const [noteMessage, setNoteMessage] = useState<string | null>(null);

  // Enterprise / Consultant Partner status and scoping notes. Untouched fields follow the saved record;
  // an edit remembers the values it started from.
  const savedNotes = selected.internal_notes ?? "";
  const [edit, setEdit] = useState<{ status: SalesInquiryRow["status"]; notes: string; baseStatus: SalesInquiryRow["status"]; baseNotes: string } | null>(null);
  const draftStatus = edit?.status ?? selected.status;
  const draftNotes = edit?.notes ?? savedNotes;
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const editConflicts = !saving && edit !== null && (edit.baseStatus !== selected.status || edit.baseNotes !== savedNotes);
  const setDraft = (change: Partial<{ status: SalesInquiryRow["status"]; notes: string }>) => {
    const next = { ...(edit ?? { status: selected.status, notes: savedNotes, baseStatus: selected.status, baseNotes: savedNotes }), ...change };
    setEdit(next.status === next.baseStatus && next.notes === next.baseNotes ? null : next);
  };

  // Prospect privacy & consent workflow state (Phase 6G.12F.5)
  const [withdrawReason, setWithdrawReason] = useState("");
  const [withdrawingMarketing, setWithdrawingMarketing] = useState(false);
  const [privacyActionMessage, setPrivacyActionMessage] = useState<string | null>(null);
  const [showNewPrivacyForm, setShowNewPrivacyForm] = useState(false);
  const [newPrivacyType, setNewPrivacyType] = useState<PrivacyRequestType>("marketing_withdrawal");
  const [newPrivacyReason, setNewPrivacyReason] = useState("");
  const [submittingPrivacyReq, setSubmittingPrivacyReq] = useState(false);
  const [fulfillmentRequest, setFulfillmentRequest] = useState<PrivacyRequestRow | null>(null);
  const [addressReview, setAddressReview] = useState<PrivacyRequestRow | null>(null);
  const [consentAction, setConsentAction] = useState<ConsentAction | null>(null);

  const unsaved = edit !== null ||
    [newNoteText, prospectTransitionReason, withdrawReason, newPrivacyReason].some((text) => text.trim() !== "");
  const description = `#${selected.id} ${selected.company_name}`;
  useEffect(() => {
    setUnsavedChanges(unsaved ? description : null, onDiscard);
    return () => setUnsavedChanges(null);
  }, [unsaved, description, onDiscard]);

  const handleFoundingTransition = async (nextStage: FoundingStage) => {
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
    if (editConflicts) return;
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
      setEdit(null);
    } catch (e) {
      setSaveMessage(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const inquiryWithdrawn = Boolean(selected.inquiry_is_withdrawn);
  const marketingWithdrawn = Boolean(
    selected.marketing_consent_withdrawn_at &&
    !(selected.marketing_reconsented_at && selected.marketing_reconsented_at >= selected.marketing_consent_withdrawn_at),
  );
  // One plain explanation per unavailable action; the server enforces the same rules.
  const unavailable = !canManagePrivacyFulfillment
    ? "Only the Platform Owner can use consent actions."
    : !lifecycleReady
      ? "Consent actions are unavailable until a pending system update is installed."
      : null;
  const consentRequired = Boolean(selected.marketing_consent_required);
  const reconsentBlocked = unavailable
    ?? (recoveryRequired ? "Finish marketing export recovery verification first."
      : !selected.marketing_suppressed && !consentRequired ? "Only needed after a withdrawal or an email correction."
      : inquiryWithdrawn ? "Reopen the inquiry first." : null);
  const marketingStatus = marketingWithdrawn
    ? "Withdrawn"
    : consentRequired
      ? "Consent required for corrected address"
      : !selected.marketing_consent
        ? "Not Opted In"
        : selected.marketing_reconsented_at
          ? "Opted In · Owner-verified"
          : "Opted In · Public form";
  const reopenBlocked = unavailable ?? (!inquiryWithdrawn ? "Only a withdrawn inquiry can be reopened." : null);
  const selectedPrivacyRequests = data.privacyRequests;

  const handleWithdrawMarketingConsent = async () => {
    const trimmed = withdrawReason.trim();
    if (trimmed.length < 5) {
      setPrivacyActionMessage("Provide an administrative reason (at least 5 characters) to withdraw marketing consent.");
      return;
    }
    setWithdrawingMarketing(true);
    setPrivacyActionMessage(null);
    try {
      const res = await sendWithdrawal({ action: "marketing", inquiryId: selected.id, reason: trimmed }, (requestId) =>
        paSend<{ alreadyWithdrawn?: boolean; replayed?: boolean; suppressionActive?: boolean; previousAddressUnresolved?: boolean; previousAddressInquiryCount?: number | null }>(
          "POST",
          `/inquiries/${selected.id}/withdraw-marketing-consent`,
          { reason: trimmed, expectedEmail: selected.business_email, requestId },
        ));
      setWithdrawReason("");
      const base = res.replayed
        ? res.suppressionActive
          ? "This request had already been recorded; nothing was added."
          : "This request had already been recorded, but consent has been given again since. Submit again to record a new withdrawal."
        : res.alreadyWithdrawn
          ? "Repeat withdrawal recorded and audited (the original withdrawal is preserved)."
          : "Marketing consent withdrawn and audited. Contact is now excluded from Marketing-Safe exports.";
      setPrivacyActionMessage(res.previousAddressUnresolved
        ? `${base} The email was corrected, so this applies to the current address only. The earlier address is NOT suppressed (${res.previousAddressInquiryCount ?? 0} inquiry record(s) use it). Resolve it under Privacy Requests.`
        : base);
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setPrivacyActionMessage(errorText(e));
    } finally {
      setWithdrawingMarketing(false);
    }
  };

  const handleRecordPrivacyRequest = async () => {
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

  const selectedStage = selected.inquiry_type === "founding_customer"
    ? ((selected.acquisition_stage ?? "seat_requested") as FoundingStage)
    : null;
  const selectedTimeline = buildProspectTimelineNewestFirst(selected, data.audit);
  const selectedNotes = getInternalNotesNewestFirst(selected.id, data.audit);

  return (
    <>
      <OutsideListNotice listing={listing} isTest={Boolean(selected.is_test_record)} reference={selected.id} />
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
          {selected.environment ?? environment}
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

      <TestRecordSection
        inquiry={selected}
        environment={environment}
        canManage={canManagePrivacyFulfillment}
        ready={governanceReady}
        history={data.testHistory}
        heldCounts={data.heldSubmissions}
      />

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
                      {canManagePrivacyFulfillment && pr.previous_address_review !== "resolved" && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-5 px-1.5 text-[10px]"
                          onClick={() => (pr.previous_address_review ? setAddressReview(pr) : setFulfillmentRequest(pr))}
                          data-testid={`button-edit-privacy-request-${pr.id}`}
                        >
                          {pr.previous_address_review ? "Resolve earlier address" : "Update"}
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
            disclosureVersion={marketingDisclosureVersion}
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

        {addressReview && addressReview.inquiry_id === selected.id && (
          <PreviousAddressReviewDialog
            key={addressReview.id}
            request={addressReview}
            onClose={() => setAddressReview(null)}
            onSaved={(message) => {
              setAddressReview(null);
              setPrivacyActionMessage(message);
              void qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
            }}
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
          <Select value={draftStatus} disabled={inquiryWithdrawn || saving} onValueChange={(v) => setDraft({ status: v as SalesInquiryRow["status"] })}>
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
            onChange={(e) => setDraft({ notes: e.target.value })}
            disabled={saving}
            rows={2}
            className="text-xs"
            placeholder="Scoping notes..."
          />
          {editConflicts && (
            <div className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900" role="alert" data-testid="edit-conflict">
              <p>The saved status or notes changed while you were editing. Load the saved values before saving.</p>
              <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => setEdit(null)}>
                Load saved values
              </Button>
            </div>
          )}
          <Button type="button" onClick={handleSaveEnterpriseOrPartner} disabled={saving || editConflicts} size="sm" className="gap-1.5">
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
                      : ev.newStatus === "marketing_withdrawal_repeated"
                        ? "Marketing Withdrawal Repeated"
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
  );
}
