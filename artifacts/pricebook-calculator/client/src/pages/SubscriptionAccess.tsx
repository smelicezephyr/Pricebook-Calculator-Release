import { useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, Building2, Lock, Plus, ShieldCheck } from "lucide-react";
import clsx from "clsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/contexts/AuthContext";
import { errorText } from "@/lib/platformAdmin";
import WorkspaceStripeBilling from "@/components/billing/WorkspaceStripeBilling";
import CommercialPricingCatalog from "@/components/billing/CommercialPricingCatalog";
import CheckoutReturnMismatch from "@/components/billing/CheckoutReturnMismatch";
import { checkoutReturnQuery, isForOtherWorkspace, readCheckoutReturn } from "@/lib/checkoutReturn";
import { getCustomerBilling, switchBillingWorkspace, createBillingWorkspace, type CustomerBilling } from "@/lib/billing";

const ROOT = import.meta.env.BASE_URL.replace(/\/$/, "") + "/";
const reloadRoot = () => window.location.assign(ROOT);
const cap = (s: string) => s.replace(/_/g, " ");

export default function SubscriptionAccess() {
  const { user, isSuperAdmin } = useAuth();
  const q = useQuery<CustomerBilling>({ queryKey: ["billing", "customer"], queryFn: getCustomerBilling, refetchOnWindowFocus: false });
  const [busyId, setBusyId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [checkoutReturn, setCheckoutReturn] = useState(() => readCheckoutReturn(window.location.search));

  const doSwitch = async (id: number) => {
    setBusyId(id); setErr(null);
    try { await switchBillingWorkspace(id); reloadRoot(); } catch (e) { setErr(errorText(e)); setBusyId(null); }
  };
  const switchToCheckoutWorkspace = async (id: number) => {
    setBusyId(id); setErr(null);
    // Keep the return in the address so payment verification continues in the right workspace.
    try { await switchBillingWorkspace(id); window.location.assign(`${ROOT}subscription${checkoutReturnQuery(checkoutReturn!)}`); }
    catch (e) { setErr(errorText(e)); setBusyId(null); }
  };
  const dismissCheckoutReturn = () => {
    window.history.replaceState(window.history.state, "", window.location.pathname);
    setCheckoutReturn(null);
  };
  const doCreate = async () => {
    setCreating(true); setErr(null);
    try { await createBillingWorkspace(name.trim()); reloadRoot(); } catch (e) { setErr(errorText(e)); setCreating(false); }
  };

  return (
    <div className="min-h-[100dvh] bg-background px-4 py-10 sm:py-16">
      <div className="mx-auto max-w-2xl space-y-6">
        <header>
          <p className="text-[11px] uppercase tracking-[0.18em] font-semibold text-muted-foreground">Pricebook Calc · Subscription</p>
          <h1 className="text-3xl font-display font-bold tracking-tight mt-1">Workspace access</h1>
          {user && <p className="text-sm text-muted-foreground mt-1">Signed in as {user.email}</p>}
        </header>

        {q.error ? (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 flex gap-3 text-sm text-red-900">
            <AlertTriangle size={18} className="shrink-0 mt-0.5" />
            <div className="flex-1"><p className="font-medium">Could not load billing status</p><p>{errorText(q.error)}</p></div>
            <Button size="sm" variant="outline" onClick={() => q.refetch()}>Retry</Button>
          </div>
        ) : q.isLoading || !q.data ? (
          <div className="space-y-3"><Skeleton className="h-40 w-full rounded-2xl" /><Skeleton className="h-32 w-full rounded-2xl" /></div>
        ) : (() => {
          const d = q.data; const e = d.entitlements;
          const isAuthorizedAgreement = e.hasAccess && (e.status === "complimentary" || e.status === "enterprise_provisioned");
          const statusLabel = e.status === "complimentary" && e.planId === "enterprise"
            ? "Complimentary Enterprise"
            : cap(e.status);
          return (
            <>
              <section className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-4" data-testid="card-current-workspace">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-xs text-muted-foreground">Selected workspace</p>
                    <p className="text-lg font-semibold flex items-center gap-2"><Building2 size={16} />{d.workspace.name}</p>
                  </div>
                  <span className={clsx("rounded-full border px-2.5 py-0.5 text-xs font-medium capitalize",
                    e.hasAccess ? "bg-emerald-50 text-emerald-800 border-emerald-200" : "bg-amber-50 text-amber-900 border-amber-200")}>{statusLabel}</span>
                </div>
                <p className="text-sm">{e.reason}</p>
                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                  <div><dt className="text-xs text-muted-foreground">Plan</dt><dd className="capitalize">{e.planId ?? "None"}</dd></div>
                  <div><dt className="text-xs text-muted-foreground">Seats</dt><dd className="tabular-nums">{e.seatsUsed} / {e.seatLimit ?? "unset"}</dd></div>
                  <div><dt className="text-xs text-muted-foreground">Tenants</dt><dd className="tabular-nums">{e.tenantsUsed} / {e.tenantLimit ?? "unset"}</dd></div>
                  <div><dt className="text-xs text-muted-foreground">Duration / Expires</dt><dd>{e.expiresAt ? new Date(e.expiresAt).toLocaleDateString() : isAuthorizedAgreement ? "Authorized (indefinite)" : "—"}</dd></div>
                </dl>
                {(e.overSeatLimit || e.overTenantLimit) && <p className="text-xs text-amber-800">This workspace is over its {e.overSeatLimit ? "seat" : "tenant"} limit.</p>}
                {e.hasAccess ? (
                  <Button asChild className="gap-1.5" data-testid="button-return-app"><Link href="/">Return to application<ArrowRight size={14} /></Link></Button>
                ) : (
                  <div className="rounded-xl border border-dashed border-border bg-muted/40 p-4 flex gap-3">
                    <Lock size={16} className="shrink-0 mt-0.5 text-muted-foreground" />
                    <div className="text-sm">
                      <p className="font-medium">This workspace does not have access yet</p>
                      <p className="text-muted-foreground">{d.message}</p>
                      <p className="text-muted-foreground mt-1">
                        {d.workspace.owner ? "As the workspace owner, choose a plan in Billing & subscription below." : "The workspace owner manages billing for this workspace. Contact them for access."}
                      </p>
                    </div>
                  </div>
                )}
              </section>

              {isForOtherWorkspace(checkoutReturn, d.workspace.id) ? (
                <CheckoutReturnMismatch result={checkoutReturn!} selectedName={d.workspace.name} busy={busyId !== null}
                  origin={d.workspaces.find((w) => w.id === checkoutReturn!.workspaceId) ?? null}
                  onSwitch={switchToCheckoutWorkspace} onStay={dismissCheckoutReturn} />
              ) : isAuthorizedAgreement ? (
                <section className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-2" data-testid="card-complimentary-agreement">
                  <h2 className="text-sm font-semibold">Authorized workspace agreement</h2>
                  <p className="text-sm text-muted-foreground">{d.message}</p>
                  <p className="text-xs text-muted-foreground">
                    Entitlement type: <span className="font-medium text-foreground">{statusLabel}</span> · Allowances: <span className="font-medium text-foreground">{e.seatLimit ?? "unset"} seats</span>, <span className="font-medium text-foreground">{e.tenantLimit ?? "unset"} tenants</span>.
                  </p>
                </section>
              ) : d.workspace.owner ? (
                <div id="billing" className="space-y-2">
                  <h2 className="text-sm font-semibold">Billing & subscription</h2>
                  <WorkspaceStripeBilling key={d.workspace.id} workspaceId={d.workspace.id} workspaceName={d.workspace.name} owner={d.workspace.owner} />
                </div>
              ) : (
                <section className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-2" data-testid="card-billing-member-notice">
                  <h2 className="text-sm font-semibold">Billing management</h2>
                  <p className="text-sm text-muted-foreground">
                    Billing settings, payment methods, invoices, and subscription changes are managed exclusively by the workspace owner. You can switch between your authorized workspaces below.
                  </p>
                </section>
              )}

              <CommercialPricingCatalog />

              <section className="rounded-2xl border border-border bg-card shadow-sm p-5 space-y-3">
                <h2 className="text-sm font-semibold">Your workspaces</h2>
                <ul className="divide-y divide-border">
                  {d.workspaces.map((w) => {
                    const current = w.id === d.workspace.id;
                    return (
                      <li key={w.id} className="flex items-center justify-between gap-3 py-2.5" data-testid={`row-billing-workspace-${w.id}`}>
                        <div>
                          <p className="text-sm font-medium">{w.name}</p>
                          <p className="text-xs text-muted-foreground capitalize">{cap(w.role)} · {cap(w.status)} · subscription {cap(w.subscriptionStatus)}</p>
                        </div>
                        {current ? <span className="text-xs text-muted-foreground">Selected</span> : (
                          <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => doSwitch(w.id)} data-testid={`button-switch-${w.id}`}>{busyId === w.id ? "Switching..." : "Switch"}</Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <div className="pt-2 border-t border-border space-y-1.5">
                  <Label htmlFor="new-ws" className="text-xs">Create a new workspace</Label>
                  <div className="flex gap-2">
                    <Input id="new-ws" value={name} onChange={(ev) => setName(ev.target.value)} placeholder="Workspace name" data-testid="input-new-workspace" />
                    <Button className="gap-1.5" disabled={!name.trim() || creating} onClick={doCreate} data-testid="button-create-workspace"><Plus size={14} />{creating ? "Creating..." : "Create"}</Button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">New workspaces do not receive free access automatically.</p>
                </div>
                {err && <p className="text-sm text-red-700">{err}</p>}
              </section>
            </>
          );
        })()}

        {isSuperAdmin && (
          <Link href="/platform-admin" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline" data-testid="link-platform-admin">
            <ShieldCheck size={14} />Platform Administration
          </Link>
        )}
      </div>
    </div>
  );
}
