import type { RequestHandler } from "express";
import type { PoolClient } from "pg";
import { pool } from "./db";
import { resolvePlanCapabilities, type Entitlements, type GovernanceDowngradeConflict, type PlanId, type PriceDefinition } from "@shared/billing";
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
  await pool.query(`ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS tier_order integer NOT NULL DEFAULT 100`);
  await pool.query(`ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS is_legacy boolean NOT NULL DEFAULT false`);
  await pool.query(`INSERT INTO billing_plans(id,label,tier_order,is_legacy) VALUES
    ('starter','Starter',10,false),
    ('growth','Growth',20,false),
    ('pro','Multi-Location / Pro',30,false),
    ('enterprise','Enterprise',40,false),
    ('consultant_partner','Consultant Partner',50,false),
    ('individual','Individual',90,true),
    ('business','Business',91,true)
    ON CONFLICT(id) DO UPDATE SET tier_order=EXCLUDED.tier_order, is_legacy=EXCLUDED.is_legacy`);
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
  // Phase 5 Completion: Managed pricebook item capacity, priority queue tiers, and one-time onboarding tracking
  await pool.query(`CREATE TABLE IF NOT EXISTS managed_pricebook_items (
    id serial PRIMARY KEY,
    workspace_id integer NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tenant_id integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    external_service_id text NOT NULL,
    status text NOT NULL DEFAULT 'reserved',
    first_operation_type text NOT NULL DEFAULT 'create',
    last_operation_at timestamp with time zone NOT NULL DEFAULT now(),
    created_at timestamp with time zone NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS managed_pricebook_items_ws_tenant_svc_uidx ON managed_pricebook_items (workspace_id, tenant_id, external_service_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS managed_pricebook_items_ws_status_idx ON managed_pricebook_items (workspace_id, status)`);
  await pool.query(`ALTER TABLE push_history ADD COLUMN IF NOT EXISTS priority_tier integer NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE push_history ADD COLUMN IF NOT EXISTS effective_plan_id text`);
  await pool.query(`ALTER TABLE billing_workspace_subscriptions ADD COLUMN IF NOT EXISTS onboarding_fee_billed_at timestamp with time zone`);
  await pool.query(`ALTER TABLE billing_workspace_subscriptions ADD COLUMN IF NOT EXISTS onboarding_fee_amount_cents integer`);
  // Phase 6: Managed item lifecycle columns + Sales & Partnerships inquiries
  await pool.query(`ALTER TABLE managed_pricebook_items ADD COLUMN IF NOT EXISTS deactivated_at timestamp with time zone`);
  await pool.query(`ALTER TABLE managed_pricebook_items ADD COLUMN IF NOT EXISTS deactivation_reason text`);
  await pool.query(`ALTER TABLE managed_pricebook_items ADD COLUMN IF NOT EXISTS last_verified_at timestamp with time zone`);
  await pool.query(`CREATE INDEX IF NOT EXISTS managed_pricebook_items_ws_tenant_status_idx ON managed_pricebook_items (workspace_id, tenant_id, status)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sales_inquiries (
    id serial PRIMARY KEY,
    inquiry_type text NOT NULL,
    status text NOT NULL DEFAULT 'new',
    first_name text NOT NULL,
    last_name text NOT NULL,
    business_email text NOT NULL,
    company_name text NOT NULL,
    job_title text,
    company_website text,
    tenant_count_label text,
    current_client_tenants integer,
    anticipated_client_tenants integer,
    estimated_monthly_cents integer,
    annual_revenue_range text,
    requirements text NOT NULL,
    internal_notes text,
    dedup_hash text NOT NULL,
    source_ip_hash text,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sales_inquiry_audit (
    id serial PRIMARY KEY,
    inquiry_id integer NOT NULL REFERENCES sales_inquiries(id) ON DELETE CASCADE,
    actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
    actor_name text,
    previous_status text,
    new_status text NOT NULL,
    note text,
    created_at timestamp with time zone NOT NULL DEFAULT now()
  )`);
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
  const planId = (row?.plan_id ?? null) as PlanId | null;
  const features = resolvePlanCapabilities(planId);
  // Honor explicitly contracted seat allowances (such as Workspace 252's 5-seat complimentary Enterprise agreement).
  // Only when no finite includedSeats cap is contracted does seatLimit resolve to null (unlimited).
  const effectiveSeatLimit = seatLimit;
  return {workspaceId,status:row?.status??"none",planId,hasAccess,
    administratorExempt,customerPreview,
    reason:administratorExempt?"Platform Administrator access is independent of subscriptions.":hasAccess?"Workspace coverage is authorized.":"This workspace requires a verified paid subscription or explicitly authorized Enterprise/complimentary access.",
    includedSeats,includedTenants,additionalSeats,additionalTenants,seatLimit:effectiveSeatLimit,tenantLimit,
    seatsUsed:usage.seats,tenantsUsed:usage.tenants,
    canInvite:hasAccess && planId !== null && planId !== "individual",
    overSeatLimit:effectiveSeatLimit!==null&&usage.seats>effectiveSeatLimit,overTenantLimit:tenantLimit!==null&&usage.tenants>tenantLimit,
    expiresAt:row?.expires_at??row?.paid_through??null,
    features};
}

