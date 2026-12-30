import { EventEmitter } from "events";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { and, eq, sql } from "drizzle-orm";
import { DB_NOW, pool, withRowsLocked } from "./db";
import { drizzle } from "drizzle-orm/node-postgres";
import { pushHistory, type PushHistory } from "@shared/schema";

const DEFAULT_MAX_CONCURRENT_PUSHES = 3;
const MIN_CONCURRENT_PUSHES = 1;
const MAX_ALLOWED_CONCURRENT_PUSHES = 10;

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export const MAX_CONCURRENT_PUSHES = parseBoundedInt(
  process.env.PUSH_MAX_CONCURRENT_TENANTS,
  DEFAULT_MAX_CONCURRENT_PUSHES,
  MIN_CONCURRENT_PUSHES,
  MAX_ALLOWED_CONCURRENT_PUSHES,
);

export const DEFAULT_LEASE_DURATION_MS = parseBoundedInt(
  process.env.PUSH_WORKER_LEASE_MS,
  120_000,
  5_000,
  600_000,
);

export const MAX_JOB_ATTEMPTS = 3;
// Anti-starvation threshold: lower-tier jobs waiting longer than this receive priority parity
export const DEFAULT_PRIORITY_STARVATION_GUARD_MS = 5 * 60 * 1000;

// Stable advisory lock key for atomic push job claiming across autoscale instances
const PUSH_CLAIM_LOCK_KEY = 948271;

// A time passed in (tests simulating the future) wins; otherwise the database clock decides.
const AT_1 = `COALESCE($1::timestamp, ${DB_NOW})`;
const LOCK_JOB = "SELECT id FROM push_history WHERE id = $1 FOR UPDATE";
const LOCK_JOB_FOR_CHECK = "SELECT id FROM push_history WHERE id = $1 FOR SHARE";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason: string;
    isRateLimited: boolean;
    statusCode: number | null;
  }) => void;
}

export interface RetryClassification {
  isTransient: boolean;
  isRateLimited: boolean;
  isGatewayError: boolean;
  isSnapshotIsolation: boolean;
  isNetworkError: boolean;
  isAmbiguous: boolean;
  statusCode: number | null;
  retryAfterMs: number | null;
  reason: string;
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  // Delta-seconds format: e.g. "5" or "1.5"
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.round(secs * 1000), 60_000);
    }
    return null;
  }

  // HTTP-date format: e.g. "Wed, 21 Oct 2026 07:28:00 GMT"
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    return Math.max(0, Math.min(delta, 60_000));
  }

  return null;
}

