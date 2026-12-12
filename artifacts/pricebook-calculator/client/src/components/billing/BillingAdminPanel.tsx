import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CircleDashed, Lock, Plus, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import clsx from "clsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { errorText, fmtDate, PlatformApiError } from "@/lib/platformAdmin";
import {
  getBillingSummary, savePriceVersion, publishPriceVersion, retirePriceVersion, savePricingAgreement,
  authorizePricingAgreement, revokePricingAgreement, pricingErrors, blankPricing,
  type BillingSummary, type PlanId, type PriceDefinition, type PriceVersion, type PricingAgreement,
} from "@/lib/billing";
import ProviderAdminTools from "./ProviderAdminTools";

import { isPlanWithUnlimitedSeats } from "@shared/billing";

export const BILLING_QUERY_KEY = ["platform-admin", "billing"] as const;
const PLANS: PlanId[] = ["starter", "growth", "pro", "enterprise", "consultant_partner", "individual", "business"];
const PLAN_LABELS: Record<PlanId, string> = {
  starter: "Starter",
  growth: "Growth",
  pro: "Multi-Location / Pro",
  enterprise: "Enterprise / PE",
  consultant_partner: "Consultant Partner",
  individual: "Individual (Legacy)",
  business: "Business (Legacy)",
};
const planLabel = (p: PlanId | null) => (p ? PLAN_LABELS[p] ?? p : "None");

/* ---------- money helpers (exact, no floats) ---------- */
export function dollarsToCents(s: string): number | null | "invalid" {
  const t = s.trim().replace(/,/g, "");
  if (!t) return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return "invalid";
  const v = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return Number.isSafeInteger(v) ? v : "invalid";
}
function percentToBps(s: string): number | null | "invalid" {
  const t = s.trim();
  if (!t) return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return "invalid";
  const v = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return v <= 10000 ? v : "invalid";
}
function intOrNull(s: string, min: number): number | null | "invalid" {
  const t = s.trim();
  if (!t) return null;
  if (!/^\d+$/.test(t)) return "invalid";
  const n = Number(t);
  return n >= min && n <= 100000 ? n : "invalid";
}
export const fmtCents = (c: number | null | undefined) =>
  c === null || c === undefined ? "Not set" : `$${Math.floor(c / 100).toLocaleString()}.${String(c % 100).padStart(2, "0")}`;
const centsStr = (c: number | null) => (c === null ? "" : `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`);
const toIso = (local: string) => (local ? new Date(local).toISOString() : null);

/* ---------- pricing form ---------- */
type PriceForm = Record<"seats" | "tenants" | "mBase" | "mSeat" | "mTenant" | "aBase" | "aSeat" | "aTenant", string>;
const emptyForm = (): PriceForm => ({ seats: "", tenants: "", mBase: "", mSeat: "", mTenant: "", aBase: "", aSeat: "", aTenant: "" });
function formFrom(p: PriceDefinition): PriceForm {
  return {
    seats: p.includedSeats === null ? "" : String(p.includedSeats), tenants: p.includedTenants === null ? "" : String(p.includedTenants),
    mBase: centsStr(p.monthly.baseCents), mSeat: centsStr(p.monthly.seatCents), mTenant: centsStr(p.monthly.tenantCents),
    aBase: centsStr(p.annual.baseCents), aSeat: centsStr(p.annual.seatCents), aTenant: centsStr(p.annual.tenantCents),
  };
}
function buildPricing(plan: PlanId, f: PriceForm): { pricing: PriceDefinition; errors: string[] } {
  const errors: string[] = [];
  const pick = <T,>(v: T | "invalid", label: string): T | null => { if (v === "invalid") { errors.push(`${label} is not valid.`); return null; } return v; };
  const individual = plan === "individual";
  const unlimitedSeats = isPlanWithUnlimitedSeats(plan);
  const pricing: PriceDefinition = {
    ...blankPricing(),
    includedSeats: individual ? 1 : pick(intOrNull(f.seats, 1), "Included seats"),
    includedTenants: pick(intOrNull(f.tenants, 0), "Included tenants"),
    monthly: { baseCents: pick(dollarsToCents(f.mBase), "Monthly base"), seatCents: individual || unlimitedSeats ? null : pick(dollarsToCents(f.mSeat), "Monthly seat"), tenantCents: pick(dollarsToCents(f.mTenant), "Monthly tenant") },
    annual: { baseCents: pick(dollarsToCents(f.aBase), "Annual base"), seatCents: individual || unlimitedSeats ? null : pick(dollarsToCents(f.aSeat), "Annual seat"), tenantCents: pick(dollarsToCents(f.aTenant), "Annual tenant") },
  };
  return { pricing, errors };
}

