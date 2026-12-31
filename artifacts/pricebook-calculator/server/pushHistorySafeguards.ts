/**
 * What may be done to a push history record: delete, retry, reverse or cancel (Phase 6G.12F.6C.1A.8A).
 *
 * Every decision is taken from the stored record while its row is locked, so a worker, a second request
 * or another instance cannot change the answer between the check and the action.
 *
 * A reversal is marked on the record itself (reverted_at set while status is not yet "reverted"). The mark is
 * removed only when it is certain nothing was written, so an interrupted reversal stays locked.
 *
 * Every operation names the states it accepts. Anything else, including a status added later, is refused.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import { pushHistory, type PushHistory } from "@shared/schema";
import type { NewPushHistory } from "./storage";
import { pool } from "./db";
import { audit } from "./platformSecurity";
import { pushQueue } from "./pushQueue";

export interface Refusal { status: 400 | 404 | 409; message: string }

/** Facts about a record that live outside its own row. */
export interface RecordFacts { reconciliationRequired: boolean; retryActive: boolean }

/**
 * Retry and Reversal are switched off until their execution-time and recovery protections are built and
 * accepted (6G.12F.6C.1A.8A.1). Not configurable by request or environment. Tests clear these to keep the
 * underlying code covered.
 */
export const heldOperations = { retry: true, reversal: true };
export const HELD_MESSAGE =
  "Retry and Revert are temporarily unavailable while additional safety checks are being built. " +
  "Your history and original prices are kept.";

const UNFINISHED: readonly string[] = ["pending", "in_progress"];
const RETRYABLE: readonly string[] = ["completed", "failed", "cancelled"];
const REVERSIBLE: readonly string[] = ["completed", "cancelled"];
const DELETABLE: readonly string[] = ["completed", "failed", "cancelled"];
const KNOWN_STATUSES: readonly string[] = [...UNFINISHED, "completed", "failed", "cancelled", "reverted"];
const BULK_TYPES: readonly string[] = ["update", "update_repair"];
const KNOWN_TYPES: readonly string[] = [...BULK_TYPES, "new_system", "new_repair"];

const isNewTask = (r: PushHistory) => r.pushType === "new_system" || r.pushType === "new_repair";
const isUnfinished = (r: PushHistory) => UNFINISHED.includes(r.status);
const no = (message: string, status: Refusal["status"] = 409): Refusal => ({ status, message });

const UNFINISHED_MESSAGE = "This push is still queued or running. Wait until it finishes, or cancel it first.";
const RETRY_ACTIVE_MESSAGE = "A retry of this push is already queued or running.";

/** Why the stored record can't be trusted to describe what happened, or null. */
export function inconsistentReason(r: PushHistory): string | null {
  if (!KNOWN_STATUSES.includes(r.status)) return "This record has an unrecognized status.";
  if (!KNOWN_TYPES.includes(r.pushType ?? "")) return "This record has an unrecognized operation type.";
  const counts = [r.processedCount, r.updatedCount, r.skippedCount, r.errorCount, r.ambiguousCount].map((n) => n ?? 0);
  if (counts.some((n) => n < 0) || (r.updatedCount ?? 0) > (r.processedCount ?? 0)) {
    return "The update counts on this record are inconsistent.";
  }
  if (!isUnfinished(r) && (r.workerId || r.leaseExpiresAt)) return "A worker may still be attached to this record.";
  if (r.status === "reverted" && !r.revertedAt) return "This record is marked reverted but has no reversal time.";
  return null;
}

/** Why the outcome of this record is not yet known for certain, or null. */
export function unresolvedReason(r: PushHistory, facts: RecordFacts): string | null {
  if (r.revertedAt && r.status !== "reverted") {
    return "A reversal of this push is in progress or did not finish. Check the prices in ServiceTitan.";
  }
  if ((r.ambiguousCount ?? 0) > 0) {
    return "Some price updates have an unknown outcome. Check them in ServiceTitan.";
  }
  if (r.status === "failed" && (r.externalWritesStarted || (r.updatedCount ?? 0) > 0 || r.originalValues)) {
    return "This push stopped after it began writing to ServiceTitan, so what changed is uncertain.";
  }
  if (facts.reconciliationRequired) {
    return "This operation requires reconciliation with ServiceTitan.";
  }
  return null;
}

/** True only if there is exactly one complete, valid original price for each update the record says it made. */
function hasCompleteEvidence(r: PushHistory): boolean {
  const price = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  try {
    const entries = JSON.parse(r.originalValues ?? "null");
    return Array.isArray(entries) && entries.length > 0 && entries.length === r.updatedCount
      && entries.every((e) => Number.isInteger(e?.serviceId) && e.serviceId > 0 && price(e.originalPrice) && price(e.newPrice))
      && new Set(entries.map((e) => e.serviceId)).size === entries.length;
  } catch {
    return false;
  }
}

