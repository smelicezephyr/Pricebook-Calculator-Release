import {randomUUID} from "node:crypto";
import {pool} from "./db";
import {billingAudit, evaluateDowngradeGovernanceConflicts} from "./billingState";
import {isPlanWithUnlimitedSeats, type PlanId} from "@shared/billing";
import {getUncachableStripeClient} from "./stripeClient";
import {stripeRuntime} from "./stripeRuntime";
import {resolveTerms,quoteTotal,stripeLineItems,projectId,type Selection,type Terms} from "./stripeCatalog";
import {storedTerms,reconcileWorkspace,providerId,timestamp} from "./stripeFulfillment";
import type {BillingQuote,ProviderBilling} from "@shared/stripeBilling";
import {customerCheckoutAllowed,fixtureMetadata} from "./sandboxBilling";

export class BillingActionError extends Error{constructor(message:string,public status=409){super(message);}}
export function billingOrigin(){
  const host=process.env.REPLIT_DOMAINS?.split(",")[0]??process.env.REPLIT_DEV_DOMAIN;
  if(!host)throw new BillingActionError("Development billing return URL is unavailable.",503);
  return `https://${host}`;
}
export async function checkCapacity(workspaceId:number,selection:Selection,terms:Terms){
  const {rows:[usage]}=await pool.query(`SELECT
    (SELECT count(DISTINCT user_id)::int FROM (SELECT user_id FROM workspace_memberships WHERE workspace_id=$1
      UNION SELECT owner_user_id FROM workspaces WHERE id=$1) m) seats,
    (SELECT count(DISTINCT tenant_id)::int FROM tenants WHERE workspace_id=$1) tenants`,[workspaceId]);
  if(!isPlanWithUnlimitedSeats(selection.planId) && usage.seats>terms.pricing.includedSeats!+selection.additionalSeats)throw new BillingActionError("Remove excess workspace memberships before reducing licensed seats.");
  if(usage.tenants>terms.pricing.includedTenants!+selection.additionalTenants)throw new BillingActionError("Remove excess tenant connections before reducing licensed tenants. No data has been deleted.");
  const conflicts = await evaluateDowngradeGovernanceConflicts(workspaceId, selection.planId);
  if (conflicts.length > 0) {
    throw new BillingActionError(
      `Plan change paused to protect existing financial governance controls: ${conflicts.map((c) => `${c.control} (${c.detail})`).join("; ")}. ${conflicts[0].resolution}`,
    );
  }
}
export async function termsForSelection(workspaceId:number,selection:Selection,applyLatest=false){
  const {rows:[current]}=await pool.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1",[workspaceId]);
  if(current?.stripe_subscription_id&&current.plan_id===selection.planId&&!applyLatest){
    const key=current.agreement_id?`agreement:${current.agreement_id}`:current.price_version_id?`version:${current.price_version_id}`:null;
    if(!key)throw new BillingActionError("Existing billing contract requires administrator review.");
    return storedTerms(key);
  }
  const terms=await resolveTerms(workspaceId,selection.planId);
  if(applyLatest&&current?.agreement_id&&terms.agreementId!==current.agreement_id){
    const {rows:[lock]}=await pool.query("SELECT indefinite_price_lock,price_lock_until FROM billing_pricing_agreements WHERE id=$1",[current.agreement_id]);
    if(lock?.indefinite_price_lock||(lock?.price_lock_until&&new Date(lock.price_lock_until).getTime()>Date.now()))
      throw new BillingActionError("This workspace has an active price lock. Its existing contract cannot be repriced.");
  }return terms;
}
async function currentProviderSubscription(workspaceId:number){
  const {rows:[row]}=await pool.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1",[workspaceId]);
  if(!row)throw new BillingActionError("Workspace billing configuration is missing.");
  if(["complimentary","enterprise_provisioned"].includes(row.status))throw new BillingActionError("An administrator must end the explicitly authorized access agreement before switching to paid Stripe billing.");
  const stripe=await getUncachableStripeClient();
  if(row.stripe_subscription_id){
    const sub=await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    if(sub.livemode||sub.metadata.project_id!==projectId||sub.metadata.workspace_id!==String(workspaceId)||
       providerId(sub.customer)!==row.stripe_customer_id)throw new BillingActionError("Workspace billing association failed verification.",403);
    return {row,stripe,subscription:["canceled","incomplete_expired"].includes(sub.status)?null:sub};
  }return {row,stripe,subscription:null};
}
export async function prepareQuote(workspaceId:number,actorId:number,selection:Selection,applyLatest=false):Promise<BillingQuote>{
  if(!stripeRuntime.syncReady||!stripeRuntime.webhookReady)throw new BillingActionError("Stripe test webhooks and synchronization must be ready before Checkout.",503);
  const {rows:[workspace]}=await pool.query("SELECT status FROM workspaces WHERE id=$1",[workspaceId]);
  if(workspace?.status!=="active")throw new BillingActionError("Billing changes cannot be started for a suspended workspace.");
  const terms=await termsForSelection(workspaceId,selection,applyLatest);
  const total=quoteTotal(terms,selection);
  await checkCapacity(workspaceId,selection,terms);
  const lines=await stripeLineItems(terms,selection);
  const {row,stripe,subscription}=await currentProviderSubscription(workspaceId);
  if(subscription?.pending_update)throw new BillingActionError("Resolve the existing pending payment before starting another subscription change.");
  if(subscription?.schedule)throw new BillingActionError("This subscription has a scheduled contract transition. Review that transition with the administrator before making another billing change.");
  const prorationDate=Math.floor(Date.now()/1000);
  let amountDue=total;
  let items:any[]=lines;
  const noChange=!!subscription&&subscription.items.data.length===lines.length&&
    subscription.items.data.every(item=>lines.some(line=>line.price===item.price.id&&line.quantity===(item.quantity??1)));
  if(noChange)amountDue=0;
  if(subscription&&!noChange){
    items=subscription.items.data.map(i=>({id:i.id,deleted:true})).concat(lines as any);
    const preview:any=await stripe.invoices.createPreview({
      customer:row.stripe_customer_id,subscription:subscription.id,
      subscription_details:{items,proration_behavior:"always_invoice",proration_date:prorationDate},
    });
    amountDue=preview.amount_due;
    if(!Number.isSafeInteger(amountDue))throw new BillingActionError("Stripe did not return a valid invoice preview.",502);
  }
  const operationId=randomUUID(),mode=subscription?"change":"checkout";
  const saved={actorId,selection,terms,lines,items,prorationDate,subscriptionId:subscription?.id??null,
    noChange,
    subscriptionFingerprint:subscription?JSON.stringify(subscription.items.data.map(i=>[i.id,i.price.id,i.quantity])):null,
    recurringTotalCents:total,amountDueCents:amountDue};
  await pool.query("INSERT INTO billing_operations(id,workspace_id,kind,selection) VALUES($1,$2,$3,$4)",[operationId,workspaceId,mode,JSON.stringify(saved)]);
  return {operationId,mode,selection,recurringTotalCents:total,amountDueCents:amountDue,currency:"USD",termsKey:terms.key,
    expiresAt:new Date(Date.now()+10*60000).toISOString(),message:mode==="checkout"?
      "These are configured pre-tax subtotals. Stripe test Checkout determines any applicable billing tax and shows the final total before payment. Access requires a signature-verified billing event.":
      noChange?"This selection already matches the current subscription. No charge or Stripe update will be made.":
      "Review the actual Stripe invoice preview. New allowances apply only after verified payment; failed pending updates preserve the existing contract."};
}
export async function confirmQuote(workspaceId:number,actorId:number,operationId:string,adminReason?:string){
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const {rows:[op]}=await client.query("SELECT * FROM billing_operations WHERE id=$1 AND workspace_id=$2 FOR UPDATE",[operationId,workspaceId]);
    if(!op||op.selection.actorId!==actorId)throw new BillingActionError("Billing review does not belong to this account and workspace.",403);
    if(new Date(op.created_at).getTime()<Date.now()-10*60000)throw new BillingActionError("The invoice review expired. Request a fresh quote.");
    const {rows:[current]}=await client.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1 FOR UPDATE",[workspaceId]);
    const saved=op.selection;
    await checkCapacity(workspaceId,saved.selection,saved.terms);
    const {stripe,subscription}=await currentProviderSubscription(workspaceId);
    if(op.kind==="change"){
      if(op.state==="submitted"){
        await client.query("COMMIT");
        return {awaitingVerification:true,message:"This confirmed change was already submitted. Wait for verified Stripe billing events."};
      }
      if(subscription?.pending_update)throw new BillingActionError("Resolve the existing pending payment before applying another change.");
      if(!subscription||subscription.id!==saved.subscriptionId)throw new BillingActionError("The subscription changed. Request a fresh invoice preview.");
      const fingerprint=JSON.stringify(subscription.items.data.map(i=>[i.id,i.price.id,i.quantity]));
      if(fingerprint!==saved.subscriptionFingerprint)throw new BillingActionError("Subscription items changed since review. Request a new quote.");
      if(saved.noChange){
        await client.query("UPDATE billing_operations SET state='submitted' WHERE id=$1",[op.id]);
        await client.query("COMMIT");
        return {awaitingVerification:false,noChange:true,message:"The existing subscription is unchanged. No new charge or invoice was created."};
      }
      if(op.state==="preview"){
        const preview=await stripe.invoices.createPreview({customer:current.stripe_customer_id,subscription:subscription.id,
          subscription_details:{items:saved.items,proration_behavior:"always_invoice",proration_date:saved.prorationDate}});
        if(preview.amount_due!==saved.amountDueCents)throw new BillingActionError("The billing invoice changed after your preview. Review a new quote before confirming.");
        await stripe.subscriptions.update(subscription.id,{
          items:saved.items,payment_behavior:"pending_if_incomplete",proration_behavior:"always_invoice",
          proration_date:saved.prorationDate,
        },{idempotencyKey:`${projectId}:change:${op.id}`});
        await client.query("UPDATE billing_operations SET state='submitted' WHERE id=$1",[op.id]);
        await billingAudit(client,actorId,"subscription.change_confirmed",workspaceId,adminReason??"Workspace owner explicitly confirmed the Stripe invoice preview.",
          {subscriptionId:subscription.id},{selection:saved.selection,termsKey:saved.terms.key,amountDueCents:saved.amountDueCents});
      }
      await client.query("COMMIT");
      return {awaitingVerification:true,message:"Subscription change submitted. Verified Stripe billing events—not this response—control access and allowances."};
    }
    if(subscription)throw new BillingActionError("This workspace already has a subscription. Request a change preview instead.");
    let customerId=current.stripe_customer_id;
    if(!customerId){
      const {rows:[workspace]}=await client.query("SELECT w.name,u.email FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE w.id=$1",[workspaceId]);
      const customer=await stripe.customers.create({name:workspace.name,email:workspace.email,metadata:{project_id:projectId,workspace_id:String(workspaceId),...await fixtureMetadata(workspaceId)}},
        {idempotencyKey:`${projectId}:workspace:${workspaceId}:customer`});
      customerId=customer.id;
      await client.query("UPDATE billing_workspace_subscriptions SET stripe_customer_id=$2 WHERE workspace_id=$1",[workspaceId,customerId]);
    }
    // Stripe-side check additionally protects against an already-completed
    // Checkout whose webhook has not yet reached this application.
    for await(const sub of stripe.subscriptions.list({customer:customerId,status:"all",limit:100})){
      if(!["canceled","incomplete_expired"].includes(sub.status))throw new BillingActionError("A subscription already exists for this workspace. Wait for verified synchronization.");
    }
    let {rows:[intent]}=await client.query("SELECT * FROM billing_checkout_intents WHERE workspace_id=$1 FOR UPDATE",[workspaceId]);
    if(intent&&["creating","open"].includes(intent.state)){
      if(JSON.stringify(intent.selection.lines)!==JSON.stringify(saved.lines))throw new BillingActionError("Another Checkout is pending. Expire it before changing this selection.");
    }else{
      const intentId=randomUUID();
      const {rows:[newIntent]}=await client.query(`INSERT INTO billing_checkout_intents(workspace_id,intent_id,selection)
        VALUES($1,$2,$3) ON CONFLICT(workspace_id) DO UPDATE SET intent_id=$2,selection=$3,state='creating',session_id=NULL,created_at=now() RETURNING *`,
        [workspaceId,intentId,JSON.stringify(saved)]);
      intent=newIntent;
    }
    // Commit the stable provider idempotency identity BEFORE the network write.
    // A crash/lost response must never generate a second Checkout identity.
    await client.query("COMMIT");
    const session=await stripe.checkout.sessions.create({mode:"subscription",customer:customerId,line_items:intent.selection.lines,
      client_reference_id:String(workspaceId),metadata:{project_id:projectId,workspace_id:String(workspaceId),intent_id:intent.intent_id,...await fixtureMetadata(workspaceId)},
      subscription_data:{description:`SANDBOX ONLY — Pricebook Calc workspace ${workspaceId}`,metadata:{project_id:projectId,workspace_id:String(workspaceId),...await fixtureMetadata(workspaceId)}},
      // The workspace in the return address only tells the page what the checkout was for; it grants nothing.
      success_url:`${billingOrigin()}/subscription?checkout=returned&workspace=${workspaceId}`,cancel_url:`${billingOrigin()}/subscription?checkout=canceled&workspace=${workspaceId}`,
      expires_at:Math.floor(new Date(intent.created_at).getTime()/1000)+3600,
    },{idempotencyKey:`${projectId}:checkout:${intent.intent_id}`});
    if(session.livemode||!session.url)throw new BillingActionError("A valid test Checkout URL was not returned.",502);
    await client.query("UPDATE billing_checkout_intents SET session_id=$2,state='open' WHERE workspace_id=$1 AND intent_id=$3",[workspaceId,session.id,intent.intent_id]);
    await client.query("UPDATE billing_operations SET state='submitted' WHERE id=$1",[op.id]);
    await billingAudit(client,actorId,"subscription.checkout_created",workspaceId,adminReason??"Workspace owner confirmed separately billed test Checkout.",
      null,{sessionId:session.id,selection:saved.selection,termsKey:saved.terms.key});
    return {url:session.url,message:"Stripe test Checkout is ready. Access is not activated by its return URL."};
  }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
