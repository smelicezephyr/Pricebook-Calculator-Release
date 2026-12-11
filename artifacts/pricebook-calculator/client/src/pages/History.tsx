import { useQuotes, useDeleteQuote, useClearQuotes } from "@/hooks/use-quotes";
import { useTenants } from "@/hooks/use-tenants";
import { useAuth } from "@/contexts/AuthContext";
import { format } from "date-fns";
import { Loader2, Trash2, Search, Calendar, DollarSign, Users, User, Wrench, Flame, ArrowUpDown, Building2, Moon, Copy, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useState, useMemo } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import clsx from "clsx";

interface RecalculatePreviewResponse {
  sourceQuoteId: number;
  calculationMode: string;
  originalPrice: number;
  recalculatedPrice: number;
  dollarDiff: number;
  percentDiff: number;
  originalGrossMarginPercent: number;
  recalculatedGrossMarginPercent: number;
  recalculatedPostFinancingMarginPercent: number;
  originalFormulaVersion: string;
  currentFormulaVersion: string;
  originalPolicies: {
    additionalCostPolicy: string;
    financingRecoveryPolicy: string;
    financingReportingPolicy: string;
  };
  currentPolicies: {
    additionalCostPolicy: string;
    financingRecoveryPolicy: string;
    financingReportingPolicy: string;
  };
  changedAssumptions: string[];
}

type SortOption = "date" | "type";

const MODE_LABELS: Record<string, string> = {
  system_gm: "System GM", system_me: "System M&E",
  repair_gm: "Repair GM", repair_markup: "Repair Markup",
};
function policyLabel(policies: RecalculatePreviewResponse["currentPolicies"]) {
  const labels: Record<string, string> = {
    pass_through: "Direct costs passed through", margin_inclusive: "Direct costs included in margin",
    recover: "Financing recovered in price", absorb: "Financing absorbed",
    include_in_cogs: "Financing included in COGS", exclude_from_cogs: "Financing excluded from COGS",
    legacy: "Historical policy",
  };
  return Object.values(policies).map(value => labels[value] ?? value.replaceAll("_", " ")).join(" · ");
}

function extractReadableError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {
      // fall through
    }
  }
  const stripped = raw.replace(/^\d{3}:\s*/, "").trim();
  return stripped || fallback;
}

