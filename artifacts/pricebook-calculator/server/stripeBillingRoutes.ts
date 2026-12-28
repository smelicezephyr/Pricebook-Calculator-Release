import {Router,type Express} from "express";
import {z} from "zod";
import {pool} from "./db";
import {platformCsrf,requireSuperAdmin,requireRecentSignIn} from "./platformSecurity";
import {stripeRuntime} from "./stripeRuntime";
import {syncTerms} from "./stripeCatalog";
import {storedTerms,reconcileWorkspace} from "./stripeFulfillment";
import {billingAudit} from "./billingState";
import {customerCheckoutAllowed} from "./sandboxBilling";
import {prepareQuote,confirmQuote,providerBilling,changeCancellation,expireWorkspaceCheckout,portal,BillingActionError} from "./stripeBillingService";

const selection=z.object({planId:z.enum(["individual","business","enterprise"]),interval:z.enum(["monthly","annual"]),
  additionalSeats:z.number().int().min(0).max(100000),additionalTenants:z.number().int().min(0).max(100000)});
const asyncRoute=(fn:(req:any,res:any)=>Promise<any>)=>(req:any,res:any,next:any)=>Promise.resolve(fn(req,res)).catch(next);
const errors=(error:any,_req:any,res:any,_next:any)=>{
  if(error instanceof z.ZodError)return res.status(400).json({message:error.errors[0]?.message??"Invalid billing request."});
  if(error instanceof BillingActionError)return res.status(error.status).json({message:error.message});
  const safe=error instanceof Error&&/^(No currently available|Configure |Set |Individual |A paid |Stripe test |Production Stripe |This workspace|Existing billing|Unapproved |Unrecognized )/.test(error.message);
  res.status(409).json({message:safe?error.message:"Stripe test billing could not complete. No access or allowance change has been granted. Refresh verified status before retrying."});
};
async function requireCustomerCheckout(workspaceId:number){
  if(!await customerCheckoutAllowed(workspaceId))throw new BillingActionError("Customer checkout is closed. Sandbox transactions require explicit administrator approval.",403);
}
export function registerStripeBilling(app:Express,scope:"admin"|"customer"){
  const customer=Router();
  customer.use((req,res,next)=>{
    res.setHeader("Cache-Control","no-store");
    if(!req.isAuthenticated()||!req.user)return res.status(401).json({message:"Sign in required."});
    if(!req.workspace||req.workspace.ownerUserId!==req.user.id)return res.status(403).json({message:"Only this workspace's owner can view or manage its billing."});
    next();
  },platformCsrf);
  customer.get("/stripe",asyncRoute(async(req,res)=>res.json(await providerBilling(req.workspace.id))));
  customer.post("/quote",asyncRoute(async(req,res)=>{
    await requireCustomerCheckout(req.workspace.id);
    const input=selection.parse(req.body);
    if(input.planId==="enterprise")throw new BillingActionError("Enterprise requires explicit administrator provisioning.",403);
    // The review screen names the workspace the server priced.
    res.json({...await prepareQuote(req.workspace.id,req.user.id,input),workspaceId:req.workspace.id,workspaceName:req.workspace.name});
  }));
  customer.post("/confirm",asyncRoute(async(req,res)=>{
    await requireCustomerCheckout(req.workspace.id);
    const {operationId}=z.object({operationId:z.string().uuid()}).parse(req.body);
    res.json(await confirmQuote(req.workspace.id,req.user.id,operationId));
  }));
  customer.post("/subscription/cancel",asyncRoute(async(req,res)=>{
    const {cancelAtPeriodEnd}=z.object({cancelAtPeriodEnd:z.boolean()}).parse(req.body);
    res.json(await changeCancellation(req.workspace.id,req.user.id,cancelAtPeriodEnd));
  }));
  customer.post("/portal",asyncRoute(async(req,res)=>res.json(await portal(req.workspace.id))));
  customer.post("/checkout/expire",asyncRoute(async(req,res)=>{await expireWorkspaceCheckout(req.workspace.id);res.json({message:"Pending Checkout expired; no access was granted."});}));
  customer.post("/reconcile",asyncRoute(async(req,res)=>{
    await reconcileWorkspace(req.workspace.id);
    res.json({message:"Verified billing receipts checked. A return URL alone cannot activate access."});
  }));
  customer.use(errors);if(scope==="customer")app.use("/api/billing",customer);
  const admin=Router();admin.use(requireSuperAdmin,platformCsrf);
  admin.get("/provider",asyncRoute(async(_req,res)=>{
    const [links,failures,reconciliation]=await Promise.all([
      pool.query(`SELECT terms_key "termsKey",interval,component,stripe_price_id "stripePriceId",pricing_mode "pricingMode",stripe_account_id "stripeAccountId" FROM billing_stripe_prices ORDER BY id DESC`),
      pool.query(`SELECT id,code,created_at "createdAt" FROM billing_webhook_failures ORDER BY id DESC LIMIT 100`),
      pool.query(`SELECT workspace_id "workspaceId",last_error "lastError",attempts,checked_at "checkedAt" FROM billing_reconciliation ORDER BY checked_at DESC LIMIT 100`),
    ]);
    res.json({...stripeRuntime,mappedPrices:links.rows,failures:failures.rows,reconciliation:reconciliation.rows});
  }));
  admin.post("/prices/:id/sync",asyncRoute(async(req,res)=>{
    const target=z.coerce.number().int().positive().parse(req.params.id);
    const terms=await storedTerms(`version:${target}`);
    await syncTerms(terms);
    await billingAudit(pool,req.user.id,"pricing.test_catalog_synced",null,"Administrator explicitly synchronized approved test pricing.",null,{versionId:target});
    res.json({message:"Approved pricing synchronized to Stripe test mode."});
  }));
  admin.post("/agreements/:id/sync",asyncRoute(async(req,res)=>{
    const target=z.coerce.number().int().positive().parse(req.params.id);
    const {rows:[agreement]}=await pool.query("SELECT * FROM billing_pricing_agreements WHERE id=$1",[target]);
    if(!agreement||agreement.kind!=="custom"||agreement.state!=="authorized")throw new BillingActionError("Authorize this customer-specific pricing agreement before synchronization.");
    await syncTerms(await storedTerms(`agreement:${target}`));
    await billingAudit(pool,req.user.id,"pricing.customer_test_catalog_synced",agreement.workspace_id,"Administrator explicitly synchronized authorized customer pricing.",null,{agreementId:target});
    res.json({message:"Authorized customer prices synchronized. Active subscriptions have not been repriced."});
  }));
  admin.post("/workspaces/:id/quote",asyncRoute(async(req,res)=>{
    const workspaceId=z.coerce.number().int().positive().parse(req.params.id);
    res.json(await prepareQuote(workspaceId,req.user.id,selection.parse(req.body),true));
  }));
  admin.post("/workspaces/:id/confirm",requireRecentSignIn,asyncRoute(async(req,res)=>{
    const workspaceId=z.coerce.number().int().positive().parse(req.params.id);
    const input=z.object({operationId:z.string().uuid(),reason:z.string().trim().min(10).max(1000),confirmation:z.string()}).parse(req.body);
    if(input.confirmation!==String(workspaceId))throw new BillingActionError("Type the exact workspace ID to confirm.",400);
    res.json(await confirmQuote(workspaceId,req.user.id,input.operationId,input.reason));
  }));
  admin.use(errors);if(scope==="admin")app.use("/api/platform-admin/billing",admin);
}
