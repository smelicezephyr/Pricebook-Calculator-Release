# Phase 6G.12F.6C.1A.8D.1A: selection and catalog integrity, integration parity

Status: **implemented locally, awaiting independent review.** Commercial application only; the internal
application was not accessed. ServiceTitan was a fake throughout. No schema change, migration, publish or push. Retry
and Reversal remain disabled.

## 1. Read this first

- **Services linked to inactive materials or equipment may now be left unpriced.** The published API description says
  list endpoints return only active items unless asked otherwise, and the app does not ask. Before this change such a
  part was silently counted as $0 (underpricing). Now the service keeps its price and is listed. How often this occurs
  in real pricebooks is unknown. Decision O1.
- **A selected category that has disappeared stops the whole push**, not just that category.
- **Discount settings on new tasks may not be taking effect** (section 5). Needs a test-tenant check.
- **Stored technician rates have no age limit for bulk pushes** (section 6).

## 2. Category selection (checkpoint A)

**Reproduced** on unchanged code, installation and repair: submitting `[1, 2]` with category 3 unticked also updated
category 3's service, and three levels of hierarchy behaved the same way. A failed category lookup was logged and the
push continued. Cause: the worker added all descendants to the submitted IDs.

| Stage | Behaviour now |
|---|---|
| Category retrieval | Active "Services" categories; incomplete or failed retrieval is an error |
| Parent tick | Browser ticks all descendants; each can be unticked (unchanged) |
| Select All, then untick | Exactly what stays ticked |
| Search or filtered views | The bulk push category list has none |
| Reload or tenant change | Vanished IDs are unticked; a failed load clears the list; a tenant change now clears the repair selection too (it did not) |
| Confirmation | Says only ticked categories are included and names every unticked category below a ticked one |
| Server validation | Non-empty list of positive integers, at most 10,000, repeats removed; otherwise 400 |
| Job parameters | The submitted IDs, covered by the existing tamper digest |
| Worker, reclaim, recovery | Same stored IDs; never expanded. Each must still exist and be active, or nothing is sent |
| Outbound selection | A service qualifies if it belongs to at least one submitted category; sent once |

A category added or moved under a ticked one after submission is not included. A submitted category that was moved
elsewhere is still included (it was chosen by ID). A job queued before this change now runs with exactly its stored
IDs.

**Multiple categories (owner review, O2).** A service in one ticked and one unticked category is included, as
proposed. The confirmation screen says so.

**Inactive services.** The app has no inactive filter. It relies on the provider's active-only default; the test
shows an inactive record that did arrive is updated. Policy unchanged. Proposed: skip `active: false` explicitly (O3).

## 3. Cost inputs (checkpoint B)

**Reproduced:** equipment 101 missing from the catalog, "skip zero equipment" with "set zero price": a $4,500
service was sent $0.

| Input | Accepted | Otherwise |
|---|---|---|
| Service material and equipment links | A list, or null (nothing linked) | Not priced, including when the field is absent |
| Link identifier | Positive integer found in the catalog | Not priced |
| Quantity | Positive number; absent or null counts as 1 (unchanged) | Zero, negative or non-number: not priced (was counted as 1, or used as is) |
| Material cost | Positive primary sub-account vendor cost; else the material's numeric `cost`, including 0 or negative | Not priced if neither is readable, or the vendor cost is not a number |
| Equipment cost | Numeric `cost` (vendor cost is not used, unchanged) | Not priced |
| Equipment-linked materials | `equipmentMaterials` or `materials`; neither present means none (unchanged) | Not priced if not a list, or a link fails the rules above |
| Current price | Number | Not priced |
| Labor hours | Number, 0 or more, where hours change the price (GM hourly; repair hourly) | Not priced |
| Current service cost | Not required: it does not affect the price | |

- A legitimate zero still works: zero-cost or unlinked equipment with "set zero price" still sends $0; a zero-cost
  material is a zero cost; a zero vendor cost still falls back to the base cost. If that base cost is missing, the
  service is not priced.
- Credits: a negative material cost still reduces the total. A negative total is still refused by the existing safety
  check.
- A **not priced** service gets no update, is listed with the missing dependency, and is counted separately from
  updated, skipped and rejected. History shows "Completed with services not priced". The completion email counts it
  under errors. No new storage (one value added to the existing metrics text).
- The published description marks service links, hours and price, and material and equipment cost, as required
  fields, so these rules should not reject normal responses. Not verified live.

