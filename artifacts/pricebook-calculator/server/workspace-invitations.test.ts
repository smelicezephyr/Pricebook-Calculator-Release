// Database-only regression harness: all synthetic rows roll back. These are NOT
// Clerk authentication, hosted payment, or signed-in UI acceptance results.
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { initializeBillingFoundation, evaluateCoverage } from "./billingState";
import { pricingMode } from "./billingEnvironment";
import { acceptInvitation, invitationHash, issueInvitation, normalizedInvitationEmail,
  pendingInvitation, removeWorkspaceMember, requireInvitationManager, revokeInvitation } from "./workspaceInvitations";

test("invitation email validation and token digests do not normalize different mailboxes together",()=>{
  assert.equal(normalizedInvitationEmail(" Test+tag@Example.com "),"test+tag@example.com");
  assert.throws(()=>normalizedInvitationEmail("not-an-email"));
  assert.throws(()=>normalizedInvitationEmail("a\nb@example.com"));
  assert.equal(invitationHash("a".repeat(64)).length,64);
  assert.notEqual(invitationHash("a".repeat(64)),invitationHash("b".repeat(64)));
});
test("paid-through access terminates on real wall-clock time without advancing Stripe or changing data",async()=>{
  const row={status:"canceled",stripe_verified_at:new Date().toISOString(),paid_through:new Date(Date.now()+120).toISOString()};
  assert.equal(evaluateCoverage(row),true);
  await new Promise(resolve=>setTimeout(resolve,170));
  assert.equal(evaluateCoverage(row),false);
  assert.equal(evaluateCoverage(row,new Date(row.paid_through).getTime()),false);
});
test("invitations reserve seats, expire, rotate, enforce identity, isolate membership and retain owner",async()=>{
  await initializeBillingFoundation();
  const client=await pool.connect(),query=client.query.bind(client);
  await query("BEGIN");
  const tag=`invitation-regression-${randomUUID()}`;
  try{
    const {rows:[owner]}=await query(`INSERT INTO users(name,email,clerk_user_id,role) VALUES($1,$2,$3,'user') RETURNING *`,[tag,`${tag}@example.invalid`,`user_${randomUUID().replaceAll("-","")}`]);
    const {rows:[member]}=await query(`INSERT INTO users(name,email,clerk_user_id,role) VALUES($1,$2,$3,'user') RETURNING *`,[tag,`${tag}-member@example.invalid`,`user_${randomUUID().replaceAll("-","")}`]);
    const {rows:[workspace]}=await query("INSERT INTO workspaces(owner_user_id,name) VALUES($1,$2) RETURNING id",[owner.id,tag]);
    const {rows:[foreign]}=await query("INSERT INTO workspaces(owner_user_id,name) VALUES($1,$2) RETURNING id",[member.id,`${tag}-foreign`]);
    await query("INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')",[workspace.id,owner.id,foreign.id,member.id]);
    await query(`INSERT INTO billing_workspace_subscriptions(workspace_id,plan_id,status,stripe_mode,stripe_verified_at,paid_through,contracted_pricing)
      VALUES($1,'business','active',$2,now(),now()+interval '1 day',$3)`,[workspace.id,pricingMode(),JSON.stringify({includedSeats:2,includedTenants:2})]);
    // Route transactions become savepoints on this single isolated test connection.
    // No synthetic identity or entitlement can ever commit to the application DB.
    mock.method(pool,"query",(...args:any[]) => (query as any)(...args));
    mock.method(pool,"connect",async()=>({release:()=>{},query:async(sql:string,...args:any[])=>{
      if(sql==="BEGIN")return query("SAVEPOINT invitation_case");
      if(sql==="COMMIT")return query("RELEASE SAVEPOINT invitation_case");
      if(sql==="ROLLBACK")return query("ROLLBACK TO SAVEPOINT invitation_case");
      return (query as any)(sql,...args);
    }}));
    await assert.rejects(requireInvitationManager(workspace.id,member.id),/administrator access/);
    await assert.rejects(issueInvitation(workspace.id,member.id,member.email),/administrator access/);
    const first=await issueInvitation(workspace.id,owner.id,member.email.toUpperCase());
    assert.equal(first.token.length,64);
    await assert.rejects(issueInvitation(workspace.id,owner.id,member.email),/already pending/);
    await assert.rejects(issueInvitation(workspace.id,owner.id,`${tag}-extra@example.invalid`),/licensed seats/);
    await assert.rejects(acceptInvitation(invitationHash(first.token),{clerkUserId:member.clerk_user_id,email:owner.email,name:tag},member.id),/verified email/);
    const rotated=await issueInvitation(workspace.id,owner.id,member.email,first.id);
    assert.notEqual(rotated.token,first.token);
    await assert.rejects(pendingInvitation(invitationHash(first.token)),/revoked, accepted, or is invalid/);
    await query("UPDATE workspace_invitations SET expires_at=now()-interval '1 second' WHERE id=$1",[rotated.id]);
    await assert.rejects(pendingInvitation(invitationHash(rotated.token)),/expired/);
    const fresh=await issueInvitation(workspace.id,owner.id,member.email,rotated.id);
    await assert.rejects(revokeInvitation(foreign.id,member.id,fresh.id),/not found in this workspace/);
    await acceptInvitation(invitationHash(fresh.token),{clerkUserId:member.clerk_user_id,email:member.email,name:tag},member.id);
    await assert.rejects(acceptInvitation(invitationHash(fresh.token),{clerkUserId:member.clerk_user_id,email:member.email,name:tag},member.id),/revoked, accepted, or is invalid/);
    assert.equal((await query("SELECT count(*)::int n FROM workspace_memberships WHERE user_id=$1",[member.id])).rows[0].n,2);
    await assert.rejects(removeWorkspaceMember(workspace.id,owner.id,owner.id),/owner cannot be removed/);
    await removeWorkspaceMember(workspace.id,owner.id,member.id);
    assert.equal((await query("SELECT count(*)::int n FROM workspace_memberships WHERE user_id=$1",[member.id])).rows[0].n,1);
    const newEmail=`${tag}-new@example.invalid`,next=await issueInvitation(workspace.id,owner.id,newEmail);
    const joined=await acceptInvitation(invitationHash(next.token),{clerkUserId:`user_${randomUUID().replaceAll("-","")}`,email:newEmail,name:tag});
    assert.equal((await query("SELECT count(*)::int n FROM workspaces WHERE owner_user_id=$1",[joined.userId])).rows[0].n,0);
    await removeWorkspaceMember(workspace.id,owner.id,joined.userId);
    await query("UPDATE billing_workspace_subscriptions SET plan_id='individual' WHERE workspace_id=$1",[workspace.id]);
    await assert.rejects(issueInvitation(workspace.id,owner.id,newEmail),/covered Business/);
    const enterprisePricing={includedSeats:5,includedTenants:3};
    const {rows:[agreement]}=await query(`INSERT INTO billing_pricing_agreements(workspace_id,plan_id,kind,state,pricing,pricing_mode,reason)
      VALUES($1,'enterprise','entitlement_only','authorized',$2,$3,'Synthetic rollback-only regression fixture') RETURNING id`,
      [workspace.id,JSON.stringify(enterprisePricing),pricingMode()]);
    await query(`UPDATE billing_workspace_subscriptions SET plan_id='enterprise',status='enterprise_provisioned',
      agreement_id=$2,contracted_pricing=$3,stripe_verified_at=NULL,paid_through=NULL WHERE workspace_id=$1`,
      [workspace.id,agreement.id,JSON.stringify(enterprisePricing)]);
    for(let i=0;i<4;i++)await issueInvitation(workspace.id,owner.id,`${tag}-enterprise${i}@example.invalid`);
    await assert.rejects(issueInvitation(workspace.id,owner.id,`${tag}-sixth@example.invalid`),/licensed seats/);
    await query("UPDATE billing_pricing_agreements SET state='draft' WHERE id=$1",[agreement.id]);
    await assert.rejects(issueInvitation(workspace.id,owner.id,`${tag}-draft@example.invalid`),/covered Business/);
    await query("UPDATE billing_workspace_subscriptions SET plan_id='business',paid_through=now()-interval '1 second' WHERE workspace_id=$1",[workspace.id]);
    await assert.rejects(issueInvitation(workspace.id,owner.id,newEmail),/covered Business/);
  } finally{
    mock.restoreAll();
    await query("ROLLBACK");client.release();
  }
});
