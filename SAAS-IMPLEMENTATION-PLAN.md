# Pricebook Calc — Pre-Launch SaaS Architecture and Implementation Plan

## Status and authority

Architecture assessment is complete. The workspace billing foundation and initial
Super Admin pricing console are implemented in development:

- Multiple independently owned workspaces, validated switching, selected-workspace
  permissions and independently allocated settings.
- Workspace-owned subscription/contract records, immutable pricing versions,
  negotiated agreement drafts, audited Enterprise/complimentary authorization,
  unpaid-access enforcement and explicit customer-preview mode.
- Administrator pricing controls, customer workspace/billing status, and closed
  public-registration, Checkout and live-launch controls.

Stripe uses the existing connected test integration through a credential-free
application proxy transport. No replacement key or reconnection is required.
Development connections are explicitly selected; every provider write verifies
test mode. Managed migrations, webhook setup and backfill are integrated.

Development billing now includes immutable provider price links, workspace-owned
Checkout, invoice previews and confirmed changes, signed-event reconciliation,
paid-period entitlements, cancellation/recovery controls, invoices, a guarded
Customer Portal and administrator synchronization tools. The account's Managed
Payments requirements use the Basil API, business-SaaS tax classification and
modern subscription-item/invoice-parent adapters.

Sandbox acceptance results and created/archived fixture objects are recorded in
STRIPE-BILLING-REPORT.md. Standard commercial rates remain administrator-configured:
automated sandbox fixture prices are not published standard plan prices.
Invitations, concurrent licensing hardening and the remaining launch-readiness
work below are separate. No live charges, publication, public registration or
production-enforcement activation is authorized.

Verification: all 16 backend tests and the production build pass. Changed modules
have no TypeScript errors; the repository's pre-existing TypeScript errors remain.
The signed-out registration gate and clean-session sign-in form were checked in
the browser. Authenticated browser switching could not be checked because no
existing normal test identity was available; the isolated HTTP tests exercise
switching, membership/role isolation and independent subscription access.

The Pre-Launch SaaS Implementation Clarification takes precedence over the earlier
complete SaaS specification where they differ. This is an unpublished product
with no production subscribers or historical paid contracts to migrate.

No publication, live charges, live subscription changes, or production
subscription-enforcement activation is authorized.

## 1. Audit findings

### Present

- Replit-managed Clerk authentication and stable provider-linked application users.
- Private workspaces, explicit owners, owner/admin/member membership records,
  workspace-scoped ServiceTitan connections, and encrypted credentials.
- Independent platform `super_admin` authorization. Only the original verified
  platform owner can grant/revoke additional platform administrators.
- Metadata-first support access, support-session expiry, CSRF and recent-sign-in
  protection for privileged operations, and platform audit history.
- Versioned eight-step onboarding with permission acknowledgment before credentials:
  Workspace → API Permissions → Application Credentials → Number of Tenants →
  Tenant Details → Connection Test → Sales Tax → Review.
- Tenant-specific payroll-rate calculation, tax references/manual fallback,
  calculator functionality, and saved-calculation storage.
- PostgreSQL and existing application/workspace authorization layers.

### Missing

- Subscription plans, price versions, contracts, subscription items, promotions,
  pricing agreements, entitlement evaluation, and billing audit history.
- Stripe connection, Checkout, Customer Portal, verified webhook synchronization,
  invoice reconciliation, and payment-recovery handling.
- Administrative billing/pricing console and customer subscription selection.
- Seat and tenant licensing, seat-reserving invitations, and workspace switching.
- Customer-preview billing restrictions and an explicit launch-readiness workflow.

### Existing constraints requiring attention

- Memberships can relate users to several workspaces, but the request pipeline
  currently chooses an owned/first membership workspace implicitly. It must resolve
  a validated, explicit active workspace for every workspace-scoped operation.
- A unique owner constraint currently allows one owned workspace per account.
  The owner approved multiple separately billed owned workspaces. Remove only this
  uniqueness constraint; preserve ownership of every existing workspace.
- Some existing administrative routes still use legacy user-level roles. Before
  collaboration opens, authorization must resolve the active workspace's role and
  tenant permissions; legacy admin status must not confer authority in a newly
  joined workspace.
- Current application access has no subscription gate. Registration/launch and
  paid-feature gates must be introduced deliberately, preserving owner development
  access and all existing data rather than pretending subscriptions already exist.

## 2. Authorization architecture

Keep these independent:

1. Clerk identity and authenticated session.
2. Global platform administration and original-owner role delegation.
3. Workspace membership, ownership, and active-workspace selection.
4. Workspace-scoped permissions and assigned ServiceTitan tenants.
5. Subscription/Enterprise/explicit complimentary entitlements.
6. Workspace-owner billing authority.

Resolve workspace selection server-side against authenticated membership on every
request. A browser-supplied workspace ID alone never establishes access. Switching
workspaces resets scoped client caches and cannot reuse a previous workspace's
permissions, billing records, quotes, or connections.

