---
name: Stripe paid coverage semantics
description: Paid proration funding and unchanged-price item replacement behavior.
---

Paid coverage follows purchased prices, quantities, and service intervals—not
subscription-item identity alone.

**Why:** Stripe can recreate identical-priced items without charging or creating
a new invoice. Earlier paid invoice lines then reference old item IDs while still
funding the current unchanged contract. Mid-period replacement items also retain
the earlier billing-period start despite being funded by a shorter proration.

**How to apply:** Preserve paid-status, subscription, price, quantity and
service-period checks. Do not require a new charge for an unchanged funded
contract. Never count a quote, return URL, unpaid invoice, or negative credit
line alone as new paid funding. Explicitly compare preview versus actual invoice
amounts in acceptance; observing quantities and access is not invoice acceptance.
