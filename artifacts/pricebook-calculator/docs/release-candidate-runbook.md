# Pricebook Calculator — Release Candidate Migration & Rollback Runbook

## 1. Authorized Migration Sequence & SHA-256 Checksums

Apply additive migrations in exact numerical order against the target PostgreSQL database **only after explicit owner authorization**:

| Order | File | SHA-256 Checksum | Purpose |
|---|---|---|---|
| 1 | `migrations/0001_phase1_durable_push_queue.sql` | `d159b56bf23bdcc38487b345a18a644b42127faede1adb84539ad2590295e75c` | Durable push queue columns, leases, and indexes |
| 2 | `migrations/0002_phase2_financial_policies.sql` | `3015dea38b2f70f028fba43b1297eba030f040364ff0e5cd44b8a0602fec9d37` | Customer-configurable additional cost & dual-dimension financing policies + quote snapshots |
| 3 | `migrations/0003_rc_hardening_reservations_and_quote_lineage.sql` | `9c1cfbeb1f218cddc3887faf04094506151dc1bc42ff72cfef73736a475f5985` | Atomic `external_tenant_reservations` table + `quotes.source_quote_id` and `quotes.lineage_action` |
| 4 | `migrations/0004_final_rc_personal_defaults_and_login_sessions.sql` | `b6dbeb9eb73af9d49f25200436f21ed0297f34138ae5ec3517383b60f9cd480f` | Personal default tenant (`workspace_memberships.default_tenant_id`) + deduplicated Clerk login session tracking (`login_events.clerk_session_id` + partial unique index) |
| 5 | `migrations/0005_final_financial_policies_after_hours_and_comp.sql` | `4cd92ddd7e5a54fd073fdf2aa4f0547250a0799c79e2e5929cea5fdc83727dd1` | Independent After Hours technician pay multiplier (`tenants.after_hours_tech_pay_multiplier`), admin manual tech pay fallback (`tenants.manual_tech_rate_fallback`), workspace temporary manual override policy (`settings.allow_manual_tech_rate_override`), and ServiceTitan compensation completeness metadata on `tenant_labor_rates` |
| 6 | `migrations/0006_phase5_commercial_plans_and_entitlements.sql` | `7dcdf6824e1ba3a5e16e0c7182165308ac3933765e4a592cf1ea12935071dcaf` | Commercial vertical SaaS plan tiers (`starter`, `growth`, `pro`, `enterprise`, `consultant_partner`), `billing_plans.tier_order` and `billing_plans.is_legacy` preserving legacy `individual`/`business` plans and existing workspace subscriptions |
| 7 | `migrations/0007_phase5_managed_items_and_priority_queue.sql` | `f0a5a69b9c73e841c4d370a4975c1e26fe861f649acf9150714a254dca33275e` | Atomic `managed_pricebook_items` capacity table, `push_history.priority_tier` + `effective_plan_id` for anti-starvation priority scheduling, and `billing_workspace_subscriptions.onboarding_fee_billed_at` + `onboarding_fee_amount_cents` for one-time onboarding fee tracking |
| 8 | `migrations/0008_phase6_sales_inquiries_and_managed_item_lifecycle.sql` | `f3f9bd6bf8b62dd61f93aac85a8ca952e103a524ab04d6e0d26e71a800140fb5` | Authoritative managed-item deactivation/verification lifecycle columns (`deactivated_at`, `deactivation_reason`, `last_verified_at`) + shared `sales_inquiries` & `sales_inquiry_audit` tables for Enterprise and Consultant Partner leads |
| 9 | `migrations/0009_phase6b_founding_campaigns_and_waitlist.sql` | `7eeb05065766b3d6c13ab16ef898c2fbcd3a9bf19090e5275b7e55acd3ed443b` | Reusable promotional campaigns (`promotional_campaigns`, `promotional_campaign_versions`, `promotional_provider_mappings`, `promotional_enrollments`, `promotional_audit_log`), seeded `founding-customer-2026` campaign (25% off, 12 months, 50 orgs, base plans only), and Founding waitlist columns on `sales_inquiries` |