export function classifyError(error: any): RetryClassification {
  const msg = String(error?.message ?? "").toLowerCase();
  const causeCode = String(error?.cause?.code ?? error?.code ?? "").toLowerCase();
  const causeMsg = String(error?.cause?.message ?? "").toLowerCase();
  const combined = `${msg} ${causeCode} ${causeMsg}`;

  const parsedStatus =
    typeof error?.status === "number"
      ? error.status
      : (() => {
          const m = msg.match(/\((\d{3})\)/);
          return m ? Number(m[1]) : null;
        })();

  const isRateLimited =
    parsedStatus === 429 ||
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests");

  // 408 and 500/502/503/504/520-524: Cloudflare and ServiceTitan transient infra failures
  const isGatewayError =
    parsedStatus === 408 ||
    parsedStatus === 500 ||
    parsedStatus === 502 ||
    parsedStatus === 503 ||
    parsedStatus === 504 ||
    (parsedStatus !== null && parsedStatus >= 520 && parsedStatus <= 524) ||
    msg.includes("(408)") ||
    msg.includes("(500)") ||
    msg.includes("(502)") ||
    msg.includes("(503)") ||
    msg.includes("(504)") ||
    /\(52[0-4]\)/.test(msg);

  const isSnapshotIsolation =
    msg.includes("snapshot isolation") ||
    msg.includes("ddl statement");

  const isNetworkError =
    msg.includes("fetch failed") ||
    msg.includes("timeout after") ||
    msg.includes("network timeout") ||
    msg.includes("other side closed") ||
    msg.includes("socket hang up") ||
    combined.includes("econnreset") ||
    combined.includes("etimedout") ||
    combined.includes("econnrefused") ||
    combined.includes("epipe") ||
    combined.includes("enotfound") ||
    combined.includes("eai_again") ||
    combined.includes("und_err_socket") ||
    combined.includes("und_err_connect_timeout") ||
    combined.includes("und_err_headers_timeout") ||
    combined.includes("und_err_body_timeout") ||
    error?.name === "AbortError" ||
    error?.name === "TimeoutError";

  const explicitlyNonRetryable = error?.retryable === false;
  const isPermanentClientError =
    parsedStatus !== null &&
    parsedStatus >= 400 &&
    parsedStatus < 500 &&
    parsedStatus !== 408 &&
    parsedStatus !== 429;

  const isTransient =
    !explicitlyNonRetryable &&
    !isPermanentClientError &&
    (isRateLimited || isGatewayError || isSnapshotIsolation || isNetworkError);

  const isAmbiguous = Boolean(error?.ambiguous) || isNetworkError || parsedStatus === 504 || parsedStatus === 502 || parsedStatus === 408;

  const retryAfterMs =
    typeof error?.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0
      ? Math.min(error.retryAfterMs, 60_000)
      : null;

  const reason = isRateLimited
    ? "Rate limited (429)"
    : isGatewayError
    ? `Gateway error (${parsedStatus ?? "5xx"})`
    : isNetworkError
    ? `Network error (${causeCode || error?.name || "fetch failed"})`
    : isSnapshotIsolation
    ? "Snapshot isolation conflict"
    : parsedStatus !== null
    ? `HTTP ${parsedStatus}`
    : "Non-retryable error";

  return {
    isTransient,
    isRateLimited,
    isGatewayError,
    isSnapshotIsolation,
    isNetworkError,
    isAmbiguous,
    statusCode: parsedStatus,
    retryAfterMs,
    reason,
  };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err: any = new Error("Operation cancelled during retry backoff");
      err.name = "AbortError";
      err.retryable = false;
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err: any = new Error("Operation cancelled during retry backoff");
      err.name = "AbortError";
      err.retryable = false;
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetriesOrOptions: number | RetryOptions = 3,
  baseDelayMsArg: number = 1000,
): Promise<T> {
  const opts: RetryOptions =
    typeof maxRetriesOrOptions === "number"
      ? { maxRetries: maxRetriesOrOptions, baseDelayMs: baseDelayMsArg }
      : maxRetriesOrOptions;

  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 30_000;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.signal?.aborted) {
      const err: any = new Error("Operation cancelled");
      err.name = "AbortError";
      err.retryable = false;
      throw err;
    }
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      const classification = classifyError(error);

      if (!classification.isTransient || attempt === maxRetries) {
        throw error;
      }

      const delayBase = classification.isNetworkError
        ? Math.max(baseDelayMs, 1500)
        : classification.isGatewayError || classification.isSnapshotIsolation
        ? Math.max(baseDelayMs, 1500)
        : baseDelayMs;

      const exponentialDelay = Math.min(delayBase * Math.pow(2, attempt), maxDelayMs);
      const jitter = Math.floor(Math.random() * Math.min(300, Math.max(50, exponentialDelay * 0.25)));
      const delayMs =
        classification.retryAfterMs !== null
          ? Math.min(classification.retryAfterMs + jitter, 60_000)
          : Math.min(exponentialDelay + jitter, maxDelayMs);

      opts.onRetry?.({
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        reason: classification.reason,
        isRateLimited: classification.isRateLimited,
        statusCode: classification.statusCode,
      });

      console.log(
        `[Retry] ${classification.reason}. Attempt ${attempt + 1}/${maxRetries}. Waiting ${delayMs}ms...`,
      );
      await sleepWithAbort(delayMs, opts.signal);
    }
  }

  throw lastError;
}

interface QueuedPush {
  tenantId: number;
  historyId: number;
  workspaceId?: number | null;
}

export interface ClaimedPushJob {
  id: number;
  workspaceId: number | null;
  tenantId: number;
  attemptCount: number;
  workerId: string;
  leaseExpiresAt: Date;
}

/** One claim of one job. The same process claiming the job again gets a higher attempt count. */
export type PushClaim = Pick<ClaimedPushJob, "id" | "workerId" | "attemptCount">;

/** What an execution knows about writes it has already sent. */
export interface DispatchedEvidence {
  processedCount: number;
  updatedCount: number;
  skippedCount: number;
  ambiguousCount: number;
  originalValues: string | null;
  errorMessages: string | null;
}

