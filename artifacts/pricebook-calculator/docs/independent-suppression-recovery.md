# Future architecture: independent suppression recovery

Proposal only. Nothing is provisioned, and no credentials exist. Requires separate owner approval.

## Goal
Recover every withdrawal after a database restore without depending on the owner having saved the latest file.

## Recommended technology
An object store **outside the database and Replit project**, in a separate cloud account, with versioning and
write-once retention: for example Amazon S3 with Object Lock (or an equivalent with enforced retention). Replit's
object storage is separate from Postgres but lives with the project, and its write-once guarantees have not been
verified, so it is not recommended as the only copy.

## Design
- One small immutable object per suppression change: environment, keyed hash, action (suppress or lift), sequence
  number, time, previous object's hash. The hash chain and sequence make gaps visible.
- Keyed hashing (HMAC-SHA-256 with a key held in a secrets manager) instead of plain SHA-256, so a leaked ledger
  cannot be tested against known addresses. Back the key up separately: losing it makes the ledger unusable.
- **Encryption and access:** TLS; server-side encryption with a managed key. The app may only append and read, never
  delete or change retention. Administration uses a different identity with multi-factor sign-in.
- **Synchronization:** written with each change through a transactional outbox, retried until confirmed; a
  reconciliation job at least hourly and before every marketing export.
- **Recovery verification:** before export, replay the ledger and require every active suppression to exist in the
  database. Exercise a restore on a disposable database at least quarterly.

## Failure handling
| Failure | Behaviour |
| --- | --- |
| Store unreachable | Withdrawals still take effect locally and queue; marketing export blocked |
| Outbox has unsent entries | Export blocked |
| Sequence gap or broken chain | Export blocked, owner alerted |
| Ledger ahead of database | Restore suppressions; owner approval required |

A change not yet copied when the database is restored can still be lost. Closing that window requires confirming the
external write before reporting a withdrawal as durable, at the cost of availability.

## Cost (estimate; check current pricing before approval)
At pre-launch volume (thousands of changes a month, well under 1 GB): storage and requests are expected to be under
US$1 a month, plus about US$1 a month for a managed encryption key and under US$1 for a stored secret. Engineering,
monitoring and restore drills are the larger cost.

## Data minimization and retention
- Store keyed hashes only: no names, addresses, reasons or actors.
- Keyed hashes are still personal data. Include the ledger in the privacy notice and access/deletion procedures.
- A suppression must outlive the prospect record to remain effective; this needs a documented retention basis and
  legal review. Write-once retention conflicts with deletion requests, so choose the lock period deliberately.
