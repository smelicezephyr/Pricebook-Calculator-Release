# Permanent Stripe webhook destination — planning only

No publication, production configuration, live Stripe operation, domain change,
or tunnel replacement is authorized by this document.

## Unresolved development redirect

Stripe's original preview deliveries returned HTTP 307. Application/local and
Agent-originated HTTPS probes returned the webhook's normal HTTP 400 with no
Location header. The route runs before authentication and application routing,
and has no redirect implementation. The failing external response's Location
header was not obtainable through the Events API. Its destination and the exact
upstream cause remain unknown; Private preview is not a confirmed explanation.

The authorized webhook-only quick tunnel delivered actual signed events with
HTTP 200. Keep it running unchanged until acceptance testing finishes. It is
temporary, has no uptime guarantee, and is not a production webhook solution.

## Requirements before a future authorized deployment

1. Owner approval for publication and a separate live-billing rollout. Test
   pricing is not approved production pricing.
2. A stable HTTPS destination obtained from the actual published deployment,
   not constructed from a development domain or inferred from an old app.
   Confirm direct POST returns without HTTP-to-HTTPS, login, trailing-slash,
   host-canonicalization, or other redirects.
3. Stripe must reach the webhook without an interactive user session. A private
   deployment's external-access-token option must be evaluated for compatibility
   with Stripe's delivery mechanism before choosing it; the presence of that
   platform feature alone does not prove Stripe can supply the required token.
4. Expose only the webhook delivery path anonymously at the network layer, with
   raw-body Stripe signature verification as the request-authentication boundary.
   Keep calculator/API access behind application identity, workspace permission,
   and subscription checks. Network reachability is not public registration.
5. Preserve environment/account separation. Sandbox destinations use test
   signing secrets and test accounts; production needs a separately reviewed
   connector and approved live catalog. Current code deliberately rejects live
   Stripe activation. Never turn that guard off as a deployment workaround.
6. Keep managed signing-secret lifecycle inside the synchronization library;
   do not extract secrets or reuse a tunnel secret/configuration in production.
7. Verify real signed delivery, queued idempotent receipts, replay behavior,
   retry handling, invoice funding, and tenant isolation against the chosen
   destination. A successful GET health check or paid return URL is insufficient.
8. Add monitoring for provider delivery failures, queue age, reconciliation
   errors, connector throttling and initialization failures. Document replay
   recovery without duplicate subscriptions or manual entitlement grants.
9. Only after direct signed deliveries succeed should the temporary tunnel be
   retired, with explicit approval for the final destination change.

## Platform references consulted

- https://docs.replit.com/features/publishing/custom-domains
- https://docs.replit.com/features/deployment-customization/external-access-tokens
- https://docs.replit.com/features/publishing/private-deployments
- https://docs.replit.com/core-concepts/project-editor/app-setup/secrets
