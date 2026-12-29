/**
 * Consent lifecycle (Phase 6G.12F.5H): suppression, withdrawal/reopen, email correction,
 * verified reconsent, and restore reconciliation. Requires migrations 0013 and 0014.
 * Nothing here sends email or touches transactional bounce/complaint suppression.
 */
import type { Express, Request, Response } from "express";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { platformCsrf, requirePlatformOwner, requireRecentSignIn } from "./platformSecurity";
import {
  PUBLIC_WAITLIST_DISCLOSURE_VERSION,
  businessEmailSchema,
  getProspectPrivacySchema,
  hashInquiryDedup,
  marketingSuppressionEmailHash,
  normalizeFoundingStage,
  resolveInquiryEnvironment,
  type InquiryEnvironment,
} from "./salesInquiries";
import { MARKETING_EXPORT_LOCK, isMarketingExportLocked } from "./marketingExportLock";

type Db = Pick<PoolClient, "query">;
export interface Actor { id: number | null; name: string }

const actorOf = (req: Request): Actor => ({
  id: req.user?.id ?? null,
  name: req.user?.name ?? req.user?.email ?? "Platform Owner",
});

/** True only when every 0013 and 0014 object, including enabled triggers, is present. */
export async function getConsentLifecycleReady(): Promise<boolean> {
  if ((await getProspectPrivacySchema()).state !== "complete") return false;
  const { rows: [r] } = await pool.query<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'sales_inquiries'
                AND column_name IN ('inquiry_reopened_at', 'marketing_reconsented_at', 'email_corrected_at'))
          + (SELECT COUNT(*) FROM pg_trigger WHERE tgenabled IN ('O', 'A') AND (tgname, tgrelid) IN (
              ('trg_consent_lifecycle_events_append_only', to_regclass('public.consent_lifecycle_events')),
              ('trg_marketing_reconsent_records_append_only', to_regclass('public.marketing_reconsent_records')),
              ('trg_marketing_suppression_requires_reconsent', to_regclass('public.marketing_consent_suppressions')),
              ('trg_sales_inquiries_withdrawn_pipeline_guard', to_regclass('public.sales_inquiries')),
              ('trg_sales_inquiries_withdrawal_suppresses', to_regclass('public.sales_inquiries')),
              ('trg_sales_inquiries_email_change_protection', to_regclass('public.sales_inquiries')),
              ('trg_sales_inquiries_pending_address_consent', to_regclass('public.sales_inquiries')),
              ('trg_sales_inquiries_original_consent_evidence', to_regclass('public.sales_inquiries'))))
          + (CASE WHEN to_regclass('public.marketing_export_reconciliations') IS NULL THEN 0 ELSE 1 END)
          + (CASE WHEN to_regclass('public.marketing_recovery_holds') IS NULL THEN 0 ELSE 1 END)
          + (CASE WHEN to_regprocedure('public.consent_lifecycle_0014_installed()') IS NULL THEN 0 ELSE 1 END) AS n`,
  );
  return Number(r.n) === 14;
}

export function isInquiryCurrentlyWithdrawn(row: {
  inquiry_withdrawn_at?: Date | string | null;
  inquiry_reopened_at?: Date | string | null;
}): boolean {
  if (!row.inquiry_withdrawn_at) return false;
  return !row.inquiry_reopened_at || new Date(row.inquiry_reopened_at) < new Date(row.inquiry_withdrawn_at);
}

export async function lockSuppressionKeys(client: Db, environment: string, emails: string[]) {
  // Sorted order: every multi-address writer acquires locks identically, so they cannot deadlock.
  const keys = [...new Set(emails.map((e) => `marketing_suppression:${environment}:${marketingSuppressionEmailHash(e)}`))].sort();
  for (const key of keys) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [key]);
}

/**
 * Taken first by every action addressed to one inquiry (before any address or row lock), so those actions run one
 * at a time and the inquiry's email cannot be corrected underneath another. Public submissions never take it.
 */
export async function lockInquiryActions(client: Db, environment: string, id: number) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`prospect_inquiry:${environment}:${id}`]);
}

const NOT_RECORDED = "The withdrawal was NOT recorded.";

/**
 * Locks for a withdrawal. A verified correction never cancels one: it applies to the inquiry's current address and,
 * if the requester was looking at an earlier address of this same inquiry, to that address as well. Any other
 * address is refused, so a withdrawal is never applied on the strength of an address this inquiry never had.
 */
export async function lockForWithdrawal(
  client: Db, p: { environment: string; id: number; expectedEmail?: string; lifecycleReady: boolean },
): Promise<
  | { emails: string[] }
  | { status: 404 | 409; code: string; message: string }
> {
  const notFound = { status: 404 as const, code: "inquiry_not_found", message: `Inquiry not found in this environment. ${NOT_RECORDED}` };
  const stale = { status: 409 as const, code: "stale_prospect_state", message: `${NOT_RECORDED} This prospect changed while you were working. Refresh and retry.` };
  const read = async (forUpdate = false): Promise<string | undefined> => (await client.query(
    `SELECT business_email FROM sales_inquiries WHERE id = $1 AND environment = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [p.id, p.environment])).rows[0]?.business_email;

  // The address when the request arrived, before waiting for anything that may be correcting it.
  const onArrival = await read();
  if (onArrival === undefined) return notFound;
  await lockInquiryActions(client, p.environment, p.id);
  const current = await read();
  if (current === undefined) return notFound;

  const emails = [current];
  for (const seen of [p.expectedEmail, onArrival]) {
    if (!seen || emails.some((e) => marketingSuppressionEmailHash(e) === marketingSuppressionEmailHash(seen))) continue;
    const { rows } = p.lifecycleReady ? await client.query(
      `SELECT 1 FROM consent_lifecycle_events
        WHERE environment = $1 AND inquiry_id = $2 AND event_type = 'email_corrected' AND details->>'previousEmailHashPrefix' = $3`,
      [p.environment, p.id, marketingSuppressionEmailHash(seen).slice(0, 12)]) : { rows: [] };
    if (!rows.length) return stale;
    emails.push(seen);
  }
  await lockSuppressionKeys(client, p.environment, emails);
  const locked = await read(true);
  if (locked === undefined || marketingSuppressionEmailHash(locked) !== marketingSuppressionEmailHash(current)) return stale;
  return { emails };
}

