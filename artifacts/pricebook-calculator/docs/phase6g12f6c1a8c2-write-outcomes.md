# Phase 6G.12F.6C.1A.8C.2: write outcome classification and execution safeguards

Status: implemented locally, **awaiting independent review**. No migration, publish or push. ServiceTitan was a fake
throughout; nothing was verified against the provider. Retry and Reversal remain disabled.

## 1. Read this first

- **Unverified assumption with a large effect.** A price update counts as confirmed only if ServiceTitan's answer has
  the same `id` and exactly the price sent. The published API description says the answer is the service, with `price`.
  If the live service answers differently (rounding, calculated or dynamic pricing), **every push stops after its first
  update and holds the tenant**. Verify with one test-tenant update before publishing.
- **More holds, and no way to clear them.** 429, 409, 500, 503 and unconfirmed successes now hold the tenant. There is
  no in-app recovery. See design section 11.1 and decision D10. A single rate limit is enough.
- **Slower.** The per-update check roughly doubles the update phase at realistic provider latency (section 5).

## 2. What reproduced

New suite on unchanged code: 68 of 73 tests failed, 5 passed. Some failures are only because history had no outcome
field yet.

| Behaviour | Reproduced |
|---|---|
| 500 and 503 on a price update counted as definite failures; 409 and 429 not treated as uncertain | Yes |
| Price updates and image attachment resent after 429 and 5xx | Yes |
| Success accepted without reading it: empty, null, another service, another price | Yes |
| Later updates sent after an unknown outcome | Yes |
| Permission, tenant access, coverage, cancellation, job owner or tenant hold changed during sign-in: still sent | Yes |
| Task creation answered 409 or 429 treated as "not created" | Yes |
| A single resend after 401, then stop on a second 401 | Already correct |
| Reads retry 429 and server errors | Already correct |

## 3. What changed

**Outcomes** (`servicetitan.ts`), separate from retryability:

| Outcome | When |
|---|---|
| Not dispatched | Refused by a check, sign-in failed, invalid amount, or an earlier unknown |
| Rejected | 400, 401, 403, 404, 405, 413, 415, 422 |
| Applied | A success that identifies this service and shows every price sent, compared in whole cents; for images, the asset |
| Unknown | Everything else after sending, including 408, 409, 429, all 5xx, timeouts, lost connections, abort, unreadable or contradictory success |

- **Resends:** no write is retried. The one exception is a resend after a 401, with every check repeated. Read retries
  are unchanged.
- **Amounts:** a negative, non-finite or sub-cent price is never sent.
- **Dispatch check:** every price update is checked individually after sign-in: account, workspace, membership, tenant
  access, permission, coverage, destination, pricing policy, job ownership and lease, tenant hold, cancellation and
  stop state. The last step is the atomic database-clock job update. Checks are no longer shared between requests.
- **Stop:** the first unknown blocks every unsent request, inside the current batch too. Sent requests settle and keep
  their own results. The push ends "cancelled", never "completed", is not requeued, and holds the tenant.
- **Original prices:** unknown updates list service, price before and price sent in the record's details.
- **History screen:** states completed successfully, completed with rejections, completed with updates not sent,
  stopped with uncertain changes, cancelled before sending, cancelled part-way, interrupted after sending, stopped for
  authorization, and stopped by a safety check, with confirmed, rejected, unknown and not-sent counts where recorded.
  The disabled Retry/Revert notice no longer says to start a new push.

## 4. Exposure from concurrent requests

After an unknown outcome, at most concurrency minus one other requests can already be on the wire (19 at the default
20; 49 at the configurable maximum). Measured with 60 updates, concurrency 20, 600 ms answers, the first answered 503
after the delay shown (three runs each):

| Unknown answer arrives after | Previous code | Stop new batches only (by construction) | 8C.2, stop each unsent request |
|---|---|---|---|
| 0 ms | 61 requests (all, plus a resend) | 20 | 1, 1, 1 |
| 100 ms | 61 | 20 | 12, 20, 14 |
| 400 ms | 61 | 20 | 20, 20, 20 |

The per-request stop helps only while a batch is still passing its checks, about a quarter of a second here. The
middle column was not run: it follows from a batch being sent together.

## 5. Performance of per-update authorization

