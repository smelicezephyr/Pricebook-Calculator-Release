# Phase 6G.12F.6C.1A.8C.1: durable write evidence and reconciliation architecture

Status: **design only, for independent review. Nothing here is implemented.** No migration file, schema change or
database change was made. Retry and Reversal stay disabled.

## 0. Basis

### 0.1 Outstanding findings

| ID | Problem today | Section |
|---|---|---|
| F2 | Originals are recorded after each batch, successes only; uncertain items and a crashed batch lose them | 2 |
| F7 | An uncertain outcome holds the tenant forever; nothing can resolve it | 5, 6 |
| F15 | A dead worker's tenant hold lapses and another operation can proceed | 5 |
| F12, F13 | Partial reversal is marked reverted; an unreadable current price is overwritten | 2.6, 6 |
| F8 | The tenant hold can lapse during a long catalog load | 4 |
| F18 | A job waiting for a busy tenant is reclaimed continuously | 4 |
| New | HTTP 500 and 503 on bulk writes count as definite failures | 3 |
| New | Bulk authorization can precede token acquisition | 4 |
| New | Uncertain or half-recorded creations: no record, no history, capacity held, image lost | 1, 7 |
| New | An uncertain image upload releases the tenant; grants can be replayed for ten minutes | 7 |
| New | A later batch still runs after an uncertain item | 2.5 |

Out of this design, still open: F9/F21 (margin in all modes, server pricing), F17 (status wording), F22 (plan capacity
for bulk), F23 (cancel/delete audit).

### 0.2 Provider contract

From ServiceTitan's published Pricebook v2 documentation and OpenAPI description. **Nothing was tested live.**

- Service responses require `id`, `modifiedOn`, `price`, `memberPrice`, `addOnPrice`, `addOnMemberPrice`, `assets`.
- `GET services` accepts `ids` (up to 50), `modifiedOnOrAfter`, and `externalDataApplicationGuid` / `externalDataKey`
  / `externalDataValues`.
- Creation accepts `externalData` (application GUID plus key/value pairs). The application already collects that GUID
  per workspace.
- Image upload stores to temporary storage and returns `path`; association is a separate update of `assets`.
- **No idempotency key, request ID or version precondition is documented.** A write can't be made conditional on the
  value it replaces, and can't be safely repeated on the provider's word.

### 0.3 Principles

1. No external write without a committed record of it first.
2. A record that says "may have been sent" is never downgraded by a later failure.
3. No automatic replay after anything may have been dispatched.
4. Holds are removed by evidence or an audited decision, never by time.
5. When in doubt, read; never write to find out.

## 1. Durable creation operations

### 1.1 One operation model or a separate `creation_operations` table

A separate table is workable, but creation, image, bulk repricing and reversal need the same identity, ownership,
hold, attempt and resolution machinery. **Recommended:** one `external_operations` table with `kind`, one row per
target in `external_write_items`, and creation is an operation with exactly one item. This avoids two recovery paths.

### 1.2 Evidence recorded before dispatch

| Required evidence | Where |
|---|---|
| Unique operation identity | `external_operations.id` (UUID), also sent as external data |
| Workspace, initiating user, tenant record | operation columns |
| External tenant, environment, endpoints | operation columns, immutable |
| Installation or repair | `kind` = `create_install`, `create_repair` |
| Requested code and request evidence | item: `requested_code`, `intended` JSON (name, description hash, price, hours, category IDs, account, flags) |
| Provisional capacity | `capacity_item_id` |
| Dispatch state and timing | item state; append-only attempt rows with database timestamps |
| Confirmed service identity | item `service_id` |
| History and capacity status | `history_state`, `capacity_state` |
| Image authorization and state | a child operation of kind `attach_image` |
| Reconciliation | operation `state`, `external_reconciliations` |

No credential, token, image bytes or raw provider response is stored.

The client also sends a `clientRequestId` (UUID made when the form is first submitted), unique per workspace. A repeat
returns the existing operation's state and never dispatches again. It is a duplicate guard, not evidence.

