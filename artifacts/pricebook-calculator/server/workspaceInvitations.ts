import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { evaluateCoverage } from "./billingState";
import { pricingMode } from "./billingEnvironment";
import { audit } from "./platformSecurity";

export class InvitationError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export const invitationHash = (token: string) => createHash("sha256").update(token).digest("hex");
export function normalizedInvitationEmail(value: unknown) {
  if (typeof value !== "string" || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))
    throw new InvitationError(400,"invalid_email","Enter a valid email address.");
  return value.trim().toLowerCase();
}
export async function invitationTransaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client=await pool.connect();
  try { await client.query("BEGIN"); const result=await work(client); await client.query("COMMIT"); return result; }
  catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
async function lockWorkspace(client: PoolClient, workspaceId: number) {
  const {rows:[workspace]}=await client.query("SELECT id,name,owner_user_id,status FROM workspaces WHERE id=$1 FOR UPDATE",[workspaceId]);
  if(!workspace || workspace.status!=="active") throw new InvitationError(403,"workspace_unavailable","This workspace is unavailable.");
  return workspace;
}
async function requireManager(client: PoolClient, workspace: any, actor: number) {
  const {rows:[user]}=await client.query(`SELECT u.app_status,m.role FROM users u LEFT JOIN workspace_memberships m
    ON m.user_id=u.id AND m.workspace_id=$1 WHERE u.id=$2`,[workspace.id,actor]);
  if(user?.app_status!=="active" || (workspace.owner_user_id!==actor && user?.role!=="admin"))
    throw new InvitationError(403,"workspace_admin_required","Workspace owner or administrator access required.");
}
export async function requireInvitationManager(workspaceId: number, actor: number) {
  return invitationTransaction(async client=>{
    const workspace=await lockWorkspace(client,workspaceId); await requireManager(client,workspace,actor); return workspace;
  });
}
async function capacity(client: PoolClient, workspaceId: number, existingReservation: boolean) {
  // No platform administrator subscription exemption: only this workspace's paid/authorized contract.
  const {rows:[contract]}=await client.query(`SELECT s.*,a.state agreement_state,a.starts_at,a.expires_at
    FROM billing_workspace_subscriptions s LEFT JOIN billing_pricing_agreements a ON a.id=s.agreement_id
    AND a.workspace_id=s.workspace_id AND a.pricing_mode=$2 WHERE s.workspace_id=$1 FOR SHARE OF s`,[workspaceId,pricingMode()]);
  if(!evaluateCoverage(contract)||!["business","enterprise"].includes(contract?.plan_id)||
    !Number.isInteger(contract?.contracted_pricing?.includedSeats))
    throw new InvitationError(402,"invitations_not_licensed","Only a covered Business or explicitly authorized Enterprise workspace can invite users.");
  const {rows:[usage]}=await client.query(`SELECT
    (SELECT count(*)::int FROM (SELECT user_id FROM workspace_memberships WHERE workspace_id=$1 UNION SELECT owner_user_id FROM workspaces WHERE id=$1) members)
    +(SELECT count(*)::int FROM workspace_invitations WHERE workspace_id=$1 AND status='pending' AND expires_at>now()) seats`,[workspaceId]);
  const limit=contract.contracted_pricing.includedSeats+contract.additional_seats;
  if(usage.seats+(existingReservation?0:1)>limit)
    throw new InvitationError(409,"seat_capacity","All licensed seats are occupied or reserved by pending invitations.");
}
export async function issueInvitation(workspaceId: number, actor: number, emailValue: unknown, resendId?: number) {
  const email=normalizedInvitationEmail(emailValue);
  return invitationTransaction(async client=>{
    const workspace=await lockWorkspace(client,workspaceId);
    await requireManager(client,workspace,actor);
    const {rows:[member]}=await client.query(`SELECT u.id FROM users u WHERE lower(u.email)=$2 AND
      (u.id=$3 OR EXISTS(SELECT 1 FROM workspace_memberships m WHERE m.workspace_id=$1 AND m.user_id=u.id))`,
      [workspaceId,email,workspace.owner_user_id]);
    if(member) throw new InvitationError(409,"already_member","This user already belongs to this workspace.");
    const {rows:[existing]}=await client.query("SELECT *,expires_at>now() valid FROM workspace_invitations WHERE workspace_id=$1 AND email=$2 AND status='pending' FOR UPDATE",[workspaceId,email]);
    if(resendId && (!existing || Number(existing.id)!==resendId))
      throw new InvitationError(404,"invitation_unavailable","Pending invitation not found in this workspace.");
    if(existing?.valid && !resendId)
      throw new InvitationError(409,"duplicate_invitation","An invitation is already pending. Resend or revoke it.");
    await capacity(client,workspaceId,existing?.valid===true);
    const token=randomBytes(32).toString("hex"), hash=invitationHash(token);
    const {rows:[invitation]}=existing
      ? await client.query(`UPDATE workspace_invitations SET token_hash=$2,expires_at=now()+interval '72 hours',created_by=$3
          WHERE id=$1 RETURNING id,expires_at`,[existing.id,hash,actor])
      : await client.query(`INSERT INTO workspace_invitations(workspace_id,email,token_hash,created_by,expires_at)
          VALUES($1,$2,$3,$4,now()+interval '72 hours') RETURNING id,expires_at`,[workspaceId,email,hash,actor]);
    await audit(client,actor,resendId?"workspace.invitation_resent":"workspace.invitation_created",workspaceId,null,null,{invitationId:invitation.id});
    return {id:Number(invitation.id),token,expiresAt:invitation.expires_at,workspaceName:workspace.name,email};
  });
}
export async function pendingInvitation(hash: string) {
  const {rows:[invite]}=await pool.query(`SELECT i.*,w.name workspace_name,w.status workspace_status FROM workspace_invitations i
    JOIN workspaces w ON w.id=i.workspace_id WHERE token_hash=$1`,[hash]);
  if(!invite || invite.status!=="pending") throw new InvitationError(410,"invitation_unavailable","This invitation was revoked, accepted, or is invalid.");
  if(new Date(invite.expires_at).getTime()<=Date.now())
    throw new InvitationError(410,"invitation_expired","This invitation expired. Ask the workspace administrator to resend it.");
  if(invite.workspace_status!=="active") throw new InvitationError(403,"workspace_unavailable","This workspace is unavailable.");
  return invite;
}
export type VerifiedInviteIdentity={clerkUserId:string; email:string; name:string; avatarUrl?:string};
export async function acceptInvitation(hash: string, identity: VerifiedInviteIdentity, existingUserId?: number) {
  const hint=await pendingInvitation(hash);
  return invitationTransaction(async client=>{
    const workspace=await lockWorkspace(client,hint.workspace_id);
    const {rows:[invite]}=await client.query(`SELECT *,expires_at>now() valid FROM workspace_invitations WHERE token_hash=$1 FOR UPDATE`,[hash]);
    if(!invite?.valid || invite.status!=="pending")
      throw new InvitationError(410,"invitation_unavailable","This invitation expired, was revoked, or has already been accepted.");
    if(normalizedInvitationEmail(identity.email)!==invite.email)
      throw new InvitationError(403,"invitation_email_mismatch","Sign in with the verified email address this invitation was sent to.");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[invite.email]);
    let {rows:[user]}=await client.query("SELECT * FROM users WHERE clerk_user_id=$1 OR lower(email)=$2 FOR UPDATE",[identity.clerkUserId,invite.email]);
    if(user && (user.clerk_user_id!==identity.clerkUserId || (existingUserId && user.id!==existingUserId)))
      throw new InvitationError(409,"account_link_required","This email belongs to another account. Complete the existing account-linking process.");
    if(user?.app_status==="suspended") throw new InvitationError(403,"account_suspended","Application access has been suspended.");
    if(user) {
      const {rows}=await client.query("SELECT 1 FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2",[workspace.id,user.id]);
      if(rows.length || workspace.owner_user_id===user.id) throw new InvitationError(409,"already_member","You already belong to this workspace.");
    }
    await capacity(client,workspace.id,true);
    // New local accounts exist only after verified Clerk identity + live invitation + capacity
    // are checked in the same transaction. Never creates an extra private workspace.
    if(!user) ({rows:[user]}=await client.query(`INSERT INTO users(clerk_user_id,email,name,avatar_url,role)
      VALUES($1,$2,$3,$4,'user') RETURNING *`,[identity.clerkUserId,invite.email,identity.name,identity.avatarUrl??null]));
    await client.query(`INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission)
      VALUES($1,$2,'member','user','reprice_only')`,[workspace.id,user.id]);
    await client.query("UPDATE workspace_invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1",[invite.id,user.id]);
    await audit(client,user.id,"workspace.invitation_accepted",workspace.id,user.id,null,{invitationId:invite.id});
    return {workspaceId:Number(workspace.id),userId:Number(user.id)};
  });
}
export async function revokeInvitation(workspaceId:number,actor:number,id:number) {
  return invitationTransaction(async client=>{
    const workspace=await lockWorkspace(client,workspaceId);await requireManager(client,workspace,actor);
    const {rowCount}=await client.query("UPDATE workspace_invitations SET status='revoked' WHERE workspace_id=$1 AND id=$2 AND status='pending'",[workspaceId,id]);
    if(!rowCount)throw new InvitationError(404,"invitation_unavailable","Pending invitation not found in this workspace.");
    await audit(client,actor,"workspace.invitation_revoked",workspaceId,null,null,{invitationId:id});
  });
}
export async function removeWorkspaceMember(workspaceId:number,actor:number,target:number) {
  return invitationTransaction(async client=>{
    const workspace=await lockWorkspace(client,workspaceId);await requireManager(client,workspace,actor);
    const {rows:[member]}=await client.query("SELECT role FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2 FOR UPDATE",[workspaceId,target]);
    if(!member)throw new InvitationError(404,"membership_unavailable","This user is not a member of this workspace.");
    if(workspace.owner_user_id===target || member.role==="owner")
      throw new InvitationError(409,"owner_protected","The workspace owner cannot be removed.");
    if(member.role==="admin" && workspace.owner_user_id!==actor)
      throw new InvitationError(403,"owner_required","Only the workspace owner can remove an administrator.");
    // Tenant access rows are workspace-scoped through their tenant; revoke only this workspace.
    await client.query(`DELETE FROM user_tenant_access WHERE user_id=$1 AND tenant_id IN(SELECT id FROM tenants WHERE workspace_id=$2)`,[target,workspaceId]);
    await client.query("DELETE FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2",[workspaceId,target]);
    await audit(client,actor,"workspace.member_removed",workspaceId,target);
  });
}