export function retryRefusal(r: PushHistory, facts: RecordFacts): Refusal | null {
  if (isNewTask(r)) return no("A single new task can't be run again. Create it from Add New instead.", 400);
  if (isUnfinished(r)) return no(UNFINISHED_MESSAGE);
  if (r.status === "reverted") return no("This push has been reverted and can't be retried. Start a new push instead.");
  const inconsistent = inconsistentReason(r);
  if (inconsistent) return no(`Retry is unavailable. ${inconsistent}`);
  const unresolved = unresolvedReason(r, facts);
  if (unresolved) return no(`Retry is unavailable. ${unresolved}`);
  if (!RETRYABLE.includes(r.status)) return no("Only a finished push can be retried.");
  if (facts.retryActive) return no(RETRY_ACTIVE_MESSAGE);
  return null;
}

export function revertRefusal(r: PushHistory, facts: RecordFacts): Refusal | null {
  if (!r.originalValues) return no("No original values stored for this push. Cannot revert.", 400);
  if (r.status === "reverted") return no("This push has already been reverted.", 400);
  if (isUnfinished(r)) return no(UNFINISHED_MESSAGE);
  const inconsistent = inconsistentReason(r);
  if (inconsistent) return no(`Reversal is unavailable. ${inconsistent}`);
  const unresolved = unresolvedReason(r, facts);
  if (unresolved) return no(`Reversal is unavailable. ${unresolved}`);
  if (!REVERSIBLE.includes(r.status)) return no("Only a completed or cancelled push can be reverted.");
  if (!BULK_TYPES.includes(r.pushType ?? "")) return no("Only a bulk reprice can be reverted.");
  if (facts.retryActive) return no(RETRY_ACTIVE_MESSAGE);
  if (!hasCompleteEvidence(r)) {
    return no("Reversal is unavailable because the stored original prices are missing or incomplete for this push.");
  }
  return null;
}

/** Only a record that demonstrably never wrote to ServiceTitan may be deleted. */
export function deleteRefusal(r: PushHistory, facts: RecordFacts): Refusal | null {
  if (isUnfinished(r)) return no("A queued or running push can't be deleted. Cancel it and wait until it stops.");
  const inconsistent = inconsistentReason(r);
  if (inconsistent) return no(`This record can't be deleted. ${inconsistent}`);
  const unresolved = unresolvedReason(r, facts);
  if (unresolved) return no(`This record can't be deleted. ${unresolved}`);
  if (!DELETABLE.includes(r.status)) return no("Only a finished push can be deleted.");
  if (isNewTask(r) || r.originalValues || r.revertedAt || r.revertAudit || r.externalWritesStarted || (r.updatedCount ?? 0) > 0) {
    return no("This record is kept because it documents changes made in ServiceTitan.");
  }
  // Records from before the durable queue carry no reliable write marker.
  const neverClaimed = r.status === "cancelled" && r.cancelRequestedAt !== null;
  if (!neverClaimed && !((r.attemptCount ?? 0) > 0)) {
    return no("This record is kept because it can't be confirmed that nothing was changed in ServiceTitan.");
  }
  return null;
}

function retryOf(jobParams: string | null): number | null {
  try {
    return JSON.parse(jobParams ?? "null")?.retryOf ?? null;
  } catch {
    return null;
  }
}

/** Facts for many records at once. `db` is the locked transaction when a decision is being made. */
async function factsFor(records: PushHistory[], db: Pick<PoolClient, "query"> = pool): Promise<Map<number, RecordFacts>> {
  const operations = records.flatMap((r) => [`push-${r.id}`, `revert-${r.id}`]);
  const { rows: ambiguous } = await db.query(
    `SELECT operation_id FROM external_tenant_reservations
      WHERE status = 'ambiguous_reconciliation_required' AND operation_id = ANY($1::text[])`, [operations]);
  const flagged = new Set(ambiguous.map((r: any) => r.operation_id));
  const { rows: active } = await db.query(
    `SELECT job_params FROM push_history WHERE status IN ('pending', 'in_progress') AND tenant_id = ANY($1::int[])`,
    [Array.from(new Set(records.map((r) => r.tenantId)))]);
  const retried = new Set(active.map((r: any) => retryOf(r.job_params)));
  return new Map(records.map((r) => [r.id, {
    reconciliationRequired: flagged.has(`push-${r.id}`) || flagged.has(`revert-${r.id}`),
    retryActive: retried.has(r.id),
  }]));
}

