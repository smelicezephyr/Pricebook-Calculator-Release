# Phase 6G.12F.6C.1A.8C.1: durable write evidence and reconciliation architecture

Status: **design only.** Conditionally approved at review; revised in 8C.2. No migration file, schema change or
database change was made, and none is authorized. Retry and Reversal stay disabled. Sections 3, 4 and 6 to 11 carry
the revisions.

**Implemented since, in application code only (8C.2):** explicit outcome classification, no resend except once after a
401, a check before every individual write, stop on the first unknown, and truthful history. None of it survives a
crash: the durable record below is still required for that.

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

In application code, 8C.2 corrects three of these rows: HTTP 500 and 503, authorization preceding token acquisition,
and dispatch after an uncertain item. Their durable halves remain.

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

The first `unknown` item stops all unsent requests, including those in the current batch (owner direction, in place
since 8C.2). Requests already sent settle and keep their own outcomes: at most concurrency minus one.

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
| Documented success that identifies the target and shows the change | A | A (nonblank `path`) | A (ID and asset) | A (ID and every price sent, in cents) | A (same) |
| Success, unreadable or contradictory | U | R for the service (nothing attached) | U | U | U |
| Token request fails; nothing sent | N | N | N | N | N |
| 400, 401, 403, 404, 405, 413, 415, 422 | R | R for the service | R | R | R |
| 409, 429 | U | R for the service | U | U | U |
| 408, 500, 502, 503, 504, any other failure status | U | R for the service | U | U | U |
| Connection failure, timeout or abort after send began | U | R for the service | U | U | U |
| Refused or cancelled before send | N | N | N | N | N |
| Provider success, local save fails | Stays `dispatching` → U until reconciled; never resent | same | same | same | same |

A connection failure that provably never connected could be N; it is treated as U. This matrix is what 8C.2
implements for the first four columns (Reversal inherits it and stays disabled).

### 3.1 Resends

- One resend, only after a definite 401, with every check repeated. No other write is resent, 429 included (owner
  direction for 8C.2). Revisit 429 only with written provider evidence from 8D.
- Any U leaves the item U. A later R never clears an earlier U.
- Reads keep their bounded retries.

## 4. Execution authorization and ownership

### 4.1 One send pipeline

For every external write, including reversal and images:

1. Obtain a token (refresh now, not after the checks).
2. **Gate, per individual write** (owner direction): workspace, account, membership, tenant access, operation
   permission, coverage and plan, destination, capacity or grant validity, cancellation, job claim and tenant lease by
   database clock, hold ownership, operation stop state.
3. **Journal:** one conditional statement inserts that item's attempt row only if the claim, lease, hold, no-cancel and
   not-stopped conditions still hold by `clock_timestamp()`.
4. Send with that token, after a last in-memory stop check with nothing awaited between.
5. A 401 returns to step 1.

8C.2 does 1, 2, 4 and 5. Measured on a local database, the gate is about 17 statements per update and, for 1,000
updates at concurrency 20, lengthened the update phase from 1.9 s to 13 to 16 s with an instant provider and from
11.8 s to 22 to 24 s with 200 ms answers (see the 8C.2 report). Step 3 adds one insert per item. Any relaxation
needs these measurements repeated on the hosted database and a separate owner decision.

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
- **At most one open hold per external tenant and environment**, enforced by a unique index, not only by code. The key
  is `environment:externalTenantId`, built the same way as today's reservation key.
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
  neither view evidence nor resolve. The restore procedure (section 9) and any interim procedure (section 11.1) don't
  change this: support can suspend writes and gather evidence, but can't decide an outcome.
- All evidence, decisions and grants are scoped to one workspace. Another workspace sharing the tenant learns only
  that a hold exists.
