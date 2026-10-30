# Sandbox billing acceptance — interim evidence report

**Latest continuation:** See `remaining-billing-acceptance.md`,
`remaining-billing-acceptance.html`, and `remaining-billing-evidence.json` for the
2026-10-30 matrix, lifecycle results, inventory and unresolved launch blockers.
The earlier evidence below is retained as historical context.

## Update — 2026-10-30: webhook delivery unblocked

This update supersedes the historical webhook/activation failures below. Overall
billing acceptance remains incomplete; this is not launch approval.

- Owner approved a temporary, development-only webhook tunnel.
- Gateway binds only to loopback and exposes only exact POST
  `/api/stripe/webhook`. Other paths return 404; other methods return 405.
  Missing signatures return 400. JSON bodies are capped at 1 MiB.
  Raw bytes and Stripe signature pass to the existing managed verifier;
  cookies and arbitrary headers do not. No calculator or general API is exposed.
- Existing sandbox endpoint `we_1UW01w8FS570URztl90FfVIP` was updated in place;
  its ID and managed signing secret were preserved. No new endpoint, Checkout,
  customer, subscription, or charge was created.
- Actual Stripe resend requested at **2026-10-30T09:54:33.801Z** for
  `evt_1UW0Qc8FS570URztcqE1KdUk`. The signed request reached the application,
  passed managed verification, and returned **HTTP 200**, with no redirect.
  Stripe now reports **pending_webhooks=0**.
- Receipt processed at **2026-10-30T09:54:44.489Z**, no reconciliation error.
  Workspace **75** is now **Individual / active / hasAccess=true**,
  paid through **2026-11-29T21:00:02Z**. Its Checkout intent was completed by
  the normal reconciler, not manually activated.
- Workspaces **83** (unpaid) and **84** (Enterprise draft) remain
  **none / hasAccess=false**.
- TypeScript check and **3 focused gateway/tracing tests passed**.
- Closed registration, live-billing restrictions, domain and publication remain
  unchanged. The other payment/lifecycle/UI acceptance cases below are still
  pending; no additional browser pass was claimed.

### Temporary tunnel operation

Workflow: **Stripe sandbox webhook tunnel**. It must remain running alongside
the application for these deliveries. Quick tunnels have no uptime guarantee
and their hostname changes when restarted. This is not production infrastructure.

The development-only `STRIPE_TEST_WEBHOOK_TUNNEL_ORIGIN` selects the temporary
HTTPS origin. If the tunnel restarts, verify its new hostname before updating
that development setting and restarting the app. Removing that setting and
restarting the app restores delivery to the original preview URL; it does not
resolve that preview's still-unidentified external 307.

The managed library continues looking up the original endpoint record, then the
application changes only provider delivery URL. Do not pass the tunnel URL into
the library's find-or-create operation: that operation deletes mismatched managed
endpoints, which would rotate the signing secret unnecessarily.

Date: **2026-10-29**. Status: **IN PROGRESS / BLOCKED — not accepted for launch.**

The owner explicitly approved the exact temporary sandbox pricing and bounded
transactions below. The application discovers the development connector and
successfully performs test-mode Stripe requests. **Connection is verified;
end-to-end billing acceptance is not.**

## Executive result

- **Passed:** 8 products / 16 recurring prices created in the verified sandbox;
  all eight prepared Checkout subtotals match the approved integer-cent totals.
- **Passed at Stripe:** Actual hosted Individual monthly Checkout completed once,
  `status=complete`, `payment_status=paid`, subtotal/total **$12.00 USD**.
  Subscription `sub_1UW0Qa8FS570URzth3YCtNVC` is active at Stripe.
- **Failed end-to-end activation:** Workspace **75** remains `status=none`,
  `hasAccess=false`; the local Checkout intent remains open. No manual activation
  or locally signed event was substituted.
- **Blocked:** Stripe completion event `evt_1UW0Qc8FS570URztcqE1KdUk` exists with
  `pending_webhooks=1`. The enabled managed endpoint is
  `we_1UW01w8FS570URztl90FfVIP`. The application has **zero delivery receipts**
  and **zero confirmed Stripe-originated processing failures**. Two deliberately
  invalid-signature diagnostic probes were later rejected; those failure rows
  are not provider delivery evidence.
- A Stripe-originated resend was requested using the same endpoint and the
  official Stripe CLI's retry API path through the development connector. The
  precise provider delivery error is not exposed by the Events API; inspect
  Stripe's sandbox endpoint delivery details before claiming a root cause.
