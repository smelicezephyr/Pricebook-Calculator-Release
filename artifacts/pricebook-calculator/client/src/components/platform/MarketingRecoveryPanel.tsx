import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { paSend, errorText } from "@/lib/platformAdmin";

interface RecoveryFile { environment: string; historyStartedAt: string; generatedAt: string; entries: string[] }
export interface RecoveryEvidence { manifest: RecoveryFile; confirmedNewest: boolean }

// Kept in memory only, so the owner picks the file once per page load. Never written to browser storage.
let retained: RecoveryEvidence | null = null;

const when = (iso: string) => new Date(iso).toLocaleString();

function save(file: RecoveryFile) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `suppression-recovery-${file.environment}-${file.generatedAt.replace(/[:.]/g, "-")}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

interface Props {
  environment: string;
  /** The server has latched a restore discrepancy, or the owner declared a restore. */
  recoveryRequired: boolean;
  onEvidence: (evidence: RecoveryEvidence | null) => void;
  onChanged: () => void;
}

export default function MarketingRecoveryPanel({ environment, recoveryRequired, onEvidence, onChanged }: Props) {
  const [evidence, setEvidence] = useState(retained?.manifest.environment === environment ? retained : null);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [restoreMissing, setRestoreMissing] = useState(false);
  const [resuppressLifted, setResuppressLifted] = useState(false);
  // Set when the server asks the owner to confirm entries that show a later reconsent.
  const [lifted, setLifted] = useState(0);
  const [liftConfirmed, setLiftConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => { retained = evidence; onEvidence(evidence); }, [evidence, onEvidence]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (e) {
      setMessage(errorText(e));
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const choose = (input: File | undefined) => {
    setEvidence(null);
    setConfirmed(false);
    setLifted(0);
    setLiftConfirmed(false);
    if (!input) return;
    void run(async () => {
      let manifest: RecoveryFile;
      try {
        manifest = JSON.parse(await input.text());
        if (manifest.environment !== environment || !Array.isArray(manifest.entries)) throw new Error();
      } catch {
        throw new Error("That is not a recovery file for this environment.");
      }
      setEvidence({ manifest, confirmedNewest: false });
    });
  };

  // Continues the retained history; the server refuses if anything on the file is missing.
  const update = () => run(async () => {
    let file: RecoveryFile;
    try {
      file = await paSend<RecoveryFile>("POST", "/marketing-recovery/manifest", {
        previousManifest: evidence!.manifest, ...(lifted && liftConfirmed ? { confirmLiftedEntries: lifted } : {}),
      });
    } catch (e) {
      if ((e as { code?: string }).code === "recovery_lift_confirmation_required") {
        setLifted(parseInt(errorText(e), 10) || 0);
        setLiftConfirmed(false);
      }
      throw e;
    }
    setLifted(0);
    save(file);
    setEvidence({ manifest: file, confirmedNewest: evidence!.confirmedNewest });
    setMessage("Updated file saved. Replace your old copy with it.");
  });

  // A brand-new file is deliberately not used until the owner chooses it from where they stored it.
  const start = () => run(async () => {
    const file = await paSend<RecoveryFile>("POST", "/marketing-recovery/manifest", { startNewHistory: true, reason: reason.trim() });
    save(file);
    setReason("");
    setMessage("First file saved. Store it safely outside this project, then choose it above.");
  });

  const declare = () => run(async () => {
    await paSend("POST", "/marketing-recovery/declare-restore", { reason: reason.trim(), confirmRestore: true });
    setReason("");
    setMessage("Marketing exports are now blocked until you reconcile.");
    onChanged();
  });

  const reconcile = () => run(async () => {
    const res = await paSend<{ restored: number }>("POST", "/marketing-recovery/reconcile", {
      manifest: evidence!.manifest, reason: reason.trim(), restoreMissing, resuppressLifted, confirmReconciliation: confirmed,
    });
    setReason("");
    setMessage(`Recovery verified and approved${res.restored ? `; ${res.restored} withdrawal(s) restored` : ""}. Save an updated file before exporting.`);
    onChanged();
  });

  const reasonInput = (
    <label className="block space-y-1 font-medium">
      Reason
      <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="h-8 text-xs" data-testid="input-recovery-reason" />
    </label>
  );
  const reasonOk = reason.trim().length >= 5;

  return (
    <div className="rounded-md border border-border bg-background p-3 space-y-2 text-xs" data-testid="marketing-recovery-panel">
      {recoveryRequired ? (
        <p className="font-semibold text-rose-900" role="alert" data-testid="recovery-required">
          Marketing export recovery verification required. Exports stay blocked until you check your saved recovery file and approve.
        </p>
      ) : (
        <p className="font-semibold">Your recovery file protects withdrawals if data is ever restored from a backup.</p>
      )}

      <label className="block space-y-1 font-medium">
        {evidence ? "Using your recovery file (choose another to replace it)" : "Choose your newest saved recovery file"}
        <Input type="file" accept="application/json,.json" className="h-9 text-xs" onChange={(e) => choose(e.target.files?.[0])} data-testid="input-recovery-file" />
      </label>
      {evidence && (
        <p className="text-muted-foreground" data-testid="recovery-file-summary">
          Saved {when(evidence.manifest.generatedAt)} · {evidence.manifest.entries.length} withdrawn address(es) · history started {when(evidence.manifest.historyStartedAt)}
        </p>
      )}

      {recoveryRequired ? (
        <>
          {reasonInput}
          <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="checkbox-recovery-newest" /><span>This is the newest file I saved before the problem, not one made since.</span></label>
          <label className="flex items-start gap-2"><input type="checkbox" checked={restoreMissing} onChange={(e) => setRestoreMissing(e.target.checked)} data-testid="checkbox-restore-missing" /><span>Restore any missing withdrawals. This never opts anyone in.</span></label>
          <label className="flex items-start gap-2"><input type="checkbox" checked={resuppressLifted} onChange={(e) => setResuppressLifted(e.target.checked)} data-testid="checkbox-resuppress-lifted" /><span>Also withdraw again any address shown as reconsented since this file. Use this if you cannot confirm the reconsent is still current.</span></label>
          <Button type="button" size="sm" disabled={busy || !evidence || !confirmed || !reasonOk} onClick={reconcile} data-testid="button-approve-reconciliation">
            Verify and approve recovery
          </Button>
          {!evidence && <p className="text-muted-foreground">Choose your saved file to continue. A new file cannot be made while verification is required.</p>}
        </>
      ) : evidence ? (
        <>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={evidence.confirmedNewest} onChange={(e) => setEvidence({ ...evidence, confirmedNewest: e.target.checked })} data-testid="checkbox-newest-file" />
            <span>This is the newest recovery file I hold.</span>
          </label>
          {lifted > 0 && (
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={liftConfirmed} onChange={(e) => setLiftConfirmed(e.target.checked)} data-testid="checkbox-confirm-lifted" />
              <span>I checked my own records: none of these {lifted} address(es) asked to be withdrawn again.</span>
            </label>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy || (lifted > 0 && !liftConfirmed)} onClick={update} data-testid="button-update-recovery">
            Save updated recovery file
          </Button>
          <p className="text-muted-foreground">Needed after new withdrawals or reconsents.</p>
        </>
      ) : (
        <p className="text-muted-foreground">Export is unavailable until you choose your file.</p>
      )}

      {!recoveryRequired && (
        <details className="border-t border-border/60 pt-2" data-testid="recovery-more">
          <summary className="cursor-pointer font-medium">First-time setup or data was restored</summary>
          <div className="mt-2 space-y-2">
            {reasonInput}
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy || !reasonOk} onClick={start} data-testid="button-start-recovery-history">
                I have no earlier file: create my first one
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={busy || !reasonOk} onClick={declare} data-testid="button-declare-restore">
                Data was restored from a backup
              </Button>
            </div>
            <p className="text-muted-foreground">Never create a first file after a restore. It cannot show what was lost.</p>
          </div>
        </details>
      )}
      {message && <p role="status" className="font-medium">{message}</p>}
    </div>
  );
}
