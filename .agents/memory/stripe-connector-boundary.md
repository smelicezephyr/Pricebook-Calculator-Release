---
name: Stripe connector authentication boundary
description: Distinguishes the generic Stripe API proxy from direct authentication required by the managed synchronization library.
---

The connected generic Stripe API integration supports authenticated proxy calls.
That does not guarantee the legacy native Stripe connection template can obtain
a server key. Do not repeatedly reconnect a working API integration or extract
its private credentials.

**Why:** A read-only balance call through the connected proxy succeeded in test
mode, while the native connection endpoint did not provide the server credential
required by stripe-replit-sync. Its supported configuration requires direct
Stripe authentication, not a connector proxy token.

**How to apply:** Use the authorized secure Secrets flow for a direct test server
key when required. Never print credentials or copy them out of connector objects.
Reject live credentials during this pre-launch build. Before provider writes,
verify direct SDK credentials belong to the same connected Stripe account and
remain in test mode. A connected status alone is not completed billing setup.
