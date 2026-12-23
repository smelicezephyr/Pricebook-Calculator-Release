# Production privacy release runbook (migrations 0013 + 0014, marketing export locked)

Every production step needs explicit owner authorization. Nothing here has been run against production.

## Files (`migrations/operator-only/`)
- `production_0013_0014_deploy.sql` — precondition checks, 0013, 0014, postcondition checks, one transaction.
- `production_0013_0014_verify.sql` — one read-only SELECT.

## Order
1. **Recovery reference.** Database → Production → Settings → Advanced → Point-in-time recovery: confirm it is enabled,
   note the window and the current UTC time. Do not press Restore.
2. **Apply.** Database → Production → My Data → SQL console: run the whole deploy file as one script, then turn editing
   off. It runs once and refuses unexpected states. Do **not** publish first: Publish would create columns and tables
   without the triggers, and the script would then refuse to run.
3. **Verify.** Run the verify file. Every non-INFO row must say PASS.
4. **Publish** the build that contains the export lock. Stop if Publish proposes any database change.
5. **Check** in Platform Admin that Marketing-Safe export shows as locked.

## If it fails
The deploy is a single statement: an error leaves the database unchanged. Read the `precondition_failed` or
`postcondition_failed` message and stop for review; do not edit the checks to get past them. It was rehearsed with
`psql`; how the Replit SQL console executes scripts is not documented, so the verify step is mandatory. Use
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
