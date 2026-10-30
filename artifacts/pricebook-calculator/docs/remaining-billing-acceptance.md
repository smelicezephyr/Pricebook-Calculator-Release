# Remaining SaaS billing acceptance — 2026-10-30

**Result: PARTIAL / NOT ACCEPTED FOR LAUNCH.**

This is an evidence-based continuation of the earlier interim report, not a
claim that all SaaS behavior passed. The companion HTML contains the complete
test matrix, current Stripe object IDs, invoice amounts, workspace outcomes and
the signed receipt ledger. `remaining-billing-evidence.json` is a redacted
machine-readable snapshot. No credentials, fixture emails or session URLs are
included.

## Verified integration results

| Test | Actual provider evidence | Application result | Outcome |
|---|---|---|---|
| Original Individual monthly hosted Checkout | `cs_test_a147bP2bJvtoCLNWkHB2ezVO4ih4jpK69xCAr6kSdWt1XLS9b1rQLUshF0`, $12 paid | Workspace75 activated through actual signed event; subsequently used for approved Business plan-change tests | PASS — historical real payment |
| Monthly renewal / failed payment / recovery | `sub_1UW0QD8FS570URztXtgzKgzu`; renewal invoice `in_1UWDA78FS570URztTyBvsC50`, $24 paid | Workspace85 changed to past_due with access=false, then active with access=true | PASS — actual provider operations and signed synchronization |
| Annual renewal / failed payment / recovery | `sub_1UWD3b8FS570URztnBFMV1j3`; invoice `in_1UWD3n8FS570URzt0VGBX9wD`, $240 before tax | Workspace86 changed to past_due with access=false, then active with access=true; paid through2028-10-30 | PASS — actual provider operations and signed synchronization |
| Cancellation at paid-period end | Existing paid workspace75 subscription, provider cancellation flag=true | Signed synchronization retained paid access | PASS |
| Cancellation reversal | Same subscription, provider cancellation flag=false | Signed synchronization restored renewal, retained paid access | PASS |
| Customer Portal creation | Existing restricted Portal configuration and correct fixture customer | New Portal session created; no session URL exposed in report | PASS — backend creation only |
| Invoice history | Actual Stripe invoice retrieval for each existing fixture customer | Invoice IDs, status and amount due/paid exported in JSON/HTML | PASS — provider data retrieval; UI blocked |
| Independent owned workspace billing | Workspaces75,85,86 retain distinct customers/subscriptions under the same owner | All have independently verified coverage; unpaid83 and Enterprise draft84 still inaccessible | PASS — backend; signed-in data-isolation journey not reverified |
| Signed webhook deliveries |120 customer-linked receipts retained and processed; zero receipt errors | Normal reconciler, no fabricated events or manual entitlement grants | PASS |

Renewal invoices were generated and finalized by Stripe (observed status=open
before explicit payment handling). Successful recovery payments were explicitly
initiated with the approved successful test method. This does **not** prove a
fully unattended successful renewal or automatic dunning recovery.

## Failed or blocked acceptance cases

| Test | Result | Explanation |
|---|---|---|
| Seven remaining hosted Checkout payments | BLOCKED | All seven original unpaid sessions expired. The earlier browser tester rejected continuation because its connector authority changed. No fresh tester, authentication bypass, or simulated hosted payment was substituted. |
| Replacement Checkout sessions | NOT CREATED | Owner approved increasing only the cumulative cap from12 to15. Existing8 sessions remain retained. Replacements were not consumed merely to expire again without an interactive payment flow. |
| Repeated no-op change invoice preview | FIXED / PASS — ACTUAL SERVICE TEST | Historical review quoted3100 cents while the returned latest paid invoice remained1866 cents. The corrected path quotes0 cents and skips the provider update; actual item IDs and latest invoice remained unchanged. Historical failed attempt is retained separately. |
| Standard upgrade/downgrade/frequency matrix | PASS — BACKEND | Seven actual changes passed: add/remove allowances, Business→Individual, Individual→Business, Business monthly→annual→monthly, and restoration to Individual monthly. Recurring amounts, actual invoice amounts and signed-webhook entitlements matched. This is not signed-in UI acceptance or negotiated-pricing acceptance. |
| Negotiated monthly/annual actual invoices | BLOCKED | Existing negotiated Checkout remains unpaid. Service/catalog rates resolve2200 monthly and22000 annually with one extra seat/tenant, while standard Business remains3100 monthly for the same quantities. These are not paid negotiated invoice results. |
| Later global-price changes leave negotiated subscription unchanged | BLOCKED | No active negotiated subscription exists. No extra approved price versions, products or prices were invented to simulate this proof. |
| Actual authorized Super Admin Enterprise provisioning | BLOCKED | Requires the real authorized Super Admin's interactive sign-in. No user was promoted or impersonated. Draft84 remains inaccessible. Earlier owner GET denial403 is retained historical evidence, not proof of a successful/denied authorization POST. |
| Enterprise activated seat/tenant boundaries | BLOCKED | Requires authorized provisioning first; draft values are not an activated Enterprise test. |
| Business invitations | FAIL — MISSING FEATURE | No implemented invitation route/UI was found. Seeded members and a canInvite flag are not invitation functionality. |
| Signed-in selection/dashboard/Portal/payment-method update, seat/tenant boundaries and cross-workspace data isolation | BLOCKED FOR NEW UI PASS | Earlier owner login/switching/unpaid restriction evidence remains historical only. Current browser continuation is unavailable; no new authenticated UI pass is claimed. |
| Future subscription expiration | BLOCKED | Stripe test clocks do not advance application wall time. No database timestamp manipulation, mock application clock, or synthetic event was used to claim expiry acceptance. |

