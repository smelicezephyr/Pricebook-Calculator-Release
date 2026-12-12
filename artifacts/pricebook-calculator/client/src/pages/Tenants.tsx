import { useState } from "react";
import { useTenants } from "@/hooks/use-tenants";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage, FormDescription } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { insertTenantSchema, updateTenantSchema } from "@shared/schema";

const createTenantFormSchema = insertTenantSchema.and(
  z.object({
    name: z.string().trim().min(1, "Display name is required"),
    tenantId: z.string().trim().min(1, "Tenant ID is required"),
    clientId: z.string().trim().min(1, "Client ID is required"),
    clientSecret: z.string().trim().min(1, "Client secret is required"),
    zipCode: z.string().trim().regex(/^\d{5}$/, "Enter a 5-digit ZIP code"),
  }),
);

const editTenantFormSchema = updateTenantSchema.and(
  z.object({
    zipCode: z.union([z.literal(""), z.string().trim().regex(/^\d{5}$/, "Enter a 5-digit ZIP code")]).optional(),
  }),
);

interface SharedCredentialStatus {
  hasServiceTitanAppKey: boolean;
  hasExternalDataApplicationGuid: boolean;
}

function SharedCredentialsCard() {
  const { data: status, isLoading, isError, refetch } = useQuery<SharedCredentialStatus>({ queryKey: ["/api/workspace/servicetitan"] });
  const [appKeyInput, setAppKeyInput] = useState("");
  const [guidInput, setGuidInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const save = async () => {
    const appKey = appKeyInput.trim();
    const externalDataApplicationGuid = guidInput.trim();
    if (!appKey && !externalDataApplicationGuid) {
      setMessage({ ok: false, text: "Enter a new application key or External Data Application GUID to replace the saved value." });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const response = await apiRequest("PUT", "/api/workspace/servicetitan", {
        ...(appKey ? { appKey } : {}),
        ...(externalDataApplicationGuid ? { externalDataApplicationGuid } : {}),
      });
      const result: SharedCredentialStatus = await response.json();
      queryClient.setQueryData(["/api/workspace/servicetitan"], result);
      setMessage({ ok: true, text: "Shared credentials updated. Saved values are encrypted and never shown." });
    } catch (err: any) {
      setMessage({ ok: false, text: err?.message || "Unable to update shared credentials." });
    } finally {
      setAppKeyInput("");
      setGuidInput("");
      setSaving(false);
    }
  };

  const savedLabel = (saved?: boolean) => (saved ? "Saved securely" : "Not set");

  return (
    <Card data-testid="card-shared-credentials">
      <CardHeader className="py-4">
        <CardTitle className="text-lg flex items-center gap-2"><KeyRound size={18} />Shared application credentials</CardTitle>
        <p className="text-sm text-muted-foreground">Used by every tenant in this workspace. Leave a field blank to keep the saved value.</p>
      </CardHeader>
      <CardContent className="pt-0 space-y-4">
        {isLoading ? (
          <div className="h-10 rounded-md bg-muted animate-pulse" />
        ) : isError ? (
          <div className="flex items-center justify-between gap-2 p-3 rounded-md text-sm bg-destructive/10 text-destructive">
            <span>Unable to load shared credential status.</span>
            <Button variant="outline" size="sm" onClick={() => refetch()} data-testid="button-retry-shared-credentials">Retry</Button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-sm font-medium flex items-center justify-between" htmlFor="shared-app-key">
                Application key
                <span className="text-xs text-muted-foreground" data-testid="status-app-key">{savedLabel(status?.hasServiceTitanAppKey)}</span>
              </label>
              <Input id="shared-app-key" type="password" autoComplete="off" value={appKeyInput} onChange={(e) => setAppKeyInput(e.target.value)} placeholder={status?.hasServiceTitanAppKey ? "Enter a new value to replace" : "ServiceTitan App Key"} data-testid="input-shared-app-key" />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium flex items-center justify-between" htmlFor="shared-guid">
                External Data Application GUID
                <span className="text-xs text-muted-foreground" data-testid="status-external-guid">{savedLabel(status?.hasExternalDataApplicationGuid)}</span>
              </label>
              <Input id="shared-guid" type="password" autoComplete="off" value={guidInput} onChange={(e) => setGuidInput(e.target.value)} placeholder={status?.hasExternalDataApplicationGuid ? "Enter a new value to replace" : "External Data GUID"} data-testid="input-shared-external-guid" />
            </div>
          </div>
        )}
        {message && (
          <div className={`flex items-start gap-2 p-3 rounded-md text-sm ${message.ok ? "bg-emerald-500/10 text-emerald-700" : "bg-destructive/10 text-destructive"}`} data-testid="text-shared-credentials-result">
            {message.ok ? <CheckCircle2 size={16} className="mt-0.5 flex-shrink-0" /> : <XCircle size={16} className="mt-0.5 flex-shrink-0" />}
            <p>{message.text}</p>
          </div>
        )}
        <div className="flex justify-end">
          <Button onClick={save} disabled={saving || isLoading || isError} className="gap-2" data-testid="button-save-shared-credentials">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            Update credentials
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
import { Loader2, Plus, Trash2, Edit, Building2, ArrowLeft, Plug, CheckCircle2, XCircle, ChevronUp, ChevronDown, ChevronsUp, ChevronsDown, MapPin, KeyRound } from "lucide-react";
import { useLocation } from "wouter";
import { z } from "zod";
import type { Tenant, Location } from "@shared/schema";
import { ServiceTitanPermissionsGuide } from "@/components/ServiceTitanPermissions";
import { apiRequest, queryClient } from "@/lib/queryClient";

type CreateTenantFormValues = z.infer<typeof insertTenantSchema>;
type UpdateTenantFormValues = z.infer<typeof updateTenantSchema>;

interface TestResult {
  success: boolean;
  message: string;
}

export default function Tenants() {
  const { tenants, isLoading, createTenant, updateTenant, deleteTenant, reorderTenants, isCreating, isUpdating, isReordering } = useTenants();
  const { data: locationsList = [] } = useQuery<Location[]>({ queryKey: ["/api/locations"] });
  const moveUp = (index: number) => {
    if (index <= 0) return;
    const newOrder = [...tenants.map(t => t.id)];
    [newOrder[index - 1], newOrder[index]] = [newOrder[index], newOrder[index - 1]];
    reorderTenants(newOrder);
  };

  const moveDown = (index: number) => {
    if (index >= tenants.length - 1) return;
    const newOrder = [...tenants.map(t => t.id)];
    [newOrder[index], newOrder[index + 1]] = [newOrder[index + 1], newOrder[index]];
    reorderTenants(newOrder);
  };

  const moveToTop = (index: number) => {
    if (index <= 0) return;
    const newOrder = [...tenants.map(t => t.id)];
    const [item] = newOrder.splice(index, 1);
    newOrder.unshift(item);
    reorderTenants(newOrder);
  };

  const moveToBottom = (index: number) => {
    if (index >= tenants.length - 1) return;
    const newOrder = [...tenants.map(t => t.id)];
    const [item] = newOrder.splice(index, 1);
    newOrder.push(item);
    reorderTenants(newOrder);
  };
  const [, setLocation] = useLocation();
  const [isOpen, setIsOpen] = useState(false);
  const [editingTenant, setEditingTenant] = useState<Tenant | null>(null);
  const [testingTenantId, setTestingTenantId] = useState<number | null>(null);
  const [testResults, setTestResults] = useState<Record<number, TestResult>>({});

  // Use different schema for create vs edit
  const formSchema = editingTenant ? editTenantFormSchema : createTenantFormSchema;

  const form = useForm<CreateTenantFormValues | UpdateTenantFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      name: "",
      tenantId: "",
      clientId: "",
      clientSecret: "",
      appKey: "",
      zipCode: "",
      isActive: true,
    } as any,
  });

  const openCreate = () => {
    setEditingTenant(null);
    form.reset({
      name: "",
      tenantId: "",
      clientId: "",
      clientSecret: "",
      appKey: "",
      zipCode: "",
      locationId: null,
      isActive: true,
      afterHoursMultiplier: 1.5,
      afterHoursTechPayMultiplier: 1.5,
      manualTechRateFallback: "",
    } as any);
    setIsOpen(true);
  };

  const openEdit = async (tenant: Tenant) => {
    setEditingTenant(tenant);
    form.reset({
      name: tenant.name,
      tenantId: tenant.tenantId,
      clientId: "",
      clientSecret: "",
      appKey: "",
      zipCode: (tenant as any).zipCode ?? "",
      locationId: tenant.locationId ?? null,
      isActive: tenant.isActive,
      afterHoursMultiplier: (tenant as any).afterHoursMultiplier ?? 1.5,
      afterHoursTechPayMultiplier: (tenant as any).afterHoursTechPayMultiplier ?? 1.5,
      manualTechRateFallback: (tenant as any).manualTechRateFallback ?? "",
    } as any);
    setIsOpen(true);
  };

  const testConnection = async (tenantId: number) => {
    setTestingTenantId(tenantId);
    setTestResults(prev => ({ ...prev, [tenantId]: { success: false, message: "Testing..." } }));
    
    try {
      const response = await apiRequest("POST", `/api/servicetitan/${tenantId}/test`);
      const result: TestResult = await response.json();
      setTestResults(prev => ({ ...prev, [tenantId]: result }));
    } catch (err: any) {
      setTestResults(prev => ({ 
        ...prev, 
        [tenantId]: { 
          success: false, 
          message: err.message || "Failed to test connection" 
        } 
      }));
    } finally {
      setTestingTenantId(null);
    }
  };

  const onSubmit = (data: CreateTenantFormValues | UpdateTenantFormValues) => {
    if (editingTenant) {
      const changes: Record<string, unknown> = { ...data };
      delete changes.appKey;
      if (!changes.clientId) delete changes.clientId;
      if (!changes.clientSecret) delete changes.clientSecret;
      if (!changes.zipCode) delete changes.zipCode;
      updateTenant({ id: editingTenant.id, data: changes as UpdateTenantFormValues });
    } else {
      createTenant(data as CreateTenantFormValues);
    }
    setIsOpen(false);
  };

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6 animate-in fade-in duration-500 pb-20">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-display font-bold text-foreground">ServiceTitan Connections</h1>
          <p className="text-muted-foreground mt-1">Manage your ServiceTitan API connections.</p>
        </div>
        <div className="flex gap-2">
          <Button 
            variant="ghost" 
            onClick={() => setLocation("/")}
            className="gap-2 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft size={16} />
            Back
          </Button>
          <Button onClick={openCreate} className="gap-2" data-testid="button-add-tenant">
            <Plus size={16} />
            Add Tenant
          </Button>
        </div>
      </div>

      <SharedCredentialsCard />
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Required API Permissions</CardTitle>
        </CardHeader>
        <CardContent>
          <ServiceTitanPermissionsGuide />
        </CardContent>
      </Card>

      {tenants.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center justify-center py-12">
            <Building2 className="w-12 h-12 text-muted-foreground mb-4" />
            <h3 className="text-lg font-semibold mb-2">No tenants configured</h3>
            <p className="text-muted-foreground text-center mb-4">
              Add your first ServiceTitan tenant to start syncing pricebook data.
            </p>
            <Button onClick={openCreate} className="gap-2">
              <Plus size={16} />
              Add Tenant
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4">
          {tenants.map((tenant, index) => (
            <Card key={tenant.id} className="overflow-hidden">
              <CardHeader className="flex flex-row items-center justify-between gap-4 py-4">
                <div className="flex items-center gap-3">
                  {/* Reorder controls */}
                  <div className="flex flex-col mr-2">
                    <button
                      type="button"
                      className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      onClick={() => moveToTop(index)}
                      disabled={index === 0 || isReordering}
                      title="Move to top"
                      data-testid={`button-move-top-${tenant.id}`}
                    >
                      <ChevronsUp size={14} />
                    </button>
                    <button
                      type="button"
                      className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      onClick={() => moveUp(index)}
                      disabled={index === 0 || isReordering}
                      title="Move up"
                      data-testid={`button-move-up-${tenant.id}`}
                    >
                      <ChevronUp size={14} />
                    </button>
                    <button
                      type="button"
                      className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      onClick={() => moveDown(index)}
                      disabled={index === tenants.length - 1 || isReordering}
                      title="Move down"
                      data-testid={`button-move-down-${tenant.id}`}
                    >
                      <ChevronDown size={14} />
                    </button>
                    <button
                      type="button"
                      className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      onClick={() => moveToBottom(index)}
                      disabled={index === tenants.length - 1 || isReordering}
                      title="Move to bottom"
                      data-testid={`button-move-bottom-${tenant.id}`}
                    >
                      <ChevronsDown size={14} />
                    </button>
                  </div>
                  <div className={`w-3 h-3 rounded-full ${tenant.isActive ? 'bg-emerald-500' : 'bg-gray-400'}`} />
                  <CardTitle className="text-lg">{tenant.name}</CardTitle>
                </div>
                <div className="flex gap-2">
                  <Button 
                    variant="outline" 
                    size="sm"
                    onClick={() => testConnection(tenant.id)}
                    disabled={testingTenantId === tenant.id}
                    className="gap-2"
                    data-testid={`button-test-connection-${tenant.id}`}
                  >
                    {testingTenantId === tenant.id ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Plug size={14} />
                    )}
                    Test Connection
                  </Button>
                  <Button variant="ghost" size="icon" onClick={() => openEdit(tenant)} data-testid={`button-edit-tenant-${tenant.id}`}>
                    <Edit size={16} />
                  </Button>
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    onClick={() => deleteTenant(tenant.id)}
                    className="text-destructive hover:text-destructive"
                    data-testid={`button-delete-tenant-${tenant.id}`}
                  >
                    <Trash2 size={16} />
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="pt-0 pb-4 space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                  <div>
                    <p className="text-muted-foreground text-xs font-medium mb-1">Tenant ID</p>
                    <p className="font-mono">{tenant.tenantId}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground text-xs font-medium mb-1">Client ID</p>
                    <p className="font-mono truncate">{tenant.clientId}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground text-xs font-medium mb-1">Client Secret</p>
                    <p className="font-mono text-muted-foreground">Saved securely</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground text-xs font-medium mb-1">Location</p>
                    <p className="flex items-center gap-1" data-testid={`text-tenant-location-${tenant.id}`}>
                      <MapPin size={12} className="text-muted-foreground" />
                      {tenant.locationId 
                        ? locationsList.find(l => l.id === tenant.locationId)?.name || "Unknown"
                        : <span className="text-muted-foreground">Not set</span>
                      }
                    </p>
                  </div>
                </div>
                
                {/* Test Result Display */}
                {testResults[tenant.id] && (
                  <div className={`flex items-start gap-2 p-3 rounded-md text-sm ${
                    testResults[tenant.id].success 
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' 
                      : 'bg-destructive/10 text-destructive'
                  }`}>
                    {testResults[tenant.id].success ? (
                      <CheckCircle2 size={16} className="mt-0.5 flex-shrink-0" />
                    ) : (
                      <XCircle size={16} className="mt-0.5 flex-shrink-0" />
                    )}
                    <p data-testid={`text-test-result-${tenant.id}`}>{testResults[tenant.id].message}</p>
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{editingTenant ? "Edit Tenant" : "Add Tenant"}</DialogTitle>
          </DialogHeader>
          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Display Name</FormLabel>
                    <FormControl>
                      <Input {...field} placeholder="e.g., Main Company" data-testid="input-tenant-name" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="tenantId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Tenant ID</FormLabel>
                    <FormControl>
                      <Input {...field} placeholder="ServiceTitan Tenant ID" data-testid="input-tenant-id" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {editingTenant && (
                <p className="text-sm text-muted-foreground bg-muted p-3 rounded-md">
                  Saved credentials are never shown here. Leave Client ID and Client Secret blank to keep the saved values, or enter new values to replace them. The shared application key is managed at the workspace level.
                </p>
              )}
              <FormField
                control={form.control}
                name="clientId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Client ID {editingTenant && <span className="text-muted-foreground font-normal">(optional)</span>}</FormLabel>
                    <FormControl>
                      <Input {...field} placeholder={editingTenant ? "Leave blank to keep existing" : "OAuth Client ID"} data-testid="input-client-id" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="clientSecret"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Client Secret {editingTenant && <span className="text-muted-foreground font-normal">(optional)</span>}</FormLabel>
                    <FormControl>
                      <Input {...field} type="password" placeholder={editingTenant ? "Leave blank to keep existing" : "OAuth Client Secret"} data-testid="input-client-secret" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={"zipCode" as any}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Business ZIP Code {editingTenant && <span className="text-muted-foreground font-normal">(optional)</span>}</FormLabel>
                    <FormControl>
                      <Input {...field} value={field.value ?? ""} inputMode="numeric" maxLength={5} placeholder={editingTenant ? "Leave blank to keep existing" : "5-digit ZIP code"} data-testid="input-tenant-zip" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="locationId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Location</FormLabel>
                    <Select
                      value={field.value ? String(field.value) : "none"}
                      onValueChange={(val) => field.onChange(val === "none" ? null : Number(val))}
                    >
                      <FormControl>
                        <SelectTrigger data-testid="select-tenant-location">
                          <SelectValue placeholder="Select a location" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="none">No location</SelectItem>
                        {locationsList.map((loc) => (
                          <SelectItem key={loc.id} value={String(loc.id)}>
                            {loc.name} ({loc.salesTaxPercent}%)
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormDescription>Assigns a sales tax rate to this tenant</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <FormField
                  control={form.control}
                  name={"afterHoursMultiplier" as any}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="flex items-center gap-1.5 text-red-600 font-bold">
                        After Hours Selling Price Multiplier
                      </FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          step="0.01"
                          min="1"
                          {...field}
                          value={field.value ?? 1.5}
                          onChange={(e) => field.onChange(parseFloat(e.target.value) || 1.5)}
                          data-testid="input-after-hours-multiplier"
                        />
                      </FormControl>
                      <FormDescription>
                        Applied once to the normal-hours selling price when After Hours is active (default 1.5).
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name={"afterHoursTechPayMultiplier" as any}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="flex items-center gap-1.5 font-bold">
                        After Hours Technician Pay Multiplier
                      </FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          step="0.01"
                          min="1"
                          {...field}
                          value={field.value ?? 1.5}
                          onChange={(e) => field.onChange(parseFloat(e.target.value) || 1.5)}
                          data-testid="input-after-hours-tech-pay-multiplier"
                        />
                      </FormControl>
                      <FormDescription>
                        Applied to hourly technician pay before payroll burden in After Hours mode (default 1.5).
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={form.control}
                name={"manualTechRateFallback" as any}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Manual Technician Pay Fallback ($/hr, Optional)</FormLabel>
                    <FormControl>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="0.00"
                        {...field}
                        value={field.value ?? ""}
                        onChange={(e) => field.onChange(e.target.value === "" ? null : e.target.value)}
                        data-testid="input-manual-tech-rate-fallback"
                      />
                    </FormControl>
                    <FormDescription>
                      Used only when ServiceTitan cannot return a valid positive hourly pay rate for this tenant. ServiceTitan automatically takes priority again once valid compensation is available.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="flex justify-end gap-2 pt-4">
                <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={isCreating || isUpdating} data-testid="button-submit-tenant">
                  {(isCreating || isUpdating) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {editingTenant ? "Update" : "Add"} Tenant
                </Button>
              </div>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