- A separate real sandbox monthly clock subscription reached `past_due` after a
  `card_declined` renewal attempt and returned to `active` after paying with the
  authorized successful test method. **Application synchronization did not occur.**
- **Passed:** Portal session creation and restricted configuration (invoice
  history / payment-method updates enabled; subscription edits / cancellation
  disabled). Interactive Portal payment-method changes remain untested.
- **Passed:** genuine Clerk fixture-owner sign-in, workspace switching,
  ordinary-owner Super Admin denial (403), Enterprise draft remains inaccessible.
- **Blocked / untested:** actual Super Admin UI authorization, seven remaining
  Checkout payments, negotiated annual interval change, paid workspace isolation,
  subscription changes/cancellation/replay, licensed capacity UI enforcement.
- **Missing feature:** no implemented Business invitation flow was found.
- **Regression:** TypeScript passed; **29 backend tests passed**; production build
  passed (existing bundle-size advisory only); workflow restarted cleanly.

Remaining Checkout payments are paused while webhook delivery is diagnosed.
Neither successful payment nor backfill is sufficient to grant paid access.

## Verified before approval

- Application SDK inventory: exactly one development Stripe connector.
- Read-only Stripe balance request: `livemode: false`.
- Read-only verified sandbox account context: successful.
- After local regression fixtures were removed: 7 users, 10 workspaces, zero price versions, zero pricing agreements, zero Stripe price mappings, and zero billing operations.
- Public registration, general customer Checkout, live billing, and production enforcement remain closed.
- Pricing inputs exist for Individual/Business monthly and annual rates, included tenants/seats, add-on tenants/seats, custom customer agreements, and Enterprise entitlements.
- Backend checks exercise administrator permissions, confirmations, immutable independent intervals, agreement authorization, environment filtering, workspace switching, and isolation. These are **not** authenticated browser acceptance evidence.
- Initial TypeScript: passed.
- Initial backend tests: 25 passed, zero failed. Final regression after the fixture authorization changes: 29 passed.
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
- A server-owned, owner-bound sandbox fixture authorization expires after 48
  hours and is ignored entirely in production. No public self-enrollment route
  exists; general customer Checkout stays closed.
- The legacy automatic verification CLI refuses all commands: its hard-coded prices and synthetic signatures cannot be used as approval or delivery evidence.

Application-level selection prevents sandbox pricing from becoming live offers. No deployment or live-account experiment has been authorized, so platform-managed catalog promotion behavior has **not** been experimentally verified. Publication remains out of scope and requires a separate safety review and owner approval.

## Approved temporary configuration — applied only in development

All amounts are USD, before applicable provider-calculated tax. Annual amounts are independent prices, not a calculation performed by the app.

| Terms | Base monthly | Base annual | Included seats | Included ServiceTitan tenants | Extra seat monthly / annual | Extra tenant monthly / annual |
|---|---:|---:|---:|---:|---:|---:|
| Individual sandbox | $12 | $120 | 1 | 1 | Not available | $3 / $30 |
| Business sandbox | $24 | $240 | 3 | 2 | $4 / $40 | $3 / $30 |
| Negotiated Business sandbox | $18 | $180 | 3 | 2 | $2 / $20 | $2 / $20 |
| Enterprise entitlement-only fixture | $0 | $0 | 5 | 3 | $0 / $0 | $0 / $0 |

Enterprise is a separately confirmed, scoped development access agreement only—not a free customer plan, default entitlement, or Stripe subscription. Its agreement **14 remains draft** pending real Super Admin authorization and creates no Stripe pricing objects.

The fixture run is labeled `pbc-acceptance-36260b1a`. Local sandbox versions:
Individual **20**, Business **21**; negotiated agreement **13**, scoped only to
workspace **82**. Global Business remains $24/$240 while that workspace resolves
to $18/$180. This independence passed service resolution and provider price
creation; negotiated Checkout payment/renewal independence is not yet proven.

Pricing was seeded under the project owner's explicit approval and audited.
This is **not** evidence that an authenticated Super Admin successfully used the
pricing UI. No existing user was promoted or impersonated.

## Actual Checkout matrix

One ordinary test owner will own the paid test workspaces independently.