## 4. Catalog completeness (checkpoint B)

Categories, services, materials and equipment are the mandatory catalogs. A load now fails, and the push stops before
any update, when: the data list is missing or not a list; `hasMore` is missing; an empty page says more follows; the
page limit is reached with more to come (50, 200, 100, 100 pages of 500); a different page number is returned; a
record has no identifier; a record repeats across pages or with different content; a non-zero `totalCount` disagrees;
any page errors or times out after the existing read retries; or a catalog is empty although services refer to it.
The limits are unchanged. An identical repeat on one page is dropped.

- **Cannot be detected:** a provider that truncates and also says `hasMore: false` with no total, or a deletion
  during paging that shifts a record past an unread boundary without any repeat. A missing material or equipment
  then shows up as "not priced"; a missing service is simply not updated.
- **Optional lookups, unchanged:** GL accounts (20 pages, truncates silently) and technicians (section 6).
- The category picker now shows an error where it previously showed a partial list.

## 5. Discount fields (investigation only)

| | Commercial | Internal app (as reported by the reviewer) |
|---|---|---|
| Field | `allowDiscountCodes`, default true | `allowDiscounts`, default false |
| Membership | `allowMembershipDiscounts`, default true | same |

Commercial path: checkbox (both default ticked) → request → server schema accepts both names used → `createService`
sends them on installation and repair creation.

- A published Pricebook v2 OpenAPI description (a third-party copy; the official page needs a browser session) lists
  **none of** `allowDiscountCodes`, `allowDiscounts` or `allowMembershipDiscounts` on service creation or in the
  service response, and marks the request as allowing no additional properties.
- So either may be silently ignored or rejected. Creation succeeds today against the fake only.
- The response cannot show whether it persisted; the creation confirmation checks identity only. A separate read
  would not show it either if the response schema is right. Verification needs the ServiceTitan screen.
- No project record shows the `true` default was a business decision (the field predates the imported history).

**Recommendation:** change nothing until validated. **Provider case:** in a test tenant create one service with both
settings false, using each discount field name in turn; record the status, a follow-up read, and what the
ServiceTitan screen shows. Decide the default (O4) after that.

## 6. Technician compensation (investigation only)

| Source | Commercial | Internal app (as reported) |
|---|---|---|
| Settings, HRM, Dispatch, JPM technicians; payroll settings per technician | Yes | Yes |
| Settings employees, HRM employees | No | Yes |

The two employee endpoints were removed in commit `90d32d1` (payroll rate work), with no stated reason. The same
change made the calculation refuse an incomplete technician list. A likely reason is that employees are not
technicians; that is inference. A technician who exists only as an "employee" record would now be missed.

| Topic | Current behaviour |
|---|---|
| Active filter | `active` or `isActive` false is excluded |
| Source choice | First list that answers wins. The status lookup stops even if it is empty; the plain lookup tries the next |
| Rate | `hourlyRate`, else payroll settings; highest positive value |
| Missing data | A failed rate read is an error. The plain lookup also fails if any technician has no rate. The status lookup instead returns the highest rate as "partial" with a warning when some are zero or missing, and **saves it** |
| Pages | 20 pages of 200; more are ignored silently |
| Manual fallback | Tenant fallback, then a permitted one-off value |
| Cache | 1 hour in memory, tied to workspace, tenant and credentials; 24-hour stale cap on the lookup and quote paths |
| Stored rate | Per workspace and tenant. **Bulk push submission uses it at any age** and not tied to current credentials |
| Scopes | Read access to technicians and payroll settings |
| Privacy | No names or individual rates logged or stored; only the highest rate and counts |

**Validation procedure** (test tenant, read-only, record counts only): for each of the six list sources record the
status and number of active records; compare the technician sets; confirm every active field technician appears in
the source chosen; compare the highest rate with the payroll screen. Then decide O5 to O7.

## 7. Calculation behaviour and matrix (investigation only)

**This does not establish parity with the internal application.** It is the commercial output for stated inputs, formula
`2026-12-phase4-v1`, for an independent comparison.

