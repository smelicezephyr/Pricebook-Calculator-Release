/**
 * Privacy review of an inquiry's earlier email addresses (Phase 6G.12F.6C.1A.7B).
 *
 * A withdrawal never suppresses an earlier address by itself: that address may belong to someone else. Instead a
 * visible privacy request is opened for each email correction and stays open until it is resolved separately.
 * No email address or new email hash is stored; a review points at the immutable correction event.
 *
 * Whether a review is open is read from immutable platform audit entries, not from the editable request row.
 */
import { EARLIER_ADDRESS_UNCHANGED } from "../shared/previousAddressWording";
type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
type Actor = { id: number | null; name: string };

export const REVIEW_OPENED = "prospect.previous_address_review_opened";
export const REVIEW_RESOLVED = "prospect.previous_address_review_resolved";
const WITHDRAWAL_REQUEST_TYPES = ["marketing_withdrawal", "inquiry_withdrawal"];
export const isWithdrawalRequestType = (t: string) => WITHDRAWAL_REQUEST_TYPES.includes(t);

/** Select-list column for a query over `prospect_privacy_requests AS r`: 'open', 'resolved' or NULL. */
export const REVIEW_STATE_COLUMN = `(SELECT CASE WHEN EXISTS (
     SELECT 1 FROM platform_audit_logs d WHERE d.action = '${REVIEW_RESOLVED}'
        AND d.details->>'privacyRequestId' = r.id::text AND d.details->>'environment' = r.environment)
   THEN 'resolved' ELSE 'open' END
  FROM platform_audit_logs o WHERE o.action = '${REVIEW_OPENED}'
   AND o.details->>'privacyRequestId' = r.id::text AND o.details->>'environment' = r.environment LIMIT 1) AS previous_address_review`;

export async function listReviews(db: Db, environment: string, inquiryId: number) {
  const { rows } = await db.query(
    `SELECT (o.details->>'privacyRequestId')::int AS "requestId", (o.details->>'correctionEventId')::int AS "correctionEventId",
            EXISTS (SELECT 1 FROM platform_audit_logs d WHERE d.action = $3
                     AND d.details->>'privacyRequestId' = o.details->>'privacyRequestId'
                     AND d.details->>'environment' = $2) AS resolved
       FROM platform_audit_logs o
      WHERE o.action = $4 AND o.details->>'environment' = $2 AND o.details->>'inquiryId' = $1
      ORDER BY o.id`,
    [String(inquiryId), environment, REVIEW_RESOLVED, REVIEW_OPENED]);
  return rows as Array<{ requestId: number; correctionEventId: number; resolved: boolean }>;
}

/**
 * Makes sure the inquiry's email corrections are under review. The caller holds the inquiry lock and a transaction.
 * `since` limits it to corrections made after that time that were never reviewed (the completion safeguard);
 * without it, every correction lacking an open review gets one (a new withdrawal from an outdated view).
 * Returns the ids of all reviews still open.
 */
export async function openPreviousAddressReviews(
  db: Db, p: { environment: string; inquiryId: number; actor: Actor; since?: Date | string },
): Promise<number[]> {
  const { rows: corrections } = await db.query(
    `SELECT id FROM consent_lifecycle_events
      WHERE environment = $1 AND inquiry_id = $2 AND event_type = 'email_corrected'
        AND ($3::timestamptz IS NULL OR created_at > $3::timestamptz)
      ORDER BY id`,
    [p.environment, p.inquiryId, p.since ?? null]);
  const reviews = await listReviews(db, p.environment, p.inquiryId);
  const open = reviews.filter((r) => !r.resolved).map((r) => r.requestId);

  for (const { id: correctionEventId } of corrections) {
    if (reviews.some((r) => r.correctionEventId === correctionEventId && (p.since !== undefined || !r.resolved))) continue;
    const reason = `Earlier email address needs review (email correction #${correctionEventId}). ${EARLIER_ADDRESS_UNCHANGED}. Review separately whether it belongs to the requester.`;
    const { rows: [created] } = await db.query(
      `INSERT INTO prospect_privacy_requests
         (inquiry_id, environment, request_type, status, actor_user_id, actor_name, reason)
       VALUES ($1, $2, 'marketing_withdrawal', 'verification_pending', $3, $4, $5) RETURNING id`,
      [p.inquiryId, p.environment, p.actor.id, p.actor.name, reason]);
    await db.query(
      `INSERT INTO sales_inquiry_audit (inquiry_id, environment, actor_user_id, actor_name, previous_status, new_status, note)
       VALUES ($1, $2, $3, $4, 'marketing_withdrawal', 'privacy_request_recorded', $5)`,
      [p.inquiryId, p.environment, p.actor.id, p.actor.name, reason]);
    await db.query(
      `INSERT INTO platform_audit_logs (actor_user_id, action, workspace_id, target_user_id, reason, details, outcome)
       VALUES ($1, $2, NULL, NULL, $3, $4::json, 'success')`,
      [p.actor.id, REVIEW_OPENED, reason,
        JSON.stringify({ inquiryId: p.inquiryId, environment: p.environment, privacyRequestId: created.id, correctionEventId })]);
    open.push(created.id);
  }
  return open;
}
