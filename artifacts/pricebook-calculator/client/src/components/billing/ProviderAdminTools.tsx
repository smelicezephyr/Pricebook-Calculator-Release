import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CircleDashed, FlaskConical, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { errorText, fmtDate, paGet, PlatformApiError } from "@/lib/platformAdmin";
import type { PlanId } from "@/lib/billing";
import {
  getProviderAdmin, syncPriceVersion, syncAgreement, quoteAdminWorkspace, confirmAdminWorkspace,
  type BillingQuote, type ProviderAdminStatus,
} from "@/lib/stripeBilling";
import { fmtCents } from "./BillingAdminPanel";

const KEY = ["platform-admin", "billing", "provider"] as const;
const SYNCABLE_VERSION = ["published", "scheduled", "approved"];
const isReauth = (e: unknown) => e instanceof PlatformApiError && (e.code === "reauthentication_required" || e.code === "recent_sign_in_required");
const msg = (e: unknown) => (isReauth(e) ? "Recent sign-in required. Sign out, sign back in, then retry this action." : errorText(e));
const count = (s: string): number | "invalid" => { const t = s.trim(); if (!t) return 0; if (!/^\d+$/.test(t)) return "invalid"; const n = Number(t); return n <= 100000 ? n : "invalid"; };

function Flag({ ok, label }: { ok: boolean; label: string }) {
  return (
    <li className="flex items-center justify-between text-sm">
      <span className="flex items-center gap-2">{ok ? <CheckCircle2 size={14} className="text-emerald-600" /> : <CircleDashed size={14} className="text-amber-600" />}{label}</span>
      <span className={clsx("text-xs font-medium", ok ? "text-emerald-700" : "text-amber-800")}>{ok ? "Ready" : "Not ready"}</span>
    </li>
  );
}

