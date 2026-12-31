/**
 * Destination binding and execution-time authorization for queued bulk repricing (6G.12F.6C.1A.8B).
 *
 * At submission the server writes an execution snapshot into the job: who authorized it, for which workspace and
 * connection, against which ServiceTitan endpoint, with which pricing. The worker accepts nothing else. Every
 * decision is read from the database at the time it is made; nothing is taken from the browser, the session, the
 * account-wide role or another workspace. Anything that can't be established refuses the operation.
 *
 * The snapshot holds no credential. Client secret, client ID and application key may be rotated while a job waits.
 */
import { createHash } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { pushHistory, type PushHistory, type Tenant } from "@shared/schema";
import { isPushPermissionAllowed } from "@shared/pricing";
import { pool } from "./db";
import { storage, type NewPushHistory } from "./storage";
import { workspaceEntitlements } from "./billingState";
import { audit } from "./platformSecurity";
import { resolveServiceTitanDestination, type ServiceTitanDestination } from "./servicetitan";
import { effectiveWorkspaceAccess } from "./workspaceAuth";
import { pinExternalTenantReservation, renewExternalTenantReservation } from "./externalTenantLock";
import type { CreationGrant } from "./creationGrant";

export const SNAPSHOT_VERSION = 1;

export interface ExecutionSnapshot extends ServiceTitanDestination {
  version: number;
  workspaceId: number;
  tenantRecordId: number;
  externalTenantId: string;
  initiatingUserId: number;
  operation: "bulk_system_reprice" | "bulk_repair_reprice";
  formulaVersion: string;
  /** Fingerprint of the approved pricing inputs and category selection. */
  pricingDigest: string;
  /** True if the platform administrator's subscription exemption applied at submission. It grants no permission. */
  subscriptionExemption: boolean;
  submittedAt: string;
}

export type RefusalCode =
  | "snapshot_incomplete" | "workspace_unavailable" | "account_unavailable" | "workspace_access_removed"
  | "tenant_unavailable" | "tenant_access_removed" | "permission_removed" | "destination_changed"
  | "subscription_ineligible" | "financial_policy_changed" | "authorization_unavailable"
  // Found by the worker about its own hold on the job and the external tenant.
  | "cancelled" | "ownership_lost" | "reservation_lost" | "reconciliation_required"
  // Single-task creation and its image.
  | "capacity_unavailable" | "creation_expired";

export type ValidationStage =
  | "submission" | "claim" | "reclaim" | "before_requests" | "before_write_batch" | "before_write" | "before_write_retry";

export interface ExecutionRefusal { code: RefusalCode; message: string }

const MESSAGES: Record<RefusalCode, string> = {
  snapshot_incomplete: "The original job information is incomplete or has changed.",
  workspace_unavailable: "The workspace is not active.",
  account_unavailable: "The account that started this push is not active.",
  workspace_access_removed: "Workspace access was removed for the person who started this push.",
  tenant_unavailable: "The ServiceTitan connection is no longer available in this workspace.",
  tenant_access_removed: "Tenant access was removed for the person who started this push.",
  permission_removed: "Push permission to reprice was removed for the person who started this push.",
  destination_changed: "The ServiceTitan destination changed after this push was submitted.",
  subscription_ineligible: "The workspace subscription no longer permits bulk repricing.",
  financial_policy_changed: "",
  authorization_unavailable: "Authorization for this push could not be confirmed.",
  cancelled: "The push was cancelled.",
  ownership_lost: "The worker running this push no longer holds the job.",
  reservation_lost: "The exclusive hold on this ServiceTitan tenant was lost.",
  reconciliation_required: "This ServiceTitan tenant has an uncertain earlier write that needs reconciliation.",
  capacity_unavailable: "The managed-item capacity held for this task is no longer available.",
  creation_expired: "The time allowed for adding this image has passed.",
};
export const refuse = (code: RefusalCode, message = MESSAGES[code]): ExecutionRefusal => ({ code, message });

const operationFor = (pushType: string | null | undefined) =>
  pushType === "update" ? "bulk_system_reprice" as const : pushType === "update_repair" ? "bulk_repair_reprice" as const : null;

type JobRecord = Pick<PushHistory, "pushType" | "categoryIds" | "targetMePercent" | "salesTaxPercent" | "laborMode" | "laborHourlyRate"
  | "laborPercent" | "laborBurdenPercent" | "commissionPercent" | "commissionBurdenPercent" | "financingFeePercent" | "roundUp" | "skipZeroEquipment">;

