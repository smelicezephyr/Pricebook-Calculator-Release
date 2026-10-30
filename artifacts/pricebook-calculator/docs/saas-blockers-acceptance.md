# Pricebook Calc — updated SaaS acceptance

**Date: October 30, 2026. Overall status: PARTIAL / NOT ACCEPTED FOR LAUNCH.**

The remaining seven hosted payment scenarios now pass. Business invitations are
implemented and their corrected existing-user workflow passed authenticated
browser testing. Earlier billing integrations were preserved. This report does
not convert backend tests into UI passes or claim that every launch blocker is closed.

## Acceptance matrix

| Area | Status | Actual evidence / limitation |
|---|---|---|
| Seven remaining hosted Checkouts | PASS — actual hosted payment | Workspaces76–82 each completed actual Stripe-hosted test Checkout through the application UI; paid invoices, active subscriptions and matching entitlements were verified. See transaction table below. |
| Original Individual monthly Checkout | PASS — actual hosted payment | Retained original paid $12 scenario and signed completion event from earlier evidence; not repeated or newly charged here. |
| Authenticated owner session | PASS — authenticated UI | Existing marked fixture63, platformRole none, real Clerk-issued session and HTTP200 /api/auth/me. No real-customer impersonation, claim spoofing, new identity or role elevation. |
| Workspace switching / independent billing | PASS — authenticated UI + actual Stripe service integration | The owner switched retained workspaces through the UI. Each of the seven payments produced a separate subscription/invoice; selected workspace and allowance limits matched. This is not a complete tenant-content isolation audit. |
| Business invitation creation/resend/revoke | PASS — authenticated UI | Workspace77 invitation11 reserved a seat; resend rotated its link and invalidated the former link; revocation released the reservation. |
| Fresh-link acceptance / same-page navigation | PASS — authenticated UI | Historical row12 failed before the fix. Row13 passed private digest verification and real same-page fragment navigation from a revoked link, then Join added existing member64. No full-page reload was required. |
| Membership removal / permissions | PASS — authenticated UI | Member64's team-management request returned403. Owner removed only membership; identity stayed active, no owned workspace was created, and the member saw No workspace access. Audit and invitation records retained. |
| Pending reservations / over-allocation | PASS — authenticated UI + authenticated server request | Pending14/15 filled workspace77 to3/3. An additional same-origin CSRF-protected fixture invite returned409 seat_capacity. Revoking reservations through the UI restored1/3. |
| Individual invitation restriction | PASS — authenticated UI + backend regression | Individual75 displayed1/1 with no invitation controls. The isolated regression rejects Individual invitation issuance; no inferred UI POST result. |
| Expiry, identity mismatch, duplicates, revoked links | PASS — backend regression; PARTIAL UI | Rollback-only tests verify expiry, exact normalized email, wrong identity, consumed/rotated links, duplicate and scoped membership checks. Actual old-link rejection and token rotation were exercised in the browser. Expired-link/new-user UI matrices were not all exercised. |
| New Clerk-account invitation signup | BLOCKED | Existing-user acceptance passed; the four-identity cap is full. A genuinely new provider identity was not created. Atomic local enrollment was tested only in the isolated backend harness. Public registration remains closed. |
| Invitation email delivery | BLOCKED | Existing SMTP transport is unconfigured. UI reports not configured and exposes a manually shareable email-bound link; no email delivery pass is claimed. |
| Negotiated pricing / global pricing change | PASS — actual Stripe service integration | After all seven original-price payments, approved test Business base prices changed to$26/month and$260/year. Standard combined terms became$33/month; negotiated terms stayed$22/month. Paid invoice, subscription item IDs/prices/quantities and4-seat/3-tenant allowances remained unchanged. No actual subsequent negotiated renewal invoice is claimed. |
| Standard plan/add-on/interval changes | PASS — actual Stripe service integration | Seven retained backend changes matched actual invoice amounts and synchronized entitlements. Annual switch due/paid$209.56; other changes correctly used real proration/customer credits. No-op review0, no provider update or new invoice. |
| Monthly / annual decline and recovery | PASS — actual Stripe service integration | Existing clock fixtures produced real paid renewal invoices, actual test-card declines, denied access, explicit successful recovery payments and restored access. Not an unattended scheduled-collection/dunning pass. |
| Cancellation / reversal | PASS — actual Stripe service integration | Real cancel-at-period-end flags synchronized while preserving paid access; reversal restored renewal. Portal session creation was verified previously; actual new browser Portal navigation was not completed in this pass. |
| Billing dashboard / invoice display / Checkout initiation | PASS — authenticated UI | All seven flows used the actual selection/review/hosted payment UI and displayed paid invoice/subscription information. Full Customer Portal navigation remains BLOCKED in this pass. |
| Checkout-return waiting banner | PARTIAL — corrected code, no fresh hosted replay | Tester observed stale waiting banners despite paid invoices/active coverage. Polling now stops only when provider details and authenticated workspace entitlements both confirm real paid coverage, never merely on URL flags. TypeScript/build pass; no sixteenth Checkout was created to retest it. |
| Customer Super Admin denial | PASS — backend regression; PARTIAL UI | Existing authorization regression remains green; this pass verified ordinary platformRole none and workspace-management denial, not a complete actual Super Admin GET/POST browser matrix. |
| Enterprise Super Admin provisioning / five seats / three tenants | BLOCKED — authenticated UI; PASS — limited backend regression | No legitimate authorized Super Admin browser session was available and no customer was promoted. Synthetic rollback-only regression accepts explicitly authorized Enterprise seat capacity5 and rejects a draft agreement/overflow. This is not real administrator provisioning or full three-tenant UI proof. Draft Enterprise fixture84 remains unprovisioned. |
| Paid/unpaid tenant-capacity and customer-data UI isolation | PARTIAL / BLOCKED | Actual paid entitlement limits were observed. Full tenant-creation boundary and content isolation UI cases were not completed; no ServiceTitan setup/data or extra identities were fabricated. |
| Real wall-clock paid-through boundary | PASS — backend regression | Actual evaluateCoverage function accepted a synthetic in-memory paid-through timestamp, waited for real wall time, then denied access at/after expiry. No database or Stripe clock manipulation. |
| End-to-end expiry / unattended renewal | BLOCKED | No real paid-through boundary was observed in an authenticated customer session. Stripe test-clock advancement was not treated as application wall-clock advancement. Separate evidence is still required. |
| Validation | PASS — backend regression / build | TypeScript validation, all36 backend tests, and production build passed. Existing bundle-size advisory remains. |