| Case / workspace | Extra seats | Extra tenants | Expected / actual Stripe subtotal | Transaction result |
|---|---:|---:|---|---|
| Individual monthly / 75 | 0 | 0 | $12 / $12 monthly | Complete and paid; app activation failed |
| Individual annual / 76 | 0 | 0 | $120 / $120 annual | Open / unpaid; paused |
| Business monthly / 77 | 0 | 0 | $24 / $24 monthly | Open / unpaid; paused |
| Business annual / 78 | 0 | 0 | $240 / $240 annual | Open / unpaid; paused |
| Individual monthly + tenant / 79 | 0 | 1 | $15 / $15 monthly | Open / unpaid; paused |
| Business monthly + seat / 80 | 1 | 0 | $28 / $28 monthly | Open / unpaid; paused |
| Business monthly + seat + tenant / 81 | 1 | 1 | $31 / $31 monthly | Open / unpaid; paused |
| Negotiated Business monthly / 82 | 1 | 1 | $22 / $22 monthly | Open / unpaid; paused |
| Negotiated annual change / 82 | 1 | 1 | $220 annual price components configured | Interval change not run |

All eight existing sessions were created with their own workspace references and
customers, correct plan/interval, base quantity one, and the listed add-on
quantities; all use USD. Final payment was only made on workspace 75, with zero
tax and zero proration in its $12 total. Prepared totals on unpaid sessions are
**not final payment/tax acceptance**. Reconfirming each original operation before
payment returned the same Checkout URL; provider-signed replay remains blocked.

Negotiated annual acceptance uses an interval change on workspace 82 rather
than another agreement, avoiding any increase beyond 8 products / 16 prices.
Separate workspace/customer associations are verified at setup; independent
*paid entitlements* across those workspaces remain untested.

For each transaction record workspace, plan, interval, price IDs, purchased quantities, recurring subtotal, tax, proration where applicable, and actual final invoice/Checkout total. A return URL must not activate access.

## Approved limits and retained fixture inventory

| Resource | Used | Approved maximum |
|---|---:|---:|
| Isolated identities | 4 | 4 |
| Tagged workspaces | 12 | 13 |
| Stripe products | 8 | 8 |
| Recurring prices | 16 | 16 |
| Stripe customers | 9 | 11 |
| Test subscriptions | 2 | 14 |
| Checkout sessions | 8 | 12 |
| Test clocks | 1 | 2 |

Stripe's unfiltered lists can omit test-clock-bound customers/subscriptions.
Inventory includes direct retrieval of the retained clock fixture IDs to avoid
undercounting. One Portal configuration and one Portal session were also created
within the approved operations.

Workspace inventory: paid Checkout targets **75–82**; unrelated unpaid workspace
**83**; Enterprise draft **84**; monthly renewal clock **85**; reserved annual
renewal workspace **86** (no annual clock or subscription created).

The four new identities retain ordinary platform roles. The two member fixtures
are not presented as accepted invitations. No existing identity was used as a
test fixture or assigned additional privileges.

Original non-fixture counts remain **7 users / 10 workspaces**. No original
workspace, tenant credential, setting, or saved calculation was intentionally
modified by this work. No destructive reset or cleanup was performed.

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
| Authenticated Super Admin pricing UI | Blocked on real administrator sign-in; no fixture role promotion |
| Applied sandbox prices and synced Stripe objects | Passed: 8 products / 16 prices, both intervals |
| Checkout matrix and exact provider totals | One actual $12 payment passed; remaining seven paused |
| Actual signed Stripe webhook deliveries | Blocked: provider event pending, zero app receipts |
| Activation and entitlement synchronization | Failed for the paid Individual Checkout |
| Renewal and failed-payment recovery | Provider `active → past_due → active` verified; app sync blocked |
| Portal / invoices | Session and restrictions passed; paid invoice appears in UI; interactive method change not run |
| Upgrades / downgrades / intervals / cancellation | Blocked pending activation; no success claimed |
| Replay / duplicate delivery | Checkout-operation idempotency passed; signed-delivery replay blocked |
| Ordinary-owner Enterprise authorization | 403 for Super Admin endpoint and no access to draft; specific authorize POST not exercised |
| Authorized Super Admin Enterprise grant | Not run; draft intentionally retained |
| Workspace switching / unpaid restrictions | Passed for the signed-in fixture owner |
| Business invitations | Missing implementation; not a passed test |
| Seat/tenant limits and paid workspace isolation | Backend regression evidence only; signed-in paid acceptance blocked |
| Production readiness | Not established; live access/publication prohibited |

## Delivery diagnosis and next required evidence

### Direct redirect investigation

The owner's Stripe sandbox delivery screenshot confirms **HTTP 307** for the
actual Checkout completion event. This establishes a redirect, not its cause.

Code/configuration inspection found:

- The exact POST webhook route is registered before Clerk, session/workspace
  authorization, subscription enforcement, and the Vite fallback.
