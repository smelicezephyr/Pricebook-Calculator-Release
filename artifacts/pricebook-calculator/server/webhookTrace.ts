import {randomUUID} from "node:crypto";
import type {RequestHandler} from "express";

export function redirectDiagnostic(value:unknown){
  if(typeof value!=="string")return null;
  try{
    const target=new URL(value,"https://relative.invalid");
    return {origin:target.origin==="https://relative.invalid"?"relative":target.origin,
      pathname:target.pathname,queryKeys:[...target.searchParams.keys()]};
  }catch{return {invalidLocation:true};}
}

/** Never log payloads, signature values, cookies, or URL query values. */
export function createWebhookTrace(write:(record:Record<string,unknown>)=>void=
  record=>console.info("[StripeWebhookTrace]",JSON.stringify(record))):RequestHandler{
  return (req,res,next)=>{
    const traceId=randomUUID();
    const signaturePresent=!!req.get("stripe-signature");
    res.setHeader("X-Pricebook-Webhook-Handler","v1");
    res.setHeader("X-Pricebook-Webhook-Trace",traceId);
    write({phase:"received",traceId,signaturePresent});
    res.once("finish",()=>write({phase:"finished",traceId,signaturePresent,status:res.statusCode,
      location:redirectDiagnostic(res.getHeader("location"))}));
    next();
  };
}
