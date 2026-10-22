---
name: Private workspace ownership
description: User-confirmed authentication, ownership, and billing boundaries for Pricebook Calc.
---

Keep the existing Replit-managed Clerk authentication. Clerk manages identity only; Pricebook Calc owns workspace membership, permissions, tenant access, and onboarding.

**Why:** The user clarified that removing Clerk from account onboarding does not mean replacing its underlying authentication infrastructure. Existing authenticated accounts must remain intact.

**How to apply:** New authenticated users enter the custom Pricebook Calc onboarding wizard and receive a private workspace, never access to another customer's existing tenants. Do not request custom Google OAuth credentials or introduce SaaS billing.

Treat ServiceTitan scope acknowledgement as user confirmation that they reviewed a checklist, not as a technical permission check. A successful connection test currently proves OAuth and Categories (Read) access only; do not report every listed scope as verified.

**Why:** ServiceTitan permissions are granular, and the current test only probes authentication plus reading categories. The supplied checklist includes scopes not exercised by that test.

**How to apply:** Keep the complete requested scopes available to copy, identify restricted Opportunities access, and state the limits of what was actually tested.

The user confirmed this is a fresh workspace with no previous user or quote data to migrate.

**Why:** This permits new accounts to start with isolated workspace data instead of inferring ownership of unassigned legacy tenants.

**How to apply:** Never automatically assign unowned legacy tenants based on an email match. Revisit migration needs if a different existing deployment is introduced.