export interface PushOutcome {
  kind: "success" | "not_priced" | "rejections" | "not_sent" | "uncertain" | "cancelled_before" | "cancelled_partway"
    | "interrupted" | "authorization" | "safety" | "errors" | "failed";
  label: string;
  message: string;
  /** Null when the record doesn't hold them. */
  counts: { confirmed: number; rejected: number; uncertain: number; notSent: number; notPriced?: number } | null;
}

const AUTHORIZATION_STOPS: readonly string[] = ["workspace_unavailable", "account_unavailable", "workspace_access_removed",
  "tenant_unavailable", "tenant_access_removed", "permission_removed", "destination_changed", "subscription_ineligible",
  "financial_policy_changed"];

/** How a finished bulk push ended, from the stored record only. */
export function pushOutcome(r: PushHistory, facts: RecordFacts): PushOutcome | null {
  if (!BULK_TYPES.includes(r.pushType ?? "") || isUnfinished(r) || r.status === "reverted") return null;
  let metrics: any = null;
  try { metrics = JSON.parse(r.metrics ?? "null"); } catch { /* treated as not recorded */ }
  const recorded = typeof metrics?.failedCount === "number";
  const confirmed = r.updatedCount ?? 0, uncertain = r.ambiguousCount ?? 0;
  const rejected: number = recorded ? metrics.rejectedCount ?? metrics.failedCount : 0;
  const notSent: number = recorded ? (metrics.cancelledCount ?? 0) + metrics.failedCount - rejected : 0;
  const notPriced: number = recorded ? metrics.blockedCount ?? 0 : 0;
  const counts = recorded ? { confirmed, rejected, uncertain, notSent, ...(notPriced > 0 ? { notPriced } : {}) } : null;
  const is = (kind: PushOutcome["kind"], label: string, message: string): PushOutcome => ({ kind, label, message, counts });
  const rest = confirmed > 0 ? "Confirmed prices were changed; the rest were not sent." : "No prices were confirmed as changed.";

  if (r.status === "failed" && r.externalWritesStarted && !recorded) {
    return is("interrupted", "Interrupted after sending",
      "This push was interrupted after it began sending. Some prices may have changed. Check them in ServiceTitan.");
  }
  if (uncertain > 0) {
    return is("uncertain", "Stopped with uncertain changes",
      `Some prices may or may not have changed. Check those services in ServiceTitan.${
        facts.reconciliationRequired ? " Further pushes for this ServiceTitan tenant are on hold." : ""}`);
  }
  const stop: string | undefined = metrics?.stopCode;
  if (stop === "cancelled" || (!stop && r.status === "cancelled")) {
    return confirmed + rejected > 0
      ? is("cancelled_partway", "Cancelled part-way", `Cancelled after sending began. ${rest}`)
      : is("cancelled_before", "Cancelled before sending", "Cancelled before any update was sent.");
  }
  if (stop && AUTHORIZATION_STOPS.includes(stop)) return is("authorization", "Stopped: authorization changed", `Authorization changed. ${rest}`);
  if (stop && stop !== "unknown_outcome") return is("safety", "Stopped by a safety check", `A safety check stopped this push. ${rest}`);
  if (r.status === "completed") {
    if (notPriced > 0) {
      return is("not_priced", "Completed with services not priced",
        `Some services were not priced because cost or service data is missing or invalid, so their prices were not changed.${
          rejected > 0 ? " ServiceTitan also rejected some updates." : ""} See the details below.`);
    }
    if (rejected > 0) return is("rejections", "Completed with rejections", "ServiceTitan rejected some updates, so those prices were not changed.");
    if (notSent > 0) return is("not_sent", "Completed with updates not sent", "Some updates were not sent. See the details below.");
    if ((r.errorCount ?? 0) > 0) return is("errors", "Completed with errors", "See the details below.");
    return is("success", "Completed successfully", "Every update sent was confirmed.");
  }
  return is("failed", "Failed", "See the details below.");
}