### Owner-Approved Commercial & Operational Policies (Recorded Phase 6A & 6B)
- **A. Stripe Sandbox Capacity Expansion & Provisioning (Phase 6B Approved):** Authorized sandbox resource caps increased to **18 products / 34 prices** (up from 11/22), preserving all legacy resources. Provisioned 7 new sandbox products, 10 new sandbox prices (`18/18 products`, `32/34 prices`), and 1 product-restricted Founding Customer coupon (`qoAuQ1Jm`, 25% off, 12 months, Starter/Growth/Pro base products only).
- **B. Sandbox Checkout Session Cap (Blocked at 15/15):** Cumulative sandbox Checkout sessions are already 15/15 (`8 complete`, `7 expired`); zero new Checkout sessions were created pending explicit additional session allowance.
- **C. Founding Customer Program Terms:** 25% off Starter, Growth, and Multi-Location / Pro **base subscriptions only** for the first 12 months; limited to 50 qualifying customer organizations; monthly and annual billing eligible (annual discount stacking permitted); excludes additional Pro tenants, Guided Onboarding, Enterprise, Consultant Partner, and legacy plans; pre-launch waitlist required with no pre-launch payments.
- **D. Technician Compensation Stale-Cache Cap:** Fresh cache TTL = **1 hour**; maximum stale compensation age = **24 hours** (`MAX_STALE_TECH_RATE_AGE_MS`), used strictly during eligible transient API errors and never overriding a valid current ServiceTitan response lacking positive pay.
- **E. Managed Pricebook Item Lifecycle:** Distinct active managed ServiceTitan services count per workspace/tenant; authoritatively verified inactive or deleted services automatically release capacity while preserving all historical quotes, audit records, and pricing history; reactivated services must reacquire capacity before management operations; incomplete pagination or API errors never release capacity.
- **F. Consultant Partner Enrollment & External Emails:** Manual Platform Super Admin approval required for Consultant Partner enrollment; real external Resend notification emails remain deferred (suppressed/mocked in development).
- **Production Deployment & Live Activation:** Remains **UNAUTHORIZED** pending separate explicit owner sign-off. All four commercial launch flags remain `false`.

### Dependencies & Existing Data Preservation
- `0004`, `0005`, `0006`, `0007`, and `0008` depend on the workspace/auth/billing foundation (`workspace_memberships`, `tenants`, `settings`, `tenant_labor_rates`, `login_events`, `billing_plans`, `push_history`, `billing_workspace_subscriptions`) and must run after `0001`–`0003` in numerical order.
- All eight migrations are strictly additive and idempotent (`IF NOT EXISTS` / `ON CONFLICT DO UPDATE`), preserving all existing rows, tenant-specific `after_hours_multiplier` values, and legacy plan subscriptions/versions/agreements.
- Historical `login_events` rows retain `clerk_session_id = NULL` and are never deleted or fabricated.
- `workspace_memberships.default_tenant_id` uses `ON DELETE SET NULL` so removing a tenant never fails or cascades into membership deletion.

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
3. **Apply Migrations:** Run `0001` → `0002` → `0003` → `0004` → `0005` → `0006` in order inside transactions. All six scripts are additive and idempotent.
4. **Post-Migration Verification:**
   - Verify `external_tenant_reservations`, `quotes.source_quote_id`, `quotes.lineage_action`, `workspace_memberships.default_tenant_id`, `login_events.clerk_session_id`, `login_events_user_clerk_session_uidx`, `tenants.after_hours_tech_pay_multiplier`, `tenants.manual_tech_rate_fallback`, `settings.allow_manual_tech_rate_override`, `billing_plans.tier_order`, `billing_plans.is_legacy`, and Phase 2 policy columns exist.
   - Verify existing `settings`, `quotes`, `tenants`, `workspaces`, `workspace_memberships`, and `push_history` row counts are unchanged.
   - Verify all commercial launch controls remain in their intended state.
5. **Application Startup Checks:**
   - Confirm server boots cleanly, health endpoint responds, and public signed-out login screen renders with registration lock intact.

---

## 3. Rollback Compatibility & Recovery Procedure

Additive database changes alone do **not** guarantee safe rollback to an older application binary if newer records were created after cutover:

- **Phase 2, Phase 3 & Phase 4 formula-version jobs (`2026-12-phase2-v1`, `2026-12-phase3-v1`, `2026-12-phase4-v1`):** Older workers cannot interpret newer formula versions (`2026-12-phase4-v1` adds independent After Hours technician pay vs selling-price multipliers and strict compensation-resolution blocking). Before rolling back the application image:
  1. Pause push workers immediately.
  2. Inspect pending/in-progress jobs:
     ```sql
     SELECT id, status, job_params FROM push_history WHERE status IN ('pending', 'in_progress');
     ```
  3. Quarantine any pending `2026-12-phase2-v1`, `2026-12-phase3-v1`, or `2026-12-phase4-v1` jobs (`UPDATE push_history SET status = 'cancelled' ...`) rather than letting an older binary execute them with legacy math.
- **Personal default tenant, Clerk session & Phase 4 columns (`0004`, `0005`):** All added columns (`default_tenant_id`, `clerk_session_id`, `after_hours_tech_pay_multiplier`, `manual_tech_rate_fallback`, `allow_manual_tech_rate_override`, and `tenant_labor_rates` counts) are additive nullable or defaulted columns. They are safe to leave in place during an application rollback and do not need to be dropped.
- **Active or ambiguous `external_tenant_reservations`:** Older application binaries do not consult `external_tenant_reservations`. Reconcile any `ambiguous_reconciliation_required` rows and drain active reservations before resuming mutations on a rolled-back image.
- **Quote lineage & recalculated snapshots:** `quotes.source_quote_id`, `quotes.lineage_action`, and `calculation_snapshot` are additive nullable columns and remain intact if rolling back.
- **Snapshot Restore Rule:** Do **not** restore a pre-cutover database snapshot indiscriminately if post-deploy customer data, quotes, or billing records were created. Use targeted job/reservation quarantine and application image rollback instead.