| Item | Installation | Repair |
|---|---|---|
| Modes | Target M&E (default), target GM | Material markup (default), target GM |
| Route defaults | percent labor 7%, rate 125, burden 20%, commission 10%, its burden 20%, financing 6% | hourly labor, rate 125, burden 20%, commission 10%, financing 4% |
| Tax | Tenant location rate, else workspace rate | same |
| Technician pay | Resolved wage; required for hourly | same |
| Commission burden | Own setting | Uses payroll burden; the commission burden setting is ignored |
| Financing (legacy policy) | Recovered in price for GM, not M&E | Recovered for markup, not GM |
| Rounding | Round up to whole dollar, else cents | same |
| Sends an update when | Price differs by more than $0.01, **or estimated labor differs from the service's cost** (price only is written) | Price differs by more than $0.01 |
| Membership price | Not written by bulk pushes | same |
| Zero equipment | Skip, or send $0 if both options are set | No such option |
| No materials | No special rule | "Skip" option; otherwise priced from labor |
| Equipment-linked materials | material cost × linked quantity × equipment quantity | same |
| Minimum margin | GM mode only, for users other than admin and manager, at submission and execution | same |

Observed, not changed: minimum margin is not enforced in M&E or markup mode; excluding financing recovery can put the
reported margin below the GM target (S7); installation can resend an unchanged price because of the cost comparison.

Installation inputs: materials 250, equipment 1500, tax 6.35%, 4 hours, billing rate 125, wage 32, 1 technician,
labor 7%, burden 20%, commission 10% with 20% burden, financing 6%, other costs pass-through.

| Case | Raw M&E | Tax | Direct labor | Burdened labor | Denominator | Commission+burden | Financing | Unrounded | Sent price | GM % | Est. labor (cost) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| S1 M&E 23%, percent labor | 1750.00 | 111.13 | 566.43 | 679.72 | 0.2300 | 971.02 | 485.51 | 8091.8478 | 8091.85 | 50.60 | 2247.37 |
| S2 S1 round up | 1750.00 | 111.13 | 566.43 | 679.72 | 0.2300 | 971.02 | 485.51 | 8091.8478 | 8092.00 | 50.60 | 2247.37 |
| S3 M&E 23%, hourly labor | 1750.00 | 111.13 | 128.00 | 153.60 | 0.2300 | 971.02 | 485.51 | 8091.8478 | 8091.85 | 57.10 | 1721.26 |
| S4 GM 50%, percent labor | 1750.00 | 111.13 | 552.03 | 662.43 | 0.2360 | 946.33 | 473.17 | 7886.1229 | 7886.12 | 50.00 | 2193.06 |
| S5 GM 50%, hourly labor | 1750.00 | 111.13 | 128.00 | 153.60 | 0.3200 | 755.52 | 377.76 | 6296.0156 | 6296.02 | 50.00 | 1398.01 |
| S6 S5 two technicians | 1750.00 | 111.13 | 256.00 | 307.20 | 0.3200 | 813.12 | 406.56 | 6776.0156 | 6776.02 | 50.00 | 1638.01 |
| S7 S4 financing excluded | 1750.00 | 111.13 | 440.13 | 528.16 | 0.2960 | 754.51 | 377.26 | 6287.5845 | 6287.58 | 44.00 | 1771.05 |

Repair inputs: parts 180, tax 6.35%, 1.5 hours, billing rate 125, wage 32, 1 technician, burden 20%, commission 10%,
financing 4%. After hours: price ×1.5, pay ×1.5.

| Case | Parts | Tax | Parts+tax | After markup | Customer labor | Tech labor burdened | Denominator | Commission+burden | Financing | Unrounded | Sent price | GM % |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| R1 markup 200%, hourly | 180.00 | 11.43 | 191.43 | 574.29 | 187.50 | 57.60 | 0.8400 | 108.83 | 36.28 | 906.8929 | 906.89 | 60.54 |
| R2 R1 round up | 180.00 | 11.43 | 191.43 | 574.29 | 187.50 | 57.60 | 0.8400 | 108.83 | 36.28 | 906.8929 | 907.00 | 60.54 |
| R3 R1 after hours | 180.00 | 11.43 | 191.43 | 574.29 | 187.50 | 86.40 | 0.8400 | 163.24 | 54.41 | 1360.3393 | 1360.34 | 67.58 |
| R4 markup 200%, production pay | 180.00 | 11.43 | 191.43 | 574.29 | 0.00 | 0.00 | 0.8400 | 82.04 | 27.35 | 683.6786 | 683.68 | 60.00 |
| R5 GM 55%, hourly | 180.00 | 11.43 | 191.43 | 191.43 | 187.50 | 57.60 | 0.3300 | 90.56 | 30.19 | 754.6364 | 754.64 | 55.00 |
| R6 R5 after hours | 180.00 | 11.43 | 191.43 | 191.43 | 187.50 | 86.40 | 0.3300 | 135.83 | 45.28 | 1131.9545 | 1131.95 | 63.46 |
| R7 GM 55%, production pay | 180.00 | 11.43 | 191.43 | 191.43 | 0.00 | 0.00 | 0.3300 | 69.61 | 23.20 | 580.0909 | 580.09 | 55.00 |
| R8 no parts, markup, hourly | 0.00 | 0.00 | 0.00 | 0.00 | 187.50 | 57.60 | 0.8400 | 26.79 | 8.93 | 223.2143 | 223.21 | 62.19 |

