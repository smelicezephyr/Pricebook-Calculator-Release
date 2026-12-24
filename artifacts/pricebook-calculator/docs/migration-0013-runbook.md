# Migration 0013 runbook (prospect privacy controls)

Applied to the development database (Phase 6G.12F.5C, 2026-12-23). Applied to production by the owner on 2026-12-24 (owner-confirmed); do not rerun. Every step on a persistent database needs explicit owner approval.

## Why this is not "just publish"
Replit publishing compares development and production **tables and columns**. It does **not** copy functions or
triggers (https://docs.replit.com/features/data-and-storage/publish-database-changes). The marketing suppression
guarantee lives in a trigger, so 0013 must be applied to each database explicitly. Until both triggers exist and are
enabled, the app reports the schema as `partial`: marketing export, withdrawal, and privacy request writes return 503.

**Production is now covered by [production-privacy-release-runbook.md](production-privacy-release-runbook.md)**, which
supersedes the production and rollback sections below. Do not roll production back to a build without the export lock.

Policy: [database-change-policy.md](database-change-policy.md). Never use a schema push to apply or "repair" 0013.

## Development (done)
Applied with `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f <file>` after a restore-tested dump.

## Production (needs explicit owner authorization; do this before publishing)
1. **Recovery:** in the Database pane, confirm the production point-in-time recovery window
   (https://docs.replit.com/features/data-and-storage/data-recovery) and note the current time.
2. **Preflight (read-only):** record counts for `sales_inquiries` (total, `marketing_consent = true`,
   `consent_recorded_at IS NULL`), `sales_inquiry_audit`, and the audit log tables; check the audit triggers below.
3. **Apply:** production database, My Data, Enable Editing, SQL console, run
   `migrations/0013_phase6g12f5_prospect_privacy_controls.sql`, then turn editing off
   (https://docs.replit.com/features/data-and-storage/work-with-your-data). Replit does not document whether the
   console runs a script in one transaction. The file is safe to rerun after a partial failure.
4. **Verify:** the same counts are unchanged, and all four triggers show `tgenabled = 'O'`:
   `SELECT tgname, tgenabled FROM pg_trigger WHERE tgname IN ('trg_sales_inquiries_marketing_suppression','trg_marketing_consent_suppressions_no_delete','trg_platform_audit_logs_immutable','trg_billing_audit_logs_immutable');`
5. **Publish.** Review the proposed database changes. **Stop if anything would be dropped.**
6. Platform Admin then reports `privacySchemaReady: true` (the previously published build cannot report it).

How migration 0012 was applied to production is not recorded here; do not rely on it as a precedent.
Until both new triggers exist and are enabled, the app reports `partial`: marketing export, withdrawal, and
privacy request writes return 503.

## Rollback rules
- **Code rollback with the 0013 triggers in place:** suppression holds for existing and new records, including writes
  from builds that know nothing about 0013 (verified against published build 8236fe2 on a disposable database).
- **Without the triggers, rolling back to a pre-0013 build is NOT safe:** a new submission under another company or
  inquiry type would be exported as marketable.
- Never drop the triggers, `marketing_consent_suppressions`, or the 0013 columns as part of a rollback.
- A project checkpoint restore can return the **development** database to a pre-0013 schema. Publishing from that state
  can propose dropping production tables or columns. Re-apply 0013 to development before publishing anything.
- A **database** restore to an earlier point loses later withdrawals. Export `marketing_consent_suppressions` first,
  re-insert the rows after the restore, and re-apply 0013. With 0014, follow
  [migration-0014-runbook.md](migration-0014-runbook.md#recovery-backups-and-restoration) instead.
