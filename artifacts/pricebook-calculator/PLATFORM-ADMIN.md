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
   assignments or restore a subsequently revoked role.

Development and production have separate Clerk identities. Configure each target
environment explicitly; never infer production ownership from a development ID.
Do not use an email, domain, registration order, or workspace administrator role.

## Sensitive operations

Ownership transfers, suspension/reactivation, credential replacement, platform
settings, and support activation require a Clerk verification within ten minutes.
If session verification-age claims are unavailable, the server fails closed:
reauthenticate using Clerk before retrying. Ownership transfers require an active
existing account that does not own another workspace (the existing data model's
one-owner-workspace constraint). Existing data is neither merged nor deleted.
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
It never resets the one-time bootstrap marker. No public elevation or role-edit
endpoint exists. Restoring a revoked role requires a separately reviewed operator
procedure; changing a workspace role cannot do it.

## Metrics and diagnostics

Active users means application access enabled, not currently online. Connection
health is the last recorded test, not a real-time guarantee. Historical connection
success is not invented: untested connections are explicitly unknown. Tests prove
OAuth plus Categories Read only. Draft connection and tax statuses support
onboarding troubleshooting. Provider secrets, raw upstream errors, payroll values,
session tokens, and credential-bearing response bodies are not shown or audited.
