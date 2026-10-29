# Sandbox billing acceptance — approval checkpoint

Status: **In progress; awaiting explicit owner approval for pricing and external tests.**

## Verified before approval

- Application SDK inventory: exactly one development Stripe connector.
- Read-only Stripe balance request: `livemode: false`.
- Read-only verified sandbox account context: successful.
- After local regression fixtures were removed: 7 users, 10 workspaces, zero price versions, zero pricing agreements, zero Stripe price mappings, and zero billing operations.
- Public registration, general customer Checkout, live billing, and production enforcement remain closed.
- Pricing inputs exist for Individual/Business monthly and annual rates, included tenants/seats, add-on tenants/seats, custom customer agreements, and Enterprise entitlements.
- Backend checks exercise administrator permissions, confirmations, immutable independent intervals, agreement authorization, environment filtering, workspace switching, and isolation. These are **not** authenticated browser acceptance evidence.
- TypeScript: passed.
- Backend tests: 25 passed, zero failed. A focused rerun also passed after extending the customer-Checkout gate assertions.
- Production build: passed; existing large-bundle advisory remains.
- App restarted successfully; public sign-in page rendered with registration closed.

## Safety changes

- Server-owned test/live pricing scope on price versions and agreements; legacy unscoped terms are not silently adopted.
- Account- and mode-scoped Stripe price mappings and idempotency namespaces; selection and fulfillment exclude other accounts' prices.
- Sandbox objects are explicitly labeled and tagged as test fixtures.
- Test subscription/Enterprise coverage does not grant production coverage.
- Ambiguous development connector inventory fails closed.
- Live/malformed webhook payloads are rejected before managed synchronization; test payloads still require library signature verification before fulfillment receipts.
- Customer quote/confirm routes now honor the closed Checkout gate, with matching UI readiness.
- The legacy automatic verification CLI refuses all commands: its hard-coded prices and synthetic signatures cannot be used as approval or delivery evidence.

Application-level selection prevents sandbox pricing from becoming live offers. No deployment or live-account experiment has been authorized, so platform-managed catalog promotion behavior has **not** been experimentally verified. Publication remains out of scope and requires a separate safety review and owner approval.

## Proposed temporary configuration — NOT applied

All amounts are USD, before applicable provider-calculated tax. Annual amounts are independent prices, not a calculation performed by the app.

| Terms | Base monthly | Base annual | Included seats | Included ServiceTitan tenants | Extra seat monthly / annual | Extra tenant monthly / annual |
|---|---:|---:|---:|---:|---:|---:|
| Individual sandbox | $12 | $120 | 1 | 1 | Not available | $3 / $30 |
| Business sandbox | $24 | $240 | 3 | 2 | $4 / $40 | $3 / $30 |
| Negotiated Business sandbox | $18 | $180 | 3 | 2 | $2 / $20 | $2 / $20 |
| Enterprise entitlement-only fixture | $0 | $0 | 5 | 3 | $0 / $0 | $0 / $0 |

Enterprise is a separately confirmed, scoped development access agreement only—not a free customer plan, default entitlement, or Stripe subscription. It creates no Stripe pricing objects.

## Proposed Checkout matrix — NOT executed

One ordinary test owner will own the paid test workspaces independently.

| Case | Extra seats | Extra tenants | Expected recurring subtotal |
|---|---:|---:|---:|
| Individual monthly | 0 | 0 | $12/month |
| Individual annual | 0 | 0 | $120/year |
| Business monthly | 0 | 0 | $24/month |
| Business annual | 0 | 0 | $240/year |
| Individual monthly + tenant | 0 | 1 | $15/month |
| Business monthly + seat | 1 | 0 | $28/month |
| Business monthly + seat + tenant | 1 | 1 | $31/month |
| Negotiated Business monthly | 1 | 1 | $22/month |
| Negotiated Business annual | 1 | 1 | $220/year |

For each transaction record workspace, plan, interval, price IDs, purchased quantities, recurring subtotal, tax, proration where applicable, and actual final invoice/Checkout total. A return URL must not activate access.

## Proposed authorization scope

Pricing-only authorization covers creating two local sandbox plan versions and two local agreements (negotiated Business and entitlement-only Enterprise), then up to 8 sandbox Stripe products and 16 recurring prices. Existing production pricing is not modified.

End-to-end authorization additionally covers:

- Up to four isolated development identities: ordinary owner, two members, and an unrelated owner. No existing identity is promoted or impersonated.
- Up to 13 new tagged development workspaces: nine Checkout cases, two renewal-clock fixtures, one unpaid unrelated workspace, and one Enterprise entitlement fixture.
- Up to 12 Checkout sessions, 11 Stripe test customers, 14 test subscriptions including recovery/renewal fixtures, and two test clocks. These are maximums, not targets to exhaust.
- Stripe test payment methods only; provider-generated test invoices/payment attempts and approved renewal-clock advancement.
- Actual provider webhook deliveries, subscription upgrades/downgrades, interval changes, quantity changes, cancellation/recovery, failed payment/retry, and idempotency/replay verification.
- Customer Portal configuration and sessions restricted to invoice/payment-method management, plus invoice viewing and payment-method updates. Subscription changes remain in the guarded application flows.
- Invitations only to the authorized test identities; no real-customer email or public registration.
- Browser testing through authorized development sign-in. Super Admin sign-in may require the owner's participation; no administrator bootstrap changes.
- A narrowly scoped test-workspace authorization mechanism if needed for ordinary-user billing tests; general customer Checkout and every other launch switch remain closed.

Stop and ask again if fixture or provider-operation limits must increase. Retain all fixtures at the end for owner review; no cleanup, archival, cancellation for cleanup purposes, or deletion is authorized by this proposal. Lifecycle cancellations explicitly listed above are part of the tests, not permission to modify unrelated subscriptions.

## Outstanding acceptance

| Area | State |
|---|---|
| Authenticated Super Admin pricing UI | Pending authorized browser sign-in |
| Applied sandbox prices and synced Stripe objects | Blocked on pricing approval |
| Checkout matrix and exact provider totals | Blocked on transaction approval |
| Actual signed Stripe webhook deliveries | Not run; no delivery claim |
| Activation/renewals/failures/recovery and entitlement synchronization | Not run |
| Customer Portal, invoices, upgrades/downgrades, intervals, payment methods | Not run |
| Authenticated invitations, seat/tenant limits and workspace isolation | Backend evidence only; browser acceptance pending |
| Production readiness | Not established; live access/publication prohibited |

Update this report with real event IDs, application receipt timestamps, test outcomes, and remaining blockers after approval. Never include signing secrets, session tokens, credentials, or other authentication material.
