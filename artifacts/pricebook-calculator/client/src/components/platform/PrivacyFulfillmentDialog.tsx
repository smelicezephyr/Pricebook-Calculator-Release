import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";
import { sendWithdrawal } from "@/lib/withdrawalRequestId";
import { withdrawalErrorMessage, withdrawalOutcomeMessage, type WithdrawalResponse } from "@/lib/withdrawalMessages";

type RequestType = "access" | "correction" | "marketing_withdrawal" | "inquiry_withdrawal" | "personal_data_deletion";
type RequestStatus = "received" | "verification_pending" | "verified" | "in_progress" | "completed" | "declined";

interface Props {
  request: { id: number; inquiry_id: number; request_type: RequestType; status: RequestStatus };
  typeLabel: string;
  statusLabels: Record<RequestStatus, string>;
  inquiry: {
    business_email: string;
    inquiry_withdrawn_at?: string | null;
    inquiry_is_withdrawn?: boolean;
    inquiry_withdrawal_effective_at?: string | null;
    inquiry_withdrawn_by_name?: string | null;
    inquiry_withdrawal_reason?: string | null;
  };
  environment: string;
  actorId: number | null;
  onClose: () => void;
  onSaved: (message: string) => void;
  onEvidenceRecorded: () => void;
}

interface SuppressionStatus {
  verified: boolean;
  suppressedAt: string | null;
  matchingInquiryCount: number;
  unsuppressedInquiryCount: number;
}

const VERIFICATION_METHODS = [
  ["email_reply_verified", "Verified email reply"],
  ["owner_direct_verification", "Direct owner verification"],
  ["authenticated_admin_review", "Authenticated admin review"],
] as const;

const DELIVERY_CHANNELS = [
  ["verified_email", "Verified email"],
  ["secure_export", "Secure export"],
  ["direct_owner_response", "Direct owner response"],
] as const;

// Field names only; personal values are never collected here.
const CORRECTABLE_FIELDS = [
  ["first_name", "First name"],
  ["last_name", "Last name"],
  ["business_email", "Business email"],
  ["company_name", "Company name"],
  ["job_title", "Job title"],
  ["company_website", "Company website"],
  ["tenant_count_label", "Tenant count"],
  ["interested_plan_id", "Interested plan"],
  ["preferred_interval", "Billing interval"],
  ["requirements", "Requirements"],
] as const;

const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2 text-xs";

