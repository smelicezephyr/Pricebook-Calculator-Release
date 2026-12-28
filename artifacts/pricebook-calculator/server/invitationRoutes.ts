import type { Express, RequestHandler } from "express";
import { clerkClient } from "@clerk/express";
import { getSafeClerkAuth } from "./clerkAuth";
import { pool } from "./db";
import { workspaceEntitlements } from "./billingState";
import { platformCsrf as requireSameOrigin, csrfToken } from "./platformSecurity";
import { sendWorkspaceInvitationEmail } from "./email";
import { acceptInvitation, invitationHash, InvitationError, issueInvitation, pendingInvitation,
  removeWorkspaceMember, requireInvitationManager, revokeInvitation } from "./workspaceInvitations";

declare module "express-session" {
  interface SessionData { pendingWorkspaceInvite?: string; acceptedWorkspaceInvite?: {workspaceId:number;userId:number} }
}
const route = (fn: RequestHandler): RequestHandler => async(req,res,next)=>{
  try { await fn(req,res,next); } catch(error) {
    if(error instanceof InvitationError) return res.status(error.status).json({code:error.code,message:error.message});
    // Not passed to the general error logger: database errors here can quote addresses or token hashes.
    const code=(error as {code?:unknown})?.code;
    console.error(`[Invitations] Request failed${typeof code==="string"&&/^[A-Z0-9_]{1,40}$/.test(code)?` (${code})`:""}`);
    if(res.headersSent) return;
    res.status(500).json({message:"Unable to process the invitation request. Try again."});
  }
};
// The entry point is public only to holders of a high-entropy invitation. It never
// grants access; Clerk verification and atomic acceptance remain mandatory.
export function registerInvitationEntry(app: Express) {
  app.post("/api/invitations/prepare",route(async(req,res)=>{
    const origin=req.get("origin"), host=req.get("x-forwarded-host")?.split(",")[0].trim()||req.get("host");
    if(!origin || new URL(origin).host!==host) return res.status(403).json({message:"Open the invitation from this application's own page."});
    if(typeof req.body.token!=="string" || !/^[a-f0-9]{64}$/.test(req.body.token))
      throw new InvitationError(400,"invalid_invitation","Invalid invitation link.");
    const hash=invitationHash(req.body.token), invite=await pendingInvitation(hash);
    req.session.pendingWorkspaceInvite=hash; delete req.session.acceptedWorkspaceInvite;
    req.session.save(error=>error?res.status(503).json({message:"Could not preserve this invitation. Retry."}):res.json({workspaceName:invite.workspace_name,expiresAt:invite.expires_at}));
  }));
}
export function registerInvitationAcceptance(app: Express) {
  app.get("/api/invitations/csrf",(req,res)=>{
    if(!req.user || req.user.appStatus!=="active") return res.status(401).json({message:"Sign in first."});
    req.session.platformCsrf??=csrfToken();
    res.setHeader("Cache-Control","no-store");
    res.json({token:req.session.platformCsrf});
  });
  app.get("/api/invitations/pending",route(async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    const accepted=req.session.acceptedWorkspaceInvite;
    if(accepted && accepted.userId===req.user?.id){
      const {rowCount}=await pool.query("SELECT 1 FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2",[accepted.workspaceId,req.user!.id]);
      if(rowCount)return res.json({accepted:true,workspaceId:accepted.workspaceId});
      delete req.session.acceptedWorkspaceInvite;
    }
    if(!req.session.pendingWorkspaceInvite) throw new InvitationError(404,"invitation_missing","Open your invitation link first.");
    const invite=await pendingInvitation(req.session.pendingWorkspaceInvite);
    res.json({workspaceName:invite.workspace_name,expiresAt:invite.expires_at});
  }));
  app.post("/api/invitations/accept",requireSameOrigin,route(async(req,res)=>{
    const auth=getSafeClerkAuth(req);
    if(!req.user || !auth.userId || auth.userId!==req.user.clerkUserId)
      return res.status(401).json({message:"Sign in through the existing Clerk authentication to accept."});
    if(!req.session.pendingWorkspaceInvite) {
      const accepted=req.session.acceptedWorkspaceInvite;
      if(accepted?.userId===req.user.id){
        const {rowCount}=await pool.query("SELECT 1 FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2",[accepted.workspaceId,req.user.id]);
        if(rowCount)return res.json({workspaceId:accepted.workspaceId});
      }
      throw new InvitationError(404,"invitation_missing","Open your invitation link first.");
    }
    const user=await clerkClient.users.getUser(auth.userId), email=user.primaryEmailAddress;
    if(email?.verification?.status!=="verified") return res.status(403).json({message:"Verify your invited email through Clerk first."});
    const result=await acceptInvitation(req.session.pendingWorkspaceInvite,{clerkUserId:auth.userId,email:email.emailAddress,name:user.fullName||email.emailAddress},req.user.id);
    req.session.activeWorkspaceId=result.workspaceId;delete req.session.billingCustomerPreview;
    req.session.acceptedWorkspaceInvite=result;delete req.session.pendingWorkspaceInvite;
    res.json({workspaceId:result.workspaceId});
  }));
}
async function deliver(req:any,invitation:Awaited<ReturnType<typeof issueInvitation>>) {
  // Same-origin/CSRF validation already ran. Do not guess a production hostname.
  const delivery=await sendWorkspaceInvitationEmail({id:invitation.id,email:invitation.email,
    workspaceName:invitation.workspaceName,expiresAt:invitation.expiresAt,
    acceptUrl:`${new URL(req.get("origin")).origin}/accept-invitation#${invitation.token}`});
  return {id:invitation.id,token:invitation.token,expiresAt:invitation.expiresAt,delivery};
}
export function registerWorkspaceTeam(app: Express) {
  const manager:RequestHandler=route(async(req,res,next)=>{
    if(!req.user||!req.workspace) return res.status(401).json({message:"Sign in to a workspace first."});
    await requireInvitationManager(req.workspace.id,req.user.id);next();
  });
  app.get("/api/workspace/team",manager,route(async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    const id=req.workspace!.id;
    const [{rows:members},{rows:invitations},entitlement]=await Promise.all([
      pool.query(`SELECT u.id,u.name,u.email,m.role FROM workspace_memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY u.id`,[id]),
      pool.query(`SELECT id::int,email,expires_at AS "expiresAt",CASE WHEN expires_at<=now() THEN 'expired' ELSE 'pending' END status
        FROM workspace_invitations WHERE workspace_id=$1 AND status='pending' ORDER BY id`,[id]),
      workspaceEntitlements(id,false,false)]);
    const pendingInvitations=invitations.filter(i=>i.status==="pending").length;
    res.json({workspaceId:id,workspaceName:req.workspace!.name,members,invitations,
      seatLimit:entitlement.seatLimit,seatsUsed:entitlement.seatsUsed,pendingInvitations,
      canInvite:entitlement.canInvite&&entitlement.seatLimit!==null&&entitlement.seatsUsed<entitlement.seatLimit});
  }));
  app.post("/api/workspace/invitations",manager,requireSameOrigin,route(async(req,res)=>{
    const invite=await issueInvitation(req.workspace!.id,req.user!.id,req.body.email);
    res.status(201).json(await deliver(req,invite));
  }));
  app.post("/api/workspace/invitations/:id/resend",manager,requireSameOrigin,route(async(req,res)=>{
    const id=Number(req.params.id);
    const {rows:[invite]}=await pool.query("SELECT email FROM workspace_invitations WHERE id=$1 AND workspace_id=$2 AND status='pending'",[id,req.workspace!.id]);
    if(!invite)throw new InvitationError(404,"invitation_unavailable","Pending invitation not found in this workspace.");
    res.json(await deliver(req,await issueInvitation(req.workspace!.id,req.user!.id,invite.email,id)));
  }));
  app.delete("/api/workspace/invitations/:id",manager,requireSameOrigin,route(async(req,res)=>{
    await revokeInvitation(req.workspace!.id,req.user!.id,Number(req.params.id));res.json({revoked:true});
  }));
  app.delete("/api/workspace/members/:id",manager,requireSameOrigin,route(async(req,res)=>{
    await removeWorkspaceMember(req.workspace!.id,req.user!.id,Number(req.params.id));res.json({removed:true});
  }));
}
