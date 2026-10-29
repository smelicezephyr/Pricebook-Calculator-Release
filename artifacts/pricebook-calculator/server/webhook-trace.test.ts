import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {createWebhookTrace,redirectDiagnostic} from "./webhookTrace";

test("redirect diagnostic identifies target without exposing query values",()=>{
  assert.deepEqual(redirectDiagnostic("https://example.com/login?token=DO_NOT_LOG&next=/webhook"),
    {origin:"https://example.com",pathname:"/login",queryKeys:["token","next"]});
  assert.equal(redirectDiagnostic(undefined),null);
});
test("webhook tracing preserves response status and never logs signature or body",()=>{
  const records:Record<string,unknown>[]=[];
  const headers=new Map<string,unknown>();
  const res=Object.assign(new EventEmitter(),{statusCode:400,
    setHeader:(k:string,v:unknown)=>headers.set(k,v),getHeader:(k:string)=>headers.get(k)});
  const req={get:()=> "DO_NOT_LOG_SIGNATURE",body:"DO_NOT_LOG_BODY"};
  let continued=false;
  createWebhookTrace(record=>records.push(record))(req as any,res as any,()=>{continued=true;});
  res.emit("finish");
  assert.equal(continued,true);assert.equal(res.statusCode,400);
  assert.equal(headers.get("X-Pricebook-Webhook-Handler"),"v1");
  assert.equal(records.length,2);assert.equal(records[1].status,400);
  assert.equal(records[1].location,null);
  assert.equal(JSON.stringify(records).includes("DO_NOT_LOG"),false);
});
