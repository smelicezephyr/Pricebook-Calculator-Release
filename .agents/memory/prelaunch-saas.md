---
name: Pre-launch SaaS boundaries
description: User-authorized commercialization scope and explicit launch/payment approval requirements.
---

Pricebook Calc has no production subscribers or paying customers. Treat billing
as a new commercialization build, not a migration of an
existing subscription business. Preserve development accounts, workspaces,
credentials, saved calculations, and other data.

**Why:** The user supplied a pre-launch clarification superseding the earlier
no-billing scope and the larger specification's existing-customer transition sections.

**How to apply:** Do not build legacy subscription imports, historical paid-contract
migrations, grandfathering, or customer transition machinery. Still preserve
versioned contracts and negotiated terms for future customers.

Build workspace-owned Individual, Business and Enterprise subscriptions with
Stripe in test mode first. All prices, included allowances, add-on rates,
negotiated pricing, promotions and authorized complimentary access are configured
through the Super Admin console; never invent prices or production quantities.
Build the pricing console before customer Checkout/public registration opens.

**Why:** The user requires configurable pricing and paid subscriptions from day
one, with no free trials, automatic complimentary accounts or ordinary-user bypass.

**How to apply:** Keep subscription selection separate from the existing
eight-step ServiceTitan wizard. Invited members use their inviting workspace's
subscription. The Super Admin is exempt, while customer-preview mode must enforce
normal customer restrictions.

A user may own multiple separately billed workspaces and be a member of additional
workspaces. Switching, entitlements, ServiceTitan connections, pricing overrides,
and permissions must all be scoped to the selected workspace, even with a shared owner.

**Why:** The user explicitly selected multiple owned workspaces and clarified that
subscriptions and billing configurations must be independent.

**How to apply:** Never share a subscription, contract, administrator permission,
settings record or tenant access merely because workspaces have the same owner.
Preserve ownership of existing workspaces when expanding the creation model.

Do not publish, activate live Stripe billing, or enable production subscription
enforcement without explicit owner approval after launch-readiness checks.

**Why:** The user explicitly withheld authorization for all three launch actions.

**How to apply:** Test mode and administrator configuration do not imply launch
approval. Require readiness for authentication, isolation, billing, invitations,
licensing, customer-specific pricing and production security before approval.

A controlled publishing retry is not commercial-launch approval. Keep registration,
Checkout, live billing and production enforcement disabled during deployment
verification. Do not change authentication, access policy, DNS, custom domains, or
the working sandbox webhook destination/tunnel as publishing workarounds.

**Why:** The owner explicitly separated controlled publishing from launching the
SaaS and required unresolved verification issues to be reported, not bypassed.

**How to apply:** Verify runtime health and authenticated acceptance separately.
Do not infer launch approval or provider-write permission from a successful build.
After a successful publish, do not republish unless a verified correction requires
deployment and the owner explicitly authorizes that publishing attempt.

Keep temporary sandbox pricing and Stripe identifiers separate from live
commercial pricing; test fixtures must not become production prices automatically.
Present exact proposed prices and obtain explicit approval before creating
sandbox pricing objects or performing external test transactions.

**Why:** The user requires sandbox acceptance before launch, with separate
approval for pricing and external test operations.

**How to apply:** Task/plan acceptance alone is not provider-write authorization.
Use the real Super Admin controls and authorized development users without
opening public registration. Prove Stripe-originated signed webhook delivery;
locally signed or mocked events are not delivery evidence.

Sandbox acceptance fixtures must be clearly identified, isolated from existing
application data, and retained for the owner's review. Temporary sandbox prices
are not approved production pricing. Enterprise entitlement-only access must be
authorized by a real Super Admin, not by promoting or impersonating a fixture.

**Why:** The owner explicitly required these boundaries when approving sandbox
pricing and transactions.

**How to apply:** Request separate approval before fixture cleanup or increasing
approved resource limits. Report Checkout results, provider-delivered events,
entitlement synchronization, failure recovery, and signed-in UI evidence
separately; keep blocked and untested cases visible.
