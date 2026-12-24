import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useClerk } from "@clerk/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, Building2, Users, PlugZap, ListChecks, ScrollText, SlidersHorizontal, LayoutGrid,
  Search, AlertTriangle, RefreshCw, ChevronLeft, ChevronRight, LifeBuoy, X, ShieldCheck, Eye, Handshake, Tag, Mail,
  PanelLeftClose, PanelLeftOpen, Menu, LogOut, CreditCard, ChevronDown, Info, ArrowRight, Sparkles,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { clearAuthSessionMarker, useAuth } from "@/contexts/AuthContext";
import { paGet, paSend, qs, errorText, fmtDate, PlatformApiError, type ListEnvelope } from "@/lib/platformAdmin";
import clsx from "clsx";
import BillingAdminPanel from "@/components/billing/BillingAdminPanel";
import SalesPartnershipsPanel from "@/components/platform/SalesPartnershipsPanel";
import { confirmDiscardUnsaved } from "@/lib/unsavedChanges";
import PromotionalCampaignsPanel from "@/components/platform/PromotionalCampaignsPanel";
import NotificationsAdminPanel from "@/components/platform/NotificationsAdminPanel";
import {
  customerBillingRequest,
  getBillingSummary,
  FOUNDING_DISCOUNT_PERCENT,
  FOUNDING_DURATION_MONTHS,
  FOUNDING_MAX_QUALIFYING_ORGS,
  type BillingSummary,
} from "@/lib/billing";

/* ---------- types ---------- */
type Overview = Record<string, number | unknown> & { definitions?: Record<string, string> };
interface WorkspaceRow {
  id: number; name: string; owner_user_id: number | null; owner_name: string | null; owner_email: string | null;
  created_at: string; updated_at: string; status: string; onboarding_status: string; onboarding_step: number; tenant_count: number;
  user_count: number; tenant_connections: number; failed_connections: number; connection_health: string;
  has_app_key: boolean; service_titan_scopes_acknowledged: boolean;
}
interface WorkspaceDetail {
  workspace: WorkspaceRow;
  members: { id: number; name: string; email: string; role: string; membership_role: string; app_status: string }[];
  tenants: Record<string, unknown>[];
  drafts: { id: number; position: number; name: string; tenant_id: string; zip_code: string; has_client_id: boolean; has_client_secret: boolean; connection_status: string; tax_status: string; tax_rate_source: string; updated_at: string }[];
  audits: AuditRow[];
  onboarding: { step: number; name: string; complete: boolean }[];
  validationErrors: string[];
}
interface UserRow {
  is_platform_owner?: boolean; has_clerk_identity?: boolean;
  id: number; name: string; email: string; created_at: string; last_login_at: string | null; platform_role: string;
  app_status: string; role: string; auth_provider: string; memberships: { workspaceId: number; name: string; role: string }[];
}
interface UserDetail {
  user: UserRow; memberships: Record<string, unknown>[]; tenantAccess: Record<string, unknown>[];
  accountEvents: Record<string, unknown>[]; note?: string | null;
}
interface ConnectionRow {
  id: number; name: string; tenant_id: string; workspace_id: number; workspace_name: string; zip_code: string;
  is_active: boolean; tax_rate_source: string; tax_status: string; tax_last_verified_at: string | null;
  has_client_id: boolean; has_client_secret: boolean; has_app_key: boolean; connection_status: string;
  last_test_at: string | null; last_success_at: string | null;
}
interface AuditRow {
  id: number; actor_user_id: number | null; actor_name: string | null; action: string; workspace_id: number | null;
  target_user_id: number | null; reason: string | null; outcome: string; details: unknown; created_at: string;
}
interface SupportSession { id: string; workspace_id: number; workspace_name: string; reason: string; expires_at: string }
interface QuoteRow { id: number; title: string; customer_name: string; tenant_id: string; calculated_price: number | string; created_at: string }

type SectionId =
  | "overview"
  | "workspaces"
  | "users"
  | "connections"
  | "onboarding"
  | "billing"
  | "sales"
  | "promotions"
  | "notifications"
  | "audit"
  | "settings";

interface NavItem {
  id: SectionId;
  label: string;
  icon: typeof LayoutGrid;
}

const NAV_GROUPS: readonly { label: string; items: readonly NavItem[] }[] = [
  {
    label: "Operations",
    items: [
      { id: "overview", label: "Overview", icon: LayoutGrid },
      { id: "workspaces", label: "Workspaces", icon: Building2 },
      { id: "users", label: "Users", icon: Users },
      { id: "connections", label: "ServiceTitan Connections", icon: PlugZap },
      { id: "onboarding", label: "Onboarding", icon: ListChecks },
    ],
  },
  {
    label: "Commercial",
    items: [
      { id: "billing", label: "Billing", icon: ShieldCheck },
      { id: "sales", label: "Sales & Waitlist", icon: Handshake },
      { id: "promotions", label: "Promotions", icon: Tag },
    ],
  },
  {
    label: "Communications",
    items: [
      { id: "notifications", label: "Notifications", icon: Mail },
    ],
  },
  {
    label: "Governance",
    items: [
      { id: "audit", label: "Audit Logs", icon: ScrollText },
      { id: "settings", label: "Platform Settings", icon: SlidersHorizontal },
    ],
  },
];

const SECTIONS: readonly NavItem[] = NAV_GROUPS.flatMap((g) => [...g.items]);
const SIDEBAR_STORAGE_KEY = "pbc.platformAdmin.sidebarCollapsed";

/* ---------- small primitives ---------- */
function ErrorPanel({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const reauth = error instanceof PlatformApiError && error.code === "reauthentication_required";
  return (
    <div className="rounded-xl border border-red-200 bg-red-50 p-4 flex items-start gap-3 text-sm text-red-900" data-testid="error-panel">
      <AlertTriangle size={18} className="shrink-0 mt-0.5" />
      <div className="flex-1">
        <p className="font-medium">{reauth ? "Recent sign-in required" : "Request failed"}</p>
        <p className="text-red-800/90">{errorText(error)}</p>
      </div>
      {onRetry && <Button size="sm" variant="outline" onClick={onRetry} data-testid="button-retry">Retry</Button>}
    </div>
  );
}

function Tone({ value }: { value: string | null | undefined }) {
  const v = (value ?? "unknown").toLowerCase();
  const good = ["active", "complete", "success", "connected", "healthy", "ok", "verified"].includes(v);
  const bad = ["suspended", "failure", "failed", "error", "disconnected"].includes(v);
  return (
    <span className={clsx(
      "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium border whitespace-nowrap",
      good && "bg-emerald-50 text-emerald-800 border-emerald-200",
      bad && "bg-red-50 text-red-800 border-red-200",
      !good && !bad && "bg-amber-50 text-amber-900 border-amber-200",
    )}>
      <span className={clsx("h-1.5 w-1.5 rounded-full", good ? "bg-emerald-500" : bad ? "bg-red-500" : "bg-amber-500")} />
      {v.replace(/_/g, " ")}
    </span>
  );
}

function YesNo({ v }: { v: boolean }) {
  return <span className={clsx("text-xs font-medium", v ? "text-emerald-700" : "text-muted-foreground")}>{v ? "Set" : "Missing"}</span>;
}

function TableSkeleton() {
  return <div className="space-y-2 p-4">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-9 w-full" />)}</div>;
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="py-14 text-center">
      <div className="mx-auto mb-3 h-10 w-10 rounded-full border-2 border-dashed border-border" />
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  );
}

function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  return (
    <div className="flex items-center justify-between px-4 py-3 border-t border-border text-xs text-muted-foreground">
      <span data-testid="text-total">{total.toLocaleString()} total</span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" className="h-7 w-7 p-0" disabled={page <= 1} onClick={() => onPage(page - 1)} data-testid="button-prev-page"><ChevronLeft size={14} /></Button>
        <span className="font-mono">{page} / {pages}</span>
        <Button size="sm" variant="ghost" className="h-7 w-7 p-0" disabled={page >= pages} onClick={() => onPage(page + 1)} data-testid="button-next-page"><ChevronRight size={14} /></Button>
      </div>
    </div>
  );
}

