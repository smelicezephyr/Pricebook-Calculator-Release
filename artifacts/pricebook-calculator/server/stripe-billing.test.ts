import {test} from "node:test";
import assert from "node:assert/strict";
import {ReplitConnectors} from "@replit/connectors-sdk";
import {getUncachableStripeClient} from "./stripeClient";
import {quoteTotal,effectiveAgreement,type Terms} from "./stripeCatalog";
import {paidCoverage,subscriptionPeriod} from "./stripeFulfillment";
import {evaluateCoverage} from "./billingState";
import {pricingMode,assertPricingMode,catalogScope} from "./billingEnvironment";
import {WebhookHandlers,stripeRuntime} from "./stripeRuntime";

const pricing={currency:"USD" as const,includedSeats:2,includedTenants:1,
  monthly:{baseCents:1000,seatCents:200,tenantCents:300},annual:{baseCents:9876,seatCents:1234,tenantCents:2345}};
const terms:Terms={key:"version:1",planId:"business",pricing,versionId:1,agreementId:null};
test("configured monthly/annual rates and add-ons are exact; no annual multiplier or floating cents",()=>{
  assert.equal(quoteTotal(terms,{planId:"business",interval:"monthly",additionalSeats:2,additionalTenants:3}),2300);
  assert.equal(quoteTotal(terms,{planId:"business",interval:"annual",additionalSeats:2,additionalTenants:3}),19379);
  assert.throws(()=>quoteTotal({...terms,planId:"individual"},{planId:"individual",interval:"monthly",additionalSeats:1,additionalTenants:0}));
});
test("negotiated discounts are immutable derived prices and cannot create accidental free paid plans",()=>{
  const original=structuredClone(pricing);
  const discounted=effectiveAgreement({pricing,percent_discount_bps:1250,fixed_discount_cents:25});
  assert.equal(discounted.monthly.baseCents,850);
  assert.equal(discounted.annual.baseCents,8617);
  assert.deepEqual(pricing,original);
  assert.throws(()=>quoteTotal({...terms,pricing:effectiveAgreement({pricing,percent_discount_bps:10000})},
    {planId:"business",interval:"monthly",additionalSeats:0,additionalTenants:0}));
});
test("unpaid renewals and unrelated invoices never extend verified coverage",()=>{
  const invoice=(start:number,end:number,paid=true,subscription="sub_fixture")=>({status:paid?"paid":"open",paid,
    lines:{data:[{type:"subscription",subscription,period:{start,end}}]}});
  assert.equal(paidCoverage([invoice(10,20),invoice(20,30,false)],"sub_fixture",20),null);
  assert.equal(paidCoverage([invoice(10,20),invoice(20,30,true,"sub_other")],"sub_fixture",20),null);
  assert.equal(paidCoverage([invoice(20,30)],"sub_fixture",20)?.getTime(),30000);
  assert.equal(evaluateCoverage({status:"past_due",stripe_verified_at:new Date(),paid_through:new Date(Date.now()-1)}),false);
});
test("paid mid-period replacements fund matching prices and quantities, including no-charge item recreation",()=>{
  const item={id:"si_new",created:21,price:{id:"price_new"},quantity:2,current_period_start:10,current_period_end:30};
  const line={amount:400,quantity:2,period:{start:20,end:30},
    parent:{subscription_item_details:{subscription:"sub_fixture",subscription_item:"si_new",proration:true}},
    pricing:{price_details:{price:"price_new"}}};
  const invoice={status:"paid",paid:true,lines:{data:[line]}};
  const check=(value:any)=>paidCoverage([value],"sub_fixture",10,[item]);
  assert.equal(check(invoice)?.getTime(),30000);
  assert.equal(check({...invoice,status:"open",paid:false}),null);
  assert.equal(check({...invoice,lines:{data:[{...line,amount:-400}]}}),null);
  assert.equal(check({...invoice,lines:{data:[{...line,quantity:1}]}}),null);
  assert.equal(check({...invoice,lines:{data:[{...line,period:{start:22,end:30}}]}}),null);
  assert.equal(check({...invoice,lines:{data:[{...line,parent:{subscription_item_details:{
    subscription:"sub_fixture",subscription_item:"si_old",proration:true}}}]}})?.getTime(),30000);
  assert.equal(check({...invoice,lines:{data:[{...line,pricing:{price_details:{price:"price_other"}}}]}}),null);
});
test("Basil item periods and invoice parents require funding for every purchased quantity",()=>{
  const items=[{id:"si_base",price:{id:"price_base"},quantity:1,current_period_start:10,current_period_end:30},
    {id:"si_tenant",price:{id:"price_tenant"},quantity:2,current_period_start:10,current_period_end:30}];
  const line=(price:string,quantity:number,amount=100)=>({parent:{subscription_item_details:{subscription:"sub_fixture"}},
    pricing:{price_details:{price}},quantity,amount,period:{start:10,end:30}});
  const invoice={status:"paid",parent:{subscription_details:{subscription:"sub_fixture"}},
    lines:{data:[line("price_base",1),line("price_tenant",1),line("price_tenant",99,-100)]}};
  assert.deepEqual(subscriptionPeriod({items:{data:items}}),{start:10,end:30});
  assert.equal(paidCoverage([invoice],"sub_fixture",10,items),null);
  invoice.lines.data.push(line("price_tenant",2));
  assert.equal(paidCoverage([invoice],"sub_fixture",10,items)?.getTime(),30000);
  for(const item of items)item.current_period_start=20;
  assert.equal(paidCoverage([invoice],"sub_fixture",20,items)?.getTime(),30000,
    "A paid proration previewed before item creation must still fund that item.");
});
test("connector transport explicitly pins development; removes SDK authorization; preserves idempotency",async t=>{
  t.mock.method(ReplitConnectors.prototype,"listConnections",async()=>[
    {id:"prod_fixture",environment:"production"},{id:"dev_fixture",environment:"development"}]);
  const writes:any[]=[];
  t.mock.method(ReplitConnectors.prototype,"proxy",async(_name:string,path:string,options:any)=>{
    assert.equal(options.headers["Connection-Id"],"dev_fixture");
    assert.equal(options.headers.authorization,undefined);
    if(path==="/v1/balance")return new Response(JSON.stringify({object:"balance",livemode:false,available:[],pending:[]}),{status:200});
    writes.push(options);
    return new Response(JSON.stringify({id:"prod_fixture_test_only",object:"product",livemode:false}),{status:200});
  });
  const client=await getUncachableStripeClient();
  await client.products.create({name:"isolated transport unit fixture"},{idempotencyKey:"fixture-idempotency"});
  assert.equal(writes.length,1);assert.equal(writes[0].headers["idempotency-key"],"fixture-idempotency");
});
test("live-mode preflight blocks every provider write even if a connection was previously test mode",async t=>{
  t.mock.method(ReplitConnectors.prototype,"listConnections",async()=>[{id:"dev_fixture",environment:"development"}]);
  let writes=0;
  t.mock.method(ReplitConnectors.prototype,"proxy",async(_name:string,path:string)=>{
    if(path!=="/v1/balance")writes++;
    return new Response(JSON.stringify({object:"balance",livemode:true}),{status:200});
  });
  const client=await getUncachableStripeClient();
  await assert.rejects(()=>client.products.create({name:"must never be created"}));
  assert.equal(writes,0);
});
test("ambiguous development connector inventory fails closed before any provider request",async t=>{
  t.mock.method(ReplitConnectors.prototype,"listConnections",async()=>[
    {id:"dev_a",environment:"development"},{id:"dev_b",environment:"development"}]);
  let calls=0;
  t.mock.method(ReplitConnectors.prototype,"proxy",async()=>{calls++;throw new Error("Unexpected provider call");});
  await assert.rejects(()=>getUncachableStripeClient(),/Multiple development/);
  assert.equal(calls,0);
});
test("sandbox, live and unscoped terms cannot cross environments or account catalog namespaces",()=>{
  const prior=process.env.NODE_ENV;
  try{
    process.env.NODE_ENV="development";
    assert.equal(pricingMode(),"test");
    assert.doesNotThrow(()=>assertPricingMode("test"));
    assert.throws(()=>assertPricingMode("live"));
    assert.throws(()=>assertPricingMode("unscoped"));
    assert.notEqual(catalogScope("acct_first"),catalogScope("acct_second"));
    assert.throws(()=>catalogScope("unscoped"));
    process.env.NODE_ENV="production";
    assert.equal(pricingMode(),"live");
    assert.throws(()=>assertPricingMode("test"));
    assert.throws(()=>catalogScope("acct_first"));
    assert.equal(evaluateCoverage({status:"active",stripe_mode:"test",stripe_verified_at:new Date(),paid_through:new Date(Date.now()+60000)}),false);
    assert.equal(evaluateCoverage({status:"enterprise_provisioned",stripe_mode:"test",agreement_state:"authorized"}),false);
  }finally{if(prior===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=prior;}
});
test("live or malformed webhooks are rejected before managed synchronization can call Stripe",async t=>{
  const ready=stripeRuntime.webhookReady;stripeRuntime.webhookReady=true;
  let calls=0;
  t.mock.method(ReplitConnectors.prototype,"proxy",async()=>{calls++;throw new Error("Unexpected provider call");});
  try{
    await assert.rejects(()=>WebhookHandlers.processWebhook(Buffer.from(JSON.stringify({livemode:true})),"invalid"),/Live billing/);
    await assert.rejects(()=>WebhookHandlers.processWebhook(Buffer.from(JSON.stringify({})),"invalid"),/Live billing/);
    await assert.rejects(()=>WebhookHandlers.processWebhook(Buffer.from("{"),"invalid"),SyntaxError);
    assert.equal(calls,0);
  }finally{stripeRuntime.webhookReady=ready;}
});
