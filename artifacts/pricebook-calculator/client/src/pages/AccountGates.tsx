import { useState, type ReactNode } from "react";
import { SUPPORT_CONTACT_EMAIL } from "@shared/publicContact";
import { useClerk } from "@clerk/react";
import { Check, Copy, LogOut, ShieldOff, Ban } from "lucide-react";
import { Button } from "@/components/ui/button";
import { clearAuthSessionMarker, useAuth } from "@/contexts/AuthContext";
import { queryClient } from "@/lib/queryClient";

function useSignOutAction() {
  const { signOut } = useClerk();
  return async () => {
    clearAuthSessionMarker();
    try {
      await fetch("/auth/logout", { method: "POST", credentials: "include" });
    } catch {
      // ignore
    }
    queryClient.clear();
    await signOut({ redirectUrl: "/" });
  };
}

function GateShell({ icon, eyebrow, title, children }: { icon: ReactNode; eyebrow: string; title: string; children: ReactNode }) {
  const signOut = useSignOutAction();
  return (
    <div className="min-h-[100dvh] bg-background flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-slate-900 via-slate-700 to-primary" />
        <div className="p-8 space-y-6">
          <div className="flex items-center gap-3">
            <div className="h-11 w-11 rounded-xl bg-slate-900 text-white flex items-center justify-center">{icon}</div>
            <div>
              <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground font-semibold">{eyebrow}</p>
              <h1 className="text-2xl font-display font-bold" data-testid="text-gate-title">{title}</h1>
            </div>
          </div>
          {children}
          <Button variant="outline" className="w-full gap-2" onClick={signOut} data-testid="button-gate-sign-out">
            <LogOut size={16} /> Sign out
          </Button>
        </div>
      </div>
    </div>
  );
}

export function AccessDenied() {
  const { user } = useAuth();
  const [copied, setCopied] = useState(false);
  const id = user?.clerkUserId ?? null;
  const copy = async () => {
    if (!id) return;
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <GateShell icon={<ShieldOff size={22} />} eyebrow="Platform Administration" title="Access denied">
      <p className="text-sm text-muted-foreground leading-relaxed">
        This area is limited to platform super administrators. Your account does not have that role.
        {user?.platformAdminConfigured
          ? " Only the platform owner can grant additional administrator access."
          : " If you are setting up the platform, give the ID below to whoever manages the server configuration."}
      </p>
      {!user?.platformAdminConfigured && (
      <div className="rounded-xl border border-border bg-muted/50 p-4 space-y-2">
        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Your sign-in ID</p>
        <div className="flex items-center gap-2">
          <code className="flex-1 font-mono text-sm break-all select-all" data-testid="text-clerk-user-id">
            {id ?? "Not available for this account"}
          </code>
          <Button size="sm" variant="secondary" onClick={copy} disabled={!id} className="gap-1.5" data-testid="button-copy-clerk-id">
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>
      )}
      <a href={`${import.meta.env.BASE_URL}`} className="block text-center text-sm text-primary hover:underline" data-testid="link-back-app">
        Return to Pricebook Calc
      </a>
    </GateShell>
  );
}

export function AccountBlocked({ kind }: { kind: "account" | "workspace" }) {
  const { user } = useAuth();
  return (
    <GateShell
      icon={<Ban size={22} />}
      eyebrow={kind === "account" ? "Account" : "Workspace"}
      title={kind === "account" ? "Account suspended" : "Workspace suspended"}
    >
      <p className="text-sm text-muted-foreground leading-relaxed">
        {kind === "account"
          ? "Your account has been suspended by a platform administrator. Calculators, saved quotes, and ServiceTitan tools are unavailable until it is reactivated."
          : `The workspace${user?.workspace ? ` "${user.workspace.name}"` : ""} has been suspended by a platform administrator. Its calculators, quotes, and ServiceTitan connections are unavailable until it is reactivated.`}
      </p>
      <p className="text-sm text-muted-foreground">
        If you believe this is a mistake, contact Pricebook Calc support at{" "}
        <a href={`mailto:${SUPPORT_CONTACT_EMAIL}`} className="break-all font-medium underline">{SUPPORT_CONTACT_EMAIL}</a>.
      </p>
    </GateShell>
  );
}
