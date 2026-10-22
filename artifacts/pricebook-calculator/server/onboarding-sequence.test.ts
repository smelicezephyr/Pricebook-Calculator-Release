import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool } from "./db";
import { storage } from "./storage";
import { registerWorkspaceRoutes } from "./workspaceRoutes";
import { decryptCredential } from "./credentialEncryption";
import { ONBOARDING_STEPS, maxAccessibleOnboardingStep, resumableOnboardingStep, savedOnboardingStep } from "@shared/onboarding";

test("eight steps and legacy progress mapping are stable and versioned", () => {
  assert.deepEqual(ONBOARDING_STEPS,["Workspace","API Permissions","Application Credentials","Number of Tenants","Tenant Details","Connection Test","Sales Tax","Review"]);
  assert.deepEqual([1,2,3,4,5,6,7,8].map(s=>savedOnboardingStep(s,1)),[1,4,2,3,5,6,7,8]);
  for(let step=1;step<=8;step++) assert.equal(savedOnboardingStep(step,2),step);
});

test("each prerequisite gates later steps without deleting saved data", () => {
  const workspace={name:"Test",onboardingStep:8,onboardingSequenceVersion:2,tenantCount:1,
    serviceTitanScopesAcknowledged:false,serviceTitanAppKeyEncrypted:"encrypted",
    externalDataApplicationGuidEncrypted:"encrypted"};
  const draft={position:0,name:"Test tenant",tenantId:"123",zipCode:"10001",clientId:"test",
    clientSecretEncrypted:"encrypted",connectionStatus:"not_tested",taxStatus:"pending",combinedTaxRate:null as string|null};
  assert.equal(resumableOnboardingStep(workspace,[draft]),2);
  workspace.serviceTitanScopesAcknowledged=true;
  assert.equal(maxAccessibleOnboardingStep({...workspace,serviceTitanAppKeyEncrypted:null},[draft]),3);
  assert.equal(maxAccessibleOnboardingStep(workspace,[]),5);
  assert.equal(maxAccessibleOnboardingStep(workspace,[draft]),6);
  draft.connectionStatus="connected";
  assert.equal(maxAccessibleOnboardingStep(workspace,[draft]),7);
  draft.taxStatus="manual";draft.combinedTaxRate="0.0000";
  assert.equal(maxAccessibleOnboardingStep(workspace,[draft]),8);
  assert.equal(workspace.serviceTitanAppKeyEncrypted,"encrypted");
});

test("onboarding HTTP enforces ordering and preserves credentials, drafts, and resume state", async()=>{
  const tag=`onboarding-sequence-${randomUUID()}`;
  const userId=(await pool.query("INSERT INTO users(name,email,role) VALUES($1,$2,'everyone') RETURNING id",[tag,`${tag}@example.invalid`])).rows[0].id;
  const workspaceId=(await pool.query("INSERT INTO workspaces(name,owner_user_id,onboarding_step) VALUES($1,$2,2) RETURNING id",[tag,userId])).rows[0].id;
  const app=express();app.use(express.json());
  app.use(async(req,_res,next)=>{
    try {
      req.user={id:userId,name:tag,email:`${tag}@example.invalid`,role:"everyone",platformRole:"none",appStatus:"active"};
      req.isAuthenticated=(()=>true) as typeof req.isAuthenticated;
      req.workspace=await storage.getWorkspace(workspaceId);
      next();
    }catch(error){next(error);}
  });
  registerWorkspaceRoutes(app);
  app.use((error:Error,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(500).json({message:error.message}));
  const server=app.listen(0,"127.0.0.1");
  await new Promise<void>(resolve=>server.once("listening",resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
  const call=async(path:string,method="GET",body?:unknown)=>{
    const response=await fetch(base+path,{method,headers:{"Content-Type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
  try {
    // Legacy tenant-count step moves to API review, once, without resetting data.
    let result=await call("/onboarding");assert.equal(result.body.workspace.onboardingStep,2);
    result=await call("/onboarding");assert.equal(result.body.workspace.onboardingStep,2);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:8})).status,400);
    assert.equal((await call("/onboarding/servicetitan","PUT",{appKey:"sequence-test-key"})).status,400);
    assert.equal((await call("/workspace/servicetitan","PUT",{appKey:"sequence-test-key"})).status,400);
    assert.equal((await call("/onboarding/tenants/0","PUT",{name:"Premature tenant"})).status,400);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:3})).status,400);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:3,serviceTitanScopesAcknowledged:true})).status,200);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:4})).status,400);
    assert.equal((await call("/onboarding/servicetitan","PUT",{appKey:"sequence-test-key",externalDataApplicationGuid:"sequence-test-guid"})).status,200);
    // Returning to API review keeps encrypted credentials available across reloads.
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:2})).status,200);
    result=await call("/onboarding");
    assert.equal(result.body.workspace.onboardingStep,2);
    assert.equal(result.body.workspace.hasServiceTitanAppKey,true);
    assert.equal(JSON.stringify(result.body).includes("sequence-test-key"),false);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:3})).status,200);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:4})).status,200);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:5,tenantCount:2})).status,200);
    assert.equal((await call("/onboarding/tenants/0","PUT",{name:"First tenant",tenantId:"123456",clientId:"test-client",clientSecret:"sequence-test-secret"})).status,200);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:6})).status,400);
    assert.equal((await call("/onboarding/tenants/0/test-connection","POST",{})).status,400);
    assert.equal((await call("/onboarding/tenants/0/tax-manual","POST",{combinedRate:5,jurisdiction:"Test"})).status,400);
    // Changing tenant selection hides nothing permanently; inactive drafts survive.
    assert.equal((await call("/onboarding/tenants/1","PUT",{name:"Second tenant",tenantId:"654321",clientId:"second-client"})).status,200);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:4,tenantCount:1})).status,200);
    result=await call("/onboarding");
    assert.equal(result.body.tenants[1].name,"Second tenant");
    assert.equal(result.body.tenants[0].hasClientSecret,true);
    const stored=await storage.getWorkspace(workspaceId);
    assert.equal(decryptCredential(stored!.serviceTitanAppKeyEncrypted!),"sequence-test-key");
    assert.equal(stored!.onboardingSequenceVersion,2);
    assert.equal(stored!.ownerUserId,userId);
    assert.equal((await call("/onboarding/progress","PATCH",{onboardingStep:2,serviceTitanScopesAcknowledged:false})).status,200);
    result=await call("/onboarding");
    assert.equal(result.body.workspace.onboardingStep,2);
    assert.equal(result.body.workspace.hasServiceTitanAppKey,true);
    assert.equal(result.body.tenants[0].name,"First tenant");
  } finally {
    await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    await pool.query("DELETE FROM users WHERE id=$1",[userId]);
  }
});