export async function expireWorkspaceCheckout(workspaceId:number){
  const {rows:[intent]}=await pool.query("SELECT * FROM billing_checkout_intents WHERE workspace_id=$1",[workspaceId]);
  if(intent?.state==="creating"&&!intent.session_id){
    const {rows:[row]}=await pool.query("SELECT stripe_customer_id FROM billing_workspace_subscriptions WHERE workspace_id=$1",[workspaceId]);
    const stripe=await getUncachableStripeClient();
    let found:any=null;
    if(row?.stripe_customer_id)for await(const session of stripe.checkout.sessions.list({customer:row.stripe_customer_id,limit:100})){
      if(session.metadata?.intent_id===intent.intent_id){found=session;break;}
    }
    if(found){intent.session_id=found.id;intent.state="open";}
    else if(new Date(intent.created_at).getTime()<Date.now()-30*60000){
      await pool.query("UPDATE billing_checkout_intents SET state='expired' WHERE workspace_id=$1 AND intent_id=$2",[workspaceId,intent.intent_id]);return;
    }else throw new BillingActionError("Checkout creation is pending or being retried. Retry the original selection; its stable identity prevents duplicates.");
  }
  if(intent?.session_id&&intent.state==="open"){
    const stripe=await getUncachableStripeClient(),session=await stripe.checkout.sessions.retrieve(intent.session_id);
    if(session.status==="complete")throw new BillingActionError("Checkout completed; wait for verified subscription synchronization.");
    if(session.status==="open")await stripe.checkout.sessions.expire(session.id,{},{idempotencyKey:`${projectId}:expire:${intent.intent_id}`});
    await pool.query("UPDATE billing_checkout_intents SET state='expired' WHERE workspace_id=$1 AND intent_id=$2",[workspaceId,intent.intent_id]);
  }
}
export async function changeCancellation(workspaceId:number,actorId:number,cancel:boolean){
  const {stripe,subscription,row}=await currentProviderSubscription(workspaceId);
  if(!subscription)throw new BillingActionError("No active Stripe subscription exists.");
  if(!cancel&&row.agreement_id){
    const {rows:[a]}=await pool.query("SELECT expires_at FROM billing_pricing_agreements WHERE id=$1",[row.agreement_id]);
    if(a?.expires_at&&new Date(a.expires_at).getTime()<=Date.now())throw new BillingActionError("Accept a new pricing agreement before renewing an expired contract.");
  }
  if(cancel&&subscription.schedule)await stripe.subscriptionSchedules.release(providerId(subscription.schedule)!);
  await stripe.subscriptions.update(subscription.id,{cancel_at_period_end:cancel},
    {idempotencyKey:`${projectId}:cancel:${subscription.id}:${randomUUID()}`});
  await billingAudit(pool,actorId,cancel?"subscription.cancel_at_period_end":"subscription.cancellation_reversed",workspaceId,
    "Workspace owner explicitly changed renewal instructions.",null,{cancelAtPeriodEnd:cancel});
  return {message:cancel?"Cancellation requested for the end of the paid period. Existing paid access is preserved.":"Renewal restored. Verified Stripe events will refresh this workspace's status."};
}
export async function portal(workspaceId:number){
  const {row,stripe}=await currentProviderSubscription(workspaceId);
  if(!row.stripe_customer_id)throw new BillingActionError("No Stripe billing customer exists for this workspace.");
  const configurations=await stripe.billingPortal.configurations.list({active:true,limit:100});
  let configuration=configurations.data.find(c=>c.metadata?.project_id===projectId);
  if(!configuration)configuration=await stripe.billingPortal.configurations.create({
    metadata:{project_id:projectId},business_profile:{headline:"Pricebook Calc workspace billing"},
    features:{payment_method_update:{enabled:true},invoice_history:{enabled:true},
      subscription_cancel:{enabled:false},subscription_update:{enabled:false}},
  },{idempotencyKey:`${projectId}:guarded-payment-portal`});
  // Never expose unrestricted portal plan/quantity changes around capacity checks.
  if(configuration.features.subscription_update.enabled||configuration.features.subscription_cancel.enabled)throw new BillingActionError("Portal configuration requires security review.");
  const session=await stripe.billingPortal.sessions.create({customer:row.stripe_customer_id,configuration:configuration.id,
    return_url:`${billingOrigin()}/subscription`});
  return {url:session.url};
}
export async function providerBilling(workspaceId:number):Promise<ProviderBilling>{
  const checkoutAllowed=await customerCheckoutAllowed(workspaceId);
  const plans=[];
  const planLabels: Record<PlanId, string> = {
    starter: "Starter",
    growth: "Growth",
    pro: "Multi-Location / Pro",
    enterprise: "Enterprise / PE",
    consultant_partner: "Consultant Partner",
    individual: "Individual (Legacy)",
    business: "Business (Legacy)",
  };
  for(const planId of ["starter","growth","pro","consultant_partner","individual","business"] as const){try{const terms=await resolveTerms(workspaceId,planId);quoteTotal(terms,{planId,interval:"monthly",additionalSeats:0,additionalTenants:0});
    plans.push({planId,label:planLabels[planId],pricing:terms.pricing,termsKey:terms.key});}catch{/* unconfigured plans are not published offers */}}
  const {rows:[row]}=await pool.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1",[workspaceId]);
  const {rows:[intent]}=await pool.query("SELECT state FROM billing_checkout_intents WHERE workspace_id=$1",[workspaceId]);
  const {rows:[reconciliation]}=await pool.query("SELECT last_error FROM billing_reconciliation WHERE workspace_id=$1",[workspaceId]);
  let invoices:ProviderBilling["invoices"]=[],latestInvoiceUrl:null|string=null;
  if(stripeRuntime.syncReady&&row?.stripe_customer_id){
    const stripe=await getUncachableStripeClient();
    const result=await stripe.invoices.list({customer:row.stripe_customer_id,limit:25});
    invoices=result.data.map(i=>({id:i.id,status:i.status,amountDueCents:i.amount_due,amountPaidCents:i.amount_paid,currency:i.currency,
      createdAt:new Date(i.created*1000).toISOString(),url:i.hosted_invoice_url??null,pdf:i.invoice_pdf??null}));
    latestInvoiceUrl=invoices[0]?.url??null;
  }
  const pricing=row?.contracted_pricing,interval=row?.billing_interval;
  const rates=pricing&&interval?pricing[interval]:null;
  return {ready:stripeRuntime.syncReady&&stripeRuntime.webhookReady&&checkoutAllowed,webhookReady:stripeRuntime.webhookReady,mode:"test",
    message:checkoutAllowed?stripeRuntime.message:"Customer checkout remains closed. Only explicitly approved administrator sandbox operations may proceed.",plans,invoices,pendingCheckout:["creating","open"].includes(intent?.state),
    lastReconciliationError:reconciliation?.last_error??null,
    subscription:row?.stripe_subscription_id?{id:row.stripe_subscription_id,status:row.status,planId:row.plan_id,interval,
      additionalSeats:row.additional_seats,additionalTenants:row.additional_tenants,
      recurringTotalCents:rates?rates.baseCents+row.additional_seats*(rates.seatCents??0)+row.additional_tenants*rates.tenantCents:0,
      cancelAtPeriodEnd:row.cancel_at_period_end,periodEnd:row.current_period_end?.toISOString()??null,
      paidThrough:row.paid_through?.toISOString()??null,latestInvoiceUrl}:null};
}
