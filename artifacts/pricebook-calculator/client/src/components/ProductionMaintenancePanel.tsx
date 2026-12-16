import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldAlert, CheckCircle2, Database, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
const ENDPOINT = `${basePath}/api/platform-admin/maintenance/production-hygiene-cleanup`;
const MIG_PHRASE = "APPLY MIGRATION 0012 TO PRODUCTION NEONDB";
const CLEANUP_PHRASE = "EXECUTE PHASE 6G7C PRODUCTION SANDBOX CLEANUP";

async function postMaintenance(body: Record<string, unknown>) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Platform-CSRF": "1",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message ?? `Request failed (${res.status})`);
  return data;
}

/**
 * Temporary Phase 6G.7E.2 Owner-Only Production Maintenance Console.
 * Completely hidden during normal operation (`status.visible !== true` renders null).
 */
export function ProductionMaintenancePanel() {
  const statusQ = useQuery({
    queryKey: ["platform-admin", "/maintenance/production-hygiene-cleanup/status"],
    queryFn: async () => {
      const res = await fetch(`${ENDPOINT}/status`, { credentials: "include" });
      if (!res.ok) return { visible: false };
      return res.json();
    },
    refetchOnWindowFocus: false,
  });

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [preflight, setPreflight] = useState<any>(null);
  const [migrationResult, setMigrationResult] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  const [cleanupResult, setCleanupResult] = useState<any>(null);
  const [verification, setVerification] = useState<any>(null);

  const [migConfirm, setMigConfirm] = useState("");
  const [migReason, setMigReason] = useState("Owner-authorized Phase 6G.7E.2 migration 0012 application");
  const [cleanupConfirm, setCleanupConfirm] = useState("");
  const [cleanupReason, setCleanupReason] = useState("Owner-authorized Phase 6G.7E.2 production sandbox cleanup");

  if (!statusQ.data?.visible) return null;

  const activePreflight = preflight ?? statusQ.data.preflight;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e: any) {
      setErr(e?.message ?? "Operation failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-8 rounded-2xl border border-amber-300 bg-amber-50/60 p-6 space-y-6 max-w-3xl" data-testid="panel-production-maintenance">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <ShieldAlert className="h-5 w-5 text-amber-700 mt-0.5 shrink-0" />
          <div>
            <h3 className="text-base font-semibold text-slate-900">Production Maintenance (Temporary One-Shot Window)</h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Environment: <strong>{statusQ.data.environment}</strong> · Database: <strong>{activePreflight?.databaseName}</strong> · Window expires:{" "}
              <strong>{statusQ.data.expiresAt}</strong>
            </p>
          </div>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => statusQ.refetch()}>
          <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> Refresh
        </Button>
      </div>

      {err && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs text-red-800" role="alert">
          {err}
        </div>
      )}

      {/* Step 1 — Migration Preflight */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Database className="h-4 w-4 text-slate-600" /> Step 1 — Migration 0012 Preflight
          </h4>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => run(async () => { const r = await postMaintenance({ mode: "preflight_migration_0012" }); setPreflight(r.preflight); })}
          >
            Run Preflight
          </Button>
        </div>
        {activePreflight && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs text-slate-700">
            <div>DB Primary R/W: <strong>{activePreflight.isReadWritePrimary ? "Yes" : "No"}</strong></div>
            <div>DDL Privileges: <strong>{activePreflight.hasMigrationPrivileges ? "Yes" : "No"}</strong></div>
            <div>Migration 0012: <strong>{activePreflight.migrationState}</strong></div>
            <div>Checksum OK: <strong>{activePreflight.checksumVerified ? "Yes" : "No"}</strong></div>
            <div>Owner 13 Verified: <strong>{activePreflight.ownerVerified ? "Yes" : "No"}</strong></div>
            <div>All 5 Launch Flags False: <strong>{activePreflight.allLaunchFlagsClosed ? "Yes" : "No"}</strong></div>
          </div>
        )}
      </div>

      {/* Step 2 — Apply Migration 0012 */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <h4 className="text-sm font-semibold text-slate-900">Step 2 — Apply Migration 0012 (Audit Attribution &amp; Immutability Triggers)</h4>
        <div className="space-y-2">
          <Label className="text-xs">Type exact confirmation: <code>{MIG_PHRASE}</code></Label>
          <Input value={migConfirm} onChange={(e) => setMigConfirm(e.target.value)} placeholder={MIG_PHRASE} />
          <Label className="text-xs">Administrative reason</Label>
          <Input value={migReason} onChange={(e) => setMigReason(e.target.value)} />
        </div>
        <Button
          size="sm"
          disabled={busy || migConfirm !== MIG_PHRASE || migReason.trim().length < 10}
          onClick={() => run(async () => {
            const r = await postMaintenance({
              mode: "apply_migration_0012",
              expectedDatabaseName: "neondb",
              expectedOwnerClerkIdPrefix: "user_3LQJvq",
              confirmPhrase: migConfirm,
              reason: migReason.trim(),
            });
            setMigrationResult(r);
            statusQ.refetch();
          })}
        >
          Apply Migration 0012
        </Button>
        {migrationResult && (
          <p className="text-xs text-emerald-700 font-medium">
            <CheckCircle2 className="inline h-3.5 w-3.5 mr-1" /> {migrationResult.message} (Audit ID: {migrationResult.auditLogId ?? "n/a"})
          </p>
        )}
      </div>

      {/* Step 3 — Preview Production Cleanup */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold text-slate-900">Step 3 — Preview Production Cleanup (10 Users / 21 Workspaces)</h4>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => run(async () => { const r = await postMaintenance({ mode: "preview" }); setPreview(r.preview); })}
          >
            Preview Cleanup
          </Button>
        </div>
        {preview && (
          <div className="space-y-1 text-xs text-slate-700">
            <div>Target Users Found: <strong>{preview.foundTargetUsers.length}</strong> · Target Workspaces Found: <strong>{preview.foundTargetWorkspaces.length}</strong></div>
            <div>Pending Drafts: <strong>{preview.pendingDraftsOnTargets}</strong> · Invitations: <strong>{preview.invitationsOnTargets}</strong> · Live Billing Deps: <strong>{preview.liveBillingDependencies}</strong></div>
            <div>Migration 0012 Ready: <strong>{preview.migration0012Ready ? "Yes" : "No"}</strong> · Protected: <strong>User 13 &amp; Workspace 13</strong></div>
            <div>Reviewed Fingerprint: <code>{preview.fingerprint}</code></div>
          </div>
        )}
      </div>

      {/* Step 4 — Execute Production Cleanup */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <h4 className="text-sm font-semibold text-slate-900">Step 4 — Execute Production Cleanup</h4>
        <div className="space-y-2">
          <Label className="text-xs">Type exact confirmation: <code>{CLEANUP_PHRASE}</code></Label>
          <Input value={cleanupConfirm} onChange={(e) => setCleanupConfirm(e.target.value)} placeholder={CLEANUP_PHRASE} />
          <Label className="text-xs">Administrative reason</Label>
          <Input value={cleanupReason} onChange={(e) => setCleanupReason(e.target.value)} />
        </div>
        <Button
          size="sm"
          variant="destructive"
          disabled={busy || !preview?.fingerprint || cleanupConfirm !== CLEANUP_PHRASE || cleanupReason.trim().length < 10}
          onClick={() => run(async () => {
            const r = await postMaintenance({
              mode: "execute",
              expectedDatabaseName: "neondb",
              expectedOwnerClerkIdPrefix: "user_3LQJvq",
              expectedFingerprint: preview.fingerprint,
              confirmPhrase: cleanupConfirm,
              reason: cleanupReason.trim(),
            });
            setCleanupResult(r);
          })}
        >
          Execute Production Cleanup
        </Button>
        {cleanupResult && (
          <p className="text-xs text-emerald-700 font-medium">
            <CheckCircle2 className="inline h-3.5 w-3.5 mr-1" /> {cleanupResult.message} (Audit ID: {cleanupResult.auditLogId ?? "n/a"})
          </p>
        )}
      </div>

      {/* Step 5 — Post-Cleanup Verification */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold text-slate-900">Step 5 — Post-Cleanup Verification</h4>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => run(async () => { const r = await postMaintenance({ mode: "verify_post_cleanup" }); setVerification(r.verification); })}
          >
            Verify Production State
          </Button>
        </div>
        {verification && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs text-slate-700">
            <div>Users: <strong>{verification.usersCount}</strong> (exp 1)</div>
            <div>Workspaces: <strong>{verification.workspacesCount}</strong> (exp 1)</div>
            <div>Pending Drafts: <strong>{verification.pendingDraftsCount}</strong> (exp 0)</div>
            <div>Platform Audits: <strong>{verification.platformAuditsCount}</strong> (exp 16)</div>
            <div>Billing Audits: <strong>{verification.billingAuditsCount}</strong> (exp 82)</div>
            <div>Audit 364 Intact: <strong>{verification.recoveryAudit364Intact ? "Yes" : "No"}</strong></div>
            <div>Owner 13 &amp; WS 13: <strong>{verification.owner13Intact && verification.workspace13Intact ? "Yes" : "No"}</strong></div>
            <div>All 5 Launch Flags False: <strong>{verification.allLaunchFlagsClosed ? "Yes" : "No"}</strong></div>
            <div>Overall: <strong className={verification.passed ? "text-emerald-700" : "text-red-700"}>{verification.passed ? "PASS" : "CHECK"}</strong></div>
          </div>
        )}
      </div>
    </div>
  );
}
