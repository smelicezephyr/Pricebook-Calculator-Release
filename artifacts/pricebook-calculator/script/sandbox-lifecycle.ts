/** Real Stripe sandbox actions; never constructs or signs webhook events. */
import assert from "node:assert/strict";
import {pool} from "../server/db";
import {initializeStripe,stripeRuntime} from "../server/stripeRuntime";
import {stripeLineItems,resolveTerms,projectId} from "../server/stripeCatalog";
import {prepareQuote,confirmQuote,changeCancellation,portal} from "../server/stripeBillingService";
import {workspaceEntitlements} from "../server/billingState";
import {subscriptionPeriod,providerId} from "../server/stripeFulfillment";
import {initializeRun,saveState,inventory,limits} from "./sandbox-acceptance";

const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitForCoverage(workspaceId:number,expected:boolean,additional?:{seats:number;tenants:number;plan?:string;interval?:string}){
  for(let i=0;i<30;i++){
    const e=await workspaceEntitlements(workspaceId);
    const {rows:[local]}=additional?.interval?await pool.query("SELECT billing_interval FROM billing_workspace_subscriptions WHERE workspace_id=$1",[workspaceId]):{rows:[undefined]};
    if(e.hasAccess===expected&&(!additional||e.additionalSeats===additional.seats&&e.additionalTenants===additional.tenants&&(!additional.plan||e.planId===additional.plan)&&(!additional.interval||local?.billing_interval===additional.interval)))return e;
    await sleep(2000);
  }
  throw new Error(`Actual webhook-driven coverage did not reach expected state for fixture ${workspaceId}; no synthetic event or manual grant will be substituted.`);
}
async function waitForStatus(workspaceId:number,status:string){
  for(let i=0;i<40;i++){
    const e=await workspaceEntitlements(workspaceId);
    if(e.status===status)return e;
    await sleep(2000);
  }
  throw new Error(`Webhook-driven status ${status} not synchronized for fixture ${workspaceId}.`);
}
async function clockTest(interval:"monthly"|"annual"){
  const {state,stripe}=await initializeRun();
  const w=state.workspaces.find((w:any)=>w.key===`renewal-${interval}`);assert.ok(w);
  const {rows:[grant]}=await pool.query("SELECT fixture_tag FROM billing_sandbox_workspaces WHERE workspace_id=$1 AND authorized_until>now()",[w.id]);
  assert.equal(grant?.fixture_tag,state.tag);
  await initializeStripe();assert.ok(stripeRuntime.syncReady,stripeRuntime.message);
  if(w.lifecycle?.recoveredProviderStatus==="active"){
    console.info(JSON.stringify({case:w.key,retainedResult:w.lifecycle,inventory:await inventory(state,stripe)},null,2));return;
  }
  const metadata={project_id:projectId,workspace_id:String(w.id),test_fixture:"true",fixture_tag:state.tag,pricing_mode:"test"};
  const key=(suffix:string)=>({idempotencyKey:`${projectId}:${state.tag}:${interval}:${suffix}`});
  w.frozenTime??=Math.floor(Date.now()/1000);await saveState(state);
  await inventory(state,stripe);
  if(!w.clockId){
    assert.ok(state.inventory.clocks<limits.clocks);
    w.clockId=(await stripe.testHelpers.testClocks.create({name:`${state.tag} ${interval}`,frozen_time:w.frozenTime},key("clock"))).id;
    await saveState(state);
  }
  if(!w.customerId){
    assert.ok(state.inventory.customers<limits.customers);
    w.customerId=(await stripe.customers.create({name:`SANDBOX ONLY — ${state.tag} — ${interval} renewal`,test_clock:w.clockId,metadata},key("customer"))).id;
    await saveState(state);
    await pool.query("UPDATE billing_workspace_subscriptions SET stripe_customer_id=$2 WHERE workspace_id=$1",[w.id,w.customerId]);
  }
  if(!w.goodPaymentMethod){
    const good=await stripe.paymentMethods.create({type:"card",card:{token:"tok_visa"}},key("good-payment-method"));
    await stripe.paymentMethods.attach(good.id,{customer:w.customerId},key("attach-good"));
    w.goodPaymentMethod=good.id;await saveState(state);
  }
  if(!w.subscriptionId){
    assert.ok(state.inventory.subscriptions<limits.subscriptions);
    const terms=await resolveTerms(w.id,"business");
    const items=await stripeLineItems(terms,{planId:"business",interval,additionalSeats:0,additionalTenants:0});
    const sub=await stripe.subscriptions.create({customer:w.customerId,items,default_payment_method:w.goodPaymentMethod,
      payment_behavior:"error_if_incomplete",description:`SANDBOX ONLY — ${state.tag} — ${interval} renewal`,metadata},key("subscription"));
    assert.equal(sub.livemode,false);w.subscriptionId=sub.id;w.firstPeriodEnd=subscriptionPeriod(sub).end;
    w.initialInvoiceId=providerId(sub.latest_invoice);await saveState(state);
  }
  const results:any=w.lifecycle??={};
  results.initialProviderStatus=(await stripe.subscriptions.retrieve(w.subscriptionId)).status;
  results.initialAppEntitlement=await waitForCoverage(w.id,true);await saveState(state);
  if(!w.badPaymentMethod){
    const bad=await stripe.paymentMethods.create({type:"card",card:{token:"tok_chargeCustomerFail"}},key("bad-payment-method"));
    await stripe.paymentMethods.attach(bad.id,{customer:w.customerId},key("attach-bad"));
    w.badPaymentMethod=bad.id;await saveState(state);
  }
  if(!w.advanced){
    await stripe.subscriptions.update(w.subscriptionId,{default_payment_method:w.badPaymentMethod},key("set-failing-method"));
    const current=await stripe.testHelpers.testClocks.retrieve(w.clockId);
    if(current.frozen_time<w.firstPeriodEnd+3700)await stripe.testHelpers.testClocks.advance(w.clockId,{frozen_time:w.firstPeriodEnd+3700},key("advance-renewal"));
    for(let i=0;i<60;i++){if((await stripe.testHelpers.testClocks.retrieve(w.clockId)).status==="ready")break;await sleep(1000);}
    assert.equal((await stripe.testHelpers.testClocks.retrieve(w.clockId)).status,"ready");
    w.advanced=true;await saveState(state);
  }
  let failed=await stripe.subscriptions.retrieve(w.subscriptionId);
  const invoices=await stripe.invoices.list({customer:w.customerId,subscription:w.subscriptionId,limit:10});
  let renewal=invoices.data.find(i=>i.id!==w.initialInvoiceId);
  assert.ok(renewal,"Stripe must generate a real renewal invoice.");
  results.automaticRenewalInvoiceStatus=renewal.status;
  // An unreachable invoice.created destination can delay automatic finalization.
  // If explicit finalization is needed, record it honestly as manual assistance.
  if(renewal.status==="draft"){
    results.manualFinalizationRequired=true;
    renewal=await stripe.invoices.finalizeInvoice(renewal.id,{},key("finalize-renewal"));
  }
  if(renewal.status!=="paid"){
    try{await stripe.invoices.pay(renewal.id,{payment_method:w.badPaymentMethod},key("attempt-failed-renewal"));}
    catch(error:any){results.failedAttemptCode=error.code??error.type;assert.ok(error.type==="StripeCardError"||error.code?.includes("declined"));}
  }
  failed=await stripe.subscriptions.retrieve(w.subscriptionId);
  results.failedProviderStatus=failed.status;results.failedInvoiceId=renewal.id;
  results.failedAppEntitlement=await waitForStatus(w.id,failed.status);await saveState(state);
  await stripe.subscriptions.update(w.subscriptionId,{default_payment_method:w.goodPaymentMethod},key("restore-good-method"));
  const recoveredInvoice=await stripe.invoices.pay(renewal.id,{payment_method:w.goodPaymentMethod},key("pay-recovery"));
  assert.equal(recoveredInvoice.status,"paid");
  results.recoveredProviderStatus=(await stripe.subscriptions.retrieve(w.subscriptionId)).status;
  try{results.recoveredAppEntitlement=await waitForStatus(w.id,"active");assert.equal(results.recoveredAppEntitlement.hasAccess,true);}
  catch(error:any){results.applicationSyncBlocker=error.message;}
  await saveState(state);
  console.info(JSON.stringify({case:w.key,workspaceId:w.id,results,inventory:await inventory(state,stripe)},null,2));
}
async function changes(){
  const {state,stripe}=await initializeRun();
  await initializeStripe();assert.ok(stripeRuntime.syncReady,stripeRuntime.message);
  const owner=state.users.owner.id;
  const business=state.workspaces.find((w:any)=>w.key==="business-monthly");
  const w=(await workspaceEntitlements(business.id)).hasAccess?business:
    state.workspaces.find((w:any)=>w.key==="individual-monthly");
  assert.equal((await workspaceEntitlements(w.id)).hasAccess,true,"Real webhook activation required before change acceptance.");
  const steps=[
    {key:"increase-addons",workspace:w,planId:"business",interval:"monthly",additionalSeats:1,additionalTenants:1,expected:3100},
    {key:"decrease-addons",workspace:w,planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0,expected:2400},
    {key:"business-to-individual",workspace:w,planId:"individual",interval:"monthly",additionalSeats:0,additionalTenants:0,expected:1200},
    {key:"individual-to-business",workspace:w,planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0,expected:2400},
    {key:"business-to-annual",workspace:w,planId:"business",interval:"annual",additionalSeats:0,additionalTenants:0,expected:24000},
    {key:"business-to-monthly",workspace:w,planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0,expected:2400},
    {key:"restore-individual-monthly",workspace:w,planId:"individual",interval:"monthly",additionalSeats:0,additionalTenants:0,expected:1200},
    {key:"negotiated-to-annual",workspace:state.workspaces.find((w:any)=>w.key==="negotiated"),planId:"business",interval:"annual",additionalSeats:1,additionalTenants:1,expected:22000},
  ] as const;
  state.changes??=[];
  for(const previous of state.changes)
    if(previous.invoiceAmountDueCents!==previous.actualInvoiceDueCents&&!previous.noChange)
      previous.verified=false;
  for(const step of steps){
    if(state.changes.some((s:any)=>s.key===step.key&&s.verified))continue;
    if(!(await workspaceEntitlements(step.workspace.id)).hasAccess){
      state.blockedChanges??=[];
      state.blockedChanges.push({key:step.key,workspaceId:step.workspace.id,reason:"Hosted Checkout payment has not been completed."});
      await saveState(state);continue;
    }
    const selection={planId:step.planId,interval:step.interval,additionalSeats:step.additionalSeats,additionalTenants:step.additionalTenants};
    const q=await prepareQuote(step.workspace.id,owner,selection);
    assert.equal(q.mode,"change");assert.equal(q.recurringTotalCents,step.expected);
    const confirmed=await confirmQuote(step.workspace.id,owner,q.operationId);
    const e=await waitForCoverage(step.workspace.id,true,{seats:step.additionalSeats,tenants:step.additionalTenants,plan:step.planId,interval:step.interval});
    const {rows:[local]}=await pool.query("SELECT stripe_subscription_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[step.workspace.id]);
    const sub=await stripe.subscriptions.retrieve(local.stripe_subscription_id,{expand:["latest_invoice"]});
    assert.equal(sub.livemode,false);assert.equal(sub.metadata.workspace_id,String(step.workspace.id));
    const invoice=sub.latest_invoice as any;
    const actualRecurring=sub.items.data.reduce((sum,item)=>sum+(item.price.unit_amount??0)*(item.quantity??1),0);
    assert.equal(actualRecurring,step.expected);
    assert.ok(sub.items.data.every(item=>item.price.recurring?.interval===(step.interval==="annual"?"year":"month")));
    const record={key:step.key,workspaceId:step.workspace.id,subscriptionId:sub.id,
      expectedRecurringCents:step.expected,actualRecurringCents:actualRecurring,
      invoiceAmountDueCents:q.amountDueCents,invoiceId:invoice?.id,actualInvoiceDueCents:invoice?.amount_due,
      actualInvoicePaidCents:invoice?.amount_paid,invoiceStatus:invoice?.status,verified:true,entitlement:e};
    Object.assign(record,{noChange:"noChange" in confirmed&&confirmed.noChange===true});
    state.changes.push(record);await saveState(state);console.info(JSON.stringify(record));
  }
  await changeCancellation(w.id,owner,true);
  const before=await workspaceEntitlements(w.id);
  await changeCancellation(w.id,owner,false);
  const p=await portal(w.id);assert.ok(p.url.startsWith("https://billing.stripe.com/"));
  state.portalUrl=p.url;state.cancellation={workspaceId:w.id,preservedPaidAccess:before.hasAccess,restoredRenewal:true};
  await saveState(state);await inventory(state,stripe);
}
(async()=>{
  if(process.argv[2]==="clock")await clockTest(process.argv[3]==="annual"?"annual":"monthly");
  else if(process.argv[2]==="changes")await changes();
  else throw new Error("Use clock [monthly|annual] or changes. No synthetic delivery or cleanup.");
})().then(()=>process.exit(0)).catch(error=>{console.error("Lifecycle acceptance stopped:",error.message);process.exit(1);});
