// Tests use synthetic authentication only in this isolated harness, never real role grants.
import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { storage } from "./storage";
import { initializeBillingFoundation, evaluateCoverage, enforceWorkspaceSubscription } from "./billingState";
import { registerBillingAdmin, registerCustomerBilling } from "./billingRoutes";
import { registerStripeBilling } from "./stripeBillingRoutes";
import { attachWorkspace } from "./workspaceAuth";
import { blankPricing, pricingErrors } from "@shared/billing";

test("coverage never grants trials, unverified payment, expired agreements, or automatic grace",()=>{
  const now=Date.now(),future=new Date(now+60000).toISOString(),past=new Date(now-60000).toISOString();
  assert.equal(evaluateCoverage(undefined,now),false);
  assert.equal(evaluateCoverage({status:"trialing",stripe_verified_at:future,paid_through:future},now),false);
  assert.equal(evaluateCoverage({status:"active",paid_through:future},now),false);
  assert.equal(evaluateCoverage({status:"active",stripe_verified_at:future,paid_through:future},now),true);
  assert.equal(evaluateCoverage({status:"past_due",stripe_verified_at:future,paid_through:past},now),false);
  assert.equal(evaluateCoverage({status:"complimentary",agreement_state:"draft"},now),false);
  assert.equal(evaluateCoverage({status:"complimentary",agreement_state:"authorized",starts_at:future},now),false);
  assert.equal(evaluateCoverage({status:"enterprise_provisioned",agreement_state:"authorized",expires_at:past},now),false);
  assert.equal(evaluateCoverage({status:"complimentary",agreement_state:"authorized"},now),true);
  assert.ok(pricingErrors("business",blankPricing()).length>0);
});

