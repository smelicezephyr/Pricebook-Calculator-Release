# Migration 0014 and consent recovery runbook

Status: **applied to development** on 2026-12-23 (owner authorized; backup restore-tested first). **Applied to production** by
the owner on 2026-12-24 (owner-confirmed; do not rerun). Each persistent step needs explicit owner approval. Policy: [database-change-policy.md](database-change-policy.md).
Future independent recovery design: [independent-suppression-recovery.md](independent-suppression-recovery.md).

**Production:** follow [production-privacy-release-runbook.md](production-privacy-release-runbook.md). It replaces the
production steps and the code-rollback guidance below: marketing export is locked there, and an earlier build must not
be used as a production rollback target.

## Contents and dependencies
Depends on the base schema and **0013** (its columns, `marketing_consent_suppressions` and both triggers), which in
turn follows 0012. 0012 and 0013 are not modified. Requires PostgreSQL 11+ (`sha256()`).

- `sales_inquiries`: `inquiry_reopened_at`, `marketing_reconsented_at`, `email_corrected_at`.
- Tables: `consent_lifecycle_events` and `marketing_reconsent_records` (append-only),
  `marketing_export_reconciliations`, `marketing_recovery_holds`.
- Eight triggers: two append-only guards; suppression lifting needs evidence; withdrawn inquiries cannot change stage;
  inquiry withdrawal suppresses marketing; email change never carries consent; an unconfirmed corrected address cannot
  be opted in by a submission; original consent evidence cannot be overwritten.
- One-time backfill: addresses of withdrawn inquiries with no suppression record are suppressed.
- Last statement: marker function `consent_lifecycle_0014_installed()`. Without it, or with any object missing or
  trigger disabled, the app treats 0014 as absent and fails closed.

Publishing does **not** copy functions or triggers; apply the file explicitly.

## Apply
1. Confirm the target and prepare a tested recovery point.
2. Preflight (read-only): inquiry counts, marketing-consent counts, suppression and privacy-request counts, and
   `SELECT count(*) FROM sales_inquiries WHERE inquiry_withdrawn_at IS NOT NULL;`
3. Development: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f migrations/0014_phase6g12f5h_consent_lifecycle.sql`
4. Restart the app.
5. Verify the four earlier triggers and eight new ones are enabled, the marker exists, and counts changed only as the
   preflight predicted.

A failure inside `--single-transaction` leaves nothing behind. Without it, a partial run fails closed; fix the cause
and rerun the whole file. Production needs 0013, then 0014, then Publish. Stop if Publish proposes dropping anything.

| Mixed state | Result |
| --- | --- |
| New code, 0014 missing or partial | Marketing export, inquiry-withdrawal recording, reopen, correction, consent and recovery return 503. Marketing withdrawal and the pipeline block still work with 0013. |
| 0014 applied, previous code (rollback) | Previous code runs; database rules still apply, including marketing suppression on inquiry withdrawal. A blocked stage change shows a generic error. **Previous code does not enforce recovery verification or owner-only export**: do not export for marketing after a code rollback. |

Never remove 0014 objects as part of a code rollback.

## Consent decision matrix
| Event | Marketing | Pipeline | Suppression |
| --- | --- | --- | --- |
| Inquiry explicitly withdrawn | Withdrawn for every record of the address | Locked | Applied |
| Marketing withdrawn | Withdrawn for every record of the address | Unchanged | Applied |
| Lost or declined | Unchanged | As set | Unchanged |
| Reopen | Stays withdrawn | Back to review | Kept |
| Duplicate or new submission, suppressed address | Never restored | Never reopened | Kept |
| New submission, corrected address awaiting consent | Not granted | New record only | Unchanged |
| Correction, old address suppressed | None on new address | Unchanged | Old and new |
| Correction, never suppressed | New address: consent required | Unchanged | Unchanged |
| Owner-verified reconsent | Restored for that record only | Unchanged | Lifted for that address |
| Owner-verified fresh consent (corrected address) | Granted for that record only | Unchanged | Unchanged |
| Bounce or complaint suppression | Never touched by any of these | | |

All consent is recorded as `owner_attested` (reconsent and fresh consent) or comes from the public form. Neither is
recipient-confirmed. **Recipient-confirmed verification is mandatory before any automated marketing is activated.**
No automated marketing exists and no action here sends email.

## Export authorization
| Action | Platform Owner | Other Super Admin |
| --- | --- | --- |
| Operational report | Yes, marketing column included | Yes, marketing column withheld |
| Any export filtered by marketing consent | Yes | 403 |
| Marketing-Safe export | Recent sign-in, CSRF, retained recovery file, newest-file confirmation | 403 |
| Recovery file, reconcile, declare restore | Recent sign-in and CSRF | 403 |

Operational files are named `operational-not-for-marketing` and are not checked for eligibility. Other Super Admins
can still see consent status on screen.

## Recovery: backups and restoration
A restored database may have lost later withdrawals **and** the records that would show this. The independent
reference is a **suppression recovery file** the owner keeps outside the database and this project. It holds SHA-256
hashes of suppressed addresses, dates and a checksum. Hashes are pseudonymous personal data: keep the file private.
The checksum detects damage, not forgery.

### Routine
1. First time only: Export CSV, Marketing-Safe, "First-time setup", create the first file, store it, then choose it.
2. Per page load: choose the newest file once and confirm it is the newest. Export as often as needed. The file is held
   in memory only.
3. After new withdrawals, export is refused until you press **Save updated recovery file**. Keep earlier copies.

### After a restore, rollback or database copy
1. **Do not create a first file.** It would only reflect the restored data.
2. Re-apply 0013 and 0014, restart, and press **Data was restored from a backup** to block exports.
3. Choose your newest file saved before the problem, restore missing withdrawals, and approve.
4. Re-enter, from your own request records, any withdrawal made after that file.
5. Save an updated file.

If an export or file update finds suppressions missing, a hold opens automatically. While it is open, exports, consent
recording and new files are refused, whatever file is supplied. Only reconciliation closes it, and restoration only ever
removes consent.

### Limitations (not full automatic protection)
- The software cannot detect a restore unless your file lists something the database lacks.
- It cannot verify that a supplied file is your newest, or prevent a new history being started on restored data.
- Withdrawals made after your newest file cannot be recovered from it.
- The hold lives in the database and a second restore can remove it; the file check still applies.
- Restored suppressions do not rebuild withdrawal reasons, inquiry withdrawals or consent history.
- SQL console queries, previous builds and operational reports are outside these controls.
- `.local/db-backups` contains personal data and suppression hashes and is never shared.
