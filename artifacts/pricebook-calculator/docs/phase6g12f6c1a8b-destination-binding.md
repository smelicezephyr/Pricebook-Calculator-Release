# Phase 6G.12F.6C.1A.8B: destination binding and execution-time authorization

Status: implemented locally, **awaiting independent review**. Not published, not pushed to GitHub. No migration,
no data change, no flag change. ServiceTitan was mocked in every test.

## Findings

| Finding | Result |
|---|---|
| F6: worker writes after the requester lost access | Confirmed, corrected |
| F10 (Critical): queued push follows the connection to another ServiceTitan tenant | Confirmed, corrected |
| F4: retry repeats a bulk reprice the plan no longer allows | Corrected in the underlying code (Retry stays held) |
| F5: retry writes below the company minimum margin | Corrected in the underlying code (Retry stays held) |

One premise differs from the request: **a connection stores no integration/production setting.** Every connection
resolves to ServiceTitan production, except the local synthetic test connection. The snapshot therefore binds the
resolved environment and endpoints, so a future per-connection setting would be caught. No field was added.

## Why no migration

The snapshot is stored under `execution` in the existing `push_history.job_params` text column. It is written by the
server in the same insert that queues the job, so a job can't exist half-written. It is validated strictly on every
use: version, workspace, connection, user and operation must agree with the row, and a SHA-256 fingerprint covers the
pricing inputs and category selection. It is stripped from API responses.

The fingerprint detects accidental or partial changes. It is not a signature: someone with direct database write
access could recompute it. Protecting against that would need a signing key or an immutable column (not proposed here).

## Snapshot

`version`, `workspaceId`, `tenantRecordId`, `externalTenantId`, `environment`, `apiBaseUrl`, `authUrl`,
`initiatingUserId`, `operation`, `formulaVersion`, `pricingDigest`, `subscriptionExemption`, `submittedAt`.
The approved pricing inputs remain in the other job parameters. No credential or token is stored.

## Checkpoints

One gate (`server/pushAuthorization.ts`) serves installation and repair.

| When | Checked |
|---|---|
| Submission | Authority; the job is inserted while the connection row is share-locked |
| Claim, reclaim, requeue | Snapshot and authority, before credentials are loaded |
| After credentials load | The loaded connection itself points at the approved destination |
| Before the first write and every later batch | Authority again, and the tenant reservation is still held |
| Before a write is resent after a failure | Authority again |

Checked each time: workspace active; account active; membership; workspace role and push permission; tenant
assignment; connection present, active and in the same workspace; external tenant ID, environment and endpoints;
subscription and plan; minimum gross margin (GM mode); permission for a temporary manual technician rate.
The account-wide role is never used, and platform administrator status grants no permission. If a check can't be
completed, the push is refused.

## Refused and stopped pushes

- Before any write: `failed`, "No changes were made in ServiceTitan. Review it and submit the push again."
- After some writes: `cancelled`, with the confirmed count, original prices and any unknown outcomes preserved.
  Unknown outcomes keep the tenant reservation in "reconciliation required". Nothing is reversed or repeated.
- Audit: `push.execution_refused` / `push.execution_stopped` with code, stage, history, workspace, connection, user,
  operation and confirmed/attempted/uncertain counts.

## Older and interrupted jobs

- Jobs queued before this change have no snapshot and are refused when claimed. Nothing is inferred or backfilled.
- Interrupted **after** writes started: unchanged recovery; marked failed and never replayed automatically.
- Interrupted **before** any write: still requeued automatically as before, but it must pass the full gate again.
  A job without a valid snapshot is refused. This reads "don't execute merely because a worker was interrupted" as
  "interruption alone is never enough"; say if you want every interrupted job to need resubmission.

## Connection changes

Changing the external tenant ID or environment, or deleting the connection, returns 409 while a push for it is queued
or running. The check and the change happen under a row lock. Secret, client ID and name changes are allowed.
Rotation relies on ServiceTitan rejecting credentials that are not authorized for the tenant ID in the request URL;
that behavior was not verified against ServiceTitan. Deactivating a connection is allowed and stops its pushes.

## Unavoidable window

Requests already sent can't be recalled. A batch is checked once and then sent concurrently (default 20, maximum 50),
so a change made just after the check can be followed by up to one batch of writes. Resends, including the one after an
HTTP 401, were not fully protected here; see `phase6g12f6c1a8b1-write-attempts.md`.

## Remaining gaps (not addressed in this phase)

- **Tenant coverage:** the application has no per-connection coverage rule. Exceeding the plan's connection limit does
  not block pushes, before or after this change. "Coverage removed" is enforced as lapsed workspace coverage.
- **Minimum margin** is enforced only in gross-margin mode (F9). There is no override workflow.
- Other company pricing settings changed after submission don't stop a queued push; the approved inputs are used.
- Still reproduced by OBSERVED tests: F2, F7, F8, F9, F12, F13, F15, F17, F18, F19, F20.
- Managed-item capacity, single-item creation routes, Hide and Archive are out of scope.

## Rollback communication

Rollback claims were removed from the pricing card, shared plan highlight, comparison row and search suggestion.
Both bulk push buttons now open a confirmation showing the required warning. The `controlledRollback` entitlement and
recovery code are unchanged. Retry and Reversal remain held.

## Test evidence

- Before: the new authorization and communication tests on unchanged code, 5 passed and 86 failed of 91. Many of
  those fail simply because no snapshot or gate existed; the direct reproductions of F6 and F10 are the earlier
  OBSERVED tests, which passed (that is, the defects occurred) at checkpoint 06e0498.
- Reservation check before later batches: its test failed (both push types) before the fix and passes after.
- After, on the final code: full suite twice, 57/57 suites and 589 tests passed each time, 0 failed, 0 skipped.
  Focused file 91/91. Type check, production build, static audit compatibility and schema safety (6/6) pass.
- Browser (desktop 1280px and mobile 390px, temporary harness with a stub API and synthetic data, real page
  components, stubbed sign-in): 24 of 24 checks passed, no page errors. The running application and its data were
  not used.

## Deployment and rollback

- Any push still queued at publish time will be refused and must be submitted again. Publish when the queue is empty.
- While old and new instances run together, an old instance could run a job without the gate.
- Reverting the code is safe for data (old code ignores `execution`) but brings back F6 and F10.

## Commits and files

- `91e1938` rollback warning and claims: `shared/billing.ts`, `client/src/pages/{Pricing,PushToServiceTitan}.tsx`,
  `client/src/components/BulkPushConfirm.tsx`, `client/src/components/pricing/PricingFaqSection.tsx`,
  `server/phase6g12f6c1a8b-rollback-communication.test.ts`
- `9c1add0` destination binding and authorization: `server/{pushAuthorization,pushProcessor,routes,servicetitan,workspaceAuth}.ts`,
  `server/phase6g12f6c1a8b-execution-authorization.test.ts`, `server/phase6g12f6c1a8-push-safeguards.test.ts`
- This report is committed separately.
