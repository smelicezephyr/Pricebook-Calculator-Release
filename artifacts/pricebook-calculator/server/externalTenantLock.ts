import { randomUUID } from "node:crypto";
import { DB_NOW, pool, withRowsLocked } from "./db";

export type ExternalOperationType =
  | "bulk_system_push"
  | "bulk_repair_push"
  | "create_service"
  | "revert_push";

export interface ExternalTenantReservation {
  externalTenantKey: string;
  operationType: ExternalOperationType;
  operationId: string;
  ownerToken: string;
  workspaceId: number | null;
  tenantDbId: number | null;
  initiatedByUserId: number | null;
  status: "active" | "ambiguous_reconciliation_required";
  leaseExpiresAt: Date;
  heartbeatAt: Date;
  ambiguityReason: string | null;
}

export type ReservationAcquireResult =
  | { acquired: true; reservation: ExternalTenantReservation }
  | {
      acquired: false;
      conflict: {
        externalTenantKey: string;
        operationType: string;
        operationId: string;
        status: string;
        leaseExpiresAt: Date;
        ambiguityReason: string | null;
      };
    };

export const DEFAULT_RESERVATION_LEASE_MS = 120_000;

const CREATION_IN_FLIGHT = "A task creation is waiting for ServiceTitan to answer.";

/**
 * Builds a canonical external ServiceTitan tenant key incorporating environment
 * so separate workspaces targeting the same external ServiceTitan tenant coordinate
 * atomically, while distinct environments (e.g. integration vs production) remain independent.
 */
export function buildExternalTenantKey(externalTenantId: string, environment?: string | null): string {
  const env = (environment || "production").trim().toLowerCase();
  return `${env}:${String(externalTenantId).trim()}`;
}

function mapRow(row: any): ExternalTenantReservation {
  return {
    externalTenantKey: row.external_tenant_key,
    operationType: row.operation_type,
    operationId: row.operation_id,
    ownerToken: row.owner_token,
    workspaceId: row.workspace_id ?? null,
    tenantDbId: row.tenant_db_id ?? null,
    initiatedByUserId: row.initiated_by_user_id ?? null,
    status: row.status,
    leaseExpiresAt: new Date(row.lease_expires_at),
    heartbeatAt: new Date(row.heartbeat_at),
    ambiguityReason: row.ambiguity_reason ?? null,
  };
}

/**
 * Atomically acquires an exclusive PostgreSQL-backed reservation for an external ServiceTitan tenant.
 * - Uses a single atomic INSERT ... ON CONFLICT DO UPDATE ... WHERE status = 'active' AND lease_expires_at <= NOW().
 * - Never holds a database transaction open across external HTTP calls.
 * - Refuses acquisition if an active unexpired reservation exists OR if a previous operation is in
 *   'ambiguous_reconciliation_required' status (even after lease expiration) until explicitly reconciled.
 */
export async function acquireExternalTenantReservation(params: {
  externalTenantId: string;
  environment?: string | null;
  operationType: ExternalOperationType;
  operationId: string;
  workspaceId?: number | null;
  tenantDbId?: number | null;
  initiatedByUserId?: number | null;
  leaseDurationMs?: number;
  ownerToken?: string;
}): Promise<ReservationAcquireResult> {
  const key = buildExternalTenantKey(params.externalTenantId, params.environment);
  const ownerToken = params.ownerToken ?? `res-${randomUUID()}`;
  const leaseMs = Math.max(1000, params.leaseDurationMs ?? DEFAULT_RESERVATION_LEASE_MS);
  const newLease = `${DB_NOW} + make_interval(secs => $8)`;

  // A creation that never settled its hold (the process died, or uncertainty couldn't be recorded). No request
  // can still be running after this long.
  await pool.query(
    `UPDATE external_tenant_reservations
     SET status = 'ambiguous_reconciliation_required', ambiguity_reason = 'A task creation never reported its outcome.', updated_at = ${DB_NOW}
     WHERE external_tenant_key = $1 AND status = 'active' AND ambiguity_reason = $2
       AND heartbeat_at <= ${DB_NOW} - interval '10 minutes'`,
    [key, CREATION_IN_FLIGHT],
  );

  // ON CONFLICT locks the existing row before evaluating the condition and assignments, so expiry and the
  // new lease are both judged after any wait.
  const { rows } = await pool.query(
    `INSERT INTO external_tenant_reservations (
       external_tenant_key, operation_type, operation_id, owner_token,
       workspace_id, tenant_db_id, initiated_by_user_id,
       status, lease_expires_at, heartbeat_at, ambiguity_reason, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', ${newLease}, ${DB_NOW}, NULL, ${DB_NOW}, ${DB_NOW})
     ON CONFLICT (external_tenant_key) DO UPDATE SET
       operation_type = EXCLUDED.operation_type,
       operation_id = EXCLUDED.operation_id,
       owner_token = EXCLUDED.owner_token,
       workspace_id = EXCLUDED.workspace_id,
       tenant_db_id = EXCLUDED.tenant_db_id,
       initiated_by_user_id = EXCLUDED.initiated_by_user_id,
       status = 'active',
       lease_expires_at = ${newLease},
       heartbeat_at = ${DB_NOW},
       ambiguity_reason = NULL,
       updated_at = ${DB_NOW}
     WHERE external_tenant_reservations.status = 'active'
       AND external_tenant_reservations.lease_expires_at <= ${DB_NOW}
     RETURNING *`,
    [
      key,
      params.operationType,
      params.operationId,
      ownerToken,
      params.workspaceId ?? null,
      params.tenantDbId ?? null,
      params.initiatedByUserId ?? null,
      leaseMs / 1000,
    ],
  );

  if (rows.length > 0 && rows[0].owner_token === ownerToken) {
    return { acquired: true, reservation: mapRow(rows[0]) };
  }

  const { rows: existingRows } = await pool.query(
    `SELECT external_tenant_key, operation_type, operation_id, status, lease_expires_at, ambiguity_reason
     FROM external_tenant_reservations
     WHERE external_tenant_key = $1`,
    [key],
  );
  const existing = existingRows[0];
  return {
    acquired: false,
    conflict: existing
      ? {
          externalTenantKey: existing.external_tenant_key,
          operationType: existing.operation_type,
          operationId: existing.operation_id,
          status: existing.status,
          leaseExpiresAt: new Date(existing.lease_expires_at),
          ambiguityReason: existing.ambiguity_reason ?? null,
        }
      : {
          externalTenantKey: key,
          operationType: "unknown",
          operationId: "unknown",
          status: "active",
          leaseExpiresAt: new Date(Date.now() + leaseMs),
          ambiguityReason: null,
        },
  };
}

