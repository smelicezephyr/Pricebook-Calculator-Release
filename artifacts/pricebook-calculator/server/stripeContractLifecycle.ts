import {pool} from "./db";
import {getUncachableStripeClient} from "./stripeClient";
import {stripeLineItems,projectId} from "./stripeCatalog";
import {storedTerms,providerId,subscriptionPeriod} from "./stripeFulfillment";
import {checkCapacity} from "./stripeBillingService";
import {billingAudit} from "./billingState";

/** Expiration instructions were explicitly accepted with the agreement.
 * Never replace already-paid prices mid-period or guess a replacement rate. */
export async function processAgreementExpirations(){
  const {rows}=await pool.query(`SELECT s.*,a.return_price_version_id,a.id expiring_agreement
    FROM billing_workspace_subscriptions s JOIN billing_pricing_agreements a ON a.id=s.agreement_id
    WHERE a.kind='custom' AND a.expires_at<=now() AND s.stripe_subscription_id IS NOT NULL
    AND a.pricing_mode='test' AND s.stripe_mode='test'
    AND NOT EXISTS(SELECT 1 FROM billing_operations o WHERE o.id='expiry:'||a.id||':'||s.stripe_subscription_id) LIMIT 20`);
  for(const row of rows){
    const id=`expiry:${row.expiring_agreement}:${row.stripe_subscription_id}`;
    await pool.query(`INSERT INTO billing_operations(id,workspace_id,kind,selection,state) VALUES($1,$2,'agreement_expiration',$3,'creating') ON CONFLICT DO NOTHING`,
      [id,row.workspace_id,JSON.stringify({agreementId:row.expiring_agreement})]);
    try{
      const stripe=await getUncachableStripeClient();
      const sub:any=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
      if(sub.livemode||sub.metadata?.project_id!==projectId||sub.metadata?.workspace_id!==String(row.workspace_id))throw new Error("contract_association_failed");
      if(["canceled","incomplete_expired"].includes(sub.status)){
        await pool.query("UPDATE billing_operations SET state='completed' WHERE id=$1",[id]);continue;
      }
      if(!row.return_price_version_id){
        await stripe.subscriptions.update(sub.id,{cancel_at_period_end:true},{idempotencyKey:`${projectId}:${id}:stop-renewal`});
      }else{
        const terms=await storedTerms(`version:${row.return_price_version_id}`);
        const selection={planId:terms.planId,interval:row.billing_interval,additionalSeats:row.additional_seats,additionalTenants:row.additional_tenants};
        await checkCapacity(row.workspace_id,selection,terms);
        const items=await stripeLineItems(terms,selection);
        let schedule:any;
        if(sub.schedule){
          schedule=await stripe.subscriptionSchedules.retrieve(providerId(sub.schedule)!);
          if(schedule.metadata?.agreement_id!==String(row.expiring_agreement))throw new Error("existing_schedule_requires_review");
        }else schedule=await stripe.subscriptionSchedules.create({from_subscription:sub.id},
          {idempotencyKey:`${projectId}:${id}:schedule`});
        await stripe.subscriptionSchedules.update(schedule.id,{
          metadata:{project_id:projectId,agreement_id:String(row.expiring_agreement)},end_behavior:"release",
          phases:[
            {start_date:schedule.current_phase.start_date,end_date:subscriptionPeriod(sub).end,
              items:sub.items.data.map((i:any)=>({price:i.price.id,quantity:i.quantity})),proration_behavior:"none"},
            {start_date:subscriptionPeriod(sub).end,items,iterations:1,proration_behavior:"none"},
          ],
        } as any,{idempotencyKey:`${projectId}:${id}:accepted-return-pricing`});
      }
      await pool.query("UPDATE billing_operations SET state='completed' WHERE id=$1",[id]);
      await billingAudit(pool,null,"pricing.authorized_agreement_expiration_scheduled",row.workspace_id,
        "Previously confirmed agreement expired. Preserve the paid period; apply its accepted return prices at renewal or stop renewal when no return prices were authorized.",
        {agreementId:row.expiring_agreement},{returnPriceVersionId:row.return_price_version_id});
    }catch{
      await pool.query("UPDATE billing_operations SET state='needs_review' WHERE id=$1",[id]);
      await pool.query(`INSERT INTO billing_reconciliation(workspace_id,checked_at,last_error,attempts) VALUES($1,now(),'agreement_expiration_requires_review',1)
        ON CONFLICT(workspace_id) DO UPDATE SET checked_at=now(),last_error='agreement_expiration_requires_review',attempts=billing_reconciliation.attempts+1`,[row.workspace_id]);
    }
  }
}