- **Elevated review** (used below) means the workspace owner personally; a delegated admin can't perform it.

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
| Equals original | No change is visible now; a late request could still apply | "Accept as not applied", not before the review threshold, with an acknowledgement that this is a judgment |
| Matches neither | Someone else changed it, or a different value was applied | "Keep current value", with a required reason |
| Cannot be retrieved | Nothing | None; try again |
| `modifiedOn` after the attempt, equals original | May have been changed and changed back | Elevated review, with a reason |
| Service missing or inactive | Nothing about the write | Elevated review with additional evidence, below |
| Original equals intended | Indistinguishable | Accept with no change |

**The review threshold (default 15 minutes since the last attempt) is a minimum before a person may decide. It is not
proof of non-application.** ServiceTitan documents no upper bound on how late a request can take effect. Nothing is
ever resolved by elapsed time.

**Missing or inactive services.** "Not found" or "inactive" doesn't show whether the write applied, and the service may
be restored carrying the sent price. Before its hold can be released:

1. Read again with inactive items included, and by ID, on two occasions at least 24 hours apart.
2. The owner attaches what they see in ServiceTitan: the service's status, price and change history (a written note or
   reference; no screenshots or customer data are stored).
3. The owner confirms the consequence: if the service returns, its price must be checked by hand.
4. Elevated review records "released as unverifiable". The item is never recorded as applied or not applied, and the
   service ID stays flagged so a later push lists it for checking.

If that evidence can't be produced, the hold stays.

Creation: external-data match (section 1.4) offers "Link this service"; no match after the review threshold offers
"Record as not created" with an attestation that the owner searched ServiceTitan by code; a code match alone is shown
and offers nothing automatically. Fixing a wrong price is done in ServiceTitan or, later, by a normal new push or
reversal that passes every gate.

Each resolution stores: actor, authority used, the live values seen and when, choice, reason, the operation's
revision and the newest observation it saw. It commits only if both are unchanged and the read is less than five
minutes old; otherwise re-read.
Bulk "accept all that equal intended" is allowed only for that one row of the table, listed and counted first. The hold
closes when every item is settled. Resolutions are append-only and audited in `platform_audit_logs`.

## 7. Creation and image recovery

### 7.1 Single-use image authorization

On confirmed creation, one child operation `attach_image` is created in state `authorized`, expiring in ten minutes,
bound to the creation operation, user, workspace, tenant, destination and service ID. The browser holds only its ID.

- The child operation has one item in state `authorized` and no attempt rows. `authorized` is a state of image items
  only.

| From | To | When |
|---|---|---|
| `authorized` | `dispatching` | The same user submits before `expires_at`: one conditional update |
| `authorized` | `not_sent` | Expiry, or authority withdrawn |
| `dispatching` | `applied`, `rejected`, `not_sent`, `unknown` | Outcome of the store and attach attempts |
| `unknown` | `reconciled` | Reviewed resolution |

- A replay or concurrent submission finds no `authorized` row. This replaces the signed token.
- Expiry is rechecked at each send. Expiry mid-upload stops before attach.
- A new attempt after a **definite** failure needs a new authorization, issued only to the same user, only after a
  live read shows the service still has **no assets**.
- Before attach, read the service: if it has any asset, do not replace it; report "already has an image".
- Unknown attach: item `unknown`, tenant held. Review shows current assets; "accept" or "close, add in ServiceTitan".
  The application never re-attaches by itself.
- A late response is appended as an observation (section 8.1).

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
| `request_digest` | text: SHA-256 of the canonical request (kind, tenant, environment, values) |
| `state` | text check: `preparing`, `ready`, `executing`, `needs_reconciliation`, `settled` |
| `execution_id`, `attempt` | uuid, integer |
| `revision` | integer not null default 0 |
| `history_state`, `capacity_state` | text check: `not_applicable`, `pending`, `recorded`, `missing` |
| `capacity_item_id` | text |
| `evidence` | jsonb (formula version, settings digest); no secrets |
| `expires_at`, `items_sealed_at`, `created_at`, `settled_at` | timestamptz |

Also unique `(id, workspace_id)`: the parent key the composite foreign keys need.

