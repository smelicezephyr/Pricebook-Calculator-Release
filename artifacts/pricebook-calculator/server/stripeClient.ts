import Stripe from "stripe";
import { StripeSync } from "stripe-replit-sync";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { assertExternalServiceAllowed, assertSafeDatabaseTarget } from "./testDbGuard";

const connectors=new ReplitConnectors();
export const STRIPE_API_VERSION="2025-03-31.basil";
// Share pacing across every SDK client in this process. The sync library can
// fan out customer reads; those bursts otherwise exceed the connector's
// project-level request limit and leave initialization/reconciliation paused.
let proxySlot=Promise.resolve();
async function stripeProxy(path:string,options:Parameters<typeof connectors.proxy>[2]){
  const isProxyMocked =
    Boolean((connectors.proxy as any)?.mock) ||
    Boolean((ReplitConnectors.prototype.proxy as any)?.mock);
  if (!isProxyMocked) {
    assertExternalServiceAllowed("stripe");
  }
  const ready=proxySlot.then(()=>new Promise<void>(resolve=>setTimeout(resolve,250)));
  proxySlot=ready.catch(()=>{});
  await ready;
  return connectors.proxy("stripe",path,options);
}
/** The connector injects credentials. No API key is extracted or copied. */
export async function getUncachableStripeClient(){
  const isListMocked =
    Boolean((connectors.listConnections as any)?.mock) ||
    Boolean((ReplitConnectors.prototype.listConnections as any)?.mock);
  const isProxyMocked =
    Boolean((connectors.proxy as any)?.mock) ||
    Boolean((ReplitConnectors.prototype.proxy as any)?.mock);
  if (!(isListMocked && isProxyMocked)) {
    assertExternalServiceAllowed("stripe");
  }
  if(process.env.NODE_ENV==="production")throw new Error("Production Stripe activation requires explicit launch approval.");
  const connections=(await connectors.listConnections({connector_names:"stripe"})).filter(c=>c.environment==="development");
  if(connections.length>1)throw new Error("Multiple development Stripe connections require explicit connector selection.");
  const connection=connections[0];
  if(!connection)throw new Error("The existing development Stripe connection is unavailable.");
  const proxyFetch:typeof fetch=async(input,init)=>{
    const url=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url);
    if(url.hostname!=="api.stripe.com")throw new Error("Unexpected Stripe transport host.");
    const method=init?.method??"GET";
    if(!["GET","HEAD"].includes(method)){
      const check=await stripeProxy("/v1/balance",{method:"GET",headers:{"Connection-Id":connection.id}});
      if(!check.ok||(await check.json()).livemode!==false)throw new Error("Stripe writes require the existing test-mode connection. Live billing is disabled.");
    }
    const headers=Object.fromEntries(new Headers(init?.headers).entries());
    delete headers.authorization;
    return stripeProxy(url.pathname+url.search,{
      method,headers:{...headers,"Connection-Id":connection.id},...(init?.body?{body:typeof init.body==="string"?init.body:Buffer.from(init.body as any).toString("utf8")}:{})
    });
  };
  // This is a transport label, NOT a credential. The SDK's auth header is removed.
  return new Stripe("replit-connector-proxy",{apiVersion:STRIPE_API_VERSION as any,
    httpClient:Stripe.createFetchHttpClient(proxyFetch),maxNetworkRetries:2,timeout:30000});
}
/** Read-only verification; never initializes webhooks or creates provider objects. */
export async function getStripeTestContext(){
  const stripe=await getUncachableStripeClient();
  if((await stripe.balance.retrieve()).livemode!==false)throw new Error("Stripe catalog requires test mode.");
  // Stripe supports GET /v1/account without an ID; typings expose only the
  // Connect-account overload (the same mismatch handled by getStripeSync).
  const account=await (stripe.accounts.retrieve as unknown as ()=>Promise<Stripe.Account>)();
  return {stripe,accountId:account.id};
}
let syncPromise:Promise<StripeSync>|undefined;
export function getStripeSync(){
  return syncPromise??=(async()=>{
    assertExternalServiceAllowed("stripe");
    if(!process.env.DATABASE_URL)throw new Error("Billing database is unavailable.");
    assertSafeDatabaseTarget(process.env.DATABASE_URL);
    const client=await getUncachableStripeClient();
    const balance=await client.balance.retrieve();
    if(balance.livemode)throw new Error("Live Stripe connections are not authorized.");
    // SDK supports GET /v1/account without an ID; current type declarations
    // only expose the Connect-account overload.
    const account=await (client.accounts.retrieve as ()=>Promise<any>)();
    const sync=new StripeSync({poolConfig:{connectionString:process.env.DATABASE_URL,max:4},
      stripeSecretKey:`connector-transport:${account.id}`,stripeAccountId:account.id,
      stripeApiVersion:STRIPE_API_VERSION});
    // Public, typed injection point: managed sync uses the same authenticated proxy.
    sync.stripe=client as typeof sync.stripe;
    return sync;
  })().catch(error=>{syncPromise=undefined;throw error;});
}
