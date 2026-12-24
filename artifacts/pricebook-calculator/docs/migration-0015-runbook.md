# Migration 0015 runbook: inquiry channel controls and test records

Status: **applied to development** on 2026-12-24 (owner authorized; backup restore-tested and migration rehearsed first; do
not rerun). **Not applied to production, not published.** Production steps need separate owner approval.
Development recovery point: `.local/db-backups/dev-pre-0015-20261224T153237Z.dump` (private).
Policy: [database-change-policy.md](database-change-policy.md). Depends on 0012, 0013 and 0014.

## Checksums (SHA-256)
| File | SHA-256 |
| --- | --- |
| `migrations/0015_phase6g12f6a2_inquiry_controls_and_test_records.sql` | `b3fb3c6c608932d39c6cb00ae6035d5e1a550e69b3fdebc2a91dbc3e9df63ecb` |
| `migrations/operator-only/production_0015_deploy.sql` | `02ea9d452ad863d545ba05a69f1ce4a3a04d50d9e6befa64ecf66e0852fb2d0b` |
| `migrations/operator-only/production_0015_verify.sql` | `1474df04107441bd6177cc5054625da8f325038dd69072831b0e41868c4d4ff4` |

## Contents
- `public_inquiry_channels`: four rows (two environments, Enterprise and Consultant Partner), all closed. Founding
  Customer keeps `billing_launch_state.public_waitlist_open` and the campaign rules.
- `sales_inquiries`: `is_test_record` (default false) and four classification evidence columns.
- `inquiry_test_classification_events` (append-only) and `inquiry_test_record_submissions`.
- Five triggers: closed channel refuses inserts; channel rows cannot be deleted; classification history is
  append-only; test records cannot be progressed, linked or won, and cannot be classified once they are; test records
  cannot receive a promotional enrollment.
- Marker `inquiry_governance_0015_installed()`, created last.

No existing value changes. No backfill. Nothing is classified or opened.

## Order: development, production database, then Publish
1. **Development** (needs authorization): take a restore-tested backup, then
   `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f migrations/0015_phase6g12f6a2_inquiry_controls_and_test_records.sql`
   and restart the app. Do this before Publish: otherwise Publish compares a development database without these
   objects with a production database that has them, and may propose dropping them.
2. **Production database**: confirm a recovery point and note its time. Note the inquiry count. In the SQL console,
   run the whole of `production_0015_deploy.sql` as one script. It has no `BEGIN`/`COMMIT` and is a single atomic
   statement. Any failed check undoes everything.
3. Run `production_0015_verify.sql` (read-only mode is fine). All nine rows must show `true`, and the inquiry count
   must be at least the noted one.
4. **Publish promptly.** Between steps 2 and 4 the currently published site still shows the Enterprise and Partner
   forms, but the database refuses them, so a visitor sees a generic "unable to record" error. Nothing is stored.
5. **Stop if Publish proposes any database change.** Do not approve it.
6. Check the public pricing page shows all three channels closed, and Platform Admin shows the same.
7. The owner classifies the two acceptance records by hand, if wanted. Nothing does this automatically.

Deploy script preconditions: database `neondb`; the 54 post-0014 tables; the post-0014 `sales_inquiries` columns; the
12 earlier protections enabled with unchanged bodies; no 0015 object. Postconditions: existing rows of inquiries,
audit, privacy, suppression, consent, launch state, campaign, enrollment and outbox tables identical; 57 tables; four
closed channels; nothing classified; all 17 protections enabled.

## Opening a channel in production
Platform Owner, recent sign-in, reason, confirmation and the channel phrase
(`OPEN PRODUCTION ENTERPRISE INQUIRIES` or `OPEN PRODUCTION PARTNER APPLICATIONS`). It also requires the same readiness
as the Founding Customer waitlist, **including `PRODUCTION_WAITLIST_READINESS_VERIFIED`**, plus all database
protections. Until the owner sets that, both channels stay closed and cannot be opened. Closing needs no phrase and no
readiness. Readiness lost later closes the channel to the public automatically; the switch itself is left as set.

