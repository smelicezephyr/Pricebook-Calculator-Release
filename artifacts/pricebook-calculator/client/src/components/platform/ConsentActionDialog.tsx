import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { paSend, errorText } from "@/lib/platformAdmin";

export type ConsentAction = "reopen" | "correct-email" | "marketing-reconsent";

const COPY: Record<ConsentAction, { title: string; description: string; confirm: string; submit: string; done: string }> = {
  reopen: {
    title: "Reopen Inquiry",
    description: "Returns the prospect to review. Marketing stays withdrawn and withdrawal history is kept.",
    confirm: "I confirm this inquiry should be reopened for review.",
    submit: "Reopen inquiry",
    done: "Inquiry reopened for review. Marketing remains suppressed.",
  },
  "correct-email": {
    title: "Correct Email Address",
    description: "Marketing consent never moves to the new address. Any suppression covers both addresses.",
    confirm: "I confirm the prospect's corrected address was verified.",
    submit: "Save corrected email",
    done: "Email corrected and audited. The new address has no marketing consent.",
  },
  "marketing-reconsent": {
    title: "Verified Marketing Reconsent",
    description: "Only a new request from the prospect counts. No email is sent.",
    confirm: "The prospect asked to receive email marketing again. This is not my preference.",
    submit: "Record reconsent",
    done: "Reconsent recorded for this verified address. No marketing email was sent.",
  },
};

const FRESH_CONSENT_COPY = {
  title: "Record Fresh Consent",
  description: "Consent did not move to the corrected address. Only a new request from the prospect counts. No email is sent.",
  confirm: "The prospect asked to receive email marketing at this address. This is not my preference.",
  submit: "Record consent",
  done: "Owner-verified consent recorded for the corrected address. No marketing email was sent.",
};

const METHODS = [
  ["email_reply_verified", "I checked an email reply"],
  ["owner_direct_verification", "Direct owner verification"],
] as const;
const CHANNELS = [
  ["email_from_address", "Email sent from that address"],
  ["signed_written_request", "Signed written request"],
] as const;
const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2 text-xs";

interface Props {
  action: ConsentAction;
  inquiry: { id: number; business_email: string };
  disclosureVersion: string;
  /** Corrected address that has never had its own consent. */
  freshConsent?: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}

export default function ConsentActionDialog({ action, inquiry, disclosureVersion, freshConsent, onClose, onDone }: Props) {
  const copy = action === "marketing-reconsent" && freshConsent ? FRESH_CONSENT_COPY : COPY[action];
  const [email, setEmail] = useState("");
  const [method, setMethod] = useState("");
  const [channel, setChannel] = useState("");
  const [reference, setReference] = useState("");
  const [requestedAt, setRequestedAt] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The server is authoritative; its validation message is shown verbatim.
  const submit = async () => {
    setError(null);
    const body: Record<string, unknown> = { reason: reason.trim() };
    if (action === "reopen") body.confirmReopen = confirmed;
    if (action === "correct-email") {
      Object.assign(body, { newEmail: email.trim(), verificationMethod: method, confirmCorrection: confirmed });
    }
    if (action === "marketing-reconsent") {
      if (!requestedAt) return setError("Enter when the prospect asked to receive marketing.");
      Object.assign(body, {
        email: email.trim(),
        requestedAt: new Date(requestedAt).toISOString(),
        requestChannel: channel,
        requestReference: reference.trim(),
        verificationMethod: method,
        disclosureVersion,
        scope: "email_marketing",
        confirmProspectRequested: confirmed,
      });
    }
    setBusy(true);
    try {
      await paSend("POST", `/inquiries/${inquiry.id}/${action}`, body);
      onDone(copy.done);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const choice = (label: string, value: string, set: (v: string) => void, options: readonly (readonly [string, string])[], testId: string) => (
    <label className="block space-y-1 font-medium">
      {label}
      <select className={selectClass} value={value} onChange={(e) => set(e.target.value)} data-testid={testId}>
        <option value="">Select…</option>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto" data-testid={`dialog-${action}`}>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-xs">
          {action === "marketing-reconsent" && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-amber-900" data-testid="owner-attested-notice">
              This is <strong>owner-verified</strong> consent: you are attesting to it. The recipient has not confirmed it
              themselves. Recipient confirmation is required before any automated marketing can be turned on.
            </p>
          )}
          {action !== "reopen" && (
            <label className="block space-y-1 font-medium">
              {action === "correct-email" ? "Corrected email address" : `Verified address (type ${inquiry.business_email})`}
              <Input type="email" className="h-9 text-xs" value={email} onChange={(e) => setEmail(e.target.value)} data-testid="input-consent-email" />
            </label>
          )}
          {action === "marketing-reconsent" && (
            <>
              <label className="block space-y-1 font-medium">
                When the prospect actually asked
                <Input type="datetime-local" className="h-9 text-xs" value={requestedAt} onChange={(e) => setRequestedAt(e.target.value)} data-testid="input-requested-at" />
              </label>
              {choice("How they asked", channel, setChannel, CHANNELS, "select-request-channel")}
              <label className="block space-y-1 font-medium">
                Evidence reference (no names or message text)
                <Input className="h-9 text-xs" maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} data-testid="input-request-reference" />
              </label>
              <p>Disclosure version: <strong>{disclosureVersion}</strong> · Scope: <strong>email marketing</strong></p>
            </>
          )}
          {action !== "reopen" && choice("Verification method", method, setMethod, METHODS, "select-consent-verification")}
          <label className="block space-y-1 font-medium">
            Administrative reason
            <Textarea rows={2} className="text-xs" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="input-consent-reason" />
            <span className="block font-normal text-muted-foreground">Kept permanently. Do not include names or email addresses.</span>
          </label>
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="checkbox-consent-confirm" />
            <span>{copy.confirm}</span>
          </label>
          {error && <p className="font-medium text-red-700" role="alert">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="button" size="sm" disabled={busy || !confirmed} onClick={submit} data-testid="button-consent-submit">
            {busy ? "Saving…" : copy.submit}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