## Actual hosted payments

All amounts below are sandbox-only USD and are not approved production pricing.

| Workspace | Scenario | Actual paid invoice | Active test subscription | Paid amount |
|---|---|---|---|---|
|76|Individual annual|in_1UWEDM8FS570URztFNeLONy1|sub_1UWEDN8FS570URztQWe044tg|$120|
|77|Business monthly|in_1UWDzN8FS570URzts4FxCeIB|sub_1UWDzP8FS570URztLizRvGns|$24|
|78|Business annual|in_1UWE1x8FS570URztIKc8RtbJ|sub_1UWE1y8FS570URztBGvNnhUl|$240|
|79|Individual + tenant|in_1UWE4Y8FS570URztYFlUd20d|sub_1UWE4a8FS570URztFasJxGZK|$15|
|80|Business + seat|in_1UWE7F8FS570URztLfKogLnZ|sub_1UWE7G8FS570URztbq6jAz5N|$28|
|81|Business + seat + tenant|in_1UWE998FS570URztETkwvTS4|sub_1UWE9B8FS570URztiFb25INy|$31|
|82|Negotiated Business + seat + tenant|in_1UWEBP8FS570URztR9gCVABO|sub_1UWEBR8FS570URzteXaVjloN|$22|

Exact Checkout session IDs and all subscription IDs are retained in the sanitized
authenticated browser evidence and refreshed JSON ledger. No bearer sign-in
tickets, invitation tokens, private Checkout/Portal URLs, keys or fixture emails
are included in this report.

