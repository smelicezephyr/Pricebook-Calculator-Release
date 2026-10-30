/** Explicitly owner-approved test catalog expansion. No identity/role changes,
 * Checkout creation, customer changes, invoice payments, or production writes. */
import assert from "node:assert/strict";
import { pool } from "../server/db";
import { initializeRun, inventory, saveState, approvedPrices } from "./sandbox-acceptance";
import { initializeStripe, stripeRuntime } from "../server/stripeRuntime";
import { resolveTerms, quoteTotal, syncTerms } from "../server/stripeCatalog";
import { billingAudit, workspaceEntitlements } from "../server/billingState";
(async()=>{
  const {state,stripe}=await initializeRun();
  assert.equal(state.limits.products,11);assert.equal(state.limits.prices,22);
  const paid=[];
  // Do not change global prices before every original-price hosted scenario is paid.
  for(const id of [76,77,78,79,80,81,82]){
    const {rows:[row]}=await pool.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1",[id]);
    assert.ok(row?.stripe_subscription_id&&row?.stripe_verified_at,`Workspace${id} is not yet verified paid; no catalog changes allowed.`);
    const sub=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    assert.equal(sub.livemode,false);assert.equal(sub.status,"active");
    const invoice=await stripe.invoices.retrieve(typeof sub.latest_invoice==="string"?sub.latest_invoice:sub.latest_invoice!.id);
    assert.equal(invoice.status,"paid");
    paid.push({workspaceId:id,subscriptionId:sub.id,invoiceId:invoice.id,paidCents:invoice.amount_paid,
      items:sub.items.data.map(i=>({priceId:i.price.id,quantity:i.quantity,unitAmount:i.price.unit_amount}))});
  }
  const selection={planId:"business" as const,interval:"monthly" as const,additionalSeats:1,additionalTenants:1};
  const beforeTerms=await resolveTerms(82,"business");
  assert.equal(quoteTotal(beforeTerms,selection),2200);
  const before=paid.find(w=>w.workspaceId===82)!;
  assert.equal(before.paidCents,2200);
  await initializeStripe();assert.ok(stripeRuntime.syncReady);
  if(!state.versions.businessChanged){
    const pricing=structuredClone(approvedPrices.business);
    pricing.monthly.baseCents=2600;pricing.annual.baseCents=26000;
    const {rows:[version]}=await pool.query(`INSERT INTO billing_price_versions(plan_id,revision,state,pricing,pricing_mode)
      SELECT 'business',COALESCE(max(revision),0)+1,'draft',$1,'test' FROM billing_price_versions WHERE plan_id='business' RETURNING id`,[JSON.stringify(pricing)]);
    state.versions.businessChanged=version.id;await saveState(state);
  }
  const {rows:[version]}=await pool.query("SELECT * FROM billing_price_versions WHERE id=$1 AND pricing_mode='test'",[state.versions.businessChanged]);
  assert.equal(version.pricing.monthly.baseCents,2600);assert.equal(version.pricing.annual.baseCents,26000);
  const terms={key:`version:${version.id}`,planId:"business" as const,pricing:version.pricing,versionId:version.id,agreementId:null};
  await inventory(state,stripe);
  // Existing synchronizer: three products and six immutable prices. Idempotent on retry.
  await syncTerms(terms);
  await pool.query("UPDATE billing_price_versions SET state='approved',effective_at=now() WHERE id=$1",[version.id]);
  await billingAudit(pool,null,"sandbox.owner_approved_global_price_change",null,
    "Explicit user approval:11 test products/22 test prices;Business26/month260/year;not production pricing;no Super Admin impersonation.",null,
    {fixtureTag:state.tag,versionId:version.id});
  const afterTerms=await resolveTerms(82,"business"),globalTerms=await resolveTerms(77,"business");
  assert.equal(afterTerms.key,beforeTerms.key);
  assert.equal(quoteTotal(afterTerms,selection),2200);
  assert.equal(quoteTotal(globalTerms,selection),3300);
  const sub=await stripe.subscriptions.retrieve(before.subscriptionId);
  const invoice=await stripe.invoices.retrieve(before.invoiceId);
  assert.equal(sub.status,"active");assert.equal(invoice.status,"paid");assert.equal(invoice.amount_paid,2200);
  assert.deepEqual(sub.items.data.map(i=>({priceId:i.price.id,quantity:i.quantity,unitAmount:i.price.unit_amount})),before.items);
  const entitlement=await workspaceEntitlements(82);
  assert.equal(entitlement.hasAccess,true);assert.equal(entitlement.seatLimit,4);assert.equal(entitlement.tenantLimit,3);
  state.globalIsolation={versionId:version.id,globalMonthlyCents:3300,globalBaseMonthlyCents:2600,
    globalBaseAnnualCents:26000,negotiatedMonthlyCents:2200,agreementKey:afterTerms.key,
    subscriptionId:sub.id,invoiceId:invoice.id,actualPaidCents:invoice.amount_paid,
    unchangedSubscriptionItems:true,entitlement,method:"Owner-approved sandbox catalog maintenance; not authenticated Super Admin UI acceptance."};
  await inventory(state,stripe);await saveState(state);
  console.log(JSON.stringify({result:"PASS — actual Stripe service integration",...state.globalIsolation,counts:state.inventory},null,2));
  await pool.end();
})().catch(async(error)=>{console.error(error.message);await pool.end();process.exitCode=1;});
