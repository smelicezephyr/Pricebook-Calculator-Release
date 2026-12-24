# Migration 0015 runbook: inquiry channel controls and test records

Status: **applied to development** on 2026-12-24 (owner authorized; backup restore-tested and migration rehearsed first; do
not rerun). **Not applied to production, not published.** Production steps need separate owner approval.
Development recovery point: `.local/db-backups/dev-pre-0015-20261224T153237Z.dump` (private).
Policy: [database-change-policy.md](database-change-policy.md). Depends on 0012, 0013 and 0014.

## Checksums (SHA-256)
| File | SHA-256 |
| --- | --- |
| `migrations/0015_phase6g12f6a2_inquiry_controls_and_test_records.sql` | `b3fb3c6c608932d39c6cb00ae6035d5e1a550e69b3fdebc2a91dbc3e9df63ecb` |
| `migrations/operator-only/production_0015_preflight.sql` | `16c971d56c7c1b03af6ccb92e87db605b0993a0b37d7af0d43764812599c2e9a` |
| `migrations/operator-only/production_0015_deploy.sql` | `10eb7dfac03e8cafa5e388f973a3077b6e4f0b87c55a2dbae0c2c190b5fdbc39` |
| `migrations/operator-only/production_0015_verify.sql` | `9c838e20f07ca0d9e723456cbc2c813d58957ba64cfc52632c98a9cce4d29bd2` |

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
2. **Production preflight** (read-only mode): run `production_0015_preflight.sql` and keep the whole result. Every
   `AUTOMATED` row must be `true`. It records the recovery timestamp, inquiry and consent counts, configuration and the
   campaign fingerprint. Confirm a recovery point at or before that time. Stop on any `false`.
3. **Production database**: in the SQL console, run the whole of `production_0015_deploy.sql` as one script. It has no
   `BEGIN`/`COMMIT` and is a single atomic statement. Any failed check undoes everything. It never changes a setting.
   Then replace `PASTE_CAMPAIGN_FINGERPRINT_FROM_PREFLIGHT` in `production_0015_verify.sql` with the preflight value and
   run it (read-only mode is fine). All 14 `AUTOMATED` rows must be `true`. Row 15 is information only: compare the
   inquiry count with the preflight (new inquiries may arrive).
4. **Publish promptly.** Between steps 3 and 4 the currently published site still shows the Enterprise and Partner
   forms, but the database refuses them, so a visitor sees a generic "unable to record" error. Nothing is stored.
5. **Stop if Publish proposes any database change.** Do not approve it.
6. Check the public pricing page shows all three channels closed, and Platform Admin shows the same.
7. The owner classifies the two acceptance records by hand, if wanted. Nothing does this automatically.

Deploy script preconditions: database `neondb`; the 54 post-0014 tables; the post-0014 `sales_inquiries` columns; the
12 earlier protections enabled with unchanged bodies; the 0014 marker; the Founding waitlist and all five commercial
launch flags closed; the Founding campaign present; no 0015 object. Postconditions: existing rows of inquiries, audit,
privacy, suppression, consent, launch state, campaign, enrollment and outbox tables identical; 57 tables; four closed
channels; nothing classified; all 17 protections enabled.

## Opening a channel in production
Platform Owner, recent sign-in, reason, confirmation and the channel phrase
(`OPEN PRODUCTION PUBLIC WAITLIST` for Founding Customer as before, `OPEN PRODUCTION ENTERPRISE INQUIRIES` or
`OPEN PRODUCTION PARTNER APPLICATIONS`). All three require readiness, **including
`PRODUCTION_WAITLIST_READINESS_VERIFIED`**, valid inquiry protection configuration and the 0012 to 0015 protections.

Readiness is checked continuously, not only at opening. If anything is lost later, all affected channels stop accepting
submissions, the admin screens show **Blocked**, and the configured switches are kept. Accepting resumes when readiness
returns, so close a switch if the channel should stay closed. Closing needs no phrase and no readiness. Development does
not require production readiness.

## Concurrency
A submission transaction holds a shared lock on its channel row until commit, and the insert trigger takes the same
lock. A closure waits for submissions already in flight, which are accepted. Every submission starting after the
closure commits is refused, duplicates included.

## Availability decision (all three channels)
| Switch (and Founding campaign rules) | Production readiness and protections | Result |
| --- | --- | --- |
| Off or campaign ineligible | any | Closed (Blocked if something would also prevent opening) |
| On | production, anything missing, incomplete or invalid | Blocked, refused, switch kept |
| On | complete | Open |
| On | development | Open (Enterprise and Partner also need 0015 and valid inquiry protection configuration) |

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

Every unreviewed repeat submission is listed at the top of Sales & Waitlist, 20 to a page with no overall cap,
including after the classification is removed. The list holds summaries only. **Open record** loads that inquiry by ID.
Submitted contents are shown to the Platform Owner only, 10 to a page per inquiry, reviewed ones included; none are
deleted. Privacy correction or deletion requests must also cover `inquiry_test_record_submissions`.

Records already counted before classification are only excluded from figures calculated afterwards. Past exports and
emails are not recalled.

## Development acceptance
Reported by the owner on 2026-12-24, on development prospect #24. Recorded as reported; no database was queried to
confirm it.

| Check | Result |
| --- | --- |
| Mark as test record | Passed |
| Remove the classification | Passed |
| Privacy records, suppression and consent preserved | Passed |
| Commercial stage preserved | Passed |
| Classification history kept | Passed |

Usability finding: after marking #24, its detail panel stayed open beside a commercial list that held only #23. The
panel now says when the open record is not in the current list and offers the view that holds it. It never selects
another record. The owner accepted this change on 2026-12-24.

Draft protection: switching record or admin section, the in-page "Back to app" links, sign out, "Preview as customer",
closing or reloading the tab, and one press of the browser Back button ask before discarding. Choosing an older entry
from the browser's history list does not.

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
| Founding Customer after readiness is lost | **Stays open** if the switch is on. No database rule blocks it |

So a code rollback is not exclusion-safe: while rolled back, do not export or rely on totals. To close a channel from
an older build, the switch has to be changed with an approved SQL statement.

## Release governance
**Minimum compatible release for a normal production rollback:** the first published build that contains the
6G.12F.6A.2D record-isolation checkpoint (not merely `14becfc` or `2d64a5e`, whose admin screen can save one prospect's
draft onto another). Record its publication here once it exists. Until a second such build is published, there is no normal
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

## Production acceptance (Phase 6G.12F.6A, completed)
Reported by the owner; not independently checked from the repository.
- Migration 0015 was deployed to production and verified.
- The release was published and owner acceptance testing completed.
- Both production acceptance inquiries are classified as test records. The commercial inquiry count was zero.
- A production operational CSV export contained headers only and no customer records.