export interface LeaseRecoverySummary {
  requeuedIds: number[];
  failedAmbiguousIds: number[];
}

export interface DurableQueueStatus {
  activeCount: number;
  deploymentActiveCount: number;
  queueLength: number;
  maxConcurrent: number;
  canStart: boolean;
  active: Array<{ tenantId: number; historyId: number; workspaceId: number | null; workerId: string | null }>;
  queued: Array<{ tenantId: number; historyId: number; workspaceId: number | null }>;
}

class PushQueue extends EventEmitter {
  readonly workerId: string;
  private activePushes: Map<number, number> = new Map(); // local tenantId -> historyId
  private tenantQueues: Map<number, QueuedPush[]> = new Map();
  private globalQueue: QueuedPush[] = [];
  // Which execution the local record for a tenant belongs to, so an older one can't remove a newer one's.
  private executions: Map<number, ClaimedPushJob> = new Map();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private draining = false;
  private jobRunner: ((job: ClaimedPushJob) => Promise<void>) | null = null;

  constructor() {
    super();
    this.workerId = `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  }

  setJobRunner(runner: (job: ClaimedPushJob) => Promise<void>): void {
    this.jobRunner = runner;
  }

  startWorkerLoop(pollIntervalMs = 2000): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.triggerDrain();
    }, pollIntervalMs);
    if (typeof this.pollTimer.unref === "function") {
      this.pollTimer.unref();
    }
    // Kick off an immediate recovery + drain on startup
    void this.triggerDrain();
  }

  stopWorkerLoop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async triggerDrain(maxConcurrent = MAX_CONCURRENT_PUSHES): Promise<void> {
    if (!this.jobRunner || this.draining) return;
    this.draining = true;
    try {
      while (true) {
        const claimed = await this.claimNextJob(this.workerId, { maxConcurrent });
        if (!claimed) break;
        const runner = this.jobRunner;
        this.activePushes.set(claimed.tenantId, claimed.id);
        this.executions.set(claimed.tenantId, claimed);
        void runner(claimed)
          .catch((err) => {
            console.error(`[PushQueue] Worker ${this.workerId} unhandled error on job ${claimed.id}:`, err);
          })
          .finally(() => {
            if (this.executions.get(claimed.tenantId) === claimed) {
              this.executions.delete(claimed.tenantId);
              this.activePushes.delete(claimed.tenantId);
            }
            void this.triggerDrain(maxConcurrent);
          });
      }
    } catch (err) {
      console.error("[PushQueue] Drain error:", err);
    } finally {
      this.draining = false;
    }
  }

  /**
   * Recover in_progress jobs whose worker lease has expired.
   * Safety rule: never auto-replay jobs that already started external writes.
   */
  async recoverExpiredLeases(now?: Date): Promise<LeaseRecoverySummary> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [PUSH_CLAIM_LOCK_KEY]);
      const summary = await this.recoverExpiredLeasesInTx(client, now);
      await client.query("COMMIT");
      return summary;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async recoverExpiredLeasesInTx(
    client: { query: (sql: string, params?: any[]) => Promise<any> },
    now?: Date,
  ): Promise<LeaseRecoverySummary> {
    const { rows: expired } = await client.query(
      `SELECT id, attempt_count, external_writes_started, error_messages, error_count, ambiguous_count
       FROM push_history
       WHERE status = 'in_progress'
         AND (
           (lease_expires_at IS NOT NULL AND lease_expires_at < ${AT_1})
           OR (lease_expires_at IS NULL AND started_at IS NOT NULL AND started_at < ${AT_1} - interval '10 minutes')
         )
       FOR UPDATE`,
      [now ?? null],
    );

    const requeuedIds: number[] = [];
    const failedAmbiguousIds: number[] = [];

    for (const row of expired) {
      const existingErrors: string[] = (() => {
        try {
          return row.error_messages ? JSON.parse(row.error_messages) : [];
        } catch {
          return [];
        }
      })();

      if (row.external_writes_started) {
        const msg =
          "Worker lease expired after external writes started; automatic replay suppressed to prevent duplicate or ambiguous updates. Review partial history or reconcile.";
        const nextErrors = [...existingErrors, msg];
        await client.query(
          `UPDATE push_history
           SET status = 'failed',
               completed_at = COALESCE($2::timestamp, ${DB_NOW}),
               worker_id = NULL,
               lease_expires_at = NULL,
               error_count = GREATEST(COALESCE(error_count, 0), $3),
               ambiguous_count = GREATEST(COALESCE(ambiguous_count, 0), 1),
               error_messages = $4
           WHERE id = $1`,
          [row.id, now ?? null, nextErrors.length, JSON.stringify(nextErrors)],
        );
        failedAmbiguousIds.push(row.id);
      } else if ((row.attempt_count ?? 0) < MAX_JOB_ATTEMPTS) {
        await client.query(
          `UPDATE push_history
           SET status = 'pending',
               worker_id = NULL,
               lease_expires_at = NULL,
               heartbeat_at = NULL
           WHERE id = $1`,
          [row.id],
        );
        requeuedIds.push(row.id);
      } else {
        const msg = `Push exceeded maximum worker recovery attempts (${MAX_JOB_ATTEMPTS}).`;
        const nextErrors = [...existingErrors, msg];
        await client.query(
          `UPDATE push_history
           SET status = 'failed',
               completed_at = COALESCE($2::timestamp, ${DB_NOW}),
               worker_id = NULL,
               lease_expires_at = NULL,
               error_count = GREATEST(COALESCE(error_count, 0), $3),
               error_messages = $4
           WHERE id = $1`,
          [row.id, now ?? null, nextErrors.length, JSON.stringify(nextErrors)],
        );
        failedAmbiguousIds.push(row.id);
      }
    }

    return { requeuedIds, failedAmbiguousIds };
  }

  /**
   * Atomically claim the next eligible pending push job in PostgreSQL.
   * Enforces:
   * - Deployment-wide concurrency cap (maxConcurrent)
   * - Per-tenant execution exclusivity (no two active jobs for the same tenant)
   * - Fair scheduling across workspaces (least-active workspace, then least-recently-started workspace)
   * - Durable cancellation check (skips jobs with cancel_requested_at set)
   */
  async claimNextJob(
    workerId: string = this.workerId,
    options?: { maxConcurrent?: number; leaseDurationMs?: number; now?: Date; starvationGuardMs?: number },
  ): Promise<ClaimedPushJob | null> {
    const maxConcurrent = options?.maxConcurrent ?? MAX_CONCURRENT_PUSHES;
    const leaseDurationMs = options?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    const now = options?.now ?? null;
    const starvationGuardMs = options?.starvationGuardMs ?? DEFAULT_PRIORITY_STARVATION_GUARD_MS;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [PUSH_CLAIM_LOCK_KEY]);

      await this.recoverExpiredLeasesInTx(client, now ?? undefined);

      // Cancel any pending jobs that already have a durable cancellation request
      await client.query(
        `UPDATE push_history
         SET status = 'cancelled', completed_at = COALESCE(completed_at, ${AT_1})
         WHERE status = 'pending' AND cancel_requested_at IS NOT NULL`,
        [now],
      );

      const { rows: activeRows } = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM push_history
         WHERE status = 'in_progress'
           AND (lease_expires_at IS NULL OR lease_expires_at > ${AT_1})`,
        [now],
      );

