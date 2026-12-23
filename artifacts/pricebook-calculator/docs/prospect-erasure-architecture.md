# Proposed Future Prospect Erasure & Selective Anonymization Architecture

- **Status:** Architecture Proposal Only — **DO NOT EXECUTE** in Phase 6G.12F.5
- **Scope:** Founding Customer waitlist prospects, Enterprise inquiries, and Consultant Partner inquiries (`sales_inquiries`, `sales_inquiry_audit`, `prospect_privacy_requests`, `notification_suppression_list`, `platform_audit_logs`).
- **Precondition:** Requires explicit owner approval and legal review before implementing execution endpoints or automated erasure jobs.

---

## 1. Selective Anonymization Matrix (Proposed Future Procedure)

When a verified `personal_data_deletion` privacy request is fulfilled by the canonical Platform Owner (with `requireRecentSignIn` + CSRF + explicit typed confirmation):

| Data Category | Storage Location | Proposed Future Erasure / Anonymization Action | Rationale |
|---|---|---|---|
| **Contact names** | `sales_inquiries.first_name`, `last_name` | Replace with fixed non-PII sentinel (`"[Redacted]"`, `"[Redacted]"`) | Removes direct personal identifiers while preserving non-PII aggregate pipeline counts |
| **Email addresses** | `sales_inquiries.business_email` | Replace with non-recoverable tombstone (`redacted-<id>@erased.invalid`) | Removes email PII; prevents future outreach |
| **Telephone numbers** | None currently stored as dedicated column; check free-text fields | Scrubbed via free-text redaction below | Prevents residual phone numbers in notes/requirements |
| **Company information** | `sales_inquiries.company_name`, `job_title`, `company_website`, `annual_revenue_range` | Replace `company_name` with `"[Redacted Organization]"`; set `job_title`, `company_website`, `annual_revenue_range` to `NULL` | Prevents indirect re-identification of small B2B founders/sole proprietors |
| **Free-text inquiry messages** | `sales_inquiries.requirements` | Replace with `"[Redacted per verified erasure request]"` | Eliminates unstructured PII (names, phones, addresses, custom details) |
| **Internal notes containing PII** | `sales_inquiries.internal_notes` & `sales_inquiry_audit.note` (for `note_added` / stage transitions) | Replace `sales_inquiries.internal_notes` with `NULL`; scrub `sales_inquiry_audit.note` to `"[Redacted per verified erasure request]"` while retaining `previous_status`, `new_status`, `created_at`, `actor_user_id` | Eliminates operator-entered PII while preserving pipeline event chronology |
| **Historical consent evidence** | `sales_inquiries.contact_consent`, `marketing_consent`, `original_marketing_consent`, `consent_recorded_at`, `disclosure_version`, `marketing_consent_withdrawn_at` | Retain boolean flags, timestamps, and `disclosure_version` on the anonymized tombstone row (with `contact_consent = FALSE`, `marketing_consent = FALSE`) | Preserves compliance proof of original disclosure version & withdrawal timestamps without personal identifiers |
| **Deduplication identifiers** | `sales_inquiries.dedup_hash`, `source_ip_hash` | Replace `dedup_hash` with random one-time non-reversible token (`erased:<uuid>`) and set `source_ip_hash = NULL` | Prevents re-linking the anonymized row to the individual's email address if they later re-submit |
| **Marketing suppression records** | `notification_suppression_list` (`recipient_hash`) | If the prospect previously withdrew marketing consent or requested no future outreach, optionally retain ONLY the salted/SHA-256 `recipient_hash` with reason `'privacy_erasure_suppression'` (zero plaintext email) if required by law to prevent re-contact | Balances erasure with anti-re-contact obligations (subject to legal confirmation) |
| **Related inquiry audit & privacy request records** | `sales_inquiry_audit`, `prospect_privacy_requests` | Preserve structural rows (`id`, `inquiry_id`, `environment`, `request_type`, `status = 'completed'`, `requested_at`, `completed_at`, `actor_user_id`); ensure `reason` contains only privacy-minimized text (never names/emails) | Maintains verifiable proof that the privacy request was received, verified, and completed |
| **Exported data handling** | Previously downloaded CSV files (outside DB) | Record in `platform_audit_logs` whether the prospect's environment had prior CSV exports (`sales_inquiries_exported` events) and display an operator checklist reminding the owner to purge matching rows from any offline/CRM copies | Server cannot remotely delete already-downloaded CSV files; operational procedure is required |

---

## 2. Conflict Analysis: Privacy Removal vs. Permanent Audit Immutability

- **`platform_audit_logs` & `billing_audit_logs` (`migration 0012`):**
  - Protected by PostgreSQL `BEFORE UPDATE OR DELETE` triggers (`trg_platform_audit_logs_immutable`, `trg_billing_audit_logs_immutable`) that unconditionally prohibit row deletion and core column modification.
  - **Conflict Assessment:** **No conflict exists** provided all `platform_audit_logs` and `billing_audit_logs` writes remain **strictly privacy-minimized** (storing only `inquiryId`, `environment`, `requestType`, `status`, and aggregate counts — **never** prospect names, emails, company names, or free-text messages).
  - **Guardrail:** Never weaken, disable, or bypass `migration 0012` immutability triggers for prospect erasure.
- **`sales_inquiry_audit`:**
  - Currently does **not** have an immutability trigger (`ON DELETE CASCADE` on `sales_inquiries(id)`), so selective scrubbing of `sales_inquiry_audit.note` during future anonymization is technically clean without touching `platform_audit_logs`.
- **CSV Export Audit Trail:**
  - `sales_inquiries_exported` entries in `platform_audit_logs` already store zero exported PII (only `{ environment, exportProfile, scope, exportedCount }`), creating zero conflict with erasure.