export async function recordLifecycleEvent(
  client: Db, environment: string, inquiryId: number | null, type: string,
  actor: Actor, reason: string, details: Record<string, unknown>,
) {
  await client.query(
    `INSERT INTO consent_lifecycle_events (environment, inquiry_id, event_type, actor_user_id, actor_name, reason, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [environment, inquiryId, type, actor.id, actor.name, reason, JSON.stringify(details)],
  );
}

async function auditBoth(
  client: Db, environment: string, inquiryId: number, actor: Actor, previous: string | null,
  event: string, reason: string, platformAction: string, details: Record<string, unknown>,
) {
  await client.query(
    `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [inquiryId, environment, actor.id, actor.name, previous, event, reason],
  );
  await client.query(
    `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
     VALUES ($1, $2, NULL, NULL, $3, $4::json, 'success')`,
    [actor.id, platformAction, reason, JSON.stringify({ inquiryId, environment, ...details })],
  );
}

/**
 * Suppresses one normalized address in one environment and records per-inquiry evidence.
 * The caller must hold the address lock and an open transaction. Idempotent.
 */
export async function applyMarketingSuppression(
  client: Db,
  p: { environment: string; email: string; inquiryId: number; inquiryType: string; actor: Actor; reason: string; lifecycleReady: boolean },
) {
  const emailNorm = p.email.trim().toLowerCase();
  const emailHash = marketingSuppressionEmailHash(emailNorm);
  const { rows: [inserted] } = await client.query(
    `INSERT INTO marketing_consent_suppressions
       (environment, email_hash, suppressed_at, actor_user_id, actor_name, reason, source_inquiry_id, updated_at)
     VALUES ($1, $2, now(), $3, $4, $5, $6, clock_timestamp())
     ON CONFLICT (environment, email_hash) DO NOTHING
     RETURNING id, suppressed_at, actor_user_id, actor_name, reason`,
    [p.environment, emailHash, p.actor.id, p.actor.name, p.reason, p.inquiryId],
  );
  let row = inserted;
  let existed = false;
  if (!row) {
    const { rows: [current] } = await client.query(
      `SELECT id, suppressed_at, actor_user_id, actor_name, reason, reconsented_at
         FROM marketing_consent_suppressions WHERE environment = $1 AND email_hash = $2 FOR UPDATE`,
      [p.environment, emailHash],
    );
    if (current.reconsented_at) {
      ({ rows: [row] } = await client.query(
        `UPDATE marketing_consent_suppressions
            SET suppressed_at = now(), actor_user_id = $3, actor_name = $4, reason = $5,
                source_inquiry_id = $6, reconsented_at = NULL, updated_at = clock_timestamp()
          WHERE environment = $1 AND email_hash = $2
          RETURNING id, suppressed_at, actor_user_id, actor_name, reason`,
        [p.environment, emailHash, p.actor.id, p.actor.name, p.reason, p.inquiryId],
      ));
    } else {
      row = current;
      existed = true;
      // Keeps the first suppression time as evidence, while noting that a withdrawal was made again.
      await client.query(
        `UPDATE marketing_consent_suppressions SET updated_at = GREATEST(updated_at, clock_timestamp()) WHERE id = $1`, [current.id]);
    }
  }

  // A previously reconsented record gets a fresh withdrawal timestamp; earlier evidence stays in the event log.
  const reconsented = p.lifecycleReady ? "marketing_reconsented_at IS NOT NULL" : "FALSE";
  const { rows: affected } = await client.query(
    `UPDATE sales_inquiries
        SET original_marketing_consent = COALESCE(original_marketing_consent, marketing_consent),
            marketing_consent = FALSE,
            ${p.lifecycleReady ? "marketing_reconsented_at = NULL," : ""}
            marketing_consent_withdrawn_at = CASE WHEN ${reconsented} THEN $3 ELSE COALESCE(marketing_consent_withdrawn_at, $3) END,
            marketing_consent_withdrawn_by_user_id = CASE WHEN ${reconsented} THEN $4 ELSE COALESCE(marketing_consent_withdrawn_by_user_id, $4) END,
            marketing_consent_withdrawn_by_name = CASE WHEN ${reconsented} THEN $5 ELSE COALESCE(marketing_consent_withdrawn_by_name, $5) END,
            marketing_consent_withdrawal_reason = CASE WHEN ${reconsented} THEN $6 ELSE COALESCE(marketing_consent_withdrawal_reason, $6) END,
            updated_at = now()
      WHERE environment = $1 AND LOWER(BTRIM(business_email)) = $2
        AND (marketing_consent IS TRUE OR marketing_consent_withdrawn_at IS NULL OR ${reconsented})
      RETURNING id`,
    [p.environment, emailNorm, row.suppressed_at, row.actor_user_id, row.actor_name, row.reason],
  );

  const alreadyWithdrawn = existed && affected.length === 0;
  if (!alreadyWithdrawn) {
    for (const a of affected) {
      await client.query(
        `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
         VALUES ($1, $2, $3, $4, $5, 'marketing_consent_withdrawn', $6)`,
        [a.id, p.environment, p.actor.id, p.actor.name,
          a.id === p.inquiryId ? "marketing_consent_active" : "cross_inquiry_email_suppression", p.reason],
      );
    }
    const details = {
      emailHashPrefix: emailHash.slice(0, 12),
      suppressedInquiryCount: affected.length,
      suppressedInquiryIds: affected.map((a: any) => a.id),
    };
    await client.query(
      `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
       VALUES ($1, 'prospect.marketing_consent_withdrawn', NULL, NULL, $2, $3::json, 'success')`,
      [p.actor.id, p.reason, JSON.stringify({ inquiryId: p.inquiryId, environment: p.environment, inquiryType: p.inquiryType, ...details })],
    );
    if (p.lifecycleReady) {
      await recordLifecycleEvent(client, p.environment, p.inquiryId, "marketing_withdrawn", p.actor, p.reason, details);
    }
  }
  return { alreadyWithdrawn, affectedCount: affected.length };
}

