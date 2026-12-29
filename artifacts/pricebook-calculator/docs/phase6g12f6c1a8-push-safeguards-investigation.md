# 6G.12F.6C.1A.8 — ServiceTitan push safeguards: investigation and proposed design

Status: **for independent review. No application code was changed.**
Reproductions: `server/phase6g12f6c1a8-push-safeguards.test.ts` (fake ServiceTitan, synthetic data). An `OBSERVED`
test passes while the defect exists. IDs below match the test names. "Code" means found by reading, not reproduced.
ServiceTitan's real behaviour was not tested.

## Every path that writes to ServiceTitan

| Path | Who the server lets in | Lock on tenant | Original price kept | Plan check | Minimum margin |
|---|---|---|---|---|---|
| Installation bulk reprice (`/push`, queued) | reprice permission | yes (not renewed while loading) | after each batch, successes only | at submit | at submit, margin mode only |
| Repair bulk reprice (`/push-repair`, queued) | reprice permission | same | same | at submit | at submit, margin mode only |
| Retry | not add-only or none | same as bulk | same | **none** | **none** |
| Reversal | reprice permission | yes | uses stored originals | at request | not applicable |
| Single new task | add permission | yes | not applicable | item limit | **none; price comes from the browser** |
| Single-item reprice (`PATCH services/:id`) | reprice permission | **none** | **none** | item limit | **none** |
| Image upload | add permission | **none** | **none** | **none** | not applicable |
| Cost test (`test-cost-update`) | workspace admin | **none** | **none** | **none** | **none** |

There is no separate "scheduled" execution: jobs are queued and run by a worker polling every 2 seconds. The same
worker recovers interrupted jobs. Cancellation and history deletion do not write to ServiceTitan.

## The five reported findings

1. Retry does not recheck plan eligibility — **confirmed** (F4).
2. Retry does not recheck minimum margin — **confirmed** (F5).
3. Reversal against queued or running pushes — **partly confirmed** (F11). The server never checks the status. A queued
   push has no stored originals, so it is refused. A running one is refused only while its reservation is live, which
   can lapse (F8).
4. Administrators can delete running records — **confirmed** (F3).
5. Success replaces the image warning — **confirmed** (F20): only one notification is shown at a time.

## Prioritized findings

"None" under Migration means no database change. Compatibility covers queued and historical jobs.

| ID / severity | Affected | Current behaviour | Business impact | Recommended correction | Migration | Compatibility |
|---|---|---|---|---|---|---|
| F1 Critical | Cost test action | Any workspace admin can call it. Sends five live changes, always to production ServiceTitan; bypasses lock, plan and history. Restores only hours, only if the reply shows a change and the original was not 0. | Live services left with test values. No record. No screen uses it. | Remove the route. | None | None |
| F2 Critical | Bulk push | Originals are recorded only for successful writes, after each batch. An uncertain write (timeout, 502, 504) keeps none. Code: a 500 counts as a definite failure; a crash loses up to one batch (20–50). | Prices changed with no way to restore them. | Save every intended change (old and new) before the first write; mark each applied, failed or unknown. Reversal checks unknown ones against the live price. | None (same JSON column) | Old entries have no state: treat as applied. Already-lost originals cannot be recovered. |
| F3 Critical | History deletion | A running or queued record can be deleted. Writing continues for at least the current batch. | Changed prices with no record or reversal. | Refuse deletion while pending or running, and while originals are unreversed. Audit every deletion. | None; soft delete would need one | Already deleted records are gone. |
| F4 High | Retry | No plan check. | Downgraded customers keep bulk repricing. | Run the same checks as a new push. | None | Old history stays; retry may now be refused. |
| F5 High | Retry | No minimum margin check. | Prices below the company floor. | Same single check. | None | As above. |
| F6 High | Worker | Nothing is rechecked at execution: membership, tenant assignment, permission, coverage, plan, minimum margin. | A removed or restricted user's queued job still changes live prices. | Recheck at claim and before the first write; fail with a clear reason. | None | Queued jobs without a requester: fail and ask to resubmit. |
| F9 High | Both bulk pushes | The minimum is applied only in margin mode. | A user chooses another mode and goes below the floor. | Compute the resulting margin per service and hold back those below. | None | Some previously accepted settings would be refused. Needs your decision. |
| F10 High | Queued jobs | The job reads the connection when it runs. If its ServiceTitan tenant ID changed, it writes to the new one. | Wrong company's pricebook repriced. | Store tenant ID and environment with the job; stop on mismatch. Block connection edits while jobs exist. | None | Queued jobs lacking them: fail and resubmit. |
| F8 High | Reservation | Not renewed while catalogs load (lease 120 s). Slow loads fail; another operation can take the tenant meanwhile. | Large pricebooks may never push; overlapping writes. | Renew with the job heartbeat; stop writing if lost. | None | None |
| F16 High | Single-item reprice | Accepts any number, including negative; no lock, floor, original or history. No screen found that uses it. | Unrecoverable bad price; overlaps a bulk push. | Remove it, or route it through the same gate. | None | Confirm no outside caller. |
| F12 High | Reversal | A partial or wholly failed reversal is marked "reverted" and refused afterwards. | Customer left with wrong prices and no retry. | Track per service; "partly reverted" can be resumed. | None (status is free text) | Already mislabelled records can be identified from their reversal audit. |
| F13 High | Reversal | If the current price cannot be read, it is overwritten anyway. | Someone's later manual price is lost. | Treat unreadable as a conflict. | None | None |
| F7 High | Uncertain outcomes | Tenant is locked permanently; no route or screen clears it. | All pushes and reversals stop until someone edits the database. | Audited reconciliation: show affected services and live prices, then clear. | None | Existing locks become clearable. |
| F15 Medium | Interrupted worker | The job is marked failed, but the tenant unlocks by expiry without reconciliation. | New work runs over unknown state. | Lock for reconciliation when writes had started. **Ship only after F7.** | None | Old failed jobs unaffected. |
| F19 Medium | Image upload | Add-only users can attach an image to any existing service, with no lock or plan check. Code: the request sends a one-image list, which may replace existing images. | Existing catalog content changed. | Allow only for a task this user just created, or require reprice permission; verify replace behaviour. | None | None |
| F21 Medium (code) | New task | Price is taken from the browser; margin floor not applied. | Task created below the floor. | Recalculate on the server. | None | Old browser screens would need reload. |
| F14 Medium | Retry | Accepts a queued, running or reverted record. | Duplicate or unwanted re-application. | Allow only finished, unreverted pushes; one active retry. | None | None |
| F17 Medium | History | "Completed" even when every update failed. | Users believe prices changed. | "Completed with errors" or "failed". | None | History unchanged. |
| F18 Medium | Queue | A job waiting for a busy tenant is reclaimed continuously. | Database load; misleading attempt count. | Delay before the next claim. | Optional "not before" column | Queued jobs unaffected. |
| F20 Medium | Task screens | Success notification replaces the image warning. | User does not know the image is missing. | One combined message. | None | None |
| F22 Low (code) | Bulk push | Does not count against the managed item limit. | Plan limit not enforced. | Business decision. | None | May block existing large catalogs. |
| F23 Low (code) | Audit | Cancel and delete record no actor. Add-only users may cancel a reprice. | Weak accountability. | Audit both; decide who may cancel. | None | Forward only. |

