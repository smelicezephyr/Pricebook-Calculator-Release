import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { paSend, errorText } from "@/lib/platformAdmin";

/** Steps required before a Marketing-Safe export. The recovery file is kept by the owner, outside the database. */
export default function MarketingRecoveryPanel({ environment, onManifest }: {
  environment: string;
  onManifest: (manifest: unknown) => void;
}) {
  const [manifest, setManifest] = useState<unknown>(null);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [restoreMissing, setRestoreMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const download = () => run(async () => {
    const file = await paSend<{ generatedAt: string; entries: string[] }>("POST", "/marketing-recovery/manifest", {});
    const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `suppression-recovery-${environment}-${file.generatedAt.replace(/[:.]/g, "-")}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setMessage(`Downloaded ${file.entries.length} suppression(s). Keep it private and outside this project.`);
  });

  const load = (input: File | undefined) => {
    onManifest(null);
    setManifest(null);
    if (!input) return;
    void run(async () => {
      try {
        setManifest(JSON.parse(await input.text()));
      } catch {
        throw new Error("That file is not a recovery file.");
      }
    });
  };

  const reconcile = () => run(async () => {
    const res = await paSend<{ approved: boolean; restored: number; approvalMinutes: number; message?: string }>(
      "POST", "/marketing-recovery/reconcile",
      { manifest, reason: reason.trim(), restoreMissing, confirmReconciliation: confirmed },
    );
    onManifest(res.approved ? manifest : null);
    setMessage(res.approved
      ? `Reconciliation approved for ${res.approvalMinutes} minutes${res.restored ? `; ${res.restored} suppression(s) restored` : ""}.`
      : `${res.restored} suppression(s) restored. ${res.message}`);
  });

  return (
    <div className="rounded-md border border-border p-3 space-y-2 text-xs" data-testid="marketing-recovery-panel">
      <p className="font-semibold">Required before a Marketing-Safe export (Platform Owner)</p>
      <p className="text-muted-foreground">
        A restored database cannot prove it still has every withdrawal. Compare it with your latest recovery file.
        Download a new file after every withdrawal.
      </p>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={download} data-testid="button-download-recovery">
        1. Download recovery file
      </Button>
      <label className="block space-y-1 font-medium">
        2. Choose your latest recovery file
        <Input type="file" accept="application/json,.json" className="h-9 text-xs" onChange={(e) => load(e.target.files?.[0])} data-testid="input-recovery-file" />
      </label>
      <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Reason for reconciliation…" className="h-8 text-xs" />
      <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /><span>This is the newest recovery file I hold.</span></label>
      <label className="flex items-start gap-2"><input type="checkbox" checked={restoreMissing} onChange={(e) => setRestoreMissing(e.target.checked)} /><span>Restore any suppressions missing from the database.</span></label>
      <Button type="button" size="sm" disabled={busy || !manifest || !confirmed || reason.trim().length < 5} onClick={reconcile} data-testid="button-approve-reconciliation">
        3. Approve reconciliation
      </Button>
      {message && <p role="status" className="font-medium">{message}</p>}
    </div>
  );
}