## Concurrency
A submission transaction holds a shared lock on its channel row until commit, and the insert trigger takes the same
lock. A closure waits for submissions already in flight, which are accepted. Every submission starting after the
closure commits is refused, duplicates included.

## Availability decision (Enterprise and Partner)
| 0015 complete | Switch | Production readiness and protections | Result |
| --- | --- | --- | --- |
| No, or unreadable | any | any | Closed |
| Yes | off | any | Closed (Blocked if something would prevent opening) |
| Yes | on | production, any missing | Blocked, refused |
| Yes | on | complete, or development with valid inquiry protection configuration | Open |

## Test record matrix
| Area | Test record |
| --- | --- |
| Admin list and totals, pipeline metrics, campaign waitlist figures | Excluded by default; counted separately |
| Operational and marketing CSV | Excluded |
| Stage or status change, workspace or subscription link | Refused (app and database) |
| Founding reservation and invitation | Refused (app and database) |
| Email scheduling for that inquiry | Refused (app) |
| Marketing withdrawal, privacy requests, inquiry withdrawal, suppression, rate limits, audit | Unchanged |
| Repeat submission | Stays test; contents held for owner review; grants nothing |
| Removing the classification | Returns to commercial lists only; consent, stage and email are untouched |

Classification is refused when a record has a workspace or subscription link, any promotional enrollment, a
commercially locked stage, status Won, or queued or unreconciled email. Nothing is released or deleted to allow it.

Records already counted before classification are only excluded from figures calculated afterwards. Past exports and
emails are not recalled.

## Rollback to the previously published build (`a2a1401`)
Tested on a disposable database with that build's own code. Never remove 0015 objects as part of a code rollback.

| With the older build | Behavior |
| --- | --- |
| Channels open | Its 42 suites (318 tests) pass |
| Channel closed | Refused by the database: generic 500, nothing stored. Its pages still show the form |
| Test records: admin list, totals, exports | **Included.** The older build does not know the classification |
| Test records: stage change | Refused by the database (generic error) |
| Test records: repeat submission | Only the duplicate counter rises; **contents are not held for review** |
| Test records: confirmation or follow-up email | Not blocked. Production email is suppressed |
| Availability controls | None for Enterprise and Partner |

So a code rollback is not exclusion-safe: while rolled back, do not export or rely on totals. To close a channel from
an older build, the switch has to be changed with an approved SQL statement.

## Release governance
**Minimum compatible release for a normal production rollback:** the first published build that contains commit
`14becfc`. Record its publication here once it exists. Until a second such build is published, there is no normal
rollback target after 0015: fix forward.

`a2a1401` and every earlier build are **emergency only**, because they do not fully enforce test-record reporting and
export exclusions. (The 0014 restrictions in
[production-privacy-release-runbook.md](production-privacy-release-runbook.md) also still apply.) While such a build
is live:

1. Before rolling back, the owner closes all three channels in Platform Admin, because the older build has no
   Enterprise or Partner controls.
2. Do not export any CSV, and do not use totals or pipeline figures.
3. Do not invite, follow up or email from the older admin screens without checking the record's test classification.
4. Do not remove or disable 0012 to 0015 objects.
5. Repeat submissions that match test records are counted but not held for review.
6. Publish a compatible build again as soon as possible, and review the period for missed repeat submissions
   (`duplicate_submission_count`, `last_duplicate_at`).

The production Marketing-Safe export lock (`server/marketingExportLock.ts`) and the production email block are
unchanged by this release.

## Recovery
- A deploy failure leaves nothing behind. Fix the cause and run the whole file again.
- The migration file is rerunnable and keeps existing switch states and classifications.
- If a new trigger blocks legitimate work, disable only that trigger with owner approval. The app then treats 0015 as
  incomplete and closes Enterprise and Partner.
- Restoring a database backup to a point before 0015 also removes later inquiries and classifications. Follow the
  consent recovery steps in [migration-0014-runbook.md](migration-0014-runbook.md).
