import { pool } from "./db";
import { getStripeTestContext } from "./stripeClient";
import {assertPricingMode} from "./billingEnvironment";
import { stripeRuntime } from "./stripeRuntime";
import { projectId,effectiveAgreement,type Terms } from "./stripeCatalog";
import { billingAudit } from "./billingState";
export const providerId=(v:any):string|null=>typeof v==="string"?v:v?.id??null;
export const timestamp=(v:number|undefined|null)=>v?new Date(v*1000):null;
export function subscriptionPeriod(subscription:any){
  const starts=subscription.items?.data?.map((i:any)=>i.current_period_start).filter((n:any)=>typeof n==="number")??[];
  const ends=subscription.items?.data?.map((i:any)=>i.current_period_end).filter((n:any)=>typeof n==="number")??[];
  return {start:subscription.current_period_start??(starts.length?Math.min(...starts):0),
    end:subscription.current_period_end??(ends.length?Math.min(...ends):0)};
}
export function paidCoverage(invoices:any[],subscriptionId:string,currentPeriodStart=0,items?:any[]){
  let through=0;
  const funded=new Map<string,number>();
  for(const invoice of invoices){
    if(invoice.status!=="paid"||invoice.paid===false)continue;
    for(const line of invoice.lines?.data??[]){
      const details=line.parent?.subscription_item_details;
      const lineSubscription=providerId(line.subscription??details?.subscription??invoice.parent?.subscription_details?.subscription);
      if((line.type==="subscription"||details)&&lineSubscription===subscriptionId&&
        (items?.length||line.period?.start>=currentPeriodStart)&&!(line.amount<0)){
        through=Math.max(through,line.period?.end??0);
        const priceId=providerId(line.price??line.pricing?.price_details?.price);
        for(const item of items??[]){
          // Stripe retains the original billing-period start when replacing
          // items mid-period, and can optimize same-price replacements without
          // invoicing them again. Funding follows the purchased price/quantity
          // and service interval, not an ephemeral subscription-item ID.
          const isItemProration=(line.proration===true||details?.proration===true)&&
            Number.isFinite(item.created);
          const serviceStart=isItemProration?
            Math.max(item.current_period_start??0,item.created):item.current_period_start;
          // A fixed preview proration date can precede item creation by seconds.
          // Require coverage of the item's actual period, not equal start dates.
          const coversPeriod=item.current_period_end?
            line.period?.start<=serviceStart&&line.period?.end>=item.current_period_end:
            line.period?.start>=currentPeriodStart;
          if(coversPeriod&&priceId===providerId(item.price)&&(line.quantity??0)>=(item.quantity??1))
            funded.set(item.id,Math.max(funded.get(item.id)??0,line.period?.end??0));
        }
      }
    }
  }
  return timestamp(items?.length?Math.min(...items.map(i=>funded.get(i.id)??0)):through);
}
export async function storedTerms(key:string):Promise<Terms>{
  const [kind,raw]=key.split(":"),id=Number(raw);
  if(!Number.isSafeInteger(id)||id<=0)throw new Error("Unrecognized billing contract.");
  if(kind==="version"){
    const {rows:[v]}=await pool.query("SELECT * FROM billing_price_versions WHERE id=$1",[id]);
    if(!v||v.state==="draft")throw new Error("Unapproved pricing contract.");
     assertPricingMode(v.pricing_mode);
    return {key,planId:v.plan_id,pricing:v.pricing,versionId:id,agreementId:null};
  }
  if(kind==="agreement"){
    const {rows:[a]}=await pool.query("SELECT * FROM billing_pricing_agreements WHERE id=$1",[id]);
    if(!a||a.kind!=="custom"||!["authorized","revoked"].includes(a.state))throw new Error("Unapproved customer-specific contract.");
     assertPricingMode(a.pricing_mode);
    return {key,planId:a.plan_id,pricing:effectiveAgreement(a),versionId:null,agreementId:id};
  }throw new Error("Unrecognized billing contract.");
}
/** Fresh Stripe API truth avoids duplicate/out-of-order webhook payload races. */
export async function reconcileWorkspace(workspaceId:number){
  if(!stripeRuntime.syncReady)return;
  const client=await pool.connect();
  try{
    await client.query("BEGIN");await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`fulfillment:${workspaceId}`]);
    const {rows:[row]}=await client.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1 FOR UPDATE",[workspaceId]);
    if(!row?.stripe_customer_id){await client.query("COMMIT");return;}
    const {rows:receipts}=await client.query("SELECT id FROM billing_provider_events WHERE customer_id=$1 AND processed_at IS NULL",[row.stripe_customer_id]);
    if(!receipts.length){await client.query("COMMIT");return;}
    const {stripe,accountId}=await getStripeTestContext();
    const subscriptions:any[]=[];
    for await(const sub of stripe.subscriptions.list({customer:row.stripe_customer_id,status:"all",limit:100})){
      if(!sub.livemode&&sub.metadata?.project_id===projectId&&sub.metadata?.workspace_id===String(workspaceId))subscriptions.push(sub);
    }
    const open=subscriptions.filter(s=>!["canceled","incomplete_expired"].includes(s.status));
    if(open.length>1)throw new Error("duplicate_workspace_subscriptions");
    const subscription=open[0]??subscriptions.sort((a,b)=>b.created-a.created)[0];
    if(subscription){
      const items=subscription.items.data;
      const {rows:links}=await client.query("SELECT * FROM billing_stripe_prices WHERE stripe_price_id=ANY($1::text[]) AND pricing_mode='test' AND stripe_account_id=$2",[items.map((i:any)=>i.price.id),accountId]);
      const base=links.find(l=>l.component==="base");
      if(!base||links.length!==items.length||links.some(l=>l.terms_key!==base.terms_key||l.interval!==base.interval))throw new Error("unrecognized_subscription_prices");
      const terms=await storedTerms(base.terms_key);
      if(terms.agreementId){
        const {rows:[agreement]}=await client.query("SELECT workspace_id FROM billing_pricing_agreements WHERE id=$1",[terms.agreementId]);
        if(agreement.workspace_id!==workspaceId)throw new Error("cross_workspace_pricing_contract");
      }
      let additionalSeats=0,additionalTenants=0;
      for(const item of items){
        const link=links.find(l=>l.stripe_price_id===item.price.id);
        if(link.component==="base"&&item.quantity!==1)throw new Error("invalid_base_quantity");
        if(link.component==="seat")additionalSeats=item.quantity;
        if(link.component==="tenant")additionalTenants=item.quantity;
      }
      const invoices:any[]=[];
      for await(const invoice of stripe.invoices.list({customer:row.stripe_customer_id,subscription:subscription.id,limit:100})){
        // Expand paginated line items before computing paid-through coverage.
        if(invoice.lines.has_more){const lines=[];for await(const line of stripe.invoices.listLineItems(invoice.id,{limit:100}))lines.push(line);invoice.lines.data=lines;}
        invoices.push(invoice);
      }
      const period=subscriptionPeriod(subscription);
      const paidThrough=paidCoverage(invoices,subscription.id,period.start,items);
      const terminal=["canceled","unpaid","incomplete_expired"].includes(subscription.status);
      // A failed pending update never alters actual subscription.items; old
      // purchased allowances remain until Stripe confirms the payment/change.
      await client.query(`UPDATE billing_workspace_subscriptions SET plan_id=$2,status=$3,stripe_subscription_id=$4,
        billing_interval=$5,price_version_id=$6,agreement_id=$7,contracted_pricing=$8,additional_seats=$9,additional_tenants=$10,
        current_period_start=$11,current_period_end=$12,paid_through=$13,stripe_verified_at=now(),cancel_at_period_end=$14,updated_at=now()
        WHERE workspace_id=$1`,[workspaceId,terms.planId,terminal&&subscription.status==="unpaid"?"past_due":subscription.status,subscription.id,
        base.interval,terms.versionId,terms.agreementId,JSON.stringify(terms.pricing),additionalSeats,additionalTenants,
        timestamp(period.start),timestamp(period.end),paidThrough,subscription.cancel_at_period_end]);
      if(["active","past_due","canceled"].includes(subscription.status)&&paidThrough){
        await client.query("UPDATE billing_checkout_intents SET state='completed' WHERE workspace_id=$1",[workspaceId]);
      }
      await billingAudit(client,null,"subscription.verified_provider_state",workspaceId,
        "Reconciled a signature-verified billing receipt against current Stripe test data.",null,
        {subscriptionId:subscription.id,status:subscription.status,additionalSeats,additionalTenants});
    }
    await client.query("UPDATE billing_provider_events SET processed_at=now(),last_error=NULL WHERE id=ANY($1::text[])",[receipts.map(r=>r.id)]);
    await client.query(`INSERT INTO billing_reconciliation(workspace_id,checked_at,attempts) VALUES($1,now(),0)
      ON CONFLICT(workspace_id) DO UPDATE SET checked_at=now(),last_error=NULL,attempts=0`,[workspaceId]);
    await client.query("COMMIT");
  }catch(error){
    await client.query("ROLLBACK");
    await pool.query(`INSERT INTO billing_reconciliation(workspace_id,checked_at,last_error,attempts) VALUES($1,now(),$2,1)
      ON CONFLICT(workspace_id) DO UPDATE SET checked_at=now(),last_error=$2,attempts=billing_reconciliation.attempts+1`,
      [workspaceId,error instanceof Error&&/^[a-z_]+$/.test(error.message)?error.message:"provider_reconciliation_failed"]);
    throw error;
  }finally{client.release();}
}
let running=false;
export async function reconcilePending(){
  if(running||!stripeRuntime.syncReady)return;
  running=true;
  try{
    const {rows:all}=await pool.query(`SELECT DISTINCT s.workspace_id FROM billing_workspace_subscriptions s
      JOIN billing_provider_events e ON e.customer_id=s.stripe_customer_id
      LEFT JOIN billing_reconciliation r ON r.workspace_id=s.workspace_id
      WHERE e.processed_at IS NULL AND (r.checked_at IS NULL OR r.checked_at<now()-interval '15 seconds') LIMIT 50`);
    for(const row of all){try{await reconcileWorkspace(row.workspace_id);}catch{/* persisted, safe retry on next tick */}}
    await pool.query(`UPDATE billing_provider_events e SET processed_at=now() WHERE processed_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM billing_workspace_subscriptions s WHERE s.stripe_customer_id=e.customer_id)`);
  }finally{running=false;}
}
export function startBillingReconciler(){
  const timer=setInterval(()=>void reconcilePending()
    .then(async()=>{if(stripeRuntime.syncReady)await (await import("./stripeContractLifecycle")).processAgreementExpirations();})
    .catch(()=>console.error("[Billing] Reconciliation queue unavailable.")),15000);
  timer.unref();
}
