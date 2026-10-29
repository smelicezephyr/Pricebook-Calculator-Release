import test from "node:test";
import assert from "node:assert/strict";
import {pool} from "./db";
import {customerCheckoutAllowed,fixtureMetadata} from "./sandboxBilling";

test("closed Checkout denies unenrolled and expired fixtures",async(t)=>{
  const mock=t.mock.method(pool,"query",async(sql:any)=>({
    rows:String(sql).includes("billing_launch_state")?[{customer_checkout_enabled:false}]:[],
  }) as any);
  assert.equal(await customerCheckoutAllowed(123),false);
  assert.deepEqual(await fixtureMetadata(123),{});
  assert.equal(mock.mock.calls.length,3);
});
test("sandbox authorization is owner-bound, expiring, labeled and server-owned",async(t)=>{
  const previous=process.env.NODE_ENV;process.env.NODE_ENV="development";
  try{
    t.mock.method(pool,"query",async(sql:any,params:any)=>{
      if(String(sql).includes("billing_launch_state"))return {rows:[{customer_checkout_enabled:false}]};
      assert.match(sql,/w.owner_user_id=a.owner_user_id/);
      assert.match(sql,/authorized_until>now\(\)/);
      assert.match(sql,/SANDBOX ONLY/);
      assert.deepEqual(params,[123]);
      return {rows:[{fixture_tag:"pbc-acceptance-test"}]};
    });
    assert.equal(await customerCheckoutAllowed(123),true);
    assert.deepEqual(await fixtureMetadata(123),{test_fixture:"true",fixture_tag:"pbc-acceptance-test",pricing_mode:"test"});
  }finally{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}
});
test("production never consults sandbox authorization",async(t)=>{
  const previous=process.env.NODE_ENV;process.env.NODE_ENV="production";
  try{
    const mock=t.mock.method(pool,"query",async(sql:any)=>{
      assert.match(sql,/billing_launch_state/);return {rows:[{customer_checkout_enabled:false}]};
    });
    assert.equal(await customerCheckoutAllowed(123),false);
    assert.deepEqual(await fixtureMetadata(123),{});
    assert.equal(mock.mock.calls.length,1);
  }finally{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}
});
test("normal explicit launch approval does not require fixture enrollment",async(t)=>{
  const mock=t.mock.method(pool,"query",async()=>({rows:[{customer_checkout_enabled:true}]}));
  assert.equal(await customerCheckoutAllowed(123),true);
  assert.equal(mock.mock.calls.length,1);
});
