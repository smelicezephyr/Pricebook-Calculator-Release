# Phase 6G.12F.6C.1A.8B.3: creation integrity and image authorization

Status: implemented locally, **awaiting independent review**. No migration, publish or push. ServiceTitan mocked
throughout; nothing was verified against the real provider. Phase 8C not started.

## 1. Findings (all confirmed by failing tests; none disputed)

| Finding | Before |
|---|---|
| A service found by code after an unanswered or 500 creation was reported as created | Success, history, capacity, image upload |
| A 2xx answer with null, `{}`, a bad or missing ID, or another code was accepted | Recorded as completed |
| The browser called generic gateway/5xx errors failures, and accepted any 2xx as created | Misleading |
| The first creation request was sent after authority changed during sign-in | Sent |
| An add-only user could replace the image of any service by supplying its ID | Attached |
| Image upload and its resends rechecked nothing and held no tenant | Sent |
| An upload that returned no file path answered 200 | Shown as success |
| The success notification replaced the image warning | Warning lost |
| The held capacity slot was released before the service was recorded | Slot could be taken or lost |
| Failure to mark an uncertain creation let the tenant hold lapse | Another write could start |

Concurrent creations already respected the plan limit (test passed before the change).

## 2. Failing tests before the corrections

New tests on unchanged code: the focused suite had 227 passing and 117 failing. The only new tests that passed were
the two concurrent-capacity tests. Some failures are consequential (for example, no upload token to present).

## 3. Outcome classification

Creation (`outcome` in the answer):

| Event | outcome | History | Capacity | Tenant hold |
|---|---|---|---|---|
| 2xx, positive safe-integer `id`, code absent or equal (ignoring case and spaces) | `created` | Recorded | Held slot becomes the service | Released |
| 2xx that is empty, unreadable or doesn't identify the service | `unknown` | None | Stays counted | Marked uncertain |
| 408, 5xx, network failure or timeout after sending | `unknown` | None | Stays counted | Marked uncertain |
| Other 4xx, including 429 and a second 401 | `not_created` | None | Released | Released |
| Sign-in failed, or a check refused, before anything was accepted | `not_created` | None | Released | Released |

No lookup by code is made. A 401 is resent once after token refresh and the checks below; nothing else is resent.
ServiceTitan documents no correlation or idempotency key that this application relies on, so none is assumed.

Image:

| Event | outcome |
|---|---|
| Both requests accepted | `attached` |
| Refused by a check, or the file upload failed or returned no path | `not_attached` |
| Attach request rejected (4xx) | `not_attached` |
| Attach request answered with 5xx/408/unreadable, or no answer | `unknown` |

The attach request is idempotent and keeps its existing bounded retries, each rechecked.

Screen: only `created` with a numeric ID is success. Only `not_created`, or a 400/401/402/403/404/409/413 refusal from
application middleware, is rejection. Everything else is unconfirmed: the form is kept and Create stays disabled until
"I have checked ServiceTitan" is pressed. This acknowledgement is in the page only; it unlocks nothing on the server
and is lost on reload. A created task produces one message carrying the creation, image and history results, which
also stays on the form until dismissed.

## 4. Authorization and reservation lifecycle

1. Route checks, then capacity is held, then the tenant is held.
2. Immediately before **every** creation send, after sign-in: account, workspace, membership, tenant access, add-new
   permission, connection, destination, coverage, held capacity within the limit, and ownership of an unexpired hold.
3. That ownership check also pins the hold so it can't lapse while the answer is outstanding.
4. Success or rejection releases it. An unknown outcome marks it uncertain. A pinned hold never settled (process died,
   or marking failed) is treated as uncertain once it is 10 minutes old, and can't be taken over meanwhile.
5. A confirmed creation returns a signed `imageUploadToken` naming workspace, tenant record, user, external tenant,
   environment, endpoints and service ID, valid for 10 minutes.
6. Image upload requires a token matching the signed-in user and the route. It holds the tenant, and before each send
   rechecks everything in step 2 except capacity, renewing the hold. The hold is released whatever the outcome.

The image button on the task forms is the only use of the image route in the application.

## 5. Capacity accounting

Capacity is reserved under the workspace lock before dispatch. On success the reserved row is renamed to the service ID
and made active in one transaction. If that fails, the reserved row stays counted. Rejection or non-dispatch releases
it. An unknown outcome leaves it counted as ambiguous.

## 6. Files

`server/`: `servicetitan.ts`, `routes.ts`, `pushAuthorization.ts`, `externalTenantLock.ts`, `managedItemCapacity.ts`,
`creationGrant.ts` (new). `client/src/`: `lib/createTask.ts`, `pages/PushToServiceTitan.tsx`,
`components/CreationNotice.tsx` (new).

### Changed historical tests

- `push-engine` 11-13 required a code lookup to confirm a creation. It now requires an uncertain outcome; the single
  POST assertion is unchanged.
- `push-safeguards` F19 and F20 asserted the unresolved defects. Both now require the corrected behavior, as that file
  instructs.
- 8B.2 screen test: a 201 without an explicit outcome is now unconfirmed.
- 8B.2 creation stub returned a code unrelated to the request, which is now a contradiction; the code was removed.
- The test application's plan limit became settable.

## 7. Test results

Focused suite 344 of 344. Full regression on the final code, twice: 57 of 57 suites and 843 of 843 tests each time, with
no intermittent failures. Type check, production build, audit compatibility and schema safety passed. An earlier
launch of the two runs did not start because its temporary script had been cleared.

## 8. Browser acceptance

Headless Chromium against the real page and real routes, on a disposable database with ServiceTitan mocked and a
synthetic signed-in user. 20 of 20 cases passed: installation and repair, 1280x900 and 390x844, for success, image and
history failure together, rejection, unreadable success answer, and a 504 from a gateway. Each asserted the message,
whether entered values were kept, the disabled state, provider requests, one submission, no page errors.
The first run failed because the test did not fill repair labor hours. The temporary harness was removed.
Evidence: `evidence/8b3-desktop.jpg`, `evidence/8b3-mobile.jpg`.

## 9. Remaining risks and Phase 8C decisions

- **Provider contract.** A numeric `id` in the creation answer and a `path` from image storage are assumed from the
  existing code. If the real answer differs, every creation shows as unconfirmed. Confirm with one creation in a test
  tenant before publishing.
- No durable creation record: the upload token can be reused by the same user for the same service within 10 minutes,
  and stops working if the session secret changes.
- Uncertain creations can't be cleared in the application; their hold and capacity remain.
- A crash mid-creation blocks the tenant until reconciled. For the first 10 minutes queued pushes return to the queue.
- If releasing the hold fails after a confirmed creation, it is later reported as uncertain.
- If recording the service fails, the reserved slot stays; repricing that service later would count a second slot.
  Missing Push History is not repaired.
- An uncertain image upload releases the tenant; a late request could still replace the image.
- A check and its send are not atomic. Bulk pushes don't recheck between a token refresh and a first send.
- A server error before dispatch that carries no `outcome` shows as unconfirmed (safe, but cautious).
- Reversal and Retry remain disabled.

**Proposed design for approval (needs a migration, not implemented):** a `creation_operations` table with workspace,
tenant, user, destination, code, state (`dispatched`, `confirmed`, `rejected`, `unknown`), service ID and image state,
written before dispatch. It would give single-use image binding, a reconciliation queue, repair of missing history and
association, and release of holds through an audited review, never a bare unlock.

## Deployment

No database change. Publish with no push or creation running. Pages left open across the publish should be reloaded:
an old page's image upload is refused, with a warning.
