# 6G.12F.6C.1A.8A.1 — Final immediate safeguards

For independent review, following review of `3ce9be1`. Where this differs from the 1A.8A report, this governs.
All ServiceTitan behaviour was exercised against an in-process fake.

## Reproduced before correcting

Two permanent tests were added first and run against the unchanged code (33 passed, 2 failed):

| Finding | Observed on the old code |
|---|---|
| Two updates "backed" by two originals for the same service | Reversal ran (200) |
| Unrecognized execution status | Retry accepted (200) |

## Corrections

**Recovery evidence.** Reversal needs exactly one entry per counted update: distinct positive integer service
identifiers, finite non-negative original and pushed prices, and `updated <= processed`. Nothing is repaired or filled in.
The worker writes one entry per counted update, so genuine records meet this. `originalCost` is not required, because
reversal restores price only.

**States.** Retry, reversal and deletion each list the statuses they accept. They also refuse an unknown status or
operation type, negative or contradictory counts, a finished record still holding a worker or lease, "reverted" without a
reversal time, and (retry) a failed record showing updates. Only bulk reprices can be reverted. The history screen shows
the reason and offers no action.

**Cancellation** already accepts only queued or running records. It does not apply the consistency checks: stopping work
writes nothing to ServiceTitan and keeps the record.

**Retry and Reversal are held.** The server refuses both for every role with a plain explanation (409), checked while the
record is locked; nothing is reserved, changed or written. The history screen shows the explanation once and no Retry or
Revert buttons. The recovery code is unchanged and stays under test. The hold is a constant in
`server/pushHistorySafeguards.ts`, with no request or environment override. Lifting it is a reviewed code change.

**Pricing content.** Single-service repricing claims were removed from the Starter highlights, the Starter pricing card and
the comparison table. Two FAQ answers were narrowed (publishing updated prices; continuing to reprice at the plan limit),
as was the plan-limit error message. Single-service creation, saved quotes and bulk repricing wording are kept.

## Needs a decision

**Rollback is still advertised** ("Price change history and controlled rollback", "Price Change History & Rollback",
"Controlled rollback & historical price-change audit logs") while Reversal is held. It was outside this instruction and is
unchanged.

## Effect on existing records

No migration and no data change. History, originals and the download of changes are kept. Records with unexpected values
become view-only. Because Retry and Reversal are held, **there is no in-app way to undo a push** until they are restored;
prices must be corrected by a new push or in ServiceTitan.

## Older tests changed

`phase6g12f6c5-history-and-checkout`: now asserts Retry is refused, then releases the hold so its original checks run.
The safeguard suite releases the hold for the underlying-behaviour tests; the new 1A.8A.1 tests run with it in place.
Its record helper now stores update counts matching the originals.

## Checks

| Check | Result |
|---|---|
| Safeguard suite | 38/38 passed |
| First full run after the change | 494 passed, 1 failed (the older retry test below) |
| Final full run 1 | 55/55 suites, 495 passed, 0 failed, 0 skipped |
| Final full run 2 | 55/55 suites, 495 passed, 0 failed, 0 skipped |
| Type check (`tsc`) | Passed |
| Production build | Passed |
| Audit schema compatibility (static) | Passed; `--db` mode not run, it would read development data |
| Schema safety (`test:schema-safety`) | 6/6 passed |

Disposable databases only, all dropped afterwards.

## Not done or not checked

- Neither the history screen nor the pricing page was viewed in a browser.
- The development server was not restarted and runs older server code. The published app is unchanged: it still has Retry,
  Reversal, the earlier defects and the old pricing wording.
- Automatic re-queueing of a push whose worker stopped before writing is not the Retry action and is unchanged (F6).
- F2, F4–F10, F12, F13, F15, F17–F22 and the rest of F23 remain. F4, F5, F12 and F13 cannot be reached while the hold is
  in place.
- Hide/archive was not built.

GitHub synchronization: resolved; the project owner starts it manually. Nothing was pushed in this phase.
