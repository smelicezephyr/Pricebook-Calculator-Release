---
name: Platform administration boundaries
description: User-required privilege bootstrap, support access, and preservation rules for the platform console.
---

Platform `super_admin` is independent of workspace roles and subscriptions.
Never infer it from registration order, workspace administration, email, or domain.
Initial privilege assignment requires an explicitly configured, authenticated
stable Clerk user ID; a consumed bootstrap must not restore revoked privileges.

**Why:** The application owner explicitly prohibited privilege assignment to
unverified accounts and asked to preserve existing workspace administrator rights.

**How to apply:** Keep identity configuration environment-specific. Do not guess
which signed-in or database account belongs to the application owner. When the
identity has not been explicitly configured, finish independent implementation
but report owner-access activation as pending.

Administrator bootstrap must not depend on completing customer tenant onboarding.

**Why:** The application owner was blocked at workspace setup and could not find
the provider identity needed to activate platform access.

**How to apply:** Keep the signed-in user's own stable identity accessible before
ServiceTitan setup, without exposing other identities or granting privileges.
Hide the identity display and copy control for all users once the initial
platform administrator has been activated.

There is one initial platform administrator: the verified bootstrap account.
Only that original platform owner may explicitly grant or revoke additional
Platform Administrator access later; delegated administrators may not grant peers.

**Why:** The user clarified, "there should only be one platform administrator that
I can grant that level of access to later if I needed others."

**How to apply:** Treat bootstrap as consumed platform-wide, not once per provider
identity. Configuration changes must never seed a second administrator. Require
owner-only, confirmed, recently authenticated and audited grants to existing
verified identities. Keep workspace roles separate and protect the original owner.

Platform troubleshooting defaults to metadata. Customer-content access must be
an explicit, reasoned, expiring, identity/session/workspace-bound support action,
with a visible indicator and audit trail; never invisible impersonation.

**Why:** The user requires support without routine access to private customer data.

**How to apply:** Keep ordinary workspace request scoping unchanged in support
mode. Expose only necessary content through the dedicated audited support path,
never credentials, tokens, or payroll details. Suspend access without deleting data.
Preserve users, saved calculations, ServiceTitan connections, and pricing formulas.
Authorized SaaS commercialization may extend billing controls, but platform
administrator access must remain independent of payment or subscription status.