The Super Admin does not require payment, but remains subject to existing support
access boundaries for customer content. Explicit test customer-preview sessions
must apply ordinary subscription, role, seat, and tenant restrictions server-side,
not simply hide buttons or inherit the administrator billing exemption.

## 3. Subscription and pricing architecture

- Each workspace has one current primary subscription or explicit authorized
  Enterprise/complimentary agreement. No identity-level subscription ownership.
- Stable application workspace IDs bind Stripe Customers and Subscriptions; email
  addresses are contact information, never billing ownership identifiers.
- Keep test/live Stripe identifiers and synchronization state environment-scoped.
- Define Individual, Business, and Enterprise plan identities without fabricated
  prices or quantities. Prices/allowances remain unconfigured and unavailable for
  customer purchase until approved and fully configured.
- Individual has one licensed owner, no invitations, and configured tenant/add-on
  allowances. Business supports configured included seats/tenants and paid add-ons.
  Enterprise is provisioned explicitly from an approved agreement/request.
- Store monetary amounts as integer minor units, currency explicitly (USD initially),
  annual prices separately from monthly prices, and Stripe amounts as immutable.
- Version global prices. Customer contracts reference their agreed version and
  overrides; changing a catalog version never silently changes existing charges.
- Preserve negotiated rates, price-lock expiry/renewal terms, promotions,
  complimentary grants, and scheduled return terms in pricing history.
- Do not build historical subscription import or legacy-grandfathering machinery.
  Contract versioning is still necessary for customers acquired after launch.

### Application-owned data

Use additive tables for:

- Plans, feature/allowance definitions, versioned interval-specific pricing,
  availability, and scheduled activation/retirement.
- Workspace billing accounts, subscriptions, contract versions, recurring
  base/seat/tenant items, and verified billing-period/payment state.
- Pricing overrides, discounts, promotions, price locks, Enterprise agreements,
  explicit complimentary authorizations, and change previews/approvals.
- Invitations and seat reservations; tenant allocation/usage records.
- Idempotent billing commands, provider synchronization outcomes, and append-only
  pricing/subscription audit records.
- Launch state/readiness evidence and restricted customer-preview sessions.

Use the integration-managed `stripe` schema for synchronized provider objects;
application code must not manufacture Stripe Products/Prices via SQL or write into
that managed schema. Application state and contract history live separately.

## 4. Billing operations and reconciliation

- Use the connected Stripe test integration, server-side SDK, managed synchronization,
  hosted Checkout, and Customer Portal where appropriate.
- Register raw-body verified webhooks before JSON parsing. Keep the webhook
  transport handler minimal; run application reconciliation outside it against
  verified synchronized/provider state.
- Browser Checkout returns never activate access.
- Use idempotency keys and durable operation records for customer creation,
  Checkout, subscription/item mutations, and retryable synchronization.
- Reconcile current authoritative subscription/invoice state rather than granting
  or revoking access blindly from event arrival order. Duplicate, delayed and
  out-of-order events must converge to the same result.
- A scheduled reconciliation job repairs missed webhook/application updates.
- Prevent concurrent checkouts from producing duplicate primary subscriptions.
- Reject trial settings and validate test mode before development billing writes.

### Confirmed changes only

Create a server-side, expiring preview tied to the workspace, contract version,
requested change, provider invoice preview, effective date, and acting user.
Display the current/proposed recurring totals, dollar/percentage difference,
discounts, proration, expected next invoice, timing, and required reason.

Applying a preview requires explicit confirmation, current authority, CSRF
protection and recent authentication for privileged changes. Revalidate stale
previews before performing any charge, refund, or subscription mutation.

Support immediate, next-renewal, and future-date changes using provider scheduling
where supported plus audited, retry-safe application coordination. Do not rely
on a browser timer or pretend an unsynchronized change has taken effect.

## 5. Entitlements and licensing policy

- Central server-side evaluator combines workspace status, membership/tenant
  permissions, verified subscription/payment state, contract features and limits,
  and explicitly authorized Enterprise/complimentary agreements.
- Unpaid users can access account information, subscription selection, Checkout,
  billing recovery, workspace switching and permitted support—not paid calculators.
- Only verified active, paid coverage or an explicit authorized agreement enables
  paid functionality. No trial, automatic complimentary grant, or unpaid grace.
- Proposed failed-renewal policy: retain only already-paid coverage through its
  verified end; block paid features when that coverage ends without renewal.
  Incomplete, unpaid, expired, or canceled-with-no-remaining-coverage states expose
  recovery rather than calculator access. Period-end cancellation retains paid
  coverage until the contracted end, not indefinitely.
- Seat accounting includes the owner, active members, and live pending invitation
  reservations. Reserve/accept/revoke/expire under database concurrency control.
- Individual cannot invite members or buy additional user seats.
- Tenant usage counts unique workspace connections, not repeated connections to
  the same tenant. Enforce additions server-side and reconcile paid quantities
  only after confirmed billing changes.
- Over-limit downgrades preserve all data and connections. Block additional usage,
  clearly show the mismatch, and provide a confirmed resolution workflow; do not
  automatically delete data or disconnect tenants.
