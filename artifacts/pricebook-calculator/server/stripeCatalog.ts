import { pool } from "./db";
import { getUncachableStripeClient } from "./stripeClient";
import { stripeRuntime } from "./stripeRuntime";
import { priceDefinitionSchema,pricingErrors,planIdSchema,type PriceDefinition } from "@shared/billing";
export const projectId=process.env.REPL_ID??"pricebook-calculator";
// Verified against Stripe's Tax Codes API: hosted software for commercial use.
// Required by the connected account's Managed Payments configuration.
export const BILLING_PRODUCT_TAX_CODE="txcd_10103001";
export type Selection={planId:"individual"|"business"|"enterprise";interval:"monthly"|"annual";additionalSeats:number;additionalTenants:number};
export type Terms={key:string;planId:Selection["planId"];pricing:PriceDefinition;versionId:number|null;agreementId:number|null;fixture?:boolean};
export async function resolveTerms(workspaceId:number,planId:string):Promise<Terms>{
  const {rows:[agreement]}=await pool.query(`SELECT * FROM billing_pricing_agreements WHERE workspace_id=$1 AND plan_id=$2
    AND kind='custom' AND state='authorized' AND starts_at<=now() AND (expires_at IS NULL OR expires_at>now()) ORDER BY id DESC LIMIT 1`,[workspaceId,planId]);
  if(agreement)return {key:`agreement:${agreement.id}`,planId:planIdSchema.parse(planId),pricing:effectiveAgreement(agreement),versionId:null,agreementId:agreement.id,
    fixture:agreement.reason?.startsWith("AUTOMATED BILLING TEST FIXTURE")};
  const {rows:[v]}=await pool.query(`SELECT v.* FROM billing_price_versions v JOIN billing_plans p ON p.id=v.plan_id
    WHERE p.id=$1 AND p.available AND v.state IN ('approved','scheduled') AND v.effective_at<=now() ORDER BY revision DESC LIMIT 1`,[planId]);
  if(!v)throw new Error("No currently available, approved pricing exists for that plan.");
  return {key:`version:${v.id}`,planId:planIdSchema.parse(planId),pricing:priceDefinitionSchema.parse(v.pricing),versionId:v.id,agreementId:null};
}
export function effectiveAgreement(a:any):PriceDefinition{
  const p=structuredClone(priceDefinitionSchema.parse(a.pricing));
  for(const interval of ["monthly","annual"] as const){
    const amount=p[interval].baseCents;
    if(amount!==null)p[interval].baseCents=Math.max(0,Math.round(amount*(10000-(a.percent_discount_bps??0))/10000)-(a.fixed_discount_cents??0));
  }return p;
}
export function quoteTotal(terms:Terms,selection:Selection){
  if(selection.planId==="individual"&&selection.additionalSeats!==0)throw new Error("Individual plans cannot purchase additional user seats.");
  const errors=pricingErrors(terms.planId,terms.pricing);
  if(errors.length)throw new Error(errors.join(" "));
  const rates=terms.pricing[selection.interval];
  const total=rates.baseCents!+selection.additionalSeats*(rates.seatCents??0)+selection.additionalTenants*rates.tenantCents!;
  if(!Number.isSafeInteger(total)||total<=0)throw new Error("A paid subscription must have an explicitly configured positive total.");
  return total;
}
export async function syncTerms(terms:Terms){
  if(!stripeRuntime.syncReady)throw new Error("Stripe test synchronization is not ready.");
  const errors=pricingErrors(terms.planId,terms.pricing);if(errors.length)throw new Error(errors.join(" "));
  const stripe=await getUncachableStripeClient();
  const client=await pool.connect();
  try{
    await client.query("BEGIN");await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`stripe-catalog:${terms.key}`]);
    for(const interval of ["monthly","annual"] as const)for(const component of ["base","seat","tenant"] as const){
      if(terms.planId==="individual"&&component==="seat")continue;
      if((await client.query("SELECT id FROM billing_stripe_prices WHERE terms_key=$1 AND interval=$2 AND component=$3",[terms.key,interval,component])).rowCount)continue;
      const rate=terms.pricing[interval][`${component}Cents`];
      if(rate===null)throw new Error("Configure all required prices before synchronization.");
      const metadata={project_id:projectId,terms_key:terms.key,component,plan_id:terms.planId,test_fixture:terms.fixture?"true":"false"};
      const product=await stripe.products.create({name:`${terms.fixture?"TEST FIXTURE — ":""}Pricebook Calc ${terms.planId} ${component} (${terms.key})`,tax_code:BILLING_PRODUCT_TAX_CODE,metadata},
        {idempotencyKey:`${projectId}:${terms.key}:${component}:product`});
      const price=await stripe.prices.create({product:product.id,currency:"usd",unit_amount:rate,tax_behavior:"exclusive",
        recurring:{interval:interval==="monthly"?"month":"year"},metadata},
        {idempotencyKey:`${projectId}:${terms.key}:${interval}:${component}:price`});
      if(price.livemode)throw new Error("Live prices are forbidden.");
      await client.query("INSERT INTO billing_stripe_prices(terms_key,interval,component,stripe_price_id) VALUES($1,$2,$3,$4)",[terms.key,interval,component,price.id]);
    }
    if(terms.versionId)await client.query("UPDATE billing_price_versions SET sync_status='synced' WHERE id=$1",[terms.versionId]);
    await client.query("COMMIT");
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
export async function stripeLineItems(terms:Terms,selection:Selection){
  quoteTotal(terms,selection);await syncTerms(terms);
  const {rows}=await pool.query("SELECT component,stripe_price_id FROM billing_stripe_prices WHERE terms_key=$1 AND interval=$2",[terms.key,selection.interval]);
  return rows.flatMap(r=>{
    const quantity=r.component==="base"?1:r.component==="seat"?selection.additionalSeats:selection.additionalTenants;
    return quantity?[{price:r.stripe_price_id,quantity}]:[];
  });
}
