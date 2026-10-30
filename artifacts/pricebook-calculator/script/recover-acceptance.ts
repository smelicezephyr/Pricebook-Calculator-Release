/** Read existing tagged fixtures only; never creates provider/application data. */
import assert from "node:assert/strict";
import {clerkClient} from "@clerk/express";
import {pool} from "../server/db";
import {getStripeTestContext} from "../server/stripeClient";
import {saveState,limits,inventory} from "./sandbox-acceptance";

(async()=>{
  const tag="pbc-acceptance-36260b1a";
  const {stripe,accountId}=await getStripeTestContext();
  assert.equal(accountId,"acct_1UVzWR8FS570URzt");
  const state:any={tag,accountId,approvedAt:"2026-10-29",limits,users:{},
    versions:{individual:20,business:21},negotiatedAgreementId:13,enterpriseAgreementId:14,workspaces:[],results:[]};
  for(const role of ["owner","member-a","member-b","unrelated-owner"]){
    const {data}=await clerkClient.users.getUserList({externalId:[`${tag}-${role}`]});
    assert.equal(data.length,1);
    const identity=data[0];
    const {rows:[local]}=await pool.query("SELECT id,email FROM users WHERE clerk_user_id=$1",[identity.id]);
    assert.ok(local);
    state.users[role]={id:local.id,clerkId:identity.id,email:local.email};
  }
  const {rows}=await pool.query("SELECT w.id,w.name,w.owner_user_id,s.stripe_customer_id,s.stripe_subscription_id FROM workspaces w LEFT JOIN billing_workspace_subscriptions s ON s.workspace_id=w.id WHERE w.name LIKE $1 ORDER BY w.id",[`SANDBOX ONLY — ${tag} — %`]);
  assert.equal(rows.length,12);
  for(const row of rows)state.workspaces.push({id:row.id,key:row.name.split(" — ").at(-1),
    ownerId:row.owner_user_id,...(row.stripe_customer_id?{customerId:row.stripe_customer_id}:{}),
    ...(row.stripe_subscription_id?{subscriptionId:row.stripe_subscription_id}:{})});
  for await(const session of stripe.checkout.sessions.list({limit:100})){
    if(session.metadata?.fixture_tag!==tag)continue;
    const w=state.workspaces.find((w:any)=>String(w.id)===session.metadata?.workspace_id);
    assert.ok(w);assert.ok(!w.sessionId,"Ambiguous duplicate Checkout fixture.");
    const full=await stripe.checkout.sessions.retrieve(session.id,{expand:["line_items"]});
    const prices=full.line_items!.data;
    const base=prices.find(p=>p.price?.metadata.component==="base");assert.ok(base);
    const planId=base.price!.metadata.plan_id;
    const interval=base.price!.recurring!.interval==="year"?"annual":"monthly";
    const quantity=(component:string)=>prices.find(p=>p.price?.metadata.component===component)?.quantity??0;
    const {rows:[intent]}=await pool.query("SELECT intent_id,selection FROM billing_checkout_intents WHERE session_id=$1",[session.id]);
    Object.assign(w,{sessionId:session.id,checkoutUrl:session.url,expected:session.amount_subtotal,
      selection:intent?.selection??{planId,interval,additionalSeats:quantity("seat"),additionalTenants:quantity("tenant")},
      operationId:intent?.intent_id});
  }
  for await(const clock of stripe.testHelpers.testClocks.list({limit:100})){
    if(!clock.name?.includes(tag))continue;
    const w=state.workspaces.find((w:any)=>w.key===`renewal-${clock.name!.includes("annual")?"annual":"monthly"}`);
    assert.ok(w);w.clockId=clock.id;w.frozenTime=clock.frozen_time;
    for await(const c of stripe.customers.list({test_clock:clock.id,limit:100})){
      assert.equal(c.metadata.fixture_tag,tag);w.customerId=c.id;
      for await(const sub of stripe.subscriptions.list({customer:c.id,status:"all",limit:100})){
        assert.equal(sub.metadata.fixture_tag,tag);w.subscriptionId=sub.id;
      }
    }
  }
  assert.equal(state.workspaces.filter((w:any)=>w.sessionId).length,8);
  await saveState(state);
  console.info(JSON.stringify({recovered:true,inventory:await inventory(state,stripe)}));
  await pool.end();
})().then(()=>process.exit(0)).catch(error=>{console.error("Recovery stopped:",error.message);process.exit(1);});
