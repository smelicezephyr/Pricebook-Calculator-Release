/**
 * Owner-approved acceptance fixtures only (2026-10-29).
 * No cleanup command, synthetic webhooks, live transport, or role grants.
 */
import {readFile,writeFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {clerkClient} from "@clerk/express";
import {pool} from "../server/db";
import {getStripeTestContext} from "../server/stripeClient";
import {initializeStripe,stripeRuntime} from "../server/stripeRuntime";
import {prepareQuote,confirmQuote} from "../server/stripeBillingService";
import {workspaceEntitlements,billingAudit} from "../server/billingState";
import {projectId,resolveTerms} from "../server/stripeCatalog";

export const stateFile="/tmp/pbc-approved-acceptance.json";
// Owner explicitly approved Checkout15, then the complete Business catalog
// version expansion to11 products/22 prices on2026-10-30. Other caps unchanged.
export const limits={users:4,workspaces:13,products:11,prices:22,customers:11,subscriptions:14,checkouts:15,clocks:2};
export const approvedPrices={
  individual:{currency:"USD",includedSeats:1,includedTenants:1,monthly:{baseCents:1200,seatCents:null,tenantCents:300},annual:{baseCents:12000,seatCents:null,tenantCents:3000}},
  business:{currency:"USD",includedSeats:3,includedTenants:2,monthly:{baseCents:2400,seatCents:400,tenantCents:300},annual:{baseCents:24000,seatCents:4000,tenantCents:3000}},
  negotiated:{currency:"USD",includedSeats:3,includedTenants:2,monthly:{baseCents:1800,seatCents:200,tenantCents:200},annual:{baseCents:18000,seatCents:2000,tenantCents:2000}},
  enterprise:{currency:"USD",includedSeats:5,includedTenants:3,monthly:{baseCents:0,seatCents:0,tenantCents:0},annual:{baseCents:0,seatCents:0,tenantCents:0}},
} as const;
export async function loadState(){return JSON.parse(await readFile(stateFile,"utf8"));}
export const saveState=(state:any)=>writeFile(stateFile,JSON.stringify(state,null,2),{mode:0o600});
export async function initializeRun(){
  assert.notEqual(process.env.NODE_ENV,"production");
  const context=await getStripeTestContext();
  let state:any;
  try{state=await loadState();}catch(error:any){if(error.code!=="ENOENT")throw error;}
  state??={tag:`pbc-acceptance-${randomUUID().slice(0,8)}`,accountId:context.accountId,
    approvedAt:"2026-10-29",limits,users:{},versions:{},workspaces:[],results:[]};
  if(process.argv[2]!=="setup"&&!state.workspaces?.length)
    throw new Error("Existing acceptance manifest unavailable. Recover tagged fixtures; do not silently start a new run.");
  assert.equal(state.accountId,context.accountId,"Refuse another Stripe account or stale connector.");
   if(state.limits.products===8&&state.limits.prices===16&&[12,15].includes(state.limits.checkouts)){
     assert.deepEqual(state.limits,{...limits,products:8,prices:16,checkouts:state.limits.checkouts});
    state.limits={...limits};
  }
  assert.deepEqual(state.limits,limits,"Changed resource limits require owner approval.");
  await saveState(state);
  return {state,...context};
}
async function identity(state:any,role:string){
  if(state.users[role])return state.users[role];
  assert.ok(Object.keys(state.users).length<limits.users);
  const externalId=`${state.tag}-${role}`,email=`${externalId}+clerk_test@example.com`;
  const matches=await clerkClient.users.getUserList({externalId:[externalId]});
  assert.ok(matches.data.length<=1);
  const identity=matches.data[0]??await clerkClient.users.createUser({
    externalId,emailAddress:[email],firstName:"Sandbox",lastName:`Fixture ${role}`,skipPasswordRequirement:true,
    publicMetadata:{test_fixture:true,fixture_tag:state.tag},
  });
  let {rows:[row]}=await pool.query("SELECT id,clerk_user_id FROM users WHERE clerk_user_id=$1",[identity.id]);
  if(!row){
    assert.equal((await pool.query("SELECT id FROM users WHERE lower(email)=lower($1)",[email])).rowCount,0,"Never adopt an existing app identity.");
    row=(await pool.query(`INSERT INTO users(name,email,role,clerk_user_id)
      VALUES($1,$2,'everyone',$3) RETURNING id,clerk_user_id`,
      [`SANDBOX ONLY — ${externalId}`,email,identity.id])).rows[0];
  }
  assert.equal(row.clerk_user_id,identity.id);
  state.users[role]={id:row.id,clerkId:identity.id,email};await saveState(state);return state.users[role];
}
async function workspace(state:any,key:string,ownerId:number){
  const existing=state.workspaces.find((w:any)=>w.key===key);
  if(existing)return existing;
  assert.ok(state.workspaces.length<limits.workspaces);
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const {rows:[w]}=await client.query(`INSERT INTO workspaces(owner_user_id,name,onboarding_sequence_version)
      VALUES($1,$2,2) RETURNING id`,[ownerId,`SANDBOX ONLY — ${state.tag} — ${key}`]);
    await client.query("INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission) VALUES($1,$2,'owner','admin','both')",[w.id,ownerId]);
    await client.query("INSERT INTO settings(workspace_id,user_id) VALUES($1,$2)",[w.id,ownerId]);
    await client.query("INSERT INTO billing_workspace_subscriptions(workspace_id) VALUES($1)",[w.id]);
    // Only paid fixtures receive the temporary owner-bound checkout exception.
    if(!["unpaid","enterprise"].includes(key))await client.query(`INSERT INTO billing_sandbox_workspaces(workspace_id,owner_user_id,fixture_tag,authorized_until)
      VALUES($1,$2,$3,now()+interval '48 hours')`,[w.id,ownerId,state.tag]);
    await billingAudit(client,null,"sandbox.owner_authorized_fixture",w.id,
      "Project owner explicitly approved temporary sandbox pricing and bounded acceptance operations on 2026-10-29.",null,{fixtureTag:state.tag,key});
    await client.query("COMMIT");
    const result={id:w.id,key,ownerId};state.workspaces.push(result);await saveState(state);return result;
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
async function version(state:any,plan:"individual"|"business"){
  if(state.versions[plan])return;
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`pricing:${plan}`]);
    const {rows:[v]}=await client.query(`INSERT INTO billing_price_versions(plan_id,revision,state,pricing,pricing_mode,effective_at)
      SELECT $1,COALESCE(max(revision),0)+1,'approved',$2,'test',now() FROM billing_price_versions WHERE plan_id=$1 RETURNING id`,
      [plan,JSON.stringify(approvedPrices[plan])]);
    await client.query("UPDATE billing_plans SET available=true WHERE id=$1",[plan]);
    await billingAudit(client,null,"sandbox.owner_approved_price_version",null,
      "Explicit owner-approved sandbox-only prices; not approved production pricing.",null,{fixtureTag:state.tag,versionId:v.id,plan,pricing:approvedPrices[plan]});
    await client.query("COMMIT");state.versions[plan]=v.id;await saveState(state);
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
export async function inventory(state:any,stripe:any){
  const counts:any={users:Object.keys(state.users).length,workspaces:state.workspaces.length,products:0,prices:0,customers:0,subscriptions:0,checkouts:0,clocks:0};
  for(const kind of ["products","prices","customers","subscriptions","checkouts","clocks"]){
    const ids=new Set<string>();
    const resource=kind==="checkouts"?stripe.checkout.sessions:kind==="clocks"?stripe.testHelpers.testClocks:stripe[kind];
    const params:any={limit:100,...(kind==="subscriptions"?{status:"all"}:{})};
    for await(const object of resource.list(params)){
      assert.notEqual(object.livemode,true);
      const own=kind==="clocks"?object.name?.includes(state.tag):
        object.metadata?.fixture_tag===state.tag||
        ["products","prices"].includes(kind)&&object.metadata?.project_id===projectId&&
          (Object.values(state.versions).some(id=>object.metadata?.terms_key===`version:${id}`)||object.metadata?.terms_key===`agreement:${state.negotiatedAgreementId}`);
      if(own)ids.add(object.id);
    }
    // Stripe's customer list excludes test-clock customers unless clock-filtered.
    if(kind==="customers")for(const w of state.workspaces.filter((w:any)=>w.customerId)){
      const customer=await stripe.customers.retrieve(w.customerId);
      assert.ok(!customer.deleted&&customer.metadata.fixture_tag===state.tag);
      ids.add(customer.id);
    }
    if(kind==="subscriptions")for(const w of state.workspaces.filter((w:any)=>w.subscriptionId)){
      const subscription=await stripe.subscriptions.retrieve(w.subscriptionId);
      assert.equal(subscription.metadata.fixture_tag,state.tag);
      assert.equal(subscription.livemode,false);
      ids.add(subscription.id);
    }
    counts[kind]=ids.size;
    assert.ok(counts[kind]<=limits[kind as keyof typeof limits],`${kind} limit exceeded; stop.`);
  }
  state.inventory=counts;await saveState(state);return counts;
}
async function setup(){
  const {state,stripe}=await initializeRun();
  const owner=await identity(state,"owner");
  await identity(state,"member-a");await identity(state,"member-b");const unrelated=await identity(state,"unrelated-owner");
  await version(state,"individual");await version(state,"business");
  const cases=[
    ["individual-monthly","individual","monthly",0,0,1200],["individual-annual","individual","annual",0,0,12000],
    ["business-monthly","business","monthly",0,0,2400],["business-annual","business","annual",0,0,24000],
    ["individual-tenant","individual","monthly",0,1,1500],["business-seat","business","monthly",1,0,2800],
    ["business-addons","business","monthly",1,1,3100],["negotiated","business","monthly",1,1,2200],
  ] as const;
  for(const [key]of cases)await workspace(state,key,owner.id);
  await workspace(state,"unpaid",unrelated.id);const enterprise=await workspace(state,"enterprise",owner.id);
  await workspace(state,"renewal-monthly",owner.id);await workspace(state,"renewal-annual",owner.id);
  if(!state.negotiatedAgreementId){
    const w=state.workspaces.find((w:any)=>w.key==="negotiated");
    state.negotiatedAgreementId=(await pool.query(`INSERT INTO billing_pricing_agreements(workspace_id,plan_id,kind,state,pricing,pricing_mode,reason)
      VALUES($1,'business','custom','authorized',$2,'test',$3) RETURNING id`,
      [w.id,JSON.stringify(approvedPrices.negotiated),`SANDBOX ONLY — ${state.tag} — owner-approved negotiated prices, independent of global rates.`])).rows[0].id;
    await saveState(state);
  }
  if(!state.enterpriseAgreementId){
    state.enterpriseAgreementId=(await pool.query(`INSERT INTO billing_pricing_agreements(workspace_id,plan_id,kind,state,pricing,pricing_mode,reason)
      VALUES($1,'enterprise','enterprise','draft',$2,'test',$3) RETURNING id`,
      [enterprise.id,JSON.stringify(approvedPrices.enterprise),`SANDBOX ONLY — ${state.tag} — authorization requires real Super Admin.`])).rows[0].id;
    await saveState(state);
  }
  await initializeStripe();assert.ok(stripeRuntime.syncReady,stripeRuntime.message);
  for(const [key,planId,interval,additionalSeats,additionalTenants,expected]of cases){
    const w=state.workspaces.find((w:any)=>w.key===key);
    if(w.sessionId)continue;
    await inventory(state,stripe);assert.ok(state.inventory.checkouts<limits.checkouts);
    const selection={planId,interval,additionalSeats,additionalTenants};
    const quote=await prepareQuote(w.id,owner.id,selection);
    assert.equal(quote.recurringTotalCents,expected);
    const result=await confirmQuote(w.id,owner.id,quote.operationId);
    const retry=await confirmQuote(w.id,owner.id,quote.operationId);
    assert.equal(retry.url,result.url);
    const {rows:[intent]}=await pool.query("SELECT session_id FROM billing_checkout_intents WHERE workspace_id=$1",[w.id]);
    const session=await stripe.checkout.sessions.retrieve(intent.session_id,{expand:["line_items"]});
    assert.equal(session.livemode,false);assert.equal(session.client_reference_id,String(w.id));
    assert.equal(session.amount_subtotal,expected);assert.equal(session.metadata?.test_fixture,"true");
    assert.equal((await workspaceEntitlements(w.id)).hasAccess,false);
    Object.assign(w,{selection,expected,operationId:quote.operationId,sessionId:session.id,checkoutUrl:result.url});
    await saveState(state);
    console.info(JSON.stringify({case:key,workspaceId:w.id,checkoutId:session.id,subtotalCents:expected,status:session.status}));
  }
  assert.equal((await resolveTerms(state.workspaces.find((w:any)=>w.key==="business-monthly").id,"business")).pricing.monthly.baseCents,2400);
  assert.equal((await resolveTerms(state.workspaces.find((w:any)=>w.key==="negotiated").id,"business")).pricing.monthly.baseCents,1800);
  console.info(JSON.stringify({stage:"prepared",stateFile,enterpriseAgreementId:state.enterpriseAgreementId,inventory:await inventory(state,stripe)}));
}
async function status(){
  const {state,stripe}=await initializeRun();
  const cases=[];
  for(const w of state.workspaces.filter((w:any)=>w.sessionId)){
    const session=await stripe.checkout.sessions.retrieve(w.sessionId,{expand:["subscription"]});
    const sub:any=session.subscription;
    const entitlement=await workspaceEntitlements(w.id);
    const {rows:receipts}=await pool.query(`SELECT id,type,received_at,processed_at,last_error FROM billing_provider_events
      WHERE customer_id=$1 ORDER BY received_at`,[typeof session.customer==="string"?session.customer:(session.customer as any)?.id]);
    const verified=[];
    for(const r of receipts.filter(r=>r.processed_at).slice(-4)){
      const actual=await stripe.events.retrieve(r.id);
      assert.equal(actual.livemode,false);assert.equal(actual.type,r.type);
      verified.push(r);
    }
    const outcome={case:w.key,workspaceId:w.id,checkoutId:w.sessionId,status:session.status,paymentStatus:session.payment_status,
      expectedSubtotalCents:w.expected,actualSubtotalCents:session.amount_subtotal,actualTotalCents:session.amount_total,
      subscriptionId:sub?.id??null,subscriptionStatus:sub?.status??null,entitlement,verifiedProviderReceipts:verified};
    cases.push(outcome);
  }
  state.checkoutEvidence=cases;await saveState(state);
  console.info(JSON.stringify({inventory:await inventory(state,stripe),cases},null,2));
}
async function ticket(role:string){
  const {state}=await initializeRun();const identity=state.users[role];assert.ok(identity,"Only approved fixture identities.");
  const user=await clerkClient.users.getUser(identity.clerkId);assert.equal(user.publicMetadata.fixture_tag,state.tag);
  const token=await clerkClient.signInTokens.createSignInToken({userId:identity.clerkId,expiresInSeconds:600});
  await writeFile(`/tmp/pbc-fixture-ticket-${role}`,token.token,{mode:0o600});
  console.info(JSON.stringify({ticketFile:`/tmp/pbc-fixture-ticket-${role}`,expiresInSeconds:600}));
}
const main=process.argv[1]?.endsWith("/sandbox-acceptance.ts");
if(main)(async()=>{
  if(process.argv[2]==="setup")await setup();
  else if(process.argv[2]==="status")await status();
  else if(process.argv[2]==="ticket")await ticket(process.argv[3]??"owner");
  else throw new Error("Use setup, status, or ticket. Cleanup is not authorized.");
})().then(()=>process.exit(0)).catch(error=>{console.error("Acceptance stopped:",error.message);process.exit(1);});
