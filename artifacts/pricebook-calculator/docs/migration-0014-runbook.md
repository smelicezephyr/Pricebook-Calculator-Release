# Migration 0014 and consent recovery runbook

Status: tested on disposable databases only. **Not applied to development or production.** Each persistent step needs
explicit owner approval. Policy: [database-change-policy.md](database-change-policy.md).

## What it adds
- `sales_inquiries.inquiry_reopened_at`, `marketing_reconsented_at`.
- `consent_lifecycle_events`, `marketing_reconsent_records` (append-only), `marketing_export_reconciliations`.
- Six triggers: two append-only guards, "no lifting a suppression without evidence", "withdrawn inquiries cannot change
  stage", "inquiry withdrawal suppresses marketing", and "email change never carries consent".
- A one-time backfill: addresses of explicitly withdrawn inquiries that have no suppression record are suppressed.
- 0012 and 0013 are unchanged. Publishing does **not** copy functions or triggers; apply the file explicitly.

## Apply (after 0013)
1. Confirm the target and prepare a tested recovery point.
2. Preflight (read-only): inquiry counts, marketing-consent counts, and
   `SELECT count(*) FROM sales_inquiries WHERE inquiry_withdrawn_at IS NOT NULL;` (rows the backfill considers).
3. Development: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f migrations/0014_phase6g12f5h_consent_lifecycle.sql`
4. Restart the app. Apply the migration **before** running the new code where possible.
5. Verify the four earlier triggers and six new ones are enabled, and counts changed only as the preflight predicted.

Production needs 0013 first, then 0014, then Publish. Review every proposed schema change; stop if anything is dropped.

### Behaviour when versions are mixed
| State | Result |
| --- | --- |
| New code, 0014 missing or a trigger disabled | Marketing export, inquiry-withdrawal recording, reopen, correction, reconsent and recovery return 503. Marketing withdrawal and the pipeline block still work with 0013. |
| 0014 applied, older code | Database rules still hold. Older screens show a generic error on a blocked stage change. Older code does **not** enforce recovery reconciliation on exports. |

## Consent decision matrix
| Event | Marketing | Pipeline | Suppression |
| --- | --- | --- | --- |
| Inquiry explicitly withdrawn | Withdrawn for every record of that address (same environment) | Locked | Applied |
| Marketing withdrawn | Withdrawn for every record of that address | Unchanged | Applied |
| Marked lost or declined | Unchanged | As set | Unchanged |
| Reopen | Stays withdrawn | Returns to review | Kept |
| Duplicate or new public submission | Never restored | Never reopened | Kept |
| Email correction, old address suppressed | None on new address | Unchanged | Old and new |
| Email correction, old address not suppressed | None on new address | Unchanged | Old: none. New: keeps any existing one |
| Verified reconsent | Restored for the verified inquiry only | Unchanged | Lifted for that address |
| Bounce or complaint suppression | Not affected by any action above | | |

Authorization for reopen, correction, reconsent, withdrawal and recovery: canonical Platform Owner, CSRF token,
recent sign-in, and a reason. Marketing-Safe export also requires the Platform Owner and a current reconciliation.
No action sends email.

## Recovery: backups and restoration
A restored database may have lost later withdrawals **and** the records that would show this. The independent reference
is a **suppression recovery file** the owner downloads and keeps outside the database and this project.

The file holds the environment, time, SHA-256 hashes of suppressed addresses and a checksum. Hashes are pseudonymous
personal data (a known address can be checked against them): keep the file private. The checksum detects damage, not
forgery.

### Routine
After every withdrawal (and before any risky database work) use Export CSV, Marketing-Safe, **Download recovery file**.
Keep earlier copies. Never commit the file to the project.

### After any restore, rollback or database copy
1. Run no marketing export. **Do not download a new recovery file first**; it would only reflect the restored data.
2. Re-apply 0013 and 0014 and restart.
3. Choose your newest retained file, tick "Restore any suppressions missing", and approve reconciliation.
4. If told the file is out of date, the restored suppressions are kept. Download a new file and reconcile again.
5. Re-enter, from your own request records, any withdrawal made after your newest file.

Export stays blocked while the supplied file lists suppressions the database lacks, the database has suppressions the
file lacks, or no approval for that exact file exists in the last 30 minutes.

### Limitations (not full automatic protection)
- The software cannot detect a restore, and cannot tell your retained file from one freshly downloaded from a restored
  database. Choosing the newest retained file is an operator control.
- Withdrawals made after the newest file cannot be recovered from it.
- Restored suppressions block marketing but do not rebuild withdrawal reasons, inquiry withdrawals or reconsent history.
- Exports made by other means (SQL console, older builds, operational CSV) are not covered.
- Closing these gaps needs an independent append-only store outside the database. That needs separate owner approval.
- A database backup or private dump contains suppression hashes and personal data; `.local/db-backups` is never shared.