- The route returns 200, 400, or 503, not a redirect. The Clerk proxy is scoped to
  `/api/__clerk`, not the webhook. No application HTTPS redirect middleware was
  found for this route.
- Artifact routing mounts this app at `/`, with the web service owning `/`.
- Direct application probes and HTTPS preview probes returned 400 as expected
  for unsigned requests. HTTP/1.1, Stripe user agent, 16 KB bodies, and invalid
  signature probes did not reproduce 307. Both forwarded HTTP/HTTPS protocol
  variants against the application returned 400.
- Redirect following was disabled. **Every observed probe response lacked a
  `Location` header. The `Location` value of Stripe's actual 307 has not been
  obtained and must not be invented.**
- Original generic request logging was mounted after the webhook, so its absence
  was not meaningful. A narrow, payload-free trace now runs before body parsing
  on the webhook route and marks responses with `X-Pricebook-Webhook-Handler`.
  It records response status and sanitized redirect target without signature,
  cookies, body, or query values.
- A genuine provider resend was requested at **2026-10-29 21:26:20 UTC**. The
  subsequent trace showed the unsigned diagnostic request finishing with 400 and
  `location=null`, but no signature-bearing provider arrival in that observation
  window. Application receipt count remained zero.

The evidence points to an upstream/source-dependent delivery path, not an
application authentication or routing redirect. **Private-preview enablement and
the exact upstream redirect destination remain unconfirmed.** The public Events
API request used here does not expose webhook-attempt response headers.

The latest narrow change passed TypeScript and two focused trace tests; the
workflow was restarted and completed initialization. No UI, authentication,
registration, domain, deployment, or billing-entitlement setting was changed.

### Secure testing alternative proposed, not implemented

A short-lived HTTPS tunnel terminating at a **webhook-only local gateway**, not
the application server, can provide an independent ingress path. The gateway
would accept only POST `/api/stripe/webhook`, reject every other route/method,
limit request sizes, and forward untouched bytes and `Stripe-Signature` to the
existing managed verification handler. Existing test-mode/account validation,
replay protection, and workspace fulfillment remain required.

Only the sandbox webhook destination would change, with explicit owner approval.
No registration, sign-in, calculator, admin, or general API route would be exposed
through that tunnel; no publication or custom-domain modification is needed.
No direct API-key fallback is proposed. Actual Stripe-signed delivery and
activation must still be proven before resuming the remaining test payments.

The development webhook URL matches the running application's domain. A separate
unauthenticated network probe reached the handler and returned the expected
400 response for missing signature/raw body. **No external 401/403 was observed,
so development-preview privacy is not established as the cause and was not
changed.** The managed endpoint is enabled and includes Checkout/subscription/
invoice events. Real event resends were requested; no application receipt exists
yet. Do not infer delivery from endpoint registration, event creation, or backfill.

Inspect **Stripe sandbox → Workbench → Webhooks → the development endpoint →
delivery details** for event `evt_1UW0Qc8FS570URztcqE1KdUk` and capture the HTTP
status / delivery error or confirmation that no attempt occurred. Never copy the
endpoint signing secret. Provider-side delivery evidence is required to choose
the next repair without guessing.

The renewal fixture initially generated a draft invoice. Automatic renewal
finalization was not proven; manual sandbox finalization was required. Renewal
invoice `in_1UW0QS8FS570URztV06BnY2s` then declined and was subsequently paid using
the successful test method. This proves provider failure/recovery only, not
automatic renewal or paid-through synchronization.

Signed-in browser evidence: first payment completed exactly once after a normal
visible Card-row click. The initial selector issue was resolved without any
human challenge, CAPTCHA bypass, hidden-control forcing, or duplicate submit.
After return and "Refresh verified status", Plan None / no access persisted.

## Retention, regressions, and launch boundary

All test fixtures are retained for review. The two Stripe subscriptions remain
active test subscriptions; they have not been canceled for cleanup. The reserved
annual fixture is unused. No live account was accessed and no real charge was
created. There was no publication, custom-domain change, public registration,
general customer Checkout opening, or production enforcement.

Final application verification: `pnpm exec tsc --noEmit`,
`pnpm exec tsx --test server/*.test.ts` (**29/29**), and the production build all
passed after the application changes. The current workflow started and completed
initial backfill cleanly. Only the existing bundle-size advisory remains.

This report is interim and must be updated after the provider delivery blocker is
resolved. There are no verified webhook receipt timestamps to report. It is
**not a launch approval** or a claim that the outstanding billing journeys pass.
