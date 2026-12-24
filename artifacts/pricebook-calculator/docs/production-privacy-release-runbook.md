# Production privacy release runbook (migrations 0013 + 0014, marketing export locked)

Every production step needs explicit owner authorization.

## Status: completed on 2026-12-24 (owner-confirmed)
Recorded from the owner's report; not independently checked by the agent, which has no production access.
- The owner applied 0013 and 0014 manually **before** publication. **Do not run either migration or the deploy file again.**
- All 10 verification checks passed: 54 public tables, 12 protective triggers, 14 new inquiry columns, 11 new functions.
- Zero inquiries and inquiry audit records; platform audit count 18; billing audit count 84.
- Production was republished afterwards. The marketing export lock, notification suppression and commercial launch
  protections were visually verified.
- Readiness reported one blocker: privacy disclosure, retention policy and notification policy readiness. Rate limiting
  reported `ip_independent`: 150 attempts, 30 acceptances and 3 per email per 15 minutes; 90 acceptances per hour.

The procedure below is kept as the record of how it was done.

## Files (`migrations/operator-only/`)
- `production_0013_0014_deploy.sql` — precondition checks, 0013, 0014, postcondition checks, one transaction.
- `production_0013_0014_verify.sql` — one read-only SELECT.

## What the deploy file requires
It refuses, and changes nothing, unless all of these hold:
- The connected database is named exactly `neondb`. This is a name check only: it cannot tell production from another
  database with that name, so still confirm the console is set to **Production**.
- `public` is where new objects would be created. The file sets `search_path` to `public, pg_temp` for its own
  transaction, overriding any session or database setting.
- `sales_inquiries` and `sales_inquiry_audit` are both empty, checked after the tables are locked (reviewed baseline:
  zero). If any inquiry has arrived, stop for review. Never delete records to get past the check.
- Transaction isolation is `read committed` (the PostgreSQL default).
- 0012 protections are enabled and unchanged, no 0013/0014 object exists, the 48 public tables and the expected columns
  are present.

Before committing it also checks that the new functions are in `public` and that nothing was created in another schema.

## Order
1. **Recovery reference.** Database → Production → Settings → Advanced → Point-in-time recovery: confirm it is enabled,
   note the window and the current UTC time. Do not press Restore.
2. **Apply.** Database → Production → My Data → SQL console: run the whole deploy file as one script, then turn editing
   off. It runs once and refuses unexpected states. Do **not** publish first: Publish would create columns and tables
   without the triggers, and the script would then refuse to run.
3. **Verify.** Run the verify file. Every non-INFO row must say PASS, and the `sales_inquiries` and
   `sales_inquiry_audit` row counts should be 0 if you verify before any new submission.
4. **Publish** the build that contains the export lock. Stop if Publish proposes any database change.
5. **Check** in Platform Admin that Marketing-Safe export shows as locked.

## If it fails
The deploy is a single statement: an error leaves the database unchanged. Read the `precondition_failed` or
`postcondition_failed` message and stop for review; do not edit the checks to get past them. It was rehearsed with
`psql`; how the Replit SQL console executes scripts is not documented, so the verify step is mandatory. Use
A `lock timeout` error means something else was using the tables; nothing changed, so run it again later. Use
point-in-time recovery only if data is damaged: it discards everything written after the chosen moment.

## Rollback: do not go back to a build without the export lock
The published build before this release (`8236fe2`) and every build before the lock **allow Marketing-Safe export in
production**, without suppression recovery checks. Rolling code back to one removes the restriction.

- **Never use an earlier build as a production rollback target** unless equivalent protection has been separately
  verified. Fix forward instead.
- If an earlier build is unavoidable, the owner must first accept in writing that the lock is lost, and nobody runs a
  marketing export until a locked build is live again. That is a procedural control, not a technical one.
- Database triggers and 0013/0014 objects stay in place in any rollback. Never remove them.

## Marketing export activation (future)
Production Marketing-Safe export stays locked until independent consent recovery
([independent-suppression-recovery.md](independent-suppression-recovery.md)) is implemented, tested with a restore
drill and approved. Unlocking requires a reviewed code change to `server/marketingExportLock.ts`; no setting, database
value or recovery file can do it. Recipient-confirmed consent is also required before any automated marketing.

## While locked
- Consent is still collected, shown on each prospect, withdrawn and re-recorded as before.
- Operational reports omit marketing consent and are labelled not for marketing use.
- Recovery-file creation and reconciliation are unavailable in production. After a production database restore,
  re-enter later withdrawals from your own request records.
- Not covered by the lock: SQL console queries, reading consent status on screen, and the signed-in prospect list.
