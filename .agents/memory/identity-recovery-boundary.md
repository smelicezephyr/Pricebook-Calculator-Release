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
