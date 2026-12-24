import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Lock, Unlock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorText, paSend } from "@/lib/platformAdmin";
import { inquiryChannelOpenPhrase, type ManagedChannel } from "@shared/inquiryChannels";
import type { InquiryKind } from "@shared/inquiryConsent";

export interface ChannelChange {
  id: number; channel: InquiryKind; before: boolean; after: boolean; reason: string; actorName: string; at: string;
}
export interface ChannelState {
  channel: InquiryKind; label: string; configuredOpen: boolean; effectiveOpen: boolean;
  blockers: string[]; lastChange: ChannelChange | null;
}

const when = (value: string) => new Date(value).toLocaleString();
const openClosed = (value: boolean) => (value ? "Open" : "Closed");

export function ChannelBadge({ state }: { state: Pick<ChannelState, "effectiveOpen" | "configuredOpen" | "blockers"> }) {
  const [label, style] = state.effectiveOpen
    ? ["Open", "border-emerald-300 bg-emerald-50 text-emerald-900"]
    : state.blockers.length
      ? ["Blocked / Not Ready", "border-amber-300 bg-amber-50 text-amber-900"]
      : ["Closed", "border-red-300 bg-red-50 text-red-900"];
  return <span className={`inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${style}`}>{label}</span>;
}

/** Owner control for Enterprise or Consultant Partner. Founding Customer keeps its own waitlist control. */
function ManagedChannelControl({ state, environment }: { state: ChannelState; environment: "development" | "production" }) {
  const qc = useQueryClient();
  const channel = state.channel as ManagedChannel;
  const [expanded, setExpanded] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const opening = !state.configuredOpen;
  const needsPhrase = opening && environment === "production";
  const required = inquiryChannelOpenPhrase(channel);

  const submit = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await paSend("PATCH", `/inquiry-channels/${channel}`, {
        open: opening, expectedEnvironment: environment, reason: reason.trim(), confirmChange: true,
        ...(needsPhrase ? { productionConfirmPhrase: phrase } : {}),
      });
      setReason(""); setConfirmed(false); setPhrase("");
      setMessage(`${state.label} is now ${openClosed(opening).toLowerCase()} in ${environment}.`);
      await qc.invalidateQueries({ queryKey: ["platform-admin", "inquiries"] });
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md border border-border/80">
      <button type="button" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}
        className="flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-semibold hover:bg-muted/40"
        data-testid={`button-manage-channel-${channel}`}>
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Manage (Owner only)
      </button>
      {expanded && (
        <div className="space-y-2 border-t border-border/70 p-2.5 text-xs">
          <p>
            {opening
              ? <>Opening lets anyone visiting the public site in <strong className="uppercase">{environment}</strong> submit {state.label}. The other channels do not change.</>
              : <>Closing stops new {state.label} submissions in <strong className="uppercase">{environment}</strong> immediately. The other channels do not change.</>}
          </p>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required)" maxLength={500}
            className="h-9 text-xs" aria-label={`Reason for changing ${state.label}`} />
          {needsPhrase && (
            <div className="space-y-1">
              <p>Type <span className="font-mono font-bold break-words">{required}</span></p>
              <Input value={phrase} onChange={(e) => setPhrase(e.target.value)} className="h-9 font-mono text-xs"
                aria-label="Production confirmation phrase" />
            </div>
          )}
          <label className="flex cursor-pointer items-start gap-2">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
            <span>I confirm {opening ? "opening" : "closing"} {state.label}.</span>
          </label>
          <Button type="button" size="sm" variant={opening ? "default" : "destructive"} className="gap-1.5"
            disabled={busy || reason.trim().length < 5 || !confirmed ||
              (opening && state.blockers.length > 0) || (needsPhrase && phrase !== required)}
            onClick={() => void submit()} data-testid={`button-toggle-channel-${channel}`}>
            {opening ? <Unlock size={14} /> : <Lock size={14} />} {opening ? "Open" : "Close"} ({environment})
          </Button>
          {message && <p role="status" className="font-medium">{message}</p>}
        </div>
      )}
    </div>
  );
}

interface Props {
  channels: ChannelState[];
  environment: "development" | "production" | null;
  canManage: boolean;
}

export function InquiryChannelCards({ channels, environment, canManage }: Props) {
  return (
    <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-3" data-testid="inquiry-channel-cards">
      {channels.map((c) => (
        <div key={c.channel} className="min-w-0 space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3" data-testid={`channel-card-${c.channel}`}>
          <div className="flex flex-wrap items-start justify-between gap-1.5">
            <h4 className="text-xs font-semibold">{c.label}</h4>
            <ChannelBadge state={c} />
          </div>
          <dl className="grid grid-cols-2 gap-1 text-[11px]">
            <dt className="text-muted-foreground">Configured</dt><dd className="font-medium">{openClosed(c.configuredOpen)}</dd>
            <dt className="text-muted-foreground">Effective</dt><dd className="font-medium">{c.effectiveOpen ? "Accepting" : "Not accepting"}</dd>
          </dl>
          {c.blockers.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-amber-900">
              {c.blockers.map((b) => <li key={b}>{b}</li>)}
            </ul>
          )}
          <p className="text-[11px] text-muted-foreground">
            {c.lastChange
              ? <>Last changed {when(c.lastChange.at)} by <span className="font-medium text-foreground">{c.lastChange.actorName}</span></>
              : "Never changed in this environment."}
          </p>
          {c.channel !== "founding_customer" && canManage && environment && (
            <ManagedChannelControl key={`${environment}-${c.configuredOpen}`} state={c} environment={environment} />
          )}
          {c.channel === "founding_customer" && canManage && (
            <p className="text-[11px] text-muted-foreground">Managed with the waitlist control below.</p>
          )}
        </div>
      ))}
    </div>
  );
}

export function ChannelHistory({ history, channels }: { history: ChannelChange[]; channels: ChannelState[] }) {
  if (!history.length) return null;
  const label = (kind: InquiryKind) => channels.find((c) => c.channel === kind)?.label ?? kind;
  return (
    <div className="space-y-1 border-t border-border/60 pt-2.5" data-testid="channel-history">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Availability History</p>
      <div className="max-h-40 space-y-1 overflow-y-auto">
        {history.map((h) => (
          <p key={h.id} className="text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">{label(h.channel)}</span>: <strong>{openClosed(h.before)}</strong> →{" "}
            <strong>{openClosed(h.after)}</strong> · {h.actorName} · {when(h.at)} — {h.reason}
          </p>
        ))}
      </div>
    </div>
  );
}