function PricingFields({ plan, f, set }: { plan: PlanId; f: PriceForm; set: (k: keyof PriceForm, v: string) => void }) {
  const individual = plan === "individual";
  const money = (k: keyof PriceForm, label: string, disabled = false) => (
    <div className="space-y-1">
      <Label className="text-xs">{label}</Label>
      <div className="relative">
        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">$</span>
        <Input disabled={disabled} inputMode="decimal" value={disabled ? "" : f[k]} placeholder={disabled ? "Not applicable" : "Not set"}
          onChange={(e) => set(k, e.target.value)} className="pl-6 font-mono tabular-nums h-9" data-testid={`input-price-${k}`} />
      </div>
    </div>
  );
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <Label className="text-xs">Included user seats</Label>
          <Input disabled={individual} value={individual ? "1" : f.seats} inputMode="numeric" placeholder="Not set" onChange={(e) => set("seats", e.target.value)} className="font-mono h-9" data-testid="input-included-seats" />
          {individual && <p className="text-[11px] text-muted-foreground">Individual is fixed at exactly one licensed owner.</p>}
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Included ServiceTitan tenants</Label>
          <Input value={f.tenants} inputMode="numeric" placeholder="Not set" onChange={(e) => set("tenants", e.target.value)} className="font-mono h-9" data-testid="input-included-tenants" />
        </div>
      </div>
      {(["monthly", "annual"] as const).map((iv) => {
        const p = iv === "monthly" ? "m" : "a";
        return (
          <div key={iv} className="rounded-lg border border-border p-3">
            <p className="text-[11px] uppercase tracking-[0.14em] font-semibold text-muted-foreground mb-2">{iv} interval</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {money(`${p}Base` as keyof PriceForm, "Base price")}
              {money(`${p}Seat` as keyof PriceForm, individual ? "Add-on seat (Business+ only)" : "Add-on seat", individual)}
              {money(`${p}Tenant` as keyof PriceForm, "Add-on tenant")}
            </div>
          </div>
        );
      })}
      <p className="text-[11px] text-muted-foreground">Blank fields stay unset. Annual prices are set independently and are never derived from monthly.</p>
    </div>
  );
}

function PricingTerms({ p, plan }: { p: PriceDefinition; plan: PlanId }) {
  return (
    <div className="text-xs grid grid-cols-[auto_1fr_1fr] gap-x-4 gap-y-1 font-mono tabular-nums">
      <span className="text-muted-foreground font-sans">Included</span>
      <span className="col-span-2">{p.includedSeats ?? "Not set"} seats, {p.includedTenants ?? "Not set"} tenants</span>
      <span />
      <span className="text-muted-foreground font-sans">Monthly</span><span className="text-muted-foreground font-sans">Annual</span>
      <span className="text-muted-foreground font-sans">Base</span><span>{fmtCents(p.monthly.baseCents)}</span><span>{fmtCents(p.annual.baseCents)}</span>
      {plan !== "individual" && (<><span className="text-muted-foreground font-sans">Seat</span><span>{fmtCents(p.monthly.seatCents)}</span><span>{fmtCents(p.annual.seatCents)}</span></>)}
      <span className="text-muted-foreground font-sans">Tenant</span><span>{fmtCents(p.monthly.tenantCents)}</span><span>{fmtCents(p.annual.tenantCents)}</span>
    </div>
  );
}

/* ---------- shared primitives ---------- */
function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const reauth = error instanceof PlatformApiError && (error.code === "reauthentication_required" || error.code === "recent_sign_in_required");
  return (
    <div className="rounded-xl border border-red-200 bg-red-50 p-4 flex items-start gap-3 text-sm text-red-900" data-testid="billing-error">
      <AlertTriangle size={18} className="shrink-0 mt-0.5" />
      <div className="flex-1">
        <p className="font-medium">{reauth ? "Recent sign-in required" : "Request failed"}</p>
        <p className="text-red-800/90">{reauth ? "This action requires a recent sign-in. Sign out, sign back in, then retry." : errorText(error)}</p>
      </div>
      {onRetry && <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>}
    </div>
  );
}
function StateBadge({ v }: { v: string }) {
  const s = v.toLowerCase();
  const good = ["published", "authorized", "active", "passed", "trialing"].includes(s);
  const bad = ["retired", "revoked", "blocked", "canceled", "expired", "past_due"].includes(s);
  return <span className={clsx("inline-flex rounded-full px-2 py-0.5 text-xs font-medium border whitespace-nowrap capitalize",
    good ? "bg-emerald-50 text-emerald-800 border-emerald-200" : bad ? "bg-red-50 text-red-800 border-red-200" : "bg-amber-50 text-amber-900 border-amber-200")}>{s.replace(/_/g, " ")}</span>;
}
function Card({ title, sub, action, children }: { title: string; sub?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
      <header className="flex items-start justify-between gap-3 px-4 py-3 border-b border-border">
        <div><h3 className="text-sm font-semibold">{title}</h3>{sub && <p className="text-xs text-muted-foreground mt-0.5">{sub}</p>}</div>
        {action}
      </header>
      <div className="p-4">{children}</div>
    </section>
  );
}