      if ((activeRows[0]?.cnt ?? 0) >= maxConcurrent) {
        await client.query("COMMIT");
        return null;
      }

      // Fair priority workspace scheduling with anti-starvation guard:
      // 1. Prefer workspaces with fewer currently active jobs (per-workspace fairness)
      // 2. Prefer Pro/Enterprise priority jobs (priority_tier > 0) UNLESS a lower-tier job has
      //    waited longer than starvationGuardMs (prevents lower-tier starvation)
      // 3. Prefer workspaces whose most recent started_at is oldest (or never started)
      // 4. FIFO within the same fairness tier
      const { rows: candidates } = await client.query(
        `WITH active_jobs AS (
           SELECT ph.tenant_id, ph.workspace_id, t.tenant_id AS external_tenant_id
           FROM push_history ph
           LEFT JOIN tenants t ON t.id = ph.tenant_id
           WHERE ph.status = 'in_progress'
             AND (ph.lease_expires_at IS NULL OR ph.lease_expires_at > ${AT_1})
         ),
         ws_active_counts AS (
           SELECT workspace_id, COUNT(*)::int AS active_cnt
           FROM active_jobs
           GROUP BY workspace_id
         ),
         ws_last_started AS (
           SELECT workspace_id, MAX(started_at) AS last_started_at
           FROM push_history
           WHERE started_at IS NOT NULL
           GROUP BY workspace_id
         )
         SELECT ph.id, ph.workspace_id, ph.tenant_id
         FROM push_history ph
         LEFT JOIN tenants pt ON pt.id = ph.tenant_id
         LEFT JOIN ws_active_counts wac ON wac.workspace_id IS NOT DISTINCT FROM ph.workspace_id
         LEFT JOIN ws_last_started wls ON wls.workspace_id IS NOT DISTINCT FROM ph.workspace_id
         WHERE ph.status = 'pending'
           AND ph.cancel_requested_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM active_jobs aj
             WHERE aj.tenant_id = ph.tenant_id
                OR (aj.external_tenant_id IS NOT NULL AND pt.tenant_id IS NOT NULL AND aj.external_tenant_id = pt.tenant_id)
           )
         ORDER BY
           COALESCE(wac.active_cnt, 0) ASC,
           CASE
             WHEN COALESCE(ph.priority_tier, 0) > 0 THEN 1
             WHEN ph.created_at <= ${AT_1} - make_interval(secs => $2) THEN 1
             ELSE 0
           END DESC,
           wls.last_started_at ASC NULLS FIRST,
           ph.created_at ASC,
           ph.id ASC
         LIMIT 1
         FOR UPDATE OF ph SKIP LOCKED`,
        [now, starvationGuardMs / 1000],
      );

