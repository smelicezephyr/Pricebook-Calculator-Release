import React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Mail, RefreshCw, ShieldAlert, CheckCircle2, Lock, Send, AlertTriangle, Eye, Webhook, Activity,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { paGet, paSend, fmtDate, errorText } from "@/lib/platformAdmin";

export interface NotificationsStatusResponse {
  environment: "production" | "development";
  readiness: {
    environment: "production" | "development";
    isDevelopmentEnv: boolean;
    apiKeyConfigured: boolean;
    fromAddressConfigured: boolean;
    fromAddress: string;
    senderDomainMatchesApproved: boolean;
    approvedDomain: string;
    domainVerificationStatus: "verified_by_owner" | "unverified";
    domainVerificationNote: string;
    replyToConfigured: boolean;
    replyToMasked: string | null;
    webhookSecretConfigured: boolean;
    testRecipientConfigured: boolean | null;
    testRecipientMasked: string | null;
    testRecipientSuppressed: boolean | null;
    deliveryMode: string;
    productionDeliveryLocked: boolean;
    maxTestSendBudget: number | null;
    canSendControlledTest: boolean;
    disabledReasons: string[];
    warnings: string[];
    lastSuccessfulControlledTest: string | null;
  };
  deliveryOverview: {
    environment: "production" | "development";
    reportingPeriod: "all_time";
    reportingPeriodLabel: string;
    currentStateCounts: {
      queuedPending: number;
      providerAccepted: number;
      delivered: number;
      failed: number;
      bounced: number;
      complaints: number;
      reconciliationRequired: number;
      suppressed: number;
      totalOutbox: number;
    };
    historicalEventTotals: {
      totalEvents: number;
      deliveredEvents: number;
      bouncedEvents: number;
      complainedEvents: number;
      delayedEvents: number;
    };
  };
  budget: {
    totalAuthorizedBudget: number;
    reservedOrConsumed: number;
    remaining: number;
    acceptedCount: number;
    deliveredCount: number;
    failedCount: number;
    reconciliationRequiredCount: number;
  } | null;
  availableTypes: string[];
  templateVersion: string;
  history: Array<{
    id: number;
    notification_type: string;
    template_version: string;
    recipient_email_masked: string;
    environment?: string;
    delivery_mode: string;
    state: string;
    attempt_count: number;
    provider_message_id: string | null;
    last_error_class: string | null;
    reconciliationStatus: string;
    created_at: string;
    updated_at: string;
  }>;
  deliveryEvents?: Array<{
    id: number;
    provider_event_id: string;
    outbox_id: number | null;
    provider_message_id: string;
    event_type: string;
    environment: string;
    received_at: string;
  }>;
}

const STATE_BADGE: Record<string, string> = {
  suppressed: "bg-slate-100 text-slate-700 border-slate-200",
  reserved: "bg-blue-50 text-blue-800 border-blue-200",
  pending: "bg-blue-50 text-blue-800 border-blue-200",
  sending: "bg-indigo-50 text-indigo-800 border-indigo-200",
  accepted: "bg-amber-50 text-amber-900 border-amber-200",
  delivered: "bg-emerald-50 text-emerald-800 border-emerald-200",
  deferred: "bg-amber-50 text-amber-900 border-amber-200",
  failed: "bg-red-50 text-red-800 border-red-200",
  bounced: "bg-red-50 text-red-800 border-red-200",
  complained: "bg-red-50 text-red-800 border-red-200",
  reconciliation_required: "bg-orange-50 text-orange-900 border-orange-300",
};

interface NotificationsAdminViewProps {
  data?: NotificationsStatusResponse;
  preview?: { subject: string; html: string; text: string; version: string };
  previewType: string;
  onPreviewTypeChange: (t: string) => void;
  onRefresh: () => void;
  confirmOpen: boolean;
  onOpenConfirm: () => void;
  onCloseConfirm: () => void;
  sending: boolean;
  sendFeedback: { ok: boolean; text: string } | null;
  onConfirmTestSend: () => void;
}