### 1.3 How the states are told apart

| Situation | Item state | Attempt rows |
|---|---|---|
| Prepared, never dispatched | `planned` | none |
| Dispatch may have occurred | `dispatching` | one with no outcome |
| Confirmed creation | `applied` | outcome `applied`, `service_id` set |
| Confirmed rejection | `rejected` | outcome `rejected` |
| Refused before sending | `not_sent` | none, or outcome `not_sent` |
| Unknown outcome | `unknown` | outcome `unknown` |
| Confirmed, local records incomplete | `applied` | with `history_state` or `capacity_state` = `missing` |

`planned → dispatching` is committed **before** the network call. A crash between that commit and the send is
indistinguishable from a sent request, so it is treated as unknown. That is the intended cost.

### 1.4 Correlation

Creation sends `externalData` with the workspace's application GUID and `pricebookcalc.operationId = <operation UUID>`.
A later read filtered by that GUID, key and value that returns exactly one service is **provider-recorded evidence that
this operation created it**, which a matching code never is.

Limits: unverified against the provider; absence does not prove non-creation (the request may still be in flight);
a user with the same GUID could copy the value; more than one match goes to review. Until one test-tenant check proves
the round trip, a match is shown as evidence for a human and confirms nothing automatically.

## 2. Durable bulk write journal

### 2.1 JSON history versus relational journal

| | JSON in `push_history.original_values` | `external_write_items` |
|---|---|---|
| Write before dispatch for 10,000 items | Rewrites a growing document each batch (quadratic) | One insert per item, one update per outcome |
| Per-item state and attempts | Read-modify-write of the whole document; stale writers clobber | Row-level, conditional |
| Immutability | Cannot be enforced | Triggers and column rules |
| Query uncertain items, one owner per service | Not possible | Indexed |

**Recommended: the relational journal.** `original_values` keeps being written for existing screens during the
transition, derived from the journal, and is never the recovery source for new operations.

### 2.2 Before any mutation

1. Claim the job; acquire the tenant lease; create the hold (section 5).
2. Load the catalog, calculate, and insert every item as `planned` with original and intended values, in chunks of 500.
   Set `items_sealed_at`. After sealing, no item can be added, removed or re-priced.
3. For each batch, **re-read those services** (`ids`, up to 50). If a service is missing, inactive, or its price or
   `modifiedOn` differs from the plan, mark it `skipped_changed`, send nothing for it, and report it.
4. In one transaction, move the batch to `dispatching` and insert its attempt rows. Commit. Then send.

The re-read narrows but cannot close the window in which a customer edits a price; ServiceTitan offers no precondition.
The browser supplies no original value: originals come only from the server's own reads.

### 2.3 What each item holds

Operation and history IDs, execution ID and attempt, workspace, user, tenant record, external tenant, environment (on
the operation); `service_id`, code and name at read time; `original` JSON and `intended` JSON containing **only and all
fields the application will modify** (today `price`; adding `memberPrice` later adds a key, not a column);
`original_modified_on`; calculation evidence (formula version, material and equipment cost, hours, rate, margin);
state; `final_observed` JSON; timestamps.

### 2.4 Survival across failures

| Failure | What remains |
|---|---|
| Worker crash, restart, lease expiry, lost ownership | Items with originals; `dispatching` ones become `unknown` at recovery; hold stays |
| Database unavailable | Before sending: nothing is sent. After sending: the committed `dispatching` row is the evidence; no further batch |
| Timeout, 500, 502, 503, 504 | `unknown`, with original and intended values |
| Cancellation mid-batch | In-flight items finish or become `unknown`; the rest `not_sent` |
| Authorization removed | Same as cancellation |
| Competing workers | Only the lease owner can move items; unique constraints stop a second journal |

### 2.5 Stop rule

The first `unknown` item stops new batches. Continuing would add to an incident nobody has looked at. (Owner decision
D3 if completing the rest is preferred.)

### 2.6 Protection of evidence

- Triggers reject `UPDATE` of identity, `original`, `intended`, and reject `DELETE`; state moves only along allowed
  transitions; `applied` never becomes anything but `reconciled`.
