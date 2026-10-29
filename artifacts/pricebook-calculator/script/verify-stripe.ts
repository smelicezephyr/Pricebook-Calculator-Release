/**
 * DISABLED legacy harness, retained only as reference pending approved tests.
 * Its CLI always refuses execution: illustrative prices are not authorization,
 * and locally signed synthetic events are not Stripe-delivery evidence.
 */
import {readFile,writeFile,unlink} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {pool} from "../server/db";
import {initializeBillingFoundation,workspaceEntitlements} from "../server/billingState";
import {initializeStripe,stripeRuntime} from "../server/stripeRuntime";
import {getUncachableStripeClient,getStripeSync,STRIPE_API_VERSION} from "../server/stripeClient";
import {prepareQuote,confirmQuote,changeCancellation,portal} from "../server/stripeBillingService";
import {reconcileWorkspace,providerId,subscriptionPeriod} from "../server/stripeFulfillment";
import {projectId,BILLING_PRODUCT_TAX_CODE,resolveTerms,stripeLineItems} from "../server/stripeCatalog";

const file="/tmp/pricebookStripeSandboxState.json";
const save=(state:any)=>writeFile(file,JSON.stringify(state,null,2));
const command=process.argv[2];
let state:any;
async function setup(){
  try{state=JSON.parse(await readFile(file,"utf8"));if(state.cleaned)state=undefined;}catch{/* first run */}
  state??={tag:`billing-sandbox-${randomUUID()}`,workspaces:[],results:[]};await save(state);
  await initializeBillingFoundation();await initializeStripe();
  assert.equal(stripeRuntime.syncReady,true,stripeRuntime.message);
  const stripe=await getUncachableStripeClient();assert.equal((await stripe.balance.retrieve()).livemode,false);
  if(!state.ownerId)state.ownerId=(await pool.query("INSERT INTO users(name,email,role) VALUES($1,$2,'everyone') RETURNING id",
    [state.tag,`${state.tag}@example.invalid`])).rows[0].id;await save(state);
  for(const planId of ["individual","business"] as const)for(const interval of ["monthly","annual"] as const){
    const business=planId==="business";
    let fixture=state.workspaces.find((w:any)=>w.planId===planId&&w.interval===interval);
    if(fixture?.checkoutUrl)continue;
    if(!fixture){
    const {rows:[workspace]}=await pool.query("INSERT INTO workspaces(owner_user_id,name,onboarding_sequence_version) VALUES($1,$2,2) RETURNING id",
      [state.ownerId,`AUTOMATED BILLING TEST ${planId} ${interval} ${state.tag}`]);
    fixture={id:workspace.id,planId,interval};
    state.workspaces.push(fixture);await save(state);
    await pool.query("INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission) VALUES($1,$2,'owner','admin','both')",[workspace.id,state.ownerId]);
    await pool.query("INSERT INTO settings(workspace_id,user_id) VALUES($1,$2)",[workspace.id,state.ownerId]);
    await pool.query("INSERT INTO billing_workspace_subscriptions(workspace_id) VALUES($1)",[workspace.id]);
    const pricing={currency:"USD",includedSeats:business?2:1,includedTenants:business?2:1,
      monthly:{baseCents:business?2000:1000,seatCents:business?500:null,tenantCents:300},
      annual:{baseCents:business?20000:10000,seatCents:business?5000:null,tenantCents:3000}};
    fixture.agreementId=(await pool.query(`INSERT INTO billing_pricing_agreements(workspace_id,plan_id,kind,state,pricing,reason,created_by)
      VALUES($1,$2,'custom','authorized',$3,$4,$5) RETURNING id`,[workspace.id,planId,JSON.stringify(pricing),
      "AUTOMATED BILLING TEST FIXTURE — sandbox-only illustrative test amounts, not standard production prices.",state.ownerId])).rows[0].id;
    await save(state);
    }
    const selection={planId,interval,additionalSeats:business?1:0,additionalTenants:1};
    const quote=await prepareQuote(fixture.id,state.ownerId,selection);
    fixture.operationId=quote.operationId;fixture.expectedTotal=quote.recurringTotalCents;await save(state);
    const {rows:linked}=await pool.query("SELECT stripe_price_id FROM billing_stripe_prices WHERE terms_key=$1",[`agreement:${fixture.agreementId}`]);
    for(const link of linked){
      const price=await stripe.prices.retrieve(link.stripe_price_id);
      if(price.tax_behavior==="unspecified")await stripe.prices.update(price.id,{tax_behavior:"exclusive"});
      const product=await stripe.products.retrieve(providerId(price.product)!);
      assert.ok(!product.deleted&&product.metadata.test_fixture==="true");
      if(!product.deleted&&!product.tax_code)await stripe.products.update(product.id,{tax_code:BILLING_PRODUCT_TAX_CODE});
    }
    // This isolated fixture may span a code correction. A known, rejected
    // request must not reuse an old key with a newly corrected payload.
    const {rows:[pending]}=await pool.query("SELECT * FROM billing_checkout_intents WHERE workspace_id=$1",[fixture.id]);
    if(pending?.state==="creating"&&!pending.session_id){
      const {rows:[customer]}=await pool.query("SELECT stripe_customer_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[fixture.id]);
      const sessions=await stripe.checkout.sessions.list({customer:customer.stripe_customer_id,limit:100});
      assert.ok(!sessions.data.some(s=>s.metadata?.intent_id===pending.intent_id),"Do not reset a fixture intent that created a real Checkout.");
      await pool.query("UPDATE billing_checkout_intents SET state='expired' WHERE workspace_id=$1 AND intent_id=$2",[fixture.id,pending.intent_id]);
    }
    const confirmed=await confirmQuote(fixture.id,state.ownerId,quote.operationId);
    fixture.checkoutUrl=confirmed.url;
    const again=await confirmQuote(fixture.id,state.ownerId,quote.operationId);
    assert.equal(again.url,confirmed.url,"Retry must return the same Checkout, not a duplicate.");
    assert.equal((await workspaceEntitlements(fixture.id)).hasAccess,false,"Redirect/session creation must not activate access.");
    await save(state);
  }
  state.results.push("Four real test Checkout sessions created: Individual and Business, monthly and annual; add-ons, negotiated terms and idempotent retry checked. No redirect granted access.");
  await save(state);console.log(JSON.stringify({stage:"checkout_ready",stateFile:file,workspaces:state.workspaces.map((w:any)=>({id:w.id,plan:w.planId,interval:w.interval}))}));
}
async function deliver(event:any){
  const sync=await getStripeSync();
  // Runtime-only use of the managed signing secret. Never logged or exported.
  const accountId=await sync.getAccountId();
  const {rows:[hook]}=await pool.query('SELECT secret FROM stripe._managed_webhooks WHERE account_id=$1 LIMIT 1',[accountId]);
  const payload=JSON.stringify(event);
  const signature=sync.stripe.webhooks.generateTestHeaderString({payload,secret:hook.secret});
  const response=await fetch(`https://${process.env.REPLIT_DEV_DOMAIN}/api/stripe/webhook`,{
    method:"POST",headers:{"Content-Type":"application/json","Stripe-Signature":signature},body:payload});
  assert.equal(response.status,200,`Signed test webhook failed (${response.status}).`);
}
async function verifiedEvent(workspaceId:number,type="customer.subscription.updated"){
  const stripe=await getUncachableStripeClient();
  const {rows:[row]}=await pool.query("SELECT stripe_customer_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[workspaceId]);
  const subscriptions=await stripe.subscriptions.list({customer:row.stripe_customer_id,status:"all",limit:100});
  const sub=subscriptions.data.find(s=>s.metadata?.workspace_id===String(workspaceId));
  assert.ok(sub,"A real test subscription must exist after Checkout.");
  const event={id:`evt_pbc_fixture_${randomUUID().replaceAll("-","")}`,object:"event",api_version:STRIPE_API_VERSION,
    type,livemode:false,created:Math.floor(Date.now()/1000),data:{object:sub}};
  await deliver(event);await reconcileWorkspace(workspaceId);
  return {sub,event};
}
async function verify(){
  state=JSON.parse(await readFile(file,"utf8"));await initializeStripe();assert.ok(stripeRuntime.syncReady,stripeRuntime.message);
  const stripe=await getUncachableStripeClient();
  for(const fixture of state.workspaces.filter((w:any)=>!w.case)){
    const {sub,event}=await verifiedEvent(fixture.id);
    assert.equal(sub.status,"active");assert.equal(sub.livemode,false);
    const entitlement=await workspaceEntitlements(fixture.id);
    assert.equal(entitlement.hasAccess,true);assert.equal(entitlement.planId,fixture.planId);
    assert.equal(entitlement.additionalTenants,1);assert.equal(entitlement.additionalSeats,fixture.planId==="business"?1:0);
    await deliver(event);await reconcileWorkspace(fixture.id);
    assert.equal((await workspaceEntitlements(fixture.id)).hasAccess,true,"Duplicate signed event must be harmless.");
    fixture.subscriptionId=sub.id;await save(state);
  }
  state.results.push("All four paid test subscriptions activated through signed webhooks; monthly/annual and independent workspace allowances verified; duplicate events harmless.");
  const business=state.workspaces.find((w:any)=>w.planId==="business"&&w.interval==="monthly");
  const selection={planId:"business" as const,interval:"monthly" as const,additionalSeats:2,additionalTenants:2};
  const quote=await prepareQuote(business.id,state.ownerId,selection);assert.equal(quote.mode,"change");assert.ok(Number.isSafeInteger(quote.amountDueCents));
  await confirmQuote(business.id,state.ownerId,quote.operationId);await verifiedEvent(business.id);
  assert.equal((await workspaceEntitlements(business.id)).additionalSeats,2);
  assert.equal((await workspaceEntitlements(business.id)).additionalTenants,2);
  const smaller=await prepareQuote(business.id,state.ownerId,{...selection,additionalSeats:0,additionalTenants:0});
  await confirmQuote(business.id,state.ownerId,smaller.operationId);await verifiedEvent(business.id);
  assert.equal((await workspaceEntitlements(business.id)).additionalSeats,0);
  const beforeCancel=await workspaceEntitlements(business.id);
  await changeCancellation(business.id,state.ownerId,true);await verifiedEvent(business.id);
  assert.equal((await workspaceEntitlements(business.id)).hasAccess,beforeCancel.hasAccess);
  await changeCancellation(business.id,state.ownerId,false);await verifiedEvent(business.id);
  assert.equal((await pool.query("SELECT cancel_at_period_end FROM billing_workspace_subscriptions WHERE workspace_id=$1",[business.id])).rows[0].cancel_at_period_end,false);
  assert.ok((await portal(business.id)).url.startsWith("https://billing.stripe.com/"));
  state.results.push("Real Stripe invoice previews, seat/tenant increases and decreases, end-of-period cancellation, recovery of renewal and guarded Customer Portal verified.");
  // Old signed payload after a current change must not overwrite fresh API truth.
  const {event:old}=await verifiedEvent(business.id);
  const stale=structuredClone(old);stale.id=`evt_pbc_fixture_${randomUUID().replaceAll("-","")}`;stale.created-=3600;stale.data.object.status="past_due";
  await deliver(stale);await reconcileWorkspace(business.id);
  assert.equal((await workspaceEntitlements(business.id)).hasAccess,true);
  state.results.push("Out-of-order signed payload did not override current Stripe subscription state.");
  await verifyPlanChanges();
  await verifyRenewalRecovery();
  await save(state);console.log(JSON.stringify({stage:"verified",results:state.results}));
}
async function verifyPlanChanges(){
  const fixture=state.workspaces.find((w:any)=>w.planId==="individual"&&w.interval==="monthly");
  const {rows:[source]}=await pool.query("SELECT pricing FROM billing_pricing_agreements WHERE id=$1",
    [state.workspaces.find((w:any)=>w.planId==="business"&&w.interval==="monthly").agreementId]);
  if(!fixture.upgradeAgreementId){
    fixture.upgradeAgreementId=(await pool.query(`INSERT INTO billing_pricing_agreements(workspace_id,plan_id,kind,state,pricing,reason,created_by)
      VALUES($1,'business','custom','authorized',$2,$3,$4) RETURNING id`,[fixture.id,JSON.stringify(source.pricing),
      "AUTOMATED BILLING TEST FIXTURE — temporary upgrade/downgrade test only.",state.ownerId])).rows[0].id;await save(state);
  }
  const upgrade=await prepareQuote(fixture.id,state.ownerId,{planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0});
  await confirmQuote(fixture.id,state.ownerId,upgrade.operationId);await verifiedEvent(fixture.id);
  assert.equal((await workspaceEntitlements(fixture.id)).planId,"business");
  const downgrade=await prepareQuote(fixture.id,state.ownerId,{planId:"individual",interval:"monthly",additionalSeats:0,additionalTenants:0});
  await confirmQuote(fixture.id,state.ownerId,downgrade.operationId);await verifiedEvent(fixture.id);
  assert.equal((await workspaceEntitlements(fixture.id)).planId,"individual");
  state.results.push("Actual paid Individual-to-Business upgrade and Business-to-Individual downgrade verified from provider-backed previews and signed events.");
  await save(state);
}
async function verifyRenewalRecovery(){
  const stripe=await getUncachableStripeClient();
  let fixture=state.workspaces.find((w:any)=>w.case==="renewal");
  if(!fixture){
    const {rows:[workspace]}=await pool.query("INSERT INTO workspaces(owner_user_id,name,onboarding_sequence_version) VALUES($1,$2,2) RETURNING id",
      [state.ownerId,`AUTOMATED BILLING TEST renewal ${state.tag}`]);
    fixture={id:workspace.id,planId:"business",interval:"monthly",case:"renewal"};state.workspaces.push(fixture);await save(state);
    await pool.query("INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission) VALUES($1,$2,'owner','admin','both')",[fixture.id,state.ownerId]);
    await pool.query("INSERT INTO settings(workspace_id,user_id) VALUES($1,$2)",[fixture.id,state.ownerId]);
    await pool.query("INSERT INTO billing_workspace_subscriptions(workspace_id) VALUES($1)",[fixture.id]);
    const {rows:[source]}=await pool.query("SELECT pricing FROM billing_pricing_agreements WHERE id=$1",
      [state.workspaces.find((w:any)=>w.planId==="business"&&!w.case).agreementId]);
    fixture.agreementId=(await pool.query(`INSERT INTO billing_pricing_agreements(workspace_id,plan_id,kind,state,pricing,reason,created_by)
      VALUES($1,'business','custom','authorized',$2,$3,$4) RETURNING id`,[fixture.id,JSON.stringify(source.pricing),
      "AUTOMATED BILLING TEST FIXTURE — test-clock failed renewal and recovery.",state.ownerId])).rows[0].id;await save(state);
    const clock=await stripe.testHelpers.testClocks.create({frozen_time:Math.floor(Date.now()/1000),name:state.tag});
    fixture.clockId=clock.id;await save(state);
    const customer=await stripe.customers.create({name:"Sandbox Renewal Fixture",test_clock:clock.id,
      metadata:{project_id:projectId,workspace_id:String(fixture.id)}});
    await pool.query("UPDATE billing_workspace_subscriptions SET stripe_customer_id=$2 WHERE workspace_id=$1",[fixture.id,customer.id]);
    const good=await stripe.paymentMethods.create({type:"card",card:{token:"tok_visa"}});
    await stripe.paymentMethods.attach(good.id,{customer:customer.id});
    const terms=await resolveTerms(fixture.id,"business");
    const items=await stripeLineItems(terms,{planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0});
    const sub=await stripe.subscriptions.create({customer:customer.id,items,default_payment_method:good.id,payment_behavior:"error_if_incomplete",
      metadata:{project_id:projectId,workspace_id:String(fixture.id)}});
    fixture.subscriptionId=sub.id;await save(state);
    await verifiedEvent(fixture.id);assert.equal((await workspaceEntitlements(fixture.id)).hasAccess,true);
    const bad=await stripe.paymentMethods.create({type:"card",card:{token:"tok_chargeCustomerFail"}});
    await stripe.paymentMethods.attach(bad.id,{customer:customer.id});
    await stripe.subscriptions.update(sub.id,{default_payment_method:bad.id});
    await stripe.testHelpers.testClocks.advance(clock.id,{frozen_time:subscriptionPeriod(sub).end+120});
  }
  let ready=false;
  for(let i=0;i<45;i++){
    if((await stripe.testHelpers.testClocks.retrieve(fixture.clockId)).status==="ready"){ready=true;break;}
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  assert.ok(ready,"The Stripe test clock must finish advancing.");
  const {sub:failed}=await verifiedEvent(fixture.id);
  assert.equal(failed.status,"past_due");assert.equal((await workspaceEntitlements(fixture.id)).hasAccess,false,"Failed renewal must not receive an unpaid grace period.");
  const {rows:[row]}=await pool.query("SELECT stripe_customer_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[fixture.id]);
  const recovery=await stripe.paymentMethods.create({type:"card",card:{token:"tok_visa"}});
  await stripe.paymentMethods.attach(recovery.id,{customer:row.stripe_customer_id});
  await stripe.subscriptions.update(failed.id,{default_payment_method:recovery.id});
  await stripe.invoices.pay(providerId(failed.latest_invoice)!,{payment_method:recovery.id});
  await verifiedEvent(fixture.id);assert.equal((await workspaceEntitlements(fixture.id)).hasAccess,true);
  state.results.push("Stripe test clock advanced through a real failed renewal: access stopped without grace and recovered only after the actual invoice was paid.");
  await save(state);
}
async function cleanup(){
  state=JSON.parse(await readFile(file,"utf8"));const stripe=await getUncachableStripeClient();
  for(const fixture of state.workspaces){
    const {rows:[row]}=await pool.query("SELECT stripe_customer_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[fixture.id]);
    if(row?.stripe_customer_id){
      for await(const session of stripe.checkout.sessions.list({customer:row.stripe_customer_id,limit:100}))if(session.status==="open")await stripe.checkout.sessions.expire(session.id);
      for await(const sub of stripe.subscriptions.list({customer:row.stripe_customer_id,status:"all",limit:100}))if(!["canceled","incomplete_expired"].includes(sub.status))await stripe.subscriptions.cancel(sub.id);
      await stripe.customers.del(row.stripe_customer_id);
    }
    const keys=[fixture.agreementId,fixture.upgradeAgreementId].filter(Boolean).map(id=>`agreement:${id}`);
    const {rows:links}=await pool.query("SELECT stripe_price_id FROM billing_stripe_prices WHERE terms_key=ANY($1::text[])",[keys]);
    const productIds=new Set<string>();
    for(const link of links){const price=await stripe.prices.update(link.stripe_price_id,{active:false});productIds.add(providerId(price.product)!);}
    for(const productId of productIds)await stripe.products.update(productId,{active:false});
    fixture.archivedPriceCount=links.length;fixture.archivedProductCount=productIds.size;
    await pool.query("DELETE FROM billing_stripe_prices WHERE terms_key=ANY($1::text[])",[keys]);
    if(fixture.clockId)await stripe.testHelpers.testClocks.del(fixture.clockId);
  }
  await pool.query("DELETE FROM billing_audit_logs WHERE actor_user_id=$1 OR workspace_id=ANY($2::int[])",[state.ownerId,state.workspaces.map((w:any)=>w.id)]);
  await pool.query("DELETE FROM users WHERE id=$1",[state.ownerId]);
  if(state.fixtureClerkId){
    const {clerkClient}=await import("@clerk/express");
    const user=await clerkClient.users.getUser(state.fixtureClerkId);
    assert.equal(user.externalId,state.tag);
    await clerkClient.users.deleteUser(user.id);
    await unlink("/tmp/pricebookStripeSandboxTicket").catch(()=>{});
  }
  state.cleaned=true;await save(state);console.log(JSON.stringify({stage:"cleaned",archivedProducts:state.workspaces.reduce((n:number,w:any)=>n+w.archivedProductCount,0),archivedPrices:state.workspaces.reduce((n:number,w:any)=>n+w.archivedPriceCount,0)}));
}
async function authFixture(){
  assert.ok(process.env.NODE_ENV!=="production"&&process.env.CLERK_SECRET_KEY?.startsWith("sk_test_"),"Test identity provisioning is development-only.");
  state=JSON.parse(await readFile(file,"utf8"));
  const {clerkClient}=await import("@clerk/express");
  const email=`${state.tag}+clerk_test@example.com`;
  const user=state.fixtureClerkId?await clerkClient.users.getUser(state.fixtureClerkId):
    await clerkClient.users.createUser({externalId:state.tag,emailAddress:[email],firstName:"Sandbox",lastName:"Billing Test",skipPasswordRequirement:true});
  state.fixtureClerkId=user.id;await save(state);
  const result=await pool.query("UPDATE users SET clerk_user_id=$2,email=$3 WHERE id=$1 AND platform_role='none'",[state.ownerId,user.id,email]);
  assert.equal(result.rowCount,1,"Only the isolated ordinary fixture may be linked.");
  const ticket=await clerkClient.signInTokens.createSignInToken({userId:user.id,expiresInSeconds:600});
  await writeFile("/tmp/pricebookStripeSandboxTicket",ticket.token,{mode:0o600});
  console.log(JSON.stringify({stage:"ordinary_test_identity_ready",ticketFile:"/tmp/pricebookStripeSandboxTicket",expiresInSeconds:600}));
}
(async()=>{throw new Error("Legacy sandbox harness disabled: its hard-coded amounts are not owner-approved and its locally signed events do not prove Stripe delivery. Use approved admin pricing and Stripe-originated delivery validation instead. No setup, auth, verify, or cleanup operations were performed.");})()
  .then(()=>process.exit(0)).catch(error=>{console.error("Sandbox verification failed:",error instanceof Error?error.message:"Unknown error");process.exit(1);});
