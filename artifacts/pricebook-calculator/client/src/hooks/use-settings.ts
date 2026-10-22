import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/routes";
import type { InsertSettings } from "@shared/schema";
import { useToast } from "@/hooks/use-toast";
import { computeTenantRecommendedLaborRate } from "@/lib/labor-rate";

export function useSettings(tenantId?: number | null) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: [api.settings.get.path, tenantId ?? null],
    queryFn: async () => {
      const res = await fetch(api.settings.get.path, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch settings");
      const settings = api.settings.get.responses[200].parse(await res.json());
      if (tenantId == null) return settings;

      let rate = 0;
      try {
        const rateResponse = await fetch(`/api/servicetitan/${tenantId}/highest-tech-rate`, { credentials: "include" });
        if (rateResponse.ok) {
          const result = await rateResponse.json() as { rate?: number };
          if (typeof result.rate === "number" && Number.isFinite(result.rate) && result.rate > 0) {
            rate = result.rate;
          }
        }
      } catch {
        // Keep calculations tenant-scoped when payroll is unavailable; never fall back to another tenant's rate.
      }

      return {
        ...settings,
        highestTechRate: rate > 0 ? String(rate) : "0.00",
        laborHourlyRate: rate > 0 ? String(computeTenantRecommendedLaborRate(rate, settings)) : "0.00",
      };
    },
  });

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
    isLoading: settingsQuery.isLoading,
    isError: settingsQuery.isError,
    updateSettings: (data: InsertSettings, selectedTenantId?: number | null) =>
      updateSettingsMutation.mutate({ data, ...(selectedTenantId != null ? { tenantId: selectedTenantId } : {}) }),
    isUpdating: updateSettingsMutation.isPending,
    silentUpdateSettings: silentUpdateSettingsMutation.mutate,
  };
}
