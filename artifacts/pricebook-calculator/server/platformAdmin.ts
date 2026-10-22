import { Router, type Express, type Request } from "express";
import { randomUUID } from "node:crypto";
import { clerkClient } from "@clerk/express";
import { z } from "zod";
import { pool } from "./db";
import { storage } from "./storage";
import { ServiceTitanAPI } from "./servicetitan";
import { audit, csrfToken, platformCsrf, requireRecentSignIn, requireSuperAdmin } from "./platformSecurity";
import { changePlatformRole } from "./platformRoleManagement";

const reasonSchema = z.string().trim().min(10).max(500);
const idSchema = z.coerce.number().int().positive();
const workspaceSelect = `SELECT w.id,w.name,w.owner_user_id,u.name owner_name,u.email owner_email,
 w.created_at,w.updated_at,w.status,w.onboarding_status,
 CASE WHEN w.onboarding_sequence_version<2 THEN CASE w.onboarding_step WHEN 2 THEN 4 WHEN 3 THEN 2 WHEN 4 THEN 3 ELSE w.onboarding_step END ELSE w.onboarding_step END onboarding_step,
 w.tenant_count,
 w.service_titan_scopes_acknowledged,
 (w.service_titan_app_key_encrypted IS NOT NULL) has_app_key,
 (w.external_data_application_guid_encrypted IS NOT NULL) has_application_guid,
 (SELECT count(*)::int FROM workspace_memberships m WHERE m.workspace_id=w.id) user_count,
 (SELECT count(*)::int FROM tenants t WHERE t.workspace_id=w.id) tenant_connections,
 (SELECT count(*)::int FROM platform_connection_health h JOIN tenants t ON t.id=h.tenant_id WHERE t.workspace_id=w.id AND h.status NOT IN ('connected','not_tested')) failed_connections,
 CASE WHEN EXISTS(SELECT 1 FROM platform_connection_health h JOIN tenants t ON t.id=h.tenant_id WHERE t.workspace_id=w.id AND h.status NOT IN ('connected','not_tested')) THEN 'attention'
 WHEN EXISTS(SELECT 1 FROM tenants t WHERE t.workspace_id=w.id AND NOT EXISTS(SELECT 1 FROM platform_connection_health h WHERE h.tenant_id=t.id AND h.status='connected')) THEN 'not_tested'
 WHEN EXISTS(SELECT 1 FROM tenants t WHERE t.workspace_id=w.id) THEN 'connected' ELSE 'not_configured' END connection_health
 FROM workspaces w JOIN users u ON u.id=w.owner_user_id`;
const connectionsSelect = `SELECT t.id,t.name,t.tenant_id,t.workspace_id,w.name workspace_name,t.zip_code,
 t.is_active,t.tax_rate_source,t.tax_status,t.tax_last_verified_at,
 (length(t.client_id)>0) has_client_id,
 (length(t.client_secret)>0 OR t.client_secret_encrypted IS NOT NULL) has_client_secret,
 (w.service_titan_app_key_encrypted IS NOT NULL) has_app_key,
 coalesce(h.status,'not_tested') connection_status,h.last_test_at,h.last_success_at
 FROM tenants t JOIN workspaces w ON w.id=t.workspace_id
 LEFT JOIN platform_connection_health h ON h.tenant_id=t.id`;