/** Keys in a fixed order, so the same inputs always give the same fingerprint. */
const canonical = (value: unknown): string =>
  value === null || typeof value !== "object" ? JSON.stringify(value) ?? "null"
    : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;

/** Covers the job parameters and the columns the worker falls back to when a parameter is absent. */
function pricingDigest(record: JobRecord, { retryOf: _link, ...params }: Record<string, unknown>): string {
  const numbers = [record.targetMePercent, record.salesTaxPercent, record.laborHourlyRate, record.laborPercent, record.laborBurdenPercent,
    record.commissionPercent, record.commissionBurdenPercent, record.financingFeePercent].map(Number);
  return createHash("sha256").update(canonical({
    pushType: record.pushType, categoryIds: JSON.parse(record.categoryIds), numbers,
    laborMode: record.laborMode, roundUp: Boolean(record.roundUp), skipZeroEquipment: Boolean(record.skipZeroEquipment),
    // As stored: values JSON can't hold are already gone by the time the worker reads them.
    params: JSON.parse(JSON.stringify(params)),
  })).digest("hex");
}

const isText = (v: unknown) => typeof v === "string" && v.length > 0;

/** The job's parameters and snapshot, only if both are complete and agree with the record. */
export function readExecutionSnapshot(record: PushHistory): { snapshot: ExecutionSnapshot; params: Record<string, any> } | null {
  try {
    const stored = JSON.parse(record.jobParams ?? "null");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
    const { execution: s, ...params } = stored;
    const categories = JSON.parse(record.categoryIds);
    const complete = s && s.version === SNAPSHOT_VERSION
      && Number.isInteger(s.workspaceId) && s.workspaceId === record.workspaceId
      && Number.isInteger(s.tenantRecordId) && s.tenantRecordId === record.tenantId
      && Number.isInteger(s.initiatingUserId) && s.initiatingUserId === record.pushedByUserId
      && operationFor(record.pushType) !== null && s.operation === operationFor(record.pushType)
      && isText(s.externalTenantId) && isText(s.environment) && isText(s.apiBaseUrl) && isText(s.authUrl)
      && isText(s.formulaVersion) && s.formulaVersion === params.formulaVersion
      && typeof s.subscriptionExemption === "boolean" && isText(s.submittedAt)
      && Array.isArray(categories) && categories.length > 0
      && s.pricingDigest === pricingDigest(record, params);
    return complete ? { snapshot: s, params } : null;
  } catch {
    return null;
  }
}

/** Null if the connection's identity can't be used by this process at all. */
function destinationOf(tenant: Pick<Tenant, "tenantId" | "clientId">): ServiceTitanDestination | null {
  try {
    return resolveServiceTitanDestination(tenant);
  } catch {
    return null;
  }
}

/** Local test endpoints get a new port on every start, so only their environment is compared. */
export function sameDestination(snapshot: Pick<ExecutionSnapshot, "externalTenantId" | "environment" | "apiBaseUrl" | "authUrl">, tenant: Pick<Tenant, "tenantId" | "clientId">): boolean {
  const now = destinationOf(tenant);
  return now !== null && tenant.tenantId === snapshot.externalTenantId && now.environment === snapshot.environment
    && (now.environment === "synthetic" || (now.apiBaseUrl === snapshot.apiBaseUrl && now.authUrl === snapshot.authUrl));
}

export type ApprovedTarget = ServiceTitanDestination
  & Pick<ExecutionSnapshot, "workspaceId" | "tenantRecordId" | "externalTenantId" | "initiatingUserId" | "subscriptionExemption">;

