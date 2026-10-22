import { useEffect, useMemo, useState } from "react";
import { useClerk } from "@clerk/react";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  CircleAlert,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LockKeyhole,
  LogOut,
  MapPin,
  ShieldCheck,
} from "lucide-react";
import { clearAuthSessionMarker, useAuth } from "@/contexts/AuthContext";
import { ServiceTitanPermissionsGuide } from "@/components/ServiceTitanPermissions";

type ConnectionStatus =
  | "not_tested"
  | "connected"
  | "invalid_credentials"
  | "tenant_mismatch"
  | "missing_information"
  | "insufficient_permissions"
  | "unavailable";

type TaxStatus = "pending" | "verified" | "manual" | "ambiguous" | "unavailable";

interface TenantDraft {
  id: number | null;
  position: number;
  name: string;
  tenantId: string;
  zipCode: string;
  clientId: string;
  hasClientSecret: boolean;
  connectionStatus: ConnectionStatus;
  connectionMessage: string | null;
  taxStreet: string | null;
  taxCity: string | null;
  taxState: string | null;
  taxCounty: string | null;
  taxJurisdiction: string | null;
  taxStateRate: string | null;
  taxCountyRate: string | null;
  taxCityRate: string | null;
  taxDistrictRate: string | null;
  combinedTaxRate: string | null;
  taxRateSource: "taxjar" | "manual" | "servicetitan" | null;
  taxStatus: TaxStatus;
  taxRetrievedAt: string | null;
  taxEffectiveDate: string | null;
  taxManualOverride: boolean;
  taxLastVerifiedAt: string | null;
}

interface OnboardingData {
  workspace: {
    id: number;
    name: string;
    onboardingStatus: "not_started" | "in_progress" | "complete";
    onboardingStep: number;
    tenantCount: number;
    hasServiceTitanAppKey: boolean;
    hasExternalDataApplicationGuid: boolean;
    serviceTitanScopesAcknowledged: boolean;
  };
  tenants: TenantDraft[];
}

const steps = [
  "Workspace",
  "Tenants",
  "API permissions",
  "App credentials",
  "Tenant details",
  "Connection test",
  "Sales tax",
  "Review",
];

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.message || "The request could not be completed.");
  }
  return body as T;
}

function TextField({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  hint,
  readOnly = false,
}: {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  type?: string;
  hint?: string;
  readOnly?: boolean;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-slate-800">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
        placeholder={placeholder}
        readOnly={readOnly}
        className={`w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 outline-none transition focus:border-blue-500 focus:ring-4 focus:ring-blue-100 ${
          readOnly ? "bg-slate-50 text-slate-500" : ""
        }`}
      />
      {hint && <span className="block text-xs leading-5 text-slate-500">{hint}</span>}
    </label>
  );
}