## Focused fixes verified during this continuation

1. **Paid proration funding:** replacement items retain an earlier billing-period
   start even when funded from a mid-period proration. Coverage now recognizes
   matching paid prices/quantities/service intervals, including unchanged-price
   item recreation that produces no new invoice. Unpaid invoices, wrong prices,
   insufficient quantities, negative credit lines alone, and uncovered intervals
   remain rejected. Actual signed cancellation/reversal events subsequently
   reconciled workspace75 to paid access using its existing real invoices.
2. **Connector throttling:** concurrent synchronization reads exceeded the
   project's10-RPS connector limit, leaving startup synchronization unavailable
   even though signed requests were accepted. Process-wide request pacing and
   bounded incremental-backfill retries corrected readiness without replacing
   the managed connector or adding credentials.

The no-op invoice-preview discrepancy was corrected and verified against the
existing real subscription without a new charge or invoice. No authentication, workspace
permission, signature-verification, or production billing guard was weakened.

### Verified standard subscription changes

All seven successful records are included with invoice IDs in the HTML/JSON.
The annual switch's reviewed and actual amount due was **20956 cents ($209.56)**.
The other six reviewed and actual amounts due were **zero**, using genuine Stripe
proration/customer credits. Their recurring contract rates were independently
checked at1200,2400,3100 or24000 cents as appropriate. Zero current invoice due
is not a zero-priced subscription or a free Enterprise grant.

Workspace75 was restored to **Individual monthly / active / access=true**,
one included seat and tenant, no add-ons, renewal restored. Its current paid
through timestamp is **2026-11-30T10:47:55Z**. The prior failed attempt remains
in the evidence as an unaccepted historical record, not a current pass.

## Retained inventory and limits

| Resource | Actual | Approved maximum |
|---|---:|---:|
| Test identities |4|4|
| Test workspaces |12|13|
| Products |8|8|
| Prices |16|16|
| Customers |10|11|
| Subscriptions |3|14|
| Cumulative Checkout sessions, including expired |8|15|
| Test clocks |2|2|

Only the Checkout cap was raised, with explicit approval. Clock-owned customers
and subscriptions are included; unfiltered Stripe lists can omit them.
All fixtures are retained. Original unrelated application data was not deleted.

## Final validation

- TypeScript: **PASS**, including the reporting/cancellation scripts.
- Backend regression suite: **33 passed, zero failed**.
- Production build: **PASS**; existing large-bundle advisory only.
- Application startup/backfill completed after pacing correction.
- Temporary tunnel stayed running with its original hostname throughout.
- No additional browser run succeeded; this is stated as a blocker, not omitted.

## Security and permanent destination

The final database snapshot confirms all four launch flags remain false:
public registration, general customer Checkout, live billing and production
enforcement. Authorized fixture-only Checkout exceptions are unchanged.
No live Stripe account was used. No app was published and no custom domain was
changed. The tunnel still exposes only the webhook POST path.

The original external HTTP307 and its unknown Location destination are documented
separately in `permanent-webhook-requirements.md`. Private preview is not a proven
cause. That document lists requirements for a future approved stable destination,
without deploying or replacing this working tunnel.

## Remaining launch blockers

1. Complete seven real hosted payments and the negotiated/global-price-isolation
   matrix using a working interactive browser flow within the15-session cap.
2. Implement Business invitations with user-seat enforcement.
3. Complete real Super Admin Enterprise provisioning and authenticated owner/
   administrator/Portal/capacity/isolation acceptance without weakening identity.
4. Verify future expiration and unattended renewal behavior appropriately.
5. Obtain explicit approval for permanent deployment, production pricing and any
   live-billing rollout. None is implied by this test report.