export default function ProviderAdminTools({ workspaces, priceVersions, agreements }: {
  workspaces: { id: number; name: string }[];
  priceVersions: { id: number; state: string; planId: string }[];
  agreements: { id: number; state: string; kind: string; workspaceId: number }[];
}) {
  const qc = useQueryClient();
  const q = useQuery<ProviderAdminStatus>({ queryKey: [...KEY], queryFn: getProviderAdmin, refetchOnWindowFocus: false });
  const driftQ = useQuery<any>({ queryKey: ["platform-admin", "billing", "provider", "drift"], queryFn: () => paGet("/billing/provider/drift"), refetchOnWindowFocus: false });
  const previewQ = useQuery<any>({ queryKey: ["platform-admin", "billing", "provider", "sync-preview"], queryFn: () => paGet("/billing/provider/sync-preview"), refetchOnWindowFocus: false });
  const notifQ = useQuery<any>({ queryKey: ["platform-admin", "notifications", "status"], queryFn: () => paGet("/notifications/status"), refetchOnWindowFocus: false });
  const [previewType, setPreviewType] = useState("founding_waitlist_confirmation");
  const tplPreviewQ = useQuery<any>({
    queryKey: ["platform-admin", "notifications", "preview", previewType],
    queryFn: () => paGet(`/notifications/preview/${previewType}`),
    refetchOnWindowFocus: false,
  });
  const invalidate = () => Promise.all([qc.invalidateQueries({ queryKey: ["platform-admin", "billing"] }), qc.invalidateQueries({ queryKey: ["billing"] })]);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [syncMsg, setSyncMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [ws, setWs] = useState("");
  const [plan, setPlan] = useState<PlanId>("business");
  const [iv, setIv] = useState<"monthly" | "annual">("monthly");
  const [seats, setSeats] = useState("0"); const [tenants, setTenants] = useState("0");
  const [quote, setQuote] = useState<BillingQuote | null>(null);
  const [reason, setReason] = useState(""); const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [done, setDone] = useState<string | null>(null);

  const syncable = priceVersions.filter((v) => SYNCABLE_VERSION.includes(v.state.toLowerCase()));
  const syncableAgreements = agreements.filter((a) => a.kind === "custom" && a.state.toLowerCase() === "authorized");
  const wsName = (id: number) => workspaces.find((w) => w.id === id)?.name ?? `#${id}`;

  const sync = async (label: string, fn: () => Promise<unknown>) => {
    setSyncBusy(label); setSyncMsg(null);
    try { await fn(); setSyncMsg({ ok: true, text: `${label} synced to Stripe (test mode).` }); await invalidate(); }
    catch (e) { setSyncMsg({ ok: false, text: msg(e) }); } finally { setSyncBusy(null); }
  };

  const seatN = plan === "individual" ? 0 : count(seats); const tenantN = count(tenants);
  const inputBad = seatN === "invalid" || tenantN === "invalid";
  const wsId = ws ? Number(ws) : null;
  const resetQuote = () => { setQuote(null); setReason(""); setTyped(""); setDone(null); };

  const doQuote = async () => {
    if (wsId === null || inputBad) return;
    setBusy(true); setErr(null); setDone(null);
    try { setQuote(await quoteAdminWorkspace(wsId, { planId: plan, interval: iv, additionalSeats: seatN as number, additionalTenants: tenantN as number })); setReason(""); setTyped(""); }
    catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const doConfirm = async () => {
    if (wsId === null || !quote) return;
    setBusy(true); setErr(null);
    try {
      const r = await confirmAdminWorkspace(wsId, quote.operationId, reason.trim(), typed);
      setDone(r.url ? `${r.message} Checkout link: ${r.url}` : r.awaitingVerification ? `${r.message} Awaiting verified payment.` : r.message);
      setQuote(null); await invalidate();
    } catch (e) { setErr(msg(e)); } finally { setBusy(false); }
  };
  const confirmOk = !!quote && wsId !== null && reason.trim().length >= 10 && typed === String(wsId) && !busy;
  const sel = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";

  return (
    <section className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden" data-testid="provider-admin-tools">
      <header className="flex items-start justify-between gap-3 px-4 py-3 border-b border-border">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">Stripe provider <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-amber-900"><FlaskConical size={10} />Test mode</span></h3>
          <p className="text-xs text-muted-foreground mt-0.5">Syncing never changes active subscriptions. Public and live launch stay closed.</p>
        </div>
        <Button size="sm" variant="ghost" className="gap-1.5" onClick={() => q.refetch()} data-testid="button-refresh-provider"><RefreshCw size={14} />Refresh</Button>
      </header>
      <div className="p-4 space-y-5">
        {q.error ? (
          <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900 flex gap-2"><AlertTriangle size={16} className="shrink-0 mt-0.5" /><div className="flex-1">{msg(q.error)}</div><Button size="sm" variant="outline" onClick={() => q.refetch()}>Retry</Button></div>
        ) : q.isLoading || !q.data ? (
          <div className="space-y-2"><Skeleton className="h-20 w-full" /><Skeleton className="h-28 w-full" /></div>
        ) : (() => {
          const s = q.data;
          return (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-3">
                <ul className="space-y-1.5" data-testid="list-provider-status">
                  <Flag ok={s.connected} label="Connection" /><Flag ok={s.webhookReady} label="Webhook verification" /><Flag ok={s.syncReady} label="Price sync" />
                </ul>
                <p className="text-xs text-muted-foreground rounded-lg bg-muted/40 border border-border p-2.5">{s.message}</p>
                <div>
                  <p className="text-[11px] uppercase tracking-[0.14em] font-semibold text-muted-foreground mb-1.5">Configured Price ID mappings</p>
                  {s.mappedPrices.length === 0 ? <p className="text-xs text-muted-foreground" data-testid="empty-mapped-prices">No prices mapped yet. Sync an approved version below; customers see no plans until then.</p> : (
                    <ul className="text-xs font-mono space-y-1 max-h-48 overflow-y-auto">
                      {s.mappedPrices.map((m) => <li key={`${m.pricingMode}-${m.stripeAccountId}-${m.termsKey}-${m.interval}-${m.component}`} className="flex justify-between gap-2"><span className="truncate">{m.pricingMode} · {m.stripeAccountId} · {m.termsKey} · {m.interval} · {m.component}</span><span className="text-muted-foreground truncate">{m.stripePriceId}</span></li>)}
                    </ul>
                  )}
                </div>
                {/* Read-Only Catalog Drift & Pre-Sync Resource Preview (Phase 6B Sections 18 & 19) */}
                <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2 text-xs" data-testid="provider-drift-preview">
                  <p className="font-semibold">Catalog Drift &amp; Sandbox Resource Budget (Read-Only)</p>
                  {driftQ.data ? (
                    <p className={driftQ.data.hasDrift ? "text-amber-800" : "text-emerald-700"}>
                      Drift check: {driftQ.data.summary.matched} matched · {driftQ.data.summary.missing} missing · {driftQ.data.summary.mismatches} mismatches · {driftQ.data.summary.unexpected} unexpected
                    </p>
                  ) : <p className="text-muted-foreground">Loading drift status...</p>}
                  {previewQ.data ? (
                    <div className="space-y-1 text-muted-foreground">
                      <p>
                        Sandbox budget: <strong>{previewQ.data.currentInventory.activeProducts}/{previewQ.data.authorizedBudget.maxProducts}</strong> products · <strong>{previewQ.data.currentInventory.activePrices}/{previewQ.data.authorizedBudget.maxPrices}</strong> prices · <strong>{previewQ.data.currentInventory.cumulativeCheckoutSessions}/{previewQ.data.authorizedBudget.maxCheckoutSessions}</strong> Checkout sessions
                      </p>
                      <p>
                        Legacy dependencies preserved: {previewQ.data.legacyDependencies.legacyProductsCount} products, {previewQ.data.legacyDependencies.legacyPricesCount} prices, {previewQ.data.legacyDependencies.activeTestSubscriptions} active subscriptions.
                      </p>
                    </div>
                  ) : null}
                </div>
                {/* Resend Transactional Notification Management (Phase 6C Section 30) */}
                <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5 text-xs" data-testid="provider-notification-management">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-semibold">Transactional Email (Resend) Readiness</p>
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                      Production Locked Off
                    </span>
                  </div>
                  {notifQ.data ? (
                    <div className="space-y-2">
                      <div className="grid grid-cols-2 gap-1.5 text-[11px] text-muted-foreground">
                        <span>API Key: <strong>{notifQ.data.readiness.apiKeyConfigured ? "Yes" : "No"}</strong></span>
                        <span>Domain ({notifQ.data.readiness.approvedDomain}): <strong>{notifQ.data.readiness.domainVerificationStatus}</strong></span>
                        <span>Mode: <strong>{notifQ.data.readiness.deliveryMode}</strong></span>
                        <span>Test Recipient: <strong>{notifQ.data.readiness.testRecipientConfigured ? "Configured" : "Not configured"}</strong></span>
                        <span>Reply-To: <strong>{notifQ.data.readiness.replyToConfigured ? "Configured" : "Not configured"}</strong></span>
                        <span>Outbox Records: <strong>{notifQ.data.history.length}</strong></span>
                      </div>
                      <div className="pt-1 border-t border-border space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">Template Preview (Synthetic Data)</span>
                          <select
                            value={previewType}
                            onChange={(e) => setPreviewType(e.target.value)}
                            className="h-7 rounded border border-input bg-background px-2 text-[11px]"
                            aria-label="Notification template preview"
                          >
                            {(notifQ.data.availableTypes ?? []).map((t: string) => (
                              <option key={t} value={t}>{t}</option>
                            ))}
                          </select>
                        </div>
                        {tplPreviewQ.data && (
                          <div className="rounded border border-border bg-background p-2 space-y-1">
                            <p className="font-medium text-foreground">Subject: {tplPreviewQ.data.subject}</p>
                            <p className="text-[11px] text-muted-foreground whitespace-pre-line max-h-24 overflow-y-auto">{tplPreviewQ.data.text}</p>
                          </div>
                        )}
                      </div>
                    </div>
                  ) : <p className="text-muted-foreground">Loading notification readiness...</p>}
                </div>
              </div>
              <div className="space-y-3">
                <div>
                  <p className="text-[11px] uppercase tracking-[0.14em] font-semibold text-muted-foreground mb-1.5">Provider failures</p>
                  {s.failures.length === 0 ? <p className="text-xs text-muted-foreground">None recorded.</p> : (
                    <ul className="text-xs space-y-1">{s.failures.map((f) => <li key={f.id} className="flex justify-between gap-2"><span className="font-mono text-red-800">{f.code}</span><span className="text-muted-foreground">{fmtDate(f.createdAt)}</span></li>)}</ul>
                  )}
                </div>
                <div>
                  <p className="text-[11px] uppercase tracking-[0.14em] font-semibold text-muted-foreground mb-1.5">Reconciliation</p>
                  {s.reconciliation.length === 0 ? <p className="text-xs text-muted-foreground">No reconciliation records.</p> : (
                    <ul className="text-xs space-y-1.5">{s.reconciliation.map((r) => (
                      <li key={r.workspaceId} className="rounded-md border border-border p-2">
                        <p className="flex justify-between"><span>{wsName(r.workspaceId)} <span className="font-mono">#{r.workspaceId}</span></span><span className="text-muted-foreground">{r.attempts} attempts</span></p>
                        <p className={r.lastError ? "text-red-800" : "text-emerald-700"}>{r.lastError ?? "No error"}</p>
                        <p className="text-muted-foreground">Checked {fmtDate(r.checkedAt)}</p>
                      </li>))}</ul>
                  )}
                </div>
              </div>
            </div>
          );
        })()}

        <div className="border-t border-border pt-4 space-y-3">
          <p className="text-sm font-semibold">Explicit sync</p>
          <p className="text-xs text-muted-foreground">Only approved or scheduled price versions and authorized custom agreements can be synced.</p>
          <div className="flex flex-wrap gap-2">
            {syncable.length === 0 && syncableAgreements.length === 0 && <p className="text-xs text-muted-foreground" data-testid="empty-syncable">Nothing eligible to sync.</p>}
            {syncable.map((v) => (
              <Button key={`v${v.id}`} size="sm" variant="outline" disabled={!!syncBusy} onClick={() => sync(`Version #${v.id}`, () => syncPriceVersion(v.id))} data-testid={`button-sync-version-${v.id}`}>
                {syncBusy === `Version #${v.id}` ? "Syncing..." : `Sync version #${v.id} (${v.planId}, ${v.state})`}
              </Button>
            ))}
            {syncableAgreements.map((a) => (
              <Button key={`a${a.id}`} size="sm" variant="outline" disabled={!!syncBusy} onClick={() => sync(`Agreement #${a.id}`, () => syncAgreement(a.id))} data-testid={`button-sync-agreement-${a.id}`}>
                {syncBusy === `Agreement #${a.id}` ? "Syncing..." : `Sync agreement #${a.id} (${wsName(a.workspaceId)})`}
              </Button>
            ))}
          </div>
          {syncMsg && <p className={clsx("text-xs", syncMsg.ok ? "text-emerald-700" : "text-red-700")} data-testid="text-sync-result">{syncMsg.text}</p>}
        </div>

        <div className="border-t border-border pt-4 space-y-3">
          <p className="text-sm font-semibold">Workspace billing operation</p>
          <p className="text-xs text-muted-foreground">Use only owner-approved sandbox prices and test transactions. Get quote can create missing Stripe products and prices; it is not read-only. Confirmation creates Checkout or submits a subscription change.</p>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="col-span-2 space-y-1"><Label className="text-xs">Target workspace</Label>
              <select className={sel} value={ws} onChange={(e) => { setWs(e.target.value); resetQuote(); }} data-testid="select-admin-workspace">
                <option value="">Choose a workspace</option>
                {workspaces.map((w) => <option key={w.id} value={w.id}>#{w.id} {w.name}</option>)}
              </select></div>
            <div className="space-y-1"><Label className="text-xs">Plan</Label>
              <select className={sel} value={plan} onChange={(e) => { setPlan(e.target.value as PlanId); resetQuote(); }} data-testid="select-admin-plan">
                <option value="individual">Individual</option><option value="business">Business</option><option value="enterprise">Enterprise</option>
              </select></div>
            <div className="space-y-1"><Label className="text-xs">Interval</Label>
              <select className={sel} value={iv} onChange={(e) => { setIv(e.target.value as "monthly" | "annual"); resetQuote(); }} data-testid="select-admin-interval">
                <option value="monthly">Monthly</option><option value="annual">Annual</option>
              </select></div>
            <div className="space-y-1"><Label className="text-xs">Extra seats</Label>
              <Input className="h-9 font-mono" inputMode="numeric" disabled={plan === "individual"} value={plan === "individual" ? "0" : seats} onChange={(e) => { setSeats(e.target.value); resetQuote(); }} data-testid="input-admin-seats" /></div>
            <div className="space-y-1"><Label className="text-xs">Extra tenants</Label>
              <Input className="h-9 font-mono" inputMode="numeric" value={tenants} onChange={(e) => { setTenants(e.target.value); resetQuote(); }} data-testid="input-admin-tenants" /></div>
          </div>
          {inputBad && <p className="text-xs text-red-700">Seats and tenants must be whole numbers from 0 to 100,000.</p>}
          {plan === "individual" && <p className="text-[11px] text-muted-foreground">Individual does not allow additional seats.</p>}
          <Button size="sm" disabled={wsId === null || inputBad || busy} onClick={doQuote} data-testid="button-admin-quote">{busy && !quote ? "Quoting..." : "Get quote"}</Button>

          {quote && wsId !== null && (
            <div className="rounded-xl border border-border bg-muted/40 p-3 space-y-3 text-sm" data-testid="card-admin-quote">
              <p><span className="text-muted-foreground">Target:</span> {wsName(wsId)} <span className="font-mono text-xs">#{wsId}</span> · <span className="capitalize">{quote.selection.planId} {quote.selection.interval}</span> · {quote.selection.additionalSeats} seats, {quote.selection.additionalTenants} tenants · {quote.mode}</p>
              <p className="font-mono tabular-nums">Recurring {fmtCents(quote.recurringTotalCents)} · Due now {fmtCents(quote.amountDueCents)}</p>
              <p className="text-xs text-muted-foreground">{quote.message} Terms {quote.termsKey}. Operation <span className="font-mono">{quote.operationId}</span>, expires {fmtDate(quote.expiresAt)}.</p>
              <div className="space-y-1"><Label className="text-xs">Reason (audited)</Label>
                <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="At least 10 characters" data-testid="input-admin-reason" />
                <p className={clsx("text-[11px]", reason.trim().length >= 10 ? "text-emerald-700" : "text-muted-foreground")}>{reason.trim().length}/10 minimum</p></div>
              <div className="space-y-1"><Label className="text-xs">Type workspace ID <span className="font-mono font-bold">{wsId}</span> to confirm</Label>
                <Input className="h-9 font-mono" value={typed} onChange={(e) => setTyped(e.target.value)} data-testid="input-admin-confirmation" /></div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={resetQuote}>Discard</Button>
                <Button size="sm" disabled={!confirmOk} onClick={doConfirm} data-testid="button-admin-confirm">{busy ? "Confirming..." : "Confirm operation"}</Button>
              </div>
            </div>
          )}
          {err && <p className="text-xs text-red-700" data-testid="text-admin-error">{err}</p>}
          {done && <p className="text-xs text-emerald-700 break-all" data-testid="text-admin-done">{done}</p>}
        </div>
      </div>
    </section>
  );
}
