# ADR: ServiceTitan Tenant Disconnection and Data Lifecycle Architecture (Gate B)

- **Status:** Owner-Approved Architecture (Scheduled for Gate B — Not Yet Implemented)
- **Phase Reference:** Phase 6G.12F.4 / Phase 6G.12F.5
- **Scope:** ServiceTitan integration lifecycle, cross-instance API cessation, selective ServiceTitan data removal, and bulk pricing reversal safeguards.
- **Commercial Constraint:** Do not implement destructive tenant operations or tenant lifecycle schema migrations until Gate B (prior to public self-service customer onboarding).

---

## 1. Owner-Approved Architectural Decisions

The platform owner has explicitly approved the following four decisions:

1. **Permanent Removal of Tenant Push History & Reversal Snapshots on Disconnection:**
   Upon confirmed ServiceTitan tenant disconnection, permanently delete all tenant-specific `push_history` rows and embedded `original_values` reversal snapshots.
2. **Preservation of Customer-Entered External ServiceTitan Tenant ID:**
   Preserve the customer-entered external ServiceTitan `tenant_id` on the disconnected tenant record to simplify reconnection, subject to contractual confirmation with ServiceTitan.
3. **Preservation of Workspace-Level Shared Credentials by Default:**
   Preserve workspace-level `service_titan_app_key_encrypted` and `external_data_application_guid_encrypted` by default when disconnecting a tenant. Offer explicit removal of workspace-level credentials **only** when zero other connected tenants and zero active onboarding drafts depend on them.
4. **Gate B Implementation Schedule:**
   Schedule full tenant lifecycle implementation for **Gate B** (before self-service customer onboarding and live billing), keeping Gate A focused on public waitlist privacy controls and disclosures.

---

## 2. Disconnecting vs. Permanently Deleting a Tenant

| Dimension | Disconnect ServiceTitan Integration | Permanently Delete Tenant |
|---|---|---|
| **ServiceTitan API Access** | Immediately terminated cluster-wide | Immediately terminated cluster-wide (must complete Disconnect + Purge barrier first if connected) |
| **Tenant OAuth Credentials (`client_id`, `client_secret_encrypted`)** | Cleared / nullified immediately | Deleted with `tenants` row |
| **Workspace Shared Credentials (`app_key`, `external_data_guid`)** | Preserved by default; optional explicit removal only if last dependent tenant/draft | Preserved by default; optional explicit removal only if last dependent tenant/draft |
| **ST-Derived Data (`push_history`, `managed_pricebook_items`, `tenant_labor_rates`, `platform_connection_health`, `external_tenant_reservations`)** | Permanently purged for that tenant | Permanently purged for that tenant |
| **Tenant Shell & Independently Entered Config (`name`, `tenant_id`, `zip_code`, `tax_*`, `manual_tech_rate_fallback`, `after_hours_*`)** | **Preserved** in `disconnected` state (ready for clean reconnection) | **Permanently deleted** (`tenants` row removed) |
| **Independently Entered Saved Quotes (`quotes`)** | **Preserved** (API-derived values embedded in snapshots selectively addressed per Section 3) | **Preserved** with `tenant_id = NULL` (`ON DELETE SET NULL`) |
| **Workspace Settings & Locations (`settings`, `locations`)** | Preserved (API-derived `highest_tech_rate` cleared unless manual override is active) | Preserved (`default_tenant_id` cleared if matching deleted tenant) |
| **Immutable Audit History (`platform_audit_logs`, `billing_audit_logs`)** | **Preserved** (DB trigger-enforced immutable; privacy-minimized metadata only) | **Preserved** (DB trigger-enforced immutable; `ON DELETE SET NULL` + `archived_*_hash`) |

---

## 3. Mandatory Gate B Implementation Requirements

All 18 requirements below are **mandatory** when Gate B tenant lifecycle implementation begins:

1. **Persistent Cross-Instance Disconnection State:** Authoritative `integration_status` (`connected | disconnecting | disconnected`) and `purge_status` (`none | pending | in_progress | completed | failed`) persisted on `tenants` in PostgreSQL — never rely solely on in-memory flags.
2. **Monotonically Increasing Connection Generation:** Maintain `disconnect_epoch` (monotonically increasing integer on `tenants`) incremented atomically on every disconnect/reconnect transition.
3. **Immediate Prevention of New ServiceTitan Operations:** Every live ServiceTitan proxy route, queue claim (`pushQueue.claimNextJob()`), push processor, and revert endpoint must check `integration_status = 'connected'` and matching `disconnect_epoch` against PostgreSQL before issuing any ServiceTitan HTTP request.
4. **Cancellation & Accounting for Outstanding Operations:** Inside the atomic disconnect transaction, immediately mark `pending` jobs `cancelled` and set `cancel_requested_at = NOW()` on all `in_progress` jobs and active revert loops; record exact cancelled/purged counts in privacy-minimized audit logs.
5. **Prevention of Stale Workers Restoring Purged Data:** Any in-flight worker or delayed callback checking out stale memory must be fenced by `disconnect_epoch` and `integration_status = 'connected'` before writing `push_history`, `tenant_labor_rates`, `managed_pricebook_items`, or `platform_connection_health`.
6. **Cache & OAuth Token Invalidation:** Incorporate `disconnect_epoch` into both `ServiceTitanAPI.getTokenCacheKey()` and `computeTechRateScopeFingerprint()` (`techRateCache.ts`), plus immediate local eviction on disconnect.
7. **Idempotent Purge & Recovery Procedures:** Execute tenant-scoped data removal as an idempotent state-machine workflow (`pending → in_progress → completed | failed`) with automatic startup/periodic retry and manual `Retry Purge` recovery if an instance restarts or fails mid-purge.
8. **Reconnection Blocked Until Purge Completion:** Reject (`409 Conflict`) all reconnection attempts while `integration_status = 'disconnecting'` or `purge_status IN ('pending', 'in_progress', 'failed')`. Reconnection is permitted only when `integration_status = 'disconnected'` and `purge_status = 'completed'`.
9. **Ordinary Credential Editing Cannot Reactivate a Disconnected Tenant:** Standard `PATCH /api/tenants/:id` or credential rotation endpoints MUST reject credential updates on `disconnecting` or `disconnected` tenants; reactivation must go exclusively through the explicit audited Reconnect flow.
10. **Preserve Independently Entered Calculator Work:** Saved quotes (`quotes`), business pricing settings (`settings`), tax locations (`locations`), and manually entered customer names/job numbers remain intact.
11. **Preserve Manual Technician Rates:** Preserve `tenants.manual_tech_rate_fallback` and `settings.allow_manual_tech_rate_override` values entered by the customer; only clear API-derived `tenant_labor_rates` and non-manual `settings.highest_tech_rate`.
12. **Selectively Remove API-Derived Values Embedded in Calculation Snapshots:** Before Gate B completion, audit `quotes.calculation_snapshot` and `quotes.calculated_labor_rate` to identify and selectively scrub or flag any ServiceTitan payroll-derived rate values embedded inside saved quote snapshots where required, while preserving customer-entered inputs and totals.
13. **Never Automatically Reverse Live ServiceTitan Prices:** Disconnecting or deleting a tenant must **never** issue automatic reverse price writes to ServiceTitan.
14. **Preserve Immutable Administrative Audit History:** Maintain all PostgreSQL `BEFORE UPDATE OR DELETE` immutability triggers on `platform_audit_logs` and `billing_audit_logs` (`migration 0012`) untouched. Audit records for disconnect/purge must store only privacy-minimized counts and IDs — never purged ServiceTitan Content or credentials.
15. **Canonical Platform Owner Authorization for Emergency Platform-Level Disconnection:** Workspace Owners (`requireWorkspaceOwner` + `requireRecentSignIn` + CSRF) may disconnect/delete their own workspace's tenants; platform-wide emergency disconnection/purge from Platform Admin requires **canonical Platform Owner** authorization (`requirePlatformOwner` + `requireRecentSignIn` + `platformCsrf`).
16. **Explicit Confirmation & Reversal-Loss Warnings:** Pre-disconnect confirmation dialogs must display the count of reversible pushes for that tenant, require explicit typed confirmation + acknowledgment checkbox, and clearly warn that disconnecting permanently deletes Pricebook Calc's stored reversal snapshots and does not reverse live ServiceTitan prices.
17. **Historical Orphan Reconciliation Before FK Enforcement:** Run a read-only reconciliation report identifying any pre-existing orphaned `push_history` rows (`tenant_id NOT IN (SELECT id FROM tenants)`) or stale `external_tenant_reservations` and obtain explicit owner approval before adding `FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE` to `push_history`.
18. **Safe Deployment & Rollback Sequencing:** Ship additive column additions first (`DEFAULT` values, backward-compatible reads), verify on disposable isolated databases, deploy application code using the new state columns, and only enforce strict `NOT NULL` / FK constraints after orphan reconciliation is confirmed clean.

---

## 4. Unresolved Contractual Questions (Pending ServiceTitan Written Confirmation)

These items remain open for owner/legal confirmation with ServiceTitan and must not be assumed resolved by application architecture alone:

1. **Extended Retention of Bulk Reversal Snapshots (>24 Hours):** Whether ServiceTitan grants written permission to retain `push_history.original_values` for connected tenants beyond 24 hours (e.g., 7–30 days) for customer-initiated undo/revert, or whether a strict 24-hour DB TTL + customer-downloadable rollback file must be enforced.
2. **Managed Pricebook Service IDs (`managed_pricebook_items.external_service_id`):** Whether retaining opaque numeric ServiceTitan service IDs beyond 24 hours solely for subscription-tier metering is permitted under Section 5.2, or requires written authorization / alternative metering.
3. **Payroll-Derived Aggregates (`tenant_labor_rates.highest_tech_rate`):** Whether a single workspace-level aggregated maximum hourly rate (with zero individual technician identities) is subject to Section 5.2's 24-hour cache cap in PostgreSQL (in-memory `techRateCache.ts` already caps at 24 hours).
4. **External ServiceTitan Tenant ID Retention Post-Disconnect:** Confirming that preserving customer-entered `tenants.tenant_id` on a disconnected tenant shell for reconnection complies with Section 5.4.
5. **Customer-Supplied Application Key Model & Hosting Subprocessor:** Confirming that workspace-supplied ServiceTitan App Keys / GUIDs (Section 2.2) and hosting on Replit + Replit-managed PostgreSQL satisfy ServiceTitan's commercial distribution and third-party service provider terms.