## 8. Performance

Zero-latency fake, concurrency 50, previous code against new, two runs each, milliseconds. Services; materials are
capped at 20,000 and equipment at 5,000 in the synthetic data.

| Services | Service catalog load, old / new | Calculation, old / new |
|---|---|---|
| 1,000 | 13, 2 / 4, 2 | 4, 2 / 4, 4 |
| 10,000 | 20, 13 / 16, 16 | 15, 8 / 27, 30 |
| 50,000 | 153, 85 / 92, 126 | 71, 63 / 178, 146 |

Calculation is roughly twice as slow and still under 0.2 s at 50,000; loading differences are within run-to-run
variation. The category lookup already existed. Network latency, the database and push history size at large
"not priced" counts were not measured.

## 9. Tests and changed tests

New: `server/phase6g12f6c1a8d1a-selection-and-catalog.test.ts`, asserting exact updated IDs and prices. On unchanged
code its first version failed 140 and passed 33; some failures were only because the "not priced" count did not exist.

| Existing test (`push-engine`) | Change | Why |
|---|---|---|
| 21, helpers | Descendant-expansion assertion replaced: an unsubmitted child is excluded | The function was removed |
| 1-6, large filtering | Submits the nested grandchild ID; expected counts unchanged | Descendants are no longer implied |

No other historical assertion changed. Browser checks: real pages and routes on a disposable database, synthetic user
and fake ServiceTitan, installation and repair at 1280x900 and 390x844: parent tick, child untick, confirmation,
exact updated IDs, history. Evidence: `evidence/8d1a-mobile-confirm.jpg`, `evidence/8d1a-desktop-history.jpg`.

## 10. Remaining risks

- New-task creation uses costs typed by the user; a blank is sent as 0 (`parseFloat(...) || 0`). Not catalog data,
  not changed.
- The read-only `calculate-debug` route still treats missing costs as 0.
- Disabled Retry code was not reviewed for these rules.
- A catalog can change between loading and writing.
- Provider behaviour here comes from documentation and fakes.
- Limitations from 8C.2 are unchanged (no crash-proof record, no recovery screen).

## Owner decisions

| ID | Decision | Recommendation |
|---|---|---|
| O1 | Should inactive materials and equipment be read for costs? | Yes, after a test tenant confirms the `active=Any` request |
| O2 | A service in one ticked and one unticked category | Keep: include |
| O3 | Skip inactive services explicitly | Yes |
| O4 | Discount field and default | Decide after the provider case |
| O5 | Restore employee technician sources | Only if validation finds missing technicians |
| O6 | Accept a "partial" highest rate | Require acknowledgement; don't store it silently |
| O7 | Maximum age for a stored technician rate in bulk pushes | Same 24 hours as quotes |
| O8 | An explicit zero quantity | Keep "not priced" unless a real business use exists |

## Verification and checkpoints

Source code is final at `da6c087`; later commits change only this document.

| Check | Result |
|---|---|
| Full regression, run 1 and run 2 | Each 59/59 suites, 1120/1120 tests, 0 skipped; disposable databases removed |
| New suite (part of the above) | 178/178 |
| Type check, production build, audit schema compatibility | Pass |
| Schema safety | Suite passes; no schema or migration files changed |

An earlier pair of runs on the same source had one clean run and one with two failures (1118/1120). The product
identity check flagged a company name in this document (removed). One admin record-isolation test did not find a list
row in time; that file and screen are unchanged, it then passed three times alone and in both final runs. It is
probably load-sensitive; the cause was not proven.

| Checkpoint | Commit |
|---|---|
| A: category selection | `4c4f2ed` |
| B: catalog and cost integrity | `da6c087` |
| C: parity findings and matrix | `616eb70`, `d88b2af`, plus the commit adding this section |
