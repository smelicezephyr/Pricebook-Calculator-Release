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
Hide the identity display and copy control once that account has active Super
Administrator access, as the user requested after bootstrap activation.

Platform troubleshooting defaults to metadata. Customer-content access must be
an explicit, reasoned, expiring, identity/session/workspace-bound support action,
with a visible indicator and audit trail; never invisible impersonation.

**Why:** The user requires support without routine access to private customer data.

**How to apply:** Keep ordinary workspace request scoping unchanged in support
mode. Expose only necessary content through the dedicated audited support path,
never credentials, tokens, or payroll details. Suspend access without deleting data.
Preserve users, saved calculations, ServiceTitan connections, and pricing formulas.
Do not introduce billing.
