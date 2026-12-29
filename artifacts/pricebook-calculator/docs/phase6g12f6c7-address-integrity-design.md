# 6G.12F.6C.1A.7 — Consent evidence and historical addresses

Status: **approved with modifications and implemented in 1A.7B.** The sections below are the original proposal;
where they differ, the "As implemented" section at the end governs.
Reviewed commit: `1cdb229`. Tests: `server/phase6g12f6c7-address-integrity.test.ts`
(8 pass, 9 `FINDING` tests fail on purpose until a fix lands).

## 1. Findings

| # | Finding | Verdict |
|---|---------|---------|
| 1 | A previous address is suppressed for every inquiry that uses it | **Confirmed.** Introduced by `1cdb229`, for stale screens and in-flight corrections. |
| 2 | A 12-character hash prefix alone authorizes a previous address | **Confirmed.** Shown with a simulated collision; a real one is very unlikely, but the evidence is weak. |
| 3 | A repeat withdrawal moves the reconsent cut-off without an audit record | **Confirmed** for both withdrawal actions. |

Finding 1 detail: B loses consent; B's later sign-up is also forced to "no consent". The suppression
cannot be deleted; only B's own verified reconsent lifts it. Every such case is identifiable from the
`marketing_withdrawn` event (`inquiryId`, `suppressedInquiryIds`).

Related behavior recorded by `OBSERVED` tests (all except the first predate `1cdb229`):

- After two corrections, only the seen and current addresses are reached, not the one between.
- A privacy request raised before a correction completes against the new address alone.
- If B opted out and A is then corrected away from that address, the database trigger carries the
  opt-out to A's new address (protective direction).
- A resent request cannot be told apart from a new one.
- A recovery file is not reported outdated after reconsent followed by a new withdrawal. A restore to
  between the two would lose the second withdrawal undetected.

## 2. Existing evidence about historical addresses

| Source | Hash | Immutable | What it shows |
|--------|------|-----------|---------------|
| `consent_lifecycle_events` `email_corrected` | 12-char prefixes | Yes | The record was corrected |
| `platform_audit_logs` `prospect.email_corrected` | 12-char prefixes | Yes | Same |
| `marketing_reconsent_records` | Full + inquiry id | Yes | Owner-attested consent for that address; only reconsented addresses |
| `notification_outbox` `inquiry-confirmation:env:id` | Full | No | Address originally submitted; not present for every inquiry |
| `marketing_consent_suppressions.source_inquiry_id` | Full | No (overwritten) | Weak |

Privacy requests store no address. `dedup_hash` is overwritten by a correction.

A stronger **association** is possible without raw addresses. **Ownership** is not: a mistyped address
is associated with the inquiry just as strongly as a correct one. Correction verification
(`email_reply_verified`, `owner_direct_verification`) says nothing about who owns the old address.

## 3. Recommended policy

1. A withdrawal automatically applies to the inquiry's **current** address only, and to every inquiry
   sharing it (unchanged). No history, however strong, selects a second address automatically.
2. If the admin saw, or the request arrived with, an earlier address of this inquiry, the current
   address is still withdrawn. The response says the earlier address was **not** suppressed, and the
   item is retained for resolution (point 4). An address with no history here is still refused.
3. Suppressing an earlier address is a separate, explicit action requiring: the typed address, an
   attestation that the request came from that mailbox (or a signed written request) with a reference,
   an association check, and a preview of how many other inquiries it affects.
   The attestation is the authority. History only corroborates.
4. Retention uses existing storage: a `prospect_privacy_requests` row (`marketing_withdrawal`,
   `verification_pending`) with the full hash of the earlier address in the immutable
   `platform_audit_logs` details. Completing it requires either an active suppression for that hash or
   a recorded decision that the address is not the requester's.
5. A correction continues to remove consent and never grants it.

**Trade-off to approve:** if the earlier address really is the requester's and they had reconsented on
it, it stays unsuppressed until an admin resolves the held item. No row of theirs is marketable there,
but a new public sign-up with that address could opt in.

## 4. Shared and incorrectly entered addresses