/** Current account, workspace, membership, connection, destination, permission and coverage for one operation. */
async function checkAccess(snapshot: ApprovedTarget, operation: "reprice" | "add_new") {
  const denied = (code: RefusalCode) => ({ refusal: refuse(code), access: null, entitlements: null });
  const { rows: [now] } = await pool.query(
    `SELECT w.status AS workspace_status, w.owner_user_id, u.app_status, u.platform_role,
            m.user_id AS member_id, m.role AS workspace_role, m.app_role, m.push_permission,
            t.id AS tenant_row, t.workspace_id AS tenant_workspace_id, t.tenant_id AS external_tenant_id, t.client_id, t.is_active,
            EXISTS(SELECT 1 FROM user_tenant_access a WHERE a.user_id = $2 AND a.tenant_id = $3) AS assigned
       FROM (SELECT 1) one
       LEFT JOIN workspaces w ON w.id = $1
       LEFT JOIN users u ON u.id = $2
       LEFT JOIN workspace_memberships m ON m.workspace_id = $1 AND m.user_id = $2
       LEFT JOIN tenants t ON t.id = $3`,
    [snapshot.workspaceId, snapshot.initiatingUserId, snapshot.tenantRecordId]);
  if (now.workspace_status !== "active") return denied("workspace_unavailable");
  if (now.app_status !== "active") return denied("account_unavailable");

  const access = effectiveWorkspaceAccess(now.owner_user_id === snapshot.initiatingUserId,
    now.member_id === null ? undefined : { role: now.workspace_role, app_role: now.app_role, push_permission: now.push_permission });
  if (!access) return denied("workspace_access_removed");

  if (now.tenant_row === null || now.tenant_workspace_id !== snapshot.workspaceId || !now.is_active) return denied("tenant_unavailable");
  if (access.role !== "admin" && !now.assigned) return denied("tenant_access_removed");
  if (!isPushPermissionAllowed(access.role, access.pushPermission, operation)) return denied("permission_removed");
  if (!sameDestination(snapshot, { tenantId: now.external_tenant_id, clientId: now.client_id })) return denied("destination_changed");

  const exempt = snapshot.subscriptionExemption && now.platform_role === "super_admin";
  const entitlements = await workspaceEntitlements(snapshot.workspaceId, exempt);
  if (!entitlements.hasAccess
    || (operation === "reprice" && !entitlements.administratorExempt && entitlements.features?.bulkRepricing === false)) {
    return denied("subscription_ineligible");
  }

  return { refusal: null, access, entitlements };
}

/** Current authority for one approved bulk operation. The first failing condition is reported. */
async function checkAuthority(snapshot: ExecutionSnapshot, params: Record<string, any>): Promise<ExecutionRefusal | null> {
  const { refusal, access } = await checkAccess(snapshot, "reprice");
  if (refusal) return refusal;

  // The same restrictions the submission routes enforce, against today's settings.
  // Reading creates the workspace's defaults if absent; a simultaneous first read can lose that race, so read again.
  const settings = await storage.getSettings(snapshot.workspaceId).catch(() => storage.getSettings(snapshot.workspaceId));
  if (params.calculationMode === "gm" && access.role !== "admin" && access.role !== "manager") {
    const minimum = parseFloat(settings.grossMarginMinPercent || "0") || 0;
    if (minimum > 0 && !(Number(params.targetGmPercent) >= minimum - 1e-6)) {
      return refuse("financial_policy_changed", `The company minimum gross margin is now ${minimum}%, above the margin approved for this push.`);
    }
  }
  if (params.compensationSource === "temporary_manual_input" && access.role !== "admin" && !settings.allowManualTechRateOverride) {
    return refuse("financial_policy_changed", "Temporary manual technician pay rates are no longer permitted for the person who started this push.");
  }
  return null;
}

/**
 * The execution gate, shared by installation and repair. `connection` is the loaded connection that requests
 * will actually use; when given, it must itself point at the approved destination.
 */
export async function authorizeExecution(record: PushHistory, connection?: Tenant): Promise<ExecutionRefusal | null> {
  try {
    const job = readExecutionSnapshot(record);
    if (!job) return refuse("snapshot_incomplete");
    if (connection && (connection.workspaceId !== job.snapshot.workspaceId || !sameDestination(job.snapshot, connection))) {
      return refuse("destination_changed");
    }
    return await checkAuthority(job.snapshot, job.params);
  } catch (error) {
    console.error(`[PushAuthorization] Could not check history ${record.id}:`, error instanceof Error ? error.message : "unknown error");
    return refuse("authorization_unavailable");
  }
}

// ── Single-task creation ──────────────────────────────────────────────────

const CREATION_MESSAGES: Partial<Record<RefusalCode, string>> = {
  account_unavailable: "Your account is not active.",
  workspace_access_removed: "Your workspace access was removed.",
  tenant_access_removed: "Your access to this tenant was removed.",
  permission_removed: "Your permission to add new tasks was removed.",
  destination_changed: "The ServiceTitan destination changed after the request was made.",
  subscription_ineligible: "The workspace subscription no longer permits creating tasks.",
};

export interface CreationRequest {
  target: ApprovedTarget;
  /** The managed-item capacity held for the task that doesn't exist yet. */
  provisionalItemId: string;
  hold: { externalTenantKey: string; ownerToken: string };
}