## The other questions

- **Workspace and tenant ownership:** checked at request time on every route above. Retry and reversal check the
  tenant belongs to the current workspace. The worker does not recheck the requester (F6).
- **Trusted records:** retry and reversal use stored server records. The browser supplies only the reversal's force
  flag and reason. The screen never sends them, so a reversal conflict cannot be overridden from it.
- **Settings changed after queuing:** rates, tax and formula policies are fixed at submission, so later changes do not
  alter the calculation. Catalog costs are read at execution. A raised minimum margin is not applied (F6).
- **Duplicates:** one running job per tenant, and a shared reservation across workspaces. A double submission queues
  two jobs; the second usually finds nothing to change.
- **Cancellation:** takes effect between batches; already written prices stay and their originals are saved.

## Proposed design

One **write gate** that every ServiceTitan change goes through, at the moment of writing:

1. Authorize: current member, tenant assignment, operation permission (add, reprice, revert), coverage, plan.
2. Confirm the target: same ServiceTitan tenant and environment as when requested.
3. Check each price: finite, not negative, at or above the minimum margin.
4. Hold a renewed tenant reservation.
5. Record intent (old and new price) before writing; record the outcome after. Unknown stays unknown.
6. An unknown outcome locks the tenant until an audited reconciliation.

Records with originals cannot be deleted. No new table is required.

**Order of delivery**

1. Remove F1 and F16 routes (small, immediate).
2. Protect evidence: F2, F3, F12, F13.
3. Execution-time gate: F4, F5, F6, F10, F14.
4. Reservation and recovery: F8, F7, then F15, F18.
5. Margin in all modes and server pricing: F9, F21.
6. Messages and accountability: F17, F19, F20, F22, F23.

**Deploying:** drain or cancel queued jobs before release. Jobs queued by the old version lack the new target fields
and should fail with "submit again", writing nothing.

## Proposed requirements for independent review (not authorized for implementation)

These design directions were given after the investigation. Where they differ from the sections above, these govern.

| # | Requirement | Findings | Still to be defined |
|---|---|---|---|
| R1 | Remove the unused cost-test and single-item reprice actions, preserving legitimate supported workflows. | F1, F16 | Confirm no screen or outside caller depends on them. |
| R2 | Enforce the configured minimum margin in all applicable pricing modes, using final calculated results. | F5, F9, F21 | How margin is calculated for each mode. |
| R3 | Replace silent manager and administrator exemptions with explicit, documented, authorized overrides. | F9 | Who may override, required reason, audit record. |
| R4 | Preserve intentionally zero-priced services and credits through a separately defined policy. | design step 3 | The policy. It replaces the blanket "not negative" check. |
| R5 | Require reconciliation before clearing an uncertain ServiceTitan operation lock. | F7, F15 | Evidence that counts as reconciled. |
| R6 | Limit reconciliation authority to workspace owners and specifically authorized workspace administrators. | F7 | How an administrator is authorized and revoked. |
| R7 | Count distinct active managed services against plan capacity, including bulk repricing. | F22 | Existing catalogs already over capacity. |
| R8 | Never count an already managed service twice. | F22 | Existing reservation key already supports this. |
| R9 | Preserve original pricing evidence before external writes. | F2 | None. |
| R10 | Never allow deletion of active execution or recovery evidence. | F3 | Retention of finished, unreversed records. |
| R11 | Preserve accurate partial reversal outcomes. | F12, F13 | None. |

## Still open

- How long to keep finished push records that have not been reversed.
- Whether add-only users may cancel a reprice (F23).

## Until corrected

Do not delete running records, use reversal or retry on records you are unsure of, or call the cost test action.