function paging(req: Request) {
  const page = z.coerce.number().int().min(1).max(100000).default(1).parse(req.query.page);
  const pageSize = 20;
  return { page, pageSize, offset: (page - 1) * pageSize,
    search: `%${z.string().max(120).default("").parse(req.query.search)}%`,
    status: z.string().max(40).default("").parse(req.query.status) };
}
async function transaction<T>(fn: (client: import("pg").PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
function confirm(req: Request, id: number) {
  return z.object({ reason: reasonSchema, confirmation: z.literal(String(id)) }).parse(req.body);
}

export function registerPlatformAdmin(app: Express) {
  const router = Router();
  router.use(requireSuperAdmin);
  router.use((req,res,next)=>{
    if(!["GET","HEAD","OPTIONS"].includes(req.method)) {
      res.on("finish",()=>{
        if(res.statusCode>=400) {
          audit(pool,req.user!.id,"platform.action_rejected",null,null,null,
            {method:req.method,route:typeof req.route?.path==="string"?req.route.path:"unmatched",status:res.statusCode},
            "failure").catch(()=>{});
        }
      });
    }
    next();
  });
  router.use(platformCsrf);
  router.get("/csrf", (req, res) => {
    req.session.platformCsrf ||= csrfToken();
    res.json({ token: req.session.platformCsrf });
  });
  router.get("/overview", async (_req, res) => {
    const { rows } = await pool.query(`SELECT
      (SELECT count(*)::int FROM workspaces) total_workspaces,
      (SELECT count(*)::int FROM workspaces WHERE status='active') active_workspaces,
      (SELECT count(*)::int FROM workspaces WHERE onboarding_status!='complete') workspaces_pending_setup,
      (SELECT count(*)::int FROM users) total_users,
      (SELECT count(*)::int FROM users WHERE app_status='active') active_users,
      (SELECT count(*)::int FROM platform_connection_health WHERE status='connected') connected_tenants,
      (SELECT count(*)::int FROM tenants) registered_tenants,
      ((SELECT count(*)::int FROM platform_connection_health WHERE status NOT IN ('connected','not_tested')) +
       (SELECT count(*)::int FROM workspace_tenant_drafts WHERE connection_status NOT IN ('connected','not_tested'))) failed_connections,
      (SELECT count(*)::int FROM workspace_tenant_drafts d JOIN workspaces w ON w.id=d.workspace_id WHERE w.onboarding_status!='complete' AND (d.connection_status!='connected' OR d.tax_status NOT IN ('verified','manual'))) pending_configurations`);
    res.json({ ...rows[0], definitions: {
      active_users: "Accounts with application access enabled; not a live online-user count.",
      connected_tenants: "Connections whose most recent recorded connection test succeeded.",
      failed_connections: "Failed recorded tests, including incomplete onboarding drafts.",
      pending_configurations: "Saved onboarding drafts still needing connection or tax validation."
    } });
  });
  router.get("/workspaces", async (req, res) => {
    const p = paging(req);
    const onboarding=z.string().max(40).default("").parse(req.query.onboarding);
    const filter = ` WHERE (w.name ILIKE $1 OR u.email ILIKE $1 OR w.id::text ILIKE $1) AND ($2='' OR w.status=$2 OR w.onboarding_status=$2) AND ($5='' OR w.onboarding_status=$5)`;
    const [items, count] = await Promise.all([
      pool.query(`${workspaceSelect}${filter} ORDER BY w.id DESC LIMIT $3 OFFSET $4`, [p.search,p.status,p.pageSize,p.offset,onboarding]),
      pool.query(`SELECT count(*)::int total FROM workspaces w JOIN users u ON u.id=w.owner_user_id ${filter.replaceAll("$5","$3")}`, [p.search,p.status,onboarding]),
    ]);
    res.json({ items: items.rows, total: count.rows[0].total, page: p.page, pageSize: p.pageSize });
  });
  router.get("/workspaces/:id", async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const workspace = (await pool.query(`${workspaceSelect} WHERE w.id=$1`, [id])).rows[0];
    if (!workspace) return res.status(404).json({ message: "Workspace not found." });
    const [members,tenants,drafts,logs] = await Promise.all([
      pool.query(`SELECT u.id,u.name,u.email,u.role,u.app_status,m.role membership_role
        FROM workspace_memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1`, [id]),
      pool.query(`${connectionsSelect} WHERE t.workspace_id=$1 ORDER BY t.id`, [id]),
      pool.query(`SELECT id,position,name,tenant_id,zip_code,(length(client_id)>0) has_client_id,
        (client_secret_encrypted IS NOT NULL) has_client_secret,connection_status,tax_status,tax_rate_source,updated_at
        FROM workspace_tenant_drafts WHERE workspace_id=$1 ORDER BY position`, [id]),
      pool.query(`SELECT a.id,a.action,a.reason,a.outcome,a.created_at,u.name actor_name FROM platform_audit_logs a
        LEFT JOIN users u ON u.id=a.actor_user_id WHERE a.workspace_id=$1 ORDER BY a.id DESC LIMIT 50`, [id]),
    ]);
    const sources = workspace.onboarding_status === "complete" ? tenants.rows : drafts.rows;
    const steps = [
      { step:1, name:"Workspace Creation", complete:true },
      { step:2, name:"API Permissions", complete:workspace.service_titan_scopes_acknowledged },
      { step:3, name:"Application Credentials", complete:workspace.has_app_key && workspace.has_application_guid },
      { step:4, name:"Number of Tenants", complete:workspace.onboarding_step>4 || workspace.onboarding_status==="complete" },
      { step:5, name:"Tenant Configuration", complete:sources.length>=workspace.tenant_count && sources.every(t=>t.tenant_id && t.zip_code && t.has_client_id && t.has_client_secret) },
      { step:6, name:"ServiceTitan Connection Testing", complete:sources.length>=workspace.tenant_count && sources.every(t=>t.connection_status==="connected") },
      { step:7, name:"TaxJar Sales Tax Lookup", complete:sources.length>=workspace.tenant_count && sources.every(t=>["verified","manual"].includes(t.tax_status)) },
      { step:8, name:"Onboarding Completion", complete:workspace.onboarding_status==="complete" },
    ];
    res.json({ workspace,members:members.rows,tenants:tenants.rows,drafts:drafts.rows,audits:logs.rows,onboarding:steps,
      validationErrors: steps.filter(s=>!s.complete).map(s=>`${s.name}: incomplete or not verified`) });
  });
  router.patch("/workspaces/:id", async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const data = z.object({ name:z.string().trim().min(1).max(120),reason:reasonSchema }).parse(req.body);
    const result = await transaction(async client => {
      const changed = await client.query("UPDATE workspaces SET name=$1,updated_at=now() WHERE id=$2 RETURNING id,name", [data.name,id]);
      if (!changed.rows[0]) return null;
      await audit(client,req.user!.id,"workspace.renamed",id,null,data.reason);
      return changed.rows[0];
    });
    if (!result) return res.status(404).json({message:"Workspace not found."});
    res.json(result);
  });
  router.post("/workspaces/:id/status", requireRecentSignIn, async (req,res) => {
    const id = idSchema.parse(req.params.id);
    const data = confirm(req,id);
    const status = z.enum(["active","suspended"]).parse(req.body.status);
    const result = await transaction(async client => {
      const changed = await client.query("UPDATE workspaces SET status=$1,updated_at=now() WHERE id=$2 RETURNING id,status", [status,id]);
      if (!changed.rows[0]) return null;
      await audit(client,req.user!.id,`workspace.${status}`,id,null,data.reason);
      if (status==="suspended") await client.query("UPDATE platform_support_sessions SET ended_at=now() WHERE workspace_id=$1 AND ended_at IS NULL",[id]);
      return changed.rows[0];
    });
    if (!result) return res.status(404).json({message:"Workspace not found."});
    res.json(result);
  });
  router.post("/workspaces/:id/transfer", requireRecentSignIn, async (req,res) => {
    const id=idSchema.parse(req.params.id), data=confirm(req,id);
    const ownerId=idSchema.parse(req.body.ownerUserId);
    const result = await transaction(async client => {
      const workspace=(await client.query("SELECT owner_user_id FROM workspaces WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!workspace) return { error:"Workspace not found.",status:404 };
      const owner=(await client.query("SELECT id FROM users WHERE id=$1 AND app_status='active' FOR UPDATE",[ownerId])).rows[0];
      if (!owner) return {error:"Choose an existing active account.",status:400};
      if (workspace.owner_user_id===ownerId) return {error:"This account already owns the workspace.",status:409};
      const other=(await client.query("SELECT id FROM workspaces WHERE owner_user_id=$1 AND id!=$2",[ownerId,id])).rows[0];
      if (other) return {error:"The selected account already owns another workspace. Ownership is limited to one workspace per account; no data was moved.",status:409};
      await client.query("UPDATE workspaces SET owner_user_id=$1,updated_at=now() WHERE id=$2",[ownerId,id]);
      await client.query("UPDATE workspace_memberships SET role='admin' WHERE workspace_id=$1 AND user_id=$2",[id,workspace.owner_user_id]);
      await client.query(`INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,'owner')
        ON CONFLICT(workspace_id,user_id) DO UPDATE SET role='owner'`,[id,ownerId]);
      await audit(client,req.user!.id,"workspace.ownership_transferred",id,ownerId,data.reason,{previousOwnerUserId:workspace.owner_user_id});
      return {ok:true};
    });
    if ("error" in result) return res.status(result.status ?? 500).json({message:result.error});
    res.json(result);
  });
  router.get("/users", async (req,res) => {
    const p=paging(req);
    const filter=` WHERE (u.name ILIKE $1 OR u.email ILIKE $1 OR u.id::text ILIKE $1) AND ($2='' OR u.app_status=$2 OR u.platform_role=$2)`;
    const [items,count]=await Promise.all([
      pool.query(`SELECT u.id,u.name,u.email,u.created_at,
        greatest(u.last_login_at,(SELECT max(e.created_at) FROM login_events e WHERE e.user_id=u.id)) last_login_at,
        u.platform_role,u.app_status,u.role,
        CASE WHEN u.clerk_user_id IS NOT NULL THEN 'Clerk' WHEN u.google_id IS NOT NULL THEN 'Legacy Google' ELSE 'Unknown' END auth_provider,
        coalesce((SELECT json_agg(json_build_object('workspaceId',w.id,'name',w.name,'role',m.role))
        FROM workspace_memberships m JOIN workspaces w ON w.id=m.workspace_id WHERE m.user_id=u.id),'[]') memberships
        FROM users u ${filter} ORDER BY u.id DESC LIMIT $3 OFFSET $4`,[p.search,p.status,p.pageSize,p.offset]),
      pool.query(`SELECT count(*)::int total FROM users u ${filter}`,[p.search,p.status]),
    ]);
    res.json({items:items.rows,total:count.rows[0].total,page:p.page,pageSize:p.pageSize});
  });
  router.get("/users/:id",async (req,res)=>{
    const id=idSchema.parse(req.params.id);
    const user=(await pool.query(`SELECT u.id,u.name,u.email,u.role,u.platform_role,u.app_status,
      greatest(u.last_login_at,(SELECT max(e.created_at) FROM login_events e WHERE e.user_id=u.id)) last_login_at,u.created_at,
      CASE WHEN u.clerk_user_id IS NOT NULL THEN 'Clerk' WHEN u.google_id IS NOT NULL THEN 'Legacy Google' ELSE 'Unknown' END auth_provider
      , EXISTS(SELECT 1 FROM platform_bootstrap_grants g WHERE g.user_id=u.id) is_platform_owner,
      (u.clerk_user_id IS NOT NULL) has_clerk_identity
      FROM users u WHERE id=$1`,[id])).rows[0];
    if(!user)return res.status(404).json({message:"User not found."});
    const [members,access,logs]=await Promise.all([
      pool.query(`SELECT w.id,w.name,w.owner_user_id,m.role FROM workspace_memberships m JOIN workspaces w ON w.id=m.workspace_id WHERE m.user_id=$1`,[id]),
      pool.query(`SELECT t.id,t.name,t.workspace_id FROM user_tenant_access a JOIN tenants t ON t.id=a.tenant_id WHERE a.user_id=$1`,[id]),
      pool.query(`SELECT action,outcome,reason,created_at FROM platform_audit_logs WHERE target_user_id=$1 ORDER BY id DESC LIMIT 30`,[id]),
    ]);
    res.json({user,memberships:members.rows,tenantAccess:access.rows,accountEvents:logs.rows,
      note:"Authentication-provider errors and session tokens are not stored or exposed by this console."});
  });
  router.post("/users/:id/status",requireRecentSignIn,async(req,res)=>{
    const id=idSchema.parse(req.params.id), data=confirm(req,id);
    const status=z.enum(["active","suspended"]).parse(req.body.status);
    const result=await transaction(async client=>{
      const user=(await client.query("SELECT platform_role FROM users WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!user)return {error:"User not found.",status:404};
      if(user.platform_role==="super_admin")return {error:"Super Administrator access must be revoked through the controlled server-side role procedure, not account suspension.",status:409};
      await client.query("UPDATE users SET app_status=$1 WHERE id=$2",[status,id]);
      await audit(client,req.user!.id,`user.${status}`,null,id,data.reason);
      return {ok:true};
    });
    if("error" in result)return res.status(result.status ?? 500).json({message:result.error});
    res.json(result);
  });
  router.post("/users/:id/platform-role",requireRecentSignIn,async(req,res)=>{
    const id=idSchema.parse(req.params.id), data=confirm(req,id);
    const role=z.enum(["none","super_admin"]).parse(req.body.platformRole);
    const result=await transaction(client=>changePlatformRole(client,req.user!.id,id,role,data.reason,async providerId=>{
      try {
        const identity=await clerkClient.users.getUser(providerId);
        return identity.id===providerId && identity.primaryEmailAddress?.verification?.status==="verified";
      } catch { return false; }
    }));
    if("error" in result)return res.status(result.status).json({message:result.error});
    res.json(result);
  });
  router.get("/connections",async(req,res)=>{
    const p=paging(req);
    const filter=` WHERE (t.name ILIKE $1 OR t.tenant_id ILIKE $1 OR w.name ILIKE $1) AND ($2=''
      OR coalesce(h.status,'not_tested')=$2 OR t.tax_status=$2
      OR ($2='untested' AND coalesce(h.status,'not_tested')='not_tested')
      OR ($2='failed' AND h.status NOT IN ('connected','not_tested'))
      OR ($2='active' AND t.is_active=true) OR ($2='inactive' AND t.is_active=false))`;
    const [items,count]=await Promise.all([
      pool.query(`${connectionsSelect}${filter} ORDER BY t.id DESC LIMIT $3 OFFSET $4`,[p.search,p.status,p.pageSize,p.offset]),
      pool.query(`SELECT count(*)::int total FROM tenants t JOIN workspaces w ON w.id=t.workspace_id LEFT JOIN platform_connection_health h ON h.tenant_id=t.id ${filter}`,[p.search,p.status]),
    ]);
    res.json({items:items.rows,total:count.rows[0].total,page:p.page,pageSize:p.pageSize});
  });
  router.post("/connections/:id/test",async(req,res)=>{
    const id=idSchema.parse(req.params.id),reason=reasonSchema.parse(req.body.reason);
    const meta=(await pool.query("SELECT workspace_id FROM tenants WHERE id=$1",[id])).rows[0];
    if(!meta)return res.status(404).json({message:"Connection not found."});
    let status="connected";
    try {
      const tenant=await storage.getTenantWithCredentials(id,meta.workspace_id);
      if(!tenant)throw new Error("Missing configuration");
      await new ServiceTitanAPI(tenant).getCategories();
    }
    catch(error) {
      // Never expose upstream messages, which can include credential-bearing payloads.
      const message=error instanceof Error?error.message:"";
      status=/401|invalid_client|invalid.?credential/i.test(message)?"invalid_credentials":
        /403|permission|scope/i.test(message)?"insufficient_permissions":
        /404/i.test(message)?"tenant_mismatch":
        /incomplete|missing|decrypt|encrypt/i.test(message)?"missing_configuration":"unavailable";
    }
    await transaction(async client=>{
      await client.query(`INSERT INTO platform_connection_health(tenant_id,status,last_test_at,last_success_at)
        VALUES($1,$2,now(),CASE WHEN $2='connected' THEN now() ELSE NULL END)
        ON CONFLICT(tenant_id) DO UPDATE SET status=$2,last_test_at=now(),
        last_success_at=CASE WHEN $2='connected' THEN now() ELSE platform_connection_health.last_success_at END`,[id,status]);
      await audit(client,req.user!.id,"tenant.connection_test",meta.workspace_id,null,reason,{tenantId:id,status},status==="connected"?"success":"failure");
    });
    res.json({status,message:status==="connected"?"OAuth and Categories Read verified. Other API scopes were not tested.":
      "Connection test failed. Check credentials, tenant ID, Categories Read permission, and ServiceTitan availability."});
  });
  router.post("/connections/:id/credentials",requireRecentSignIn,async(req,res)=>{
    const id=idSchema.parse(req.params.id),data=confirm(req,id);
    const input=z.object({clientSecret:z.string().min(1).max(2000).optional(),appKey:z.string().min(1).max(2000).optional()})
      .refine(v=>!!v.clientSecret||!!v.appKey).parse(req.body);
    const {encryptCredential}=await import("./credentialEncryption");
    const {clearCachedTechRate}=await import("./techRateCache");
    const result=await transaction(async client=>{
      const tenant=(await client.query("SELECT workspace_id FROM tenants WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!tenant)return false;
      if(input.clientSecret)await client.query("UPDATE tenants SET client_secret='',client_secret_encrypted=$1,updated_at=now() WHERE id=$2",[encryptCredential(input.clientSecret),id]);
      if(input.appKey) {
        await client.query("UPDATE workspaces SET service_titan_app_key_encrypted=$1,updated_at=now() WHERE id=$2",[encryptCredential(input.appKey),tenant.workspace_id]);
        await client.query("DELETE FROM tenant_labor_rates WHERE workspace_id=$1",[tenant.workspace_id]);
        await client.query("DELETE FROM platform_connection_health WHERE tenant_id IN (SELECT id FROM tenants WHERE workspace_id=$1)",[tenant.workspace_id]);
        const peers=await client.query("SELECT id FROM tenants WHERE workspace_id=$1",[tenant.workspace_id]);
        for(const peer of peers.rows)clearCachedTechRate(peer.id);
      }
      await client.query("DELETE FROM tenant_labor_rates WHERE tenant_id=$1",[id]);
      await client.query("DELETE FROM platform_connection_health WHERE tenant_id=$1",[id]);
      await audit(client,req.user!.id,"tenant.credentials_replaced",tenant.workspace_id,null,data.reason,
        {tenantId:id,clientSecretReplaced:!!input.clientSecret,appKeyReplaced:!!input.appKey,appKeyScope:"workspace"});
      return true;
    });
    if(!result)return res.status(404).json({message:"Connection not found."});
    clearCachedTechRate(id);
    res.json({ok:true});
  });
  router.get("/audit",async(req,res)=>{
    const p=paging(req);
    const workspaceId=req.query.workspaceId===undefined?null:idSchema.parse(req.query.workspaceId);
    const filter=` WHERE (a.action ILIKE $1 OR coalesce(u.name,'') ILIKE $1 OR coalesce(a.reason,'') ILIKE $1) AND ($2='' OR a.outcome=$2) AND ($3::int IS NULL OR a.workspace_id=$3)`;
    const [items,count]=await Promise.all([
      pool.query(`SELECT a.*,u.name actor_name FROM platform_audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ${filter} ORDER BY a.id DESC LIMIT $4 OFFSET $5`,[p.search,p.status,workspaceId,p.pageSize,p.offset]),
      pool.query(`SELECT count(*)::int total FROM platform_audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ${filter}`,[p.search,p.status,workspaceId]),
    ]);
    res.json({items:items.rows,total:count.rows[0].total,page:p.page,pageSize:p.pageSize});
  });
  router.get("/settings",async(_req,res)=>{
    const {rows}=await pool.query("SELECT key,value,updated_at FROM platform_settings ORDER BY key");
    res.json({supportSessionMinutes:rows.find(r=>r.key==="supportSessionMinutes")?.value??15,
      supportNotice:rows.find(r=>r.key==="supportNotice")?.value??"Support access is read-only, time-limited, and audited."});
  });
  router.patch("/settings",requireRecentSignIn,async(req,res)=>{
    const data=z.object({supportSessionMinutes:z.number().int().min(1).max(30),supportNotice:z.string().trim().min(1).max(250),reason:reasonSchema}).parse(req.body);
    await transaction(async client=>{
      for(const key of ["supportSessionMinutes","supportNotice"] as const)
        await client.query(`INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2,updated_at=now()`,[key,JSON.stringify(data[key])]);
      await audit(client,req.user!.id,"platform.settings_updated",null,null,data.reason,{keys:["supportSessionMinutes","supportNotice"]});
    });
    res.json({ok:true});
  });
  router.get("/support",async(req,res)=>{
    if(!req.session.platformSupportId)return res.json({session:null});
    const {rows}=await pool.query(`SELECT s.id,s.workspace_id,w.name workspace_name,s.reason,s.expires_at
      FROM platform_support_sessions s JOIN workspaces w ON w.id=s.workspace_id
      WHERE s.id=$1 AND s.actor_user_id=$2 AND s.ended_at IS NULL AND s.expires_at>now() AND w.status='active'`,[req.session.platformSupportId,req.user!.id]);
    if(!rows[0])delete req.session.platformSupportId;
    res.json({session:rows[0]??null});
  });
  router.post("/support/start",requireRecentSignIn,async(req,res)=>{
    const workspaceId=idSchema.parse(req.body.workspaceId),reason=reasonSchema.parse(req.body.reason);
    const id=randomUUID();
    const exists=(await pool.query("SELECT id FROM workspaces WHERE id=$1 AND status='active'",[workspaceId])).rows[0];
    if(!exists)return res.status(409).json({message:"Workspace is unavailable or suspended."});
    await transaction(async client=>{
      await client.query("UPDATE platform_support_sessions SET ended_at=now() WHERE actor_user_id=$1 AND ended_at IS NULL",[req.user!.id]);
      const setting=(await client.query("SELECT value FROM platform_settings WHERE key='supportSessionMinutes'")).rows[0];
      const minutes=Math.min(30,Math.max(1,Number(setting?.value??15)));
      await client.query(`INSERT INTO platform_support_sessions(id,actor_user_id,workspace_id,reason,expires_at)
        VALUES($1,$2,$3,$4,now()+$5*interval '1 minute')`,[id,req.user!.id,workspaceId,reason,minutes]);
      await audit(client,req.user!.id,"support.started",workspaceId,null,reason,{minutes});
    });
    req.session.platformSupportId=id;
    res.json({ok:true});
  });
  router.post("/support/end",async(req,res)=>{
    const id=req.session.platformSupportId;
    if(id)await transaction(async client=>{
      const {rows}=await client.query("UPDATE platform_support_sessions SET ended_at=now() WHERE id=$1 AND actor_user_id=$2 AND ended_at IS NULL RETURNING workspace_id,reason",[id,req.user!.id]);
      if(rows[0])await audit(client,req.user!.id,"support.ended",rows[0].workspace_id,null,rows[0].reason);
    });
    delete req.session.platformSupportId;
    res.json({ok:true});
  });
  router.get("/support/content",async(req,res)=>{
    const id=req.session.platformSupportId;
    const session=id?(await pool.query(`SELECT s.workspace_id,s.reason FROM platform_support_sessions s JOIN workspaces w ON w.id=s.workspace_id
      WHERE s.id=$1 AND s.actor_user_id=$2 AND s.ended_at IS NULL AND s.expires_at>now() AND w.status='active'`,[id,req.user!.id])).rows[0]:null;
    if(!session)return res.status(403).json({message:"Start an authorized support session before accessing customer content."});
    if(req.query.workspaceId!==undefined&&Number(req.query.workspaceId)!==session.workspace_id)return res.status(403).json({message:"This workspace is outside the active support context."});
    const p=paging(req);
    const result=await transaction(async client=>{
      const items=await client.query(`SELECT id,title,customer_name,tenant_id,calculated_price,created_at
        FROM quotes WHERE workspace_id=$1 ORDER BY id DESC LIMIT $2 OFFSET $3`,[session.workspace_id,p.pageSize,p.offset]);
      const count=await client.query("SELECT count(*)::int total FROM quotes WHERE workspace_id=$1",[session.workspace_id]);
      await audit(client,req.user!.id,"support.quotes_viewed",session.workspace_id,null,session.reason,{page:p.page});
      return {items:items.rows,total:count.rows[0].total,page:p.page,pageSize:p.pageSize,workspaceId:session.workspace_id};
    });
    res.json(result);
  });
  router.use((error: unknown, _req: Request, res: import("express").Response, _next: import("express").NextFunction)=>{
    if(error instanceof z.ZodError)return res.status(400).json({message:error.errors[0]?.message??"Invalid request."});
    // Deliberately omit error messages and request bodies from logs and responses.
    res.status(500).json({message:"Platform administration request failed. No sensitive diagnostics are exposed."});
  });
  app.use("/api/platform-admin",(_req,res,next)=>{res.setHeader("Cache-Control","no-store");next();},router);
}