// ── Restore reconciliation ────────────────────────────────────────────────
// The recovery file is kept by the owner OUTSIDE the database. A restored database is never trusted to
// prove it still holds every withdrawal. Email hashes are pseudonymous personal data, not anonymous.
const MANIFEST_FORMAT = "pbc-suppression-recovery-v1";
const hash64 = z.string().regex(/^[0-9a-f]{64}$/);
export const recoveryManifestSchema = z.object({
  format: z.literal(MANIFEST_FORMAT),
  environment: z.enum(["development", "production"]),
  historyStartedAt: z.string().datetime(),
  generatedAt: z.string().datetime(),
  entries: z.array(hash64).max(100_000),
  digest: hash64,
}).strict();
export type RecoveryManifest = z.infer<typeof recoveryManifestSchema>;

function manifestDigest(m: Omit<RecoveryManifest, "digest">): string {
  return createHash("sha256")
    .update(JSON.stringify([m.format, m.environment, m.historyStartedAt, m.generatedAt, m.entries]), "utf8")
    .digest("hex");
}

async function activeSuppressionHashes(db: Db, environment: string): Promise<Set<string>> {
  const { rows } = await db.query(
    `SELECT email_hash FROM marketing_consent_suppressions WHERE environment = $1 AND reconsented_at IS NULL`,
    [environment],
  );
  return new Set(rows.map((r: any) => r.email_hash as string));
}