- Invite acceptance requires a verified authenticated recipient, a single-use
  expiring token stored as a digest, and transactional seat/role/tenant checks.
  Never grant membership by email domain. Invited members need no private paid plan.

## 6. UI architecture

### Platform Administration → Billing

Overview; Pricing Management; Customer Subscriptions; Customer-Specific Pricing;
Enterprise Accounts; Pricing History; Billing Audit Logs; Launch Controls.

Add workspace Subscription & Pricing details and a user-to-workspace billing
selector when the selected user has several memberships. Show actual contracted
prices, never catalog prices in place of a customer's agreement.

Reports use real data. Label MRR/ARR as recurring contract metrics and distinguish
them from collected revenue, outstanding invoices and failed payments. Unsupported
or unavailable provider data must be explicit—not fabricated zeroes.

### Customer flow

Authentication → initial workspace creation/retrieval or accepted invitation →
workspace-specific subscription selection → test Checkout or Enterprise request →
server-verified entitlement → existing eight-step ServiceTitan onboarding →
calculator.

Keep billing selection outside the eight-step wizard. Checkout abandonment resumes
the existing workspace and pending operation. Existing invited members go to the
inviting workspace and are not forced to purchase Individual subscriptions.

Workspace Settings → Billing & Subscription shows contracted base/add-ons/discounts,
usage, renewal, invoices, payment methods, cancellation, and confirmed plan/quantity
changes. Only workspace owners or specifically authorized billing users can act.

## 7. Phased implementation order

1. **Architecture assessment:** this audit, ownership decision, endpoint permission
   inventory, schema design, and reversible rollout boundaries.
2. **Subscription database and entitlements:** additive tables, unconfigured plan
   definitions, workspace billing state, centralized policy, safe pre-launch gates,
   and owner-only development/customer-preview handling.
3. **Super Admin pricing management:** functional configuration of prices,
   allowances, add-ons, versions, overrides, agreements, promotions and complimentary
   authorizations. Keep customer Checkout unavailable until configuration is valid.
4. **Stripe test integration:** connect Stripe at this phase, install the SDK/sync
   dependencies, managed provider schema/webhooks, idempotency, reconciliation,
   and price synchronization. No live mutations.
5. **Subscription selection and Checkout:** hosted test subscriptions, verified
   activation, abandonment/recovery, Enterprise requests, and unchanged onboarding.
6. **Seat and ServiceTitan tenant licensing:** concurrency-safe allocations,
   confirmed add-on purchases, usage displays and over-limit handling.
7. **Business/Enterprise invitations:** delivery through a verified email channel,
   recipient verification, role/tenant assignments and secure workspace switching.
8. **Customer billing management:** portal, invoices, actual agreed pricing,
   confirmed upgrades/downgrades/cancellations, scheduled changes and recovery.
9. **End-to-end/security verification:** test purchases, add-ons, overrides, failed
   payments, duplicates/out-of-order events, cancellations, concurrency, invitations,
   workspace isolation, billing bypasses, owner preview, and unchanged calculations.
10. **Production preparation:** readiness evidence, approved configuration and
    explicit operator launch approval. Do not publish, enable live billing or
    activate production enforcement as part of ordinary implementation.

## 8. Safe database migration and rollback

1. Inventory existing constraints/relationships and record schema version.
2. Apply additive application tables, indexes, nullable associations and audit
   records first. Keep user, workspace, quote, tax and encrypted credential rows intact.
3. Introduce empty/unsubscribed billing associations and unconfigured plans—never
   fabricated historical subscriptions, price contracts, charges or free access.
4. Validate existing memberships and future active-workspace selection before
   replacing implicit request scoping. Preserve ownership and documented existing
   privileges; scope new memberships to their own workspace roles.
5. Change the unique owned-workspace constraint only if the owner explicitly chooses
   multiple separately billed owned workspaces. Never silently reassign ownership.
6. Configure Stripe-managed migrations independently of application tables.
7. Roll application behavior out behind server-controlled pre-launch/test gates.
   Owner access remains available; ordinary users do not get unlimited bypasses.
8. Roll back application behavior/configuration rather than dropping billing
   history or deleting customer data. Once external billing operations exist,
   reconcile and compensate explicitly—database rollback alone cannot undo charges.

## 9. Launch-readiness gates

Require evidence for authentication, workspace/tenant isolation, scoped roles,
configured approved prices/allowances, test Checkout and recovery, valid live
credentials, verified webhook reconciliation, entitlement enforcement, invitations,
seat/tenant concurrency checks, customer portal, negotiated pricing, Super Admin
exemption/preview, and production security checks.

Keep public launch closed until every required check passes and the owner explicitly
authorizes publication. Live billing and production entitlement enforcement require
explicit recorded approval as well; neither is activated by editing a plan, entering
credentials, connecting Stripe, or returning from Checkout.

## Open architecture decision

Resolved: a user may own multiple workspaces and join additional workspaces.
Every workspace has independent billing/subscription configuration, entitlements,
ServiceTitan connections, negotiated prices and permissions, all resolved against
the selected workspace. Existing ownership records remain unchanged.
