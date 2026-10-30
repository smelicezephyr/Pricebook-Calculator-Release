import { useEffect, useRef, useState } from "react";
import { useClerk } from "@clerk/react";
import { useAuth } from "@/contexts/AuthContext";
import { queryClient } from "@/lib/queryClient";
import { appBase, publicPost, workspaceGet, workspaceSend } from "@/lib/workspaceApi";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CheckCircle2, Loader2, MailOpen } from "lucide-react";

type Pending = { workspaceName: string; expiresAt: string } | { accepted: true; workspaceId: number };

export default function AcceptInvitation() {
  const { user } = useAuth();
  const clerk = useClerk();
  const [pending, setPending] = useState<Pending | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [accepting, setAccepting] = useState(false);
  const generation = useRef(0);
  const returnUrl = `${window.location.origin}${appBase}/accept-invitation`;
  const goHome = () => { queryClient.clear(); window.location.assign(`${appBase}/`); };

  useEffect(() => {
    let alive=true;
    let queue=Promise.resolve();
    const load=()=>{
      const token=window.location.hash.replace(/^#/,"");
      const current=++generation.current;
      setLoading(true);setError("");setPending(null);
      // A fresh invitation can change only the fragment on this same mounted
      // page. Serialize session preparation and discard stale error/results.
      queue=queue.then(async()=>{
        if(!alive||current!==generation.current)return;
        try{
          if(token){
            if(window.location.hash===`#${token}`)
              window.history.replaceState(null,"",window.location.pathname+window.location.search);
            await publicPost("/api/invitations/prepare",{token});
          }
          const result=await workspaceGet<Pending>("/api/invitations/pending");
          if(alive&&current===generation.current)setPending(result);
        }catch(e){
          if(alive&&current===generation.current)setError(e instanceof Error?e.message:"This invitation could not be loaded.");
        }finally{
          if(alive&&current===generation.current)setLoading(false);
        }
      });
    };
    const onHashChange=()=>{if(window.location.hash)load();};
    load();window.addEventListener("hashchange",onHashChange);
    return()=>{alive=false;window.removeEventListener("hashchange",onHashChange);};
  }, []);

  const accept = async () => {
    setAccepting(true); setError("");
    try { await workspaceSend<{ workspaceId: number }>("POST", "/api/invitations/accept", {}); goHome(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not accept the invitation."); setAccepting(false); }
  };

  const accepted = pending && "accepted" in pending;
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-slate-50 px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border bg-white p-8 shadow-sm space-y-5">
        <img src={`${appBase}/logo.svg`} alt="Pricebook Calc" className="h-9" />
        {loading ? (
          <div className="space-y-3"><Skeleton className="h-7 w-3/4" /><Skeleton className="h-4 w-full" /><Skeleton className="h-10 w-full" /></div>
        ) : accepted ? (
          <>
            <CheckCircle2 className="text-emerald-600" size={28} />
            <h1 className="text-2xl font-semibold" data-testid="text-invite-accepted">You have joined the workspace</h1>
            <p className="text-slate-600">Your seat is active. Continue to open Pricebook Calc.</p>
            <Button className="w-full" onClick={goHome} data-testid="button-continue">Continue</Button>
          </>
        ) : pending ? (
          <>
            <MailOpen className="text-blue-700" size={28} />
            <h1 className="text-2xl font-semibold">Join <span data-testid="text-workspace-name">{pending.workspaceName}</span></h1>
            <p className="text-slate-600">You were invited to this private Pricebook Calc workspace. Invitation expires {new Date(pending.expiresAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}.</p>
            {user ? (
              <>
                <p className="text-sm text-slate-500">Signed in as <strong>{user.email}</strong>.</p>
                <Button className="w-full" onClick={accept} disabled={accepting} data-testid="button-accept-invite">
                  {accepting && <Loader2 className="w-4 h-4 animate-spin mr-1" />} Join workspace
                </Button>
              </>
            ) : (
              <div className="space-y-2">
                <Button className="w-full" onClick={() => clerk.openSignUp({ forceRedirectUrl: returnUrl })} data-testid="button-invite-signup">Create account and join</Button>
                <Button variant="outline" className="w-full" onClick={() => clerk.openSignIn({ forceRedirectUrl: returnUrl })} data-testid="button-invite-signin">I already have an account</Button>
              </div>
            )}
          </>
        ) : null}
        {error && <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert" data-testid="text-invite-error">{error}</p>}
        {!loading && !pending && (
          <a className="inline-block text-sm font-semibold text-blue-700" href={`${appBase}/`} data-testid="link-home">Go to Pricebook Calc</a>
        )}
      </div>
    </div>
  );
}