export async function compareManifest(db: Db, environment: InquiryEnvironment, manifest: RecoveryManifest) {
  if (manifest.environment !== environment || manifestDigest(manifest) !== manifest.digest) {
    return { valid: false as const, missing: [] as string[], unrecorded: 0 };
  }
  const current = await activeSuppressionHashes(db, environment);
  // A listed entry may be inactive only if reconsent was verified AFTER the file was generated.
  const { rows: lifted } = await db.query(
    `SELECT r.email_hash FROM marketing_reconsent_records r
       JOIN marketing_consent_suppressions s
         ON s.environment = r.environment AND s.email_hash = r.email_hash AND s.reconsented_at IS NOT NULL
      WHERE r.environment = $1 AND r.created_at > $2::timestamptz`,
    [environment, manifest.generatedAt],
  );
  const excused = new Set(lifted.map((r: any) => r.email_hash as string));
  const listed = new Set(manifest.entries);
  return {
    valid: true as const,
    missing: manifest.entries.filter((h) => !current.has(h) && !excused.has(h)),
    unrecorded: [...current].filter((h) => !listed.has(h)).length,
  };
}

export async function getOpenRecoveryHold(db: Db, environment: string): Promise<{ missing: string[] } | null> {
  const { rows } = await db.query(
    `SELECT missing_hashes FROM marketing_recovery_holds WHERE environment = $1 AND resolved_at IS NULL`,
    [environment],
  );
  return rows.length ? { missing: [...new Set<string>(rows.flatMap((r: any) => r.missing_hashes))] } : null;
}

/** Latches a discrepancy so that supplying a different file cannot quietly get around it. */
async function latchRecoveryHold(
  environment: string, source: "missing_suppressions" | "owner_declared_restore", missing: string[], actor: Actor, reason: string,
) {
  await pool.query(
    `INSERT INTO marketing_recovery_holds (environment, source, missing_hashes) VALUES ($1, $2, $3::jsonb)`,
    [environment, source, JSON.stringify(missing)],
  );
  await pool.query(
    `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
     VALUES ($1, 'marketing_recovery.hold_opened', NULL, NULL, $2, $3::json, 'success')`,
    [actor.id, reason, JSON.stringify({ environment, source, missingCount: missing.length })],
  );
}

const HOLD_REFUSAL = {
  code: "recovery_reconciliation_required",
  message: "Marketing export recovery verification is required. Reconcile with your retained recovery file first.",
};

/** Returns a refusal, or the digest of the verified file. Every marketing export must pass this. */
export async function checkMarketingExport(
  environment: InquiryEnvironment, rawManifest: unknown, confirmedNewest: boolean, actor: Actor,
): Promise<{ refusal: { code: string; message: string } } | { digest: string }> {
  const refuse = (code: string, message: string) => ({ refusal: { code, message } });
  if (await getOpenRecoveryHold(pool, environment)) return { refusal: HOLD_REFUSAL };
  const parsed = recoveryManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return refuse("recovery_evidence_required", "Marketing-Safe export needs your retained recovery file.");
  }
  const result = await compareManifest(pool, environment, parsed.data);
  if (!result.valid) return refuse("recovery_manifest_invalid", "The recovery file is damaged or belongs to another environment.");
  if (result.missing.length) {
    await latchRecoveryHold(environment, "missing_suppressions", result.missing, actor, "Export found suppressions missing from the database");
    return { refusal: HOLD_REFUSAL };
  }
  if (result.unrecorded) {
    return refuse("recovery_manifest_outdated", "Withdrawals were recorded after your recovery file. Save an updated file, then export.");
  }
  if (!confirmedNewest) return refuse("recovery_confirmation_required", "Confirm that this is the newest recovery file you hold.");
  return { digest: parsed.data.digest };
}

