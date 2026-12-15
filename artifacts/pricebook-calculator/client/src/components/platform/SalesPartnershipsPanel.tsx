import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Search, Building2, Users, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";

interface SalesInquiryRow {
  id: number;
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
  qualification_status: string | null;
  created_at: string;
  updated_at: string;
}

interface SalesInquiryAuditRow {
  id: number;
  inquiry_id: number;
  actor_name: string | null;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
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

  const queryParams = new URLSearchParams();
  if (typeFilter !== "all") queryParams.set("type", typeFilter);
  if (statusFilter !== "all") queryParams.set("status", statusFilter);
  if (search.trim()) queryParams.set("q", search.trim());

  const q = useQuery<{ inquiries: SalesInquiryRow[]; audit: SalesInquiryAuditRow[] }>({
    queryKey: ["platform-admin", "inquiries", typeFilter, statusFilter, search],
    queryFn: () => paGet(`/inquiries${queryParams.toString() ? `?${queryParams.toString()}` : ""}`),
  });

  const inquiries = q.data?.inquiries ?? [];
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

  return (
    <div className="space-y-4" data-testid="sales-partnerships-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Sales &amp; Waitlist</h2>
          <p className="text-xs text-muted-foreground">
            Founding Customer waitlist requests, Enterprise inquiries, and Consultant Partner applications submitted from the public pricing page. Marking a lead Won never automatically provisions a subscription or grants workspace access.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => q.refetch()} className="gap-1.5">
          <RefreshCw size={14} /> Refresh
        </Button>
      </div>

      {/* Quick inquiry-type shortcuts */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Quick inquiry type filter">
        {[
          { value: "all", label: "All Inquiries" },
          { value: "founding_customer", label: "Founding Customer Waitlist" },
          { value: "enterprise", label: "Enterprise / PE" },
          { value: "consultant_partner", label: "Consultant Partner" },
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
              No Enterprise or Consultant Partner inquiries match the current filters.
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
                    <div>
                      <div className="flex items-center gap-2">
                        {row.inquiry_type === "enterprise" ? (
                          <Building2 size={14} className="text-blue-700" />
                        ) : (
                          <Users size={14} className="text-indigo-700" />
                        )}
                        <span className="font-semibold text-sm">{row.company_name}</span>
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                          {row.inquiry_type === "founding_customer"
                            ? "Founding Waitlist"
                            : row.inquiry_type === "enterprise"
                              ? "Enterprise"
                              : "Consultant Partner"}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {row.first_name} {row.last_name} · {row.business_email}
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
              Select an inquiry to inspect details, update lead status, or add internal notes.
            </p>
          ) : (
            <>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {selected.inquiry_type === "enterprise" ? "Enterprise Inquiry" : "Consultant Partner Inquiry"} #{selected.id}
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