**external_write_items**: `id` bigserial PK; `(operation_id, workspace_id)` composite FK to operations
`(id, workspace_id)` `RESTRICT`; unique `(id, workspace_id)`; `external_tenant_key` text; `service_id` bigint (null until
a creation is confirmed); `requested_code`, `name` text; `original` jsonb, `intended` jsonb not null;
`original_modified_on` timestamptz; `calculation` jsonb; `state` text check (`authorized`, `planned`, `dispatching`,
`applied`, `rejected`, `not_sent`, `skipped_changed`, `unknown`, `reconciled`); `reverses_item_id` bigint FK self;
`updated_at`.

**external_write_attempts**: `id` bigserial; `(item_id, workspace_id)` composite FK `RESTRICT`; `attempt_no` smallint;
`execution_id` uuid; `phase` text (`store`, `write`); `dispatched_at`; `outcome` text (null, `applied`, `rejected`,
`not_sent`, `unknown`); `completed_at`. Unique `(item_id, attempt_no)`; unique `(id, workspace_id)`. A trigger allows
`outcome` to be set once, from null. It records what the execution (or recovery) concluded at the time and is never
rewritten.

**external_provider_observations** (append-only; no update or delete): `id` bigserial; `(attempt_id, workspace_id)`
composite FK `RESTRICT`; `execution_id`; `received_at`; `source` (`response`, `late_response`, `live_read`);
`http_status`; `observed` jsonb (ID, price, asset URL only). Everything the provider says is added here, including an
answer that arrives after recovery already concluded `unknown`, so late evidence is never lost to the "set once" rule.

**How item state, attempt outcomes and reconciliation stay consistent**

| Item state | Requires |
|---|---|
| `planned`, `authorized` | No attempt |
| `dispatching` | Newest attempt has no outcome |
| `applied` | An attempt `applied` |
| `rejected` / `not_sent` | No attempt `unknown` or `applied`; newest is `rejected` / `not_sent` |
| `unknown` | An attempt `unknown` and none `applied` |
| `reconciled` | Was `unknown`, and a reconciliation row exists |

- A constraint trigger checks this at commit.
- Reconciliation never edits attempts or observations. It adds its own row, naming the newest observation it saw.
- An observation newer than that marks the resolution **contradicted**: it is shown to the owner, the service is
  flagged, and the history is not rewritten. A hold already closed is not silently reopened; D11 decides whether it
  should be.

**Duplicate requests.** Same `(workspace_id, client_request_id)` with the same digest and user returns the existing
operation and dispatches nothing. A different digest or user is refused (409), dispatches nothing, reveals nothing
about the first, and is logged. A lost client ID is not protected by this; the unresolved-service index still is.

**tenant_recovery_holds**: `id` bigserial; `external_tenant_key` text; `(operation_id, workspace_id)` composite FK
`RESTRICT`; `opened_at`, `closed_at`; `closed_by` (`finished`, `resolved`). **Unique partial index
`(external_tenant_key) WHERE closed_at IS NULL`**; unique `(operation_id)`.

**external_reconciliations** (0017, append-only): `id`, `(item_id, workspace_id)` composite FK `RESTRICT`,
`actor_user_id`, `authority`, `elevated` boolean, `live_values` jsonb, `read_at`, `resolution`, `reason`, `revision`,
`last_observation_id` FK, `created_at`.

**workspace_memberships** (0017): `can_reconcile boolean not null default false`.

### 8.2 Indexes and uniqueness

`items (operation_id, state)`; unique `items (operation_id, service_id)`; unique partial
`items (external_tenant_key, service_id) WHERE state IN ('dispatching','unknown')`;
`operations (workspace_id, state, created_at)`; unique `holds (external_tenant_key) WHERE closed_at IS NULL`;
`attempts (item_id)`; `observations (attempt_id, id)`.

### 8.3 Deletion

