import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { paSend, errorText } from "@/lib/platformAdmin";

interface Props {
  request: { id: number; inquiry_id: number; reason: string };
  onClose: () => void;
  onSaved: (message: string) => void;
}

interface Preview { matchingInquiryCount: number; otherInquiryCount: number; alreadySuppressed: boolean }

/** Resolves an earlier email address: suppress it after separate verification, or record that it is not the requester's. */
export default function PreviousAddressReviewDialog({ request, onClose, onSaved }: Props) {
  const [email, setEmail] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [evidence, setEvidence] = useState("");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/inquiries/${request.inquiry_id}/privacy-requests/${request.id}`;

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

  const check = () => run(async () => {
    setPreview(await paSend<Preview>("POST", `${base}/previous-address-preview`, { previousEmail: email.trim() }));
  });

  const suppress = () => run(async () => {
    await paSend("POST", `${base}/resolve-previous-address`, {
      decision: "suppress", previousEmail: email.trim(), evidence, requestReference: reference.trim(),
      confirmedInquiryCount: preview!.matchingInquiryCount, reason: reason.trim(), confirm: confirmed,
    });
    onSaved("Earlier address suppressed and the review completed. No consent was granted.");
  });

  const decline = () => run(async () => {
    await paSend("POST", `${base}/resolve-previous-address`, { decision: "not_requesters", reason: reason.trim(), confirm: confirmed });
    onSaved("Recorded that the earlier address is not the requester's. It was not changed.");
  });

  const reasonOk = reason.trim().length >= 5;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto" data-testid="dialog-previous-address-review">
        <DialogHeader>
          <DialogTitle>Resolve earlier email address</DialogTitle>
          <DialogDescription>{request.reason}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-xs">
          <p>An earlier address may belong to someone else. Suppress it only if you verified that the requester controls it.</p>
          <label className="block space-y-1 font-medium">
            Earlier email address
            <Input type="email" className="h-9 text-xs" value={email} onChange={(e) => { setEmail(e.target.value); setPreview(null); }} data-testid="input-previous-email" />
          </label>
          <Button type="button" size="sm" variant="outline" disabled={busy || !email.trim()} onClick={check} data-testid="button-check-previous-address">
            Check who is affected
          </Button>
          {preview && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-2 font-medium text-amber-900" data-testid="previous-address-preview">
              {preview.matchingInquiryCount} inquiry record(s) use this address, {preview.otherInquiryCount} of them other than this one.
              Suppressing opts all of them out of marketing.{preview.alreadySuppressed ? " This address is already suppressed." : ""}
            </p>
          )}
          <label className="block space-y-1 font-medium">
            How did you verify the requester controls it?
            <select className="h-9 w-full rounded-md border border-input bg-background px-2 text-xs" value={evidence} onChange={(e) => setEvidence(e.target.value)} data-testid="select-previous-address-evidence">
              <option value="">Select…</option>
              <option value="request_sent_from_address">Request sent from that address</option>
              <option value="signed_written_request">Signed written request</option>
            </select>
          </label>
          <label className="block space-y-1 font-medium">
            Request reference
            <Input className="h-9 text-xs" maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Ticket or log ID (letters, numbers, . _ -)" data-testid="input-previous-address-reference" />
          </label>
          <label className="block space-y-1 font-medium">
            Administrative reason
            <Textarea rows={2} className="text-xs" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="input-previous-address-reason" />
            <span className="block font-normal text-muted-foreground">Kept permanently. Do not include names or email addresses.</span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="checkbox-previous-address-confirm" />
            <span>I checked this and the decision is correct.</span>
          </label>
          {error && <p className="font-medium text-red-700" role="alert">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>Keep open</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy || !confirmed || !reasonOk} onClick={decline} data-testid="button-not-requesters-address">
            Not the requester's address
          </Button>
          <Button type="button" size="sm" disabled={busy || !preview || !evidence || !reference.trim() || !confirmed || !reasonOk} onClick={suppress} data-testid="button-suppress-previous-address">
            Suppress earlier address
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
