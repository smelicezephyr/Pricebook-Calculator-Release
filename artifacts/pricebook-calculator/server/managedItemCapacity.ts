import { pool } from "./db";

export interface ManagedItemReservationResult {
  allowed: boolean;
  alreadyManaged: string[];
  newlyReserved: string[];
  currentCount: number;
  limit: number | null;
  remaining: number | null;
  message?: string;
}

export interface ManagedItemUsageSummary {
  workspaceId: number;
  activeCount: number;
  reservedCount: number;
  ambiguousCount: number;
  inactiveReleasedCount: number;
  deletedReleasedCount: number;
  totalCounted: number;
  limit: number | null;
  overLimit: boolean;
}

export interface AuthoritativeCatalogReconciliationResult {
  reconciled: boolean;
  skippedReason?: string;
  releasedInactiveCount: number;
  releasedDeletedCount: number;
  verifiedActiveCount: number;
  currentCounted: number;
  limit: number | null;
  overLimit: boolean;
}

/**
 * Atomically reserves managed pricebook item capacity for distinct ServiceTitan service IDs
 * scoped to (workspaceId, tenantId).
 *
 * Rules:
 * - Distinct externalServiceId per (workspaceId, tenantId) consumes at most 1 slot.
 * - Repricing an already managed service consumes 0 additional capacity.
 * - Duplicate/concurrent reservations for the same service ID are idempotent under a
 *   per-workspace PostgreSQL advisory transaction lock.
 * - Materials, equipment, saved quotes, and failed calculations are never counted.
 */