`RESTRICT` everywhere evidence hangs. Deleting a workspace or connection with unsettled operations is refused. For
settled ones, deletion needs the retention policy (D2): references to users and tenants are nulled, stable copies
remain. Push History deletion rules extend to "has journal rows".

### 8.4 Transaction boundaries and lock order

Lock order, always: tenant connection row (share) → `advisory(external_tenant_key)` → `advisory(workspace capacity)`
→ tenant lease row → `push_history` row → operation row → items in ID order. No transaction is held across a provider
call. Boundaries: (a) create operation, items, hold; (b) per item, dispatch intent and attempt; (c) per batch,
outcomes and progress; (d) finish: states, history, capacity, hold; (e) one reconciliation.

### 8.5 Size and performance

Estimate, not measured: about 1 KB per item plus 250 bytes per attempt with indexes near 2 KB per repriced service;
10,000 services weekly is about 1 GB a year per such tenant. Added database work per item: the intent and outcome
writes, on top of the measured gate (section 4.1).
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
- Order: (1) apply 0016 and 0017 with owner authorization and a recovery point; (2) with no job queued or running,
  publish **in one release** the code that writes and honors holds, still honors old reservations, **and** provides
  the review screen.
- **No release may create a hold that customers have no way to resolve** (section 11.1).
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

## 9. Database restoration safety

A point-in-time restore removes journal rows written after the restore point. The provider writes they describe
remain. A restored database can therefore look as if a change was never attempted, show holds as absent, show jobs as
still queued, and show single-use authorizations as unused.

**Procedure, before the restored database is used by any worker:**

1. **Suspend all external writes first.** A deployment setting outside the database (environment variable, checked by
   the send pipeline and failing closed) stops every ServiceTitan write. It must be set before the restore.
2. Stop all workers and confirm none is running.
3. Restore. Record the restore point and the time writes stopped: the **exposure window**.
4. In the restored data, cancel every queued or running job and expire every unused authorization. Nothing resumes.
5. Find what was dispatched in the window from evidence outside the database: deployment logs, the independent record
   below if it exists, the pre-restore database copy if readable, and ServiceTitan services with `modifiedOn` in the
   window (read-only).
6. Place a hold on every external tenant that had, or may have had, a write in the window. Resolve through section 6.
   A `modifiedOn` match shows a change, not who made it.
7. Lift the suspension only after the owner signs off the investigation, tenant by tenant.

Restores also bring back deleted or revoked permissions and grants; review memberships and `can_reconcile` in step 4.
The suspension setting does not exist today and belongs in phase 8E.

**Independent recovery storage (design option).** Append one small record per dispatch (operation and item ID, tenant,
service ID, time, digest of intended value) to storage that is not restored with the database, before sending.
It bounds step 5 to a list rather than a search. Costs: another dependency on the send path (it must fail closed), its
own retention and access control, and reconciliation of two records. Recommendation: not for the first release;
keep structured dispatch log lines with the same fields, and decide after measuring (D12). Logs are best-effort and
must not be described as a complete record.

## 10. Failure and acceptance matrix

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
| Point-in-time restore | Writes suspended; affected tenants held | Section 9 |
| Late provider answer after recovery | Appended as an observation; resolution marked contradicted if newer | Observations are append-only |
| Repeated client request, same or different payload | Existing returned, or refused | Unique ID plus digest |
| Two workers, one tenant; two workspaces, one tenant | One proceeds; other refused | Advisory lock, hold, unique unresolved service |
| During reconciliation (two reviewers; live change; permission revoked) | Second or stale commit refused | Revision, read age, authority rechecked |
| Deployment with old and new workers | Old worker cannot claim | Database guard |

Also: every row of section 3 per operation; evidence immutability (update/delete refused); cross-workspace access
refused; global role refused; 25,000-item load.

## 11. Implementation roadmap

Each phase is independently reviewable. Retry and Reversal stay disabled until 8H is accepted.