test("owned/member workspace switching isolates settings, permissions, connections and subscriptions",async()=>{
  await initializeBillingFoundation();
  const tag=`billing-fixture-${randomUUID()}`;
  const owner=(await pool.query("INSERT INTO users(name,email,role) VALUES($1,$2,'admin') RETURNING id",[tag,`${tag}@example.invalid`])).rows[0].id;
  const other=(await pool.query("INSERT INTO users(name,email,role) VALUES($1,$2,'admin') RETURNING id",[tag,`${tag}-other@example.invalid`])).rows[0].id;
  const first=await storage.ensureWorkspaceForUser(owner,tag),foreign=await storage.ensureWorkspaceForUser(other,tag);
  await pool.query("UPDATE settings SET target_me_percent=42 WHERE workspace_id=$1",[first.id]);
  await pool.query("INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission) VALUES($1,$2,'member','user','reprice_only')",[foreign.id,owner]);
  const app=express();app.use(express.json());app.use(session({secret:randomUUID(),resave:false,saveUninitialized:true}));
  app.use(async(req,_res,next)=>{
    try{
      const user=await storage.getUserById(owner);
      req.user={...user!,platformRole:req.get("X-Fixture-Admin")==="yes"?"super_admin":"none"} as Express.User;
      req.isAuthenticated=(()=>true) as typeof req.isAuthenticated;
      const auth=()=>({userId:"user_MOCK_FIXTURE",sessionId:"fixture-session",tokenType:"session_token",sessionClaims:{fva:[0,-1],auth_time:Math.floor(Date.now()/1000)}});
      Object.defineProperty(auth,Symbol.for("@clerk/express.auth"),{value:true});
      (req as any).auth=auth;next();
    }catch(error){next(error);}
  });
  registerBillingAdmin(app);
  app.use("/api",attachWorkspace);
  app.use("/api",enforceWorkspaceSubscription);
  registerCustomerBilling(app);
  registerStripeBilling(app,"customer");
  app.get("/api/auth/me",(req,res)=>res.json({workspaceId:req.workspace!.id,role:req.user!.role,pushPermission:req.user!.pushPermission,workspaceRole:req.workspaceRole,entitlements:req.entitlements}));
  app.get("/api/fixture-paid",(req,res)=>res.json({workspaceId:req.workspace!.id}));
  const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  let cookie="",csrf="";
  const request=async(path:string,method="GET",body?:unknown,admin=false,withCsrf=true)=>{
    const response=await fetch(base+path,{method,headers:{"Content-Type":"application/json",Origin:base,
      ...(cookie?{Cookie:cookie}:{}),...(csrf&&withCsrf?{"X-Platform-CSRF":csrf}:{}),...(admin?{"X-Fixture-Admin":"yes"}:{})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    cookie=response.headers.get("set-cookie")?.split(";")[0]??cookie;
    return {status:response.status,body:await response.json()};
  };
  try{
    const token=await request("/api/billing/csrf");csrf=token.body.token;assert.ok(csrf);
    assert.equal((await request("/api/platform-admin/billing")).status,403);
    assert.equal((await request("/api/fixture-paid")).status,402);
    assert.equal((await request("/api/billing/workspaces","POST",{name:"No CSRF"},false,false)).status,403);
    const created=await request("/api/billing/workspaces","POST",{name:tag+" second"});
    assert.equal(created.status,201);const second=created.body.id;
    assert.notEqual(second,first.id);
    assert.equal((await request("/api/auth/me")).body.workspaceId,second);
    assert.equal((await request("/api/fixture-paid")).status,402);
    assert.equal((await pool.query("SELECT count(*)::int n FROM workspaces WHERE owner_user_id=$1",[owner])).rows[0].n,2);
    assert.equal(Number((await pool.query("SELECT target_me_percent FROM settings WHERE workspace_id=$1",[first.id])).rows[0].target_me_percent),42);
    assert.notEqual(Number((await pool.query("SELECT target_me_percent FROM settings WHERE workspace_id=$1",[second])).rows[0].target_me_percent),42);
    assert.equal((await request("/api/billing/workspaces/switch","POST",{workspaceId:2147483647})).status,403);
    await request("/api/billing/workspaces/switch","POST",{workspaceId:foreign.id});
    const member=(await request("/api/auth/me")).body;
    assert.equal(member.role,"user");assert.equal(member.pushPermission,"reprice_only");assert.equal(member.workspaceRole,"member");
    assert.equal((await request("/api/billing")).body.workspace.owner,false);
    const draft=await request("/api/platform-admin/billing/prices","POST",{planId:"business",pricing:blankPricing(),reason:"Verify unconfigured pricing remains draft"},true);
    assert.equal(draft.status,201);assert.equal(draft.body.pricing.monthly.baseCents,null);
    assert.equal(draft.body.pricingMode,"test");
    const live=(await pool.query(`INSERT INTO billing_price_versions(plan_id,revision,pricing,created_by,pricing_mode)
      SELECT 'business',COALESCE(max(revision),0)+1,$1,$2,'live' FROM billing_price_versions WHERE plan_id='business' RETURNING id`,
      [JSON.stringify(blankPricing()),owner])).rows[0];
    const isolated=await request("/api/platform-admin/billing","GET",undefined,true);
    assert.equal(isolated.body.pricingMode,"test");
    assert.equal(isolated.body.plans.flatMap((p:any)=>p.versions).some((v:any)=>v.id===live.id),false);
    assert.equal((await request(`/api/platform-admin/billing/prices/${live.id}/publish`,"POST",{available:true,reason:"Reject cross environment publication",confirmation:String(live.id)},true)).status,409);
    assert.equal((await request(`/api/platform-admin/billing/prices/${live.id}/retire`,"POST",{reason:"Reject cross environment retirement",confirmation:String(live.id)},true)).status,409);
    assert.equal((await request(`/api/platform-admin/billing/prices/${draft.body.id}/publish`,"POST",{available:false,reason:"Reject incomplete unapproved pricing",confirmation:String(draft.body.id)},true)).status,400);
    const standard={currency:"USD",includedSeats:2,includedTenants:3,monthly:{baseCents:1000,seatCents:200,tenantCents:300},annual:{baseCents:9876,seatCents:1234,tenantCents:2345}};
    const priced=await request("/api/platform-admin/billing/prices","POST",{planId:"business",pricing:standard,reason:"Isolated test of immutable independent intervals"},true);
    const available=(await pool.query("SELECT available FROM billing_plans WHERE id='business'")).rows[0].available;
    assert.equal((await request(`/api/platform-admin/billing/prices/${priced.body.id}/publish`,"POST",{available,reason:"Confirm isolated pricing version test",confirmation:String(priced.body.id)},true)).status,200);
    assert.equal((await request(`/api/platform-admin/billing/prices/${priced.body.id}/publish`,"POST",{available,reason:"Reject mutation of approved prices",confirmation:String(priced.body.id)},true)).status,409);
    const pricing={currency:"USD",includedSeats:2,includedTenants:3,monthly:{baseCents:0,seatCents:0,tenantCents:0},annual:{baseCents:0,seatCents:0,tenantCents:0}};
    const agreement=await request("/api/platform-admin/billing/agreements","POST",{workspaceId:first.id,planId:"business",kind:"complimentary",pricing,reason:"Explicit isolated test authorization"},true);
    assert.equal(agreement.status,201);
    const agreementId=agreement.body.id;
    assert.equal((await request(`/api/platform-admin/billing/agreements/${agreementId}/authorize`,"POST",{reason:"Confirm test workspace coverage",confirmation:"wrong"},true)).status,400);
    assert.equal((await request(`/api/platform-admin/billing/agreements/${agreementId}/authorize`,"POST",{reason:"Confirm test workspace coverage",confirmation:String(agreementId)})).status,403);
    assert.equal((await request(`/api/platform-admin/billing/agreements/${agreementId}/authorize`,"POST",{reason:"Confirm test workspace coverage",confirmation:String(agreementId)},true)).status,200);
    await request("/api/billing/workspaces/switch","POST",{workspaceId:first.id});
    assert.equal((await request("/api/billing/stripe")).body.ready,false);
    assert.equal((await request("/api/billing/quote","POST",{planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0})).status,403);
    assert.equal((await request("/api/billing/confirm","POST",{operationId:randomUUID()})).status,403);
    assert.equal((await request("/api/fixture-paid")).status,200);
    assert.deepEqual((await request("/api/fixture-paid")).body,{workspaceId:first.id});
    await pool.query("INSERT INTO tenants(workspace_id,name,tenant_id,client_id,client_secret,app_key) VALUES($1,$2,$2,'fixture','fixture','fixture')",[first.id,tag]);
    assert.equal((await request("/api/billing")).body.entitlements.tenantsUsed,1);
    assert.equal((await request("/api/billing")).body.pricing.monthly.baseCents,0);
    await request("/api/billing/workspaces/switch","POST",{workspaceId:second});
    assert.equal((await request("/api/fixture-paid")).status,402);
    assert.equal((await request("/api/billing")).body.entitlements.status,"none");
    assert.equal((await request("/api/billing")).body.entitlements.tenantsUsed,0);
    assert.equal((await request("/api/billing")).body.pricing,null);
    assert.equal((await request("/api/auth/me","GET",undefined,true)).body.entitlements.administratorExempt,true);
    await request("/api/billing/preview","POST",{enabled:true},true);
    assert.equal((await request("/api/fixture-paid","GET",undefined,true)).status,402);
    assert.equal((await request("/api/auth/me","GET",undefined,true)).body.entitlements.customerPreview,true);
    await request("/api/billing/preview","POST",{enabled:false},true);
    assert.equal((await request("/api/fixture-paid","GET",undefined,true)).status,200);
    const summary=await request("/api/platform-admin/billing","GET",undefined,true);
    assert.equal(summary.status,200);assert.equal(summary.body.stripe.mode,"test");assert.equal(summary.body.launch.liveBillingEnabled,false);
    assert.equal((await request(`/api/platform-admin/billing/agreements/${agreementId}/revoke`,"POST",{reason:"End isolated test authorization",confirmation:String(agreementId)},true)).status,200);
    await request("/api/billing/workspaces/switch","POST",{workspaceId:first.id});
    assert.equal((await request("/api/fixture-paid")).status,402);
    assert.equal((await pool.query("SELECT platform_role FROM users WHERE id=$1",[owner])).rows[0].platform_role,"none");
  }finally{
    await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    await pool.query("DELETE FROM billing_audit_logs WHERE actor_user_id=ANY($1::int[])",[[owner,other]]);
    await pool.query("DELETE FROM billing_workspace_subscriptions WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_user_id=ANY($1::int[]))",[[owner,other]]);
    await pool.query("DELETE FROM billing_pricing_agreements WHERE created_by=$1",[owner]);
    await pool.query("DELETE FROM billing_price_versions WHERE created_by=$1",[owner]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::int[])",[[owner,other]]);
  }
});