      if (candidates.length === 0) {
        await client.query("COMMIT");
        return null;
      }

      const chosen = candidates[0];
      // Timed after the claim lock and row lock are held, so the lease is full however long they took.
      const { rows: updated } = await client.query(
        `UPDATE push_history
         SET status = 'in_progress',
             worker_id = $3,
             started_at = COALESCE(started_at, ${AT_1}),
             heartbeat_at = ${AT_1},
             lease_expires_at = ${AT_1} + make_interval(secs => $4),
             attempt_count = COALESCE(attempt_count, 0) + 1
         WHERE id = $2
         RETURNING id, workspace_id, tenant_id, attempt_count, worker_id, lease_expires_at`,
        [now, chosen.id, workerId, leaseDurationMs / 1000],
      );

      await client.query("COMMIT");

      const job = updated[0];
      return {
        id: job.id,
        workspaceId: job.workspace_id,
        tenantId: job.tenant_id,
        attemptCount: job.attempt_count,
        workerId: job.worker_id,
        leaseExpiresAt: new Date(job.lease_expires_at),
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Extends a lease that is still valid. An expired one is left for recovery. */
  async renewLease(
    historyId: number,
    workerId: string = this.workerId,
    leaseDurationMs: number = DEFAULT_LEASE_DURATION_MS,
    attemptCount?: number,
  ): Promise<boolean> {
    return withRowsLocked(LOCK_JOB, [historyId], async (client) => {
      const { rowCount } = await client.query(
        `UPDATE push_history
         SET heartbeat_at = ${DB_NOW}, lease_expires_at = ${DB_NOW} + make_interval(secs => $3)
         WHERE id = $1 AND status = 'in_progress' AND worker_id = $2 AND lease_expires_at > ${DB_NOW}
           AND ($4::int IS NULL OR attempt_count = $4)`,
        [historyId, workerId, leaseDurationMs / 1000, attemptCount ?? null],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  async verifyLeaseOwnership(historyId: number, workerId: string, attemptCount?: number): Promise<boolean> {
    return withRowsLocked(LOCK_JOB_FOR_CHECK, [historyId], async (client) => {
      const { rowCount } = await client.query(
        `SELECT 1 FROM push_history
         WHERE id = $1 AND status = 'in_progress' AND worker_id = $2 AND lease_expires_at > ${DB_NOW}
           AND ($3::int IS NULL OR attempt_count = $3)`,
        [historyId, workerId, attemptCount ?? null],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  /**
   * The transition into external writing: only the current claim, with a valid lease and no cancellation,
   * may make it, judged once the job row is locked. Repeating it for later writes is harmless.
   */
  async markExternalWritesStarted(claim: PushClaim): Promise<boolean> {
    return withRowsLocked(LOCK_JOB, [claim.id], async (client) => {
      const { rowCount } = await client.query(
        `UPDATE push_history SET external_writes_started = true
         WHERE id = $1 AND status = 'in_progress' AND worker_id = $2 AND attempt_count = $3
           AND lease_expires_at > ${DB_NOW} AND cancel_requested_at IS NULL`,
        [claim.id, claim.workerId, claim.attemptCount],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  /** Writes the job record only while this claim still owns it: progress, completion, failure and requeue. */
  async updateClaimed(claim: PushClaim, updates: Partial<PushHistory>): Promise<boolean> {
    return withRowsLocked(LOCK_JOB, [claim.id], async (client) => {
      const rows = await drizzle(client).update(pushHistory).set(updates).where(and(
        eq(pushHistory.id, claim.id),
        eq(pushHistory.status, "in_progress"),
        eq(pushHistory.workerId, claim.workerId),
        eq(pushHistory.attemptCount, claim.attemptCount),
        sql`${pushHistory.leaseExpiresAt} > ${sql.raw(DB_NOW)}`,
      )).returning({ id: pushHistory.id });
      return rows.length > 0;
    });
  }

  /**
   * For an execution that lost its lease after writing. Keeps what it learned without touching status, lease
   * or owner. A job that has written is never requeued, so no newer execution can be overwritten.
   */
  async recordDispatchedEvidence(claim: PushClaim, evidence: DispatchedEvidence): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: [row] } = await client.query(
        "SELECT error_messages FROM push_history WHERE id = $1 AND attempt_count = $2 AND external_writes_started FOR UPDATE",
        [claim.id, claim.attemptCount],
      );
      if (row) {
        const list = (json: string | null): string[] => {
          try { return json ? JSON.parse(json) : []; } catch { return []; }
        };
        const errors = Array.from(new Set([...list(row.error_messages), ...list(evidence.errorMessages)]));
        await client.query(
          `UPDATE push_history
           SET processed_count = GREATEST(COALESCE(processed_count, 0), $2),
               updated_count = GREATEST(COALESCE(updated_count, 0), $3),
               skipped_count = GREATEST(COALESCE(skipped_count, 0), $4),
               ambiguous_count = GREATEST(COALESCE(ambiguous_count, 0), $5),
               original_values = COALESCE($6, original_values),
               error_count = $7,
               error_messages = $8
           WHERE id = $1`,
          [claim.id, evidence.processedCount, evidence.updatedCount, evidence.skippedCount, evidence.ambiguousCount,
            evidence.originalValues, errors.length, errors.length > 0 ? JSON.stringify(errors) : null],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async requestCancelForTenant(tenantId: number, workspaceId?: number, db: Pick<typeof pool, "query"> = pool): Promise<number> {
    const now = new Date();
    const params: any[] = [tenantId, now];
    let sql = `UPDATE push_history
               SET cancel_requested_at = COALESCE(cancel_requested_at, $2)
               WHERE tenant_id = $1 AND status = 'in_progress'`;
    if (workspaceId !== undefined) {
      params.push(workspaceId);
      sql += ` AND workspace_id = $3`;
    }
    const { rowCount } = await db.query(sql, params);
    return rowCount ?? 0;
  }

  async cancelQueuedJob(historyId: number, workspaceId?: number, db: Pick<typeof pool, "query"> = pool): Promise<boolean> {
    const now = new Date();
    const params: any[] = [historyId, now];
    let sql = `UPDATE push_history
               SET status = 'cancelled',
                   cancel_requested_at = COALESCE(cancel_requested_at, $2),
                   completed_at = COALESCE(completed_at, $2)
               WHERE id = $1 AND status = 'pending'`;
    if (workspaceId !== undefined) {
      params.push(workspaceId);
      sql += ` AND workspace_id = $3`;
    }
    const { rowCount } = await db.query(sql, params);
    this.removeFromQueue(historyId);
    return (rowCount ?? 0) > 0;
  }

  async isCancellationRequestedInDb(historyId: number): Promise<boolean> {
    const { rows } = await pool.query(
      `SELECT cancel_requested_at, status FROM push_history WHERE id = $1`,
      [historyId],
    );
    if (!rows[0]) return false;
    return rows[0].cancel_requested_at !== null || rows[0].status === "cancelled";
  }

  async getDurableQueueStatus(workspaceId?: number): Promise<DurableQueueStatus> {
    const { rows: allActive } = await pool.query(
      `SELECT id, tenant_id, workspace_id, worker_id
       FROM push_history
       WHERE status = 'in_progress'
         AND (lease_expires_at IS NULL OR lease_expires_at > ${DB_NOW})
       ORDER BY started_at ASC, id ASC`,
    );
    const { rows: allQueued } = await pool.query(
      `SELECT id, tenant_id, workspace_id
       FROM push_history
       WHERE status = 'pending' AND cancel_requested_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    );

    const active = (workspaceId !== undefined
      ? allActive.filter((r: any) => r.workspace_id === workspaceId)
      : allActive
    ).map((r: any) => ({
      tenantId: r.tenant_id,
      historyId: r.id,
      workspaceId: r.workspace_id,
      workerId: r.worker_id,
    }));

    const queued = (workspaceId !== undefined
      ? allQueued.filter((r: any) => r.workspace_id === workspaceId)
      : allQueued
    ).map((r: any) => ({
      tenantId: r.tenant_id,
      historyId: r.id,
      workspaceId: r.workspace_id,
    }));

    return {
      activeCount: active.length,
      deploymentActiveCount: allActive.length,
      queueLength: queued.length,
      maxConcurrent: MAX_CONCURRENT_PUSHES,
      canStart: allActive.length < MAX_CONCURRENT_PUSHES,
      active,
      queued,
    };
  }

  /**
   * Checks whether any active in-progress push job currently holds a live lease
   * on the given external ServiceTitan tenant ID (across all workspaces).
   * Used to coordinate revert and new-task writes against concurrent bulk pushes.
   */
  async hasActivePushForExternalTenant(externalTenantId: string): Promise<boolean> {
    const { rows } = await pool.query(
      `SELECT 1
       FROM push_history ph
       JOIN tenants t ON t.id = ph.tenant_id
       WHERE t.tenant_id = $1
         AND ph.status = 'in_progress'
         AND (ph.lease_expires_at IS NULL OR ph.lease_expires_at > ${DB_NOW})
       LIMIT 1`,
      [externalTenantId],
    );
    return rows.length > 0;
  }

  async getDurableQueuePosition(historyId: number): Promise<{ position: number; laneLength: number; lane: "tenant" | "global" | "none" }> {
    const { rows: targetRows } = await pool.query(
      `SELECT id, tenant_id, status FROM push_history WHERE id = $1`,
      [historyId],
    );
    const target = targetRows[0];
    if (!target || target.status !== "pending") {
      return { position: -1, laneLength: -1, lane: "none" };
    }

    const { rows: activeForTenant } = await pool.query(
      `SELECT 1 FROM push_history
       WHERE tenant_id = $1 AND status = 'in_progress'
         AND (lease_expires_at IS NULL OR lease_expires_at > ${DB_NOW})
       LIMIT 1`,
      [target.tenant_id],
    );

    if (activeForTenant.length > 0) {
      const { rows: tenantPending } = await pool.query(
        `SELECT id FROM push_history
         WHERE tenant_id = $1 AND status = 'pending' AND cancel_requested_at IS NULL
         ORDER BY created_at ASC, id ASC`,
        [target.tenant_id],
      );
      const idx = tenantPending.findIndex((r: any) => r.id === historyId);
      return idx === -1
        ? { position: -1, laneLength: -1, lane: "none" }
        : { position: idx + 1, laneLength: tenantPending.length, lane: "tenant" };
    }

    const { rows: globalPending } = await pool.query(
      `SELECT id FROM push_history
       WHERE status = 'pending' AND cancel_requested_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    );
    const idx = globalPending.findIndex((r: any) => r.id === historyId);
    return idx === -1
      ? { position: -1, laneLength: -1, lane: "none" }
      : { position: idx + 1, laneLength: globalPending.length, lane: "global" };
  }

  // ── Backward-compatible local state helpers ──

  getActiveCount(): number {
    return this.activePushes.size;
  }

  getQueueLength(): number {
    let total = this.globalQueue.length;
    for (const lane of this.tenantQueues.values()) total += lane.length;
    return total;
  }

  getTenantQueueLength(tenantId: number): number {
    return this.tenantQueues.get(tenantId)?.length ?? 0;
  }

  isActive(tenantId: number): boolean {
    return this.activePushes.has(tenantId);
  }

  getActiveHistoryId(tenantId: number): number | undefined {
    return this.activePushes.get(tenantId);
  }

  canStart(): boolean {
    return this.activePushes.size < MAX_CONCURRENT_PUSHES;
  }

  startPush(tenantId: number, historyId: number): boolean {
    if (this.activePushes.size >= MAX_CONCURRENT_PUSHES || this.activePushes.has(tenantId)) {
      return false;
    }
    this.activePushes.set(tenantId, historyId);
    console.log(
      `[PushQueue] Started push for tenant ${tenantId} (history ${historyId}). Local active: ${this.activePushes.size}/${MAX_CONCURRENT_PUSHES}`,
    );
    return true;
  }

  completePush(tenantId: number): void {
    this.activePushes.delete(tenantId);
    console.log(
      `[PushQueue] Completed push for tenant ${tenantId}. Local active: ${this.activePushes.size}/${MAX_CONCURRENT_PUSHES}`,
    );
    this.processQueue(tenantId);
  }

  addToQueue(tenantId: number, historyId: number): { position: number; lane: "tenant" | "global" } {
    if (this.activePushes.has(tenantId)) {
      if (!this.tenantQueues.has(tenantId)) {
        this.tenantQueues.set(tenantId, []);
      }
      const lane = this.tenantQueues.get(tenantId)!;
      lane.push({ tenantId, historyId });
      return { position: lane.length, lane: "tenant" };
    } else {
      this.globalQueue.push({ tenantId, historyId });
      return { position: this.globalQueue.length, lane: "global" };
    }
  }

  removeFromQueue(historyId: number): boolean {
    const gi = this.globalQueue.findIndex((q) => q.historyId === historyId);
    if (gi !== -1) {
      this.globalQueue.splice(gi, 1);
      return true;
    }
    for (const [tenantId, lane] of this.tenantQueues.entries()) {
      const ti = lane.findIndex((q) => q.historyId === historyId);
      if (ti !== -1) {
        lane.splice(ti, 1);
        if (lane.length === 0) this.tenantQueues.delete(tenantId);
        return true;
      }
    }
    return false;
  }

  getQueuePosition(historyId: number): number {
    for (const lane of this.tenantQueues.values()) {
      const idx = lane.findIndex((q) => q.historyId === historyId);
      if (idx !== -1) return idx + 1;
    }
    const gi = this.globalQueue.findIndex((q) => q.historyId === historyId);
    return gi === -1 ? -1 : gi + 1;
  }

  getQueuePositionDetails(historyId: number): { position: number; laneLength: number } {
    for (const lane of this.tenantQueues.values()) {
      const idx = lane.findIndex((q) => q.historyId === historyId);
      if (idx !== -1) return { position: idx + 1, laneLength: lane.length };
    }
    const gi = this.globalQueue.findIndex((q) => q.historyId === historyId);
    if (gi !== -1) return { position: gi + 1, laneLength: this.globalQueue.length };
    return { position: -1, laneLength: -1 };
  }

  private processQueue(completedTenantId: number): void {
    const tenantLane = this.tenantQueues.get(completedTenantId);
    if (tenantLane && tenantLane.length > 0 && this.activePushes.size < MAX_CONCURRENT_PUSHES) {
      const next = tenantLane.shift()!;
      if (tenantLane.length === 0) this.tenantQueues.delete(completedTenantId);
      this.emit("ready", next);
    }

    while (this.globalQueue.length > 0 && this.activePushes.size < MAX_CONCURRENT_PUSHES) {
      const next = this.globalQueue.shift()!;
      if (this.activePushes.has(next.tenantId)) {
        if (!this.tenantQueues.has(next.tenantId)) this.tenantQueues.set(next.tenantId, []);
        this.tenantQueues.get(next.tenantId)!.unshift(next);
        continue;
      }
      this.emit("ready", next);
    }
  }

  getStatus(): { active: Array<{ tenantId: number; historyId: number }>; queued: QueuedPush[] } {
    const allQueued: QueuedPush[] = [...this.globalQueue];
    for (const lane of this.tenantQueues.values()) allQueued.push(...lane);
    return {
      active: Array.from(this.activePushes.entries()).map(([tenantId, historyId]) => ({ tenantId, historyId })),
      queued: allQueued,
    };
  }
}

export const pushQueue = new PushQueue();
export type { PushHistory };
