# Remaining SaaS acceptance: reproducible manual checklist

Use the **development** app and previously retained, marked test fixtures only.
Never enter live card data. Keep registration closed, live billing off, the
webhook-only tunnel running, and the domain/deployment unchanged.

## Preconditions and stop conditions

**The seven hosted payments have now completed. All15 cumulative Checkout slots
are used. Do not create more sessions. The payment steps below document how to
review/reproduce the scenario only after any separately required approval. The
approved global catalog version is also materialized, using all11 products and22
prices; further catalog expansion requires another explicit approval.**

- Current approved sandbox caps: 4 identities, 13 workspaces, 11 products, 22 prices,
  11 customers, 14 subscriptions, **15 cumulative Checkout sessions**, 2 clocks.
- Before the current browser attempt: 4 identities, 12 workspaces, 8 products,
  16 prices, 10 customers, 3 subscriptions, 8 cumulative sessions, 2 clocks.
- Seven replacement hosted sessions fit the approved Checkout cap exactly.
  Check the latest report before creating any; a created/expired session still counts.
- Do not create replacement sessions until the browser can sign in and interact
  with hosted Stripe Checkout. Do not retry by creating a second session.
- New-user invitation acceptance needs a new marked Clerk fixture: STOP and
  request approval before exceeding the four-identity cap.
- A subsequent global Business price change needs new immutable Stripe prices.
  The existing synchronizer creates three products and six prices for a complete
  Business version; the 8-product/16-price caps are full. STOP and request
  approval for the full materialization first. The user subsequently approved
  11 products/22 prices; approval for only two additional prices was insufficient.
- Only a legitimately authenticated, already-authorized Super Admin can perform
  administrator provisioning. Never promote a test customer to bypass this.

## 1. Authentication and workspace selection

1. Use the existing customer sign-in and the existing marked sandbox owner.
   Confirm `/api/auth/me` reports the expected local fixture and `platformRole=none`.
2. Switch among workspaces 75, 77, 82 and unpaid workspace83 using their actual
   authorized owners. Foreign owner83 must not appear in owner63's list.
3. Reload after switching. Names, billing, tenant access and permissions must
   remain scoped to the selected workspace; another browser session may select
   a different workspace without changing the first.
4. An unpaid workspace must display subscription recovery rather than the
   calculator. The ordinary customer must not gain platform administration.

## 2. Business invitations and membership

1. Select a paid Business test workspace. Open `/workspace-team` from Team
   navigation or User Management.
2. Invite an existing marked fixture by its exact email. Verify its pending row,
   72-hour expiry, and one reserved seat. When delivery is suppressed (always in production), verify the
   honest delivery message and use the newly revealed copyable link.
3. Resend. Verify the new link works and the former link fails.
4. Revoke a pending invitation. Verify it releases the reservation and its link fails.
5. Issue a new invitation. In a separate browser context, open that link BEFORE
   signing in as its intended existing fixture. Sign in through Clerk, click
   Join workspace, and verify membership in the intended workspace.
6. The wrong verified email must receive an error, not membership. A duplicated,
   consumed or expired invitation must not add a second membership.
7. Reserve all remaining seats. A further invitation must fail; revocation and
   member removal must remain available even when full.
8. Verify a member cannot read the management API or create/revoke invitations.
   Only an owner can remove an administrator; nobody can remove the owner.
9. Remove the joined fixture through the Team UI. Its account and other workspace
   data must survive; access to the removed workspace must fail on the next request.
   A removed invitee must not automatically receive a new private workspace
   while registration is closed.
10. Verify Individual and uncovered workspaces cannot issue or accept added
    memberships, even by calling the endpoints directly.
11. With separate approval for a fifth identity, repeat for a genuinely new
    verified Clerk test account. No alternate login is permitted, no extra
    owned workspace should be created, and public registration must stay closed.

## 4. Consolidated Authenticated Acceptance Workflows (Phases 3–6C)

Execute one workflow at a time in the **development** environment using marked test fixtures. Never use live payment cards, live ServiceTitan writes, or actual customer email addresses.

### Workflow A — Financial Engine, After Hours & Compensation Controls (Phases 3–4)
- **Roles:** Workspace Owner / Admin, Manager, User.
- **Verify:**
  1. Workspace switching & isolation; personal default tenant persists across reload; Clerk login session attribution records once per session.
  2. Quote duplication & explicit recalculation preserve historical quote snapshots verbatim; Manager/User quote visibility & push permission matrix (`none`, `reprice_only`, `add_new_only`, `both`, `admin`) enforced server-side.
  3. Independent After Hours technician pay multiplier & selling-price multiplier reconcile forward/reverse parity; compensation source precedence (ServiceTitan -> 1h fresh cache -> max 24h stale on transient error -> admin fallback); hourly pricing blocked when no positive technician pay exists.
  4. Server-authoritative minimum gross margin enforcement blocks below-floor pushes.

### Workflow B — Commercial Tiers, Managed Items & Inquiries (Phases 5–6A)
- **Roles:** Signed-out visitor, Starter/Growth/Pro customer fixture, Platform Super Admin.
- **Verify:**
  1. Starter single-item repricing & 500-item cap; Growth 5,000-item cap & authoritative inactive/deleted item capacity release (preserving historical quotes); durable push queue anti-starvation & cross-workspace tenant lock.
  2. Enterprise & Consultant Partner inquiry forms on `/pricing` record into `Sales & Partnerships` without creating accounts or charging cards; Partner enrollment requires manual Platform Admin approval and explicit client workspace isolation.

