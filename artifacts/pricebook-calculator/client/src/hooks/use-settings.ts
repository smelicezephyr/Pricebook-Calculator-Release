import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/routes";
import type { InsertSettings } from "@shared/schema";
import type { TechCompensationSource } from "@shared/pricing";
import { useToast } from "@/hooks/use-toast";
import { computeTenantRecommendedLaborRate } from "@/lib/labor-rate";

export interface TechCompensationState {
  rate: number | null;
  source: TechCompensationSource;
  status:
    | "servicetitan_valid"
    | "servicetitan_partial"
    | "servicetitan_zero"
    | "servicetitan_missing"
    | "missing_permissions"
    | "auth_failure"
    | "api_error"
    | "manual_only_tier"
    | "no_tenant";
  retrievedAt: string | null;
  isStale: boolean;
  ageMs: number | null;
  activeTechCount: number | null;
  positiveRateCount: number | null;
  zeroRateCount: number | null;
  missingRateCount: number | null;
  warningMessage: string | null;
  errorMessage: string | null;
  manualFallbackRate: number | null;
  manualFallbackUpdatedAt: string | null;
  allowManualOverride: boolean;
  blocked: boolean;
}

export function useSettings(tenantId?: number | null) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: [api.settings.get.path, tenantId ?? null],
    queryFn: async () => {
      const res = await fetch(api.settings.get.path, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch settings");
      const settings = api.settings.get.responses[200].parse(await res.json());
      if (tenantId == null) {
        return {
          ...settings,
          techCompensation: {
            rate: null,
            source: "unavailable" as TechCompensationSource,
            status: "no_tenant" as const,
            retrievedAt: null,
            isStale: false,
            ageMs: null,
            activeTechCount: null,
            positiveRateCount: null,
            zeroRateCount: null,
            missingRateCount: null,
            warningMessage: null,
            errorMessage: null,
            manualFallbackRate: null,
            manualFallbackUpdatedAt: null,
            allowManualOverride: Boolean((settings as any).allowManualTechRateOverride),
            blocked: false,
          } satisfies TechCompensationState,
        };
      }

      let rate = 0;
      let techCompensation: TechCompensationState = {
        rate: null,
        source: "unavailable",
        status: "api_error",
        retrievedAt: null,
        isStale: false,
        ageMs: null,
        activeTechCount: null,
        positiveRateCount: null,
        zeroRateCount: null,
        missingRateCount: null,
        warningMessage: null,
        errorMessage: "Unable to retrieve technician compensation for this tenant.",
        manualFallbackRate: null,
        manualFallbackUpdatedAt: null,
        allowManualOverride: Boolean((settings as any).allowManualTechRateOverride),
        blocked: true,
      };
      try {
        const rateResponse = await fetch(`/api/servicetitan/${tenantId}/highest-tech-rate`, { credentials: "include" });
        if (rateResponse.ok) {
          const result = (await rateResponse.json()) as Partial<TechCompensationState> & { rate?: number | null };
          if (typeof result.rate === "number" && Number.isFinite(result.rate) && result.rate > 0) {
            rate = result.rate;
          }
          techCompensation = {
            rate: rate > 0 ? rate : null,
            source: (result.source as TechCompensationSource) ?? (rate > 0 ? "servicetitan" : "unavailable"),
            status: result.status ?? (rate > 0 ? "servicetitan_valid" : "servicetitan_missing"),
            retrievedAt: result.retrievedAt ?? null,
            isStale: Boolean(result.isStale),
            ageMs: typeof result.ageMs === "number" ? result.ageMs : null,
            activeTechCount: result.activeTechCount ?? null,
            positiveRateCount: result.positiveRateCount ?? null,
            zeroRateCount: result.zeroRateCount ?? null,
            missingRateCount: result.missingRateCount ?? null,
            warningMessage: result.warningMessage ?? null,
            errorMessage: result.errorMessage ?? null,
            manualFallbackRate: typeof result.manualFallbackRate === "number" ? result.manualFallbackRate : null,
            manualFallbackUpdatedAt: result.manualFallbackUpdatedAt ?? null,
            allowManualOverride: Boolean(result.allowManualOverride),
            blocked: Boolean(result.blocked ?? rate <= 0),
          };
        }
      } catch {
        // Keep calculations tenant-scoped when payroll is unavailable; never fall back to another tenant's rate.
      }

      return {
        ...settings,
        highestTechRate: rate > 0 ? String(rate) : "0.00",
        laborHourlyRate: rate > 0 ? String(computeTenantRecommendedLaborRate(rate, settings)) : "0.00",
        techCompensation,
      };
    },
  });

  const refreshTechRate = async () => {
    if (tenantId == null) return;
    await fetch(`/api/servicetitan/${tenantId}/highest-tech-rate?refresh=true`, { credentials: "include" }).catch(() => {});
    await queryClient.invalidateQueries({ queryKey: [api.settings.get.path, tenantId] });
  };

  const updateSettingsMutation = useMutation({
    mutationFn: async ({ data, tenantId }: { data: InsertSettings; tenantId?: number }) => {
      const url = tenantId == null
        ? api.settings.update.path
        : `${api.settings.update.path}?tenantId=${encodeURIComponent(tenantId)}`;
      const res = await fetch(url, {
        method: api.settings.update.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });

      if (!res.ok) {
        if (res.status === 400) {
          const error = api.settings.update.responses[400].parse(await res.json());
          throw new Error(error.message);
        }
        throw new Error("Failed to update settings");
      }

      return api.settings.update.responses[200].parse(await res.json());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.settings.get.path] });
      toast({
        title: "Settings Saved",
        description: "Your settings have been saved to your account.",
      });
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const silentUpdateSettingsMutation = useMutation({
    mutationFn: async (data: InsertSettings) => {
      const res = await fetch(api.settings.update.path, {
        method: api.settings.update.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });

      if (!res.ok) throw new Error("Failed to update settings");

      return api.settings.update.responses[200].parse(await res.json());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.settings.get.path] });
    },
  });

  return {
    settings: settingsQuery.data,
    techCompensation: settingsQuery.data?.techCompensation,
    refreshTechRate,
    isLoading: settingsQuery.isLoading,
    isError: settingsQuery.isError,
    updateSettings: (data: InsertSettings, selectedTenantId?: number | null) =>
      updateSettingsMutation.mutate({ data, ...(selectedTenantId != null ? { tenantId: selectedTenantId } : {}) }),
    isUpdating: updateSettingsMutation.isPending,
    silentUpdateSettings: silentUpdateSettingsMutation.mutate,
  };
}
