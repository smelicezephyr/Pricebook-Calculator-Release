# Suppression recovery: the part that needs new storage (for approval)

Superseded by `phase6g12f6c7c-recovery-architecture.md`. Status: **proposal only.** Extends `independent-suppression-recovery.md`. The marketing export lock must stay.

## What is now enforced with the owner's file

| Situation | Result |
|-----------|--------|
| Listed withdrawal missing from the database | Blocked; hold latched; restore on reconciliation |
| Listed address shows a later reconsent | Export refused; owner confirms from own records, or withdraws it again |
| Listed address withdrawn again after the file was made | Export refused until a newer file is saved |
| Withdrawal not on the file | Export refused until a newer file is saved |

## What a file cannot do

A file is a snapshot. A change made after the newest file, then lost in a restore, leaves no trace:
- a brand-new withdrawal, or
- a withdrawal made after a reconsent that the newest file already reflects (the address is not listed).

The owner's confirmation of lifted entries is also their word, not independent evidence. A database flag cannot help,
because the restore removes it too. So the latest state can never be proven from a file alone.

## Required addition

An append-only record **outside the database**, written at the time of each change:

- Fields: environment, keyed hash of the address, action (`withdraw`, `repeat`, `lift`), increasing sequence number,
  time, hash of the previous entry. A keyed hash (HMAC) with the key kept outside the database.
- A withdrawal is queued locally and shipped until acknowledged. Export is refused while anything is unsent, the
  store is unreachable, the chain has a gap, or the record is ahead of the database.
- To close the last window (change made, not yet shipped, then restored), the withdrawal must be reported as durable
  only after the outside write is acknowledged.
- Export reads the latest action per address: `withdraw`/`repeat` must be suppressed in the database.

**Needs approval:** an outside storage account, a key held in a secrets manager, a local outbox table (migration),
retention and legal basis for keeping pseudonymous hashes that cannot be deleted during the lock period, and access
and deletion procedures covering them. Cost estimate is in the earlier document.

**Transition:** existing `pbc-suppression-recovery-v1` files keep the same format. The first export after this change
may report a file outdated or ask for confirmation; saving an updated file resolves it. When the outside record
exists, seed it from the current database and the newest owner file (union of withdrawals), then keep the files as a
second copy.
