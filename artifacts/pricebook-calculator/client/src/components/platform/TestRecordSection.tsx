import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FlaskConical } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorText, paSend } from "@/lib/platformAdmin";

export interface TestHistoryEntry {
  id: number; inquiry_id: number; action: "classified" | "removed"; actor_name: string | null; reason: string; created_at: string;
}
export interface HeldSubmission {
  id: number; inquiry_id: number; submission: Record<string, unknown>; submitted_at: string;
  reviewed_at: string | null; reviewed_by_name: string | null; review_note: string | null;
  company_name: string; business_email: string; is_test_record: boolean;
}
interface Inquiry {
  id: number; is_test_record?: boolean; test_classified_at?: string | null;
  test_classified_by_name?: string | null; test_classification_reason?: string | null;
}
interface Props {
  inquiry: Inquiry;
  environment: "development" | "production";
  canManage: boolean;
  ready: boolean;
  history: TestHistoryEntry[];
  submissions: HeldSubmission[];
}

export const TEST_EXCLUSION_TEXT =
  "Excluded from commercial lists, totals, reports, exports, marketing, promotions, invitations and sales email. " +
  "Its history, consent evidence and privacy handling are unchanged.";

/** Lists every unreviewed repeat submission, including those whose record is no longer classified. */
export function HeldSubmissionAlert({ submissions, onOpen }: {
  submissions: HeldSubmission[];
  onOpen: (submission: HeldSubmission) => void;
}) {
  const pending = submissions.filter((s) => !s.reviewed_at);
  if (!pending.length) return null;
  return (
    <div className="space-y-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950" role="status" data-testid="held-submission-banner">
      <p className="font-semibold">
        {pending.length === 1 ? "1 repeat submission needs your review." : `${pending.length} repeat submissions need your review.`}
      </p>
      <ul className="max-h-40 space-y-1 overflow-y-auto">
        {pending.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words">
              #{s.inquiry_id} {s.company_name} · {when(s.submitted_at)} · {s.is_test_record ? "test record" : "classification removed"}
            </span>
            <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => onOpen(s)}>
              Open record
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TestRecordBadge() {
  return (
    <span className="shrink-0 rounded border border-fuchsia-400 bg-fuchsia-100 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-fuchsia-900">
      Test record
    </span>
  );
}

const when = (value: string) => new Date(value).toLocaleString();
const FIELD_LABELS: Record<string, string> = {
  firstName: "First name", lastName: "Last name", businessEmail: "Email", companyName: "Company", jobTitle: "Job title",
  companyWebsite: "Website", tenantCountLabel: "Tenants", currentClientTenants: "Current client tenants",
  anticipatedClientTenants: "Anticipated client tenants", requirements: "Requirements", interestedPlanId: "Plan",
  preferredInterval: "Billing interval", contactConsent: "Contact consent", marketingConsent: "Marketing opt-in submitted",
  acknowledgedDisclosureVersion: "Disclosure version",
};

export default function TestRecordSection({ inquiry, environment, canManage, ready, history, submissions }: Props) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isTest = Boolean(inquiry.is_test_record);
  const refresh = () => qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });

  const run = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await paSend("POST", `/inquiries/${inquiry.id}${path}`, { expectedEnvironment: environment, ...body });
      setOpen(false); setReason(""); setConfirmed(false);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-2 rounded-lg border border-border p-3 text-xs" data-testid="test-record-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-sm font-semibold"><FlaskConical size={15} /> Test classification</h4>
        {isTest && <TestRecordBadge />}
      </div>
      {isTest ? (
        <div className="space-y-1">
          <p><strong>Marked:</strong> {inquiry.test_classified_at ? when(inquiry.test_classified_at) : "—"} by {inquiry.test_classified_by_name ?? "Platform Owner"}</p>
          <p><strong>Reason:</strong> {inquiry.test_classification_reason}</p>
          <p className="text-muted-foreground">{TEST_EXCLUSION_TEXT}</p>
        </div>
      ) : (
        <p className="text-muted-foreground">This is a commercial record.</p>
      )}
      {submissions.map((s) => (
        <div key={s.id} className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-amber-950" data-testid="held-submission">
          <p className="font-semibold">
            {s.reviewed_at ? `Later submission, reviewed by ${s.reviewed_by_name}` : "New submission to review"} · {when(s.submitted_at)}
          </p>
          <dl className="space-y-0.5">
            {Object.entries(FIELD_LABELS).map(([key, label]) => {
              const value = s.submission[key];
              if (value === undefined || value === null || value === "") return null;
              return <div key={key} className="break-words"><dt className="inline font-medium">{label}: </dt><dd className="inline">{typeof value === "boolean" ? (value ? "Yes" : "No") : String(value)}</dd></div>;
            })}
          </dl>
          {s.reviewed_at ? <p>Review note: {s.review_note}</p> : (
            <>
              <p>
                It has not changed this record and grants nothing. {isTest
                  ? "If it is genuine interest, remove the test classification or contact them."
                  : "The record is now commercial. If it is genuine interest, contact them."}
              </p>
              {canManage && (
                <Button type="button" size="sm" variant="outline" disabled={busy}
                  onClick={() => {
                    const note = window.prompt("Review note (at least 5 characters)");
                    if (note) void run(`/test-submissions/${s.id}/review`, { reason: note });
                  }}>
                  Mark reviewed
                </Button>
              )}
            </>
          )}
        </div>
      ))}
      {history.length > 0 && (
        <div className="space-y-0.5 text-[11px] text-muted-foreground">
          <p className="font-semibold uppercase tracking-wide">Classification history</p>
          {history.map((h) => (
            <p key={h.id}>{h.action === "classified" ? "Marked as test" : "Classification removed"} · {h.actor_name} · {when(h.created_at)} — {h.reason}</p>
          ))}
        </div>
      )}
      {canManage && (
        <Button type="button" size="sm" variant="outline" disabled={!ready} onClick={() => { setError(null); setOpen(true); }}
          data-testid="button-test-classification">
          {isTest ? "Remove test classification" : "Mark as Test Record"}
        </Button>
      )}
      {!ready && <p className="text-amber-900">Unavailable until database update 0015 is installed.</p>}
      {error && !open && <p role="alert" className="font-medium text-red-700">{error}</p>}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-test-classification">
          <DialogHeader>
            <DialogTitle>{isTest ? "Remove test classification" : "Mark as Test Record"} (#{inquiry.id}, {environment})</DialogTitle>
            <DialogDescription>
              {isTest
                ? "The record returns to commercial lists. This does not grant or restore consent, send email, change its stage or create any commercial relationship."
                : `Marking preserves the record and its history. ${TEST_EXCLUSION_TEXT}`}
            </DialogDescription>
          </DialogHeader>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required)" maxLength={500} aria-label="Classification reason" />
          <label className="flex cursor-pointer items-start gap-2 text-xs">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
            <span>I confirm this change to record #{inquiry.id}.</span>
          </label>
          {error && <p role="alert" className="text-xs font-medium text-red-700">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="button" size="sm" disabled={busy || reason.trim().length < 5 || !confirmed}
              onClick={() => void run(isTest ? "/test-classification/remove" : "/test-classification", { reason: reason.trim(), confirm: true })}>
              {isTest ? "Remove classification" : "Mark as test"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
