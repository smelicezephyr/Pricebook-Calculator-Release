import { runMigrations } from "stripe-replit-sync";
import { getStripeSync,STRIPE_API_VERSION } from "./stripeClient";
import { pool } from "./db";
import { assertExternalServiceAllowed, assertSafeDatabaseTarget } from "./testDbGuard";
export const stripeRuntime={connected:false,mode:"test" as const,webhookReady:false,syncReady:false,message:"Stripe test initialization pending."};
export async function initializeStripe(){
  try{
    assertExternalServiceAllowed("stripe");
    if(!process.env.DATABASE_URL)throw new Error("Billing database unavailable.");
    assertSafeDatabaseTarget(process.env.DATABASE_URL);
    await runMigrations({databaseUrl:process.env.DATABASE_URL});
    const sync=await getStripeSync();
    stripeRuntime.connected=true;
    const domain=process.env.REPLIT_DOMAINS?.split(",")[0]??process.env.REPLIT_DEV_DOMAIN;
    if(!domain)throw new Error("A routable development domain is required for webhooks.");
    const url=`https://${domain}/api/stripe/webhook`;
    // The helper fills enabled_events from its supported handlers.
    const webhookOptions={api_version:STRIPE_API_VERSION} as Parameters<typeof sync.findOrCreateManagedWebhook>[1];
    const hook=await sync.findOrCreateManagedWebhook(url,webhookOptions);
    if(hook.api_version!==STRIPE_API_VERSION){
      // Recreate only this library-managed test endpoint. The library owns
      // signing-secret storage; no manual secret extraction or schema writes.
      await sync.stripe.webhookEndpoints.update(hook.id,{disabled:true});
      await sync.findOrCreateManagedWebhook(url,webhookOptions);
    }
    // Keep the original managed URL/secret record. Only change delivery, never
    // recreate the endpoint or expose its signing secret for a temporary tunnel.
    const temporaryOrigin=process.env.STRIPE_TEST_WEBHOOK_TUNNEL_ORIGIN;
    if(temporaryOrigin&&process.env.NODE_ENV==="production")throw new Error("Test webhook tunnels are forbidden in production.");
    let deliveryUrl=url;
    if(temporaryOrigin){
      const origin=new URL(temporaryOrigin);
      if(origin.protocol!=="https:"||!origin.hostname.endsWith(".trycloudflare.com")||
        origin.username||origin.password||origin.port||origin.pathname!=="/"||origin.search||origin.hash)
        throw new Error("Invalid temporary test webhook origin.");
      deliveryUrl=`${origin.origin}/api/stripe/webhook`;
    }
    if(hook.url!==deliveryUrl)await sync.stripe.webhookEndpoints.update(hook.id,{url:deliveryUrl});
    stripeRuntime.webhookReady=true;
    // Connector throttling is transient. Incremental backfill persists its
    // cursors, so bounded retries resume safely without granting entitlements.
    for(let attempt=0;;attempt++){
      try{await sync.syncBackfill({object:"all"});break;}
      catch(error){
        const message=error instanceof Error?error.message:"";
        if(attempt>=3||!/rate limit exceeded|too many requests/i.test(message))throw error;
        await new Promise(resolve=>setTimeout(resolve,2000*2**attempt));
      }
    }
    stripeRuntime.syncReady=true;stripeRuntime.message="Stripe test connection verified; managed webhook registered and initial backfill complete. Actual webhook delivery remains to be verified. Live billing remains disabled.";
  }catch(error){
    stripeRuntime.message=error instanceof Error?error.message:"Stripe test initialization failed.";
    console.error("[Stripe] Initialization incomplete:",stripeRuntime.message);
  }
}
export class WebhookHandlers{
  static async processWebhook(payload:Buffer,signature:string){
    if(!stripeRuntime.webhookReady)throw new Error("Stripe webhook initialization is incomplete.");
     const event=JSON.parse(payload.toString("utf8"));
     if(event.livemode!==false)throw new Error("Live billing events are not authorized.");
    await (await getStripeSync()).processWebhook(payload,signature);
    // Application receipt queue only. Verification and Stripe-object sync above
    // remain owned by stripe-replit-sync; fulfillment runs outside the webhook.
    const object=event.data?.object??{};
    await pool.query(`INSERT INTO billing_provider_events(id,type,customer_id,subscription_id)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[event.id,event.type,
      typeof object.customer==="string"?object.customer:object.customer?.id??null,
      object.object==="subscription"?object.id:typeof object.subscription==="string"?object.subscription:null]);
  }
}