export async function reserveManagedItemCapacity(params: {
  workspaceId: number;
  tenantId: number;
  externalServiceIds: string[];
  limit: number | null;
  operationType: "create" | "reprice";
}): Promise<ManagedItemReservationResult> {
  const distinctIds = Array.from(
    new Set(params.externalServiceIds.map((s) => String(s).trim()).filter(Boolean)),
  );
  if (distinctIds.length === 0) {
    return {
      allowed: true,
      alreadyManaged: [],
      newlyReserved: [],
      currentCount: 0,
      limit: params.limit,
      remaining: params.limit,
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `managed-items:ws:${params.workspaceId}`,
    ]);

    const { rows: existingRows } = await client.query(
      `SELECT external_service_id
       FROM managed_pricebook_items
       WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = ANY($3::text[])
         AND status IN ('reserved', 'active', 'ambiguous')`,
      [params.workspaceId, params.tenantId, distinctIds],
    );
    const existingSet = new Set<string>(existingRows.map((r: any) => String(r.external_service_id)));
    const alreadyManaged = distinctIds.filter((id) => existingSet.has(id));
    const toReserve = distinctIds.filter((id) => !existingSet.has(id));

    const { rows: [countRow] } = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM managed_pricebook_items
       WHERE workspace_id = $1 AND status IN ('reserved', 'active', 'ambiguous')`,
      [params.workspaceId],
    );
    const currentCount = Number(countRow?.cnt ?? 0);

    if (params.limit !== null && currentCount + toReserve.length > params.limit) {
      await client.query("ROLLBACK");
      return {
        allowed: false,
        alreadyManaged,
        newlyReserved: [],
        currentCount,
        limit: params.limit,
        remaining: Math.max(0, params.limit - currentCount),
        message: `Managed pricebook item limit reached (${currentCount}/${params.limit} distinct ServiceTitan services). Upgrade your plan to add more services.`,
      };
    }

    for (const svcId of toReserve) {
      await client.query(
        `INSERT INTO managed_pricebook_items (workspace_id, tenant_id, external_service_id, status, first_operation_type, last_operation_at)
         VALUES ($1, $2, $3, 'reserved', $4, now())
         ON CONFLICT (workspace_id, tenant_id, external_service_id)
         DO UPDATE SET status = CASE
           WHEN managed_pricebook_items.status = 'active' THEN 'active'
           ELSE 'reserved'
         END, last_operation_at = now()`,
        [params.workspaceId, params.tenantId, svcId, params.operationType],
      );
    }

    if (alreadyManaged.length > 0) {
      await client.query(
        `UPDATE managed_pricebook_items
         SET last_operation_at = now()
         WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = ANY($3::text[])`,
        [params.workspaceId, params.tenantId, alreadyManaged],
      );
    }

    await client.query("COMMIT");
    const nextCount = currentCount + toReserve.length;
    return {
      allowed: true,
      alreadyManaged,
      newlyReserved: toReserve,
      currentCount: nextCount,
      limit: params.limit,
      remaining: params.limit === null ? null : Math.max(0, params.limit - nextCount),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function markManagedItemActive(params: {
  workspaceId: number;
  tenantId: number;
  externalServiceId: string;
  operationType?: "create" | "reprice";
}): Promise<void> {
  await pool.query(
    `INSERT INTO managed_pricebook_items (workspace_id, tenant_id, external_service_id, status, first_operation_type, last_operation_at)
     VALUES ($1, $2, $3, 'active', $4, now())
     ON CONFLICT (workspace_id, tenant_id, external_service_id)
     DO UPDATE SET status = 'active', last_operation_at = now()`,
    [params.workspaceId, params.tenantId, String(params.externalServiceId), params.operationType ?? "reprice"],
  );
}

/**
 * Turns the slot held for a task being created into the created service's slot, in one transaction, so the
 * slot is never free in between. On failure the held slot stays counted.
 */
export async function confirmManagedItemCreation(params: {
  workspaceId: number;
  tenantId: number;
  provisionalId: string;
  externalServiceId: string;
}): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`managed-items:ws:${params.workspaceId}`]);
    const scope = [params.workspaceId, params.tenantId];
    const tracked = await client.query(
      `UPDATE managed_pricebook_items SET status = 'active', last_operation_at = now()
       WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = $3`,
      [...scope, params.externalServiceId]);
    if (tracked.rowCount) {
      await client.query(
        "DELETE FROM managed_pricebook_items WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = $3 AND status = 'reserved'",
        [...scope, params.provisionalId]);
    } else {
      const renamed = await client.query(
        `UPDATE managed_pricebook_items SET external_service_id = $4, status = 'active', last_operation_at = now()
         WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = $3`,
        [...scope, params.provisionalId, params.externalServiceId]);
      if (!renamed.rowCount) {
        await client.query(
          `INSERT INTO managed_pricebook_items (workspace_id, tenant_id, external_service_id, status, first_operation_type, last_operation_at)
           VALUES ($1, $2, $3, 'active', 'create', now())`,
          [...scope, params.externalServiceId]);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function markManagedItemAmbiguous(params: {
  workspaceId: number;
  tenantId: number;
  externalServiceId: string;
}): Promise<void> {
  await pool.query(
    `UPDATE managed_pricebook_items
     SET status = CASE WHEN status = 'active' THEN 'active' ELSE 'ambiguous' END,
         last_operation_at = now()
     WHERE workspace_id = $1 AND tenant_id = $2 AND external_service_id = $3`,
    [params.workspaceId, params.tenantId, String(params.externalServiceId)],
  );
}

/**
 * Releases pending reservations when an external ServiceTitan write is confirmed to have failed
 * before creating or modifying the service. Never deletes already-active managed services.
 */
export async function releaseManagedItemReservations(params: {
  workspaceId: number;
  tenantId: number;
  externalServiceIds: string[];
}): Promise<void> {
  if (params.externalServiceIds.length === 0) return;
  await pool.query(
    `DELETE FROM managed_pricebook_items
     WHERE workspace_id = $1 AND tenant_id = $2
       AND external_service_id = ANY($3::text[])
       AND status = 'reserved'`,
    [params.workspaceId, params.tenantId, params.externalServiceIds.map(String)],
  );
}

export async function getManagedItemUsage(
  workspaceId: number,
  limit: number | null,
): Promise<ManagedItemUsageSummary> {
  const { rows: [row] } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'active')::int AS active_cnt,
       COUNT(*) FILTER (WHERE status = 'reserved')::int AS reserved_cnt,
       COUNT(*) FILTER (WHERE status = 'ambiguous')::int AS ambiguous_cnt,
       COUNT(*) FILTER (WHERE status = 'inactive')::int AS inactive_cnt,
       COUNT(*) FILTER (WHERE status = 'deleted')::int AS deleted_cnt
     FROM managed_pricebook_items
     WHERE workspace_id = $1`,
    [workspaceId],
  );
  const activeCount = Number(row?.active_cnt ?? 0);
  const reservedCount = Number(row?.reserved_cnt ?? 0);
  const ambiguousCount = Number(row?.ambiguous_cnt ?? 0);
  const inactiveReleasedCount = Number(row?.inactive_cnt ?? 0);
  const deletedReleasedCount = Number(row?.deleted_cnt ?? 0);
  const totalCounted = activeCount + reservedCount + ambiguousCount;
  return {
    workspaceId,
    activeCount,
    reservedCount,
    ambiguousCount,
    inactiveReleasedCount,
    deletedReleasedCount,
    totalCounted,
    limit,
    overLimit: limit !== null && totalCounted > limit,
  };
}