function Choice(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly (readonly [string, string])[];
  testId: string;
}) {
  return (
    <label className="block space-y-1 font-medium">
      {props.label}
      <select className={selectClass} value={props.value} onChange={(e) => props.onChange(e.target.value)} data-testid={props.testId}>
        <option value="">Select…</option>
        {props.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

function Confirm({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: string }) {
  return (
    <label className="flex items-start gap-2 cursor-pointer">
      <input type="checkbox" className="mt-0.5" checked={checked} onChange={(e) => onChange(e.target.checked)} data-testid="checkbox-fulfillment-confirm" />
      <span>{children}</span>
    </label>
  );
}

export default function PrivacyFulfillmentDialog({
  request, typeLabel, statusLabels, inquiry, environment, actorId, onClose, onSaved, onEvidenceRecorded,
}: Props) {
  const type = request.request_type;
  const [status, setStatus] = useState<RequestStatus>(request.status);
  const [reason, setReason] = useState("");
  const [method, setMethod] = useState("");
  const [channel, setChannel] = useState("");
  const [fields, setFields] = useState<string[]>([]);
  const [reference, setReference] = useState("");
  const [effectiveDate, setEffectiveDate] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const completing = status === "completed";
  // Evidence from before a reopen is history, not current fulfillment evidence.
  const hasWithdrawalEvidence = inquiry.inquiry_is_withdrawn ?? Boolean(inquiry.inquiry_withdrawn_at);

  const suppression = useQuery({
    queryKey: ["platform-admin", "marketing-suppression", request.inquiry_id],
    queryFn: () => paGet<SuppressionStatus>(`/inquiries/${request.inquiry_id}/marketing-suppression-status`),
    enabled: type === "marketing_withdrawal",
    staleTime: 0,
  });

  const blocked =
    completing &&
    ((type === "marketing_withdrawal" && !suppression.data?.verified) ||
      (type === "inquiry_withdrawal" && !hasWithdrawalEvidence));

  const reasonMissing = () => {
    if (reason.trim().length >= 5) return false;
    setError("Enter an administrative reason of at least 5 characters.");
    return true;
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const withdraw = (
    action: "marketing" | "inquiry", path: string,
    details: { verificationMethod?: string; effectiveAt?: string },
  ) => {
    const body = { reason: reason.trim(), expectedEmail: inquiry.business_email, ...details };
    setNotice(null);
    void run(async () => {
      try {
        const res = await sendWithdrawal(
          { action, environment, actorId, inquiryId: request.inquiry_id, ...body },
          (requestId) => paSend<WithdrawalResponse>("POST", `/inquiries/${request.inquiry_id}/${path}`, { ...body, requestId }));
        setNotice(withdrawalOutcomeMessage(action, res));
      } catch (e) {
        setError(withdrawalErrorMessage(e));
      }
      // Show the record as it is now, whatever happened.
      if (action === "marketing") await suppression.refetch();
      onEvidenceRecorded();
    });
  };

  const applySuppression = () => {
    if (reasonMissing()) return;
    withdraw("marketing", "withdraw-marketing-consent", {});
  };

  const recordWithdrawal = () => {
    if (!method) return setError("Choose how the withdrawal request was verified.");
    if (reasonMissing()) return;
    withdraw("inquiry", "record-inquiry-withdrawal", {
      verificationMethod: method,
      // Date-only input: midnight UTC of the chosen day (never in the future).
      ...(effectiveDate ? { effectiveAt: `${effectiveDate}T00:00:00.000Z` } : {}),
    });
  };

  // The server is authoritative; its validation message is shown verbatim.
  const save = () => {
    if (reasonMissing()) return;
    const body: Record<string, unknown> = { status, reason: reason.trim() };
    if (completing) {
      const evidence: Record<string, unknown> = {};
      if (method && type !== "inquiry_withdrawal") evidence.verificationMethod = method;
      if (type === "correction") {
        if (fields.length) evidence.correctedFields = fields;
        body.confirmCorrectionsCompleted = confirmed;
      }
      if (type === "access") {
        if (channel) evidence.deliveryChannel = channel;
        body.confirmDeliveryCompleted = confirmed;
      }
      if (type === "personal_data_deletion") {
        if (reference.trim()) evidence.manualReferenceId = reference.trim();
        evidence.manualFulfillmentVerified = confirmed;
        body.confirmManualFulfillment = confirmed;
      }
      body.fulfillmentEvidence = evidence;
    }
    void run(async () => {
      await paSend("PATCH", `/inquiries/${request.inquiry_id}/privacy-requests/${request.id}`, body);
      onSaved("Privacy request status updated and audited.");
    });
  };

  const verificationChoice = (
    <Choice label="Verification method" value={method} onChange={setMethod} options={VERIFICATION_METHODS} testId="select-verification-method" />
  );

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto" data-testid="dialog-privacy-fulfillment">
        <DialogHeader>
          <DialogTitle>{typeLabel}</DialogTitle>
          <DialogDescription>Update this request. Nothing is deleted or sent automatically.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-xs">
          <label className="block space-y-1 font-medium">
            Status
            <select
              className={selectClass}
              value={status}
              onChange={(e) => { setStatus(e.target.value as RequestStatus); setError(null); }}
              data-testid="select-fulfillment-status"
            >
              {(Object.keys(statusLabels) as RequestStatus[]).map((s) => <option key={s} value={s}>{statusLabels[s]}</option>)}
            </select>
          </label>

          {type === "marketing_withdrawal" && (
            <div className="rounded-md border border-border p-2.5 space-y-2" data-testid="suppression-status">
              {suppression.isLoading ? (
                <p>Verifying suppression…</p>
              ) : suppression.error ? (
                <p className="text-red-700">{errorText(suppression.error)}</p>
              ) : suppression.data?.verified ? (
                <p className="text-emerald-800 font-medium">
                  Suppression verified: {suppression.data.matchingInquiryCount} matching inquiry record(s) excluded from marketing
                  {suppression.data.suppressedAt ? ` since ${fmtDate(suppression.data.suppressedAt)}` : ""}.
                </p>
              ) : (
                <>
                  <p className="text-amber-900 font-medium">
                    Not verified: {suppression.data?.unsuppressedInquiryCount ?? 0} matching record(s) are not suppressed.
                  </p>
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={applySuppression} data-testid="button-apply-suppression">
                    Apply marketing suppression
                  </Button>
                </>
              )}
            </div>
          )}

          {type === "inquiry_withdrawal" && (
            <div className="rounded-md border border-border p-2.5 space-y-2" data-testid="inquiry-withdrawal-evidence">
              {hasWithdrawalEvidence && inquiry.inquiry_withdrawn_at ? (
                <>
                  <p className="font-medium text-emerald-800">Withdrawal evidence recorded</p>
                  <p>Effective date: {(inquiry.inquiry_withdrawal_effective_at ?? inquiry.inquiry_withdrawn_at).slice(0, 10)}</p>
                  <p>
                    Recorded {fmtDate(inquiry.inquiry_withdrawn_at)}
                    {inquiry.inquiry_withdrawn_by_name ? ` by ${inquiry.inquiry_withdrawn_by_name}` : ""}
                  </p>
                  {inquiry.inquiry_withdrawal_reason && <p>{inquiry.inquiry_withdrawal_reason}</p>}
                </>
              ) : (
                <>
                  <p className="text-amber-900 font-medium">
                    No withdrawal evidence. A lost or withdrawn sales outcome does not count. Recording it also withdraws marketing for this address.
                  </p>
                  {verificationChoice}
                  <label className="block space-y-1 font-medium">
                    Effective date (defaults to today)
                    <Input type="date" className="h-9 text-xs" max={new Date().toISOString().slice(0, 10)} value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} />
                  </label>
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={recordWithdrawal} data-testid="button-record-inquiry-withdrawal">
                    Record inquiry withdrawal
                  </Button>
                </>
              )}
            </div>
          )}

          {type === "personal_data_deletion" && (
            <p className="rounded-md border border-red-300 bg-red-50 p-2.5 font-medium text-red-900" data-testid="erasure-unavailable-notice">
              Automated erasure is unavailable. Saving here deletes nothing. Mark completed only after the deletion was actually performed and verified by hand.
            </p>
          )}

          {completing && type === "marketing_withdrawal" && verificationChoice}

          {completing && type === "correction" && (
            <>
              <fieldset className="space-y-1">
                <legend className="font-medium">Corrected fields (names only)</legend>
                <div className="grid grid-cols-2 gap-1">
                  {CORRECTABLE_FIELDS.map(([v, l]) => (
                    <label key={v} className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={fields.includes(v)}
                        onChange={(e) => setFields((f) => (e.target.checked ? [...f, v] : f.filter((x) => x !== v)))}
                        data-testid={`checkbox-field-${v}`}
                      />
                      {l}
                    </label>
                  ))}
                </div>
              </fieldset>
              {verificationChoice}
              <Confirm checked={confirmed} onChange={setConfirmed}>I confirm these corrections were completed.</Confirm>
            </>
          )}

          {completing && type === "access" && (
            <>
              {verificationChoice}
              <Choice label="Delivery channel" value={channel} onChange={setChannel} options={DELIVERY_CHANNELS} testId="select-delivery-channel" />
              <Confirm checked={confirmed} onChange={setConfirmed}>I confirm the information was already delivered. This form sends nothing.</Confirm>
            </>
          )}

          {completing && type === "personal_data_deletion" && (
            <>
              <label className="block space-y-1 font-medium">
                Manual fulfillment reference
                <Input className="h-9 text-xs" value={reference} maxLength={80} onChange={(e) => setReference(e.target.value)} placeholder="Ticket or log ID (letters, numbers, . _ -)" data-testid="input-manual-reference" />
              </label>
              {verificationChoice}
              <Confirm checked={confirmed} onChange={setConfirmed}>As Platform Owner, I confirm the deletion was performed and independently verified.</Confirm>
            </>
          )}

          <label className="block space-y-1 font-medium">
            Administrative reason
            <Textarea rows={2} className="text-xs" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="input-fulfillment-reason" />
            <span className="block font-normal text-muted-foreground">Kept permanently in audit history. Do not include names, emails, or request contents.</span>
          </label>

          {notice && <p className="font-medium text-foreground" role="status" data-testid="withdrawal-outcome">{notice}</p>}
          {error && <p className="font-medium text-red-700" role="alert" data-testid="fulfillment-error">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="button" size="sm" disabled={busy || blocked} onClick={save} data-testid="button-save-fulfillment">
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