### Workflow C — Founding Customer Program & 4 Owner-Operated Sandbox Checkout Scenarios (Phases 6B–6C)
- **Authorized Remaining Checkout Budget:** 4 sessions (`15/19` used on `acct_1UVzWR8FS570URzt`).
- **Pre-Verified Live Stripe Invoice Previews (`stripe.invoices.createPreview`):**
  1. **Scenario 1 — Standard Growth Monthly:** `price_1UlthN8FS570URztksM8Syl2` → `$249.00` subtotal, `$0` discount.
  2. **Scenario 2 — Founding Starter Monthly:** `price_1UlthJ8FS570URztkxSszYNe` + coupon `qoAuQ1Jm` → `$79.00` subtotal, `-$19.75` discount, `$59.25` discounted subtotal.
  3. **Scenario 3 — Founding Growth Annual:** `price_1UlthO8FS570URzt50Ec0jK6` + coupon `qoAuQ1Jm` → `$2,490.00` subtotal, `-$622.50` discount, `$1,867.50` discounted subtotal (Guided Onboarding waived).
  4. **Scenario 4 — Founding Pro Annual + 2 Additional Tenants:** `price_1UlthS8FS570URzt1RY8EwOu` (qty 1) + `price_1UlthW8FS570URztVw6YiKyZ` (qty 2) + coupon `qoAuQ1Jm` → `$5,990.00` base (`-$1,497.50` discount) + `$2,980.00` extra tenants (`$0` discount) = `$7,472.50` discounted subtotal (5 tenants authorized, Guided Onboarding waived).
- **Verify in Platform Admin:** Founding waitlist submission, atomic 50-org cap, Promotional Campaigns panel, manual reinstatement review (verifying original expiration preserved & `max_redemptions=50` conflict flagged), and prorated Monthly↔Annual transition preview.

### Workflow D — Resend Transactional Email Readiness & Controlled Test Delivery (Phase 6C)
- **Preconditions (Manual Owner Setup):** Configure DNS for `notify.pricebook-calc.com`, add restricted sending-only `RESEND_API_KEY` to Replit Secrets, set `RESEND_FROM_EMAIL`, `RESEND_REPLY_TO`, `RESEND_DOMAIN_VERIFIED=true`, `EMAIL_DELIVERY_MODE=test_allowlist`, and `EMAIL_TEST_RECIPIENT_ALLOWLIST=<owner-approved-test-email>`.
- **Verify in Platform Admin (`Billing -> Provider Admin Tools`):**
  1. Readiness panel displays configured status, domain status, `test_allowlist` mode, and `Production Locked Off`.
  2. Inspect HTML & plain-text template previews with synthetic data across Founding, Sales, Workspace, and Billing templates.
  3. Execute up to 5 controlled test sends strictly to the approved allowlisted recipient; confirm provider acceptance, masked delivery history, and inbox receipt separately. Confirm historical suppressed jobs remain un-sent.

|77|Business monthly|$24/month|
|78|Business annual|$240/year|
|79|Individual + tenant|$15/month|
|80|Business + user seat|$28/month|
|81|Business + seat + tenant|$31/month|
|82|Negotiated Business + seat + tenant|$22/month|

Record the actual session ID, complete/paid state, subscription ID, paid invoice
ID/amount, signed webhook event/processed receipt and resulting plan/interval/
seat/tenant entitlements. A quote, API-created subscription or “checkout started”
screen is **not** an actual hosted-payment pass.

After independently approved global pricing changes, verify workspace82 retains
its contracted negotiated terms and paid invoice behavior, while a newly
eligible standard-price workspace resolves the new global terms.

## 4. Customer and administrator UI

- Verify subscription selection and Checkout initiation, billing dashboard,
  invoice history and restricted Customer Portal navigation.
- Repeat workspace switching after payment and confirm independent customer and
  subscription IDs for multiple workspaces owned by the same test user.
- At the licensed tenant limit, an additional tenant request must fail server-side.
  Do not create real ServiceTitan credentials or new resources without approval.
- A customer must receive denial for both administrator page access and actual
  administrator POSTs, including valid customer CSRF requests.
- In a legitimate authorized Super Admin session, provision Enterprise access
  with exactly five seats and three tenants, without a fabricated paid Stripe
  subscription. Draft agreements must grant nothing; an ordinary owner cannot
  authorize the agreement. Record the real actor, audit entry, agreement state
  and resulting entitlements without exposing private identities in reports.
- Verify the fifth seat/third tenant limits and rejection beyond them. Respect
  the identity/workspace/fixture caps before conducting these cases.

## 5. Expiration and unattended renewal

The regression test uses the actual coverage function and a short-lived
**synthetic, in-memory** paid-through timestamp. It evaluates before the boundary,
waits for real wall-clock time, and confirms denial at/after it. No database,
provider clock, production record or authentication timestamp is changed.
This is a backend-regression pass, not end-to-end proof of sandbox expiration.

For end-to-end proof, retain an isolated real paid fixture, cancel at period end,
record its actual paid-through timestamp and observe authenticated access on
both sides of that real boundary. Alternatively, separately approve a
test-only isolated environment with an injected application clock. Do not
change the production clock, silently shorten a real customer's coverage, or
treat a Stripe clock as an application clock.

Unattended renewal/dunning is distinct from the already demonstrated manual
decline/recovery payments. Observe scheduled Stripe collection and retries,
signed event delivery and access synchronization without manual invoice payment.

## Evidence classification

Use exactly the applicable category: **PASS — actual hosted payment**,
**PASS — actual Stripe service integration**, **PASS — authenticated UI**,
**PASS — backend regression**, **PARTIAL**, **BLOCKED**, or **FAIL**.
Record the action, timestamp, artifact/object ID and observation. Never turn a
backend test, unauthenticated screenshot or provider quote into a UI/payment pass.
