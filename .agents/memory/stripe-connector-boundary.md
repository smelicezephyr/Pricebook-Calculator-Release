---
name: Stripe connector authentication boundary
description: Secure proxy transport, explicit environment selection, and Managed Payments compatibility.
---

Sandbox resource approvals must be based on the existing catalog synchronizer's
full version materialization, not the number of monetary fields being changed.

**Why:** A base-price-only change still materializes unchanged components and
both intervals. A proposal counting only the two changed base prices understated
the provider resources required and had to be corrected before any mutation.

**How to apply:** Inspect the current synchronization and idempotency scope before
quoting resource increases. Request the complete required increase explicitly;
never treat a smaller price-only approval as authorization for extra products
or use resource approval as a reason to replace the billing architecture.

Use the existing generic Stripe connector without extracting its credentials or
asking for a redundant API key. The managed synchronization library's public
Stripe client can use a custom SDK HTTP transport backed by the connector proxy.
Replace that client before any library network operation.

A Stripe MCP connection is for Agent tools and does not satisfy an application's
`ReplitConnectors` API connection. A remixed app may need the Stripe connector
reconnected separately under Project Integrations → Connectors.

**Why:** The user connected Stripe MCP in a remixed project, but the app's
development runtime still reported that its Stripe connector was unavailable.
Replit documents these as separate connection paths.

**How to apply:** When an app expects `ReplitConnectors` and logs a missing
development Stripe connection, verify the Stripe API connector itself; a ready
Stripe MCP row is not enough.

An account-wide Integrations screenshot showing an active Project Stripe
connector does not prove that the current remix can discover it.

**Why:** An active Project connector appeared in the user's dashboard while an
unfiltered SDK inventory in the remix exposed only GitHub; restarting the actual
app still failed Stripe discovery.

**How to apply:** After a filtered lookup fails, inspect safe metadata from an
unfiltered inventory and restart the app once. If Stripe remains absent, verify
the connected-app link targets this exact remix rather than repeating the same
lookup or changing the Stripe transport. Recheck the integration catalog after
UI changes; when the API route becomes available, use its authorization card
rather than the MCP route. Never infer a plan restriction from an empty
inventory alone.

Treat sandbox connectivity and synchronization readiness as separate checks.
Do not clear existing billing data automatically when a newly connected sandbox
cannot resolve old object references.
Claiming or reconnecting the sandbox does not reconcile a different sandbox's
object IDs already cached in the remixed database.

**Why:** After the remixed app's development connector passed a real test-mode
balance request, backfill still failed while fetching payment methods for a
customer absent from the new sandbox.

**How to apply:** Report the connection as verified but keep Checkout gated until
sync is ready. Investigate reference ownership before any cleanup; preserving
billing history matters more than forcing initialization to report success.

For an explicitly authorized offline development reset, use the sync library's
account-data cleanup API and keep library cleanup plus application-reference
cleanup on one dedicated PostgreSQL connection.

**Why:** The installed library issues transaction statements through a
pool-backed query method. Pool-level transaction statements alone do not
guarantee that all steps use the same database session.

**How to apply:** Require Stripe to be disconnected and launch switches closed;
bind library queries to a dedicated client for the reset transaction. Never
use provider credentials or clear unrelated workspace/application data.

**Why:** The legacy native connection endpoint did not expose a server key, but
the public client injection supports migrations, managed webhook setup and
backfill through the authenticated proxy. Treating the missing native key as a
broken Stripe connection led to unnecessary secret requests.

**How to apply:** Do not reconnect a working integration or request another key
without proving it is necessary. Keep signing-secret handling inside the managed
library. Its internal nonsecret account/transport label is not an API credential.

Always select the development connection explicitly and pass its connection ID
on every proxy request. Verify test mode before every provider write.

**Why:** An unqualified runtime proxy call selected the production connection,
even though the interactive connected-data call selected the test connection.
Development process mode alone does not determine connector routing.

**How to apply:** Fail closed when no development connection exists; never fall
back to the production connection. Never log connector credentials.

Respect the connected account's enabled Managed Payments requirements rather
than silently disabling that feature.

**Why:** Legacy API-version assumptions and missing SaaS tax classification
blocked real Checkout despite a healthy test connection. API shape changes also
move subscription periods to items and invoice subscription links to parents.

**How to apply:** Verify provider compatibility and modern invoice funding shapes
before claiming payment acceptance. Classify this business SaaS using the
provider's tax-code catalog; keep SaaS billing tax separate from ServiceTitan
and TaxJar settings.

Do not infer that Private preview is enabled from an HTTP 307 alone. An
Agent-originated request reaching the webhook does not prove that Stripe's
external delivery follows the same network path.

**Why:** Actual Stripe deliveries returned 307 while direct diagnostic requests
returned the application's unsigned-request rejection with no Location header.
The user explicitly required evidence rather than a preview-privacy assumption.

**How to apply:** Inspect the failing response's redirect destination and
distinguish application arrival from upstream rejection. Never disable security
controls, open registration, publish, or change domains as a speculative fix.

For an owner-approved temporary webhook tunnel, preserve the managed endpoint
record and signing secret; change only its provider delivery URL.

**Why:** The managed library's find-or-create routine deletes managed endpoints
whose stored URLs differ from its requested URL. Giving it an ephemeral tunnel
URL would unnecessarily recreate the endpoint and rotate its signing secret.

**How to apply:** Keep the original managed lookup URL, apply a development-only
delivery override afterward, and retain signature verification. Use a loopback
gateway that exposes only the exact webhook POST path, never the application.
Quick-tunnel hostnames change on restart; reverify configuration before retries.

Do not restart or remove the working temporary webhook tunnel until billing
acceptance testing is complete.

**Why:** The user explicitly required preserving the established external
delivery path while finishing the remaining sandbox tests.

**How to apply:** Restart only the application when code changes require it;
leave the tunnel workflow and hostname alone during acceptance.

Pace connector requests across SDK instances in each process; bounded backfill
retries alone do not resolve synchronization-library read fan-out.

**Why:** Customer payment-method reads exceeded the project connector's RPS
limit repeatedly, leaving webhook receipts accepted but fulfillment paused
because startup synchronization never became ready.

**How to apply:** Keep request pacing at the existing connector transport
boundary and distinguish signed delivery from reconciler readiness. Never
replace the connector or bypass signature checks to avoid throttling.
