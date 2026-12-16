---
name: Identity recovery boundary
description: Copied account bindings are not proof of identity in a remixed managed Clerk tenant.
---

Matching application identity bindings across development and production databases
do not establish that those identities exist in either current Clerk tenant.
Validate provider existence in the correct environment before describing a link
as a valid development or production identity.

**Why:** A copied binding was identical in both databases, but a read-only lookup
in the current development Clerk tenant returned not-found. Remixed or historical
account data must not be mistaken for verified current provider identities.

**How to apply:** Keep app roles, ownership and memberships intact during diagnosis.
Do not repair by email-only merging, clearing links, promoting a replacement user,
or impersonation. Recovery needs independently verified ownership, an explicitly
identified target production identity, and separate approval for any data/code
change or publishing attempt. A development lookup cannot validate production.

Production issuer verification must account for Replit-managed Clerk's Frontend
API proxy. Public OIDC discovery advertised the application `/api/__clerk` URL as
issuer, not the `clerk.<domain>` hostname decoded from its live publishable key.

**Why:** Treating the decoded publishable-key hostname as the only permissible
issuer rejected the managed production proxy. Public discovery establishes
advertised configuration, not the claims of a particular authenticated request.

**How to apply:** Preserve SDK-verified authentication, exact instance binding,
the configured expected issuer including its path, and independent Google subject
verification. Never infer a user's actual session claims from public discovery;
use sanitized runtime reason codes when that evidence is unavailable.
