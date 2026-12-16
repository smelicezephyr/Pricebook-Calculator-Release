import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldAlert, CheckCircle2, Database, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText, paGet, paSend, PlatformApiError } from "@/lib/platformAdmin";

const MAINTENANCE_PATH = "/maintenance/production-hygiene-cleanup";
const MIG_PHRASE = "APPLY MIGRATION 0012 TO PRODUCTION NEONDB";
const CLEANUP_PHRASE = "EXECUTE PHASE 6G7C PRODUCTION SANDBOX CLEANUP";

const DESTRUCTIVE_MODES = new Set(["apply_migration_0012", "execute"]);

export async function sendMaintenanceRequest<T = any>(body: { mode: string; [key: string]: unknown }): Promise<T> {
  const isDestructive = DESTRUCTIVE_MODES.has(body.mode);
  // Destructive modes never automatically retry on CSRF/auth failure; non-destructive modes may refresh stale CSRF once.
  return paSend<T>("POST", MAINTENANCE_PATH, body, { retryOnCsrf: !isDestructive });
}

function formatMaintenanceError(err: unknown): { message: string; needsReauth: boolean } {
  if (err instanceof PlatformApiError) {
    if (err.code === "reauthentication_required") {
      return {
        needsReauth: true,
        message: "Recent sign-in required (within 10 minutes). Sign out, sign back in as melice@gmail.com, then click Refresh to resume safely from the current database state.",
      };
    }
    if (err.code === "csrf_invalid") {
      return {
        needsReauth: false,
        message: "Session security verification failed (CSRF). Reload this page before retrying.",
      };
    }
    if (err.code === "authorization_expired" || err.code === "maintenance_disabled" || err.status === 404) {
      return {
        needsReauth: false,
        message: "Maintenance authorization window is inactive or expired. Re-enable with a fresh expiration window if further action is needed.",
      };
    }
    if (err.status === 401) {
      return {
        needsReauth: true,
        message: "Your authenticated session expired. Sign in again as melice@gmail.com and refresh this page to resume safely.",
      };
    }
    if (err.code === "inventory_fingerprint_mismatch") {
      return {
        needsReauth: false,
        message: "Cleanup preview is stale because inventory changed. Run Step 3 (Preview Cleanup) again before executing.",
      };
    }
  }
  return { needsReauth: false, message: errorText(err) };
}

/**
 * Temporary Phase 6G.7E.2 / 6G.7E.4 Owner-Only Production Maintenance Console.
 * Completely hidden during normal operation (`status.visible !== true` renders null).
 * Uses `paGet`/`paSend` for session-bound CSRF tokens and safe resumption after reauthentication.
 */
export function ProductionMaintenancePanel() {
  const statusQ = useQuery({
    queryKey: ["platform-admin", `${MAINTENANCE_PATH}/status`],
    queryFn: async () => {
      try {
        return await paGet<any>(`${MAINTENANCE_PATH}/status`);
      } catch {
        return { visible: false };
      }
    },
    refetchOnWindowFocus: false,
  });

  const [busy, setBusy] = useState(false);
  const [errState, setErrState] = useState<{ message: string; needsReauth: boolean } | null>(null);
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
  const migrationAlreadyApplied = activePreflight?.migrationState === "applied";
  const cleanupAlreadyCompleted =
    Boolean(cleanupResult?.executed) ||
    Boolean(verification?.passed) ||
    (preview && preview.foundTargetUsers?.length === 0 && preview.foundTargetWorkspaces?.length === 0);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErrState(null);
    try {
      await fn();
    } catch (e: unknown) {
      setErrState(formatMaintenanceError(e));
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
            <p className="text-[11px] text-slate-500 mt-1">
              Requires fresh Clerk sign-in within 10 minutes. If reauthentication is needed mid-workflow, sign out and sign back in, then click Refresh to resume from the live database state.
            </p>
          </div>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setErrState(null); statusQ.refetch(); }}>
          <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> Refresh
        </Button>
      </div>

      {errState && (
        <div
          className={`rounded-lg border px-3.5 py-2.5 text-xs ${
            errState.needsReauth
              ? "border-amber-400 bg-amber-100/80 text-amber-950"
              : "border-red-300 bg-red-50 text-red-800"
          }`}
          role="alert"
        >
          {errState.message}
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
            onClick={() => run(async () => { const r = await sendMaintenanceRequest({ mode: "preflight_migration_0012" }); setPreflight(r.preflight); })}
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
        {migrationAlreadyApplied ? (
          <p className="text-xs text-emerald-700 font-medium">
            <CheckCircle2 className="inline h-3.5 w-3.5 mr-1" /> Migration 0012 is already applied and verified in the database — proceed directly to Step 3.
          </p>
        ) : (
          <>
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
                const r = await sendMaintenanceRequest({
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
          </>
        )}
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
            onClick={() => run(async () => { const r = await sendMaintenanceRequest({ mode: "preview" }); setPreview(r.preview); })}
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
        {cleanupAlreadyCompleted ? (
          <p className="text-xs text-emerald-700 font-medium">
            <CheckCircle2 className="inline h-3.5 w-3.5 mr-1" /> Production sandbox cleanup is already complete — proceed to Step 5 verification.
          </p>
        ) : (
          <>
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
                const r = await sendMaintenanceRequest({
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
          </>
        )}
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
            onClick={() => run(async () => { const r = await sendMaintenanceRequest({ mode: "verify_post_cleanup" }); setVerification(r.verification); })}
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
