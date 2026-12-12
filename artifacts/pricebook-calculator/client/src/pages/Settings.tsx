import { useSettings } from "@/hooks/use-settings";
import { useTenants } from "@/hooks/use-tenants";
import { useAuth } from "@/contexts/AuthContext";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { insertSettingsSchema, PRICING_DEFAULTS } from "@shared/schema";
import { calculateLaborBillingRate } from "@shared/pricing";
import { Switch } from "@/components/ui/switch";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Location } from "@shared/schema";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage, FormDescription } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Loader2, Save, ArrowLeft, Lock, Calculator, Download, CreditCard, ChevronRight, AlertTriangle } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { ServiceTitanPermissionsGuide } from "@/components/ServiceTitanPermissions";
import type { z } from "zod";

type SettingsFormValues = z.infer<typeof insertSettingsSchema>;

function safeNum(raw: string | null | undefined, fallback: number): number {
  const n = parseFloat(raw ?? "");
  return Number.isNaN(n) ? fallback : n;
}

function computeLaborRateOutputs(values: SettingsFormValues) {
  return calculateLaborBillingRate({
    highestTechRate: safeNum(values.highestTechRate, 0),
    annualPaidHours: safeNum(values.annualPaidHours, PRICING_DEFAULTS.ANNUAL_PAID_HOURS),
    billableUtilizationPercent: safeNum(values.billableUtilizationPercent, PRICING_DEFAULTS.BILLABLE_UTILIZATION_PCT),
    annualTruckFieldCost: safeNum(values.annualTruckFieldCost, PRICING_DEFAULTS.ANNUAL_TRUCK_FIELD_COST),
    laborBurdenPercent: safeNum(values.laborBurdenPercent, PRICING_DEFAULTS.LABOR_BURDEN_PCT),
    targetOverheadPercent: safeNum(values.targetOverheadPercent, PRICING_DEFAULTS.TARGET_OVERHEAD_PCT),
    targetOperatingProfitPercent: safeNum(values.targetOperatingProfitPercent, PRICING_DEFAULTS.TARGET_OPERATING_PROFIT_PCT),
    laborRateRoundingIncrement: safeNum(values.laborRateRoundingIncrement, PRICING_DEFAULTS.ROUNDING_INCREMENT),
  });
}

// Neutral starting defaults for new workspaces (editable per workspace)
const INITIAL_PRICING_FORM_DEFAULTS = {
  annualPaidHours: String(PRICING_DEFAULTS.ANNUAL_PAID_HOURS),
  billableUtilizationPercent: String(PRICING_DEFAULTS.BILLABLE_UTILIZATION_PCT),
  annualTruckFieldCost: String(PRICING_DEFAULTS.ANNUAL_TRUCK_FIELD_COST),
  laborRateRoundingIncrement: String(PRICING_DEFAULTS.ROUNDING_INCREMENT),
  targetOverheadPercent: String(PRICING_DEFAULTS.TARGET_OVERHEAD_PCT),
  laborBurdenPercent: String(PRICING_DEFAULTS.LABOR_BURDEN_PCT),
  commissionBurdenPercent: String(PRICING_DEFAULTS.LABOR_BURDEN_PCT),
  targetOperatingProfitPercent: String(PRICING_DEFAULTS.TARGET_OPERATING_PROFIT_PCT),
  additionalCostPolicy: "pass_through" as const,
  financingRecoveryPolicy: "legacy" as const,
  financingReportingPolicy: "legacy" as const,
  serviceCodePrefix: "",
  requirePriceReveal: false,
  allowManualTechRateOverride: false,
};

