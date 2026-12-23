# Migration 0013 runbook (prospect privacy controls)

Applied to the development database (Phase 6G.12F.5C, 2026-12-23). Not applied to production. Every step on a persistent database needs explicit owner approval.

## Why this is not "just publish"
Replit publishing compares development and production **tables and columns**. It does **not** copy functions or
triggers (https://docs.replit.com/features/data-and-storage/publish-database-changes). The marketing suppression
guarantee lives in a trigger, so 0013 must be applied to each database explicitly. Until both triggers exist and are
enabled, the app reports the schema as `partial`: marketing export, withdrawal, and privacy request writes return 503.

## Order
1. Back up the target database (snapshot or `pg_dump`).
2. Preflight: `tsx script/check-audit-schema-compat.ts --db`; record `sales_inquiries` row counts, including
   `marketing_consent = true` and `consent_recorded_at IS NULL`.
3. Apply to **development**:
   `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f migrations/0013_phase6g12f5_prospect_privacy_controls.sql`
4. Apply the same file to **production, before publishing**, using the operator method used for migration 0012.
   The migration is additive, so the currently published app keeps working, and the trigger starts protecting at once.
5. Publish. The publish database diff should show no privacy changes. **Stop if it proposes dropping anything.**
6. Verify (read-only): Platform Admin reports `privacySchemaReady: true`; row counts and consent values from step 2
   are unchanged; both triggers are enabled:
   `SELECT tgname, tgenabled FROM pg_trigger WHERE tgname IN ('trg_sales_inquiries_marketing_suppression','trg_marketing_consent_suppressions_no_delete');`

## Rollback rules
- **Code rollback with the 0013 triggers in place:** suppression holds for existing and new records, including writes
  from builds that know nothing about 0013 (verified against published build 8236fe2 on a disposable database).
- **Without the triggers, rolling back to a pre-0013 build is NOT safe:** a new submission under another company or
  inquiry type would be exported as marketable.
- Never drop the triggers, `marketing_consent_suppressions`, or the 0013 columns as part of a rollback.
- A project checkpoint restore can return the **development** database to a pre-0013 schema. Publishing from that state
  can propose dropping production tables or columns. Re-apply 0013 to development before publishing anything.
- A **database** restore to an earlier point loses later withdrawals. Export `marketing_consent_suppressions` first,
  re-insert the rows after the restore, and re-apply 0013.
