import { readCheckoutReturn } from "@/lib/checkoutReturn";
import { markWorkspaceChanged } from "@/lib/workspaceContext";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CalendarClock, CreditCard, ExternalLink, FlaskConical, Info, Lock, ReceiptText, RefreshCw, Undo2 } from "lucide-react";
import clsx from "clsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorText } from "@/lib/platformAdmin";
import { isPlanWithUnlimitedSeats, type PlanId } from "@shared/billing";
import {
  getProviderBilling, quoteWorkspace, confirmWorkspace, cancelSubscription, openBillingPortal, expireCheckout, reconcileBilling,
  type BillingQuote, type BillingSelection, type ProviderBilling,
} from "@/lib/stripeBilling";
import { fmtCents } from "./BillingAdminPanel";
import { useAuth } from "@/contexts/AuthContext";

const MAX = 100000;
const parseCount = (s: string): number | "invalid" => {
  const t = s.trim();
  if (t === "") return 0;
  if (!/^\d+$/.test(t)) return "invalid";
  const n = Number(t);
  return Number.isSafeInteger(n) && n <= MAX ? n : "invalid";
};
const fmtDay = (v: string | null) => (v ? new Date(v).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");
const money = (c: number, cur = "USD") => (cur.toUpperCase() === "USD" ? fmtCents(c) : `${fmtCents(c).slice(1)} ${cur.toUpperCase()}`);
const POLL_LIMIT = 12;
const POLL_MS = 4000;

function Panel({ title, icon, children, testId }: { title: string; icon: React.ReactNode; children: React.ReactNode; testId?: string }) {
  return (
    <section className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden" data-testid={testId}>
      <header className="flex items-center gap-2 px-5 py-3 border-b border-border bg-muted/30">
        <span className="text-muted-foreground">{icon}</span>
        <h3 className="text-sm font-semibold">{title}</h3>
      </header>
      <div className="p-5">{children}</div>
    </section>
  );
}

function Notice({ tone, children, testId }: { tone: "warn" | "info" | "error" | "ok"; children: React.ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className={clsx("rounded-xl border p-3 text-sm flex gap-2.5",
      tone === "warn" && "bg-amber-50 border-amber-200 text-amber-900",
      tone === "info" && "bg-sky-50 border-sky-200 text-sky-900",
      tone === "error" && "bg-red-50 border-red-200 text-red-900",
      tone === "ok" && "bg-emerald-50 border-emerald-200 text-emerald-900")}>
      {tone === "error" || tone === "warn" ? <AlertTriangle size={16} className="shrink-0 mt-0.5" /> : <Info size={16} className="shrink-0 mt-0.5" />}
      <div className="flex-1 space-y-1">{children}</div>
    </div>
  );
}

export default function WorkspaceStripeBilling({ workspaceId, workspaceName, owner }: { workspaceId: number; workspaceName: string; owner: boolean }) {
  const {user}=useAuth();
  const qc = useQueryClient();
  const key = ["billing", "stripe", workspaceId] as const;
  const q = useQuery<ProviderBilling>({ queryKey: key, queryFn: getProviderBilling, enabled: owner, refetchOnWindowFocus: false });

  const [planId, setPlanId] = useState<PlanId | null>(null);
  const [interval, setInterval_] = useState<"monthly" | "annual">("monthly");
  const [seats, setSeats] = useState("0");
  const [tenants, setTenants] = useState("0");
  const [quote, setQuote] = useState<BillingQuote | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [polls, setPolls] = useState(0);
  const [cancelOpen, setCancelOpen] = useState(false);
  // SubscriptionAccess only shows this panel when the return is for this workspace.
  const returned = useRef(typeof window !== "undefined" ? readCheckoutReturn(window.location.search)?.outcome ?? null : null);

  const invalidate = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["billing"] }),
      qc.invalidateQueries({ queryKey: ["/api/auth/me"] }),
    ]);
  };

  // Returning from Checkout never proves payment; start finite verification polling.
  useEffect(() => { if (owner && returned.current === "returned") setPolls(POLL_LIMIT); }, [owner]);
  useEffect(()=>{
    // A URL return flag starts verification, never grants access. Stop only
    // after both server surfaces confirm this workspace's real paid coverage.
    const sub=q.data?.subscription;
    if(polls>0 && !q.data?.pendingCheckout && sub?.status==="active" && sub.paidThrough &&
      new Date(sub.paidThrough).getTime()>Date.now() && user?.workspace?.id===workspaceId &&
      user.entitlements?.hasAccess && !user.entitlements.administratorExempt){
      setPolls(0);
      setNote("Verified paid coverage is active for this workspace.");
    }
  },[q.data,user,workspaceId,polls]);
  useEffect(() => {
    if (polls <= 0) return;
    const t = window.setTimeout(async () => { await invalidateRef.current(); setPolls((p) => p - 1); }, POLL_MS);
    return () => window.clearTimeout(t);
  }, [polls]);
  const invalidateRef = useRef(invalidate); invalidateRef.current = invalidate;

  // Initialise plan selection from existing subscription once.
  const initFor = useRef<number | null>(null);
  useEffect(() => {
    const d = q.data;
    if (!d || initFor.current === workspaceId) return;
    initFor.current = workspaceId;
    if (d.subscription) {
      setPlanId(d.subscription.planId); setInterval_(d.subscription.interval);
      setSeats(String(d.subscription.additionalSeats)); setTenants(String(d.subscription.additionalTenants));
    } else if (d.plans[0]) setPlanId(d.plans[0].planId);
  }, [q.data, workspaceId]);

  if (!owner) {
    return (
      <Panel title="Billing & subscription" icon={<Lock size={15} />} testId="card-billing-nonowner">
        <p className="text-sm">Only the workspace owner can view charges, invoices, and payment methods for this workspace.</p>
        <p className="text-sm text-muted-foreground mt-1">Contact the workspace owner to change the plan, seats, or tenants.</p>
      </Panel>
    );
  }

  if (q.error) {
    return (
      <Notice tone="error" testId="billing-stripe-error">
        <p className="font-medium">Could not load billing details</p><p>{errorText(q.error)}</p>
        <Button size="sm" variant="outline" className="mt-1" onClick={() => q.refetch()} data-testid="button-retry-stripe">Retry</Button>
      </Notice>
    );
  }
  if (q.isLoading || !q.data) {
    return <div className="space-y-3"><Skeleton className="h-24 w-full rounded-2xl" /><Skeleton className="h-56 w-full rounded-2xl" /><Skeleton className="h-32 w-full rounded-2xl" /></div>;
  }

  const d = q.data;
  const sub = d.subscription;
  const plan = d.plans.find((p) => p.planId === planId) ?? null;
  const individual = planId === "individual";
  const unlimitedSeats = planId ? isPlanWithUnlimitedSeats(planId) : false;
  const seatN = individual || unlimitedSeats ? 0 : parseCount(seats);
  const tenantN = parseCount(tenants);
  const inputErrors: string[] = [];
  if (seatN === "invalid") inputErrors.push(`Additional seats must be a whole number from 0 to ${MAX.toLocaleString()}.`);
  if (tenantN === "invalid") inputErrors.push(`Additional tenants must be a whole number from 0 to ${MAX.toLocaleString()}.`);
  const ip = plan ? plan.pricing[interval] : null;
  const canQuote = d.ready && !!plan && inputErrors.length === 0 && !busy && !d.pendingCheckout;

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setErr(null); setNote(null);
    try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setBusy(null); }
  };

  const doQuote = () => run("quote", async () => {
    const selection: BillingSelection = { planId: planId as PlanId, interval, additionalSeats: seatN as number, additionalTenants: tenantN as number };
    const priced = await quoteWorkspace(selection);
    if (priced.workspaceId !== workspaceId) { markWorkspaceChanged(); return; }
    setQuote(priced);
  });
  const doConfirm = () => run("confirm", async () => {
    if (!quote) return;
    const r = await confirmWorkspace(quote.operationId);
    setQuote(null);
    if (r.url) { window.location.assign(r.url); return; }
    setNote(r.message);
    await invalidate();
    if (r.awaitingVerification) setPolls(POLL_LIMIT);
  });
  const doCancel = (atEnd: boolean) => run(atEnd ? "cancel" : "renew", async () => {
    const r = await cancelSubscription(atEnd); setNote(r.message); setCancelOpen(false); await invalidate();
  });
  const doPortal = () => run("portal", async () => { const r = await openBillingPortal(); window.location.assign(r.url); });
  const doExpire = () => run("expire", async () => { const r = await expireCheckout(); setNote(r.message); await invalidate(); });
  const doReconcile = () => run("reconcile", async () => { const r = await reconcileBilling(); setNote(r.message); await invalidate(); });

  return (
    <div className="space-y-4" data-testid="workspace-stripe-billing">
      {/* Test-mode ribbon */}
      <div className="rounded-xl border border-dashed border-amber-300 bg-amber-50/70 px-4 py-2.5 flex items-center gap-2 text-xs text-amber-900" data-testid="status-test-mode">
        <FlaskConical size={14} className="shrink-0" />
        <span><strong className="uppercase tracking-[0.14em]">Test mode</strong> · Payments use Stripe test mode only. Public and live launch remain closed; no real card is charged.</span>
      </div>

      {returned.current && (
        <Notice tone="info" testId="notice-checkout-return">
          {returned.current === "canceled"
            ? <p>Checkout for <strong>{workspaceName}</strong> was canceled before it finished.</p>
            : <p>You returned from Stripe Checkout for <strong>{workspaceName}</strong>. Access changes only after payment is verified by the billing provider, not by this page address.</p>}
        </Notice>
      )}
      {polls > 0 && (
        <Notice tone="info" testId="notice-polling">
          <p className="flex items-center gap-2"><RefreshCw size={13} className="animate-spin" />Waiting for verified payment status ({polls} checks remaining)...</p>
        </Notice>
      )}
      {note && <Notice tone="ok" testId="text-billing-note"><p>{note}</p></Notice>}
      {err && <Notice tone="error" testId="text-billing-error"><p>{err}</p></Notice>}
      {d.lastReconciliationError && (
        <Notice tone="warn" testId="text-reconciliation-error">
          <p className="font-medium">Last status check reported a problem</p><p>{d.lastReconciliationError}</p>
        </Notice>
      )}

      <p className="text-sm" data-testid="text-billing-workspace">Billing for <strong>{workspaceName}</strong></p>

      {/* Current subscription */}
      <Panel title="Current subscription" icon={<CalendarClock size={15} />} testId="card-stripe-subscription">
        {sub ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div>
                <p className="text-xl font-display font-bold capitalize" data-testid="text-sub-plan">{sub.planId} · {sub.interval}</p>
                <p className="text-xs text-muted-foreground capitalize" data-testid="status-subscription">{sub.status.replace(/_/g, " ")}{sub.cancelAtPeriodEnd ? " · cancels at period end" : ""}</p>
              </div>
              <p className="text-right">
                <span className="text-2xl font-display font-bold tabular-nums" data-testid="text-sub-recurring">{fmtCents(sub.recurringTotalCents)}</span>
                <span className="text-xs text-muted-foreground"> / {sub.interval === "annual" ? "year" : "month"}</span>
              </p>
            </div>
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
              <div><dt className="text-xs text-muted-foreground">Extra seats</dt><dd className="tabular-nums">{sub.additionalSeats}</dd></div>
              <div><dt className="text-xs text-muted-foreground">Extra tenants</dt><dd className="tabular-nums">{sub.additionalTenants}</dd></div>
              <div><dt className="text-xs text-muted-foreground">Period ends</dt><dd>{fmtDay(sub.periodEnd)}</dd></div>
              <div><dt className="text-xs text-muted-foreground">Paid through</dt><dd>{sub.paidThrough ? fmtDay(sub.paidThrough) : "Not verified"}</dd></div>
            </dl>
            {sub.cancelAtPeriodEnd && (
              <Notice tone="warn"><p>Cancellation is pending. Access continues until {fmtDay(sub.periodEnd)}, then the subscription ends.</p></Notice>
            )}
            <div className="flex flex-wrap gap-2">
              {sub.cancelAtPeriodEnd ? (
                <Button size="sm" className="gap-1.5" disabled={!!busy} onClick={() => doCancel(false)} data-testid="button-undo-cancel"><Undo2 size={14} />{busy === "renew" ? "Restoring..." : "Undo cancellation and renew"}</Button>
              ) : (
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setCancelOpen(true)} data-testid="button-cancel-subscription">Cancel at period end</Button>
              )}
              <Button size="sm" variant="outline" className="gap-1.5" disabled={!!busy} onClick={doPortal} data-testid="button-open-portal"><CreditCard size={14} />{busy === "portal" ? "Opening..." : "Payment methods & invoices"}</Button>
              {sub.latestInvoiceUrl && <Button size="sm" variant="ghost" asChild className="gap-1.5"><a href={sub.latestInvoiceUrl} target="_blank" rel="noreferrer" data-testid="link-latest-invoice">Latest invoice<ExternalLink size={12} /></a></Button>}
            </div>
          </div>
        ) : (
          <div className="text-sm space-y-1" data-testid="empty-subscription">
            <p className="font-medium">No subscription on this workspace yet</p>
            <p className="text-muted-foreground">Choose a plan below. Nothing is charged until you review the exact amount and confirm.</p>
          </div>
        )}
      </Panel>

      {/* Pending checkout */}
      {d.pendingCheckout && (
        <Notice tone="warn" testId="notice-pending-checkout">
          <p className="font-medium">A checkout session is still open for this workspace</p>
          <p>Complete it in Stripe, or expire it to start a new selection. Status is updated only after verification.</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" variant="outline" disabled={!!busy} onClick={doExpire} data-testid="button-expire-checkout">{busy === "expire" ? "Expiring..." : "Expire pending checkout"}</Button>
            <Button size="sm" variant="ghost" className="gap-1.5" disabled={!!busy} onClick={doReconcile} data-testid="button-reconcile-pending"><RefreshCw size={13} />Refresh verified status</Button>
          </div>
        </Notice>
      )}

      {/* Plan selection */}
      <Panel title={sub ? "Change plan, seats, or tenants" : "Choose a plan"} icon={<ReceiptText size={15} />} testId="card-plan-select">
        {!d.ready || d.plans.length === 0 ? (
          <div className="text-sm space-y-1.5" data-testid="empty-plans">
            <p className="font-medium">{d.plans.length === 0 ? "No prices are configured yet" : "Billing is not ready yet"}</p>
            <p className="text-muted-foreground">{d.plans.length === 0
              ? "This is not a disconnection. A platform administrator must configure and sync plan prices before checkout can open."
              : d.message}</p>
            {!d.webhookReady && <p className="text-xs text-muted-foreground">Payment verification events are not yet configured by the administrator.</p>}
          </div>
        ) : (
          <div className="space-y-5">
            <div className="inline-flex rounded-lg border border-border p-0.5 bg-muted/40" role="tablist">
              {(["monthly", "annual"] as const).map((iv) => (
                <button key={iv} type="button" onClick={() => setInterval_(iv)} data-testid={`button-interval-${iv}`}
                  className={clsx("px-3 py-1.5 text-xs font-medium rounded-md capitalize transition-colors", interval === iv ? "bg-card shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground")}>{iv}</button>
              ))}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {d.plans.map((p) => {
                const pr = p.pricing[interval];
                const active = p.planId === planId;
                return (
                  <button key={p.planId} type="button" onClick={() => setPlanId(p.planId)} data-testid={`button-plan-${p.planId}`}
                    className={clsx("text-left rounded-xl border p-4 transition-all", active ? "border-primary ring-2 ring-primary/20 bg-primary/5" : "border-border hover:border-primary/40")}>
                    <p className="text-sm font-semibold">{p.label}</p>
                    <p className="mt-2 text-xl font-display font-bold tabular-nums">{fmtCents(pr.baseCents)}</p>
                    <p className="text-[11px] text-muted-foreground">base per {interval === "annual" ? "year" : "month"}</p>
                    <p className="mt-2 text-xs text-muted-foreground">{p.pricing.includedSeats ?? "—"} seat{p.pricing.includedSeats === 1 ? "" : "s"}, {p.pricing.includedTenants ?? "—"} tenant{p.pricing.includedTenants === 1 ? "" : "s"} included</p>
                  </button>
                );
              })}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="add-seats" className="text-xs">Additional user seats</Label>
                <Input id="add-seats" inputMode="numeric" disabled={individual || unlimitedSeats} value={individual || unlimitedSeats ? "0" : seats} onChange={(e) => setSeats(e.target.value)} className="font-mono" data-testid="input-additional-seats" />
                <p className="text-[11px] text-muted-foreground">{individual ? "Individual is fixed at one licensed owner; extra seats are not available." : unlimitedSeats ? "Unlimited user seats are included in this plan." : ip?.seatCents != null ? `${fmtCents(ip.seatCents)} each per ${interval === "annual" ? "year" : "month"}` : "Seat price not set"}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="add-tenants" className="text-xs">Additional ServiceTitan tenants</Label>
                <Input id="add-tenants" inputMode="numeric" value={tenants} onChange={(e) => setTenants(e.target.value)} className="font-mono" data-testid="input-additional-tenants" />
                <p className="text-[11px] text-muted-foreground">{ip?.tenantCents != null ? `${fmtCents(ip.tenantCents)} each per ${interval === "annual" ? "year" : "month"}` : "Tenant price not set"}</p>
              </div>
            </div>
            {inputErrors.length > 0 && <ul className="text-xs text-red-700 list-disc pl-5" data-testid="text-input-errors">{inputErrors.map((x) => <li key={x}>{x}</li>)}</ul>}
            <div className="flex items-center justify-between gap-3 pt-1 border-t border-border">
              <p className="text-[11px] text-muted-foreground pt-3">Review configured recurring subtotals and the provider’s change invoice on the next step. Stripe Checkout determines applicable billing taxes before payment.</p>
              <Button className="mt-3" disabled={!canQuote} onClick={doQuote} data-testid="button-get-quote">{busy === "quote" ? "Calculating..." : "Review exact price"}</Button>
            </div>
          </div>
        )}
      </Panel>

      {/* Invoices */}
      <Panel title="Invoices" icon={<ReceiptText size={15} />} testId="card-invoices">
        {d.invoices.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="empty-invoices">No invoices for this workspace yet.</p>
        ) : (
          <ul className="divide-y divide-border -my-2">
            {d.invoices.map((inv) => (
              <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm" data-testid={`row-invoice-${inv.id}`}>
                <div>
                  <p className="font-medium tabular-nums">{money(inv.amountDueCents, inv.currency)} <span className="text-xs text-muted-foreground font-normal">due · {money(inv.amountPaidCents, inv.currency)} paid</span></p>
                  <p className="text-xs text-muted-foreground">{fmtDay(inv.createdAt)} · <span className="capitalize">{inv.status ?? "unknown"}</span></p>
                </div>
                <div className="flex gap-1">
                  {inv.url && <Button size="sm" variant="ghost" asChild><a href={inv.url} target="_blank" rel="noreferrer" data-testid={`link-invoice-${inv.id}`}>View</a></Button>}
                  {inv.pdf && <Button size="sm" variant="ghost" asChild><a href={inv.pdf} target="_blank" rel="noreferrer" data-testid={`link-invoice-pdf-${inv.id}`}>PDF</a></Button>}
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" className="gap-1.5" disabled={!!busy} onClick={doPortal} data-testid="button-portal-invoices"><CreditCard size={14} />Manage in billing portal</Button>
          <Button size="sm" variant="ghost" className="gap-1.5" disabled={!!busy} onClick={doReconcile} data-testid="button-reconcile"><RefreshCw size={13} className={busy === "reconcile" ? "animate-spin" : ""} />Refresh verified status</Button>
        </div>
      </Panel>

      {/* Quote review */}
      <Dialog open={!!quote} onOpenChange={(o) => { if (!o && busy !== "confirm") setQuote(null); }}>
        <DialogContent className="max-w-md">
          {quote && (<>
            <DialogHeader>
              <DialogTitle>Review before {quote.mode === "checkout" ? "checkout" : "changing the subscription"} for {quote.workspaceName}</DialogTitle>
              <DialogDescription>Test mode. Confirm only if these exact amounts are correct.</DialogDescription>
            </DialogHeader>
            <div className="rounded-xl border border-border bg-muted/40 p-4 space-y-3 text-sm" data-testid="card-quote">
              <p className="text-base font-semibold" data-testid="text-quote-workspace">Workspace: {quote.workspaceName}</p>
              <p className="capitalize font-medium">{quote.selection.planId} · {quote.selection.interval}</p>
              <p className="text-xs text-muted-foreground">{quote.selection.additionalSeats} additional seats, {quote.selection.additionalTenants} additional tenants</p>
              <div className="grid grid-cols-2 gap-3 pt-2 border-t border-border">
                <div><p className="text-xs text-muted-foreground">Recurring subtotal</p><p className="text-lg font-display font-bold tabular-nums" data-testid="text-quote-recurring">{fmtCents(quote.recurringTotalCents)}<span className="text-xs font-normal text-muted-foreground"> / {quote.selection.interval === "annual" ? "yr" : "mo"}</span></p></div>
                <div><p className="text-xs text-muted-foreground">{quote.mode==="checkout"?"Initial subtotal before tax":"Provider invoice amount due"}</p><p className="text-lg font-display font-bold tabular-nums" data-testid="text-quote-due">{fmtCents(quote.amountDueCents)}</p></div>
              </div>
              <p className="text-xs text-muted-foreground">{quote.message}</p>
              <p className="text-[11px] text-muted-foreground">Quote expires {new Date(quote.expiresAt).toLocaleString()} · terms {quote.termsKey}</p>
            </div>
            {quote.mode === "change" && <p className="text-xs text-muted-foreground">The change takes effect only after the payment provider verifies payment.</p>}
            <DialogFooter>
              <Button variant="outline" disabled={busy === "confirm"} onClick={() => setQuote(null)} data-testid="button-quote-back">Back</Button>
              <Button disabled={busy === "confirm" || new Date(quote.expiresAt).getTime() < Date.now()} onClick={doConfirm} data-testid="button-quote-confirm">
                {busy === "confirm" ? "Confirming..." : quote.mode === "checkout" ? "Continue to secure checkout" : "Confirm change"}
              </Button>
            </DialogFooter>
          </>)}
        </DialogContent>
      </Dialog>

      <Dialog open={cancelOpen} onOpenChange={(o) => { if (!o && !busy) setCancelOpen(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {workspaceName}'s subscription at period end?</DialogTitle>
            <DialogDescription>Access continues until {fmtDay(sub?.periodEnd ?? null)}. You can undo before then. Other workspaces are not affected.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelOpen(false)} disabled={!!busy}>Keep subscription</Button>
            <Button variant="destructive" disabled={!!busy} onClick={() => doCancel(true)} data-testid="button-confirm-cancel">{busy === "cancel" ? "Scheduling..." : "Cancel at period end"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
