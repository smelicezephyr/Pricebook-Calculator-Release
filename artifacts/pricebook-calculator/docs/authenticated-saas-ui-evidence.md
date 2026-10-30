# Authenticated SaaS UI acceptance evidence

**Date:** 2026-10-30  
**Environment:** development preview; Stripe Sandbox/test mode only  
**Identity:** existing local fixture user `63`; authenticated `/api/auth/me` returned HTTP 200 with `platformRole: none` and owner role. Sign-in used the approved provider-issued fixture ticket. No identity, role, claim, or authority changes were made.

## Guardrails and scope

- Existing fixture workspaces and users only. No new Clerk/local users, workspaces, customers, products, prices, or test clocks were created by this tester.
- All payment flows used the application UI, actual Stripe-hosted Sandbox Checkout, and the standard test card. No direct Stripe calls, live charges, or global price/catalog mutations were made.
- The prior inventory had eight cumulative Checkout sessions. Exactly one replacement was submitted for each of the seven approved scenarios below, reaching the cumulative cap of 15. **Do not create another Checkout session.**
- The app UI showed an open pending Checkout for each of these workspaces before replacement. Each was expired through the existing application UI; the UI confirmed “Pending Checkout expired; no access was granted” before the replacement was initiated.

## Paid hosted Checkout results

The session, invoice, and subscription IDs below were captured from the hosted Checkout/app UI and the app's persisted subscription records. Invoice status and amounts were displayed as paid; each subscription record was active and in test mode.

| Workspace | Hosted plan / amount | Checkout session ID | Paid invoice ID | Active subscription ID | Resulting entitlement |
|---|---|---|---|---|---|
| `77` | Business monthly; $24.00/month | `cs_test_a1XhKjUfVh6Xq2oR7nIFMg4trPqVt5tkcxawoLhOn5WLHaXrMW0OTU0N8a` | `in_1UWDzN8FS570URzts4FxCeIB` — paid, $24.00 | `sub_1UWDzP8FS570URztLizRvGns` — active | 3-seat / 2-tenant limits; no add-ons |
| `78` | Business annual; $240.00/year | `cs_test_a1lcJsjZLtoZiXU47nkkHff9jBlk2dhf33oCh1rGnvK4PPhjZZBtVn1kBg` | `in_1UWE1x8FS570URztIKc8RtbJ` — paid, $240.00 | `sub_1UWE1y8FS570URztBGvNnhUl` — active | 3-seat / 2-tenant limits; no add-ons |
| `79` | Individual monthly + 1 tenant; $15.00/month | `cs_test_b1z7W2gON01iu4z5uHzQIRSBPYevUw6zVicPh4y7wEXNMps5xTE2ZiBZqy` | `in_1UWE4Y8FS570URztYFlUd20d` — paid, $15.00 | `sub_1UWE4a8FS570URztFasJxGZK` — active | 1-seat / 2-tenant limits; one extra tenant |
| `80` | Business monthly + 1 seat; $28.00/month | `cs_test_b110Gf5Io7cYAhwwfDMd34Mh3xzzgL7MPjPIN9N1WN35dtep5LXYMtaHUi` | `in_1UWE7F8FS570URztLfKogLnZ` — paid, $28.00 | `sub_1UWE7G8FS570URztbq6jAz5N` — active | 4-seat / 2-tenant limits; one extra seat |
| `81` | Business monthly + 1 seat + 1 tenant; $31.00/month | `cs_test_b1uXeLeq4bFnbTyF3F9MSnqZLV4lVak7V46tfUxuGzJhjx7pDXmBw8m8ab` | `in_1UWE998FS570URztETkwvTS4` — paid, $31.00 | `sub_1UWE9B8FS570URztiFb25INy` — active | 4-seat / 3-tenant limits; one extra seat and tenant |
| `82` | Negotiated Business monthly + 1 seat + 1 tenant; $22.00/month | `cs_test_b1Cffjo4a6Tcu9T8fRGJUrFtWmcBxjWFxBj2CNEEB7hAeMkfa0TzAESlIG` | `in_1UWEBP8FS570URztR9gCVABO` — paid, $22.00 | `sub_1UWEBR8FS570URzteXaVjloN` — active | 4-seat / 3-tenant limits; one extra seat and tenant |
| `76` | Individual annual; $120.00/year | `cs_test_a11bUn9Q5VCXjAOl3YYW6It8cIliKZStzFvMb7WvO98TXJXKfvB5XwVRFn` | `in_1UWEDM8FS570URztFNeLONy1` — paid, $120.00 | `sub_1UWEDN8FS570URztQWe044tg` — active | 1-seat / 1-tenant limits; no add-ons |

## UI and entitlement results