/**
 * Authoritatively reconciles managed pricebook item lifecycle against a COMPLETE ServiceTitan
 * catalog snapshot for a single (workspaceId, tenantId).
 *
 * Safety rules (Phase 6 Section 10 / P5-003):
 * - NEVER releases capacity if paginationComplete is false (API errors, partial pages, permission errors).
 * - Automatically transitions authoritatively verified inactive services to status='inactive'
 *   and authoritatively verified deleted services to status='deleted', freeing active capacity
 *   while preserving every historical row, quote, and audit record.
 * - Never touches 'reserved' or 'ambiguous' rows (those await explicit operation completion/reconciliation).
 * - If a previously inactive/deleted service is later reactivated, subsequent management operations
 *   must reacquire capacity via reserveManagedItemCapacity().
 */
export async function reconcileAuthoritativeServiceCatalog(params: {
  workspaceId: number;
  tenantId: number;
  paginationComplete: boolean;
  authoritativeActiveServiceIds: string[];
  authoritativeInactiveServiceIds?: string[];
  authoritativeDeletedServiceIds?: string[];
  limit: number | null;
}): Promise<AuthoritativeCatalogReconciliationResult> {
  if (!params.paginationComplete) {
    const usage = await getManagedItemUsage(params.workspaceId, params.limit);
    return {
      reconciled: false,
      skippedReason: "Incomplete catalog synchronization; no managed-item capacity was released.",
      releasedInactiveCount: 0,
      releasedDeletedCount: 0,
      verifiedActiveCount: usage.activeCount,
      currentCounted: usage.totalCounted,
      limit: params.limit,
      overLimit: usage.overLimit,
    };
  }

  const activeSet = new Set(params.authoritativeActiveServiceIds.map(String));
  const inactiveSet = new Set((params.authoritativeInactiveServiceIds ?? []).map(String));
  const explicitDeletedSet = new Set((params.authoritativeDeletedServiceIds ?? []).map(String));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `managed-items:ws:${params.workspaceId}`,
    ]);

    const { rows: trackedActive } = await client.query(
      `SELECT id, external_service_id
       FROM managed_pricebook_items
       WHERE workspace_id = $1 AND tenant_id = $2 AND status = 'active'`,
      [params.workspaceId, params.tenantId],
    );

    const toMarkInactive: number[] = [];
    const toMarkDeleted: number[] = [];
    const verifiedActive: number[] = [];

    for (const row of trackedActive) {
      const extId = String(row.external_service_id);
      if (activeSet.has(extId)) {
        verifiedActive.push(row.id);
      } else if (inactiveSet.has(extId)) {
        toMarkInactive.push(row.id);
      } else if (explicitDeletedSet.has(extId) || !activeSet.has(extId)) {
        // Complete authoritative catalog snapshot did not contain this active service -> deleted
        toMarkDeleted.push(row.id);
      }
    }

    if (verifiedActive.length > 0) {
      await client.query(
        `UPDATE managed_pricebook_items SET last_verified_at = now() WHERE id = ANY($1::int[])`,
        [verifiedActive],
      );
    }
    if (toMarkInactive.length > 0) {
      await client.query(
        `UPDATE managed_pricebook_items
         SET status = 'inactive', deactivated_at = now(), deactivation_reason = 'inactive_in_servicetitan', last_verified_at = now()
         WHERE id = ANY($1::int[])`,
        [toMarkInactive],
      );
    }
    if (toMarkDeleted.length > 0) {
      await client.query(
        `UPDATE managed_pricebook_items
         SET status = 'deleted', deactivated_at = now(), deactivation_reason = 'deleted_in_servicetitan', last_verified_at = now()
         WHERE id = ANY($1::int[])`,
        [toMarkDeleted],
      );
    }

    const { rows: [cntRow] } = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM managed_pricebook_items
       WHERE workspace_id = $1 AND status IN ('reserved', 'active', 'ambiguous')`,
      [params.workspaceId],
    );
    await client.query("COMMIT");

    const currentCounted = Number(cntRow?.cnt ?? 0);
    return {
      reconciled: true,
      releasedInactiveCount: toMarkInactive.length,
      releasedDeletedCount: toMarkDeleted.length,
      verifiedActiveCount: verifiedActive.length,
      currentCounted,
      limit: params.limit,
      overLimit: params.limit !== null && currentCounted > params.limit,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