/* ---------- confirm dialog ---------- */
interface Confirm {
  title: string; actionLabel: string; destructive?: boolean; confirmId?: number; summary: ReactNode;
  extra?: ReactNode; extraError?: string | null;
  run: (reason: string) => Promise<unknown>;
}
function ConfirmDialog({ spec, onClose }: { spec: Confirm | null; onClose: () => void }) {
  const [reason, setReason] = useState(""); const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<unknown>(null);
  useEffect(() => { setReason(""); setTyped(""); setErr(null); setBusy(false); }, [spec?.title, spec?.confirmId]);
  if (!spec) return null;
  const ok = reason.trim().length >= 10 && (spec.confirmId === undefined || typed === String(spec.confirmId)) && !spec.extraError;
  const submit = async () => {
    setBusy(true); setErr(null);
    try { await spec.run(reason.trim()); onClose(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{spec.title}</DialogTitle>
          <DialogDescription asChild><div className="text-sm text-muted-foreground">Review the exact target and terms below. This action is audited.</div></DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm space-y-2">{spec.summary}</div>
          {spec.extra}
          <div className="space-y-1.5">
            <Label>Reason (recorded in the audit log)</Label>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="At least 10 characters" data-testid="input-billing-reason" />
            <p className={clsx("text-xs", reason.trim().length >= 10 ? "text-emerald-700" : "text-muted-foreground")}>{reason.trim().length}/10 minimum</p>
          </div>
          {spec.confirmId !== undefined && (
            <div className="space-y-1.5">
              <Label>Type <span className="font-mono font-bold">{spec.confirmId}</span> to confirm</Label>
              <Input value={typed} onChange={(e) => setTyped(e.target.value)} className="font-mono" data-testid="input-billing-confirmation" />
            </div>
          )}
          {spec.extraError && <p className="text-xs text-red-700">{spec.extraError}</p>}
          {err ? <ErrorBox error={err} /> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant={spec.destructive ? "destructive" : "default"} disabled={!ok || busy} onClick={submit} data-testid="button-billing-confirm">{busy ? "Working..." : spec.actionLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- price version editor ---------- */
function VersionDialog({ open, plan, base, onClose, onSaved }: { open: boolean; plan: PlanId; base: PriceDefinition | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<PriceForm>(emptyForm());
  const [reason, setReason] = useState(""); const [busy, setBusy] = useState(false); const [err, setErr] = useState<unknown>(null);
  useEffect(() => { if (open) { setF(base ? formFrom(base) : emptyForm()); setReason(""); setErr(null); } }, [open, base]);
  const { pricing, errors } = buildPricing(plan, f);
  const pubErrors = pricingErrors(plan, pricing);
  const save = async () => {
    setBusy(true); setErr(null);
    try { await savePriceVersion({ planId: plan, pricing, reason: reason.trim() }); onSaved(); onClose(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New {planLabel(plan)} price version</DialogTitle>
          <DialogDescription>Saves a new immutable draft revision. Existing versions are never edited. Drafts may be partial.</DialogDescription>
        </DialogHeader>
        <PricingFields plan={plan} f={f} set={(k, v) => setF((p) => ({ ...p, [k]: v }))} />
        {errors.length > 0 && <ul className="text-xs text-red-700 list-disc pl-5">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        {pubErrors.length > 0 && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900">
            <p className="font-medium mb-1">Not yet publishable (draft save is still allowed):</p>
            <ul className="list-disc pl-5">{pubErrors.map((e) => <li key={e}>{e}</li>)}</ul>
          </div>
        )}
        <div className="space-y-1.5">
          <Label>Reason</Label>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="At least 10 characters" data-testid="input-version-reason" />
        </div>
        {err ? <ErrorBox error={err} /> : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button disabled={busy || errors.length > 0 || reason.trim().length < 10} onClick={save} data-testid="button-save-version">{busy ? "Saving..." : "Save draft version"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- agreement editor ---------- */
type Kind = PricingAgreement["kind"];
function AgreementDialog({ open, summary, onClose, onSaved }: { open: boolean; summary: BillingSummary; onClose: () => void; onSaved: () => void }) {
  const [ws, setWs] = useState(""); const [kind, setKind] = useState<Kind>("custom"); const [plan, setPlan] = useState<PlanId>("business");
  const [f, setF] = useState<PriceForm>(emptyForm());
  const [fixed, setFixed] = useState(""); const [pct, setPct] = useState("");
  const [starts, setStarts] = useState(""); const [expires, setExpires] = useState(""); const [lockUntil, setLockUntil] = useState("");
  const [indef, setIndef] = useState(false); const [ret, setRet] = useState("");
  const [reason, setReason] = useState(""); const [busy, setBusy] = useState(false); const [err, setErr] = useState<unknown>(null);
  useEffect(() => { if (open) { setWs(""); setKind("custom"); setPlan("business"); setF(emptyForm()); setFixed(""); setPct(""); setStarts(""); setExpires(""); setLockUntil(""); setIndef(false); setRet(""); setReason(""); setErr(null); } }, [open]);
  useEffect(() => { if (kind === "enterprise") setPlan("enterprise"); }, [kind]);
  const { pricing, errors } = buildPricing(plan, f);
  const fc = dollarsToCents(fixed); const pb = percentToBps(pct);
  if (fc === "invalid") errors.push("Fixed discount is not valid.");
  if (pb === "invalid") errors.push("Percent discount must be 0 to 100 with up to two decimals.");
  if (!ws) errors.push("Choose a workspace.");
  if (kind === "enterprise" && plan !== "enterprise") errors.push("Enterprise agreements require the Enterprise plan.");
  const retOptions = summary.plans.find((p) => p.id === plan)?.versions ?? [];
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      await savePricingAgreement({
        workspaceId: Number(ws), planId: plan, kind, pricing,
        fixedDiscountCents: fc === "invalid" ? null : fc, percentDiscountBps: pb === "invalid" ? null : pb,
        ...(starts ? { startsAt: toIso(starts) } : {}),
        expiresAt: toIso(expires), priceLockUntil: indef ? null : toIso(lockUntil), indefinitePriceLock: indef,
        returnPriceVersionId: ret ? Number(ret) : null, reason: reason.trim(),
      });
      onSaved(); onClose();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const sel = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Draft workspace pricing agreement</DialogTitle>
          <DialogDescription>Creates a draft only. Nothing is charged and nothing is granted until explicitly authorized.</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="space-y-1 sm:col-span-3"><Label className="text-xs">Workspace</Label>
            <select className={sel} value={ws} onChange={(e) => setWs(e.target.value)} data-testid="select-agreement-workspace">
              <option value="">Choose a workspace</option>
              {summary.workspaces.map((w) => <option key={w.id} value={w.id}>#{w.id} {w.name} ({w.ownerEmail})</option>)}
            </select></div>
          <div className="space-y-1"><Label className="text-xs">Kind</Label>
            <select className={sel} value={kind} onChange={(e) => setKind(e.target.value as Kind)} data-testid="select-agreement-kind">
              <option value="custom">Custom pricing</option><option value="enterprise">Enterprise</option><option value="complimentary">Complimentary</option>
            </select></div>
          <div className="space-y-1"><Label className="text-xs">Plan</Label>
            <select className={sel} value={plan} disabled={kind === "enterprise"} onChange={(e) => setPlan(e.target.value as PlanId)} data-testid="select-agreement-plan">
              {PLANS.map((p) => <option key={p} value={p}>{planLabel(p)}</option>)}
            </select></div>
          <div className="space-y-1"><Label className="text-xs">Return to version after expiry</Label>
            <select className={sel} value={ret} onChange={(e) => setRet(e.target.value)}>
              <option value="">None</option>
              {retOptions.map((v) => <option key={v.id} value={v.id}>#{v.id} rev {v.revision} ({v.state})</option>)}
            </select></div>
        </div>
        {kind === "custom" && <p className="text-xs rounded-lg bg-amber-50 border border-amber-200 text-amber-900 p-2">Custom agreements start as drafts. Once authorized, they are used only for the next confirmed billing transaction for this workspace; they never auto-apply to an active subscription.</p>}
        {kind === "complimentary" && <p className="text-xs rounded-lg bg-sky-50 border border-sky-200 text-sky-900 p-2">Complimentary access is never automatic. It takes effect only after a separate, confirmed authorization.</p>}
        <PricingFields plan={plan} f={f} set={(k, v) => setF((p) => ({ ...p, [k]: v }))} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1"><Label className="text-xs">Fixed discount ($, optional)</Label><Input value={fixed} onChange={(e) => setFixed(e.target.value)} placeholder="None" className="font-mono h-9" /></div>
          <div className="space-y-1"><Label className="text-xs">Percent discount (%, optional)</Label><Input value={pct} onChange={(e) => setPct(e.target.value)} placeholder="None" className="font-mono h-9" /></div>
          <div className="space-y-1"><Label className="text-xs">Starts (blank = now)</Label><Input type="datetime-local" value={starts} onChange={(e) => setStarts(e.target.value)} className="h-9" /></div>
          <div className="space-y-1"><Label className="text-xs">Expires (blank = no expiry)</Label><Input type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} className="h-9" /></div>
          <div className="space-y-1"><Label className="text-xs">Price lock until</Label><Input type="datetime-local" disabled={indef} value={lockUntil} onChange={(e) => setLockUntil(e.target.value)} className="h-9" /></div>
          <label className="flex items-center gap-2 text-sm pt-5"><Checkbox checked={indef} onCheckedChange={(v) => setIndef(v === true)} />Indefinite price lock</label>
        </div>
        {errors.length > 0 && <ul className="text-xs text-red-700 list-disc pl-5">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        <div className="space-y-1.5"><Label>Reason</Label><Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="At least 10 characters" /></div>
        {err ? <ErrorBox error={err} /> : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button disabled={busy || errors.length > 0 || reason.trim().length < 10} onClick={save} data-testid="button-save-agreement">{busy ? "Saving..." : "Save draft agreement"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- publish extra fields ---------- */
function PublishFields({ available, setAvailable, when, setWhen }: { available: boolean; setAvailable: (v: boolean) => void; when: string; setWhen: (v: string) => void }) {
  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm"><Checkbox checked={available} onCheckedChange={(v) => setAvailable(v === true)} />Mark plan available once effective</label>
      <div className="space-y-1"><Label className="text-xs">Effective at (blank = immediately)</Label><Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></div>
    </div>
  );
}

/* ---------- main panel ---------- */
export default function BillingAdminPanel() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useQuery<BillingSummary>({ queryKey: [...BILLING_QUERY_KEY], queryFn: getBillingSummary, refetchOnWindowFocus: false });
  const refresh = () => qc.invalidateQueries({ queryKey: [...BILLING_QUERY_KEY] });
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [versionFor, setVersionFor] = useState<{ plan: PlanId; base: PriceDefinition | null } | null>(null);
  const [agreementOpen, setAgreementOpen] = useState(false);
  const [inspect, setInspect] = useState<PriceVersion | null>(null);
  const [pubAvail, setPubAvail] = useState(true); const [pubWhen, setPubWhen] = useState("");
  const [publishTarget, setPublishTarget] = useState<PriceVersion | null>(null);

  if (q.error) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  if (q.isLoading || !q.data) return <div className="space-y-3">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-28 w-full rounded-2xl" />)}</div>;
  const s = q.data;
  const wsName = (id: number | null) => (id === null ? "Platform" : s.workspaces.find((w) => w.id === id)?.name ?? `#${id}`);

  const publishErrors = publishTarget ? pricingErrors(publishTarget.planId, publishTarget.pricing) : [];
  const publishSpec: Confirm | null = publishTarget ? {
    title: `Approve and publish version #${publishTarget.id}`, actionLabel: pubWhen ? "Schedule publication" : "Publish now", confirmId: publishTarget.id,
    summary: (<><p><span className="text-muted-foreground">Target:</span> {planLabel(publishTarget.planId)} plan, revision {publishTarget.revision} (all new subscriptions on this plan)</p><PricingTerms p={publishTarget.pricing} plan={publishTarget.planId} />
      <p className="text-xs text-muted-foreground">Effective: {pubWhen ? fmtDate(toIso(pubWhen)) : "immediately"}. Availability: {pubAvail ? "available" : "not available"}. Publishing never changes active subscriptions; sync to Stripe separately.</p></>),
    extra: <PublishFields available={pubAvail} setAvailable={setPubAvail} when={pubWhen} setWhen={setPubWhen} />,
    extraError: publishErrors.length ? publishErrors.join(" ") : null,
    run: async (reason) => {
      await publishPriceVersion(publishTarget.id, { reason, confirmation: String(publishTarget.id), available: pubAvail, ...(pubWhen ? { effectiveAt: toIso(pubWhen) } : {}) });
      toast({ title: pubWhen ? "Publication scheduled" : "Version published" }); await refresh();
    },
  } : null;

  return (
    <div className="space-y-5" data-testid="billing-admin-panel">
      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground" data-testid="pricing-environment">Pricing environment: <strong>{s.pricingMode === "test" ? "Sandbox only" : "Production"}</strong>. Sandbox terms and Price IDs are never selected as live offers. Publishing a price version does not publish this app.</p>
        <Button size="sm" variant="ghost" className="gap-1.5" onClick={() => refresh()} data-testid="button-refresh-billing"><RefreshCw size={14} />Refresh</Button>
      </div>

      {/* Status strip */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card title="Launch controls" sub="Read-only. All gates remain closed until launch.">
          <ul className="space-y-2 text-sm">
            {([["publicRegistrationOpen", "Public registration"], ["customerCheckoutEnabled", "Customer checkout"], ["liveBillingEnabled", "Live billing"], ["productionEnforcementEnabled", "Production enforcement"]] as const).map(([k, l]) => (
              <li key={k} className="flex items-center justify-between"><span className="flex items-center gap-2"><Lock size={13} className="text-muted-foreground" />{l}</span>
                <Badge variant="outline" className={s.launch[k] ? "border-red-300 text-red-800" : ""}>{s.launch[k] ? "Open" : "Closed"}</Badge></li>
            ))}
          </ul>
          <div className="mt-3 rounded-lg border border-border bg-muted/40 p-3 text-xs">
            <p className="font-medium">Stripe ({s.stripe.mode} mode): {s.stripe.connected ? "connected" : "pending"}</p>
            <p className="text-muted-foreground mt-0.5">{s.stripe.message}</p>
          </div>
        </Card>
        <Card title="Launch readiness">
          {s.readiness.length === 0 ? <p className="text-sm text-muted-foreground">No readiness checks reported.</p> : (
            <ul className="space-y-2">
              {s.readiness.map((r) => (
                <li key={r.id} className="flex gap-2 text-sm">
                  {r.state === "passed" ? <CheckCircle2 size={16} className="text-emerald-600 shrink-0 mt-0.5" /> : r.state === "blocked" ? <XCircle size={16} className="text-red-600 shrink-0 mt-0.5" /> : <CircleDashed size={16} className="text-amber-600 shrink-0 mt-0.5" />}
                  <div><p className="font-medium">{r.label}</p><p className="text-xs text-muted-foreground">{r.detail}</p></div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {/* Metrics */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
        {([["activeSubscriptions", "Active"], ["individual", "Individual"], ["business", "Business"], ["enterprise", "Enterprise"], ["complimentary", "Complimentary"]] as const).map(([k, l]) => (
          <div key={k} className="rounded-2xl border border-border bg-card p-3" data-testid={`billing-metric-${k}`}>
            <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground font-semibold">{l}</p>
            <p className="text-2xl font-display font-bold tabular-nums mt-1">{s.metrics[k].toLocaleString()}</p>
          </div>
        ))}
        {([["mrrCents", "MRR"], ["arrCents", "ARR"]] as const).map(([k, l]) => (
          <div key={k} className="rounded-2xl border border-dashed border-border bg-card p-3">
            <p className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground font-semibold">{l}</p>
            <p className={clsx("mt-1 tabular-nums", s.metrics[k] === null ? "text-sm text-muted-foreground pt-1.5" : "text-2xl font-display font-bold")}>{s.metrics[k] === null ? "Unavailable" : fmtCents(s.metrics[k])}</p>
          </div>
        ))}
      </div>

      <ProviderAdminTools workspaces={s.workspaces} priceVersions={s.plans.flatMap((p) => p.versions.map((v) => ({ id: v.id, state: v.state, planId: v.planId })))} agreements={s.agreements} />

      {/* Plans and versions */}
      {s.plans.map((plan) => (
        <Card key={plan.id} title={`${plan.label} plan`} sub={`${plan.available ? "Available" : "Not available"}. Versions are immutable; changes create a new revision.`}
          action={<Button size="sm" variant="outline" className="gap-1.5" onClick={() => setVersionFor({ plan: plan.id, base: null })} data-testid={`button-new-version-${plan.id}`}><Plus size={14} />New version</Button>}>
          {plan.versions.length === 0 ? <p className="text-sm text-muted-foreground">No price versions yet. Prices remain unset.</p> : (
            <div className="overflow-x-auto -m-4">
              <Table>
                <TableHeader><TableRow><TableHead>Version</TableHead><TableHead>State</TableHead><TableHead>Monthly base</TableHead><TableHead>Annual base</TableHead><TableHead>Effective</TableHead><TableHead>Stripe sync</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
                <TableBody>
                  {plan.versions.map((v) => {
                    const st = v.state.toLowerCase();
                    return (
                      <TableRow key={v.id} data-testid={`row-version-${v.id}`}>
                        <TableCell><span className="font-mono text-xs">#{v.id}</span> <span className="text-xs text-muted-foreground">rev {v.revision}</span><p className="text-[11px] text-muted-foreground">{fmtDate(v.createdAt)}</p></TableCell>
                        <TableCell><StateBadge v={v.state} /></TableCell>
                        <TableCell className="font-mono text-xs">{fmtCents(v.pricing.monthly.baseCents)}</TableCell>
                        <TableCell className="font-mono text-xs">{fmtCents(v.pricing.annual.baseCents)}</TableCell>
                        <TableCell className="text-xs whitespace-nowrap">{fmtDate(v.effectiveAt)}</TableCell>
                        <TableCell><StateBadge v={v.syncStatus} /></TableCell>
                        <TableCell className="text-right whitespace-nowrap space-x-1">
                          <Button size="sm" variant="ghost" onClick={() => setInspect(v)}>Inspect</Button>
                          <Button size="sm" variant="ghost" onClick={() => setVersionFor({ plan: plan.id, base: v.pricing })}>Copy to new</Button>
                          {st === "draft" && <Button size="sm" onClick={() => { setPubAvail(true); setPubWhen(""); setPublishTarget(v); }} data-testid={`button-publish-${v.id}`}>Publish</Button>}
                          {st !== "retired" && st !== "draft" && <Button size="sm" variant="destructive" data-testid={`button-retire-${v.id}`} onClick={() => setConfirm({
                            title: `Retire version #${v.id}`, actionLabel: "Retire", destructive: true, confirmId: v.id,
                            summary: (<><p><span className="text-muted-foreground">Target:</span> {plan.label} plan, revision {v.revision}</p><PricingTerms p={v.pricing} plan={v.planId} /><p className="text-xs text-muted-foreground">The version record stays immutable for history.</p></>),
                            run: async (reason) => { await retirePriceVersion(v.id, { reason, confirmation: String(v.id) }); toast({ title: "Version retired" }); await refresh(); },
                          })}>Retire</Button>}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </Card>
      ))}

      {/* Agreements */}
      <Card title="Workspace pricing agreements" sub="Custom, Enterprise, and complimentary terms scoped to one workspace."
        action={<Button size="sm" variant="outline" className="gap-1.5" onClick={() => setAgreementOpen(true)} disabled={s.workspaces.length === 0} data-testid="button-new-agreement"><Plus size={14} />Draft agreement</Button>}>
        {s.agreements.length === 0 ? <p className="text-sm text-muted-foreground">No agreements drafted.</p> : (
          <div className="space-y-3">
            {s.agreements.map((a) => {
              const st = a.state.toLowerCase();
              const authorizable = st === "draft" && (a.kind !== "enterprise" || a.planId === "enterprise");
              const terms = (
                <>
                  <p><span className="text-muted-foreground">Workspace:</span> {a.workspaceName} <span className="font-mono text-xs">#{a.workspaceId}</span></p>
                  <p><span className="text-muted-foreground">Kind / plan:</span> <span className="capitalize">{a.kind}</span> / {planLabel(a.planId)}</p>
                  <PricingTerms p={a.pricing} plan={a.planId} />
                  <p className="text-xs">Discounts: {a.fixedDiscountCents === null ? "no fixed" : fmtCents(a.fixedDiscountCents)}, {a.percentDiscountBps === null ? "no percent" : `${(a.percentDiscountBps / 100).toFixed(2)}%`}</p>
                  <p className="text-xs">Window: {fmtDate(a.startsAt)} to {a.expiresAt ? fmtDate(a.expiresAt) : "no expiry"}. Price lock: {a.indefinitePriceLock ? "indefinite" : a.priceLockUntil ? `until ${fmtDate(a.priceLockUntil)}` : "none"}. Return version: {a.returnPriceVersionId ? `#${a.returnPriceVersionId}` : "none"}.</p>
                </>
              );
              return (
                <div key={a.id} className="rounded-xl border border-border p-3" data-testid={`agreement-${a.id}`}>
                  <div className="flex flex-wrap items-center gap-2 justify-between">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-xs">#{a.id}</span><span className="font-medium text-sm">{a.workspaceName}</span>
                      <Badge variant="outline" className="capitalize">{a.kind}</Badge><StateBadge v={a.state} />
                      {a.kind === "custom" && st === "authorized" && <Badge variant="secondary">Applies at next confirmed transaction</Badge>}
                    </div>
                    <div className="flex gap-1">
                      {authorizable && <Button size="sm" className="gap-1.5" data-testid={`button-authorize-${a.id}`} onClick={() => setConfirm({
                        title: `Authorize ${a.kind} terms for ${a.workspaceName}`, actionLabel: "Authorize", confirmId: a.id,
                        summary: a.kind === "custom" ? (<>{terms}<p className="text-xs text-amber-900">Marks these terms authorized for the next confirmed transaction only. Nothing is applied or charged now.</p></>) : terms,
                        run: async (reason) => { await authorizePricingAgreement(a.id, { reason, confirmation: String(a.id) }); toast({ title: "Agreement authorized" }); await refresh(); },
                      })}><ShieldAlert size={14} />Authorize</Button>}
                      {(st === "authorized" || st === "active") && <Button size="sm" variant="destructive" data-testid={`button-revoke-${a.id}`} onClick={() => setConfirm({
                        title: `Revoke agreement for ${a.workspaceName}`, actionLabel: "Revoke", destructive: true, confirmId: a.id, summary: terms,
                        run: async (reason) => { await revokePricingAgreement(a.id, { reason, confirmation: String(a.id) }); toast({ title: "Agreement revoked" }); await refresh(); },
                      })}>Revoke</Button>}
                    </div>
                  </div>
                  <div className="mt-2 text-sm space-y-1">{terms}<p className="text-xs text-muted-foreground">Reason: {a.reason} · created {fmtDate(a.createdAt)}</p></div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Subscriptions */}
      <Card title="Subscriptions" sub="Recorded workspace subscription state. No invoices exist in this phase.">
        {s.subscriptions.length === 0 ? <p className="text-sm text-muted-foreground">No subscriptions recorded.</p> : (
          <div className="overflow-x-auto -m-4">
            <Table>
              <TableHeader><TableRow><TableHead>Workspace</TableHead><TableHead>Plan</TableHead><TableHead>Status</TableHead><TableHead>Agreement</TableHead><TableHead className="text-right">Add-on seats</TableHead><TableHead className="text-right">Add-on tenants</TableHead></TableRow></TableHeader>
              <TableBody>
                {s.subscriptions.map((r) => (
                  <TableRow key={r.workspaceId}>
                    <TableCell><p className="font-medium text-sm">{r.workspaceName}</p><p className="text-xs text-muted-foreground">{r.ownerEmail}</p></TableCell>
                    <TableCell className="text-sm">{planLabel(r.planId)}</TableCell><TableCell><StateBadge v={r.status} /></TableCell>
                    <TableCell className="font-mono text-xs">{r.agreementId ? `#${r.agreementId}` : "—"}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.additionalSeats}</TableCell><TableCell className="text-right tabular-nums">{r.additionalTenants}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Audit */}
      <Card title="Billing history" sub="Every billing change with actor and reason.">
        {s.audit.length === 0 ? <p className="text-sm text-muted-foreground">No billing activity yet.</p> : (
          <ol className="space-y-2">
            {s.audit.map((e) => (
              <li key={e.id} className="rounded-lg border border-border p-3 text-sm">
                <div className="flex flex-wrap justify-between gap-2"><span className="font-mono text-xs">{e.action}</span><span className="text-xs text-muted-foreground">{fmtDate(e.createdAt)}</span></div>
                <p className="text-xs text-muted-foreground mt-1">{e.actorName ?? "System"} · {wsName(e.workspaceId)}</p>
                <p className="mt-1">{e.reason}</p>
                {(e.before != null || e.after != null) && (
                  <details className="mt-1 text-xs"><summary className="cursor-pointer text-muted-foreground">Before / after</summary>
                    <pre className="mt-1 overflow-x-auto rounded bg-muted p-2 text-[11px]">{JSON.stringify({ before: e.before, after: e.after }, null, 2)}</pre></details>
                )}
              </li>
            ))}
          </ol>
        )}
      </Card>

      <Dialog open={!!inspect} onOpenChange={(o) => !o && setInspect(null)}>
        <DialogContent className="max-w-lg">
          {inspect && (<>
            <DialogHeader><DialogTitle>Version #{inspect.id} · {planLabel(inspect.planId)} rev {inspect.revision}</DialogTitle>
              <DialogDescription>Immutable record. State {inspect.state}, Stripe sync {inspect.syncStatus}.</DialogDescription></DialogHeader>
            <PricingTerms p={inspect.pricing} plan={inspect.planId} />
            {pricingErrors(inspect.planId, inspect.pricing).length > 0 && <ul className="text-xs text-amber-800 list-disc pl-5">{pricingErrors(inspect.planId, inspect.pricing).map((x) => <li key={x}>{x}</li>)}</ul>}
          </>)}
        </DialogContent>
      </Dialog>
      {versionFor && <VersionDialog open plan={versionFor.plan} base={versionFor.base} onClose={() => setVersionFor(null)} onSaved={() => { toast({ title: "Draft version saved" }); refresh(); }} />}
      <AgreementDialog open={agreementOpen} summary={s} onClose={() => setAgreementOpen(false)} onSaved={() => { toast({ title: "Draft agreement saved" }); refresh(); }} />
      <ConfirmDialog spec={publishSpec ?? confirm} onClose={() => { setPublishTarget(null); setConfirm(null); }} />
    </div>
  );
}
