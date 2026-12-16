import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Search, Building2, Users, CheckCircle2, ShieldCheck, Lock, Unlock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";

interface SalesInquiryRow {
  id: number;
  environment?: "development" | "production";
  inquiry_type: "enterprise" | "consultant_partner" | "founding_customer";
  status: "new" | "contacted" | "qualified" | "proposal_sent" | "won" | "lost";
  first_name: string;
  last_name: string;
  business_email: string;
  company_name: string;
  job_title: string | null;
  company_website: string | null;
  tenant_count_label: string | null;
  current_client_tenants: number | null;
  anticipated_client_tenants: number | null;
  estimated_monthly_cents: number | null;
  annual_revenue_range: string | null;
  requirements: string;
  internal_notes: string | null;
  interested_plan_id: string | null;
  preferred_interval: string | null;
  additional_pro_tenants: number | null;
  contact_consent?: boolean;
  marketing_consent?: boolean;
  consent_recorded_at?: string | null;
  disclosure_version?: string | null;
  duplicate_submission_count?: number;
  last_duplicate_at?: string | null;
  qualification_status: string | null;
  created_at: string;
  updated_at: string;
}

interface SalesInquiryAuditRow {
  id: number;
  inquiry_id: number;
  environment?: string;
  actor_name: string | null;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
}

interface WaitlistAvailability {
  environment: "development" | "production";
  publicWaitlistOpen: boolean;
  campaignWaitlistEnabled: boolean;
  campaignLifecycleState: string | null;
  foundingWaitlistOpen: boolean;
  configLoaded: boolean;
  otherCommercialFlags: {
    publicRegistrationOpen: boolean;
    customerCheckoutEnabled: boolean;
    liveBillingEnabled: boolean;
    productionEnforcementEnabled: boolean;
  };
}

interface AvailabilityAuditRow {
  id: number;
  actor_user_id: number | null;
  actor_name: string | null;
  action: string;
  reason: string;
  before: { publicWaitlistOpen?: boolean; environment?: string } | null;
  after: { publicWaitlistOpen?: boolean; environment?: string } | null;
  created_at: string;
}

interface InquiriesResponse {
  environment?: "development" | "production";
  canManageWaitlistAvailability?: boolean;
  availability?: WaitlistAvailability;
  availabilityAudit?: AvailabilityAuditRow[];
  counts?: {
    total: number;
    foundingCustomer: number;
    enterprise: number;
    consultantPartner: number;
  };
  inquiries: SalesInquiryRow[];
  audit: SalesInquiryAuditRow[];
}

const STATUS_LABELS: Record<SalesInquiryRow["status"], string> = {
  new: "New",
  contacted: "Contacted",
  qualified: "Qualified",
  proposal_sent: "Proposal Sent",
  won: "Won",
  lost: "Lost",
};