| Phase | Contents | Migration | Owner input | Accept when |
|---|---|---|---|---|
| 8C.2 | Classification, resends, per-write gate, stop on unknown, history wording | none | done, awaiting review | Matrix rows tested |
| 8D | Live provider contract check in a test tenant: price PATCH response; attach response; create with external data and find it; 429 | none | a test tenant; authorization | Written results |
| 8E | 0016; journal and holds for creation and images; suspension setting; history and capacity repair. **Not published alone** | 0016 | D2, D7, D8 | Creation matrix |
| 8F | Bulk journal, pre-batch re-read, drop the temporary pin, F8, F15, F18. **Not published alone** | none | | Crash and load tests |
| 8G | 0017; reconciliation authority and screen (F7). First publication of holds | 0017 | D1, D6, D11 | Review scenarios, restore drill |
| 8H | Reversal through the journal with accurate partial outcomes (F12, F13; R11), then Retry | none expected | release approval | Reversal matrix |
| 8I | Minimum margin in every mode on final results (R2; F5, F9, F21), explicit audited overrides (R3), zero-price and credit policy (R4), server-side new-task pricing | to be decided | the three policies | Policy matrix |
| 8J | Plan capacity counts distinct active managed services, bulk included, never twice (R7, R8; F22); cancel and delete audit (F23) | none expected | over-capacity catalogs | Capacity tests |

8I and 8J are independent of the journal and may be scheduled separately; they remain requirements. R1, R9 and R10 are
met by earlier phases (R9 durably only after 8F); R5 and R6 by 8G.

### 11.1 Holds that exist before there is a way to resolve them

This is already true of the code. It marked a tenant for reconciliation before 8C.2 with no in-app way to
clear it, and 8C.2 does so in more cases (429, 409, 500, 503, unconfirmed success). Publishing 8C.2 therefore needs an
explicit owner choice (D10):

- **Wait** until 8G (no new holds reach customers; the unsafe resends and misclassification stay in any earlier published version); or
- **Publish with an interim operator procedure**, agreed beforehand: the workspace owner asks in writing; support
  suspends pushes for that tenant, the owner checks each listed service in ServiceTitan and confirms the values; a
  second person approves; the single reservation row is then removed under a separately authorized production change,
  with the evidence recorded. Support never decides an outcome, and nothing is cleared without the owner's statement.

The first leaves known price-safety defects live. The second is manual database work on production. Recommendation:
publish only while bulk repricing is limited to accounts the owner can support directly, with the interim procedure
written and rehearsed on a disposable database.

**Release blockers for general bulk repricing:** 8D's price-response check, and 8E to 8G.

## Decisions needing owner approval

Settled by the 8C.2 directions: stop at the first uncertain item (former D3), no resend after 429 (D4), check before
every write (D5).

| ID | Decision | Recommendation |
|---|---|---|
| D1 | May the owner delegate recovery to named admins? | Yes, `can_reconcile`, owner-granted only |
| D2 | How long to keep settled journal rows | 24 months; unsettled forever |
| D6 | A tenant shared by two workspaces is blocked by one that never reconciles | A documented, audited support procedure with both parties informed; no unlock button. Needs your policy |
| D7 | Existing ambiguous reservations at cutover | Keep blocking; review each in 8G |
| D8 | Approve migration 0016 in principle | Approve with 8E, not now |
| D9 | Send the operation ID to ServiceTitan as external data | Yes, after 8D proves the round trip |
| D10 | Publish 8C.2 before recovery exists, and on what terms (11.1) | Limited accounts with a rehearsed procedure |
| D11 | Should late contradicting evidence reopen a closed hold? | Yes, with owner notice |
| D12 | Independent recovery storage | Not in the first release |

## Remaining risks even when built

- No provider idempotency or precondition: a customer edit between re-read and write can be overwritten, and a delayed
  request can apply after review.
- A matching value never proves who set it, and no waiting period proves non-application.
- A database owner can bypass triggers; after a restore, investigation may not find every write.
- Everything about provider behaviour here is from documentation until 8D.