- Shared current address: one opt-out still covers everyone using it.
- Mistyped earlier address: never touched automatically; the admin declines the held item.
- Genuine earlier address (changed job or alias): explicit action in point 3.
- Several corrections: each earlier address is resolved individually.
- Older events with prefixes only: the prefix may corroborate proceeding on the current address or an
  attested explicit action, never select an address by itself (closes finding 2).
- New corrections also store `previousEmailHash` / `newEmailHash` in full (same unsalted SHA-256 as
  suppressions). These are pseudonymous personal data in an append-only table; the erasure design
  must account for that.

## 5. Storage and migration

**No migration or new table.** The work uses existing jsonb details, `marketing_withdrawn` (already an
allowed event type) and existing privacy request statuses. No historical rows are changed or backfilled.

## 6. Repeat withdrawal audit

- The admin screen creates a `requestId` when a withdrawal form is opened and reuses it on retries.
- Under the inquiry lock, a known `requestId` (same inquiry and action) returns the original result
  plus the current state, and writes nothing. It does not move the reconsent cut-off or re-suppress.
  Reuse for a different inquiry or action is refused.
- A new `requestId` is deliberate. One event per request: `marketing_withdrawn` with `repeat: true`,
  plus `sales_inquiry_audit` (`marketing_withdrawal_repeated`, added to the timeline) and
  `platform_audit_logs`. Fields: actor, time, environment, inquiry, reason, requested action,
  verification method where given, suppression id, original `suppressed_at`, new cut-off.
- No second `inquiry_withdrawn` event; original withdrawal columns are not overwritten.
- A request without a `requestId` (old browser tab) is treated as deliberate: the protective choice.

## 7. Compatibility

- **Privacy requests:** record the subject address hash in the audit details at creation. If the
  address changed before completion, require the earlier address to be resolved as in point 4.
  Older requests have no hash: show that the address was corrected and require acknowledgement.
- **Suppression recovery:** file format is unchanged. Proposed addition: treat a file as outdated when
  a listed hash has `suppressed_at` later than the file's `generatedAt`.
- **Trigger carry-over:** leave as is; changing it needs a migration and weakens protection.
- **Lock order:** unchanged (inquiry, then addresses, then row).

## 8. Tests that the policy would change

`phase6g12f6c6` asserts that the previous address is suppressed after a correction (execution orders,
stale screen, privacy, stress). Those assertions encode the behavior in finding 1. Changing them needs
explicit approval; they would be replaced by "current address suppressed, earlier address untouched
and held for resolution". The `FINDING 3` tests would also send a `requestId`.

## As implemented (1A.7B)

- No new email data is stored. A review points at the immutable correction event id; privacy requests do **not**
  record a subject address hash (replaces section 7, first bullet). Completion instead requires every correction
  made after the request to have a resolved review.
- A review is a `prospect_privacy_requests` row plus immutable `prospect.previous_address_review_opened` /
  `_resolved` audit entries, which are what decide whether it is open. It can only be closed by resolving it.
- The 12-character prefix never selects an address. It lets an out-of-date view proceed on the current address, and
  rejects a mistyped entry at resolution. Authority to suppress is the administrator's attestation and reference.
- `requestId` is optional so that old browser tabs can still record an opt-out; without it a request is deliberate.
- No migration, new table or historical change.

### Changed test expectations

| Test | Before | Now | Why |
|------|--------|-----|-----|
| 6c6 order reconsent, correct, withdraw (both kinds) | earlier address suppressed | left unsuppressed, review open | no automatic historical suppression |
| 6c6 stale screen | both addresses suppressed; earlier cannot opt in | current only; review open | same |
| 6c6 stale screen, repeat | no new event | one new audit event, no new inquiry withdrawal or review | repeats are audited |
| 6c6 privacy completion | completes after withdrawal | waits for the review | premature completion |
| 6c6 stress | earlier address always suppressed | fixed only when reconsent was refused | order dependent |
| 6c6 shared address | original address suppressed | only corrected addresses asserted | order dependent |
| 6c7 two corrections, privacy request | recorded the old behavior | approved behavior | replaced observations |
| 6c7 recovery observation | file accepted after reconsent and new withdrawal | replaced by refusal tests | recovery gap |
