import assert from "node:assert/strict";
import {initializeRun,saveState} from "./sandbox-acceptance";
import {initializeStripe,stripeRuntime} from "../server/stripeRuntime";
import {prepareQuote,confirmQuote} from "../server/stripeBillingService";
import {workspaceEntitlements} from "../server/billingState";
import {pool} from "../server/db";
(async()=>{
  const {state,stripe}=await initializeRun();
  await initializeStripe();assert.ok(stripeRuntime.syncReady,stripeRuntime.message);
  const w=state.workspaces.find((x:any)=>x.key==="individual-monthly");
  const {rows:[row]}=await pool.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1",[w.id]);
  const before=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
  const selection={planId:row.plan_id,interval:row.billing_interval,
    additionalSeats:row.additional_seats,additionalTenants:row.additional_tenants};
  const quote=await prepareQuote(w.id,state.users.owner.id,selection);
  assert.equal(quote.mode,"change");assert.equal(quote.amountDueCents,0);
  const result=await confirmQuote(w.id,state.users.owner.id,quote.operationId);
  assert.equal("noChange" in result&&result.noChange,true);
  const after=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
  assert.equal(after.latest_invoice,before.latest_invoice);
  assert.deepEqual(after.items.data.map(i=>[i.id,i.price.id,i.quantity]),before.items.data.map(i=>[i.id,i.price.id,i.quantity]));
  const entitlement=await workspaceEntitlements(w.id);assert.equal(entitlement.hasAccess,true);
  state.noOpAcceptance={workspaceId:w.id,subscriptionId:after.id,quotedDueCents:quote.amountDueCents,
    noProviderUpdate:true,noNewInvoice:true,latestInvoiceId:after.latest_invoice,entitlement};
  await saveState(state);console.info(JSON.stringify(state.noOpAcceptance));
  await pool.end();
})().then(()=>process.exit(0)).catch(e=>{console.error("No-op acceptance stopped:",e.message);process.exit(1)});