/**
 * Phase 5 Financial Governance Preservation:
 * Evaluates whether moving a workspace to targetPlanId conflicts with existing active
 * financial governance policies (minimum gross margin floor, granular RBAC push restrictions).
 * Downgrades NEVER silently disable previously configured customer controls.
 */
export async function evaluateDowngradeGovernanceConflicts(
  workspaceId: number,
  targetPlanId: PlanId,
): Promise<GovernanceDowngradeConflict[]> {
  const targetCaps = resolvePlanCapabilities(targetPlanId);
  const conflicts: GovernanceDowngradeConflict[] = [];
  const [{ rows: [wsSettings] }, { rows: [rbac] }] = await Promise.all([
    pool.query(`SELECT gross_margin_min_percent FROM settings WHERE workspace_id = $1 LIMIT 1`, [workspaceId]),
    pool.query(
      `SELECT count(*)::int AS restricted_members
       FROM workspace_memberships
       WHERE workspace_id = $1 AND role = 'member' AND push_permission IN ('none', 'reprice_only', 'add_new_only')`,
      [workspaceId],
    ),
  ]);

  const minGm = parseFloat(String(wsSettings?.gross_margin_min_percent ?? "0")) || 0;
  if (!targetCaps.minGmGovernance && minGm > 0) {
    conflicts.push({
      code: "min_gm_governance_conflict",
      control: "Minimum Gross Margin Enforcement",
      detail: `This workspace currently enforces a ${minGm}% minimum gross margin floor, which is a Multi-Location / Pro or Enterprise governance capability.`,
      resolution: "Your existing minimum gross margin setting will NOT be silently removed. Either remain on Multi-Location / Pro (or Enterprise), or have a workspace administrator explicitly review and adjust your gross margin governance policy before downgrading.",
    });
  }

  const restrictedMembers = Number(rbac?.restricted_members ?? 0);
  if (!targetCaps.granularRbac && restrictedMembers > 0) {
    conflicts.push({
      code: "granular_rbac_conflict",
      control: "Granular ServiceTitan Write Permissions",
      detail: `${restrictedMembers} workspace member(s) currently have granular ServiceTitan write/mutate restrictions configured.`,
      resolution: "Granular RBAC permissions will NOT be silently widened on downgrade. Remain on Multi-Location / Pro (or Enterprise), or have an administrator review member permissions before downgrading.",
    });
  }

  return conflicts;
}
export const enforceWorkspaceSubscription:RequestHandler=async(req,res,next)=>{
  try{
    if(!req.user||!req.workspace)return next();
    const preview=req.session.billingCustomerPreview;
    const customerPreview=!!preview&&preview.workspaceId===req.workspace.id&&preview.expiresAt>Date.now();
    req.entitlements=await workspaceEntitlements(req.workspace.id,
      req.user.platformRole==="super_admin"&&req.user.appStatus==="active",customerPreview);
    // Only public pricing, self-account, workspace selection and billing recovery remain available unpaid.
    if(/^\/(auth(?:\/|$)|billing(?:\/|$)|public(?:\/|$)|version$|__clerk(?:\/|$))/.test(req.path))return next();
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
