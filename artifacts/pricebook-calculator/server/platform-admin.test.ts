// Isolated HTTP test harness. Authentication is synthetic ONLY in this test app;
// no real account is granted a platform role and the production app never imports it.
import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { registerPlatformAdmin } from "./platformAdmin";

test("platform APIs enforce roles, CSRF, confirmations, isolation, and audits", async () => {
  const tag=`platform-test-${randomUUID()}`;
  const owner=(await pool.query("INSERT INTO users(name,email,role) VALUES($1,$2,'admin') RETURNING id",
    [tag,`${tag}@example.invalid`])).rows[0].id as number;
  const nextOwner=(await pool.query("INSERT INTO users(name,email) VALUES($1,$2) RETURNING id",
    [tag,`next-${tag}@example.invalid`])).rows[0].id as number;
  const workspace=(await pool.query("INSERT INTO workspaces(name,owner_user_id) VALUES($1,$2) RETURNING id",[tag,owner])).rows[0].id as number;
  const peer=(await pool.query("INSERT INTO workspaces(name,owner_user_id) VALUES($1,$2) RETURNING id",[`${tag}-peer`,nextOwner])).rows[0].id as number;
  await pool.query("INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,'owner')",[workspace,owner]);
  const quote=(await pool.query(`INSERT INTO quotes(workspace_id,title,materials_cost,equipment_cost,calculated_price,
    calculated_gross_margin,calculated_estimated_labor,calculated_me_percent)
    VALUES($1,$2,0,0,123,0,0,0) RETURNING id`,[workspace,tag])).rows[0].id;
  const app=express();
  app.use(express.json());
  app.use(session({secret:randomUUID(),resave:false,saveUninitialized:false}));
  app.use((req,_res,next)=>{
    const role=req.get("X-Test-Role");
    if(role)req.user={id:owner,role:"admin",platformRole:role==="super_admin"?"super_admin":"none",
      appStatus:req.get("X-Test-Suspended")?"suspended":"active"} as Express.User;
    req.isAuthenticated=(()=>!!req.user) as typeof req.isAuthenticated;
    Object.assign(req,{auth:Object.assign(()=>({userId:"user_TEST_ONLY",sessionId:"sess_TEST_ONLY",tokenType:"session_token",
      sessionClaims:{fva:[req.get("X-Test-Stale")?90:1,-1]}}),{[Symbol.for("@clerk/express.auth")]:true})});
    next();
  });
  registerPlatformAdmin(app);
  const server=app.listen(0,"127.0.0.1");
  await new Promise<void>(resolve=>server.once("listening",resolve));
  const address=server.address() as import("node:net").AddressInfo;
  const base=`http://127.0.0.1:${address.port}`;
  let cookie="",token="";
  async function request(path:string,method="GET",body?:unknown,headers:Record<string,string>={}) {
    const response=await fetch(`${base}/api/platform-admin${path}`,{method,headers:{
      "X-Test-Role":"super_admin","Content-Type":"application/json",Origin:base,
      ...(cookie?{Cookie:cookie}:{}),...(token?{"X-Platform-CSRF":token}:{}),...headers,
    },...(body!==undefined?{body:JSON.stringify(body)}:{})});
    const setCookie=response.headers.get("set-cookie");
    if(setCookie)cookie=setCookie.split(";")[0];
    return {status:response.status,body:await response.json()};
  }
  try {
    for(const path of ["/overview","/workspaces","/users","/connections","/audit","/settings","/support"]) {
      assert.equal((await request(path,"GET",undefined,{"X-Test-Role":""})).status,401);
      assert.equal((await request(path,"GET",undefined,{"X-Test-Role":"admin"})).status,403);
    }
    assert.equal((await request("/overview","GET",undefined,{"X-Test-Suspended":"true"})).status,403);
    const csrf=await request("/csrf");assert.equal(csrf.status,200);token=csrf.body.token;
    assert.equal((await request(`/users/${nextOwner}/platform-role`,"POST",{
      platformRole:"super_admin",reason:"Untrusted delegated admin attempt",confirmation:String(nextOwner)})).status,403);
    const overview=await request("/overview");assert.equal(overview.status,200);assert.ok(overview.body.total_workspaces>=2);
    const list=await request(`/workspaces?search=${tag}&onboarding=in_progress`);
    assert.equal(list.status,200);assert.equal(list.body.total,2);
    const detail=await request(`/workspaces/${workspace}`);
    assert.equal(detail.status,200);assert.equal(detail.body.onboarding.length,8);
    assert.equal(JSON.stringify(detail.body).includes("clientSecretEncrypted"),false);
    assert.equal((await request(`/workspaces/${workspace}`,"PATCH",{name:tag,reason:"Routine support test"},{"X-Platform-CSRF":""})).status,403);
    assert.equal((await request(`/workspaces/${workspace}`,"PATCH",{name:tag,reason:"Routine support test"},{Origin:"https://untrusted.invalid"})).status,403);
    assert.equal((await request(`/workspaces/${workspace}`,"PATCH",{name:`${tag}-renamed`,reason:"Verify audited rename"})).status,200);
    const statusPayload={status:"suspended",reason:"Verify suspension safety",confirmation:String(workspace)};
    assert.equal((await request(`/workspaces/${workspace}/status`,"POST",statusPayload,{"X-Test-Stale":"true"})).status,403);
    assert.equal((await request(`/workspaces/${workspace}/status`,"POST",{...statusPayload,confirmation:"incorrect"})).status,400);
    assert.equal((await request(`/workspaces/${workspace}/status`,"POST",statusPayload)).status,200);
    assert.equal((await pool.query("SELECT id FROM quotes WHERE id=$1",[quote])).rowCount,1);
    assert.equal((await request("/support/start","POST",{workspaceId:workspace,reason:"Diagnose isolated fixture"})).status,409);
    assert.equal((await request(`/workspaces/${workspace}/status`,"POST",{...statusPayload,status:"active"})).status,200);
    assert.equal((await request("/support/content")).status,403);
    assert.equal((await request("/support/start","POST",{workspaceId:workspace,reason:"Diagnose isolated fixture"})).status,200);
    const support=await request("/support");assert.equal(support.body.session.workspace_id,workspace);
    assert.equal((await request(`/support/content?workspaceId=${peer}`)).status,403);
    const contents=await request(`/support/content?workspaceId=${workspace}`);
    assert.equal(contents.status,200);assert.equal(contents.body.items[0].id,quote);
    assert.equal((await request("/support/end","POST",{})).status,200);
    assert.equal((await request("/support/content")).status,403);
    assert.equal((await request(`/workspaces/${workspace}/transfer`,"POST",{
      ownerUserId:nextOwner,reason:"Verify ownership constraints",confirmation:String(workspace)})).status,409);
    // Free only the test target's empty fixture workspace. No customer data is touched.
    await pool.query("DELETE FROM workspaces WHERE id=$1",[peer]);
    assert.equal((await request(`/workspaces/${workspace}/transfer`,"POST",{
      ownerUserId:nextOwner,reason:"Verify controlled transfer",confirmation:String(workspace)})).status,200);
    assert.equal((await pool.query("SELECT owner_user_id FROM workspaces WHERE id=$1",[workspace])).rows[0].owner_user_id,nextOwner);
    assert.equal((await request(`/users/${nextOwner}/status`,"POST",{
      status:"suspended",reason:"Verify account suspension",confirmation:String(nextOwner)})).status,200);
    assert.equal((await request(`/users/${nextOwner}/status`,"POST",{
      status:"active",reason:"Verify account reactivation",confirmation:String(nextOwner)})).status,200);
    for(const path of ["/users",`/users/${owner}`,"/connections?status=untested","/settings","/audit"]) {
      assert.equal((await request(path)).status,200);
    }
    const audits=await pool.query("SELECT action FROM platform_audit_logs WHERE workspace_id=$1",[workspace]);
    for(const action of ["workspace.renamed","workspace.suspended","workspace.active","support.started","support.quotes_viewed","support.ended","workspace.ownership_transferred"])
      assert.ok(audits.rows.some(row=>row.action===action),`missing ${action} audit`);
    assert.equal((await pool.query("SELECT platform_role FROM users WHERE id=ANY($1::int[])",[[owner,nextOwner]])).rows.every(row=>row.platform_role==="none"),true);
  } finally {
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    await pool.query("DELETE FROM platform_audit_logs WHERE actor_user_id=$1 OR target_user_id=ANY($2::int[])",[owner,[owner,nextOwner]]);
    await pool.query("DELETE FROM platform_support_sessions WHERE actor_user_id=$1",[owner]);
    await pool.query("DELETE FROM workspaces WHERE id=ANY($1::int[])",[[workspace,peer]]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::int[])",[[owner,nextOwner]]);
    await pool.end();
  }
});
