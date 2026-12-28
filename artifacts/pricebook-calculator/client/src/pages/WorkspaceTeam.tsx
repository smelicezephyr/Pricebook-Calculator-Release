import { useEffect, useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { appBase, workspaceGet, workspaceSend } from "@/lib/workspaceApi";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { ArrowLeft, Copy, Loader2, Mail, RefreshCw, Send, UserX, Users, X } from "lucide-react";

type Team = {
  workspaceId: number; workspaceName: string;
  members: { id: number; name: string; email: string; role: string }[];
  invitations: { id: number; email: string; expiresAt: string; status: "pending" | "expired" }[];
  seatLimit: number; seatsUsed: number; pendingInvitations: number; canInvite: boolean;
};
type InviteResult = { id: number; token: string; expiresAt: string; delivery: "sent" | "suppressed" | "unconfirmed" | "failed" };

const TEAM_KEY = ["/api/workspace/team"];
const fmt = (d: string) => new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const deliveryText: Record<InviteResult["delivery"], string> = {
  sent: "Invitation email sent.",
  suppressed: "No email was sent: delivery is turned off for this message. Share the link below directly.",
  unconfirmed: "Email delivery could not be confirmed. Share the link below directly.",
  failed: "The email was not sent. Share the link below directly, or resend.",
};

export default function WorkspaceTeam() {
  const { toast } = useToast();
  const [email, setEmail] = useState("");
  const [shareLink, setShareLink] = useState<{ url: string; email: string; delivery: InviteResult["delivery"]; expiresAt: string } | null>(null);

  const team = useQuery<Team>({ queryKey: TEAM_KEY, queryFn: () => workspaceGet<Team>("/api/workspace/team"), refetchInterval: 20_000, refetchOnWindowFocus: true, retry: false });

  // Shareable link is transient: hide after 2 minutes and on unmount (never persisted).
  useEffect(() => {
    if (!shareLink) return;
    const t = window.setTimeout(() => setShareLink(null), 120_000);
    return () => window.clearTimeout(t);
  }, [shareLink]);

  const reveal = (r: InviteResult, to: string) => {
    setShareLink({ url: `${window.location.origin}${appBase}/accept-invitation#${r.token}`, email: to, delivery: r.delivery, expiresAt: r.expiresAt });
  };
  const fail = (e: unknown) => toast({ title: "Action failed", description: e instanceof Error ? e.message : "Request failed.", variant: "destructive" });
  const refresh = () => queryClient.invalidateQueries({ queryKey: TEAM_KEY });

  const invite = useMutation({
    mutationFn: (to: string) => workspaceSend<InviteResult>("POST", "/api/workspace/invitations", { email: to }),
    onSuccess: (r, to) => { reveal(r, to); setEmail(""); toast({ title: "Invitation created", description: deliveryText[r.delivery] }); },
    onError: fail, onSettled: refresh,
  });
  const resend = useMutation({
    mutationFn: (inv: { id: number; email: string }) => workspaceSend<InviteResult>("POST", `/api/workspace/invitations/${inv.id}/resend`, {}),
    onSuccess: (r, inv) => { reveal(r, inv.email); toast({ title: "Invitation renewed", description: deliveryText[r.delivery] }); },
    onError: fail, onSettled: refresh,
  });
  const revoke = useMutation({
    mutationFn: (id: number) => workspaceSend("DELETE", `/api/workspace/invitations/${id}`),
    onSuccess: () => { setShareLink(null); toast({ title: "Invitation revoked" }); }, onError: fail, onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) => workspaceSend("DELETE", `/api/workspace/members/${id}`),
    onSuccess: () => toast({ title: "Member removed", description: "Their access to this workspace has ended." }), onError: fail, onSettled: refresh,
  });

  const copy = async () => {
    if (!shareLink) return;
    try { await navigator.clipboard.writeText(shareLink.url); toast({ title: "Link copied" }); }
    catch { toast({ title: "Copy failed", description: "Select and copy the link manually.", variant: "destructive" }); }
  };

  const d = team.data;
  const full = d ? d.seatsUsed >= d.seatLimit : false;
  const pct = d && d.seatLimit > 0 ? Math.min(100, (d.seatsUsed / d.seatLimit) * 100) : 0;

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/" className="mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" data-testid="link-back"><ArrowLeft size={12} /> Back to Pricebook Calc</Link>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2"><Users size={22} /> Workspace Team</h1>
          <p className="text-muted-foreground text-sm mt-1" data-testid="text-workspace-name">
            {d ? <>Seats and invitations for <strong>{d.workspaceName}</strong>. Members only see this workspace's customers and pricing.</> : "Seats and invitations for your workspace."}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => team.refetch()} disabled={team.isFetching} data-testid="button-refresh-team">
          <RefreshCw className={`w-4 h-4 mr-1 ${team.isFetching ? "animate-spin" : ""}`} /> Refresh
        </Button>
      </div>

      {team.isLoading ? (
        <div className="space-y-4"><Skeleton className="h-28 w-full rounded-xl" /><Skeleton className="h-56 w-full rounded-xl" /></div>
      ) : team.isError || !d ? (
        <Card className="border-destructive/30"><CardContent className="py-8 text-center space-y-3">
          <p className="text-sm text-destructive" role="alert" data-testid="text-team-error">{team.error instanceof Error ? team.error.message : "Could not load the team."}</p>
          <Button size="sm" variant="outline" onClick={() => team.refetch()} data-testid="button-retry-team">Try again</Button>
        </CardContent></Card>
      ) : (
        <>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center justify-between">
                <span>Seat capacity</span>
                <span className="font-mono text-sm" data-testid="text-seats">{d.seatsUsed} / {d.seatLimit}</span>
              </CardTitle>
              <CardDescription>Seats used include active members and unexpired pending invitations ({d.pendingInvitations} pending).</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="h-2 rounded-full bg-muted overflow-hidden"><div className={`h-full rounded-full ${full ? "bg-amber-500" : "bg-primary"}`} style={{ width: `${pct}%` }} /></div>
              {d.canInvite ? (
                <form className="flex flex-col sm:flex-row gap-2" onSubmit={(e) => { e.preventDefault(); const v = email.trim(); if (v) invite.mutate(v); }}>
                  <Input type="email" required placeholder="teammate@company.com" value={email} onChange={(e) => setEmail(e.target.value)} disabled={invite.isPending || full} data-testid="input-invite-email" />
                  <Button type="submit" disabled={invite.isPending || full || !email.trim()} data-testid="button-send-invite">
                    {invite.isPending ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : <Send className="w-4 h-4 mr-1" />} Invite
                  </Button>
                </form>
              ) : (
                <p className="text-sm text-muted-foreground" data-testid="text-cannot-invite">Invitations require covered Business or authorized Enterprise access and an available licensed seat.</p>
              )}
              {full && <p className="text-sm text-amber-700" data-testid="text-seats-full">All seats are occupied or reserved. Revoke a pending invitation, remove a member, or increase your licensed seats.</p>}

              {shareLink && (
                <div className="rounded-xl border border-primary/30 bg-primary/5 p-3 space-y-2" data-testid="panel-share-link">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm"><strong>{shareLink.email}</strong>: {deliveryText[shareLink.delivery]}</p>
                    <button onClick={() => setShareLink(null)} aria-label="Hide link" className="text-muted-foreground hover:text-foreground" data-testid="button-hide-link"><X size={14} /></button>
                  </div>
                  <div className="flex gap-2">
                    <Input readOnly value={shareLink.url} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" data-testid="input-share-link" />
                    <Button size="sm" variant="outline" onClick={copy} data-testid="button-copy-link"><Copy className="w-4 h-4 mr-1" /> Copy</Button>
                  </div>
                  <p className="text-xs text-muted-foreground">Expires {fmt(shareLink.expiresAt)}. This link is shown once and hides automatically. Anyone with it can join, so share it privately.</p>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3"><CardTitle className="text-base">Members ({d.members.length})</CardTitle></CardHeader>
            <CardContent className="space-y-2">
              {d.members.map((m) => (
                <div key={m.id} className="flex items-center justify-between gap-3 border rounded-xl p-3" data-testid={`row-member-${m.id}`}>
                  <div className="min-w-0"><p className="text-sm font-medium truncate">{m.name}</p><p className="text-xs text-muted-foreground truncate">{m.email}</p></div>
                  <div className="flex items-center gap-2">
                    <Badge variant={m.role === "owner" ? "default" : "secondary"} className="capitalize text-xs" data-testid={`text-member-role-${m.id}`}>{m.role}</Badge>
                    {m.role !== "owner" && (
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button variant="ghost" size="sm" className="h-8 w-8 p-0 text-muted-foreground hover:text-destructive" disabled={remove.isPending} aria-label={`Remove ${m.name}`} data-testid={`button-remove-member-${m.id}`}><UserX className="w-4 h-4" /></Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Remove {m.name}?</AlertDialogTitle>
                            <AlertDialogDescription>{m.email} will immediately lose access to {d.workspaceName} and its customer data. Their seat becomes available.</AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction onClick={() => remove.mutate(m.id)} className="bg-destructive text-destructive-foreground hover:bg-destructive/90" data-testid={`button-confirm-remove-${m.id}`}>Remove member</AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3"><CardTitle className="text-base">Invitations ({d.invitations.length})</CardTitle></CardHeader>
            <CardContent className="space-y-2">
              {d.invitations.length === 0 ? (
                <div className="text-center py-6 text-sm text-muted-foreground"><Mail className="mx-auto mb-2 opacity-50" size={20} />No open invitations.</div>
              ) : d.invitations.map((i) => (
                <div key={i.id} className="flex flex-wrap items-center justify-between gap-3 border rounded-xl p-3" data-testid={`row-invitation-${i.id}`}>
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{i.email}</p>
                    <p className="text-xs text-muted-foreground">{i.status === "expired" ? "Expired" : "Expires"} {fmt(i.expiresAt)}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={i.status === "pending" ? "secondary" : "outline"} className="capitalize text-xs" data-testid={`status-invitation-${i.id}`}>{i.status}</Badge>
                    <>
                      <Button size="sm" variant="outline" disabled={resend.isPending} onClick={() => resend.mutate({ id: i.id, email: i.email })} data-testid={`button-resend-${i.id}`}>
                        {resend.isPending && resend.variables?.id === i.id ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <RefreshCw className="w-3 h-3 mr-1" />} Resend
                      </Button>
                      <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={revoke.isPending} onClick={() => revoke.mutate(i.id)} data-testid={`button-revoke-${i.id}`}>Revoke</Button>
                    </>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
