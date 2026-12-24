import { Router, type Express } from "express";
import { SUPPORT_CONTACT_EMAIL } from "@shared/publicContact";
import { z } from "zod";
import { pool } from "./db";
import { billingAudit, workspaceEntitlements, evaluateCoverage } from "./billingState";
import { csrfToken, platformCsrf, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import { planIdSchema, priceDefinitionSchema, pricingErrors } from "@shared/billing";
import type { PoolClient } from "pg";
import {stripeRuntime} from "./stripeRuntime";
import {effectiveAgreement} from "./stripeCatalog";
import {pricingMode,assertPricingMode} from "./billingEnvironment";

const reason=z.string().trim().min(10).max(1000), id=z.coerce.number().int().positive();
class BillingError extends Error { constructor(message:string,public status=400){super(message);} }
const camel=(row:Record<string,any>)=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k.replace(/_([a-z])/g,(_,c)=>c.toUpperCase()),v]));
async function transaction<T>(run:(client:PoolClient)=>Promise<T>){
  const client=await pool.connect();
  try{await client.query("BEGIN");const result=await run(client);await client.query("COMMIT");return result;}
  catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
const confirm=z.object({reason,confirmation:z.string()});
function confirmed(body:unknown,target:number){
  const input=confirm.parse(body);
  if(input.confirmation!==String(target))throw new BillingError("Type the exact target record ID to confirm.");
  return input;
}
function handleErrors(error:unknown,_req:any,res:any,_next:any){
  if(error instanceof z.ZodError)return res.status(400).json({message:error.errors[0]?.message??"Invalid billing configuration."});
  if(error instanceof BillingError)return res.status(error.status).json({message:error.message});
   if(error instanceof Error&&error.message.startsWith("Unapproved pricing environment."))return res.status(409).json({message:error.message});
  console.error("[Billing] operation failed",error instanceof Error?error.name:"Unknown error");
  res.status(500).json({message:"Billing operation failed. No unconfirmed changes were applied."});
}
const asyncRoute=(fn:(req:any,res:any)=>Promise<any>)=>(req:any,res:any,next:any)=>Promise.resolve(fn(req,res)).catch(next);

export function registerBillingAdmin(app:Express){
  const router=Router();
  router.use(requireSuperAdmin,platformCsrf,(_req,res,next)=>{res.setHeader("Cache-Control","no-store");next();});
  router.get("/",asyncRoute(async(_req,res)=>{
    const [plans,versions,workspaces,subscriptions,agreements,audit,launch]=await Promise.all([
      pool.query("SELECT * FROM billing_plans ORDER BY tier_order ASC, id ASC"),
      pool.query("SELECT * FROM billing_price_versions WHERE pricing_mode=$1 ORDER BY revision DESC",[pricingMode()]),
      pool.query("SELECT w.id,w.name,u.email owner_email FROM workspaces w JOIN users u ON u.id=w.owner_user_id ORDER BY w.name"),
      pool.query(`SELECT s.*,w.name workspace_name,u.email owner_email
        FROM billing_workspace_subscriptions s JOIN workspaces w ON w.id=s.workspace_id JOIN users u ON u.id=w.owner_user_id ORDER BY w.name`),
      pool.query(`SELECT a.*,w.name workspace_name FROM billing_pricing_agreements a JOIN workspaces w ON w.id=a.workspace_id WHERE a.pricing_mode=$1 ORDER BY a.id DESC LIMIT 200`,[pricingMode()]),
      pool.query(`SELECT a.*,u.name actor_name FROM billing_audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.id DESC LIMIT 200`),
      pool.query("SELECT * FROM billing_launch_state WHERE id=1"),
    ]);
    const approved=versions.rows.filter(v=>["approved","scheduled"].includes(v.state));
    const paid=subscriptions.rows.filter(s=>["active","past_due"].includes(s.status)&&s.stripe_subscription_id&&evaluateCoverage(s)&&s.contracted_pricing);
    const recurring=(s:any)=>{
      const rates=s.contracted_pricing[s.billing_interval];
      return (rates?.baseCents??0)+(rates?.seatCents??0)*s.additional_seats+(rates?.tenantCents??0)*s.additional_tenants;
    };
    res.json({
      pricingMode:pricingMode(),
      plans:plans.rows.map(p=>({...camel(p),versions:versions.rows.filter(v=>v.plan_id===p.id).map(camel)})),
      workspaces:workspaces.rows.map(camel),subscriptions:subscriptions.rows.map(camel),
      agreements:agreements.rows.map(camel),audit:audit.rows.map(camel),
      launch:camel(launch.rows[0]),
      stripe:{connected:stripeRuntime.connected,mode:"test",message:stripeRuntime.message},
      metrics:{activeSubscriptions:subscriptions.rows.filter(s=>s.status==="active").length,
        starter:subscriptions.rows.filter(s=>s.plan_id==="starter"&&s.status!=="none").length,
        growth:subscriptions.rows.filter(s=>s.plan_id==="growth"&&s.status!=="none").length,
        pro:subscriptions.rows.filter(s=>s.plan_id==="pro"&&s.status!=="none").length,
        consultantPartner:subscriptions.rows.filter(s=>s.plan_id==="consultant_partner"&&s.status!=="none").length,
        individual:subscriptions.rows.filter(s=>s.plan_id==="individual"&&s.status!=="none").length,
        business:subscriptions.rows.filter(s=>s.plan_id==="business"&&s.status!=="none").length,
        enterprise:subscriptions.rows.filter(s=>s.status==="enterprise_provisioned").length,
        complimentary:subscriptions.rows.filter(s=>s.status==="complimentary").length,
        mrrCents:stripeRuntime.syncReady?Math.round(paid.reduce((n,s)=>n+recurring(s)/(s.billing_interval==="annual"?12:1),0)):null,
        arrCents:stripeRuntime.syncReady?paid.reduce((n,s)=>n+recurring(s)*(s.billing_interval==="annual"?1:12),0):null},
      readiness:[
        {id:"pricing",label:"Configured plan pricing",state:(["starter","growth","pro"].every(p=>approved.some(v=>v.plan_id===p))||["individual","business"].every(p=>approved.some(v=>v.plan_id===p)))?"passed":"pending",detail:"Self-service plans (Starter, Growth, Multi-Location / Pro) need explicitly approved monthly/annual prices and allowances."},
        {id:"stripe",label:"Stripe test integration and verified webhooks",state:stripeRuntime.syncReady&&stripeRuntime.webhookReady?"passed":"blocked",detail:stripeRuntime.message},
        {id:"checkout",label:"Checkout, renewals and billing recovery",state:"pending",detail:"Provider-backed tests must pass before launch."},
        {id:"collaboration",label:"Invitations and concurrent seat/tenant licensing",state:"pending",detail:"Collaboration and licensing verification remains a later implementation phase."},
        {id:"security",label:"Production authentication, isolation and security checks",state:"pending",detail:"Production-specific evidence and owner sign-off are required; development tests do not automatically satisfy this."},
        {id:"live",label:"Live configuration and explicit launch approval",state:"blocked",detail:"Public registration, live billing and publication remain closed. No activation endpoint is exposed in this phase."},
      ],
    });
  }));
  router.post("/prices",asyncRoute(async(req,res)=>{
    const input=z.object({planId:planIdSchema,pricing:priceDefinitionSchema,reason}).parse(req.body);
    const result=await transaction(async client=>{
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`pricing:${input.planId}`]);
      const {rows:[created]}=await client.query(`INSERT INTO billing_price_versions(plan_id,revision,pricing,created_by,pricing_mode)
        SELECT $1,COALESCE(max(revision),0)+1,$2,$3,$4 FROM billing_price_versions WHERE plan_id=$1 RETURNING *`,
        [input.planId,JSON.stringify(input.pricing),req.user.id,pricingMode()]);
      await billingAudit(client,req.user.id,"pricing.version_created",null,input.reason,null,camel(created));
      return camel(created);
    });
    res.status(201).json(result);
  }));
  router.post("/prices/:id/publish",requireRecentSignIn,asyncRoute(async(req,res)=>{
    const target=id.parse(req.params.id), input=confirmed(req.body,target);
    const options=z.object({available:z.boolean(),effectiveAt:z.string().datetime().optional()}).parse(req.body);
    const result=await transaction(async client=>{
      const {rows:[row]}=await client.query("SELECT * FROM billing_price_versions WHERE id=$1 FOR UPDATE",[target]);
      if(!row)throw new BillingError("Pricing version not found.",404);
      assertPricingMode(row.pricing_mode);
      if(row.state!=="draft")throw new BillingError("Approved prices are immutable. Create a new version instead.",409);
      const errors=pricingErrors(planIdSchema.parse(row.plan_id),priceDefinitionSchema.parse(row.pricing));
      if(errors.length)throw new BillingError(errors.join(" "));
      const when=options.effectiveAt?new Date(options.effectiveAt):new Date();
      const {rows:[updated]}=await client.query(`UPDATE billing_price_versions SET state=$2,effective_at=$3 WHERE id=$1 RETURNING *`,
        [target,when.getTime()>Date.now()?"scheduled":"approved",when]);
      await client.query("UPDATE billing_plans SET available=$2 WHERE id=$1",[row.plan_id,options.available]);
      await billingAudit(client,req.user.id,"pricing.version_approved",null,input.reason,camel(row),camel(updated));
      return camel(updated);
    });
    res.json(result);
  }));
  router.post("/prices/:id/retire",requireRecentSignIn,asyncRoute(async(req,res)=>{
    const target=id.parse(req.params.id),input=confirmed(req.body,target);
    const result=await transaction(async client=>{
      const {rows:[old]}=await client.query("SELECT * FROM billing_price_versions WHERE id=$1 FOR UPDATE",[target]);
      if(!old)throw new BillingError("Pricing version not found.",404);
      assertPricingMode(old.pricing_mode);
      const {rows:[updated]}=await client.query("UPDATE billing_price_versions SET state='retired' WHERE id=$1 RETURNING *",[target]);
      await billingAudit(client,req.user.id,"pricing.version_retired",null,input.reason,camel(old),camel(updated));
      return camel(updated);
    });res.json(result);
  }));
  router.post("/agreements",asyncRoute(async(req,res)=>{
    const input=z.object({workspaceId:id,planId:planIdSchema,kind:z.enum(["custom","enterprise","complimentary"]),
      pricing:priceDefinitionSchema,fixedDiscountCents:z.number().int().min(0).max(2147483647).nullable().default(null),
      percentDiscountBps:z.number().int().min(0).max(10000).nullable().default(null),
      startsAt:z.string().datetime().optional(),expiresAt:z.string().datetime().nullable().default(null),
      priceLockUntil:z.string().datetime().nullable().default(null),indefinitePriceLock:z.boolean().default(false),
      returnPriceVersionId:id.nullable().default(null),reason}).parse(req.body);
    if(input.kind==="enterprise"&&input.planId!=="enterprise")throw new BillingError("Enterprise agreements require the Enterprise plan.");
    if(input.indefinitePriceLock&&input.priceLockUntil)throw new BillingError("Choose an indefinite lock or an expiration date, not both.");
    if(input.expiresAt&&new Date(input.expiresAt).getTime()<=new Date(input.startsAt??Date.now()).getTime())throw new BillingError("Expiration must follow the effective date.");
    const result=await transaction(async client=>{
      const {rows:[workspace]}=await client.query("SELECT id FROM workspaces WHERE id=$1",[input.workspaceId]);
      if(!workspace)throw new BillingError("Workspace not found.",404);
      if(input.returnPriceVersionId){
        const {rows:[version]}=await client.query("SELECT plan_id,state,pricing_mode FROM billing_price_versions WHERE id=$1",[input.returnPriceVersionId]);
        if(version)assertPricingMode(version.pricing_mode);
        if(!version||version.plan_id!==input.planId||!["approved","scheduled"].includes(version.state))throw new BillingError("Return pricing must be an approved version for the same plan.");
      }
      const {rows:[row]}=await client.query(`INSERT INTO billing_pricing_agreements
        (workspace_id,plan_id,kind,pricing,fixed_discount_cents,percent_discount_bps,starts_at,expires_at,price_lock_until,indefinite_price_lock,return_price_version_id,reason,created_by,pricing_mode)
        VALUES($1,$2,$3,$4,$5,$6,COALESCE($7,now()),$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [input.workspaceId,input.planId,input.kind,JSON.stringify(input.pricing),input.fixedDiscountCents,input.percentDiscountBps,
          input.startsAt??null,input.expiresAt,input.priceLockUntil,input.indefinitePriceLock,input.returnPriceVersionId,input.reason,req.user.id,pricingMode()]);
      await billingAudit(client,req.user.id,"pricing.agreement_drafted",input.workspaceId,input.reason,null,camel(row));
      return camel(row);
    });res.status(201).json(result);
  }));
  router.post("/agreements/:id/authorize",requireRecentSignIn,asyncRoute(async(req,res)=>{
    const target=id.parse(req.params.id),input=confirmed(req.body,target);
    const result=await transaction(async client=>{
      const {rows:[agreement]}=await client.query("SELECT * FROM billing_pricing_agreements WHERE id=$1 FOR UPDATE",[target]);
      if(!agreement)throw new BillingError("Agreement not found.",404);
      assertPricingMode(agreement.pricing_mode);
      await client.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE",[agreement.workspace_id]);
      const {rows:[workspace]}=await client.query("SELECT status FROM workspaces WHERE id=$1",[agreement.workspace_id]);
      if(workspace.status!=="active")throw new BillingError("Reactivate the workspace before authorizing access.",409);
      if(agreement.state==="authorized")return camel(agreement);
      if(agreement.state!=="draft")throw new BillingError("Create a new agreement instead of changing retired terms.",409);
      if(agreement.kind==="custom"){
        const errors=pricingErrors(planIdSchema.parse(agreement.plan_id),effectiveAgreement(agreement));
        if(errors.length)throw new BillingError(errors.join(" "));
        if(agreement.expires_at&&new Date(agreement.expires_at).getTime()<=Date.now())throw new BillingError("An expired agreement cannot be authorized.");
        if(agreement.price_lock_until&&agreement.expires_at&&new Date(agreement.expires_at)<new Date(agreement.price_lock_until))
          throw new BillingError("Agreement expiration must not precede its price lock.");
        if(agreement.indefinite_price_lock&&agreement.expires_at)throw new BillingError("An indefinite price lock cannot have an automatic pricing-expiration date.");
        await client.query("UPDATE billing_pricing_agreements SET state='authorized' WHERE id=$1",[target]);
        await billingAudit(client,req.user.id,"pricing.customer_agreement_authorized",agreement.workspace_id,input.reason,
          {state:"draft"},{state:"authorized",appliesOnlyAfterConfirmedBilling:true});
        return {...camel(agreement),state:"authorized"};
      }
      const errors=pricingErrors(planIdSchema.parse(agreement.plan_id),priceDefinitionSchema.parse(agreement.pricing),true);
      if(errors.length)throw new BillingError(errors.join(" "));
      if(agreement.expires_at&&new Date(agreement.expires_at).getTime()<=Date.now())throw new BillingError("The agreement has expired.");
      const {rows:[existing]}=await client.query("SELECT * FROM billing_workspace_subscriptions WHERE workspace_id=$1 FOR UPDATE",[agreement.workspace_id]);
      if(existing?.stripe_subscription_id)throw new BillingError("Reconcile the existing Stripe subscription before replacing its agreement.",409);
      if(existing?.agreement_id&&existing.status!=="none")throw new BillingError("Explicitly revoke the current agreement before replacing workspace coverage.",409);
      await client.query("UPDATE billing_pricing_agreements SET state='authorized' WHERE id=$1",[target]);
      await client.query(`INSERT INTO billing_workspace_subscriptions(workspace_id,plan_id,status,agreement_id,contracted_pricing,stripe_mode)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id) DO UPDATE SET
        plan_id=EXCLUDED.plan_id,status=EXCLUDED.status,agreement_id=EXCLUDED.agreement_id,
         contracted_pricing=EXCLUDED.contracted_pricing,stripe_mode=EXCLUDED.stripe_mode,updated_at=now()`,
        [agreement.workspace_id,agreement.plan_id,agreement.kind==="enterprise"?"enterprise_provisioned":"complimentary",target,JSON.stringify(agreement.pricing),pricingMode()]);
      await billingAudit(client,req.user.id,"subscription.authorized_access",agreement.workspace_id,input.reason,
        existing?camel(existing):null,{agreementId:target,kind:agreement.kind,pricing:agreement.pricing});
      return {...camel(agreement),state:"authorized"};
    });res.json(result);
  }));
  router.post("/agreements/:id/revoke",requireRecentSignIn,asyncRoute(async(req,res)=>{
    const target=id.parse(req.params.id),input=confirmed(req.body,target);
    const result=await transaction(async client=>{
      const {rows:[agreement]}=await client.query("SELECT * FROM billing_pricing_agreements WHERE id=$1 FOR UPDATE",[target]);
      if(!agreement)throw new BillingError("Agreement not found.",404);
      assertPricingMode(agreement.pricing_mode);
      await client.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE",[agreement.workspace_id]);
      await client.query("UPDATE billing_pricing_agreements SET state='retired' WHERE id=$1",[target]);
      await client.query(`UPDATE billing_workspace_subscriptions SET status='none',agreement_id=NULL,plan_id=NULL,
        contracted_pricing=NULL,updated_at=now() WHERE workspace_id=$1 AND agreement_id=$2 AND stripe_subscription_id IS NULL`,[agreement.workspace_id,target]);
      await billingAudit(client,req.user.id,"subscription.agreement_revoked",agreement.workspace_id,input.reason,camel(agreement),{state:"retired"});
      return {ok:true};
    });res.json(result);
  }));
  router.use(handleErrors);
  app.use("/api/platform-admin/billing",router);
}

export function registerCustomerBilling(app:Express){
  const router=Router();
  router.use((req,res,next)=>{
    res.setHeader("Cache-Control","no-store");
    if(!req.isAuthenticated()||!req.user)return res.status(401).json({message:"Sign in required."});
    next();
  });
  router.get("/csrf",(req,res)=>{
    req.session.platformCsrf ||= csrfToken();
    res.json({token:req.session.platformCsrf});
  });
  router.use(platformCsrf);
  router.get("/",asyncRoute(async(req,res)=>{
    const {rows:workspaces}=await pool.query(`SELECT w.id,w.name,w.status,
      CASE WHEN w.owner_user_id=$1 THEN 'owner' ELSE m.role END role,COALESCE(s.status,'none') subscription_status
      FROM workspaces w LEFT JOIN workspace_memberships m ON m.workspace_id=w.id AND m.user_id=$1
      LEFT JOIN billing_workspace_subscriptions s ON s.workspace_id=w.id
      WHERE w.owner_user_id=$1 OR m.user_id=$1 ORDER BY w.id`,[req.user.id]);
    const preview=req.session.billingCustomerPreview;
    const entitlements=await workspaceEntitlements(req.workspace.id,req.user.platformRole==="super_admin",
      !!preview&&preview.workspaceId===req.workspace.id&&preview.expiresAt>Date.now());
    const owner=req.workspace.ownerUserId===req.user.id;
    const {rows:[subscription]}=await pool.query("SELECT contracted_pricing FROM billing_workspace_subscriptions WHERE workspace_id=$1",[req.workspace.id]);
    const isComplimentaryOrProvisioned = entitlements.hasAccess && ["complimentary", "enterprise_provisioned"].includes(entitlements.status);
    const customerMessage = isComplimentaryOrProvisioned
      ? "This workspace is covered by an explicitly authorized complimentary Enterprise agreement. No Stripe subscription is required."
      : stripeRuntime.syncReady
        ? "Stripe test billing is connected. Owners can use Billing & Subscription below with explicitly approved pricing. No trials, automatic free access or live charges."
        : `Stripe billing synchronization is temporarily unavailable. Contact support at ${SUPPORT_CONTACT_EMAIL} if you need assistance with workspace billing.`;
    res.json({workspace:{id:req.workspace.id,name:req.workspace.name,owner},workspaces:workspaces.map(camel),entitlements,
      pricing:owner?subscription?.contracted_pricing??null:null,
      availablePlans:[],checkoutEnabled:stripeRuntime.syncReady&&stripeRuntime.webhookReady,
      message:customerMessage});
  }));
  router.post("/workspaces/switch",asyncRoute(async(req,res)=>{
    const {workspaceId}=z.object({workspaceId:id}).parse(req.body);
    const {rows:[workspace]}=await pool.query(`SELECT id FROM workspaces w WHERE id=$1
      AND (owner_user_id=$2 OR EXISTS(SELECT 1 FROM workspace_memberships m WHERE m.workspace_id=w.id AND m.user_id=$2))`,[workspaceId,req.user.id]);
    if(!workspace)throw new BillingError("You are not a member of that workspace.",403);
    req.session.activeWorkspaceId=workspaceId;
    delete req.session.billingCustomerPreview;
    await new Promise<void>((resolve,reject)=>req.session.save((e:any)=>e?reject(e):resolve()));
    res.json({workspaceId});
  }));
  router.post("/workspaces",asyncRoute(async(req,res)=>{
    const {name}=z.object({name:z.string().trim().min(1).max(120)}).parse(req.body);
    const workspace=await transaction(async client=>{
      const {rows:[created]}=await client.query(`INSERT INTO workspaces(owner_user_id,name,onboarding_sequence_version)
        VALUES($1,$2,2) RETURNING id,name`,[req.user.id,name]);
      await client.query("INSERT INTO workspace_memberships(workspace_id,user_id,role,app_role,push_permission) VALUES($1,$2,'owner','admin','both')",[created.id,req.user.id]);
      await client.query(
        "INSERT INTO settings(workspace_id,user_id,additional_cost_policy,financing_recovery_policy,financing_reporting_policy) VALUES($1,$2,'margin_inclusive','recover','include_in_cogs')",
        [created.id,req.user.id],
      );
      await client.query("INSERT INTO billing_workspace_subscriptions(workspace_id) VALUES($1)",[created.id]);
      await billingAudit(client,req.user.id,"workspace.created_independent_billing",created.id,"Authenticated user created a separately billed private workspace.",null,{name});
      return created;
    });
    req.session.activeWorkspaceId=workspace.id;delete req.session.billingCustomerPreview;
    await new Promise<void>((resolve,reject)=>req.session.save((e:any)=>e?reject(e):resolve()));
    res.status(201).json(workspace);
  }));
  router.post("/preview",requireSuperAdmin,asyncRoute(async(req,res)=>{
    const {enabled}=z.object({enabled:z.boolean()}).parse(req.body);
    if(enabled)req.session.billingCustomerPreview={workspaceId:req.workspace.id,expiresAt:Date.now()+15*60*1000};
    else delete req.session.billingCustomerPreview;
    await billingAudit(pool,req.user.id,enabled?"subscription.customer_preview_started":"subscription.customer_preview_ended",
      req.workspace.id,"Administrator explicitly changed workspace-bound customer preview mode.",null,{enabled});
    res.json({enabled});
  }));
  router.use(handleErrors);
  app.use("/api/billing",router);
}