function StatusPill({ status, children }: { status: "good" | "warning" | "muted"; children: React.ReactNode }) {
  const styles = {
    good: "bg-emerald-50 text-emerald-700 ring-emerald-200",
    warning: "bg-amber-50 text-amber-800 ring-amber-200",
    muted: "bg-slate-100 text-slate-600 ring-slate-200",
  };
  return <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${styles[status]}`}>{children}</span>;
}

export default function Onboarding() {
  const { user, isSuperAdmin } = useAuth();
  const { signOut } = useClerk();
  const [data, setData] = useState<OnboardingData | null>(null);
  const [step, setStep] = useState(1);
  const [workspaceName, setWorkspaceName] = useState("");
  const [tenantCount, setTenantCount] = useState(1);
  const [appKey, setAppKey] = useState("");
  const [externalGuid, setExternalGuid] = useState("");
  const [scopeAcknowledged, setScopeAcknowledged] = useState(false);
  const [tenants, setTenants] = useState<TenantDraft[]>([]);
  const [secretInputs, setSecretInputs] = useState<Record<number, string>>({});
  const [manualRates, setManualRates] = useState<Record<number, string>>({});
  const [manualJurisdictions, setManualJurisdictions] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testingTenant, setTestingTenant] = useState<number | null>(null);
  const [taxLookupTenant, setTaxLookupTenant] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [accountIdCopied, setAccountIdCopied] = useState(false);

  async function copyAccountId() {
    if (!user?.clerkUserId) return;
    try {
      await navigator.clipboard.writeText(user.clerkUserId);
      setAccountIdCopied(true);
    } catch {
      const field = document.getElementById("onboarding-clerk-user-id") as HTMLInputElement | null;
      field?.focus();
      field?.select();
      setNotice("Your account ID is selected. Copy it manually using your browser's Copy command.");
    }
  }

  const visibleTenants = useMemo(
    () => tenants.slice(0, tenantCount),
    [tenants, tenantCount],
  );

  async function loadOnboarding() {
    const result = await requestJson<OnboardingData>("/api/onboarding");
    setData(result);
    setWorkspaceName(result.workspace.name);
    setTenantCount(result.workspace.tenantCount);
    const previousStep = result.workspace.onboardingStep;
    const stepWithPermissions = previousStep <= 2 ? previousStep : previousStep + 1;
    setStep(result.workspace.serviceTitanScopesAcknowledged
      ? Math.min(Math.max(stepWithPermissions, 1), 8)
      : previousStep >= 3 ? 3 : Math.min(Math.max(previousStep, 1), 8));
    setScopeAcknowledged(result.workspace.serviceTitanScopesAcknowledged);
    setTenants(result.tenants);
  }

  useEffect(() => {
    loadOnboarding()
      .catch((loadError) => setError(loadError instanceof Error ? loadError.message : "Unable to load onboarding."))
      .finally(() => setLoading(false));
  }, []);

  function updateTenant(position: number, changes: Partial<TenantDraft>) {
    setTenants((current) => {
      const next = [...current];
      while (next.length <= position) {
        next.push({
          id: null,
          position: next.length,
          name: "",
          tenantId: "",
          zipCode: "",
          clientId: "",
          hasClientSecret: false,
          connectionStatus: "not_tested",
          connectionMessage: null,
          taxStreet: null,
          taxCity: null,
          taxState: null,
          taxCounty: null,
          taxJurisdiction: null,
          taxStateRate: null,
          taxCountyRate: null,
          taxCityRate: null,
          taxDistrictRate: null,
          combinedTaxRate: null,
          taxRateSource: null,
          taxStatus: "pending",
          taxRetrievedAt: null,
          taxEffectiveDate: null,
          taxManualOverride: false,
          taxLastVerifiedAt: null,
        });
      }
      next[position] = { ...next[position], ...changes };
      return next;
    });
  }

  async function saveProgress(nextStep = step, scopeReview = false) {
    const result = await requestJson<OnboardingData["workspace"]>("/api/onboarding/progress", {
      method: "PATCH",
      body: JSON.stringify({
        name: workspaceName.trim(),
        tenantCount,
        onboardingStep: nextStep,
        ...(scopeReview ? { serviceTitanScopesAcknowledged: true } : {}),
      }),
    });
    setData((current) => current ? { ...current, workspace: { ...current.workspace, ...result } } : current);
  }

  async function saveSharedCredentials(requireBoth: boolean) {
    const nextKey = appKey.trim();
    const nextGuid = externalGuid.trim();
    if (requireBoth) {
      const missing: string[] = [];
      if (!nextKey && !data?.workspace.hasServiceTitanAppKey) missing.push("ServiceTitan application key");
      if (!nextGuid && !data?.workspace.hasExternalDataApplicationGuid) missing.push("External Data Application GUID");
      if (missing.length) throw new Error(`Enter the ${missing.join(" and ")} to continue. You can use Save and exit to keep partial progress.`);
    }
    if (!nextKey && !nextGuid) return;
    const result = await requestJson<{
      hasServiceTitanAppKey: boolean;
      hasExternalDataApplicationGuid: boolean;
    }>("/api/onboarding/servicetitan", {
      method: "PUT",
      body: JSON.stringify({
        ...(nextKey ? { appKey: nextKey } : {}),
        ...(nextGuid ? { externalDataApplicationGuid: nextGuid } : {}),
      }),
    });
    setData((current) => current ? { ...current, workspace: { ...current.workspace, ...result } } : current);
    setAppKey("");
    setExternalGuid("");
  }

  async function saveTenantDraft(position: number) {
    const draft = tenants[position];
    if (!draft) return;
    const secret = secretInputs[position];
    const saved = await requestJson<TenantDraft>(`/api/onboarding/tenants/${position}`, {
      method: "PUT",
      body: JSON.stringify({
        name: draft.name,
        tenantId: draft.tenantId,
        zipCode: draft.zipCode,
        clientId: draft.clientId,
        ...(secret ? { clientSecret: secret } : {}),
        taxStreet: draft.taxStreet || "",
        taxCity: draft.taxCity || "",
        taxState: draft.taxState || "",
      }),
    });
    updateTenant(position, saved);
    if (secret) setSecretInputs((current) => ({ ...current, [position]: "" }));
  }

  async function saveAllTenantDrafts() {
    for (let position = 0; position < tenantCount; position += 1) {
      await saveTenantDraft(position);
    }
  }

  async function nextStep() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (step === 3 && !scopeAcknowledged) {
        throw new Error("Review and acknowledge the ServiceTitan API permissions before continuing.");
      }
      if (step === 4) await saveSharedCredentials(true);
      if (step === 5) await saveAllTenantDrafts();
      await saveProgress(Math.min(step + 1, 8), step === 3);
      setStep((current) => Math.min(current + 1, 8));
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Unable to save your progress.");
    } finally {
      setBusy(false);
    }
  }

  async function previousStep() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await saveProgress(Math.max(step - 1, 1));
      setStep((current) => Math.max(current - 1, 1));
    } catch (previousError) {
      setError(previousError instanceof Error ? previousError.message : "Unable to save your progress.");
    } finally {
      setBusy(false);
    }
  }

  async function saveAndExit() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (step === 4) await saveSharedCredentials(false);
      if (step === 5) await saveAllTenantDrafts();
      await saveProgress(step);
      clearAuthSessionMarker();
      await signOut({ redirectUrl: `${basePath}/sign-in` });
    } catch (saveError) {
      setError(saveError instanceof Error ? `Your progress was not saved: ${saveError.message}` : "Unable to save your progress. Check your connection and try again.");
      setBusy(false);
    }
  }

  async function testConnection(position: number) {
    setTestingTenant(position);
    setError(null);
    try {
      await saveTenantDraft(position);
      const result = await requestJson<{
        success: boolean;
        status: ConnectionStatus;
        message: string;
      }>(`/api/onboarding/tenants/${position}/test-connection`, { method: "POST" });
      updateTenant(position, {
        connectionStatus: result.status,
        connectionMessage: result.message,
      });
      if (result.success) setNotice(`ServiceTitan connected for ${tenants[position]?.name || `Tenant ${position + 1}`}.`);
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "Connection test failed.");
    } finally {
      setTestingTenant(null);
    }
  }

  async function lookupTax(position: number) {
    const tenant = tenants[position];
    if (!tenant?.zipCode) {
      setError(`Enter a ZIP code for ${tenant?.name || `Tenant ${position + 1}`} first.`);
      return;
    }
    setTaxLookupTenant(position);
    setError(null);
    setNotice(null);
    try {
      const result = await requestJson<{
        source: "taxjar";
        status: TaxStatus;
        combinedRate: number;
        jurisdiction: string;
        note: string;
      }>(`/api/onboarding/tenants/${position}/tax-lookup`, {
        method: "POST",
        body: JSON.stringify({
          zipCode: tenant.zipCode,
          street: tenant.taxStreet || undefined,
          city: tenant.taxCity || undefined,
          state: tenant.taxState || undefined,
        }),
      });
      updateTenant(position, {
        combinedTaxRate: result.combinedRate.toFixed(4),
        taxJurisdiction: result.jurisdiction || null,
        taxRateSource: "taxjar",
        taxStatus: result.status,
        taxRetrievedAt: new Date().toISOString(),
        taxLastVerifiedAt: null,
      });
      setNotice(result.note);
    } catch (lookupError) {
      setError(lookupError instanceof Error ? lookupError.message : "TaxJar lookup failed.");
    } finally {
      setTaxLookupTenant(null);
    }
  }

  async function confirmTaxJarRate(position: number) {
    setError(null);
    try {
      const result = await requestJson<{ status: TaxStatus; combinedRate: number }>(
        `/api/onboarding/tenants/${position}/tax-confirm`,
        { method: "POST" },
      );
      updateTenant(position, {
        taxStatus: result.status,
        combinedTaxRate: result.combinedRate.toFixed(4),
        taxLastVerifiedAt: new Date().toISOString(),
      });
      setNotice("TaxJar rate confirmed for this workspace.");
    } catch (confirmError) {
      setError(confirmError instanceof Error ? confirmError.message : "Unable to confirm this rate.");
    }
  }

  async function saveManualRate(position: number) {
    if (!(manualRates[position] ?? "").trim()) {
      setError("Enter a combined tax rate from 0 to 100.");
      return;
    }
    const combinedRate = Number(manualRates[position]);
    if (!Number.isFinite(combinedRate) || combinedRate < 0 || combinedRate > 100) {
      setError("Enter a combined tax rate from 0 to 100.");
      return;
    }
    setError(null);
    try {
      const result = await requestJson<{ status: TaxStatus; combinedRate: number }>(
        `/api/onboarding/tenants/${position}/tax-manual`,
        {
          method: "POST",
          body: JSON.stringify({
            combinedRate,
            jurisdiction: manualJurisdictions[position] || undefined,
          }),
        },
      );
      updateTenant(position, {
        combinedTaxRate: result.combinedRate.toFixed(4),
        taxJurisdiction: manualJurisdictions[position] || null,
        taxRateSource: "manual",
        taxStatus: result.status,
        taxManualOverride: true,
        taxLastVerifiedAt: new Date().toISOString(),
      });
      setNotice("Manual sales-tax rate saved. You can revise it later in your workspace.");
    } catch (manualError) {
      setError(manualError instanceof Error ? manualError.message : "Unable to save the manual rate.");
    }
  }

  async function finishOnboarding() {
    setBusy(true);
    setError(null);
    try {
      await requestJson("/api/onboarding/complete", { method: "POST" });
      window.location.assign(`${basePath}/`);
    } catch (finishError) {
      setError(finishError instanceof Error ? finishError.message : "Unable to finish onboarding.");
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50">
        <Loader2 className="h-7 w-7 animate-spin text-blue-700" aria-label="Loading onboarding" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-5">
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
          <CircleAlert className="mx-auto mb-4 h-8 w-8 text-amber-600" />
          <h1 className="text-xl font-semibold text-slate-900">We couldn't open your workspace setup</h1>
          <p className="mt-2 text-sm text-slate-600">{error || "Please sign in again and retry."}</p>
          <button onClick={() => window.location.reload()} className="mt-6 rounded-xl bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white">Try again</button>
        </div>
      </div>
    );
  }

  const stepPercent = Math.round((step / steps.length) * 100);

  return (
    <div className="min-h-screen bg-[#f6f8fb] px-4 py-5 text-slate-900 sm:px-6 sm:py-8">
      <div className="mx-auto max-w-5xl">
        <header className="mb-7 flex items-center justify-between">
          <a href={basePath || "/"} className="flex items-center gap-3" aria-label="Pricebook Calc">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-700 text-white shadow-sm">
              <Building2 className="h-5 w-5" />
            </span>
            <span>
              <span className="block text-sm font-bold tracking-[0.16em] text-slate-900">PRICEBOOK</span>
              <span className="block text-[10px] font-semibold tracking-[0.26em] text-slate-500">CALC</span>
            </span>
          </a>
          <button
            onClick={saveAndExit}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 transition hover:bg-white hover:text-slate-900 disabled:opacity-50"
          >
            <LogOut className="h-4 w-4" />
            Save and exit
          </button>
        </header>

        {user?.platformRole === "super_admin" && user.appStatus === "active" && (
          <div className="mb-6 flex flex-col gap-3 rounded-2xl border border-blue-200 bg-blue-50 p-5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-semibold text-slate-900">Super Administrator access is active</p>
              <p className="mt-1 text-sm text-slate-600">You can manage the platform without completing workspace setup.</p>
            </div>
            <a
              href={`${basePath}/platform-admin`}
              data-testid="link-onboarding-platform-administration"
              className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-blue-700 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-800"
            >
              <ShieldCheck className="h-4 w-4" />
              Platform Administration
            </a>
          </div>
        )}

        <div className="mb-6 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm sm:px-7">
          <div className="mb-3 flex items-center justify-between gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-blue-700">Private workspace setup</p>
              <p className="mt-1 text-sm text-slate-600">Step {step} of {steps.length}: {steps[step - 1]}</p>
            </div>
            <span className="text-sm font-semibold tabular-nums text-slate-500">{stepPercent}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-slate-100">
            <div className="h-full rounded-full bg-blue-700 transition-all" style={{ width: `${stepPercent}%` }} />
          </div>
          <div className="mt-3 hidden grid-cols-8 gap-1 md:grid">
            {steps.map((label, index) => (
              <span key={label} className={`text-[11px] ${index + 1 <= step ? "font-semibold text-blue-700" : "text-slate-400"}`}>{label}</span>
            ))}
          </div>
        </div>

        <main className="rounded-3xl border border-slate-200 bg-white shadow-[0_16px_50px_-32px_rgba(15,23,42,0.25)]">
          <div className="border-b border-slate-100 px-5 py-6 sm:px-9 sm:py-8">
            {step === 1 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-50 text-blue-700"><Building2 className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Set up your private workspace</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">Your calculator settings, ServiceTitan connections, and saved quotes will be available only to accounts you authorize. Workspace sharing and billing are not enabled.</p>
              </>
            )}
            {step === 2 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-700"><Building2 className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">How many ServiceTitan tenants?</h1>
                <p className="mt-2 text-sm leading-6 text-slate-600">Choose how many tenant accounts to configure now. You can add more later; there are no subscription-based tenant limits.</p>
              </>
            )}
            {step === 3 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-50 text-violet-700"><ShieldCheck className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">ServiceTitan API Permissions</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">Review the requested API scopes before entering your integration credentials. Checking the acknowledgement records that you reviewed the list; it does not verify that the scopes are enabled.</p>
              </>
            )}
            {step === 4 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-50 text-violet-700"><KeyRound className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Add the shared application credentials</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">The application key is shared across your tenant connections. The External Data Application GUID is collected separately and is not used as a client ID or secret.</p>
              </>
            )}
            {step === 5 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-50 text-sky-700"><KeyRound className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Enter tenant details</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">Enter the tenant ID, client ID, and client secret supplied for each tenant. Credentials are encrypted before storage and are never sent back to the browser.</p>
              </>
            )}
            {step === 6 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-700"><ShieldCheck className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Verify ServiceTitan access</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">Each test requests an OAuth token and verifies that the application can read pricebook categories for that tenant. No credentials are included in the result.</p>
              </>
            )}
            {step === 7 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-50 text-amber-700"><MapPin className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Review sales-tax settings</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">TaxJar lookups are optional. A ZIP-only result can cover multiple jurisdictions, so review and confirm it before using it. You can also enter a rate manually.</p>
              </>
            )}
            {step === 8 && (
              <>
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-700"><CheckCircle2 className="h-6 w-6" /></div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Review and create your workspace</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">Review your tenant details and verify every ServiceTitan connection before finishing. Tax settings can remain pending.</p>
              </>
            )}
          </div>

          <div className="space-y-6 px-5 py-6 sm:px-9 sm:py-8">
            {error && <div role="alert" className="flex gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"><CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />{error}</div>}
            {notice && <div role="status" className="flex gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />{notice}</div>}

            {step === 1 && (
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField label="Workspace name" value={workspaceName} onChange={setWorkspaceName} placeholder="e.g. Northside HVAC" />
                <TextField label="Account email" value={user?.email || ""} readOnly hint="Managed by your sign-in provider. This does not grant access to other workspaces." />
                {!user?.platformAdminConfigured && !isSuperAdmin && (
                <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:col-span-2">
                  <label htmlFor="onboarding-clerk-user-id" className="block text-sm font-semibold text-slate-900">
                    Clerk user ID (Account ID)
                  </label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      id="onboarding-clerk-user-id"
                      data-testid="onboarding-clerk-user-id"
                      readOnly
                      value={user?.clerkUserId ?? ""}
                      placeholder="Account ID unavailable for this sign-in"
                      className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2.5 font-mono text-sm text-slate-900 select-all"
                    />
                    <button
                      type="button"
                      onClick={copyAccountId}
                      disabled={!user?.clerkUserId}
                      data-testid="button-copy-onboarding-account-id"
                      className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                    >
                      {accountIdCopied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                      {accountIdCopied ? "Copied" : "Copy account ID"}
                    </button>
                  </div>
                  <p className="text-xs leading-5 text-slate-600">
                    This is your own sign-in identifier, not a password or session token. Copy the full user_… value for administrator setup. You do not need to complete workspace setup to retrieve it. Displaying this ID does not grant administrator access.
                  </p>
                  <span role="status" className="sr-only">{accountIdCopied ? "Account ID copied to clipboard." : ""}</span>
                </div>
                )}
                <div className="sm:col-span-2 rounded-2xl border border-blue-100 bg-blue-50/70 p-4">
                  <div className="flex gap-3">
                    <LockKeyhole className="mt-0.5 h-5 w-5 shrink-0 text-blue-700" />
                    <div>
                      <p className="text-sm font-semibold text-slate-900">Private by default</p>
                      <p className="mt-1 text-sm leading-6 text-slate-600">Only your account is added as the workspace owner. We do not grant access to other ServiceTitan tenants based on your email address.</p>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {step === 2 && (
              <div className="max-w-xl">
                <div className="flex items-center gap-4 rounded-2xl border border-slate-200 p-4">
                  <button
                    type="button"
                    aria-label="Remove one tenant"
                    disabled={tenantCount <= 1}
                    onClick={() => setTenantCount((count) => Math.max(1, count - 1))}
                    className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-xl text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                  >−</button>
                  <div className="min-w-0 flex-1 text-center">
                    <span className="block text-3xl font-semibold tabular-nums">{tenantCount}</span>
                    <span className="text-sm text-slate-500">{tenantCount === 1 ? "ServiceTitan tenant" : "ServiceTitan tenants"}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="Add one tenant"
                    disabled={tenantCount >= 50}
                    onClick={() => setTenantCount((count) => Math.min(50, count + 1))}
                    className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-xl text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                  >+</button>
                </div>
                <p className="mt-3 text-xs text-slate-500">You can connect up to 50 tenants in this setup flow. This is a technical onboarding limit, not a billing or subscription limit; additional tenants can be added later.</p>
              </div>
            )}

            {step === 3 && (
              <ServiceTitanPermissionsGuide
                acknowledged={scopeAcknowledged}
                onAcknowledge={setScopeAcknowledged}
              />
            )}

            {step === 4 && (
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField
                  label="ServiceTitan application key"
                  value={appKey}
                  onChange={setAppKey}
                  type="password"
                  placeholder={data.workspace.hasServiceTitanAppKey ? "Saved securely — enter a new value to replace" : "Enter the shared app key"}
                  hint="Sent as the ST-App-Key header. It is stored encrypted and shared across this workspace."
                />
                <TextField
                  label="External Data Application GUID"
                  value={externalGuid}
                  onChange={setExternalGuid}
                  type="password"
                  placeholder={data.workspace.hasExternalDataApplicationGuid ? "Saved securely — enter a new value to replace" : "Enter the external data GUID"}
                  hint="Stored separately from client IDs and secrets. It is not used for the standard OAuth token request."
                />
                <div className="sm:col-span-2 rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm leading-6 text-slate-600">
                  ServiceTitan issues the application key for the registered app. Each tenant still needs its own client ID and client secret in the next step. Avoid entering credentials into a shared or public computer.
                </div>
              </div>
            )}

            {step === 5 && (
              <div className="space-y-5">
                {visibleTenants.map((tenant, position) => (
                  <section key={position} className="rounded-2xl border border-slate-200 p-4 sm:p-5">
                    <div className="mb-4 flex items-center justify-between gap-3">
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-500">Tenant {position + 1}</p>
                        <h2 className="mt-1 text-lg font-semibold text-slate-900">{tenant.name || `ServiceTitan tenant ${position + 1}`}</h2>
                      </div>
                      {tenant.hasClientSecret && <StatusPill status="good"><LockKeyhole className="mr-1 h-3 w-3" />Secret saved</StatusPill>}
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <TextField label="Display name" value={tenant.name} onChange={(value) => updateTenant(position, { name: value })} placeholder="e.g. Northside HVAC" />
                      <TextField label="ServiceTitan tenant ID" value={tenant.tenantId} onChange={(value) => updateTenant(position, { tenantId: value })} placeholder="Numeric tenant ID" />
                      <TextField label="Client ID" value={tenant.clientId} onChange={(value) => updateTenant(position, { clientId: value })} placeholder="Tenant client ID" />
                      <TextField label="Client secret" value={secretInputs[position] || ""} onChange={(value) => setSecretInputs((current) => ({ ...current, [position]: value }))} type="password" placeholder={tenant.hasClientSecret ? "Saved securely — enter a new value to replace" : "Tenant client secret"} hint="Encrypted before storage. It is never returned to this page." />
                      <TextField label="Business ZIP code" value={tenant.zipCode} onChange={(value) => updateTenant(position, { zipCode: value })} placeholder="5-digit ZIP code" hint="Used only as a starting point for sales-tax settings." />
                    </div>
                  </section>
                ))}
              </div>
            )}

            {step === 6 && (
              <div className="space-y-4">
                {visibleTenants.map((tenant, position) => {
                  const good = tenant.connectionStatus === "connected";
                  const status = good ? "good" : tenant.connectionStatus === "not_tested" ? "muted" : "warning";
                  return (
                    <section key={position} className="flex flex-col gap-4 rounded-2xl border border-slate-200 p-4 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-semibold text-slate-900">{tenant.name || `Tenant ${position + 1}`}</h2>
                          <StatusPill status={status}>{good ? "Connected" : tenant.connectionStatus.replaceAll("_", " ")}</StatusPill>
                        </div>
                        <p className="mt-1 text-sm leading-5 text-slate-600">{tenant.connectionMessage || "Test the ServiceTitan connection to confirm access."}</p>
                      </div>
                      <button
                        type="button"
                        disabled={testingTenant !== null}
                        onClick={() => testConnection(position)}
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                      >
                        {testingTenant === position ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                        Test connection
                      </button>
                    </section>
                  );
                })}
              </div>
            )}

            {step === 7 && (
              <div className="space-y-5">
                <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950">
                  TaxJar is optional. If this app does not have TaxJar API access configured, use manual entry or the public calculator. ZIP-level results are references, not a substitute for confirming the business location and tax treatment.
                  <a className="ml-1 inline-flex items-center gap-1 font-semibold underline underline-offset-2" href="https://www.taxjar.com/sales-tax-calculator" target="_blank" rel="noreferrer">Open public calculator <ExternalLink className="h-3 w-3" /></a>
                </div>
                {visibleTenants.map((tenant, position) => (
                  <section key={position} className="space-y-4 rounded-2xl border border-slate-200 p-4 sm:p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h2 className="font-semibold text-slate-900">{tenant.name || `Tenant ${position + 1}`}</h2>
                        <p className="mt-1 text-xs text-slate-500">ZIP {tenant.zipCode || "not set"} · Tenant-level setting</p>
                      </div>
                      {tenant.taxStatus === "verified" || tenant.taxStatus === "manual"
                        ? <StatusPill status="good">{tenant.taxStatus === "manual" ? "Manual rate saved" : "Rate confirmed"}</StatusPill>
                        : tenant.combinedTaxRate
                          ? <StatusPill status="warning">Needs confirmation</StatusPill>
                          : <StatusPill status="muted">Pending</StatusPill>}
                    </div>
                    <div className="grid gap-4 sm:grid-cols-3">
                      <TextField label="Street (optional)" value={tenant.taxStreet || ""} onChange={(value) => updateTenant(position, { taxStreet: value })} placeholder="Business street address" />
                      <TextField label="City (optional)" value={tenant.taxCity || ""} onChange={(value) => updateTenant(position, { taxCity: value })} placeholder="City" />
                      <TextField label="State (optional)" value={tenant.taxState || ""} onChange={(value) => updateTenant(position, { taxState: value })} placeholder="State" />
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        disabled={taxLookupTenant !== null}
                        onClick={() => lookupTax(position)}
                        className="inline-flex items-center gap-2 rounded-xl bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                      >
                        {taxLookupTenant === position ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
                        Look up with TaxJar
                      </button>
                      {tenant.combinedTaxRate && tenant.taxRateSource === "taxjar" && tenant.taxStatus !== "verified" && (
                        <button type="button" onClick={() => confirmTaxJarRate(position)} className="inline-flex items-center gap-2 rounded-xl border border-emerald-300 px-4 py-2.5 text-sm font-semibold text-emerald-800 hover:bg-emerald-50">
                          <Check className="h-4 w-4" /> Confirm this rate
                        </button>
                      )}
                    </div>
                    {tenant.combinedTaxRate && (
                      <div className="rounded-xl bg-slate-50 px-4 py-3 text-sm">
                        <span className="font-semibold text-slate-900">{Number(tenant.combinedTaxRate).toFixed(4)}%</span>
                        {tenant.taxJurisdiction && <span className="ml-2 text-slate-600">{tenant.taxJurisdiction}</span>}
                        {tenant.taxRateSource && <span className="ml-2 text-xs text-slate-500">Source: {tenant.taxRateSource}</span>}
                      </div>
                    )}
                    <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                      <TextField label="Manual combined rate (%)" value={manualRates[position] || ""} onChange={(value) => setManualRates((current) => ({ ...current, [position]: value }))} placeholder="Enter rate explicitly" />
                      <TextField label="Jurisdiction note (optional)" value={manualJurisdictions[position] || ""} onChange={(value) => setManualJurisdictions((current) => ({ ...current, [position]: value }))} placeholder="City, county, state" />
                      <button type="button" onClick={() => saveManualRate(position)} className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-50">Save manual rate</button>
                    </div>
                  </section>
                ))}
              </div>
            )}

            {step === 8 && (
              <div className="space-y-4">
                <div className="grid gap-4 rounded-2xl border border-slate-200 p-4 sm:grid-cols-2">
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Workspace</p>
                    <p className="mt-1 font-semibold text-slate-900">{workspaceName || data.workspace.name}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Owner</p>
                    <p className="mt-1 font-semibold text-slate-900">{user?.email}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Shared app key</p>
                    <p className="mt-1 font-semibold text-slate-900">{data.workspace.hasServiceTitanAppKey ? "Saved encrypted" : "Missing"}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-500">External Data Application GUID</p>
                    <p className="mt-1 font-semibold text-slate-900">{data.workspace.hasExternalDataApplicationGuid ? "Saved encrypted" : "Missing"}</p>
                  </div>
                </div>
                {visibleTenants.map((tenant, position) => (
                  <div key={position} className="rounded-2xl border border-slate-200 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="font-semibold text-slate-900">{tenant.name || `Tenant ${position + 1}`}</p>
                        <p className="mt-1 text-sm text-slate-600">Tenant ID {tenant.tenantId || "—"} · ZIP {tenant.zipCode || "—"}</p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <StatusPill status={tenant.connectionStatus === "connected" ? "good" : "warning"}>
                          {tenant.connectionStatus === "connected" ? "ServiceTitan connected" : "Connection not verified"}
                        </StatusPill>
                        <StatusPill status={tenant.taxStatus === "verified" || tenant.taxStatus === "manual" ? "good" : "muted"}>
                          Tax {tenant.taxStatus === "pending" ? "pending" : tenant.taxStatus}
                        </StatusPill>
                      </div>
                    </div>
                  </div>
                ))}
                <div className="rounded-2xl border border-emerald-100 bg-emerald-50/70 p-4 text-sm leading-6 text-slate-700">
                  Your workspace is private. ServiceTitan credentials stay encrypted on the server. TaxJar is not required; pending tax settings can be reviewed later. No billing or subscription is being created.
                </div>
              </div>
            )}
          </div>

          <footer className="flex flex-col-reverse gap-3 border-t border-slate-100 px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-9">
            <button
              type="button"
              onClick={previousStep}
              disabled={step === 1 || busy}
              className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold text-slate-600 hover:bg-slate-100 disabled:invisible"
            >
              <ArrowLeft className="h-4 w-4" /> Back
            </button>
            {step < 8 ? (
              <button
                type="button"
                onClick={nextStep}
                disabled={busy}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-700 px-5 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-800 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Save and continue <ArrowRight className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={finishOnboarding}
                disabled={busy || !data.workspace.serviceTitanScopesAcknowledged || tenants.length !== tenantCount || tenants.some((tenant) =>
                  tenant.connectionStatus !== "connected" || !tenant.name.trim() ||
                  !tenant.tenantId.trim() || !tenant.clientId.trim() ||
                  !tenant.hasClientSecret || !/^\d{5}(-\d{4})?$/.test(tenant.zipCode)
                )}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-700 px-5 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-800 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Create workspace and continue
              </button>
            )}
          </footer>
        </main>
        <p className="mt-5 text-center text-xs text-slate-500">Signed in as {user?.email}. Your setup progress is saved to your workspace.</p>
      </div>
    </div>
  );
}
