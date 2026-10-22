import { useState } from "react";
import { Check, Copy, ShieldAlert } from "lucide-react";

export const SERVICE_TITAN_READ_SCOPES = [
  "Activity Codes",
  "Categories",
  "Client Specific Pricing",
  "Discounts and Fees",
  "Employee Payrolls",
  "Equipment",
  "Estimates",
  "GL Accounts",
  "Gross Pay Items",
  "Invoices",
  "Materials",
  "Non Job Timesheets",
  "Opportunities (Access Restricted)",
  "Payroll Adjustments",
  "Payroll Jobs",
  "Payroll Locations",
  "Payroll Settings",
  "Payrolls",
  "Pricebook Bulk Operations",
  "Pricebook Images",
  "Services",
  "Technician Payrolls",
  "Technicians",
  "Timesheet Codes",
] as const;

export const SERVICE_TITAN_WRITE_SCOPES = [
  "Categories",
  "Client Specific Pricing",
  "Discounts and Fees",
  "Equipment",
  "Estimates",
  "GL Accounts",
  "Invoices",
  "Materials",
  "Opportunities (Access Restricted)",
  "Pricebook Bulk Operations",
  "Pricebook Images",
  "Services",
] as const;

function ScopeList({ title, scopes, copyKey, copied, onCopy }: {
  title: string;
  scopes: readonly string[];
  copyKey: string;
  copied: string | null;
  onCopy: (key: string, scopes: readonly string[]) => void;
}) {
  const coreScopes = title === "Read Permissions"
    ? new Set(["Categories", "Equipment", "Materials", "Services"])
    : new Set(["Services"]);
  const requiredPayrollScopes = title === "Read Permissions"
    ? new Set([
        "Employee Payrolls",
        "Gross Pay Items",
        "Non Job Timesheets",
        "Payroll Adjustments",
        "Payroll Jobs",
        "Payroll Locations",
        "Payroll Settings",
        "Payrolls",
        "Technician Payrolls",
        "Technicians",
        "Timesheet Codes",
      ])
    : new Set<string>();
  const optionalScopes = title === "Read Permissions"
    ? new Set(["GL Accounts"])
    : new Set(["Pricebook Images"]);

  return (
    <section className="rounded-xl border bg-card p-4" aria-labelledby={`scope-${copyKey}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 id={`scope-${copyKey}`} className="font-semibold">{title}</h3>
        <button type="button" onClick={() => onCopy(copyKey, scopes)} className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted">
          {copied === copyKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied === copyKey ? "Copied" : `Copy ${title.replace(" Permissions", "")} Scopes`}
        </button>
      </div>
      <ul className="grid grid-cols-1 gap-x-5 gap-y-2 text-sm sm:grid-cols-2">
        {scopes.map((scope) => (
          <li key={scope} className="flex items-start gap-2">
            {scope.includes("Access Restricted") ? <ShieldAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" /> : <span aria-hidden="true" className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-slate-400" />}
            <span>
              {scope}
              {scope.includes("Access Restricted") && <span className="ml-1 text-xs text-amber-700">may require additional approval or availability</span>}
              <span className="ml-1.5 block text-[10px] leading-4 text-muted-foreground">
                {coreScopes.has(scope) ? "Used by core pricebook workflows" : requiredPayrollScopes.has(scope) ? "Required payroll read scope" : optionalScopes.has(scope) ? "Used by an optional feature" : "Not directly used by current app paths"}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ServiceTitanPermissionsGuide({ acknowledged, onAcknowledge }: {
  acknowledged?: boolean;
  onAcknowledge?: (checked: boolean) => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);

  async function copyScopes(key: string, scopes: readonly string[]) {
    try {
      await navigator.clipboard.writeText(scopes.join("\n"));
      setCopied(key);
      window.setTimeout(() => setCopied((current) => current === key ? null : current), 1800);
    } catch {
      setCopied(null);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm leading-6 text-muted-foreground">
        Before connecting your ServiceTitan tenants, make sure your ServiceTitan API application has the following Read and Write permissions enabled. These permissions allow Pricebook Calc to retrieve pricing information, perform calculations, and support its existing pricebook management features.
      </p>
      <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm leading-6 text-slate-700">
        <p><span className="font-semibold">Scope labels:</span> “Used by core pricebook workflows” marks existing pricebook reads/writes. “Required payroll read scope” marks the payroll permissions intentionally required for technician labor-rate calculations. “Used by an optional feature” marks GL-account and image-upload paths. The remaining listed scopes have no direct call in the current app.</p>
        <p className="mt-2"><span className="font-semibold">Verification limit:</span> the connection test confirms OAuth and Categories (Read) access only. It does not verify every scope in this checklist.</p>
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ScopeList title="Read Permissions" scopes={SERVICE_TITAN_READ_SCOPES} copyKey="read" copied={copied} onCopy={copyScopes} />
        <ScopeList title="Write Permissions" scopes={SERVICE_TITAN_WRITE_SCOPES} copyKey="write" copied={copied} onCopy={copyScopes} />
      </div>
      <aside className="rounded-xl border border-violet-200 bg-violet-50/60 p-4 text-sm leading-6 text-violet-950">
        <h3 className="font-semibold">Why does Pricebook Calc need payroll access?</h3>
        <p className="mt-1">Pricebook Calc uses technician payroll information to identify the highest technician pay rate in your ServiceTitan tenant. This provides a consistent baseline for calculating the cost of one hour of labor and helps ensure your pricebook pricing accounts for technician compensation.</p>
        <p className="mt-2">The rate lookup reads technician records and payroll settings for the selected tenant. Payroll-related Read scopes remain required; no payroll Write permissions are requested. Only the highest rate needed by the calculator is retained per tenant. Individual technician names and pay rates are not saved or returned to the browser.</p>
      </aside>
      <div className="flex flex-col gap-3 rounded-xl border border-blue-200 bg-blue-50/70 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm font-medium text-blue-950">Copy the complete checklist</p>
          <p className="text-xs text-blue-900/75">The permissions are a configuration guide; this app does not verify every listed scope.</p>
        </div>
        <button
          type="button"
          onClick={() => copyScopes("all", [
            "Read Permissions:",
            ...SERVICE_TITAN_READ_SCOPES,
            "",
            "Write Permissions:",
            ...SERVICE_TITAN_WRITE_SCOPES,
          ])}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-md bg-blue-700 px-3 py-2 text-sm font-medium text-white hover:bg-blue-800"
        >
          {copied === "all" ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied === "all" ? "Copied all scopes" : "Copy All Scopes"}
        </button>
      </div>
      {onAcknowledge && (
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-4 text-sm">
          <input
            type="checkbox"
            checked={!!acknowledged}
            onChange={(event) => onAcknowledge(event.target.checked)}
            className="mt-0.5 h-4 w-4 accent-blue-700"
          />
          <span>I have reviewed the required ServiceTitan API permissions.</span>
        </label>
      )}
    </div>
  );
}