const creationRefusal = (code: RefusalCode) => refuse(code, CREATION_MESSAGES[code] ?? MESSAGES[code]);

/** Asked before a creation request is sent, the first time and again. Anything that can't be established refuses it. */
export async function authorizeCreation({ target, provisionalItemId, hold }: CreationRequest): Promise<ExecutionRefusal | null> {
  const no = creationRefusal;
  try {
    const { refusal, entitlements } = await checkAccess(target, "add_new");
    if (refusal) return no(refusal.code);
    const limit = entitlements.administratorExempt ? null : entitlements.features?.pricebookItemLimit ?? null;
    const { rows: [item] } = await pool.query(
      `SELECT (SELECT status FROM managed_pricebook_items WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = $3) AS held,
              (SELECT count(*)::int FROM managed_pricebook_items WHERE workspace_id = $1 AND status IN ('reserved', 'active', 'ambiguous')) AS used`,
      [target.workspaceId, target.tenantRecordId, provisionalItemId]);
    if (item.held !== "reserved" || (limit !== null && item.used > limit)) return no("capacity_unavailable");
    if (!(await pinExternalTenantReservation(hold.externalTenantKey, hold.ownerToken))) return no("reservation_lost");
    return null;
  } catch (error) {
    console.error("[PushAuthorization] Could not check a task creation:", error instanceof Error ? error.message : "unknown error");
    return no("authorization_unavailable");
  }
}

/** Asked before each request that stores or attaches the image of a task this user just created. */
export async function authorizeImage(grant: CreationGrant, hold: CreationRequest["hold"]): Promise<ExecutionRefusal | null> {
  try {
    const { refusal } = await checkAccess(grant, "add_new");
    if (refusal) return creationRefusal(refusal.code);
    if (!(await renewExternalTenantReservation(hold.externalTenantKey, hold.ownerToken))) return creationRefusal("reservation_lost");
    // Last, so that waiting on sign-in, the checks above or a retry delay can't outlast the grant.
    if (!(grant.expiresAt > Date.now())) return creationRefusal("creation_expired");
    return null;
  } catch (error) {
    console.error("[PushAuthorization] Could not check an image upload:", error instanceof Error ? error.message : "unknown error");
    return creationRefusal("authorization_unavailable");
  }
}

export interface RefusalContext {
  stage: ValidationStage;
  historyId: number | null;
  workspaceId: number | null;
  tenantRecordId: number;
  userId: number | null;
  operation: string | null;
  confirmed?: number;
  attempted?: number;
  uncertain?: number;
}

/** Evidence of a refusal or interrupted push. Never carries credentials, provider responses or customer data. */
export async function auditRefusal(action: "push.execution_refused" | "push.execution_stopped", refusal: ExecutionRefusal, context: RefusalContext) {
  const write = (actor: number | null) => audit(pool, actor, action, context.workspaceId, null, null, {
    code: refusal.code, stage: context.stage, historyId: context.historyId, tenantId: context.tenantRecordId,
    initiatingUserId: context.userId, operation: context.operation,
    confirmed: context.confirmed ?? 0, attempted: context.attempted ?? 0, uncertain: context.uncertain ?? 0,
  }, "denied");
  try {
    // The account or workspace may no longer exist; the ids stay in the details.
    await write(context.userId).catch(() => write(null));
  } catch (error) {
    console.error(`[PushAuthorization] Refusal of history ${context.historyId} could not be audited:`, error instanceof Error ? error.message : "unknown error");
  }
}

// ── Submission and connection changes ─────────────────────────────────────

/**
 * Lock order for a connection: the tenant row is locked for reading while a job is queued against it, and for
 * update while the connection is changed, so neither can slip between the other's check and write.
 */
async function withTenantLock<T>(tenantRecordId: number, mode: "SHARE" | "UPDATE", work: (client: PoolClient, row: any) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [row] } = await client.query(
      `SELECT workspace_id, tenant_id, client_id, is_active FROM tenants WHERE id = $1 FOR ${mode}`, [tenantRecordId]);
    const result = await work(client, row);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

type Submission = { workspaceId: number; userId: number; tenant: Tenant; subscriptionExemption: boolean };
type Denied = { refusal: ExecutionRefusal & { status: 403 | 409 } };

