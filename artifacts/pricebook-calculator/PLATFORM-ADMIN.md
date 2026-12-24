# Platform administration

## Authorization and migration

Clerk remains the identity provider. The application database stores the separate
`platform_role` (`none` or `super_admin`). Existing workspace roles and memberships
are unchanged. Added columns default to active access and no platform privileges;
no existing administrator is automatically promoted. Schema changes are additive.
No billing or subscription checks apply to platform administration.

## Assign the initial administrator

1. Sign in to the app with the existing account you own.
2. Visit `/platform-admin`. Without platform access this shows your **own stable
   Clerk user ID**, not other accounts. Alternatively, open the browser Network
   panel and inspect your authenticated `GET /api/auth/me` response's `clerkUserId`.
   Do not copy cookies, bearer tokens, or other session data.
3. Explicitly configure `PLATFORM_BOOTSTRAP_CLERK_USER_ID` to that exact `user_...`
   value in the target environment's server configuration.
4. Restart the app and sign in to that same account. A verified Clerk request
   matching both the configured identity and its existing application record
   consumes a one-time bootstrap grant and creates an audit entry.
5. Visit `/platform-admin` and verify access. Remove the bootstrap configuration
   after assignment. The persistent grant marker ensures reruns do not duplicate
   assignments or restore a subsequently revoked role. Bootstrap is consumed
   platform-wide: changing the configured identity cannot create another administrator.

## Additional administrators

The single verified bootstrap recipient is the original platform owner. Only
that account can grant or revoke additional Platform Administrators using
Platform Administration → Users → open an account → Platform Administrator access.
Each change requires a recent sign-in, reason, typed account-ID confirmation, and
a session-bound CSRF token. Grants use the account's stored stable Clerk ID and
verify the provider account still exists with a verified primary email. Workspace
roles, emails, email domains, and registration order never confer platform access.
Delegated administrators cannot grant/revoke other administrators or alter the
original owner's platform role. Revocation ends that administrator's support
sessions but preserves their workspace membership and data.

The original owner's bootstrap is the only automatic initial assignment. The
bootstrap identity display disappears for all users after bootstrap is consumed.

Development and production have separate Clerk identities. Configure each target
environment explicitly; never infer production ownership from a development ID.
Do not use an email, domain, registration order, or workspace administrator role.

## Sensitive operations

Ownership transfers, suspension/reactivation, credential replacement, platform
settings, and support activation require a Clerk verification within ten minutes.
If session verification-age claims are unavailable, the server fails closed:
reauthenticate using Clerk before retrying. Ownership transfers require an active
existing account. An account may own multiple workspaces, each independently
billed; transfers do not merge settings, ServiceTitan connections, subscriptions
or pricing agreements. Existing data is neither merged nor deleted.
All mutation requests require a session-bound CSRF token and same-origin request.
Application-key replacement applies to the workspace's shared application key,
not just the selected ServiceTitan tenant; it invalidates all peer connection and
pay-rate caches. Client-secret replacement affects only the selected tenant.

## Support access

Platform metadata reads never change workspace membership or impersonate a user.
Explicit support sessions require a reason, are read-only, expire after 15 minutes
by default (configurable 1–30), and are bound to the administrator's browser session,
identity, and target workspace. The dedicated support-content endpoint currently
exposes saved quote summaries only, never payroll records or stored credentials.
Every content read and explicit start/end is audited. Ordinary workspace API
requests continue to use the administrator's own workspace, not the support target.
Suspended workspaces cannot enter support mode.

## Revoke access

An authorized server operator can run in the target environment:

    pnpm exec tsx script/revoke-platform-admin.ts user_EXACT_ID

This revokes platform access, ends support sessions, and records an audit entry.
It never resets the one-time bootstrap marker. No public elevation endpoint exists.
Only the original platform owner can use the protected role-management endpoint;
changing a workspace role cannot grant platform access. Operator-level recovery of
the original owner requires a separately reviewed server procedure.

## Metrics and diagnostics

Active users means application access enabled, not currently online. Connection
health is the last recorded test, not a real-time guarantee. Historical connection
success is not invented: untested connections are explicitly unknown. Tests prove
OAuth plus Categories Read only. Draft connection and tax statuses support
onboarding troubleshooting. Provider secrets, raw upstream errors, payroll values,
session tokens, and credential-bearing response bodies are not shown or audited.

## Privacy, Consent & Gate B Lifecycle Architecture

- **Gate A Prospect Privacy Controls:** Marketing consent withdrawal and sensitive privacy request fulfillment actions (`PATCH /api/platform-admin/inquiries/:id/privacy-requests/:requestId`, `POST /api/platform-admin/inquiries/:id/withdraw-marketing-consent`) require canonical Platform Owner authorization, CSRF protection, and fresh sign-in (`requireRecentSignIn`). Original consent timestamps and disclosure versions are preserved; duplicate public submissions never silently restore withdrawn marketing consent; Marketing-Safe CSV exports unconditionally exclude withdrawn contacts.
- **Database changes:** numbered SQL migrations only; see [`docs/database-change-policy.md`](docs/database-change-policy.md).
- **Migration 0013 and rollback rules:** [`docs/migration-0013-runbook.md`](docs/migration-0013-runbook.md). Publishing does not copy triggers; apply the migration explicitly. Inquiry withdrawal is recorded explicitly and is never inferred from a lost opportunity.
- **Consent lifecycle and restore recovery (migration 0014):** [`docs/migration-0014-runbook.md`](docs/migration-0014-runbook.md). After any database restore, reconcile with your retained recovery file before a Marketing-Safe export.
- **Migrations 0013 and 0014 are applied to production** (owner-confirmed, 2026-12-24) and the locked build is published. Do not rerun them.
- **Production marketing export is locked** in code. See [`docs/production-privacy-release-runbook.md`](docs/production-privacy-release-runbook.md); do not roll production back to a build without the lock.
- **Gate B ServiceTitan Tenant Lifecycle ADR:** [`docs/adr-servicetitan-tenant-lifecycle-gate-b.md`](docs/adr-servicetitan-tenant-lifecycle-gate-b.md) and [`docs/gate-b-backlog.md`](docs/gate-b-backlog.md) record the owner-approved Gate B tenant disconnection, cross-instance API cessation, and selective data removal architecture.
- **Proposed Future Prospect Anonymization:** [`docs/prospect-erasure-architecture.md`](docs/prospect-erasure-architecture.md) documents the proposed selective anonymization procedure (not yet executed). Provisional retention schedules live in `shared/retentionPolicy.ts` with automated enforcement disabled (`enforcementEnabled: false`).
