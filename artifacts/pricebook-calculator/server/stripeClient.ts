import Stripe from "stripe";
import { StripeSync } from "stripe-replit-sync";

/** Credentials remain in server runtime and are never returned or logged. */
async function credentials(){
  const configuredKey=process.env.STRIPE_SECRET_KEY;
  if(configuredKey){
    if(!/^(sk|rk)_test_/.test(configuredKey))throw new Error("Only Stripe test credentials are authorized. Live billing is disabled.");
    return {secretKey:configuredKey,webhookSecret:undefined};
  }
  const host=process.env.REPLIT_CONNECTORS_HOSTNAME;
  const token=process.env.REPL_IDENTITY?`repl ${process.env.REPL_IDENTITY}`:
    process.env.WEB_REPL_RENEWAL?`depl ${process.env.WEB_REPL_RENEWAL}`:null;
  if(!host||!token)throw new Error("Stripe connection runtime is unavailable.");
  const response=await fetch(`https://${host}/api/v2/connection?include_secrets=true&connector_names=stripe`,{
    headers:{Accept:"application/json",X_REPLIT_TOKEN:token},signal:AbortSignal.timeout(10000),
  });
  if(!response.ok)throw new Error(`Stripe connection authentication failed (${response.status}).`);
  const body=await response.json();
  const settings=body.items?.[0]?.settings;
  if(!settings?.secret_key)throw new Error("Stripe connection does not provide the required server credential.");
  if(!/^(sk|rk)_test_/.test(settings.secret_key))throw new Error("Only Stripe test credentials are authorized. Live billing is disabled.");
  return {secretKey:settings.secret_key as string,webhookSecret:settings.webhook_secret as string|undefined};
}

export async function getUncachableStripeClient(){
  const {secretKey}=await credentials();
  return new Stripe(secretKey,{maxNetworkRetries:2,timeout:20000});
}
export async function getStripeSync(){
  if(!process.env.DATABASE_URL)throw new Error("Billing database is unavailable.");
  const {secretKey,webhookSecret}=await credentials();
  return new StripeSync({poolConfig:{connectionString:process.env.DATABASE_URL},
    stripeSecretKey:secretKey,stripeWebhookSecret:webhookSecret??""});
}
