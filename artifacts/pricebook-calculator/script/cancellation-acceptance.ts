import assert from "node:assert/strict";
import {initializeRun,saveState} from "./sandbox-acceptance";
import {changeCancellation,portal} from "../server/stripeBillingService";
import {workspaceEntitlements} from "../server/billingState";
import {pool} from "../server/db";
(async()=>{
  const {state,stripe}=await initializeRun();
  const w=state.workspaces.find((x:any)=>x.key==="individual-monthly");
  const {rows:[row]}=await pool.query("SELECT stripe_subscription_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[w.id]);
  assert.ok(row.stripe_subscription_id);
  const evidence:any={workspaceId:w.id,subscriptionId:row.stripe_subscription_id};
  const wait=async(flag:boolean)=>{
    for(let i=0;i<45;i++){
      const {rows:[local]}=await pool.query("SELECT cancel_at_period_end FROM billing_workspace_subscriptions WHERE workspace_id=$1",[w.id]);
      const e=await workspaceEntitlements(w.id);
      if(local.cancel_at_period_end===flag&&e.hasAccess)return e;
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    throw Error(`Signed cancellation=${flag} did not synchronize with paid access.`);
  };
  try{
    await changeCancellation(w.id,state.users.owner.id,true);
    const canceled=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    assert.equal(canceled.livemode,false);assert.equal(canceled.cancel_at_period_end,true);
    evidence.providerCancellation=true;
    evidence.canceledEntitlement=await wait(true);
    evidence.preservedPaidAccess=evidence.canceledEntitlement.hasAccess;
  }finally{
    await changeCancellation(w.id,state.users.owner.id,false);
    const restored=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    assert.equal(restored.cancel_at_period_end,false);
    evidence.restoredRenewal=true;
    evidence.restoredEntitlement=await wait(false);
    state.cancellation=evidence;await saveState(state);
  }
  const result=await portal(w.id);
  assert.ok(result.url.startsWith("https://billing.stripe.com/"));
  state.portalUrl=result.url;evidence.portalSessionCreated=true;
  await saveState(state);
  console.info(JSON.stringify(evidence,null,2));
  await pool.end();
})().then(()=>process.exit(0)).catch(e=>{console.error("Cancellation acceptance stopped:",e.message);process.exit(1)});
