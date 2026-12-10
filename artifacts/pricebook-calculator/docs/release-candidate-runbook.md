# Pricebook Calculator — Release Candidate Migration & Rollback Runbook

## 1. Authorized Migration Sequence & SHA-256 Checksums

Apply additive migrations in exact numerical order against the target PostgreSQL database **only after explicit owner authorization**:

| Order | File | SHA-256 Checksum | Purpose |
|---|---|---|---|
| 1 | `migrations/0001_phase1_durable_push_queue.sql` | `d159b56bf23bdcc38487b345a18a644b42127faede1adb84539ad2590295e75c` | Durable push queue columns, leases, and indexes |
| 2 | `migrations/0002_phase2_financial_policies.sql` | `3015dea38b2f70f028fba43b1297eba030f040364ff0e5cd44b8a0602fec9d37` | Customer-configurable additional cost & dual-dimension financing policies + quote snapshots |
| 3 | `migrations/0003_rc_hardening_reservations_and_quote_lineage.sql` | `9c1cfbeb1f218cddc3887faf04094506151dc1bc42ff72cfef73736a475f5985` | Atomic `external_tenant_reservations` table + `quotes.source_quote_id` and `quotes.lineage_action` |

### Operator-Only Optional Procedure (Excluded from Generic Migration Runners)
- `migrations/operator-only/0003_optional_legacy_credential_cleanup.sql`
  - **SHA-256:** `e2b2f52c2a25ae45deb5036710d25387455ce9da6bbc679e99e1618e64ec6a8e`
  - **Status:** Executed and verified in development (`heliumdb`) only. Production execution requires separate explicit owner authorization, pre-cleanup backup, and value verification.

---

## 2. Production Cutover Procedure (Documented Only — Do Not Execute Without Owner Authorization)

1. **Database Backup:** Take a verified PostgreSQL snapshot/backup before any schema change.
2. **Suspend External Mutations & Drain Workers:**
   - Pause new bulk push/revert/task-creation dispatches during the cutover window.
   - Confirm active push queue jobs are drained:
     ```sql
     SELECT COUNT(*) FROM push_history WHERE status = 'in_progress';
     ```
   - Confirm no active or unresolved reservations exist (after `0003` is present):
     ```sql
     SELECT external_tenant_key, operation_type, status, lease_expires_at
     FROM external_tenant_reservations;
     ```
3. **Apply Migrations:** Run `0001` → `0002` → `0003` in order inside transactions. All three scripts are additive and idempotent (`IF NOT EXISTS`).
4. **Post-Migration Verification:**
   - Verify `external_tenant_reservations`, `quotes.source_quote_id`, `quotes.lineage_action`, and Phase 2 policy columns exist.
   - Verify existing `settings`, `quotes`, `tenants`, `workspaces`, `workspace_memberships`, and `push_history` row counts are unchanged.
   - Verify all commercial launch controls remain in their intended state.
5. **Application Startup Checks:**
   - Confirm server boots cleanly, health endpoint responds, and public signed-out login screen renders with registration lock intact.

---

## 3. Rollback Compatibility & Recovery Procedure

Additive database changes alone do **not** guarantee safe rollback to an older application binary if newer records were created after cutover:

- **Phase 2 formula-version jobs (`2026-12-phase2-v1`):** Older pre-Phase-2 workers cannot interpret `additionalCostPolicy`, `financingRecoveryPolicy`, or `financingReportingPolicy`. Before rolling back the application image:
  1. Pause push workers immediately.
  2. Inspect pending/in-progress jobs:
     ```sql
     SELECT id, status, job_params FROM push_history WHERE status IN ('pending', 'in_progress');
     ```
  3. Quarantine any pending `2026-12-phase2-v1` jobs (`UPDATE push_history SET status = 'cancelled' ...`) rather than letting an older binary execute them with legacy math.
- **Active or ambiguous `external_tenant_reservations`:** Older application binaries do not consult `external_tenant_reservations`. Reconcile any `ambiguous_reconciliation_required` rows and drain active reservations before resuming mutations on a rolled-back image.
- **Quote lineage & recalculated snapshots:** `quotes.source_quote_id`, `quotes.lineage_action`, and `calculation_snapshot` are additive nullable columns and remain intact if rolling back.
- **Snapshot Restore Rule:** Do **not** restore a pre-cutover database snapshot indiscriminately if post-deploy customer data, quotes, or billing records were created. Use targeted job/reservation quarantine and application image rollback instead.
