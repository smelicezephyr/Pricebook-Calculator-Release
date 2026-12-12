import { useState } from "react";
import { AlertTriangle, RefreshCw, ShieldAlert, CheckCircle2, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/contexts/AuthContext";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import type { TechCompensationState } from "@/hooks/use-settings";

interface TechCompensationBannerProps {
  compensation?: TechCompensationState;
  tenantId: number | null;
  requiresCompensation: boolean;
  manualRateValue?: string;
  onManualRateChange?: (rate: string) => void;
  onRefresh?: () => Promise<void> | void;
}

const SOURCE_LABELS: Record<string, string> = {
  servicetitan: "ServiceTitan",
  servicetitan_cache: "ServiceTitan (cached)",
  servicetitan_cache_stale: "ServiceTitan (stale cache)",
  tenant_manual_fallback: "Admin Manual Fallback",
  temporary_manual_input: "Temporary Manual Input",
  unavailable: "Unavailable",
};

export function TechCompensationBanner({
  compensation,
  tenantId,
  requiresCompensation,
  manualRateValue,
  onManualRateChange,
  onRefresh,
}: TechCompensationBannerProps) {
  const { isAdmin } = useAuth();
  const { toast } = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const [savingFallback, setSavingFallback] = useState(false);
  const [draftFallback, setDraftFallback] = useState("");

  if (!compensation || compensation.status === "no_tenant") return null;

  const manualNum = parseFloat(manualRateValue ?? "");
  const hasTemporaryManual = Number.isFinite(manualNum) && manualNum > 0;
  const effectiveSource =
    compensation.rate != null && compensation.rate > 0
      ? compensation.source
      : hasTemporaryManual
        ? "temporary_manual_input"
        : "unavailable";
  const effectiveRate =
    compensation.rate != null && compensation.rate > 0
      ? compensation.rate
      : hasTemporaryManual
        ? manualNum
        : null;

  const handleRefresh = async () => {
    if (!onRefresh) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveAdminFallback = async () => {
    if (!tenantId || !isAdmin) return;
    const raw = draftFallback || manualRateValue || "";
    const parsed = parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toast({
        variant: "destructive",
        title: "Invalid hourly rate",
        description: "Enter a finite positive hourly technician pay rate.",
      });
      return;
    }
    setSavingFallback(true);
    try {
      await apiRequest("PUT", `/api/tenants/${tenantId}/manual-tech-rate`, {
        manualTechRateFallback: parsed,
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/settings"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/tenants"] });
      toast({
        title: "Tenant manual fallback saved",
        description: `Saved $${parsed.toFixed(2)}/hr as this tenant's fallback. ServiceTitan will automatically take priority again once valid rates are available.`,
      });
      setDraftFallback("");
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not save fallback",
        description: err?.message || "Unable to save manual fallback rate.",
      });
    } finally {
      setSavingFallback(false);
    }
  };

  const retrievedLabel = compensation.retrievedAt
    ? new Date(compensation.retrievedAt).toLocaleString()
    : null;

  // Compact healthy / informational state when valid ServiceTitan compensation is available
  if (effectiveRate !== null && effectiveRate > 0 && !compensation.warningMessage && !compensation.isStale && effectiveSource !== "tenant_manual_fallback") {
    return (
      <div className="rounded-md border border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5 text-xs space-y-1" data-testid="tech-comp-status-valid">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            Tech Pay: ${effectiveRate.toFixed(2)}/hr · {SOURCE_LABELS[effectiveSource] ?? effectiveSource}
          </span>
          {onRefresh && (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-[11px]" onClick={handleRefresh} disabled={refreshing}>
              <RefreshCw className={`w-3 h-3 ${refreshing ? "animate-spin" : ""}`} />
            </Button>
          )}
        </div>
        {retrievedLabel && (
          <p className="text-[11px] text-muted-foreground flex items-center gap-1">
            <Clock className="w-3 h-3" /> Last retrieved: {retrievedLabel}
          </p>
        )}
      </div>
    );
  }

  const isBlocked = requiresCompensation && (effectiveRate === null || effectiveRate <= 0);
  const toneClasses = isBlocked
    ? "border-destructive/50 bg-destructive/10 text-destructive"
    : "border-amber-300 dark:border-amber-800 bg-amber-50/80 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200";

  return (
    <div className={`rounded-md border p-2.5 text-xs space-y-2 ${toneClasses}`} role="alert" data-testid="tech-comp-warning">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-1.5">
          {isBlocked ? <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" /> : <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />}
          <div className="space-y-1">
            <p className="font-semibold">
              {effectiveRate !== null && effectiveRate > 0
                ? `Tech Pay: $${effectiveRate.toFixed(2)}/hr · ${SOURCE_LABELS[effectiveSource] ?? effectiveSource}`
                : "Technician Hourly Compensation Unavailable"}
            </p>
            <p className="leading-snug opacity-90">
              {compensation.warningMessage ||
                compensation.errorMessage ||
                "ServiceTitan does not contain a valid hourly technician pay rate for this tenant. Update technician compensation in ServiceTitan or enter a manual compensation rate to continue."}
            </p>
            {retrievedLabel && (
              <p className="text-[11px] opacity-80">
                Last retrieved/updated: {retrievedLabel}
                {compensation.isStale && compensation.ageMs != null
                  ? ` (stale · ${Math.round(compensation.ageMs / 60000)} min old)`
                  : ""}
              </p>
            )}
            <p className="text-[11px] opacity-80">
              In ServiceTitan: open Settings → People → Technicians → Payroll to verify active technician hourly pay rates, then click Refresh.
            </p>
          </div>
        </div>
        {onRefresh && (
          <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-[11px] shrink-0" onClick={handleRefresh} disabled={refreshing} data-testid="button-refresh-tech-rate">
            <RefreshCw className={`w-3 h-3 mr-1 ${refreshing ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        )}
      </div>

      {isBlocked && !compensation.allowManualOverride && !isAdmin && (
        <p className="text-[11px] font-medium">
          Hourly pricing with positive hours is paused until a workspace administrator configures a tenant fallback rate or enables temporary manual entry. Percentage labor and Production Pay remain available.
        </p>
      )}

      {isBlocked && (compensation.allowManualOverride || isAdmin) && onManualRateChange && (
        <div className="flex items-center gap-2 pt-1">
          <Input
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            value={manualRateValue ?? ""}
            onChange={(e) => onManualRateChange(e.target.value)}
            className="h-7 text-xs bg-background text-foreground max-w-[140px]"
            data-testid="input-temporary-manual-tech-rate"
          />
          <span className="text-[11px] opacity-90">Temporary $/hr (this calculation only)</span>
        </div>
      )}

      {isAdmin && tenantId != null && (compensation.rate == null || compensation.source === "tenant_manual_fallback") && (
        <div className="flex items-center gap-2 pt-1 border-t border-current/15">
          <Input
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            value={draftFallback}
            onChange={(e) => setDraftFallback(e.target.value)}
            className="h-7 text-xs bg-background text-foreground max-w-[120px]"
            data-testid="input-admin-save-fallback-rate"
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-7 text-[11px]"
            onClick={handleSaveAdminFallback}
            disabled={savingFallback}
            data-testid="button-admin-save-fallback-rate"
          >
            {savingFallback ? "Saving..." : "Save Tenant Fallback"}
          </Button>
        </div>
      )}
    </div>
  );
}