- Unique `(operation_id, service_id)`; unique `(item_id, attempt_no)`; one outcome per attempt.
- At most one unresolved item per `(external_tenant_key, service_id)` (partial unique index).
- Every read and write is scoped by `workspace_id`; children carry `(operation_id, workspace_id)` composite foreign
  keys so a row can't point across workspaces.
- Reversal is a new operation referencing the items it reverses; it never edits them. An item is reversed only when its
  own outcome is confirmed, and "partly reverted" is derived from items (F12). A live value that can't be read is a
  conflict (F13).

A database owner can still bypass triggers. That is outside this design.

## 3. Write outcome classification

Outcomes: **N** definite non-dispatch, **R** confirmed rejection, **A** confirmed application, **U** unknown.

| Event | Creation POST | Image store POST | Image attach PATCH | Bulk price PATCH | Reversal PATCH (future) |
|---|---|---|---|---|---|
| Documented success that identifies the target and shows the change | A | A (nonblank `path`) | A (ID and asset) | A (ID and `price` equal to intended) | A (ID and price) |
| Success, unreadable or contradictory | U | R for the service (nothing attached) | U | U | U |
| Token request fails; nothing sent | N | N | N | N | N |
| 400, 403, 404, 422 | R | R | R | R | R |
| 401 | R; resend once after refresh and checks | R | R; same | R; same | R; same |
| 409 | R | R | U | U | U |
| 429 | R | R | R; bounded resend | R; bounded resend | R; bounded resend |
| 408, 500, 502, 503, 504, other 5xx | U | R for the service | U | U | U |
| Connection failure | U (N only if provably never connected: DNS failure, refused) | same | U/N | U/N | U/N |
| Timeout or abort after send began | U | R for the service | U | U | U |
| Cancelled before send | N | N | N | N | N |
| Provider success, local save fails | Stays `dispatching` → U until reconciled; never resent | same | same | same | same |

Today's behaviour differs in: bulk 500/503 (counted failed), 409 (not special), and a bulk success is not checked for
ID or price. **All three should change.**

### 3.1 Retries

- **Creation:** none except after 401 (unchanged).
- **Bulk, reversal and attach PATCH:** stop automatic retries after any attempt that may have applied (U). Repeating
  an identical PATCH looks idempotent but is not safe: between attempts a customer may change the price or images, and
  the retry silently overwrites it. Retry only after 401 and 429, where the provider refused the request.
  (The 429 assumption, that a rate-limited request is not processed, is unverified: decision D4.)
- Every attempt is its own row. The item's result is the strongest doubt: any U with no later A leaves it U. A later
  R never clears an earlier U. A later A records that the intended value is in place but keeps the earlier U noted.
- This raises the number of items needing review during provider outages. The stop rule bounds it to one batch.

## 4. Execution authorization and ownership

### 4.1 One send pipeline

For every external write, including reversal and images:

1. Obtain a token with enough remaining lifetime (refresh now, not inside the send).
2. **Gate:** workspace, account, membership, tenant access, operation permission, coverage and plan, destination,
   capacity or grant validity, cancellation, job claim and tenant lease by database clock, hold ownership.
3. **Journal:** one conditional statement inserts the attempt rows only if the claim, lease, hold and no-cancel
   conditions still hold by `clock_timestamp()`.
4. Send with that token. No await on anything else between 3 and 4.
5. A 401 returns to step 1.

For bulk, steps 2 and 3 run once per batch, after the token is ready, and each send also checks in memory that the
batch's deadline (a few seconds) has not passed and no stop was signalled. This removes the authentication gap. A
per-item database gate would close the remaining milliseconds at several queries per item (decision D5).

### 4.2 Stale workers