- **Authentication:** PASS — the signed-in UI and authenticated `GET /api/auth/me` repeatedly identified existing local user `63`, `platformRole: none`, owner role, and the selected fixture workspace.
- **Workspace selector:** PASS — existing workspaces were switched through the application UI, including a post-payment selection of paid Business workspace `77`; no workspace was created.
- **Hosted payments:** PASS — all seven app-reviewed quotes matched the corresponding actual Stripe Sandbox Checkout line items and amounts above. Each returned with a paid invoice, active test subscription, and authenticated entitlement limits matching the selected plan/add-ons.
- **Pre-onboarding team route:** PASS for reachability — `/workspace-team` loaded before onboarding on Individual workspace `75` and displayed its 1/1 seat capacity and owner. The Individual workspace did not expose invitation controls.
- **Polling/UI consistency note:** The Checkout-return page sometimes continued to show “Waiting for verified payment status” while the authenticated API, active subscription record, paid invoice, and workspace access card already showed the successful entitlement. Workspace `77`'s polling banner eventually cleared; several later return banners were still counting down when the UI switched to the next fixture workspace. Treat the verified active subscription/invoice/`/api/auth/me` state as the recorded payment evidence; the lingering banner is a UI polling/reconciliation issue to follow up.

## Fixture-only invitation results

All invitation checks used existing fixture owner `63` and existing fixture member-a `64` on paid Business workspace `77`; capacity checks also used existing fixture accounts `65` and `66`. No new identity or workspace was created.

- **Invite and seat reservation — PASS:** The initial owner-only team page showed 1/3 seats. Inviting member-a created invitation `11`, changing usage to 2/3 with one pending reservation.
- **Email delivery — limitation:** The UI said delivery is not configured and offered a share link for manual delivery. No email was sent.
- **Resend and old-link invalidation — PASS:** Resending `11` showed “Invitation renewed” and changed the link. The pre-resend link returned HTTP 410 with the generic invalid/revoked message; member-a remained unaffiliated. Revoking `11` via the owner UI returned seat usage to 1/3.
- **Historical pre-fix regression:** Before the Vite fix, fresh invitation `12` was pending and reserved a seat, but opening its newly issued link returned HTTP 410. The owner UI still showed `12` pending. The owner revoked it; the row and audit event were retained.
- **Corrected token and endpoint validation — PASS:** After the Vite hot update, the UI-created invitation `13` returned HTTP 201. Its returned token was kept private; its SHA-256 digest matched the pending database row's `token_hash` for ID `13` in workspace `77`. Same-origin browser `POST /api/invitations/prepare` returned HTTP 200 for the expected workspace, followed by `GET /api/invitations/pending` HTTP 200.
- **Same-page hashchange regression — PASS:** In the already authenticated member-a browser, navigating first to the revoked row-11 hash and then to the fresh row-13 hash on the same `/accept-invitation` page (without a document reload; `performance.timeOrigin` unchanged) cleared the stale error and displayed the Join screen for workspace `77`. The old revoked link still returned 410 as expected. Clicking Join through the authenticated UI succeeded.
- **Membership and permission check — PASS:** `/api/auth/me` identified user `64` as a `member` of workspace `77` with access enabled (3-seat/2-tenant limits). The member's authenticated `GET /api/workspace/team` returned HTTP 403, code `workspace_admin_required`. The owner UI then showed two members and 2/3 seats.
- **Owner removal and no auto-private workspace — PASS:** The owner confirmed “Remove member” in the UI. Workspace `77` returned to one owner and 1/3 seats. The first post-removal `/api/auth/me` request returned 403 while clearing the stale selected workspace; the next returned HTTP 200 for existing user `64` with no workspace/role and `platformRole: none`. The user row remained active, membership count was zero, owned-workspace count was zero, and the UI showed “No workspace access” with public registration closed. No private workspace was created.
- **Full seat reservation and rejection — PASS at the server:** Pending invitations `14` (member-a) and `15` (member-b) plus the owner reached 3/3. A same-origin, CSRF-protected browser POST for existing fixture `66` returned HTTP 409, code `seat_capacity`; the error stated all licensed seats were occupied or reserved. No third invite row was created.
- **Full-capacity copy issue:** At 3/3, the owner UI hid the invite form and displayed “Only workspace owners and admins can invite teammates,” even though the authenticated user was the owner. The server-side capacity rejection was correct; the UI message is misleading at capacity.
- **Cleanup and record retention:** Invitations `14` and `15` were revoked through the owner UI. Final workspace state is owner-only, 1/3 seats, and zero open invitations. Read-only checks confirmed invitation rows `11`/`12`/`14`/`15` remain `revoked`, row `13` remains `accepted`, and corresponding successful created/resent/revoked/accepted audit events remain in the audit log. No invitation or audit rows were deleted.

The pre-onboarding Individual workspace `75` also loaded `/workspace-team` and showed 1/1 seats without invitation controls. Unpaid-workspace invitation restrictions were not independently exercised.

The seven approved Checkout slots remain exhausted. No further Checkout, Portal, or price/catalog operation was performed in this invitation regression pass.
