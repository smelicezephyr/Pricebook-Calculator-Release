# Gate B Permanent Engineering & Compliance Backlog

This backlog tracks mandatory architecture, privacy, and ServiceTitan lifecycle items scheduled for **Gate B** (prior to opening public self-service customer registration, checkout, live billing, and production enforcement). Gate A (public Founding Customer waitlist) remains independently gated.

---

## 1. ServiceTitan Tenant Lifecycle & Data Removal (Owner-Approved ADR)
- **Authoritative Spec:** [`docs/adr-servicetitan-tenant-lifecycle-gate-b.md`](./adr-servicetitan-tenant-lifecycle-gate-b.md)
- **Summary of Approved Scope:**
  - Persistent cross-instance disconnection state (`integration_status`, monotonic `disconnect_epoch`, `purge_status`) on `tenants`.
  - Immediate multi-instance API cessation across live proxy routes, `pushQueue`, `pushProcessor`, and revert loops.
  - Permanent deletion of tenant-specific `push_history` (including `original_values` reversal snapshots), `managed_pricebook_items`, `tenant_labor_rates`, `platform_connection_health`, and `external_tenant_reservations` on confirmed disconnect.
  - Preservation of customer-entered `tenants.tenant_id` (pending contractual confirmation), independently entered `quotes`, manual technician rates, and workspace-level shared credentials by default (explicit removal only when 0 other connected tenants or active onboarding drafts remain).
  - Canonical Platform Owner authorization for emergency platform-level disconnect/purge; Workspace Owner + `requireRecentSignIn` + typed confirmation + reversal-loss warning for self-service disconnect/delete.
  - Read-only historical orphan reconciliation prior to enforcing `push_history.tenant_id` foreign key cascade.

## 2. ServiceTitan 24-Hour Retention & Contractual Confirmations
- Resolve open contractual questions documented in Section 4 of `docs/adr-servicetitan-tenant-lifecycle-gate-b.md`:
  - Reversal snapshot retention window (>24h written permission vs. 24h DB TTL + customer-exported rollback file).
  - `tenant_labor_rates` 24-hour DB TTL alignment with `techRateCache.ts`.
  - `managed_pricebook_items` metering compatibility.
  - Selective scrubbing of any API-derived labor rate values embedded in `quotes.calculation_snapshot`.

## 3. Customer Account, Workspace Deletion & Data Export
- Self-service workspace cancellation, customer data export, and account deletion workflow (handling non-cascading FKs on `workspace_invitations` and `platform_support_sessions`, and populating `archived_*_hash` attribution on immutable audit tables per `migration 0012`).
- Published Terms of Service (`/terms`) and versioned acceptance recording during onboarding.
- Legacy plaintext column retirement (`tenants.client_secret`, `tenants.app_key`, `settings.servicetitan_password`, `settings.admin_pin`) after verification.

## 4. Automated Retention Enforcement & Prospect Anonymization (Post-Owner Approval)
- Activate owner-approved retention schedules configured in `shared/retentionPolicy.ts` (currently **provisional and disabled** — zero automated deletion active).
- Implement owner-approved selective prospect anonymization per [`docs/prospect-erasure-architecture.md`](./prospect-erasure-architecture.md) (deferred — not executed in Gate A foundation phase).
