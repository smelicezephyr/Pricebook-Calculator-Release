/** Read-only provider verification; refreshes private fixture manifest pointers
 * after authorized hosted Checkouts. Never creates or pays provider resources. */
import assert from "node:assert/strict";
import { pool } from "../server/db";
import { initializeRun, saveState } from "./sandbox-acceptance";
(async()=>{
  const {state,stripe}=await initializeRun();
  const results=[];
  for(const w of state.workspaces){
    const {rows:[intent]}=await pool.query(`SELECT session_id FROM billing_checkout_intents
      WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 1`,[w.id]);
    if(!intent?.session_id)continue;
    const session=await stripe.checkout.sessions.retrieve(intent.session_id);
    assert.equal(session.livemode,false);
    assert.equal(session.client_reference_id,String(w.id));
    if(w.sessionId && w.sessionId!==session.id){
      w.previousSessionIds=[...new Set([...(w.previousSessionIds??[]),w.sessionId])];
    }
    w.sessionId=session.id;
    w.customerId=typeof session.customer==="string"?session.customer:w.customerId;
    if(typeof session.subscription==="string")w.subscriptionId=session.subscription;
    results.push({workspaceId:w.id,key:w.key,sessionId:session.id,status:session.status,paymentStatus:session.payment_status,
      totalCents:session.amount_total,subscriptionId:w.subscriptionId??null});
  }
  await saveState(state);
  console.log(JSON.stringify(results,null,2));
  await pool.end();
})().catch(async(error)=>{console.error(error.message);await pool.end();process.exitCode=1;});
