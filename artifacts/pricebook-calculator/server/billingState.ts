import type { RequestHandler } from "express";
import type { PoolClient } from "pg";
import { pool } from "./db";
import type { Entitlements, PriceDefinition } from "@shared/billing";
import {pricingMode} from "./billingEnvironment";
import { initializeWorkspaceInvitations } from "./invitationSchema";

declare module "express-session" {
  interface SessionData {
    activeWorkspaceId?: number;
    billingCustomerPreview?: { workspaceId: number; expiresAt: number };
  }
}
declare global {
  namespace Express {
    interface Request { workspaceRole?: "owner"|"admin"|"member"; entitlements?: Entitlements }
  }
}
export async function initializeBillingFoundation() {
  await initializeWorkspaceInvitations();
  await pool.query(`INSERT INTO billing_plans(id,label) VALUES
    ('individual','Individual'),('business','Business'),('enterprise','Enterprise') ON CONFLICT DO NOTHING`);
  await pool.query("INSERT INTO billing_launch_state(id) VALUES(1) ON CONFLICT DO NOTHING");
  await pool.query(`INSERT INTO billing_workspace_subscriptions(workspace_id)
    SELECT id FROM workspaces ON CONFLICT DO NOTHING`);
  // Additive personal preference column: per-user default assigned tenant (never modifies workspace standards)
  await pool.query(`ALTER TABLE workspace_memberships ADD COLUMN IF NOT EXISTS default_tenant_id integer REFERENCES tenants(id) ON DELETE SET NULL`);
  // Additive Clerk authentication session tracking for deduplicated login activity (RPT-02)
  await pool.query(`ALTER TABLE login_events ADD COLUMN IF NOT EXISTS clerk_session_id text`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS login_events_user_clerk_session_uidx ON login_events (user_id, clerk_session_id) WHERE clerk_session_id IS NOT NULL`);
  await pool.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS after_hours_tech_pay_multiplier real NOT NULL DEFAULT 1.5`);
  await pool.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS manual_tech_rate_fallback numeric`);
  await pool.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS manual_tech_rate_updated_at timestamp`);
  await pool.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS manual_tech_rate_updated_by_user_id integer REFERENCES users(id) ON DELETE SET NULL`);
  await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS allow_manual_tech_rate_override boolean NOT NULL DEFAULT false`);
  await pool.query(`ALTER TABLE tenant_labor_rates ADD COLUMN IF NOT EXISTS active_tech_count integer`);
  await pool.query(`ALTER TABLE tenant_labor_rates ADD COLUMN IF NOT EXISTS missing_rate_tech_count integer`);
  await pool.query(`ALTER TABLE tenant_labor_rates ADD COLUMN IF NOT EXISTS zero_rate_tech_count integer`);
  // Preserve existing single-workspace member permissions, never copy them to new memberships.
  await pool.query(`UPDATE workspace_memberships m SET app_role=u.role,push_permission=u.push_permission
    FROM users u WHERE u.id=m.user_id AND m.role='member' AND m.app_role IS NULL
    AND (SELECT count(*) FROM workspace_memberships x WHERE x.user_id=u.id)=1`);
}
export async function billingAudit(client: Pick<PoolClient,"query">, actor: number|null, action: string,
  workspaceId: number|null, reason: string, before: unknown, after: unknown) {
  await client.query(`INSERT INTO billing_audit_logs(actor_user_id,action,workspace_id,reason,"before","after")
    VALUES($1,$2,$3,$4,$5,$6)`,[actor,action,workspaceId,reason,JSON.stringify(before),JSON.stringify(after)]);
}
export function evaluateCoverage(row: Record<string,any>|undefined, now=Date.now()) {
  if (!row) return false;
   if (row.stripe_mode !== undefined && row.stripe_mode !== pricingMode()) return false;
  const expires=row.expires_at ? new Date(row.expires_at).getTime() : null;
  const starts=row.starts_at ? new Date(row.starts_at).getTime() : null;
  if (["enterprise_provisioned","complimentary"].includes(row.status)) {
    if (starts!==null && (!Number.isFinite(starts)||starts>now)) return false;
    if (expires!==null && (!Number.isFinite(expires)||expires<=now)) return false;
    return row.agreement_state==="authorized";
  }
  // No trial/automatic grace. Paid coverage must have authoritative Stripe verification.
  return ["active","past_due","canceled"].includes(row.status) && !!row.stripe_verified_at &&
    !!row.paid_through && new Date(row.paid_through).getTime()>now;
}
export async function workspaceEntitlements(workspaceId:number, administrator=false, customerPreview=false):Promise<Entitlements>{
  const [{rows:[row]}, {rows:[usage]}]=await Promise.all([
    pool.query(`SELECT s.*,a.state agreement_state,a.starts_at,a.expires_at FROM billing_workspace_subscriptions s
      LEFT JOIN billing_pricing_agreements a ON a.id=s.agreement_id AND a.workspace_id=s.workspace_id
       AND a.pricing_mode=$2 WHERE s.workspace_id=$1`,[workspaceId,pricingMode()]),
    pool.query(`SELECT (SELECT count(DISTINCT user_id)::int FROM
      (SELECT user_id FROM workspace_memberships WHERE workspace_id=$1 UNION
       SELECT owner_user_id FROM workspaces WHERE id=$1) members)
       +(SELECT count(*)::int FROM workspace_invitations WHERE workspace_id=$1 AND status='pending' AND expires_at>now()) seats,
      (SELECT count(DISTINCT tenant_id)::int FROM tenants WHERE workspace_id=$1) tenants`,[workspaceId]),
  ]);
  const pricing=row?.contracted_pricing as PriceDefinition|null;
  const includedSeats=pricing?.includedSeats??null, includedTenants=pricing?.includedTenants??null;
  const additionalSeats=row?.additional_seats??0, additionalTenants=row?.additional_tenants??0;
  const seatLimit=includedSeats===null?null:includedSeats+additionalSeats;
  const tenantLimit=includedTenants===null?null:includedTenants+additionalTenants;
  const administratorExempt=administrator&&!customerPreview;
  const hasAccess=administratorExempt||evaluateCoverage(row);
  return {workspaceId,status:row?.status??"none",planId:row?.plan_id??null,hasAccess,
    administratorExempt,customerPreview,
    reason:administratorExempt?"Platform Administrator access is independent of subscriptions.":hasAccess?"Workspace coverage is authorized.":"This workspace requires a verified paid subscription or explicitly authorized Enterprise/complimentary access.",
    includedSeats,includedTenants,additionalSeats,additionalTenants,seatLimit,tenantLimit,
    seatsUsed:usage.seats,tenantsUsed:usage.tenants,canInvite:hasAccess&&["business","enterprise"].includes(row?.plan_id),
    overSeatLimit:seatLimit!==null&&usage.seats>seatLimit,overTenantLimit:tenantLimit!==null&&usage.tenants>tenantLimit,
    expiresAt:row?.expires_at??row?.paid_through??null};
}
export const enforceWorkspaceSubscription:RequestHandler=async(req,res,next)=>{
  try{
    if(!req.user||!req.workspace)return next();
    const preview=req.session.billingCustomerPreview;
    const customerPreview=!!preview&&preview.workspaceId===req.workspace.id&&preview.expiresAt>Date.now();
    req.entitlements=await workspaceEntitlements(req.workspace.id,
      req.user.platformRole==="super_admin"&&req.user.appStatus==="active",customerPreview);
    // Only self-account, workspace selection and billing recovery remain available unpaid.
    if(/^\/(auth(?:\/|$)|billing(?:\/|$)|version$|__clerk(?:\/|$))/.test(req.path))return next();
    if(!req.entitlements.hasAccess)return res.status(402).json({code:"workspace_subscription_required",message:req.entitlements.reason,workspaceId:req.workspace.id});
    if(!req.entitlements.administratorExempt&&req.method==="POST"&&req.path==="/tenants" &&
      (req.entitlements.tenantLimit===null||req.entitlements.tenantsUsed>=req.entitlements.tenantLimit)){
      return res.status(409).json({code:"tenant_limit_reached",message:"Purchase additional tenant allowance for this workspace before adding a connection. Existing connections are preserved."});
    }
    if(!req.entitlements.administratorExempt&&req.method==="PATCH"&&req.path==="/onboarding/progress"&&
      typeof req.body.tenantCount==="number"&&req.body.tenantCount>req.workspace.tenantCount&&
      (req.entitlements.tenantLimit===null||req.body.tenantCount>req.entitlements.tenantLimit)){
      return res.status(409).json({code:"tenant_limit_reached",message:"The selected number of tenants exceeds this workspace's allowance."});
    }
    next();
  }catch(error){next(error);}
};