export default function SalesPartnershipsPanel() {
  const qc = useQueryClient();
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draftStatus, setDraftStatus] = useState<SalesInquiryRow["status"]>("new");
  const [draftNotes, setDraftNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // Waitlist availability control state
  const [availabilityReason, setAvailabilityReason] = useState("");
  const [confirmWaitlistChange, setConfirmWaitlistChange] = useState(false);
  const [togglingWaitlist, setTogglingWaitlist] = useState(false);
  const [availabilityMessage, setAvailabilityMessage] = useState<string | null>(null);

  const queryParams = new URLSearchParams();
  if (typeFilter !== "all") queryParams.set("type", typeFilter);
  if (statusFilter !== "all") queryParams.set("status", statusFilter);
  if (search.trim()) queryParams.set("q", search.trim());

  const q = useQuery<InquiriesResponse>({
    queryKey: ["platform-admin", "inquiries", typeFilter, statusFilter, search],
    queryFn: () => paGet(`/inquiries${queryParams.toString() ? `?${queryParams.toString()}` : ""}`),
  });

  const inquiries = q.data?.inquiries ?? [];
  const availability = q.data?.availability;
  const availabilityAudit = q.data?.availabilityAudit ?? [];
  const counts = q.data?.counts ?? {
    total: inquiries.length,
    foundingCustomer: inquiries.filter((i) => i.inquiry_type === "founding_customer").length,
    enterprise: inquiries.filter((i) => i.inquiry_type === "enterprise").length,
    consultantPartner: inquiries.filter((i) => i.inquiry_type === "consultant_partner").length,
  };
  const selected = inquiries.find((i) => i.id === selectedId) ?? null;

  const openRow = (row: SalesInquiryRow) => {
    setSelectedId(row.id);
    setDraftStatus(row.status);
    setDraftNotes(row.internal_notes ?? "");
    setSaveMessage(null);
  };

  const handleSave = async () => {
    if (!selected) return;
    setSaving(true);
    setSaveMessage(null);
    try {
      await paSend("PATCH", `/inquiries/${selected.id}`, {
        status: draftStatus,
        internalNotes: draftNotes,
      });
      setSaveMessage("Inquiry updated and status change audited. Marking Won never auto-provisions access.");
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setSaveMessage(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const targetEnv = q.data?.environment ?? availability?.environment ?? "development";
  const canManageWaitlist = Boolean(q.data?.canManageWaitlistAvailability);

  const handleToggleWaitlist = async (nextOpen: boolean) => {
    const trimmed = availabilityReason.trim();
    if (trimmed.length < 5) {
      setAvailabilityMessage("Enter a brief audit reason (at least 5 characters) before changing waitlist availability.");
      return;
    }
    if (!confirmWaitlistChange) {
      setAvailabilityMessage("Confirm the target environment and waitlist change before submitting.");
      return;
    }
    setTogglingWaitlist(true);
    setAvailabilityMessage(null);
    try {
      const res = await paSend<{ unchanged?: boolean; platformAuditLogId?: number | null }>(
        "PATCH",
        "/waitlist/availability",
        {
          publicWaitlistOpen: nextOpen,
          expectedEnvironment: targetEnv,
          reason: trimmed,
          confirmChange: true,
        },
      );
      setAvailabilityReason("");
      setConfirmWaitlistChange(false);
      setAvailabilityMessage(
        res.unchanged
          ? `Public waitlist in ${targetEnv} was already ${nextOpen ? "Open" : "Closed"} (no duplicate audit recorded).`
          : `Public waitlist set to ${nextOpen ? "Open" : "Closed"} in ${targetEnv} and audited${res.platformAuditLogId ? ` (Platform Audit #${res.platformAuditLogId})` : ""}. Other commercial launch flags remain unchanged.`,
      );
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setAvailabilityMessage(errorText(e));
    } finally {
      setTogglingWaitlist(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="sales-partnerships-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Sales &amp; Waitlist</h2>
          <p className="text-xs text-muted-foreground">
            Environment-scoped Founding Customer waitlist requests, Enterprise inquiries, and Consultant Partner applications. Marking a lead Won never automatically provisions a subscription or grants workspace access.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => q.refetch()} className="gap-1.5">
          <RefreshCw size={14} /> Refresh
        </Button>
      </div>

      {/* Independent Public Waitlist Availability & Environment Summary */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-3" data-testid="waitlist-availability-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} className="text-blue-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold">Public Waitlist Availability &amp; Environment Scope</h3>
          </div>
          <span
            className="inline-flex items-center rounded-full border border-border bg-muted px-2.5 py-0.5 text-[11px] font-medium uppercase tracking-wide"
            data-testid="waitlist-environment-badge"
          >
            Environment: {q.data?.environment ?? availability?.environment ?? "development"}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Global Public Waitlist</p>
            <p className="mt-0.5 text-sm font-semibold" data-testid="status-global-waitlist">
              {availability?.publicWaitlistOpen ? "Open" : "Closed"}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Founding Campaign Flag</p>
            <p className="mt-0.5 text-sm font-semibold" data-testid="status-campaign-waitlist">
              {availability?.campaignWaitlistEnabled ? "Enabled" : "Disabled"}
              {availability?.campaignLifecycleState ? ` (${availability.campaignLifecycleState})` : ""}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Effective Founding Waitlist</p>
            <p className="mt-0.5 text-sm font-semibold" data-testid="status-effective-waitlist">
              {availability?.foundingWaitlistOpen ? "Accepting Requests" : "Closed"}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
            <p className="text-[11px] text-muted-foreground">Environment Request Counts</p>
            <p className="mt-0.5 text-xs font-medium tabular-nums" data-testid="waitlist-env-counts">
              {counts.total} total · {counts.foundingCustomer} waitlist · {counts.enterprise} enterprise · {counts.consultantPartner} partner
            </p>
          </div>
        </div>

        {canManageWaitlist ? (
          <div className="space-y-2.5 rounded-lg border border-border/80 bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">
                Canonical Platform Owner Action (requires fresh sign-in within 10 minutes)
              </span>
              <span
                className={`rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
                  targetEnv === "production" ? "bg-blue-700 text-white" : "bg-slate-800 text-white"
                }`}
                data-testid="waitlist-target-env-pill"
              >
                Target Environment: {targetEnv}
              </span>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                value={availabilityReason}
                onChange={(e) => setAvailabilityReason(e.target.value)}
                placeholder={`Audit reason for ${availability?.publicWaitlistOpen ? "closing" : "opening"} ${targetEnv} public waitlist (min 5 chars)...`}
                className="h-9 flex-1 text-xs"
                maxLength={500}
                aria-label="Audit reason for waitlist availability change"
                data-testid="input-waitlist-reason"
              />
              <Button
                type="button"
                size="sm"
                variant={availability?.publicWaitlistOpen ? "outline" : "default"}
                disabled={
                  togglingWaitlist ||
                  !availability?.configLoaded ||
                  availabilityReason.trim().length < 5 ||
                  !confirmWaitlistChange
                }
                onClick={() => handleToggleWaitlist(!availability?.publicWaitlistOpen)}
                className="gap-1.5 shrink-0"
                data-testid="button-toggle-waitlist-availability"
              >
                {availability?.publicWaitlistOpen ? (
                  <>
                    <Lock size={14} aria-hidden="true" /> Close Public Waitlist ({targetEnv})
                  </>
                ) : (
                  <>
                    <Unlock size={14} aria-hidden="true" /> Open Public Waitlist ({targetEnv})
                  </>
                )}
              </Button>
            </div>
            <label className="flex items-start gap-2 text-xs text-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={confirmWaitlistChange}
                onChange={(e) => setConfirmWaitlistChange(e.target.checked)}
                className="mt-0.5"
                data-testid="checkbox-confirm-waitlist-change"
              />
              <span>
                I confirm{" "}
                <strong>{availability?.publicWaitlistOpen ? "closing" : "opening"}</strong> the global public waitlist
                in <strong className="uppercase">{targetEnv}</strong>. Public registration, customer checkout, live
                billing, and production enforcement remain unchanged.
              </span>
            </label>
          </div>
        ) : (
          <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            Read-only view. Only the canonical Platform Owner can open or close global public waitlist availability.
          </p>
        )}
        <p className="text-[11px] text-muted-foreground">
          Independent of public registration, customer checkout, live billing, and production enforcement (all remain separately controlled).
        </p>
        {availabilityMessage && (
          <p className="text-xs font-medium text-foreground" role="status" data-testid="waitlist-availability-message">
            {availabilityMessage}
          </p>
        )}

        {availabilityAudit.length > 0 && (
          <div className="border-t border-border/60 pt-2.5 space-y-1">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              Recent Waitlist Availability Audit
            </p>
            <div className="space-y-1 max-h-28 overflow-y-auto">
              {availabilityAudit.slice(0, 5).map((entry) => (
                <p key={entry.id} className="text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground">{entry.actor_name ?? "Platform Admin"}</span>{" "}
                  changed waitlist{" "}
                  <strong>{entry.before?.publicWaitlistOpen ? "Open" : "Closed"}</strong> →{" "}
                  <strong>{entry.after?.publicWaitlistOpen ? "Open" : "Closed"}</strong> ({fmtDate(entry.created_at)}) — {entry.reason}
                </p>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Quick inquiry-type shortcuts */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Quick inquiry type filter">
        {[
          { value: "all", label: `All Inquiries (${counts.total})` },
          { value: "founding_customer", label: `Founding Customer Waitlist (${counts.foundingCustomer})` },
          { value: "enterprise", label: `Enterprise / PE (${counts.enterprise})` },
          { value: "consultant_partner", label: `Consultant Partner (${counts.consultantPartner})` },
        ].map((pill) => (
          <Button
            key={pill.value}
            type="button"
            size="sm"
            variant={typeFilter === pill.value ? "default" : "outline"}
            onClick={() => setTypeFilter(pill.value)}
            data-testid={`filter-inquiry-${pill.value}`}
            className="h-8 text-xs"
          >
            {pill.label}
          </Button>
        ))}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, contact name, or email..."
            className="pl-8 h-9"
            aria-label="Search inquiries"
          />
        </div>
        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-[180px] h-9">
            <SelectValue placeholder="All inquiry types" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            <SelectItem value="founding_customer">Founding Customer</SelectItem>
            <SelectItem value="enterprise">Enterprise / PE</SelectItem>
            <SelectItem value="consultant_partner">Consultant Partner</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-[160px] h-9">
            <SelectValue placeholder="All statuses" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {Object.entries(STATUS_LABELS).map(([k, label]) => (
              <SelectItem key={k} value={k}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Lead List */}
        <div className="lg:col-span-2 rounded-xl border border-border bg-card overflow-hidden">
          {inquiries.length === 0 ? (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No waitlist, Enterprise, or Consultant Partner inquiries match the current filters in this environment.
            </div>
          ) : (
            <div className="divide-y divide-border">
              {inquiries.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => openRow(row)}
                  className={`w-full text-left p-4 hover:bg-muted/40 transition-colors ${selectedId === row.id ? "bg-muted/60" : ""}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        {row.inquiry_type === "enterprise" ? (
                          <Building2 size={14} className="text-blue-700 shrink-0" />
                        ) : (
                          <Users size={14} className="text-indigo-700 shrink-0" />
                        )}
                        <span className="font-semibold text-sm truncate">{row.company_name}</span>
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                          {row.inquiry_type === "founding_customer"
                            ? "Founding Waitlist"
                            : row.inquiry_type === "enterprise"
                              ? "Enterprise"
                              : "Consultant Partner"}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5 truncate">
                        {row.first_name} {row.last_name} · {row.business_email}
                      </p>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        Consent: {row.contact_consent ? "Operational confirmed" : "Pending"}
                        {row.marketing_consent ? " · Marketing opt-in" : ""}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <span className="inline-block rounded-full border border-border px-2 py-0.5 text-[11px] font-medium">
                        {STATUS_LABELS[row.status]}
                      </span>
                      <p className="text-[11px] text-muted-foreground mt-1">{fmtDate(row.created_at)}</p>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Detail & Audited Status Editor */}
        <div className="rounded-xl border border-border bg-card p-4 space-y-3">
          {!selected ? (
            <p className="text-sm text-muted-foreground py-8 text-center">
              Select an inquiry to inspect details, consent status, update lead status, or add internal notes.
            </p>
          ) : (
            <>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {selected.inquiry_type === "founding_customer"
                    ? "Founding Waitlist Request"
                    : selected.inquiry_type === "enterprise"
                      ? "Enterprise Inquiry"
                      : "Consultant Partner Inquiry"}{" "}
                  #{selected.id}
                </p>
                <h3 className="text-base font-semibold mt-0.5">{selected.company_name}</h3>
                <p className="text-xs text-muted-foreground">
                  {selected.first_name} {selected.last_name} ({selected.business_email})
                </p>
              </div>
              <div className="rounded-lg bg-muted/40 p-3 text-xs space-y-1">
                {selected.inquiry_type === "founding_customer" ? (
                  <>
                    <p><strong>Interested Plan:</strong> {selected.interested_plan_id ?? "—"} ({selected.preferred_interval ?? "—"})</p>
                    <p><strong>ServiceTitan Tenants:</strong> {selected.tenant_count_label ?? "—"}{selected.additional_pro_tenants ? ` (+${selected.additional_pro_tenants} extra Pro)` : ""}</p>
                    <p><strong>Qualification:</strong> {selected.qualification_status ?? "pending_review"}</p>
                  </>
                ) : selected.inquiry_type === "enterprise" ? (
                  <>
                    <p><strong>Tenants:</strong> {selected.tenant_count_label ?? "—"}</p>
                    {selected.job_title && <p><strong>Job Title:</strong> {selected.job_title}</p>}
                    {selected.annual_revenue_range && <p><strong>Annual Revenue:</strong> {selected.annual_revenue_range}</p>}
                  </>
                ) : (
                  <>
                    <p><strong>Current Client Tenants:</strong> {selected.current_client_tenants ?? 0}</p>
                    {selected.anticipated_client_tenants !== null && (
                      <p><strong>Anticipated Client Tenants:</strong> {selected.anticipated_client_tenants}</p>
                    )}
                    {selected.estimated_monthly_cents !== null && (
                      <p><strong>Estimated Monthly Total:</strong> ${(selected.estimated_monthly_cents / 100).toLocaleString()}/mo (informational)</p>
                    )}
                    {selected.company_website && <p><strong>Website:</strong> {selected.company_website}</p>}
                  </>
                )}
                <p className="pt-1 border-t border-border/60">
                  <strong>Consent:</strong> {selected.contact_consent ? "Operational contact confirmed" : "Not confirmed"}
                  {selected.marketing_consent ? " · Marketing opted in" : " · Marketing not opted in"}
                  {selected.disclosure_version ? ` (${selected.disclosure_version})` : ""}
                </p>
                <p><strong>Submitted:</strong> {fmtDate(selected.created_at)}</p>
                {(selected.duplicate_submission_count ?? 0) > 0 && (
                  <p><strong>Repeat Submissions:</strong> {selected.duplicate_submission_count}</p>
                )}
                <p className="pt-1 border-t border-border/60"><strong>Requirements:</strong> {selected.requirements}</p>
              </div>

              <div className="space-y-2">
                <label className="text-xs font-medium block">Lead Status</label>
                <Select value={draftStatus} onValueChange={(v) => setDraftStatus(v as SalesInquiryRow["status"])}>
                  <SelectTrigger className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(STATUS_LABELS).map(([k, label]) => (
                      <SelectItem key={k} value={k}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium block">Internal Notes</label>
                <Textarea
                  value={draftNotes}
                  onChange={(e) => setDraftNotes(e.target.value)}
                  rows={3}
                  placeholder="Qualification notes, scoping summary, or follow-up dates..."
                />
              </div>

              <Button type="button" onClick={handleSave} disabled={saving} className="w-full gap-1.5" size="sm">
                <CheckCircle2 size={14} /> {saving ? "Saving..." : "Save Audited Update"}
              </Button>
              {saveMessage && <p className="text-xs text-muted-foreground">{saveMessage}</p>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