/**
 * Ownership fence verified immediately before external write dispatch.
 */
export async function verifyExternalTenantReservation(
  externalTenantKey: string,
  ownerToken: string,
): Promise<boolean> {
  return withRowsLocked(LOCK_FOR_CHECK, [externalTenantKey], async (client) => {
    const { rows } = await client.query(
      `SELECT 1 FROM external_tenant_reservations
       WHERE external_tenant_key = $1
         AND owner_token = $2
         AND status = 'active'
         AND lease_expires_at > ${DB_NOW}`,
      [externalTenantKey, ownerToken],
    );
    return rows.length > 0;
  });
}

export async function renewExternalTenantReservation(
  externalTenantKey: string,
  ownerToken: string,
  leaseDurationMs: number = DEFAULT_RESERVATION_LEASE_MS,
): Promise<boolean> {
  return withRowsLocked(LOCK_FOR_CHANGE, [externalTenantKey], async (client) => {
    const { rowCount } = await client.query(
      `UPDATE external_tenant_reservations
       SET lease_expires_at = ${DB_NOW} + make_interval(secs => $3), heartbeat_at = ${DB_NOW}, updated_at = ${DB_NOW}
       WHERE external_tenant_key = $1
         AND owner_token = $2
         AND status = 'active'
         AND lease_expires_at > ${DB_NOW}`,
      [externalTenantKey, ownerToken, Math.max(1000, leaseDurationMs) / 1000],
    );
    return (rowCount ?? 0) > 0;
  });
}

/**
 * The last ownership check before a task creation is sent. The hold can't lapse afterwards, so an outcome that
 * is never recorded can't be taken over. Release or ambiguity marking by the owner ends it.
 */
export async function pinExternalTenantReservation(externalTenantKey: string, ownerToken: string): Promise<boolean> {
  return withRowsLocked(LOCK_FOR_CHANGE, [externalTenantKey], async (client) => {
    const { rowCount } = await client.query(
      `UPDATE external_tenant_reservations
       SET lease_expires_at = ${DB_NOW} + interval '100 years', heartbeat_at = ${DB_NOW}, updated_at = ${DB_NOW}, ambiguity_reason = $3
       WHERE external_tenant_key = $1
         AND owner_token = $2
         AND status = 'active'
         AND lease_expires_at > ${DB_NOW}`,
      [externalTenantKey, ownerToken, CREATION_IN_FLIGHT],
    );
    return (rowCount ?? 0) > 0;
  });
}

const LOCK_FOR_CHECK = "SELECT 1 FROM external_tenant_reservations WHERE external_tenant_key = $1 FOR SHARE";
const LOCK_FOR_CHANGE = "SELECT 1 FROM external_tenant_reservations WHERE external_tenant_key = $1 FOR UPDATE";

export async function isExternalTenantAwaitingReconciliation(externalTenantKey: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT 1 FROM external_tenant_reservations WHERE external_tenant_key = $1 AND status = 'ambiguous_reconciliation_required'",
    [externalTenantKey],
  );
  return rows.length > 0;
}

/**
 * Transitions an active reservation into 'ambiguous_reconciliation_required' so no conflicting
 * external mutation can begin until an operator reconciles the uncertain external outcome.
 */
export async function markExternalTenantReservationAmbiguous(
  externalTenantKey: string,
  ownerToken: string,
  reason: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE external_tenant_reservations
     SET status = 'ambiguous_reconciliation_required',
         ambiguity_reason = $3,
         updated_at = NOW()
     WHERE external_tenant_key = $1
       AND owner_token = $2`,
    [externalTenantKey, ownerToken, reason],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Safely releases an active reservation fenced by owner_token.
 * Never deletes another worker's reservation or clears an ambiguous reservation.
 */
export async function releaseExternalTenantReservation(
  externalTenantKey: string,
  ownerToken: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `DELETE FROM external_tenant_reservations
     WHERE external_tenant_key = $1
       AND owner_token = $2
       AND status = 'active'`,
    [externalTenantKey, ownerToken],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Explicit operator reconciliation of an ambiguous reservation after external state review.
 */
export async function reconcileAmbiguousExternalTenantReservation(
  externalTenantKey: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `DELETE FROM external_tenant_reservations
     WHERE external_tenant_key = $1
       AND status = 'ambiguous_reconciliation_required'`,
    [externalTenantKey],
  );
  return (rowCount ?? 0) > 0;
}