const reasonSchema = z.string().trim().min(5, "Provide a privacy-minimized reason (at least 5 characters).").max(500);

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function registerConsentLifecycle(app: Express) {
  const guard = [requirePlatformOwner, platformCsrf, requireRecentSignIn] as const;

  const route = (
    path: string,
    fallback: string,
    handler: (req: Request, res: Response, environment: InquiryEnvironment) => Promise<unknown>,
  ) =>
    app.post(path, ...guard, async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        // Recovery files only exist to enable marketing exports, so they are locked with them.
        if (path.includes("/marketing-recovery/") && isMarketingExportLocked(resolveInquiryEnvironment())) {
          return res.status(403).json(MARKETING_EXPORT_LOCK);
        }
        if (!(await getConsentLifecycleReady())) {
          return res.status(503).json({
            code: "consent_lifecycle_migration_required",
            message: "Consent lifecycle migrations (0013 and 0014) are not fully applied in this database.",
          });
        }
        await handler(req, res, resolveInquiryEnvironment());
      } catch (error) {
        if (error instanceof Refusal) return res.status(error.status).json({ code: error.code, message: error.message });
        return res.status(500).json({ message: fallback });
      }
    });

  const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
    const result = schema.safeParse(body ?? {});
    if (!result.success) throw new Refusal(400, "invalid_request", result.error.errors[0]?.message ?? "Invalid request.");
    return result.data;
  };

  const inquiryId = (req: Request) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new Refusal(400, "invalid_request", "Invalid inquiry ID.");
    return id;
  };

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

  /** Address lock(s) first, then the row lock; refuses if the address changed in between. */
  async function lockInquiry(client: PoolClient, environment: string, id: number, extraEmails: string[] = []) {
    await lockInquiryActions(client, environment, id);
    const { rows: [seen] } = await client.query(
      `SELECT business_email FROM sales_inquiries WHERE id = $1 AND environment = $2`, [id, environment]);
    if (!seen) throw new Refusal(404, "inquiry_not_found", "Inquiry not found in this environment.");
    await lockSuppressionKeys(client, environment, [seen.business_email, ...extraEmails]);
    const { rows: [row] } = await client.query(
      `SELECT * FROM sales_inquiries WHERE id = $1 AND environment = $2 FOR UPDATE`, [id, environment]);
    if (!row || marketingSuppressionEmailHash(row.business_email) !== marketingSuppressionEmailHash(seen.business_email)) {
      throw new Refusal(409, "stale_prospect_state", "This prospect changed while you were working. Refresh and retry.");
    }
    return row;
  }

  route("/api/platform-admin/inquiries/:id/reopen", "Unable to reopen inquiry.", async (req, res, environment) => {
    const id = inquiryId(req);
    const body = parse(z.object({ reason: reasonSchema, confirmReopen: z.literal(true, { errorMap: () => ({ message: "Confirm the reopen action." }) }) }).strict(), req.body);
    const actor = actorOf(req);
    const stage = await transaction(async (client) => {
      const row = await lockInquiry(client, environment, id);
      if (!isInquiryCurrentlyWithdrawn(row)) throw new Refusal(409, "inquiry_not_withdrawn", "Only a withdrawn inquiry can be reopened.");
      const founding = row.inquiry_type === "founding_customer";
      const previous = founding ? normalizeFoundingStage(row.qualification_status, row.status) : row.status;
      // Back to review only: never qualified/approved, and marketing state is not touched.
      await client.query(
        `UPDATE sales_inquiries
            SET inquiry_reopened_at = now(), status = $3, qualification_status = $4, updated_at = now()
          WHERE id = $1 AND environment = $2`,
        [id, environment, founding ? "contacted" : "new", founding ? "under_review" : row.qualification_status]);
      const next = founding ? "under_review" : "new";
      await recordLifecycleEvent(client, environment, id, "inquiry_reopened", actor, body.reason, {
        previousStage: previous,
        reviewStage: next,
        withdrawal: {
          withdrawnAt: row.inquiry_withdrawn_at,
          effectiveAt: row.inquiry_withdrawal_effective_at,
          verificationMethod: row.inquiry_withdrawal_verification_method,
          recordedByUserId: row.inquiry_withdrawn_by_user_id,
        },
      });
      await auditBoth(client, environment, id, actor, previous, "inquiry_reopened", body.reason,
        "prospect.inquiry_reopened", { reviewStage: next });
      return next;
    });
    res.json({ reopened: true, reviewStage: stage });
  });

  route("/api/platform-admin/inquiries/:id/correct-email", "Unable to correct email address.", async (req, res, environment) => {
    const id = inquiryId(req);
    const body = parse(z.object({
      newEmail: businessEmailSchema,
      verificationMethod: z.enum(["email_reply_verified", "owner_direct_verification"], { errorMap: () => ({ message: "Choose how the correction was verified." }) }),
      reason: reasonSchema,
      confirmCorrection: z.literal(true, { errorMap: () => ({ message: "Confirm the email correction." }) }),
    }).strict(), req.body);
    const actor = actorOf(req);
    const outcome = await transaction(async (client) => {
      const row = await lockInquiry(client, environment, id, [body.newEmail]);
      const oldHash = marketingSuppressionEmailHash(row.business_email);
      const newHash = marketingSuppressionEmailHash(body.newEmail);
      if (oldHash === newHash) throw new Refusal(400, "email_unchanged", "The new address is the same as the current one.");
      const dedup = hashInquiryDedup(environment, row.inquiry_type, body.newEmail, row.company_name);
      const { rows: clash } = await client.query(
        `SELECT 1 FROM sales_inquiries WHERE environment = $1 AND dedup_hash = $2 AND id <> $3`, [environment, dedup, id]);
      if (clash.length) throw new Refusal(409, "duplicate_inquiry_for_email", "Another inquiry of this type already uses that address for this company.");
      // The database trigger withholds consent from the new address and carries any suppression across.
      const { rows: [updated] } = await client.query(
        `UPDATE sales_inquiries SET business_email = $3, dedup_hash = $4, updated_at = now()
          WHERE id = $1 AND environment = $2 RETURNING marketing_consent_withdrawn_at`,
        [id, environment, body.newEmail, dedup]);
      const details = {
        previousEmailHashPrefix: oldHash.slice(0, 12),
        newEmailHashPrefix: newHash.slice(0, 12),
        verificationMethod: body.verificationMethod,
        newAddressSuppressed: Boolean(updated.marketing_consent_withdrawn_at),
      };
      await recordLifecycleEvent(client, environment, id, "email_corrected", actor, body.reason, details);
      await auditBoth(client, environment, id, actor, null, "email_corrected", body.reason, "prospect.email_corrected", details);
      return details;
    });
    res.json({ corrected: true, newAddressSuppressed: outcome.newAddressSuppressed });
  });

  route("/api/platform-admin/inquiries/:id/marketing-reconsent", "Unable to record reconsent.", async (req, res, environment) => {
    const id = inquiryId(req);
    const body = parse(z.object({
      email: businessEmailSchema,
      requestedAt: z.string().datetime({ message: "Enter when the prospect asked to receive marketing." }),
      requestChannel: z.enum(["email_from_address", "signed_written_request"], { errorMap: () => ({ message: "Choose how the prospect asked. An administrator preference is not consent." }) }),
      requestReference: z.string().trim().regex(/^[A-Za-z0-9._-]{4,80}$/, "Reference must be 4–80 letters, numbers, dots, dashes or underscores."),
      verificationMethod: z.enum(["email_reply_verified", "owner_direct_verification"], { errorMap: () => ({ message: "Choose how the address was verified." }) }),
      disclosureVersion: z.literal(PUBLIC_WAITLIST_DISCLOSURE_VERSION, { errorMap: () => ({ message: "Consent must be given against the current disclosure version." }) }),
      scope: z.literal("email_marketing"),
      reason: reasonSchema,
      confirmProspectRequested: z.literal(true, { errorMap: () => ({ message: "Confirm the prospect made this request." }) }),
    }).strict(), req.body);
    const actor = actorOf(req);
    await transaction(async (client) => {
      const row = await lockInquiry(client, environment, id);
      const emailHash = marketingSuppressionEmailHash(row.business_email);
      if (marketingSuppressionEmailHash(body.email) !== emailHash) {
        throw new Refusal(409, "email_mismatch", "The verified address does not match this inquiry.");
      }
      if (await getOpenRecoveryHold(client, environment)) {
        throw new Refusal(409, HOLD_REFUSAL.code, HOLD_REFUSAL.message);
      }
      const { rows: [sup] } = await client.query(
        `SELECT id, suppressed_at, updated_at FROM marketing_consent_suppressions
          WHERE environment = $1 AND email_hash = $2 AND reconsented_at IS NULL FOR UPDATE`, [environment, emailHash]);
      const { rows: [pending] } = await client.query(
        `SELECT MAX(email_corrected_at) AS since FROM sales_inquiries
          WHERE environment = $1 AND LOWER(BTRIM(business_email)) = $2 AND marketing_reconsented_at IS NULL`,
        [environment, body.email]);
      const fresh = !sup && pending.since && row.marketing_consent !== true;
      if (!sup && !fresh) {
        throw new Refusal(409, "consent_not_required", "Consent can only be recorded for a suppressed address or a corrected address awaiting consent.");
      }
      // The request must be newer than the latest withdrawal and the latest correction to this address.
      // updated_at is when the latest withdrawal was actually applied, including a repeated one.
      const since = Math.max(sup ? new Date(sup.suppressed_at).getTime() : 0, sup ? new Date(sup.updated_at).getTime() : 0, pending.since ? new Date(pending.since).getTime() : 0);
      const requested = new Date(body.requestedAt);
      if (requested.getTime() <= since || requested.getTime() > Date.now()) {
        throw new Refusal(409, "request_not_new", "The request must be newer than the withdrawal or email correction, and not in the future.");
      }
      const consentEvent = sup ? "reconsent_after_withdrawal" : "fresh_consent_corrected_address";
      const { rows: withdrawn } = await client.query(
        `SELECT 1 FROM sales_inquiries
          WHERE environment = $1 AND LOWER(BTRIM(business_email)) = $2 AND inquiry_withdrawn_at IS NOT NULL
            AND (inquiry_reopened_at IS NULL OR inquiry_reopened_at < inquiry_withdrawn_at) LIMIT 1`,
        [environment, body.email]);
      if (withdrawn.length) throw new Refusal(409, "inquiry_withdrawn", "Reopen the withdrawn inquiry for this address before recording reconsent.");

      await client.query(
        `INSERT INTO marketing_reconsent_records
           (environment, email_hash, inquiry_id, consented_at, disclosure_version, verification_method,
            request_channel, request_reference, consent_scope, actor_user_id, actor_name, consent_event, verification_level)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'owner_attested')`,
        [environment, emailHash, id, requested, body.disclosureVersion, body.verificationMethod,
          body.requestChannel, body.requestReference, body.scope, actor.id, actor.name, consentEvent]);
      if (sup) {
        await client.query(
          `UPDATE marketing_consent_suppressions SET reconsented_at = now(), updated_at = now() WHERE id = $1`, [sup.id]);
      }
      // Only the verified inquiry becomes marketable. Withdrawal columns are kept as history.
      await client.query(
        `UPDATE sales_inquiries SET marketing_consent = TRUE, marketing_reconsented_at = now(), updated_at = now()
          WHERE id = $1 AND environment = $2`, [id, environment]);
      const details = {
        emailHashPrefix: emailHash.slice(0, 12),
        consentedAt: requested.toISOString(),
        disclosureVersion: body.disclosureVersion,
        verificationMethod: body.verificationMethod,
        requestChannel: body.requestChannel,
        requestReference: body.requestReference,
        scope: body.scope,
        consentEvent,
        verificationLevel: "owner_attested",
        previousSuppressedAt: sup?.suppressed_at ?? null,
      };
      await recordLifecycleEvent(client, environment, id, "marketing_reconsented", actor, body.reason, details);
      await auditBoth(client, environment, id, actor, sup ? "marketing_withdrawn" : "consent_required", "marketing_reconsented", body.reason,
        "prospect.marketing_reconsented", details);
    });
    res.json({ reconsented: true });
  });

  // A new file must continue a retained one, unless the owner explicitly starts a new history.
  route("/api/platform-admin/marketing-recovery/manifest", "Unable to create recovery file.", async (req, res, environment) => {
    const body = parse(z.object({
      previousManifest: recoveryManifestSchema.optional(),
      startNewHistory: z.literal(true).optional(),
      reason: reasonSchema.optional(),
    }).strict(), req.body);
    const actor = actorOf(req);
    if (await getOpenRecoveryHold(pool, environment)) throw new Refusal(409, HOLD_REFUSAL.code, HOLD_REFUSAL.message);
    const previous = body.previousManifest;
    if (previous) {
      const result = await compareManifest(pool, environment, previous);
      if (!result.valid) throw new Refusal(400, "recovery_manifest_invalid", "The recovery file is damaged or belongs to another environment.");
      if (result.missing.length) {
        await latchRecoveryHold(environment, "missing_suppressions", result.missing, actor, "Recovery file lists suppressions missing from the database");
        throw new Refusal(409, HOLD_REFUSAL.code, HOLD_REFUSAL.message);
      }
    } else if (!body.startNewHistory || !body.reason) {
      throw new Refusal(400, "recovery_previous_file_required", "Choose your retained recovery file. Starting a new history needs explicit confirmation and a reason.");
    }
    const manifest = await transaction(async (client) => {
      const entries = [...await activeSuppressionHashes(client, environment)].sort();
      const { rows: [clock] } = await client.query(`SELECT now() AS now`);
      const generatedAt = new Date(clock.now).toISOString();
      const base = {
        format: MANIFEST_FORMAT as typeof MANIFEST_FORMAT,
        environment,
        historyStartedAt: previous?.historyStartedAt ?? generatedAt,
        generatedAt,
        entries,
      };
      await client.query(
        `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
         VALUES ($1, 'marketing_recovery.manifest_downloaded', NULL, NULL, $2, $3::json, 'success')`,
        [actor.id, previous ? "Updated suppression recovery file" : body.reason,
          JSON.stringify({ environment, entryCount: entries.length, origin: previous ? "continued" : "new_history" })]);
      return { ...base, digest: manifestDigest(base) };
    });
    res.json(manifest);
  });

  route("/api/platform-admin/marketing-recovery/declare-restore", "Unable to block marketing exports.", async (req, res, environment) => {
    const body = parse(z.object({
      reason: reasonSchema,
      confirmRestore: z.literal(true, { errorMap: () => ({ message: "Confirm the database was restored or copied." }) }),
    }).strict(), req.body);
    await latchRecoveryHold(environment, "owner_declared_restore", [], actorOf(req), body.reason);
    res.json({ recoveryRequired: true });
  });

  route("/api/platform-admin/marketing-recovery/reconcile", "Unable to reconcile.", async (req, res, environment) => {
    const body = parse(z.object({
      manifest: recoveryManifestSchema,
      reason: reasonSchema,
      restoreMissing: z.boolean().optional().default(false),
      confirmReconciliation: z.literal(true, { errorMap: () => ({ message: "Confirm this is your newest retained recovery file." }) }),
    }).strict(), req.body);
    const actor = actorOf(req);
    const compared = await compareManifest(pool, environment, body.manifest);
    if (!compared.valid) throw new Refusal(400, "recovery_manifest_invalid", "The recovery file is damaged or belongs to another environment.");
    if (compared.missing.length && !body.restoreMissing) {
      await latchRecoveryHold(environment, "missing_suppressions", compared.missing, actor, "Reconciliation found suppressions missing from the database");
      throw new Refusal(409, "suppressions_missing", `${compared.missing.length} suppression(s) are missing from the database. Choose to restore them.`);
    }
    const result = await transaction(async (client) => {
      const hold = await getOpenRecoveryHold(client, environment);
      const active = await activeSuppressionHashes(client, environment);
      // Everything the file or an earlier detection says is missing gets restored.
      const missing = [...new Set([...compared.missing, ...(hold?.missing ?? []).filter((h) => !active.has(h))])].sort();
      if (missing.length && !body.restoreMissing) {
        throw new Refusal(409, "suppressions_missing", `${missing.length} suppression(s) are missing from the database. Choose to restore them.`);
      }
      if (missing.length) {
        for (const h of missing) {
          await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`marketing_suppression:${environment}:${h}`]);
          await client.query(
            `INSERT INTO marketing_consent_suppressions AS s (environment, email_hash, actor_user_id, actor_name, reason)
             VALUES ($1, $2, $3, $4, 'Restored from recovery file')
             ON CONFLICT (environment, email_hash) DO UPDATE
               SET reconsented_at = NULL, suppressed_at = now(), updated_at = now() WHERE s.reconsented_at IS NOT NULL`,
            [environment, h, actor.id, actor.name]);
        }
        // Only ever removes consent; restoration can never grant it.
        await client.query(
          `UPDATE sales_inquiries
              SET original_marketing_consent = COALESCE(original_marketing_consent, marketing_consent),
                  marketing_consent = FALSE, marketing_reconsented_at = NULL,
                  marketing_consent_withdrawn_at = COALESCE(marketing_consent_withdrawn_at, now()),
                  marketing_consent_withdrawal_reason = COALESCE(marketing_consent_withdrawal_reason, 'Restored from recovery file'),
                  updated_at = now()
            WHERE environment = $1
              AND encode(sha256(convert_to(lower(btrim(business_email)), 'UTF8')), 'hex') = ANY($2::text[])`,
          [environment, missing]);
        await recordLifecycleEvent(client, environment, null, "suppressions_restored", actor, body.reason,
          { restoredCount: missing.length });
      }
      await client.query(
        `UPDATE marketing_recovery_holds SET resolved_at = now(), resolved_by_user_id = $2
          WHERE environment = $1 AND resolved_at IS NULL`, [environment, actor.id]);
      await client.query(
        `INSERT INTO marketing_export_reconciliations
           (environment, manifest_digest, entry_count, restored_count, actor_user_id, actor_name, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [environment, body.manifest.digest, body.manifest.entries.length, missing.length, actor.id, actor.name, body.reason]);
      await client.query(
        `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
         VALUES ($1, 'marketing_recovery.reconciliation_approved', NULL, NULL, $2, $3::json, 'success')`,
        [actor.id, body.reason, JSON.stringify({ environment, entryCount: body.manifest.entries.length, restoredCount: missing.length })]);
      return { approved: true, restored: missing.length };
    });
    res.json(result);
  });
}
