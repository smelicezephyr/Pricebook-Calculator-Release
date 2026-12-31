# Phase 6G.12F.6C.1A.8C.1, Part A: attachment confirmation, ID validation, grant expiry

Status: implemented locally, **awaiting independent review**. No migration, publish or push. Nothing was verified
against the real provider.

## Findings (all reproduced by failing tests before the change)

| Finding | Before | Now |
|---|---|---|
| Attach answer `{"id":999}`, `{}`, `null` and other bodies counted as attached | Success | Unconfirmed |
| Stored path of spaces or tabs was sent for attachment | Sent | Not attached |
| Browser accepted `created` with zero, negative, fractional or unsafe ID, or a contradictory answer | Success or rejection | Unconfirmed |
| Image grant was checked only when the request arrived | Sent after expiry | Rechecked before every send |

## Provider contract

Published ServiceTitan Pricebook v2 documentation and OpenAPI description, not tested live:

- Service update returns the service: `id` (int64) and `assets` are required; each asset has `type`, `url`,
  `isDefault`, with type `Image` for images.
- Image upload returns `{ path }` and stores to **temporary** storage; a separate update associates it, by `url`.

**Rule:** attached only if the answer's `id` equals the requested service and `assets` contains an `Image` whose `url`
equals the stored `path`. Otherwise unconfirmed. No read-after-write was added: the documented update answer is the
service itself, and a later read would show the same field.

**Unresolved assumption:** the documentation does not say the returned `url` equals the uploaded `path`. Because
storage is temporary, ServiceTitan may move the file. If it does, every successful upload will show "could not be
confirmed". That is safe but noisy. One upload in a test tenant settles it.

A retry after an earlier send that may have applied keeps its current behaviour here; see the design (8C.2).

## Outcomes

| Event | Creation | Image |
|---|---|---|
| Attach answer confirms | unchanged | `attached` |
| Attach answer does not confirm | stays `created` | `unknown` |
| Stored path missing, not text, or blank | stays `created` | `not_attached` |
| Grant expires before the file is stored or before the first attach | stays `created` | `not_attached`, `creation_expired` |
| Grant expires before a resend after 401 or 429 | stays `created` | `not_attached`, `creation_expired` |
| Grant expires before a resend after 503 | stays `created` | `unknown`, `creation_expired` |

Push History and image warnings remain combined in one message. Nothing is recreated. The grant stays bound to
workspace, user, tenant, destination, environment and service; single use is left to the design.

## Changed historical tests

The fake ServiceTitan in the authorization suite now answers an image update with the assets sent, as the contract
does. No existing assertion changed.

## Verification

- Before: 348 passing, 22 failing in the focused suite (all 22 the new tests).
- After: 370 of 370. Full regression results are recorded below.
- Browser: 16 of 16 (installation and repair, 1280x900 and 390x844: attached, unconfirmed image, blank path, negative
  ID), real page and routes, disposable database, mocked ServiceTitan, synthetic user. The negative ID was injected at
  the browser's network layer. Evidence: `evidence/8c1-outcomes.jpg`. Temporary harness removed.

## Remaining risks

The URL assumption above; the numeric creation ID is now confirmed by documentation but not live; an uncertain upload
releases the tenant; the grant can be replayed by the same user within ten minutes; a check and its send are not atomic.

## Full regression results

Final code (commit `4e1af3a`), run twice in sequence: 57 of 57 suites and 869 of 869 tests each time; disposable
databases and test role dropped. Type check, production build, audit compatibility and schema safety passed.
