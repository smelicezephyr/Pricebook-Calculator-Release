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
  totalCounted: number;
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
        message: `Managed pricebook item limit reached (${currentCount}/${params.limit} distinct ServiceTitan services). Repricing existing managed services remains available, or upgrade your plan to add more services.`,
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
       COUNT(*) FILTER (WHERE status = 'ambiguous')::int AS ambiguous_cnt
     FROM managed_pricebook_items
     WHERE workspace_id = $1`,
    [workspaceId],
  );
  const activeCount = Number(row?.active_cnt ?? 0);
  const reservedCount = Number(row?.reserved_cnt ?? 0);
  const ambiguousCount = Number(row?.ambiguous_cnt ?? 0);
  const totalCounted = activeCount + reservedCount + ambiguousCount;
  return {
    workspaceId,
    activeCount,
    reservedCount,
    ambiguousCount,
    totalCounted,
    limit,
    overLimit: limit !== null && totalCounted > limit,
  };
}
