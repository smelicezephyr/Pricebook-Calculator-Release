# 6G.12F.6C.1A.8A — Immediate ServiceTitan mutation and execution safeguards

Later changes (Retry and Reversal held, stricter evidence and state rules) are in
`phase6g12f6c1a8a1-final-immediate-safeguards-report.md`.

For independent review. Follows the investigation in `phase6g12f6c1a8-push-safeguards-investigation.md`.
All ServiceTitan behaviour below was exercised against an in-process fake only.

## Findings corrected

| Finding | Now |
|---|---|
| F1 cost-test action | Route removed. It had no caller in the client, server or shared code. |
| F16 single-item reprice | `PATCH …/services/:serviceId` removed. It had no caller in the app. Bulk pushes and reversal keep using the same ServiceTitan client method. Task creation and image upload are unchanged. |
| F3 history deletion | Only a record that demonstrably never wrote can be deleted. Checked under a row lock, audited in the same transaction. |
| F11 reversal eligibility | Completed or cancelled records only, with complete originals and no unknown outcome. Decided from the record, not from the tenant reservation. |
| F14 retry eligibility | Finished, unreverted, resolved records only. One queued or running retry per record. |
| F23, cancellation part | Cancelling needs the permission to reprice and access to the tenant. Add-only users are refused. Administrators can still cancel. Requests are audited. |

The rules are in one file, `server/pushHistorySafeguards.ts`.

**Reversal mark.** Starting a reversal sets the existing `reverted_at` column while the status is unchanged. It is cleared
only when nothing can have been written (tenant busy, price conflict, refusal). A crash mid-reversal leaves it set, so the
record stays locked against retry, reversal and deletion.

**Audit.** `push_history.deleted`, `push.cancel_requested` and `push.cancelled_queued` in `platform_audit_logs`, with actor,
workspace, tenant, record, previous status, time and outcome. The outcome recorded for a cancellation is that the request
was accepted; how the push ended is on its record. Refused attempts are not logged.

## Delete, archive or hide

With these rules Delete applies only to pushes that never changed anything, so most history is now permanent. A **Hide**
action would be the better tool for decluttering. It needs a column (for example `hidden_at`), which is a migration, so it
was not built.

## Temporarily unavailable

| What | Records affected | Depends on |
|---|---|---|
| Retry and reversal | Unknown write outcomes (`ambiguous_count > 0`), failed after writing began, interrupted reversal, reconciliation required | F2, F7 (reconciliation) |
| Reversal | Originals missing, unreadable, without the pushed price, or fewer than the recorded updates | Manual correction in ServiceTitan; the list can still be downloaded where it exists |
| Deletion | Anything that wrote, may have written, is unfinished, or predates the durable queue | A Hide action (migration) |

The history screen shows the reason on the record and offers only actions the server will accept.

## Findings remaining (unresolved)

| Finding | Note |
|---|---|
| **F4, F5 retry skips the plan check and minimum margin** | **Retry is still enabled for eligible records.** A new push from the push screen applies both checks, so Retry could be switched off until the execution-time gate exists. Reviewer decision. |
| F6 worker rechecks nothing | Includes a queued job from a user whose access was since removed. |
| F10 queued job follows a changed destination | Critical, assigned to 8B. |
| F2, F7, F8, F15 | Lost originals, permanent tenant lock, reservation not renewed while loading, unlock after a dead worker. |
| F9, F21 | Minimum margin by mode; task price from the browser. |
| F12, F13 | A partial reversal is still marked "reverted"; an unreadable price is still overwritten. |
| F17–F20 | Status of all-failed pushes, queue reclaim loop, image permission, replaced warning. |
| F22 | With F16 removed, no reprice path counts against the managed item limit. |
| F23 rest | Add-only users may still do what F19 describes. |

Also noted, not changed:
- **The pricing page and plan table still advertise "Single-service … repricing", including for Starter.** The removed route
  was its only server path and no screen used it. Starter has no bulk repricing, so the copy needs a decision.
- A workspace whose subscription has lapsed cannot call the cancel routes (existing subscription gate).
- Deleting a connection or workspace while pushes exist was not covered.

## Regression evidence

| Stage | Safeguard suite |
|---|---|
| Before (code at `b5d4cac`) | 21 passed, each defect reproduced |
| Changed code, old tests | 15 passed, 6 failed: F1, F3, F11, F14, F16, and F15 (only because its retry step is now refused) |
| Final | 33 passed: 17 SAFEGUARD, 15 unresolved OBSERVED, 1 CONTROL. Repeated 4 times |

One existing assertion changed: add-only users may no longer cancel (`phase3a-release-readiness.test.ts`, P3A-5).

Older tests that exercised the removed reprice route were updated, not skipped:
- `phase3b-manual-acceptance-remediation` (MAR-2): the add-only reprice attempt now expects 404 instead of 403.
- `phase5-completion-verification` (P5C-5): previously asserted that Starter could reach single-item repricing and was held
  to the item limit. It now asserts the route is gone; the creation limit checks are unchanged.
- `phase6g12f6c4-workspace-coverage` and `workspace-route-inventory.md`: the two removed routes were dropped.

| Check | Result |
|---|---|
| Full regression, baseline before code changes | 55/55 suites, 478 tests passed |
| First two full runs after the change | 52/55, 487 passed, 3 failed both times: the three older tests above |
| Final full run 1 | 55/55 suites, 490 passed, 0 failed, 0 skipped |
| Final full run 2 | 55/55 suites, 490 passed, 0 failed, 0 skipped |
| Type check (`tsc`) | Passed |
| Production build | Passed (existing large-bundle warning) |
| Audit schema compatibility (`check-audit-schema-compat.ts`, static) | Passed; `--db` mode not run, it would read development data |
| Schema safety (`test:schema-safety`) | 6/6 passed |

Regression runs used disposable databases, all dropped afterwards. The history screen was not viewed in a browser.

## Compatibility with existing records

- **No migration** and no historical data change. New retries carry `retryOf` inside `job_params`.
- Queued jobs run as before.
- Older records become stricter only: some lose Retry, Reversal or Delete (table above). "Failed" records could previously be
  reverted through the server although the screen never offered it; that is now refused.
- A reversal or cancellation in flight on an older instance during a publish is not covered by the new mark.
- The development server was not restarted, so it still runs the old server code. Its live-reloaded screen hides the
  history action buttons until it restarts.
- The published app is unchanged and still has the old behaviour.

## GitHub synchronization

Confirmed from this workspace:
- `.git/hooks` has no active hooks. The one configured Git hook is Replit's proxy notice, which only prints a message.
- No project file or script runs `git push`; `scripts/post-merge.sh` only installs packages.
- Every commit is pushed within seconds to `gitsafe-backup`, an internal Replit remote. That is not GitHub.
- GitHub (`origin`) does **not** follow commits: `b5d4cac` was committed 19:47:11 and reached GitHub at 20:09:10; later
  commits, including `f22ad05`, have no recorded push.
- GitHub pushes recorded on Dec 29: 19:07:30, 19:31:56 (the authorized `7852b26` push), 19:34:20 (`fe8895b`), 20:09:10 (`d26d2dc`).

Unknown: who or what started the pushes at 19:07:30, 19:34:20 and 20:09:10. Git does not record the initiator. A manual push from
the workspace Git pane would look like this, but that is not established. The workspace holds GitHub access through Replit,
so any push from it succeeds without further credentials. `f22ad05` is an ancestor of this checkpoint, so any later push of
`main` would include it.