function Toolbar({ search, setSearch, status, setStatus, options, children }: {
  search: string; setSearch: (s: string) => void; status: string; setStatus: (s: string) => void;
  options: { value: string; label: string }[]; children?: ReactNode;
}) {
  const [draft, setDraft] = useState(search);
  useEffect(() => {
    const t = setTimeout(() => setSearch(draft.trim()), 350);
    return () => clearTimeout(t);
  }, [draft, setSearch]);
  return (
    <div className="flex flex-col sm:flex-row gap-2 p-4 border-b border-border">
      <div className="relative flex-1">
        <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Search" className="pl-9" data-testid="input-search" />
      </div>
      <Select value={status || "all"} onValueChange={(v) => setStatus(v === "all" ? "" : v)}>
        <SelectTrigger className="sm:w-44" data-testid="select-status"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All statuses</SelectItem>
          {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
        </SelectContent>
      </Select>
      {children}
    </div>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx("rounded-2xl border border-border bg-card shadow-sm overflow-hidden", className)}>{children}</div>;
}

function SectionTitle({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="mb-5">
      <h2 className="text-xl font-display font-bold tracking-tight">{title}</h2>
      <p className="text-sm text-muted-foreground mt-0.5">{sub}</p>
    </div>
  );
}

function useList<T>(path: string, params: Record<string, string | number | undefined>) {
  const url = `${path}${qs(params)}`;
  return useQuery<ListEnvelope<T>>({ queryKey: ["platform-admin", url], queryFn: () => paGet(url), refetchOnWindowFocus: false });
}

function GenericRows({ rows, empty }: { rows: Record<string, unknown>[]; empty: string }) {
  if (!rows?.length) return <p className="text-sm text-muted-foreground py-3">{empty}</p>;
  const cols = Object.keys(rows[0]).filter((k) => !/secret|token|password/i.test(k));
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <Table>
        <TableHeader><TableRow>{cols.map((c) => <TableHead key={c} className="text-xs whitespace-nowrap">{c.replace(/_/g, " ")}</TableHead>)}</TableRow></TableHeader>
        <TableBody>
          {rows.map((r, i) => (
            <TableRow key={i}>
              {cols.map((c) => {
                const v = r[c];
                const s = v === null || v === undefined ? "—" : typeof v === "object" ? JSON.stringify(v) : typeof v === "boolean" ? (v ? "yes" : "no") : /_at$|At$/.test(c) ? fmtDate(String(v)) : String(v);
                return <TableCell key={c} className="text-xs max-w-[260px] truncate" title={s}>{s}</TableCell>;
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/* ---------- confirmation dialog ---------- */
interface ConfirmSpec {
  title: string;
  description: ReactNode;
  confirmId?: number;
  destructive?: boolean;
  actionLabel: string;
  extra?: (set: (k: string, v: string) => void, vals: Record<string, string>) => ReactNode;
  validate?: (vals: Record<string, string>) => string | null;
  run: (reason: string, vals: Record<string, string>) => Promise<void>;
}

function ConfirmDialog({ spec, onClose }: { spec: ConfirmSpec | null; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { setReason(""); setTyped(""); setVals({}); setErr(null); setBusy(false); }, [spec]);
  if (!spec) return null;
  const set = (k: string, v: string) => setVals((p) => ({ ...p, [k]: v }));
  const extraErr = spec.validate?.(vals) ?? null;
  const ok = reason.trim().length >= 10 && (spec.confirmId === undefined || typed === String(spec.confirmId)) && !extraErr;
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      await spec.run(reason.trim(), vals);
      setVals({});
      onClose();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) { setVals({}); onClose(); } }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{spec.title}</DialogTitle>
          <DialogDescription asChild><div className="text-sm text-muted-foreground">{spec.description}</div></DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {spec.extra?.(set, vals)}
          <div className="space-y-1.5">
            <Label>Reason (recorded in the audit log)</Label>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="At least 10 characters" data-testid="input-reason" />
            <p className={clsx("text-xs", reason.trim().length >= 10 ? "text-emerald-700" : "text-muted-foreground")}>{reason.trim().length}/10 minimum</p>
          </div>
          {spec.confirmId !== undefined && (
            <div className="space-y-1.5">
              <Label>Type <span className="font-mono font-bold">{spec.confirmId}</span> to confirm</Label>
              <Input value={typed} onChange={(e) => setTyped(e.target.value)} className="font-mono" data-testid="input-confirmation" />
            </div>
          )}
          {extraErr && <p className="text-xs text-red-700">{extraErr}</p>}
          {err ? <ErrorPanel error={err} /> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => { setVals({}); onClose(); }} disabled={busy} data-testid="button-cancel-confirm">Cancel</Button>
          <Button variant={spec.destructive ? "destructive" : "default"} disabled={!ok || busy} onClick={submit} data-testid="button-submit-confirm">
            {busy ? "Working..." : spec.actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------- overview ---------- */
interface PromotionsOverviewResponse {
  environmentLabel: string;
  foundingStatus?: {
    provisioned: boolean;
    lifecycleState: string | null;
    plannedMaxQualifyingOrgs: number;
    persistedMaxQualifyingOrgs: number | null;
    remainingCapacity: number | null;
    effectivePublicWaitlistOpen?: boolean;
  };
  analytics: {
    totalWaitlistInquiries: number;
    qualifiedOrganizations: number;
    invitedOrganizations: number;
    pendingReservations: number;
    redeemedMemberships: number;
    maxQualifyingOrgs: number;
    remainingCapacity: number | null;
  };
}

const ATTENTION_METRICS: readonly {
  key: "workspaces_pending_setup" | "failed_connections" | "pending_configurations";
  label: string;
  severity: "pending" | "error";
  fallbackHint: string;
}[] = [
  {
    key: "workspaces_pending_setup",
    label: "Workspaces pending setup",
    severity: "pending",
    fallbackHint: "Workspaces with incomplete onboarding steps.",
  },
  {
    key: "failed_connections",
    label: "Failed ServiceTitan connections",
    severity: "error",
    fallbackHint: "Tenants whose latest ServiceTitan check failed.",
  },
  {
    key: "pending_configurations",
    label: "Pending configurations",
    severity: "pending",
    fallbackHint: "Draft or incomplete tenant configurations awaiting setup.",
  },
];

const OPERATION_GROUPS: readonly {
  id: "workspaces" | "people" | "connections";
  title: string;
  note: string;
  icon: typeof Building2;
  metrics: readonly { key: string; label: string; fallbackHint: string }[];
}[] = [
  {
    id: "workspaces",
    title: "Workspaces",
    note: "Active workspace status is independent of paid subscription billing.",
    icon: Building2,
    metrics: [
      { key: "total_workspaces", label: "Total workspaces", fallbackHint: "All provisioned workspaces on the platform." },
      { key: "active_workspaces", label: "Active workspaces", fallbackHint: "Workspaces not suspended (not necessarily paying)." },
    ],
  },
  {
    id: "people",
    title: "People",
    note: "Active users reflects account status, not currently online sessions.",
    icon: Users,
    metrics: [
      { key: "total_users", label: "Total users", fallbackHint: "All registered user accounts." },
      { key: "active_users", label: "Active users", fallbackHint: "Accounts with active status (not online count)." },
    ],
  },
  {
    id: "connections",
    title: "ServiceTitan Connections",
    note: "Registered ServiceTitan tenants and verified healthy connections.",
    icon: PlugZap,
    metrics: [
      { key: "registered_tenants", label: "Registered tenants", fallbackHint: "Total configured ServiceTitan tenant records." },
      { key: "connected_tenants", label: "Connected tenants", fallbackHint: "Tenants with a verified healthy connection." },
    ],
  },
];

function MetricInfoTip({ text }: { text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground/75 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue-600 shrink-0"
          aria-label={text}
        >
          <Info size={12} aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs text-xs leading-snug">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

function LaunchFlagBadge({
  enabled,
  enabledLabel = "Enabled",
  disabledLabel = "Disabled",
}: {
  enabled: boolean;
  enabledLabel?: string;
  disabledLabel?: string;
}) {
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        enabled
          ? "border-emerald-200 bg-emerald-50 text-emerald-800"
          : "border-slate-200 bg-slate-100 text-slate-700",
      )}
    >
      <span className={clsx("h-1.5 w-1.5 rounded-full", enabled ? "bg-emerald-500" : "bg-slate-400")} />
      {enabled ? enabledLabel : disabledLabel}
    </span>
  );
}

function OverviewSection({ onNavigate }: { onNavigate: (section: SectionId) => void }) {
  const q = useQuery<Overview>({
    queryKey: ["platform-admin", "/overview"],
    queryFn: () => paGet("/overview"),
    refetchOnWindowFocus: false,
  });
  const billingQ = useQuery<BillingSummary>({
    queryKey: ["platform-admin", "billing"],
    queryFn: getBillingSummary,
    refetchOnWindowFocus: false,
  });
  const promotionsQ = useQuery<PromotionsOverviewResponse>({
    queryKey: ["platform-admin", "promotions"],
    queryFn: () => paGet("/promotions"),
    refetchOnWindowFocus: false,
  });

  if (q.error) return <ErrorPanel error={q.error} onRetry={() => q.refetch()} />;

  const defs = q.data?.definitions ?? {};
  const launch = billingQ.data?.launch;
  const promoAnalytics = promotionsQ.data?.analytics;
  const foundingProvisioned = promotionsQ.data?.foundingStatus?.provisioned ?? false;
  const plannedFoundingMax =
    promotionsQ.data?.foundingStatus?.plannedMaxQualifyingOrgs ?? FOUNDING_MAX_QUALIFYING_ORGS;
  const persistedFoundingMax = promotionsQ.data?.foundingStatus?.persistedMaxQualifyingOrgs ?? null;

  const commercialFlags: readonly {
    id: string;
    label: string;
    enabled: boolean | undefined;
    enabledLabel?: string;
    disabledLabel?: string;
  }[] = [
    {
      id: "public_waitlist",
      label: "Public waitlist",
      enabled: launch?.publicWaitlistOpen,
      // The switch can be on while missing readiness or campaign eligibility keeps the public channel closed.
      enabledLabel: promotionsQ.data?.foundingStatus?.effectivePublicWaitlistOpen === false
        ? "Switch on, not accepting"
        : "Open",
      disabledLabel: "Closed",
    },
    {
      id: "public_registration",
      label: "Public registration",
      enabled: launch?.publicRegistrationOpen,
      enabledLabel: "Open",
      disabledLabel: "Closed",
    },
    {
      id: "customer_checkout",
      label: "Customer checkout",
      enabled: launch?.customerCheckoutEnabled,
    },
    {
      id: "live_billing",
      label: "Live billing",
      enabled: launch?.liveBillingEnabled,
    },
    {
      id: "production_enforcement",
      label: "Production enforcement",
      enabled: launch?.productionEnforcementEnabled,
    },
  ];

  const foundingMetrics: readonly {
    id: string;
    label: string;
    value: number | string | null | undefined;
    sub?: string;
  }[] = [
    {
      id: "waitlist",
      label: "Waitlist requests",
      value: promoAnalytics?.totalWaitlistInquiries,
      sub: "Total submissions",
    },
    {
      id: "qualified",
      label: "Qualified prospects",
      value: promoAnalytics?.qualifiedOrganizations,
      sub: "Reviewed & qualified",
    },
    {
      id: "reserved",
      label: "Allocations reserved",
      value: promoAnalytics?.pendingReservations,
      sub: "Active holds",
    },
    {
      id: "redeemed",
      label: "Allocations redeemed",
      value: promoAnalytics?.redeemedMemberships,
      sub: "Verified paid",
    },
    {
      id: "remaining",
      label: foundingProvisioned ? "Remaining capacity" : "Available capacity",
      value: foundingProvisioned ? promoAnalytics?.remainingCapacity : "Not provisioned",
      sub: foundingProvisioned
        ? `of ${persistedFoundingMax ?? FOUNDING_MAX_QUALIFYING_ORGS} max`
        : `Planned cap: ${plannedFoundingMax} orgs`,
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-lg font-display font-bold tracking-tight text-foreground">Overview</h2>
          <p className="text-xs text-muted-foreground">
            Live operational health, platform counts, and commercial launch readiness.
          </p>
        </div>
      </div>

      {/* A. Items Requiring Attention */}
      <section aria-labelledby="overview-attention-heading" data-testid="overview-group-attention" className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 id="overview-attention-heading" className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Items Requiring Attention
          </h3>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {ATTENTION_METRICS.map((m) => {
            const v = q.data?.[m.key];
            const numeric = typeof v === "number" ? v : null;
            const isNonZero = numeric !== null && numeric > 0;
            const isError = isNonZero && m.severity === "error";
            const isPending = isNonZero && m.severity === "pending";
            const hint = defs[m.key] || m.fallbackHint;
            return (
              <div
                key={m.key}
                className={clsx(
                  "rounded-xl border px-4 py-3 shadow-sm h-full flex flex-col justify-between transition-colors",
                  isError
                    ? "border-red-300 bg-red-50/70"
                    : isPending
                      ? "border-amber-300 bg-amber-50/70"
                      : "border-border bg-card",
                )}
                data-testid={`metric-${m.key}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span
                    className={clsx(
                      "text-xs font-medium",
                      isError ? "text-red-900" : isPending ? "text-amber-950" : "text-muted-foreground",
                    )}
                  >
                    {m.label}
                  </span>
                  <MetricInfoTip text={hint} />
                </div>
                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                  {q.isLoading ? (
                    <Skeleton className="h-7 w-12" />
                  ) : (
                    <p
                      className={clsx(
                        "text-2xl font-display font-bold tabular-nums leading-none",
                        isError ? "text-red-800" : isPending ? "text-amber-900" : "text-foreground",
                      )}
                    >
                      {numeric !== null ? numeric.toLocaleString() : "—"}
                    </p>
                  )}
                  <span
                    className={clsx(
                      "text-[11px] font-medium truncate",
                      isError ? "text-red-700" : isPending ? "text-amber-800" : "text-muted-foreground",
                    )}
                  >
                    {numeric === 0 ? "Clear" : isError ? "Action needed" : isPending ? "Pending review" : ""}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground mt-1.5 leading-snug line-clamp-1" title={hint}>
                  {hint}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      {/* B. Platform Operations */}
      <section aria-labelledby="overview-operations-heading" className="space-y-2">
        <h3 id="overview-operations-heading" className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Platform Operations
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {OPERATION_GROUPS.map((group) => {
            const Icon = group.icon;
            return (
              <div
                key={group.id}
                className="rounded-xl border border-border bg-card p-4 shadow-sm h-full flex flex-col justify-between gap-3"
                data-testid={`overview-group-${group.id}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h4 className="text-sm font-semibold tracking-tight text-foreground flex items-center gap-1.5">
                      <Icon size={15} className="text-blue-700 shrink-0" aria-hidden="true" />
                      <span>{group.title}</span>
                    </h4>
                    <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">{group.note}</p>
                  </div>
                </div>
                <div className="grid grid-cols-2 divide-x divide-border pt-1">
                  {group.metrics.map((m, idx) => {
                    const v = q.data?.[m.key];
                    const hint = defs[m.key] || m.fallbackHint;
                    return (
                      <div
                        key={m.key}
                        className={clsx("min-w-0", idx === 0 ? "pr-3" : "pl-3")}
                        data-testid={`metric-${m.key}`}
                      >
                        <div className="flex items-center gap-1">
                          <span className="text-xs font-medium text-muted-foreground truncate">{m.label}</span>
                          <MetricInfoTip text={hint} />
                        </div>
                        {q.isLoading ? (
                          <Skeleton className="h-7 w-14 mt-1.5" />
                        ) : (
                          <p className="text-2xl font-display font-bold tabular-nums text-foreground mt-1 leading-none">
                            {typeof v === "number" ? v.toLocaleString() : "—"}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {/* Commercial Readiness */}
          <div
            className="rounded-xl border border-border bg-card p-4 shadow-sm h-full flex flex-col justify-between gap-3"
            data-testid="overview-group-commercial"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h4 className="text-sm font-semibold tracking-tight text-foreground flex items-center gap-1.5">
                  <ShieldCheck size={15} className="text-blue-700 shrink-0" aria-hidden="true" />
                  <span>Commercial Readiness</span>
                </h4>
                <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                  Authoritative commercial launch flags from billing configuration.
                </p>
              </div>
              {billingQ.data && (
                <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                  <span
                    className={clsx(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider",
                      billingQ.data.pricingMode === "live"
                        ? "border-blue-200 bg-blue-50 text-blue-800"
                        : "border-slate-200 bg-slate-100 text-slate-700",
                    )}
                    data-testid="commercial-env-badge"
                  >
                    {billingQ.data.pricingMode === "live" ? "Production" : "Development"}
                  </span>
                  <span
                    className={clsx(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider",
                      launch?.liveBillingEnabled
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-slate-200 bg-slate-100 text-slate-600",
                    )}
                    data-testid="commercial-billing-badge"
                  >
                    {launch?.liveBillingEnabled ? "Billing Active" : "Billing Inactive"}
                  </span>
                </div>
              )}
            </div>

            {billingQ.error ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                <span>Unable to load commercial flags.</span>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => billingQ.refetch()}>
                  Retry
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 2xl:grid-cols-2 gap-x-5 gap-y-1.5 pt-1">
                {commercialFlags.map((flag) => (
                  <div
                    key={flag.id}
                    className="flex items-center justify-between gap-3 min-w-0"
                    data-testid={`commercial-flag-${flag.id}`}
                  >
                    <span className="text-xs text-muted-foreground leading-snug">{flag.label}</span>
                    {billingQ.isLoading || flag.enabled === undefined ? (
                      <Skeleton className="h-5 w-16 rounded-full shrink-0" />
                    ) : (
                      <LaunchFlagBadge
                        enabled={flag.enabled}
                        enabledLabel={flag.enabledLabel}
                        disabledLabel={flag.disabledLabel}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* C. Founding Customer Program */}
      <section
        aria-labelledby="overview-founding-heading"
        className="rounded-xl border border-blue-200/80 bg-card p-4 shadow-sm space-y-3"
        data-testid="overview-founding-program"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-border">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="overview-founding-heading" className="text-sm font-semibold tracking-tight text-foreground flex items-center gap-1.5">
                <Sparkles size={15} className="text-blue-700 shrink-0" aria-hidden="true" />
                <span>Founding Customer Program</span>
              </h3>
              {!promotionsQ.isLoading && !promotionsQ.error && (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                    foundingProvisioned
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                      : "border-amber-200 bg-amber-50 text-amber-900"
                  }`}
                  data-testid="overview-founding-provisioned-badge"
                >
                  {foundingProvisioned ? "Provisioned" : "Not Provisioned"}
                </span>
              )}
              <div className="flex flex-wrap items-center gap-1.5" data-testid="founding-program-terms">
                <span className="inline-flex items-center rounded-md bg-slate-900 px-2 py-0.5 text-[11px] font-semibold text-white tabular-nums">
                  {foundingProvisioned ? "" : "Planned: "}
                  {FOUNDING_MAX_QUALIFYING_ORGS} max organizations
                </span>
                <span className="inline-flex items-center rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 text-[11px] font-semibold text-blue-800 tabular-nums">
                  {FOUNDING_DISCOUNT_PERCENT}% discount
                </span>
                <span className="inline-flex items-center rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 text-[11px] font-semibold text-blue-800 tabular-nums">
                  {FOUNDING_DURATION_MONTHS} months
                </span>
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug">
              Waitlist requests do not reserve promotional capacity or grant approved Founding Customer status.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 self-start sm:self-center shrink-0">
            {!promotionsQ.isLoading && !foundingProvisioned && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onNavigate("promotions")}
                className="gap-1.5 h-8 text-xs border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100"
                data-testid="button-go-provision-founding"
              >
                <Tag size={13} aria-hidden="true" />
                <span>Provision Campaign</span>
                <ArrowRight size={13} aria-hidden="true" />
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={() => onNavigate("sales")}
              className="bg-blue-700 hover:bg-blue-800 text-white gap-1.5 h-8 text-xs"
              data-testid="button-manage-sales-waitlist"
            >
              <Handshake size={14} aria-hidden="true" />
              <span>Manage Sales &amp; Waitlist</span>
              <ArrowRight size={13} aria-hidden="true" />
            </Button>
          </div>
        </div>

        {promotionsQ.error ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            <span>Unable to load Founding Customer metrics.</span>
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => promotionsQ.refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {foundingMetrics.map((fm) => (
              <div key={fm.id} className="min-w-0" data-testid={`metric-founding-${fm.id}`}>
                <p className="text-xs font-medium text-muted-foreground truncate">{fm.label}</p>
                {promotionsQ.isLoading ? (
                  <Skeleton className="h-7 w-12 mt-1" />
                ) : typeof fm.value === "number" ? (
                  <p className="text-2xl font-display font-bold tabular-nums text-foreground mt-1 leading-none">
                    {fm.value.toLocaleString()}
                  </p>
                ) : typeof fm.value === "string" ? (
                  <p className="text-sm font-semibold text-amber-900 mt-2 leading-none">
                    {fm.value}
                  </p>
                ) : (
                  <p className="text-2xl font-display font-bold tabular-nums text-foreground mt-1 leading-none">—</p>
                )}
                {fm.sub && <p className="text-[11px] text-muted-foreground mt-1 truncate">{fm.sub}</p>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/* ---------- workspaces ---------- */
function WorkspacesSection({ onOpen, onboardingMode }: { onOpen: (id: number) => void; onboardingMode?: boolean }) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [onb, setOnb] = useState("");
  useEffect(() => setPage(1), [search, status, onb]);
  const q = useList<WorkspaceRow>("/workspaces", { search, status, page, onboarding: onboardingMode ? onb : "" });
  const items = q.data?.items ?? [];
  return (
    <div>
      <SectionTitle
        title={onboardingMode ? "Onboarding" : "Workspaces"}
        sub={onboardingMode ? "Setup progress per workspace. Open a workspace for its step checklist and validation errors." : "Every customer workspace, its owner, and connection health."}
      />
      <Panel>
        <Toolbar search={search} setSearch={setSearch} status={status} setStatus={setStatus}
          options={[{ value: "active", label: "Active" }, { value: "suspended", label: "Suspended" }]}>
          {onboardingMode && (
            <Select value={onb || "all"} onValueChange={(v) => setOnb(v === "all" ? "" : v)}>
              <SelectTrigger className="sm:w-48" data-testid="select-onboarding"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Any onboarding status</SelectItem>
                <SelectItem value="not_started">Not started</SelectItem>
                <SelectItem value="in_progress">In progress</SelectItem>
                <SelectItem value="complete">Complete</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Toolbar>
        {q.error ? <div className="p-4"><ErrorPanel error={q.error} onRetry={() => q.refetch()} /></div> : q.isLoading ? <TableSkeleton /> : items.length === 0 ? <Empty>No workspaces match these filters.</Empty> : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Workspace</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Onboarding</TableHead>
                  {onboardingMode ? (<><TableHead>App key</TableHead><TableHead>Scopes ack.</TableHead></>) : (<><TableHead className="text-right">Users</TableHead><TableHead className="text-right">Tenants</TableHead><TableHead>Health</TableHead></>)}
                  <TableHead>Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((w) => (
                  <TableRow key={w.id} className="cursor-pointer" onClick={() => onOpen(w.id)} data-testid={`row-workspace-${w.id}`}>
                    <TableCell><p className="font-medium">{w.name}</p><p className="text-xs text-muted-foreground font-mono">#{w.id}</p></TableCell>
                    <TableCell><p className="text-sm">{w.owner_name ?? "—"}</p><p className="text-xs text-muted-foreground">{w.owner_email}</p></TableCell>
                    <TableCell><Tone value={w.status} /></TableCell>
                    <TableCell><Tone value={w.onboarding_status} /><span className="ml-2 text-xs text-muted-foreground">step {w.onboarding_step}</span></TableCell>
                    {onboardingMode ? (<><TableCell><YesNo v={w.has_app_key} /></TableCell><TableCell><YesNo v={w.service_titan_scopes_acknowledged} /></TableCell></>) : (
                      <>
                        <TableCell className="text-right tabular-nums">{w.user_count}</TableCell>
                        <TableCell className="text-right tabular-nums">{w.tenant_connections}/{w.tenant_count}{w.failed_connections > 0 && <span className="text-red-700 ml-1">({w.failed_connections} failed)</span>}</TableCell>
                        <TableCell><Tone value={w.connection_health} /></TableCell>
                      </>
                    )}
                    <TableCell className="text-xs text-muted-foreground whitespace-nowrap">{fmtDate(w.created_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {q.data && <Pager page={q.data.page} pageSize={q.data.pageSize} total={q.data.total} onPage={setPage} />}
      </Panel>
    </div>
  );
}

function WorkspaceSheet({ id, onClose, confirm, support }: { id: number | null; onClose: () => void; confirm: (s: ConfirmSpec) => void; support: SupportSession | null }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useQuery<WorkspaceDetail>({ queryKey: ["platform-admin", `/workspaces/${id}`], queryFn: () => paGet(`/workspaces/${id}`), enabled: id !== null, refetchOnWindowFocus: false });
  const refresh = () => qc.invalidateQueries({ queryKey: ["platform-admin"] });
  const w = q.data?.workspace;
  return (
    <Sheet open={id !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full sm:max-w-2xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle className="font-display">{w?.name ?? "Workspace"}</SheetTitle>
          <SheetDescription>Workspace #{id} — metadata only. No customer content is shown here.</SheetDescription>
        </SheetHeader>
        {q.error ? <div className="mt-4"><ErrorPanel error={q.error} onRetry={() => q.refetch()} /></div> : !q.data || !w ? <TableSkeleton /> : (
          <div className="space-y-6 mt-5">
            <div className="flex flex-wrap gap-2">
              <Tone value={w.status} /><Tone value={w.onboarding_status} /><Tone value={w.connection_health} />
            </div>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div><p className="text-xs text-muted-foreground">Owner</p><p>{w.owner_name ?? "—"} <span className="text-muted-foreground">{w.owner_email}</span></p></div>
              <div><p className="text-xs text-muted-foreground">Created</p><p>{fmtDate(w.created_at)}</p></div>
              <div><p className="text-xs text-muted-foreground">Last setup or workspace update</p><p>{fmtDate(w.updated_at)}</p></div>
              <div><p className="text-xs text-muted-foreground">App key</p><YesNo v={w.has_app_key} /></div>
              <div><p className="text-xs text-muted-foreground">Scopes acknowledged</p><YesNo v={w.service_titan_scopes_acknowledged} /></div>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" data-testid="button-rename-workspace" onClick={() => confirm({
                title: "Rename workspace", actionLabel: "Rename", description: `Current name: ${w.name}`,
                extra: (set, vals) => (<div className="space-y-1.5"><Label>New name</Label><Input value={vals.name ?? ""} onChange={(e) => set("name", e.target.value)} data-testid="input-workspace-name" /></div>),
                validate: (v) => (v.name ?? "").trim() ? null : "Enter a new name.",
                run: async (reason, v) => { await paSend("PATCH", `/workspaces/${w.id}`, { name: v.name.trim(), reason }); toast({ title: "Workspace renamed" }); refresh(); },
              })}>Rename</Button>
              <Button size="sm" variant={w.status === "suspended" ? "default" : "destructive"} data-testid="button-toggle-workspace-status" onClick={() => {
                const next = w.status === "suspended" ? "active" : "suspended";
                confirm({
                  title: next === "suspended" ? "Suspend workspace" : "Reactivate workspace", destructive: next === "suspended", confirmId: w.id,
                  actionLabel: next === "suspended" ? "Suspend" : "Reactivate",
                  description: next === "suspended" ? "All members will be blocked from this workspace's calculators, quotes and ServiceTitan tools." : "Members regain access immediately.",
                  run: async (reason) => { await paSend("POST", `/workspaces/${w.id}/status`, { status: next, reason, confirmation: String(w.id) }); toast({ title: `Workspace ${next}` }); refresh(); },
                });
              }}>{w.status === "suspended" ? "Reactivate" : "Suspend"}</Button>
              <Button size="sm" variant="outline" data-testid="button-transfer-workspace" onClick={() => confirm({
                title: "Transfer ownership", confirmId: w.id, actionLabel: "Transfer", destructive: true,
                description: "The new owner must be an existing active account that does not already own a workspace. Each user may own only one workspace.",
                extra: (set, vals) => (<div className="space-y-1.5"><Label>New owner user ID</Label><Input inputMode="numeric" value={vals.owner ?? ""} onChange={(e) => set("owner", e.target.value.replace(/\D/g, ""))} className="font-mono" data-testid="input-new-owner" /></div>),
                validate: (v) => Number(v.owner) > 0 ? null : "Enter a numeric user ID.",
                run: async (reason, v) => { await paSend("POST", `/workspaces/${w.id}/transfer`, { ownerUserId: Number(v.owner), reason, confirmation: String(w.id) }); toast({ title: "Ownership transferred" }); refresh(); },
              })}>Transfer ownership</Button>
              <Button size="sm" variant="secondary" className="gap-1.5" disabled={!!support} data-testid="button-start-support" onClick={() => confirm({
                title: "Start support session", actionLabel: "Start support",
                description: "Opens a time-limited, read-only support session for this workspace. Every content read is audited. Requires a recent sign-in.",
                run: async (reason) => { await paSend("POST", "/support/start", { workspaceId: w.id, reason }); toast({ title: "Support session started" }); qc.invalidateQueries({ queryKey: ["platform-admin", "/support"] }); },
              })}><LifeBuoy size={14} />{support ? "Support session already active" : "Start support"}</Button>
            </div>

            <div>
              <h3 className="text-sm font-semibold mb-2">Onboarding checklist</h3>
              <ol className="space-y-1">
                {q.data.onboarding.map((s) => (
                  <li key={s.step} className="flex items-center gap-2 text-sm">
                    <span className={clsx("h-5 w-5 rounded-full text-[10px] font-bold flex items-center justify-center", s.complete ? "bg-emerald-600 text-white" : "border border-border text-muted-foreground")}>{s.step}</span>
                    <span className={s.complete ? "" : "text-muted-foreground"}>{s.name}</span>
                  </li>
                ))}
              </ol>
              {q.data.validationErrors.length > 0 && (
                <ul className="mt-3 rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900 space-y-1 list-disc pl-6">
                  {q.data.validationErrors.map((e, i) => <li key={i}>{e}</li>)}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-sm font-semibold mb-2">Members ({q.data.members.length})</h3>
              <div className="rounded-lg border border-border divide-y divide-border">
                {q.data.members.map((m) => (
                  <div key={m.id} className="flex items-center justify-between p-3 text-sm">
                    <div><p className="font-medium">{m.name}</p><p className="text-xs text-muted-foreground">{m.email} · #{m.id}</p></div>
                    <div className="flex gap-2 items-center"><Badge variant="outline" className="capitalize">{m.membership_role}</Badge><Badge variant="secondary" className="capitalize">{m.role}</Badge><Tone value={m.app_status} /></div>
                  </div>
                ))}
                {q.data.members.length === 0 && <p className="p-3 text-sm text-muted-foreground">No members.</p>}
              </div>
            </div>

            <div>
              <h3 className="text-sm font-semibold mb-2">Tenants</h3>
              <GenericRows rows={q.data.tenants} empty="No tenants registered." />
            </div>

            <div>
              <h3 className="text-sm font-semibold mb-2">Onboarding drafts</h3>
              {q.data.drafts.length === 0 ? <p className="text-sm text-muted-foreground">No drafts.</p> : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <Table>
                    <TableHeader><TableRow><TableHead>#</TableHead><TableHead>Name</TableHead><TableHead>Tenant ID</TableHead><TableHead>ZIP</TableHead><TableHead>Client ID</TableHead><TableHead>Secret</TableHead><TableHead>Connection</TableHead><TableHead>Tax</TableHead><TableHead>Updated</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {q.data.drafts.map((d) => (
                        <TableRow key={d.id}>
                          <TableCell className="text-xs">{d.position}</TableCell><TableCell className="text-xs">{d.name}</TableCell>
                          <TableCell className="text-xs font-mono">{d.tenant_id}</TableCell><TableCell className="text-xs">{d.zip_code}</TableCell>
                          <TableCell><YesNo v={d.has_client_id} /></TableCell><TableCell><YesNo v={d.has_client_secret} /></TableCell>
                          <TableCell><Tone value={d.connection_status} /></TableCell>
                          <TableCell className="text-xs">{d.tax_status} <span className="text-muted-foreground">({d.tax_rate_source})</span></TableCell>
                          <TableCell className="text-xs whitespace-nowrap">{fmtDate(d.updated_at)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>

            <div>
              <h3 className="text-sm font-semibold mb-2">Recent audit entries</h3>
              <AuditList rows={q.data.audits} />
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/* ---------- users ---------- */
function UsersSection({ onOpen }: { onOpen: (id: number) => void }) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [search, status]);
  const q = useList<UserRow>("/users", { search, status, page });
  const items = q.data?.items ?? [];
  return (
    <div>
      <SectionTitle title="Users" sub="Every account on the platform and the workspaces it belongs to." />
      <Panel>
        <Toolbar search={search} setSearch={setSearch} status={status} setStatus={setStatus} options={[{ value: "active", label: "Active" }, { value: "suspended", label: "Suspended" }]} />
        {q.error ? <div className="p-4"><ErrorPanel error={q.error} onRetry={() => q.refetch()} /></div> : q.isLoading ? <TableSkeleton /> : items.length === 0 ? <Empty>No users match these filters.</Empty> : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader><TableRow><TableHead>User</TableHead><TableHead>Status</TableHead><TableHead>Role</TableHead><TableHead>Workspaces</TableHead><TableHead>Last login</TableHead><TableHead>Joined</TableHead></TableRow></TableHeader>
              <TableBody>
                {items.map((u) => (
                  <TableRow key={u.id} className="cursor-pointer" onClick={() => onOpen(u.id)} data-testid={`row-user-${u.id}`}>
                    <TableCell><p className="font-medium flex items-center gap-1.5">{u.name}{u.platform_role === "super_admin" && <ShieldCheck size={14} className="text-primary" />}</p><p className="text-xs text-muted-foreground">{u.email} · #{u.id}</p></TableCell>
                    <TableCell><Tone value={u.app_status} /></TableCell>
                    <TableCell className="text-xs capitalize">{u.role}<span className="text-muted-foreground"> · {u.auth_provider}</span></TableCell>
                    <TableCell className="text-xs">{u.memberships.length === 0 ? <span className="text-muted-foreground">None</span> : u.memberships.map((m) => `${m.name} (${m.role})`).join(", ")}</TableCell>
                    <TableCell className="text-xs whitespace-nowrap">{fmtDate(u.last_login_at)}</TableCell>
                    <TableCell className="text-xs whitespace-nowrap text-muted-foreground">{fmtDate(u.created_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {q.data && <Pager page={q.data.page} pageSize={q.data.pageSize} total={q.data.total} onPage={setPage} />}
      </Panel>
    </div>
  );
}

function UserSheet({ id, onClose, confirm }: { id: number | null; onClose: () => void; confirm: (s: ConfirmSpec) => void }) {
  const { user: currentUser } = useAuth();
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useQuery<UserDetail>({ queryKey: ["platform-admin", `/users/${id}`], queryFn: () => paGet(`/users/${id}`), enabled: id !== null, refetchOnWindowFocus: false });
  const u = q.data?.user;
  return (
    <Sheet open={id !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full sm:max-w-2xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle className="font-display">{u?.name ?? "User"}</SheetTitle>
          <SheetDescription>{u?.email ?? `User #${id}`}</SheetDescription>
        </SheetHeader>
        {q.error ? <div className="mt-4"><ErrorPanel error={q.error} onRetry={() => q.refetch()} /></div> : !q.data || !u ? <TableSkeleton /> : (
          <div className="space-y-6 mt-5">
            <div className="flex flex-wrap gap-2 items-center">
              <Tone value={u.app_status} />
              <Badge variant="secondary" className="capitalize">{u.role}</Badge>
              {u.platform_role === "super_admin" && <Badge className="gap-1"><ShieldCheck size={12} />Super admin</Badge>}
              <span className="text-xs text-muted-foreground">via {u.auth_provider} · last login {fmtDate(u.last_login_at)}</span>
            </div>
            {u.is_platform_owner && (
              <p className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
                Original platform owner. Only this account can grant or revoke additional Platform Administrator access.
              </p>
            )}
            {currentUser?.isPlatformOwner && !u.is_platform_owner && (
              <div className="space-y-2 rounded-lg border border-border p-3">
                <p className="text-sm font-semibold">Platform Administrator access</p>
                <p className="text-xs text-muted-foreground">
                  This grants platform-wide administration, separate from workspace permissions. Additional administrators cannot grant this role to anyone else.
                </p>
                <Button
                  size="sm"
                  variant={u.platform_role === "super_admin" ? "destructive" : "outline"}
                  disabled={u.platform_role !== "super_admin" && (!u.has_clerk_identity || u.app_status !== "active")}
                  data-testid="button-manage-platform-role"
                  onClick={() => {
                    const granting = u.platform_role !== "super_admin";
                    confirm({
                      title: granting ? "Grant Platform Administrator access" : "Revoke Platform Administrator access",
                      actionLabel: granting ? "Grant access" : "Revoke access",
                      confirmId: u.id,
                      destructive: true,
                      description: granting
                        ? `Grant ${u.name} (${u.email}) administration across every workspace. The server will verify their existing sign-in identity. This requires a recent sign-in.`
                        : `Remove platform administration from ${u.name} (${u.email}) and end their support sessions. Their workspace access is not deleted.`,
                      run: async (reason) => {
                        await paSend("POST", `/users/${u.id}/platform-role`, {
                          platformRole: granting ? "super_admin" : "none",
                          reason, confirmation: String(u.id),
                        });
                        toast({ title: granting ? "Administrator access granted" : "Administrator access revoked" });
                        qc.invalidateQueries({ queryKey: ["platform-admin"] });
                      },
                    });
                  }}
                >
                  {u.platform_role === "super_admin" ? "Revoke Platform Administrator" : "Grant Platform Administrator"}
                </Button>
                {u.platform_role !== "super_admin" && (!u.has_clerk_identity || u.app_status !== "active") && (
                  <p className="text-xs text-muted-foreground">An active account with a verified Clerk sign-in is required before granting access.</p>
                )}
              </div>
            )}
            {u.platform_role === "super_admin" ? (
              <p className="text-xs text-muted-foreground">Super administrator accounts cannot be suspended from this console.</p>
            ) : (
              <Button size="sm" variant={u.app_status === "suspended" ? "default" : "destructive"} data-testid="button-toggle-user-status" onClick={() => {
                const next = u.app_status === "suspended" ? "active" : "suspended";
                confirm({
                  title: next === "suspended" ? "Suspend user" : "Reactivate user", confirmId: u.id, destructive: next === "suspended",
                  actionLabel: next === "suspended" ? "Suspend" : "Reactivate",
                  description: next === "suspended" ? `${u.name} will be blocked from the app on their next request.` : `${u.name} regains access.`,
                  run: async (reason) => { await paSend("POST", `/users/${u.id}/status`, { status: next, reason, confirmation: String(u.id) }); toast({ title: `User ${next}` }); qc.invalidateQueries({ queryKey: ["platform-admin"] }); },
                });
              }}>{u.app_status === "suspended" ? "Reactivate" : "Suspend"}</Button>
            )}
            {q.data.note && <p className="text-sm rounded-lg bg-muted p-3">{q.data.note}</p>}
            <div><h3 className="text-sm font-semibold mb-2">Memberships</h3><GenericRows rows={q.data.memberships} empty="No workspace memberships." /></div>
            <div><h3 className="text-sm font-semibold mb-2">Tenant access and permissions</h3><GenericRows rows={q.data.tenantAccess} empty="No tenant access granted." /></div>
            <div><h3 className="text-sm font-semibold mb-2">Account events</h3><GenericRows rows={q.data.accountEvents} empty="No account events recorded." /></div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/* ---------- connections ---------- */
function ConnectionsSection({ confirm }: { confirm: (s: ConfirmSpec) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [search, status]);
  const q = useList<ConnectionRow>("/connections", { search, status, page });
  const items = q.data?.items ?? [];
  const refresh = () => qc.invalidateQueries({ queryKey: ["platform-admin"] });
  return (
    <div>
      <SectionTitle title="ServiceTitan Connections" sub="Credential presence and connection test history. Secrets are never displayed." />
      <Panel>
        <Toolbar search={search} setSearch={setSearch} status={status} setStatus={setStatus}
          options={[{ value: "connected", label: "Connected" }, { value: "failed", label: "Failed" }, { value: "untested", label: "Untested" }, { value: "active", label: "Active" }, { value: "inactive", label: "Inactive" }]} />
        {q.error ? <div className="p-4"><ErrorPanel error={q.error} onRetry={() => q.refetch()} /></div> : q.isLoading ? <TableSkeleton /> : items.length === 0 ? <Empty>No connections match these filters.</Empty> : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader><TableRow><TableHead>Tenant</TableHead><TableHead>Workspace</TableHead><TableHead>Status</TableHead><TableHead>Credentials</TableHead><TableHead>Tax</TableHead><TableHead>Last test / success</TableHead><TableHead /></TableRow></TableHeader>
              <TableBody>
                {items.map((c) => (
                  <TableRow key={c.id} data-testid={`row-connection-${c.id}`}>
                    <TableCell><p className="font-medium">{c.name}</p><p className="text-xs text-muted-foreground font-mono">{c.tenant_id} · ZIP {c.zip_code || "—"}{!c.is_active && " · inactive"}</p></TableCell>
                    <TableCell className="text-xs">{c.workspace_name}<span className="text-muted-foreground"> #{c.workspace_id}</span></TableCell>
                    <TableCell><Tone value={c.connection_status} /></TableCell>
                    <TableCell className="text-xs space-x-2 whitespace-nowrap">ID <YesNo v={c.has_client_id} /> · Secret <YesNo v={c.has_client_secret} /> · Key <YesNo v={c.has_app_key} /></TableCell>
                    <TableCell className="text-xs">{c.tax_status}<p className="text-muted-foreground">{c.tax_rate_source} · {fmtDate(c.tax_last_verified_at)}</p></TableCell>
                    <TableCell className="text-xs whitespace-nowrap">{fmtDate(c.last_test_at)}<p className="text-muted-foreground">{fmtDate(c.last_success_at)}</p></TableCell>
                    <TableCell className="whitespace-nowrap space-x-1">
                      <Button size="sm" variant="outline" data-testid={`button-test-connection-${c.id}`} onClick={() => confirm({
                        title: `Test ${c.name}`, actionLabel: "Run test",
                        description: "Verifies OAuth and Pricebook Categories Read only. It does not prove write access.",
                        run: async (reason) => {
                          const r = await paSend<{ status: string; message: string }>("POST", `/connections/${c.id}/test`, { reason });
                          toast({ title: `Test result: ${r.status}`, description: r.message, variant: r.status === "success" || r.status === "connected" ? "default" : "destructive" });
                          refresh();
                        },
                      })}>Test</Button>
                      <Button size="sm" variant="ghost" data-testid={`button-replace-credentials-${c.id}`} onClick={() => confirm({
                        title: `Replace credentials for ${c.name}`, confirmId: c.id, actionLabel: "Replace", destructive: true,
                        description: "Leave a field empty to keep its current value. A new app key affects every tenant in this workspace and resets their connection checks. Values are sent once and cleared.",
                        extra: (set, vals) => (
                          <div className="grid gap-3">
                            <div className="space-y-1.5"><Label>New client secret</Label><Input type="password" autoComplete="new-password" value={vals.secret ?? ""} onChange={(e) => set("secret", e.target.value)} data-testid="input-client-secret" /></div>
                            <div className="space-y-1.5"><Label>New app key</Label><Input type="password" autoComplete="new-password" value={vals.key ?? ""} onChange={(e) => set("key", e.target.value)} data-testid="input-app-key" /></div>
                          </div>
                        ),
                        validate: (v) => (v.secret || v.key) ? null : "Provide at least one replacement value.",
                        run: async (reason, v) => {
                          const body: Record<string, string> = { reason, confirmation: String(c.id) };
                          if (v.secret) body.clientSecret = v.secret;
                          if (v.key) body.appKey = v.key;
                          await paSend("POST", `/connections/${c.id}/credentials`, body);
                          toast({ title: "Credentials replaced" });
                          refresh();
                        },
                      })}>Replace credentials</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {q.data && <Pager page={q.data.page} pageSize={q.data.pageSize} total={q.data.total} onPage={setPage} />}
      </Panel>
    </div>
  );
}

/* ---------- audit ---------- */
function AuditList({ rows }: { rows: AuditRow[] }) {
  if (!rows.length) return <Empty>No audit entries.</Empty>;
  return (
    <div className="divide-y divide-border">
      {rows.map((a) => (
        <div key={a.id} className="py-3 px-1 grid grid-cols-[auto_1fr] gap-3" data-testid={`row-audit-${a.id}`}>
          <span className={clsx("mt-1.5 h-2 w-2 rounded-full", a.outcome === "success" ? "bg-emerald-500" : "bg-red-500")} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-xs font-semibold">{a.action}</span>
              <span className="text-xs text-muted-foreground">by {a.actor_name ?? `#${a.actor_user_id ?? "system"}`}</span>
              {a.workspace_id !== null && <span className="text-xs text-muted-foreground">· workspace #{a.workspace_id}</span>}
              {a.target_user_id !== null && <span className="text-xs text-muted-foreground">· user #{a.target_user_id}</span>}
              <span className="text-xs text-muted-foreground ml-auto">{fmtDate(a.created_at)}</span>
            </div>
            {a.reason && <p className="text-sm mt-0.5">{a.reason}</p>}
            {a.details != null && <p className="text-xs text-muted-foreground font-mono truncate" title={JSON.stringify(a.details)}>{typeof a.details === "string" ? a.details : JSON.stringify(a.details)}</p>}
          </div>
        </div>
      ))}
    </div>
  );
}

function AuditSection() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [search, status, workspaceId]);
  const q = useList<AuditRow>("/audit", { search, status, page, workspaceId });
  return (
    <div>
      <SectionTitle title="Audit Logs" sub="Every privileged action, with actor, reason and outcome." />
      <Panel>
        <Toolbar search={search} setSearch={setSearch} status={status} setStatus={setStatus} options={[{ value: "success", label: "Success" }, { value: "failure", label: "Failure" }]}>
          <Input value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value.replace(/\D/g, ""))} placeholder="Workspace ID" className="sm:w-36 font-mono" data-testid="input-audit-workspace" />
        </Toolbar>
        <div className="px-4">
          {q.error ? <div className="py-4"><ErrorPanel error={q.error} onRetry={() => q.refetch()} /></div> : q.isLoading ? <TableSkeleton /> : <AuditList rows={q.data?.items ?? []} />}
        </div>
        {q.data && <Pager page={q.data.page} pageSize={q.data.pageSize} total={q.data.total} onPage={setPage} />}
      </Panel>
    </div>
  );
}

/* ---------- settings ---------- */
function SettingsSection({ confirm }: { confirm: (s: ConfirmSpec) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useQuery<{ supportSessionMinutes: number; supportNotice: string }>({ queryKey: ["platform-admin", "/settings"], queryFn: () => paGet("/settings"), refetchOnWindowFocus: false });
  const [minutes, setMinutes] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (q.data) { setMinutes(String(q.data.supportSessionMinutes)); setNotice(q.data.supportNotice); }
  }, [q.data]);
  const m = Number(minutes);
  const valid = Number.isInteger(m) && m >= 1 && m <= 30 && notice.trim().length >= 1 && notice.length <= 250;
  return (
    <div>
      <SectionTitle title="Platform Settings" sub="Controls for support sessions." />
      {q.error ? <ErrorPanel error={q.error} onRetry={() => q.refetch()} /> : q.isLoading ? <TableSkeleton /> : (
        <Panel className="p-6 max-w-xl space-y-5">
          <div className="space-y-1.5">
            <Label>Support session length (minutes, 1–30)</Label>
            <Input type="number" min={1} max={30} value={minutes} onChange={(e) => setMinutes(e.target.value)} className="w-32" data-testid="input-support-minutes" />
          </div>
          <div className="space-y-1.5">
            <Label>Support notice</Label>
            <Textarea value={notice} onChange={(e) => setNotice(e.target.value)} rows={3} maxLength={250} data-testid="input-support-notice" />
            <p className="text-xs text-muted-foreground">{notice.length}/250</p>
          </div>
          <Button disabled={!valid} data-testid="button-save-settings" onClick={() => confirm({
            title: "Save platform settings", actionLabel: "Save",
            description: `Support sessions will last ${m} minute${m === 1 ? "" : "s"}.`,
            run: async (reason) => { await paSend("PATCH", "/settings", { supportSessionMinutes: m, supportNotice: notice.trim(), reason }); toast({ title: "Settings saved" }); qc.invalidateQueries({ queryKey: ["platform-admin", "/settings"] }); },
          })}>Save changes</Button>
        </Panel>
      )}
    </div>
  );
}

/* ---------- support banner ---------- */
function SupportBanner({ session }: { session: SupportSession }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [ending, setEnding] = useState(false);
  const [content, setContent] = useState<ListEnvelope<QuoteRow> | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { setContent(null); setErr(null); }, [session.id]);
  const load = async (page: number) => {
    setLoading(true); setErr(null);
    try { setContent(await paGet<ListEnvelope<QuoteRow>>(`/support/content${qs({ workspaceId: session.workspace_id, page })}`)); }
    catch (e) { setErr(e); } finally { setLoading(false); }
  };
  const end = async () => {
    setEnding(true);
    try { await paSend("POST", "/support/end", {}); setContent(null); qc.invalidateQueries({ queryKey: ["platform-admin", "/support"] }); toast({ title: "Support session ended" }); }
    catch (e) { toast({ title: "Could not end session", description: errorText(e), variant: "destructive" }); }
    finally { setEnding(false); }
  };
  return (
    <div className="rounded-2xl border-2 border-amber-400 bg-amber-50 text-amber-950 overflow-hidden" data-testid="banner-support-active">
      <div className="flex flex-col md:flex-row md:items-center gap-3 p-4">
        <LifeBuoy size={22} className="shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="font-display font-bold">Support mode active — {session.workspace_name} <span className="font-mono text-sm">#{session.workspace_id}</span></p>
          <p className="text-sm">Reason: {session.reason}</p>
          <p className="text-xs mt-0.5">Expires {fmtDate(session.expires_at)}. Read-only. Showing metadata only until you load content; each load is audited.</p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" className="gap-1.5 bg-white/60" onClick={() => load(1)} disabled={loading} data-testid="button-load-support-content"><Eye size={14} />Load saved quotes</Button>
          <Button size="sm" className="gap-1.5 bg-amber-900 hover:bg-amber-950 text-white" onClick={end} disabled={ending} data-testid="button-end-support"><X size={14} />End support</Button>
        </div>
      </div>
      {(content || err || loading) && (
        <div className="bg-white/70 border-t border-amber-300">
          {err ? <div className="p-4"><ErrorPanel error={err} /></div> : loading && !content ? <TableSkeleton /> : content && (
            content.items.length === 0 ? <Empty>No saved quotes in this workspace.</Empty> : (
              <>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader><TableRow><TableHead>Quote</TableHead><TableHead>Customer</TableHead><TableHead>Tenant</TableHead><TableHead className="text-right">Price</TableHead><TableHead>Created</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {content.items.map((r) => (
                        <TableRow key={r.id}>
                          <TableCell className="text-sm">{r.title}</TableCell><TableCell className="text-sm">{r.customer_name || "—"}</TableCell>
                          <TableCell className="text-xs font-mono">{r.tenant_id ?? "—"}</TableCell>
                          <TableCell className="text-right tabular-nums text-sm">{Number.isFinite(Number(r.calculated_price)) ? Number(r.calculated_price).toLocaleString(undefined, { style: "currency", currency: "USD" }) : "—"}</TableCell>
                          <TableCell className="text-xs whitespace-nowrap">{fmtDate(r.created_at)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Pager page={content.page} pageSize={content.pageSize} total={content.total} onPage={load} />
              </>
            )
          )}
        </div>
      )}
    </div>
  );
}

/* ---------- page ---------- */
export default function PlatformAdmin() {
  const { user } = useAuth();
  const { signOut } = useClerk();
  const [section, setSection] = useState<SectionId>("overview");
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [wsId, setWsId] = useState<number | null>(null);
  const [userId, setUserId] = useState<number | null>(null);
  const [spec, setSpec] = useState<ConfirmSpec | null>(null);
  const qc = useQueryClient();
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(collapsed));
    } catch {
      // Ignore storage failures in restricted browser contexts.
    }
  }, [collapsed]);

  const support = useQuery<{ session: SupportSession | null }>({
    queryKey: ["platform-admin", "/support"], queryFn: () => paGet("/support"),
    refetchInterval: 15_000, refetchOnWindowFocus: false, staleTime: 0,
  });
  const runtimeCtx = useQuery<{ environment: "development" | "production" }>({
    queryKey: ["platform-admin", "/runtime-context"],
    queryFn: () => paGet("/runtime-context"),
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });
  const runtimeEnv = runtimeCtx.data?.environment ?? null;
  const session = support.data?.session ?? null;
  const canUseApp = user?.appStatus === "active" && user?.workspace?.status !== "suspended" && user?.workspace?.onboardingStatus === "complete";
  const activeSectionMeta = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const userInitials = (user?.name || user?.email || "PA")
    .split(/[\s@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
  const verifiedRoleLabel = user?.platformRole === "super_admin" ? "Platform Super Admin" : "Platform Account";

  const handleSignOut = async () => {
    if (!confirmDiscardUnsaved()) return;
    clearAuthSessionMarker();
    await signOut({ redirectUrl: `${basePath}/` });
  };

  const handlePreviewCustomer = async () => {
    if (!confirmDiscardUnsaved()) return;
    try {
      await customerBillingRequest("/preview", { enabled: true });
      window.location.assign(import.meta.env.BASE_URL);
    } catch (error) {
      window.alert(errorText(error));
    }
  };

  const renderNavGroups = (isCollapsed: boolean, onSelect?: () => void) => (
    <nav className="flex-1 overflow-y-auto px-2.5 py-4 space-y-5" aria-label="Platform administration navigation">
      {NAV_GROUPS.map((group) => (
        <div key={group.label} className="space-y-1">
          {!isCollapsed && (
            <p className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-400">
              {group.label}
            </p>
          )}
          {group.items.map((item) => {
            const active = section === item.id;
            const buttonEl = (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.id !== section && !confirmDiscardUnsaved()) return;
                  setSection(item.id);
                  onSelect?.();
                }}
                aria-current={active ? "page" : undefined}
                aria-label={isCollapsed ? item.label : undefined}
                data-testid={`tab-${item.id}`}
                className={clsx(
                  "group flex w-full items-center rounded-lg text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400",
                  isCollapsed ? "justify-center px-2 py-2.5" : "gap-2.5 px-2.5 py-2",
                  active
                    ? "bg-sky-500/15 text-white font-medium shadow-inset ring-1 ring-sky-400/30"
                    : "text-slate-300 hover:bg-white/5 hover:text-white",
                )}
              >
                <item.icon size={17} className={clsx("shrink-0", active ? "text-sky-300" : "text-slate-400 group-hover:text-slate-200")} aria-hidden="true" />
                {!isCollapsed && <span className="truncate">{item.label}</span>}
              </button>
            );

            if (isCollapsed) {
              return (
                <Tooltip key={item.id} delayDuration={150}>
                  <TooltipTrigger asChild>{buttonEl}</TooltipTrigger>
                  <TooltipContent side="right" className="text-xs font-medium">
                    {item.label}
                  </TooltipContent>
                </Tooltip>
              );
            }
            return buttonEl;
          })}
        </div>
      ))}
    </nav>
  );

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-background font-body" data-testid="platform-admin-shell">
      {/* Collapsible Desktop Sidebar */}
      <aside
        className={clsx(
          "hidden lg:flex lg:flex-col lg:shrink-0 h-full overflow-y-auto bg-slate-950 text-white border-r border-slate-800 transition-[width] duration-200",
          collapsed ? "w-[68px]" : "w-[252px]",
        )}
        data-testid="platform-admin-sidebar"
        data-collapsed={String(collapsed)}
      >
        <div className={clsx("h-14 flex items-center border-b border-slate-800/90 px-3", collapsed ? "justify-center" : "justify-between gap-2")}>
          {!collapsed && (
            <div className="flex items-center gap-2 min-w-0">
              <ShieldCheck size={20} className="text-sky-300 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <p className="font-display text-sm font-bold tracking-tight truncate">Platform Admin</p>
                <p className="text-[10px] text-slate-400 truncate">Pricebook Calc</p>
              </div>
            </div>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setCollapsed((c) => !c)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="h-8 w-8 p-0 text-slate-300 hover:text-white hover:bg-white/10 shrink-0"
            data-testid="button-toggle-sidebar"
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </Button>
        </div>

        {renderNavGroups(collapsed)}

        {canUseApp && (
          <div className="border-t border-slate-800/90 p-2.5">
            {collapsed ? (
              <Tooltip delayDuration={150}>
                <TooltipTrigger asChild>
                  <Link
                    href="/"
                    className="flex items-center justify-center rounded-lg p-2 text-slate-300 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                    aria-label="Back to app"
                    onClick={(event) => { if (!confirmDiscardUnsaved()) event.preventDefault(); }}
                    data-testid="link-back-to-app"
                  >
                    <ArrowLeft size={16} />
                  </Link>
                </TooltipTrigger>
                <TooltipContent side="right" className="text-xs font-medium">Back to app</TooltipContent>
              </Tooltip>
            ) : (
              <Link
                href="/"
                className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-slate-300 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                onClick={(event) => { if (!confirmDiscardUnsaved()) event.preventDefault(); }}
                data-testid="link-back-to-app"
              >
                <ArrowLeft size={15} />
                <span>Back to app</span>
              </Link>
            )}
          </div>
        )}
      </aside>

      {/* Mobile Navigation Drawer */}
      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent side="left" className="w-[272px] p-0 bg-slate-950 text-white border-r border-slate-800 flex flex-col" data-testid="mobile-nav-drawer">
          <SheetHeader className="h-14 px-4 flex-row items-center gap-2.5 border-b border-slate-800 space-y-0 text-left">
            <ShieldCheck size={20} className="text-sky-300 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <SheetTitle className="text-sm font-display font-bold text-white">Platform Admin</SheetTitle>
              <SheetDescription className="text-[11px] text-slate-400">Pricebook Calc</SheetDescription>
            </div>
          </SheetHeader>
          {renderNavGroups(false, () => setMobileNavOpen(false))}
          {canUseApp && (
            <div className="border-t border-slate-800 p-3">
              <Link
                href="/"
                onClick={(event) => {
                  if (!confirmDiscardUnsaved()) return event.preventDefault();
                  setMobileNavOpen(false);
                }}
                className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <ArrowLeft size={15} />
                <span>Back to app</span>
              </Link>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        <header className="shrink-0 z-20 h-14 border-b border-border bg-card/95 backdrop-blur px-4 md:px-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden h-9 w-9 p-0 shrink-0"
              data-testid="button-mobile-nav"
            >
              <Menu size={19} />
            </Button>
            <div className="flex items-center gap-2 min-w-0">
              <activeSectionMeta.icon size={17} className="text-blue-700 shrink-0 hidden sm:inline" aria-hidden="true" />
              <h1 className="font-display text-sm sm:text-base font-semibold tracking-tight truncate">
                {activeSectionMeta.label}
              </h1>
              <span
                className={clsx(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider shrink-0",
                  runtimeEnv === "production"
                    ? "border-red-600 bg-red-600 text-white"
                    : runtimeEnv === "development"
                      ? "border-slate-700 bg-slate-900 text-white"
                      : "border-amber-500 bg-amber-100 text-amber-950",
                )}
                data-testid="platform-admin-env-badge"
                aria-label={`Application environment: ${runtimeEnv ? runtimeEnv.toUpperCase() : "UNKNOWN"}`}
              >
                {runtimeEnv === "production" ? (
                  <AlertTriangle size={11} aria-hidden="true" />
                ) : (
                  <ShieldCheck size={11} aria-hidden="true" />
                )}
                <span>{runtimeEnv ? runtimeEnv.toUpperCase() : "ENV UNKNOWN"}</span>
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <a
              href={`${basePath}/subscription`}
              className="hidden md:inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              data-testid="link-workspaces-billing"
            >
              <CreditCard size={14} aria-hidden="true" />
              <span>Workspaces &amp; Billing</span>
            </a>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="hidden sm:inline-flex h-8 text-xs gap-1.5"
              onClick={handlePreviewCustomer}
              data-testid="button-preview-customer"
            >
              <Eye size={14} aria-hidden="true" />
              <span>Preview as customer</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 w-8 p-0"
              aria-label="Refresh platform data"
              onClick={() => qc.invalidateQueries({ queryKey: ["platform-admin"] })}
              data-testid="button-refresh-all"
            >
              <RefreshCw size={15} />
            </Button>

            {/* Accessible Account Menu & Sign-Out */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 gap-2 pl-2 pr-2.5 max-w-[200px] sm:max-w-[240px]"
                  data-testid="button-account-menu"
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-900 text-[11px] font-semibold text-white">
                    {userInitials}
                  </span>
                  <span className="hidden sm:inline truncate text-xs font-medium">{user?.name || user?.email}</span>
                  <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64" data-testid="menu-account">
                <DropdownMenuLabel className="space-y-1">
                  <p className="text-sm font-semibold text-foreground truncate">{user?.name || "Platform Administrator"}</p>
                  <p className="text-xs font-normal text-muted-foreground break-all">{user?.email}</p>
                  <Badge variant="secondary" className="mt-1 text-[10px] font-medium">
                    {verifiedRoleLabel}
                  </Badge>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <a href={`${basePath}/subscription`} className="cursor-pointer flex items-center gap-2">
                    <CreditCard size={14} />
                    <span>Workspaces &amp; Billing</span>
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={handlePreviewCustomer} className="cursor-pointer flex items-center gap-2">
                  <Eye size={14} />
                  <span>Preview as customer</span>
                </DropdownMenuItem>
                {canUseApp && (
                  <DropdownMenuItem asChild>
                    <Link href="/" className="cursor-pointer flex items-center gap-2" onClick={(event) => { if (!confirmDiscardUnsaved()) event.preventDefault(); }}>
                      <ArrowLeft size={14} />
                      <span>Back to app</span>
                    </Link>
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => void handleSignOut()}
                  className="cursor-pointer text-red-700 focus:text-red-700 flex items-center gap-2"
                  data-testid="button-sign-out"
                >
                  <LogOut size={14} />
                  <span>Sign out</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        <main className="flex-1 min-h-0 overflow-y-auto" data-testid="platform-admin-scroll-area">
          <div className="w-full max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 space-y-6">
            {session && <SupportBanner session={session} />}
            {support.error ? <ErrorPanel error={support.error} onRetry={() => support.refetch()} /> : null}
            {section === "overview" && <OverviewSection onNavigate={setSection} />}
            {section === "workspaces" && <WorkspacesSection onOpen={setWsId} />}
            {section === "users" && <UsersSection onOpen={setUserId} />}
            {section === "connections" && <ConnectionsSection confirm={setSpec} />}
            {section === "onboarding" && <WorkspacesSection onOpen={setWsId} onboardingMode />}
            {section === "audit" && <AuditSection />}
            {section === "settings" && <SettingsSection confirm={setSpec} />}
            {section === "billing" && <BillingAdminPanel />}
            {section === "notifications" && <NotificationsAdminPanel />}
            {section === "promotions" && <PromotionalCampaignsPanel />}
            {section === "sales" && <SalesPartnershipsPanel />}
          </div>
        </main>
      </div>

      <WorkspaceSheet id={wsId} onClose={() => setWsId(null)} confirm={setSpec} support={session} />
      <UserSheet id={userId} onClose={() => setUserId(null)} confirm={setSpec} />
      <ConfirmDialog spec={spec} onClose={() => setSpec(null)} />
    </div>
  );
}