async function deny(refusal: ExecutionRefusal, context: Submission, operation: string | null): Promise<Denied> {
  await auditRefusal("push.execution_refused", refusal, {
    stage: "submission", historyId: null, workspaceId: context.workspaceId, tenantRecordId: context.tenant.id,
    userId: context.userId, operation,
  });
  return { refusal: { ...refusal, status: ["destination_changed", "snapshot_incomplete"].includes(refusal.code) ? 409 : 403 } };
}

/** Checks current authority for a new job and attaches its execution snapshot. Queues nothing. */
export async function prepareSubmission(
  item: NewPushHistory,
  context: Submission,
): Promise<Denied | { refusal: null; item: NewPushHistory; snapshot: ExecutionSnapshot; params: object }> {
  const { execution: _ignored, ...params } = JSON.parse(item.jobParams ?? "{}");
  const operation = operationFor(item.pushType);
  // Never fill in what the job doesn't say, for example when building from an older record.
  if (!isText(params.formulaVersion) || !isText(params.calculationMode)) return deny(refuse("snapshot_incomplete"), context, operation);
  const snapshot: ExecutionSnapshot = {
    version: SNAPSHOT_VERSION,
    workspaceId: context.workspaceId,
    tenantRecordId: context.tenant.id,
    externalTenantId: context.tenant.tenantId,
    ...resolveServiceTitanDestination(context.tenant),
    initiatingUserId: context.userId,
    operation: operation!,
    formulaVersion: params.formulaVersion,
    pricingDigest: pricingDigest(item as unknown as JobRecord, params),
    subscriptionExemption: context.subscriptionExemption,
    submittedAt: new Date().toISOString(),
  };
  const refusal = await checkAuthority(snapshot, params);
  if (refusal) return deny(refusal, context, operation);
  return {
    refusal: null, snapshot, params,
    item: { ...item, pushedByUserId: context.userId, jobParams: JSON.stringify({ ...params, execution: snapshot }) },
  };
}

/** Authorizes a new bulk push and queues it. */
export async function queueAuthorizedPush(item: NewPushHistory, context: Submission): Promise<Denied | { refusal: null; historyId: number }> {
  const prepared = await prepareSubmission(item, context);
  if (prepared.refusal) return prepared;
  const historyId = await withTenantLock(context.tenant.id, "SHARE", async (client, row) => {
    if (!row || row.workspace_id !== context.workspaceId
      || !sameDestination(prepared.snapshot, { tenantId: row.tenant_id, clientId: row.client_id })) return null;
    const [created] = await drizzle(client).insert(pushHistory)
      .values({ ...prepared.item, workspaceId: context.workspaceId }).returning({ id: pushHistory.id });
    return created.id;
  });
  if (historyId === null) return deny(refuse("destination_changed"), context, prepared.snapshot.operation);
  return { refusal: null, historyId };
}

export const ACTIVE_PUSH_MESSAGE =
  "A push is queued or running for this connection. Cancel it or wait until it finishes before changing the ServiceTitan tenant ID or environment, or removing the connection.";

/**
 * Runs a change to a connection unless it would redirect or remove one that has queued or running work.
 * `next` is the connection's identity afterwards, or null if it is being removed. Returns false if refused.
 */
export function changeConnection(
  tenantRecordId: number,
  next: { tenantId?: string; clientId?: string } | null,
  apply: (db: ReturnType<typeof drizzle>) => Promise<void>,
): Promise<boolean> {
  return withTenantLock(tenantRecordId, "UPDATE", async (client, row) => {
    const redirects = !row || next === null || (() => {
      const before = destinationOf({ tenantId: row.tenant_id, clientId: row.client_id })?.environment;
      const tenantId = next.tenantId ?? row.tenant_id;
      return tenantId !== row.tenant_id
        || destinationOf({ tenantId, clientId: next.clientId ?? row.client_id })?.environment !== before;
    })();
    if (redirects) {
      const active = await client.query("SELECT 1 FROM push_history WHERE tenant_id = $1 AND status IN ('pending', 'in_progress') LIMIT 1", [tenantRecordId]);
      if (active.rowCount) return false;
    }
    await apply(drizzle(client));
    return true;
  });
}

/** The job's snapshot is for the server only. */
export function withoutSnapshot<T extends { jobParams: string | null }>(record: T): T {
  try {
    const params = JSON.parse(record.jobParams ?? "null");
    if (!params?.execution) return record;
    const { execution: _hidden, ...rest } = params;
    return { ...record, jobParams: JSON.stringify(rest) };
  } catch {
    return { ...record, jobParams: null };
  }
}
