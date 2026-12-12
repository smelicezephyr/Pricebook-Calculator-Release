import { pool } from "./db";
import { getStripeTestContext } from "./stripeClient";
import { pricingMode,assertPricingMode,catalogScope } from "./billingEnvironment";
import { stripeRuntime } from "./stripeRuntime";
import { priceDefinitionSchema, pricingErrors, planIdSchema, isPlanWithUnlimitedSeats, type PlanId, type PriceDefinition } from "@shared/billing";
export const projectId=process.env.REPL_ID??"pricebook-calculator";
// Verified against Stripe's Tax Codes API: hosted software for commercial use.
// Required by the connected account's Managed Payments configuration.
export const BILLING_PRODUCT_TAX_CODE="txcd_10103001";
export type Selection={planId:PlanId;interval:"monthly"|"annual";additionalSeats:number;additionalTenants:number};
export type Terms={key:string;planId:Selection["planId"];pricing:PriceDefinition;versionId:number|null;agreementId:number|null;fixture?:boolean};
export async function resolveTerms(workspaceId:number,planId:string):Promise<Terms>{
  const {rows:[agreement]}=await pool.query(`SELECT * FROM billing_pricing_agreements WHERE workspace_id=$1 AND plan_id=$2
    AND pricing_mode=$3 AND kind='custom' AND state='authorized' AND starts_at<=now() AND (expires_at IS NULL OR expires_at>now()) ORDER BY id DESC LIMIT 1`,[workspaceId,planId,pricingMode()]);
  if(agreement)return {key:`agreement:${agreement.id}`,planId:planIdSchema.parse(planId),pricing:effectiveAgreement(agreement),versionId:null,agreementId:agreement.id,
    fixture:agreement.reason?.startsWith("AUTOMATED BILLING TEST FIXTURE")};
  const {rows:[v]}=await pool.query(`SELECT v.* FROM billing_price_versions v JOIN billing_plans p ON p.id=v.plan_id
    WHERE p.id=$1 AND v.pricing_mode=$2 AND p.available AND v.state IN ('approved','scheduled') AND v.effective_at<=now() ORDER BY revision DESC LIMIT 1`,[planId,pricingMode()]);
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
   const {rows:[source]}=terms.versionId
     ?await pool.query("SELECT pricing_mode FROM billing_price_versions WHERE id=$1",[terms.versionId])
     :await pool.query("SELECT pricing_mode FROM billing_pricing_agreements WHERE id=$1",[terms.agreementId]);
   assertPricingMode(source?.pricing_mode);
  const errors=pricingErrors(terms.planId,terms.pricing);if(errors.length)throw new Error(errors.join(" "));
   const {stripe,accountId}=await getStripeTestContext(),scope=catalogScope(accountId);
  const client=await pool.connect();
  try{
    await client.query("BEGIN");await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`stripe-catalog:${scope}:${terms.key}`]);
    const intervals: ("monthly" | "annual")[] = terms.planId === "consultant_partner" ? ["monthly"] : ["monthly", "annual"];
    for(const interval of intervals)for(const component of ["base","seat","tenant"] as const){
      if((terms.planId==="individual"||isPlanWithUnlimitedSeats(terms.planId))&&component==="seat")continue;
      if((terms.planId==="starter"||terms.planId==="growth")&&component!=="base")continue;
      if((await client.query("SELECT id FROM billing_stripe_prices WHERE terms_key=$1 AND interval=$2 AND component=$3 AND pricing_mode='test' AND stripe_account_id=$4",[terms.key,interval,component,accountId])).rowCount)continue;
      const rate=terms.pricing[interval][`${component}Cents`];
      if(rate===null)throw new Error("Configure all required prices before synchronization.");
      const metadata={project_id:projectId,terms_key:terms.key,component,plan_id:terms.planId,test_fixture:"true",pricing_mode:"test",stripe_account_id:accountId};
      const product=await stripe.products.create({name:`SANDBOX ONLY — Pricebook Calc ${terms.planId} ${component} (${terms.key})`,tax_code:BILLING_PRODUCT_TAX_CODE,metadata},
        {idempotencyKey:`${projectId}:${scope}:${terms.key}:${component}:product`});
      const price=await stripe.prices.create({product:product.id,currency:"usd",unit_amount:rate,tax_behavior:"exclusive",
        recurring:{interval:interval==="monthly"?"month":"year"},metadata},
        {idempotencyKey:`${projectId}:${scope}:${terms.key}:${interval}:${component}:price`});
      if(price.livemode)throw new Error("Live prices are forbidden.");
      await client.query("INSERT INTO billing_stripe_prices(terms_key,interval,component,stripe_price_id,pricing_mode,stripe_account_id) VALUES($1,$2,$3,$4,'test',$5)",[terms.key,interval,component,price.id,accountId]);
    }
    if(terms.versionId)await client.query("UPDATE billing_price_versions SET sync_status='synced' WHERE id=$1",[terms.versionId]);
    await client.query("COMMIT");
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
export async function stripeLineItems(terms:Terms,selection:Selection){
  quoteTotal(terms,selection);await syncTerms(terms);
   const {accountId}=await getStripeTestContext();
   const {rows}=await pool.query("SELECT component,stripe_price_id FROM billing_stripe_prices WHERE terms_key=$1 AND interval=$2 AND pricing_mode='test' AND stripe_account_id=$3",[terms.key,selection.interval,accountId]);
   const expected=1+(selection.additionalSeats>0?1:0)+(selection.additionalTenants>0?1:0);
   if(rows.filter(r=>r.component==="base"||r.component==="seat"&&selection.additionalSeats>0||r.component==="tenant"&&selection.additionalTenants>0).length!==expected)
     throw new Error("Unrecognized sandbox price mapping. Review the current account's catalog.");
  return rows.flatMap(r=>{
    const quantity=r.component==="base"?1:r.component==="seat"?selection.additionalSeats:selection.additionalTenants;
    return quantity?[{price:r.stripe_price_id,quantity}]:[];
  });
}