export function NotificationsAdminView({
  data,
  preview,
  previewType,
  onPreviewTypeChange,
  onRefresh,
  confirmOpen,
  onOpenConfirm,
  onCloseConfirm,
  sending,
  sendFeedback,
  onConfirmTestSend,
}: NotificationsAdminViewProps) {
  const r = data?.readiness;
  const b = data?.budget ?? null;
  const overview = data?.deliveryOverview;
  const activeEnv = data?.environment ?? r?.environment ?? (r?.isDevelopmentEnv ? "development" : "production");
  const isDev = activeEnv === "development" && Boolean(r?.isDevelopmentEnv);
  const envLabel = isDev ? "Development" : "Production";
  const canClickTest = isDev && Boolean(r?.canSendControlledTest) && Boolean(b) && !sending;

  return (
    <div className="space-y-5" data-testid="notifications-admin-panel" data-environment={activeEnv}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold flex flex-wrap items-center gap-2">
            <Mail size={18} className="text-blue-700" /> Transactional Email Notifications
            {r && (
              <span
                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                  isDev
                    ? "border-blue-300 bg-blue-50 text-blue-900"
                    : "border-slate-300 bg-slate-100 text-slate-800"
                }`}
                data-testid="badge-active-environment"
              >
                {envLabel}
              </span>
            )}
            <span
              className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900"
              data-testid="badge-production-locked"
            >
              <Lock size={11} /> Production Delivery Locked Off
            </span>
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5" data-testid="notifications-page-subtitle">
            {isDev
              ? "Development Resend transactional notification readiness, server-enforced development test budget, synthetic template previews, and development delivery audit history."
              : "Production Resend transactional notification readiness, production delivery overview, synthetic template previews, and production delivery audit history."}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={onRefresh} className="gap-1.5">
          <RefreshCw size={14} /> Refresh
        </Button>
      </div>

      {/* 1. Provider Configuration & 2. Environment-Aware Overview / Controlled Dev Testing */}
      {r && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Provider Configuration Card */}
          <section className="rounded-xl border border-border bg-card p-4 space-y-3" data-testid="section-provider-config">
            <h3 className="text-sm font-semibold flex items-center justify-between gap-2">
              <span>Provider Configuration (Resend)</span>
              <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-800">
                Mode: {r.deliveryMode}
              </span>
            </h3>
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div className="rounded-lg bg-muted/40 p-2.5">
                <dt className="text-muted-foreground">API Key Configured</dt>
                <dd className="font-semibold mt-0.5">{r.apiKeyConfigured ? "Yes (hidden)" : "No"}</dd>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5">
                <dt className="text-muted-foreground">Sending Domain ({r.approvedDomain})</dt>
                <dd className="font-semibold mt-0.5">
                  {r.domainVerificationStatus === "verified_by_owner" ? "Owner-Confirmed Verified" : "Unverified"}
                </dd>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5 sm:col-span-2">
                <dt className="text-muted-foreground">Configured Sender</dt>
                <dd className="font-mono text-[11px] mt-0.5 break-all">{r.fromAddress}</dd>
              </div>
              <div className={`rounded-lg bg-muted/40 p-2.5 ${isDev ? "" : "sm:col-span-2"}`}>
                <dt className="text-muted-foreground">Reply-To (Masked)</dt>
                <dd className="font-mono text-[11px] mt-0.5">{r.replyToMasked ?? "Not configured"}</dd>
              </div>
              {isDev && (
                <div className="rounded-lg bg-muted/40 p-2.5" data-testid="field-approved-test-recipient">
                  <dt className="text-muted-foreground">Approved Test Recipient</dt>
                  <dd className="font-mono text-[11px] mt-0.5">{r.testRecipientMasked ?? "Not configured"}</dd>
                </div>
              )}
            </dl>
            <p className="text-[11px] text-muted-foreground">{r.domainVerificationNote}</p>
            {r.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-950 space-y-1">
                <p className="font-semibold flex items-center gap-1"><AlertTriangle size={13} /> Configuration Notes</p>
                <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                  {r.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </div>
            )}
          </section>

          {/* Production: Production Delivery Overview | Development: Controlled Development Testing */}
          {!isDev && overview ? (
            <section className="rounded-xl border border-border bg-card p-4 space-y-3" data-testid="section-production-delivery-overview">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold flex items-center gap-1.5">
                  <Activity size={15} className="text-blue-700" /> Production Delivery Overview
                </h3>
                <span className="text-[11px] text-muted-foreground" data-testid="overview-reporting-period">
                  {overview.reportingPeriodLabel}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-muted-foreground">
                <div className="rounded-lg border border-blue-200/80 bg-blue-50/50 p-2 text-center" data-testid="prod-metric-queued">
                  <p className="text-[10px] uppercase tracking-wider text-blue-900/80">Queued / Pending</p>
                  <p className="text-base font-bold text-blue-950 mt-0.5 tabular-nums">{overview.currentStateCounts.queuedPending}</p>
                </div>
                <div className="rounded-lg border border-amber-200/70 bg-amber-50/60 p-2 text-center" data-testid="prod-metric-accepted">
                  <p className="text-[10px] uppercase tracking-wider text-amber-900/80">Provider Accepted</p>
                  <p className="text-base font-bold text-amber-950 mt-0.5 tabular-nums">{overview.currentStateCounts.providerAccepted}</p>
                </div>
                <div className="rounded-lg border border-emerald-200/80 bg-emerald-50/70 p-2 text-center" data-testid="prod-metric-delivered">
                  <p className="text-[10px] uppercase tracking-wider text-emerald-900/80">Delivered</p>
                  <p className="text-base font-bold text-emerald-900 mt-0.5 tabular-nums">{overview.currentStateCounts.delivered}</p>
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-2 text-center" data-testid="prod-metric-failed">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Failed</p>
                  <p className="text-base font-bold text-foreground mt-0.5 tabular-nums">{overview.currentStateCounts.failed}</p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-xs text-muted-foreground">
                <div className="rounded-lg border border-red-200/70 bg-red-50/50 p-2 text-center" data-testid="prod-metric-bounced">
                  <p className="text-[10px] uppercase tracking-wider text-red-900/80">Bounced</p>
                  <p className="text-base font-bold text-red-950 mt-0.5 tabular-nums">{overview.currentStateCounts.bounced}</p>
                </div>
                <div className="rounded-lg border border-red-200/70 bg-red-50/50 p-2 text-center" data-testid="prod-metric-complaints">
                  <p className="text-[10px] uppercase tracking-wider text-red-900/80">Complaints</p>
                  <p className="text-base font-bold text-red-950 mt-0.5 tabular-nums">{overview.currentStateCounts.complaints}</p>
                </div>
                <div className="rounded-lg border border-orange-200/80 bg-orange-50/60 p-2 text-center" data-testid="prod-metric-reconcile">
                  <p className="text-[10px] uppercase tracking-wider text-orange-900/80">Reconciliation Req.</p>
                  <p className="text-base font-bold text-orange-950 mt-0.5 tabular-nums">{overview.currentStateCounts.reconciliationRequired}</p>
                </div>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-2.5 text-[11px] text-muted-foreground space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">Historical Verified Webhook Events (All-Time)</span>
                  <span className="tabular-nums" data-testid="prod-historical-events-total">
                    Total: {overview.historicalEventTotals.totalEvents}
                  </span>
                </div>
                <p className="text-[11px]">
                  Delivered: {overview.historicalEventTotals.deliveredEvents} · Bounced: {overview.historicalEventTotals.bouncedEvents} · Complaints: {overview.historicalEventTotals.complainedEvents} · Delayed: {overview.historicalEventTotals.delayedEvents}
                </p>
                <p className="text-[11px]">
                  Production email delivery is suppressed and hard-locked off ({overview.currentStateCounts.suppressed} suppressed outbox record{overview.currentStateCounts.suppressed === 1 ? "" : "s"}). Current-state counts above reflect each notification&apos;s single latest outbox state; provider acceptance is never counted as delivered without a verified delivery webhook.
                </p>
              </div>
            </section>
          ) : isDev && b ? (
            <section className="rounded-xl border border-border bg-card p-4 space-y-3" data-testid="section-controlled-testing">
              <h3 className="text-sm font-semibold">Controlled Development Testing</h3>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Total Budget</p>
                  <p className="text-xl font-bold mt-0.5" data-testid="budget-total">{b.totalAuthorizedBudget}</p>
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Consumed</p>
                  <p className="text-xl font-bold mt-0.5" data-testid="budget-consumed">{b.reservedOrConsumed}</p>
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-2.5">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Remaining</p>
                  <p className="text-xl font-bold mt-0.5 text-blue-700" data-testid="budget-remaining">{b.remaining}</p>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-muted-foreground">
                <div className="rounded-lg border border-amber-200/70 bg-amber-50/60 p-2 text-center" data-testid="count-accepted">
                  <p className="text-[10px] uppercase tracking-wider text-amber-900/80">Accepted</p>
                  <p className="text-base font-bold text-amber-950 mt-0.5 tabular-nums">{b.acceptedCount}</p>
                </div>
                <div className="rounded-lg border border-emerald-200/80 bg-emerald-50/70 p-2 text-center" data-testid="count-delivered">
                  <p className="text-[10px] uppercase tracking-wider text-emerald-900/80">Delivered</p>
                  <p className="text-base font-bold text-emerald-900 mt-0.5 tabular-nums">{b.deliveredCount}</p>
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-2 text-center" data-testid="count-failed">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Failed</p>
                  <p className="text-base font-bold text-foreground mt-0.5 tabular-nums">{b.failedCount}</p>
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-2 text-center" data-testid="count-reconcile">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Reconcile</p>
                  <p className="text-base font-bold text-foreground mt-0.5 tabular-nums">{b.reconciliationRequiredCount}</p>
                </div>
              </div>

              <div className="pt-1 space-y-2">
                <Button
                  type="button"
                  disabled={!canClickTest}
                  onClick={onOpenConfirm}
                  className="w-full gap-2"
                  data-testid="button-send-controlled-test"
                >
                  <Send size={14} /> {sending ? "Sending..." : "Send Controlled Connectivity Test"}
                </Button>
                {r.disabledReasons.length > 0 && (
                  <div className="rounded-lg border border-border bg-muted/40 p-2.5 text-[11px] text-muted-foreground space-y-0.5" data-testid="test-disabled-reasons">
                    <p className="font-semibold text-foreground">Why testing is currently disabled:</p>
                    <ul className="list-disc pl-4 space-y-0.5">
                      {r.disabledReasons.map((reason, i) => <li key={i}>{reason}</li>)}
                    </ul>
                  </div>
                )}
                {sendFeedback && (
                  <p className={`text-xs rounded-lg p-2.5 border ${sendFeedback.ok ? "bg-emerald-50 border-emerald-200 text-emerald-900" : "bg-amber-50 border-amber-200 text-amber-950"}`}>
                    {sendFeedback.text}
                  </p>
                )}
              </div>
            </section>
          ) : null}
        </div>
      )}

      {/* 3. Webhook Readiness & Synthetic Template Previews */}
      {r && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="rounded-xl border border-border bg-card p-4 space-y-2" data-testid="section-webhook-readiness">
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <Webhook size={15} className="text-blue-700" /> Delivery Webhook Readiness ({envLabel})
            </h3>
            <p className="text-xs">
              Status:{" "}
              <strong className={r.webhookSecretConfigured ? "text-emerald-700" : "text-amber-800"}>
                {r.webhookSecretConfigured ? "Signing Secret Configured" : "Not Configured"}
              </strong>
            </p>
            <p className="text-xs text-muted-foreground leading-5">
              {isDev
                ? "Outbound connectivity testing can run without configured Resend webhooks, but verified inbox delivery, bounce, and complaint event reporting requires a configured Resend webhook and signing secret. Unsigned delivery events are rejected."
                : "Verified production inbox delivery, bounce, and complaint event reporting requires a configured Resend webhook and signing secret. Unsigned delivery events are rejected."}
            </p>
          </section>

          <section className="rounded-xl border border-border bg-card p-4 space-y-2.5" data-testid="section-template-previews">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold flex items-center gap-1.5">
                <Eye size={15} className="text-blue-700" /> Template Preview (Synthetic Data — Preview Only)
              </h3>
              <select
                value={previewType}
                onChange={(e) => onPreviewTypeChange(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                aria-label="Select notification template"
              >
                {(data?.availableTypes ?? []).map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Renders synthetic sample data locally for visual inspection. Previewing templates never initiates email delivery.
            </p>
            {preview ? (
              <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-1.5 text-xs">
                <p className="font-semibold">Subject: {preview.subject}</p>
                <p className="text-[11px] text-muted-foreground whitespace-pre-line max-h-32 overflow-y-auto">{preview.text}</p>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">Loading preview...</p>
            )}
          </section>
        </div>
      )}

      {/* 4. Notification History & Delivery Audit */}
      {data && (
        <section className="rounded-xl border border-border bg-card p-4 space-y-3" data-testid="section-notification-history">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              Notification History &amp; Delivery Audit — {envLabel} ({data.history.length})
            </h3>
            <span className="text-[11px] text-muted-foreground">
              Provider-accepted messages are never marked delivered without a verified delivery event.
            </span>
          </div>
          {data.history.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="history-empty-state">
              {isDev
                ? "No notification outbox records in development yet."
                : "No notification outbox records in production yet."}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Type &amp; Version</th>
                    <th className="py-2 pr-3 font-medium">Recipient</th>
                    <th className="py-2 pr-3 font-medium">Mode</th>
                    <th className="py-2 pr-3 font-medium">State</th>
                    <th className="py-2 pr-3 font-medium">Attempts</th>
                    <th className="py-2 pr-3 font-medium">Provider ID / Detail</th>
                    <th className="py-2 font-medium">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.history.map((row) => (
                    <tr key={row.id}>
                      <td className="py-2 pr-3">
                        <p className="font-medium">{row.notification_type}</p>
                        <p className="text-[10px] text-muted-foreground">{row.template_version}</p>
                      </td>
                      <td className="py-2 pr-3 font-mono text-[11px]">{row.recipient_email_masked}</td>
                      <td className="py-2 pr-3">{row.delivery_mode}</td>
                      <td className="py-2 pr-3">
                        <span className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-medium ${STATE_BADGE[row.state] ?? "bg-slate-100 text-slate-700"}`}>
                          {row.state}
                        </span>
                      </td>
                      <td className="py-2 pr-3">{row.attempt_count}</td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-muted-foreground">
                        {row.provider_message_id ?? row.last_error_class ?? "—"}
                      </td>
                      <td className="py-2 text-muted-foreground whitespace-nowrap">{fmtDate(row.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Explicit Confirmation Dialog for Controlled Connectivity Test (Development Only) */}
      {isDev && confirmOpen && r && b && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" data-testid="dialog-confirm-test-send">
          <div className="w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-xl space-y-4">
            <div className="flex items-start gap-2.5">
              <ShieldAlert size={20} className="text-blue-700 shrink-0 mt-0.5" />
              <div>
                <h4 className="text-base font-semibold">Confirm Controlled Connectivity Test</h4>
                <p className="text-xs text-muted-foreground mt-1">
                  The recipient is determined strictly by the server from the approved development allowlist.
                </p>
              </div>
            </div>
            <dl className="rounded-lg bg-muted/40 p-3 text-xs space-y-2">
              <div className="flex flex-col sm:flex-row sm:justify-between gap-1 sm:gap-3">
                <dt className="text-muted-foreground shrink-0">Approved Recipient</dt>
                <dd className="font-mono font-medium break-all sm:text-right">{r.testRecipientMasked ?? "—"}</dd>
              </div>
              <div className="flex flex-col sm:flex-row sm:justify-between gap-1 sm:gap-3">
                <dt className="text-muted-foreground shrink-0">Configured Sender</dt>
                <dd className="font-mono text-[11px] font-medium break-all sm:text-right" data-testid="confirm-sender-address">{r.fromAddress}</dd>
              </div>
              <div className="flex flex-col sm:flex-row sm:justify-between gap-1 sm:gap-3">
                <dt className="text-muted-foreground shrink-0">Configured Reply-To</dt>
                <dd className="font-mono text-[11px] break-all sm:text-right" data-testid="confirm-reply-to">{r.replyToMasked ?? "Not configured"}</dd>
              </div>
              <div className="flex flex-col sm:flex-row sm:justify-between gap-1 sm:gap-3">
                <dt className="text-muted-foreground shrink-0">Notification Type</dt>
                <dd className="font-mono font-medium sm:text-right">connectivity_test</dd>
              </div>
              <div className="flex flex-col sm:flex-row sm:justify-between gap-1 sm:gap-3">
                <dt className="text-muted-foreground shrink-0">Remaining Test Budget</dt>
                <dd className="font-semibold sm:text-right">{b.remaining} of {b.totalAuthorizedBudget}</dd>
              </div>
            </dl>
            <div className="text-[11px] text-muted-foreground space-y-1">
              <p>• This action may permanently consume 1 of your {b.totalAuthorizedBudget} authorized development test messages.</p>
              <p>• Provider acceptance does not guarantee or confirm inbox delivery; verify inbox receipt separately.</p>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="outline" size="sm" onClick={onCloseConfirm} disabled={sending}>
                Cancel
              </Button>
              <Button type="button" size="sm" onClick={onConfirmTestSend} disabled={!canClickTest} className="gap-1.5">
                <CheckCircle2 size={14} /> {sending ? "Sending..." : "Confirm & Send Test"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function NotificationsAdminPanel() {
  const qc = useQueryClient();
  const [previewType, setPreviewType] = React.useState("connectivity_test");
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const [sendFeedback, setSendFeedback] = React.useState<{ ok: boolean; text: string } | null>(null);

  const statusQ = useQuery<NotificationsStatusResponse>({
    queryKey: ["platform-admin", "notifications", "status"],
    queryFn: () => paGet("/notifications/status"),
    refetchOnWindowFocus: false,
  });

  const tplQ = useQuery<{ subject: string; html: string; text: string; version: string }>({
    queryKey: ["platform-admin", "notifications", "preview", previewType],
    queryFn: () => paGet(`/notifications/preview/${previewType}`),
    refetchOnWindowFocus: false,
  });

  const handleConfirmTestSend = async () => {
    const r = statusQ.data?.readiness;
    if (!r?.isDevelopmentEnv || !r?.canSendControlledTest || sending) return;
    setSending(true);
    setSendFeedback(null);
    try {
      const idempotencyKey = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await paSend<any>("POST", "/notifications/test-send", {
        notificationType: "connectivity_test",
        idempotencyKey,
      });
      setConfirmOpen(false);
      setSendFeedback({
        ok: res.state === "accepted",
        text:
          res.state === "accepted"
            ? `Provider accepted connectivity test (ID: ${res.providerMessageId ?? "recorded"}). Provider acceptance does not confirm inbox delivery.`
            : res.state === "reconciliation_required"
              ? "Delivery could not be confirmed. Check the provider before sending again."
              : `Request recorded with state '${res.state}'${res.errorClass ? ` (${res.errorClass})` : ""}.`,
      });
      await qc.invalidateQueries({ queryKey: ["platform-admin", "notifications", "status"] });
    } catch (err) {
      setConfirmOpen(false);
      setSendFeedback({ ok: false, text: errorText(err) });
      await qc.invalidateQueries({ queryKey: ["platform-admin", "notifications", "status"] });
    } finally {
      setSending(false);
    }
  };

  return (
    <NotificationsAdminView
      data={statusQ.data}
      preview={tplQ.data}
      previewType={previewType}
      onPreviewTypeChange={setPreviewType}
      onRefresh={() => statusQ.refetch()}
      confirmOpen={confirmOpen}
      onOpenConfirm={() => setConfirmOpen(true)}
      onCloseConfirm={() => setConfirmOpen(false)}
      sending={sending}
      sendFeedback={sendFeedback}
      onConfirmTestSend={handleConfirmTestSend}
    />
  );
}
