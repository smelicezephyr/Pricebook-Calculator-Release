# Independent consent recovery — proposed architecture

Status: **design only, for review.** Nothing is implemented or provisioned. No credentials, secrets or migrations.
The marketing export lock stays until this is built, drilled and separately reviewed.
Supersedes `independent-suppression-recovery.md` and `phase6g12f6c7-recovery-ledger-design.md`.

## Recommendation

One new external service: **AWS S3 with Object Lock**, in an AWS account used for nothing else. The application
appends one small encrypted record for every suppression change. The database stays the working copy; the outside
record is what proves it is complete. Owner recovery files remain as a second copy.

## Storage options

| | Replit App Storage | AWS S3 Object Lock | Cloudflare R2 bucket locks | Backblaze B2 Object Lock | Second database | Owner files (today) |
|---|---|---|---|---|---|---|
| Survives a database restore | Separate from Postgres; restore effect not documented | Yes | Yes | Yes | Yes | Yes |
| Cannot be altered or deleted | No versioning or retention policies (Replit docs) | Yes, compliance mode | An administrator can remove the lock rule | Yes, compliance mode | No | No |
| Stolen app credential | Can delete | Can only append | Can only append if tokens are scoped | Can only append | Can change | Not applicable |
| Separate dev and production | Shared within a project (Replit docs) | Separate buckets and users | Separate buckets | Separate buckets | Separate instances | Manual |
| Extra provider | No | Yes | Yes | Yes | Yes | No |

App Storage is the simplest, but it cannot make records immutable and shares data between development and
production, so it cannot be the recovery proof. S3 is recommended for its mature compliance mode and access
policies. Backblaze B2 would also meet the requirements; nothing else is needed (no queue service, no external
secrets manager, no KMS).

## Record

One object per change, key `env/<sequence>`:

- environment, sequence, entry id, time, action (`withdraw`, `repeat`, `lift`, `heartbeat`, `snapshot`)
- the address hash, **encrypted by the application** (AES-256-GCM, with key id), so a lost row can be rebuilt
- hash of the previous object and an HMAC signature with a second key

No email, name, reason, actor or inquiry id. A one-way keyed hash alone would not do: it could not restore a row
the database had lost.

## Protection and keys

- Bucket versioning and Object Lock **compliance** mode: no user, including the account root, can delete or shorten
  a locked record. Closing the AWS account is the exception; protect it with hardware MFA and two recovery contacts.
- Writes must be conditional (`If-None-Match`), enforced by bucket policy. The app may put, get and list only.
- Encryption in transit (TLS) and at rest (S3 default), plus the application encryption above.
- Encryption and signing keys and the AWS access key live in the project's production secrets, set by the owner.
  The owner keeps an offline copy of the two keys. Losing them makes the record unreadable.
- Rotation: new records use a new key id; old keys are kept until their records expire.

### Credential compromise

Earlier records cannot be changed. An attacker with all app secrets could **append** false records. So recovery is
one-sided: a `withdraw` may be applied automatically; a `lift` is never applied from the record alone and needs the
database's own reconsent evidence, or owner approval. After a compromise: revoke the access key, rotate both keys,
void every `lift` written since the suspected time, keep marketing blocked until reviewed.

## Writing

1. The withdrawal commits in the database. A trigger on `marketing_consent_suppressions` adds an outbox row in the
   same transaction, so every writer is covered.
2. The app immediately tries to write the record, then retries with backoff.
3. On success the row is marked acknowledged, with its sequence.
4. A heartbeat is written every 5 minutes.

A `lift` (reconsent) makes the address eligible only after its record is acknowledged.

### Database succeeds, outside write fails

The withdrawal stands and takes effect. The admin sees "recorded; independent copy pending". Marketing delivery and
exports are blocked while anything is pending, and an alert fires after 15 minutes. A storage outage never stops a
withdrawal.

### Outside write succeeds, database does not reflect it

- Acknowledgement not saved: the retry finds the key taken, sees the same entry id, and marks it acknowledged.
- Database restored: the outside sequence is ahead of the database's last acknowledged one. Marketing is blocked,
  missing withdrawals are applied from the record, and the owner approves before anything is unblocked.
- A request that the database rolled back was never written outside, because records come only from committed rows.

### The window that remains

A withdrawal committed but not yet copied when the database is restored is lost from both. Heartbeats make a restore
to any point more than about 5 minutes old detectable, and a detected or declared restore keeps marketing blocked
until the owner reconciles against their own request records and latest file. A restore that loses only the last few
minutes may not be detected, so the runbook requires declaring **every** restore. Removing this window would mean
refusing withdrawals during an outage, which is ruled out.

## When completeness is established

Marketing delivery and exports are allowed only if all are true, checked at the time of use: storage reachable;
nothing pending; outside head equals the database's last acknowledgement; chain and signatures verify; no open hold;
the last full reconciliation is under 24 hours old. Anything else, including an error while checking, blocks.
Transactional email is not affected.

## Reconciliation and evidence

A daily job and every export read the latest action per address and compare it with the database. Each run writes an
audit entry: environment, head sequence, head hash, counts missing, restored and pending, and who approved.
Restores are drilled on a disposable database before launch and quarterly.

## Privacy, retention and deletion

- Stored data is pseudonymous personal data. Add it to the privacy notice and the access and deletion procedures.
- Proposed lock: **13 months** per object. A monthly signed snapshot of all current suppressions is written, so
  older change records can expire (lifecycle rule) without losing an opt-out.
- Access request: the app can list the changes for a supplied address.
- Deletion request: locked records cannot be removed early. A suppression is normally kept to honour the opt-out.
  If it must go, leave it out of later snapshots; it expires within 13 months.
- **Needs legal review:** the basis for keeping opt-out records and the 13-month lock. It cannot be shortened for
  records already written.

## Environments

Separate bucket, AWS user and keys for development and production. Production uses compliance mode. Development uses
governance mode with a 1-day lock and synthetic data. Automated tests use an in-memory stand-in.

## Estimated monthly cost

Assumes under 10,000 changes and 8,640 heartbeats a month and well under 1 GB, at S3 Standard list prices (about
$0.005 per 1,000 writes). Writes about $0.10; reads, lists and storage a few cents. **Under US$1 a month**, no fixed
fee. Confirm against current pricing before approval. Heartbeats older than the retention period expire.

## Migrations and deployment order

Proposed migration `0016` (additive): `marketing_recovery_outbox` (entry id, environment, action, address hash,
created, sequence, acknowledged, attempts), `marketing_recovery_ledger_state` (environment, last acknowledged
sequence and hash, last reconciliation), and the enqueue trigger. Publishing does not copy triggers: apply the file
explicitly to each database.

1. Approve this design; legal review of retention.
2. Owner creates the AWS account, buckets and users, and enters the secrets.
3. Build the client, outbox worker and gate, with the export lock still in place.
4. Apply `0016` to disposable, then development databases; drill outage and restore.
5. Take a verified backup; apply `0016` to production with separate authorization.
6. Publish; seed the record from current suppressions plus the newest owner file (union of withdrawals).
7. Production restore drill on a disposable copy, then independent review.
8. Only then, a separately reviewed code change may lift the export lock.

## Decisions needed

AWS (or Backblaze), the 13-month retention, the 5-minute heartbeat, and who owns the AWS account and key copies.