/** What the history screen may offer for each record. The routes check again under a row lock. */
export async function describeHistory(records: PushHistory[], allowed: { reprice: boolean; revert: boolean; admin: boolean }) {
  if (records.length === 0) return [];
  const facts = await factsFor(records);
  return records.map((r) => {
    const f = facts.get(r.id)!;
    return {
      ...r,
      outcome: pushOutcome(r, f),
      actions: {
        canDelete: allowed.admin && !deleteRefusal(r, f),
        canRetry: !heldOperations.retry && allowed.reprice && !retryRefusal(r, f),
        canRevert: !heldOperations.reversal && allowed.revert && !revertRefusal(r, f),
        canCancel: allowed.reprice && isUnfinished(r),
        held: heldOperations.retry || heldOperations.reversal ? HELD_MESSAGE : null,
        notice: isUnfinished(r) ? null
          : inconsistentReason(r)
            ?? unresolvedReason(r, f)
            ?? (r.originalValues && r.status !== "reverted" && !hasCompleteEvidence(r)
              ? "Reversal is unavailable because the stored original prices are missing or incomplete." : null),
      },
    };
  });
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Runs `work` with one record of this workspace locked against every other change. */
function withLockedRecord<T>(
  id: number,
  workspaceId: number,
  work: (client: PoolClient, record: PushHistory, facts: RecordFacts) => Promise<T>,
): Promise<T | { refusal: Refusal }> {
  return transaction(async (client) => {
    const { rowCount } = await client.query(
      `SELECT 1 FROM push_history ph JOIN tenants t ON t.id = ph.tenant_id
        WHERE ph.id = $1 AND t.workspace_id = $2 AND (ph.workspace_id IS NULL OR ph.workspace_id = $2)
        FOR UPDATE OF ph`, [id, workspaceId]);
    if (!rowCount) return { refusal: no("Push history item not found", 404) };
    // Read on the same connection: taking a second one while holding the lock could exhaust the pool.
    const [record] = await drizzle(client).select().from(pushHistory).where(eq(pushHistory.id, id));
    return work(client, record, (await factsFor([record], client)).get(id)!);
  });
}

const identity = (r: PushHistory) => ({ historyId: r.id, tenantId: r.tenantId, pushType: r.pushType, previousStatus: r.status });

export function deleteRecord(id: number, workspaceId: number, actorId: number) {
  return withLockedRecord(id, workspaceId, async (client, record, facts) => {
    const refusal = deleteRefusal(record, facts);
    if (refusal) return { refusal };
    await client.query("DELETE FROM push_history WHERE id = $1", [id]);
    await audit(client, actorId, "push_history.deleted", workspaceId, null, null, identity(record));
    return { refusal: null };
  });
}

/** Queues the retry while the original is locked, so only one retry or reversal can start from it. */
export function createRetry(id: number, workspaceId: number, build: (original: PushHistory) => NewPushHistory) {
  return withLockedRecord(id, workspaceId, async (client, record, facts) => {
    const refusal = heldOperations.retry ? no(HELD_MESSAGE) : retryRefusal(record, facts);
    if (refusal) return { refusal };
    const item = build(record);
    const params = JSON.parse(item.jobParams ?? "{}");
    const [created] = await drizzle(client).insert(pushHistory)
      .values({ ...item, workspaceId, jobParams: JSON.stringify({ ...params, retryOf: id }) })
      .returning();
    return { refusal: null, created };
  });
}

export function claimReversal(id: number, workspaceId: number, actorId: number | null) {
  return withLockedRecord(id, workspaceId, async (client, record, facts) => {
    const refusal = heldOperations.reversal ? no(HELD_MESSAGE) : revertRefusal(record, facts);
    if (refusal) return { refusal };
    await client.query("UPDATE push_history SET reverted_at = now(), reverted_by_user_id = $2 WHERE id = $1", [id, actorId]);
    return { refusal: null, record };
  });
}

/** Only for a reversal that certainly wrote nothing. */
export async function releaseReversal(id: number): Promise<void> {
  await pool.query(
    "UPDATE push_history SET reverted_at = NULL, reverted_by_user_id = NULL WHERE id = $1 AND status <> 'reverted'", [id]);
}

/** Cancels a push that no worker has claimed. Returns false if it was no longer queued. */
export function cancelQueued(id: number, workspaceId: number, actorId: number): Promise<boolean> {
  return transaction(async (client) => {
    const { rows: [row] } = await client.query(
      `SELECT id, tenant_id AS "tenantId", push_type AS "pushType", status FROM push_history
        WHERE id = $1 AND workspace_id = $2 AND status = 'pending' FOR UPDATE`, [id, workspaceId]);
    if (!row || !(await pushQueue.cancelQueuedJob(id, workspaceId, client))) return false;
    await audit(client, actorId, "push.cancelled_queued", workspaceId, null, null, identity(row));
    return true;
  });
}

/** Asks the running push of a tenant to stop. Returns how many were asked. */
export function cancelRunning(tenantId: number, workspaceId: number, actorId: number): Promise<number> {
  return transaction(async (client) => {
    // A push that finishes first is no longer in_progress once its row lock is obtained.
    const { rows } = await client.query(
      `SELECT id, tenant_id AS "tenantId", push_type AS "pushType", status FROM push_history
        WHERE tenant_id = $1 AND workspace_id = $2 AND status = 'in_progress' FOR UPDATE`, [tenantId, workspaceId]);
    if (rows.length === 0) return 0;
    await pushQueue.requestCancelForTenant(tenantId, workspaceId, client);
    for (const row of rows) {
      await audit(client, actorId, "push.cancel_requested", workspaceId, null, null, identity(row));
    }
    return rows.length;
  });
}
