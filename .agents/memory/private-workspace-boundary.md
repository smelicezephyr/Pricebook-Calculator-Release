---
name: Private workspace ownership
description: User-confirmed authentication, ownership, and billing boundaries for Pricebook Calc.
---

Keep the existing Replit-managed Clerk authentication. Clerk manages identity only; Pricebook Calc owns workspace membership, permissions, tenant access, and onboarding.

**Why:** The user clarified that removing Clerk from account onboarding does not mean replacing its underlying authentication infrastructure. Existing authenticated accounts must remain intact.

**How to apply:** New authenticated users receive a private workspace, never access to another customer's existing tenants. Keep the custom onboarding wizard; add the separately authorized SaaS subscription selection before it. Do not request custom Google OAuth credentials.

Treat ServiceTitan scope acknowledgement as user confirmation that they reviewed a checklist, not as a technical permission check. A successful connection test currently proves OAuth and Categories (Read) access only; do not report every listed scope as verified.

**Why:** ServiceTitan permissions are granular, and the current test only probes authentication plus reading categories. The supplied checklist includes scopes not exercised by that test.

**How to apply:** Keep the complete requested scopes available to copy, identify restricted Opportunities access, and state the limits of what was actually tested.

API Permissions must precede Application Credentials and Number of Tenants in
the eight-step wizard. Users configure scopes in ServiceTitan before generating
the Application Key, not after entering tenant credentials.

**Why:** The user explicitly corrected this ServiceTitan setup dependency and
asked to preserve saved onboarding data, all eight steps, existing scopes,
authentication, and workspace ownership.

**How to apply:** Preserve that dependency in navigation, persisted resume state,
and server-side prerequisite checks. Returning to permissions must never erase
previously entered credentials or tenant configuration.

Payroll Read scopes are required business permissions; never introduce payroll Write scopes. Use the highest active technician hourly rate separately for each authorized tenant, preserving the existing labor pricing formula.

**Why:** The user explicitly requires payroll compensation as the hourly labor baseline, and considers it sensitive.

**How to apply:** Persist only the tenant-specific highest rate needed for calculations. Do not log compensation, save technician identities, or share a workspace-global wage between tenants. Do not claim a highest rate when some required technician rates could not be retrieved.

The user confirmed this is a fresh workspace with no previous user or quote data to migrate.

**Why:** This permits new accounts to start with isolated workspace data instead of inferring ownership of unassigned legacy tenants.

**How to apply:** Never automatically assign unowned legacy tenants based on an email match. Revisit migration needs if a different existing deployment is introduced.