Disposable database on the same machine (4 CPUs), 1,000 updates, concurrency 20, two runs each, update phase only:

| Provider answer | Previous code | 8C.2 | Database statements, whole job |
|---|---|---|---|
| Instant | 1.9, 2.0 s | 15.8, 13.0 s | about 1,580 → 18,700 |
| 200 ms | 11.9, 11.8 s | 23.8, 21.7 s | about 1,680 → 18,760 |

- About 17 statements and 11 to 14 ms of mostly serialized work per update: the job and tenant-hold rows are locked in
  turn. Extrapolating linearly, 10,000 services spend about 2 to 3 minutes in checks here.
- **Not measured:** the hosted database, where each statement costs a network round trip; the effect on other users'
  requests while a push competes for the shared connection pool (10 connections); several pushes at once.
- Nothing was relaxed. Options to propose after hosted measurements: one combined query for the gate, or a per-batch
  gate with a short deadline.

## 6. Changed historical tests

Each asserted behaviour the owner directions reverse. Assertions about the 401 resend are unchanged.

| Test | Change | Why |
|---|---|---|
| Engine 11-13 | Removed injected 429, 503 and reset from the recovery run, and the 429 rate-limit and adaptive assertions; added three tests that each is sent once and stops later batches | Writes are no longer resent |
| Authorized resend after 429, 503, 504 | Now "never resent, even while authorized", plus 500 | Same |
| No resend after 429/503/504 once authority is lost (five cases) | Removed; covered by the line above | No resend exists to refuse |
| Cancel during retry delay | Now "not resent after the delay" | Same |
| Uncertainty kept through later refusals | Ends "cancelled" with 0 confirmed (was "completed" with 2); adds the 401-then-504 order | Stop on first unknown |
| Database error or unknown ownership stops the resend | Triggered by 401 instead of 429 | Only 401 resends |
| 429 answer with authorization removed | Uncertain count 1 (was 0) | 429 is unknown |
| Task creation HTTP 429 means not created | Moved to the uncertain list, with 409 | Same |
| Image attach not resent after 429 once authority is lost | Expects unknown (was not attached) | Same |
| Grant expiry before a resend after 429 or 503 | Replaced by "unknown and never resent" | No resend |

`adaptiveConcurrency` no longer has any effect from write rate limits, since one stops the push. The code was left in
place.

## 7. Verification

- New suite: 74 of 74 (one test added after the first failing run: sign-in failure during sending).
- Full regression suite twice on the final code (`d1797fe`): 942 of 942 tests, 58 of 58 suites, both runs; disposable
  databases and test role dropped. The schema safety suite (6 of 6) is included. Previous baseline: 869 tests, 57 suites.
- Type check, production build and audit compatibility passed.
- Browser: real history page and routes, disposable database, fake ServiceTitan, synthetic user, 1280x900 and 390x844:
  seven finished states and one live push going from progress to stopped without reload, at both sizes. The
  "interrupted" record was set directly in the database. Evidence: `evidence/8c2-desktop.jpg`, `evidence/8c2-mobile.jpg`.
  Temporary harness and benchmark files were removed.

## 8. Remaining limitations

- **Not crash-proof.** Originals and outcomes are saved after each batch. A process that dies mid-batch still loses
  that batch's record. The journal in the design is required.
- A check and its send are not atomic; ServiceTitan offers no conditional update, so a customer's edit just before a
  write can still be overwritten.
- Queued work behind a held tenant, and the reclaim loop (F18), reservation lapse during catalog loading (F8) and
  takeover after a dead worker's lease (F15) are unchanged.
- An uncertain image upload still releases the tenant. An uncertain task creation is unchanged apart from 409 and 429.
- The disabled reversal code inherits classification but not the stop rule or per-request gate.
- The completion email (development only) does not use the new outcome wording.

## Files

`server/servicetitan.ts`, `server/pushProcessor.ts`, `server/pushHistorySafeguards.ts`,
`client/src/pages/PushHistory.tsx`, `server/phase6g12f6c1a8c2-write-outcomes.test.ts` (new),
`server/phase6g12f6c1a8b-execution-authorization.test.ts`, `server/push-engine.test.ts`.

## Checkpoints

- Application code and tests: `d1797fe`
- Recovery design revisions: `bf17862`
- This report: the commit that adds this file