## Signed webhooks, limits and controls

The provider recheck retained **191 customer-linked, signature-verified receipts:
191 processed, zero receipt errors**. Actual deliveries returned200 without a
Location redirect through the unchanged webhook-only tunnel. The original
external preview307 Location remains unknown; no Private preview assumption
was made.

| Resource | Retained current count | Approved cap |
|---|---|---|
|Existing fixture identities|4|4|
|Workspaces|12|13|
|Stripe test products|11|11|
|Stripe test prices|22|22|
|Customers, including clock customers|10|11|
|Subscriptions, including clock subscriptions|10|14|
|Cumulative Checkout sessions, including expired originals|15|15|
|Stripe test clocks|2|2|

The user explicitly approved the full three-product/six-price expansion. The
earlier two-price proposal was insufficient and was not used to authorize
additional products. New pricing was activated only after all original-price
hosted scenarios were paid. The global catalog test used owner-approved sandbox
maintenance with an honest audit reason and no fabricated administrator identity;
it is **not** an authenticated Super Admin UI pass.

Public registration, general customer Checkout launch, live billing and production
enforcement flags remain false. Only the existing fixture-specific test exception
was used for Checkout. No live Stripe account, real charge, domain, publication
or Clerk authority setting was changed. Existing accounts, workspaces and billing
fixtures were retained. Test invitation reservations and the newly joined test
membership were revoked through their supported UI flows, not destructively deleted.

## Remaining launch blockers and security concerns

1. Configure and verify real invitation email delivery using an approved transport.
2. Obtain approval for a new test identity before genuine new-account invitation
   signup testing. The current identity cap remains four.
3. Complete the legitimate Super Admin Enterprise provisioning, customer admin
   denial, full tenant-capacity/content-isolation and Customer Portal UI matrix.
   No automated impersonation or role elevation is an acceptable substitute.
4. Collect unattended renewal/dunning and real end-to-end paid-through expiry
   evidence, or separately approve a properly isolated application-clock harness.
5. Verify the corrected Checkout-return banner without exceeding the exhausted
   Checkout cap; reuse an existing return route where appropriate, never fake payment.
6. Approve permanent deployment/webhook routing, production pricing and live
   launch separately. This work did not publish anything or modify the domain.

Invitation links are random, hashed at rest, email-bound, expiring and rotated on
resend. Acceptance and seat reservation are transactional and server-authorized.
Workspace management never receives a platform subscription exemption. Legacy
workspace account deletion is disabled: both Team and User Management now remove
only scoped memberships and current-workspace tenant access, preserving account
identity, other workspaces and data. Revocation/removal remain available at full
capacity. The minor full-capacity text was corrected after the passing server
capacity test; no additional browser pass was claimed for that text-only change.

## Permanent webhook requirements — planning only

Use stable HTTPS from a future separately approved deployment; accept direct
Stripe POSTs without interactive authentication or host/HTTPS redirects, but
retain untouched-body signature validation, replay/idempotency, environment and
account separation, monitoring and recovery. Network reachability of the webhook
must never grant calculator access. Do not assume private-deployment access
tokens work with Stripe's delivery mechanism. Keep the current webhook-only
tunnel until acceptance ends; no permanent endpoint/domain change was performed.

## Evidence and reproducibility

The sanitized provider ledger is docs/remaining-billing-evidence.json. Actual
browser steps and corrected historical failure are in
docs/authenticated-saas-ui-evidence.md. The accompanying manual checklist states
prerequisites, limits, exact expected prices and blocked role-specific cases.
The standalone HTML report embeds that checklist for review.