export default function History() {
  const { data: quotes, isLoading } = useQuotes();
  const { tenants } = useTenants();
  const { isAdmin, user } = useAuth();
  const deleteQuote = useDeleteQuote();
  const clearQuotes = useClearQuotes();
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<SortOption>("date");
  const [tenantFilter, setTenantFilter] = useState<string>("all");
  const [duplicatingId, setDuplicatingId] = useState<number | null>(null);
  const [recalcPreview, setRecalcPreview] = useState<RecalculatePreviewResponse | null>(null);
  const [recalcLoadingId, setRecalcLoadingId] = useState<number | null>(null);
  const [isSavingRecalc, setIsSavingRecalc] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  async function handleDuplicateQuote(quoteId: number) {
    setDuplicatingId(quoteId);
    try {
      const res = await apiRequest("POST", `/api/quotes/${quoteId}/duplicate`);
      const copy = await res.json();
      await queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
      toast({
        title: "Quote duplicated",
        description: `Created "${copy.title}" (#${copy.id}) preserving the original calculation snapshot.`,
      });
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not duplicate quote",
        description: extractReadableError(err, "Duplication failed."),
      });
    } finally {
      setDuplicatingId(null);
    }
  }

  async function handleOpenRecalculate(quoteId: number) {
    setRecalcLoadingId(quoteId);
    try {
      const res = await apiRequest("POST", `/api/quotes/${quoteId}/recalculate-preview`);
      const data: RecalculatePreviewResponse = await res.json();
      setRecalcPreview(data);
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Recalculation unavailable",
        description: extractReadableError(
          err,
          "This historical quote predates calculation-mode snapshots and cannot be safely recalculated.",
        ),
      });
    } finally {
      setRecalcLoadingId(null);
    }
  }

  async function handleSaveRecalculated() {
    if (!recalcPreview) return;
    setIsSavingRecalc(true);
    try {
      const res = await apiRequest("POST", `/api/quotes/${recalcPreview.sourceQuoteId}/recalculate-save`);
      const created = await res.json();
      await queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
      setRecalcPreview(null);
      toast({
        title: "Recalculated quote saved",
        description: `Saved "${created.title}" (#${created.id}). The original quote #${recalcPreview.sourceQuoteId} remains unchanged.`,
      });
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not save recalculation",
        description: extractReadableError(err, "Save failed."),
      });
    } finally {
      setIsSavingRecalc(false);
    }
  }

  const tenantNameById = useMemo(
    () => new Map(tenants.map(t => [t.id, t.name])),
    [tenants]
  );

  const formatCurrency = (val: string | number) => 
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(val));

  const isSystemQuote = (equipmentCost: string | number) => Number(equipmentCost) > 0;

  const filteredQuotes = useMemo(() => {
    const filtered = quotes?.filter(q => 
      q.title.toLowerCase().includes(search.toLowerCase()) &&
      (tenantFilter === "all" || String(q.tenantId ?? "") === tenantFilter)
    );
    if (!filtered) return filtered;

    const sorted = [...filtered];
    if (sortBy === "type") {
      sorted.sort((a, b) => {
        const aType = isSystemQuote(a.equipmentCost) ? "System" : "Repair";
        const bType = isSystemQuote(b.equipmentCost) ? "System" : "Repair";
        if (aType !== bType) return aType.localeCompare(bType);
        return new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime();
      });
    } else {
      sorted.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());
    }
    return sorted;
  }, [quotes, search, sortBy, tenantFilter]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto space-y-8 animate-in fade-in duration-500">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-display font-bold text-foreground">Saved Quotes</h1>
          <p className="text-muted-foreground mt-1">Manage your saved calculations.</p>
        </div>
        
        <div className="flex items-center gap-2 w-full md:w-auto">
          <div className="relative flex-1 md:w-72">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground h-4 w-4" />
            <Input 
              placeholder="Search quotes..." 
              className="pl-9 bg-card"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="input-search-quotes"
            />
          </div>
          <Select value={sortBy} onValueChange={(v) => setSortBy(v as SortOption)}>
            <SelectTrigger className="w-[150px] bg-card shrink-0" data-testid="select-sort-quotes">
              <ArrowUpDown className="w-3.5 h-3.5 mr-1 text-muted-foreground" />
              <SelectValue placeholder="Sort by" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="date" data-testid="option-sort-date">Sort by Date</SelectItem>
              <SelectItem value="type" data-testid="option-sort-type">Sort by Type</SelectItem>
            </SelectContent>
          </Select>
          {tenants.length > 0 && (
            <Select value={tenantFilter} onValueChange={setTenantFilter}>
              <SelectTrigger className="w-[170px] bg-card shrink-0" data-testid="select-filter-tenant">
                <Building2 className="w-3.5 h-3.5 mr-1 text-muted-foreground" />
                <SelectValue placeholder="Tenant" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all" data-testid="option-tenant-all">All Tenants</SelectItem>
                {tenants.map((t) => (
                  <SelectItem key={t.id} value={String(t.id)} data-testid={`option-tenant-${t.id}`}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {isAdmin && (quotes?.length ?? 0) > 0 && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive border-destructive/40 hover:bg-destructive/10 shrink-0"
                  disabled={clearQuotes.isPending}
                  data-testid="button-clear-all-quotes"
                >
                  {clearQuotes.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  <span className="ml-1">Clear Saved Quotes</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Clear all saved quotes?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will permanently delete all {quotes?.length} saved quotes in this workspace. This cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={() => clearQuotes.mutate()}
                    className="bg-destructive hover:bg-destructive/90 text-destructive-foreground"
                    data-testid="button-confirm-clear-all"
                  >
                    Clear Saved Quotes
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>

      {!filteredQuotes?.length ? (
        <div className="text-center py-20 bg-muted/20 rounded-2xl border border-dashed border-border">
          <div className="bg-muted w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4">
            <Search className="w-8 h-8 text-muted-foreground" />
          </div>
          <h3 className="text-lg font-semibold text-foreground">No quotes found</h3>
          <p className="text-muted-foreground max-w-sm mx-auto mt-2">
            {quotes?.length ? "Try adjusting your search terms." : "Start by creating a quote in the calculator."}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredQuotes.map((quote) => (
            <div 
              key={quote.id} 
              className="bg-card rounded-xl border border-border shadow-sm hover:shadow-md transition-shadow duration-200 overflow-hidden group flex flex-col"
            >
              <div className="p-4 flex-1">
                <div className="flex justify-between items-start mb-2.5 gap-2">
                  <h3 title={quote.title} className="font-semibold text-lg line-clamp-1 group-hover:text-primary transition-colors">
                    {quote.title}
                  </h3>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <div
                      className={clsx(
                        "flex items-center text-xs font-bold whitespace-nowrap px-2 py-0.5 rounded-full text-white shadow-sm",
                        isSystemQuote(quote.equipmentCost)
                          ? "bg-blue-600"
                          : "bg-orange-500"
                      )}
                      data-testid={`badge-type-${quote.id}`}
                    >
                      {isSystemQuote(quote.equipmentCost)
                        ? <Flame className="w-3 h-3 mr-1" />
                        : <Wrench className="w-3 h-3 mr-1" />}
                      {MODE_LABELS[quote.calculationMode ?? ""] ?? (isSystemQuote(quote.equipmentCost) ? "System (legacy)" : "Repair (legacy)")}
                    </div>
                    <div className="flex items-center text-xs text-muted-foreground whitespace-nowrap bg-muted px-2 py-0.5 rounded-full">
                      <Calendar className="w-3 h-3 mr-1" />
                      {quote.createdAt ? format(new Date(quote.createdAt), "MMM d, yyyy") : "Unknown"}
                    </div>
                    {(quote as any).afterHours && (
                      <div
                        className="flex items-center text-xs font-bold whitespace-nowrap px-2 py-0.5 rounded-full bg-red-600 text-white"
                        data-testid={`badge-after-hours-${quote.id}`}
                      >
                        <Moon className="w-3 h-3 mr-1" />
                        After Hours
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center text-xs text-muted-foreground" data-testid={`text-created-by-${quote.id}`}>
                    <User className="w-3 h-3 mr-1" />
                    Added by {quote.userName || "Unknown"}
                  </div>
                  {quote.tenantId && tenantNameById.get(quote.tenantId) && (
                    <div
                      className="flex items-center text-xs text-muted-foreground bg-muted px-2 py-0.5 rounded-full whitespace-nowrap"
                      data-testid={`badge-tenant-${quote.id}`}
                    >
                      <Building2 className="w-3 h-3 mr-1" />
                      {tenantNameById.get(quote.tenantId)}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between p-2 bg-primary/5 rounded-lg">
                    <span className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                      <DollarSign className="w-4 h-4 text-primary" /> Total Price
                    </span>
                    <span className="flex items-baseline justify-end gap-1.5">
                      <span className="text-lg font-bold text-primary font-mono tabular-nums text-right">
                        {formatCurrency(quote.calculatedPrice)}
                      </span>
                      <span className="text-xs font-medium text-transparent w-12 text-right select-none">
                        (0.0%)
                      </span>
                    </span>
                  </div>

                  {(() => {
                    const isSys = Number(quote.equipmentCost) > 0;
                    const rawMe = isSys ? Number(quote.materialsCost) + Number(quote.equipmentCost) : Number(quote.materialsCost);
                    const taxRate = quote.taxRateUsedPercent != null ? Number(quote.taxRateUsedPercent) : 0;
                    const taxedMe = rawMe * (1 + taxRate / 100);
                    let snapBreakdown: any = null;
                    if (quote.calculationSnapshot) {
                      try {
                        snapBreakdown = JSON.parse(quote.calculationSnapshot)?.breakdown ?? null;
                      } catch {
                        snapBreakdown = null;
                      }
                    }
                    const displayTaxedMe = snapBreakdown?.taxedMeCost ?? snapBreakdown?.taxedPartsCost ?? taxedMe;
                    return (
                      <>
                        <div className="flex items-center justify-between p-2 bg-sky-500/5 rounded-lg">
                          <span className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                            <DollarSign className="w-4 h-4 text-sky-600" />
                            {isSys ? "M&E (incl. tax)" : "Parts (incl. tax)"}
                          </span>
                          <span className="flex items-baseline justify-end gap-1.5">
                            <span className="text-lg font-bold text-sky-700 font-mono tabular-nums text-right">
                              {formatCurrency(displayTaxedMe)}
                            </span>
                            <span className="text-xs font-medium text-sky-600/70 font-mono tabular-nums w-12 text-right">
                              ({Number(quote.calculatedMePercent).toFixed(1)}%)
                            </span>
                          </span>
                        </div>
                        <div className="flex items-center justify-between px-2 text-xs text-muted-foreground">
                          <span>{isSys ? "Pre-tax M&E" : "Pre-tax Parts"}</span>
                          <span className="font-mono">{formatCurrency(rawMe)}{taxRate > 0 ? ` + ${taxRate.toFixed(2)}% tax` : ""}</span>
                        </div>
                      </>
                    );
                  })()}

                  <div className="flex items-center justify-between p-2 bg-emerald-500/5 rounded-lg">
                    <span className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                      <Users className="w-4 h-4 text-emerald-600" />
                      {quote.calculatedLaborRate && Number(quote.calculatedLaborRate) > 0
                        ? "Labor Rate"
                        : "Labor, Comm. & Fees"}
                    </span>
                    <span className="flex items-baseline justify-end gap-1.5">
                      <span className="text-lg font-bold text-emerald-700 font-mono tabular-nums text-right">
                        {quote.calculatedLaborRate && Number(quote.calculatedLaborRate) > 0
                          ? `${formatCurrency(quote.calculatedLaborRate)}/hr`
                          : formatCurrency(quote.calculatedEstimatedLabor)}
                      </span>
                      <span className="text-xs font-medium text-emerald-600/70 font-mono tabular-nums w-12 text-right">
                        ({Number(quote.calculatedPrice) > 0
                          ? ((Number(quote.calculatedEstimatedLabor) / Number(quote.calculatedPrice)) * 100).toFixed(1)
                          : "0.0"}%)
                      </span>
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 mt-1 pt-2 border-t border-border">
                    <div className="text-center">
                      <p className="text-xs text-muted-foreground uppercase font-bold">Margin $</p>
                      <p className="font-mono font-medium">
                        {formatCurrency((Number(quote.calculatedPrice) * Number(quote.calculatedGrossMargin)) / 100)}
                      </p>
                    </div>
                    <div className="text-center border-l border-border">
                      <p className="text-xs text-muted-foreground uppercase font-bold">Margin %</p>
                      <p className="font-mono font-medium">{quote.calculatedGrossMargin}%</p>
                    </div>
                  </div>
                </div>
              </div>

              <div className="px-4 py-2 bg-muted/30 border-t border-border flex justify-between items-center gap-2">
                <span className="text-xs text-muted-foreground font-medium">
                  ID: #{quote.id}
                  {quote.lineageAction === "duplicated" && quote.sourceQuoteId ? ` · Copy of #${quote.sourceQuoteId}` : ""}
                  {quote.lineageAction === "recalculated" && quote.sourceQuoteId ? ` · Recalc of #${quote.sourceQuoteId}` : ""}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleDuplicateQuote(quote.id)}
                    disabled={duplicatingId === quote.id}
                    title="Duplicate quote (preserves original results)"
                    data-testid={`button-duplicate-quote-${quote.id}`}
                  >
                    {duplicatingId === quote.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Copy className="w-3.5 h-3.5" />}
                    <span className="ml-1 text-xs">Duplicate</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleOpenRecalculate(quote.id)}
                    disabled={recalcLoadingId === quote.id}
                    title="Recalculate using current workspace settings"
                    data-testid={`button-recalculate-quote-${quote.id}`}
                  >
                    {recalcLoadingId === quote.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                    <span className="ml-1 text-xs">Recalculate</span>
                  </Button>
                  {(isAdmin || quote.userId === user?.id) && <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 -mr-2">
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Delete Quote?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This action cannot be undone. This will permanently delete the quote 
                          <span className="font-semibold text-foreground"> "{quote.title}"</span>.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction 
                          onClick={() => deleteQuote.mutate(quote.id)}
                          className="bg-destructive hover:bg-destructive/90 text-destructive-foreground"
                        >
                          Delete
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog open={recalcPreview !== null} onOpenChange={(open) => { if (!open) setRecalcPreview(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Recalculate Using Current Settings</DialogTitle>
            <DialogDescription>
              Compares historical quote #{recalcPreview?.sourceQuoteId} against your workspace&apos;s current financial settings. Saving creates a new quote and leaves the original record unchanged.
            </DialogDescription>
          </DialogHeader>
          {recalcPreview && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground uppercase font-semibold">Original Price</p>
                  <p className="text-lg font-mono font-bold">{formatCurrency(recalcPreview.originalPrice)}</p>
                  <p className="text-xs text-muted-foreground">GM: {recalcPreview.originalGrossMarginPercent.toFixed(2)}%</p>
                </div>
                <div className="rounded-lg border p-3 bg-primary/5">
                  <p className="text-xs text-muted-foreground uppercase font-semibold">Recalculated Price</p>
                  <p className="text-lg font-mono font-bold text-primary">{formatCurrency(recalcPreview.recalculatedPrice)}</p>
                  <p className="text-xs text-muted-foreground">GM: {recalcPreview.recalculatedGrossMarginPercent.toFixed(2)}%</p>
                </div>
              </div>
              <div className="flex items-center justify-between rounded-lg bg-muted/40 px-3 py-2">
                <span className="text-muted-foreground">Difference</span>
                <span className="font-mono font-semibold">
                  {recalcPreview.dollarDiff >= 0 ? "+" : ""}{formatCurrency(recalcPreview.dollarDiff)} ({recalcPreview.percentDiff >= 0 ? "+" : ""}{recalcPreview.percentDiff.toFixed(2)}%)
                </span>
              </div>
              <div className="space-y-1 text-xs text-muted-foreground">
                <p><span className="font-semibold text-foreground">Original Policy:</span> {policyLabel(recalcPreview.originalPolicies)} ({recalcPreview.originalFormulaVersion})</p>
                <p><span className="font-semibold text-foreground">Current Policy:</span> {policyLabel(recalcPreview.currentPolicies)} ({recalcPreview.currentFormulaVersion})</p>
              </div>
              {recalcPreview.changedAssumptions.length > 0 && (
                <div className="rounded-lg border p-3 space-y-1">
                  <p className="text-xs font-semibold uppercase text-muted-foreground">Changed Assumptions</p>
                  <ul className="list-disc pl-4 text-xs space-y-0.5">
                    {recalcPreview.changedAssumptions.map((c, idx) => <li key={idx}>{c}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRecalcPreview(null)}>Cancel</Button>
            <Button onClick={handleSaveRecalculated} disabled={isSavingRecalc} data-testid="button-save-recalculated-quote">
              {isSavingRecalc ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
              Save as New Quote
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