Each execution has a unique ID (as today's per-claim owner token). Item and operation updates are conditional on that
ID and on the current state. A stale execution can only append an outcome to **its own** attempt rows; it cannot change
items another execution or a reconciliation has moved, the operation status, the job, or the hold. A late success is
thus kept as evidence and shown to the reviewer.

Preserved unchanged: per-claim ownership, database-clock leases, workspace isolation, permission and subscription
checks, destination binding, tenant reservation, cancellation. The lease is renewed during catalog loading (F8), and a
job waiting on a held tenant gets a `not_before` delay (F18).

## 5. Tenant reservation recovery

Two different things, currently in one row:

| | Execution lease | Recovery hold |
|---|---|---|
| Table | `external_tenant_reservations` (existing) | `tenant_recovery_holds` (new) |
| Means | A worker is active now | The tenant may have unresolved writes |
| Ends | Release or expiry | Operation reaching a settled state, by evidence or reviewed resolution |
| Scope | External tenant and environment | Same, across all workspaces |

- A hold is inserted in the same transaction that first creates the operation's write intent, before any dispatch.
- Acquiring a lease takes `pg_advisory_xact_lock(hash(external_tenant_key))`, then refuses if another operation has an
  open hold. Expiry of a lease therefore never permits takeover of an operation that may have written.
- A clean finish (no `dispatching` or `unknown` item) closes the hold in the finishing transaction.
- Recovery of a dead worker turns `dispatching` into `unknown` and leaves the hold. If nothing was ever dispatched, it
  closes the hold and may requeue, as today.
- This removes the 100-year lease and the ten-minute conversion.
- A workspace sees only "another operation on this ServiceTitan tenant needs recovery" for a hold it doesn't own.
- A hold is created only after this execution has read the tenant successfully with its own credentials, so wrong or
  borrowed tenant IDs can't block others.
- There is **no unlock action**. If the owning workspace never acts, another workspace stays blocked; how that is
  escalated is decision D6.

## 6. Reconciliation workflow

### 6.1 Authority

- Workspace owner: always.
- A workspace admin: only with `can_reconcile`, granted and revoked by the owner, stored on the membership, checked at
  every request and again at commit. Losing admin role or membership removes it. Each grant and revoke is audited.
- A global platform role gives nothing by itself. A platform super admin who is not an owner or granted member can
  neither view evidence nor resolve.

### 6.2 Evidence screen (workspace scoped)

Operation, who started it, when, destination; per service: identity, original, intended, what was confirmed, attempts
and their answers, **current live values read now** (read-only, `ids` batches), `modifiedOn` versus the dispatch time,
differences, missing Push History or capacity association, proposed resolution and its consequence.

A live read is allowed only if the connection still has the operation's external tenant and environment.

### 6.3 Resolution rules

Reconciliation **records what is true. It never writes to ServiceTitan.**

| Live value | What it shows | Allowed resolutions |
|---|---|---|
| Equals intended | The value is in place; not who set it | "Accept as applied". Attribution stays "unproven" unless the attempt has A |
| Equals original | No lasting change visible; a late request could still apply | "Accept as not applied", only after a settling period (default 15 minutes) since the last attempt |
| Matches neither | Someone else changed it, or a different value was applied | "Keep current value", with a required reason |
| Cannot be retrieved | Nothing | None; try again |
| `modifiedOn` after the attempt, equals original | May have been changed and changed back | Needs a reason |
| Service missing or inactive | Can't be verified | "Close as unverifiable", with a reason |
| Matches original = intended | Indistinguishable | Accept with no change |

Creation: external-data match (section 1.4) offers "Link this service"; no match after the settling period offers
"Record as not created" with an attestation that the owner searched ServiceTitan by code; a code match alone is shown
and offers nothing automatically. Fixing a wrong price is done in ServiceTitan or, later, by a normal new push or
reversal that passes every gate.

Each resolution stores: actor, authority used, the live values seen and when, choice, reason, and the operation's
revision. It commits only if the revision is unchanged and the read is less than five minutes old; otherwise re-read.
Bulk "accept all that equal intended" is allowed only for that one row of the table, listed and counted first. The hold
closes when every item is settled. Resolutions are append-only and audited in `platform_audit_logs`.

## 7. Creation and image recovery

### 7.1 Single-use image authorization

On confirmed creation, one child operation `attach_image` is created in state `authorized`, expiring in ten minutes,
bound to the creation operation, user, workspace, tenant, destination and service ID. The browser holds only its ID.

- Submission atomically moves `authorized → dispatching` (`UPDATE ... WHERE state = 'authorized' AND expires_at >
  clock_timestamp()`). A replay or concurrent submission finds no row. This replaces the signed token.
- Expiry is rechecked at each send. Expiry mid-upload stops before attach.
- A new attempt after a **definite** failure needs a new authorization, issued only to the same user, only after a
  live read shows the service still has **no assets**.
- Before attach, read the service: if it has any asset, do not replace it; report "already has an image".
- Unknown attach: item `unknown`, tenant held. Review shows current assets; "accept" or "close, add in ServiceTitan".
  The application never re-attaches by itself.
- A late response can only be recorded on its own attempt.

### 7.2 Local records and capacity

| Gap | Automatic (safe: local, derived from confirmed evidence, idempotent) | Needs review |
|---|---|---|
| Missing Push History after confirmed creation | Insert from the operation, keyed by operation ID | |
| Missing managed-item association | Rename the provisional item or insert, unique on service ID | |
| Duplicate association | Remove the provisional row when the service row exists | Two service IDs for one operation |
| Capacity of a `rejected` or `not_sent` creation | Release | |
| Capacity of an `unknown` creation | | Stays counted until resolved |
| Uncertain creation, image | | All |

A repair job performs the automatic column, only for `applied` items, recording what it did.

## 8. Database and migration proposal

Existing migrations end at `0015`. **Proposed: `0016_external_operation_journal.sql`** (tables, triggers, indexes) and
later **`0017_reconciliation_authority.sql`** (permission and resolutions). Both additive. Types below are PostgreSQL;
times are `timestamptz` set by the database.

### 8.1 Tables

**external_operations**

| Column | Type and rule |
|---|---|
| `id` | uuid primary key |
| `workspace_id` | integer not null, FK workspaces `ON DELETE RESTRICT` |
| `initiated_by_user_id` | integer FK users `ON DELETE SET NULL`; `initiator_ref` text not null (stable copy) |
| `tenant_record_id` | integer FK tenants `ON DELETE SET NULL`; `tenant_ref` integer not null |
| `external_tenant_key`, `environment`, `api_base_url` | text not null |
| `kind` | text check: `reprice_install`, `reprice_repair`, `create_install`, `create_repair`, `attach_image`, `reversal` |
| `parent_operation_id` | uuid FK self |
| `history_id` | integer FK push_history `ON DELETE RESTRICT`, unique when set for bulk kinds |
| `client_request_id` | uuid, unique `(workspace_id, client_request_id)` |
| `state` | text check: `preparing`, `ready`, `executing`, `needs_reconciliation`, `settled` |
| `execution_id`, `attempt` | uuid, integer |
| `revision` | integer not null default 0 |
| `history_state`, `capacity_state` | text check: `not_applicable`, `pending`, `recorded`, `missing` |
| `capacity_item_id` | text |
| `evidence` | jsonb (formula version, settings digest); no secrets |
| `expires_at`, `items_sealed_at`, `created_at`, `settled_at` | timestamptz |

**external_write_items**: `id` bigserial PK; `(operation_id, workspace_id)` composite FK `RESTRICT`;
`external_tenant_key` text; `service_id` bigint (null until a creation is confirmed); `requested_code`, `name` text;
`original` jsonb, `intended` jsonb not null; `original_modified_on` timestamptz; `calculation` jsonb; `state` text check
(`planned`, `dispatching`, `applied`, `rejected`, `not_sent`, `skipped_changed`, `unknown`, `reconciled`);
`reverses_item_id` bigint FK self; `updated_at`.

**external_write_attempts** (append-only): `id` bigserial; `item_id` FK; `attempt_no` smallint; `execution_id` uuid;
`phase` text (`store`, `write`); `dispatched_at`; `outcome` text (null, `applied`, `rejected`, `not_sent`, `unknown`);
`http_status` smallint; `observed` jsonb (ID, price, asset URL only); `completed_at`. Unique
`(item_id, attempt_no)`. A trigger allows the outcome columns to be set once, from null.

**tenant_recovery_holds**: `external_tenant_key` text; `operation_id` uuid FK `RESTRICT`; `opened_at`, `closed_at`;
`closed_by` (`finished`, `resolved`); PK `(external_tenant_key, operation_id)`; partial index where `closed_at is null`.

**external_reconciliations** (0017, append-only): `id`, `operation_id`, `item_id`, `actor_user_id`, `authority`,
`live_values` jsonb, `read_at`, `resolution`, `reason`, `revision`, `created_at`.

**workspace_memberships** (0017): `can_reconcile boolean not null default false`.

### 8.2 Indexes and uniqueness

`items (operation_id, state)`; unique `items (operation_id, service_id)`; unique partial
`items (external_tenant_key, service_id) WHERE state IN ('dispatching','unknown')`;
`operations (workspace_id, state, created_at)`; `holds (external_tenant_key) WHERE closed_at IS NULL`;
`attempts (item_id)`.

### 8.3 Deletion

`RESTRICT` everywhere evidence hangs. Deleting a workspace or connection with unsettled operations is refused. For
settled ones, deletion needs the retention policy (D2): references to users and tenants are nulled, stable copies
remain. Push History deletion rules extend to "has journal rows".

### 8.4 Transaction boundaries and lock order

Lock order, always: tenant connection row (share) → `advisory(external_tenant_key)` → `advisory(workspace capacity)`
→ tenant lease row → `push_history` row → operation row → items in ID order. No transaction is held across a provider
call. Boundaries: (a) create operation, items, hold; (b) per batch, dispatch intent and attempts; (c) per batch,
outcomes and progress; (d) finish: states, history, capacity, hold; (e) one reconciliation.

### 8.5 Size and performance

Estimate, not measured: about 1 KB per item plus 250 bytes per attempt with indexes near 2 KB per repriced service;
10,000 services weekly is about 1 GB a year per such tenant. Added database work per batch of 20: two transactions.
The dominant added cost is the pre-batch re-read (one request per 50 services). Load-test with 25,000 items before
release.

### 8.6 Retention and privacy

No customer personal data: pricebook values, service names, user IDs. Never credentials, tokens, image bytes or raw
responses. Unsettled operations are kept indefinitely. Settled retention is decision D2.

### 8.7 Compatibility, deployment, rollback

- Existing history, `original_values` and reservations are untouched; **no backfill**. Old records are shown as
  "recorded before the journal" and cannot be reconciled from it. Existing ambiguous reservations keep blocking.
- Before cutover: read-only preflight listing queued or running pushes, open reservations, and ambiguous ones. Existing
  ambiguous reservations need a decision (D7).
- Order: (1) apply 0016 with owner authorization and a recovery point; (2) publish code that writes and honors holds
  but still honors old reservations; (3) with no job queued or running; (4) 0017 and the review screen.
- **Old and new workers must not run together:** old workers ignore holds. Drain the queue and stop creations for the
  publish. A database guard can enforce it: once enabled, a trigger refuses to move a bulk job to `in_progress` unless
  it has an operation row, which an old worker cannot create.
- Rollback: the tables are additive and stay. Rolling code back after any hold exists would ignore it; don't roll
  back with open holds. Dropping the tables destroys evidence and is not a rollback.

### 8.8 Verification design

Preflight (read-only): latest marker is 0015; none of the objects exist; counts of queued/running jobs and reservations
by status. Post-migration (read-only): tables, columns, constraints, indexes and triggers match an expected list;
row counts of existing tables unchanged; a completion marker created last, without which the application fails closed.
Trigger refusals are tested on a disposable database, not probed in production.

## 9. Failure and acceptance matrix

Each row is a required future test (fake provider, disposable database, fault injected at the named point).

| Crash or event | Expected state | Guard against duplicate, loss, overwrite |
|---|---|---|
| Before dispatch | `planned`; no hold needed to resolve; may requeue | No attempt rows |
| Intent committed, not yet sent | `unknown` after recovery; hold | Never replayed |
| During the request | `unknown`; hold | Originals already stored |
| Provider success, before local confirm | `unknown`; review finds intended value | Never replayed |
| During local confirm | Transaction rolls back; as above | Outcomes set once |
| During history recording | `applied`, `history_state` missing; repair inserts once | Unique operation key |
| During capacity association | Provisional stays counted; repair | Rename in one transaction |
| During image attach | Attach item `unknown`; hold; creation stays confirmed | Single-use authorization |
| Between batches | Done items final; rest `planned` → `not_sent` | No auto resume |
| Cancellation | In flight resolve or `unknown`; rest `not_sent` | Journal statement refuses after cancel |
| Lease loss | Stale worker can append only its own outcomes | Conditional updates |
| Database outage mid-batch | No further sends; `dispatching` rows remain | Send requires committed intent |
| Two workers, one tenant; two workspaces, one tenant | One proceeds; other refused | Advisory lock, hold, unique unresolved service |
| During reconciliation (two reviewers; live change; permission revoked) | Second or stale commit refused | Revision, read age, authority rechecked |
| Deployment with old and new workers | Old worker cannot claim | Database guard |

Also: every row of section 3 per operation; evidence immutability (update/delete refused); cross-workspace access
refused; global role refused; 25,000-item load.

## 10. Implementation roadmap

Each phase is independently reviewable. Retry and Reversal stay disabled until 8G and 8H are accepted.

| Phase | Contents | Migration | Owner input | Blocks release of | Accept when |
|---|---|---|---|---|---|
| 8C.2 | Classification fixes without schema: bulk 500/503 and unreadable success as uncertain, stop after first uncertain, no retry after possible apply, post-token gate | none | D3, D4 | nothing; **recommended next** | Matrix rows tested |
| 8D | Live provider contract check in a test tenant: create with external data and find it; attach an image and read `assets`; price PATCH response; 429 | none | a test tenant | 8E, 8G | Written results |
| 8E | 0016; journal and holds for creation and images, single-use authorization, history and capacity repair | 0016 | approve migration, D2, D7 | 8F | Matrix rows for creation |
| 8F | Bulk journal, pre-batch re-read, drop the temporary pin, F8, F15, F18 | none | D5 | 8G | Crash and load tests |
| 8G | 0017; reconciliation authority and screen (F7) | 0017 | D1, D6 | production bulk use | Review scenarios |
| 8H | Reversal through the journal (F12, F13), then Retry | none expected | release approval | enabling either | Reversal matrix |

**Release blockers for general bulk repricing:** 8C.2, 8E to 8G. Recommendation: do not ship F15's hold before 8G, or
tenants lock with no way out.

## Decisions needing owner approval

| ID | Decision | Recommendation |
|---|---|---|
| D1 | May the owner delegate recovery to named admins? | Yes, `can_reconcile`, owner-granted only |
| D2 | How long to keep settled journal rows | 24 months; unsettled forever |
| D3 | Stop the whole push at the first uncertain item? | Yes |
| D4 | Resend after 429? | Yes, bounded, pending the 8D check |
| D5 | Database gate per batch or per service? | Per batch with in-memory deadline |
| D6 | A tenant shared by two workspaces is blocked by one that never reconciles | A documented, audited support procedure with both parties informed; no unlock button. Needs your policy |
| D7 | Existing ambiguous reservations at cutover | Keep blocking; review each in 8G |
| D8 | Approve migration 0016 in principle, after this review | Approve with 8E, not now |
| D9 | Send the operation ID to ServiceTitan as external data | Yes, after 8D proves the round trip |

## Remaining risks even when built

- No provider idempotency or precondition: a customer edit between re-read and write can be overwritten, and a delayed
  request can apply after review.
- A matching value never proves who set it.
- A database owner can bypass triggers; a restore from backup loses later evidence while provider writes remain.
- Everything about provider behaviour here is from documentation until 8D.