export default function Settings() {
  const { settings, isLoading, updateSettings, isUpdating } = useSettings();
  const { tenants } = useTenants();
  const { user, isAdmin } = useAuth();
  const { data: locations = [] } = useQuery<Location[]>({ queryKey: ["/api/locations"] });
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  const [isFetchingRate, setIsFetchingRate] = useState(false);
  const [personalDefaultTenantId, setPersonalDefaultTenantId] = useState<number | null>(null);
  const [savingPersonalPref, setSavingPersonalPref] = useState(false);

  useEffect(() => {
    if (settings) {
      setPersonalDefaultTenantId(settings.defaultTenantId ?? null);
    }
  }, [settings?.defaultTenantId]);

  async function handleSavePersonalDefaultTenant(nextId: number | null) {
    setPersonalDefaultTenantId(nextId);
    setSavingPersonalPref(true);
    try {
      await apiRequest("PUT", "/api/preferences/default-tenant", { defaultTenantId: nextId });
      await queryClient.invalidateQueries({ queryKey: ["/api/settings"] });
      toast({ title: "Preference saved", description: "Your personal default tenant has been updated." });
    } catch (err: any) {
      toast({
        title: "Could not save preference",
        description: err.message || "Unable to update your default tenant.",
        variant: "destructive",
      });
    } finally {
      setSavingPersonalPref(false);
    }
  }

  const form = useForm<SettingsFormValues>({
    resolver: zodResolver(insertSettingsSchema),
    defaultValues: {
      targetMePercent: "23.00",
      salesTaxPercent: "6.35",
      defaultTenantId: null,
      laborMode: "percent",
      laborHourlyRate: "0.00",
      laborPercent: "7.00",
      highestTechRate: "0.00",
      commissionPercent: "10.00",
      financingFeePercent: "6.00",
      grossMarginMinPercent: "52.00",
      ...INITIAL_PRICING_FORM_DEFAULTS,
    },
  });

  useEffect(() => {
    if (settings) {
      const selectedTenantRate = form.getValues("highestTechRate");
      form.reset({
        targetMePercent: settings.targetMePercent,
        salesTaxPercent: settings.salesTaxPercent,
        defaultTenantId: settings.defaultTenantId ?? null,
        laborMode: settings.laborMode,
        laborHourlyRate: settings.laborHourlyRate,
        laborPercent: settings.laborPercent,
        highestTechRate: selectedTenantRate,
        commissionPercent: settings.commissionPercent,
        financingFeePercent: settings.financingFeePercent,
        grossMarginMinPercent: settings.grossMarginMinPercent,
        annualPaidHours: settings.annualPaidHours ?? INITIAL_PRICING_FORM_DEFAULTS.annualPaidHours,
        billableUtilizationPercent: settings.billableUtilizationPercent ?? INITIAL_PRICING_FORM_DEFAULTS.billableUtilizationPercent,
        annualTruckFieldCost: settings.annualTruckFieldCost ?? INITIAL_PRICING_FORM_DEFAULTS.annualTruckFieldCost,
        laborRateRoundingIncrement: settings.laborRateRoundingIncrement ?? INITIAL_PRICING_FORM_DEFAULTS.laborRateRoundingIncrement,
        targetOverheadPercent: settings.targetOverheadPercent ?? INITIAL_PRICING_FORM_DEFAULTS.targetOverheadPercent,
        laborBurdenPercent: settings.laborBurdenPercent ?? INITIAL_PRICING_FORM_DEFAULTS.laborBurdenPercent,
        commissionBurdenPercent: settings.commissionBurdenPercent ?? INITIAL_PRICING_FORM_DEFAULTS.commissionBurdenPercent,
        targetOperatingProfitPercent: settings.targetOperatingProfitPercent ?? INITIAL_PRICING_FORM_DEFAULTS.targetOperatingProfitPercent,
        additionalCostPolicy: settings.additionalCostPolicy ?? "pass_through",
        financingRecoveryPolicy: settings.financingRecoveryPolicy ?? "legacy",
        financingReportingPolicy: settings.financingReportingPolicy ?? "legacy",
        serviceCodePrefix: settings.serviceCodePrefix ?? "",
        requirePriceReveal: settings.requirePriceReveal ?? false,
        allowManualTechRateOverride: (settings as any).allowManualTechRateOverride ?? false,
      });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  const watchedValues = form.watch();
  const liveOutputs = computeLaborRateOutputs(watchedValues);

  // When switching to hourly mode, auto-fill the rate field with the recommended labor rate
  const laborMode = form.watch("laborMode");
  useEffect(() => {
    if (laborMode === "hours" && liveOutputs.recommendedLaborRate > 0) {
      form.setValue("laborHourlyRate", String(liveOutputs.recommendedLaborRate), { shouldDirty: true });
    }
  // Only fire when laborMode changes direction — not on every liveOutputs recalc
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laborMode]);

  // Pick the best available tenant ID: form default → first tenant
  function getActiveTenantId(): number | null {
    const defaultId = form.getValues("defaultTenantId");
    if (defaultId != null && tenants.some((t) => t.id === defaultId)) return defaultId;
    return tenants[0]?.id ?? null;
  }

  async function handleFetchRate() {
    const tenantId = getActiveTenantId();
    if (!tenantId) return;
    setIsFetchingRate(true);
    try {
      const res = await apiRequest("GET", `/api/servicetitan/${tenantId}/highest-tech-rate`);
      const data = await res.json() as { rate: number };
      if (typeof data.rate !== "number" || data.rate <= 0) {
        throw new Error("ServiceTitan returned an unexpected pay rate value. Please enter the rate manually.");
      }
      if (getActiveTenantId() !== tenantId) return;
      form.setValue("highestTechRate", String(data.rate), { shouldDirty: true, shouldValidate: true });
      toast({
        title: "Rate fetched",
        description: `The selected tenant's highest hourly rate is $${data.rate}/hr.`,
      });
    } catch (err: any) {
      toast({
        title: "Could not fetch rate",
        description: err.message ?? "An error occurred while contacting ServiceTitan.",
        variant: "destructive",
      });
    } finally {
      setIsFetchingRate(false);
    }
  }

  // Auto-fetch whenever the page loads and a tenant is available. The server stores
  // this rate only for that tenant, never in workspace-wide settings.
  useEffect(() => {
    if (!settings || !tenants.length) return;
    const tenantId = settings.defaultTenantId ?? tenants[0]?.id;
    if (!tenantId) return;
    apiRequest("GET", `/api/servicetitan/${tenantId}/highest-tech-rate`)
      .then((res) => res.json())
      .then((data: { rate: number }) => {
        if (getActiveTenantId() === tenantId && typeof data.rate === "number" && data.rate > 0) {
          form.setValue("highestTechRate", String(data.rate), { shouldDirty: true, shouldValidate: true });
        }
      })
      .catch(() => {}); // Silent fail — user can still type manually
  // Re-run if the user changes their default tenant; don't re-run on every render
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.defaultTenantId, tenants.length]);

  const onSubmit = (data: SettingsFormValues) => {
    updateSettings(data, getActiveTenantId());
  };

  const formatCurrency = (val: number) =>
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(val);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-8 animate-in fade-in duration-500 pb-20">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-display font-bold text-foreground">Settings</h1>
          <p className="text-muted-foreground mt-1">Configure your default rates and calculation logic.</p>
        </div>
        <Button 
          variant="ghost" 
          onClick={() => setLocation("/")}
          className="md:self-start gap-2 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft size={16} />
          Back to Calculator
        </Button>
      </div>

      <section className="bg-card rounded-2xl border border-border shadow-sm p-5" data-testid="section-workspace-settings">
        <p className="text-[11px] uppercase tracking-[0.18em] font-semibold text-muted-foreground">
          {user?.workspaceRole === "owner" ? "Workspace Settings" : "Workspace Access"}
        </p>
        <Link href="/subscription" className="mt-2 flex items-center justify-between gap-3 rounded-xl border border-border px-4 py-3 hover:border-primary/40 hover:bg-muted/40 transition-colors" data-testid="link-billing-subscription">
          <span className="flex items-center gap-3">
            <CreditCard size={16} className="text-primary" />
            <span>
              <span className="block text-sm font-semibold">
                {user?.workspaceRole === "owner" ? "Billing & Subscription" : "Workspace Access & Switching"}
              </span>
              <span className="block text-xs text-muted-foreground">
                {user?.workspaceRole === "owner"
                  ? "Plan, seats, tenants, invoices, and payment for this workspace"
                  : "View workspace access and switch between your authorized workspaces"}
              </span>
            </span>
          </span>
          <ChevronRight size={16} className="text-muted-foreground" />
        </Link>
      </section>

      {/* Personal Preferences — individually configurable for all roles without modifying workspace standards */}
      {!isAdmin && (
        <section className="bg-card rounded-2xl border border-border shadow-sm p-6 space-y-4" data-testid="section-personal-preferences">
          <div>
            <h2 className="text-lg font-semibold text-primary">Personal Preferences</h2>
            <p className="text-sm text-muted-foreground mt-0.5">
              These preferences apply only to your account and never change workspace-wide financial standards.
            </p>
          </div>
          <div className="max-w-md space-y-2">
            <label className="text-sm font-medium">Default Assigned Tenant</label>
            <Select
              value={personalDefaultTenantId != null ? personalDefaultTenantId.toString() : "none"}
              disabled={savingPersonalPref}
              onValueChange={(v) => handleSavePersonalDefaultTenant(v === "none" ? null : parseInt(v, 10))}
            >
              <SelectTrigger data-testid="select-personal-default-tenant">
                <SelectValue placeholder="Auto-select assigned tenant" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Auto-select assigned tenant</SelectItem>
                {tenants.map((t) => (
                  <SelectItem key={t.id} value={t.id.toString()}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              The assigned tenant pre-selected on your calculator pages.
            </p>
          </div>
        </section>
      )}

      {!isAdmin && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 p-4 flex items-start gap-3 text-sm text-amber-950 dark:text-amber-200" data-testid="banner-settings-readonly">
          <Lock size={16} className="shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Workspace Financial Standards (Read-Only)</p>
            <p className="text-xs mt-0.5 opacity-90">
              You can review your workspace's pricing standards below. Only workspace administrators can modify workspace financial configuration.
            </p>
          </div>
        </div>
      )}

      <div className="bg-card rounded-2xl border border-border shadow-sm overflow-hidden">
        <Form {...form}>
          <form onSubmit={isAdmin ? form.handleSubmit(onSubmit) : (e) => e.preventDefault()}>
            <fieldset disabled={!isAdmin} className={!isAdmin ? "opacity-90" : undefined}>
            
            {/* General Settings */}
            <div className="p-6 border-b border-border">
              <h2 className="text-lg font-semibold mb-4 text-primary">General Configuration</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <FormField
                  control={form.control}
                  name="targetMePercent"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Target M&E Percent</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input {...field} type="number" step="0.01" className="pr-8" />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
                        </div>
                      </FormControl>
                      <FormDescription>Determines the final price markup.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="salesTaxPercent"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Sales Tax Rate</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input {...field} type="number" step="0.01" className="pr-8" />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="defaultTenantId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Default Tenant</FormLabel>
                      <FormControl>
                        <Select
                          value={field.value != null ? field.value.toString() : "none"}
                          onValueChange={(v) => {
                            const id = v === "none" ? null : parseInt(v, 10);
                            field.onChange(id);
                            form.setValue("highestTechRate", "0.00");
                            const rateTenantId = id ?? tenants[0]?.id;
                            if (rateTenantId == null) return;

                            // Sync tax rate from the tenant's linked location
                            const tenant = tenants.find((t) => t.id === id);
                            const loc = tenant?.locationId != null
                              ? locations.find((l) => l.id === tenant.locationId)
                              : undefined;
                            if (loc) {
                              form.setValue("salesTaxPercent", loc.salesTaxPercent.toString(), { shouldDirty: true });
                            }

                            // Immediately fetch the highest tech rate for the selected tenant.
                            // queryClient.fetchQuery reuses any cached result (from TenantTaxSelector
                            // on a calculator page) so it's instant when the data is already warm.
                            queryClient.fetchQuery<{ rate: number }>({
                              queryKey: ["/api/servicetitan", rateTenantId, "highest-tech-rate"],
                              queryFn: () =>
                                apiRequest("GET", `/api/servicetitan/${rateTenantId}/highest-tech-rate`).then((r) => r.json()),
                              staleTime: 60 * 60 * 1000,
                            }).then((data) => {
                              if (getActiveTenantId() === rateTenantId && typeof data.rate === "number" && data.rate > 0) {
                                form.setValue("highestTechRate", String(data.rate), { shouldDirty: true, shouldValidate: true });
                              }
                            }).catch(() => {});
                          }}
                        >
                          <SelectTrigger data-testid="select-default-tenant">
                            <SelectValue placeholder="Auto-detect" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">Auto-detect (email domain match)</SelectItem>
                            {tenants.map((t) => (
                              <SelectItem key={t.id} value={t.id.toString()} data-testid={`option-default-tenant-${t.id}`}>
                                {t.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </FormControl>
                      <FormDescription>The tenant pre-selected on each calculator page.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="grossMarginMinPercent"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Gross Margin Minimum</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input {...field} type="number" step="0.01" className="pr-8" data-testid="input-gross-margin-min" />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
                        </div>
                      </FormControl>
                      <FormDescription>Enforced floor on the GM calculators for Everyone and User roles. Managers and Admins can go below.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
            </div>

            {/* Labor Settings */}
            <div className="p-6 border-b border-border bg-muted/30">
              <h2 className="text-lg font-semibold mb-4 text-primary">Labor Calculations</h2>
              <div className="space-y-6">
                <FormField
                  control={form.control}
                  name="laborMode"
                  render={({ field }) => (
                    <FormItem className="space-y-3">
                      <FormLabel>Calculation Mode</FormLabel>
                      <FormControl>
                        <RadioGroup
                          onValueChange={field.onChange}
                          value={field.value}
                          className="flex flex-col sm:flex-row gap-4"
                        >
                          <FormItem className="flex items-center space-x-3 space-y-0 bg-background p-4 rounded-lg border border-border shadow-sm flex-1">
                            <FormControl>
                              <RadioGroupItem value="percent" />
                            </FormControl>
                            <FormLabel className="font-normal cursor-pointer flex-1">
                              Percentage of Job
                              <span className="block text-xs text-muted-foreground mt-1">Fixed percentage of total price</span>
                            </FormLabel>
                          </FormItem>
                          <FormItem className="flex items-center space-x-3 space-y-0 bg-background p-4 rounded-lg border border-border shadow-sm flex-1">
                            <FormControl>
                              <RadioGroupItem value="hours" />
                            </FormControl>
                            <FormLabel className="font-normal cursor-pointer flex-1">
                              Hourly Rate (per technician)
                              <span className="block text-xs text-muted-foreground mt-1">Based on hours × rate per technician × # of techs</span>
                            </FormLabel>
                          </FormItem>
                        </RadioGroup>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                  <FormField
                    control={form.control}
                    name="laborHourlyRate"
                    render={({ field }) => (
                      <FormItem className={form.watch("laborMode") !== "hours" ? "hidden" : ""}>
                        <FormLabel>Hourly Rate per Technician ($)</FormLabel>
                        <FormControl>
                          <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none">$</span>
                            <Input 
                              type="number"
                              step="0.01"
                              min="0"
                              className="pl-8"
                              data-testid="input-labor-hourly-rate"
                              {...field}
                            />
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="laborPercent"
                    render={({ field }) => (
                      <FormItem className={form.watch("laborMode") !== "percent" ? "hidden" : ""}>
                        <FormLabel>Labor Percent</FormLabel>
                        <FormControl>
                          <div className="relative">
                            <Input 
                              type="number"
                              step="0.01"
                              min="0"
                              className="pr-8"
                              data-testid="input-labor-percent"
                              {...field}
                            />
                            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none">%</span>
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  
                  <FormField
                    control={form.control}
                    name="laborBurdenPercent"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Payroll Burden</FormLabel>
                        <FormControl>
                          <div className="relative">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              max="100"
                              className="pr-8"
                              data-testid="input-labor-burden-percent"
                              {...field}
                            />
                            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none">%</span>
                          </div>
                        </FormControl>
                        <FormDescription>Employer taxes &amp; benefits on top of wages.</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="highestTechRate"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Highest Tech Pay Rate</FormLabel>
                        <FormControl>
                          <div className="flex gap-2">
                            <div className="relative flex-1">
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none">$</span>
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                className="pl-8"
                                data-testid="input-highest-tech-rate-setting"
                                {...field}
                              />
                            </div>
                            {tenants.length > 0 && (
                              <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                className="shrink-0"
                                title="Refresh rate from ServiceTitan"
                                data-testid="button-fetch-tech-rate"
                                disabled={isFetchingRate}
                                onClick={handleFetchRate}
                              >
                                {isFetchingRate ? <Loader2 size={15} className="animate-spin" /> : <Download size={15} />}
                              </Button>
                            )}
                          </div>
                        </FormControl>
                        <FormDescription>Highest-paid technician's hourly wage — drives the recommended labor rate below.</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>
            </div>

            {/* Labor Rate Standards */}
            <div className="p-6 border-b border-border">
              <h2 className="text-lg font-semibold mb-1 text-primary">Labor Rate Standards</h2>
              <p className="text-sm text-muted-foreground mb-5">
                Inputs below are used to build a fully-loaded technician labor rate from the ground up. The Repair calculators use the Recommended Labor Rate as their default.
              </p>

              {/* Workspace Operating Assumptions */}
              <div className="rounded-xl border border-border bg-muted/40 p-4 mb-4">
                <div className="flex items-center gap-2 mb-3">
                  <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Operating Assumptions</span>
                  <span className="ml-auto text-xs text-muted-foreground">Workspace-configurable labor rate inputs</span>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <FormField
                    control={form.control}
                    name="annualPaidHours"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Annual Paid Hours</FormLabel>
                        <FormControl>
                          <Input type="number" step="1" min="1" data-testid="input-annual-paid-hours" {...field} />
                        </FormControl>
                        <FormDescription className="text-[10px]">Default: 40 hrs/wk × 52 wks</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="billableUtilizationPercent"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Billable Utilization (%)</FormLabel>
                        <FormControl>
                          <Input type="number" step="0.5" min="1" max="100" data-testid="input-billable-utilization" {...field} />
                        </FormControl>
                        <FormDescription className="text-[10px]">Billable portion of paid hours</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="annualTruckFieldCost"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Annual Truck / Field Cost ($)</FormLabel>
                        <FormControl>
                          <Input type="number" step="100" min="0" data-testid="input-truck-cost" {...field} />
                        </FormControl>
                        <FormDescription className="text-[10px]">Fuel, insurance, maintenance</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="laborRateRoundingIncrement"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Rounding Increment ($)</FormLabel>
                        <FormControl>
                          <Input type="number" step="1" min="0" data-testid="input-rounding-increment" {...field} />
                        </FormControl>
                        <FormDescription className="text-[10px]">Rounds recommended rate up</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>

              {/* Financial Targets */}
              <div className="rounded-xl border border-border bg-muted/40 p-4 mb-4">
                <div className="flex items-center gap-2 mb-3">
                  <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Financial Targets
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    Workspace-configurable overhead and operating profit targets
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <FormField
                    control={form.control}
                    name="targetOverheadPercent"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Target Overhead (%)</FormLabel>
                        <FormControl>
                          <Input type="number" step="0.5" min="0" max="99" data-testid="input-target-overhead" {...field} />
                        </FormControl>
                        <FormDescription className="text-[10px]">% of revenue for company overhead</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="targetOperatingProfitPercent"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">Target Operating Profit (%)</FormLabel>
                        <FormControl>
                          <Input type="number" step="0.5" min="0" max="99" data-testid="input-target-op-profit" {...field} />
                        </FormControl>
                        <FormDescription className="text-[10px]">Target operating profit after costs and overhead</FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>

              {/* Live Output Panel */}
              <div className="rounded-xl border border-border bg-muted/20 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <Calculator size={15} className="text-foreground" />
                  <span className="text-xs font-bold text-foreground uppercase tracking-wider">Live Calculation Results</span>
                </div>
                {!liveOutputs.isComplete && (
                  <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 p-3 flex items-start gap-2.5 text-xs text-amber-950 dark:text-amber-200" data-testid="warning-labor-rate-incomplete">
                    <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600" />
                    <div>
                      <p className="font-semibold">Incomplete labor rate calculation — technician pay rate required</p>
                      <p className="mt-0.5">
                        {liveOutputs.missingInputs.includes("highestTechRate")
                          ? "Highest technician pay rate is missing ($0.00). Fetch from ServiceTitan or enter a manual pay rate above before relying on a recommended customer billing rate. Truck/field cost alone is not a fully loaded labor rate."
                          : "One or more required operating assumptions are missing or invalid. Verify paid hours, billable utilization, overhead, and operating profit targets."}
                      </p>
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div>
                    <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">Annual Billable Hours</p>
                    <p className="text-lg font-bold text-foreground" data-testid="output-annual-billable-hours">
                      {liveOutputs.annualBillableHours > 0 ? liveOutputs.annualBillableHours.toFixed(0) : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">
                      {liveOutputs.isComplete ? "Burdened Direct Cost / Billable Hr" : "Truck Cost Only / Billable Hr"}
                    </p>
                    <p className="text-lg font-bold text-foreground" data-testid="output-direct-cost-per-hr">
                      {liveOutputs.directCostPerBillableHour > 0 ? formatCurrency(liveOutputs.directCostPerBillableHour) : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold text-primary uppercase tracking-wider mb-0.5">Recommended Customer Billing Rate</p>
                    <p className="text-2xl font-bold text-primary" data-testid="output-recommended-labor-rate">
                      {liveOutputs.isComplete && liveOutputs.recommendedLaborRate > 0
                        ? formatCurrency(liveOutputs.recommendedLaborRate)
                        : "Incomplete"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">Implied Wage Multiplier</p>
                    <p className="text-lg font-bold text-foreground" data-testid="output-wage-multiplier">
                      {liveOutputs.isComplete && liveOutputs.impliedWageMultiplier > 0 ? `${liveOutputs.impliedWageMultiplier.toFixed(2)}×` : "—"}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Fees & Commissions */}
            <div className="p-6 border-b border-border bg-muted/30">
              <h2 className="text-lg font-semibold mb-4 text-primary">Fees & Commissions</h2>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <FormField
                  control={form.control}
                  name="commissionPercent"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Commission Rate</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input {...field} type="number" step="0.01" className="pr-8" />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                
                <FormField
                  control={form.control}
                  name="commissionBurdenPercent"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Commission Burden</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input {...field} type="number" step="0.01" min="0" max="100" className="pr-8" data-testid="input-commission-burden-percent" />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                
                <FormField
                  control={form.control}
                  name="financingFeePercent"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Financing Fee</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input {...field} type="number" step="0.01" className="pr-8" />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground">%</span>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
            </div>

            {/* Financial Policies & Workflow Preferences (Phase 2) */}
            <div className="p-6 border-b border-border">
              <h2 className="text-lg font-semibold mb-1 text-primary">Financial Policies &amp; Workflow Preferences</h2>
              <p className="text-sm text-muted-foreground mb-5">
                Configure how additional direct job costs and financing fees participate in pricing and gross margin reporting. Changes apply to new calculations and pushes without altering historical records.
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
                <FormField
                  control={form.control}
                  name="additionalCostPolicy"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Additional Direct Costs</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value ?? "pass_through"}>
                        <FormControl>
                          <SelectTrigger data-testid="select-additional-cost-policy">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="margin_inclusive">Margin-Inclusive (apply Target GM)</SelectItem>
                          <SelectItem value="pass_through">Pass-Through (recover at cost)</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormDescription>
                        Controls whether subcontractor, crane, and permit costs participate in the System GM target margin solve.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="financingRecoveryPolicy"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Financing Cost Recovery</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value ?? "legacy"}>
                        <FormControl>
                          <SelectTrigger data-testid="select-financing-recovery-policy">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="recover">Recover in Selling Price</SelectItem>
                          <SelectItem value="exclude">Exclude from Selling Price</SelectItem>
                          <SelectItem value="legacy">Method-Specific (Legacy)</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormDescription>
                        Controls whether financing fees are built into the selling-price denominator.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="financingReportingPolicy"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Financing Margin Reporting</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value ?? "legacy"}>
                        <FormControl>
                          <SelectTrigger data-testid="select-financing-reporting-policy">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="include_in_cogs">Include in Gross Margin (COGS)</SelectItem>
                          <SelectItem value="separate_expense">Report Separately (Post-Financing Contribution)</SelectItem>
                          <SelectItem value="legacy">Method-Specific (Legacy)</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormDescription>
                        Controls whether financing reduces reported Gross Margin or is displayed separately.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <FormField
                  control={form.control}
                  name="serviceCodePrefix"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Service Code Prefix (Optional)</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          value={field.value ?? ""}
                          placeholder="e.g., HVAC- or REP-"
                          maxLength={20}
                          data-testid="input-service-code-prefix"
                        />
                      </FormControl>
                      <FormDescription>
                        Optional prefix suggested when creating new ServiceTitan pricebook tasks.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="requirePriceReveal"
                  render={({ field }) => (
                    <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3.5">
                      <div className="space-y-0.5 pr-4">
                        <FormLabel>Require Job Reference Before Price Reveal</FormLabel>
                        <FormDescription>
                          When enabled, non-admin team members must log a job reference before viewing calculated selling prices.
                        </FormDescription>
                      </div>
                      <FormControl>
                        <Switch
                          checked={Boolean(field.value)}
                          onCheckedChange={field.onChange}
                          data-testid="switch-require-price-reveal"
                        />
                      </FormControl>
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name={"allowManualTechRateOverride" as any}
                  render={({ field }) => (
                    <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3.5 md:col-span-2">
                      <div className="space-y-0.5 pr-4">
                        <FormLabel>Allow Temporary Manual Technician Pay Rate</FormLabel>
                        <FormDescription>
                          When enabled, non-admin users may enter a temporary hourly technician pay rate for an individual calculation if ServiceTitan compensation and tenant fallback are unavailable. Persistent tenant fallbacks always remain administrator-only.
                        </FormDescription>
                      </div>
                      <FormControl>
                        <Switch
                          checked={Boolean(field.value)}
                          onCheckedChange={field.onChange}
                          data-testid="switch-allow-manual-tech-rate"
                        />
                      </FormControl>
                    </FormItem>
                  )}
                />
              </div>
            </div>

            </fieldset>

            {/* Action Bar — workspace administrators only */}
            {isAdmin && (
              <div className="p-6 bg-muted/50 border-t border-border flex justify-end gap-4">
                <Button type="button" variant="outline" onClick={() => form.reset()}>
                  Discard Changes
                </Button>
                <Button type="submit" disabled={isUpdating} className="min-w-[140px]" data-testid="button-save-settings">
                  {isUpdating ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Saving...
                    </>
                  ) : (
                    <>
                      <Save className="mr-2 h-4 w-4" />
                      Save Settings
                    </>
                  )}
                </Button>
              </div>
            )}
            
          </form>
        </Form>
      </div>

      {isAdmin && (
        <section id="servicetitan-connections" className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-sm">
          <div>
            <h2 className="text-lg font-semibold text-primary">ServiceTitan Connections</h2>
            <p className="mt-1 text-sm text-muted-foreground">Required API Permissions</p>
          </div>
          <ServiceTitanPermissionsGuide />
        </section>
      )}

    </div>
  );
}
